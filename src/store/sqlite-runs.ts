import type { DatabaseSync } from 'node:sqlite';
import { assertRequestConfigSnapshot } from '../config/snapshot.js';
import { sanitizeConfigSnapshot, type KernelRunStatus, type RequestConfigSnapshot, type Run, type Task, type TerminationReason } from '../types.js';
import type { SqliteStore } from './sqlite.js';

type RunStore = Pick<SqliteStore,
  'getRun' | 'verifyEpochFencing' | 'recordEventAndTransitionState' | 'getOperationsByRun' | 'getJournalEvents' | 'updateRunStatus'
>;

export function saveTask(db: DatabaseSync, task: Task): void {
  const stmt = db.prepare(`
    INSERT INTO tasks (id, domain_id, name, created_at, meta)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      meta = excluded.meta
  `);
  stmt.run(
    task.id,
    task.domainId,
    task.name,
    task.createdAt,
    task.meta ? JSON.stringify(task.meta) : null
  );
}

function mapTaskRow(row: any): Task {
  return {
    id: row.id,
    domainId: row.domain_id,
    name: row.name,
    createdAt: row.created_at,
    meta: row.meta ? JSON.parse(row.meta) : undefined,
  };
}

export function getTask(db: DatabaseSync, id: string): Task | null {
  const stmt = db.prepare('SELECT * FROM tasks WHERE id = ?');
  const row = stmt.get(id) as any;
  if (!row) return null;
  return mapTaskRow(row);
}

export function getAllTasks(db: DatabaseSync, domainId?: string): Task[] {
  const stmt = domainId
    ? db.prepare('SELECT * FROM tasks WHERE domain_id = ? ORDER BY created_at ASC')
    : db.prepare('SELECT * FROM tasks ORDER BY created_at ASC');
  const rows = (domainId ? stmt.all(domainId) : stmt.all()) as any[];
  return rows.map(mapTaskRow);
}

export function saveRun(db: DatabaseSync, store: RunStore, run: Run): void {
  store.verifyEpochFencing(run.domainId);
  const existing = store.getRun(run.id);
  if (existing && (existing.status === 'succeeded' || existing.status === 'failed' || existing.status === 'cancelled' || existing.status === 'indeterminate')) {
    if (existing.status !== run.status) {
      throw new Error(
        `Cannot transition Run "${run.id}" from terminal status "${existing.status}" to "${run.status}".`
      );
    }
  }
  const sanitizedConfig = sanitizeConfigSnapshot(run.configSnapshotWhiteList);
  if (run.configSnapshot) assertRequestConfigSnapshot(run.configSnapshot);
  const stmt = db.prepare(`
    INSERT INTO runs (id, task_id, domain_id, owner, status, termination_reason, started_at, ended_at, config_snapshot, config_binding)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      status = excluded.status,
      termination_reason = excluded.termination_reason,
      ended_at = excluded.ended_at,
      config_snapshot = excluded.config_snapshot,
      config_binding = COALESCE(runs.config_binding, excluded.config_binding)
  `);
  stmt.run(
    run.id,
    run.taskId,
    run.domainId,
    run.owner,
    run.status,
    run.terminationReason || null,
    run.startedAt,
    run.endedAt || null,
    JSON.stringify(sanitizedConfig),
    run.configSnapshot ? JSON.stringify(run.configSnapshot) : null,
  );
}

export function bindRunConfigSnapshot(db: DatabaseSync, store: RunStore, runId: string, snapshot: RequestConfigSnapshot): void {
  const run = store.getRun(runId);
  if (!run) throw new Error(`Run '${runId}' not found`);
  if (run.configSnapshot) {
    assertRequestConfigSnapshot(run.configSnapshot);
    return;
  }
  store.verifyEpochFencing(run.domainId);
  db.prepare('UPDATE runs SET config_binding = ? WHERE id = ? AND config_binding IS NULL')
    .run(JSON.stringify(snapshot), runId);
}

function mapRunRow(row: any): Run {
  return {
    id: row.id,
    taskId: row.task_id,
    domainId: row.domain_id,
    owner: row.owner,
    status: row.status as KernelRunStatus,
    terminationReason: row.termination_reason as TerminationReason | undefined,
    startedAt: row.started_at,
    endedAt: row.ended_at || undefined,
    configSnapshotWhiteList: row.config_snapshot ? JSON.parse(row.config_snapshot) : undefined,
    configSnapshot: row.config_binding ? JSON.parse(row.config_binding) : undefined,
  };
}

export function getRun(db: DatabaseSync, id: string): Run | null {
  const stmt = db.prepare('SELECT * FROM runs WHERE id = ?');
  const row = stmt.get(id) as any;
  if (!row) return null;
  return mapRunRow(row);
}

