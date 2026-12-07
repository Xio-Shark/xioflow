import { spawn, ChildProcess } from 'node:child_process';
import os from 'node:os';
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
} from './types.js';
import { IdentityVerificationResult } from '../types.js';
import { readBootId, readStartTime, getGroupMembers } from './process-facts.js';
import { ProcessSampler, type ProcessSnapshotMap } from './sampler.js';
import { ProcessObservationError } from './observation.js';
import { detectAvailableConfinementDrivers } from '../confinement/detector.js';
import { computeCommandFingerprint, resolveExecutable } from './spawn-support.js';
import { redactSecretStream, resolveCommandEnvironment } from './secret-env.js';

export interface NodePlatformDriverOptions {
  resolveSecret?: SecretResolver;
}

export class NodePlatformDriver implements PlatformDriver {
  public readonly name = 'node-default';
  private readonly secretResolver?: SecretResolver;
  private cachedBootId: Promise<string | null> = readBootId();
  private sampler: ProcessSampler = ProcessSampler.getInstance();

  constructor(options: NodePlatformDriverOptions = {}) {
    this.secretResolver = options.resolveSecret;
  }

  public get secretResolution(): boolean {
    return this.secretResolver !== undefined;
  }

  public async readBootId(): Promise<string | null> {
    return this.cachedBootId;
  }

  public async getGroupEvidence(pgid: number): Promise<{ pid: number; startTimeMs: number | null }[]> {
    return getGroupMembers(pgid);
  }

  public readonly capabilities: PlatformCapabilities = {
    // Windows 无进程组语义：process.kill(-pid) 会失败并退化为只杀直接子进程，
    // 所以必须如实声明不支持，让准入期拒绝 hard 请求而不是静默降级。
    processGroupKill: process.platform !== 'win32',
    accurateStartTime: true,
    startTimeSource: process.platform === 'linux' ? 'procfs' : process.platform === 'darwin' ? 'ps_lstart' : 'none',
    memoryHardLimit: false, // macOS/Node.js 默认不支持进程树 cgroup 内存硬限
    pidsLimit: false,
    cpuLimit: false,
    // 后代枚举依赖 ps(1)：Windows 上无法枚举，不能谎报 full。
    descendantEnumeration: process.platform === 'win32' ? 'none' : 'full',
    // 门管道受控启动：POSIX 平台下通过 /bin/sh 与 stdio[3] 实现
    gatedSpawn: process.platform !== 'win32',
    confinement: detectAvailableConfinementDrivers(),
  };

  // 内存中追踪当前驱动启动的所有活跃进程
  private activeHandles: Map<number, { handle: ManagedProcessHandle; child: ChildProcess; startTime: number }> =
    new Map();
  // 持续累积后代 PID 集合：leaderPid -> Set<descendantPid>
  private cumulativeDescendantsMap: Map<number, Set<number>> = new Map();

