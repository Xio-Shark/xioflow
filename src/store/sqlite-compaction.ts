import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { removeOwnedArtifact, type OwnedArtifact } from '../artifacts.js';
import type { SqliteStore } from './sqlite.js';

export interface JournalCompactionOptions {
  /** Minimum age (ms) before settled operations / terminal TX events are eligible for eviction (default 24h; 0 = immediate). */
  maxAgeMs?: number;
  /** Minimum number of most-recent settled operations always retained for `opId` idempotent replay (default 256). */
  minRetainedOperations?: number;
  /** Hard ceiling on retained settled operations regardless of age (default 2000; pass `Infinity` to disable count eviction). */
  maxRetainedOperations?: number;
  /** Maximum retained terminal non-operation journal events (default 1000). */
  maxRetainedNonOpEvents?: number;
  /** Non-operation journal event types whose full history must not be evicted by count/age compaction. */
  protectedEventTypes?: ReadonlySet<string> | readonly string[];
  /** Non-operation journal event types whose latest entry per type is preserved from count/age eviction. */
  preserveLatestEventTypes?: ReadonlySet<string> | readonly string[];
  /** Reference clock in epoch ms (default `Date.now()`). */
  nowMs?: number;
  /** Operation IDs currently held in memory by the host that must not be compacted. */
  protectedOpIds?: ReadonlySet<string>;
  /** Transaction IDs currently active in memory that must not be compacted. */
  protectedTxIds?: ReadonlySet<string>;
  /** Canonical artifact paths currently pinned by the host that must not be unlinked. */
  protectedArtifactPaths?: ReadonlySet<string>;
  /**
   * When `true`, identity-checked unlinks `present` artifacts owned exclusively by settled operations
   * selected for eviction so old spill logs / read evidence do not deadlock compaction.
   * When `false` (default), operations owning `present` artifacts are preserved.
   */
  pruneEvictedArtifacts?: boolean;
  /** Run `PRAGMA wal_checkpoint(TRUNCATE)` after compaction or when WAL exceeds threshold (default `true`). */
  checkpointWal?: boolean;
  /** WAL size threshold in bytes that triggers checkpoint even when 0 rows were deleted (default 4 MiB). */
  walCheckpointBytes?: number;
  /** Run `VACUUM` after compaction (`true | false | 'auto'`, default `'auto'`). */
  vacuum?: boolean | 'auto';
}

export interface JournalCompactionResult {
  deletedOperations: number;
  deletedJournalEvents: number;
  deletedArtifacts: number;
  deletedBindings: number;
  deletedRuns: number;
  retainedOperations: number;
  protectedOperations: number;
  walCheckpointed: boolean;
  vacuumed: boolean;
  dbSizeBeforeBytes: number;
  dbSizeAfterBytes: number;
  walSizeBeforeBytes: number;
  walSizeAfterBytes: number;
}

type CompactionStore = Pick<
  SqliteStore,
  'transaction' | 'verifyEpochFencing' | 'recordEventAndTransitionState'
>;

const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MIN_RETAINED_OPS = 256;
const DEFAULT_MAX_RETAINED_OPS = 2000;
const DEFAULT_MAX_RETAINED_NON_OP_EVENTS = 1000;
const DEFAULT_WAL_CHECKPOINT_BYTES = 4 * 1024 * 1024;
const SQLITE_BATCH_SIZE = 200;

