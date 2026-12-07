import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { readArtifact } from '../artifacts.js';
import type { ExecutionDomain } from '../domain.js';
import type { PlatformDriver } from '../driver/types.js';
import type {
  ExecSyscallRequest,
  ExecSyscallResult,
  VfsTxSyscallRequest,
  VfsTxSyscallResult,
} from '../kernel/syscalls.js';
import { domainCoordination } from '../supervisor/domain-coordination.js';
import type { ProcessSupervisor } from '../supervisor/supervisor.js';
import { probeReadTracking } from './read-tracking.js';

export type CasReadTrackingMode = 'vfs' | 'atime' | 'unobserved';

export interface CasWritebackContext {
  workspaceRoot: string;
  forksDir: string;
  domain: ExecutionDomain;
  driver: PlatformDriver;
  supervisor: ProcessSupervisor;
  ensureActiveRunId: () => string;
  isForkActive: (txId: string, dirName?: string) => boolean;
  trackActiveFork: (txId: string, dirName?: string) => void;
  untrackActiveFork: (txId: string, dirName?: string) => void;
  exec: (request: ExecSyscallRequest) => Promise<ExecSyscallResult>;
  withWorkspaceLock: <T>(fn: () => Promise<T>) => Promise<T>;
}

export function extractVfsEvidenceSets(
  execRes: ExecSyscallResult,
  forkRoot: string,
): { observed: boolean; readSet: string[] | null; pathDependencies: string[] | null } {
  const ev = execRes.readEvidence;
  if (!ev || ev.tracking !== 'vfs' || !ev.ref) {
    return { observed: false, readSet: null, pathDependencies: null };
  }
  try {
    const parsed = JSON.parse(zlib.gunzipSync(readArtifact(ev.ref)).toString('utf8')) as {
      roots?: Array<{
        root: string;
        reads: Record<string, string> | null;
        pathDependencies?: Record<string, string>;
      }>;
    };
    const realFork = fs.realpathSync(forkRoot);
    const matching = parsed.roots?.find((r) => {
      try {
        return fs.realpathSync(r.root) === realFork;
      } catch {
        return r.root === realFork;
      }
    });
    if (!matching || matching.reads === null || matching.pathDependencies === undefined) {
      return { observed: false, readSet: null, pathDependencies: null };
    }
    return {
      observed: true,
      readSet: Object.keys(matching.reads).sort(),
      pathDependencies: Object.keys(matching.pathDependencies).sort(),
    };
  } catch {
    return { observed: false, readSet: null, pathDependencies: null };
  }
}

export function selectReadMode(
  driver: PlatformDriver,
  forkRoot: string,
  preference: VfsTxSyscallRequest['readTracking'],
  hasService: boolean,
): CasReadTrackingMode {
  const pref = preference ?? 'auto';
  if (pref === 'off') return 'unobserved';
  const canVfs = Boolean(driver.capabilities.vfsTracing) && !hasService;
  if (pref === 'vfs') return canVfs ? 'vfs' : 'unobserved';
  if (pref === 'auto' && canVfs) return 'vfs';
  return probeReadTracking(forkRoot) === 'atime' ? 'atime' : 'unobserved';
}

export function unionReadSets(
  left: { readSet: string[] | null; pathDependencies: string[] | null },
  right: { readSet: string[] | null; pathDependencies: string[] | null },
): { readSet: string[] | null; pathDependencies: string[] | null } {
  if (
    left.readSet === null ||
    right.readSet === null ||
    left.pathDependencies === null ||
    right.pathDependencies === null
  ) {
    return { readSet: null, pathDependencies: null };
  }
  return {
    readSet: [...new Set([...left.readSet, ...right.readSet])].sort(),
    pathDependencies: [...new Set([...left.pathDependencies, ...right.pathDependencies])].sort(),
  };
}

export function summarizeExec(res: ExecSyscallResult) {
  return {
    exitCode: res.exitCode,
    stdout: res.stdout,
    stderr: res.stderr,
    ...(res.stdoutBlob ? { stdoutBlob: res.stdoutBlob } : {}),
    ...(res.stderrBlob ? { stderrBlob: res.stderrBlob } : {}),
  };
}

