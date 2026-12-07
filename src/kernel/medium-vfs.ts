import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { artifactStem } from '../artifacts.js';
import { isPathContained } from '../capability/path-utils.js';
import type { ExecutionDomain } from '../domain.js';
import type { PlatformDriver } from '../driver/types.js';
import type { ProcessSupervisor } from '../supervisor/supervisor.js';
import type { RollbackOperationResult } from '../types.js';
import {
  applyStructuredMutationsToRoot,
  assertNoSymlinkedParent,
  readFileNoFollowBytes,
  safeLstat,
  writeFileAtomicallyNoFollow,
} from '../workspace/cas-fs.js';
import { runCasWritebackTx } from '../workspace/cas-writeback.js';
import { applyTextEdits } from './medium-helpers.js';
import type { SessionView } from './session-view.js';
import type {
  ExecSyscallRequest,
  ExecSyscallResult,
  VfsMutation,
  VfsTxSyscallRequest,
  VfsTxSyscallResult,
} from './syscalls.js';

const execFileAsync = promisify(execFile);

export interface VfsContext {
  workspaceRoot: string;
  forksDir: string;
  domain: ExecutionDomain;
  driver: PlatformDriver;
  ensureActiveRunId: () => string;
  isForkActive: (txId: string, dirName?: string) => boolean;
  trackActiveFork: (txId: string, dirName?: string) => void;
  untrackActiveFork: (txId: string, dirName?: string) => void;
  supervisor: ProcessSupervisor;
  exec: (request: ExecSyscallRequest) => Promise<ExecSyscallResult>;
  withWorkspaceLock: <T>(fn: () => Promise<T>) => Promise<T>;
}

