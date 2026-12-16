import crypto from 'node:crypto';
import type { EventEmitter } from 'node:events';
import type fs from 'node:fs';
import path from 'node:path';
import type { StringDecoder } from 'node:string_decoder';
import type { OwnedArtifact } from '../artifacts.js';
import { isPathContained } from '../capability/path-utils.js';
import type { ManagedProcessHandle, StopProcessResult, StructuredCommand } from '../driver/types.js';
import { trimStartToValidUtf8, trimToValidUtf8 } from '../supervisor/drainer.js';
import type {
  IndeterminateResult,
  ProcessOperationResult,
  ResourceBudget,
  TerminationReason,
} from '../types.js';
import type { MediumBlobStore } from './medium-blob.js';
import type { AwaitCondition, AwaitSyscallResult, ExecSyscallRequest, ExecSyscallResult } from './syscalls.js';

export const DEFAULT_INLINE_MAX_BYTES = 16 * 1024;
export const SUPERVISOR_CAPTURE_BYTES = 64 * 1024;
export const MAX_RETAINED_EXITED_BG = 64;
export const MAX_BG_HEAD_BYTES = 8 * 1024;
export const MAX_NODE_TIMER_MS = 2_147_483_647;
export const BG_PIPE_DRAIN_MS = 250;
export const BG_NATURAL_SETTLE_WAIT_MS = 500;
export const BG_NATURAL_SETTLE_GRACE_MS = 1500;

/**
 * Byte-exact, UTF-8-boundary-safe Head (75%) + Tail (25%) bounded output buffer
 * matching the supervisor stream drainer contract (Contract #3 / P0-10).
 */
export class HeadTailOutputBuffer {
  private readonly maxBytes: number;
  private readonly headMaxBytes: number;
  private readonly tailMaxBytes: number;
  private headChunks: Buffer[] = [];
  private headBytes = 0;
  private bytesSeen = 0;
  private truncated = false;
  private tailRing: Buffer | null;
  private tailHead = 0;
  private tailCount = 0;
  private frozenText?: string;

  constructor(maxBytes: number = SUPERVISOR_CAPTURE_BYTES) {
    this.maxBytes = Math.max(0, Math.floor(maxBytes));
    const overhead = this.maxBytes >= 80 ? Math.min(64, Math.floor(this.maxBytes / 4)) : 0;
    const effectiveMax = this.maxBytes - overhead;
    this.headMaxBytes = overhead > 0 ? Math.floor(effectiveMax * 0.75) : this.maxBytes;
    this.tailMaxBytes = overhead > 0 ? Math.max(0, effectiveMax - this.headMaxBytes) : 0;
    this.tailRing = this.tailMaxBytes > 0 ? Buffer.alloc(this.tailMaxBytes) : null;
  }

  public append(buf: Buffer): void {
    if (this.frozenText !== undefined || buf.length === 0) return;
    this.bytesSeen += buf.length;

    if (!this.truncated) {
      if (this.bytesSeen <= this.maxBytes) {
        this.headChunks.push(Buffer.from(buf));
        this.headBytes += buf.length;
      } else {
        this.truncated = true;
        // Compact stored prefix down to headMaxBytes without copying all of a potentially large `buf`.
        if (this.headMaxBytes <= 0) {
          this.headChunks = [];
          this.headBytes = 0;
        } else if (this.headBytes >= this.headMaxBytes) {
          const prefix = Buffer.concat(this.headChunks).subarray(0, this.headMaxBytes);
          this.headChunks = [Buffer.from(prefix)];
          this.headBytes = this.headChunks[0]!.length;
        } else {
          const needed = this.headMaxBytes - this.headBytes;
          const tailSlice = buf.subarray(0, Math.min(buf.length, needed));
          this.headChunks = [Buffer.concat([...this.headChunks, tailSlice])];
          this.headBytes = this.headChunks[0]!.length;
        }
      }
    }

    if (this.tailRing !== null && this.tailMaxBytes > 0) {
      if (buf.length >= this.tailMaxBytes) {
        buf.copy(this.tailRing, 0, buf.length - this.tailMaxBytes);
        this.tailHead = 0;
        this.tailCount = this.tailMaxBytes;
      } else {
        for (let i = 0; i < buf.length; i += 1) {
          this.tailRing[this.tailHead] = buf[i]!;
          this.tailHead = (this.tailHead + 1) % this.tailMaxBytes;
        }
        this.tailCount = Math.min(this.tailMaxBytes, this.tailCount + buf.length);
      }
    }
  }