function normalizeNonNegativeInt(value: number | undefined, fallback: number): number {
  if (value === undefined || typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(0, Math.floor(value));
}

function resolveRetentionBounds(options: Pick<JournalCompactionOptions, 'minRetainedOperations' | 'maxRetainedOperations'>): {
  minRetain: number;
  maxRetain: number;
} {
  const hasExplicitMax =
    options.maxRetainedOperations === Infinity ||
    (typeof options.maxRetainedOperations === 'number' && Number.isFinite(options.maxRetainedOperations));
  const rawMax =
    options.maxRetainedOperations === Infinity
      ? Infinity
      : hasExplicitMax
        ? Math.max(0, Math.floor(options.maxRetainedOperations!))
        : DEFAULT_MAX_RETAINED_OPS;

  const hasExplicitMin =
    typeof options.minRetainedOperations === 'number' && Number.isFinite(options.minRetainedOperations);
  const minRetain = hasExplicitMin
    ? Math.max(0, Math.floor(options.minRetainedOperations!))
    : Math.min(DEFAULT_MIN_RETAINED_OPS, rawMax);
  const maxRetain = rawMax === Infinity ? Infinity : Math.max(minRetain, rawMax);
  return { minRetain, maxRetain };
}

function canonicalPath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function getMainDatabasePath(db: DatabaseSync): string | null {
  try {
    const rows = db.prepare('PRAGMA database_list').all() as Array<{ name?: string; file?: string }>;
    const main = rows.find((r) => r.name === 'main');
    if (main?.file && main.file !== ':memory:') {
      return main.file;
    }
  } catch {}
  return null;
}

function measureDbFiles(dbPath: string | null): { dbBytes: number; walBytes: number } {
  if (!dbPath) return { dbBytes: 0, walBytes: 0 };
  const safeSize = (file: string): number => {
    try {
      return fs.statSync(file).size;
    } catch {
      return 0;
    }
  };
  return {
    dbBytes: safeSize(dbPath),
    walBytes: safeSize(`${dbPath}-wal`),
  };
}

function serviceIdOf(opId: string): string {
  const idx = opId.lastIndexOf('#');
  return idx === -1 ? opId : opId.slice(0, idx);
}

function runInBatches<T>(items: readonly T[], fn: (batch: T[]) => void): void {
  for (let i = 0; i < items.length; i += SQLITE_BATCH_SIZE) {
    fn(items.slice(i, i + SQLITE_BATCH_SIZE));
  }
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(',');
}

interface TxSummary {
  txId: string;
  firstSeq: number;
  lastSeq: number;
  lastTsMs: number;
  hasTerminal: boolean;
  baseSnapshotId?: string;
}

interface ArtifactRow {
  artifact_id: string;
  owner_operation_id: string | null;
  path: string;
  dev: string;
  ino: string;
  birthtime_ns: string;
  deletion_state: 'present' | 'deleted' | 'unknown';
}

interface OperationRow {
  id: string;
  run_id: string;
  kind: string;
  status: string;
  result: string | null;
}

interface ProtectionSnapshot {
  safeSeqCeiling: number;
  protectedOpIds: Set<string>;
  protectedTxIds: Set<string>;
  settledTxs: TxSummary[];
  allOps: OperationRow[];
  opMaxSeq: Map<string, { maxSeq: number; maxTsMs: number }>;
  nonDeletedArtifactsByOp: Map<string, ArtifactRow[]>;
  liveSnapshotIds: Set<string>;
}

function analyzeProtectionState(
  db: DatabaseSync,
  domainId: string,
  options: JournalCompactionOptions,
): ProtectionSnapshot {
  const protectedOpIds = new Set<string>(options.protectedOpIds ?? []);
  const protectedTxIds = new Set<string>(options.protectedTxIds ?? []);

  // 1. Live snapshots protect their creator op and enforce a journal sequence floor for rollback coverage honesty.
  const liveSnapshotIds = new Set<string>();
  let minLiveSnapshotSeq = Infinity;
  const snapshotRows = db
    .prepare('SELECT id, op_id, journal_seq FROM snapshots WHERE domain_id = ?')
    .all(domainId) as Array<{ id: string; op_id: string; journal_seq: number | null }>;
  for (const snap of snapshotRows) {
    liveSnapshotIds.add(snap.id);
    if (snap.op_id) protectedOpIds.add(snap.op_id);
    if (snap.journal_seq === null || snap.journal_seq === undefined) {
      minLiveSnapshotSeq = 0;
    } else {
      minLiveSnapshotSeq = Math.min(minLiveSnapshotSeq, Number(snap.journal_seq));
    }
  }

  // 2. Active/unsettled transactions (including TX_COMMITTING crash barriers & open TX_BEGUN)
  //    must stay intact and establish a journal sequence floor for OCC backward validation.
  //    Include ALL TX_* types so firstSeq/lastSeq cover TX_READS, TX_REPLAY_STARTED, TX_CONFLICTED, etc.
  const txMap = new Map<string, TxSummary>();
  const txRows = db
    .prepare(`
      SELECT seq, type, payload, timestamp
      FROM journal_events
      WHERE domain_id = ?
        AND type LIKE 'TX_%'
      ORDER BY seq ASC
    `)
    .all(domainId) as Array<{ seq: number; type: string; payload: string; timestamp: string }>;
  for (const row of txRows) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(row.payload) as Record<string, unknown>;
    } catch {
      continue;
    }
    const txId = typeof parsed.txId === 'string' ? parsed.txId : undefined;
    if (!txId) continue;
    const seq = Number(row.seq);
    const tsMs = Date.parse(row.timestamp);
    let summary = txMap.get(txId);
    if (!summary) {
      summary = {
        txId,
        firstSeq: seq,
        lastSeq: seq,
        lastTsMs: Number.isFinite(tsMs) ? tsMs : 0,
        hasTerminal: false,
      };
      txMap.set(txId, summary);
    } else {
      summary.lastSeq = Math.max(summary.lastSeq, seq);
      if (Number.isFinite(tsMs)) summary.lastTsMs = Math.max(summary.lastTsMs, tsMs);
    }
    if (row.type === 'TX_BEGUN' && typeof parsed.baseSnapshotId === 'string') {
      summary.baseSnapshotId = parsed.baseSnapshotId;
    }
    if (row.type === 'TX_COMMITTED' || row.type === 'TX_ABORTED') {
      summary.hasTerminal = true;
    }
  }

  let minOpenTxSeq = Infinity;
  const settledTxs: TxSummary[] = [];
  for (const summary of txMap.values()) {
    const referencesLiveSnapshot = Boolean(summary.baseSnapshotId && liveSnapshotIds.has(summary.baseSnapshotId));
    if (!summary.hasTerminal || protectedTxIds.has(summary.txId) || referencesLiveSnapshot) {
      protectedTxIds.add(summary.txId);
      minOpenTxSeq = Math.min(minOpenTxSeq, summary.firstSeq);
    } else {
      settledTxs.push(summary);
    }
  }

  const safeSeqCeiling = Math.min(minOpenTxSeq, minLiveSnapshotSeq);

  // 3. Any operation holding a persisted lease is strictly protected.
  const leaseRows = db
    .prepare('SELECT DISTINCT operation_id FROM resource_leases WHERE domain_id = ?')
    .all(domainId) as Array<{ operation_id: string }>;
  for (const lease of leaseRows) {
    protectedOpIds.add(lease.operation_id);
  }

  // 4. Max journal sequence per operation.
  const opMaxSeq = new Map<string, { maxSeq: number; maxTsMs: number }>();
  const opSeqRows = db
    .prepare(`
      SELECT COALESCE(operation_id, op_id) AS op_id, MAX(seq) AS max_seq, MAX(timestamp) AS max_ts
      FROM journal_events
      WHERE domain_id = ? AND COALESCE(operation_id, op_id) IS NOT NULL
      GROUP BY COALESCE(operation_id, op_id)
    `)
    .all(domainId) as Array<{ op_id: string; max_seq: number; max_ts: string }>;
  for (const row of opSeqRows) {
    const tsMs = Date.parse(row.max_ts);
    opMaxSeq.set(row.op_id, {
      maxSeq: Number(row.max_seq),
      maxTsMs: Number.isFinite(tsMs) ? tsMs : 0,
    });
  }

  // 5. Non-deleted artifacts grouped by owning operation.
  const nonDeletedArtifactsByOp = new Map<string, ArtifactRow[]>();
  const artRows = db
    .prepare(`
      SELECT artifact_id, owner_operation_id, path, dev, ino, birthtime_ns, deletion_state
      FROM artifacts
      WHERE domain_id = ? AND deletion_state <> 'deleted'
    `)
    .all(domainId) as unknown as ArtifactRow[];
  for (const art of artRows) {
    if (!art.owner_operation_id) continue;
    const list = nonDeletedArtifactsByOp.get(art.owner_operation_id) ?? [];
    list.push(art);
    nonDeletedArtifactsByOp.set(art.owner_operation_id, list);
  }

  // 6. Operations: protect active, unadjudicated indeterminate, seq >= safeSeqCeiling,
  //    unknown-state artifact owners, and present-artifact owners unless pruneEvictedArtifacts is enabled.
  const allOps = db
    .prepare('SELECT id, run_id, kind, status, result FROM operations WHERE domain_id = ?')
    .all(domainId) as unknown as OperationRow[];

  const protectedServices = new Set<string>();
  for (const op of allOps) {
    let parsedResult: { status?: string; adjudication?: unknown } | undefined;
    if (op.result) {
      try {
        parsedResult = JSON.parse(op.result) as { status?: string; adjudication?: unknown };
      } catch {
        // Corrupt result row -> fail closed by protecting
        protectedOpIds.add(op.id);
        continue;
      }
    }
    const isUnfinished = op.status !== 'done';
    const isUnadjudicatedIndet = parsedResult?.status === 'indeterminate' && !parsedResult.adjudication;
    const seqInfo = opMaxSeq.get(op.id);
    const aboveFloor = seqInfo !== undefined && seqInfo.maxSeq >= safeSeqCeiling;
    const ownedArts = nonDeletedArtifactsByOp.get(op.id) ?? [];
    const hasUnknownArt = ownedArts.some((a) => a.deletion_state === 'unknown');
    const hasPinnedPresentArt =
      ownedArts.length > 0 &&
      (options.pruneEvictedArtifacts !== true ||
        ownedArts.some((a) => options.protectedArtifactPaths?.has(canonicalPath(a.path))));

    if (
      isUnfinished ||
      isUnadjudicatedIndet ||
      aboveFloor ||
      hasUnknownArt ||
      hasPinnedPresentArt ||
      protectedOpIds.has(op.id)
    ) {
      protectedOpIds.add(op.id);
      if (op.kind === 'service') {
        protectedServices.add(serviceIdOf(op.id));
      }
    }
  }

  // Protect sibling instances of any active/unadjudicated service so RecoveryEngine aggregation stays exact.
  if (protectedServices.size > 0) {
    for (const op of allOps) {
      if (op.kind === 'service' && protectedServices.has(serviceIdOf(op.id))) {
        protectedOpIds.add(op.id);
      }
    }
  }

  return {
    safeSeqCeiling,
    protectedOpIds,
    protectedTxIds,
    settledTxs,
    allOps,
    opMaxSeq,
    nonDeletedArtifactsByOp,
    liveSnapshotIds,
  };
}

