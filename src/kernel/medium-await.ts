import fs from 'node:fs';
import type { ExecutionDomain } from '../domain.js';
import type { BackgroundManagedProcess } from './medium-exec.js';
import { probeHttpUrl, probeTcpPort } from './medium-helpers.js';
import { readDiskSnapshot, type SessionView } from './session-view.js';
import type { AwaitCondition, AwaitSyscallResult, LeafAwaitCondition } from './syscalls.js';

const MAX_OUTPUT_MATCH_FILE_BYTES = 4 * 1024 * 1024;

interface AwaitContext {
  backgroundProcs: ReadonlyMap<string, BackgroundManagedProcess>;
  domain: ExecutionDomain;
  getSession: () => SessionView;
}

type AwaitOutcome = Omit<AwaitSyscallResult, 'staleReads'>;

function validateAndCollectBaselines(
  context: AwaitContext,
  cond: AwaitCondition,
  baselines: Map<LeafAwaitCondition, string>,
): void {
  if (cond.kind === 'any' || cond.kind === 'all') {
    if (!Array.isArray(cond.conditions) || cond.conditions.length === 0) {
      throw new TypeError(`await ${cond.kind} requires a non-empty conditions array`);
    }
    for (const sub of cond.conditions) {
      validateAndCollectBaselines(context, sub, baselines);
    }
    return;
  }
  if (cond.kind === 'output_match') {
    // Validate regex syntax up front
    new RegExp(cond.pattern, 'm');
    return;
  }
  if (cond.kind === 'http_ready') {
    if (cond.bodyPattern !== undefined) {
      new RegExp(cond.bodyPattern);
    }
    return;
  }
  if (cond.kind === 'port_open') {
    if (!Number.isInteger(cond.port) || cond.port < 1 || cond.port > 65535) {
      throw new RangeError(`await port_open requires a valid TCP port (1-65535), got ${cond.port}`);
    }
    return;
  }
  if (cond.kind === 'file_change') {
    const { absPath } = context.getSession().resolveWorkspacePath(cond.path);
    baselines.set(cond, cond.sinceRev ?? readDiskSnapshot(absPath).rev);
    return;
  }
  if (cond.kind === 'timer') {
    if (
      typeof cond.durationMs !== 'number' ||
      !Number.isFinite(cond.durationMs) ||
      cond.durationMs < 0 ||
      cond.durationMs > 2_147_483_647
    ) {
      throw new RangeError(
        `await timer requires a finite durationMs between 0 and 2147483647, got ${String(cond.durationMs)}`,
      );
    }
  }
}

function linkAbortController(parent?: AbortSignal): { controller: AbortController; detach: () => void } {
  const controller = new AbortController();
  if (!parent) {
    return { controller, detach: () => {} };
  }
  if (parent.aborted) {
    controller.abort(parent.reason);
    return { controller, detach: () => {} };
  }
  const onAbort = () => controller.abort(parent.reason);
  parent.addEventListener('abort', onAbort, { once: true });
  return {
    controller,
    detach: () => parent.removeEventListener('abort', onAbort),
  };
}

export async function evaluateConditionUntil(
  context: AwaitContext,
  cond: AwaitCondition,
  deadline: number,
  pollIntervalMs: number,
  startMs: number,
  signal?: AbortSignal,
): Promise<AwaitOutcome> {
  const baselines = new Map<LeafAwaitCondition, string>();
  validateAndCollectBaselines(context, cond, baselines);

  if (signal?.aborted) {
    return { status: 'cancelled', durationMs: Date.now() - startMs, detail: 'Await cancelled' };
  }

  return evaluateNode(context, cond, deadline, pollIntervalMs, startMs, baselines, signal);
}

