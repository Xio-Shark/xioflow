import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { isPathContained } from '../capability/path-utils.js';
import { createConfinementDriver, LandlockConfinementDriver } from '../confinement/index.js';
import type { ManagedProcessHandle, StructuredCommand } from '../driver/types.js';
import { finalizeOperation } from '../supervisor/finalize.js';
import type { ConfinementDriver, Operation, ProcessOperationResult } from '../types.js';
import type { MediumBlobStore } from './medium-blob.js';
import type { KernelMedium } from './medium.js';
import type { AwaitCondition, AwaitSyscallResult, ExecSyscallRequest, ExecSyscallResult } from './syscalls.js';

const DEFAULT_INLINE_MAX_BYTES = 16 * 1024;
const SUPERVISOR_CAPTURE_BYTES = 64 * 1024;
const MAX_RETAINED_EXITED_BG = 64;

export interface BackgroundManagedProcess {
  opId: string;
  sessionId: string;
  commandLabel: string;
  handle: ManagedProcessHandle;
  startedAt: string;
  completedAt?: string;
  status: 'running' | 'exited';
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdoutPath: string;
  stderrPath: string;
  stdoutStream: fs.WriteStream;
  stderrStream: fs.WriteStream;
  stdoutBytes: number;
  stderrBytes: number;
  stdoutTail: string;
  stderrTail: string;
  stdoutBlobRef?: string;
  stderrBlobRef?: string;
  events: EventEmitter;
}

interface ExecContext {
  forksDir: string;
  systemRunId: string;
  blobs: MediumBlobStore;
  backgroundProcs: Map<string, BackgroundManagedProcess>;
  nextId: () => string;
  isClosed: () => boolean;
}