  public get isTruncated(): boolean {
    return this.truncated;
  }

  public get totalBytes(): number {
    return this.bytesSeen;
  }

  public buildText(): string {
    if (this.frozenText !== undefined) return this.frozenText;
    if (!this.truncated) {
      return this.headChunks.length === 0 ? '' : Buffer.concat(this.headChunks).toString('utf8');
    }
    const rawHead = trimToValidUtf8(this.headChunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(this.headChunks));
    let cleanTail: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    if (this.tailRing !== null && this.tailCount > 0) {
      const rawTail = Buffer.alloc(this.tailCount);
      if (this.tailCount < this.tailMaxBytes) {
        this.tailRing.copy(rawTail, 0, 0, this.tailCount);
      } else {
        const part1 = this.tailRing.subarray(this.tailHead, this.tailMaxBytes);
        const part2 = this.tailRing.subarray(0, this.tailHead);
        part1.copy(rawTail, 0);
        part2.copy(rawTail, part1.length);
      }
      cleanTail = trimStartToValidUtf8(rawTail);
    }
    const truncatedBytes = Math.max(0, this.bytesSeen - rawHead.length - cleanTail.length);
    const marker = `\n[... truncated ${truncatedBytes} bytes ...]\n`;
    return rawHead.toString('utf8') + marker + cleanTail.toString('utf8');
  }

  /** Freeze the formatted Head+Tail string and release raw chunk & ring buffers. */
  public freezeAndRelease(): string {
    if (this.frozenText === undefined) {
      this.frozenText = this.buildText();
      this.headChunks = [];
      this.tailRing = null;
      this.headBytes = 0;
      this.tailCount = 0;
      this.tailHead = 0;
    }
    return this.frozenText;
  }
}

export interface BackgroundBudgetSampler {
  stop: () => void;
  settle: () => Promise<void>;
  peaks: () => { peakMemoryBytes?: number; peakCpuTimeMs?: number };
  error: () => string | undefined;
}

export interface BackgroundManagedProcess {
  opId: string;
  runId: string;
  sessionId: string;
  inputFingerprint: string;
  commandLabel: string;
  requiredResources: string[];
  resourceBudget?: ResourceBudget;
  confinementDriverName?: string;
  inlineMaxBytes: number;
  handle: ManagedProcessHandle;
  startedAt: string;
  startedAtMs: number;
  completedAt?: string;
  status: 'running' | 'exited';
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdoutPath: string;
  stderrPath: string;
  stdoutArtifact?: OwnedArtifact;
  stderrArtifact?: OwnedArtifact;
  stdoutStream: fs.WriteStream | null;
  stderrStream: fs.WriteStream | null;
  stdoutHasher: crypto.Hash;
  stderrHasher: crypto.Hash;
  stdoutWrittenBytes: number;
  stderrWrittenBytes: number;
  stdoutPendingWrites: number;
  stderrPendingWrites: number;
  stdoutDecoder: StringDecoder;
  stderrDecoder: StringDecoder;
  stdoutBuffer: HeadTailOutputBuffer;
  stderrBuffer: HeadTailOutputBuffer;
  streamsSealed: boolean;
  stdoutSpillError?: string;
  stderrSpillError?: string;
  stdoutBytes: number;
  stderrBytes: number;
  stdoutHead: string;
  stderrHead: string;
  stdoutTail: string;
  stderrTail: string;
  stdoutBlobRef?: string;
  stderrBlobRef?: string;
  stopRequested: boolean;
  terminationReason?: TerminationReason;
  peakMemoryBytes?: number;
  cpuTimeMs?: number;
  resourceSamplingError?: string;
  budgetSampler?: BackgroundBudgetSampler;
  stopResult?: StopProcessResult;
  treeSettlement?: 'empty' | 'reaped' | 'unverified';
  unreapedPids?: number[];
  indeterminate?: IndeterminateResult;
  finalResult?: ProcessOperationResult | IndeterminateResult;
  settlePromise?: Promise<void>;
  events: EventEmitter;
}

