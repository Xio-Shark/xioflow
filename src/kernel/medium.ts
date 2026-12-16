import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  recordArtifactDeleted,
  removeOwnedArtifact,
  type OwnedArtifact,
} from '../artifacts.js';
import { LandlockConfinementDriver } from '../confinement/index.js';
import { ExecutionDomain } from '../domain.js';
import { NodePlatformDriver } from '../driver/node-driver.js';
import { ReaperPlatformDriver } from '../driver/reaper-driver.js';
import type { PlatformDriver } from '../driver/types.js';
import { RecoveryEngine } from '../recovery/engine.js';
import { GitShadowSnapshotDriver } from '../snapshot/git-shadow.js';
import { domainCoordination } from '../supervisor/domain-coordination.js';
import { ProcessSupervisor } from '../supervisor/supervisor.js';
import type { JournalCompactionResult } from '../types.js';
import { evaluateConditionUntil } from './medium-await.js';
import { MediumBlobStore } from './medium-blob.js';
import {
  runExec,
  settleBackgroundProcess,
  type BackgroundManagedProcess,
  type InFlightBackgroundSpawn,
} from './medium-exec.js';
import { dirSizeBytes } from './medium-helpers.js';
import { runDirectCasTx, runIsolatedShadowTx } from './medium-vfs.js';
import { SessionView, type SessionViewOptions } from './session-view.js';
import type {
  AdjudicateSyscallRequest,
  AdjudicateSyscallResult,
  AwaitCondition,
  AwaitSyscallRequest,
  AwaitSyscallResult,
  BlobSyscallRequest,
  BlobSyscallResult,
  ExecSyscallRequest,
  ExecSyscallResult,
  KernelCompactionPolicy,
  KernelMemoryBounds,
  KernelPruneOptions,
  KernelPruneResult,
  ManagedProcessSummary,
  ObserveSyscallRequest,
  ObserveSyscallResult,
  OsMedium,
  VfsTxSyscallRequest,
  VfsTxSyscallResult,
} from './syscalls.js';

const execFileAsync = promisify(execFile);
const DEFAULT_PRUNE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_NODE_TIMER_MS = 2_147_483_647;

function maxConditionTimerMs(cond: AwaitCondition): number | undefined {
  if (cond.kind === 'timer') {
    return typeof cond.durationMs === 'number' && Number.isFinite(cond.durationMs) && cond.durationMs >= 0
      ? cond.durationMs
      : undefined;
  }
  if (cond.kind === 'any' || cond.kind === 'all') {
    let max: number | undefined;
    for (const sub of cond.conditions) {
      const subMax = maxConditionTimerMs(sub);
      if (subMax !== undefined && (max === undefined || subMax > max)) {
        max = subMax;
      }
    }
    return max;
  }
  return undefined;
}
const MAX_RETAINED_SESSIONS = 256;
const DEFAULT_AUTO_COMPACT_EVERY_OPS = 250;
const DEFAULT_MIN_RETAINED_OPS = 256;
const DEFAULT_MAX_RETAINED_OPS = 2000;
const DEFAULT_MAX_NON_OP_EVENTS = 1000;
const DEFAULT_WAL_CHECKPOINT_BYTES = 4 * 1024 * 1024;

export interface KernelMediumOptions {
  workspaceRoot: string;
  domainPath?: string;
  domainId?: string;
  domain?: ExecutionDomain;
  driver?: PlatformDriver;
  supervisor?: ProcessSupervisor;
  ownsDomain?: boolean;
  compaction?: KernelCompactionPolicy;
  limits?: KernelMemoryBounds;
}

export function defaultDomainPathForWorkspace(workspaceRoot: string): string {
  const realRoot = fs.realpathSync(workspaceRoot);
  const hash = crypto.createHash('sha256').update(realRoot).digest('hex').slice(0, 16);
  const home = process.env.XIOFLOW_RUNTIME_HOME || path.join(process.env.HOME || '/tmp', '.xioflow');
  return path.join(home, 'domains', hash);
}

export class KernelMedium implements OsMedium {
  public readonly workspaceRoot: string;
  public readonly domain: ExecutionDomain;
  public readonly driver: PlatformDriver;
  public readonly supervisor: ProcessSupervisor;
  private readonly ownsDomain: boolean;
  private readonly blobs: MediumBlobStore;
  private readonly forksDir: string;
  private readonly maxRetainedSessions: number;
  private readonly maxExitedBackgroundProcs?: number;
  private readonly sessionViewOptions: SessionViewOptions;
  private readonly compactionPolicy: Required<KernelCompactionPolicy>;
  private readonly sessions = new Map<string, SessionView>();
  private readonly backgroundProcs = new Map<string, BackgroundManagedProcess>();
  private readonly inFlightBackgroundSpawns = new Map<string, InFlightBackgroundSpawn>();
  private readonly inFlightVfsTxs = new Set<Promise<unknown>>();
  private readonly activeForkTxIds = new Set<string>();
  private readonly activeForkDirNames = new Set<string>();
  private readonly closeAbortController = new AbortController();
  private readonly idleSleepReleaseFns = new Set<() => void>();
  private readonly taskId: string;
  private activeRunId: string;
  private runSeq = 0;
  private workspaceLockChain: Promise<void> = Promise.resolve();
  private opSeq = 0;
  private opsSinceLastCompaction = 0;
  private autoCompactionCount = 0;
  private lastAutoCompaction?: JournalCompactionResult;
  private pendingAutoCompact: NodeJS.Immediate | null = null;
  private closing = false;
  private closed = false;
  private closePromise?: Promise<void>;