export async function runExec(
  medium: Pick<KernelMedium, 'domain' | 'driver' | 'supervisor' | 'workspaceRoot' | 'getSession' | 'await'>,
  req: ExecSyscallRequest,
  { forksDir, systemRunId, blobs, backgroundProcs, nextId, isClosed }: ExecContext,
): Promise<ExecSyscallResult> {
  const session = medium.getSession(req.sessionId);
  const startMs = Date.now();

  if (req.stopOpId) {
    const bg = backgroundProcs.get(req.stopOpId);
    if (!bg) {
      const stopRes = await medium.supervisor.cancelOperation(req.stopOpId, req.graceMs ?? 1500);
      return {
        opId: req.stopOpId,
        status: stopRes.stopped === 'confirmed_stopped' ? 'stopped' : 'indeterminate',
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: '',
        durationMs: Date.now() - startMs,
        stopResult: stopRes,
        staleReads: session.checkStaleReads(),
      };
    }
    if (req.signal && req.signal !== 'SIGTERM' && req.signal !== 'SIGKILL' && req.signal !== 'SIGINT') {
      bg.handle.rawProcess?.kill?.(req.signal);
      return {
        opId: bg.opId,
        status: bg.status === 'running' ? 'running' : 'stopped',
        exitCode: bg.exitCode,
        signal: bg.signal,
        pid: bg.handle.identity.pid,
        pgid: bg.handle.identity.pgid,
        stdout: bg.stdoutTail,
        stderr: bg.stderrTail,
        durationMs: Date.now() - startMs,
        staleReads: session.checkStaleReads(),
      };
    }
    const stopRes = await medium.driver.terminate(bg.handle.identity, req.graceMs ?? 1500);
    await Promise.race([
      bg.handle.onExit.catch(() => {}),
      new Promise<void>((r) => setTimeout(r, 500)),
    ]);
    return {
      opId: bg.opId,
      status: stopRes.stopped === 'confirmed_stopped' ? 'stopped' : 'indeterminate',
      exitCode: bg.exitCode,
      signal: bg.signal,
      pid: bg.handle.identity.pid,
      pgid: bg.handle.identity.pgid,
      stdout: bg.stdoutTail,
      stderr: bg.stderrTail,
      durationMs: Date.now() - startMs,
      stopResult: stopRes,
      staleReads: session.checkStaleReads(),
    };
  }

  const opId = req.opId ?? nextId();
  const resolvedCwd = resolveExecCwd(medium.workspaceRoot, forksDir, req.cwd);
  const { command, label } = buildStructuredCommand(req, resolvedCwd);
  const inlineMaxBytes = req.inlineMaxBytes ?? DEFAULT_INLINE_MAX_BYTES;

  let confinementDriver: ConfinementDriver | undefined;
  let mutationRoots: string[] | undefined;
  if (req.confinement) {
    if (process.platform === 'linux') {
      await LandlockConfinementDriver.probe();
    }
    const driver = createConfinementDriver();
    if (!driver) {
      throw new Error('Confinement was requested but no confinement driver is available on this platform');
    }
    confinementDriver = driver;
    mutationRoots =
      typeof req.confinement === 'object' && req.confinement.writableRoots
        ? req.confinement.writableRoots
        : [medium.workspaceRoot, '/tmp'];
  }

  if (req.background) {
    const wrappedCmd = confinementDriver ? confinementDriver.wrap(command, mutationRoots ?? [medium.workspaceRoot]) : command;
    const store = medium.domain.getStore();
    const op: Operation = {
      id: opId,
      runId: systemRunId,
      kind: 'process',
      name: `bg:${label.slice(0, 64)}`,
      inputFingerprint: crypto.createHash('sha256').update(JSON.stringify({ opId, label, resolvedCwd })).digest('hex'),
      requiredResources: [],
      spawnGated: medium.driver.capabilities.gatedSpawn === true,
      status: 'pending',
    };
    store.registerOperationIntent(op, medium.domain.domainId);
    let handle: ManagedProcessHandle;
    try {
      handle = await medium.driver.spawn(wrappedCmd, { vfsTrace: false });
      store.updateOperationStatus(opId, 'active', handle.identity);
      handle.releaseGate?.();
    } catch (err: any) {
      const failRes: ProcessOperationResult = {
        kind: 'process',
        status: 'failed',
        exitCode: 127,
        signal: null,
        stdout: '',
        stderr: err?.message || String(err),
        spawnFailure: err?.message || String(err),
        isTruncated: false,
        identityVerification: 'not_original_process',
        durationMs: Date.now() - startMs,
        completedAt: new Date().toISOString(),
      };
      finalizeOperation(medium.domain, opId, failRes);
      throw err;
    }

    const stdoutPath = path.join(blobs.directory, `${opId}.stdout.log`);
    const stderrPath = path.join(blobs.directory, `${opId}.stderr.log`);
    const stdoutStream = fs.createWriteStream(stdoutPath, { mode: 0o600 });
    const stderrStream = fs.createWriteStream(stderrPath, { mode: 0o600 });
    const events = new EventEmitter();
    events.setMaxListeners(64);

    const bg: BackgroundManagedProcess = {
      opId,
      sessionId: session.sessionId,
      commandLabel: label,
      handle,
      startedAt: new Date().toISOString(),
      status: 'running',
      exitCode: null,
      signal: null,
      stdoutPath,
      stderrPath,
      stdoutStream,
      stderrStream,
      stdoutBytes: 0,
      stderrBytes: 0,
      stdoutTail: '',
      stderrTail: '',
      events,
    };
    backgroundProcs.set(opId, bg);

    handle.stdout.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      bg.stdoutBytes += buf.length;
      stdoutStream.write(buf);
      const text = buf.toString('utf8');
      bg.stdoutTail = (bg.stdoutTail + text).slice(-inlineMaxBytes);
      events.emit('output', { stream: 'stdout', text });
    });
    handle.stderr.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      bg.stderrBytes += buf.length;
      stderrStream.write(buf);
      const text = buf.toString('utf8');
      bg.stderrTail = (bg.stderrTail + text).slice(-inlineMaxBytes);
      events.emit('output', { stream: 'stderr', text });
    });

    void (handle.onRootExit ?? handle.onExit).then((exitFacts) => {
      bg.status = 'exited';
      bg.exitCode = exitFacts.exitCode;
      bg.signal = exitFacts.signal;
      bg.completedAt = new Date().toISOString();
      stdoutStream.end();
      stderrStream.end();
      try {
        if (bg.stdoutBytes > 0 && fs.existsSync(stdoutPath)) {
          bg.stdoutBlobRef = blobs.registerBlobFromFile(stdoutPath).blobRef;
        }
        if (bg.stderrBytes > 0 && fs.existsSync(stderrPath)) {
          bg.stderrBlobRef = blobs.registerBlobFromFile(stderrPath).blobRef;
        }
      } catch {}
      if (!isClosed()) {
        try {
          const doneRes: ProcessOperationResult = {
            kind: 'process',
            status: exitFacts.exitCode === 0 && !exitFacts.signal ? 'succeeded' : 'failed',
            exitCode: exitFacts.exitCode,
            signal: exitFacts.signal,
            stdout: bg.stdoutTail.slice(0, 4096),
            stderr: bg.stderrTail.slice(0, 4096),
            isTruncated: bg.stdoutBytes > 4096 || bg.stderrBytes > 4096,
            identityVerification: 'not_original_process',
            ...(confinementDriver ? { confined: true, confinementDriver: confinementDriver.name } : {}),
            durationMs: Date.now() - Date.parse(bg.startedAt),
            completedAt: bg.completedAt,
          };
          finalizeOperation(medium.domain, opId, doneRes);
        } catch {}
      }
      events.emit('exit', exitFacts);
      evictExitedBackgroundProcs(backgroundProcs);
    });

    let waitOutcome: AwaitSyscallResult | undefined;
    if (req.waitUntil) {
      const boundCondition = bindAwaitOpId(req.waitUntil, opId);
      waitOutcome = await medium.await({
        sessionId: session.sessionId,
        condition: boundCondition,
        timeoutMs: req.timeoutMs ?? 15_000,
      });
    }

    const currentStatus: ExecSyscallResult['status'] =
      bg.status === 'exited'
        ? bg.exitCode === 0 && !bg.signal
          ? 'succeeded'
          : 'failed'
        : 'running';

    return {
      opId,
      status: currentStatus,
      exitCode: bg.exitCode,
      signal: bg.signal,
      pid: handle.identity.pid,
      pgid: handle.identity.pgid,
      stdout: bg.stdoutTail,
      stderr: bg.stderrTail,
      ...(confinementDriver ? { confined: true, confinementDriver: confinementDriver.name } : {}),
      durationMs: Date.now() - startMs,
      waitOutcome,
      staleReads: session.checkStaleReads(),
    };
  }

  // Foreground supervised execution
  const res = await medium.supervisor.executeProcess({
    runId: systemRunId,
    opId,
    name: `exec:${label.slice(0, 64)}`,
    command,
    timeoutMs: req.timeoutMs ?? 60_000,
    maxOutputBytes: Math.max(SUPERVISOR_CAPTURE_BYTES, inlineMaxBytes),
    ...(confinementDriver ? { confinement: true, confinementDriver, mutationRoots } : {}),
    ...(req.trackReads
      ? {
          trackReads: {
            roots: [medium.workspaceRoot],
            statCaches: 'ruled_out',
            mode: 'auto',
          },
        }
      : {}),
  });

  if (res.kind === 'indeterminate') {
    return {
      opId,
      status: 'indeterminate',
      exitCode: null,
      signal: null,
      stdout: '',
      stderr: res.reason,
      durationMs: res.durationMs,
      replayed: res.replayed,
      staleReads: session.checkStaleReads(),
    };
  }

  const outFormatted = blobs.formatStreamOutput(res.stdout, res.stdoutRef, res.stdoutHash, inlineMaxBytes);
  const errFormatted = blobs.formatStreamOutput(res.stderr, res.stderrRef, res.stderrHash, inlineMaxBytes);

  return {
    opId,
    status: res.status,
    exitCode: res.exitCode,
    signal: res.signal,
    stdout: outFormatted.text,
    stderr: errFormatted.text,
    ...(res.confined ? { confined: true } : {}),
    ...(res.confinementDriver ? { confinementDriver: res.confinementDriver } : {}),
    ...(outFormatted.truncated ? { stdoutTruncated: true, stdoutBlob: outFormatted.blob } : {}),
    ...(errFormatted.truncated ? { stderrTruncated: true, stderrBlob: errFormatted.blob } : {}),
    durationMs: res.durationMs,
    ...(res.replayed ? { replayed: true } : {}),
    ...(res.treeSettlement ? { treeSettlement: res.treeSettlement } : {}),
    ...(res.readEvidence ? { readEvidence: res.readEvidence } : {}),
    staleReads: session.checkStaleReads(),
  };
}

