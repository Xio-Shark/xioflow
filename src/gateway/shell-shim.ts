import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ExecutionDomain } from '../domain.js';
import { createRequestConfigSnapshot } from '../config/snapshot.js';
import { detectAvailableConfinementDrivers } from '../confinement/detector.js';
import { LandlockConfinementDriver } from '../confinement/landlock.js';
import { CgroupPlatformDriver } from '../driver/cgroup-driver.js';
import { NodePlatformDriver } from '../driver/node-driver.js';
import { locateNativeShimLibrary, locateReaperHelper, ReaperPlatformDriver } from '../driver/reaper-driver.js';
import { PlatformDriver, StructuredCommand } from '../driver/types.js';
import { resolveExecutable } from '../driver/spawn-support.js';
import { GitShadowSnapshotDriver } from '../snapshot/git-shadow.js';
import { ProcessSupervisor } from '../supervisor/supervisor.js';
import { collectReadSet, normalizeAccessTimes, probeReadTracking } from '../workspace/read-tracking.js';
import { Http304CausalCache } from './http304-cache.js';
import {
  Http304CacheAdapter,
  ParsedToolCall,
  RecordedGatewayTurn,
  redactTurnForPersistence,
  ShellExecRequest,
  ShellExecResponse,
  startWireProxy,
  WireProtocolName,
  WireProxyHandle,
  WireProxyOptions,
  writeGatewayInFlightTool,
} from './wire-proxy.js';
import { createShellShimDir, startDoubleForkedWatchdog } from './shim-scripts.js';
import { interceptAgentUpstream, parseSyscallTraceFile, SHELL_READ_TRACK_SKIP } from './agent-intercept.js';

export { createShellShimDir } from './shim-scripts.js';
export { interceptAgentUpstream } from './agent-intercept.js';

/**
 * Default safety margin (ms) subtracted from a model tool_call timeout so the
 * kernel's stop ladder (1500ms SIGINT + 1000ms SIGTERM + SIGKILL) finishes and
 * confirms process-tree termination before an external CLI's own timer fires.
 */
export const DEFAULT_UPSTREAM_TIMEOUT_MARGIN_MS = 2650;

export type DriverMode = 'auto' | 'reaper' | 'node' | 'cgroup';

export interface WrapAgentOptions {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
  driver?: DriverMode | PlatformDriver;
  domain?: ExecutionDomain;
  domainPath?: string;
  domainId?: string;
  runId?: string;
  upstreamUrl?: string | Partial<Record<WireProtocolName | 'default', string>>;
  tape?: WireProxyOptions['tape'];
  http304Cache?: Http304CacheAdapter | false;
  onTurnCompleted?: (turn: RecordedGatewayTurn) => Promise<void> | void;
  onShellExecOverride?: (params: {
    req: ShellExecRequest;
    turnIndex: number;
    activeToolCall?: ParsedToolCall;
    defaultExec: () => Promise<ShellExecResponse>;
  }) => Promise<ShellExecResponse>;
  /** Forward agent stdout/stderr to caller's process.stdout/stderr (default: false in programmatic API, true in CLI). */
  inheritStdio?: boolean;
  timeoutMs?: number;
  /**
   * Safety margin subtracted from model-supplied tool_call timeoutMs before scheduling
   * the kernel stop ladder (default: DEFAULT_UPSTREAM_TIMEOUT_MARGIN_MS = 2650).
   */
  upstreamTimeoutMarginMs?: number;
  maxOutputBytes?: number;
  /** Optional OS filesystem confinement for tool executions (e.g. true or 'landlock' / 'sandbox-exec'). */
  confinement?: boolean | string;
  /** Writable roots when `confinement` is enabled (defaults to `[cwd, os.tmpdir()]`). */
  writableRoots?: string[];
  /** Persist raw user/system/assistant prompt text in gateway-traces & http304-cache on disk (default: false). */
  persistRawPrompts?: boolean;
}

