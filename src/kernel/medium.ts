import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { LandlockConfinementDriver } from '../confinement/index.js';
import { ExecutionDomain } from '../domain.js';
import { NodePlatformDriver } from '../driver/node-driver.js';
import { ReaperPlatformDriver } from '../driver/reaper-driver.js';
import type { PlatformDriver } from '../driver/types.js';
import { RecoveryEngine } from '../recovery/engine.js';
import { GitShadowSnapshotDriver } from '../snapshot/git-shadow.js';
import { ProcessSupervisor } from '../supervisor/supervisor.js';
import { evaluateConditionUntil } from './medium-await.js';
import { MediumBlobStore } from './medium-blob.js';
import { runExec, type BackgroundManagedProcess } from './medium-exec.js';
import { dirSizeBytes } from './medium-helpers.js';
import { runDirectCasTx, runIsolatedShadowTx } from './medium-vfs.js';
import { SessionView } from './session-view.js';
import type {
  AdjudicateSyscallRequest,
  AdjudicateSyscallResult,
  AwaitSyscallRequest,
  AwaitSyscallResult,
  BlobSyscallRequest,
  BlobSyscallResult,
  ExecSyscallRequest,
  ExecSyscallResult,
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

export interface KernelMediumOptions {
  workspaceRoot: string;
  domainPath?: string;
  domainId?: string;
  domain?: ExecutionDomain;
  driver?: PlatformDriver;
  supervisor?: ProcessSupervisor;
  ownsDomain?: boolean;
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
  private readonly sessions = new Map<string, SessionView>();
  private readonly backgroundProcs = new Map<string, BackgroundManagedProcess>();
  private readonly systemRunId: string;
  private workspaceLockChain: Promise<void> = Promise.resolve();
  private opSeq = 0;
  private closed = false;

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
    });
  }

  constructor(options: Required<Pick<KernelMediumOptions, 'workspaceRoot' | 'domain' | 'driver' | 'supervisor'>> & { ownsDomain?: boolean }) {
    this.workspaceRoot = fs.realpathSync(options.workspaceRoot);
    this.domain = options.domain;
    this.driver = options.driver;
    this.supervisor = options.supervisor;
    this.ownsDomain = options.ownsDomain ?? false;
    this.blobs = new MediumBlobStore(path.join(this.domain.domainPath, 'blobs'));
    this.forksDir = path.join(this.domain.domainPath, 'forks');
    fs.mkdirSync(this.blobs.directory, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.forksDir, { recursive: true, mode: 0o700 });

    const store = this.domain.getStore();
    const epoch = store.getCurrentEpoch();
    const taskId = `medium-task-${this.domain.domainId}`;
    this.systemRunId = `medium-run-e${epoch}`;
    if (!store.getTask(taskId)) {
      store.saveTask({
        id: taskId,
        domainId: this.domain.domainId,
        name: 'os-medium',
        createdAt: new Date().toISOString(),
      });
    }
    if (!store.getRun(this.systemRunId)) {
      store.saveRun({
        id: this.systemRunId,
        taskId,
        domainId: this.domain.domainId,
        owner: 'kernel-medium',
        status: 'running',
        startedAt: new Date().toISOString(),
      });
    }
  }

  public getSession(sessionId: string = 'default'): SessionView {
    let view = this.sessions.get(sessionId);
    if (!view) {
      view = new SessionView(this.workspaceRoot, sessionId);
      this.sessions.set(sessionId, view);
    }
    return view;
  }

  public dropSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  public hasActiveWork(): boolean {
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
      systemRunId: this.systemRunId,
      blobs: this.blobs,
      backgroundProcs: this.backgroundProcs,
      nextId: () => this.nextId('exec'),
      isClosed: () => this.closed,
    });
  }

  public async await(req: AwaitSyscallRequest): Promise<AwaitSyscallResult> {
    const session = this.getSession(req.sessionId);
    const timeoutMs = req.timeoutMs ?? 15_000;
    const pollIntervalMs = Math.max(15, Math.min(500, req.pollIntervalMs ?? 40));
    const startMs = Date.now();
    const deadline = startMs + timeoutMs;

    const evalResult = await evaluateConditionUntil(
      { backgroundProcs: this.backgroundProcs, domain: this.domain, getSession: () => this.getSession() },
      req.condition,
      deadline,
      pollIntervalMs,
      startMs,
    );
    return {
      ...evalResult,
      staleReads: session.checkStaleReads(),
    };
  }

  public async vfs_tx(req: VfsTxSyscallRequest): Promise<VfsTxSyscallResult> {
    const session = this.getSession(req.sessionId);
    const txId = req.txId ?? this.nextId('tx');
    const startMs = Date.now();
    const mutations = req.mutations ?? [];
    const useIsolated = req.isolated === true || Boolean(req.branchCmd) || req.commit === false;

    const context = {
      workspaceRoot: this.workspaceRoot,
      forksDir: this.forksDir,
      systemRunId: this.systemRunId,
      supervisor: this.supervisor,
      exec: (request: ExecSyscallRequest) => this.exec(request),
      withWorkspaceLock: <T>(fn: () => Promise<T>) => this.withWorkspaceLock(fn),
    };
    if (useIsolated) {
      return runIsolatedShadowTx(context, txId, session, req, startMs);
    }

    return this.withWorkspaceLock(() => runDirectCasTx(context, txId, session, req, mutations, startMs));
  }

  public async blob(req: BlobSyscallRequest): Promise<BlobSyscallResult> {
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
   * Active background process logs and in-flight current-epoch forks are always preserved.
   */
  public prune(options?: KernelPruneOptions): KernelPruneResult {
    const maxAgeMs = Math.max(0, options?.maxAgeMs ?? DEFAULT_PRUNE_MAX_AGE_MS);
    const now = Date.now();
    const artRes = this.domain.pruneArtifacts({ olderThanMs: maxAgeMs, nowMs: now });

    const activeLogPaths = new Set<string>();
    for (const bg of this.backgroundProcs.values()) {
      if (bg.status === 'running') {
        activeLogPaths.add(path.resolve(bg.stdoutPath));
        activeLogPaths.add(path.resolve(bg.stderrPath));
      }
    }

    const { deletedBlobs, freedBytes: freedBlobBytes } = this.blobs.prune(activeLogPaths, maxAgeMs, now);
    let deletedForks = 0;
    let freedBytes = freedBlobBytes;

    if (fs.existsSync(this.forksDir)) {
      const store = this.domain.getStore();
      for (const entry of fs.readdirSync(this.forksDir, { withFileTypes: true })) {
        const forkPath = path.join(this.forksDir, entry.name);
        try {
          const st = fs.lstatSync(forkPath);
          const events = store.getTransactionEvents(this.domain.domainId, entry.name);
          const beginEvt = events.find((e) => e.type === 'TX_BEGUN');
          const hasEnded = events.some((e) => e.type === 'TX_COMMITTED' || e.type === 'TX_ABORTED');
          const isCurrentRun = beginEvt?.runId === this.systemRunId;
          const orphaned = hasEnded || (!isCurrentRun && (maxAgeMs === 0 || now - st.mtimeMs >= maxAgeMs));
          if (!orphaned) continue;
          freedBytes += dirSizeBytes(forkPath);
          fs.rmSync(forkPath, { recursive: true, force: true });
          deletedForks += 1;
        } catch {}
      }
    }

    return {
      deletedArtifacts: artRes.deleted.length,
      deletedBlobs,
      deletedForks,
      freedBytes,
    };
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const stopPromises: Promise<unknown>[] = [];
    for (const bg of this.backgroundProcs.values()) {
      if (bg.status === 'running') {
        stopPromises.push(
          this.driver.terminate(bg.handle.identity, 500).catch(() => {}),
        );
      }
      bg.stdoutStream.end();
      bg.stderrStream.end();
    }
    await Promise.all(stopPromises);
    if (this.ownsDomain) {
      this.domain.close();
    }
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
