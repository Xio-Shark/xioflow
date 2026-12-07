import fs from 'node:fs';
import { readStartTime } from '../driver/process-facts.js';
import type { PlatformDriver } from '../driver/types.js';
import { createLocalIpcSessionKey, LocalIpcServer, type LocalIpcHandlerContext } from '../ipc/local-socket.js';
import { defaultDomainPathForWorkspace, KernelMedium } from '../kernel/medium.js';
import type {
  AdjudicateSyscallRequest,
  AwaitSyscallRequest,
  BlobSyscallRequest,
  ExecSyscallRequest,
  KernelCompactionPolicy,
  KernelMemoryBounds,
  KernelPruneOptions,
  ObserveSyscallRequest,
  VfsTxSyscallRequest,
} from '../kernel/syscalls.js';
import {
  type ArbiterManifest,
  arbiterManifestPath,
  isProcessAlive,
  resolveArbiterSocketPath,
} from './protocol.js';

const ARBITER_CAPABILITY_ID = 'arbiter-local';
const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
const ARBITER_MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const MAX_ACTIVE_SESSIONS = 512;
const MAX_EARLY_CANCELLED_WAITS = 1024;

interface TrackedClientSession {
  pid?: number;
  startTimeMs: number | null;
  lastSeenAt: number;
}

export interface WorkspaceArbiterServerOptions {
  workspaceRoot: string;
  domainPath?: string;
  domainId?: string;
  socketPath?: string;
  idleTimeoutMs?: number;
  driver?: PlatformDriver;
  compaction?: KernelCompactionPolicy;
  limits?: KernelMemoryBounds;
  onIdleShutdown?: () => void;
}

export class WorkspaceArbiterServer {
  public readonly workspaceRoot: string;
  public readonly domainPath: string;
  public readonly socketPath: string;
  private readonly idleTimeoutMs: number;
  private readonly onIdleShutdown?: () => void;
  private readonly driverOverride?: PlatformDriver;
  private readonly domainIdOverride?: string;
  private readonly compactionPolicy?: KernelCompactionPolicy;
  private readonly memoryBounds?: KernelMemoryBounds;
  private medium?: KernelMedium;
  private ipcServer?: LocalIpcServer;
  private manifest?: ArbiterManifest;
  private readonly activeSessions = new Map<string, TrackedClientSession>();
  private readonly inFlightAwaits = new Map<string, { controller: AbortController; sessionId?: string }>();
  private readonly earlyCancelledWaits = new Map<string, NodeJS.Timeout>();
  private waitSeq = 0;
  private inFlightRpcs = 0;
  private idleTimer: NodeJS.Timeout | null = null;
  private idleCheckInterval: NodeJS.Timeout | null = null;
  private pruningPromise: Promise<void> | null = null;
  private closing = false;
  private closePromise?: Promise<void>;

  constructor(options: WorkspaceArbiterServerOptions) {
    this.workspaceRoot = fs.realpathSync(options.workspaceRoot);
    this.domainPath = options.domainPath
      ? (fs.mkdirSync(options.domainPath, { recursive: true, mode: 0o700 }), fs.realpathSync(options.domainPath))
      : defaultDomainPathForWorkspace(this.workspaceRoot);
    this.socketPath = options.socketPath ?? resolveArbiterSocketPath(this.domainPath);
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.onIdleShutdown = options.onIdleShutdown;
    this.driverOverride = options.driver;
    this.domainIdOverride = options.domainId;
    this.compactionPolicy = options.compaction;
    this.memoryBounds = options.limits;
  }

  public getDiagnostics(): {
    activeSessions: number;
    inFlightAwaits: number;
    earlyCancelledWaits: number;
    inFlightRpcs: number;
    mediumMemory?: ReturnType<KernelMedium['getMemoryStats']>;
  } {
    return {
      activeSessions: this.activeSessions.size,
      inFlightAwaits: this.inFlightAwaits.size,
      earlyCancelledWaits: this.earlyCancelledWaits.size,
      inFlightRpcs: this.inFlightRpcs,
      ...(this.medium ? { mediumMemory: this.medium.getMemoryStats() } : {}),
    };
  }

  public getManifest(): ArbiterManifest {
    if (!this.manifest) {
      throw new Error('WorkspaceArbiterServer is not started');
    }
    return this.manifest;
  }

  public getMedium(): KernelMedium {
    if (!this.medium) {
      throw new Error('WorkspaceArbiterServer is not started');
    }
    return this.medium;
  }