export async function runGateWithOptionalService(
  context: Pick<CasWritebackContext, 'exec'>,
  options: {
    sessionId: string;
    opPrefix: string;
    forkRoot: string;
    serviceCmd?: string;
    gateCmd: string;
    timeoutMs: number;
    confinement?: VfsTxSyscallRequest['confinement'];
    trackReadsVfs: boolean;
  },
): Promise<{
  gateExec: ExecSyscallResult;
  serviceResult?: VfsTxSyscallResult['serviceResult'];
  indeterminateOpId?: string;
  indeterminateReason?: string;
}> {
  let svcOpId: string | undefined;
  let serviceResult: VfsTxSyscallResult['serviceResult'];
  let gateExec!: ExecSyscallResult;

  try {
    if (options.serviceCmd) {
      svcOpId = `${options.opPrefix}:svc`;
      const svcStart = await context.exec({
        sessionId: options.sessionId,
        opId: svcOpId,
        cmd: options.serviceCmd,
        cwd: options.forkRoot,
        background: true,
        requiredResources: [`workspace:service:${options.forkRoot}`],
        timeoutMs: options.timeoutMs,
        ...(options.confinement ? { confinement: options.confinement } : {}),
      });
      if (svcStart.status === 'indeterminate') {
        serviceResult = {
          opId: svcOpId,
          status: svcStart.status,
          stopResult: svcStart.stopResult,
          stderr: svcStart.stderr,
        };
        return {
          gateExec: svcStart,
          serviceResult,
          indeterminateOpId: svcOpId,
          indeterminateReason: svcStart.reason ?? svcStart.stderr,
        };
      }
    }

    gateExec = await context.exec({
      sessionId: options.sessionId,
      opId: `${options.opPrefix}:gate`,
      cmd: options.gateCmd,
      cwd: options.forkRoot,
      requiredResources: [`workspace:write:${options.forkRoot}`],
      timeoutMs: options.timeoutMs,
      ...(options.confinement ? { confinement: options.confinement } : {}),
      ...(options.trackReadsVfs ? { trackReads: { roots: [options.forkRoot], mode: 'vfs' } } : {}),
    });
  } finally {
    if (svcOpId) {
      try {
        const stopRes = await context.exec({
          sessionId: options.sessionId,
          stopOpId: svcOpId,
          graceMs: 1500,
        });
        serviceResult = {
          opId: svcOpId,
          status: stopRes.status,
          stopResult: stopRes.stopResult,
          stderr: stopRes.stderr || undefined,
        };
      } catch (err: any) {
        serviceResult = {
          opId: svcOpId,
          status: 'indeterminate',
          stderr: err?.message || String(err),
        };
      }
    }
  }

  // Explicit stop confirmation is an ABI requirement (spec/kernel-abi-v1.md):
  // an unconfirmed service or gate stop MUST block publication as indeterminate.
  if (
    serviceResult &&
    (serviceResult.status === 'indeterminate' ||
      (serviceResult.stopResult && serviceResult.stopResult.stopped !== 'confirmed_stopped'))
  ) {
    return {
      gateExec,
      serviceResult,
      indeterminateOpId: serviceResult.opId,
      indeterminateReason:
        serviceResult.stopResult?.errorDetails ||
        serviceResult.stderr ||
        `Companion service "${serviceResult.opId}" could not be confirmed stopped`,
    };
  }

  if (gateExec.status === 'indeterminate') {
    return {
      gateExec,
      serviceResult,
      indeterminateOpId: gateExec.opId,
      indeterminateReason: gateExec.reason ?? gateExec.stderr,
    };
  }

  return { gateExec, serviceResult };
}

export function releaseMaterializeLease(domain: ExecutionDomain, forkPath: string): void {
  const coordinator = domainCoordination(domain);
  const candidates = new Set<string>([`workspace:write:${path.resolve(forkPath)}`]);
  try {
    candidates.add(`workspace:write:${fs.realpathSync(forkPath)}`);
  } catch {}
  for (const res of candidates) {
    const owner = domain.getResourceOwner(res);
    const createdOwner = coordinator.materializedWorkspaces.get(res);
    coordinator.materializedWorkspaces.delete(res);
    if (owner && owner === createdOwner) {
      domain.internalReleaseResources(owner, [res]);
    }
  }
}