async function evaluateNode(
  context: AwaitContext,
  cond: AwaitCondition,
  deadline: number,
  pollIntervalMs: number,
  startMs: number,
  baselines: ReadonlyMap<LeafAwaitCondition, string>,
  signal?: AbortSignal,
): Promise<AwaitOutcome> {
  if (signal?.aborted) {
    return { status: 'cancelled', durationMs: Date.now() - startMs, detail: 'Await cancelled' };
  }

  if (cond.kind === 'any') {
    const { controller, detach } = linkAbortController(signal);
    try {
      return await new Promise<AwaitOutcome>((resolve, reject) => {
        let settled = false;
        let remaining = cond.conditions.length;
        let firstEarlyExit: AwaitOutcome | undefined;
        const finish = (outcome: AwaitOutcome) => {
          if (settled) return;
          settled = true;
          controller.abort();
          resolve(outcome);
        };
        const fail = (err: unknown) => {
          if (settled) return;
          settled = true;
          controller.abort();
          reject(err);
        };
        const onParentAbort = () => {
          finish({ status: 'cancelled', durationMs: Date.now() - startMs, detail: 'Await cancelled' });
        };
        signal?.addEventListener('abort', onParentAbort, { once: true });

        for (const sub of cond.conditions) {
          void evaluateNode(context, sub, deadline, pollIntervalMs, startMs, baselines, controller.signal).then(
            (res) => {
              if (settled) return;
              if (res.status === 'satisfied') {
                signal?.removeEventListener('abort', onParentAbort);
                finish(res);
                return;
              }
              if (res.status === 'process_exited_early') {
                firstEarlyExit ??= res;
              }
              remaining -= 1;
              if (remaining === 0) {
                signal?.removeEventListener('abort', onParentAbort);
                finish(
                  signal?.aborted
                    ? { status: 'cancelled', durationMs: Date.now() - startMs, detail: 'Await cancelled' }
                    : (firstEarlyExit ?? { status: 'timeout', durationMs: Date.now() - startMs }),
                );
              }
            },
            (err) => {
              signal?.removeEventListener('abort', onParentAbort);
              fail(err);
            },
          );
        }
      });
    } finally {
      detach();
    }
  }

  if (cond.kind === 'all') {
    const { controller, detach } = linkAbortController(signal);
    try {
      return await new Promise<AwaitOutcome>((resolve, reject) => {
        let settled = false;
        let remaining = cond.conditions.length;
        const finish = (outcome: AwaitOutcome) => {
          if (settled) return;
          settled = true;
          controller.abort();
          resolve(outcome);
        };
        const fail = (err: unknown) => {
          if (settled) return;
          settled = true;
          controller.abort();
          reject(err);
        };
        const onParentAbort = () => {
          finish({ status: 'cancelled', durationMs: Date.now() - startMs, detail: 'Await cancelled' });
        };
        signal?.addEventListener('abort', onParentAbort, { once: true });

        for (const sub of cond.conditions) {
          void evaluateNode(context, sub, deadline, pollIntervalMs, startMs, baselines, controller.signal).then(
            (res) => {
              if (settled) return;
              if (res.status !== 'satisfied') {
                signal?.removeEventListener('abort', onParentAbort);
                finish(res);
                return;
              }
              remaining -= 1;
              if (remaining === 0) {
                signal?.removeEventListener('abort', onParentAbort);
                finish({
                  status: 'satisfied',
                  satisfiedCondition: 'all',
                  durationMs: Date.now() - startMs,
                });
              }
            },
            (err) => {
              signal?.removeEventListener('abort', onParentAbort);
              fail(err);
            },
          );
        }
      });
    } finally {
      detach();
    }
  }

  if (cond.kind === 'process_exit') {
    return evaluateProcessExit(context, cond, deadline, startMs, signal);
  }
  if (cond.kind === 'timer') {
    return evaluateTimer(cond, deadline, startMs, signal);
  }

  const leafCond: Exclude<LeafAwaitCondition, { kind: 'process_exit' } | { kind: 'timer' }> = cond;
  const baselineRev = baselines.get(leafCond);

  while (true) {
    if (signal?.aborted) {
      return { status: 'cancelled', durationMs: Date.now() - startMs, detail: 'Await cancelled' };
    }
    const remainingMs = Math.max(1, deadline - Date.now());
    const snap = await probeSingleCondition(context, leafCond, baselineRev, remainingMs, signal);
    if (signal?.aborted && snap.state === 'pending') {
      return { status: 'cancelled', durationMs: Date.now() - startMs, detail: 'Await cancelled' };
    }
    if (snap.state === 'satisfied') {
      return {
        status: 'satisfied',
        satisfiedCondition: leafCond.kind,
        durationMs: Date.now() - startMs,
        detail: snap.detail,
        httpStatus: snap.httpStatus,
        matchedLine: snap.matchedLine,
        fileRev: snap.fileRev,
      };
    }
    if (snap.state === 'process_exited_early') {
      return {
        status: 'process_exited_early',
        durationMs: Date.now() - startMs,
        detail: snap.detail,
        processExit: snap.processExit,
      };
    }

    const rem = deadline - Date.now();
    if (rem <= 0) break;

    const boundBg = leafCond.opId ? context.backgroundProcs.get(leafCond.opId) : undefined;
    await waitForNextPollOrEvent(Math.min(pollIntervalMs, rem), boundBg, leafCond.kind === 'output_match', signal);
  }

  if (signal?.aborted) {
    return { status: 'cancelled', durationMs: Date.now() - startMs, detail: 'Await cancelled' };
  }
  return { status: 'timeout', durationMs: Date.now() - startMs };
}