export interface InFlightBackgroundSpawn {
  inputFingerprint: string;
  runId: string;
  promise: Promise<BackgroundManagedProcess>;
}

export interface ExecContext {
  forksDir: string;
  ensureActiveRunId: () => string;
  blobs: MediumBlobStore;
  backgroundProcs: Map<string, BackgroundManagedProcess>;
  inFlightBackgroundSpawns: Map<string, InFlightBackgroundSpawn>;
  maxExitedBackgroundProcs?: number;
  nextId: () => string;
  isClosed: () => boolean;
  onOperationCompleted?: () => void;
}

/** Trim a lone UTF-16 low surrogate left at index 0 after slicing from the tail of a JS string. */
export function sliceTailUtf16Safe(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  const sliced = text.slice(-maxChars);
  if (sliced.length > 0) {
    const code = sliced.charCodeAt(0);
    if (code >= 0xdc00 && code <= 0xdfff) {
      return sliced.slice(1);
    }
  }
  return sliced;
}

export function assertValidDelay(name: string, value: number | undefined): void {
  if (value === undefined) return;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_NODE_TIMER_MS) {
    throw new RangeError(`${name} must be a finite number between 0 and ${MAX_NODE_TIMER_MS}`);
  }
}

export function validateResourceBudget(budget: ResourceBudget | undefined): void {
  if (budget === undefined) return;
  if (typeof budget !== 'object' || budget === null || Array.isArray(budget)) {
    throw new TypeError('resourceBudget must be an object');
  }
  if (budget.enforcement !== 'observe' && budget.enforcement !== 'soft' && budget.enforcement !== 'hard') {
    throw new TypeError(`resourceBudget.enforcement must be 'observe', 'soft', or 'hard'`);
  }
  for (const field of ['maxMemoryBytes', 'maxCpuTimeMs', 'maxPids', 'maxOutputBytes'] as const) {
    const val = budget[field];
    if (val === undefined) continue;
    if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
      throw new RangeError(`resourceBudget.${field} must be a finite non-negative number`);
    }
  }
}

export function computeBackgroundFingerprint(
  command: StructuredCommand,
  requiredResources: readonly string[],
  confinement: ExecSyscallRequest['confinement'],
  mutationRoots: readonly string[] | undefined,
  trackReads: ExecSyscallRequest['trackReads'],
  resourceBudget: ResourceBudget | undefined,
): string {
  const stdinHash =
    command.stdin !== undefined && command.stdin !== null
      ? crypto.createHash('sha256').update(command.stdin).digest('hex')
      : null;
  const envSorted = command.envWhiteList
    ? Object.keys(command.envWhiteList)
        .sort()
        .map((k) => [k, command.envWhiteList![k]])
    : null;
  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        mode: 'background',
        execPath: command.execPath,
        args: command.args ?? [],
        cwd: command.cwd ?? '',
        inheritEnv: command.inheritEnv ?? false,
        envWhiteList: envSorted,
        stdinHash,
        requiredResources: [...requiredResources].sort(),
        confinement: confinement ?? null,
        mutationRoots: mutationRoots ? [...mutationRoots].sort() : null,
        trackReads: Boolean(trackReads),
        resourceBudget: resourceBudget ?? null,
      }),
    )
    .digest('hex');
}

export function isBudgetTerminationReason(reason: TerminationReason | undefined): boolean {
  return (
    reason === 'memory_exceeded' ||
    reason === 'cpu_exceeded' ||
    reason === 'pids_exceeded' ||
    reason === 'output_exceeded' ||
    reason === 'observation_failed'
  );
}

