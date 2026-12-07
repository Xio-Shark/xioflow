import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { StringDecoder } from 'node:string_decoder';
import { artifactPath } from '../artifacts.js';
import { createRequestConfigSnapshot } from '../config/snapshot.js';
import type { ManagedProcessHandle, StopProcessResult, StructuredCommand } from '../driver/types.js';
import { createRecoveryEvidence } from '../recovery/evidence.js';
import { assertBudgetSupported, withHardLimits } from '../supervisor/admission.js';
import { finalizeOperation, indeterminateResult } from '../supervisor/finalize.js';
import {
  OperationIdConflictError,
  RecoveryRequiredError,
  type ConfinementDriver,
  type Operation,
  type ProcessOperationResult,
} from '../types.js';
import {
  openBackgroundLogStream,
  settleBackgroundProcess,
  startBackgroundBudgetSampler,
} from './medium-exec-settle.js';
import {
  MAX_BG_HEAD_BYTES,
  SUPERVISOR_CAPTURE_BYTES,
  HeadTailOutputBuffer,
  bindAwaitOpId,
  buildBackgroundExecReply,
  computeBackgroundFingerprint,
  sliceTailUtf16Safe,
  type BackgroundManagedProcess,
  type ExecContext,
} from './medium-exec-types.js';
import type { KernelMedium } from './medium.js';
import type { SessionView } from './session-view.js';
import type { AwaitSyscallResult, ExecSyscallRequest, ExecSyscallResult } from './syscalls.js';

function attachBackgroundPipe(
  bg: BackgroundManagedProcess,
  streamName: 'stdout' | 'stderr',
  source: NodeJS.ReadableStream,
  inlineMaxBytes: number,
  checkSoftOutputBudget: () => void,
): void {
  const isOut = streamName === 'stdout';
  source.on('data', (chunk: Buffer | string) => {
    if (bg.streamsSealed) return;
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    if (isOut) {
      bg.stdoutBytes += buf.length;
      bg.stdoutBuffer.append(buf);
    } else {
      bg.stderrBytes += buf.length;
      bg.stderrBuffer.append(buf);
    }

    const spillStream = isOut ? bg.stdoutStream : bg.stderrStream;
    const spillError = isOut ? bg.stdoutSpillError : bg.stderrSpillError;
    if (spillStream && !spillError && !spillStream.writableEnded && !spillStream.destroyed) {
      try {
        if (isOut) bg.stdoutPendingWrites += 1;
        else bg.stderrPendingWrites += 1;
        const ok = spillStream.write(buf, (err) => {
          if (isOut) bg.stdoutPendingWrites = Math.max(0, bg.stdoutPendingWrites - 1);
          else bg.stderrPendingWrites = Math.max(0, bg.stderrPendingWrites - 1);
          if (err) {
            if (isOut) bg.stdoutSpillError ??= err.message || String(err);
            else bg.stderrSpillError ??= err.message || String(err);
          } else if (isOut) {
            bg.stdoutHasher.update(buf);
            bg.stdoutWrittenBytes += buf.length;
          } else {
            bg.stderrHasher.update(buf);
            bg.stderrWrittenBytes += buf.length;
          }
        });
        if (!ok) {
          (source as any).pause?.();
          spillStream.once('drain', () => {
            if (!bg.streamsSealed) (source as any).resume?.();
          });
        }
      } catch (err: any) {
        if (isOut) {
          bg.stdoutPendingWrites = Math.max(0, bg.stdoutPendingWrites - 1);
          bg.stdoutSpillError ??= err?.message || String(err);
        } else {
          bg.stderrPendingWrites = Math.max(0, bg.stderrPendingWrites - 1);
          bg.stderrSpillError ??= err?.message || String(err);
        }
      }
    }

    const text = (isOut ? bg.stdoutDecoder : bg.stderrDecoder).write(buf);
    if (text) {
      if (isOut) {
        if (bg.stdoutHead.length < MAX_BG_HEAD_BYTES) {
          bg.stdoutHead = (bg.stdoutHead + text).slice(0, MAX_BG_HEAD_BYTES);
        }
        bg.stdoutTail = sliceTailUtf16Safe(bg.stdoutTail + text, inlineMaxBytes);
      } else {
        if (bg.stderrHead.length < MAX_BG_HEAD_BYTES) {
          bg.stderrHead = (bg.stderrHead + text).slice(0, MAX_BG_HEAD_BYTES);
        }
        bg.stderrTail = sliceTailUtf16Safe(bg.stderrTail + text, inlineMaxBytes);
      }
      bg.events.emit('output', { stream: streamName, text });
    }
    checkSoftOutputBudget();
  });
}