function resolveExecCwd(workspaceRoot: string, forksDir: string, cwd?: string): string {
  if (!cwd) return workspaceRoot;
  const resolved = path.isAbsolute(cwd) ? path.resolve(cwd) : path.resolve(workspaceRoot, cwd);
  if (!isPathContained(workspaceRoot, resolved) && !isPathContained(forksDir, resolved)) {
    throw new Error(`Execution cwd "${cwd}" escapes workspace "${workspaceRoot}"`);
  }
  return resolved;
}

function buildStructuredCommand(req: ExecSyscallRequest, resolvedCwd: string): { command: StructuredCommand; label: string } {
  const inheritEnv = req.inheritEnv ?? true;
  if (req.execPath) {
    return {
      command: {
        execPath: req.execPath,
        args: req.args ?? [],
        cwd: resolvedCwd,
        stdin: req.stdin,
        inheritEnv,
        ...(req.env ? { envWhiteList: inheritEnv ? { ...(process.env as Record<string, string>), ...req.env } : req.env } : {}),
      },
      label: [req.execPath, ...(req.args ?? [])].join(' '),
    };
  }
  if (!req.cmd) {
    throw new Error('exec requires either `cmd` or `execPath` (or `stopOpId` to stop a background process)');
  }
  const shell = req.shell || '/bin/sh';
  return {
    command: {
      execPath: shell,
      args: ['-c', req.cmd],
      cwd: resolvedCwd,
      stdin: req.stdin,
      inheritEnv,
      ...(req.env ? { envWhiteList: inheritEnv ? { ...(process.env as Record<string, string>), ...req.env } : req.env } : {}),
    },
    label: req.cmd,
  };
}