function formatSettledBackgroundStreams(
  bg: BackgroundManagedProcess,
  blobs: MediumBlobStore,
): {
  stdout: string;
  stderr: string;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
  stdoutBlob?: ExecSyscallResult['stdoutBlob'];
  stderrBlob?: ExecSyscallResult['stderrBlob'];
} {
  if (bg.indeterminate) {
    return {
      stdout: bg.stdoutBuffer.buildText(),
      stderr: bg.indeterminate.reason,
    };
  }
  if (bg.status === 'exited' && bg.finalResult?.kind === 'process') {
    const res = bg.finalResult;
    const outNeedsSpill = Boolean(res.stdoutTruncated || Buffer.byteLength(res.stdout, 'utf8') > bg.inlineMaxBytes);
    const errNeedsSpill = Boolean(res.stderrTruncated || Buffer.byteLength(res.stderr, 'utf8') > bg.inlineMaxBytes);
    const outFormatted = outNeedsSpill
      ? blobs.formatStreamOutput(res.stdout, res.stdoutRef, res.stdoutHash, bg.inlineMaxBytes)
      : { text: res.stdout, truncated: false as const };
    const errFormatted = errNeedsSpill
      ? blobs.formatStreamOutput(res.stderr, res.stderrRef, res.stderrHash, bg.inlineMaxBytes)
      : { text: res.stderr, truncated: false as const };
    return {
      stdout: outFormatted.text,
      stderr: errFormatted.text,
      ...(outFormatted.truncated ? { stdoutTruncated: true, stdoutBlob: outFormatted.blob } : {}),
      ...(errFormatted.truncated ? { stderrTruncated: true, stderrBlob: errFormatted.blob } : {}),
    };
  }
  return {
    stdout: bg.stdoutTail,
    stderr: bg.stderrTail,
  };
}

export function buildBackgroundExecReply(
  bg: BackgroundManagedProcess,
  blobs: MediumBlobStore,
  startMs: number,
  waitOutcome: AwaitSyscallResult | undefined,
  staleReads: ExecSyscallResult['staleReads'],
  replayed: boolean,
): ExecSyscallResult {
  const currentStatus: ExecSyscallResult['status'] =
    bg.status === 'exited'
      ? bg.indeterminate
        ? 'indeterminate'
        : isBudgetTerminationReason(bg.terminationReason)
          ? 'failed'
          : bg.stopRequested
            ? 'stopped'
            : bg.exitCode === 0 && !bg.signal
              ? 'succeeded'
              : 'failed'
      : 'running';

  const streams = formatSettledBackgroundStreams(bg, blobs);

  return {
    opId: bg.opId,
    status: currentStatus,
    exitCode: bg.exitCode,
    signal: bg.signal,
    pid: bg.handle.identity.pid,
    pgid: bg.handle.identity.pgid,
    stdout: streams.stdout,
    stderr: streams.stderr,
    ...(streams.stdoutTruncated ? { stdoutTruncated: true, stdoutBlob: streams.stdoutBlob } : {}),
    ...(streams.stderrTruncated ? { stderrTruncated: true, stderrBlob: streams.stderrBlob } : {}),
    ...(bg.confinementDriverName ? { confined: true, confinementDriver: bg.confinementDriverName } : {}),
    ...(bg.stdoutSpillError ? { stdoutSpillError: bg.stdoutSpillError } : {}),
    ...(bg.stderrSpillError ? { stderrSpillError: bg.stderrSpillError } : {}),
    ...(bg.peakMemoryBytes !== undefined ? { peakMemoryBytes: bg.peakMemoryBytes } : {}),
    ...(bg.cpuTimeMs !== undefined ? { cpuTimeMs: bg.cpuTimeMs } : {}),
    ...(bg.resourceSamplingError ? { resourceSamplingError: bg.resourceSamplingError } : {}),
    ...(bg.terminationReason ? { terminationReason: bg.terminationReason } : {}),
    ...(bg.treeSettlement ? { treeSettlement: bg.treeSettlement } : {}),
    ...(bg.unreapedPids?.length ? { unreapedPids: bg.unreapedPids } : {}),
    ...(bg.indeterminate
      ? {
          reason: bg.indeterminate.reason,
          recoveryGuidance: bg.indeterminate.recoveryGuidance,
        }
      : {}),
    ...(bg.stopResult ? { stopResult: bg.stopResult } : {}),
    durationMs: Date.now() - startMs,
    ...(replayed ? { replayed: true } : {}),
    waitOutcome,
    staleReads,
  };
}

