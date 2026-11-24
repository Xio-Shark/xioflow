import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { isPathContained } from '../capability/path-utils.js';
import type { ProcessSupervisor } from '../supervisor/supervisor.js';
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

interface VfsContext {
  workspaceRoot: string;
  forksDir: string;
  systemRunId: string;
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
      action: 'write' | 'delete';
      afterBytes?: Buffer;
    }
  >();

  try {
    for (const mut of mutations) {
      const { absPath, relPath } = session.resolveWorkspacePath(mut.path);
      const prevPlan = planned.get(relPath);
      const existedOnDisk = fs.existsSync(absPath) && fs.lstatSync(absPath).isFile();
      const currentBytes =
        prevPlan !== undefined
          ? prevPlan.action === 'write'
            ? prevPlan.afterBytes
            : undefined
          : existedOnDisk
            ? fs.readFileSync(absPath)
            : undefined;
      const beforeRecord = prevPlan
        ? {
            existedBefore: prevPlan.existedBefore,
            beforeBytes: prevPlan.beforeBytes,
            beforeMode: prevPlan.beforeMode,
          }
        : {
            existedBefore: existedOnDisk,
            beforeBytes: existedOnDisk ? currentBytes : undefined,
            beforeMode: existedOnDisk ? fs.lstatSync(absPath).mode : undefined,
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

  // Optional git-shadow snapshot before applying mutations when gateCmd is present (also catches side-effect files created by gateCmd!)
  let gateSnapshotId: string | undefined;
  if (req.gateCmd && (await isGitWorkspace(context.workspaceRoot))) {
    const snapOpId = `${txId}:pre-gate-snap`;
    const snapRes = await context.supervisor.captureSnapshot({
      runId: context.systemRunId,
      opId: snapOpId,
      roots: [context.workspaceRoot],
    });
    if (snapRes.status === 'succeeded' && snapRes.snapshot) {
      gateSnapshotId = snapRes.snapshot.id;
    }
  }

  const restoreUndo = async () => {
    if (gateSnapshotId) {
      try {
        await context.supervisor.rollback({
          runId: context.systemRunId,
          opId: `${txId}:gate-rollback`,
          snapshotId: gateSnapshotId,
        });
        await context.supervisor.pruneSnapshots([gateSnapshotId], { runId: context.systemRunId });
        gateSnapshotId = undefined;
        return;
      } catch {
        // Fallback to exact per-file undo below
      }
    }
    for (const item of planned.values()) {
      if (!item.existedBefore) {
        fs.rmSync(item.absPath, { force: true });
      } else if (item.beforeBytes !== undefined) {
        fs.mkdirSync(path.dirname(item.absPath), { recursive: true });
        fs.writeFileSync(item.absPath, item.beforeBytes, {
          ...(item.beforeMode !== undefined ? { mode: item.beforeMode } : {}),
        });
      }
    }
  };

  try {
    for (const item of planned.values()) {
      if (item.action === 'delete') {
        fs.rmSync(item.absPath, { force: true });
      } else if (item.afterBytes !== undefined) {
        fs.mkdirSync(path.dirname(item.absPath), { recursive: true });
        const tmpPath = `${item.absPath}.xio-tmp-${process.pid}-${Date.now()}`;
        fs.writeFileSync(tmpPath, item.afterBytes, {
          ...(item.beforeMode !== undefined ? { mode: item.beforeMode } : {}),
        });
        fs.renameSync(tmpPath, item.absPath);
      }
    }

    let gateSummary: VfsTxSyscallResult['gateResult'];
    if (req.gateCmd) {
      const gateExec = await context.exec({
        sessionId: session.sessionId,
        opId: `${txId}:gate`,
        cmd: req.gateCmd,
        timeoutMs: req.gateTimeoutMs ?? 60_000,
      });
      gateSummary = {
        exitCode: gateExec.exitCode,
        stdout: gateExec.stdout,
        stderr: gateExec.stderr,
        ...(gateExec.stdoutBlob ? { stdoutBlob: gateExec.stdoutBlob } : {}),
        ...(gateExec.stderrBlob ? { stderrBlob: gateExec.stderrBlob } : {}),
      };
      if (gateExec.status !== 'succeeded' || gateExec.exitCode !== 0) {
        await restoreUndo();
        return {
          txId,
          status: 'rolled_back',
          changedFiles: [],
          revisions: {},
          gateResult: gateSummary,
          errorMessage: `Gate command failed with exitCode=${gateExec.exitCode}`,
          durationMs: Date.now() - startMs,
          staleReads: session.checkStaleReads(),
        };
      }
    }

    if (gateSnapshotId) {
      await context.supervisor.pruneSnapshots([gateSnapshotId], { runId: context.systemRunId }).catch(() => {});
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
    await restoreUndo();
    return {
      txId,
      status: 'rolled_back',
      changedFiles: [],
      revisions: {},
      errorMessage: err?.message || String(err),
      durationMs: Date.now() - startMs,
      staleReads: session.checkStaleReads(),
    };
  }
}

export async function runIsolatedShadowTx(
  context: VfsContext,
  txId: string,
  session: SessionView,
  req: VfsTxSyscallRequest,
  startMs: number,
): Promise<VfsTxSyscallResult> {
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

  const forkPath = path.join(context.forksDir, txId);
  const tx = await context.withWorkspaceLock(() =>
    context.supervisor.beginWorkspaceTransaction({
      txId,
      runId: context.systemRunId,
      root: context.workspaceRoot,
      forkPath,
    }),
  );

  let branchSummary: VfsTxSyscallResult['branchResult'];
  let gateSummary: VfsTxSyscallResult['gateResult'];

  try {
    // Apply structured mutations inside forkRoot
    for (const mut of req.mutations ?? []) {
      const targetAbs = path.resolve(tx.forkRoot, mut.path);
      if (!isPathContained(tx.forkRoot, targetAbs)) {
        throw new Error(`Mutation path "${mut.path}" escapes isolated fork root`);
      }
      if (mut.kind === 'delete') {
        fs.rmSync(targetAbs, { force: true });
      } else if (mut.kind === 'write') {
        fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
        fs.writeFileSync(targetAbs, mut.content, 'utf8');
      } else if (mut.kind === 'patch') {
        if (!fs.existsSync(targetAbs)) {
          throw new Error(`Cannot patch missing file "${mut.path}" in isolated branch`);
        }
        const patched = applyTextEdits(mut.path, fs.readFileSync(targetAbs, 'utf8'), mut);
        fs.writeFileSync(targetAbs, patched, 'utf8');
      }
    }

    if (req.branchCmd) {
      const branchExec = await context.exec({
        sessionId: session.sessionId,
        opId: `${txId}:branch-cmd`,
        cmd: req.branchCmd,
        cwd: tx.forkRoot,
        timeoutMs: req.gateTimeoutMs ?? 60_000,
      });
      branchSummary = {
        exitCode: branchExec.exitCode,
        stdout: branchExec.stdout,
        stderr: branchExec.stderr,
        ...(branchExec.stdoutBlob ? { stdoutBlob: branchExec.stdoutBlob } : {}),
        ...(branchExec.stderrBlob ? { stderrBlob: branchExec.stderrBlob } : {}),
      };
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
        timeoutMs: req.gateTimeoutMs ?? 60_000,
      });
      gateSummary = {
        exitCode: gateExec.exitCode,
        stdout: gateExec.stdout,
        stderr: gateExec.stderr,
        ...(gateExec.stdoutBlob ? { stdoutBlob: gateExec.stdoutBlob } : {}),
        ...(gateExec.stderrBlob ? { stderrBlob: gateExec.stderrBlob } : {}),
      };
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
      return {
        txId,
        status: 'conflict',
        changedFiles: [],
        revisions: {},
        conflicts: commitRes.conflicts,
        ...(branchSummary ? { branchResult: branchSummary } : {}),
        ...(gateSummary ? { gateResult: gateSummary } : {}),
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
      durationMs: Date.now() - startMs,
      staleReads: session.checkStaleReads(),
    };
  } catch (err: any) {
    await context.supervisor.abortWorkspaceTransaction(txId, 'exception').catch(() => {});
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