  public static async open(
    workspaceRoot: string,
    options?: Omit<KernelMediumOptions, 'workspaceRoot'>,
  ): Promise<KernelMedium> {
    const realWorkspace = fs.realpathSync(workspaceRoot);
    const driver =
      options?.driver ??
      (ReaperPlatformDriver.isAvailable() ? new ReaperPlatformDriver() : new NodePlatformDriver());
    if (process.platform === 'linux') {
      await LandlockConfinementDriver.probe();
    }
    const ownsDomain = options?.domain === undefined && options?.ownsDomain !== false;
    const domainPath = options?.domainPath ?? defaultDomainPathForWorkspace(realWorkspace);
    const domainId =
      options?.domainId ??
      `ws-${crypto.createHash('sha256').update(realWorkspace).digest('hex').slice(0, 12)}`;
    const domain = options?.domain ?? ExecutionDomain.acquire(domainPath, domainId);
    if (ownsDomain) {
      const recovery = new RecoveryEngine(domain, driver);
      await recovery.recover();
    }
    const supervisor = options?.supervisor ?? new ProcessSupervisor(domain, driver, new GitShadowSnapshotDriver());
    return new KernelMedium({
      workspaceRoot: realWorkspace,
      domain,
      driver,
      supervisor,
      ownsDomain,
      compaction: options?.compaction,
      limits: options?.limits,
    });
  }

  constructor(
    options: Required<Pick<KernelMediumOptions, 'workspaceRoot' | 'domain' | 'driver' | 'supervisor'>> & {
      ownsDomain?: boolean;
      compaction?: KernelCompactionPolicy;
      limits?: KernelMemoryBounds;
    },
  ) {
    this.workspaceRoot = fs.realpathSync(options.workspaceRoot);
    this.domain = options.domain;
    this.driver = options.driver;
    this.supervisor = options.supervisor;
    this.ownsDomain = options.ownsDomain ?? false;
    this.maxRetainedSessions = Math.max(1, options.limits?.maxRetainedSessions ?? MAX_RETAINED_SESSIONS);
    this.maxExitedBackgroundProcs =
      options.limits?.maxExitedBackgroundProcs !== undefined
        ? Math.max(0, Math.floor(options.limits.maxExitedBackgroundProcs))
        : undefined;
    this.sessionViewOptions = {
      ...(options.limits?.maxTrackedFilesPerSession !== undefined
        ? { maxTrackedFiles: options.limits.maxTrackedFilesPerSession }
        : {}),
      ...(options.limits?.maxExcerptBytesPerSession !== undefined
        ? { maxTotalExcerptBytes: options.limits.maxExcerptBytesPerSession }
        : {}),
    };
    const rawMaxRetained =
      options.compaction?.maxRetainedOperations === Infinity
        ? Infinity
        : options.compaction?.maxRetainedOperations !== undefined && Number.isFinite(options.compaction.maxRetainedOperations)
          ? Math.max(0, Math.floor(options.compaction.maxRetainedOperations))
          : DEFAULT_MAX_RETAINED_OPS;
    const minRetained =
      options.compaction?.minRetainedOperations !== undefined && Number.isFinite(options.compaction.minRetainedOperations)
        ? Math.max(0, Math.floor(options.compaction.minRetainedOperations))
        : Math.min(DEFAULT_MIN_RETAINED_OPS, rawMaxRetained);
    const maxRetained = rawMaxRetained === Infinity ? Infinity : Math.max(minRetained, rawMaxRetained);
    this.compactionPolicy = {
      auto: options.compaction?.auto ?? true,
      triggerEveryOps: Math.max(1, options.compaction?.triggerEveryOps ?? DEFAULT_AUTO_COMPACT_EVERY_OPS),
      minRetainedOperations: minRetained,
      maxRetainedOperations: maxRetained,
      maxAgeMs: Math.max(0, options.compaction?.maxAgeMs ?? DEFAULT_PRUNE_MAX_AGE_MS),
      maxRetainedNonOpEvents: Math.max(
        0,
        options.compaction?.maxRetainedNonOpEvents ?? DEFAULT_MAX_NON_OP_EVENTS,
      ),
      walCheckpointBytes: Math.max(0, options.compaction?.walCheckpointBytes ?? DEFAULT_WAL_CHECKPOINT_BYTES),
      vacuum: options.compaction?.vacuum ?? 'auto',
      protectedEventTypes: options.compaction?.protectedEventTypes
        ? Array.from(options.compaction.protectedEventTypes)
        : [],
      preserveLatestEventTypes: options.compaction?.preserveLatestEventTypes
        ? Array.from(options.compaction.preserveLatestEventTypes)
        : [],
    };
    const blobsDirRaw = path.join(this.domain.domainPath, 'blobs');
    const forksDirRaw = path.join(this.domain.domainPath, 'forks');
    fs.mkdirSync(blobsDirRaw, { recursive: true, mode: 0o700 });
    fs.mkdirSync(forksDirRaw, { recursive: true, mode: 0o700 });
    this.blobs = new MediumBlobStore(fs.realpathSync(blobsDirRaw), {
      ...(options.limits?.maxBlobIndexEntries !== undefined
        ? { maxIndexEntries: options.limits.maxBlobIndexEntries }
        : {}),
    });
    this.forksDir = fs.realpathSync(forksDirRaw);

    const store = this.domain.getStore();
    const epoch = store.getCurrentEpoch();
    this.taskId = `medium-task-${this.domain.domainId}`;
    this.activeRunId = `medium-run-e${epoch}`;
    if (!store.getTask(this.taskId)) {
      store.saveTask({
        id: this.taskId,
        domainId: this.domain.domainId,
        name: 'os-medium',
        createdAt: new Date().toISOString(),
      });
    }
    this.ensureActiveRunId();
  }