async function evaluateProcessExit(
  context: AwaitContext,
  cond: Extract<LeafAwaitCondition, { kind: 'process_exit' }>,
  deadline: number,
  startMs: number,
  signal?: AbortSignal,
): Promise<AwaitOutcome> {
  const bg = context.backgroundProcs.get(cond.opId);
  if (!bg) {
    const recorded = context.domain.getStore().getOperation(cond.opId);
    if (recorded?.status === 'done' && recorded.result?.kind === 'process') {
      return {
        status: 'satisfied',
        satisfiedCondition: 'process_exit',
        durationMs: Date.now() - startMs,
        processExit: {
          opId: cond.opId,
          exitCode: recorded.result.exitCode,
          signal: recorded.result.signal,
          stdoutPreview: recorded.result.stdout.slice(-2048),
          stderrPreview: recorded.result.stderr.slice(-2048),
        },
      };
    }
    if (recorded?.status === 'done' && recorded.result?.kind === 'indeterminate') {
      throw new Error(`await process_exit: operation "${cond.opId}" is indeterminate and exit is not confirmed`);
    }
    throw new Error(`await process_exit: unknown operation "${cond.opId}"`);
  }
  if (bg.status === 'exited') {
    if (bg.indeterminate) {
      throw new Error(`await process_exit: operation "${cond.opId}" is indeterminate and exit is not confirmed`);
    }
    return {
      status: 'satisfied',
      satisfiedCondition: 'process_exit',
      durationMs: Date.now() - startMs,
      processExit: bgExitSummary(bg),
    };
  }
  const rem = Math.max(0, deadline - Date.now());
  const outcome = await new Promise<'exited' | 'timeout' | 'cancelled'>((resolve) => {
    let settled = false;
    const finish = (res: 'exited' | 'timeout' | 'cancelled') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      bg.events.off('exit', onExit);
      signal?.removeEventListener('abort', onAbort);
      resolve(res);
    };
    const onExit = () => finish('exited');
    const onAbort = () => finish('cancelled');
    const timer = setTimeout(() => finish('timeout'), rem);
    bg.events.once('exit', onExit);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) {
      finish('cancelled');
    } else if ((bg.status as BackgroundManagedProcess['status']) === 'exited') {
      finish('exited');
    }
  });
  if (outcome === 'cancelled') {
    return { status: 'cancelled', durationMs: Date.now() - startMs, detail: 'Await cancelled' };
  }
  if (outcome === 'exited' || (bg.status as BackgroundManagedProcess['status']) === 'exited') {
    if (bg.indeterminate) {
      throw new Error(`await process_exit: operation "${cond.opId}" is indeterminate and exit is not confirmed`);
    }
    return {
      status: 'satisfied',
      satisfiedCondition: 'process_exit',
      durationMs: Date.now() - startMs,
      processExit: bgExitSummary(bg),
    };
  }
  return { status: 'timeout', durationMs: Date.now() - startMs };
}

async function evaluateTimer(
  cond: Extract<LeafAwaitCondition, { kind: 'timer' }>,
  deadline: number,
  startMs: number,
  signal?: AbortSignal,
): Promise<AwaitOutcome> {
  if (signal?.aborted) {
    return { status: 'cancelled', durationMs: Date.now() - startMs, detail: 'Await cancelled' };
  }
  const targetMs = startMs + cond.durationMs;
  const waitUntilMs = Math.min(deadline, targetMs);
  const willTimeout = deadline < targetMs;
  const delayMs = Math.max(0, waitUntilMs - Date.now());
  if (delayMs > 0) {
    const cancelled = await new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (aborted: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(aborted);
      };
      const onAbort = () => finish(true);
      const timer = setTimeout(() => finish(false), delayMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) {
        finish(true);
      }
    });
    if (cancelled || signal?.aborted) {
      return { status: 'cancelled', durationMs: Date.now() - startMs, detail: 'Await cancelled' };
    }
  }
  if (willTimeout) {
    return { status: 'timeout', durationMs: Date.now() - startMs };
  }
  return {
    status: 'satisfied',
    satisfiedCondition: 'timer',
    durationMs: Date.now() - startMs,
    detail: `Timer elapsed after ${cond.durationMs}ms`,
  };
}

