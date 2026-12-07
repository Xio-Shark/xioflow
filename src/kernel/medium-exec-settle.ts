import fs from 'node:fs';
import os from 'node:os';
import {
  createArtifact,
  recordArtifactCreated,
  recordArtifactDeleted,
  recordArtifactFinalized,
  recordArtifactUnknown,
  removeOwnedArtifact,
  type OwnedArtifact,
} from '../artifacts.js';
import { settleProcessTree } from '../driver/tree-settlement.js';
import type { StopProcessResult } from '../driver/types.js';
import { finalizeOperation, indeterminateResult } from '../supervisor/finalize.js';
import type { ProcessOperationResult, TerminationReason } from '../types.js';
import type { MediumBlobStore } from './medium-blob.js';
import {
  BG_NATURAL_SETTLE_GRACE_MS,
  BG_NATURAL_SETTLE_WAIT_MS,
  BG_PIPE_DRAIN_MS,
  MAX_BG_HEAD_BYTES,
  evictExitedBackgroundProcs,
  isBudgetTerminationReason,
  type BackgroundBudgetSampler,
  type BackgroundManagedProcess,
} from './medium-exec-types.js';
import type { KernelMedium } from './medium.js';

export type BackgroundSettleTrigger =
  | { kind: 'natural_exit'; exitCode: number | null; signal: NodeJS.Signals | null }
  | { kind: 'stop'; graceMs: number; terminationReason?: TerminationReason };

function endStreamSafely(stream: fs.WriteStream | null): Promise<boolean> {
  if (!stream) return Promise.resolve(true);
  if (stream.writableFinished) return Promise.resolve(true);
  if (stream.destroyed) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stream.off('finish', onFinish);
      stream.off('close', onClose);
      stream.off('error', onError);
      resolve(ok);
    };
    const onFinish = () => finish(true);
    const onClose = () => finish(stream.writableFinished);
    const onError = () => finish(false);
    const timer = setTimeout(() => finish(false), 1500);
    stream.once('finish', onFinish);
    stream.once('close', onClose);
    stream.once('error', onError);
    try {
      stream.end();
    } catch {
      finish(false);
    }
  });
}

function cleanupFailedBackgroundArtifact(domain: KernelMedium['domain'], artifact: OwnedArtifact): void {
  if (domain.isClosed()) return;
  try {
    removeOwnedArtifact(artifact);
    recordArtifactDeleted(domain, artifact, 'spill_error');
  } catch (err: any) {
    try {
      if (err?.code === 'ENOENT' || !fs.lstatSync(artifact.path, { throwIfNoEntry: false })) {
        recordArtifactDeleted(domain, artifact, 'spill_error');
      } else {
        recordArtifactUnknown(domain, artifact, 'spill_error_cleanup_failed');
      }
    } catch {}
  }
}

export function openBackgroundLogStream(
  medium: Pick<KernelMedium, 'domain'>,
  opId: string,
  filePath: string,
  onError: (message: string) => void,
): { stream: fs.WriteStream | null; artifact?: OwnedArtifact; error?: string } {
  try {
    const { fd, artifact } = createArtifact(filePath, (created) => {
      recordArtifactCreated(medium.domain, opId, created, {
        creatingInstructionId: opId,
        sensitivity: 'internal',
      });
    });
    const stream = fs.createWriteStream(filePath, { fd, autoClose: true });
    stream.on('error', (err) => {
      onError(err?.message || String(err));
    });
    return { stream, artifact };
  } catch (err: any) {
    const message = err?.message || String(err);
    onError(message);
    return { stream: null, error: message };
  }
}

/**
 * Deliver a custom non-termination POSIX signal (e.g. SIGHUP, SIGUSR1) to an active
 * background process using the driver's verified signalling authority.
 */
export async function deliverBackgroundSignal(
  driver: KernelMedium['driver'],
  bg: BackgroundManagedProcess,
  signal: NodeJS.Signals,
): Promise<boolean> {
  const signo = os.constants.signals[signal];
  if (!Number.isInteger(signo) || signo <= 0) {
    throw new RangeError(`Unsupported POSIX signal "${String(signal)}"`);
  }
  if (bg.status === 'exited' || bg.settlePromise) {
    return false;
  }
  if (typeof driver.sendSignal === 'function') {
    return driver.sendSignal(bg.handle.identity, signal);
  }
  if (typeof bg.handle.rawProcess?.kill === 'function') {
    return Boolean(bg.handle.rawProcess.kill(signal));
  }
  const verified = await driver.verifyIdentity(bg.handle.identity);
  if (verified !== 'is_original_process') {
    return false;
  }
  try {
    process.kill(bg.handle.identity.pid, signal);
    return true;
  } catch (err: any) {
    if (err?.code === 'ESRCH') return false;
    throw err;
  }
}

