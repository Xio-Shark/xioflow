import { spawn, execFile, ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import type { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
import {
  PlatformDriver,
  PlatformCapabilities,
  StructuredCommand,
  ManagedProcessHandle,
  ProcessIdentity,
  StopProcessResult,
  TreeSettlement,
  SecretResolver,
  SpawnContext,
  VfsSyscallEvents,
} from './types.js';
import { IdentityVerificationResult } from '../types.js';
import { NodePlatformDriver } from './node-driver.js';
import { readStartTime } from './process-facts.js';
import { computeCommandFingerprint, resolveExecutable } from './spawn-support.js';
import { redactSecretStream, resolveCommandEnvironment } from './secret-env.js';
import { inspectElfPreloadRisk, parseVfsTraceFile } from './vfs-trace.js';

export interface ReaperProtocolInfo {
  protocol: string;
  platform: 'linux' | 'darwin';
  treeScope: 'subreaper_tree' | 'tracked_tree';
  landlockAbi: number;
  features: string[];
}

type ExitFacts = { exitCode: number | null; signal: NodeJS.Signals | null };

const HELPER_NAME = 'xioflow-reaper';

/**
 * 解析当前平台的 reaper helper：`XIOFLOW_REAPER_PATH` 优先，否则取包内
 * `dist/native/<platform>-<arch>/xioflow-reaper`。找不到或不可执行时返回 null。
 */
export function locateReaperHelper(): string | null {
  if (process.env.XIOFLOW_REAPER_PATH) {
    try {
      fs.accessSync(process.env.XIOFLOW_REAPER_PATH, fs.constants.X_OK);
      return process.env.XIOFLOW_REAPER_PATH;
    } catch {
      return null;
    }
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../native', `${process.platform}-${process.arch}`, HELPER_NAME),
    path.resolve(here, '../../dist/native', `${process.platform}-${process.arch}`, HELPER_NAME),
  ];
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}

export function locateNativeShimLibrary(): string | null {
  if (process.platform !== 'linux') return null;
  if (process.env.XIOFLOW_SHIM_SO_PATH) {
    try {
      fs.accessSync(process.env.XIOFLOW_SHIM_SO_PATH, fs.constants.R_OK);
      return process.env.XIOFLOW_SHIM_SO_PATH;
    } catch {
      return null;
    }
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../native', `${process.platform}-${process.arch}`, 'libxioflow-shim.so'),
    path.resolve(here, '../../dist/native', `${process.platform}-${process.arch}`, 'libxioflow-shim.so'),
  ];
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.R_OK);
      return candidate;
    } catch {}
  }
  return null;
}

export interface ReaperDriverOptions {
  /** helper 可执行文件路径；缺省按 locateReaperHelper() 解析。 */
  helperPath?: string;
  /** Linux LD_PRELOAD VFS 追踪库路径；缺省按 locateNativeShimLibrary() 解析。 */
  shimPath?: string | null;
  /** stop 应答的额外等待上限（在 grace + 3s 信号阶梯之外），超过即判 cannot_determine。 */
  stopReplyMarginMs?: number;
  /** Driver-local SecretRef resolver. Secret values never leave this driver. */
  resolveSecret?: SecretResolver;
}

interface ReaperSession {
  identity?: ProcessIdentity;
  helper: ChildProcess;
  /** fd 3：Node 为额外的 'pipe' 创建 socketpair，双向可读写。 */
  ctl: Socket;
  rootPid: number;
  /** root 的退出事实（helper 回收 root 时报告）。 */
  rootExit?: ExitFacts;
  rootExitListeners: Array<(facts: ExitFacts) => void>;
  rootExitError?: Error;
  rootExitErrorListeners: Array<(error: Error) => void>;
  /** helper 报告整棵树已空（root 退出后后代也全部结束，或 stop 已确认）。 */
  treeEmpty: boolean;
  /** 等待 `empty`（或通道关闭）的结算回调。 */
  treeEmptyListeners: Array<() => void>;
  /** 控制通道关闭时树未被确认清空：helper 已不再持有它，此后只能退回操作系统事实。 */
  helperLost: boolean;
  /** 在途 stop 请求的应答回调（stopped / residual；通道关闭时为 null）。 */
  onStopReply?: (line: string | null) => void;
  stopPromise?: Promise<StopProcessResult>;
  lastError?: string;
  rusage?: { rssBytes: number; cpuTimeMs: number };
  vfsTraceDir?: string;
  vfsTracePath?: string;
  vfsRootUnobserved?: string;
  vfsEvents?: VfsSyscallEvents;
}