function bindAwaitOpId(cond: AwaitCondition, opId: string): AwaitCondition {
  if (cond.kind === 'any') {
    return {
      kind: 'any',
      conditions: cond.conditions.map((c) => bindAwaitOpId(c, opId)),
    };
  }
  if (cond.kind === 'all') {
    return {
      kind: 'all',
      conditions: cond.conditions.map((c) => bindAwaitOpId(c, opId)),
    };
  }
  if (cond.kind === 'process_exit') return { ...cond, opId: cond.opId || opId };
  return { ...cond, opId: cond.opId || opId };
}

function evictExitedBackgroundProcs(backgroundProcs: Map<string, BackgroundManagedProcess>): void {
  const exited: Array<[string, BackgroundManagedProcess]> = [];
  for (const entry of backgroundProcs.entries()) {
    if (entry[1].status === 'exited') exited.push(entry);
  }
  if (exited.length <= MAX_RETAINED_EXITED_BG) return;
  exited.sort(
    (a, b) => Date.parse(a[1].completedAt ?? a[1].startedAt) - Date.parse(b[1].completedAt ?? b[1].startedAt),
  );
  const excess = exited.length - MAX_RETAINED_EXITED_BG;
  for (let i = 0; i < excess; i += 1) {
    backgroundProcs.delete(exited[i]![0]);
  }
}