  public async spawn(command: StructuredCommand, context: SpawnContext = {}): Promise<ManagedProcessHandle> {
    const stdinPayload =
      command.stdin === undefined
        ? undefined
        : typeof command.stdin === 'string'
          ? Buffer.from(command.stdin, 'utf8')
          : Buffer.from(command.stdin);

    const resolvedEnvironment = await resolveCommandEnvironment(command, this.secretResolver, context);
    const childEnv = resolvedEnvironment.env;

    const useGatedSpawn = Boolean(this.capabilities.gatedSpawn);

    // 门管道模式下，先验证二进制是否存在与可执行（P0-3 / 契约 #1 保证）
    if (useGatedSpawn) {
      const resolved = resolveExecutable(command.execPath, childEnv.PATH);
      if (!resolved) {
        const err = new Error(`spawn ${command.execPath} ENOENT`);
        (err as any).code = 'ENOENT';
        (err as any).syscall = `spawn ${command.execPath}`;
        (err as any).path = command.execPath;
        return Promise.reject(err);
      }
    }

    return new Promise<ManagedProcessHandle>((resolve, reject) => {
      let child: ChildProcess;
      let gatePipe: any = null;
      let gateReleased = false;

      const isStreamStdin = command.stdinMode === 'stream';
      const stdinOption = (isStreamStdin || stdinPayload !== undefined) ? 'pipe' : 'ignore';

      try {
        if (useGatedSpawn) {
          const springboard = 'IFS= read -r _ <&3 || exit 125; exec 3<&-; exec "$0" "$@";';
          child = spawn('/bin/sh', ['-c', springboard, command.execPath, ...command.args], {
            cwd: command.cwd,
            env: childEnv,
            detached: true,
            stdio: [stdinOption, 'pipe', 'pipe', 'pipe'],
          });
          gatePipe = child.stdio[3];
        } else {
          child = spawn(command.execPath, command.args, {
            cwd: command.cwd,
            env: childEnv,
            detached: true,
            stdio: [stdinOption, 'pipe', 'pipe'],
          });
        }
      } catch (err) {
        return reject(err);
      }

      let hasSpawned = false;

      child.on('error', (err) => {
        if (!hasSpawned) {
          reject(err);
        }
      });

      child.on('spawn', async () => {
        hasSpawned = true;
        const pid = child.pid!;
        const startTimeMonotonic = Number(process.hrtime.bigint() / 1000n);
        const spawnTime = new Date().toISOString();
        const bootId = await this.cachedBootId;
        // 门管道模式下子进程此刻阻塞在门上，exec 不改变创建时间，这里读到的就是目标程序的 OS 创建时间。
        // 非门控模式下短命进程可能已被回收而读不到，此时如实缺省，跨重启核验会返回 cannot_determine。
        const osStartTimeMs = await readStartTime(pid);
        const identity: ProcessIdentity = {
          pid,
          pgid: pid,
          startTimeMonotonic,
          spawnTime,
          osStartTime: osStartTimeMs !== null ? new Date(osStartTimeMs).toISOString() : undefined,
          commandFingerprint: computeCommandFingerprint(command.execPath, command.args),
          bootId: bootId ?? undefined,
        };

        const cumSet = new Set<number>();
        this.cumulativeDescendantsMap.set(pid, cumSet);
        const stopWatchingTree = this.sampler.watchProcessTree(pid, cumSet);

        const exitPromise = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>(
          (exitResolve) => {
            const cleanup = () => {
              this.activeHandles.delete(pid);
              stopWatchingTree();
              this.cumulativeDescendantsMap.delete(pid);
            };
            // 退出事实只来自真实的 close。spawn 之后的 'error'（kill / IPC 失败等）不代表进程已退出，
            // 进程结束时 Node 仍会发出 exit/close，因此这里不结清、也不编造 exitCode。
            child.on('close', (exitCode, signal) => {
              cleanup();
              exitResolve({ exitCode, signal });
            });
          }
        );

        // 根进程真实退出事实：后代仍持有管道时 close 会推迟，这里的 exit 不会。
        const rootExitPromise = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>(
          (rootResolve) => {
            let settled = false;
            const settle = (exitCode: number | null, signal: NodeJS.Signals | null) => {
              if (settled) return;
              settled = true;
              rootResolve({ exitCode, signal });
            };
            child.on('exit', (exitCode, signal) => settle(exitCode, signal));
            child.on('close', (exitCode, signal) => settle(exitCode, signal));
          }
        );

        const releaseGate = () => {
          if (!gateReleased && gatePipe && !gatePipe.destroyed) {
            gateReleased = true;
            try {
              gatePipe.write('GO\n');
              gatePipe.end();
            } catch {}
          }
        };

        const destroyGate = () => {
          if (!gateReleased && gatePipe && !gatePipe.destroyed) {
            gateReleased = true;
            try {
              gatePipe.destroy();
            } catch {}
          }
        };

        const handle: ManagedProcessHandle = {
          identity,
          stdin: isStreamStdin ? (child.stdin ?? undefined) : undefined,
          stdout: redactSecretStream(child.stdout!, resolvedEnvironment.secretValues),
          stderr: redactSecretStream(child.stderr!, resolvedEnvironment.secretValues),
          onRootExit: rootExitPromise,
          onExit: exitPromise,
          rawProcess: child,
          releaseGate: useGatedSpawn ? releaseGate : undefined,
          destroyGate: useGatedSpawn ? destroyGate : undefined,
        };

        this.activeHandles.set(pid, { handle, child, startTime: startTimeMonotonic });

        if (isStreamStdin) {
          if (child.stdin) {
            child.stdin.on('error', () => {});
            if (stdinPayload !== undefined) {
              child.stdin.write(stdinPayload);
            }
          }
        } else if (stdinPayload !== undefined && child.stdin) {
          // 一次性 stdin：写入后关闭。子进程不读就退出的 EPIPE 不是启动失败，由退出码体现。
          child.stdin.on('error', () => {});
          child.stdin.end(stdinPayload);
        }

        resolve(handle);
      });
    });
  }

