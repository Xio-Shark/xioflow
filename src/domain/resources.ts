import type { ExecutionDomain } from '../domain.js';
import type { SqliteStore } from '../store/sqlite.js';
import { DuplicateOperationError, ResourceConflictError, type DomainBudget, type ResourceBudget } from '../types.js';

export class DomainResources {
  private readonly domain: Pick<ExecutionDomain, 'domainId' | 'allocateResources'>;
  private readonly store: SqliteStore;
  private readonly assertNotFenced: () => void;
  private readonly isFenced: () => boolean;
  private domainBudget?: DomainBudget;
  // 内存隔离表：resourceId -> operationId
  private inMemoryLockedResources: Map<string, string> = new Map();
  // 内存活跃操作（独立于资源租约，用于 domain:max_concurrent_ops）
  private inMemoryAllocatedOps: Set<string> = new Set();
  // 内存活跃操作预算
  private inMemoryBudgets: Map<string, ResourceBudget> = new Map();
  // FIFO 等待队列
  private waitQueue: Array<{
    operationId: string;
    resources: string[];
    budget?: ResourceBudget;
    resolve: () => void;
    reject: (err: any) => void;
    isCancelled?: () => boolean;
    startTime: number;
    maxWaitMs: number;
    timer?: NodeJS.Timeout;
  }> = [];

  constructor(
    domain: Pick<ExecutionDomain, 'domainId' | 'allocateResources'>,
    store: SqliteStore,
    assertNotFenced: () => void,
    isFenced: () => boolean,
  ) {
    this.domain = domain;
    this.store = store;
    this.assertNotFenced = assertNotFenced;
    this.isFenced = isFenced;
  }

  public setDomainBudget(budget: DomainBudget): void {
    this.domainBudget = budget;
  }

  public getDomainBudget(): DomainBudget | undefined {
    return this.domainBudget;
  }

  /**
   * 启动时优先重建隔离屏障 (Recovery-Before-Execution)
   */
  public rebuildIsolationFromStore(): void {
    this.inMemoryLockedResources.clear();
    this.inMemoryBudgets.clear();
    this.inMemoryAllocatedOps.clear();

    // 1. 读取持久化未释放的 resource_leases
    const leases = this.store.getPersistedResourceLeases(this.domain.domainId);
    for (const lease of leases) {
      this.inMemoryLockedResources.set(lease.resourceId, lease.operationId);
      if (lease.budget) {
        this.inMemoryBudgets.set(lease.operationId, lease.budget);
      }
    }

    // 2. 核对未终结操作声明的所有资源与活跃操作集合 (独立于 resource_leases)
    const unfinishedOps = this.store.getUnfinishedOperations(this.domain.domainId);
    for (const op of unfinishedOps) {
      this.inMemoryAllocatedOps.add(op.id);
      for (const res of op.requiredResources) {
        this.inMemoryLockedResources.set(res, op.id);
      }
      if (op.resourceBudget) {
        this.inMemoryBudgets.set(op.id, op.resourceBudget);
      }
    }

    // 工作区提交以 TX journal 为唯一持久真相；尚未结清的目标和重做源都必须先隔离。
    const roots = new Map<string, { root: string; forkRoot: string }>();
    const pending = new Map<string, string[]>();
    for (const event of this.store.getJournalEvents(this.domain.domainId)) {
      const p = event.payload;
      if (!event.type.startsWith('TX_') || typeof p.txId !== 'string') continue;
      if (event.type === 'TX_BEGUN') {
        roots.set(p.txId, { root: p.root as string, forkRoot: p.forkRoot as string });
      } else if (event.type === 'TX_COMMITTING') {
        const begun = roots.get(p.txId);
        const target = p.root ?? begun?.root;
        const source = p.sourceRoot ?? begun?.forkRoot;
        if (typeof target !== 'string' || typeof source !== 'string') {
          throw new Error(`Workspace transaction "${p.txId}" has incomplete commit isolation evidence`);
        }
        pending.set(p.txId, [...new Set([target, source])]);
      } else if (event.type === 'TX_COMMITTED' || event.type === 'TX_ABORTED') {
        pending.delete(p.txId);
      }
    }
    for (const [txId, protectedRoots] of pending) {
      const owner = `${txId}:apply`;
      const operation = this.store.getOperation(owner);
      if (operation) throw new DuplicateOperationError(owner, operation.status, operation.runId);
      for (const root of protectedRoots) {
        const resource = `workspace:write:${root}`;
        const existing = this.inMemoryLockedResources.get(resource);
        if (existing && existing !== owner) throw new ResourceConflictError(resource, existing, owner);
        this.inMemoryLockedResources.set(resource, owner);
      }
      this.inMemoryAllocatedOps.add(owner);
    }
  }

  public isResourceLocked(resourceId: string): boolean {
    return this.inMemoryLockedResources.has(resourceId);
  }

  public getResourceOwner(resourceId: string): string | undefined {
    return this.inMemoryLockedResources.get(resourceId);
  }

