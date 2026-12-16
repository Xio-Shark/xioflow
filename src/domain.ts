import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pruneDomainArtifacts } from './domain/artifacts.js';
import * as capabilities from './domain/capabilities.js';
import { DomainResources } from './domain/resources.js';
import { IdleSleepCoordinator } from './driver/idle-sleep.js';
import { SqliteStore, type JournalCompactionOptions, type JournalCompactionResult } from './store/sqlite.js';
import type { PlatformDriver } from './driver/types.js';
import {
  DomainLockedError,
  ResourceConflictError,
  EpochFencedError,
  CapabilityViolationError,
  type DomainLockMetadata,
  type Operation,
  type ResourceLease,
  type OwnerRecord,
  type ResourceBudget,
  type DomainBudget,
  type TerminationReason,
  type AdjudicationRecord,
  type Task,
  type Run,
  type SnapshotDriver,
  type Capability,
  type CapabilityLimits,
  type CapabilityIssueRequest,
  type CapabilityScopeInput,
} from './types.js';

export { DomainLockedError, ResourceConflictError, EpochFencedError, type AdjudicationRecord, CapabilityViolationError };

export interface DomainStatus {
  domainId: string;
  domainPath: string;
  epoch: number;
  owner: OwnerRecord;
  tasks: Task[];
  runs: Run[];
  activeRuns: Run[];
  operations: (Operation & { domainId: string })[];
  unfinishedOperations: (Operation & { domainId: string })[];
  leases: (ResourceLease & { budget?: ResourceBudget })[];
}

export class ExecutionDomain {
  public readonly domainPath: string;
  public readonly domainId: string;
  private readonly lockFilePath: string;
  private store: SqliteStore;
  private lockFd: number | null = null;
  private ownerRecord!: OwnerRecord;
  private driver?: PlatformDriver;
  private readonly resources: DomainResources;
  private readonly idleSleep = new IdleSleepCoordinator();
  private heartbeatInterval: NodeJS.Timeout | null = null;
  private isFenced: boolean = false;

  private constructor(domainPath: string, domainId: string, lockFilePath: string, lockFd: number) {
    this.domainPath = domainPath;
    this.domainId = domainId;
    this.lockFilePath = lockFilePath;
    this.lockFd = lockFd;

    const dbPath = path.join(domainPath, 'domain.db');
    this.store = new SqliteStore(dbPath);
    const ownerId = `owner-${process.pid}-${Date.now()}`;
    this.ownerRecord = this.store.acquireOwnerLease(domainId, ownerId, os.hostname(), 60000);
    this.resources = new DomainResources(this, this.store, () => this.assertNotFenced(), () => this.isFenced);
    try {
      this.rebuildIsolationFromStore();
    } catch (error) {
      try { this.store.close(); }
      catch (closeError) { throw new AggregateError([error, closeError], 'Domain isolation rebuild and store cleanup both failed'); }
      throw error;
    }

    // 周期心跳续约租约 (每 10s 续约一次，TTL 60s)
    this.heartbeatInterval = setInterval(() => {
      try {
        if (!this.isClosed() && this.store && this.ownerRecord) {
          this.ownerRecord = this.store.acquireOwnerLease(
            this.domainId,
            this.ownerRecord.ownerId,
            os.hostname(),
            60000
          );
        }
      } catch (err) {
        this.isFenced = true;
        if (this.heartbeatInterval) {
          clearInterval(this.heartbeatInterval);
          this.heartbeatInterval = null;
        }
        try {
          this.store.fence();
        } catch {}
      }
    }, 10000);
    if (this.heartbeatInterval.unref) {
      this.heartbeatInterval.unref();
    }
  }