export async function launchBackgroundProcess(
  medium: Pick<KernelMedium, 'domain' | 'driver' | 'supervisor' | 'workspaceRoot' | 'getSession' | 'await'>,
  req: ExecSyscallRequest,
  context: ExecContext,
  resolved: {
    opId: string;
    runId: string;
    session: SessionView;
    startMs: number;
    command: StructuredCommand;
    label: string;
    inlineMaxBytes: number;
    requiredResources: string[];
    confinementDriver?: ConfinementDriver;
    mutationRoots?: string[];
  },
): Promise<ExecSyscallResult> {
  const { blobs, backgroundProcs, inFlightBackgroundSpawns, maxExitedBackgroundProcs, onOperationCompleted } = context;
  const {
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
  } = resolved;

  assertBudgetSupported(medium.driver, req.resourceBudget);

  const inputFingerprint = computeBackgroundFingerprint(
    command,
    requiredResources,
    req.confinement,
    mutationRoots,
    req.trackReads,
    req.resourceBudget,
  );
  const store = medium.domain.getStore();

  // 0. Concurrent same-opId spawn coalescing (join in-flight driver.spawn before checking SQLite)
  const spawning = inFlightBackgroundSpawns.get(opId);
  if (spawning) {
    if (spawning.inputFingerprint !== inputFingerprint) {
      throw new OperationIdConflictError(
        opId,
        spawning.inputFingerprint,
        inputFingerprint,
        'intent_registered',
        spawning.runId,
      );
    }
    const joinedBg = await spawning.promise;
    if (joinedBg.settlePromise) {
      await joinedBg.settlePromise;
    } else if (joinedBg.status === 'running') {
      store.recordReplay(medium.domain.domainId, opId, 'joined', runId);
      let waitOutcome: AwaitSyscallResult | undefined;
      if (req.waitUntil) {
        const boundCondition = bindAwaitOpId(req.waitUntil, opId);
        try {
          waitOutcome = await medium.await({
            sessionId: session.sessionId,
            condition: boundCondition,
            timeoutMs: req.timeoutMs ?? 15_000,
          });
        } catch (waitErr) {
          if (!joinedBg.indeterminate) throw waitErr;
        }
      }
      return buildBackgroundExecReply(joinedBg, blobs, startMs, waitOutcome, session.checkStaleReads(), true);
    }
  }

  // 1. Idempotent join / conflict check for live or recently exited background ops
  const existingBg = backgroundProcs.get(opId);
  if (existingBg) {
    if (existingBg.inputFingerprint !== inputFingerprint) {
      throw new OperationIdConflictError(
        opId,
        existingBg.inputFingerprint,
        inputFingerprint,
        existingBg.status === 'running' ? 'active' : 'done',
        existingBg.runId,
      );
    }
    if (existingBg.settlePromise) {
      await existingBg.settlePromise;
    } else if (existingBg.status === 'running') {
      store.recordReplay(medium.domain.domainId, opId, 'joined', runId);
      let waitOutcome: AwaitSyscallResult | undefined;
      if (req.waitUntil) {
        const boundCondition = bindAwaitOpId(req.waitUntil, opId);
        try {
          waitOutcome = await medium.await({
            sessionId: session.sessionId,
            condition: boundCondition,
            timeoutMs: req.timeoutMs ?? 15_000,
          });
        } catch (waitErr) {
          if (!existingBg.indeterminate) throw waitErr;
        }
      }
      return buildBackgroundExecReply(existingBg, blobs, startMs, waitOutcome, session.checkStaleReads(), true);
    }
  }

  // 2. Recorded operation replay / conflict check across the domain
  const recorded = store.getOperation(opId);
  if (recorded) {
    if (recorded.inputFingerprint !== inputFingerprint) {
      throw new OperationIdConflictError(
        opId,
        recorded.inputFingerprint,
        inputFingerprint,
        recorded.status,
        recorded.runId,
      );
    }
    if (recorded.status !== 'done') {
      throw new RecoveryRequiredError(opId, recorded.status, recorded.runId);
    }
    const res = recorded.result;
    if (!res || (res.kind !== 'process' && res.kind !== 'indeterminate')) {
      throw new Error(`Cannot replay operation "${opId}": recorded result is missing or incompatible`);
    }
    store.recordReplay(
      medium.domain.domainId,
      opId,
      res.status === 'indeterminate' ? 'indeterminate' : 'recorded',
      runId,
    );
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
        replayed: true,
        staleReads: session.checkStaleReads(),
      };
    }
    const outNeedsSpill = Boolean(res.isTruncated || Buffer.byteLength(res.stdout, 'utf8') > inlineMaxBytes);
    const errNeedsSpill = Boolean(res.isTruncated || Buffer.byteLength(res.stderr, 'utf8') > inlineMaxBytes);
    const outFormatted = outNeedsSpill
      ? blobs.formatStreamOutput(res.stdout, res.stdoutRef, res.stdoutHash, inlineMaxBytes)
      : { text: res.stdout, truncated: false as const };
    const errFormatted = errNeedsSpill
      ? blobs.formatStreamOutput(res.stderr, res.stderrRef, res.stderrHash, inlineMaxBytes)
      : { text: res.stderr, truncated: false as const };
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
      ...(res.treeSettlement ? { treeSettlement: res.treeSettlement } : {}),
      ...(res.unreapedPids?.length ? { unreapedPids: res.unreapedPids } : {}),
      ...(res.terminationReason ? { terminationReason: res.terminationReason } : {}),
      durationMs: res.durationMs,
      replayed: true,
      staleReads: session.checkStaleReads(),
    };
  }

  medium.domain.assertOperationIdAvailable(opId);

  const confinedCmd = confinementDriver
    ? confinementDriver.wrap(command, mutationRoots ?? [medium.workspaceRoot])
    : command;
  const wrappedCmd = withHardLimits(confinedCmd, req.resourceBudget);
  const configSnapshot = createRequestConfigSnapshot({
    driver: medium.driver,
    config: {
      mode: 'background',
      command: {
        execPath: command.execPath,
        cwd: command.cwd,
        inheritEnv: command.inheritEnv ?? false,
        envKeys: command.envWhiteList ? Object.keys(command.envWhiteList).sort() : [],
      },
      timeoutMs: req.timeoutMs,
      resourceBudget: req.resourceBudget,
      confinement: confinementDriver?.name,
      mutationRoots,
      requiredResources,
    },
  });
  store.bindRunConfigSnapshot(runId, configSnapshot);

  const op: Operation = {
    id: opId,
    runId,
    kind: 'process',
    name: `bg:${label.slice(0, 64)}`,
    inputFingerprint,
    requiredResources,
    mutationRoots,
    resourceBudget: req.resourceBudget,
    spawnGated: medium.driver.capabilities.gatedSpawn === true,
    recoveryEvidence: createRecoveryEvidence(medium.driver),
    configSnapshot,
    status: 'pending',
  };
  medium.domain.registerOperationIntent(op);

  const spawnAndRegister = async (): Promise<BackgroundManagedProcess> => {
    let handle: ManagedProcessHandle;
    try {
      handle = await medium.driver.spawn(wrappedCmd, { vfsTrace: false });
    } catch (spawnErr: any) {
      const failRes: ProcessOperationResult = {
        kind: 'process',
        status: 'failed',
        exitCode: 127,
        signal: null,
        stdout: '',
        stderr: spawnErr?.message || String(spawnErr),
        spawnFailure: spawnErr?.message || String(spawnErr),
        ...(confinementDriver ? { confined: true, confinementDriver: confinementDriver.name } : {}),
        isTruncated: false,
        identityVerification: 'not_original_process',
        durationMs: Date.now() - startMs,
        completedAt: new Date().toISOString(),
      };
      finalizeOperation(medium.domain, opId, failRes, { requiredResources });
      onOperationCompleted?.();
      throw spawnErr;
    }

    // Separate activation from spawn so an activation error NEVER leaks an orphan process (N4).
    try {
      store.updateOperationStatus(opId, 'active', handle.identity);
      handle.releaseGate?.();
    } catch (statusError: any) {
      handle.destroyGate?.();
      const stopRes = await medium.driver.terminate(handle.identity, 2000).catch(
        (): StopProcessResult => ({ stopped: 'cannot_determine', scope: 'unknown' }),
      );
      await Promise.race([
        (handle.onRootExit ?? handle.onExit).catch(() => {}),
        new Promise<void>((r) => setTimeout(r, 500)),
      ]);
      try {
        (handle.stdout as any).destroy?.();
        (handle.stderr as any).destroy?.();
      } catch {}

      const statusMessage = statusError?.message || String(statusError);
      if (stopRes.stopped === 'confirmed_stopped') {
        const failRes: ProcessOperationResult = {
          kind: 'process',
          status: 'failed',
          exitCode: null,
          signal: null,
          stdout: '',
          stderr: `Failed to register active status: ${statusMessage}`,
          spawnFailure: statusMessage,
          isTruncated: false,
          identityVerification: 'not_original_process',
          durationMs: Date.now() - startMs,
          completedAt: new Date().toISOString(),
        };
        finalizeOperation(medium.domain, opId, failRes, { requiredResources });
      } else {
        const indet = indeterminateResult({
          reason: `Failed to register active status: ${statusMessage}, and process ${handle.identity.pid} could not be confirmed stopped: ${stopRes.errorDetails || stopRes.stopped}`,
          startTime: startMs,
        });
        finalizeOperation(medium.domain, opId, indet, {
          requiredResources,
          releaseResourceLock: false,
        });
      }
      onOperationCompleted?.();
      throw statusError;
    }

    const stdoutPath = artifactPath(blobs.directory, opId, '.stdout.log');
    const stderrPath = artifactPath(blobs.directory, opId, '.stderr.log');
    const events = new EventEmitter();
    events.setMaxListeners(64);

    const bg: BackgroundManagedProcess = {
      opId,
      runId,
      sessionId: session.sessionId,
      inputFingerprint,
      commandLabel: label,
      requiredResources,
      resourceBudget: req.resourceBudget,
      confinementDriverName: confinementDriver?.name,
      inlineMaxBytes,
      handle,
      startedAt: new Date().toISOString(),
      startedAtMs: startMs,
      status: 'running',
      exitCode: null,
      signal: null,
      stdoutPath,
      stderrPath,
      stdoutStream: null,
      stderrStream: null,
      stdoutHasher: crypto.createHash('sha256'),
      stderrHasher: crypto.createHash('sha256'),
      stdoutWrittenBytes: 0,
      stderrWrittenBytes: 0,
      stdoutPendingWrites: 0,
      stderrPendingWrites: 0,
      stdoutDecoder: new StringDecoder('utf8'),
      stderrDecoder: new StringDecoder('utf8'),
      stdoutBuffer: new HeadTailOutputBuffer(SUPERVISOR_CAPTURE_BYTES),
      stderrBuffer: new HeadTailOutputBuffer(SUPERVISOR_CAPTURE_BYTES),
      streamsSealed: false,
      stdoutBytes: 0,
      stderrBytes: 0,
      stdoutHead: '',
      stderrHead: '',
      stdoutTail: '',
      stderrTail: '',
      stopRequested: false,
      events,
    };

    const outOpen = openBackgroundLogStream(medium, opId, stdoutPath, (msg) => {
      bg.stdoutSpillError ??= msg;
    });
    bg.stdoutStream = outOpen.stream;
    bg.stdoutArtifact = outOpen.artifact;

    const errOpen = openBackgroundLogStream(medium, opId, stderrPath, (msg) => {
      bg.stderrSpillError ??= msg;
    });
    bg.stderrStream = errOpen.stream;
    bg.stderrArtifact = errOpen.artifact;

    backgroundProcs.set(opId, bg);

    bg.budgetSampler = startBackgroundBudgetSampler(
      medium,
      blobs,
      backgroundProcs,
      bg,
      onOperationCompleted,
      maxExitedBackgroundProcs,
    );

    const checkSoftOutputBudget = () => {
      const budget = bg.resourceBudget;
      if (
        budget?.enforcement === 'soft' &&
        budget.maxOutputBytes !== undefined &&
        budget.maxOutputBytes > 0 &&
        bg.stdoutBytes + bg.stderrBytes > budget.maxOutputBytes &&
        !bg.terminationReason
      ) {
        bg.terminationReason = 'output_exceeded';
        void settleBackgroundProcess(
          medium,
          blobs,
          backgroundProcs,
          bg,
          { kind: 'stop', graceMs: 1000, terminationReason: 'output_exceeded' },
          onOperationCompleted,
          maxExitedBackgroundProcs,
        ).catch(() => {});
      }
    };

    attachBackgroundPipe(bg, 'stdout', handle.stdout, inlineMaxBytes, checkSoftOutputBudget);
    attachBackgroundPipe(bg, 'stderr', handle.stderr, inlineMaxBytes, checkSoftOutputBudget);

    void (handle.onRootExit ?? handle.onExit).then((exitFacts) => {
      void settleBackgroundProcess(
        medium,
        blobs,
        backgroundProcs,
        bg,
        {
          kind: 'natural_exit',
          exitCode: exitFacts.exitCode,
          signal: exitFacts.signal,
        },
        onOperationCompleted,
        maxExitedBackgroundProcs,
      ).catch(() => {});
    });

    return bg;
  };

  const spawnPromise = spawnAndRegister();
  inFlightBackgroundSpawns.set(opId, { inputFingerprint, runId, promise: spawnPromise });
  let bg: BackgroundManagedProcess;
  try {
    bg = await spawnPromise;
  } finally {
    inFlightBackgroundSpawns.delete(opId);
  }

  let waitOutcome: AwaitSyscallResult | undefined;
  if (req.waitUntil) {
    const boundCondition = bindAwaitOpId(req.waitUntil, opId);
    try {
      waitOutcome = await medium.await({
        sessionId: session.sessionId,
        condition: boundCondition,
        timeoutMs: req.timeoutMs ?? 15_000,
      });
    } catch (waitErr) {
      if (!bg.indeterminate) throw waitErr;
    }
  }

  return buildBackgroundExecReply(bg, blobs, startMs, waitOutcome, session.checkStaleReads(), false);
}