export function buildBackgroundStopReply(
  bg: BackgroundManagedProcess,
  blobs: MediumBlobStore,
  startMs: number,
  staleReads: ExecSyscallResult['staleReads'],
  replayed: boolean,
): ExecSyscallResult {
  const isIndeterminate =
    Boolean(bg.indeterminate) || (bg.stopResult !== undefined && bg.stopResult.stopped !== 'confirmed_stopped');
  const streams = formatSettledBackgroundStreams(bg, blobs);
  return {
    opId: bg.opId,
    status: isIndeterminate ? 'indeterminate' : 'stopped',
    exitCode: bg.exitCode,
    signal: bg.signal,
    pid: bg.handle.identity.pid,
    pgid: bg.handle.identity.pgid,
    stdout: streams.stdout,
    stderr: streams.stderr,
    ...(streams.stdoutTruncated ? { stdoutTruncated: true, stdoutBlob: streams.stdoutBlob } : {}),
    ...(streams.stderrTruncated ? { stderrTruncated: true, stderrBlob: streams.stderrBlob } : {}),
    ...(bg.stdoutSpillError ? { stdoutSpillError: bg.stdoutSpillError } : {}),
    ...(bg.stderrSpillError ? { stderrSpillError: bg.stderrSpillError } : {}),
    ...(bg.peakMemoryBytes !== undefined ? { peakMemoryBytes: bg.peakMemoryBytes } : {}),
    ...(bg.cpuTimeMs !== undefined ? { cpuTimeMs: bg.cpuTimeMs } : {}),
    ...(bg.resourceSamplingError ? { resourceSamplingError: bg.resourceSamplingError } : {}),
    ...(bg.terminationReason ? { terminationReason: bg.terminationReason } : {}),
    ...(bg.treeSettlement ? { treeSettlement: bg.treeSettlement } : {}),
    ...(bg.unreapedPids?.length ? { unreapedPids: bg.unreapedPids } : {}),
    ...(bg.indeterminate
      ? {
          reason: bg.indeterminate.reason,
          recoveryGuidance: bg.indeterminate.recoveryGuidance,
        }
      : {}),
    durationMs: Date.now() - startMs,
    ...(replayed ? { replayed: true } : {}),
    ...(bg.stopResult ? { stopResult: bg.stopResult } : {}),
    staleReads,
  };
}

export function resolveExecCwd(workspaceRoot: string, forksDir: string, cwd?: string): string {
  if (!cwd) return workspaceRoot;
  const resolved = path.isAbsolute(cwd) ? path.resolve(cwd) : path.resolve(workspaceRoot, cwd);
  if (!isPathContained(workspaceRoot, resolved) && !isPathContained(forksDir, resolved)) {
    throw new Error(`Execution cwd "${cwd}" escapes workspace "${workspaceRoot}"`);
  }
  return resolved;
}

export function buildStructuredCommand(req: ExecSyscallRequest, resolvedCwd: string): { command: StructuredCommand; label: string } {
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

export function bindAwaitOpId(cond: AwaitCondition, opId: string): AwaitCondition {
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
  if (cond.kind === 'timer') return cond;
  return { ...cond, opId: cond.opId || opId };
}

export function evictExitedBackgroundProcs(
  backgroundProcs: Map<string, BackgroundManagedProcess>,
  maxRetained: number = MAX_RETAINED_EXITED_BG,
): void {
  const cap = Math.max(0, Math.floor(maxRetained));
  const exited: Array<[string, BackgroundManagedProcess]> = [];
  for (const entry of backgroundProcs.entries()) {
    // Prefer retaining unadjudicated indeterminate handles in memory when possible; SQLite also persists them.
    if (entry[1].status === 'exited' && !entry[1].indeterminate) exited.push(entry);
  }
  if (exited.length <= cap) return;
  exited.sort(
    (a, b) => Date.parse(a[1].completedAt ?? a[1].startedAt) - Date.parse(b[1].completedAt ?? b[1].startedAt),
  );
  const excess = exited.length - cap;
  for (let i = 0; i < excess; i += 1) {
    backgroundProcs.delete(exited[i]![0]);
  }
}