export function startBackgroundBudgetSampler(
  medium: Pick<KernelMedium, 'domain' | 'driver'>,
  blobs: MediumBlobStore,
  backgroundProcs: Map<string, BackgroundManagedProcess>,
  bg: BackgroundManagedProcess,
  onOperationCompleted?: () => void,
  maxExitedBackgroundProcs?: number,
): BackgroundBudgetSampler | undefined {
  const budget = bg.resourceBudget;
  if (!budget || !medium.driver.sampleMetrics) return undefined;

  let peakMemoryBytes = 0;
  let peakCpuTimeMs = 0;
  let observed = false;
  let samplingError: string | undefined;
  let stopped = false;
  let pending: Promise<void> | undefined;
  let samplingInterval: NodeJS.Timeout | null = null;

  const stop = () => {
    stopped = true;
    if (samplingInterval) {
      clearInterval(samplingInterval);
      samplingInterval = null;
    }
  };

  const triggerStop = (reason: 'memory_exceeded' | 'cpu_exceeded' | 'pids_exceeded' | 'observation_failed') => {
    bg.terminationReason ??= reason;
    stop();
    void settleBackgroundProcess(
      medium,
      blobs,
      backgroundProcs,
      bg,
      { kind: 'stop', graceMs: 1000, terminationReason: reason },
      onOperationCompleted,
      maxExitedBackgroundProcs,
    ).catch(() => {});
  };

  const sample = async () => {
    try {
      const metrics = await medium.driver.sampleMetrics!(bg.handle.identity);
      if (stopped) return;
      observed = true;
      peakMemoryBytes = Math.max(peakMemoryBytes, metrics.rssBytes);
      peakCpuTimeMs = Math.max(peakCpuTimeMs, metrics.cpuTimeMs);
      if (budget.enforcement === 'hard') {
        const hits = await medium.driver.readLimitEvents?.(bg.handle.identity);
        if (hits && hits.memoryOomKills > 0) bg.terminationReason ??= 'memory_exceeded';
        else if (hits && hits.pidsMaxHits > 0) triggerStop('pids_exceeded');
        return;
      }
      if (budget.enforcement !== 'soft') return;
      if (budget.maxMemoryBytes && metrics.rssBytes > budget.maxMemoryBytes) {
        triggerStop('memory_exceeded');
      } else if (budget.maxCpuTimeMs && metrics.cpuTimeMs > budget.maxCpuTimeMs) {
        triggerStop('cpu_exceeded');
      } else if (budget.maxPids && metrics.pidsCount > budget.maxPids) {
        triggerStop('pids_exceeded');
      }
    } catch (failure) {
      samplingError ??= failure instanceof Error ? failure.message : String(failure);
      bg.resourceSamplingError = samplingError;
      if (
        !stopped &&
        budget.enforcement === 'soft' &&
        (budget.maxMemoryBytes || budget.maxCpuTimeMs || budget.maxPids) &&
        !bg.terminationReason
      ) {
        triggerStop('observation_failed');
      }
    }
  };

  samplingInterval = setInterval(() => {
    if (stopped || pending) return;
    pending = sample().finally(() => {
      pending = undefined;
    });
  }, 100);
  samplingInterval.unref?.();

  return {
    stop,
    settle: async () => {
      await pending;
      if (!samplingError && medium.driver.sampleMetrics && budget) {
        try {
          const finalMetrics = await medium.driver.sampleMetrics(bg.handle.identity);
          if (finalMetrics.rssBytes > 0 || finalMetrics.cpuTimeMs > 0) {
            observed = true;
            peakMemoryBytes = Math.max(peakMemoryBytes, finalMetrics.rssBytes);
            peakCpuTimeMs = Math.max(peakCpuTimeMs, finalMetrics.cpuTimeMs);
          }
        } catch (failure) {
          if (!observed) {
            samplingError ??= failure instanceof Error ? failure.message : String(failure);
            bg.resourceSamplingError = samplingError;
          }
        }
      }
    },
    peaks: () => ({
      peakMemoryBytes: observed && !samplingError ? peakMemoryBytes : undefined,
      peakCpuTimeMs: observed && !samplingError ? peakCpuTimeMs : undefined,
    }),
    error: () => samplingError,
  };
}