  public getAllocatedResources(): Map<string, string> {
    return new Map(this.inMemoryLockedResources);
  }

  private getActiveOperationIds(): Set<string> {
    const set = new Set<string>(this.inMemoryAllocatedOps);
    const unfinishedOps = this.store.getUnfinishedOperations(this.domain.domainId);
    for (const op of unfinishedOps) {
      set.add(op.id);
    }
    return set;
  }

  private diagnoseConflict(
    operationId: string,
    resources: string[],
    waitedDurationMs: number = 0,
    budget?: ResourceBudget
  ): ResourceConflictError {
    for (const res of resources) {
      const existingOwner = this.inMemoryLockedResources.get(res);
      if (existingOwner && existingOwner !== operationId) {
        return new ResourceConflictError(res, existingOwner, operationId, waitedDurationMs);
      }
    }

    // 资源当前空闲但已被更早的排队者预订：报出排在前面的那个操作
    for (const res of resources) {
      const earlier = this.waitQueue.find((item) => item.operationId !== operationId && item.resources.includes(res));
      if (earlier) {
        return new ResourceConflictError(res, earlier.operationId, operationId, waitedDurationMs);
      }
    }

    if (this.domainBudget && this.domainBudget.maxConcurrentOps) {
      const activeOps = this.getActiveOperationIds();
      if (activeOps.size >= this.domainBudget.maxConcurrentOps && !activeOps.has(operationId)) {
        const holder = Array.from(activeOps)[0] || 'domain-concurrency-cap';
        return new ResourceConflictError('domain:max_concurrent_ops', holder, operationId, waitedDurationMs);
      }
    }

    return new ResourceConflictError(resources[0] || 'domain:resource', 'unknown', operationId, waitedDurationMs);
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
    this.assertNotFenced();
    // 1. 检查资源冲突
    for (const res of resources) {
      const existingOwner = this.inMemoryLockedResources.get(res);
      // 注（N8）：现有持有人等于当前 opId 仅当同一调用内部阶段重入（如子操作或多阶段申请）时合法；
      // 在飞 opId 的重复提交已由 supervisor 入口守卫拦截，绝不可能在此被当作合法持有人放行。
      if (existingOwner && existingOwner !== operationId) {
        throw new ResourceConflictError(res, existingOwner, operationId, waitedDurationMs);
      }
    }

    // 2. 检查域级配额（并发数独立于 resource_leases）
    if (this.domainBudget && this.domainBudget.maxConcurrentOps) {
      const activeOps = this.getActiveOperationIds();
      if (
        activeOps.size >= this.domainBudget.maxConcurrentOps &&
        !activeOps.has(operationId)
      ) {
        const holder = Array.from(activeOps)[0] || 'domain-concurrency-cap';
        throw new ResourceConflictError('domain:max_concurrent_ops', holder, operationId, waitedDurationMs);
      }
    }

    this.inMemoryAllocatedOps.add(operationId);
    for (const res of resources) {
      this.inMemoryLockedResources.set(res, operationId);
    }
    if (budget) {
      this.inMemoryBudgets.set(operationId, budget);
    }
  }