  public async start(): Promise<ArbiterManifest> {
    if (this.manifest) return this.manifest;

    // Clean up stale socket file if left behind by a SIGKILLed arbiter
    if (fs.existsSync(this.socketPath)) {
      try {
        const st = fs.lstatSync(this.socketPath);
        if (st.isSocket()) fs.unlinkSync(this.socketPath);
      } catch {}
    }

    const medium = await KernelMedium.open(this.workspaceRoot, {
      domainPath: this.domainPath,
      domainId: this.domainIdOverride,
      driver: this.driverOverride,
      compaction: this.compactionPolicy,
      limits: this.memoryBounds,
    });
    this.medium = medium;

    const epoch = medium.domain.getStore().getCurrentEpoch() ?? 1;
    const sessionKey = createLocalIpcSessionKey();

    const ipc = new LocalIpcServer({
      socketPath: this.socketPath,
      sessionKey,
      maxMessageBytes: ARBITER_MAX_MESSAGE_BYTES,
      resolveCapability: (capabilityId) => {
        if (capabilityId !== ARBITER_CAPABILITY_ID) return null;
        if (this.closing || !this.medium || this.medium.domain.isDomainFenced()) return null;
        const liveEpoch = this.medium.domain.getStore().getCurrentEpoch();
        if (liveEpoch === null || liveEpoch !== epoch) return null;
        return { epoch: liveEpoch };
      },
      handler: async (method, params, context) => this.dispatchRpc(method, params, context),
    });

    try {
      await ipc.start();
    } catch (err) {
      await medium.close();
      this.medium = undefined;
      throw err;
    }
    this.ipcServer = ipc;

    const manifest: ArbiterManifest = {
      protocol: 'xio-arbiter/1',
      pid: process.pid,
      workspaceRoot: this.workspaceRoot,
      domainPath: this.domainPath,
      socketPath: this.socketPath,
      sessionKey,
      capabilityId: ARBITER_CAPABILITY_ID,
      epoch,
      startedAt: new Date().toISOString(),
    };
    const manifestFile = arbiterManifestPath(this.domainPath);
    const tmpFile = `${manifestFile}.tmp-${process.pid}`;
    fs.writeFileSync(tmpFile, JSON.stringify(manifest, null, 2), { mode: 0o600 });
    fs.renameSync(tmpFile, manifestFile);
    this.manifest = manifest;

    // Re-evaluate idle state periodically (including PID-reuse-safe dead-session identity checks)
    if (this.idleTimeoutMs > 0) {
      this.idleCheckInterval = setInterval(() => {
        void this.pruneDeadSessionsAsync()
          .catch(() => {})
          .finally(() => {
            this.refreshIdleTimer();
          });
      }, Math.min(2000, Math.max(100, Math.floor(this.idleTimeoutMs / 2))));
      this.idleCheckInterval.unref?.();
      this.refreshIdleTimer();
    }

    return manifest;
  }