/**
 * 以原生 helper 持有进程树的平台驱动（Linux / macOS）。
 *
 * - Linux：helper 是子收割者，孤儿（setsid、双 fork）必然回到它名下；停止经 pidfd 发信号，
 *   以 waitpid ECHILD 证明整棵树已空（scope `subreaper_tree`）。
 * - macOS：没有子收割者，helper 用 kqueue NOTE_FORK + 会话成员跟踪后代（scope `tracked_tree`）；
 *   已脱离会话又失去父链的逃逸者仍可能漏掉，输出管道持有检测继续兜底。
 * - 监督进程消失（控制通道 EOF）时 helper 停掉整棵树，不留无人监督的进程。
 *
 * 崩溃恢复所需的身份核验、进程组清场与指标采样沿用操作系统事实（与 NodePlatformDriver 同源），
 * 因此两种驱动写下的身份可以互相裁决。
 */
export class ReaperPlatformDriver implements PlatformDriver {
  public readonly name = 'reaper';
  public readonly capabilities: PlatformCapabilities;
  private readonly secretResolver?: SecretResolver;
  private readonly helperPath: string;
  private readonly shimPath: string | null;
  private readonly stopReplyMarginMs: number;
  private readonly facts = new NodePlatformDriver();
  private readonly sessions = new Map<number, ReaperSession>();
  // A completed identity needs only its terminal fact, never its streams/helper.
  private readonly terminalFacts = new WeakMap<
    ProcessIdentity,
    {
      pid: number;
      startTimeMonotonic?: number;
      rusage?: { rssBytes: number; cpuTimeMs: number };
      vfsEvents?: VfsSyscallEvents;
    }
  >();

  public static isAvailable(): boolean {
    return (process.platform === 'linux' || process.platform === 'darwin') && locateReaperHelper() !== null;
  }

  constructor(options: ReaperDriverOptions = {}) {
    if (process.platform !== 'linux' && process.platform !== 'darwin') {
      throw new Error(`ReaperPlatformDriver supports Linux and macOS only (got ${process.platform})`);
    }
    const helperPath = options.helperPath ?? locateReaperHelper();
    if (!helperPath) {
      throw new Error(
        `${HELPER_NAME} is not available for ${process.platform}-${process.arch}; ` +
          'build it with `node scripts/build-native.mjs` or set XIOFLOW_REAPER_PATH'
      );
    }
    this.helperPath = helperPath;
    this.shimPath = options.shimPath === undefined ? locateNativeShimLibrary() : options.shimPath;
    this.stopReplyMarginMs = options.stopReplyMarginMs ?? 2000;
    this.secretResolver = options.resolveSecret;
    this.capabilities = {
      ...this.facts.capabilities,
      processGroupKill: true,
      gatedSpawn: true,
      vfsTracing: this.shimPath !== null,
      descendantEnumeration: process.platform === 'linux' ? 'subreaper' : 'full',
    };
  }

  public async getProtocolInfo(): Promise<ReaperProtocolInfo> {
    const { stdout } = await execFileAsync(this.helperPath, ['--protocol-info'], {
      encoding: 'utf8',
      timeout: 3000,
    });
    return JSON.parse(stdout.trim()) as ReaperProtocolInfo;
  }

  public consumeVfsEvents(identity: ProcessIdentity): VfsSyscallEvents | undefined {
    const session = this.sessions.get(identity.pid);
    if (session && this.matchesSession(session, identity)) {
      this.harvestVfsTrace(session);
      return session.vfsEvents;
    }
    return this.terminalFacts.get(identity)?.vfsEvents;
  }

  public get secretResolution(): boolean {
    return this.secretResolver !== undefined;
  }

  public async readBootId(): Promise<string | null> {
    return this.facts.readBootId();
  }

  public async getGroupEvidence(pgid: number): Promise<{ pid: number; startTimeMs: number | null }[]> {
    return this.facts.getGroupEvidence(pgid);
  }