  /**
   * Ensure the medium always submits new intents under an active (non-terminal) Run.
   * When an individual operation becomes `indeterminate`, its Run transitions to `indeterminate`
   * and its exclusive leases remain retained until adjudicated; rotating to a fresh Run keeps
   * unrelated operations and post-adjudication work unblocked.
   */
  public ensureActiveRunId(): string {
    const store = this.domain.getStore();
    const current = store.getRun(this.activeRunId);
    if (current && (current.status === 'queued' || current.status === 'starting' || current.status === 'running')) {
      return this.activeRunId;
    }
    const epoch = store.getCurrentEpoch();
    if (!current) {
      store.saveRun({
        id: this.activeRunId,
        taskId: this.taskId,
        domainId: this.domain.domainId,
        owner: 'kernel-medium',
        status: 'running',
        startedAt: new Date().toISOString(),
      });
      return this.activeRunId;
    }
    let nextRunId: string;
    do {
      this.runSeq += 1;
      nextRunId = `medium-run-e${epoch}-r${this.runSeq}`;
    } while (store.getRun(nextRunId));
    store.saveRun({
      id: nextRunId,
      taskId: this.taskId,
      domainId: this.domain.domainId,
      owner: 'kernel-medium',
      status: 'running',
      startedAt: new Date().toISOString(),
    });
    this.activeRunId = nextRunId;
    return this.activeRunId;
  }

  public getSession(sessionId: string = 'default'): SessionView {
    let view = this.sessions.get(sessionId);
    if (view) {
      // Refresh LRU insertion order
      this.sessions.delete(sessionId);
      this.sessions.set(sessionId, view);
      return view;
    }
    view = new SessionView(this.workspaceRoot, sessionId, this.sessionViewOptions);
    this.sessions.set(sessionId, view);
    if (this.sessions.size > this.maxRetainedSessions) {
      for (const candidate of this.sessions.keys()) {
        if (candidate === 'default' || candidate === sessionId) continue;
        this.sessions.delete(candidate);
        if (this.sessions.size <= this.maxRetainedSessions) break;
      }
      if (this.sessions.size > this.maxRetainedSessions) {
        for (const candidate of this.sessions.keys()) {
          if (candidate === sessionId) continue;
          this.sessions.delete(candidate);
          if (this.sessions.size <= this.maxRetainedSessions) break;
        }
      }
    }
    return view;
  }

  public getMemoryStats(): {
    sessions: number;
    backgroundProcs: number;
    blobIndexEntries: number;
    activeForks: number;
    autoCompactions: number;
    lastAutoCompaction?: JournalCompactionResult;
  } {
    return {
      sessions: this.sessions.size,
      backgroundProcs: this.backgroundProcs.size,
      blobIndexEntries: this.blobs.getIndexSize(),
      activeForks: this.activeForkTxIds.size,
      autoCompactions: this.autoCompactionCount,
      ...(this.lastAutoCompaction ? { lastAutoCompaction: this.lastAutoCompaction } : {}),
    };
  }

  private collectProtectedOpIds(): Set<string> {
    const protectedOps = new Set<string>();
    for (const [opId, bg] of this.backgroundProcs.entries()) {
      if (bg.status === 'running' || bg.indeterminate) {
        protectedOps.add(opId);
      }
    }
    for (const opId of this.inFlightBackgroundSpawns.keys()) {
      protectedOps.add(opId);
    }
    for (const opId of domainCoordination(this.domain).activeOperations.keys()) {
      protectedOps.add(opId);
    }
    return protectedOps;
  }

