import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { artifactStem } from '../../src/artifacts.js';
import { ExecutionDomain } from '../../src/domain.js';
import { NodePlatformDriver } from '../../src/driver/node-driver.js';
import { KernelMedium } from '../../src/kernel/medium.js';
import { MediumBlobStore } from '../../src/kernel/medium-blob.js';
import { SessionView } from '../../src/kernel/session-view.js';
import { GitShadowSnapshotDriver } from '../../src/snapshot/git-shadow.js';
import { ProcessSupervisor } from '../../src/supervisor/supervisor.js';
import { EpochFencedError } from '../../src/types.js';
import { buildDist } from '../support/build-dist.js';

buildDist();

function assertDomainInvariants(domainPath: string): void {
  const dbPath = path.join(domainPath, 'domain.db');
  execFileSync(process.execPath, [path.resolve('scripts/check-invariants.mjs'), dbPath], {
    encoding: 'utf8',
    stdio: 'pipe',
  });
}

function initGitWorkspace(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'file.txt'), 'v1\n', 'utf8');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@xioflow.local'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Xio Test'], { cwd: dir });
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
}

describe('SQLite journal compaction, retention safety & long-lived memory bounds', () => {
  let tempDir: string;
  let workspace: string;
  let domainPath: string;
  let medium: KernelMedium | undefined;

  beforeEach(() => {
    tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xio-compact-')));
    workspace = path.join(tempDir, 'repo');
    domainPath = path.join(tempDir, 'domain');
    initGitWorkspace(workspace);
  });

  afterEach(async () => {
    if (medium) {
      await medium.close();
      medium = undefined;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('compacts old settled ops, TX groups, and empty runs while strictly protecting active, indeterminate, TX_COMMITTING, snapshots, and replay window', async () => {
    const domain = ExecutionDomain.acquire(domainPath, 'compact-safety');
    const driver = new NodePlatformDriver();
    const supervisor = new ProcessSupervisor(domain, driver, new GitShadowSnapshotDriver());
    const store = domain.getStore();

    try {
      const now = Date.now();
      const oldIso = new Date(now - 72 * 60 * 60 * 1000).toISOString();
      const taskId = 'task-1';
      store.saveTask({ id: taskId, domainId: domain.domainId, name: 't', createdAt: oldIso });

      // 1. Create an old terminal run with 12 settled ops (some with leases/artifacts)
      const oldRunId = 'run-old-1';
      store.saveRun({
        id: oldRunId,
        taskId,
        domainId: domain.domainId,
        owner: 'test',
        status: 'running',
        startedAt: oldIso,
      });
      for (let i = 1; i <= 12; i += 1) {
        const res = await supervisor.executeProcess({
          runId: oldRunId,
          opId: `settled-op-${i}`,
          name: `settled-${i}`,
          command: { execPath: process.execPath, args: ['-e', `console.log('ok-${i}')`], cwd: workspace },
          requiredResources: [`lock:old-${i}`],
          timeoutMs: 5000,
        });
        expect(res.status).toBe('succeeded');
      }
      domain.reportRunSucceeded(oldRunId);

      // 2. Create a settled TX_BEGUN -> TX_COMMITTING -> TX_COMMITTED pair (eligible for compaction)
      store.recordJournalEvent({
        domainId: domain.domainId,
        runId: oldRunId,
        type: 'TX_BEGUN',
        payload: { txId: 'tx-done-1', root: workspace, forkRoot: path.join(tempDir, 'fork-done-1') },
        timestamp: oldIso,
      });
      store.recordJournalEvent({
        domainId: domain.domainId,
        runId: oldRunId,
        type: 'TX_COMMITTING',
        payload: { txId: 'tx-done-1', root: workspace, sourceRoot: path.join(tempDir, 'fork-done-1'), isolationVersion: 1 },
        timestamp: oldIso,
      });
      store.recordJournalEvent({
        domainId: domain.domainId,
        runId: oldRunId,
        type: 'TX_COMMITTED',
        payload: { txId: 'tx-done-1', root: workspace, writeSet: [] },
        timestamp: oldIso,
      });

      // 3. Create an active run with:
      //    (a) an unadjudicated indeterminate op holding a lease
      //    (b) an active/unfinished op
      const liveRunId = 'run-live-1';
      store.saveRun({
        id: liveRunId,
        taskId,
        domainId: domain.domainId,
        owner: 'test',
        status: 'running',
        startedAt: new Date().toISOString(),
      });

      domain.registerOperationIntent({
        id: 'indet-op-1',
        runId: liveRunId,
        kind: 'process',
        name: 'stuck',
        inputFingerprint: 'fp-indet',
        requiredResources: ['lock:indet'],
        status: 'pending',
      });
      store.recordOperationResult(
        'indet-op-1',
        {
          kind: 'indeterminate',
          status: 'indeterminate',
          reason: 'unconfirmed stop',
          recoveryGuidance: 'check pid',
          durationMs: 10,
          completedAt: oldIso,
        },
        false,
      );

      domain.registerOperationIntent({
        id: 'active-op-1',
        runId: liveRunId,
        kind: 'process',
        name: 'in-flight',
        inputFingerprint: 'fp-active',
        requiredResources: ['lock:active'],
        status: 'pending',
      });
      store.updateOperationStatus('active-op-1', 'active');

      // 4. Create an unsettled TX_COMMITTING barrier AFTER the settled ops
      const barrierFork = path.join(tempDir, 'fork-barrier');
      store.recordJournalEvent({
        domainId: domain.domainId,
        runId: liveRunId,
        type: 'TX_BEGUN',
        payload: { txId: 'tx-barrier-1', root: workspace, forkRoot: barrierFork },
        timestamp: oldIso,
      });
      store.recordJournalEvent({
        domainId: domain.domainId,
        runId: liveRunId,
        type: 'TX_COMMITTING',
        payload: { txId: 'tx-barrier-1', root: workspace, sourceRoot: barrierFork, isolationVersion: 1 },
        timestamp: oldIso,
      });

      // 5. Run a settled op AFTER the unsettled TX_COMMITTING barrier (must be protected by safeSeqCeiling!)
      const postBarrierRes = await supervisor.executeProcess({
        runId: liveRunId,
        opId: 'post-barrier-op',
        name: 'post-barrier',
        command: { execPath: process.execPath, args: ['-e', "console.log('after-barrier')"], cwd: workspace },
        timeoutMs: 5000,
      });
      expect(postBarrierRes.status).toBe('succeeded');

      // Compact aggressively: keep minRetainedOperations = 3 (for recent opId replay), maxAgeMs = 0
      const compRes = domain.compactJournal({
        maxAgeMs: 0,
        minRetainedOperations: 3,
        maxRetainedOperations: 3,
        maxRetainedNonOpEvents: 2,
        pruneEvictedArtifacts: true,
        vacuum: true,
      });

      // Settled ops 1..9 (9 ops) evicted; 10..12 (3 ops) retained for replay!
      expect(compRes.deletedOperations).toBe(9);
      expect(compRes.deletedJournalEvents).toBeGreaterThan(0);
      expect(compRes.walCheckpointed).toBe(true);
      expect(compRes.vacuumed).toBe(true);

      // Evicted old ops are gone
      expect(store.getOperation('settled-op-1')).toBeNull();
      expect(store.getOperation('settled-op-9')).toBeNull();
      // Retained newest 3 settled ops STILL exist for idempotent opId replay!
      expect(store.getOperation('settled-op-10')?.status).toBe('done');
      expect(store.getOperation('settled-op-11')?.status).toBe('done');
      expect(store.getOperation('settled-op-12')?.status).toBe('done');

      // Protected records MUST ALL be intact!
      expect(store.getOperation('indet-op-1')?.result?.status).toBe('indeterminate');
      expect(domain.getResourceOwner('lock:indet')).toBe('indet-op-1');
      expect(store.getOperation('active-op-1')?.status).toBe('active');
      expect(domain.getResourceOwner('lock:active')).toBe('active-op-1');
      expect(store.getOperation('post-barrier-op')?.status).toBe('done');

      // Unsettled TX_COMMITTING barrier MUST be intact, while old settled TX_COMMITTED group was compacted!
      const barrierEvents = store.getTransactionEvents(domain.domainId, 'tx-barrier-1');
      expect(barrierEvents.map((e) => e.type)).toEqual(['TX_BEGUN', 'TX_COMMITTING']);

      // Verify idempotent replay on retained op-12 still works without re-executing!
      const replayed = await supervisor.executeProcess({
        runId: liveRunId,
        opId: 'settled-op-12',
        name: 'settled-12',
        command: { execPath: process.execPath, args: ['-e', "console.log('ok-12')"], cwd: workspace },
        requiredResources: ['lock:old-12'],
        timeoutMs: 5000,
      });
      expect(replayed.replayed).toBe(true);

      // Clean up the synthetic active op so we can also check invariants on both states!
      domain.close();
      assertDomainInvariants(domainPath);

      // Reopen domain: TX_COMMITTING barrier MUST rebuild isolation cleanly!
      const reopened = ExecutionDomain.acquire(domainPath, 'compact-safety');
      try {
        expect(reopened.getResourceOwner(`workspace:write:${workspace}`)).toBe('tx-barrier-1:apply');
        expect(reopened.getResourceOwner(`workspace:write:${barrierFork}`)).toBe('tx-barrier-1:apply');
        expect(reopened.getResourceOwner('lock:indet')).toBe('indet-op-1');
        expect(reopened.getResourceOwner('lock:active')).toBe('active-op-1');

        // Fenced domain MUST reject compaction!
        reopened.getStore().fence();
        expect(() => reopened.compactJournal({ maxAgeMs: 0 })).toThrow(EpochFencedError);
      } finally {
        reopened.close();
      }
      assertDomainInvariants(domainPath);
    } finally {
      if (!domain.isClosed()) domain.close();
    }
  });

  it('protects live snapshots and post-snapshot unconfined evidence from compaction so rollback coverage stays honest', async () => {
    const domain = ExecutionDomain.acquire(domainPath, 'snap-protect');
    const driver = new NodePlatformDriver();
    const supervisor = new ProcessSupervisor(domain, driver, new GitShadowSnapshotDriver());
    const store = domain.getStore();

    try {
      store.saveTask({ id: 't1', domainId: domain.domainId, name: 't', createdAt: new Date().toISOString() });
      store.saveRun({
        id: 'r1',
        taskId: 't1',
        domainId: domain.domainId,
        owner: 'test',
        status: 'running',
        startedAt: new Date().toISOString(),
      });

      const snap = await supervisor.captureSnapshot({ runId: 'r1', opId: 'snap-live', roots: [workspace] });
      expect(snap.status).toBe('succeeded');
      expect(snap.snapshot).toBeDefined();

      // Run an unconfined op AFTER the snapshot
      const postSnap = await supervisor.executeProcess({
        runId: 'r1',
        opId: 'unconfined-after-snap',
        name: 'unconfined',
        command: { execPath: process.execPath, args: ['-e', "require('fs').writeFileSync('file.txt', 'v2\\n')"], cwd: workspace },
        timeoutMs: 5000,
      });
      expect(postSnap.status).toBe('succeeded');

      // Aggressive compaction MUST NOT remove the live snapshot's op OR the unconfined op after snapshot.journalSeq!
      const comp = domain.compactJournal({ maxAgeMs: 0, minRetainedOperations: 0, maxRetainedOperations: 0 });
      expect(comp.deletedOperations).toBe(0);
      expect(store.getOperation('snap-live')).not.toBeNull();
      expect(store.getOperation('unconfined-after-snap')).not.toBeNull();

      // Rollback must still see the unconfined op and honestly NOT claim 'complete'
      const rb = await supervisor.rollback({ runId: 'r1', opId: 'rb-1', snapshotId: snap.snapshot!.id });
      expect(rb.status).toBe('restored');
      expect(rb.coverage).not.toBe('complete');

      // Once snapshot is pruned, old ops become compactable!
      await supervisor.pruneSnapshots([snap.snapshot!.id], { runId: 'r1' });
      const compAfterPrune = domain.compactJournal({ maxAgeMs: 0, minRetainedOperations: 1, maxRetainedOperations: 1 });
      expect(compAfterPrune.deletedOperations).toBeGreaterThanOrEqual(2);
      assertDomainInvariants(domainPath);
    } finally {
      domain.close();
    }
  });

  it('runs automatic compaction in KernelMedium and keeps operations, blobs, and sessions bounded', async () => {
    medium = await KernelMedium.open(workspace, {
      domainPath,
      compaction: {
        auto: true,
        triggerEveryOps: 6,
        minRetainedOperations: 4,
        maxRetainedOperations: 8,
        maxAgeMs: 0,
        maxRetainedNonOpEvents: 20,
        vacuum: 'auto',
      },
      limits: {
        maxRetainedSessions: 4,
        maxTrackedFilesPerSession: 3,
        maxExcerptBytesPerSession: 128,
        maxBlobIndexEntries: 3,
      },
    });

    for (let i = 1; i <= 18; i += 1) {
      const res = await medium.exec({
        sessionId: `sess-${i}`,
        opId: `auto-op-${i}`,
        inlineMaxBytes: 64,
        execPath: process.execPath,
        args: ['-e', `console.log('row-${i}-' + 'z'.repeat(120))`],
        timeoutMs: 5000,
      });
      expect(res.status).toBe('succeeded');
    }

    // Allow setImmediate auto-compaction callback to run
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 30));

    const stats = medium.getMemoryStats();
    expect(stats.autoCompactions).toBeGreaterThanOrEqual(2);
    expect(stats.sessions).toBeLessThanOrEqual(4);
    expect(stats.blobIndexEntries).toBeLessThanOrEqual(3);

    const remainingOps = medium.domain.getStore().getAllOperations(medium.domain.domainId);
    expect(remainingOps.length).toBeLessThanOrEqual(12);

    // Most recent op MUST still replay idempotently!
    const replayLatest = await medium.exec({
      sessionId: 'sess-18',
      opId: 'auto-op-18',
      inlineMaxBytes: 64,
      execPath: process.execPath,
      args: ['-e', `console.log('row-18-' + 'z'.repeat(120))`],
      timeoutMs: 5000,
    });
    expect(replayLatest.replayed).toBe(true);

    await medium.close();
    medium = undefined;
    assertDomainInvariants(domainPath);
  });

  it('enforces SessionView LRU/excerpt bounds, dangling-symlink guard, MediumBlobStore LRU/path guard, and artifactStem dot safety', () => {
    // 1. artifactStem encodes "." and ".." safely
    expect(artifactStem('.')).toMatch(/^~xio-id-/);
    expect(artifactStem('..')).toMatch(/^~xio-id-/);

    // 2. SessionView LRU file count & excerpt byte budget + dangling symlink rejection
    const view = new SessionView(workspace, 'bounded-sess', {
      maxTrackedFiles: 3,
      maxTotalExcerptBytes: 100,
    });
    for (let i = 1; i <= 5; i += 1) {
      const file = path.join(workspace, `f${i}.txt`);
      fs.writeFileSync(file, `file-${i}-` + 'A'.repeat(60), 'utf8');
      view.recordRead(`f${i}.txt`);
    }
    const stats = view.getStats();
    expect(stats.trackedFiles).toBe(3);
    expect(stats.totalExcerptBytes).toBeLessThanOrEqual(100);
    // f3, f4, f5 are retained (f1, f2 evicted); f3's rev is still tracked even if its excerpt was trimmed!
    expect(view.getRecordedRev('f1.txt')).toBeUndefined();
    expect(view.getRecordedRev('f3.txt')).toBeDefined();
    expect(view.getRecordedRev('f5.txt')).toBeDefined();

    // Dangling symlink escaping workspace MUST be rejected!
    const outsideTarget = path.join(tempDir, 'outside-dangling-target.txt');
    fs.symlinkSync(outsideTarget, path.join(workspace, 'dangling-escape.txt'));
    expect(() => view.resolveWorkspacePath('dangling-escape.txt')).toThrow(/escapes workspace root/i);

    // 3. MediumBlobStore LRU cap + disk fallback + hostile blob ref rejection
    const blobDir = path.join(tempDir, 'blobs');
    fs.mkdirSync(blobDir, { recursive: true });
    const blobs = new MediumBlobStore(blobDir, { maxIndexEntries: 2 });
    const refs: string[] = [];
    for (let i = 1; i <= 4; i += 1) {
      const put = blobs.access({ op: 'put', content: `blob-payload-${i}\nline-2\n` }, view, workspace, domainPath);
      refs.push(put.blobRef!);
    }
    expect(blobs.getIndexSize()).toBe(2);
    // Evicted first blob is STILL resolvable from disk!
    const statFirst = blobs.access({ op: 'stat', target: refs[0]! }, view, workspace, domainPath);
    expect(statFirst.totalLines).toBe(2);
    // Hostile traversal blob ref is rejected!
    expect(() => blobs.access({ op: 'stat', target: 'blob:../../etc/passwd' }, view, workspace, domainPath)).toThrow(
      /Invalid blob reference/i,
    );
  });

  it('keeps compaction crash-consistent across before-commit and after-commit SIGKILLs, honors maxRetainedOperations without minRetained, and reports busy WAL honestly', async () => {
    // 1. Pre-commit crash / rollback MUST NOT unlink any artifact on disk (pruneEvictedArtifacts runs post-COMMIT)
    medium = await KernelMedium.open(workspace, {
      domainPath,
      compaction: { auto: false },
      limits: { maxExitedBackgroundProcs: 2 },
    });
    for (let i = 1; i <= 5; i += 1) {
      const res = await medium.exec({
        opId: `cc-bg-${i}`,
        background: true,
        execPath: process.execPath,
        args: ['-e', `console.log('cc-line-${i}')`],
        waitUntil: { kind: 'process_exit', opId: `cc-bg-${i}` },
        timeoutMs: 5000,
      });
      expect(res.status).toBe('succeeded');
    }
    // maxExitedBackgroundProcs = 2 caps retained exited handles in memory
    expect(medium.getMemoryStats().backgroundProcs).toBeLessThanOrEqual(2);

    const presentBefore = medium.domain.getStore().listArtifacts(medium.domain.domainId, ['present']);
    expect(presentBefore.length).toBeGreaterThanOrEqual(5);

    // Inject rollback before COMMIT -> ZERO artifacts unlinked on disk!
    const store = medium.domain.getStore();
    const origTxn = store.transaction.bind(store);
    store.transaction = () => {
      throw new Error('SIMULATED_PRE_COMMIT_FAILURE');
    };
    expect(() =>
      medium!.domain.compactJournal({
        maxAgeMs: 0,
        maxRetainedOperations: 2,
        pruneEvictedArtifacts: true,
      }),
    ).toThrow('SIMULATED_PRE_COMMIT_FAILURE');
    store.transaction = origTxn;

    for (const art of presentBefore) {
      expect(fs.existsSync(art.path)).toBe(true);
    }

    // 2. Real child-process SIGKILL at `store:compactDomainJournal:before-commit` leaves DB & disk 100% consistent!
    const distIndexUrl = new URL('../../dist/index.js', import.meta.url).href;
    const domainId = medium.domain.domainId;
    await medium.close();
    medium = undefined;

    const killBefore = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        [
          `import { ExecutionDomain } from ${JSON.stringify(distIndexUrl)};`,
          `const d = ExecutionDomain.acquire(${JSON.stringify(domainPath)}, ${JSON.stringify(domainId)});`,
          `d.compactJournal({ maxAgeMs: 0, maxRetainedOperations: 2, pruneEvictedArtifacts: true });`,
        ].join(' '),
      ],
      {
        cwd: workspace,
        env: { ...process.env, XIOFLOW_TEST_CRASHPOINT: 'store:compactDomainJournal:before-commit#1' },
        stdio: 'pipe',
      },
    );
    const beforeExit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      killBefore.once('exit', (code, signal) => resolve({ code, signal })),
    );
    expect(beforeExit.signal).toBe('SIGKILL');
    for (const art of presentBefore) {
      expect(fs.existsSync(art.path)).toBe(true);
    }
    assertDomainInvariants(domainPath);

    // 3. Real child-process SIGKILL at `store:compactDomainJournal:after-commit` commits DB cleanly & passes all 11 invariants!
    const killAfter = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        [
          `import { ExecutionDomain } from ${JSON.stringify(distIndexUrl)};`,
          `const d = ExecutionDomain.acquire(${JSON.stringify(domainPath)}, ${JSON.stringify(domainId)});`,
          `d.compactJournal({ maxAgeMs: 0, maxRetainedOperations: 2, pruneEvictedArtifacts: true });`,
        ].join(' '),
      ],
      {
        cwd: workspace,
        env: { ...process.env, XIOFLOW_TEST_CRASHPOINT: 'store:compactDomainJournal:after-commit#1' },
        stdio: 'pipe',
      },
    );
    const afterExit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      killAfter.once('exit', (code, signal) => resolve({ code, signal })),
    );
    expect(afterExit.signal).toBe('SIGKILL');
    assertDomainInvariants(domainPath);

    // Reopen and verify maxRetainedOperations=2 (WITHOUT minRetainedOperations) retained exactly 2 ops!
    medium = await KernelMedium.open(workspace, { domainPath, domainId, compaction: { auto: false } });
    expect(medium.domain.getStore().getAllOperations(domainId)).toHaveLength(2);

    // 4. Concurrent read transaction blocking WAL truncate MUST report walCheckpointed = false (honest!)
    for (let i = 6; i <= 9; i += 1) {
      await medium.exec({ opId: `cc-wal-${i}`, execPath: process.execPath, args: ['-e', 'console.log(1)'] });
    }
    const reader = new DatabaseSync(path.join(domainPath, 'domain.db'), { readOnly: true });
    try {
      reader.exec('BEGIN;');
      reader.prepare('SELECT COUNT(*) FROM operations').get();
      const busyComp = medium.domain.compactJournal({
        maxAgeMs: 0,
        maxRetainedOperations: 2,
        pruneEvictedArtifacts: true,
        vacuum: false,
      });
      expect(busyComp.deletedOperations).toBeGreaterThan(0);
      expect(busyComp.walCheckpointed).toBe(false);
    } finally {
      reader.exec('ROLLBACK;');
      reader.close();
    }

    // Once reader releases WAL, checkpoint succeeds honestly!
    const cleanComp = medium.domain.compactJournal({
      maxAgeMs: 0,
      maxRetainedOperations: 1,
      pruneEvictedArtifacts: true,
      walCheckpointBytes: 0,
      vacuum: false,
    });
    expect(cleanComp.walCheckpointed).toBe(true);
    expect(cleanComp.walSizeAfterBytes).toBe(0);

    // 5. KernelMedium.prune() MUST NOT delete `unknown`-state artifact files from blobsDir!
    const keptOp = await medium.exec({
      opId: 'cc-unknown-art',
      background: true,
      execPath: process.execPath,
      args: ['-e', "console.log('keep-unknown')"],
      waitUntil: { kind: 'process_exit', opId: 'cc-unknown-art' },
      timeoutMs: 5000,
    });
    expect(keptOp.status).toBe('succeeded');
    const keptArt = medium.domain
      .getStore()
      .listArtifacts(domainId, ['present'])
      .find((a) => a.ownerOperationId === 'cc-unknown-art');
    expect(keptArt).toBeDefined();
    medium.domain.getStore().markArtifactUnknown(
      domainId,
      {
        path: keptArt!.path,
        dev: keptArt!.dev,
        ino: keptArt!.ino,
        birthtimeNs: keptArt!.birthtimeNs,
      },
      'test_unknown',
    );
    medium.prune({ maxAgeMs: 0, maxRetainedOperations: 0 });
    expect(fs.existsSync(keptArt!.path)).toBe(true);
    expect(medium.domain.getStore().getOperation('cc-unknown-art')).not.toBeNull();

    await medium.close();
    medium = undefined;
    assertDomainInvariants(domainPath);
  });
});