  private async dispatchRpc(
    method: string,
    params: unknown,
    rpcContext?: LocalIpcHandlerContext,
  ): Promise<unknown> {
    if (!this.medium) throw new Error('Arbiter shutting down');
    this.inFlightRpcs += 1;
    this.cancelIdleTimer();
    try {
      const payload = (params && typeof params === 'object' ? params : {}) as Record<string, any>;
      if (typeof payload.sessionId === 'string') {
        const tracked = this.activeSessions.get(payload.sessionId);
        if (tracked) tracked.lastSeenAt = Date.now();
      }
      switch (method) {
        case 'ping':
          await this.pruneDeadSessionsAsync();
          return {
            ok: true,
            pid: process.pid,
            workspaceRoot: this.workspaceRoot,
            activeClients: this.activeSessions.size,
            epoch: this.manifest?.epoch ?? 0,
          };
        case 'hello': {
          const sessionId = typeof payload.sessionId === 'string' && payload.sessionId ? payload.sessionId : `client-${Date.now()}`;
          const clientPid =
            typeof payload.pid === 'number' && Number.isInteger(payload.pid) && payload.pid > 0
              ? payload.pid
              : undefined;
          let startTimeMs: number | null = null;
          if (clientPid !== undefined) {
            try {
              startTimeMs = await readStartTime(clientPid);
            } catch {
              startTimeMs = null;
            }
          }
          if (this.closing || !this.medium) {
            throw new Error('Arbiter shutting down');
          }
          this.trackSession(sessionId, { pid: clientPid, startTimeMs, lastSeenAt: Date.now() });
          this.medium.getSession(sessionId);
          return { sessionId, workspaceRoot: this.workspaceRoot, pid: process.pid };
        }
        case 'bye': {
          if (typeof payload.sessionId === 'string') {
            this.reapSession(payload.sessionId, payload.dropView === true);
          }
          return { ok: true };
        }
        case 'exec':
          return await this.medium.exec(payload as ExecSyscallRequest);
        case 'await': {
          const explicitWaitId = typeof payload.waitId === 'string' && payload.waitId ? payload.waitId : undefined;
          const sessionId = typeof payload.sessionId === 'string' && payload.sessionId ? payload.sessionId : undefined;
          const trackingKey = explicitWaitId ?? `__anon_wait_${++this.waitSeq}`;
          const controller = new AbortController();
          const onPeerDisconnect = () => controller.abort(rpcContext?.signal?.reason);
          if (rpcContext?.signal?.aborted) {
            controller.abort(rpcContext.signal.reason);
          } else {
            rpcContext?.signal?.addEventListener('abort', onPeerDisconnect, { once: true });
          }
          if (explicitWaitId && this.consumeEarlyCancel(explicitWaitId)) {
            controller.abort();
          } else {
            this.inFlightAwaits.set(trackingKey, { controller, sessionId });
          }
          try {
            const { waitId: _ignored, ...awaitReq } = payload;
            return await this.medium.await({
              ...(awaitReq as AwaitSyscallRequest),
              signal: controller.signal,
            });
          } finally {
            rpcContext?.signal?.removeEventListener('abort', onPeerDisconnect);
            this.inFlightAwaits.delete(trackingKey);
            if (explicitWaitId) {
              this.consumeEarlyCancel(explicitWaitId);
            }
          }
        }
        case 'cancel_await': {
          const waitId = typeof payload.waitId === 'string' && payload.waitId ? payload.waitId : undefined;
          if (!waitId) return { cancelled: false };
          const active = this.inFlightAwaits.get(waitId);
          if (active) {
            active.controller.abort();
            return { cancelled: true };
          }
          this.recordEarlyCancel(waitId);
          return { cancelled: true };
        }
        case 'vfs_tx':
          return await this.medium.vfs_tx(payload as VfsTxSyscallRequest);
        case 'blob':
          return await this.medium.blob(payload as BlobSyscallRequest);
        case 'observe':
          return await this.medium.observe(payload as ObserveSyscallRequest);
        case 'adjudicate':
          return await this.medium.adjudicate(payload as AdjudicateSyscallRequest);
        case 'prune':
          return this.medium.prune(payload as KernelPruneOptions | undefined);
        case 'shutdown':
          setImmediate(() => {
            void this.close().then(() => this.onIdleShutdown?.());
          });
          return { shuttingDown: true };
        default:
          throw new Error(`Unknown arbiter method "${method}"`);
      }
    } finally {
      this.inFlightRpcs -= 1;
      this.refreshIdleTimer();
    }
  }

  private trackSession(sessionId: string, entry: TrackedClientSession): void {
    this.activeSessions.delete(sessionId);
    this.activeSessions.set(sessionId, entry);
    if (this.activeSessions.size > MAX_ACTIVE_SESSIONS) {
      this.pruneDeadSessionsSync();
      while (this.activeSessions.size > MAX_ACTIVE_SESSIONS) {
        let oldestKey: string | undefined;
        let oldestSeen = Infinity;
        for (const [id, meta] of this.activeSessions.entries()) {
          if (id === sessionId) continue;
          if (meta.lastSeenAt < oldestSeen) {
            oldestSeen = meta.lastSeenAt;
            oldestKey = id;
          }
        }
        if (!oldestKey) break;
        this.reapSession(oldestKey, true);
      }
    }
  }

