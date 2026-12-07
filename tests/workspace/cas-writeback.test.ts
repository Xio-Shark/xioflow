import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodePlatformDriver } from '../../src/driver/node-driver.js';
import { ReaperPlatformDriver } from '../../src/driver/reaper-driver.js';
import type { PlatformDriver, ProcessIdentity, StopProcessResult, StructuredCommand } from '../../src/driver/types.js';
import type { VfsSyscallEvents } from '../../src/driver/vfs-trace.js';
import { KernelMedium } from '../../src/kernel/index.js';
import { applyStructuredMutationsToRoot } from '../../src/workspace/cas-fs.js';
import { probeReadTracking } from '../../src/workspace/read-tracking.js';
import { buildDist } from '../support/build-dist.js';

buildDist();

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function assertDomainInvariants(domainPath: string): void {
  const dbPath = path.join(domainPath, 'domain.db');
  execFileSync(process.execPath, [path.resolve('scripts/check-invariants.mjs'), dbPath], {
    encoding: 'utf8',
    stdio: 'pipe',
  });
}

async function waitForFile(filePath: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for marker file ${filePath}`);
}

describe('Kernel Space workspace_commit_cas (3-way merge, read-set coherence, serviceCmd, DirtyWorkspace, stop confirmation)', () => {
  let tempDir: string;
  let workspace: string;
  let domainPath: string;
  let medium: KernelMedium | undefined;

  beforeEach(() => {
    tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xio-cas-wb-')));
    workspace = path.join(tempDir, 'repo');
    domainPath = path.join(tempDir, 'domain');
    fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
    fs.mkdirSync(path.join(workspace, 'docs'), { recursive: true });

    fs.writeFileSync(
      path.join(workspace, 'src/config.mjs'),
      [
        'export const TOP_SETTING = "v1";',
        '',
        'export const MIDDLE_A = 1;',
        'export const MIDDLE_B = 2;',
        'export const MIDDLE_C = 3;',
        'export const MIDDLE_D = 4;',
        '',
        'export const BOTTOM_SETTING = "v1";',
        '',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(path.join(workspace, 'src/limits.mjs'), 'export const MAX_ITEMS = 10;\n', 'utf8');
    fs.writeFileSync(
      path.join(workspace, 'src/handler.mjs'),
      [
        "import { MAX_ITEMS } from './limits.mjs';",
        'export function checkBatch(n) {',
        '  return n <= MAX_ITEMS;',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(path.join(workspace, 'docs/README.md'), '# Repo Docs v1\n', 'utf8');
    fs.writeFileSync(path.join(workspace, 'version.txt'), '1\n', 'utf8');

    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: workspace });
    execFileSync('git', ['config', 'user.email', 'test@xioflow.local'], { cwd: workspace });
    execFileSync('git', ['config', 'user.name', 'Xio Test'], { cwd: workspace });
    execFileSync('git', ['add', '.'], { cwd: workspace });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: workspace });
  });

  afterEach(async () => {
    if (medium) {
      await medium.close();
      medium = undefined;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('S1: 3-way merges disjoint same-file peer edits, retests in isolated fork, and preserves both edits', async () => {
    medium = await KernelMedium.open(workspace, { domainPath });
    const startedMarker = path.join(tempDir, 's1-started');
    const releaseMarker = path.join(tempDir, 's1-release');

    const txPromise = medium.vfs_tx({
      txId: 'tx-s1-merge',
      isolated: true,
      mutations: [
        {
          kind: 'patch',
          path: 'src/config.mjs',
          oldText: 'export const BOTTOM_SETTING = "v1";',
          newText: 'export const BOTTOM_SETTING = "agent-bottom";',
        },
      ],
      branchCmd: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
        `const fs = require('fs'); fs.writeFileSync(${JSON.stringify(startedMarker)}, '1'); while (!fs.existsSync(${JSON.stringify(releaseMarker)})) {}`,
      )}`,
      gateCmd: `${JSON.stringify(process.execPath)} --input-type=module -e "import * as c from './src/config.mjs'; if (c.BOTTOM_SETTING !== 'agent-bottom') process.exit(1);"`,
    });

    await waitForFile(startedMarker);

    // Concurrent peer modifies TOP_SETTING in the same file while tx-s1-merge is in flight!
    const peerRes = await medium.vfs_tx({
      sessionId: 'peer-agent',
      mutations: [
        {
          kind: 'patch',
          path: 'src/config.mjs',
          oldText: 'export const TOP_SETTING = "v1";',
          newText: 'export const TOP_SETTING = "peer-top";',
        },
      ],
    });
    expect(peerRes.status).toBe('committed');
    fs.writeFileSync(releaseMarker, 'go', 'utf8');

    const res = await txPromise;
    expect(res.status, res.errorMessage).toBe('committed');
    expect(res.retests).toBe(1);
    expect(res.casAttempts).toBe(2);

    const finalContent = fs.readFileSync(path.join(workspace, 'src/config.mjs'), 'utf8');
    expect(finalContent).toContain('export const TOP_SETTING = "peer-top";');
    expect(finalContent).toContain('export const BOTTOM_SETTING = "agent-bottom";');
    expect(fs.readdirSync(path.join(domainPath, 'forks'))).toHaveLength(0);
    assertDomainInvariants(domainPath);
  });

  it('S2: traps overlapping same-file edits as merge_conflict and cleans up all temporary forks', async () => {
    medium = await KernelMedium.open(workspace, { domainPath });
    const startedMarker = path.join(tempDir, 's2-started');
    const releaseMarker = path.join(tempDir, 's2-release');

    const txPromise = medium.vfs_tx({
      txId: 'tx-s2-conflict',
      isolated: true,
      mutations: [
        {
          kind: 'patch',
          path: 'src/config.mjs',
          oldText: 'export const TOP_SETTING = "v1";',
          newText: 'export const TOP_SETTING = "agent-conflict";',
        },
      ],
      branchCmd: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
        `const fs = require('fs'); fs.writeFileSync(${JSON.stringify(startedMarker)}, '1'); while (!fs.existsSync(${JSON.stringify(releaseMarker)})) {}`,
      )}`,
      gateCmd: 'true',
    });

    await waitForFile(startedMarker);
    await medium.vfs_tx({
      sessionId: 'peer',
      mutations: [
        {
          kind: 'patch',
          path: 'src/config.mjs',
          oldText: 'export const TOP_SETTING = "v1";',
          newText: 'export const TOP_SETTING = "peer-conflict";',
        },
      ],
    });
    fs.writeFileSync(releaseMarker, 'go', 'utf8');

    const res = await txPromise;
    expect(res.status).toBe('conflict');
    expect(res.conflicts?.some((c) => 'kind' in c && c.kind === 'merge_conflict' && c.path === 'src/config.mjs')).toBe(
      true,
    );
    expect(fs.readFileSync(path.join(workspace, 'src/config.mjs'), 'utf8')).toContain('peer-conflict');
    // Zero leaked worktrees!
    expect(fs.readdirSync(path.join(domainPath, 'forks'))).toHaveLength(0);
    assertDomainInvariants(domainPath);
  });

  it('S3: detects cross-file write skew via readSet overlap, retests against updated workspace, and rejects stale candidate', async () => {
    medium = await KernelMedium.open(workspace, { domainPath });
    const startedMarker = path.join(tempDir, 's3-started');
    const releaseMarker = path.join(tempDir, 's3-release');

    // Agent writes ONLY src/handler.mjs (disjoint from src/limits.mjs), while gate reads src/limits.mjs and expects batch=8 to succeed.
    const txPromise = medium.vfs_tx({
      txId: 'tx-s3-skew',
      isolated: true,
      mutations: [
        {
          kind: 'write',
          path: 'src/handler.mjs',
          content: [
            "import { MAX_ITEMS } from './limits.mjs';",
            'export const BATCH_SIZE = 8;',
            'export function checkBatch(n = BATCH_SIZE) { return n <= MAX_ITEMS; }',
            '',
          ].join('\n'),
        },
      ],
      branchCmd: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
        `const fs = require('fs'); fs.writeFileSync(${JSON.stringify(startedMarker)}, '1'); while (!fs.existsSync(${JSON.stringify(releaseMarker)})) {}`,
      )}`,
      gateCmd: `${JSON.stringify(process.execPath)} --input-type=module -e "import { checkBatch } from './src/handler.mjs'; if (!checkBatch()) process.exit(1);"`,
    });

    await waitForFile(startedMarker);
    // Peer lowers MAX_ITEMS from 10 to 5 in src/limits.mjs (disjoint from handler.mjs writeSet!)
    await medium.vfs_tx({
      sessionId: 'peer',
      mutations: [{ kind: 'write', path: 'src/limits.mjs', content: 'export const MAX_ITEMS = 5;\n' }],
    });
    fs.writeFileSync(releaseMarker, 'go', 'utf8');

    const res = await txPromise;
    expect(res.status).toBe('rolled_back');
    expect(res.retests).toBe(1);
    // Handler in main workspace MUST remain untouched (zero false acceptance!)
    expect(fs.readFileSync(path.join(workspace, 'src/handler.mjs'), 'utf8')).not.toContain('BATCH_SIZE = 8');
    expect(fs.readdirSync(path.join(domainPath, 'forks'))).toHaveLength(0);
    assertDomainInvariants(domainPath);
  });

  it('S5 & fail-closed unobserved: skips redundant retest on unrelated churn when tracked, forces retest when readTracking="off"', async () => {
    medium = await KernelMedium.open(workspace, { domainPath });
    const hasAtime = probeReadTracking(workspace) === 'atime';

    // Case A: Tracked mode + unrelated docs/README.md churn
    const startedA = path.join(tempDir, 's5a-started');
    const releaseA = path.join(tempDir, 's5a-release');
    const txA = medium.vfs_tx({
      txId: 'tx-s5-disjoint',
      isolated: true,
      mutations: [{ kind: 'write', path: 'src/new-feature.mjs', content: 'export const feature = 1;\n' }],
      branchCmd: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
        `const fs = require('fs'); fs.writeFileSync(${JSON.stringify(startedA)}, '1'); while (!fs.existsSync(${JSON.stringify(releaseA)})) {}`,
      )}`,
      gateCmd: `${JSON.stringify(process.execPath)} --input-type=module -e "import { feature } from './src/new-feature.mjs'; if (feature !== 1) process.exit(1);"`,
    });
    await waitForFile(startedA);
    await medium.vfs_tx({
      sessionId: 'peer',
      mutations: [{ kind: 'write', path: 'docs/README.md', content: '# Repo Docs v2\n' }],
    });
    fs.writeFileSync(releaseA, 'go', 'utf8');

    const resA = await txA;
    expect(resA.status, resA.errorMessage).toBe('committed');
    if (hasAtime || resA.readTrackingMode !== 'unobserved') {
      expect(resA.retests).toBe(0);
    }

    // Case B: readTracking='off' (unobserved) MUST fail closed and retest even on unrelated docs change!
    const startedB = path.join(tempDir, 's5b-started');
    const releaseB = path.join(tempDir, 's5b-release');
    const txB = medium.vfs_tx({
      txId: 'tx-s5-unobserved',
      isolated: true,
      readTracking: 'off',
      mutations: [{ kind: 'write', path: 'src/new-feature-2.mjs', content: 'export const feature2 = 2;\n' }],
      branchCmd: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
        `const fs = require('fs'); fs.writeFileSync(${JSON.stringify(startedB)}, '1'); while (!fs.existsSync(${JSON.stringify(releaseB)})) {}`,
      )}`,
      gateCmd: `${JSON.stringify(process.execPath)} --input-type=module -e "import { feature2 } from './src/new-feature-2.mjs'; if (feature2 !== 2) process.exit(1);"`,
    });
    await waitForFile(startedB);
    await medium.vfs_tx({
      sessionId: 'peer',
      mutations: [{ kind: 'write', path: 'docs/README.md', content: '# Repo Docs v3\n' }],
    });
    fs.writeFileSync(releaseB, 'go', 'utf8');

    const resB = await txB;
    expect(resB.status, resB.errorMessage).toBe('committed');
    expect(resB.readTrackingMode).toBe('unobserved');
    expect(resB.retests).toBe(1);
    assertDomainInvariants(domainPath);
  });

  it('S7: supervises companion serviceCmd with confirmed stop across retests and blocks publication as indeterminate when stop is unconfirmed', async () => {
    const port = await getFreePort();
    const serverScript = [
      "const fs = require('fs'), http = require('http');",
      "const ver = fs.readFileSync('version.txt', 'utf8').trim();",
      `http.createServer((_, res) => { res.writeHead(200); res.end('v' + ver); }).listen(${port}, '127.0.0.1');`,
    ].join(' ');
    const gateScript = [
      "const http = require('http');",
      'const deadline = Date.now() + 4000;',
      '(function poll() {',
      `  const req = http.get('http://127.0.0.1:${port}/', (res) => {`,
      "    let body = ''; res.on('data', (c) => body += c);",
      "    res.on('end', () => process.exit(body === 'v1' ? 0 : 1));",
      '  });',
      "  req.on('error', () => { if (Date.now() > deadline) process.exit(2); setTimeout(poll, 30); });",
      '})();',
    ].join(' ');

    // Part 1: Healthy driver stops Turn 1's v1 service cleanly so retest starts fresh v2 service and catches mismatch!
    medium = await KernelMedium.open(workspace, { domainPath });
    const started = path.join(tempDir, 's7-started');
    const release = path.join(tempDir, 's7-release');
    const txPromise = medium.vfs_tx({
      txId: 'tx-s7-service',
      isolated: true,
      mutations: [{ kind: 'write', path: 'src/client.mjs', content: 'export const expected = "v1";\n' }],
      branchCmd: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
        `const fs = require('fs'); fs.writeFileSync(${JSON.stringify(started)}, '1'); while (!fs.existsSync(${JSON.stringify(release)})) {}`,
      )}`,
      serviceCmd: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(serverScript)}`,
      gateCmd: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(gateScript)}`,
    });

    await waitForFile(started);
    // Peer bumps version.txt to 2 while tx-s7-service is running!
    await medium.vfs_tx({
      sessionId: 'peer',
      mutations: [{ kind: 'write', path: 'version.txt', content: '2\n' }],
    });
    fs.writeFileSync(release, 'go', 'utf8');

    const s7Res = await txPromise;
    expect(s7Res.status).toBe('rolled_back');
    expect(s7Res.retests).toBe(1);
    expect(fs.existsSync(path.join(workspace, 'src/client.mjs'))).toBe(false);
    await medium.close();
    medium = undefined;

    // Part 2: Adversarial unconfirmed service stop MUST block publication as indeterminate even though gateCmd exited 0!
    const domainPath2 = path.join(tempDir, 'domain-s7-indet');
    const baseDriver: PlatformDriver = ReaperPlatformDriver.isAvailable()
      ? new ReaperPlatformDriver()
      : new NodePlatformDriver();
    const leakedIdentities: ProcessIdentity[] = [];
    const faultDriver: PlatformDriver = {
      name: baseDriver.name,
      capabilities: baseDriver.capabilities,
      spawn: async (cmd: StructuredCommand, opts) => {
        const handle = await baseDriver.spawn(cmd, opts);
        if (cmd.args.some((a) => a.includes('createServer'))) {
          leakedIdentities.push(handle.identity);
        }
        return handle;
      },
      terminate: async (identity: ProcessIdentity, graceMs: number): Promise<StopProcessResult> => {
        if (leakedIdentities.some((id) => id.pid === identity.pid)) {
          return {
            stopped: 'not_stopped',
            scope: 'process_group',
            residualPids: [identity.pid],
            errorDetails: 'simulated leaked daemon',
          };
        }
        return baseDriver.terminate(identity, graceMs);
      },
      verifyIdentity: (id) => baseDriver.verifyIdentity(id),
      ...(baseDriver.settleTree ? { settleTree: (id, ms) => baseDriver.settleTree!(id, ms) } : {}),
    };

    // Reset version.txt back to 1 so gateCmd exits 0
    fs.writeFileSync(path.join(workspace, 'version.txt'), '1\n', 'utf8');
    medium = await KernelMedium.open(workspace, { domainPath: domainPath2, driver: faultDriver });
    try {
      const indetTx = await medium.vfs_tx({
        txId: 'tx-s7-unconfirmed',
        isolated: true,
        mutations: [{ kind: 'write', path: 'src/must-not-publish.mjs', content: 'export const x = 1;\n' }],
        serviceCmd: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(serverScript)}`,
        gateCmd: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(gateScript)}`,
      });
      expect(indetTx.status).toBe('indeterminate');
      expect(indetTx.indeterminateOpId).toBe('tx-s7-unconfirmed:initial:svc');
      // MUST NOT publish when service stop was unconfirmed!
      expect(fs.existsSync(path.join(workspace, 'src/must-not-publish.mjs'))).toBe(false);
    } finally {
      for (const id of leakedIdentities) {
        await baseDriver.terminate(id, 500).catch(() => {});
      }
    }
  });

  it('traps conflicting staged index changes (DirtyWorkspace) while preserving staged state', async () => {
    medium = await KernelMedium.open(workspace, { domainPath });
    fs.writeFileSync(path.join(workspace, 'src/limits.mjs'), 'export const MAX_ITEMS = 99;\n', 'utf8');
    execFileSync('git', ['add', 'src/limits.mjs'], { cwd: workspace });

    const res = await medium.vfs_tx({
      txId: 'tx-dirty-staged',
      isolated: true,
      mutations: [{ kind: 'write', path: 'src/limits.mjs', content: 'export const MAX_ITEMS = 42;\n' }],
      gateCmd: 'true',
    });
    expect(res.status).toBe('conflict');
    expect(res.conflicts?.some((c) => 'kind' in c && c.kind === 'dirty_workspace' && c.path === 'src/limits.mjs')).toBe(
      true,
    );
    expect(fs.readFileSync(path.join(workspace, 'src/limits.mjs'), 'utf8')).toContain('99');
    expect(fs.readdirSync(path.join(domainPath, 'forks'))).toHaveLength(0);
    assertDomainInvariants(domainPath);
  });

  it('handles true concurrent Promise.all CAS writeback on disjoint hunks of the same file with zero lost updates', async () => {
    medium = await KernelMedium.open(workspace, { domainPath });
    const [txA, txB] = await Promise.all([
      medium.vfs_tx({
        sessionId: 'agent-a',
        txId: 'tx-race-top',
        isolated: true,
        mutations: [
          {
            kind: 'patch',
            path: 'src/config.mjs',
            oldText: 'export const TOP_SETTING = "v1";',
            newText: 'export const TOP_SETTING = "from-a";',
          },
        ],
        gateCmd: `${JSON.stringify(process.execPath)} --input-type=module -e "import * as c from './src/config.mjs'; if (c.TOP_SETTING !== 'from-a') process.exit(1);"`,
      }),
      medium.vfs_tx({
        sessionId: 'agent-b',
        txId: 'tx-race-bottom',
        isolated: true,
        mutations: [
          {
            kind: 'patch',
            path: 'src/config.mjs',
            oldText: 'export const BOTTOM_SETTING = "v1";',
            newText: 'export const BOTTOM_SETTING = "from-b";',
          },
        ],
        gateCmd: `${JSON.stringify(process.execPath)} --input-type=module -e "import * as c from './src/config.mjs'; if (c.BOTTOM_SETTING !== 'from-b') process.exit(1);"`,
      }),
    ]);

    expect(txA.status, txA.errorMessage).toBe('committed');
    expect(txB.status, txB.errorMessage).toBe('committed');

    const finalContent = fs.readFileSync(path.join(workspace, 'src/config.mjs'), 'utf8');
    expect(finalContent).toContain('export const TOP_SETTING = "from-a";');
    expect(finalContent).toContain('export const BOTTOM_SETTING = "from-b";');
    expect(fs.readdirSync(path.join(domainPath, 'forks'))).toHaveLength(0);
    assertDomainInvariants(domainPath);
  });

  it('S8: preserves retest evidence when mid-retest concurrent churn is disjoint from effective read/write sets', async () => {
    medium = await KernelMedium.open(workspace, { domainPath });
    const hasAtime = probeReadTracking(workspace) === 'atime';
    const branchStarted = path.join(tempDir, 's8-branch-started');
    const branchRelease = path.join(tempDir, 's8-branch-release');
    const gateCountFile = path.join(tempDir, 's8-gate-count');
    const retestStarted = path.join(tempDir, 's8-retest-started');
    const retestRelease = path.join(tempDir, 's8-retest-release');

    const gateScript = [
      "import fs from 'node:fs';",
      `const count = fs.existsSync(${JSON.stringify(gateCountFile)}) ? Number(fs.readFileSync(${JSON.stringify(gateCountFile)}, 'utf8')) + 1 : 1;`,
      `fs.writeFileSync(${JSON.stringify(gateCountFile)}, String(count));`,
      `if (count === 2) { fs.writeFileSync(${JSON.stringify(retestStarted)}, '1'); while (!fs.existsSync(${JSON.stringify(retestRelease)})) {} }`,
      "const c = await import('./src/config.mjs');",
      "if (c.BOTTOM_SETTING !== 's8-bottom') process.exit(1);",
    ].join(' ');

    const txPromise = medium.vfs_tx({
      txId: 'tx-s8-mid-retest',
      isolated: true,
      mutations: [
        {
          kind: 'patch',
          path: 'src/config.mjs',
          oldText: 'export const BOTTOM_SETTING = "v1";',
          newText: 'export const BOTTOM_SETTING = "s8-bottom";',
        },
      ],
      branchCmd: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
        `const fs = require('fs'); fs.writeFileSync(${JSON.stringify(branchStarted)}, '1'); while (!fs.existsSync(${JSON.stringify(branchRelease)})) {}`,
      )}`,
      gateCmd: `${JSON.stringify(process.execPath)} --input-type=module -e ${JSON.stringify(gateScript)}`,
    });

    // Step 1: Peer modifies top of src/config.mjs while initial branchCmd runs -> forces retest #1
    await waitForFile(branchStarted);
    await medium.vfs_tx({
      sessionId: 'peer-1',
      mutations: [
        {
          kind: 'patch',
          path: 'src/config.mjs',
          oldText: 'export const TOP_SETTING = "v1";',
          newText: 'export const TOP_SETTING = "s8-top";',
        },
      ],
    });
    fs.writeFileSync(branchRelease, 'go', 'utf8');

    // Step 2: While retest #1 is running, peer-2 edits unrelated docs/README.md
    await waitForFile(retestStarted);
    await medium.vfs_tx({
      sessionId: 'peer-2',
      mutations: [{ kind: 'write', path: 'docs/README.md', content: '# Updated during retest\n' }],
    });
    fs.writeFileSync(retestRelease, 'go', 'utf8');

    const res = await txPromise;
    expect(res.status, res.errorMessage).toBe('committed');
    if (hasAtime || res.readTrackingMode !== 'unobserved') {
      // Disjoint mid-retest churn MUST NOT trigger a redundant 2nd retest!
      expect(res.retests).toBe(1);
      expect(res.casAttempts).toBe(2);
    }
    const finalConfig = fs.readFileSync(path.join(workspace, 'src/config.mjs'), 'utf8');
    expect(finalConfig).toContain('s8-top');
    expect(finalConfig).toContain('s8-bottom');
    expect(fs.readFileSync(path.join(workspace, 'docs/README.md'), 'utf8')).toContain('Updated during retest');
    assertDomainInvariants(domainPath);
  });

  it('cleans up conflicted worktrees in strict mode and surfaces indeterminate gate honesty in direct vfs_tx', async () => {
    medium = await KernelMedium.open(workspace, { domainPath });
    const started = path.join(tempDir, 'strict-started');
    const release = path.join(tempDir, 'strict-release');

    const strictTx = medium.vfs_tx({
      txId: 'tx-strict-clean',
      isolated: true,
      mergeStrategy: 'strict',
      mutations: [{ kind: 'write', path: 'src/limits.mjs', content: 'export const MAX_ITEMS = 11;\n' }],
      branchCmd: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
        `const fs = require('fs'); fs.writeFileSync(${JSON.stringify(started)}, '1'); while (!fs.existsSync(${JSON.stringify(release)})) {}`,
      )}`,
    });
    await waitForFile(started);
    await medium.vfs_tx({
      sessionId: 'peer',
      mutations: [{ kind: 'write', path: 'src/limits.mjs', content: 'export const MAX_ITEMS = 22;\n' }],
    });
    fs.writeFileSync(release, 'go', 'utf8');

    const strictRes = await strictTx;
    expect(strictRes.status).toBe('conflict');
    // Previously leaked forks/tx-strict-clean forever!
    expect(fs.readdirSync(path.join(domainPath, 'forks'))).toHaveLength(0);
    await medium.close();
    medium = undefined;

    // Direct vfs_tx whose gate times out with unconfirmed stop MUST report indeterminate (never rolled_back!)
    const domainPath2 = path.join(tempDir, 'domain-direct-indet');
    const baseDriver: PlatformDriver = ReaperPlatformDriver.isAvailable()
      ? new ReaperPlatformDriver()
      : new NodePlatformDriver();
    const stuckIds: ProcessIdentity[] = [];
    const faultDriver: PlatformDriver = {
      name: baseDriver.name,
      capabilities: baseDriver.capabilities,
      spawn: async (cmd, opts) => {
        const handle = await baseDriver.spawn(cmd, opts);
        stuckIds.push(handle.identity);
        return handle;
      },
      terminate: async (identity): Promise<StopProcessResult> => ({
        stopped: 'not_stopped',
        scope: 'process_group',
        residualPids: [identity.pid],
        errorDetails: 'simulated stuck gate',
      }),
      verifyIdentity: (id) => baseDriver.verifyIdentity(id),
      ...(baseDriver.settleTree ? { settleTree: (id, ms) => baseDriver.settleTree!(id, ms) } : {}),
    };

    medium = await KernelMedium.open(workspace, { domainPath: domainPath2, driver: faultDriver });
    try {
      const directRes = await medium.vfs_tx({
        txId: 'tx-direct-indet',
        mutations: [{ kind: 'write', path: 'src/direct-test.mjs', content: 'export const d = 1;\n' }],
        gateCmd: `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 10000)"`,
        gateTimeoutMs: 120,
      });
      expect(directRes.status).toBe('indeterminate');
      expect(directRes.indeterminateOpId).toBe('tx-direct-indet:gate');
      // Indeterminate direct gate MUST durably retain workspace:write lease until adjudicated!
      expect(medium.domain.getResourceOwner(`workspace:write:${workspace}`)).toBe('tx-direct-indet:gate');
      for (const id of stuckIds.splice(0)) {
        await baseDriver.terminate(id, 500).catch(() => {});
      }
      await medium.adjudicate({
        opId: 'tx-direct-indet:gate',
        verdict: 'confirmed_stopped',
        actor: 'test-operator',
      });
      expect(medium.domain.getResourceOwner(`workspace:write:${workspace}`)).toBeUndefined();
      assertDomainInvariants(domainPath2);
    } finally {
      for (const id of stuckIds) {
        await baseDriver.terminate(id, 500).catch(() => {});
      }
    }
    assertDomainInvariants(domainPath);
  });

  it('encodes opaque traversal txIds safely inside forksDir and preserves TX_COMMITTING crash replay compatibility', async () => {
    medium = await KernelMedium.open(workspace, { domainPath });
    const hostileTxId = '../../escape/../../opaque-tx';
    const outsideFork = path.resolve(domainPath, 'forks', hostileTxId);

    const res = await medium.vfs_tx({
      txId: hostileTxId,
      isolated: true,
      mutations: [{ kind: 'write', path: 'src/opaque.mjs', content: 'export const opaque = true;\n' }],
      gateCmd: 'test -f src/opaque.mjs',
    });
    expect(res.status, res.errorMessage).toBe('committed');
    expect(fs.existsSync(outsideFork)).toBe(false);
    expect(fs.readFileSync(path.join(workspace, 'src/opaque.mjs'), 'utf8')).toContain('opaque = true');

    // Verify TX_COMMITTING recorded by CAS writeback carries WorkspaceTransactions-compatible effects & isolationVersion
    const committingEvents = medium.domain
      .getStore()
      .getJournalEvents(medium.domain.domainId, 0, Number.MAX_SAFE_INTEGER, ['TX_COMMITTING']);
    expect(committingEvents.length).toBeGreaterThanOrEqual(1);
    const payload = committingEvents[committingEvents.length - 1]!.payload as Record<string, any>;
    expect(payload.isolationVersion).toBe(1);
    expect(payload.effects).toBeDefined();
    expect(payload.effects.workspaceIndex?.schemaVersion).toBe('xio/workspace-index/1');
    expect(payload.effects.writeSet).toEqual([{ status: 'A', path: 'src/opaque.mjs' }]);
    assertDomainInvariants(domainPath);
  });

  it('recovers cleanly from a real SIGKILL mid-apply after TX_COMMITTING (3-way merge + opaque txId + symlinked domainPath + prune)', async () => {
    const rawDomainPath = path.join('/tmp', `xio-sigkill-tx-${process.pid}-${Date.now()}`);
    fs.mkdirSync(rawDomainPath, { recursive: true });
    const opaqueTxId = '../../opaque/sigkill-tx';
    const distIndexUrl = new URL('../../dist/index.js', import.meta.url).href;
    const workerScript = path.join(tempDir, 'sigkill-tx-worker.mjs');
    const branchScript = path.join(tempDir, 'sigkill-branch.cjs');

    // Peer edits TOP of src/config.mjs while agent edits BOTTOM of src/config.mjs and adds src/second.mjs -> forces 3-way merge + redoRoot
    fs.writeFileSync(
      branchScript,
      [
        "const fs = require('fs');",
        `const p = ${JSON.stringify(path.join(workspace, 'src/config.mjs'))};`,
        `fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace('TOP_SETTING = "v1"', 'TOP_SETTING = "peer-before-crash"'));`,
      ].join('\n'),
      'utf8',
    );

    // Worker injects a real SIGKILL on the 2nd atomic renameSync inside workspaceRoot (AFTER TX_COMMITTING & after file #1 is applied!)
    fs.writeFileSync(
      workerScript,
      [
        "import fs from 'node:fs';",
        `import { KernelMedium } from ${JSON.stringify(distIndexUrl)};`,
        `const workspace = ${JSON.stringify(workspace)};`,
        `const origRename = fs.renameSync;`,
        `let workspaceRenames = 0;`,
        `fs.renameSync = function (oldPath, newPath) {`,
        `  if (String(newPath).startsWith(workspace + '/')) {`,
        `    workspaceRenames += 1;`,
        `    if (workspaceRenames === 2) {`,
        `      process.kill(process.pid, 'SIGKILL');`,
        `    }`,
        `  }`,
        `  return origRename.call(this, oldPath, newPath);`,
        `};`,
        `const m = await KernelMedium.open(workspace, { domainPath: ${JSON.stringify(rawDomainPath)} });`,
        `await m.vfs_tx({`,
        `  txId: ${JSON.stringify(opaqueTxId)},`,
        `  isolated: true,`,
        `  mutations: [`,
        `    { kind: 'patch', path: 'src/config.mjs', oldText: 'BOTTOM_SETTING = "v1"', newText: 'BOTTOM_SETTING = "agent-merged"' },`,
        `    { kind: 'write', path: 'src/zz-second.mjs', content: 'export const second = 2;\\n' },`,
        `  ],`,
        `  branchCmd: ${JSON.stringify(`${JSON.stringify(process.execPath)} ${JSON.stringify(branchScript)}`)},`,
        `  gateCmd: 'true',`,
        `});`,
      ].join('\n'),
      'utf8',
    );

    const child = spawn(process.execPath, [workerScript], { cwd: workspace, stdio: 'pipe' });
    const exitInfo = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    expect(exitInfo.signal).toBe('SIGKILL');
    // File #1 was applied before SIGKILL; file #2 was interrupted!
    expect(fs.readFileSync(path.join(workspace, 'src/config.mjs'), 'utf8')).toContain('agent-merged');
    expect(fs.existsSync(path.join(workspace, 'src/zz-second.mjs'))).toBe(false);

    try {
      medium = await KernelMedium.open(workspace, { domainPath: rawDomainPath });
      // 1. Isolation barrier MUST be rebuilt from TX_COMMITTING and visible in observe()!
      expect(medium.domain.getResourceOwner(`workspace:write:${workspace}`)).toBe(`${opaqueTxId}:apply`);
      const obs = await medium.observe();
      expect(obs.pendingTransactions?.some((t) => t.txId === opaqueTxId && t.status === 'committing')).toBe(true);

      // 2. prune({ maxAgeMs: 0 }) MUST preserve BOTH forkPath and redoRoot while TX_COMMITTING is unfinished!
      const forksBefore = fs.readdirSync(path.join(rawDomainPath, 'forks'));
      expect(forksBefore.length).toBe(2);
      medium.prune({ maxAgeMs: 0 });
      const forksAfterPrune = fs.readdirSync(path.join(rawDomainPath, 'forks'));
      expect(forksAfterPrune.length).toBe(2);

      // 3. Replaying via commitWorkspaceTransaction completes the interrupted commit losslessly!
      const replayed = await medium.supervisor.commitWorkspaceTransaction(opaqueTxId);
      expect(replayed.status).toBe('committed');
      const finalConfig = fs.readFileSync(path.join(workspace, 'src/config.mjs'), 'utf8');
      expect(finalConfig).toContain('peer-before-crash');
      expect(finalConfig).toContain('agent-merged');
      expect(fs.readFileSync(path.join(workspace, 'src/zz-second.mjs'), 'utf8')).toContain('second = 2');
      expect(medium.domain.getResourceOwner(`workspace:write:${workspace}`)).toBeUndefined();

      // 4. Subsequent prune cleans up the redo directory and new writes succeed!
      medium.prune({ maxAgeMs: 0 });
      expect(fs.readdirSync(path.join(rawDomainPath, 'forks'))).toHaveLength(0);
      const nextTx = await medium.vfs_tx({
        txId: 'tx-after-recovery',
        mutations: [{ kind: 'write', path: 'src/post-recovery.mjs', content: 'export const ok = true;\n' }],
      });
      expect(nextTx.status).toBe('committed');
      assertDomainInvariants(rawDomainPath);
    } finally {
      if (medium) {
        await medium.close();
        medium = undefined;
      }
      fs.rmSync(rawDomainPath, { recursive: true, force: true });
    }
  });

  it('reports status="indeterminate" (never rolled_back) when apply fails after TX_COMMITTING', async () => {
    medium = await KernelMedium.open(workspace, { domainPath });
    const roDir = path.join(workspace, 'zz-readonly');
    fs.mkdirSync(roDir);
    fs.writeFileSync(path.join(roDir, 'keep.txt'), 'k\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: workspace });
    execFileSync('git', ['commit', '-q', '-m', 'add ro dir'], { cwd: workspace });

    const res = await medium.vfs_tx({
      txId: 'tx-apply-barrier',
      isolated: true,
      mutations: [
        { kind: 'write', path: 'src/limits.mjs', content: 'export const MAX_ITEMS = 77;\n' },
        { kind: 'write', path: 'zz-readonly/blocked.txt', content: 'blocked\n' },
      ],
      branchCmd: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`require('fs').chmodSync(${JSON.stringify(roDir)}, 0o555)`)}`,
      gateCmd: 'true',
    });
    fs.chmodSync(roDir, 0o755);

    expect(res.status).toBe('indeterminate');
    expect(res.indeterminateOpId).toBe('tx-apply-barrier:apply');
    expect(medium.domain.getResourceOwner(`workspace:write:${workspace}`)).toBe('tx-apply-barrier:apply');
    const obs = await medium.observe();
    expect(obs.pendingTransactions?.some((t) => t.txId === 'tx-apply-barrier')).toBe(true);

    // Fix permissions -> replay finishes cleanly
    const finished = await medium.supervisor.commitWorkspaceTransaction('tx-apply-barrier');
    expect(finished.status).toBe('committed');
    expect(fs.readFileSync(path.join(workspace, 'zz-readonly/blocked.txt'), 'utf8')).toBe('blocked\n');
    assertDomainInvariants(domainPath);
  });

  it('exercises VFS read-tracking mode end-to-end (disjoint skip, read-set retest, shimLoaded:false & unobservedExecs fail-closed, serviceCmd downgrade)', async () => {
    const baseDriver = new NodePlatformDriver();
    let nextEventsFactory: (cwd: string) => VfsSyscallEvents = () => ({
      reads: [],
      listedDirs: [],
      writes: [],
      deletes: [],
      denials: [],
      shellExecs: [],
      shimLoaded: true,
    });
    const eventsByPid = new Map<number, VfsSyscallEvents>();

    const vfsDriver: PlatformDriver = {
      name: 'mock-vfs-driver',
      capabilities: { ...baseDriver.capabilities, vfsTracing: true },
      spawn: async (cmd, opts) => {
        const handle = await baseDriver.spawn(cmd, { ...opts, vfsTrace: false });
        if (opts?.vfsTrace && cmd.cwd) {
          eventsByPid.set(handle.identity.pid, nextEventsFactory(cmd.cwd));
        }
        return handle;
      },
      terminate: (id, g) => baseDriver.terminate(id, g),
      verifyIdentity: (id) => baseDriver.verifyIdentity(id),
      consumeVfsEvents: (id) => {
        const ev = eventsByPid.get(id.pid);
        eventsByPid.delete(id.pid);
        return ev;
      },
    };

    medium = await KernelMedium.open(workspace, { domainPath, driver: vfsDriver });

    // Case 1: shimLoaded=true, reads only src/vfs-new.mjs while peer edits docs/README.md -> disjoint, 0 retests!
    nextEventsFactory = (cwd) => ({
      reads: [path.join(cwd, 'src/vfs-new.mjs')],
      listedDirs: [],
      writes: [],
      deletes: [],
      denials: [],
      shellExecs: [],
      shimLoaded: true,
    });
    const r1 = await medium.vfs_tx({
      txId: 'tx-vfs-disjoint',
      isolated: true,
      readTracking: 'vfs',
      mutations: [{ kind: 'write', path: 'src/vfs-new.mjs', content: 'export const v = 1;\n' }],
      branchCmd: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`require('fs').writeFileSync(${JSON.stringify(path.join(workspace, 'docs/README.md'))}, '# peer vfs 1\\n')`)}`,
      gateCmd: 'true',
    });
    expect(r1.status, r1.errorMessage).toBe('committed');
    expect(r1.readTrackingMode).toBe('vfs');
    expect(r1.retests).toBe(0);

    // Case 2: shimLoaded=true, reads src/limits.mjs while peer modifies src/limits.mjs -> forces retest!
    nextEventsFactory = (cwd) => ({
      reads: [path.join(cwd, 'src/limits.mjs')],
      listedDirs: [],
      writes: [],
      deletes: [],
      denials: [],
      shellExecs: [],
      shimLoaded: true,
    });
    const r2 = await medium.vfs_tx({
      txId: 'tx-vfs-overlap',
      isolated: true,
      readTracking: 'vfs',
      mutations: [{ kind: 'write', path: 'src/vfs-handler.mjs', content: 'export const h = 1;\n' }],
      branchCmd: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`require('fs').writeFileSync(${JSON.stringify(path.join(workspace, 'src/limits.mjs'))}, 'export const MAX_ITEMS = 3;\\n')`)}`,
      gateCmd: 'true',
    });
    expect(r2.status, r2.errorMessage).toBe('committed');
    expect(r2.readTrackingMode).toBe('vfs');
    expect(r2.retests).toBe(1);

    // Case 3: shimLoaded=false -> degrades fail-closed to unobserved and forces retest even on unrelated docs change!
    nextEventsFactory = () => ({
      reads: [],
      listedDirs: [],
      writes: [],
      deletes: [],
      denials: [],
      shellExecs: [],
      shimLoaded: false,
    });
    const r3 = await medium.vfs_tx({
      txId: 'tx-vfs-no-shim',
      isolated: true,
      readTracking: 'vfs',
      mutations: [{ kind: 'write', path: 'src/vfs-3.mjs', content: 'export const x = 3;\n' }],
      branchCmd: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`require('fs').writeFileSync(${JSON.stringify(path.join(workspace, 'docs/README.md'))}, '# peer vfs 3\\n')`)}`,
      gateCmd: 'true',
    });
    expect(r3.status, r3.errorMessage).toBe('committed');
    expect(r3.readTrackingMode).toBe('unobserved');
    expect(r3.retests).toBe(1);

    // Case 4: unobservedExecs non-empty (e.g. static ELF) -> degrades fail-closed to unobserved and forces retest!
    nextEventsFactory = (cwd) => ({
      reads: [path.join(cwd, 'src/vfs-4.mjs')],
      listedDirs: [],
      writes: [],
      deletes: [],
      denials: [],
      shellExecs: [],
      shimLoaded: true,
      unobservedExecs: ['/usr/local/bin/static-helper'],
    });
    const r4 = await medium.vfs_tx({
      txId: 'tx-vfs-static',
      isolated: true,
      readTracking: 'vfs',
      mutations: [{ kind: 'write', path: 'src/vfs-4.mjs', content: 'export const x = 4;\n' }],
      branchCmd: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`require('fs').writeFileSync(${JSON.stringify(path.join(workspace, 'docs/README.md'))}, '# peer vfs 4\\n')`)}`,
      gateCmd: 'true',
    });
    expect(r4.status, r4.errorMessage).toBe('committed');
    expect(r4.readTrackingMode).toBe('unobserved');
    expect(r4.retests).toBe(1);

    // Case 5: serviceCmd present -> automatically avoids vfs (degrades to atime or unobserved)
    const r5 = await medium.vfs_tx({
      txId: 'tx-vfs-svc-downgrade',
      isolated: true,
      mutations: [{ kind: 'write', path: 'src/vfs-5.mjs', content: 'export const x = 5;\n' }],
      serviceCmd: `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 10000)"`,
      gateCmd: 'true',
    });
    expect(r5.status, r5.errorMessage).toBe('committed');
    expect(r5.readTrackingMode).not.toBe('vfs');
    assertDomainInvariants(domainPath);
  });

  it('handles boundary file types (binary, dangling symlinks, symlink vs regular conflict, chmod +x, dir-to-file, subdir workspace, retry cap & duplicate txId)', async () => {
    medium = await KernelMedium.open(workspace, { domainPath });

    // 1. Dangling symlink preserved + binary file committed verbatim
    const binPayload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0xff]);
    const binTx = await medium.vfs_tx({
      txId: 'tx-bin-and-sym',
      isolated: true,
      branchCmd: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
        `const fs = require('fs'); fs.writeFileSync('src/icon.bin', Buffer.from([0x89,0x50,0x4e,0x47,0x00,0x01,0x02,0xff])); fs.symlinkSync('./missing-target', 'src/dangling');`,
      )}`,
      gateCmd: 'test -L src/dangling',
    });
    expect(binTx.status, binTx.errorMessage).toBe('committed');
    expect(fs.readFileSync(path.join(workspace, 'src/icon.bin')).equals(binPayload)).toBe(true);
    expect(fs.lstatSync(path.join(workspace, 'src/dangling')).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(path.join(workspace, 'src/dangling'))).toBe('./missing-target');

    // 2. Concurrent binary conflict rejected cleanly
    const binConflict = await medium.vfs_tx({
      txId: 'tx-bin-conflict',
      isolated: true,
      branchCmd: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
        `const fs = require('fs'); fs.writeFileSync('src/icon.bin', Buffer.from([0x00,0xaa,0xbb])); fs.writeFileSync(${JSON.stringify(path.join(workspace, 'src/icon.bin'))}, Buffer.from([0x00,0xcc,0xdd]));`,
      )}`,
      gateCmd: 'true',
    });
    expect(binConflict.status).toBe('conflict');
    expect(binConflict.conflicts?.some((c) => 'kind' in c && c.kind === 'merge_conflict' && c.path === 'src/icon.bin')).toBe(true);

    // 3. Peer symlink vs agent regular file with IDENTICAL text MUST conflict (never silently overwrite symlink!)
    const symConflict = await medium.vfs_tx({
      txId: 'tx-sym-vs-reg',
      isolated: true,
      mutations: [{ kind: 'write', path: 'src/collide', content: './same-target' }],
      branchCmd: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
        `require('fs').symlinkSync('./same-target', ${JSON.stringify(path.join(workspace, 'src/collide'))});`,
      )}`,
      gateCmd: 'true',
    });
    expect(symConflict.status).toBe('conflict');
    expect(fs.lstatSync(path.join(workspace, 'src/collide')).isSymbolicLink()).toBe(true);

    // 4. Peer chmod +x preserved across 3-way merge
    const configPath = path.join(workspace, 'src/config.mjs');
    const chmodRes = await medium.vfs_tx({
      txId: 'tx-chmod-preserve',
      isolated: true,
      mutations: [
        {
          kind: 'patch',
          path: 'src/config.mjs',
          oldText: 'BOTTOM_SETTING = "v1"',
          newText: 'BOTTOM_SETTING = "chmod-merged"',
        },
      ],
      branchCmd: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`require('fs').chmodSync(${JSON.stringify(configPath)}, 0o755)`)}`,
      gateCmd: 'true',
    });
    expect(chmodRes.status, chmodRes.errorMessage).toBe('committed');
    expect((fs.lstatSync(configPath).mode & 0o777).toString(8)).toBe('755');

    // 5. Directory replaced by regular file
    fs.mkdirSync(path.join(workspace, 'dir2file'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'dir2file/inner.txt'), 'inner\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: workspace });
    execFileSync('git', ['commit', '-q', '-m', 'add dir2file'], { cwd: workspace });
    const dir2file = await medium.vfs_tx({
      txId: 'tx-dir-to-file',
      isolated: true,
      branchCmd: "rm -rf dir2file && printf 'file-now' > dir2file",
      gateCmd: 'test -f dir2file',
    });
    expect(dir2file.status, dir2file.errorMessage).toBe('committed');
    expect(fs.lstatSync(path.join(workspace, 'dir2file')).isFile()).toBe(true);
    expect(fs.readFileSync(path.join(workspace, 'dir2file'), 'utf8')).toBe('file-now');

    // 6. maxCasAttempts exhaustion skips doomed final retest and leaks zero forks/refs
    const countFile = path.join(tempDir, 'cap-runs');
    const gatePath = path.join(tempDir, 'cap-gate.cjs');
    fs.writeFileSync(
      gatePath,
      [
        "const fs = require('fs');",
        `const n = fs.existsSync(${JSON.stringify(countFile)}) ? Number(fs.readFileSync(${JSON.stringify(countFile)}, 'utf8')) + 1 : 1;`,
        `fs.writeFileSync(${JSON.stringify(countFile)}, String(n));`,
        `fs.readFileSync('version.txt', 'utf8');`,
        `fs.writeFileSync(${JSON.stringify(path.join(workspace, 'version.txt'))}, 'churn-' + n + '\\n');`,
      ].join('\n'),
      'utf8',
    );
    const exhausted = await medium.vfs_tx({
      txId: 'tx-cap-exhaust',
      isolated: true,
      maxCasAttempts: 2,
      mutations: [{ kind: 'write', path: 'src/never.mjs', content: 'export const n = 1;\n' }],
      gateCmd: `${JSON.stringify(process.execPath)} ${JSON.stringify(gatePath)}`,
    });
    expect(exhausted.status).toBe('conflict');
    expect(exhausted.casAttempts).toBe(2);
    expect(exhausted.retests).toBe(1);
    expect(Number(fs.readFileSync(countFile, 'utf8'))).toBe(2);
    expect(fs.readdirSync(path.join(domainPath, 'forks'))).toHaveLength(0);
    const lingeringRefs = execFileSync('git', ['for-each-ref', 'refs/xioflow/'], { cwd: workspace, encoding: 'utf8' }).trim();
    expect(lingeringRefs).toBe('');

    // 7. Reusing an existing txId is cleanly rejected
    const dupRes = await medium.vfs_tx({
      txId: 'tx-bin-and-sym',
      isolated: true,
      mutations: [{ kind: 'write', path: 'src/dup.mjs', content: 'export const dup = 1;\n' }],
      gateCmd: 'true',
    });
    expect(dupRes.status).toBe('rolled_back');
    expect(dupRes.errorMessage).toContain('already exists');

    await medium.close();
    medium = undefined;

    // 8. Subdirectory workspace (workspaceRoot !== repoRoot) 3-way merge + commit
    const subWorkspace = path.join(workspace, 'packages/app');
    fs.mkdirSync(subWorkspace, { recursive: true });
    fs.writeFileSync(path.join(subWorkspace, 'mod.mjs'), 'export const A = 1;\n\nexport const B = 2;\n\nexport const C = 3;\n\nexport const D = 4;\n\nexport const E = 5;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: workspace });
    execFileSync('git', ['commit', '-q', '-m', 'add subdir workspace'], { cwd: workspace });
    const subDomain = path.join(tempDir, 'sub-domain');
    medium = await KernelMedium.open(subWorkspace, { domainPath: subDomain });
    const subRes = await medium.vfs_tx({
      txId: 'tx-subdir-merge',
      isolated: true,
      mutations: [{ kind: 'patch', path: 'mod.mjs', oldText: 'export const E = 5;', newText: 'export const E = 50;' }],
      branchCmd: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
        `const fs = require('fs'), p = ${JSON.stringify(path.join(subWorkspace, 'mod.mjs'))}; fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace('export const A = 1;', 'export const A = 10;'));`,
      )}`,
      gateCmd: `${JSON.stringify(process.execPath)} --input-type=module -e "import * as m from './mod.mjs'; if (m.E !== 50) process.exit(1);"`,
    });
    expect(subRes.status, subRes.errorMessage).toBe('committed');
    const subFinal = fs.readFileSync(path.join(subWorkspace, 'mod.mjs'), 'utf8');
    expect(subFinal).toContain('export const A = 10;');
    expect(subFinal).toContain('export const E = 50;');
    expect(fs.readdirSync(path.join(subDomain, 'forks'))).toHaveLength(0);
    assertDomainInvariants(subDomain);
    assertDomainInvariants(domainPath);
  });

  it('guards against symlink escape in req.mutations (cas, strict, direct) and protects strict-mode opaque txId & indeterminate forks', async () => {
    const outsideDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xio-sym-outside-')));
    const outsideFile = path.join(outsideDir, 'secret.txt');
    const outsideNewFile = path.join(outsideDir, 'created.txt');
    fs.writeFileSync(outsideFile, 'ORIGINAL_OUTSIDE\n', 'utf8');

    try {
      // Commit both outside-escaping symlinks and intra-repo symlinks so forks inherit them cleanly
      fs.symlinkSync(outsideFile, path.join(workspace, 'escape-file-link.txt'));
      fs.symlinkSync(outsideDir, path.join(workspace, 'escape-dir-link'));
      fs.symlinkSync(outsideNewFile, path.join(workspace, 'escape-dangling-link.txt'));
      fs.symlinkSync('version.txt', path.join(workspace, 'internal-file-link.txt'));
      fs.symlinkSync('src', path.join(workspace, 'internal-dir-link'));
      execFileSync(
        'git',
        [
          'add',
          'escape-file-link.txt',
          'escape-dir-link',
          'escape-dangling-link.txt',
          'internal-file-link.txt',
          'internal-dir-link',
        ],
        { cwd: workspace },
      );
      execFileSync('git', ['commit', '-q', '-m', 'add symlinks'], { cwd: workspace });

      // 0. Direct unit check of applyStructuredMutationsToRoot against an isolated root with external symlinks
      expect(() =>
        applyStructuredMutationsToRoot(workspace, [{ kind: 'write', path: 'escape-file-link.txt', content: 'PWNED' }]),
      ).toThrow(/symbolic link/i);
      expect(() =>
        applyStructuredMutationsToRoot(workspace, [
          { kind: 'patch', path: 'escape-file-link.txt', oldText: 'ORIGINAL', newText: 'PWNED' },
        ]),
      ).toThrow(/symbolic link/i);
      expect(() =>
        applyStructuredMutationsToRoot(workspace, [
          { kind: 'write', path: 'escape-dir-link/pwned.txt', content: 'PWNED' },
        ]),
      ).toThrow(/symbolic link/i);
      expect(() =>
        applyStructuredMutationsToRoot(workspace, [
          { kind: 'write', path: 'escape-dangling-link.txt', content: 'PWNED' },
        ]),
      ).toThrow(/symbolic link/i);
      expect(fs.readFileSync(outsideFile, 'utf8')).toBe('ORIGINAL_OUTSIDE\n');
      expect(fs.existsSync(outsideNewFile)).toBe(false);
      expect(fs.existsSync(path.join(outsideDir, 'pwned.txt'))).toBe(false);

      medium = await KernelMedium.open(workspace, { domainPath });

      // 1. Outside-escaping symlinks (including dangling symlinks) are rejected before touching disk in all modes
      await expect(
        medium.vfs_tx({
          mutations: [{ kind: 'write', path: 'escape-file-link.txt', content: 'PWNED' }],
        }),
      ).rejects.toThrow(/escapes workspace root/i);
      await expect(
        medium.vfs_tx({
          mutations: [{ kind: 'write', path: 'escape-dangling-link.txt', content: 'PWNED' }],
        }),
      ).rejects.toThrow(/escapes workspace root/i);
      await expect(
        medium.vfs_tx({
          txId: 'sym-outside-cas',
          isolated: true,
          mutations: [{ kind: 'write', path: 'escape-dir-link/pwned.txt', content: 'PWNED' }],
        }),
      ).rejects.toThrow(/escapes workspace root/i);
      expect(fs.readFileSync(outsideFile, 'utf8')).toBe('ORIGINAL_OUTSIDE\n');
      expect(fs.existsSync(outsideNewFile)).toBe(false);
      expect(fs.existsSync(path.join(outsideDir, 'pwned.txt'))).toBe(false);

      // 2. Even intra-repo symlinks are refused by direct, cas, & strict modes (and direct delete removes ONLY the symlink, never target!)
      {
        const directSymWrite = await medium.vfs_tx({
          mutations: [{ kind: 'write', path: 'internal-file-link.txt', content: 'DIRECT_OVERWRITTEN' }],
        });
        expect(directSymWrite.status).toBe('rolled_back');
        expect(directSymWrite.errorMessage).toMatch(/symbolic link/i);
        expect(fs.readFileSync(path.join(workspace, 'version.txt'), 'utf8')).toBe('1\n');

        const directSymPatch = await medium.vfs_tx({
          mutations: [{ kind: 'patch', path: 'internal-file-link.txt', oldText: '1', newText: '2' }],
        });
        expect(directSymPatch.status).toBe('rolled_back');
        expect(directSymPatch.errorMessage).toMatch(/symbolic link/i);
        expect(fs.readFileSync(path.join(workspace, 'version.txt'), 'utf8')).toBe('1\n');

        const directSymParent = await medium.vfs_tx({
          mutations: [{ kind: 'write', path: 'internal-dir-link/injected.txt', content: 'NOPE' }],
        });
        expect(directSymParent.status).toBe('rolled_back');
        expect(directSymParent.errorMessage).toMatch(/symbolic link/i);
        expect(fs.existsSync(path.join(workspace, 'src/injected.txt'))).toBe(false);

        // Writing over an existing directory is rejected during planning without dirtying earlier mutations
        const directDirErr = await medium.vfs_tx({
          mutations: [
            { kind: 'write', path: 'untouched-on-plan-fail.txt', content: 'should-not-write' },
            { kind: 'write', path: 'src', content: 'overwrite-dir' },
          ],
        });
        expect(directDirErr.status).toBe('rolled_back');
        expect(directDirErr.errorMessage).toMatch(/directory/i);
        expect(fs.existsSync(path.join(workspace, 'untouched-on-plan-fail.txt'))).toBe(false);

        // Deleting a symlink via direct CAS with failing gate restores the symlink and NEVER touches version.txt!
        const directDelGateFail = await medium.vfs_tx({
          mutations: [{ kind: 'delete', path: 'internal-file-link.txt' }],
          gateCmd: 'exit 1',
        });
        expect(directDelGateFail.status).toBe('rolled_back');
        expect(fs.lstatSync(path.join(workspace, 'internal-file-link.txt')).isSymbolicLink()).toBe(true);
        expect(fs.readFileSync(path.join(workspace, 'version.txt'), 'utf8')).toBe('1\n');

        // Deleting a symlink via direct CAS unlinks ONLY the symlink and leaves version.txt intact!
        fs.symlinkSync('version.txt', path.join(workspace, 'temp-internal-link.txt'));
        const directDelOk = await medium.vfs_tx({
          mutations: [{ kind: 'delete', path: 'temp-internal-link.txt' }],
        });
        expect(directDelOk.status).toBe('committed');
        expect(fs.lstatSync(path.join(workspace, 'temp-internal-link.txt'), { throwIfNoEntry: false })).toBeUndefined();
        expect(fs.readFileSync(path.join(workspace, 'version.txt'), 'utf8')).toBe('1\n');
      }

      for (const strategy of ['cas', 'strict'] as const) {
        const symWrite = await medium.vfs_tx({
          txId: `sym-write-${strategy}`,
          isolated: true,
          mergeStrategy: strategy,
          mutations: [{ kind: 'write', path: 'internal-file-link.txt', content: 'OVERWRITTEN' }],
        });
        expect(symWrite.status).toBe('rolled_back');
        expect(symWrite.errorMessage).toMatch(/symbolic link/i);
        expect(fs.readFileSync(path.join(workspace, 'version.txt'), 'utf8')).toBe('1\n');

        const symPatch = await medium.vfs_tx({
          txId: `sym-patch-${strategy}`,
          isolated: true,
          mergeStrategy: strategy,
          mutations: [{ kind: 'patch', path: 'internal-file-link.txt', oldText: '1', newText: '2' }],
        });
        expect(symPatch.status).toBe('rolled_back');
        expect(symPatch.errorMessage).toMatch(/symbolic link/i);
        expect(fs.readFileSync(path.join(workspace, 'version.txt'), 'utf8')).toBe('1\n');

        const symParent = await medium.vfs_tx({
          txId: `sym-parent-${strategy}`,
          isolated: true,
          mergeStrategy: strategy,
          mutations: [{ kind: 'write', path: 'internal-dir-link/injected.txt', content: 'NOPE' }],
        });
        expect(symParent.status).toBe('rolled_back');
        expect(symParent.errorMessage).toMatch(/symbolic link/i);
        expect(fs.existsSync(path.join(workspace, 'src/injected.txt'))).toBe(false);
      }

      // 3. Traversal txId in strict mode NEVER creates anything outside forksDir
      const escapeProbe = path.resolve(domainPath, 'strict-escape-probe');
      const badStrictTx = await medium.vfs_tx({
        txId: '../strict-escape-probe',
        isolated: true,
        mergeStrategy: 'strict',
        mutations: [{ kind: 'write', path: 'x.txt', content: 'hi' }],
      });
      expect(badStrictTx.status).toBe('rolled_back');
      expect(fs.existsSync(escapeProbe)).toBe(false);

      // 4. Dot-dot txId in CAS mode safely encodes inside forksDir and commits cleanly
      const dotDotCas = await medium.vfs_tx({
        txId: '..',
        isolated: true,
        mutations: [{ kind: 'write', path: 'dotdot-ok.txt', content: 'safe\n' }],
        gateCmd: 'true',
      });
      expect(dotDotCas.status, dotDotCas.errorMessage).toBe('committed');
      expect(fs.readFileSync(path.join(workspace, 'dotdot-ok.txt'), 'utf8')).toBe('safe\n');
      expect(fs.readdirSync(path.join(domainPath, 'forks'))).toHaveLength(0);

      // 4b. Normal strict-mode commit prunes its internal base snapshot so SQLite compaction is never deadlocked!
      const strictOk = await medium.vfs_tx({
        txId: 'strict-clean-no-leak',
        isolated: true,
        mergeStrategy: 'strict',
        mutations: [{ kind: 'write', path: 'strict-ok.txt', content: 'strict\n' }],
      });
      expect(strictOk.status, strictOk.errorMessage).toBe('committed');
      expect(medium.domain.getStore().listSnapshots(medium.domain.domainId)).toHaveLength(0);
      for (let i = 0; i < 4; i += 1) {
        await medium.exec({ opId: `post-strict-${i}`, execPath: process.execPath, args: ['-e', 'console.log(1)'] });
      }
      const postStrictComp = medium.domain.compactJournal({ maxAgeMs: 0, maxRetainedOperations: 1, pruneEvictedArtifacts: true });
      expect(postStrictComp.deletedOperations).toBeGreaterThanOrEqual(3);

      await medium.close();
      medium = undefined;

      // 5. Strict mode branchCmd holds fork lease AND preserves fork/lease on indeterminate without calling abort
      const strictIndetDomain = path.join(tempDir, 'strict-indet-domain');
      const baseDriver = new NodePlatformDriver();
      let stuckIdentity: ProcessIdentity | undefined;
      let failOnce = true;
      const faultDriver: PlatformDriver = {
        name: baseDriver.name,
        capabilities: baseDriver.capabilities,
        spawn: async (cmd: StructuredCommand, opts) => {
          const h = await baseDriver.spawn(cmd, opts);
          if (!stuckIdentity) stuckIdentity = h.identity;
          return h;
        },
        terminate: async (id: ProcessIdentity, graceMs: number): Promise<StopProcessResult> => {
          if (failOnce && stuckIdentity && id.pid === stuckIdentity.pid) {
            failOnce = false;
            return {
              stopped: 'not_stopped',
              scope: 'process_group',
              residualPids: [id.pid],
              errorDetails: 'simulated strict branch unconfirmed stop',
            };
          }
          return baseDriver.terminate(id, graceMs);
        },
        verifyIdentity: (id) => baseDriver.verifyIdentity(id),
        settleTree: (id, ms) => baseDriver.settleTree(id, ms),
        getGroupEvidence: (pgid) => baseDriver.getGroupEvidence(pgid),
        readBootId: () => baseDriver.readBootId(),
        terminateGroup: (pgid, ms) => baseDriver.terminateGroup(pgid, ms),
      };

      const strictMed = await KernelMedium.open(workspace, { domainPath: strictIndetDomain, driver: faultDriver });
      try {
        const indetRes = await strictMed.vfs_tx({
          txId: 'strict-indet-1',
          isolated: true,
          mergeStrategy: 'strict',
          branchCmd: `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 20000)"`,
          gateTimeoutMs: 120,
        });
        expect(indetRes.status).toBe('indeterminate');
        expect(indetRes.indeterminateOpId).toBe('strict-indet-1:branch-cmd');

        // Fork MUST NOT have been torn down and exclusive fork write lease MUST be retained!
        const forkDir = path.join(strictIndetDomain, 'forks', 'strict-indet-1');
        expect(fs.existsSync(forkDir)).toBe(true);
        const leases = strictMed.domain.getAllocatedResources();
        const heldForkLease = [...leases.entries()].find(
          ([res, owner]) => owner === 'strict-indet-1:branch-cmd' && res.startsWith('workspace:write:'),
        );
        expect(heldForkLease).toBeDefined();

        // prune({ maxAgeMs: 0 }) MUST preserve the fork while branch-cmd is still unadjudicated!
        strictMed.prune({ maxAgeMs: 0 });
        expect(fs.existsSync(forkDir)).toBe(true);

        // Terminate the residual process, then adjudicate cleanly
        if (stuckIdentity) {
          await baseDriver.terminate(stuckIdentity, 1000);
        }
        await strictMed.adjudicate({
          opId: 'strict-indet-1:branch-cmd',
          verdict: 'confirmed_stopped',
          actor: 'test-operator',
          note: 'strict branch stopped',
        });
        expect(strictMed.domain.getAllocatedResources().size).toBe(0);

        // After adjudication, prune() cleans the orphaned fork AND journal compaction is NOT deadlocked!
        for (let i = 0; i < 4; i += 1) {
          await strictMed.exec({ opId: `after-adj-${i}`, execPath: process.execPath, args: ['-e', 'console.log(1)'] });
        }
        const pruneAfterAdj = strictMed.prune({ maxAgeMs: 0, maxRetainedOperations: 1 });
        expect(fs.existsSync(forkDir)).toBe(false);
        expect(pruneAfterAdj.journalCompaction?.deletedOperations ?? 0).toBeGreaterThanOrEqual(3);
      } finally {
        await strictMed.close();
      }
      assertDomainInvariants(strictIndetDomain);
      assertDomainInvariants(domainPath);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});