export async function runDirectCasTx(
  context: VfsContext,
  txId: string,
  session: SessionView,
  req: VfsTxSyscallRequest,
  mutations: VfsMutation[],
  startMs: number,
): Promise<VfsTxSyscallResult> {
  // Direct CAS + atomic gate rollback mode
  const conflicts: NonNullable<VfsTxSyscallResult['conflicts']> = [];
  for (const mut of mutations) {
    const failure = session.validateMutationTarget(mut.path, mut.expectedRev);
    if (failure) conflicts.push(failure);
  }
  if (conflicts.length > 0) {
    return {
      txId,
      status: 'conflict',
      changedFiles: [],
      revisions: {},
      conflicts,
      durationMs: Date.now() - startMs,
      staleReads: session.checkStaleReads(),
    };
  }

  // Plan all mutations in memory before touching disk so partial errors never dirty the workspace
  const planned = new Map<
    string,
    {
      relPath: string;
      absPath: string;
      existedBefore: boolean;
      beforeBytes?: Buffer;
      beforeMode?: number;
      beforeSymlinkTarget?: string;
      action: 'write' | 'delete';
      afterBytes?: Buffer;
    }
  >();

  try {
    for (const mut of mutations) {
      // Ensure outside-workspace symlink escapes (including dangling symlinks) are rejected first.
      session.resolveWorkspacePath(mut.path);
      // Resolve lexically inside workspaceRoot so intra-workspace symlinks are NEVER silently followed!
      const absPath = path.isAbsolute(mut.path)
        ? path.resolve(mut.path)
        : path.resolve(context.workspaceRoot, mut.path);
      const relFromRoot = path.relative(context.workspaceRoot, absPath);
      if (
        !relFromRoot ||
        relFromRoot === '..' ||
        relFromRoot.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relFromRoot)
      ) {
        throw new Error(`Path "${mut.path}" escapes workspace root "${context.workspaceRoot}"`);
      }
      const relPath = relFromRoot.split(path.sep).join('/');
      assertNoSymlinkedParent(context.workspaceRoot, absPath);
      const prevPlan = planned.get(relPath);
      const existingStat = safeLstat(absPath);
      if (existingStat?.isDirectory()) {
        throw new Error(`Cannot ${mut.kind} directory "${relPath}"`);
      }
      if (existingStat?.isSymbolicLink() && mut.kind !== 'delete') {
        throw new Error(`Refusing to ${mut.kind} through symbolic link "${relPath}"`);
      }
      const existedAsFile = Boolean(existingStat?.isFile());
      const existedAsSymlink = Boolean(existingStat?.isSymbolicLink());
      const readOnDisk =
        prevPlan === undefined && existedAsFile
          ? readFileNoFollowBytes(absPath, relPath, 'workspace root')
          : undefined;
      const currentBytes =
        prevPlan !== undefined
          ? prevPlan.action === 'write'
            ? prevPlan.afterBytes
            : undefined
          : readOnDisk?.bytes;
      const beforeRecord = prevPlan
        ? {
            existedBefore: prevPlan.existedBefore,
            beforeBytes: prevPlan.beforeBytes,
            beforeMode: prevPlan.beforeMode,
            beforeSymlinkTarget: prevPlan.beforeSymlinkTarget,
          }
        : existedAsSymlink
          ? {
              existedBefore: true,
              beforeSymlinkTarget: fs.readlinkSync(absPath),
            }
          : {
              existedBefore: existedAsFile,
              beforeBytes: readOnDisk?.bytes,
              beforeMode: readOnDisk?.mode,
            };

      if (mut.kind === 'delete') {
        planned.set(relPath, {
          relPath,
          absPath,
          ...beforeRecord,
          action: 'delete',
        });
      } else if (mut.kind === 'write') {
        planned.set(relPath, {
          relPath,
          absPath,
          ...beforeRecord,
          action: 'write',
          afterBytes: Buffer.from(mut.content, 'utf8'),
        });
      } else if (mut.kind === 'patch') {
        if (currentBytes === undefined) {
          throw new Error(`Cannot patch missing file "${relPath}"`);
        }
        const patched = applyTextEdits(relPath, currentBytes.toString('utf8'), mut);
        planned.set(relPath, {
          relPath,
          absPath,
          ...beforeRecord,
          action: 'write',
          afterBytes: Buffer.from(patched, 'utf8'),
        });
      }
    }
  } catch (planErr: any) {
    return {
      txId,
      status: 'rolled_back',
      changedFiles: [],
      revisions: {},
      errorMessage: planErr?.message || String(planErr),
      durationMs: Date.now() - startMs,
      staleReads: session.checkStaleReads(),
    };
  }

  // Optional git-shadow snapshot before applying mutations when gateCmd is present
  let gateSnapshotId: string | undefined;
  if (req.gateCmd && (await isGitWorkspace(context.workspaceRoot))) {
    const snapOpId = `${txId}:pre-gate-snap`;
    const snapRes = await context.supervisor.captureSnapshot({
      runId: context.ensureActiveRunId(),
      opId: snapOpId,
      roots: [context.workspaceRoot],
    });
    if (snapRes.status === 'succeeded' && snapRes.snapshot) {
      gateSnapshotId = snapRes.snapshot.id;
    }
  }

  // Coordinate direct workspace writes with ProcessSupervisor / WorkspaceTransactions via domain lease.
  const leaseOwner = `${txId}:direct`;
  const writeResource = `workspace:write:${context.workspaceRoot}`;
  context.domain.assertOperationIdAvailable(leaseOwner);
  await context.domain.allocateResourcesWithWait(leaseOwner, [writeResource], 10_000);
  let leaseHeld = true;
  const releaseLease = () => {
    if (!leaseHeld) return;
    leaseHeld = false;
    context.domain.internalReleaseResources(leaseOwner, [writeResource]);
  };

  const restoreUndo = async (): Promise<RollbackOperationResult['coverage'] | undefined> => {
    if (gateSnapshotId) {
      // Release direct lease briefly so supervisor.rollback can acquire its audited write lease.
      releaseLease();
      try {
        const rb = await context.supervisor.rollback({
          runId: context.ensureActiveRunId(),
          opId: `${txId}:gate-rollback`,
          snapshotId: gateSnapshotId,
        });
        await context.supervisor.pruneSnapshots([gateSnapshotId], { runId: context.ensureActiveRunId() });
        gateSnapshotId = undefined;
        if (rb.status === 'restored') {
          return rb.coverage;
        }
      } catch {
        // Fallback to exact per-file undo below
      }
    }
    for (const item of planned.values()) {
      assertNoSymlinkedParent(context.workspaceRoot, item.absPath);
      if (!item.existedBefore) {
        const cur = safeLstat(item.absPath);
        if (cur && !cur.isDirectory()) {
          fs.unlinkSync(item.absPath);
        }
      } else if (item.beforeSymlinkTarget !== undefined) {
        fs.mkdirSync(path.dirname(item.absPath), { recursive: true });
        assertNoSymlinkedParent(context.workspaceRoot, item.absPath);
        const undoTmp = `${item.absPath}.xio-undo-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
        try {
          fs.symlinkSync(item.beforeSymlinkTarget, undoTmp);
          fs.renameSync(undoTmp, item.absPath);
        } catch (undoErr) {
          fs.rmSync(undoTmp, { force: true });
          throw undoErr;
        }
      } else if (item.beforeBytes !== undefined) {
        fs.mkdirSync(path.dirname(item.absPath), { recursive: true });
        assertNoSymlinkedParent(context.workspaceRoot, item.absPath);
        writeFileAtomicallyNoFollow(item.absPath, item.beforeBytes, item.beforeMode);
      }
    }
    return undefined;
  };

  try {
    for (const item of planned.values()) {
      assertNoSymlinkedParent(context.workspaceRoot, item.absPath);
      if (item.action === 'delete') {
        const cur = safeLstat(item.absPath);
        if (cur) {
          if (cur.isDirectory()) {
            throw new Error(`Cannot delete directory "${item.relPath}"`);
          }
          fs.unlinkSync(item.absPath);
        }
      } else if (item.afterBytes !== undefined) {
        fs.mkdirSync(path.dirname(item.absPath), { recursive: true });
        assertNoSymlinkedParent(context.workspaceRoot, item.absPath);
        writeFileAtomicallyNoFollow(item.absPath, item.afterBytes, item.beforeMode ?? 0o644);
      }
    }

    let gateSummary: VfsTxSyscallResult['gateResult'];
    if (req.gateCmd) {
      // Hand off the exclusive workspace write lease to the durable gate operation so that if
      // the gate enters `indeterminate`, SQLite retains `workspace:write:<workspaceRoot>` until adjudicated!
      releaseLease();
      const gateExec = await context.exec({
        sessionId: session.sessionId,
        opId: `${txId}:gate`,
        cmd: req.gateCmd,
        requiredResources: [writeResource],
        timeoutMs: req.gateTimeoutMs ?? 60_000,
        ...(req.confinement ? { confinement: req.confinement } : {}),
      });
      gateSummary = {
        exitCode: gateExec.exitCode,
        stdout: gateExec.stdout,
        stderr: gateExec.stderr,
        ...(gateExec.stdoutBlob ? { stdoutBlob: gateExec.stdoutBlob } : {}),
        ...(gateExec.stderrBlob ? { stderrBlob: gateExec.stderrBlob } : {}),
      };
      if (gateExec.status === 'indeterminate') {
        // An unconfirmed gate stop leaves potential residual writers alive and retains the durable
        // workspace write lease until adjudicated; never pretend clean rollback.
        return {
          txId,
          status: 'indeterminate',
          changedFiles: [],
          revisions: {},
          gateResult: gateSummary,
          indeterminateOpId: gateExec.opId,
          errorMessage: gateExec.reason ?? gateExec.stderr ?? 'Gate command ended in indeterminate state',
          durationMs: Date.now() - startMs,
          staleReads: session.checkStaleReads(),
        };
      }
      if (gateExec.status !== 'succeeded' || gateExec.exitCode !== 0) {
        const rollbackCoverage = await restoreUndo();
        return {
          txId,
          status: 'rolled_back',
          changedFiles: [],
          revisions: {},
          gateResult: gateSummary,
          ...(rollbackCoverage ? { rollbackCoverage } : {}),
          errorMessage: `Gate command failed with exitCode=${gateExec.exitCode}`,
          durationMs: Date.now() - startMs,
          staleReads: session.checkStaleReads(),
        };
      }
    }

    if (gateSnapshotId) {
      await context.supervisor
        .pruneSnapshots([gateSnapshotId], { runId: context.ensureActiveRunId() })
        .catch(() => {});
    }

    const changedFiles: string[] = [];
    const revisions: Record<string, string> = {};
    for (const item of planned.values()) {
      changedFiles.push(item.relPath);
      const rec = session.recordWrite(item.relPath);
      revisions[item.relPath] = rec.rev;
    }

    return {
      txId,
      status: 'committed',
      changedFiles: changedFiles.sort(),
      revisions,
      ...(gateSummary ? { gateResult: gateSummary } : {}),
      durationMs: Date.now() - startMs,
      staleReads: session.checkStaleReads(),
    };
  } catch (err: any) {
    const rollbackCoverage = await restoreUndo().catch(() => undefined);
    return {
      txId,
      status: 'rolled_back',
      changedFiles: [],
      revisions: {},
      ...(rollbackCoverage ? { rollbackCoverage } : {}),
      errorMessage: err?.message || String(err),
      durationMs: Date.now() - startMs,
      staleReads: session.checkStaleReads(),
    };
  } finally {
    releaseLease();
  }
}

export async function runIsolatedShadowTx(
  context: VfsContext,
  txId: string,
  session: SessionView,
  req: VfsTxSyscallRequest,
  startMs: number,
): Promise<VfsTxSyscallResult> {
  if (req.mergeStrategy !== 'strict') {
    return runCasWritebackTx(context, txId, session, req, startMs);
  }
  if (req.serviceCmd) {
    return {
      txId,
      status: 'rolled_back',
      changedFiles: [],
      revisions: {},
      errorMessage: 'serviceCmd is only supported with mergeStrategy="cas" (default)',
      durationMs: Date.now() - startMs,
      staleReads: session.checkStaleReads(),
    };
  }

  if (!(await isGitWorkspace(context.workspaceRoot))) {
    return {
      txId,
      status: 'rolled_back',
      changedFiles: [],
      revisions: {},
      errorMessage: 'Isolated shadow transactions require a Git repository workspace',
      durationMs: Date.now() - startMs,
      staleReads: session.checkStaleReads(),
    };
  }

  // Validate causal preconditions on explicit mutations first
  const conflicts: NonNullable<VfsTxSyscallResult['conflicts']> = [];
  for (const mut of req.mutations ?? []) {
    const failure = session.validateMutationTarget(mut.path, mut.expectedRev);
    if (failure) conflicts.push(failure);
  }
  if (conflicts.length > 0) {
    return {
      txId,
      status: 'conflict',
      changedFiles: [],
      revisions: {},
      conflicts,
      durationMs: Date.now() - startMs,
      staleReads: session.checkStaleReads(),
    };
  }

  const safeTxDirName = artifactStem(txId);
  const forkPath = path.join(context.forksDir, safeTxDirName);
  if (!isPathContained(context.forksDir, path.resolve(forkPath))) {
    throw new Error(`Resolved fork path for "${txId}" escapes forks directory`);
  }
  context.trackActiveFork(txId, safeTxDirName);
  let txBegun = false;
  let txBaseSnapshotId: string | undefined;
  let preserveIndeterminateFork = false;
  let preserveCommitBarrier = false;
  let branchSummary: VfsTxSyscallResult['branchResult'];
  let gateSummary: VfsTxSyscallResult['gateResult'];

  try {
    const tx = await context.withWorkspaceLock(() =>
      context.supervisor.beginWorkspaceTransaction({
        txId,
        runId: context.ensureActiveRunId(),
        root: context.workspaceRoot,
        forkPath,
      }),
    );
    txBegun = true;
    txBaseSnapshotId = tx.baseSnapshotId;

    // Apply symlink-safe structured mutations inside forkRoot
    applyStructuredMutationsToRoot(tx.forkRoot, req.mutations ?? [], 'isolated fork root');

    const forkConfinement = req.confinement
      ? typeof req.confinement === 'object'
        ? req.confinement
        : { writableRoots: [tx.forkRoot, '/tmp'] }
      : undefined;

    if (req.branchCmd) {
      const branchExec = await context.exec({
        sessionId: session.sessionId,
        opId: `${txId}:branch-cmd`,
        cmd: req.branchCmd,
        cwd: tx.forkRoot,
        requiredResources: [`workspace:write:${tx.forkRoot}`],
        timeoutMs: req.gateTimeoutMs ?? 60_000,
        ...(forkConfinement ? { confinement: forkConfinement } : {}),
      });
      branchSummary = {
        exitCode: branchExec.exitCode,
        stdout: branchExec.stdout,
        stderr: branchExec.stderr,
        ...(branchExec.stdoutBlob ? { stdoutBlob: branchExec.stdoutBlob } : {}),
        ...(branchExec.stderrBlob ? { stderrBlob: branchExec.stderrBlob } : {}),
      };
      if (branchExec.status === 'indeterminate') {
        // Close TX_BEGUN (never committable) while preserving the fork directory on disk
        // and the exclusive `workspace:write:<forkRoot>` lease held by `branchExec` until adjudicated.
        preserveIndeterminateFork = true;
        await context
          .withWorkspaceLock(() =>
            context.supervisor.abortWorkspaceTransaction(txId, 'branch_cmd_indeterminate', { preserveFork: true }),
          )
          .catch(() => {});
        return {
          txId,
          status: 'indeterminate',
          changedFiles: [],
          revisions: {},
          branchResult: branchSummary,
          indeterminateOpId: branchExec.opId,
          errorMessage: branchExec.reason ?? branchExec.stderr,
          durationMs: Date.now() - startMs,
          staleReads: session.checkStaleReads(),
        };
      }
      if (branchExec.status !== 'succeeded' || branchExec.exitCode !== 0) {
        await context.supervisor.abortWorkspaceTransaction(txId, 'branch_cmd_failed');
        return {
          txId,
          status: 'rolled_back',
          changedFiles: [],
          revisions: {},
          branchResult: branchSummary,
          errorMessage: `Branch command failed with exitCode=${branchExec.exitCode}`,
          durationMs: Date.now() - startMs,
          staleReads: session.checkStaleReads(),
        };
      }
    }

    if (req.gateCmd) {
      const gateExec = await context.exec({
        sessionId: session.sessionId,
        opId: `${txId}:branch-gate`,
        cmd: req.gateCmd,
        cwd: tx.forkRoot,
        requiredResources: [`workspace:write:${tx.forkRoot}`],
        timeoutMs: req.gateTimeoutMs ?? 60_000,
        ...(forkConfinement ? { confinement: forkConfinement } : {}),
      });
      gateSummary = {
        exitCode: gateExec.exitCode,
        stdout: gateExec.stdout,
        stderr: gateExec.stderr,
        ...(gateExec.stdoutBlob ? { stdoutBlob: gateExec.stdoutBlob } : {}),
        ...(gateExec.stderrBlob ? { stderrBlob: gateExec.stderrBlob } : {}),
      };
      if (gateExec.status === 'indeterminate') {
        // Close TX_BEGUN (never committable) while preserving the fork directory on disk
        // and the exclusive `workspace:write:<forkRoot>` lease held by `gateExec` until adjudicated.
        preserveIndeterminateFork = true;
        await context
          .withWorkspaceLock(() =>
            context.supervisor.abortWorkspaceTransaction(txId, 'gate_cmd_indeterminate', { preserveFork: true }),
          )
          .catch(() => {});
        return {
          txId,
          status: 'indeterminate',
          changedFiles: [],
          revisions: {},
          ...(branchSummary ? { branchResult: branchSummary } : {}),
          gateResult: gateSummary,
          indeterminateOpId: gateExec.opId,
          errorMessage: gateExec.reason ?? gateExec.stderr,
          durationMs: Date.now() - startMs,
          staleReads: session.checkStaleReads(),
        };
      }
      if (gateExec.status !== 'succeeded' || gateExec.exitCode !== 0) {
        await context.supervisor.abortWorkspaceTransaction(txId, 'gate_cmd_failed');
        return {
          txId,
          status: 'rolled_back',
          changedFiles: [],
          revisions: {},
          ...(branchSummary ? { branchResult: branchSummary } : {}),
          gateResult: gateSummary,
          errorMessage: `Gate command failed in isolated branch with exitCode=${gateExec.exitCode}`,
          durationMs: Date.now() - startMs,
          staleReads: session.checkStaleReads(),
        };
      }
    }

    const effects = await context.supervisor.inspectWorkspaceTransaction(txId);
    const changedFiles = effects.writeSet.map((w) => w.path).sort();

    if (req.commit === false) {
      await context.withWorkspaceLock(() => context.supervisor.abortWorkspaceTransaction(txId, 'dry_run'));
      return {
        txId,
        status: 'dry_run',
        changedFiles,
        revisions: {},
        ...(branchSummary ? { branchResult: branchSummary } : {}),
        ...(gateSummary ? { gateResult: gateSummary } : {}),
        durationMs: Date.now() - startMs,
        staleReads: session.checkStaleReads(),
      };
    }

    const commitRes = await context.withWorkspaceLock(() => context.supervisor.commitWorkspaceTransaction(txId));
    if (commitRes.status === 'conflict') {
      // Clean up conflicted fork so worktrees and in-memory open transactions never leak!
      await context.withWorkspaceLock(() => context.supervisor.abortWorkspaceTransaction(txId, 'conflict')).catch(() => {});
      return {
        txId,
        status: 'conflict',
        changedFiles: [],
        revisions: {},
        conflicts: commitRes.conflicts,
        ...(branchSummary ? { branchResult: branchSummary } : {}),
        ...(gateSummary ? { gateResult: gateSummary } : {}),
        readTrackingMode: commitRes.readTracking,
        durationMs: Date.now() - startMs,
        staleReads: session.checkStaleReads(),
      };
    }

    const revisions: Record<string, string> = {};
    for (const w of commitRes.writeSet) {
      const rec = session.recordWrite(w.path);
      revisions[w.path] = rec.rev;
    }

    return {
      txId,
      status: 'committed',
      changedFiles: commitRes.writeSet.map((w) => w.path).sort(),
      revisions,
      ...(branchSummary ? { branchResult: branchSummary } : {}),
      ...(gateSummary ? { gateResult: gateSummary } : {}),
      readTrackingMode: commitRes.readTracking,
      durationMs: Date.now() - startMs,
      staleReads: session.checkStaleReads(),
    };
  } catch (err: any) {
    if (txBegun && !preserveIndeterminateFork) {
      const txEvents = context.domain.getStore().getTransactionEvents(context.domain.domainId, txId);
      const hasUnfinishedCommit =
        txEvents.some((e) => e.type === 'TX_COMMITTING') &&
        !txEvents.some((e) => e.type === 'TX_COMMITTED' || e.type === 'TX_ABORTED');
      if (hasUnfinishedCommit) {
        preserveCommitBarrier = true;
        return {
          txId,
          status: 'indeterminate',
          changedFiles: [],
          revisions: {},
          ...(branchSummary ? { branchResult: branchSummary } : {}),
          ...(gateSummary ? { gateResult: gateSummary } : {}),
          indeterminateOpId: `${txId}:apply`,
          errorMessage: `Workspace commit "${txId}" interrupted after TX_COMMITTING (isolation barrier and redo source retained): ${err?.message || String(err)}`,
          durationMs: Date.now() - startMs,
          staleReads: session.checkStaleReads(),
        };
      }
      await context.supervisor.abortWorkspaceTransaction(txId, 'exception').catch(() => {});
    }
    return {
      txId,
      status: 'rolled_back',
      changedFiles: [],
      revisions: {},
      ...(branchSummary ? { branchResult: branchSummary } : {}),
      ...(gateSummary ? { gateResult: gateSummary } : {}),
      errorMessage: err?.message || String(err),
      durationMs: Date.now() - startMs,
      staleReads: session.checkStaleReads(),
    };
  } finally {
    if (txBaseSnapshotId && !preserveCommitBarrier) {
      await context.supervisor
        .pruneSnapshots([txBaseSnapshotId], { runId: context.ensureActiveRunId() })
        .catch(() => {});
    }
    context.untrackActiveFork(txId, safeTxDirName);
  }
}

async function isGitWorkspace(workspaceRoot: string): Promise<boolean> {
  try {
    await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: workspaceRoot,
      timeout: 3000,
    });
    return true;
  } catch {
    return false;
  }
}
