import type { DatabaseSync } from 'node:sqlite';
import { withRecoveryIdentity } from '../recovery/evidence.js';
import type { Operation, OperationResult, OperationStatus, ResourceBudget, ResourceLease } from '../types.js';
import type { SqliteStore } from './sqlite.js';

type OperationStore = Pick<SqliteStore, 'getOperation' | 'verifyEpochFencing' | 'recordEventAndTransitionState'>;

export function registerOperationIntent(db: DatabaseSync, store: OperationStore, op: Operation, domainId: string): void {
  store.verifyEpochFencing(domainId);
  const now = new Date().toISOString();
  // 1. 写入 operation 记录，初始状态 intent_registered
  const opStmt = db.prepare(`
    INSERT INTO operations (
      id, run_id, domain_id, kind, name, input_fingerprint, status,
      required_resources, mutation_roots, capability_id, timeout_ms,
      resource_budget, output_ref, process_identity, result, spawn_gated, recovery_evidence, config_snapshot
    )
    VALUES (?, ?, ?, ?, ?, ?, 'intent_registered', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  opStmt.run(
    op.id,
    op.runId,
    domainId,
    op.kind,
    op.name,
    op.inputFingerprint,
    JSON.stringify(op.requiredResources || []),
    op.mutationRoots ? JSON.stringify(op.mutationRoots) : null,
    op.capabilityId || null,
    op.timeoutMs || null,
    op.resourceBudget ? JSON.stringify(op.resourceBudget) : null,
    op.outputRef || null,
    op.processIdentity ? JSON.stringify(op.processIdentity) : null,
    op.result ? JSON.stringify(op.result) : null,
    op.spawnGated === undefined ? null : Number(op.spawnGated),
    op.recoveryEvidence ? JSON.stringify(op.recoveryEvidence) : null,
    op.configSnapshot ? JSON.stringify(op.configSnapshot) : null,
  );

  // 2. 写入 resource_leases 表记录排他资源占用
  if (op.requiredResources && op.requiredResources.length > 0) {
    const leaseStmt = db.prepare(`
      INSERT INTO resource_leases (resource_id, operation_id, domain_id, acquired_at, budget)
      VALUES (?, ?, ?, ?, ?)
    `);
    for (const res of op.requiredResources) {
      leaseStmt.run(
        res,
        op.id,
        domainId,
        now,
        op.resourceBudget ? JSON.stringify(op.resourceBudget) : null
      );
    }
  }

  // 3. 记录领域事件
  store.recordEventAndTransitionState({
    domainId,
    runId: op.runId,
    operationId: op.id,
    type: 'OPERATION_INTENT_REGISTERED',
    payload: {
      kind: op.kind,
      name: op.name,
      requiredResources: op.requiredResources,
      inputFingerprint: op.inputFingerprint,
      resourceBudget: op.resourceBudget,
      spawnGated: op.spawnGated,
      configBinding: op.configSnapshot ? {
        schemaVersion: op.configSnapshot.schemaVersion,
        capabilityId: op.configSnapshot.capabilityId,
        capabilityPolicyVersion: op.configSnapshot.capabilityPolicyVersion,
        driverName: op.configSnapshot.driverName,
        driverVersion: op.configSnapshot.driverVersion,
        retentionVersion: op.configSnapshot.retentionVersion,
        redactionVersion: op.configSnapshot.redactionVersion,
        digest: op.configSnapshot.digest,
      } : undefined,
    },
    timestamp: now,
  });
}

export function recordPreIntentCancelledOperation(
  db: DatabaseSync,
  store: OperationStore,
  op: Operation,
  domainId: string,
  result: OperationResult,
): void {
  store.verifyEpochFencing(domainId);
  const existing = store.getOperation(op.id);
  if (existing) {
    throw new Error(`Operation "${op.id}" already exists`);
  }
  const opStmt = db.prepare(`
    INSERT INTO operations (
      id, run_id, domain_id, kind, name, input_fingerprint, status,
      required_resources, mutation_roots, capability_id, timeout_ms,
      resource_budget, output_ref, process_identity, result, config_snapshot
    )
    VALUES (?, ?, ?, ?, ?, ?, 'done', ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  opStmt.run(
    op.id,
    op.runId,
    domainId,
    op.kind,
    op.name,
    op.inputFingerprint,
    JSON.stringify(op.requiredResources || []),
    op.mutationRoots ? JSON.stringify(op.mutationRoots) : null,
    op.capabilityId || null,
    op.timeoutMs || null,
    op.resourceBudget ? JSON.stringify(op.resourceBudget) : null,
    op.outputRef || null,
    op.processIdentity ? JSON.stringify(op.processIdentity) : null,
    JSON.stringify(result),
    op.configSnapshot ? JSON.stringify(op.configSnapshot) : null,
  );

  store.recordEventAndTransitionState({
    domainId,
    runId: op.runId,
    operationId: op.id,
    type: 'OPERATION_RESULT_RECORDED',
    payload: { result, releaseResources: false, preIntentCancelled: true },
    timestamp: result.completedAt || new Date().toISOString(),
  });
}

export function updateOperationStatus(
  db: DatabaseSync,
  store: OperationStore,
  opId: string,
  status: OperationStatus,
  processIdentity?: Operation['processIdentity'],
  outputRef?: string,
): void {
  const op = store.getOperation(opId);
  if (op) {
    store.verifyEpochFencing(op.domainId);
  }
  const stmt = db.prepare(`
    UPDATE operations
    SET status = ?, process_identity = COALESCE(?, process_identity), output_ref = COALESCE(?, output_ref),
        recovery_evidence = COALESCE(?, recovery_evidence)
    WHERE id = ?
  `);
  const recoveryEvidence = processIdentity ? withRecoveryIdentity(op?.recoveryEvidence, processIdentity) : undefined;
  stmt.run(
    status,
    processIdentity ? JSON.stringify(processIdentity) : null,
    outputRef || null,
    recoveryEvidence ? JSON.stringify(recoveryEvidence) : null,
    opId,
  );

  if (op) {
    store.recordEventAndTransitionState({
      domainId: op.domainId,
      runId: op.runId,
      operationId: opId,
      type: 'OPERATION_STATUS_TRANSITION',
      payload: { status, processIdentity, outputRef },
      timestamp: new Date().toISOString(),
    });
  }
}

export function updateRecoveryEvidence(
  db: DatabaseSync,
  store: OperationStore,
  opId: string,
  patch: Partial<NonNullable<Operation['recoveryEvidence']>>,
): void {
  const op = store.getOperation(opId);
  if (!op) throw new Error(`Operation ${opId} not found`);
  store.verifyEpochFencing(op.domainId);
  if (!op.recoveryEvidence) return;
  const merged = {
    ...op.recoveryEvidence,
    ...patch,
    identity: patch.identity ?? op.recoveryEvidence.identity,
    tree: patch.tree ?? op.recoveryEvidence.tree,
    pipes: patch.pipes ?? op.recoveryEvidence.pipes,
    containment: patch.containment ?? op.recoveryEvidence.containment,
  };
  db.prepare('UPDATE operations SET recovery_evidence = ? WHERE id = ?')
    .run(JSON.stringify(merged), opId);
}

export function updateOperationResult(db: DatabaseSync, store: OperationStore, opId: string, result: OperationResult): void {
  const op = store.getOperation(opId);
  if (!op) throw new Error(`Operation ${opId} not found`);
  store.verifyEpochFencing(op.domainId);
  const stmt = db.prepare(`
    UPDATE operations
    SET result = ?
    WHERE id = ?
  `);
  stmt.run(JSON.stringify(result), opId);
}

export function recordOperationResult(
  db: DatabaseSync,
  store: OperationStore,
  opId: string,
  result: OperationResult,
  releaseResources: boolean,
): void {
  const op = store.getOperation(opId);
  if (!op) {
    throw new Error(`Operation ${opId} not found`);
  }
  store.verifyEpochFencing(op.domainId);

  if (op.status === 'done') {
    throw new Error(
      `Cannot record result for operation "${opId}": operation is already finalized with status "done"`
    );
  }

  const intent = db.prepare(`
    SELECT 1 AS present
    FROM journal_events
    WHERE operation_id = ? AND type = 'OPERATION_INTENT_REGISTERED'
    ORDER BY seq ASC
    LIMIT 1
  `).get(opId) as { present?: number } | undefined;
  if (!intent?.present) {
    throw new Error(
      `Cannot record result for operation "${opId}": durable intent was not recorded`
    );
  }

  const priorResult = db.prepare(`
    SELECT 1 AS present
    FROM journal_events
    WHERE operation_id = ? AND type = 'OPERATION_RESULT_RECORDED'
    LIMIT 1
  `).get(opId) as { present?: number } | undefined;
  if (priorResult?.present) {
    throw new Error(
      `Cannot record result for operation "${opId}": result event already exists`
    );
  }

  const stmt = db.prepare(`
    UPDATE operations
    SET status = 'done', result = ?, output_ref = COALESCE(?, output_ref),
        capability_id = COALESCE(?, capability_id)
    WHERE id = ?
  `);
  const outputRef = (result as any).outputRef || null;
  const capabilityId = result.capabilityId || null;
  stmt.run(JSON.stringify(result), outputRef, capabilityId, opId);

  // 若确认完成且允许释放资源，结清资源
  if (releaseResources && result.status !== 'indeterminate') {
    const delLeases = db.prepare('DELETE FROM resource_leases WHERE operation_id = ?');
    delLeases.run(opId);
  }

  store.recordEventAndTransitionState({
    domainId: op.domainId,
    runId: op.runId,
    operationId: opId,
    type: 'OPERATION_RESULT_RECORDED',
    payload: { result, releaseResources },
    timestamp: result.completedAt || new Date().toISOString(),
  });
}

function mapOperationRow(row: any): Operation & { domainId: string } {
  return {
    id: row.id,
    runId: row.run_id,
    domainId: row.domain_id,
    kind: row.kind,
    name: row.name,
    inputFingerprint: row.input_fingerprint,
    requiredResources: JSON.parse(row.required_resources),
    mutationRoots: row.mutation_roots ? JSON.parse(row.mutation_roots) : undefined,
    capabilityId: row.capability_id || undefined,
    timeoutMs: row.timeout_ms || undefined,
    resourceBudget: row.resource_budget ? JSON.parse(row.resource_budget) : undefined,
    outputRef: row.output_ref || undefined,
    status: row.status as OperationStatus,
    processIdentity: row.process_identity ? JSON.parse(row.process_identity) : undefined,
    spawnGated: row.spawn_gated == null ? undefined : row.spawn_gated === 1,
    recoveryEvidence: row.recovery_evidence ? JSON.parse(row.recovery_evidence) : undefined,
    configSnapshot: row.config_snapshot ? JSON.parse(row.config_snapshot) : undefined,
    result: row.result ? JSON.parse(row.result) : undefined,
  };
}

export function getOperation(db: DatabaseSync, id: string): (Operation & { domainId: string }) | null {
  const stmt = db.prepare('SELECT * FROM operations WHERE id = ?');
  const row = stmt.get(id) as any;
  if (!row) return null;
  return mapOperationRow(row);
}

export function getOperationsByRun(db: DatabaseSync, runId: string): (Operation & { domainId: string })[] {
  const stmt = db.prepare('SELECT * FROM operations WHERE run_id = ?');
  const rows = stmt.all(runId) as any[];
  return rows.map((row) => mapOperationRow(row));
}

export function getUnfinishedOperations(db: DatabaseSync, domainId: string): (Operation & { domainId: string })[] {
  const stmt = db.prepare(`
    SELECT * FROM operations
    WHERE domain_id = ? AND status IN ('intent_registered', 'active', 'stopping')
  `);
  const rows = stmt.all(domainId) as any[];
  return rows.map((row) => mapOperationRow(row));
}

export function getAllOperations(db: DatabaseSync, domainId: string): (Operation & { domainId: string })[] {
  const stmt = db.prepare(`
    SELECT * FROM operations
    WHERE domain_id = ?
  `);
  const rows = stmt.all(domainId) as any[];
  return rows.map((row) => mapOperationRow(row));
}

export function getPersistedResourceLeases(db: DatabaseSync, domainId: string): (ResourceLease & { budget?: ResourceBudget })[] {
  const stmt = db.prepare('SELECT * FROM resource_leases WHERE domain_id = ?');
  const rows = stmt.all(domainId) as any[];
  return rows.map((row) => ({
    resourceId: row.resource_id,
    operationId: row.operation_id,
    domainId: row.domain_id,
    acquiredAt: row.acquired_at,
    budget: row.budget ? JSON.parse(row.budget) : undefined,
  }));
}

export function releaseResourceLease(db: DatabaseSync, operationId: string, resourceId?: string): void {
  if (resourceId) {
    const stmt = db.prepare('DELETE FROM resource_leases WHERE operation_id = ? AND resource_id = ?');
    stmt.run(operationId, resourceId);
  } else {
    const stmt = db.prepare('DELETE FROM resource_leases WHERE operation_id = ?');
    stmt.run(operationId);
  }
}

export function recordReplay(
  store: OperationStore,
  domainId: string,
  opId: string,
  mode: 'joined' | 'recorded' | 'indeterminate',
  callingRunId: string,
): void {
  store.verifyEpochFencing(domainId);
  const op = store.getOperation(opId);
  store.recordEventAndTransitionState({
    domainId,
    runId: callingRunId,
    operationId: opId,
    type: 'OPERATION_REPLAYED',
    payload: {
      mode,
      opId,
      callingRunId,
      originalRunId: op?.runId,
      originalStatus: op?.status,
    },
    timestamp: new Date().toISOString(),
  });
}