export interface WrapAgentResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  runId: string;
  domainPath: string;
  proxyStats: {
    requests: number;
    mainRequests: number;
    upstreamRequests: number;
    cacheHits304: number;
    turns: RecordedGatewayTurn[];
  };
  residualProcessesReaped: boolean;
}

function findReaperBinary(): string | null {
  const fromLocator = locateReaperHelper();
  if (fromLocator) return fromLocator;
  if (process.env.XIOFLOW_REAPER_PATH) return null;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../native', `${process.platform}-${process.arch}`, 'xioflow-reaper'),
    path.resolve(here, '../../dist/native', `${process.platform}-${process.arch}`, 'xioflow-reaper'),
  ];
  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return c;
    } catch {}
  }
  return null;
}

export function resolveDriver(spec: DriverMode | PlatformDriver = 'auto'): PlatformDriver {
  if (typeof spec !== 'string') return spec;
  const helperPath = findReaperBinary();
  if (spec === 'reaper') return new ReaperPlatformDriver(helperPath ? { helperPath } : {});
  if (spec === 'node') return new NodePlatformDriver();
  if (spec === 'cgroup') return new CgroupPlatformDriver();
  if ((process.platform === 'linux' || process.platform === 'darwin') && helperPath) {
    return new ReaperPlatformDriver({ helperPath });
  }
  return new NodePlatformDriver();
}

/**
 * Dual-boundary transparent agent wrapper (`xio wrap <agent>`):
 * - Upper Boundary: Four-protocol LLM Wire Proxy (`startWireProxy`)
 * - Lower Boundary: OS Process & Shell Shim (`ProcessSupervisor` + `ReaperPlatformDriver` + crash watchdog)
 */