  public async terminateGroup(pgid: number, graceMs: number = 2000): Promise<StopProcessResult> {
    return this.facts.terminateGroup(pgid, graceMs);
  }

  public async sampleMetrics(identity: ProcessIdentity) {
    const session = this.sessions.get(identity.pid);
    const rusage =
      (session && this.matchesSession(session, identity) ? session.rusage : undefined) ??
      this.terminalFacts.get(identity)?.rusage;
    try {
      const m = await this.facts.sampleMetrics(identity);
      if (rusage) {
        return {
          rssBytes: Math.max(m.rssBytes, rusage.rssBytes),
          cpuTimeMs: Math.max(m.cpuTimeMs, rusage.cpuTimeMs),
          pidsCount: m.pidsCount,
        };
      }
      return m;
    } catch (err) {
      if (rusage) {
        return { rssBytes: rusage.rssBytes, cpuTimeMs: rusage.cpuTimeMs, pidsCount: 0 };
      }
      throw err;
    }
  }

  public async spawn(command: StructuredCommand, context: SpawnContext = {}): Promise<ManagedProcessHandle> {
    const resolvedEnvironment = await resolveCommandEnvironment(command, this.secretResolver, context);
    const childEnv = { ...resolvedEnvironment.env };
    // 与 NodePlatformDriver 相同：启动前确认可执行文件存在，缺失即显式失败（契约 #1）
    const resolvedExec = resolveExecutable(command.execPath, childEnv.PATH);
    if (!resolvedExec) {
      const err = new Error(`spawn ${command.execPath} ENOENT`);
      Object.assign(err, { code: 'ENOENT', syscall: `spawn ${command.execPath}`, path: command.execPath });
      throw err;
    }

    let vfsTraceDir: string | undefined;
    let vfsTracePath: string | undefined;
    let vfsRootUnobserved: string | undefined;
    if (context.vfsTrace && this.shimPath) {
      vfsRootUnobserved = (process.platform === 'linux' ? inspectElfPreloadRisk(resolvedExec) : null) ?? undefined;
      vfsTraceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xio-vfs-'));
      fs.chmodSync(vfsTraceDir, 0o700);
      vfsTracePath = path.join(vfsTraceDir, 'syscalls.trace');
      childEnv.XIO_SYSCALL_TRACE_PATH = vfsTracePath;
      if (!childEnv.XIO_SHIM_DIR && childEnv.XIO_SHIM_BYPASS === undefined) {
        childEnv.XIO_SHIM_BYPASS = '1';
      }
      const existingPreload = childEnv.LD_PRELOAD ?? '';
      if (!existingPreload.split(/[:\s]+/).includes(this.shimPath)) {
        childEnv.LD_PRELOAD = existingPreload ? `${this.shimPath}:${existingPreload}` : this.shimPath;
      }
      if (childEnv.XIOFLOW_LANDLOCK_WRITE_ROOTS) {
        childEnv.XIOFLOW_LANDLOCK_WRITE_ROOTS = `${childEnv.XIOFLOW_LANDLOCK_WRITE_ROOTS}:${vfsTraceDir}`;
      }
    }

    const stdinPayload =
      command.stdin === undefined
        ? undefined
        : typeof command.stdin === 'string'
          ? Buffer.from(command.stdin, 'utf8')
          : Buffer.from(command.stdin);
    const isStreamStdin = command.stdinMode === 'stream';
    const helper = spawn(this.helperPath, [command.execPath, ...command.args], {
      cwd: command.cwd,
      env: childEnv,
      detached: true,
      stdio: [isStreamStdin || stdinPayload !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe', 'pipe'],
    });
    let rootPid: number;
    try {
      rootPid = await this.awaitSpawned(helper);
    } catch (err) {
      if (vfsTraceDir) {
        try { fs.rmSync(vfsTraceDir, { recursive: true, force: true }); } catch {}
      }
      throw err;
    }
    const session = this.openSession(helper, rootPid);
    session.vfsTraceDir = vfsTraceDir;
    session.vfsTracePath = vfsTracePath;
    session.vfsRootUnobserved = vfsRootUnobserved;

    const bootId = await this.facts.readBootId();
    // root 此刻阻塞在门上，exec 不改变创建时间：读到的就是目标程序的 OS 创建时间
    const osStartTimeMs = await readStartTime(rootPid);
    const identity: ProcessIdentity = {
      pid: rootPid,
      pgid: rootPid,
      startTimeMonotonic: Number(process.hrtime.bigint() / 1000n),
      spawnTime: new Date().toISOString(),
      osStartTime: osStartTimeMs !== null ? new Date(osStartTimeMs).toISOString() : undefined,
      commandFingerprint: computeCommandFingerprint(command.execPath, command.args),
      bootId: bootId ?? undefined,
    };
    session.identity = identity;
    if (session.treeEmpty && session.ctl.destroyed) this.rememberTerminal(session);

    this.writeStdin(helper, isStreamStdin, stdinPayload);
    let gateSettled = false;
    const sendGate = (line: string) => {
      if (gateSettled) return;
      gateSettled = true;
      this.send(session, line);
    };

    return {
      identity,
      stdin: isStreamStdin ? (helper.stdin ?? undefined) : undefined,
      stdout: redactSecretStream(helper.stdout!, resolvedEnvironment.secretValues),
      stderr: redactSecretStream(helper.stderr!, resolvedEnvironment.secretValues),
      onRootExit: this.rootExitPromise(session),
      onExit: new Promise<ExitFacts>((resolve) => {
        // close：helper 退出且目标继承的输出管道全部关闭（与 NodePlatformDriver 的 close 语义一致）
        helper.on('close', () => resolve(session.rootExit ?? { exitCode: null, signal: null }));
      }),
      rawProcess: {
        pid: rootPid,
        helperPid: helper.pid,
        // root 未被 helper 回收前 pid 不会被复用，由 helper 代发信号
        kill: (signal: NodeJS.Signals | number = 'SIGTERM') => {
          if (session.helperLost || session.rootExit || session.ctl.destroyed) return false;
          const signo = typeof signal === 'number' ? signal : os.constants.signals[signal];
          if (!Number.isInteger(signo) || signo <= 0) return false;
          return this.send(session, `signal ${signo}`);
        },
      },
      releaseGate: () => sendGate('go'),
      destroyGate: () => sendGate('abort'),
    };
  }

  public async verifyIdentity(identity: ProcessIdentity): Promise<IdentityVerificationResult> {
    if (this.terminalFact(identity)) return 'not_original_process';
    const session = this.sessions.get(identity.pid);
    if (session && !session.helperLost) {
      if (!this.matchesSession(session, identity)) return 'cannot_determine';
      // helper 是 root 的父进程：未回收之前 pid 不可能被复用，内存事实即可判定
      return session.rootExit ? 'not_original_process' : 'is_original_process';
    }
    return this.facts.verifyIdentity(identity);
  }

  public async sendSignal(identity: ProcessIdentity, signal: NodeJS.Signals): Promise<boolean> {
    if (this.terminalFact(identity)) return false;
    const signo = os.constants.signals[signal];
    if (!Number.isInteger(signo) || signo <= 0) return false;
    const session = this.sessions.get(identity.pid);
    if (session && !session.helperLost) {
      if (!this.matchesSession(session, identity) || session.rootExit || session.ctl.destroyed) {
        return false;
      }
      return this.send(session, `signal ${signo}`);
    }
    return this.facts.sendSignal(identity, signal);
  }

  public async terminate(identity: ProcessIdentity, graceMs: number = 2000): Promise<StopProcessResult> {
    if (this.terminalFact(identity)) return { stopped: 'confirmed_stopped', scope: this.treeScope() };
    const session = this.sessions.get(identity.pid);
    if (!session || session.helperLost) {
      // 不是本驱动持有的树（例如恢复期接手旧进程）或 helper 已丢失：只能退回操作系统事实
      return this.facts.terminate(identity, graceMs);
    }
    if (!this.matchesSession(session, identity)) {
      return { stopped: 'cannot_determine', scope: 'unknown', errorDetails: 'Process identity does not match the held reaper session' };
    }
    if (session.treeEmpty) {
      return { stopped: 'confirmed_stopped', scope: this.treeScope() };
    }
    session.stopPromise ??= this.requestStop(session, graceMs);
    return session.stopPromise;
  }

  /**
   * Linux：helper 是子收割者，脱离的后代必然回到它名下，`empty` 是证明，超时未空即 `residual`。
   * macOS：helper 只跟踪它看到的 fork，`empty` 不能排除未跟踪的逃逸者，只答 `unknown`。
   */
  public async settleTree(identity: ProcessIdentity, waitMs: number): Promise<TreeSettlement> {
    if (this.terminalFact(identity)) return process.platform === 'linux' ? 'empty' : 'unknown';
    const session = this.sessions.get(identity.pid);
    if (!session) return this.facts.settleTree(identity, waitMs);
    if (!this.matchesSession(session, identity)) return 'unknown';
    if (!session.treeEmpty && !session.helperLost) {
      await new Promise<void>((resolve) => {
        const settle = () => {
          clearTimeout(timer);
          const index = session.treeEmptyListeners.indexOf(settle);
          if (index !== -1) session.treeEmptyListeners.splice(index, 1);
          resolve();
        };
        const timer = setTimeout(settle, waitMs);
        session.treeEmptyListeners.push(settle);
      });
    }
    if (session.treeEmpty) {
      this.rememberTerminal(session);
      if (this.sessions.get(identity.pid) === session) this.sessions.delete(identity.pid);
      return process.platform === 'linux' ? 'empty' : 'unknown';
    }
    // helper 丢失：树不再被持有，退回操作系统事实
    if (session.helperLost) return this.facts.settleTree(identity, 0);
    // 会话留给随后的停止流水线：由 helper 回收它持有的残留
    return 'residual';
  }

  private treeScope(): StopProcessResult['scope'] {
    return process.platform === 'linux' ? 'subreaper_tree' : 'tracked_tree';
  }

  private matchesSession(session: ReaperSession, identity: ProcessIdentity): boolean {
    return session.identity?.startTimeMonotonic === identity.startTimeMonotonic
      && session.identity?.spawnTime === identity.spawnTime;
  }

  private terminalFact(identity: ProcessIdentity): boolean {
    const fact = this.terminalFacts.get(identity);
    return fact?.pid === identity.pid && fact.startTimeMonotonic === identity.startTimeMonotonic;
  }

  private harvestVfsTrace(session: ReaperSession): void {
    if (session.vfsTracePath) {
      session.vfsEvents = parseVfsTraceFile(session.vfsTracePath) ?? session.vfsEvents;
      session.vfsTracePath = undefined;
    }
    if (session.vfsRootUnobserved) {
      const base: VfsSyscallEvents = session.vfsEvents ?? {
        reads: [],
        listedDirs: [],
        writes: [],
        deletes: [],
        denials: [],
        shellExecs: [],
        shimLoaded: false,
      };
      session.vfsEvents = {
        ...base,
        unobservedExecs: [...new Set([...(base.unobservedExecs ?? []), session.vfsRootUnobserved])].sort(),
      };
    }
    if (session.vfsTraceDir) {
      try {
        fs.rmSync(session.vfsTraceDir, { recursive: true, force: true });
      } catch {}
      session.vfsTraceDir = undefined;
    }
    if (session.identity && this.terminalFacts.has(session.identity) && session.vfsEvents) {
      const prev = this.terminalFacts.get(session.identity)!;
      this.terminalFacts.set(session.identity, { ...prev, vfsEvents: session.vfsEvents });
    }
  }

  private rememberTerminal(session: ReaperSession): void {
    this.harvestVfsTrace(session);
    if (session.treeEmpty && session.identity) {
      this.terminalFacts.set(session.identity, {
        pid: session.rootPid,
        startTimeMonotonic: session.identity.startTimeMonotonic,
        rusage: session.rusage,
        vfsEvents: session.vfsEvents,
      });
    }
  }

  private async requestStop(session: ReaperSession, graceMs: number): Promise<StopProcessResult> {
    const reply = this.awaitStopReply(session, graceMs + 3000 + this.stopReplyMarginMs);
    this.send(session, `stop ${Math.max(0, Math.floor(graceMs))}`);
    const line = await reply;
    session.stopPromise = undefined;
    // 通道在停止请求在飞期间关闭，而 helper 关闭前已证明树空：停止请求无事可做
    // （没有残留可回收），结论与进入 terminate 时 treeEmpty 为真一致，不得改判 cannot_determine。
    // 自退出的根进程走 settleTree('residual') 来到这里时这条竞态是常态：helper 报完 empty 即退场。
    if (line === null && session.treeEmpty) {
      return { stopped: 'confirmed_stopped', scope: this.treeScope() };
    }
    if (line === 'stopped') {
      markTreeEmpty(session);
      return { stopped: 'confirmed_stopped', scope: this.treeScope() };
    }
    if (line?.startsWith('residual ')) {
      const residualPids = line
        .slice('residual '.length)
        .split(',')
        .map(Number)
        .filter((pid) => Number.isInteger(pid) && pid > 0);
      return {
        stopped: 'cannot_determine',
        scope: 'unknown',
        residualPids,
        errorDetails: `${HELPER_NAME} could not empty the process tree; still alive: ${residualPids.join(', ')}`,
      };
    }
    return {
      stopped: 'cannot_determine',
      scope: 'unknown',
      errorDetails: session.helperLost
        ? `${HELPER_NAME} exited before confirming the stop${session.lastError ? `: ${session.lastError}` : ''}`
        : `${HELPER_NAME} did not answer the stop request in time`,
    };
  }

  /** 等待第一条 `spawned <pid>`；helper 启动失败或先报错都显式拒绝。 */
  private awaitSpawned(helper: ChildProcess): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      const ctl = helper.stdio[3] as NodeJS.ReadableStream;
      let buffered = '';
      const fail = (err: Error) => {
        cleanup();
        reject(err);
      };
      const onData = (chunk: Buffer) => {
        buffered += chunk.toString('utf8');
        const nl = buffered.indexOf('\n');
        if (nl < 0) return;
        const line = buffered.slice(0, nl);
        cleanup();
        const match = /^spawned (\d+)$/.exec(line);
        if (!match) {
          helper.kill('SIGKILL');
          reject(new Error(`${HELPER_NAME} failed to start the process: ${line}`));
          return;
        }
        // 首行之后的内容交给会话解析
        if (buffered.length > nl + 1) ctl.unshift(Buffer.from(buffered.slice(nl + 1)));
        resolve(Number(match[1]));
      };
      const onError = (err: Error) => fail(err);
      const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
        fail(new Error(`${HELPER_NAME} exited before spawning (code=${code}, signal=${signal})`));
      const cleanup = () => {
        ctl.off('data', onData);
        helper.off('error', onError);
        helper.off('exit', onExit);
      };
      ctl.on('data', onData);
      helper.once('error', onError);
      helper.once('exit', onExit);
    });
  }

  private openSession(helper: ChildProcess, rootPid: number): ReaperSession {
    const session: ReaperSession = {
      helper,
      ctl: helper.stdio[3] as unknown as Socket,
      rootPid,
      rootExitListeners: [],
      rootExitErrorListeners: [],
      treeEmpty: false,
      treeEmptyListeners: [],
      helperLost: false,
    };
    this.sessions.set(rootPid, session);

    let buffered = '';
    session.ctl.on('data', (chunk: Buffer) => {
      buffered += chunk.toString('utf8');
      let nl: number;
      while ((nl = buffered.indexOf('\n')) >= 0) {
        const line = buffered.slice(0, nl);
        buffered = buffered.slice(nl + 1);
        this.onLine(session, line);
      }
    });
    session.ctl.on('error', () => {});
    // 以通道关闭为准而不是 helper 的 exit 事件：close 之前通道里的应答已全部读完
    session.ctl.on('close', () => {
      if (!session.treeEmpty) session.helperLost = true;
      session.onStopReply?.(null);
      for (const listener of session.treeEmptyListeners.splice(0)) listener();
      this.rememberTerminal(session);
      if (this.sessions.get(rootPid) === session) this.sessions.delete(rootPid);
      if (!session.rootExit) this.watchOrphanedRoot(session);
    });
    return session;
  }

  private onLine(session: ReaperSession, line: string): void {
    const exit = /^exit (-|\d+) (-|\d+)$/.exec(line);
    if (exit) {
      const facts: ExitFacts = {
        exitCode: exit[1] === '-' ? null : Number(exit[1]),
        signal: exit[2] === '-' ? null : signalName(Number(exit[2])),
      };
      session.rootExit = facts;
      for (const listener of session.rootExitListeners.splice(0)) listener(facts);
      session.rootExitErrorListeners.length = 0;
      // root 已结束：剩余后代由 helper 继续持有，不再阻止宿主进程退出（宿主退出即 EOF，helper 清场）
      session.helper.unref();
      session.ctl.unref();
    } else if (line === 'empty') {
      markTreeEmpty(session);
    } else if (line === 'stopped' || line.startsWith('residual ')) {
      session.onStopReply?.(line);
    } else if (line.startsWith('rusage ')) {
      const match = /^rusage (\d+) (\d+)$/.exec(line);
      if (match) {
        const rssBytes = Number(match[1]);
        const cpuTimeMs = Number(match[2]);
        session.rusage = {
          rssBytes: Math.max(session.rusage?.rssBytes ?? 0, rssBytes),
          cpuTimeMs: Math.max(session.rusage?.cpuTimeMs ?? 0, cpuTimeMs),
        };
      }
    } else if (line.startsWith('error ')) {
      session.lastError = line.slice('error '.length);
    }
  }

  private rootExitPromise(session: ReaperSession): Promise<ExitFacts> {
    return new Promise<ExitFacts>((resolve, reject) => {
      if (session.rootExit) resolve(session.rootExit);
      else if (session.rootExitError) reject(session.rootExitError);
      else {
        session.rootExitListeners.push(resolve);
        session.rootExitErrorListeners.push(reject);
      }
    });
  }

  /** helper 丢失而 root 退出事实未知：不编造退出码，只观察 root 何时不再存活。 */
  private watchOrphanedRoot(session: ReaperSession): void {
    let checking = false;
    const timer = setInterval(() => {
      if (checking || !session.identity) return;
      checking = true;
      void this.facts.verifyIdentity(session.identity).then((verification) => {
        if (verification !== 'not_original_process') return;
        clearInterval(timer);
        const facts: ExitFacts = { exitCode: null, signal: null };
        session.rootExit = facts;
        for (const listener of session.rootExitListeners.splice(0)) listener(facts);
        session.rootExitErrorListeners.length = 0;
      }, (error: unknown) => {
        clearInterval(timer);
        session.rootExitError = error instanceof Error ? error : new Error(String(error));
        for (const listener of session.rootExitErrorListeners.splice(0)) listener(session.rootExitError);
        session.rootExitListeners.length = 0;
      }).finally(() => { checking = false; });
    }, 100);
    timer.unref();
  }

  private awaitStopReply(session: ReaperSession, timeoutMs: number): Promise<string | null> {
    return new Promise<string | null>((resolve) => {
      if (session.helperLost) {
        resolve(null);
        return;
      }
      const timer = setTimeout(() => settle(null), timeoutMs);
      const settle = (line: string | null) => {
        clearTimeout(timer);
        session.onStopReply = undefined;
        resolve(line);
      };
      session.onStopReply = settle;
    });
  }

  private send(session: ReaperSession, line: string): boolean {
    if (session.ctl.destroyed) return false;
    try {
      session.ctl.write(`${line}\n`);
      return true;
    } catch {
      return false;
    }
  }

  private writeStdin(helper: ChildProcess, isStream: boolean, payload: Buffer | undefined): void {
    if (!helper.stdin) return;
    helper.stdin.on('error', () => {});
    if (isStream) {
      if (payload !== undefined) helper.stdin.write(payload);
    } else if (payload !== undefined) {
      // 一次性 stdin：写入后关闭。子进程不读就退出的 EPIPE 不是启动失败，由退出码体现。
      helper.stdin.end(payload);
    }
  }
}

function markTreeEmpty(session: ReaperSession): void {
  session.treeEmpty = true;
  for (const listener of session.treeEmptyListeners.splice(0)) listener();
}

function signalName(signo: number): NodeJS.Signals | null {
  const signals = os.constants.signals as Record<string, number>;
  return (Object.keys(signals).find((name) => signals[name] === signo) as NodeJS.Signals | undefined) ?? null;
}