  private onOperationCompleted(): void {
    if (!this.compactionPolicy.auto || this.closing || this.closed) return;
    this.opsSinceLastCompaction += 1;
    if (this.opsSinceLastCompaction < this.compactionPolicy.triggerEveryOps) return;
    if (this.pendingAutoCompact) return;
    this.opsSinceLastCompaction = 0;
    this.pendingAutoCompact = setImmediate(() => {
      this.pendingAutoCompact = null;
      if (this.closing || this.closed || this.domain.isClosed() || this.domain.isDomainFenced()) {
        return;
      }
      try {
        const res = this.domain.compactJournal({
          maxAgeMs: this.compactionPolicy.maxAgeMs,
          minRetainedOperations: this.compactionPolicy.minRetainedOperations,
          maxRetainedOperations: this.compactionPolicy.maxRetainedOperations,
          maxRetainedNonOpEvents: this.compactionPolicy.maxRetainedNonOpEvents,
          walCheckpointBytes: this.compactionPolicy.walCheckpointBytes,
          vacuum: this.compactionPolicy.vacuum,
          protectedEventTypes: this.compactionPolicy.protectedEventTypes,
          preserveLatestEventTypes: this.compactionPolicy.preserveLatestEventTypes,
          protectedOpIds: this.collectProtectedOpIds(),
          protectedTxIds: this.activeForkTxIds,
          pruneEvictedArtifacts: true,
        });
        this.autoCompactionCount += 1;
        this.lastAutoCompaction = res;
      } catch {
        // Auto-compaction must never disrupt live syscalls (e.g., transient SQLITE_BUSY or fencing).
      }
    });
    this.pendingAutoCompact.unref?.();
  }

  public dropSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  public hasActiveWork(): boolean {
    if (this.activeForkTxIds.size > 0 || this.inFlightBackgroundSpawns.size > 0 || this.inFlightVfsTxs.size > 0) {
      return true;
    }
    for (const bg of this.backgroundProcs.values()) {
      if (bg.status === 'running') return true;
    }
    return false;
  }

  private nextId(prefix: string): string {
    this.opSeq += 1;
    return `${prefix}-${this.domain.getStore().getCurrentEpoch()}-${Date.now().toString(36)}-${this.opSeq}`;
  }

  private async withWorkspaceLock<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const prev = this.workspaceLockChain;
    this.workspaceLockChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  public exec(req: ExecSyscallRequest): Promise<ExecSyscallResult> {
    return runExec(this, req, {
      forksDir: this.forksDir,
      ensureActiveRunId: () => this.ensureActiveRunId(),
      blobs: this.blobs,
      backgroundProcs: this.backgroundProcs,
      inFlightBackgroundSpawns: this.inFlightBackgroundSpawns,
      maxExitedBackgroundProcs: this.maxExitedBackgroundProcs,
      nextId: () => this.nextId('exec'),
      isClosed: () => this.closing || this.closed,
      onOperationCompleted: () => this.onOperationCompleted(),
    });
  }

  public async await(req: AwaitSyscallRequest): Promise<AwaitSyscallResult> {
    if (this.closing || this.closed) {
      throw new Error('KernelMedium is closed');
    }
    const inferredTimerMs = maxConditionTimerMs(req.condition);
    const defaultTimeoutMs =
      req.condition.kind === 'timer'
        ? (inferredTimerMs ?? 15_000)
        : Math.max(15_000, inferredTimerMs ?? 0);
    const timeoutMs = req.timeoutMs ?? defaultTimeoutMs;
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_NODE_TIMER_MS) {
      throw new RangeError(`timeoutMs must be a finite number between 0 and ${MAX_NODE_TIMER_MS}`);
    }
    const session = this.getSession(req.sessionId);
    const pollIntervalMs = Math.max(15, Math.min(500, req.pollIntervalMs ?? 40));
    const startMs = Date.now();
    const deadline = startMs + timeoutMs;

    const linked = new AbortController();
    const onCloseAbort = () => linked.abort(this.closeAbortController.signal.reason);
    const onReqAbort = () => linked.abort(req.signal?.reason);
    if (this.closeAbortController.signal.aborted || req.signal?.aborted) {
      linked.abort();
    } else {
      this.closeAbortController.signal.addEventListener('abort', onCloseAbort, { once: true });
      req.signal?.addEventListener('abort', onReqAbort, { once: true });
    }