function waitForNextPollOrEvent(
  waitMs: number,
  boundBg: BackgroundManagedProcess | undefined,
  watchOutput: boolean,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted || waitMs <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    const cleanup = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onWake);
      if (boundBg) {
        boundBg.events.off('exit', onWake);
        if (watchOutput) boundBg.events.off('output', onWake);
      }
      resolve();
    };
    const onWake = () => cleanup();
    const timer = setTimeout(cleanup, waitMs);
    signal?.addEventListener('abort', onWake, { once: true });
    if (boundBg && boundBg.status === 'running') {
      boundBg.events.once('exit', onWake);
      if (watchOutput) {
        boundBg.events.once('output', onWake);
      }
    }
  });
}

function bgExitSummary(bg: BackgroundManagedProcess): NonNullable<AwaitSyscallResult['processExit']> {
  return {
    opId: bg.opId,
    exitCode: bg.exitCode,
    signal: bg.signal,
    stdoutPreview: bg.stdoutTail.slice(-2048),
    stderrPreview: bg.stderrTail.slice(-2048),
  };
}

function matchBackgroundOutput(
  bg: BackgroundManagedProcess,
  regex: RegExp,
  stream: 'stdout' | 'stderr' | 'any',
): RegExpExecArray | null {
  const candidates: string[] = [];
  if (stream === 'stdout' || stream === 'any') {
    candidates.push(bg.stdoutHead, bg.stdoutTail);
  }
  if (stream === 'stderr' || stream === 'any') {
    candidates.push(bg.stderrHead, bg.stderrTail);
  }
  for (const text of candidates) {
    if (!text) continue;
    const hit = regex.exec(text);
    if (hit) return hit;
  }

  // Fallback to spilled log file when output exceeded the in-memory rolling buffer.
  const scanFile = (filePath: string, bytes: number, inMemoryLen: number): RegExpExecArray | null => {
    if (bytes <= inMemoryLen || bytes > MAX_OUTPUT_MATCH_FILE_BYTES) return null;
    try {
      if (!fs.existsSync(filePath)) return null;
      const full = fs.readFileSync(filePath, 'utf8');
      return regex.exec(full);
    } catch {
      return null;
    }
  };

  if (stream === 'stdout' || stream === 'any') {
    const hit = scanFile(bg.stdoutPath, bg.stdoutBytes, Buffer.byteLength(bg.stdoutTail, 'utf8'));
    if (hit) return hit;
  }
  if (stream === 'stderr' || stream === 'any') {
    const hit = scanFile(bg.stderrPath, bg.stderrBytes, Buffer.byteLength(bg.stderrTail, 'utf8'));
    if (hit) return hit;
  }
  return null;
}