function selectOperationsToEvict(
  snapshot: ProtectionSnapshot,
  options: JournalCompactionOptions,
  nowMs: number,
): string[] {
  const { minRetain, maxRetain } = resolveRetentionBounds(options);
  const maxAgeMs = normalizeNonNegativeInt(options.maxAgeMs, DEFAULT_MAX_AGE_MS);

  const eligible: Array<{ id: string; maxSeq: number; completedAtMs: number }> = [];
  for (const op of snapshot.allOps) {
    if (snapshot.protectedOpIds.has(op.id)) continue;
    let completedAtMs = NaN;
    if (op.result) {
      try {
        const parsed = JSON.parse(op.result) as { completedAt?: string };
        if (typeof parsed.completedAt === 'string') completedAtMs = Date.parse(parsed.completedAt);
      } catch {}
    }
    const seqInfo = snapshot.opMaxSeq.get(op.id);
    if (!Number.isFinite(completedAtMs)) {
      completedAtMs = seqInfo?.maxTsMs ?? 0;
    }
    eligible.push({
      id: op.id,
      maxSeq: seqInfo?.maxSeq ?? 0,
      completedAtMs,
    });
  }

  // Newest first so the most recent settled ops remain available for `opId` idempotent replay.
  eligible.sort((a, b) => {
    if (b.maxSeq !== a.maxSeq) return b.maxSeq - a.maxSeq;
    if (b.completedAtMs !== a.completedAtMs) return b.completedAtMs - a.completedAtMs;
    return b.id.localeCompare(a.id);
  });

  const toEvict: string[] = [];
  for (let i = 0; i < eligible.length; i += 1) {
    const item = eligible[i]!;
    if (i < minRetain) continue;
    if (i >= maxRetain) {
      toEvict.push(item.id);
      continue;
    }
    if (maxAgeMs === 0 || (Number.isFinite(item.completedAtMs) && nowMs - item.completedAtMs >= maxAgeMs)) {
      toEvict.push(item.id);
    }
  }
  return toEvict;
}

