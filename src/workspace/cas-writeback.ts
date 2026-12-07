import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { artifactStem } from '../artifacts.js';
import { isPathContained } from '../capability/path-utils.js';
import type { SessionView } from '../kernel/session-view.js';
import type { VfsTxSyscallRequest, VfsTxSyscallResult } from '../kernel/syscalls.js';
import { GitShadowSnapshotDriver } from '../snapshot/git-shadow.js';
import type { SnapshotRef } from '../types.js';
import {
  extractVfsEvidenceSets,
  releaseMaterializeLease,
  runGateWithOptionalService,
  selectReadMode,
  summarizeExec,
  unionReadSets,
  type CasReadTrackingMode,
  type CasWritebackContext,
} from './cas-evidence.js';
import {
  applyStructuredMutationsToRoot,
  applyWritesToRoot,
  collectForkWriteItems,
  orderWriteItems,
  type CasWriteItem,
} from './cas-fs.js';
import {
  checkStagedDirtyConflict,
  intersectsCausalDependencies,
  resolveThreeWayMerge,
  type TreeDiffEntry,
} from './cas-merge.js';
import { buildWorkspaceIncrementalIndex } from './incremental-index.js';
import { collectReadTracking, normalizeAccessTimes } from './read-tracking.js';

export type { CasReadTrackingMode, CasWritebackContext } from './cas-evidence.js';
export type { CasWriteItem } from './cas-fs.js';
export { intersectsCausalDependencies } from './cas-merge.js';

const DEFAULT_MAX_CAS_ATTEMPTS = 4;
const MAX_CAS_ATTEMPTS_CAP = 10;

/**
 * Kernel Space implementation of `workspace_commit_cas` (`spec/kernel-abi-v1.md`).
 *
 * 1. Captures immutable baseline `B0` via `GitShadowSnapshotDriver` and materializes an isolated fork.
 * 2. Applies symlink-safe mutations, `branchCmd`, optional companion `serviceCmd`, and `gateCmd` under full
 *    `ProcessSupervisor` supervision with explicit stop confirmation.
 * 3. Acquires exclusive commit lock (`withWorkspaceLock` + domain `workspace:write:` lease), reads `B_now`,
 *    traps conflicting staged changes, performs 3-way merge of `B0` + fork writes + `B_now`, and checks
 *    causal overlap against dual VFS/`atime` read sets & symlink `pathDependencies` (fail-closed if unobserved).
 * 4. Releases commit lock for isolated retesting on `B_now` when required, reacquires lock to verify
 *    delta disjointness (bounded CAS retries), writes durable `TX_COMMITTING` -> `TX_COMMITTED`, and applies
 *    the exact revalidated candidate.
 */