export function settleBackgroundProcess(
  medium: Pick<KernelMedium, 'domain' | 'driver'>,
  blobs: MediumBlobStore,
  backgroundProcs: Map<string, BackgroundManagedProcess>,
  bg: BackgroundManagedProcess,
  trigger: BackgroundSettleTrigger,
  onOperationCompleted?: () => void,
  maxExitedBackgroundProcs?: number,
): Promise<void> {
  if (bg.settlePromise) {
    return bg.settlePromise;
  }

  const run = (async () => {
    const store = medium.domain.getStore();
    let stopResult: StopProcessResult | undefined;
    let treeSettlement: 'empty' | 'reaped' | 'unverified' | undefined;
    let residualProcessesReaped = false;
    let unreapedPids: number[] | undefined;
    let unconfirmedStop: StopProcessResult | undefined;

    bg.budgetSampler?.stop();

    if (trigger.kind === 'stop') {
      bg.stopRequested = true;
      bg.terminationReason ??= trigger.terminationReason ?? 'user_cancelled';
      stopResult = await medium.driver.terminate(bg.handle.identity, trigger.graceMs);
      bg.stopResult = stopResult;

      const exitFacts = await Promise.race([
        (bg.handle.onRootExit ?? bg.handle.onExit).catch(() => null),
        new Promise<null>((r) => setTimeout(() => r(null), 500)),
      ]);
      if (exitFacts) {
        bg.exitCode = exitFacts.exitCode;
        bg.signal = exitFacts.signal;
      }

      if (stopResult.stopped === 'confirmed_stopped') {
        treeSettlement = 'reaped';
        unreapedPids = stopResult.unreapedPids;
      } else {
        unconfirmedStop = stopResult;
      }
    } else {
      bg.exitCode = trigger.exitCode;
      bg.signal = trigger.signal;
      // Drain buffered pipe chunks briefly before reaping, bounded so pipe-holders never hang settlement.
      await Promise.race([
        bg.handle.onExit.catch(() => {}),
        new Promise<void>((r) => setTimeout(r, BG_PIPE_DRAIN_MS)),
      ]);
      const settled = await settleProcessTree(
        medium.driver,
        bg.handle.identity,
        BG_NATURAL_SETTLE_WAIT_MS,
        BG_NATURAL_SETTLE_GRACE_MS,
      );
      if (settled.status === 'unconfirmed') {
        bg.stopResult = settled.stop;
        unconfirmedStop = settled.stop;
      } else {
        treeSettlement = settled.treeSettlement;
        residualProcessesReaped = settled.residualProcessesReaped;
        unreapedPids = settled.unreapedPids;
      }
    }

    if (bg.budgetSampler) {
      await bg.budgetSampler.settle();
      const peaks = bg.budgetSampler.peaks();
      bg.peakMemoryBytes = peaks.peakMemoryBytes;
      bg.cpuTimeMs = peaks.peakCpuTimeMs;
      bg.resourceSamplingError = bg.budgetSampler.error() ?? bg.resourceSamplingError;
    }

    if (bg.resourceBudget?.enforcement === 'hard' && !bg.terminationReason && medium.driver.readLimitEvents) {
      try {
        const hits = await medium.driver.readLimitEvents(bg.handle.identity);
        if (hits && hits.memoryOomKills > 0) bg.terminationReason = 'memory_exceeded';
        else if (hits && hits.pidsMaxHits > 0) bg.terminationReason = 'pids_exceeded';
      } catch {}
    }

    // Drain any final chunks when stop confirmed exit, then flush & close log streams BEFORE hashing/registering blobs.
    if (!unconfirmedStop) {
      await Promise.race([
        bg.handle.onExit.catch(() => {}),
        new Promise<void>((r) => setTimeout(r, BG_PIPE_DRAIN_MS)),
      ]);
    }
    bg.streamsSealed = true;
    const outTailFlush = bg.stdoutDecoder.end();
    if (outTailFlush) {
      if (bg.stdoutHead.length < MAX_BG_HEAD_BYTES) {
        bg.stdoutHead = (bg.stdoutHead + outTailFlush).slice(0, MAX_BG_HEAD_BYTES);
      }
      bg.stdoutTail = (bg.stdoutTail + outTailFlush).slice(-Math.max(bg.inlineMaxBytes, bg.stdoutTail.length));
    }
    const errTailFlush = bg.stderrDecoder.end();
    if (errTailFlush) {
      if (bg.stderrHead.length < MAX_BG_HEAD_BYTES) {
        bg.stderrHead = (bg.stderrHead + errTailFlush).slice(0, MAX_BG_HEAD_BYTES);
      }
      bg.stderrTail = (bg.stderrTail + errTailFlush).slice(-Math.max(bg.inlineMaxBytes, bg.stderrTail.length));
    }
    try {
      (bg.handle.stdout as any).destroy?.();
      (bg.handle.stderr as any).destroy?.();
    } catch {}

    const [stdoutFlushed, stderrFlushed] = await Promise.all([
      endStreamSafely(bg.stdoutStream),
      endStreamSafely(bg.stderrStream),
    ]);
    const hadStdoutStream = bg.stdoutStream !== null;
    const hadStderrStream = bg.stderrStream !== null;
    bg.stdoutStream = null;
    bg.stderrStream = null;

    if (hadStdoutStream && (!stdoutFlushed || bg.stdoutPendingWrites > 0 || bg.stdoutWrittenBytes !== bg.stdoutBytes)) {
      bg.stdoutSpillError ??= 'stdout log spill stream did not flush completely before settlement';
    }
    if (hadStderrStream && (!stderrFlushed || bg.stderrPendingWrites > 0 || bg.stderrWrittenBytes !== bg.stderrBytes)) {
      bg.stderrSpillError ??= 'stderr log spill stream did not flush completely before settlement';
    }

    const stdoutDigest = bg.stdoutHasher.digest('hex');
    const stderrDigest = bg.stderrHasher.digest('hex');

    if (bg.stdoutArtifact) {
      if (bg.stdoutSpillError) {
        cleanupFailedBackgroundArtifact(medium.domain, bg.stdoutArtifact);
      } else {
        try {
          recordArtifactFinalized(medium.domain, bg.stdoutArtifact, {
            sha256: stdoutDigest,
            sizeBytes: bg.stdoutWrittenBytes,
          });
        } catch (err: any) {
          bg.stdoutSpillError ??= err?.message || String(err);
          cleanupFailedBackgroundArtifact(medium.domain, bg.stdoutArtifact);
        }
      }
    }
    if (bg.stderrArtifact) {
      if (bg.stderrSpillError) {
        cleanupFailedBackgroundArtifact(medium.domain, bg.stderrArtifact);
      } else {
        try {
          recordArtifactFinalized(medium.domain, bg.stderrArtifact, {
            sha256: stderrDigest,
            sizeBytes: bg.stderrWrittenBytes,
          });
        } catch (err: any) {
          bg.stderrSpillError ??= err?.message || String(err);
          cleanupFailedBackgroundArtifact(medium.domain, bg.stderrArtifact);
        }
      }
    }

    if (bg.stdoutWrittenBytes > 0 && !bg.stdoutSpillError && fs.existsSync(bg.stdoutPath)) {
      try {
        bg.stdoutBlobRef = blobs.registerBlobFromFile(bg.stdoutPath, stdoutDigest).blobRef;
      } catch (err: any) {
        bg.stdoutSpillError ??= err?.message || String(err);
      }
    }
    if (bg.stderrWrittenBytes > 0 && !bg.stderrSpillError && fs.existsSync(bg.stderrPath)) {
      try {
        bg.stderrBlobRef = blobs.registerBlobFromFile(bg.stderrPath, stderrDigest).blobRef;
      } catch (err: any) {
        bg.stderrSpillError ??= err?.message || String(err);
      }
    }

    // Freeze byte-exact UTF-8-safe Head+Tail strings and drop raw chunk/ring buffers.
    const stdoutInline = bg.stdoutBuffer.freezeAndRelease();
    const stderrInline = bg.stderrBuffer.freezeAndRelease();

    bg.treeSettlement = treeSettlement;
    bg.unreapedPids = unreapedPids;
    bg.completedAt = new Date().toISOString();

    const existingOp = !medium.domain.isClosed() ? store.getOperation(bg.opId) : null;
    if (!medium.domain.isClosed() && existingOp && existingOp.status !== 'done') {
      const source = trigger.kind === 'stop' ? 'stop' : 'natural_exit';
      try {
        store.updateRecoveryEvidence(bg.opId, {
          tree: {
            status: unconfirmedStop
              ? unconfirmedStop.stopped === 'not_stopped'
                ? 'residual'
                : 'unknown'
              : treeSettlement === 'empty'
                ? 'empty'
                : treeSettlement === 'reaped'
                  ? 'residual'
                  : 'unknown',
            ...(unconfirmedStop?.scope ? { scope: unconfirmedStop.scope } : {}),
            ...(unconfirmedStop?.residualPids?.length ? { residualPids: unconfirmedStop.residualPids } : {}),
            source,
            observedAt: bg.completedAt,
          },
          pipes: {
            stdin: 'unknown',
            stdout: unconfirmedStop ? 'unknown' : 'drained',
            stderr: unconfirmedStop ? 'unknown' : 'drained',
            source,
            observedAt: bg.completedAt,
          },
        });
      } catch {}

      if (unconfirmedStop) {
        const indet = indeterminateResult({
          reason:
            unconfirmedStop.errorDetails ||
            (trigger.kind === 'stop'
              ? `Background operation "${bg.opId}" could not be confirmed stopped (${unconfirmedStop.stopped})`
              : `Background operation "${bg.opId}" root exited, but descendant process tree could not be confirmed stopped (${unconfirmedStop.stopped})`),
          startTime: bg.startedAtMs,
          ...(bg.terminationReason ? { terminationReason: bg.terminationReason } : {}),
          ...(bg.resourceSamplingError ? { resourceSamplingError: bg.resourceSamplingError } : {}),
        });
        bg.indeterminate = indet;
        bg.finalResult = indet;
        finalizeOperation(medium.domain, bg.opId, indet, {
          requiredResources: bg.requiredResources,
          releaseResourceLock: false,
        });
      } else {
        let identityVerification: ProcessOperationResult['identityVerification'] = 'not_original_process';
        try {
          identityVerification = await medium.driver.verifyIdentity(bg.handle.identity);
        } catch {}

        const budgetFailed = isBudgetTerminationReason(bg.terminationReason);
        const status: ProcessOperationResult['status'] = budgetFailed
          ? 'failed'
          : trigger.kind === 'stop'
            ? 'cancelled'
            : bg.exitCode === 0 && !bg.signal
              ? 'succeeded'
              : 'failed';
        const doneRes: ProcessOperationResult = {
          kind: 'process',
          status,
          exitCode: bg.exitCode,
          signal: bg.signal,
          stdout: stdoutInline,
          stderr: stderrInline,
          ...(bg.stdoutBlobRef && !bg.stdoutSpillError ? { stdoutRef: bg.stdoutPath, stdoutHash: stdoutDigest } : {}),
          ...(bg.stderrBlobRef && !bg.stderrSpillError ? { stderrRef: bg.stderrPath, stderrHash: stderrDigest } : {}),
          ...(bg.stdoutSpillError ? { stdoutSpillError: bg.stdoutSpillError } : {}),
          ...(bg.stderrSpillError ? { stderrSpillError: bg.stderrSpillError } : {}),
          stdoutBytes: bg.stdoutBytes,
          stderrBytes: bg.stderrBytes,
          stdoutTruncated: bg.stdoutBuffer.isTruncated,
          stderrTruncated: bg.stderrBuffer.isTruncated,
          isTruncated: bg.stdoutBuffer.isTruncated || bg.stderrBuffer.isTruncated,
          identityVerification,
          ...(bg.terminationReason ? { terminationReason: bg.terminationReason } : {}),
          ...(bg.peakMemoryBytes !== undefined ? { peakMemoryBytes: bg.peakMemoryBytes } : {}),
          ...(bg.cpuTimeMs !== undefined ? { cpuTimeMs: bg.cpuTimeMs } : {}),
          ...(bg.resourceSamplingError ? { resourceSamplingError: bg.resourceSamplingError } : {}),
          ...(treeSettlement ? { treeSettlement } : {}),
          ...(residualProcessesReaped ? { residualProcessesReaped: true } : {}),
          ...(unreapedPids?.length ? { unreapedPids } : {}),
          ...(bg.confinementDriverName
            ? { confined: true, confinementDriver: bg.confinementDriverName }
            : {}),
          durationMs: Math.max(0, Date.now() - bg.startedAtMs),
          completedAt: bg.completedAt,
        };
        bg.finalResult = doneRes;
        finalizeOperation(medium.domain, bg.opId, doneRes, {
          requiredResources: bg.requiredResources,
        });
      }
    }

    // Flip status and wake exit waiters ONLY AFTER durable finalization & lease release!
    bg.status = 'exited';
    bg.events.emit('exit', { exitCode: bg.exitCode, signal: bg.signal });
    bg.events.removeAllListeners();
    evictExitedBackgroundProcs(backgroundProcs, maxExitedBackgroundProcs);
    onOperationCompleted?.();
  })();

  bg.settlePromise = run;
  return run;
}