/**
 * Safe, crash-consistent SQLite journal & historical operation compaction.
 *
 * Strictly preserves all 11 invariants (`scripts/check-invariants.mjs`):
 * - Never compacts active operations, unadjudicated `indeterminate` operations (or their leases/artifacts),
 *   unsettled `TX_BEGUN`/`TX_COMMITTING` barriers, live snapshots (or journal facts after their `journal_seq`),
 *   or settled operations inside the configured `opId` replay retention window.
 * - Deletes each evicted operation's `journal_events`, `operation_bindings`, `artifacts`, and `operations`
 *   atomically in a single epoch-fenced `BEGIN IMMEDIATE` transaction, and deletes settled `TX_*` groups
 *   all-or-nothing per `txId`.
 */
export function compactDomainJournal(
  db: DatabaseSync,
  store: CompactionStore,
  domainId: string,
  options: JournalCompactionOptions = {},
): JournalCompactionResult {
  store.verifyEpochFencing(domainId);
  const nowMs = options.nowMs ?? Date.now();
  const dbPath = getMainDatabasePath(db);
  const beforeSizes = measureDbFiles(dbPath);

  // Phase 1: Atomic, epoch-fenced compaction transaction.
  // DB eviction MUST commit BEFORE any on-disk artifact unlink so a pre-commit crash, rollback,
  // or epoch fence NEVER leaves `deletion_state = 'present'` rows pointing to deleted files.
  let deletedOperations = 0;
  let deletedJournalEvents = 0;
  let deletedArtifacts = 0;
  let deletedBindings = 0;
  let deletedRuns = 0;
  let retainedOperations = 0;
  let protectedOperations = 0;
  const artifactsToUnlinkAfterCommit: OwnedArtifact[] = [];

  store.transaction(() => {
    store.verifyEpochFencing(domainId);
    const snap = analyzeProtectionState(db, domainId, options);
    const evictOpIds = selectOperationsToEvict(snap, options, nowMs);
    const evictSet = new Set(evictOpIds);

    if (options.pruneEvictedArtifacts === true && evictOpIds.length > 0) {
      // Never unlink a file identity still referenced as `present` by any retained operation.
      const retainedIdentities = new Set<string>();
      for (const [opId, arts] of snap.nonDeletedArtifactsByOp.entries()) {
        if (evictSet.has(opId)) continue;
        for (const art of arts) {
          retainedIdentities.add(`${art.dev}:${art.ino}:${art.birthtime_ns}`);
        }
      }
      const seenToUnlink = new Set<string>();
      for (const opId of evictOpIds) {
        const arts = snap.nonDeletedArtifactsByOp.get(opId);
        if (!arts) continue;
        for (const art of arts) {
          if (art.deletion_state !== 'present') continue;
          if (options.protectedArtifactPaths?.has(canonicalPath(art.path))) continue;
          const identityKey = `${art.dev}:${art.ino}:${art.birthtime_ns}`;
          if (retainedIdentities.has(identityKey) || seenToUnlink.has(identityKey)) continue;
          seenToUnlink.add(identityKey);
          artifactsToUnlinkAfterCommit.push({
            path: art.path,
            dev: art.dev,
            ino: art.ino,
            birthtimeNs: art.birthtime_ns,
          });
        }
      }
    }

    let compactedMaxSeq = 0;
    for (const opId of evictOpIds) {
      const info = snap.opMaxSeq.get(opId);
      if (info && info.maxSeq > compactedMaxSeq) compactedMaxSeq = info.maxSeq;
    }

    // 1a. Evict selected settled operations atomically with ALL of their journal events, bindings, and artifacts.
    runInBatches(evictOpIds, (batch) => {
      const ph = placeholders(batch.length);
      const delJournal = db
        .prepare(`DELETE FROM journal_events WHERE domain_id = ? AND (operation_id IN (${ph}) OR op_id IN (${ph}))`)
        .run(domainId, ...batch, ...batch);
      deletedJournalEvents += Number(delJournal.changes ?? 0);

      const delBindings = db
        .prepare(`DELETE FROM operation_bindings WHERE domain_id = ? AND op_id IN (${ph})`)
        .run(domainId, ...batch);
      deletedBindings += Number(delBindings.changes ?? 0);

      const delArtifacts = db
        .prepare(`DELETE FROM artifacts WHERE domain_id = ? AND owner_operation_id IN (${ph})`)
        .run(domainId, ...batch);
      deletedArtifacts += Number(delArtifacts.changes ?? 0);

      const delOps = db
        .prepare(`DELETE FROM operations WHERE domain_id = ? AND id IN (${ph})`)
        .run(domainId, ...batch);
      deletedOperations += Number(delOps.changes ?? 0);
    });

    // 1b. Compact settled TX_* groups strictly below safeSeqCeiling (all-or-nothing per txId).
    const maxNonOpEvents = normalizeNonNegativeInt(
      options.maxRetainedNonOpEvents,
      DEFAULT_MAX_RETAINED_NON_OP_EVENTS,
    );
    const maxAgeMs = normalizeNonNegativeInt(options.maxAgeMs, DEFAULT_MAX_AGE_MS);
    const safeSeqLimit = Number.isFinite(snap.safeSeqCeiling) ? snap.safeSeqCeiling : Number.MAX_SAFE_INTEGER;
    const eligibleSettledTxs = snap.settledTxs
      .filter((tx) => tx.lastSeq < snap.safeSeqCeiling)
      .sort((a, b) => b.lastSeq - a.lastSeq);
    const minRetainedTxs = Math.min(32, Math.floor(maxNonOpEvents / 4));
    const maxRetainedTxs = Math.max(minRetainedTxs, Math.floor(maxNonOpEvents / 2));
    const evictTxIds: string[] = [];
    for (let i = 0; i < eligibleSettledTxs.length; i += 1) {
      const tx = eligibleSettledTxs[i]!;
      if (i < minRetainedTxs) continue;
      if (i >= maxRetainedTxs || maxAgeMs === 0 || (tx.lastTsMs > 0 && nowMs - tx.lastTsMs >= maxAgeMs)) {
        evictTxIds.push(tx.txId);
        if (tx.lastSeq > compactedMaxSeq) compactedMaxSeq = tx.lastSeq;
      }
    }
    runInBatches(evictTxIds, (batch) => {
      const ph = placeholders(batch.length);
      const delTx = db
        .prepare(`
          DELETE FROM journal_events
          WHERE domain_id = ?
            AND operation_id IS NULL
            AND op_id IS NULL
            AND type LIKE 'TX_%'
            AND json_extract(payload, '$.txId') IN (${ph})
        `)
        .run(domainId, ...batch);
      deletedJournalEvents += Number(delTx.changes ?? 0);
    });

    // 1c. Compact excess non-operation, non-TX journal events strictly below safeSeqCeiling
    //     (never deleting events for active runs).
    const activeRunIds = new Set(
      (
        db
          .prepare("SELECT id FROM runs WHERE domain_id = ? AND status IN ('queued', 'starting', 'running')")
          .all(domainId) as Array<{ id: string }>
      ).map((r) => r.id),
    );
    const protectedTypeSet = toStringSet(options?.protectedEventTypes);
    const preserveLatestTypeSet = toStringSet(options?.preserveLatestEventTypes);
    const seenLatestTypes = new Set<string>();
    const protectedRunIds = new Set<string>();
    if (preserveLatestTypeSet.size > 0) {
      const ph = placeholders(preserveLatestTypeSet.size);
      const newerRows = db
        .prepare(`
          SELECT DISTINCT type
          FROM journal_events
          WHERE domain_id = ?
            AND seq >= ?
            AND type IN (${ph})
        `)
        .all(domainId, safeSeqLimit, ...preserveLatestTypeSet) as Array<{ type: string }>;
      for (const row of newerRows) {
        seenLatestTypes.add(row.type);
      }
    }

    const nonOpRows = db
      .prepare(`
        SELECT seq, run_id, type, timestamp
        FROM journal_events
        WHERE domain_id = ?
          AND operation_id IS NULL
          AND op_id IS NULL
          AND type NOT LIKE 'TX_%'
          AND seq < ?
        ORDER BY seq DESC
      `)
      .all(domainId, safeSeqLimit) as Array<{
      seq: number;
      run_id: string | null;
      type: string;
      timestamp: string;
    }>;
    const minRetainedMisc = Math.min(32, maxNonOpEvents);
    const evictMiscSeqs: number[] = [];
    let keptMisc = 0;
    for (const row of nonOpRows) {
      const isProtectedType = protectedTypeSet.has(row.type);
      const isLatestPreserved =
        !isProtectedType && preserveLatestTypeSet.has(row.type) && !seenLatestTypes.has(row.type);
      if (preserveLatestTypeSet.has(row.type)) {
        seenLatestTypes.add(row.type);
      }
      if (isProtectedType || isLatestPreserved) {
        if (row.run_id) protectedRunIds.add(row.run_id);
        continue;
      }
      if (row.run_id && activeRunIds.has(row.run_id)) continue;
      keptMisc += 1;
      if (keptMisc <= minRetainedMisc) continue;
      const tsMs = Date.parse(row.timestamp);
      const expired = maxAgeMs === 0 || (Number.isFinite(tsMs) && nowMs - tsMs >= maxAgeMs);
      if (keptMisc > maxNonOpEvents || expired) {
        const seq = Number(row.seq);
        evictMiscSeqs.push(seq);
        if (seq > compactedMaxSeq) compactedMaxSeq = seq;
      }
    }
    runInBatches(evictMiscSeqs, (batch) => {
      const ph = placeholders(batch.length);
      const delMisc = db
        .prepare(`DELETE FROM journal_events WHERE domain_id = ? AND seq IN (${ph})`)
        .run(domainId, ...batch);
      deletedJournalEvents += Number(delMisc.changes ?? 0);
    });

    // 1d. Compact empty terminal Runs (zero remaining operations, bindings, retained TX events, or events >= safeSeqCeiling).
    const emptyRuns = db
      .prepare(`
        SELECT r.id, COALESCE(r.ended_at, r.started_at) AS ref_ts
        FROM runs r
        WHERE r.domain_id = ?
          AND r.status IN ('succeeded', 'failed', 'cancelled', 'indeterminate')
          AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.run_id = r.id)
          AND NOT EXISTS (SELECT 1 FROM operation_bindings b WHERE b.domain_id = r.domain_id AND b.run_id = r.id)
          AND NOT EXISTS (
            SELECT 1 FROM journal_events j
            WHERE j.domain_id = r.domain_id
              AND j.run_id = r.id
              AND (j.seq >= ? OR j.type LIKE 'TX_%')
          )
        ORDER BY ref_ts DESC
      `)
      .all(domainId, safeSeqLimit) as Array<{ id: string; ref_ts: string }>;
    const minRetainedRuns = 16;
    const maxRetainedRuns = 64;
    const evictRunIds: string[] = [];
    for (let i = 0; i < emptyRuns.length; i += 1) {
      const r = emptyRuns[i]!;
      if (protectedRunIds.has(r.id)) continue;
      if (i < minRetainedRuns) continue;
      const tsMs = Date.parse(r.ref_ts);
      const expired = maxAgeMs === 0 || (Number.isFinite(tsMs) && nowMs - tsMs >= maxAgeMs);
      if (i >= maxRetainedRuns || expired) {
        evictRunIds.push(r.id);
      }
    }
    runInBatches(evictRunIds, (batch) => {
      const ph = placeholders(batch.length);
      const delRunEvents = db
        .prepare(`
          DELETE FROM journal_events
          WHERE domain_id = ?
            AND run_id IN (${ph})
            AND operation_id IS NULL
            AND op_id IS NULL
            AND type NOT LIKE 'TX_%'
            AND seq < ?
        `)
        .run(domainId, ...batch, safeSeqLimit);
      deletedJournalEvents += Number(delRunEvents.changes ?? 0);

      const delRuns = db
        .prepare(`DELETE FROM runs WHERE domain_id = ? AND id IN (${ph})`)
        .run(domainId, ...batch);
      deletedRuns += Number(delRuns.changes ?? 0);
    });

    protectedOperations = snap.protectedOpIds.size;
    retainedOperations = Math.max(0, snap.allOps.length - deletedOperations);

    // 1e. Record a single non-sensitive audit marker when compaction deleted durable history.
    if (
      deletedOperations > 0 ||
      deletedJournalEvents > 0 ||
      deletedArtifacts > 0 ||
      deletedBindings > 0 ||
      deletedRuns > 0
    ) {
      const compactedAt = new Date(nowMs).toISOString();
      store.recordEventAndTransitionState({
        domainId,
        type: 'JOURNAL_COMPACTED',
        payload: {
          compactedAt,
          deletedOperations,
          deletedJournalEvents,
          deletedArtifacts,
          deletedBindings,
          deletedRuns,
          retainedOperations,
          protectedOperations,
          compactedMaxSeq,
        },
        timestamp: compactedAt,
      });
    }
  });

  // Phase 2 (after COMMIT): best-effort identity-checked unlink of artifacts whose DB ownership
  // rows were atomically committed for eviction. A crash before COMMIT leaves files intact;
  // a crash after COMMIT preserves all 11 SQLite invariants (leaving at most inert unreferenced files).
  for (const owned of artifactsToUnlinkAfterCommit) {
    try {
      removeOwnedArtifact(owned);
    } catch {
      // Non-fatal post-commit filesystem error (e.g. ENOENT or EPERM): DB state is already consistent.
    }
  }

  // Phase 3 (outside transaction): WAL truncation checkpoint & optional VACUUM space reclamation.
  const totalDeleted =
    deletedOperations + deletedJournalEvents + deletedArtifacts + deletedBindings + deletedRuns;
  const walThreshold = normalizeNonNegativeInt(options.walCheckpointBytes, DEFAULT_WAL_CHECKPOINT_BYTES);
  let walCheckpointed = false;
  let vacuumed = false;

  const withBoundedBusyTimeout = <T>(ms: number, fn: () => T): T => {
    let prevTimeout: number | undefined;
    try {
      const timeoutRow = db.prepare('PRAGMA busy_timeout').get() as { timeout?: number } | undefined;
      if (typeof timeoutRow?.timeout === 'number' && Number.isFinite(timeoutRow.timeout)) {
        prevTimeout = timeoutRow.timeout;
      }
      db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(ms))};`);
      return fn();
    } finally {
      if (prevTimeout !== undefined) {
        try {
          db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(prevTimeout))};`);
        } catch {}
      }
    }
  };

  const tryTruncateWal = (): boolean => {
    try {
      // Bound synchronous checkpoint wait so a concurrent read observer cannot stall the event loop for seconds.
      const row = withBoundedBusyTimeout(
        50,
        () =>
          db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as
            | { busy?: number; log?: number; checkpointed?: number }
            | undefined,
      );
      return Number(row?.busy ?? 1) === 0;
    } catch {
      // Transient SQLITE_BUSY (e.g. concurrent read-only observer): keep compaction non-fatal.
      return false;
    }
  };

  if (options.checkpointWal !== false && (totalDeleted > 0 || beforeSizes.walBytes >= walThreshold)) {
    walCheckpointed = tryTruncateWal();
  }

  const vacuumPref = options.vacuum ?? 'auto';
  let shouldVacuum = vacuumPref === true;
  if (vacuumPref === 'auto' && dbPath !== null) {
    try {
      const pageCount = Number((db.prepare('PRAGMA page_count').get() as { page_count?: number })?.page_count ?? 0);
      const freelistCount = Number(
        (db.prepare('PRAGMA freelist_count').get() as { freelist_count?: number })?.freelist_count ?? 0,
      );
      const pageSize = Number((db.prepare('PRAGMA page_size').get() as { page_size?: number })?.page_size ?? 4096);
      const freeBytes = freelistCount * pageSize;
      shouldVacuum =
        (totalDeleted >= 200 && freelistCount > 0) ||
        (freeBytes >= 1024 * 1024 && pageCount > 0 && freelistCount / pageCount >= 0.25);
    } catch {
      shouldVacuum = false;
    }
  }

  if (shouldVacuum && dbPath !== null) {
    try {
      withBoundedBusyTimeout(50, () => {
        db.exec('VACUUM;');
      });
      vacuumed = true;
      walCheckpointed = tryTruncateWal() || walCheckpointed;
    } catch {
      // Non-fatal if another reader holds a snapshot lock.
    }
  }

  const afterSizes = measureDbFiles(dbPath);
  return {
    deletedOperations,
    deletedJournalEvents,
    deletedArtifacts,
    deletedBindings,
    deletedRuns,
    retainedOperations,
    protectedOperations,
    walCheckpointed,
    vacuumed,
    dbSizeBeforeBytes: beforeSizes.dbBytes,
    dbSizeAfterBytes: afterSizes.dbBytes,
    walSizeBeforeBytes: beforeSizes.walBytes,
    walSizeAfterBytes: afterSizes.walBytes,
  };
}

function toStringSet(values?: ReadonlySet<string> | readonly string[]): Set<string> {
  return values ? new Set(values) : new Set();
}