export function updateRunStatus(
  db: DatabaseSync,
  store: RunStore,
  runId: string,
  status: KernelRunStatus,
  terminationReason?: TerminationReason,
  endedAt?: string,
): void {
  const run = store.getRun(runId);
  if (run) {
    store.verifyEpochFencing(run.domainId);
    if (run.status === 'succeeded' || run.status === 'failed' || run.status === 'cancelled' || run.status === 'indeterminate') {
      if (run.status === status) {
        return;
      }
      throw new Error(
        `Cannot transition Run "${runId}" from terminal status "${run.status}" to "${status}".`
      );
    }
  }
  const stmt = db.prepare(`
    UPDATE runs
    SET status = ?, termination_reason = COALESCE(?, termination_reason), ended_at = COALESCE(?, ended_at)
    WHERE id = ?
  `);
  stmt.run(status, terminationReason || null, endedAt || null, runId);

  if (run) {
    store.recordEventAndTransitionState({
      domainId: run.domainId,
      runId,
      type: 'RUN_STATUS_TRANSITION',
      payload: { status, terminationReason, endedAt },
      timestamp: new Date().toISOString(),
    });
  }
}

export function reportRunSucceeded(store: RunStore, runId: string): void {
  const run = store.getRun(runId);
  if (!run) throw new Error(`Run '${runId}' not found`);
  store.verifyEpochFencing(run.domainId);

  if (run.status === 'succeeded') return;
  if (run.status === 'failed' || run.status === 'cancelled' || run.status === 'indeterminate') {
    throw new Error(
      `Cannot report run '${runId}' succeeded: already finalized with status '${run.status}'`
    );
  }

  const ops = store.getOperationsByRun(runId);
  const agents = new Map<string, string>();
  for (const event of store.getJournalEvents(run.domainId)) {
    if (event.type === 'AGENT_STATE' && event.runId === runId) {
      const agent = event.payload.state as { id: string; status: string };
      agents.set(agent.id, agent.status);
    }
  }
  if ([...agents.values()].some((status) => status !== 'completed' && status !== 'failed')) {
    throw new Error(`Cannot complete run '${runId}': agents are not in terminal status`);
  }
  const unfinished = ops.filter((op) => op.status !== 'done');
  if (unfinished.length > 0) {
    throw new Error(
      `Cannot complete run '${runId}': operations [${unfinished.map((o) => o.id).join(', ')}] are not in terminal status`
    );
  }

  const indeterminate = ops.filter((op) => op.result?.status === 'indeterminate');
  if (indeterminate.length > 0) {
    const indetReason = (indeterminate[0].result as any)?.terminationReason || undefined;
    store.updateRunStatus(runId, 'indeterminate', indetReason, new Date().toISOString());
    return;
  }

  store.updateRunStatus(runId, 'succeeded', 'completed', new Date().toISOString());
}

export function reportRunFailed(store: RunStore, runId: string, reason: TerminationReason): void {
  const run = store.getRun(runId);
  if (!run) throw new Error(`Run '${runId}' not found`);
  store.verifyEpochFencing(run.domainId);
  if (run.status === 'failed') return;
  if (run.status === 'succeeded' || run.status === 'cancelled' || run.status === 'indeterminate') {
    throw new Error(
      `Cannot report run '${runId}' failed: already finalized with status '${run.status}'`
    );
  }
  store.updateRunStatus(runId, 'failed', reason, new Date().toISOString());
}

export function reportRunCancelled(store: RunStore, runId: string, reason: TerminationReason): void {
  const run = store.getRun(runId);
  if (!run) throw new Error(`Run '${runId}' not found`);
  store.verifyEpochFencing(run.domainId);
  if (run.status === 'succeeded' || run.status === 'failed' || run.status === 'cancelled' || run.status === 'indeterminate') {
    throw new Error(
      `Cannot report run '${runId}' cancelled: already finalized with status '${run.status}'`
    );
  }
  store.updateRunStatus(runId, 'cancelled', reason, new Date().toISOString());
}

export function getActiveRuns(db: DatabaseSync, domainId: string): Run[] {
  const stmt = db.prepare('SELECT * FROM runs WHERE domain_id = ? AND status = ?');
  const rows = stmt.all(domainId, 'running') as any[];
  return rows.map(mapRunRow);
}

export function getAllRuns(db: DatabaseSync, domainId?: string): Run[] {
  const stmt = domainId
    ? db.prepare('SELECT * FROM runs WHERE domain_id = ? ORDER BY started_at ASC')
    : db.prepare('SELECT * FROM runs ORDER BY started_at ASC');
  const rows = (domainId ? stmt.all(domainId) : stmt.all()) as any[];
  return rows.map(mapRunRow);
}
