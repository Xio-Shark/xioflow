import { isPathContained } from '../capability/path-utils.js';
import { createConfinementDriver, LandlockConfinementDriver } from '../confinement/index.js';
import type { ConfinementDriver } from '../types.js';
import { launchBackgroundProcess } from './medium-exec-bg.js';
import { deliverBackgroundSignal, settleBackgroundProcess } from './medium-exec-settle.js';
import {
  DEFAULT_INLINE_MAX_BYTES,
  SUPERVISOR_CAPTURE_BYTES,
  assertValidDelay,
  buildBackgroundStopReply,
  buildStructuredCommand,
  resolveExecCwd,
  validateResourceBudget,
  type BackgroundManagedProcess,
  type ExecContext,
  type InFlightBackgroundSpawn,
} from './medium-exec-types.js';
import type { KernelMedium } from './medium.js';
import type { ExecSyscallRequest, ExecSyscallResult } from './syscalls.js';

export { settleBackgroundProcess } from './medium-exec-settle.js';
export type { BackgroundManagedProcess, ExecContext, InFlightBackgroundSpawn } from './medium-exec-types.js';

export async function runExec(
  medium: Pick<KernelMedium, 'domain' | 'driver' | 'supervisor' | 'workspaceRoot' | 'getSession' | 'await'>,
  req: ExecSyscallRequest,
  context: ExecContext,
): Promise<ExecSyscallResult> {
  const {
    forksDir,
    ensureActiveRunId,
    blobs,
    backgroundProcs,
    inFlightBackgroundSpawns,
    maxExitedBackgroundProcs,
    nextId,
    isClosed,
    onOperationCompleted,
  } = context;
  if (isClosed()) {
    throw new Error('KernelMedium is closed');
  }
  assertValidDelay('timeoutMs', req.timeoutMs);
  assertValidDelay('graceMs', req.graceMs);
  validateResourceBudget(req.resourceBudget);

  const session = medium.getSession(req.sessionId);
  const startMs = Date.now();

  if (req.stopOpId) {
    const spawning = inFlightBackgroundSpawns.get(req.stopOpId);
    if (spawning) {
      await spawning.promise.catch(() => {});
    }
    const bg = backgroundProcs.get(req.stopOpId);
    if (!bg) {
      if (req.signal && req.signal !== 'SIGTERM' && req.signal !== 'SIGKILL' && req.signal !== 'SIGINT') {
        throw new Error(`Cannot send custom signal "${req.signal}" to non-background or unknown operation "${req.stopOpId}"`);
      }
      const stopRes = await medium.supervisor.cancelOperation(req.stopOpId, req.graceMs ?? 1500);
      return {
        opId: req.stopOpId,
        status: stopRes.stopped === 'confirmed_stopped' ? 'stopped' : 'indeterminate',
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: stopRes.stopped === 'confirmed_stopped' ? '' : (stopRes.errorDetails ?? 'Unconfirmed process stop'),
        ...(stopRes.stopped !== 'confirmed_stopped'
          ? { reason: stopRes.errorDetails ?? 'Unconfirmed process stop' }
          : {}),
        ...(stopRes.unreapedPids?.length ? { unreapedPids: stopRes.unreapedPids } : {}),
        durationMs: Date.now() - startMs,
        stopResult: stopRes,
        staleReads: session.checkStaleReads(),
      };
    }

    // Already settled: do NOT signal a dead or potentially reused PID.
    if (bg.status === 'exited' || bg.settlePromise) {
      const alreadyExited = bg.status === 'exited';
      await bg.settlePromise;
      return buildBackgroundStopReply(bg, blobs, startMs, session.checkStaleReads(), alreadyExited);
    }

    if (req.signal && req.signal !== 'SIGTERM' && req.signal !== 'SIGKILL' && req.signal !== 'SIGINT') {
      const delivered = await deliverBackgroundSignal(medium.driver, bg, req.signal);
      const currentStatus = bg.status as BackgroundManagedProcess['status'];
      if (!delivered) {
        if (currentStatus === 'exited' || bg.settlePromise) {
          await bg.settlePromise;
          return buildBackgroundStopReply(bg, blobs, startMs, session.checkStaleReads(), true);
        }
        throw new Error(`Failed to deliver signal "${req.signal}" to background operation "${bg.opId}"`);
      }
      return {
        opId: bg.opId,
        status: currentStatus === 'running' ? 'running' : 'stopped',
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

    await settleBackgroundProcess(
      medium,
      blobs,
      backgroundProcs,
      bg,
      {
        kind: 'stop',
        graceMs: req.graceMs ?? 1500,
        terminationReason: 'user_cancelled',
      },
      onOperationCompleted,
      maxExitedBackgroundProcs,
    );
    return buildBackgroundStopReply(bg, blobs, startMs, session.checkStaleReads(), false);
  }

  const opId = req.opId ?? nextId();
  const resolvedCwd = resolveExecCwd(medium.workspaceRoot, forksDir, req.cwd);
  const { command, label } = buildStructuredCommand(req, resolvedCwd);
  const inlineMaxBytes = req.inlineMaxBytes ?? DEFAULT_INLINE_MAX_BYTES;
  const requiredResources = req.requiredResources ?? [];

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

  const runId = ensureActiveRunId();

  if (req.background) {
    return launchBackgroundProcess(medium, req, context, {
      opId,
      runId,
      session,
      startMs,
      command,
      label,
      inlineMaxBytes,
      requiredResources,
      confinementDriver,
      mutationRoots,
    });
  }

  // Foreground supervised execution
  const res = await medium.supervisor.executeProcess({
    runId,
    opId,
    name: `exec:${label.slice(0, 64)}`,
    command,
    requiredResources,
    timeoutMs: req.timeoutMs ?? 60_000,
    maxOutputBytes: Math.max(SUPERVISOR_CAPTURE_BYTES, inlineMaxBytes),
    ...(req.resourceBudget ? { resourceBudget: req.resourceBudget } : {}),
    ...(confinementDriver ? { confinement: true, confinementDriver, mutationRoots } : {}),
    ...(req.trackReads
      ? {
          trackReads: {
            roots:
              typeof req.trackReads === 'object' && req.trackReads.roots && req.trackReads.roots.length > 0
                ? req.trackReads.roots
                : [isPathContained(forksDir, resolvedCwd) ? resolvedCwd : medium.workspaceRoot],
            statCaches: 'ruled_out' as const,
            mode: typeof req.trackReads === 'object' && req.trackReads.mode ? req.trackReads.mode : ('auto' as const),
          },
        }
      : {}),
  });

  if (!res.replayed) {
    onOperationCompleted?.();
  }

  if (res.kind === 'indeterminate') {
    return {
      opId,
      status: 'indeterminate',
      exitCode: null,
      signal: null,
      stdout: '',
      stderr: res.reason,
      reason: res.reason,
      recoveryGuidance: res.recoveryGuidance,
      ...(res.terminationReason ? { terminationReason: res.terminationReason } : {}),
      ...(res.resourceSamplingError ? { resourceSamplingError: res.resourceSamplingError } : {}),
      durationMs: res.durationMs,
      ...(res.replayed ? { replayed: true } : {}),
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
    ...(res.stdoutSpillError ? { stdoutSpillError: res.stdoutSpillError } : {}),
    ...(res.stderrSpillError ? { stderrSpillError: res.stderrSpillError } : {}),
    ...(res.peakMemoryBytes !== undefined ? { peakMemoryBytes: res.peakMemoryBytes } : {}),
    ...(res.cpuTimeMs !== undefined ? { cpuTimeMs: res.cpuTimeMs } : {}),
    ...(res.resourceSamplingError ? { resourceSamplingError: res.resourceSamplingError } : {}),
    durationMs: res.durationMs,
    ...(res.replayed ? { replayed: true } : {}),
    ...(res.treeSettlement ? { treeSettlement: res.treeSettlement } : {}),
    ...(res.unreapedPids?.length ? { unreapedPids: res.unreapedPids } : {}),
    ...(res.terminationReason ? { terminationReason: res.terminationReason } : {}),
    ...(res.readEvidence ? { readEvidence: res.readEvidence } : {}),
    staleReads: session.checkStaleReads(),
  };
}