export async function wrapAgent(options: WrapAgentOptions): Promise<WrapAgentResult> {
  // Landlock capability is on the sync hot path (driver capabilities, kernel status),
  // so resolve its ABI version before any driver is constructed.
  await LandlockConfinementDriver.probe();
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const ownsDomain = !options.domain;
  const domainPath = path.resolve(options.domain?.domainPath ?? options.domainPath ?? path.join(cwd, '.xioflow-kernel'));
  const domainId = options.domain?.domainId ?? options.domainId ?? 'default';
  const domain = options.domain ?? ExecutionDomain.acquire(domainPath, domainId);
  const baseDriver = resolveDriver(options.driver ?? 'auto');
  const watchedPids = new Set<number>();
  let watchdogStream: http.ServerResponse | undefined;
  const sendToWatchdog = (msg: Record<string, unknown>) => {
    if (msg.type === 'watch' && typeof msg.pid === 'number') {
      watchedPids.add(msg.pid);
    }
    if (watchdogStream && !watchdogStream.writableEnded && !watchdogStream.destroyed) {
      try {
        watchdogStream.write(`${JSON.stringify(msg)}\n`);
      } catch {}
    }
  };

  const origSpawn = baseDriver.spawn.bind(baseDriver);
  baseDriver.spawn = async (cmd) => {
    const h = await origSpawn(cmd);
    sendToWatchdog({ type: 'watch', pid: h.identity.pid });
    const helperPid = (h.rawProcess as any)?.helperPid;
    if (typeof helperPid === 'number' && helperPid > 1) {
      sendToWatchdog({ type: 'watch', pid: helperPid });
    }
    return h;
  };
  const driver = baseDriver;

  const snapshotDriver = new GitShadowSnapshotDriver();
  const supervisor = new ProcessSupervisor(domain, driver, snapshotDriver);
  const runId = options.runId ?? `wrap-run-${crypto.randomUUID().slice(0, 8)}`;

  const store = domain.getStore();
  const taskId = 'wrap-task';
  if (!store.getTask(taskId)) {
    store.saveTask({
      id: taskId,
      domainId: domain.domainId,
      name: 'Wrapped Agent Task',
      createdAt: new Date().toISOString(),
    });
  }
  if (!store.getRun(runId)) {
    store.saveRun({
      id: runId,
      taskId,
      domainId: domain.domainId,
      owner: 'xio-wrap',
      status: 'running',
      startedAt: new Date().toISOString(),
    });
  }

  let subOpCounter = 0;
  const activeToolOpIds = new Set<string>();
  let isGitRepo: boolean | undefined;
  const dynamicUpstream: Partial<Record<WireProtocolName | 'default', string>> = {};
  const persistRawPrompts = options.persistRawPrompts === true;
  const timeoutMarginMs = options.upstreamTimeoutMarginMs ?? DEFAULT_UPSTREAM_TIMEOUT_MARGIN_MS;
  const http304Cache =
    options.http304Cache === false
      ? undefined
      : (options.http304Cache ?? new Http304CausalCache({ domain, domainPath, workspaceRoot: cwd, persistRawPrompts }));

  const traceDir = path.join(domainPath, 'gateway-traces');
  const syscallTraceDir = path.join(domainPath, 'syscall-traces');
  try {
    fs.mkdirSync(syscallTraceDir, { recursive: true, mode: 0o700 });
  } catch {}
  const agentSyscallTracePath = path.join(syscallTraceDir, `${runId}-agent.trace`);
  const shimSoPath = locateNativeShimLibrary();
  let totalReadFiles = 0;
  let totalWriteFiles = 0;
  let totalDeletedFiles = 0;
  let totalDeniedFiles = 0;

  const saveTraceBundle = (turns: RecordedGatewayTurn[]) => {
    try {
      fs.mkdirSync(traceDir, { recursive: true, mode: 0o700 });
      const turnsForDisk = persistRawPrompts ? turns : turns.map(redactTurnForPersistence);
      fs.writeFileSync(
        path.join(traceDir, `${runId}.json`),
        JSON.stringify(
          {
            runId,
            domainId,
            domainPath,
            workspaceRoot: cwd,
            promptsRedacted: !persistRawPrompts,
            updatedAt: new Date().toISOString(),
            turns: turnsForDisk,
          },
          null,
          2
        ),
        { mode: 0o600 }
      );
    } catch {}
  };

  const drainAgentDirectSyscalls = (targetTurn?: RecordedGatewayTurn) => {
    const lastTurn = targetTurn ?? proxy?.state.turns.at(-1);
    if (!lastTurn) return;
    const traced = parseSyscallTraceFile(agentSyscallTracePath, cwd);
    if (
      traced.readSet.length === 0 &&
      traced.writeSet.length === 0 &&
      traced.deleteSet.length === 0 &&
      traced.deniedSet.length === 0
    ) {
      return;
    }
    const turnIdx = lastTurn.turnIndex ?? 0;
    for (const r of traced.readSet) {
      if (!lastTurn.readFiles.includes(r)) {
        lastTurn.readFiles.push(r);
        totalReadFiles++;
      }
    }
    lastTurn.writeFiles ??= [];
    for (const w of traced.writeSet) {
      if (!lastTurn.writeFiles.includes(w)) {
        lastTurn.writeFiles.push(w);
        totalWriteFiles++;
      }
    }
    lastTurn.deletedFiles ??= [];
    for (const d of traced.deleteSet) {
      if (!lastTurn.deletedFiles.includes(d)) {
        lastTurn.deletedFiles.push(d);
        totalDeletedFiles++;
      }
    }
    lastTurn.deniedFiles ??= [];
    for (const e of traced.deniedSet) {
      if (!lastTurn.deniedFiles.includes(e)) {
        lastTurn.deniedFiles.push(e);
        totalDeniedFiles++;
      }
    }
    saveTraceBundle(proxy.state.turns);
    if (traced.readSet.length > 0 || traced.writeSet.length > 0 || traced.deleteSet.length > 0) {
      http304Cache?.recordToolExecution?.({
        turnIndex: turnIdx,
        command: '[native-vfs-io]',
        readFiles: traced.readSet,
        writeFiles: [...traced.writeSet, ...traced.deleteSet],
        output: '',
      });
    }
  };

  const cancelActiveTools = async () => {
    drainAgentDirectSyscalls();
    await Promise.all(
      [...activeToolOpIds].map((id) => supervisor.cancelOperation(id, 200).catch(() => {}))
    );
  };

  const shimDir = path.join(domainPath, 'shims');
  const proxy: WireProxyHandle = await startWireProxy({
    domain,
    domainPath,
    domainId,
    runId,
    workspaceRoot: cwd,
    upstreamUrl: dynamicUpstream,
    tape: options.tape,
    persistRawPrompts,
    http304Cache,
    onBeforeMainRequest: cancelActiveTools,
    getKernelStatus: () => ({
      driver: driver.name,
      capabilities: driver.capabilities,
      confinementDrivers: detectAvailableConfinementDrivers(),
      landlockAbiVersion: LandlockConfinementDriver.getAbiVersion(),
      ldPreloadShimActive: Boolean(shimSoPath),
      activeToolOpIds: [...activeToolOpIds],
      vfsStats: {
        readFiles: totalReadFiles,
        writeFiles: totalWriteFiles,
        deletedFiles: totalDeletedFiles,
        deniedFiles: totalDeniedFiles,
      },
    }),
    async captureTurnSnapshot(turnIndex: number) {
      if (isGitRepo === undefined) {
        try {
          await snapshotDriver.assertGitRepo(cwd);
          isGitRepo = true;
        } catch {
          isGitRepo = false;
        }
      }
      if (!isGitRepo) return undefined;
      try {
        const snapRes = await supervisor.captureSnapshot({
          runId,
          opId: `${runId}-step-${turnIndex + 1}-snap`,
          roots: [cwd],
        });
        if (snapRes.status === 'succeeded' && snapRes.snapshot) {
          return {
            snapshotId: snapRes.snapshot.id,
            treeFingerprint: snapRes.snapshot.treeFingerprint,
            journalSeq: snapRes.snapshot.journalSeq,
          };
        }
      } catch {}
      return undefined;
    },
    async onTurnCompleted(turn) {
      drainAgentDirectSyscalls(turn);
      saveTraceBundle(proxy.state.turns);
      await options.onTurnCompleted?.(turn);
    },
    async onShellExec(req: ShellExecRequest, activeToolCall) {
      const lastTurn = proxy.state.turns.at(-1);
      const currentTurnIndex = lastTurn?.turnIndex ?? 0;

      const defaultExec = async (): Promise<ShellExecResponse> => {
        const opId = `${runId}-tool-${++subOpCounter}`;
        const opTraceFile = path.join(syscallTraceDir, `${opId}.trace`);
        const cleanEnv: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.env)) {
          if (v !== undefined) cleanEnv[k] = v;
        }
        cleanEnv.XIO_SHIM_BYPASS = '1';
        delete cleanEnv.XIO_TRACE_BYPASS;
        cleanEnv.XIO_SYSCALL_TRACE_PATH = opTraceFile;
        if (shimSoPath) {
          const existingPreload = cleanEnv.LD_PRELOAD ?? '';
          if (!existingPreload.split(/[:\s]+/).includes(shimSoPath)) {
            cleanEnv.LD_PRELOAD = existingPreload ? `${shimSoPath}:${existingPreload}` : shimSoPath;
          }
        }
        if (options.confinement && process.platform === 'linux' && LandlockConfinementDriver.isAvailable()) {
          const roots = (options.writableRoots ?? [cwd, os.tmpdir()]).map((r) => {
            try {
              return fs.realpathSync(r);
            } catch {
              return path.resolve(r);
            }
          });
          cleanEnv.XIOFLOW_LANDLOCK_WRITE_ROOTS = roots.join(':');
        }
        if (cleanEnv.PATH) {
          cleanEnv.PATH = cleanEnv.PATH.split(path.delimiter)
            .filter((p) => path.resolve(p) !== path.resolve(shimDir))
            .join(path.delimiter);
        }

        // If the LLM tool_call specified a timeoutMs, enforce an earlier bound so ReaperPlatformDriver's
        // stop ladder (1500ms SIGINT + 1000ms SIGTERM + SIGKILL = 2500ms) confirms the process tree is dead
        // before the harness's own unconfirmed timer fires.
        let timeoutMs: number | undefined = options.timeoutMs;
        if (activeToolCall?.timeoutMs && activeToolCall.timeoutMs > 0) {
          timeoutMs = Math.max(250, activeToolCall.timeoutMs - timeoutMarginMs);
        }
        const inlineTimeout = /\[xio-timeout=(\d+)ms\]/.exec(req.command);
        if (inlineTimeout) {
          timeoutMs = Number(inlineTimeout[1]);
        }

        const execCwd = req.cwd && fs.existsSync(req.cwd) ? req.cwd : cwd;
        const canTrackReads = probeReadTracking(execCwd) === 'atime';
        if (canTrackReads) {
          try {
            normalizeAccessTimes(execCwd, { skip: SHELL_READ_TRACK_SKIP });
          } catch {}
        }

        activeToolOpIds.add(opId);
        let res: Awaited<ReturnType<ProcessSupervisor['executeProcess']>>;
        try {
          res = await supervisor.executeProcess({
            runId,
            opId,
            name: `shell:${path.basename(req.shell)}`,
            command: {
              execPath: req.shell || '/bin/sh',
              args: ['-c', req.command],
              cwd: execCwd,
              envWhiteList: cleanEnv,
            },
            timeoutMs,
            drainTimeoutMs: 1500,
            maxOutputBytes: options.maxOutputBytes ?? 256 * 1024,
          });
        } finally {
          activeToolOpIds.delete(opId);
        }

        let atimeReads: string[] = [];
        if (canTrackReads) {
          try {
            atimeReads = collectReadSet(execCwd, { skip: SHELL_READ_TRACK_SKIP }).filter((p) => !p.endsWith('/'));
          } catch {}
        }
        const syscallTrace = parseSyscallTraceFile(opTraceFile, execCwd);
        try {
          fs.rmSync(opTraceFile, { force: true });
        } catch {}
        const readSet = [...new Set([...atimeReads, ...syscallTrace.readSet])].sort();
        const writeSet = syscallTrace.writeSet;
        const deleteSet = syscallTrace.deleteSet;
        const deniedSet = syscallTrace.deniedSet;

        let stdout = res.status === 'indeterminate' ? '' : res.stdout;
        let stderr = res.status === 'indeterminate' ? res.reason : res.stderr;
        let exitCode = res.status === 'indeterminate' ? 137 : res.exitCode;

        if (deniedSet.length > 0) {
          stderr = `${stderr ? `${stderr.replace(/\n$/, '')}\n` : ''}[xioflow kernel trap: blocked unauthorized write to ${deniedSet.join(', ')}]\n`;
        }

        if (res.status !== 'indeterminate' && res.terminationReason === 'timed_out') {
          stderr = `${stderr ? `${stderr}\n` : ''}[xioflow: command timed out and process tree was confirmed stopped]\n`;
          exitCode = exitCode ?? 124;
        }

        if (res.status !== 'indeterminate' && res.stdoutTruncated && res.stdoutRef) {
          // Retain the tail line from the spilled file if present, plus explicit truncation notice & location
          let tailSnippet = '';
          try {
            const stat = fs.statSync(res.stdoutRef);
            const readLen = Math.min(stat.size, 512);
            const fd = fs.openSync(res.stdoutRef, 'r');
            const buf = Buffer.alloc(readLen);
            fs.readSync(fd, buf, 0, readLen, Math.max(0, stat.size - readLen));
            fs.closeSync(fd);
            tailSnippet = `\n${buf.toString('utf8')}`;
          } catch {}
          stdout = `${stdout}\n[xioflow: output truncated (${res.stdoutBytes} bytes total); full output saved to ${res.stdoutRef}]${tailSnippet}\n`;
        }

        return {
          exitCode,
          signal: res.status === 'indeterminate' ? 'SIGKILL' : res.signal,
          stdout,
          stderr,
          residualProcessesReaped: res.status !== 'indeterminate' ? res.residualProcessesReaped : true,
          readSet,
          writeSet,
          deleteSet,
          deniedSet,
          opId,
        };
      };

      const execOut = options.onShellExecOverride
        ? await options.onShellExecOverride({
            req,
            turnIndex: currentTurnIndex,
            activeToolCall,
            defaultExec,
          })
        : await defaultExec();

      const opId = execOut.opId ?? `${runId}-tool-${++subOpCounter}`;
      const readSet = execOut.readSet ?? [];
      const writeSet = execOut.writeSet ?? [];
      const deleteSet = execOut.deleteSet ?? [];
      const deniedSet = execOut.deniedSet ?? [];

      totalReadFiles += readSet.length;
      totalWriteFiles += writeSet.length;
      totalDeletedFiles += deleteSet.length;
      totalDeniedFiles += deniedSet.length;

      if (lastTurn) {
        if (!lastTurn.opIds.includes(opId)) lastTurn.opIds.push(opId);
        for (const r of readSet) {
          if (!lastTurn.readFiles.includes(r)) lastTurn.readFiles.push(r);
        }
        lastTurn.writeFiles ??= [];
        for (const w of writeSet) {
          if (!lastTurn.writeFiles.includes(w)) lastTurn.writeFiles.push(w);
        }
        lastTurn.deletedFiles ??= [];
        for (const d of deleteSet) {
          if (!lastTurn.deletedFiles.includes(d)) lastTurn.deletedFiles.push(d);
        }
        lastTurn.deniedFiles ??= [];
        for (const e of deniedSet) {
          if (!lastTurn.deniedFiles.includes(e)) lastTurn.deniedFiles.push(e);
        }
        lastTurn.toolExecutions ??= [];
        lastTurn.toolExecutions.push({
          opId,
          callId: activeToolCall?.id,
          command: req.command,
          exitCode: execOut.exitCode,
          signal: execOut.signal,
          stdout: execOut.stdout,
          stderr: execOut.stderr,
          readSet,
          writeSet,
          deleteSet,
          deniedSet,
        });
        saveTraceBundle(proxy.state.turns);
      }

      http304Cache?.recordToolExecution?.({
        turnIndex: currentTurnIndex,
        callId: activeToolCall?.id,
        command: req.command,
        readFiles: readSet,
        writeFiles: [...writeSet, ...deleteSet],
        output: `${execOut.stdout}${execOut.stderr}`,
      });

      return { ...execOut, opId, readSet, writeSet, deleteSet, deniedSet };
    },
  });
  proxy.events.on('request', () => {
    sendToWatchdog({ type: 'scan' });
  });

  let resolveWatchdogConnected!: () => void;
  const watchdogConnected = new Promise<void>((resolve) => {
    resolveWatchdogConnected = resolve;
  });

  const watchdogServer = http.createServer((req, res) => {
    if (req.url === '/__xio_watchdog') {
      res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-cache' });
      watchdogStream = res;
      sendToWatchdog({ type: 'init', domainPath });
      for (const pid of watchedPids) {
        sendToWatchdog({ type: 'watch', pid });
      }
      resolveWatchdogConnected();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => watchdogServer.listen(0, '127.0.0.1', () => resolve()));
  const watchdogPort = (watchdogServer.address() as { port: number }).port;
  await startDoubleForkedWatchdog(watchdogPort, domainPath);
  await Promise.race([watchdogConnected, new Promise<void>((resolve) => setTimeout(resolve, 1500))]);

  const callerEnv = options.env ?? process.env;
  const originalConfigPaths = {
    opencode: callerEnv.OPENCODE_CONFIG,
    xio: callerEnv.XIO_CONFIG,
  };
  const originalPath = callerEnv.PATH ?? process.env.PATH ?? '/usr/bin:/bin';
  const resolvedExec = resolveExecutable(options.command, originalPath) ?? options.command;

  const { bashPath } = createShellShimDir({
    shimDir,
    proxyUrl: proxy.baseUrl,
  });

  const { rewrittenArgs, rewrittenEnv, upstreamMap, restoreConfigs } = interceptAgentUpstream({
    args: options.args ?? [],
    env: callerEnv,
    proxyBaseUrl: proxy.baseUrl,
    explicitUpstream: options.upstreamUrl,
  });
  Object.assign(dynamicUpstream, upstreamMap);

  const childEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(rewrittenEnv)) {
    if (v !== undefined) childEnv[k] = v;
  }
  childEnv.PATH = `${shimDir}${path.delimiter}${originalPath}`;
  childEnv.SHELL = bashPath;
  childEnv.XIO_SHIM_DIR = shimDir;
  childEnv.XIO_SYSCALL_TRACE_PATH = agentSyscallTracePath;
  if (shimSoPath) {
    const existingPreload = childEnv.LD_PRELOAD ?? '';
    if (!existingPreload.split(/[:\s]+/).includes(shimSoPath)) {
      childEnv.LD_PRELOAD = existingPreload ? `${shimSoPath}:${existingPreload}` : shimSoPath;
    }
  }
  if (options.confinement && process.platform === 'linux' && LandlockConfinementDriver.isAvailable()) {
    const roots = (options.writableRoots ?? [cwd, os.tmpdir()]).map((r) => {
      try {
        return fs.realpathSync(r);
      } catch {
        return path.resolve(r);
      }
    });
    childEnv.XIOFLOW_LANDLOCK_WRITE_ROOTS = roots.join(':');
  }

  const agentCommand: StructuredCommand = {
    execPath: resolvedExec,
    args: rewrittenArgs,
    cwd,
    envWhiteList: childEnv,
    stdinMode: 'stream',
  };
  let requestConfigSnapshot: ReturnType<typeof createRequestConfigSnapshot>;
  try {
    requestConfigSnapshot = createRequestConfigSnapshot({
      driver,
      config: {
        kind: 'wrap-agent',
        command: {
          execPath: resolvedExec,
          cwd,
          envKeys: Object.keys(childEnv).sort(),
          overlayConfig: {
            opencode: Boolean(rewrittenEnv.OPENCODE_CONFIG && rewrittenEnv.OPENCODE_CONFIG !== originalConfigPaths.opencode),
            xio: Boolean(rewrittenEnv.XIO_CONFIG && rewrittenEnv.XIO_CONFIG !== originalConfigPaths.xio),
          },
        },
        upstreamProtocols: Object.keys(upstreamMap).sort(),
      },
    });
  } catch (error) {
    try { restoreConfigs(); } catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Config snapshot and overlay cleanup failed'); }
    throw error;
  }

  let handle: Awaited<ReturnType<PlatformDriver['spawn']>> | undefined;
  let stdout = '';
  let stderr = '';
  let residualProcessesReaped = false;

  const onSigInt = () => {
    cancelActiveTools().catch(() => {});
    if (handle) driver.terminate(handle.identity, 300).catch(() => {});
  };
  const onSigTerm = () => {
    cancelActiveTools().catch(() => {});
    if (handle) driver.terminate(handle.identity, 300).catch(() => {});
  };
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  let onStdinData: ((chunk: Buffer) => void) | undefined;
  let onStdinEnd: (() => void) | undefined;

  try {
    store.bindRunConfigSnapshot(runId, requestConfigSnapshot);
    handle = await driver.spawn(agentCommand);
    sendToWatchdog({ type: 'watch', pid: handle.identity.pid });
    if ((handle.rawProcess as any)?.helperPid) {
      sendToWatchdog({ type: 'watch', pid: (handle.rawProcess as any).helperPid });
    }
    handle.releaseGate?.();

    if (options.inheritStdio && !process.stdin.isTTY) {
      onStdinData = (chunk: Buffer) => {
        try {
          handle!.stdin?.write(chunk);
        } catch {}
      };
      onStdinEnd = () => {
        try {
          handle!.stdin?.end();
        } catch {}
      };
      process.stdin.on('data', onStdinData);
      process.stdin.on('end', onStdinEnd);
    }

    handle.stdout.on('data', (chunk: Buffer) => {
      const str = chunk.toString('utf8');
      stdout += str;
      if (options.inheritStdio) process.stdout.write(chunk);
    });
    handle.stderr.on('data', (chunk: Buffer) => {
      const str = chunk.toString('utf8');
      stderr += str;
      if (options.inheritStdio) process.stderr.write(chunk);
    });

    const rootExit = await (handle.onRootExit ?? handle.onExit);
    await cancelActiveTools();
    try {
      fs.rmSync(agentSyscallTracePath, { force: true });
    } catch {}

    // Ensure all descendants (escaped setsid processes, MCP servers, pipe holders) are reaped on exit
    const settlement = driver.settleTree ? await driver.settleTree(handle.identity, 200) : 'non_empty';
    if (settlement !== 'empty') {
      const stopRes = await driver.terminate(handle.identity, 500);
      if (stopRes.stopped === 'confirmed_stopped') {
        residualProcessesReaped = true;
      }
    }

    // Clear in-flight tool state on clean agent exit
    writeGatewayInFlightTool(domainPath, null, null);

    if (rootExit.exitCode === 0) {
      domain.reportRunSucceeded(runId);
    } else {
      domain.reportRunFailed(runId);
    }

    return {
      exitCode: rootExit.exitCode,
      signal: rootExit.signal,
      stdout,
      stderr,
      runId,
      domainPath,
      proxyStats: {
        requests: proxy.state.requests,
        mainRequests: proxy.state.mainRequests,
        upstreamRequests: proxy.state.upstreamRequests,
        cacheHits304: proxy.state.cacheHits304,
        turns: proxy.state.turns,
      },
      residualProcessesReaped,
    };
  } finally {
    const cleanupErrors: unknown[] = [];
    if (onStdinData) process.stdin.off('data', onStdinData);
    if (onStdinEnd) process.stdin.off('end', onStdinEnd);
    if (onStdinData || onStdinEnd) {
      try { process.stdin.pause(); } catch {}
    }
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
    try { restoreConfigs(); } catch (error) { cleanupErrors.push(error); }
    try { sendToWatchdog({ type: 'shutdown' }); } catch (error) { cleanupErrors.push(error); }
    try { await new Promise<void>((resolve) => setTimeout(resolve, 40)); } catch (error) { cleanupErrors.push(error); }
    try { watchdogServer.closeAllConnections(); } catch (error) { cleanupErrors.push(error); }
    try { await new Promise<void>((resolve) => watchdogServer.close(() => resolve())); } catch (error) { cleanupErrors.push(error); }
    try { await proxy.close(); } catch (error) { cleanupErrors.push(error); }
    if (ownsDomain) {
      try { domain.close(); } catch (error) { cleanupErrors.push(error); }
    }
    if (cleanupErrors.length === 1) throw cleanupErrors[0];
    if (cleanupErrors.length > 1) throw new AggregateError(cleanupErrors, 'Wrap cleanup failed');
  }
}