  public static acquire(domainPath: string, domainId: string = 'default'): ExecutionDomain {
    if (!fs.existsSync(domainPath)) {
      fs.mkdirSync(domainPath, { recursive: true });
    }

    const lockFilePath = path.join(domainPath, 'domain.lock');
    const dbPath = path.join(domainPath, 'domain.db');
    let fd: number | null = null;

    try {
      // 尝试独占创建锁文件
      fd = fs.openSync(lockFilePath, 'wx');
    } catch (err: any) {
      if (err.code === 'EEXIST') {
        // 锁文件已存在，读取元数据核验进程是否存活
        let lockMeta: DomainLockMetadata | null = null;
        try {
          const content = fs.readFileSync(lockFilePath, 'utf8');
          lockMeta = JSON.parse(content) as DomainLockMetadata;
        } catch {
          // 损坏的锁文件视为失效
        }

        if (lockMeta) {
          const isAlive = ExecutionDomain.checkProcessAlive(lockMeta.ownerPid);
          let leaseExpired = false;

          // 结合 owners 表判定租约是否过期 (P0-11)
          if (fs.existsSync(dbPath)) {
            try {
              const tempStore = new SqliteStore(dbPath);
              const owner = tempStore.getOwner(domainId);
              if (owner && new Date(owner.expiresAt).getTime() < Date.now()) {
                leaseExpired = true;
              }
              tempStore.close();
            } catch {}
          }

          if (isAlive && !leaseExpired) {
            throw new DomainLockedError(
              lockMeta.domainId,
              lockMeta.ownerPid,
              lockMeta.acquiredAt
            );
          }
        }

        // 旧进程已死亡或租约已过期，安全覆盖锁
        try {
          fs.unlinkSync(lockFilePath);
        } catch {}
        fd = fs.openSync(lockFilePath, 'wx');
      } else {
        throw err;
      }
    }

    const metadata: DomainLockMetadata = {
      domainId,
      ownerPid: process.pid,
      acquiredAt: new Date().toISOString(),
      hostname: os.hostname(),
    };

    fs.writeSync(fd, JSON.stringify(metadata, null, 2));

    try {
      return new ExecutionDomain(domainPath, domainId, lockFilePath, fd);
    } catch (ctorErr) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {}
        try {
          fs.unlinkSync(lockFilePath);
        } catch {}
      }
      throw ctorErr;
    }
  }

  private static checkProcessAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err: any) {
      return err.code === 'EPERM'; // 存在但无权限发送信号，也算存活
    }
  }

  public getOwnerRecord(): OwnerRecord {
    return this.ownerRecord;
  }

  public getEpoch(): number {
    return this.ownerRecord.epoch;
  }

  public setDomainBudget(budget: DomainBudget): void {
    this.resources.setDomainBudget(budget);
  }

  public getDomainBudget(): DomainBudget | undefined {
    return this.resources.getDomainBudget();
  }

  public get status(): DomainStatus {
    return this.getStatus();
  }

  public getStatus(): DomainStatus {
    return {
      domainId: this.domainId,
      domainPath: this.domainPath,
      epoch: this.getEpoch(),
      owner: this.getOwnerRecord(),
      tasks: this.store.getAllTasks(this.domainId),
      runs: this.store.getAllRuns(this.domainId),
      activeRuns: this.store.getActiveRuns(this.domainId),
      operations: this.store.getAllOperations(this.domainId),
      unfinishedOperations: this.store.getUnfinishedOperations(this.domainId),
      leases: this.store.getPersistedResourceLeases(this.domainId),
    };
  }

  /**
   * 启动时优先重建隔离屏障 (Recovery-Before-Execution)
   */
  public rebuildIsolationFromStore(): void {
    this.resources.rebuildIsolationFromStore();
  }

  public getStore(): SqliteStore {
    return this.store;
  }

  public isResourceLocked(resourceId: string): boolean {
    return this.resources.isResourceLocked(resourceId);
  }

  public getResourceOwner(resourceId: string): string | undefined {
    return this.resources.getResourceOwner(resourceId);
  }

  public getAllocatedResources(): Map<string, string> {
    return this.resources.getAllocatedResources();
  }

  public isDomainFenced(): boolean {
    return this.isFenced;
  }

  private assertNotFenced(): void {
    if (this.isFenced) {
      const owner = this.store.getOwner(this.domainId);
      throw new EpochFencedError(
        this.domainId,
        this.ownerRecord ? this.ownerRecord.epoch : 0,
        owner ? owner.epoch : -1
      );
    }
  }

  /**
   * 刷新租约心跳，若失败则触发代际栅栏与写凭证销毁
   */
  public renewHeartbeat(): void {
    try {
      if (!this.isClosed() && this.store && this.ownerRecord) {
        this.ownerRecord = this.store.acquireOwnerLease(
          this.domainId,
          this.ownerRecord.ownerId,
          os.hostname(),
          60000
        );
      }
    } catch (err) {
      this.isFenced = true;
      if (this.heartbeatInterval) {
        clearInterval(this.heartbeatInterval);
        this.heartbeatInterval = null;
      }
      try {
        this.store.fence();
      } catch {}
      throw err;
    }
  }

  /**
   * 申请占用资源（支持隔离检查与配额校验）
   */
  public allocateResources(
    operationId: string,
    resources: string[],
    waitedDurationMs: number = 0,
    budget?: ResourceBudget
  ): void {
    this.resources.allocateResources(operationId, resources, waitedDurationMs, budget);
  }

  /**
   * 具备 FIFO 排队等待与诊断的异步资源分配 (P0-5, P0-13)
   */
  public allocateResourcesWithWait(
    operationId: string,
    resources: string[],
    maxWaitMs: number = 0,
    budget?: ResourceBudget,
    isCancelled?: () => boolean
  ): Promise<void> {
    return this.resources.allocateResourcesWithWait(operationId, resources, maxWaitMs, budget, isCancelled);
  }

  /**
   * 取消在等待队列中的操作 (立即唤醒以完成取消协议)
   */
  public cancelWait(operationId: string): boolean {
    return this.resources.cancelWait(operationId);
  }

  public setDriver(driver: PlatformDriver): void {
    this.driver = driver;
  }

  public getDriver(): PlatformDriver | undefined {
    return this.driver;
  }

  private snapshotDriver?: SnapshotDriver;

  public setSnapshotDriver(driver: SnapshotDriver): void {
    this.snapshotDriver = driver;
  }

  public getSnapshotDriver(): SnapshotDriver | undefined {
    return this.snapshotDriver;
  }

  /**
   * 内部私有资源释放（走代际栅栏并记录 RESOURCES_RELEASED 事件，§0.2 裁决 1 / N6）
   * @internal 仅供 supervisor、recovery engine 与 adjudicate 等内核内部组件调用
   */
  public internalReleaseResources(operationId: string, resources?: string[]): void {
    this.resources.internalReleaseResources(operationId, resources);
  }

  /**
   * 人工裁决协议：对 indeterminate 状态进行有审计记录的唯一收口 (ARCHITECTURE §3.6 / P0-7)
   */
  public async adjudicate(
    opId: string,
    verdict: 'confirmed_stopped' | 'abandon_with_residuals',
    actor: string,
    note?: string,
    options?: { decision?: AdjudicationRecord['decision']; evidence?: string }
  ): Promise<AdjudicationRecord> {
    this.assertNotFenced();
    this.store.verifyEpochFencing(this.domainId);

    const op = this.store.getOperation(opId);
    if (!op) {
      throw new Error(`Operation "${opId}" not found`);
    }

    if (op.status !== 'done' || op.result?.status !== 'indeterminate') {
      throw new Error(
        `Cannot adjudicate operation "${opId}": status must be 'indeterminate' (current status: '${op.status}', result: '${op.result?.status}')`
      );
    }

    // 2. 事实补全：驱动再做一次身份核验与残留扫描
    const residualPids: number[] = [];
    const pid = op.processIdentity?.pid;
    const pgid = op.processIdentity?.pgid;

    // kill(0) 探活：ESRCH 才是"不存在"；EPERM 表示进程存在但无权发信号，必须当作存活
    const probeAlive = (target: number): boolean => {
      try {
        process.kill(target, 0);
        return true;
      } catch (err: any) {
        return err?.code === 'EPERM';
      }
    };
    let evidenceError: string | undefined;

    if (pid && probeAlive(pid)) {
      residualPids.push(pid);
    }

    if (pgid !== undefined) {
      if (this.driver && (this.driver as any).getGroupEvidence) {
        try {
          const members = await (this.driver as any).getGroupEvidence(pgid);
          for (const m of members) {
            if (!residualPids.includes(m.pid)) {
              residualPids.push(m.pid);
            }
          }
        } catch (err: any) {
          evidenceError = err?.message ?? String(err);
        }
      } else if (probeAlive(-pgid) && pid && !residualPids.includes(pid)) {
        residualPids.push(pid);
      }
    }

    // 残留扫描本身失败时无法证明"已停止"，不能放行 confirmed_stopped
    if (verdict === 'confirmed_stopped' && evidenceError !== undefined) {
      throw new Error(
        `Cannot adjudicate operation "${opId}" as 'confirmed_stopped': residual scan of process group ${pgid} failed: ${evidenceError}`
      );
    }

    if (verdict === 'confirmed_stopped' && residualPids.length > 0) {
      throw new Error(
        `Cannot adjudicate operation "${opId}" as 'confirmed_stopped': residual processes are still alive: [${residualPids.join(', ')}]. Use 'abandon_with_residuals' or ensure processes are terminated first.`
      );
    }

    const record: AdjudicationRecord = {
      operationId: opId,
      verdict,
      decision: options?.decision,
      actor,
      note,
      evidence: options?.evidence,
      residualPids: residualPids.length > 0 ? residualPids : undefined,
      decidedAt: new Date().toISOString(),
    };

    // 3. 事务提交：写入 AdjudicationRecord 与 journal 事件 OPERATION_ADJUDICATED
    this.store.recordEventAndTransitionState({
      domainId: this.domainId,
      runId: op.runId,
      operationId: opId,
      type: 'OPERATION_ADJUDICATED',
      payload: {
        ...record,
        processIdentity: op.processIdentity,
      },
      timestamp: record.decidedAt,
    });

    const updatedResult = {
      ...op.result,
      adjudication: record,
    };
    this.store.updateOperationResult(opId, updatedResult);

    // 释放租约 (走内部私有释放 API，带 epoch 栅栏与 RESOURCES_RELEASED 事件)
    this.internalReleaseResources(opId, op.requiredResources);

    return record;
  }

  /**
   * Run 完成与取消协议 (ARCHITECTURE §3.3)
   */
  public reportRunCancelled(runId: string, reason: TerminationReason = 'user_cancelled'): void {
    this.assertNotFenced();
    this.store.reportRunCancelled(runId, reason);
  }

  public reportRunSucceeded(runId: string): void {
    this.assertNotFenced();
    this.store.reportRunSucceeded(runId);
  }

  public reportRunFailed(runId: string, reason: TerminationReason = 'completed'): void {
    this.assertNotFenced();
    this.store.reportRunFailed(runId, reason);
  }

  /**
   * 意图登记协议：先持久化意图与占用，再允许驱动调用
   */
  public registerOperationIntent(op: Operation): void {
    this.assertOperationIdAvailable(op.id);
    // 1. 检查资源隔离
    this.allocateResources(op.id, op.requiredResources, 0, op.resourceBudget);

    // 2. 事务写入 SQLite
    try {
      this.store.registerOperationIntent(op, this.domainId);
    } catch (err) {
      // 写入失败回滚内存状态
      this.internalReleaseResources(op.id, op.requiredResources);
      throw err;
    }
  }

  /** Internal owners and registered operations also reserve their IDs before effects. */
  public assertOperationIdAvailable(opId: string): void {
    this.resources.assertOperationIdAvailable(opId);
  }

  /**
   * 产物回收防线 (ARCHITECTURE §4.3 / N7)
   * 只回收已终态且未被引用的产物，严格拒绝回收未终结或 indeterminate 状态的产物。
   */
  public pruneArtifacts(filter?: { olderThanMs?: number; prefix?: string; nowMs?: number }): {
    deleted: string[];
    retained: string[];
  } {
    this.assertNotFenced();
    return pruneDomainArtifacts(this.store, this.domainPath, this.domainId, filter);
  }

  /**
   * Acquire a reference-counted OS idle-sleep guard while long-horizon work or waits are active.
   * Returned release callback is idempotent; any remaining guards release on `close()`.
   */
  public acquireIdleSleepGuard(reason?: string): () => void {
    if (this.isClosed()) {
      return () => {};
    }
    return this.idleSleep.acquire(reason);
  }

  /**
   * Crash-consistent SQLite journal & historical operation compaction with WAL checkpointing.
   * Strictly preserves active operations, unadjudicated indeterminate records/leases/artifacts,
   * unsettled TX_COMMITTING barriers, live snapshots, and the configured `opId` replay window.
   */
  public compactJournal(options?: JournalCompactionOptions): JournalCompactionResult {
    this.assertNotFenced();
    return this.store.compactJournal(this.domainId, options);
  }

  private assertCapabilityNotFenced(): void {
    if (this.isFenced) {
      throw new EpochFencedError(this.domainId, this.ownerRecord.epoch, this.ownerRecord.epoch);
    }
  }

  /**
   * Issue a v1 capability. The three-argument form remains a 0.x compatibility
   * API; the object form emits a `cap:` reference and carries the complete v1
   * policy, scope and limit record.
   */
  public issueCapability(scope: CapabilityScopeInput, actor: string, ttlMs: number): Capability;
  public issueCapability(request: CapabilityIssueRequest): Capability;
  public issueCapability(
    scopeOrRequest: CapabilityScopeInput | CapabilityIssueRequest,
    actor?: string,
    ttlMs?: number,
  ): Capability {
    this.assertCapabilityNotFenced();
    return capabilities.issueCapability(this, this.store, scopeOrRequest, actor, ttlMs);
  }

  /**
   * Attenuate a capability. Every v1 scope and limit is a subset of its parent;
   * the parent policy version and expiry remain an upper bound.
   */
  public attenuate(
    capId: string,
    narrowerScope: CapabilityScopeInput,
    actor: string,
    ttlOrOptions?: number | {
      ttlMs?: number;
      policyVersion?: string;
      reason?: string;
      limits?: Partial<CapabilityLimits>;
    },
  ): Capability {
    this.assertCapabilityNotFenced();
    return capabilities.attenuate(this, this.store, capId, narrowerScope, actor, ttlOrOptions);
  }

  /**
   * 撤销 Capability
   */
  public revokeCapability(capId: string, actor: string): void {
    this.assertCapabilityNotFenced();
    capabilities.revokeCapability(this.store, this.domainId, capId, actor);
  }

  public getCapability(capId: string): Capability | null {
    return this.store.getCapability(capId);
  }

  public checkCapabilityAdmission(options: {
    capabilityId: string;
    requiredResources?: string[];
    mutationRoots?: string[];
    opcode?: string;
    workspace?: string;
    secretRefs?: string[];
    requestedLimits?: Partial<CapabilityLimits>;
    policyVersion?: string;
    runId?: string;
    opId?: string;
  }) {
    return capabilities.admitCapability(this, this.store, options);
  }

  public isClosed(): boolean {
    return this.lockFd === null;
  }

  public close(): void {
    this.idleSleep.close();
    this.resources.close();

    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }

    if (this.store && this.ownerRecord) {
      try {
        this.store.releaseOwnerLease(this.domainId, this.ownerRecord.ownerId);
      } catch {}
    }

    if (this.store) {
      try {
        this.store.close();
      } catch {}
    }

    if (this.lockFd !== null) {
      try {
        fs.closeSync(this.lockFd);
      } catch {}
      this.lockFd = null;
    }

    if (fs.existsSync(this.lockFilePath)) {
      try {
        // 仅在自己持有时移除
        const content = fs.readFileSync(this.lockFilePath, 'utf8');
        const meta = JSON.parse(content);
        if (meta.ownerPid === process.pid) {
          fs.unlinkSync(this.lockFilePath);
        }
      } catch {}
    }
  }
}