  public async verifyIdentity(identity: ProcessIdentity): Promise<IdentityVerificationResult> {
    // In-process ownership remains usable even when OS-wide observation is denied.
    if (!this.isPidAlive(identity.pid)) {
      return 'not_original_process';
    }

    // 2. bootId 核对：宿主若已重启，绝不盲目信任 PID (P0-1)
    const currentBootId = await this.readBootId();
    if (identity.bootId && currentBootId && identity.bootId !== currentBootId) {
      return 'cannot_determine';
    }

    // 3. 核对内存中本驱动登记的启动记录
    const tracked = this.activeHandles.get(identity.pid);
    if (tracked) {
      if (
        identity.startTimeMonotonic &&
        Math.abs(tracked.startTime - identity.startTimeMonotonic) < 10000 // 10ms 误差内
      ) {
        return 'is_original_process';
      }
      return 'cannot_determine';
    }

    try {
      if (await this.sampler.isZombie(identity.pid)) return 'not_original_process';
    } catch (error) {
      if (error instanceof ProcessObservationError) return 'cannot_determine';
      throw error;
    }

    // 4. 跨崩溃/重启核验（§4.1.1）：唯一可信证据是 spawn 时登记的 OS 创建时间。
    //    宿主记录的 spawnTime 与「命令行包含 execPath」都不是身份证据；commandFingerprint
    //    也不参与判定——shebang 脚本（npm、pnpm、python 脚本）与改写 argv 的程序会让 OS 可见命令行
    //    与登记的 argv 不一致，拿它做否定会把真正的原进程判成陌生进程。
    const recordedStartMs = identity.osStartTime ? Date.parse(identity.osStartTime) : NaN;
    if (isNaN(recordedStartMs)) {
      return 'cannot_determine';
    }
    const actualStartMs = await readStartTime(identity.pid);
    if (actualStartMs === null) {
      // 读不到创建时间最常见的原因是进程恰好在核验途中退出并被回收（步骤 1 与此处之间的竞争）。
      // 先复核存活：进程已不存在就是"不是原进程在运行"，交给恢复的进程组证据核验；仍存活才是真的无法判定。
      if (!this.isPidAlive(identity.pid)) {
        return 'not_original_process';
      }
      try {
        const fresh = await this.sampler.getSnapshot(0);
        if (await this.sampler.isZombie(identity.pid, fresh)) return 'not_original_process';
        if (!fresh.has(identity.pid) && !this.isPidAlive(identity.pid)) return 'not_original_process';
      } catch (error) {
        if (!(error instanceof ProcessObservationError)) throw error;
      }
      return 'cannot_determine';
    }
    // 同一来源（procfs 或 ps lstart）对同一进程的读数是确定的，按原值比对，不设宽限。
    return actualStartMs === recordedStartMs ? 'is_original_process' : 'not_original_process';
  }

  public async sendSignal(identity: ProcessIdentity, signal: NodeJS.Signals): Promise<boolean> {
    const signo = os.constants.signals[signal];
    if (!Number.isInteger(signo) || signo <= 0) return false;
    const tracked = this.activeHandles.get(identity.pid);
    if (tracked) {
      if (
        identity.startTimeMonotonic &&
        Math.abs(tracked.startTime - identity.startTimeMonotonic) < 10000
      ) {
        return tracked.child.kill(signal);
      }
      return false;
    }
    const verification = await this.verifyIdentity(identity);
    if (verification !== 'is_original_process') return false;
    try {
      process.kill(identity.pid, signal);
      return true;
    } catch (err: any) {
      if (err?.code === 'ESRCH') return false;
      throw err;
    }
  }

  public async terminate(
    identity: ProcessIdentity,
    graceMs: number = 2000
  ): Promise<StopProcessResult> {
    try {
      return await this.terminateWithEvidence(identity, graceMs);
    } catch (error) {
      if (!(error instanceof ProcessObservationError)) throw error;
      // Missing OS evidence does not authorize signalling a potentially reused PID.
      return {
        stopped: 'cannot_determine', scope: 'unknown',
        errorDetails: error.message,
      };
    }
  }

