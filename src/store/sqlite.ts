import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from './migrations.js';
import type { EventEnvelope, EventEnvelopeInput } from './event-envelope.js';
import { callerLabel, crashpoint, crashpointsEnabled } from '../fault/crashpoint.js';
import {
  type Task,
  type Run,
  type Operation,
  type OperationResult,
  type OperationStatus,
  type KernelRunStatus,
  type TerminationReason,
  type ResourceLease,
  type JournalEvent,
  type OwnerRecord,
  type ResourceBudget,
  EpochFencedError,
  DomainLockedError,
  type SnapshotRef,
  type Capability,
  type ArtifactRecord,
  type RequestConfigSnapshot,
} from '../types.js';
import { assertRequestConfigSnapshot } from '../config/snapshot.js';
import * as artifacts from './sqlite-artifacts.js';
import * as capabilities from './sqlite-capabilities.js';
import {
  compactDomainJournal,
  type JournalCompactionOptions,
  type JournalCompactionResult,
} from './sqlite-compaction.js';
import * as journal from './sqlite-journal.js';
import * as operations from './sqlite-operations.js';
import * as runs from './sqlite-runs.js';

export type { JournalCompactionOptions, JournalCompactionResult } from './sqlite-compaction.js';

export class SqliteStore {
  private db: DatabaseSync;
  private currentEpoch: number | null = null;

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath);
    this.configurePragmas();
    this.initSchema();
  }

  private configurePragmas(): void {
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = FULL;');
  }

  private initSchema(): void {
    runMigrations(this.db);
  }

  private inTransaction = false;

  public transaction<T>(fn: () => T): T {
    if (this.inTransaction) {
      return fn();
    }
    // 崩溃点：事务提交前（整笔丢失）与提交后（已持久、内存后续动作未做）
    // Keep callers that open a transaction on SqliteStore so their crashpoint labels stay stable.
    const label = crashpointsEnabled ? `store:${callerLabel(2)}` : '';
    this.db.exec('BEGIN IMMEDIATE');
    this.inTransaction = true;
    try {
      const result = fn();
      crashpoint(`${label}:before-commit`);
      this.db.exec('COMMIT');
      crashpoint(`${label}:after-commit`);
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch (rollbackError) {
        throw new AggregateError([err, rollbackError], 'Transaction failed and rollback failed', { cause: err });
      }
      throw err;
    } finally {
      this.inTransaction = false;
    }
  }

  /**
   * Group Commit 批处理执行器：将并发到达的多笔写操作合并进单次外层事务（单次 WAL FULL fsync），
   * 每笔子操作使用独立 SAVEPOINT 隔离，单笔业务校验失败仅回滚自身而不连坐同批合法操作。
   */
  public runGroupCommitBatch<T>(
    items: ReadonlyArray<() => T>
  ): Array<{ ok: true; value: T } | { ok: false; error: unknown }> {
    if (items.length === 0) return [];
    if (this.inTransaction) {
      return items.map((fn) => {
        try {
          return { ok: true as const, value: fn() };
        } catch (error) {
          return { ok: false as const, error };
        }
      });
    }
    this.db.exec('BEGIN IMMEDIATE');
    this.inTransaction = true;
    try {
      const outcomes: Array<{ ok: true; value: T } | { ok: false; error: unknown }> = [];
      let anySucceeded = false;
      for (let i = 0; i < items.length; i++) {
        const sp = `xio_gc_${i}`;
        this.db.exec(`SAVEPOINT ${sp}`);
        try {
          const value = items[i]!();
          this.db.exec(`RELEASE SAVEPOINT ${sp}`);
          outcomes.push({ ok: true, value });
          anySucceeded = true;
        } catch (error) {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
          this.db.exec(`RELEASE SAVEPOINT ${sp}`);
          outcomes.push({ ok: false, error });
        }
      }
      if (anySucceeded) {
        this.db.exec('COMMIT');
      } else {
        this.db.exec('ROLLBACK');
      }
      return outcomes;
    } catch (commitError) {
      try {
        this.db.exec('ROLLBACK');
      } catch (rollbackError) {
        throw new AggregateError([commitError, rollbackError], 'Group commit and rollback both failed', {
          cause: commitError,
        });
      }
      throw commitError;
    } finally {
      this.inTransaction = false;
    }
  }

  /**
   * 触发代际栅栏，永久阻断后续所有写操作 (P0-11)
   */
  public fence(): void {
    this.currentEpoch = -1;
  }

  /**
   * @internal 仅供测试套件模拟跨代/代际穿透场景，严禁在生产运行时直接调用
   */
  public unsafeSetCurrentEpochForTesting(epoch: number | null): void {
    this.currentEpoch = epoch;
  }

  /**
   * @deprecated 请使用 unsafeSetCurrentEpochForTesting (@internal)
   */
  public setCurrentEpoch(epoch: number | null): void {
    this.unsafeSetCurrentEpochForTesting(epoch);
  }

  public getCurrentEpoch(): number | null {
    return this.currentEpoch;
  }

  public getOwner(domainId: string): OwnerRecord | null {
    const stmt = this.db.prepare('SELECT * FROM owners WHERE domain_id = ?');
    const row = stmt.get(domainId) as any;
    if (!row) return null;
    return {
      domainId: row.domain_id,
      ownerId: row.owner_id,
      epoch: Number(row.epoch),
      heartbeatAt: row.heartbeat_at,
      expiresAt: row.expires_at,
      hostname: row.hostname,
    };
  }

  public acquireOwnerLease(
    domainId: string,
    ownerId: string,
    hostname: string,
    ttlMs: number = 30000,
    force: boolean = false
  ): OwnerRecord {
    return this.transaction(() => {
      const existing = this.getOwner(domainId);
      const now = new Date();
      const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
      const nowStr = now.toISOString();

      let newEpoch = 1;
      if (!existing) {
        const stmt = this.db.prepare(`
          INSERT INTO owners (domain_id, owner_id, epoch, heartbeat_at, expires_at, hostname)
          VALUES (?, ?, ?, ?, ?, ?)
        `);
        stmt.run(domainId, ownerId, newEpoch, nowStr, expiresAt, hostname);
      } else {
        const isExpired = new Date(existing.expiresAt).getTime() <= now.getTime();
        const oldPid = Number(existing.ownerId.split('-')[1]) || 0;
        let isOldProcessAlive = false;
        if (existing.hostname === hostname && oldPid > 0) {
          try {
            process.kill(oldPid, 0);
            isOldProcessAlive = true;
          } catch (err: any) {
            isOldProcessAlive = err.code === 'EPERM';
          }
        } else if (existing.hostname !== hostname || oldPid === 0) {
          // 跨主机或未编码本地 PID 的所有者租约：存活受租约过期时间 expiresAt 保护
          isOldProcessAlive = !isExpired;
        }

        if (existing.ownerId === ownerId) {
          newEpoch = existing.epoch;
          const stmt = this.db.prepare(`
            UPDATE owners
            SET heartbeat_at = ?, expires_at = ?, hostname = ?
            WHERE domain_id = ? AND owner_id = ?
          `);
          stmt.run(nowStr, expiresAt, hostname, domainId, ownerId);
        } else if (force || isExpired || !isOldProcessAlive) {
          // 强制接管、租约已过期或旧进程已死亡，代际自增：epoch = epoch + 1
          newEpoch = existing.epoch + 1;
          const stmt = this.db.prepare(`
            UPDATE owners
            SET owner_id = ?, epoch = ?, heartbeat_at = ?, expires_at = ?, hostname = ?
            WHERE domain_id = ?
          `);
          stmt.run(ownerId, newEpoch, nowStr, expiresAt, hostname, domainId);
        } else {
          throw new DomainLockedError(domainId, oldPid, existing.heartbeatAt);
        }
      }

      this.currentEpoch = newEpoch;
      return {
        domainId,
        ownerId,
        epoch: newEpoch,
        heartbeatAt: nowStr,
        expiresAt,
        hostname,
      };
    });
  }

  public releaseOwnerLease(domainId: string, ownerId: string): void {
    const stmt = this.db.prepare(`
      UPDATE owners
      SET expires_at = ?
      WHERE domain_id = ? AND owner_id = ?
    `);
    stmt.run(new Date(0).toISOString(), domainId, ownerId);
  }

  public verifyEpochFencing(domainId: string): void {
    if (this.currentEpoch !== null) {
      const owner = this.getOwner(domainId);
      if (owner && owner.epoch !== this.currentEpoch) {
        throw new EpochFencedError(domainId, this.currentEpoch, owner.epoch);
      }
    }
  }

  public saveTask(task: Task): void {
    this.verifyEpochFencing(task.domainId);
    runs.saveTask(this.db, task);
  }

  public getTask(id: string): Task | null {
    return runs.getTask(this.db, id);
  }

  public getAllTasks(domainId?: string): Task[] {
    return runs.getAllTasks(this.db, domainId);
  }

  public saveRun(run: Run): void {
    runs.saveRun(this.db, this, run);
  }

  /** Bind the first request snapshot to a run without allowing later requests to rewrite it. */
  public bindRunConfigSnapshot(runId: string, snapshot: RequestConfigSnapshot): void {
    assertRequestConfigSnapshot(snapshot);
    this.transaction(() => {
      runs.bindRunConfigSnapshot(this.db, this, runId, snapshot);
    });
  }

  public getRun(id: string): Run | null {
    return runs.getRun(this.db, id);
  }

  public updateRunStatus(
    runId: string,
    status: KernelRunStatus,
    terminationReason?: TerminationReason,
    endedAt?: string
  ): void {
    this.transaction(() => {
      runs.updateRunStatus(this.db, this, runId, status, terminationReason, endedAt);
    });
  }

  /**
   * Run 完成协议：业务验收与执行事实分离
   */
  public reportRunSucceeded(runId: string): void {
    this.transaction(() => {
      runs.reportRunSucceeded(this, runId);
    });
  }

  public reportRunFailed(runId: string, reason: TerminationReason = 'completed'): void {
    this.transaction(() => {
      runs.reportRunFailed(this, runId, reason);
    });
  }

  public reportRunCancelled(runId: string, reason: TerminationReason = 'user_cancelled'): void {
    this.transaction(() => {
      runs.reportRunCancelled(this, runId, reason);
    });
  }

  public getActiveRuns(domainId: string): Run[] {
    return runs.getActiveRuns(this.db, domainId);
  }

  public getAllRuns(domainId?: string): Run[] {
    return runs.getAllRuns(this.db, domainId);
  }

  public registerOperationIntent(op: Operation, domainId: string): void {
    if (op.spawnGated !== undefined && typeof op.spawnGated !== 'boolean') {
      throw new TypeError('spawnGated must be a boolean when provided');
    }
    if (op.configSnapshot) assertRequestConfigSnapshot(op.configSnapshot);
    const run = this.getRun(op.runId);
    if (!run) {
      throw new Error(
        `Run "${op.runId}" is not registered in domain "${domainId}". ` +
          'Register the task and run first (store.saveTask() + store.saveRun()), then execute operations for that run.'
      );
    }

    if (run.status === 'succeeded' || run.status === 'failed' || run.status === 'cancelled' || run.status === 'indeterminate') {
      throw new Error(
        `Cannot register operation "${op.id}" for Run "${op.runId}" because the Run is already finalized with status "${run.status}".`
      );
    }

    this.transaction(() => {
      operations.registerOperationIntent(this.db, this, op, domainId);
    });
  }

  public recordPreIntentCancelledOperation(
    op: Operation,
    domainId: string,
    result: OperationResult
  ): void {
    if (op.configSnapshot) assertRequestConfigSnapshot(op.configSnapshot);
    const run = this.getRun(op.runId);
    if (!run) {
      throw new Error(
        `Run "${op.runId}" is not registered in domain "${domainId}". ` +
          'Register the task and run first (store.saveTask() + store.saveRun()), then execute operations for that run.'
      );
    }

    if (
      run.status === 'succeeded' ||
      run.status === 'failed' ||
      run.status === 'cancelled' ||
      run.status === 'indeterminate'
    ) {
      throw new Error(
        `Cannot register operation "${op.id}" for Run "${op.runId}" because the Run is already finalized with status "${run.status}".`
      );
    }

    this.transaction(() => {
      operations.recordPreIntentCancelledOperation(this.db, this, op, domainId, result);
    });
  }

  public updateOperationStatus(
    opId: string,
    status: OperationStatus,
    processIdentity?: Operation['processIdentity'],
    outputRef?: string
  ): void {
    this.transaction(() => {
      operations.updateOperationStatus(this.db, this, opId, status, processIdentity, outputRef);
    });
  }

  /** Persist additional crash-recovery facts without changing the operation state. */
  public updateRecoveryEvidence(opId: string, patch: Partial<NonNullable<Operation['recoveryEvidence']>>): void {
    this.transaction(() => {
      operations.updateRecoveryEvidence(this.db, this, opId, patch);
    });
  }

  public updateOperationResult(opId: string, result: OperationResult): void {
    this.transaction(() => {
      operations.updateOperationResult(this.db, this, opId, result);
    });
  }

  public recordOperationResult(
    opId: string,
    result: OperationResult,
    releaseResources: boolean = true
  ): void {
    this.transaction(() => {
      operations.recordOperationResult(this.db, this, opId, result, releaseResources);
    });
  }

  public recordReplay(
    domainId: string,
    opId: string,
    mode: 'joined' | 'recorded' | 'indeterminate',
    callingRunId: string
  ): void {
    operations.recordReplay(this, domainId, opId, mode, callingRunId);
  }

  public getOperation(id: string): (Operation & { domainId: string }) | null {
    return operations.getOperation(this.db, id);
  }

  public getOperationsByRun(runId: string): (Operation & { domainId: string })[] {
    return operations.getOperationsByRun(this.db, runId);
  }

  public getUnfinishedOperations(domainId: string): (Operation & { domainId: string })[] {
    return operations.getUnfinishedOperations(this.db, domainId);
  }

  public getAllOperations(domainId: string): (Operation & { domainId: string })[] {
    return operations.getAllOperations(this.db, domainId);
  }

  public getPersistedResourceLeases(domainId: string): (ResourceLease & { budget?: ResourceBudget })[] {
    return operations.getPersistedResourceLeases(this.db, domainId);
  }

  public releaseResourceLease(operationId: string, resourceId?: string): void {
    operations.releaseResourceLease(this.db, operationId, resourceId);
  }

  public recordEventAndTransitionState(event: Omit<JournalEvent, 'seq'>): number {
    this.verifyEpochFencing(event.domainId);
    return journal.recordEventAndTransitionState(this.db, event);
  }

  public recordEventEnvelope(event: EventEnvelopeInput): number {
    return journal.recordEventEnvelope(this, event);
  }

  public recordJournalEvent(event: Omit<JournalEvent, 'seq'>): number {
    return this.recordEventAndTransitionState(event);
  }

  public getJournalEvents(
    domainId: string,
    fromSeq: number = 0,
    toSeq: number = Number.MAX_SAFE_INTEGER,
    types?: readonly string[],
    filter?: { txId?: string; operationId?: string }
  ): JournalEvent[] {
    return journal.getJournalEvents(this.db, domainId, fromSeq, toSeq, types, filter);
  }

  public getJournalEvent(domainId: string, seq: number): JournalEvent | null {
    return journal.getJournalEvent(this.db, domainId, seq);
  }

  public getEventEnvelopes(
    domainId: string,
    fromSeq: number = 0,
    toSeq: number = Number.MAX_SAFE_INTEGER,
  ): EventEnvelope[] {
    return journal.getEventEnvelopes(this.db, domainId, fromSeq, toSeq);
  }

  public getEventsByRun(runId: string): JournalEvent[] {
    return journal.getEventsByRun(this.db, runId);
  }

  public getTransactionEvents(domainId: string, txId: string): JournalEvent[] {
    return journal.getTransactionEvents(this, domainId, txId);
  }

  public getOperationBinding(
    domainId: string,
    opId: string
  ): {
    domainId: string;
    opId: string;
    runId: string;
    programId: string;
    instructionId: string;
    opcode: string;
    fingerprint: string;
    createdAt: string;
  } | null {
    return journal.getOperationBinding(this.db, domainId, opId);
  }

  public hasInstructionBinding(
    domainId: string,
    runId: string,
    instructionId: string,
    opId: string
  ): boolean {
    return journal.hasInstructionBinding(this.db, domainId, runId, instructionId, opId);
  }

  public saveOperationBinding(record: {
    domainId: string;
    opId: string;
    runId: string;
    programId: string;
    instructionId: string;
    opcode: string;
    fingerprint: string;
    createdAt?: string;
  }): void {
    this.transaction(() => {
      journal.saveOperationBinding(this.db, this, record);
    });
  }

  public recordArtifact(record: ArtifactRecord): void {
    this.transaction(() => {
      this.verifyEpochFencing(record.domainId);
      artifacts.recordArtifact(this.db, record);
    });
  }

  public finalizeArtifact(
    domainId: string,
    identity: Pick<ArtifactRecord, 'path' | 'dev' | 'ino' | 'birthtimeNs'>,
    facts: { sha256: string; sizeBytes: number },
  ): void {
    this.transaction(() => {
      this.verifyEpochFencing(domainId);
      artifacts.finalizeArtifact(this.db, domainId, identity, facts);
    });
  }

  public markArtifactDeleted(
    domainId: string,
    identity: Pick<ArtifactRecord, 'path' | 'dev' | 'ino' | 'birthtimeNs'>,
    reason: string = 'pruned',
  ): void {
    this.transaction(() => {
      this.verifyEpochFencing(domainId);
      artifacts.markArtifactDeleted(this.db, domainId, identity, reason);
    });
  }

  public markArtifactUnknown(
    domainId: string,
    identity: Pick<ArtifactRecord, 'path' | 'dev' | 'ino' | 'birthtimeNs'>,
    reason: string = 'unreadable',
  ): void {
    this.transaction(() => {
      this.verifyEpochFencing(domainId);
      artifacts.markArtifactUnknown(this.db, domainId, identity, reason);
    });
  }

  public getArtifact(idOrPath: string, domainId?: string): ArtifactRecord | null {
    return artifacts.getArtifact(this.db, idOrPath, domainId);
  }

  public listArtifacts(domainId: string, states?: readonly ArtifactRecord['deletionState'][]): ArtifactRecord[] {
    return artifacts.listArtifacts(this.db, domainId, states);
  }

  public recordSnapshot(snapshot: SnapshotRef): void {
    this.verifyEpochFencing(snapshot.domainId);
    artifacts.recordSnapshot(this.db, snapshot);
  }

  public getSnapshot(id: string): SnapshotRef | null {
    return artifacts.getSnapshot(this.db, id);
  }

  public findSnapshotAtOrBefore(domainId: string, seq: number): SnapshotRef | null {
    return artifacts.findSnapshotAtOrBefore(this.db, domainId, seq);
  }

  public listSnapshots(domainId: string): SnapshotRef[] {
    return artifacts.listSnapshots(this.db, domainId);
  }

  public deleteSnapshot(id: string): void {
    artifacts.deleteSnapshot(this.db, id);
  }

  public recordCapability(capability: Capability): void {
    this.verifyEpochFencing(capability.domainId);
    capabilities.recordCapability(this.db, capability);
  }

  public getCapability(id: string): Capability | null {
    return capabilities.getCapability(this.db, id);
  }

  public listCapabilities(domainId: string): Capability[] {
    return capabilities.listCapabilities(this.db, domainId);
  }

  public revokeCapability(id: string, domainId: string, revokedAt: string): void {
    this.verifyEpochFencing(domainId);
    capabilities.revokeCapability(this.db, id, domainId, revokedAt);
  }

  public compactJournal(domainId: string, options?: JournalCompactionOptions): JournalCompactionResult {
    return compactDomainJournal(this.db, this, domainId, options);
  }

  public close(): void {
    this.db.close();
  }
}