  /**
   * 具备 FIFO 排队等待与诊断的异步资源分配 (P0-5, P0-13)
   */
  public async allocateResourcesWithWait(
    operationId: string,
    resources: string[],
    maxWaitMs: number = 0,
    budget?: ResourceBudget,
    isCancelled?: () => boolean
  ): Promise<void> {
    this.assertNotFenced();

    if (isCancelled && isCancelled()) {
      return;
    }

    const startTime = Date.now();

    // FIFO 公平只约束争用同一资源的请求（与 processWaitQueue 同一口径）：
    // 与排队者没有资源交集的新请求直接尝试分配，不被无关的队头阻塞，
    // 也不会因为"队列非空"被当成冲突拒绝（例如不申请任何资源的只读操作）。
    const queuedResources = new Set(this.waitQueue.flatMap((item) => item.resources));
    const overlapsQueue = resources.some((r) => queuedResources.has(r));
    if (!overlapsQueue) {
      try {
        this.domain.allocateResources(operationId, resources, 0, budget);
        return;
      } catch (err) {
        if (!(err instanceof ResourceConflictError)) {
          throw err;
        }
        if (maxWaitMs <= 0) {
          throw err;
        }
      }
    } else {
      // 与更早的排队者争用同一资源：若不愿等待则直接抛出诊断
      if (maxWaitMs <= 0) {
        throw this.diagnoseConflict(operationId, resources, 0, budget);
      }
    }

    // 必须入队等待 (严格 FIFO)
    return new Promise<void>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const item = {
        operationId,
        resources,
        budget,
        resolve: () => {
          if (timer) clearTimeout(timer);
          resolve();
        },
        reject: (err: any) => {
          if (timer) clearTimeout(timer);
          reject(err);
        },
        isCancelled,
        startTime,
        maxWaitMs,
        timer: undefined as NodeJS.Timeout | undefined,
      };

      timer = setTimeout(() => {
        const idx = this.waitQueue.indexOf(item);
        if (idx !== -1) {
          this.waitQueue.splice(idx, 1);
        }
        if (item.isCancelled && item.isCancelled()) {
          item.resolve();
          return;
        }
        const elapsed = Date.now() - item.startTime;
        const err = this.diagnoseConflict(item.operationId, item.resources, elapsed, item.budget);
        item.reject(err);
      }, maxWaitMs);

      item.timer = timer;
      this.waitQueue.push(item);
    });
  }

  /**
   * 取消在等待队列中的操作 (立即唤醒以完成取消协议)
   */
  public cancelWait(operationId: string): boolean {
    const idx = this.waitQueue.findIndex((item) => item.operationId === operationId);
    if (idx !== -1) {
      const item = this.waitQueue[idx];
      this.waitQueue.splice(idx, 1);
      if (item.timer) clearTimeout(item.timer);
      item.resolve();
      return true;
    }
    return false;
  }

  private processWaitQueue(): void {
    if (this.waitQueue.length === 0 || this.isFenced()) {
      return;
    }

    const reservedResources = new Set<string>();
    let concurrencyBlocked = false;

    let i = 0;
    while (i < this.waitQueue.length) {
      const item = this.waitQueue[i];

      // 1. 检查取消
      if (item.isCancelled && item.isCancelled()) {
        this.waitQueue.splice(i, 1);
        item.resolve();
        continue;
      }

      // 2. 检查是否与更早等待者的资源发生争抢
      const hasConflictWithEarlierWaiters = item.resources.some((r) => reservedResources.has(r));

      if (hasConflictWithEarlierWaiters || concurrencyBlocked) {
        for (const res of item.resources) {
          reservedResources.add(res);
        }
        i++;
        continue;
      }

      // 3. 尝试分配
      try {
        const elapsed = Date.now() - item.startTime;
        this.domain.allocateResources(item.operationId, item.resources, elapsed, item.budget);
        // 分配成功：移出等待队列并唤醒
        this.waitQueue.splice(i, 1);
        item.resolve();
      } catch (err) {
        if (err instanceof ResourceConflictError) {
          for (const res of item.resources) {
            reservedResources.add(res);
          }
          if (err.resourceId === 'domain:max_concurrent_ops') {
            concurrencyBlocked = true;
          }
          i++;
        } else {
          this.waitQueue.splice(i, 1);
          item.reject(err);
        }
      }
    }
  }

  /**
   * 内部私有资源释放（走代际栅栏并记录 RESOURCES_RELEASED 事件，§0.2 裁决 1 / N6）
   * @internal 仅供 supervisor、recovery engine 与 adjudicate 等内核内部组件调用
   */
  public internalReleaseResources(operationId: string, resources?: string[]): void {
    this.assertNotFenced();
    this.store.verifyEpochFencing(this.domain.domainId);

    const releasedList: string[] = [];

    if (resources && resources.length > 0) {
      const persisted = new Set(
        this.store.getPersistedResourceLeases(this.domain.domainId)
          .filter((lease) => lease.operationId === operationId)
          .map((lease) => lease.resourceId)
      );
      for (const res of resources) {
        if (this.inMemoryLockedResources.get(res) === operationId || persisted.has(res)) {
          this.inMemoryLockedResources.delete(res);
          this.store.releaseResourceLease(operationId, res);
          releasedList.push(res);
        }
      }
    } else {
      for (const [res, owner] of Array.from(this.inMemoryLockedResources.entries())) {
        if (owner === operationId) {
          this.inMemoryLockedResources.delete(res);
          releasedList.push(res);
        }
      }
      this.store.releaseResourceLease(operationId);
    }

    if (![...this.inMemoryLockedResources.values()].includes(operationId)) {
      this.inMemoryAllocatedOps.delete(operationId);
      this.inMemoryBudgets.delete(operationId);
    }

    this.store.recordEventAndTransitionState({
      domainId: this.domain.domainId,
      operationId,
      type: 'RESOURCES_RELEASED',
      payload: {
        operationId,
        resources: releasedList,
        releaseReason: 'kernel_release',
      },
      timestamp: new Date().toISOString(),
    });

    this.processWaitQueue();
  }

  /** Internal owners and registered operations also reserve their IDs before effects. */
  public assertOperationIdAvailable(opId: string): void {
    this.assertNotFenced();
    const existing = this.store.getOperation(opId);
    if (existing || this.inMemoryAllocatedOps.has(opId)) {
      throw new DuplicateOperationError(opId, existing?.status ?? 'allocated', existing?.runId ?? 'unknown');
    }
  }

  public close(): void {
    for (const item of this.waitQueue) {
      if (item.timer) clearTimeout(item.timer);
      item.reject(new Error(`Domain ${this.domain.domainId} closed while waiting for resources`));
    }
    this.waitQueue = [];
  }
}