export async function runCasWritebackTx(
  context: CasWritebackContext,
  txId: string,
  session: SessionView,
  req: VfsTxSyscallRequest,
  startMs: number,
): Promise<VfsTxSyscallResult> {
  const snapshotDriver = context.supervisor.getSnapshotDriver();
  if (!(snapshotDriver instanceof GitShadowSnapshotDriver)) {
    return {
      txId,
      status: 'rolled_back',
      changedFiles: [],
      revisions: {},
      errorMessage: `Isolated CAS writeback requires git-shadow snapshot driver (got ${snapshotDriver.name})`,
      durationMs: Date.now() - startMs,
      staleReads: session.checkStaleReads(),
    };
  }

  let repoRoot: string;
  try {
    ({ repoRoot } = await snapshotDriver.assertGitRepo(context.workspaceRoot));
  } catch {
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

  // Validate causal preconditions on explicit mutations before creating a fork.
  const preConflicts: NonNullable<VfsTxSyscallResult['conflicts']> = [];
  for (const mut of req.mutations ?? []) {
    const failure = session.validateMutationTarget(mut.path, mut.expectedRev);
    if (failure) preConflicts.push(failure);
  }
  if (preConflicts.length > 0) {
    return {
      txId,
      status: 'conflict',
      changedFiles: [],
      revisions: {},
      conflicts: preConflicts,
      durationMs: Date.now() - startMs,
      staleReads: session.checkStaleReads(),
    };
  }

  const prefix = path.relative(repoRoot, context.workspaceRoot).split(path.sep).join('/');
  const maxCasAttempts = Math.max(1, Math.min(MAX_CAS_ATTEMPTS_CAP, req.maxCasAttempts ?? DEFAULT_MAX_CAS_ATTEMPTS));
  const safeTxDirName = artifactStem(txId);
  if (
    context.isForkActive(txId, safeTxDirName) ||
    context.domain.getStore().getTransactionEvents(context.domain.domainId, txId).length > 0
  ) {
    return {
      txId,
      status: 'rolled_back',
      changedFiles: [],
      revisions: {},
      errorMessage: `Workspace transaction "${txId}" already exists`,
      durationMs: Date.now() - startMs,
      staleReads: session.checkStaleReads(),
    };
  }
  const forkPath = path.join(context.forksDir, safeTxDirName);
  if (!isPathContained(context.forksDir, path.resolve(forkPath))) {
    throw new Error(`Resolved fork path for "${txId}" escapes forks directory`);
  }
  const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xio-cas-merge-'));
  const snapshotsToPrune: string[] = [];
  const tempForksToRemove: string[] = [];
  const protectedIndeterminateForks = new Set<string>();
  let forkMaterialized = false;
  let txBegunRecorded = false;
  let txTerminalRecorded = false;
  let preserveCommitBarrier = false;
  let redoDirToClean: string | undefined;

  const recordTxEvent = (type: string, payload: Record<string, unknown>) => {
    context.domain.getStore().recordJournalEvent({
      domainId: context.domain.domainId,
      runId: context.ensureActiveRunId(),
      type,
      payload,
      timestamp: new Date().toISOString(),
    });
  };

  let branchSummary: VfsTxSyscallResult['branchResult'];
  let gateSummary: VfsTxSyscallResult['gateResult'];
  let serviceSummary: VfsTxSyscallResult['serviceResult'];
  let readTrackingMode: CasReadTrackingMode = 'unobserved';
  let casAttempts = 0;
  let retests = 0;

  context.trackActiveFork(txId, safeTxDirName);
  try {
    // Phase 1: Capture B0 & materialize isolated fork under workspace lock
    let baseSnapshot!: SnapshotRef;
    let forkRoot!: string;
    await context.withWorkspaceLock(async () => {
      const snapRes = await context.supervisor.captureSnapshot({
        runId: context.ensureActiveRunId(),
        opId: `${txId}:base`,
        roots: [context.workspaceRoot],
      });
      if (snapRes.status !== 'succeeded' || !snapRes.snapshot) {
        throw new Error(`Failed to capture baseline snapshot for "${txId}": ${snapRes.errorMessage ?? snapRes.status}`);
      }
      baseSnapshot = snapRes.snapshot;
      snapshotsToPrune.push(baseSnapshot.id);
      await context.supervisor.materialize(baseSnapshot.id, forkPath);
      releaseMaterializeLease(context.domain, forkPath);
      forkMaterialized = true;
      forkRoot = path.join(fs.realpathSync(forkPath), path.relative(repoRoot, context.workspaceRoot));
    });

    readTrackingMode = selectReadMode(context.driver, forkRoot, req.readTracking, Boolean(req.serviceCmd));
    let initialLinkDeps: string[] = [];
    if (readTrackingMode === 'atime') {
      initialLinkDeps = normalizeAccessTimes(forkRoot);
    }

    recordTxEvent('TX_BEGUN', {
      txId,
      root: context.workspaceRoot,
      forkPath,
      forkRoot,
      baseSnapshotId: baseSnapshot.id,
      readTracking: readTrackingMode,
      pathDependencies: readTrackingMode === 'atime' ? initialLinkDeps : null,
    });
    txBegunRecorded = true;

    // Phase 2: Apply symlink-safe mutations, branchCmd, optional serviceCmd, and gateCmd in forkRoot
    const forkConfinement = req.confinement
      ? typeof req.confinement === 'object'
        ? req.confinement
        : { writableRoots: [forkRoot, '/tmp'] }
      : undefined;

    applyStructuredMutationsToRoot(forkRoot, req.mutations ?? [], 'isolated fork root');

    let vfsAccum: { readSet: string[] | null; pathDependencies: string[] | null } = {
      readSet: [],
      pathDependencies: [],
    };
    const trackReadsVfs = readTrackingMode === 'vfs';

    if (req.branchCmd) {
      const branchExec = await context.exec({
        sessionId: session.sessionId,
        opId: `${txId}:branch-cmd`,
        cmd: req.branchCmd,
        cwd: forkRoot,
        requiredResources: [`workspace:write:${forkRoot}`],
        timeoutMs: req.gateTimeoutMs ?? 60_000,
        ...(forkConfinement ? { confinement: forkConfinement } : {}),
        ...(trackReadsVfs ? { trackReads: { roots: [forkRoot], mode: 'vfs' } } : {}),
      });
      branchSummary = summarizeExec(branchExec);
      if (branchExec.status === 'indeterminate') {
        protectedIndeterminateForks.add(forkPath);
        return {
          txId,
          status: 'indeterminate',
          changedFiles: [],
          revisions: {},
          branchResult: branchSummary,
          indeterminateOpId: branchExec.opId,
          readTrackingMode,
          errorMessage: branchExec.reason ?? branchExec.stderr,
          durationMs: Date.now() - startMs,
          staleReads: session.checkStaleReads(),
        };
      }
      if (branchExec.status !== 'succeeded' || branchExec.exitCode !== 0) {
        return {
          txId,
          status: 'rolled_back',
          changedFiles: [],
          revisions: {},
          branchResult: branchSummary,
          readTrackingMode,
          errorMessage: `Branch command failed with exitCode=${branchExec.exitCode}`,
          durationMs: Date.now() - startMs,
          staleReads: session.checkStaleReads(),
        };
      }
      if (trackReadsVfs) {
        const extracted = extractVfsEvidenceSets(branchExec, forkRoot);
        if (!extracted.observed) {
          readTrackingMode = 'unobserved';
          vfsAccum = { readSet: null, pathDependencies: null };
        } else {
          vfsAccum = unionReadSets(vfsAccum, extracted);
        }
      }
    }

    if (req.gateCmd) {
      const gateRun = await runGateWithOptionalService(context, {
        sessionId: session.sessionId,
        opPrefix: `${txId}:initial`,
        forkRoot,
        serviceCmd: req.serviceCmd,
        gateCmd: req.gateCmd,
        timeoutMs: req.gateTimeoutMs ?? 60_000,
        confinement: forkConfinement,
        trackReadsVfs: readTrackingMode === 'vfs',
      });
      gateSummary = summarizeExec(gateRun.gateExec);
      serviceSummary = gateRun.serviceResult;

      if (gateRun.indeterminateOpId) {
        protectedIndeterminateForks.add(forkPath);
        return {
          txId,
          status: 'indeterminate',
          changedFiles: [],
          revisions: {},
          ...(branchSummary ? { branchResult: branchSummary } : {}),
          ...(serviceSummary ? { serviceResult: serviceSummary } : {}),
          gateResult: gateSummary,
          indeterminateOpId: gateRun.indeterminateOpId,
          readTrackingMode,
          errorMessage: gateRun.indeterminateReason ?? 'Gate or companion service stop could not be confirmed',
          durationMs: Date.now() - startMs,
          staleReads: session.checkStaleReads(),
        };
      }

      if (gateRun.gateExec.status !== 'succeeded' || gateRun.gateExec.exitCode !== 0) {
        return {
          txId,
          status: 'rolled_back',
          changedFiles: [],
          revisions: {},
          ...(branchSummary ? { branchResult: branchSummary } : {}),
          ...(serviceSummary ? { serviceResult: serviceSummary } : {}),
          gateResult: gateSummary,
          readTrackingMode,
          errorMessage: `Gate command failed in isolated branch with exitCode=${gateRun.gateExec.exitCode}`,
          durationMs: Date.now() - startMs,
          staleReads: session.checkStaleReads(),
        };
      }

      if (readTrackingMode === 'vfs') {
        const extracted = extractVfsEvidenceSets(gateRun.gateExec, forkRoot);
        if (!extracted.observed) {
          readTrackingMode = 'unobserved';
          vfsAccum = { readSet: null, pathDependencies: null };
        } else {
          vfsAccum = unionReadSets(vfsAccum, extracted);
        }
      }
    }

    // Collect readSet BEFORE any git diff touches forkRoot!
    let effectiveReadSet: string[] | null = null;
    let effectivePathDeps: string[] | null = null;
    if (readTrackingMode === 'vfs') {
      effectiveReadSet = vfsAccum.readSet;
      effectivePathDeps =
        !req.branchCmd && !req.gateCmd
          ? collectReadTracking(forkRoot).pathDependencies
          : vfsAccum.pathDependencies;
    } else if (readTrackingMode === 'atime') {
      const tracked = collectReadTracking(forkRoot);
      effectiveReadSet = tracked.readSet;
      effectivePathDeps = [...new Set([...initialLinkDeps, ...tracked.pathDependencies])].sort();
    } else {
      effectiveReadSet = null;
      effectivePathDeps = null;
    }

    const selfWrites = await collectForkWriteItems(snapshotDriver, baseSnapshot, forkRoot);
    const changedFilesPreview = selfWrites.map((w) => w.path).sort();

    if (req.commit === false) {
      return {
        txId,
        status: 'dry_run',
        changedFiles: changedFilesPreview,
        revisions: {},
        ...(branchSummary ? { branchResult: branchSummary } : {}),
        ...(serviceSummary ? { serviceResult: serviceSummary } : {}),
        ...(gateSummary ? { gateResult: gateSummary } : {}),
        readTrackingMode,
        durationMs: Date.now() - startMs,
        staleReads: session.checkStaleReads(),
      };
    }

    // Phase 3 & 4: Bounded CAS writeback loop
    let verifiedTree = baseSnapshot.treeFingerprint;

    while (casAttempts < maxCasAttempts) {
      casAttempts += 1;

      type LockStepResult =
        | { action: 'committed'; committedPaths: string[] }
        | { action: 'conflict'; conflicts: NonNullable<VfsTxSyscallResult['conflicts']>; errorMessage: string }
        | { action: 'exhausted' }
        | { action: 'retest'; bNowSnapshot: SnapshotRef; candidateWrites: CasWriteItem[] };

      const lockStep: LockStepResult = await context.withWorkspaceLock(async () => {
        const bNowTree = await snapshotDriver.fingerprint([context.workspaceRoot], { against: baseSnapshot });
        const allPeerChanges: TreeDiffEntry[] =
          bNowTree === baseSnapshot.treeFingerprint
            ? []
            : (await snapshotDriver.diffTrees(repoRoot, baseSnapshot.treeFingerprint, bNowTree, [prefix || '.'])).map(
                (c) => ({ status: c.status, path: prefix ? path.posix.relative(prefix, c.path) : c.path }),
              );

        let candidateWrites: CasWriteItem[] = selfWrites;
        let usedThreeWayMerge = false;
        if (allPeerChanges.length > 0 && selfWrites.length > 0) {
          const merged = await resolveThreeWayMerge(
            repoRoot,
            prefix,
            baseSnapshot.treeFingerprint,
            bNowTree,
            selfWrites,
            allPeerChanges,
            scratchRoot,
          );
          if (merged.conflicts.length > 0) {
            return {
              action: 'conflict',
              conflicts: merged.conflicts,
              errorMessage: `3-way merge conflict on ${merged.conflicts.map((c) => c.path).join(', ')}`,
            };
          }
          candidateWrites = merged.mergedWrites;
          usedThreeWayMerge = allPeerChanges.some((p) => selfWrites.some((w) => w.path === p.path));
        }

        const stagedDirty = await checkStagedDirtyConflict(
          repoRoot,
          prefix,
          candidateWrites,
          effectiveReadSet,
          effectivePathDeps,
        );
        if (stagedDirty.conflict) {
          return {
            action: 'conflict',
            conflicts: stagedDirty.dirtyPaths.map((p) => ({ path: p, kind: 'dirty_workspace' as const })),
            errorMessage: `Staged workspace changes conflict with writeback on ${stagedDirty.dirtyPaths.join(', ')}`,
          };
        }

        const deltaChanges: TreeDiffEntry[] =
          bNowTree === verifiedTree
            ? []
            : (await snapshotDriver.diffTrees(repoRoot, verifiedTree, bNowTree, [prefix || '.'])).map((c) => ({
                status: c.status,
                path: prefix ? path.posix.relative(prefix, c.path) : c.path,
              }));

        const overlap = intersectsCausalDependencies(deltaChanges, selfWrites, effectiveReadSet, effectivePathDeps);
        if (overlap.hit) {
          if (!req.gateCmd) {
            const conflictKind = usedThreeWayMerge ? 'write_write' : 'read_write';
            return {
              action: 'conflict',
              conflicts: overlap.touchedPaths.map((p) => ({ path: p, kind: conflictKind })),
              errorMessage:
                overlap.reason === 'unobserved_reads'
                  ? 'Workspace changed while read tracking was unobserved and no gateCmd is available to re-verify'
                  : `Workspace changed on causally dependent paths (${overlap.touchedPaths.join(', ')}) and no gateCmd is available to re-verify`,
            };
          }
          if (casAttempts >= maxCasAttempts) {
            return { action: 'exhausted' };
          }
          const bNowSnapRes = await context.supervisor.captureSnapshot({
            runId: context.ensureActiveRunId(),
            opId: `${txId}:cas-${casAttempts}`,
            roots: [context.workspaceRoot],
          });
          if (bNowSnapRes.status !== 'succeeded' || !bNowSnapRes.snapshot) {
            throw new Error(
              `Failed to capture retest baseline snapshot for "${txId}": ${bNowSnapRes.errorMessage ?? bNowSnapRes.status}`,
            );
          }
          snapshotsToPrune.push(bNowSnapRes.snapshot.id);
          return {
            action: 'retest',
            bNowSnapshot: bNowSnapRes.snapshot,
            candidateWrites,
          };
        }

        // Safe to commit under exclusive domain lease with durable TX_COMMITTING -> TX_COMMITTED.
        let redoRoot = forkRoot;
        if (usedThreeWayMerge) {
          const rawRedoRoot = path.join(context.forksDir, `${safeTxDirName}-redo`);
          fs.rmSync(rawRedoRoot, { recursive: true, force: true });
          fs.mkdirSync(rawRedoRoot, { recursive: true, mode: 0o700 });
          redoRoot = fs.realpathSync(rawRedoRoot);
          redoDirToClean = redoRoot;
          applyWritesToRoot(redoRoot, candidateWrites);
        }

        const orderedCandidateWrites = orderWriteItems(candidateWrites);
        const leaseOwner = `${txId}:apply`;
        const leaseResources = [...new Set([`workspace:write:${context.workspaceRoot}`, `workspace:write:${redoRoot}`])];
        context.domain.assertOperationIdAvailable(leaseOwner);
        await context.domain.allocateResourcesWithWait(leaseOwner, leaseResources, 10_000);
        let committed = false;
        let committingRecorded = false;
        try {
          const writeSummary = orderedCandidateWrites.map((w) => ({ status: w.status, path: w.path }));
          const workspaceIndex = buildWorkspaceIncrementalIndex({
            root: context.workspaceRoot,
            readSet: effectiveReadSet,
            writeSet: writeSummary,
            discoverySet: null,
            symbolSlice: null,
            ignoredManifest: null,
            pathDependencies: effectivePathDeps,
          });
          const txReadTracking = readTrackingMode === 'atime' ? 'atime' : 'unobserved';
          const commitValidation = effectiveReadSet === null ? 'write_only' : 'files';
          recordTxEvent('TX_COMMITTING', {
            txId,
            root: context.workspaceRoot,
            sourceRoot: redoRoot,
            effects: {
              readTracking: txReadTracking,
              readSet: effectiveReadSet,
              pathDependencies: effectivePathDeps,
              writeSet: writeSummary,
              workspaceIndex,
            },
            validation: commitValidation,
            writeSet: writeSummary,
            readSet: effectiveReadSet,
            pathDependencies: effectivePathDeps,
            isolationVersion: 1,
          });
          committingRecorded = true;

          applyWritesToRoot(context.workspaceRoot, orderedCandidateWrites);

          recordTxEvent('TX_COMMITTED', {
            txId,
            root: context.workspaceRoot,
            writeSet: writeSummary,
            readSet: effectiveReadSet,
            pathDependencies: effectivePathDeps,
            workspaceIndex,
            validation: retests > 0 ? 'cas_retested' : commitValidation,
            casAttempts,
            retests,
            readTrackingMode,
          });
          committed = true;
          txTerminalRecorded = true;
        } finally {
          if (!committingRecorded || committed) {
            context.domain.internalReleaseResources(leaseOwner, leaseResources);
          } else {
            preserveCommitBarrier = true;
            redoDirToClean = undefined;
          }
        }

        return {
          action: 'committed',
          committedPaths: orderedCandidateWrites.map((w) => w.path).sort(),
        };
      });

      if (lockStep.action === 'exhausted') break;

      if (lockStep.action === 'committed') {
        const revisions: Record<string, string> = {};
        for (const relPath of lockStep.committedPaths) {
          const rec = session.recordWrite(relPath);
          revisions[relPath] = rec.rev;
        }
        return {
          txId,
          status: 'committed',
          changedFiles: lockStep.committedPaths,
          revisions,
          ...(branchSummary ? { branchResult: branchSummary } : {}),
          ...(serviceSummary ? { serviceResult: serviceSummary } : {}),
          ...(gateSummary ? { gateResult: gateSummary } : {}),
          readTrackingMode,
          casAttempts,
          retests,
          durationMs: Date.now() - startMs,
          staleReads: session.checkStaleReads(),
        };
      }

      if (lockStep.action === 'conflict') {
        return {
          txId,
          status: 'conflict',
          changedFiles: [],
          revisions: {},
          conflicts: lockStep.conflicts,
          ...(branchSummary ? { branchResult: branchSummary } : {}),
          ...(serviceSummary ? { serviceResult: serviceSummary } : {}),
          ...(gateSummary ? { gateResult: gateSummary } : {}),
          readTrackingMode,
          casAttempts,
          retests,
          errorMessage: lockStep.errorMessage,
          durationMs: Date.now() - startMs,
          staleReads: session.checkStaleReads(),
        };
      }

      // Phase 3 (unlocked): Isolated retest of merged candidate against B_now
      retests += 1;
      const retestForkPath = path.join(context.forksDir, `${safeTxDirName}-retest-${casAttempts}`);
      tempForksToRemove.push(retestForkPath);
      await context.withWorkspaceLock(async () => {
        await context.supervisor.materialize(lockStep.bNowSnapshot.id, retestForkPath);
        releaseMaterializeLease(context.domain, retestForkPath);
      });
      const retestForkRoot = path.join(fs.realpathSync(retestForkPath), path.relative(repoRoot, context.workspaceRoot));

      try {
        applyWritesToRoot(retestForkRoot, lockStep.candidateWrites);

        const retestReadMode = selectReadMode(
          context.driver,
          retestForkRoot,
          req.readTracking,
          Boolean(req.serviceCmd),
        );
        let retestLinkDeps: string[] = [];
        if (retestReadMode === 'atime') {
          retestLinkDeps = normalizeAccessTimes(retestForkRoot);
        }

        const retestConfinement = req.confinement
          ? typeof req.confinement === 'object'
            ? req.confinement
            : { writableRoots: [retestForkRoot, '/tmp'] }
          : undefined;

        const retestRun = await runGateWithOptionalService(context, {
          sessionId: session.sessionId,
          opPrefix: `${txId}:retest-${casAttempts}`,
          forkRoot: retestForkRoot,
          serviceCmd: req.serviceCmd,
          gateCmd: req.gateCmd!,
          timeoutMs: req.gateTimeoutMs ?? 60_000,
          confinement: retestConfinement,
          trackReadsVfs: retestReadMode === 'vfs',
        });
        gateSummary = summarizeExec(retestRun.gateExec);
        serviceSummary = retestRun.serviceResult;

        if (retestRun.indeterminateOpId) {
          protectedIndeterminateForks.add(retestForkPath);
          return {
            txId,
            status: 'indeterminate',
            changedFiles: [],
            revisions: {},
            ...(branchSummary ? { branchResult: branchSummary } : {}),
            ...(serviceSummary ? { serviceResult: serviceSummary } : {}),
            gateResult: gateSummary,
            indeterminateOpId: retestRun.indeterminateOpId,
            readTrackingMode,
            casAttempts,
            retests,
            errorMessage: retestRun.indeterminateReason ?? 'Retest gate or service stop could not be confirmed',
            durationMs: Date.now() - startMs,
            staleReads: session.checkStaleReads(),
          };
        }

        if (retestRun.gateExec.status !== 'succeeded' || retestRun.gateExec.exitCode !== 0) {
          return {
            txId,
            status: 'rolled_back',
            changedFiles: [],
            revisions: {},
            ...(branchSummary ? { branchResult: branchSummary } : {}),
            ...(serviceSummary ? { serviceResult: serviceSummary } : {}),
            gateResult: gateSummary,
            readTrackingMode,
            casAttempts,
            retests,
            errorMessage: `CAS retest #${retests} failed against updated workspace with exitCode=${retestRun.gateExec.exitCode}`,
            durationMs: Date.now() - startMs,
            staleReads: session.checkStaleReads(),
          };
        }

        let retestEvidence: { readSet: string[] | null; pathDependencies: string[] | null };
        if (retestReadMode === 'vfs') {
          const extracted = extractVfsEvidenceSets(retestRun.gateExec, retestForkRoot);
          if (!extracted.observed) {
            readTrackingMode = 'unobserved';
            retestEvidence = { readSet: null, pathDependencies: null };
          } else {
            retestEvidence = { readSet: extracted.readSet, pathDependencies: extracted.pathDependencies };
          }
        } else if (retestReadMode === 'atime') {
          const tracked = collectReadTracking(retestForkRoot);
          retestEvidence = {
            readSet: tracked.readSet,
            pathDependencies: [...new Set([...retestLinkDeps, ...tracked.pathDependencies])].sort(),
          };
        } else {
          readTrackingMode = 'unobserved';
          retestEvidence = { readSet: null, pathDependencies: null };
        }

        const unioned = unionReadSets(
          { readSet: effectiveReadSet, pathDependencies: effectivePathDeps },
          retestEvidence,
        );
        effectiveReadSet = unioned.readSet;
        effectivePathDeps = unioned.pathDependencies;
        if (effectiveReadSet === null) readTrackingMode = 'unobserved';

        verifiedTree = lockStep.bNowSnapshot.treeFingerprint;
      } finally {
        if (!protectedIndeterminateForks.has(retestForkPath)) {
          await context
            .withWorkspaceLock(() => context.supervisor.dematerialize(retestForkPath, { force: true }))
            .catch(() => {});
          const idx = tempForksToRemove.indexOf(retestForkPath);
          if (idx >= 0) tempForksToRemove.splice(idx, 1);
        }
      }
    }

    return {
      txId,
      status: 'conflict',
      changedFiles: [],
      revisions: {},
      conflicts: [{ path: '.', kind: 'cas_retry_exhausted' }],
      ...(branchSummary ? { branchResult: branchSummary } : {}),
      ...(serviceSummary ? { serviceResult: serviceSummary } : {}),
      ...(gateSummary ? { gateResult: gateSummary } : {}),
      readTrackingMode,
      casAttempts,
      retests,
      errorMessage: `CAS writeback exhausted ${maxCasAttempts} attempts due to concurrent workspace changes`,
      durationMs: Date.now() - startMs,
      staleReads: session.checkStaleReads(),
    };
  } catch (err: any) {
    if (preserveCommitBarrier) {
      return {
        txId,
        status: 'indeterminate',
        changedFiles: [],
        revisions: {},
        ...(branchSummary ? { branchResult: branchSummary } : {}),
        ...(serviceSummary ? { serviceResult: serviceSummary } : {}),
        ...(gateSummary ? { gateResult: gateSummary } : {}),
        indeterminateOpId: `${txId}:apply`,
        readTrackingMode,
        casAttempts,
        retests,
        errorMessage: `Workspace commit "${txId}" interrupted after TX_COMMITTING (isolation barrier and redo source retained): ${err?.message || String(err)}`,
        durationMs: Date.now() - startMs,
        staleReads: session.checkStaleReads(),
      };
    }
    return {
      txId,
      status: 'rolled_back',
      changedFiles: [],
      revisions: {},
      ...(branchSummary ? { branchResult: branchSummary } : {}),
      ...(serviceSummary ? { serviceResult: serviceSummary } : {}),
      ...(gateSummary ? { gateResult: gateSummary } : {}),
      readTrackingMode,
      casAttempts,
      retests,
      errorMessage: err?.message || String(err),
      durationMs: Date.now() - startMs,
      staleReads: session.checkStaleReads(),
    };
  } finally {
    if (!preserveCommitBarrier) {
      if (txBegunRecorded && !txTerminalRecorded) {
        try {
          recordTxEvent('TX_ABORTED', { txId, reason: 'cas_not_committed' });
        } catch {}
      }
      for (const extraFork of tempForksToRemove) {
        if (protectedIndeterminateForks.has(extraFork)) continue;
        await context
          .withWorkspaceLock(() => context.supervisor.dematerialize(extraFork, { force: true }))
          .catch(() => {});
      }
      if (forkMaterialized && !protectedIndeterminateForks.has(forkPath)) {
        await context
          .withWorkspaceLock(() => context.supervisor.dematerialize(forkPath, { force: true }))
          .catch(() => {});
      }
      if (redoDirToClean) {
        fs.rmSync(redoDirToClean, { recursive: true, force: true });
      }
      if (snapshotsToPrune.length > 0) {
        await context.supervisor
          .pruneSnapshots(snapshotsToPrune, { runId: context.ensureActiveRunId() })
          .catch(() => {});
      }
    }
    fs.rmSync(scratchRoot, { recursive: true, force: true });
    context.untrackActiveFork(txId, safeTxDirName);
  }
}