  private async terminateWithEvidence(identity: ProcessIdentity, graceMs: number): Promise<StopProcessResult> {
    const pid = identity.pid;
    const cumSet = this.cumulativeDescendantsMap.get(pid);

    // 1. 终止前先枚举后代进程树，捕获所有组内进程与逃逸进程
    this.sampler.clearCache();
    const initialTree = await this.sampler.getProcessTree(pid, undefined, cumSet ? Array.from(cumSet) : undefined);
    if (cumSet) {
      for (const d of initialTree.allDescendants) {
        cumSet.add(d);
      }
    }
    const allTrackedPids = new Set<number>([pid, ...initialTree.allDescendants]);
    if (cumSet) {
      for (const cp of cumSet) {
        allTrackedPids.add(cp);
      }
    }

    // 若原主进程已死且无任何进程组或后代存活，直接收尾
    const isGroupAlive = await this.sampler.isGroupAlive(pid);
    const beforeSignals = await this.sampler.classifyPids(allTrackedPids);
    if (!isGroupAlive && beforeSignals.runningPids.length === 0) {
      this.cumulativeDescendantsMap.delete(pid);
      return { stopped: 'confirmed_stopped', scope: 'direct_child', ...(beforeSignals.unreapedPids.length ? { unreapedPids: beforeSignals.unreapedPids } : {}) };
    }

    // 第一阶段：SIGINT 中断信号至整组
    let groupSignalRejected = false;
    try {
      this.sendSignalToGroup(pid, 'SIGINT');
    } catch (err: any) {
      // 整组信号被拒（macOS 对刚退出、尚待回收的组 leader 返回 EPERM）：不抛给停止
      // 流水线，也不退回向单 PID 发信号（N5 / 契约 #42）。后续阶段同样发不出去，
      // 改为按原宽限观察自行退场，结论交给下面的残留扫描按事实给出。
      if (!err || err.code !== 'EPERM') throw err;
      groupSignalRejected = true;
    }
    let exited = await this.waitForGroupAndPids(pid, initialTree.inGroupDescendants, graceMs);

    if (!exited && !groupSignalRejected) {
      // 第二阶段：SIGTERM 终止信号至整组
      this.sendSignalToGroup(pid, 'SIGTERM');
      exited = await this.waitForGroupAndPids(pid, initialTree.inGroupDescendants, 1000);
    }

    if (!exited && !groupSignalRejected) {
      // 第三阶段：SIGKILL 强制终止至整组
      this.sendSignalToGroup(pid, 'SIGKILL');
      exited = await this.waitForGroupAndPids(pid, initialTree.inGroupDescendants, 1000);
    }

    // 组空后再次扫描后代，核查是否有任何残留进程或 setsid 逃逸孤儿
    this.sampler.clearCache();
    const postTree = await this.sampler.getProcessTree(pid, undefined, cumSet ? Array.from(cumSet) : undefined);
    for (const p of postTree.allDescendants) {
      allTrackedPids.add(p);
    }
    if (cumSet) {
      for (const cp of cumSet) {
        allTrackedPids.add(cp);
      }
    }

    // 探活所有曾属于该进程树的后代
    const residuals = await this.sampler.classifyPids(allTrackedPids);
    const aliveResiduals = residuals.runningPids;

    if (aliveResiduals.length > 0) {
      // 存在逃逸或残留孤儿，如实标记 cannot_determine 与 residualPids
      return {
        stopped: 'cannot_determine',
        scope: 'unknown',
        residualPids: aliveResiduals,
        ...(residuals.unreapedPids.length ? { unreapedPids: residuals.unreapedPids } : {}),
        errorDetails: `Residual or escaped processes still alive after termination: ${aliveResiduals.join(', ')}`,
      };
    }

    this.cumulativeDescendantsMap.delete(pid);
    return { stopped: 'confirmed_stopped', scope: 'process_group', ...(residuals.unreapedPids.length ? { unreapedPids: residuals.unreapedPids } : {}) };
  }