async function probeSingleCondition(
  context: AwaitContext,
  cond: Exclude<LeafAwaitCondition, { kind: 'process_exit' } | { kind: 'timer' }>,
  baselineFileRev?: string,
  remainingMs: number = 500,
  signal?: AbortSignal,
): Promise<{
  state: 'satisfied' | 'pending' | 'process_exited_early';
  detail?: string;
  httpStatus?: number;
  matchedLine?: string;
  fileRev?: string;
  processExit?: AwaitSyscallResult['processExit'];
}> {
  if (cond.kind === 'output_match') {
    const regex = new RegExp(cond.pattern, 'm');
    const stream = cond.stream ?? 'any';
    const bg = context.backgroundProcs.get(cond.opId);
    if (!bg) {
      const recorded = context.domain.getStore().getOperation(cond.opId);
      if (recorded?.status === 'done' && recorded.result?.kind === 'process') {
        const res = recorded.result;
        const texts: string[] = [];
        if (stream === 'stdout' || stream === 'any') {
          if (res.stdout) texts.push(res.stdout);
          if (res.stdoutRef && fs.existsSync(res.stdoutRef)) {
            try {
              const st = fs.statSync(res.stdoutRef);
              if (st.size <= MAX_OUTPUT_MATCH_FILE_BYTES) texts.push(fs.readFileSync(res.stdoutRef, 'utf8'));
            } catch {}
          }
        }
        if (stream === 'stderr' || stream === 'any') {
          if (res.stderr) texts.push(res.stderr);
          if (res.stderrRef && fs.existsSync(res.stderrRef)) {
            try {
              const st = fs.statSync(res.stderrRef);
              if (st.size <= MAX_OUTPUT_MATCH_FILE_BYTES) texts.push(fs.readFileSync(res.stderrRef, 'utf8'));
            } catch {}
          }
        }
        for (const text of texts) {
          const hit = regex.exec(text);
          if (hit) {
            return { state: 'satisfied', matchedLine: hit[0], detail: `Matched /${cond.pattern}/` };
          }
        }
        return {
          state: 'process_exited_early',
          detail: `Process "${cond.opId}" exited before output matched /${cond.pattern}/`,
          processExit: {
            opId: cond.opId,
            exitCode: res.exitCode,
            signal: res.signal,
            stdoutPreview: res.stdout.slice(-2048),
            stderrPreview: res.stderr.slice(-2048),
          },
        };
      }
      if (recorded?.status === 'done' && recorded.result?.kind === 'indeterminate') {
        throw new Error(`await output_match: operation "${cond.opId}" is indeterminate`);
      }
      throw new Error(`await output_match: unknown background operation "${cond.opId}"`);
    }
    const match = matchBackgroundOutput(bg, regex, stream);
    if (match) {
      return { state: 'satisfied', matchedLine: match[0], detail: `Matched /${cond.pattern}/` };
    }
    if (bg.status === 'exited') {
      return {
        state: 'process_exited_early',
        detail: `Process "${cond.opId}" exited before output matched /${cond.pattern}/`,
        processExit: bgExitSummary(bg),
      };
    }
    return { state: 'pending' };
  }

  if (cond.kind === 'port_open') {
    const host = cond.host ?? '127.0.0.1';
    const open = await probeTcpPort(host, cond.port, Math.min(250, Math.max(1, remainingMs)), signal);
    if (open) {
      return { state: 'satisfied', detail: `${host}:${cond.port} accepting connections` };
    }
    const bg = cond.opId ? context.backgroundProcs.get(cond.opId) : undefined;
    if (bg && bg.status === 'exited') {
      return {
        state: 'process_exited_early',
        detail: `Process "${cond.opId}" exited before port ${cond.port} opened`,
        processExit: bgExitSummary(bg),
      };
    }
    return { state: 'pending' };
  }

  if (cond.kind === 'http_ready') {
    const probe = await probeHttpUrl(cond.url, Math.min(500, Math.max(1, remainingMs)), signal);
    if (probe.ok) {
      const allowed =
        cond.expectedStatus === undefined
          ? probe.status >= 200 && probe.status < 400
          : Array.isArray(cond.expectedStatus)
            ? cond.expectedStatus.includes(probe.status)
            : probe.status === cond.expectedStatus;
      const bodyOk = cond.bodyPattern ? new RegExp(cond.bodyPattern).test(probe.body) : true;
      if (allowed && bodyOk) {
        return {
          state: 'satisfied',
          httpStatus: probe.status,
          detail: `HTTP ${probe.status} from ${cond.url}`,
        };
      }
    }
    const bg = cond.opId ? context.backgroundProcs.get(cond.opId) : undefined;
    if (bg && bg.status === 'exited') {
      return {
        state: 'process_exited_early',
        detail: `Process "${cond.opId}" exited before ${cond.url} became ready`,
        processExit: bgExitSummary(bg),
      };
    }
    return { state: 'pending' };
  }

  if (cond.kind === 'file_change') {
    const { absPath } = context.getSession().resolveWorkspacePath(cond.path);
    const snap = readDiskSnapshot(absPath);
    const refRev = baselineFileRev ?? cond.sinceRev ?? 'missing';
    if (snap.rev !== refRev) {
      return { state: 'satisfied', fileRev: snap.rev, detail: `${cond.path} changed to ${snap.rev}` };
    }
    const bg = cond.opId ? context.backgroundProcs.get(cond.opId) : undefined;
    if (bg && bg.status === 'exited') {
      return {
        state: 'process_exited_early',
        detail: `Process "${cond.opId}" exited before ${cond.path} changed`,
        processExit: bgExitSummary(bg),
      };
    }
    return { state: 'pending' };
  }

  return { state: 'pending' };
}