    try {
      const evalResult = await evaluateConditionUntil(
        {
          backgroundProcs: this.backgroundProcs,
          domain: this.domain,
          getSession: () => this.getSession(req.sessionId),
        },
        req.condition,
        deadline,
        pollIntervalMs,
        startMs,
        linked.signal,
      );
      return {
        ...evalResult,
        staleReads: session.checkStaleReads(),
      };
    } finally {
      this.closeAbortController.signal.removeEventListener('abort', onCloseAbort);
      req.signal?.removeEventListener('abort', onReqAbort);
    }
  }

  public async vfs_tx(req: VfsTxSyscallRequest): Promise<VfsTxSyscallResult> {
    if (this.closing || this.closed) {
      throw new Error('KernelMedium is closed');
    }
    const session = this.getSession(req.sessionId);
    const txId = req.txId ?? this.nextId('tx');
    const startMs = Date.now();
    const mutations = req.mutations ?? [];
    const useIsolated =
      req.isolated === true || Boolean(req.branchCmd) || Boolean(req.serviceCmd) || req.commit === false;

    const context = {
      workspaceRoot: this.workspaceRoot,
      forksDir: this.forksDir,
      domain: this.domain,
      driver: this.driver,
      ensureActiveRunId: () => this.ensureActiveRunId(),
      isForkActive: (id: string, dirName?: string) =>
        this.activeForkTxIds.has(id) || (dirName !== undefined && this.activeForkDirNames.has(dirName)),
      trackActiveFork: (id: string, dirName?: string) => {
        this.activeForkTxIds.add(id);
        this.activeForkDirNames.add(dirName ?? id);
      },
      untrackActiveFork: (id: string, dirName?: string) => {
        this.activeForkTxIds.delete(id);
        this.activeForkDirNames.delete(dirName ?? id);
      },
      supervisor: this.supervisor,
      exec: (request: ExecSyscallRequest) =>
        runExec(this, request, {
          forksDir: this.forksDir,
          ensureActiveRunId: () => this.ensureActiveRunId(),
          blobs: this.blobs,
          backgroundProcs: this.backgroundProcs,
          inFlightBackgroundSpawns: this.inFlightBackgroundSpawns,
          maxExitedBackgroundProcs: this.maxExitedBackgroundProcs,
          nextId: () => this.nextId('exec'),
          isClosed: () => this.closed,
          onOperationCompleted: () => this.onOperationCompleted(),
        }),
      withWorkspaceLock: <T>(fn: () => Promise<T>) => this.withWorkspaceLock(fn),
    };
    const txPromise = useIsolated
      ? runIsolatedShadowTx(context, txId, session, req, startMs)
      : this.withWorkspaceLock(() => runDirectCasTx(context, txId, session, req, mutations, startMs));
    this.inFlightVfsTxs.add(txPromise);
    try {
      return await txPromise;
    } finally {
      this.inFlightVfsTxs.delete(txPromise);
      this.onOperationCompleted();
    }
  }

  public async blob(req: BlobSyscallRequest): Promise<BlobSyscallResult> {
    if (this.closing || this.closed) {
      throw new Error('KernelMedium is closed');
    }
    const session = this.getSession(req.sessionId);
    return this.blobs.access(req, session, this.workspaceRoot, this.domain.domainPath);
  }

  public async observe(req?: ObserveSyscallRequest): Promise<ObserveSyscallResult> {
    const session = this.getSession(req?.sessionId);
    const git = await this.inspectGitStatus();
    const activeProcesses: ManagedProcessSummary[] = [];
    const recentBackgroundProcesses: ManagedProcessSummary[] = [];

    for (const bg of this.backgroundProcs.values()) {
      const summary: ManagedProcessSummary = {
        opId: bg.opId,
        pid: bg.handle.identity.pid,
        pgid: bg.handle.identity.pgid,
        command: bg.commandLabel,
        status: bg.status,
        exitCode: bg.exitCode,
        signal: bg.signal,
        startedAt: bg.startedAt,
        ...(bg.completedAt ? { completedAt: bg.completedAt } : {}),
        stdoutBytes: bg.stdoutBytes,
        stderrBytes: bg.stderrBytes,
        ...(bg.stdoutBlobRef ? { stdoutBlobRef: bg.stdoutBlobRef } : {}),
        ...(bg.stderrBlobRef ? { stderrBlobRef: bg.stderrBlobRef } : {}),
      };
      if (bg.status === 'running') activeProcesses.push(summary);
      else recentBackgroundProcesses.push(summary);
    }

    const indeterminateOperations: ObserveSyscallResult['indeterminateOperations'] = [];
    for (const op of this.domain.getStore().getAllOperations(this.domain.domainId)) {
      if (op.result?.status === 'indeterminate' && !op.result.adjudication) {
        indeterminateOperations.push({
          opId: op.id,
          reason: op.result.reason,
          recoveryGuidance: op.result.recoveryGuidance,
        });
      }
    }

    const pendingTxMap = new Map<string, { txId: string; status: 'committing'; root: string; sourceRoot: string }>();
    const txBegunRoots = new Map<string, { root: string; forkRoot: string }>();
    for (const ev of this.domain.getStore().getJournalEvents(this.domain.domainId, 0, Number.MAX_SAFE_INTEGER, [
      'TX_BEGUN',
      'TX_COMMITTING',
      'TX_COMMITTED',
      'TX_ABORTED',
    ])) {
      const txId = typeof ev.payload.txId === 'string' ? ev.payload.txId : undefined;
      if (!txId) continue;
      if (ev.type === 'TX_BEGUN' && typeof ev.payload.root === 'string' && typeof ev.payload.forkRoot === 'string') {
        txBegunRoots.set(txId, { root: ev.payload.root, forkRoot: ev.payload.forkRoot });
      } else if (ev.type === 'TX_COMMITTING') {
        const begun = txBegunRoots.get(txId);
        const root = typeof ev.payload.root === 'string' ? ev.payload.root : begun?.root;
        const sourceRoot = typeof ev.payload.sourceRoot === 'string' ? ev.payload.sourceRoot : begun?.forkRoot;
        if (root && sourceRoot) {
          pendingTxMap.set(txId, { txId, status: 'committing', root, sourceRoot });
        }
      } else if (ev.type === 'TX_COMMITTED' || ev.type === 'TX_ABORTED') {
        pendingTxMap.delete(txId);
      }
    }
    const pendingTransactions = [...pendingTxMap.values()];

    const staleReads = session.checkStaleReads({ includeAlreadyNotified: req?.includeAllStale ?? true });
    const stats = session.getStats();
    return {
      workspaceRoot: this.workspaceRoot,
      domainId: this.domain.domainId,
      epoch: this.domain.getStore().getCurrentEpoch() ?? 0,
      git,
      activeProcesses,
      recentBackgroundProcesses: recentBackgroundProcesses.slice(-20),
      indeterminateOperations,
      ...(pendingTransactions.length > 0 ? { pendingTransactions } : {}),
      sessionStats: {
        sessionId: session.sessionId,
        trackedFiles: stats.trackedFiles,
        earlyCutoffHits: stats.earlyCutoffHits,
      },
      staleReads,
    };
  }

  public async adjudicate(req: AdjudicateSyscallRequest): Promise<AdjudicateSyscallResult> {
    const adjudication = await this.domain.adjudicate(req.opId, req.verdict, req.actor, req.note, {
      evidence: req.evidence,
    });
    return { adjudication };
  }

  /**
   * Prune expired artifacts, unreferenced spill/log blobs, and orphaned transaction forks.
   * Active background process logs, unadjudicated indeterminate artifacts, active in-flight forks,
   * and unfinished TX_COMMITTING redo sources are always preserved.
   */
  public prune(options?: KernelPruneOptions): KernelPruneResult {
    const maxAgeMs = Math.max(0, options?.maxAgeMs ?? DEFAULT_PRUNE_MAX_AGE_MS);
    const now = Date.now();
    const artRes = this.domain.pruneArtifacts({ olderThanMs: maxAgeMs, nowMs: now });
    const store = this.domain.getStore();

    const canonicalPath = (p: string): string => {
      try {
        return fs.realpathSync(p);
      } catch {
        return path.resolve(p);
      }
    };

    const protectedPaths = new Set<string>();
    for (const bg of this.backgroundProcs.values()) {
      if (bg.status === 'running' || bg.indeterminate) {
        protectedPaths.add(canonicalPath(bg.stdoutPath));
        protectedPaths.add(canonicalPath(bg.stderrPath));
      }
    }
    // Never prune blobs owned by unfinished or unadjudicated indeterminate operations.
    const protectedOpIds = new Set<string>();
    for (const op of store.getAllOperations(this.domain.domainId)) {
      const keepEvidence = op.status !== 'done' || (op.result?.status === 'indeterminate' && !op.result.adjudication);
      if (!keepEvidence) continue;
      protectedOpIds.add(op.id);
      if (op.outputRef) protectedPaths.add(canonicalPath(op.outputRef));
    }

    const ownedPresentByPath = new Map<string, OwnedArtifact>();
    for (const art of store.listArtifacts(this.domain.domainId, ['present', 'unknown'])) {
      const canon = canonicalPath(art.path);
      if (art.deletionState === 'unknown' || (art.ownerOperationId && protectedOpIds.has(art.ownerOperationId))) {
        protectedPaths.add(canon);
        continue;
      }
      if (art.expiresAt !== undefined) {
        const expiresAtMs = Date.parse(art.expiresAt);
        if (!Number.isFinite(expiresAtMs) || expiresAtMs > now) {
          protectedPaths.add(canon);
          continue;
        }
      }
      if (art.deletionState === 'present') {
        ownedPresentByPath.set(canon, {
          path: art.path,
          dev: art.dev,
          ino: art.ino,
          birthtimeNs: art.birthtimeNs,
        });
      }
    }

    const { deletedBlobs, freedBytes: freedBlobBytes } = this.blobs.prune(
      protectedPaths,
      maxAgeMs,
      now,
      (fullPath) => {
        const canon = canonicalPath(fullPath);
        if (protectedPaths.has(canon)) return false;
        const owned = ownedPresentByPath.get(canon);
        if (owned) {
          // Identity-checked deletion + durable deletion record (I-ISA-6)
          removeOwnedArtifact(owned);
          recordArtifactDeleted(this.domain, owned, 'pruned');
          return true;
        }
        fs.rmSync(fullPath, { force: true });
        return true;
      },
    );
    let deletedForks = 0;
    let freedBytes = freedBlobBytes;

    if (fs.existsSync(this.forksDir)) {
      // Collect protected forkRoot, forkPath, and redo sourceRoots from any unfinished TX_COMMITTING barrier.
      const protectedForkRoots = new Set<string>();
      const txBegunDirs = new Map<string, string[]>();
      const pendingTxDirs = new Map<string, string[]>();
      for (const ev of store.getJournalEvents(this.domain.domainId, 0, Number.MAX_SAFE_INTEGER, [
        'TX_BEGUN',
        'TX_COMMITTING',
        'TX_COMMITTED',
        'TX_ABORTED',
      ])) {
        const txId = typeof ev.payload.txId === 'string' ? ev.payload.txId : undefined;
        if (!txId) continue;
        if (ev.type === 'TX_BEGUN') {
          const dirs: string[] = [];
          if (typeof ev.payload.forkPath === 'string') dirs.push(canonicalPath(ev.payload.forkPath));
          if (typeof ev.payload.forkRoot === 'string') dirs.push(canonicalPath(ev.payload.forkRoot));
          txBegunDirs.set(txId, dirs);
        } else if (ev.type === 'TX_COMMITTING') {
          const dirs = [...(txBegunDirs.get(txId) ?? [])];
          if (typeof ev.payload.sourceRoot === 'string') dirs.push(canonicalPath(ev.payload.sourceRoot));
          pendingTxDirs.set(txId, dirs);
        } else if (ev.type === 'TX_COMMITTED' || ev.type === 'TX_ABORTED') {
          pendingTxDirs.delete(txId);
        }
      }
      for (const dirs of pendingTxDirs.values()) {
        for (const d of dirs) protectedForkRoots.add(d);
      }
      // Also protect any fork currently holding a live or indeterminate domain resource lease.
      for (const resource of this.domain.getAllocatedResources().keys()) {
        if (resource.startsWith('workspace:write:')) {
          protectedForkRoots.add(canonicalPath(resource.slice('workspace:write:'.length)));
        } else if (resource.startsWith('workspace:service:')) {
          protectedForkRoots.add(canonicalPath(resource.slice('workspace:service:'.length)));
        }
      }

      for (const entry of fs.readdirSync(this.forksDir, { withFileTypes: true })) {
        const forkPath = path.join(this.forksDir, entry.name);
        const resolvedForkPath = canonicalPath(forkPath);
        try {
          if (this.activeForkDirNames.has(entry.name) || this.activeForkTxIds.has(entry.name)) continue;
          let belongsToActiveTx = false;
          for (const activeDir of this.activeForkDirNames) {
            if (entry.name.startsWith(`${activeDir}-`)) {
              belongsToActiveTx = true;
              break;
            }
          }
          if (belongsToActiveTx) continue;
          let protectsPendingRedo = false;
          for (const protectedRoot of protectedForkRoots) {
            if (
              protectedRoot === resolvedForkPath ||
              protectedRoot.startsWith(`${resolvedForkPath}${path.sep}`) ||
              resolvedForkPath.startsWith(`${protectedRoot}${path.sep}`)
            ) {
              protectsPendingRedo = true;
              break;
            }
          }
          if (protectsPendingRedo) continue;

          const st = fs.lstatSync(forkPath);
          const events = store.getTransactionEvents(this.domain.domainId, entry.name);
          const hasEnded = events.some((e) => e.type === 'TX_COMMITTED' || e.type === 'TX_ABORTED');
          const hasUnfinishedCommit = !hasEnded && events.some((e) => e.type === 'TX_COMMITTING');
          if (hasUnfinishedCommit) continue;
          const orphaned = hasEnded || maxAgeMs === 0 || now - st.mtimeMs >= maxAgeMs;
          if (!orphaned) continue;
          freedBytes += dirSizeBytes(forkPath);
          fs.rmSync(forkPath, { recursive: true, force: true });
          deletedForks += 1;
        } catch {}
      }
    }

    let journalCompaction: JournalCompactionResult | undefined;
    if (options?.compactJournal !== false && !this.domain.isClosed() && !this.domain.isDomainFenced()) {
      const pruneMaxRetained =
        options?.maxRetainedOperations !== undefined
          ? options.maxRetainedOperations
          : this.compactionPolicy.maxRetainedOperations;
      const pruneMinRetained =
        options?.minRetainedOperations !== undefined
          ? options.minRetainedOperations
          : options?.maxRetainedOperations !== undefined && Number.isFinite(options.maxRetainedOperations)
            ? Math.min(this.compactionPolicy.minRetainedOperations, Math.max(0, Math.floor(options.maxRetainedOperations)))
            : this.compactionPolicy.minRetainedOperations;
      journalCompaction = this.domain.compactJournal({
        maxAgeMs,
        minRetainedOperations: pruneMinRetained,
        maxRetainedOperations: pruneMaxRetained,
        maxRetainedNonOpEvents: this.compactionPolicy.maxRetainedNonOpEvents,
        walCheckpointBytes: this.compactionPolicy.walCheckpointBytes,
        vacuum: options?.vacuum ?? this.compactionPolicy.vacuum,
        protectedEventTypes: options?.protectedEventTypes ?? this.compactionPolicy.protectedEventTypes,
        preserveLatestEventTypes: options?.preserveLatestEventTypes ?? this.compactionPolicy.preserveLatestEventTypes,
        nowMs: now,
        protectedOpIds: this.collectProtectedOpIds(),
        protectedTxIds: this.activeForkTxIds,
        protectedArtifactPaths: protectedPaths,
        pruneEvictedArtifacts: true,
      });
      const dbBefore = journalCompaction.dbSizeBeforeBytes + journalCompaction.walSizeBeforeBytes;
      const dbAfter = journalCompaction.dbSizeAfterBytes + journalCompaction.walSizeAfterBytes;
      if (dbBefore > dbAfter) {
        freedBytes += dbBefore - dbAfter;
      }
    }

    return {
      deletedArtifacts: artRes.deleted.length,
      deletedBlobs,
      deletedForks,
      freedBytes,
      ...(journalCompaction ? { journalCompaction } : {}),
    };
  }

  public acquireIdleSleepGuard(reason?: string): () => void {
    if (this.closing || this.closed) {
      return () => {};
    }
    const domainRelease = this.domain.acquireIdleSleepGuard(reason);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.idleSleepReleaseFns.delete(release);
      domainRelease();
    };
    this.idleSleepReleaseFns.add(release);
    return release;
  }

  public close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    for (const release of [...this.idleSleepReleaseFns]) {
      release();
    }
    this.idleSleepReleaseFns.clear();
    if (this.pendingAutoCompact) {
      clearImmediate(this.pendingAutoCompact);
      this.pendingAutoCompact = null;
    }
    this.closeAbortController.abort();
    this.closePromise = (async () => {
      // Wait for in-flight vfs_tx operations and background spawns to reach safe boundaries first.
      if (this.inFlightVfsTxs.size > 0) {
        await Promise.allSettled([...this.inFlightVfsTxs]);
      }
      if (this.inFlightBackgroundSpawns.size > 0) {
        await Promise.allSettled([...this.inFlightBackgroundSpawns.values()].map((s) => s.promise));
      }

      // Stop and finalize all active or settling background processes before closing SQLite.
      while (true) {
        const stopPromises: Promise<unknown>[] = [];
        for (const bg of this.backgroundProcs.values()) {
          if (bg.status === 'running' || bg.settlePromise) {
            stopPromises.push(
              settleBackgroundProcess(
                this,
                this.blobs,
                this.backgroundProcs,
                bg,
                {
                  kind: 'stop',
                  graceMs: 500,
                },
                undefined,
                this.maxExitedBackgroundProcs,
              ).catch(() => {}),
            );
          }
        }
        if (stopPromises.length === 0) break;
        await Promise.all(stopPromises);
        const stillRunning = [...this.backgroundProcs.values()].some((bg) => bg.status === 'running');
        if (!stillRunning) break;
      }

      this.closed = true;
      if (this.ownsDomain) {
        this.domain.close();
      }
    })();
    return this.closePromise;
  }

  private async inspectGitStatus(): Promise<ObserveSyscallResult['git']> {
    try {
      const { stdout: statusOut } = await execFileAsync(
        'git',
        ['status', '--porcelain=v1', '-b'],
        { cwd: this.workspaceRoot, encoding: 'utf8', timeout: 4000 },
      );
      const lines = statusOut.trimEnd().split('\n').filter(Boolean);
      let branch: string | undefined;
      const dirtyFiles: string[] = [];
      for (const line of lines) {
        if (line.startsWith('## ')) {
          branch = line.slice(3).split('...')[0]?.trim();
        } else if (line.length > 3) {
          dirtyFiles.push(line.slice(3).trim());
        }
      }
      let head: string | undefined;
      try {
        const { stdout: headOut } = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], {
          cwd: this.workspaceRoot,
          encoding: 'utf8',
          timeout: 2000,
        });
        head = headOut.trim();
      } catch {}
      return { isRepo: true, branch, head, dirtyFiles };
    } catch {
      return { isRepo: false, dirtyFiles: [] };
    }
  }
}
