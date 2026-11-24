import type { ExecutionDomain } from '../domain.js';
import type { BackgroundManagedProcess } from './medium-exec.js';
import { probeHttpUrl, probeTcpPort } from './medium-helpers.js';
import { readDiskSnapshot, type SessionView } from './session-view.js';
import type { AwaitCondition, AwaitSyscallResult, LeafAwaitCondition } from './syscalls.js';

interface AwaitContext {
  backgroundProcs: ReadonlyMap<string, BackgroundManagedProcess>;
  domain: ExecutionDomain;
  getSession: () => SessionView;
}

export async function evaluateConditionUntil(
  context: AwaitContext,
  cond: AwaitCondition,
  deadline: number,
  pollIntervalMs: number,
  startMs: number,
): Promise<Omit<AwaitSyscallResult, 'staleReads'>> {
  if (cond.kind === 'any') {
    while (Date.now() <= deadline) {
      for (const sub of cond.conditions) {
        if (sub.kind === 'any' || sub.kind === 'all') {
          const nested = await evaluateConditionUntil(context, sub, deadline, pollIntervalMs, startMs);
          if (nested.status === 'satisfied' || nested.status === 'process_exited_early') return nested;
          continue;
        }
        const snap = await probeSingleCondition(context, sub);
        if (snap.state === 'satisfied') {
          return {
            status: 'satisfied',
            satisfiedCondition: sub.kind,
            durationMs: Date.now() - startMs,
            detail: snap.detail,
            httpStatus: snap.httpStatus,
            matchedLine: snap.matchedLine,
            fileRev: snap.fileRev,
            processExit: snap.processExit,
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
      }
      const rem = deadline - Date.now();
      if (rem <= 0) break;
      await new Promise((r) => setTimeout(r, Math.min(pollIntervalMs, rem)));
    }
    return { status: 'timeout', durationMs: Date.now() - startMs };
  }

  if (cond.kind === 'all') {
    for (const sub of cond.conditions) {
      const res = await evaluateConditionUntil(context, sub, deadline, pollIntervalMs, startMs);
      if (res.status !== 'satisfied') return res;
    }
    return { status: 'satisfied', satisfiedCondition: 'all', durationMs: Date.now() - startMs };
  }

  if (cond.kind === 'process_exit') {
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
      throw new Error(`await process_exit: unknown operation "${cond.opId}"`);
    }
    if (bg.status === 'exited') {
      return {
        status: 'satisfied',
        satisfiedCondition: 'process_exit',
        durationMs: Date.now() - startMs,
        processExit: bgExitSummary(bg),
      };
    }
    const rem = Math.max(0, deadline - Date.now());
    const exited = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        bg.events.off('exit', onExit);
        resolve(false);
      }, rem);
      const onExit = () => {
        clearTimeout(timer);
        resolve(true);
      };
      bg.events.once('exit', onExit);
    });
    if (exited || (bg.status as BackgroundManagedProcess['status']) === 'exited') {
      return {
        status: 'satisfied',
        satisfiedCondition: 'process_exit',
        durationMs: Date.now() - startMs,
        processExit: bgExitSummary(bg),
      };
    }
    return { status: 'timeout', durationMs: Date.now() - startMs };
  }

  const leafCond: Exclude<LeafAwaitCondition, { kind: 'process_exit' }> = cond;
  // Event-assisted polling loop with instant process-death short-circuiting!
  let baselineRev: string | undefined;
  if (leafCond.kind === 'file_change') {
    const { absPath } = context.getSession().resolveWorkspacePath(leafCond.path);
    baselineRev = leafCond.sinceRev ?? readDiskSnapshot(absPath).rev;
  }

  while (Date.now() <= deadline) {
    const snap = await probeSingleCondition(context, leafCond, baselineRev);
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
    if (boundBg && boundBg.status === 'running') {
      await new Promise<void>((resolve) => {
        const waitMs = Math.min(pollIntervalMs, rem);
        const timer = setTimeout(() => {
          cleanup();
          resolve();
        }, waitMs);
        const onWake = () => {
          cleanup();
          resolve();
        };
        const cleanup = () => {
          clearTimeout(timer);
          boundBg.events.off('exit', onWake);
          if (leafCond.kind === 'output_match') {
            boundBg.events.off('output', onWake);
          }
        };
        boundBg.events.once('exit', onWake);
        if (leafCond.kind === 'output_match') {
          boundBg.events.once('output', onWake);
        }
      });
    } else {
      await new Promise((r) => setTimeout(r, Math.min(pollIntervalMs, rem)));
    }
  }

  return { status: 'timeout', durationMs: Date.now() - startMs };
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

async function probeSingleCondition(
  context: AwaitContext,
  cond: LeafAwaitCondition,
  baselineFileRev?: string,
): Promise<{
  state: 'satisfied' | 'pending' | 'process_exited_early';
  detail?: string;
  httpStatus?: number;
  matchedLine?: string;
  fileRev?: string;
  processExit?: AwaitSyscallResult['processExit'];
}> {
  if (cond.kind === 'process_exit') {
    const bg = context.backgroundProcs.get(cond.opId);
    if (bg && bg.status === 'exited') {
      return { state: 'satisfied', processExit: bgExitSummary(bg) };
    }
    return { state: 'pending' };
  }

  if (cond.kind === 'output_match') {
    const bg = context.backgroundProcs.get(cond.opId);
    if (!bg) throw new Error(`await output_match: unknown background operation "${cond.opId}"`);
    const regex = new RegExp(cond.pattern, 'm');
    const stream = cond.stream ?? 'any';
    const haystack =
      stream === 'stdout'
        ? bg.stdoutTail
        : stream === 'stderr'
          ? bg.stderrTail
          : `${bg.stdoutTail}\n${bg.stderrTail}`;
    const match = regex.exec(haystack);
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
    const open = await probeTcpPort(host, cond.port, 250);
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
    const probe = await probeHttpUrl(cond.url, 500);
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