  private recordEarlyCancel(waitId: string): void {
    const existing = this.earlyCancelledWaits.get(waitId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.earlyCancelledWaits.delete(waitId);
    }, 5_000);
    timer.unref?.();
    this.earlyCancelledWaits.set(waitId, timer);
    while (this.earlyCancelledWaits.size > MAX_EARLY_CANCELLED_WAITS) {
      const oldest = this.earlyCancelledWaits.keys().next().value;
      if (oldest === undefined) break;
      const oldTimer = this.earlyCancelledWaits.get(oldest);
      if (oldTimer) clearTimeout(oldTimer);
      this.earlyCancelledWaits.delete(oldest);
    }
  }

  private consumeEarlyCancel(waitId: string): boolean {
    const timer = this.earlyCancelledWaits.get(waitId);
    if (!timer) return false;
    clearTimeout(timer);
    this.earlyCancelledWaits.delete(waitId);
    return true;
  }

  private reapSession(sessionId: string, dropView: boolean): void {
    this.activeSessions.delete(sessionId);
    if (dropView) {
      this.medium?.dropSession(sessionId);
    }
    for (const entry of this.inFlightAwaits.values()) {
      if (entry.sessionId === sessionId) {
        entry.controller.abort();
      }
    }
  }

  private cancelIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private pruneDeadSessionsSync(): void {
    for (const [sessionId, meta] of [...this.activeSessions.entries()]) {
      if (meta.pid !== undefined && !isProcessAlive(meta.pid)) {
        if (this.activeSessions.get(sessionId) === meta) {
          this.reapSession(sessionId, true);
        }
      }
    }
  }

  /**
   * Verify tracked client sessions using both PID existence and OS process start time
   * (`readStartTime`) so recycled PIDs cannot keep a dead client's session or awaits alive.
   */
  public pruneDeadSessionsAsync(): Promise<void> {
    if (this.pruningPromise) return this.pruningPromise;
    this.pruningPromise = (async () => {
      this.pruneDeadSessionsSync();
      const snapshot = [...this.activeSessions.entries()];
      // Deduplicate OS start-time probes per unique PID within one sweep (multiple sessions often share one client PID).
      const startTimeCache = new Map<number, number | null | undefined>();
      for (const [sessionId, meta] of snapshot) {
        if (this.closing) break;
        if (meta.pid === undefined) continue;
        if (!isProcessAlive(meta.pid)) {
          if (this.activeSessions.get(sessionId) === meta) {
            this.reapSession(sessionId, true);
          }
          continue;
        }
        if (meta.startTimeMs !== null) {
          let currentStartMs: number | null | undefined;
          if (startTimeCache.has(meta.pid)) {
            currentStartMs = startTimeCache.get(meta.pid);
          } else {
            try {
              currentStartMs = await readStartTime(meta.pid);
            } catch {
              currentStartMs = undefined;
            }
            startTimeCache.set(meta.pid, currentStartMs);
          }
          if (currentStartMs !== undefined && (currentStartMs === null || currentStartMs !== meta.startTimeMs)) {
            if (this.activeSessions.get(sessionId) === meta) {
              this.reapSession(sessionId, true);
            }
          }
        }
      }
    })().finally(() => {
      this.pruningPromise = null;
    });
    return this.pruningPromise;
  }

  private isIdle(): boolean {
    if (!this.medium) return true;
    this.pruneDeadSessionsSync();
    return (
      this.activeSessions.size === 0 &&
      this.inFlightRpcs === 0 &&
      !this.medium.hasActiveWork()
    );
  }

  private refreshIdleTimer(): void {
    if (this.closing || this.idleTimeoutMs <= 0) return;
    if (!this.isIdle()) {
      this.cancelIdleTimer();
      return;
    }
    if (this.idleTimer) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      void this.pruneDeadSessionsAsync()
        .catch(() => {})
        .then(() => {
          if (this.isIdle() && !this.closing) {
            void this.close()
              .then(() => this.onIdleShutdown?.())
              .catch(() => {});
          }
        });
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  public close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.closePromise = (async () => {
      for (const entry of this.inFlightAwaits.values()) {
        entry.controller.abort();
      }
      this.inFlightAwaits.clear();
      this.activeSessions.clear();
      for (const timer of this.earlyCancelledWaits.values()) {
        clearTimeout(timer);
      }
      this.earlyCancelledWaits.clear();
      this.cancelIdleTimer();
      if (this.idleCheckInterval) {
        clearInterval(this.idleCheckInterval);
        this.idleCheckInterval = null;
      }
      const manifestFile = arbiterManifestPath(this.domainPath);
      try {
        const current = fs.existsSync(manifestFile) ? JSON.parse(fs.readFileSync(manifestFile, 'utf8')) : null;
        if (!current || current.pid === process.pid) {
          fs.rmSync(manifestFile, { force: true });
        }
      } catch {}

      if (this.ipcServer) {
        const ipc = this.ipcServer;
        this.ipcServer = undefined;
        await ipc.close().catch(() => {});
      }
      if (this.medium) {
        const medium = this.medium;
        this.medium = undefined;
        await medium.close().catch(() => {});
      }
      this.manifest = undefined;
    })();
    return this.closePromise;
  }
}
