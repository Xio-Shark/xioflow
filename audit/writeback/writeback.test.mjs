import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { NodePlatformDriver } from '../../dist/index.js';
import { GOLDEN_SURFACE_SCHEMAS, toOpenAiTools } from '../../dist/surface/index.js';
import { collectReadTracking, normalizeAccessTimes } from '../../dist/workspace/read-tracking.js';
import { BudgetExceededError, runLlmPairedSuite, scrubCredential } from './llm-benchmark.mjs';
import {
  ATTEMPT_TOOL_SCHEMA,
  commitPeerFiles,
  findTaggedPids,
  initTempRepo,
  runEpisode,
} from './runtime.mjs';
import { buildScenarios } from './scenarios.mjs';

async function runSingleScenario(scenarioId, arm, extraOpts = {}) {
  const scenarios = await buildScenarios();
  const scenario = scenarios.find((s) => s.id === scenarioId);
  assert.ok(scenario, `Missing scenario ${scenarioId}`);
  const { root, wsDir, ctx } = await initTempRepo(`xwb-test-${scenarioId}-${arm}-`, (dir) => scenario.seed(dir));
  try {
    return await runEpisode({ arm, workspaceDir: wsDir, scenario, seedCtx: ctx, ...extraOpts });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function createMockVfsDriver({ shimLoaded = true, unobservedExecs = [] } = {}) {
  const inner = new NodePlatformDriver();
  const sessionCwds = new Map();
  const sessionEvents = new Map();

  return {
    name: 'mock-vfs',
    capabilities: { ...inner.capabilities, vfsTracing: true },
    async spawn(command, context = {}) {
      assert.equal(context.vfsTrace, true, 'Expected runtime to request vfsTrace=true on VFS driver');
      normalizeAccessTimes(command.cwd);
      const handle = await inner.spawn(command, context);
      sessionCwds.set(handle.identity, command.cwd);
      return handle;
    },
    async verifyIdentity(identity) {
      return inner.verifyIdentity(identity);
    },
    async settleTree(identity, waitMs) {
      return inner.settleTree(identity, waitMs);
    },
    async terminate(identity, graceMs) {
      const res = await inner.terminate(identity, graceMs);
      const cwd = sessionCwds.get(identity);
      if (cwd && !sessionEvents.has(identity)) {
        const tracked = collectReadTracking(cwd);
        const reads = [];
        const listedDirs = [];
        for (const entry of tracked.readSet) {
          if (entry.endsWith('/')) {
            listedDirs.push(entry === './' ? cwd : path.join(cwd, entry.slice(0, -1)));
          } else {
            reads.push(path.join(cwd, entry));
          }
        }
        sessionEvents.set(identity, {
          reads,
          listedDirs,
          writes: [],
          deletes: [],
          denials: [],
          shellExecs: ['/bin/sh'],
          shimLoaded,
          ...(unobservedExecs.length > 0 ? { unobservedExecs } : {}),
        });
      }
      return res;
    },
    consumeVfsEvents(identity) {
      return sessionEvents.get(identity);
    },
  };
}

test('single attempt schema drastically shrinks tool schema byte overhead vs 4-tool surface', () => {
  const attemptBytes = Buffer.byteLength(JSON.stringify([ATTEMPT_TOOL_SCHEMA]), 'utf8');
  const surfaceBytes = Buffer.byteLength(JSON.stringify(toOpenAiTools()), 'utf8');
  assert.equal(GOLDEN_SURFACE_SCHEMAS.length, 4);
  assert.ok(attemptBytes < 600, `Expected slim schema (<600B), got ${attemptBytes}B`);
  assert.ok(attemptBytes * 5 < surfaceBytes, `Expected >5x reduction vs surface (${attemptBytes} vs ${surfaceBytes})`);
});

test('S1 same-file clean merge: inplace-shell false-accepts while xio-writeback auto-merges in 1 turn', async () => {
  const inplace = await runSingleScenario('S1_same_file_clean_merge', 'inplace-shell');
  assert.equal(inplace.peerInjected, true);
  assert.equal(inplace.committed, true);
  assert.equal(inplace.falseAccepted, true);

  const xio = await runSingleScenario('S1_same_file_clean_merge', 'xio-writeback');
  assert.equal(xio.peerInjected, true);
  assert.equal(xio.passed, true);
  assert.equal(xio.falseAccepted, false);
  assert.equal(xio.turns, 1);
  assert.equal(xio.retests, 1);
});

test('S2 same-file adjacent conflict: inplace-shell false-accepts while xio-writeback traps conflict and rebases in 2 turns', async () => {
  const inplace = await runSingleScenario('S2_same_file_adjacent_conflict', 'inplace-shell');
  assert.equal(inplace.falseAccepted, true);

  const xio = await runSingleScenario('S2_same_file_adjacent_conflict', 'xio-writeback');
  assert.equal(xio.passed, true);
  assert.equal(xio.falseAccepted, false);
  assert.equal(xio.turns, 2);
  assert.deepEqual(xio.trapHistory, ['MergeConflict']);
});

test('S3 cross-file write-skew: git-worktree-merge false-accepts while xio-writeback catches read-set overlap and succeeds', async () => {
  const naiveWt = await runSingleScenario('S3_cross_file_write_skew', 'git-worktree-merge');
  assert.equal(naiveWt.peerInjected, true);
  assert.equal(naiveWt.committed, true);
  assert.equal(naiveWt.falseAccepted, true);
  assert.equal(naiveWt.retests, 0);

  const xio = await runSingleScenario('S3_cross_file_write_skew', 'xio-writeback');
  assert.equal(xio.peerInjected, true);
  assert.equal(xio.passed, true);
  assert.equal(xio.falseAccepted, false);
  assert.equal(xio.turns, 2);
  assert.equal(xio.retests, 1);
  assert.deepEqual(xio.trapHistory, ['StaleInputFailedAccept']);
  assert.ok(xio.readSet?.includes('src/limits.mjs'), `Expected src/limits.mjs in readSet: ${JSON.stringify(xio.readSet)}`);
});

test('S4 cross-file compatible read: xio-writeback retests and commits in 1 turn without waking model again', async () => {
  const xio = await runSingleScenario('S4_cross_file_compatible_read', 'xio-writeback');
  assert.equal(xio.peerInjected, true);
  assert.equal(xio.passed, true);
  assert.equal(xio.falseAccepted, false);
  assert.equal(xio.turns, 1);
  assert.equal(xio.retests, 1);
});

test('S5 unrelated module churn: xio-writeback proves disjoint ReadSet+WriteSet and skips redundant retest', async () => {
  const retestAll = await runSingleScenario('S5_unrelated_module_churn', 'git-worktree-retest-all');
  assert.equal(retestAll.passed, true);
  assert.equal(retestAll.retests, 1);

  const xio = await runSingleScenario('S5_unrelated_module_churn', 'xio-writeback');
  assert.equal(xio.peerInjected, true);
  assert.equal(xio.passed, true);
  assert.equal(xio.falseAccepted, false);
  assert.equal(xio.turns, 1);
  assert.equal(xio.retests, 0);
  assert.equal(xio.overlap?.reason, 'disjoint');
});

test('S6 background daemon trap: xio-writeback leaves zero orphan processes while plain shell arms leak', async () => {
  const wtMerge = await runSingleScenario('S6_background_daemon_trap', 'git-worktree-merge');
  assert.equal(wtMerge.passed, true);
  assert.equal(wtMerge.orphanSurvivors, 1);
  assert.deepEqual(findTaggedPids(wtMerge.runTag), []);

  const xio = await runSingleScenario('S6_background_daemon_trap', 'xio-writeback');
  assert.equal(xio.peerInjected, true);
  assert.equal(xio.passed, true);
  assert.equal(xio.falseAccepted, false);
  assert.equal(xio.orphanSurvivors, 0);
  assert.equal(xio.retests, 0);
  assert.deepEqual(findTaggedPids(xio.runTag), []);
});

test('S7 leaked daemon spoofs retest: git-worktree-retest-all false-accepts while xio-writeback traps and fixes', async () => {
  const retestAll = await runSingleScenario('S7_leaked_daemon_spoofs_retest', 'git-worktree-retest-all');
  assert.equal(retestAll.peerInjected, true);
  assert.equal(retestAll.committed, true);
  assert.equal(retestAll.falseAccepted, true);
  assert.equal(retestAll.orphanSurvivors, 1);
  assert.deepEqual(findTaggedPids(retestAll.runTag), []);

  const xio = await runSingleScenario('S7_leaked_daemon_spoofs_retest', 'xio-writeback');
  assert.equal(xio.peerInjected, true);
  assert.equal(xio.passed, true);
  assert.equal(xio.falseAccepted, false);
  assert.equal(xio.orphanSurvivors, 0);
  assert.equal(xio.turns, 2);
  assert.deepEqual(xio.trapHistory, ['StaleInputFailedAccept']);
  assert.deepEqual(findTaggedPids(xio.runTag), []);
});

test('S8 mid-retest concurrent churn: CAS verifies disjoint b2 in 1 retest while retest-all pays 2 retests', async () => {
  const retestAll = await runSingleScenario('S8_mid_retest_concurrent_churn', 'git-worktree-retest-all');
  assert.equal(retestAll.passed, true);
  assert.equal(retestAll.retests, 2);

  const xio = await runSingleScenario('S8_mid_retest_concurrent_churn', 'xio-writeback');
  assert.equal(xio.passed, true);
  assert.equal(xio.falseAccepted, false);
  assert.equal(xio.retests, 1);
  assert.equal(xio.casAttempts, 2);
});

test('TOCTOU regression: same-file commit during S1 retest triggers 2nd 3-way merge and retest without lost edits', async () => {
  const scenarios = await buildScenarios();
  const s1 = scenarios.find((s) => s.id === 'S1_same_file_clean_merge');
  const { root, wsDir, ctx } = await initTempRepo('xwb-test-toctou-', (dir) => s1.seed(dir));
  let injectedSecond = false;
  try {
    const res = await runEpisode({
      arm: 'xio-writeback',
      workspaceDir: wsDir,
      scenario: s1,
      seedCtx: ctx,
      onBeforeRetestCommit: ({ wsDir: repo, casAttempt }) => {
        if (casAttempt === 1 && !injectedSecond) {
          injectedSecond = true;
          const cur = JSON.parse(fs.readFileSync(path.join(repo, 'config/registry.json'), 'utf8'));
          cur.logLevel = 'debug';
          commitPeerFiles(repo, { 'config/registry.json': `${JSON.stringify(cur, null, 2)}\n` }, 'peer-2: enable debug logLevel');
        }
      },
    });
    assert.equal(res.passed, true);
    assert.equal(res.falseAccepted, false);
    assert.equal(res.turns, 1);
    assert.equal(res.retests, 2);
    assert.equal(res.casAttempts, 3);
    const finalCfg = JSON.parse(fs.readFileSync(path.join(wsDir, 'config/registry.json'), 'utf8'));
    assert.equal(finalCfg.featureA, true);
    assert.equal(finalCfg.rateLimit, 25);
    assert.equal(finalCfg.logLevel, 'debug');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Promise.all concurrent dual-agent xio-writeback competition commits both non-adjacent changes safely', async () => {
  const { root, wsDir } = await initTempRepo('xwb-test-dual-', (dir) => {
    fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"dual-agent","type":"module"}\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'config/registry.json'),
      `${JSON.stringify({
        featureA: false,
        pad1: 1,
        pad2: 2,
        pad3: 3,
        pad4: 4,
        pad5: 5,
        pad6: 6,
        featureB: false,
      }, null, 2)}\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'test/reg.test.mjs'),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import fs from "node:fs";',
        'test("registry parses cleanly", () => {',
        '  const c = JSON.parse(fs.readFileSync(new URL("../config/registry.json", import.meta.url), "utf8"));',
        '  assert.equal(typeof c.featureA, "boolean");',
        '  assert.equal(typeof c.featureB, "boolean");',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
  });

  const makeAgentScenario = (id, key) => ({
    id,
    previewPaths: ['config/registry.json'],
    prompt: `Set ${key} to true`,
    agentStep({ wsPreview }) {
      const cfg = JSON.parse(wsPreview['config/registry.json']);
      cfg[key] = true;
      const body = `${JSON.stringify(cfg, null, 2)}\n`;
      return {
        script: `cat <<'__DUAL__' > config/registry.json\n${body}__DUAL__`,
        accept: 'node --test',
      };
    },
    verifyFinalState(dir) {
      const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config/registry.json'), 'utf8'));
      return { passed: cfg[key] === true, detail: null };
    },
  });

  try {
    const [resA, resB] = await Promise.all([
      runEpisode({ arm: 'xio-writeback', workspaceDir: wsDir, scenario: makeAgentScenario('dual-a', 'featureA') }),
      runEpisode({ arm: 'xio-writeback', workspaceDir: wsDir, scenario: makeAgentScenario('dual-b', 'featureB') }),
    ]);
    assert.equal(resA.passed, true);
    assert.equal(resB.passed, true);
    const finalCfg = JSON.parse(fs.readFileSync(path.join(wsDir, 'config/registry.json'), 'utf8'));
    assert.equal(finalCfg.featureA, true);
    assert.equal(finalCfg.featureB, true);
    const commitLines = execFileSync('git', ['log', '--oneline'], { cwd: wsDir, encoding: 'utf8' }).trim().split('\n');
    assert.equal(commitLines.length, 3, `Expected 1 seed + 2 agent commits, got:\n${commitLines.join('\n')}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('DirtyWorkspace trap blocks clobbering uncommitted tracked edits while permitting unrelated untracked files', async () => {
  const scenarios = await buildScenarios();
  const s1 = scenarios.find((s) => s.id === 'S1_same_file_clean_merge');
  const stopOnDirty = {
    ...s1,
    injectPeerCommit: undefined,
    agentStep({ turn, trap, wsPreview, runTag, seedCtx }) {
      if (trap) return null;
      return s1.agentStep({ turn, trap, wsPreview, runTag, seedCtx });
    },
    verifyFinalState(dir) {
      const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k, v]) => typeof v === 'string' && !k.startsWith('NODE_TEST_')));
      try {
        execFileSync(process.execPath, ['--test'], { cwd: dir, env: cleanEnv, stdio: 'ignore' });
      } catch {
        return { passed: false, detail: 'node --test failed' };
      }
      const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config/registry.json'), 'utf8'));
      return { passed: cfg.featureA === true, detail: null };
    },
  };

  // Case 1: uncommitted tracked modification on target file triggers DirtyWorkspace without clobbering
  const dirtyRun = await initTempRepo('xwb-test-dirty-', (dir) => stopOnDirty.seed(dir));
  try {
    const regPath = path.join(dirtyRun.wsDir, 'config/registry.json');
    const custom = JSON.parse(fs.readFileSync(regPath, 'utf8'));
    custom.localWIP = 'keep-me';
    fs.writeFileSync(regPath, `${JSON.stringify(custom, null, 2)}\n`, 'utf8');

    const res = await runEpisode({ arm: 'xio-writeback', workspaceDir: dirtyRun.wsDir, scenario: stopOnDirty, seedCtx: dirtyRun.ctx });
    assert.equal(res.committed, false);
    assert.equal(res.falseAccepted, false);
    assert.deepEqual(res.trapHistory, ['DirtyWorkspace']);
    const after = JSON.parse(fs.readFileSync(regPath, 'utf8'));
    assert.equal(after.localWIP, 'keep-me');
    assert.equal(after.featureA, false);
  } finally {
    fs.rmSync(dirtyRun.root, { recursive: true, force: true });
  }

  // Case 2: unrelated untracked LOCAL_NOTES.txt stays intact and untouched
  const notesRun = await initTempRepo('xwb-test-untracked-', (dir) => stopOnDirty.seed(dir));
  try {
    const notesPath = path.join(notesRun.wsDir, 'LOCAL_NOTES.txt');
    fs.writeFileSync(notesPath, 'user scratch notes\n', 'utf8');

    const res = await runEpisode({ arm: 'xio-writeback', workspaceDir: notesRun.wsDir, scenario: stopOnDirty, seedCtx: notesRun.ctx });
    assert.equal(res.committed, true);
    assert.equal(res.passed, true);
    assert.equal(fs.readFileSync(notesPath, 'utf8'), 'user scratch notes\n');
    const statusOut = execFileSync('git', ['status', '--porcelain'], { cwd: notesRun.wsDir, encoding: 'utf8' });
    assert.equal(statusOut.trim(), '?? LOCAL_NOTES.txt');
  } finally {
    fs.rmSync(notesRun.root, { recursive: true, force: true });
  }
});

test('VFS read-tracking: vfs mode skips disjoint retest on S5, catches skew on S3, and fails closed on unobservedExecs', async () => {
  const s5Vfs = await runSingleScenario('S5_unrelated_module_churn', 'xio-writeback', {
    driverOverride: createMockVfsDriver({ shimLoaded: true }),
    readTrackingPreference: 'vfs',
  });
  assert.equal(s5Vfs.readTrackingMode, 'vfs');
  assert.equal(s5Vfs.passed, true);
  assert.equal(s5Vfs.retests, 0);
  assert.equal(s5Vfs.overlap?.reason, 'disjoint');

  const s3Vfs = await runSingleScenario('S3_cross_file_write_skew', 'xio-writeback', {
    driverOverride: createMockVfsDriver({ shimLoaded: true }),
    readTrackingPreference: 'vfs',
  });
  assert.equal(s3Vfs.readTrackingMode, 'vfs');
  assert.equal(s3Vfs.passed, true);
  assert.equal(s3Vfs.falseAccepted, false);
  assert.equal(s3Vfs.turns, 2);
  assert.deepEqual(s3Vfs.trapHistory, ['StaleInputFailedAccept']);

  const s3Unobserved = await runSingleScenario('S3_cross_file_write_skew', 'xio-writeback', {
    driverOverride: createMockVfsDriver({ shimLoaded: true, unobservedExecs: ['/usr/bin/static-bin'] }),
    readTrackingPreference: 'vfs',
  });
  assert.equal(s3Unobserved.readTrackingMode, 'unobserved');
  assert.equal(s3Unobserved.readSet, null);
  assert.equal(s3Unobserved.passed, true);
  assert.equal(s3Unobserved.falseAccepted, false);
  assert.equal(s3Unobserved.retests, 1);
});

test('llm-benchmark mock suite records real usage metrics, enforces maxRequests budget, and scrubs credentials', async () => {
  const secret = 'sk-secret-test-token-98765';
  assert.equal(scrubCredential(`auth failed with ${secret} inline`, secret), 'auth failed with <REDACTED_API_KEY> inline');

  const summary = await runLlmPairedSuite({
    mock: true,
    scenarioIds: ['S1_same_file_clean_merge', 'S3_cross_file_write_skew'],
    arms: ['git-worktree-retest-all', 'xio-writeback'],
    trials: 1,
    maxRequests: 20,
  });
  assert.equal(summary.mode, 'mock');
  assert.equal(summary.overall['xio-writeback'].passed, 2);
  assert.equal(summary.overall['xio-writeback'].falseAcceptances, 0);
  assert.ok(summary.overall['xio-writeback'].totalTokensTotal > 0);
  assert.ok(summary.budget.usedRequests <= 20);

  await assert.rejects(
    () => runLlmPairedSuite({
      mock: true,
      scenarioIds: ['S3_cross_file_write_skew'],
      arms: ['xio-writeback'],
      trials: 1,
      maxRequests: 1,
    }),
    BudgetExceededError,
  );
});