  /**
   * 只能看到仍留在原进程组里的后代：它们在 waitMs 内没结束就是 `residual`。
   * 组空不能证明树空——setsid 换了进程组的逃逸者对 ps 的组视图不可见，所以只答 `unknown`。
   */
  public async settleTree(identity: ProcessIdentity, waitMs: number): Promise<TreeSettlement> {
    const pgid = identity.pgid;
    if (pgid === undefined || !this.capabilities.processGroupKill) return 'unknown';
    const deadline = Date.now() + waitMs;
    for (;;) {
      this.sampler.clearCache();
      try {
        if (!(await this.sampler.isGroupAlive(pgid))) return 'unknown';
      } catch (error) {
        if (error instanceof ProcessObservationError) return 'unknown';
        throw error;
      }
      if (Date.now() >= deadline) return 'residual';
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  public async terminateGroup(pgid: number, graceMs: number = 2000): Promise<StopProcessResult> {
    try {
      return await this.terminateGroupWithEvidence(pgid, graceMs);
    } catch (error) {
      if (!(error instanceof ProcessObservationError)) throw error;
      return { stopped: 'cannot_determine', scope: 'unknown', errorDetails: error.message };
    }
  }

  private async terminateGroupWithEvidence(pgid: number, graceMs: number): Promise<StopProcessResult> {
    if (!this.capabilities.processGroupKill) {
      return {
        stopped: 'not_stopped',
        scope: 'unknown',
        errorDetails: 'process groups are not supported on this platform',
      };
    }
    const stopped = (snapshot: ProcessSnapshotMap): StopProcessResult => {
      const unreapedPids = [...snapshot.values()].filter((entry) => entry.pgid === pgid && entry.state === 'Z').map((entry) => entry.pid);
      return { stopped: 'confirmed_stopped', scope: 'process_group', ...(unreapedPids.length ? { unreapedPids } : {}) };
    };
    this.sampler.clearCache();
    let snapshot = await this.sampler.getSnapshot(0);
    if (!(await this.sampler.isGroupAlive(pgid, snapshot))) {
      return stopped(snapshot);
    }

    this.sendSignalToGroup(pgid, 'SIGKILL');
    const start = Date.now();
    while (Date.now() - start < graceMs) {
      this.sampler.clearCache();
      snapshot = await this.sampler.getSnapshot(0);
      if (!(await this.sampler.isGroupAlive(pgid, snapshot))) {
        this.cumulativeDescendantsMap.delete(pgid);
        return stopped(snapshot);
      }
      await new Promise((r) => setTimeout(r, 25));
    }

    snapshot = await this.sampler.getSnapshot(0);
    const survivors: number[] = [];
    for (const entry of snapshot.values()) {
      if (entry.state === 'Z') continue;
      if (entry.pgid === pgid) survivors.push(entry.pid);
    }
    return survivors.length === 0 ? stopped(snapshot) : {
      stopped: 'cannot_determine',
      scope: 'process_group',
      residualPids: survivors.length > 0 ? survivors : undefined,
    };
  }

  public async sampleMetrics(
    identity: ProcessIdentity
  ): Promise<{ rssBytes: number; pidsCount: number; cpuTimeMs: number }> {
    const snapshot = await this.sampler.getSnapshot(100);
    if (!snapshot.has(identity.pid) && this.isPidAlive(identity.pid)) {
      throw new ProcessObservationError(
        `Process ${identity.pid} is alive but missing from the process snapshot`,
        new Error('incomplete process table observation'),
      );
    }
    const knownDescendants = this.cumulativeDescendantsMap.get(identity.pid);
    for (const pid of knownDescendants ?? []) {
      if (this.isPidAlive(pid) && !snapshot.has(pid)) {
        throw new ProcessObservationError(
          `Descendant ${pid} is alive but missing from the process snapshot`,
          new Error('incomplete process table observation'),
        );
      }
    }
    const tree = await this.sampler.getProcessTree(identity.pid, snapshot);
    const targetPids = [identity.pid, ...tree.allDescendants].filter((p) => this.isPidAlive(p));
    if (targetPids.length === 0) {
      return { rssBytes: 0, pidsCount: 0, cpuTimeMs: 0 };
    }
    return this.sampler.sampleMetrics(targetPids, snapshot);
  }

  private isPidAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err: any) {
      return err.code === 'EPERM';
    }
  }

  private sendSignalToGroup(pid: number, signal: NodeJS.Signals): void {
    try {
      process.kill(-pid, signal);
    } catch (err: any) {
      if (err && err.code === 'ESRCH') {
        // ESRCH 表示该进程组已不存在或已完全清空，如实返回
        return;
      }
      // 其他错误（如 EPERM）如实上抛，禁止退回向单 PID 发信号（N5 / 契约 #42）
      throw err;
    }
  }

  private async waitForGroupAndPids(
    pid: number,
    inGroupPids: number[],
    timeoutMs: number
  ): Promise<boolean> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      this.sampler.clearCache();
      const snapshot = await this.sampler.getSnapshot(0);
      const grpAlive = await this.sampler.isGroupAlive(pid, snapshot);
      const { runningPids } = await this.sampler.classifyPids([pid, ...inGroupPids], snapshot);

      if (!grpAlive && runningPids.length === 0) {
        return true;
      }
      await new Promise((r) => setTimeout(r, 50));
    }

    this.sampler.clearCache();
    const snapshot = await this.sampler.getSnapshot(0);
    const stillGrp = await this.sampler.isGroupAlive(pid, snapshot);
    const { runningPids } = await this.sampler.classifyPids([pid, ...inGroupPids], snapshot);
    return !stillGrp && runningPids.length === 0;
  }
}
