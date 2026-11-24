import type { DatabaseSync } from 'node:sqlite';
import type { JournalEvent } from '../types.js';
import { createEventEnvelope, type EventEnvelope, type EventEnvelopeInput } from './event-envelope.js';
import type { SqliteStore } from './sqlite.js';

export function recordEventAndTransitionState(db: DatabaseSync, event: Omit<JournalEvent, 'seq'>): number {
  const operationId = event.operationId ?? event.opId;
  const eventName = event.event ?? event.type;
  const preIntentCancelled = eventName === 'OPERATION_RESULT_RECORDED'
    && event.payload !== null
    && typeof event.payload === 'object'
    && !Array.isArray(event.payload)
    && (event.payload as Record<string, unknown>).preIntentCancelled === true;
  const requiresIntent = eventName === 'OPERATION_RESULT_RECORDED'
    || eventName === 'OPERATION_STATUS_TRANSITION'
    || eventName === 'CAPABILITY_USED'
    || /^(?:SERVICE|SNAPSHOT|WORKSPACE|ARTIFACT|PROCESS|PROC)_/u.test(eventName);
  if (operationId && requiresIntent && eventName !== 'OPERATION_INTENT_REGISTERED' && eventName !== 'RESOURCES_RELEASED' && eventName !== 'OPERATION_REPLAYED' && !preIntentCancelled) {
    const intent = db.prepare(`
      SELECT 1 AS present
      FROM journal_events
      WHERE operation_id = ? AND type = 'OPERATION_INTENT_REGISTERED'
      ORDER BY seq ASC
      LIMIT 1
    `).get(operationId) as { present?: number } | undefined;
    if (!intent?.present) {
      throw new Error(
        `Cannot record event "${eventName}" for operation "${operationId}": durable intent was not recorded`
      );
    }
  }
  if (eventName === 'OPERATION_RESULT_RECORDED' && operationId && !preIntentCancelled) {
    const priorResult = db.prepare(`
      SELECT 1 AS present
      FROM journal_events
      WHERE operation_id = ? AND type = 'OPERATION_RESULT_RECORDED'
      LIMIT 1
    `).get(operationId) as { present?: number } | undefined;
    if (priorResult?.present) {
      throw new Error(
        `Cannot record result event for operation "${operationId}": result event already exists`
      );
    }
  }
  const envelope = createEventEnvelope({
    schemaVersion: event.schemaVersion,
    domainId: event.domainId,
    requestId: event.requestId,
    programId: event.programId,
    instructionId: event.instructionId,
    opId: event.opId ?? event.operationId,
    event: event.event ?? event.type,
    payload: event.payload,
    sensitivity: event.sensitivity,
    createdAt: event.createdAt ?? event.timestamp,
  });
  const stmt = db.prepare(`
    INSERT INTO journal_events (
      domain_id, run_id, operation_id, type, payload, timestamp,
      schema_version, request_id, program_id, instruction_id, op_id, event, sensitivity, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const res = stmt.run(
    event.domainId,
    event.runId || null,
    event.operationId || null,
    envelope.event,
    JSON.stringify(envelope.payload),
    envelope.createdAt,
    envelope.schemaVersion,
    envelope.requestId || null,
    envelope.programId || null,
    envelope.instructionId || null,
    envelope.opId || null,
    envelope.event,
    envelope.sensitivity,
    envelope.createdAt,
  );
  return Number(res.lastInsertRowid);
}

export function recordEventEnvelope(store: Pick<SqliteStore, 'recordEventAndTransitionState'>, event: EventEnvelopeInput): number {
  const envelope = createEventEnvelope(event);
  return store.recordEventAndTransitionState({
    domainId: envelope.domainId,
    operationId: envelope.opId,
    type: envelope.event,
    payload: envelope.payload,
    timestamp: envelope.createdAt,
    schemaVersion: envelope.schemaVersion,
    requestId: envelope.requestId,
    programId: envelope.programId,
    instructionId: envelope.instructionId,
    opId: envelope.opId,
    event: envelope.event,
    sensitivity: envelope.sensitivity,
    createdAt: envelope.createdAt,
  });
}

export function getJournalEvents(
  db: DatabaseSync,
  domainId: string,
  fromSeq: number,
  toSeq: number,
  types?: readonly string[],
  filter?: { txId?: string; operationId?: string },
): JournalEvent[] {
  const clauses = ['domain_id = ?', 'seq >= ?', 'seq <= ?'];
  const params: Array<string | number> = [domainId, fromSeq, toSeq];
  if (types !== undefined) {
    if (types.length === 0) {
      clauses.push('0');
    } else {
      clauses.push(`type IN (${types.map(() => '?').join(',')})`);
      params.push(...types);
    }
  }
  if (filter?.txId !== undefined) {
    clauses.push("json_extract(payload, '$.txId') = ?");
    params.push(filter.txId);
  }
  if (filter?.operationId !== undefined) {
    clauses.push('operation_id = ?');
    params.push(filter.operationId);
  }
  const indexHint =
    filter?.txId !== undefined
      ? ''
      : filter?.operationId !== undefined
        ? ''
        : types?.length
          ? 'INDEXED BY idx_journal_events_domain_type_seq'
          : '';
  const stmt = db.prepare(`
    SELECT * FROM journal_events ${indexHint}
    WHERE ${clauses.join(' AND ')}
    ORDER BY seq ASC
  `);
  const rows = stmt.all(...params) as any[];
  return rows.map((row) => mapJournalEvent(row));
}

export function getJournalEvent(db: DatabaseSync, domainId: string, seq: number): JournalEvent | null {
  const row = db.prepare('SELECT * FROM journal_events WHERE domain_id = ? AND seq = ?').get(domainId, seq);
  return row ? mapJournalEvent(row) : null;
}

function mapJournalEvent(row: any): JournalEvent {
  const event: JournalEvent = {
    seq: row.seq,
    domainId: row.domain_id,
    runId: row.run_id || undefined,
    operationId: row.operation_id || undefined,
    type: row.type,
    payload: JSON.parse(row.payload),
    timestamp: row.timestamp,
  };
  if (row.schema_version && row.schema_version !== 'xio/event/1.0') event.schemaVersion = row.schema_version;
  if (row.request_id) event.requestId = row.request_id;
  if (row.program_id) event.programId = row.program_id;
  if (row.instruction_id) event.instructionId = row.instruction_id;
  if (row.op_id && row.op_id !== row.operation_id) event.opId = row.op_id;
  if (row.event && row.event !== row.type) event.event = row.event;
  if (row.sensitivity && row.sensitivity !== 'internal') event.sensitivity = row.sensitivity;
  if (row.created_at && row.created_at !== row.timestamp) event.createdAt = row.created_at;
  return event;
}

export function getEventEnvelopes(db: DatabaseSync, domainId: string, fromSeq: number, toSeq: number): EventEnvelope[] {
  const rows = db.prepare(`
    SELECT * FROM journal_events
    WHERE domain_id = ? AND seq >= ? AND seq <= ?
    ORDER BY seq ASC
  `).all(domainId, fromSeq, toSeq) as any[];
  return rows.map((row) => ({
    seq: row.seq,
    schemaVersion: row.schema_version || 'xio/event/1.0',
    domainId: row.domain_id,
    requestId: row.request_id || undefined,
    programId: row.program_id || undefined,
    instructionId: row.instruction_id || undefined,
    opId: row.op_id || row.operation_id || undefined,
    event: row.event || row.type,
    payload: JSON.parse(row.payload),
    sensitivity: row.sensitivity || 'internal',
    createdAt: row.created_at || row.timestamp,
  }));
}

export function getEventsByRun(db: DatabaseSync, runId: string): JournalEvent[] {
  const stmt = db.prepare(`
    SELECT * FROM journal_events
    WHERE run_id = ?
    ORDER BY seq ASC
  `);
  const rows = stmt.all(runId) as any[];
  return rows.map((row) => mapJournalEvent(row));
}

export function getTransactionEvents(store: Pick<SqliteStore, 'getJournalEvents'>, domainId: string, txId: string): JournalEvent[] {
  return store.getJournalEvents(
    domainId,
    0,
    Number.MAX_SAFE_INTEGER,
    [
      'TX_BEGUN',
      'TX_READS',
      'TX_REPLAY_STARTED',
      'TX_VALIDATION_DOWNGRADED',
      'TX_COMMITTING',
      'TX_COMMITTED',
      'TX_CONFLICTED',
      'TX_ABORTED',
    ],
    { txId }
  );
}

export function getOperationBinding(db: DatabaseSync, domainId: string, opId: string): ReturnType<SqliteStore['getOperationBinding']> {
  const row = db.prepare(`
    SELECT * FROM operation_bindings
    WHERE domain_id = ? AND op_id = ?
  `).get(domainId, opId) as any;
  if (!row) return null;
  return {
    domainId: row.domain_id,
    opId: row.op_id,
    runId: row.run_id,
    programId: row.program_id,
    instructionId: row.instruction_id,
    opcode: row.opcode,
    fingerprint: row.fingerprint,
    createdAt: row.created_at,
  };
}

export function hasInstructionBinding(
  db: DatabaseSync,
  domainId: string,
  runId: string,
  instructionId: string,
  opId: string,
): boolean {
  const row = db.prepare(`
    SELECT 1 AS present
    FROM operation_bindings
    WHERE domain_id = ? AND run_id = ? AND instruction_id = ? AND op_id = ?
    LIMIT 1
  `).get(domainId, runId, instructionId, opId) as { present?: number } | undefined;
  return Boolean(row?.present);
}

export function saveOperationBinding(
  db: DatabaseSync,
  store: Pick<SqliteStore, 'verifyEpochFencing' | 'recordJournalEvent'>,
  record: Parameters<SqliteStore['saveOperationBinding']>[0],
): void {
  store.verifyEpochFencing(record.domainId);
  const createdAt = record.createdAt ?? new Date().toISOString();
  db.prepare(`
    INSERT INTO operation_bindings (
      domain_id, op_id, run_id, program_id, instruction_id, opcode, fingerprint, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    record.domainId,
    record.opId,
    record.runId,
    record.programId,
    record.instructionId,
    record.opcode,
    record.fingerprint,
    createdAt
  );
  store.recordJournalEvent({
    domainId: record.domainId,
    runId: record.runId,
    operationId: record.opId,
    type: 'ISA_INSTRUCTION_BOUND',
    payload: {
      programId: record.programId,
      instructionId: record.instructionId,
      opcode: record.opcode,
      fingerprint: record.fingerprint,
    },
    timestamp: createdAt,
  });
}
