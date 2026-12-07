#!/usr/bin/env node
/**
 * Reproducible Soak & Chaos Stress Harness for KernelMedium + WorkspaceArbiterServer.
 *
 * Replaces the archived `scripts/agent-soak.mjs` harness (removed with AgentRuntime in `1bf7081`)
 * and verifies ROADMAP §12 resource-lifecycle guarantees:
 *   - Bounded RSS, SQLite + WAL size, in-memory session/blob/proc caches, and event-loop delay p99
 *   - Safe automatic & manual SQLite journal compaction under concurrent workload
 *   - Multi-client UDS IPC (`exec`, `await` + cancellation, `vfs_tx` direct & isolated 3-way CAS, `blob`)
 *   - Chaos SIGKILL of external arbiter clients (dead-session reaping & in-flight await abort)
 *   - Real SIGKILL host crash recovery (orphan termination, artifact settlement, zero leaked leases)
 *   - All 11 SQLite invariants (`scripts/check-invariants.mjs`) verified on every domain DB
 *
 * Usage:
 *   node scripts/kernel-soak.mjs --mode quick
 *   node scripts/kernel-soak.mjs --mode soak --duration-sec 300 --json
 *   XIOFLOW_SOAK_PROFILE=24h node scripts/kernel-soak.mjs --report-file soak-24h.json
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distIndexPath = path.join(repoRoot, 'dist', 'index.js');
const distArbiterPath = path.join(repoRoot, 'dist', 'arbiter', 'index.js');
const checkInvariantsPath = path.join(repoRoot, 'scripts', 'check-invariants.mjs');

if (!fs.existsSync(distIndexPath)) {
  console.error('dist/index.js not found. Run `pnpm build` before running scripts/kernel-soak.mjs.');
  process.exit(1);
}

const {
  KernelMedium,
  NodePlatformDriver,
  ReaperPlatformDriver,
  WorkspaceArbiterClient,
  WorkspaceArbiterServer,
} = await import(pathToFileURL(distIndexPath).href);

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    mode: { type: 'string', default: process.env.XIOFLOW_SOAK_PROFILE === '24h' ? '24h' : process.env.XIOFLOW_SOAK_PROFILE === '7d' ? '7d' : 'quick' },
    'duration-sec': { type: 'string' },
    driver: { type: 'string', default: process.env.XIOFLOW_SOAK_DRIVER ?? 'auto' },
    'sample-interval-ms': { type: 'string' },
    'max-rss-growth-mb': { type: 'string', default: '256' },
    'max-db-mb': { type: 'string', default: '64' },
    'max-el-p99-ms': { type: 'string', default: '500' },
    'report-file': { type: 'string' },
    json: { type: 'boolean', default: false },
    'keep-on-fail': { type: 'boolean', default: true },
  },
  strict: true,
});

function defaultDurationSec(mode) {
  if (process.env.XIOFLOW_SOAK_SECONDS) {
    const parsed = Number(process.env.XIOFLOW_SOAK_SECONDS);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  switch (mode) {
    case '24h':
      return 24 * 60 * 60;
    case '7d':
      return 7 * 24 * 60 * 60;
    case 'soak':
      return 120;
    case 'smoke':
    case 'quick':
    default:
      return 8;
  }
}

const mode = values.mode;
const durationSec = values['duration-sec'] ? Math.max(1, Number(values['duration-sec'])) : defaultDurationSec(mode);
const sampleIntervalMs = values['sample-interval-ms']
  ? Math.max(200, Number(values['sample-interval-ms']))
  : durationSec <= 30
    ? 500
    : 5000;
const maxRssGrowthBytes = Math.max(16, Number(values['max-rss-growth-mb'])) * 1024 * 1024;
const maxDbBytes = Math.max(4, Number(values['max-db-mb'])) * 1024 * 1024;
const maxElP99Ms = Math.max(20, Number(values['max-el-p99-ms']));

function createDriver(kind) {
  if (kind === 'node') return new NodePlatformDriver();
  if (kind === 'reaper') return new ReaperPlatformDriver();
  return ReaperPlatformDriver.isAvailable() ? new ReaperPlatformDriver() : new NodePlatformDriver();
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function safeFileSize(filePath) {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

function measureSqlite(domainPath) {
  const dbPath = path.join(domainPath, 'domain.db');
  const dbBytes = safeFileSize(dbPath);
  const walBytes = safeFileSize(`${dbPath}-wal`);
  const shmBytes = safeFileSize(`${dbPath}-shm`);
  let opsCount = 0;
  let journalCount = 0;
  let leasesCount = 0;
  if (fs.existsSync(dbPath)) {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      opsCount = Number(db.prepare('SELECT COUNT(*) AS c FROM operations').get()?.c ?? 0);
      journalCount = Number(db.prepare('SELECT COUNT(*) AS c FROM journal_events').get()?.c ?? 0);
      leasesCount = Number(db.prepare('SELECT COUNT(*) AS c FROM resource_leases').get()?.c ?? 0);
    } finally {
      db.close();
    }
  }
  return {
    dbBytes,
    walBytes,
    shmBytes,
    totalSqliteBytes: dbBytes + walBytes + shmBytes,
    opsCount,
    journalCount,
    leasesCount,
  };
}

function runInvariantCheck(domainPath) {
  const dbPath = path.join(domainPath, 'domain.db');
  try {
    const out = execFileSync(process.execPath, [checkInvariantsPath, dbPath], {
      encoding: 'utf8',
      stdio: 'pipe',
    });
    return { ok: true, output: out.trim() };
  } catch (err) {
    return {
      ok: false,
      output: `${err?.stdout ?? ''}\n${err?.stderr ?? ''}`.trim() || String(err),
    };
  }
}

function initGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'shared.txt'),
    ['TOP=0', '', 'MID_1=a', 'MID_2=b', 'MID_3=c', 'MID_4=d', '', 'BOTTOM=0', ''].join('\n'),
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'watch.txt'), 'init\n', 'utf8');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'soak@xioflow.local'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Xio Soak'], { cwd: dir });
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
}

async function runKilledClientChaos(manifest, tempDir, iter) {
  const readyFile = path.join(tempDir, `chaos-client-ready-${iter}`);
  const script = [
    `import fs from 'node:fs';`,
    `import { WorkspaceArbiterClient } from ${JSON.stringify(pathToFileURL(distArbiterPath).href)};`,
    `const client = new WorkspaceArbiterClient(${JSON.stringify(manifest)}, ${JSON.stringify(`chaos-killed-${iter}`)});`,
    `await client.registerHello();`,
    `fs.writeFileSync(${JSON.stringify(readyFile)}, String(process.pid));`,
    `await client.await({ condition: { kind: 'file_change', path: 'watch.txt' }, timeoutMs: 30000 }).catch(() => {});`,
  ].join('\n');

  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    cwd: manifest.workspaceRoot,
    stdio: 'ignore',
  });
  const pid = child.pid;
  try {
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(readyFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await new Promise((r) => setTimeout(r, 40));
    child.kill('SIGKILL');
    await new Promise((resolve) => child.once('exit', () => resolve()));
  } finally {
    try {
      child.kill('SIGKILL');
    } catch {}
    fs.rmSync(readyFile, { force: true });
  }
  return pid;
}

async function runHostCrashRecoveryChaos(tempDir, driverKind) {
  const crashRepo = path.join(tempDir, 'crash-repo');
  const crashDomain = path.join(tempDir, 'crash-domain');
  const readyFile = path.join(tempDir, 'crash-host-ready.json');
  initGitRepo(crashRepo);

  const workerCode = [
    `import fs from 'node:fs';`,
    `import { KernelMedium, NodePlatformDriver, ReaperPlatformDriver } from ${JSON.stringify(pathToFileURL(distIndexPath).href)};`,
    `const driver = ${JSON.stringify(driverKind)} === 'node' ? new NodePlatformDriver() : (ReaperPlatformDriver.isAvailable() ? new ReaperPlatformDriver() : new NodePlatformDriver());`,
    `const m = await KernelMedium.open(${JSON.stringify(crashRepo)}, { domainPath: ${JSON.stringify(crashDomain)}, driver });`,
    `const bg = await m.exec({`,
    `  opId: 'soak-crash-bg',`,
    `  background: true,`,
    `  requiredResources: ['soak:crash-lock'],`,
    `  execPath: process.execPath,`,
    `  args: ['-e', "console.log('CRASH_BG_READY'); setTimeout(() => {}, 30000);"],`,
    `  waitUntil: { kind: 'output_match', opId: 'soak-crash-bg', pattern: 'CRASH_BG_READY' },`,
    `  timeoutMs: 5000,`,
    `});`,
    `fs.writeFileSync(${JSON.stringify(readyFile)}, JSON.stringify({ bgPid: bg.pid }));`,
    `setInterval(() => {}, 10000);`,
  ].join('\n');

  const child = spawn(process.execPath, ['--input-type=module', '-e', workerCode], {
    cwd: crashRepo,
    stdio: 'pipe',
  });
  let bgPid = 0;
  try {
    const deadline = Date.now() + 8000;
    while (!fs.existsSync(readyFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    if (!fs.existsSync(readyFile)) {
      throw new Error('Crash-recovery worker failed to become ready');
    }
    bgPid = JSON.parse(fs.readFileSync(readyFile, 'utf8')).bgPid;
    child.kill('SIGKILL');
    await new Promise((resolve) => child.once('exit', () => resolve()));

    const recovered = await KernelMedium.open(crashRepo, {
      domainPath: crashDomain,
      driver: createDriver(driverKind),
    });
    try {
      const deadDeadline = Date.now() + 2000;
      while (Date.now() < deadDeadline && isPidAlive(bgPid)) {
        await new Promise((r) => setTimeout(r, 25));
      }
      const residualAlive = isPidAlive(bgPid);
      const leaseOwner = recovered.domain.getResourceOwner('soak:crash-lock');
      const op = recovered.domain.getStore().getOperation('soak-crash-bg');
      const invariants = runInvariantCheck(crashDomain);
      return {
        ok: !residualAlive && leaseOwner === undefined && op?.status === 'done' && invariants.ok,
        bgPid,
        residualAlive,
        leaseOwner: leaseOwner ?? null,
        recoveredStatus: op?.result?.status ?? null,
        invariantsOk: invariants.ok,
      };
    } finally {
      await recovered.close();
    }
  } finally {
    try {
      child.kill('SIGKILL');
    } catch {}
    if (bgPid > 0) {
      try {
        process.kill(-bgPid, 'SIGKILL');
      } catch {}
      try {
        process.kill(bgPid, 'SIGKILL');
      } catch {}
    }
  }
}

async function main() {
  const tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xio-kernel-soak-')));
  const workspace = path.join(tempDir, 'repo');
  const domainPath = path.join(tempDir, 'domain');
  initGitRepo(workspace);

  const driver = createDriver(values.driver);
  const elHistogram = monitorEventLoopDelay({ resolution: 10 });
  elHistogram.enable();

  const server = new WorkspaceArbiterServer({
    workspaceRoot: workspace,
    domainPath,
    idleTimeoutMs: 0,
    driver,
    compaction: {
      auto: true,
      triggerEveryOps: 20,
      minRetainedOperations: 24,
      maxRetainedOperations: 64,
      maxAgeMs: 0,
      maxRetainedNonOpEvents: 100,
      walCheckpointBytes: 512 * 1024,
      vacuum: 'auto',
    },
    limits: {
      maxRetainedSessions: 32,
      maxTrackedFilesPerSession: 64,
      maxExcerptBytesPerSession: 512 * 1024,
      maxBlobIndexEntries: 128,
      maxExitedBackgroundProcs: 16,
    },
  });

  const spawnedPids = new Set();
  const MAX_RETAINED_SAMPLES = 2000;
  const samples = [];
  const counters = {
    iterations: 0,
    fgExecs: 0,
    bgExecs: 0,
    customSignals: 0,
    budgetStops: 0,
    awaitCancels: 0,
    directTxs: 0,
    casMergeTxs: 0,
    strictTxs: 0,
    killedClients: 0,
    replays: 0,
    errors: [],
  };

  let baselineRss = process.memoryUsage().rss;
  let peakRss = baselineRss;
  let peakSqliteBytes = 0;
  let peakOpsCount = 0;
  let peakJournalCount = 0;
  let sampleTimer = null;
  let failed = false;

  const takeSample = (phase) => {
    const mem = process.memoryUsage();
    const sql = measureSqlite(domainPath);
    const diag = server.getDiagnostics();
    const elP99Ms = Number((elHistogram.percentile(99) / 1e6).toFixed(2));
    if (mem.rss > peakRss) peakRss = mem.rss;
    if (sql.totalSqliteBytes > peakSqliteBytes) peakSqliteBytes = sql.totalSqliteBytes;
    if (sql.opsCount > peakOpsCount) peakOpsCount = sql.opsCount;
    if (sql.journalCount > peakJournalCount) peakJournalCount = sql.journalCount;
    samples.push({
      tSec: Number(((Date.now() - startMs) / 1000).toFixed(2)),
      phase,
      rssMb: Number((mem.rss / (1024 * 1024)).toFixed(2)),
      heapMb: Number((mem.heapUsed / (1024 * 1024)).toFixed(2)),
      sqliteKb: Number((sql.totalSqliteBytes / 1024).toFixed(1)),
      walKb: Number((sql.walBytes / 1024).toFixed(1)),
      opsCount: sql.opsCount,
      journalCount: sql.journalCount,
      leasesCount: sql.leasesCount,
      activeSessions: diag.activeSessions,
      blobIndexEntries: diag.mediumMemory?.blobIndexEntries ?? 0,
      autoCompactions: diag.mediumMemory?.autoCompactions ?? 0,
      elP99Ms,
    });
    // Keep the harness's own sample history bounded during 24h/7d soaks by halving interior samples.
    if (samples.length > MAX_RETAINED_SAMPLES) {
      const compacted = [samples[0]];
      for (let i = 1; i < samples.length - 1; i += 2) {
        compacted.push(samples[i]);
      }
      compacted.push(samples[samples.length - 1]);
      samples.length = 0;
      samples.push(...compacted);
    }
  };

  const startMs = Date.now();
  const endDeadline = startMs + durationSec * 1000;
  let clientA;
  let clientB;
  let crashRecovery = null;

  try {
    const manifest = await server.start();
    clientA = new WorkspaceArbiterClient(manifest, 'soak-client-a');
    clientB = new WorkspaceArbiterClient(manifest, 'soak-client-b');
    await Promise.all([clientA.registerHello(), clientB.registerHello()]);
    const deadPort = await getFreePort();

    baselineRss = process.memoryUsage().rss;
    takeSample('start');
    sampleTimer = setInterval(() => takeSample('tick'), sampleIntervalMs);
    sampleTimer.unref?.();

    let iter = 0;
    while (Date.now() < endDeadline) {
      iter += 1;
      counters.iterations = iter;

      // 1. Foreground exec with spill-inducing output + blob slice + idempotent replay
      const fgOpId = `soak-fg-${iter}`;
      const fg = await clientA.exec({
        opId: fgOpId,
        inlineMaxBytes: 1024,
        execPath: process.execPath,
        args: ['-e', `console.log('HEAD_${iter}'); for (let i = 0; i < 60; i++) console.log('line_' + i + '_' + 'x'.repeat(40)); console.log('TAIL_${iter}');`],
        timeoutMs: 10_000,
      });
      if (fg.status !== 'succeeded') throw new Error(`fg exec ${fgOpId} failed: ${fg.stderr}`);
      counters.fgExecs += 1;
      if (fg.stdoutBlob) {
        const sliced = await clientA.blob({ op: 'slice', target: fg.stdoutBlob.blobRef, startLine: 1, endLine: 3 });
        if (!sliced.content?.includes(`HEAD_${iter}`)) {
          throw new Error(`blob slice missing HEAD_${iter}`);
        }
      }
      const fgReplay = await clientA.exec({
        opId: fgOpId,
        inlineMaxBytes: 1024,
        execPath: process.execPath,
        args: ['-e', `console.log('HEAD_${iter}'); for (let i = 0; i < 60; i++) console.log('line_' + i + '_' + 'x'.repeat(40)); console.log('TAIL_${iter}');`],
        timeoutMs: 10_000,
      });
      if (!fgReplay.replayed) throw new Error(`Expected idempotent replay for ${fgOpId}`);
      counters.replays += 1;

      // 2. Background exec + custom SIGUSR1 signal + confirmed stop + await cancellation
      const bgOpId = `soak-bg-${iter}`;
      const bg = await clientB.exec({
        opId: bgOpId,
        background: true,
        execPath: process.execPath,
        args: [
          '-e',
          "process.on('SIGUSR1', () => console.log('GOT_USR1')); console.log('BG_UP'); setTimeout(() => {}, 15000);",
        ],
        waitUntil: { kind: 'output_match', opId: bgOpId, pattern: 'BG_UP' },
        timeoutMs: 5000,
      });
      if (bg.status !== 'running') throw new Error(`bg exec ${bgOpId} not running: ${bg.status}`);
      if (bg.pid) spawnedPids.add(bg.pid);
      counters.bgExecs += 1;

      await clientB.exec({ stopOpId: bgOpId, signal: 'SIGUSR1' });
      const usr1Wait = await clientB.await({
        condition: { kind: 'output_match', opId: bgOpId, pattern: 'GOT_USR1' },
        timeoutMs: 3000,
      });
      if (usr1Wait.status !== 'satisfied') throw new Error(`SIGUSR1 not observed by ${bgOpId}: ${usr1Wait.status}`);
      counters.customSignals += 1;

      const cancelCtrl = new AbortController();
      setTimeout(() => cancelCtrl.abort(), 30);
      const cancelledAwait = await clientA.await({
        condition: { kind: 'port_open', port: deadPort, opId: bgOpId },
        timeoutMs: 5000,
        signal: cancelCtrl.signal,
      });
      if (cancelledAwait.status !== 'cancelled') {
        throw new Error(`Expected cancelled await, got ${cancelledAwait.status}`);
      }
      counters.awaitCancels += 1;

      const stopBg = await clientB.exec({ stopOpId: bgOpId, graceMs: 500 });
      if (stopBg.status !== 'stopped') throw new Error(`bg stop ${bgOpId} got ${stopBg.status}`);

      // 3. Soft output budget enforcement on background exec (every 2 iterations)
      if (iter % 2 === 1) {
        const budOpId = `soak-budget-${iter}`;
        const bud = await clientA.exec({
          opId: budOpId,
          background: true,
          resourceBudget: { enforcement: 'soft', maxOutputBytes: 4096 },
          execPath: process.execPath,
          args: ['-e', "const chunk = 'B'.repeat(2048); setInterval(() => process.stdout.write(chunk), 10);"],
          waitUntil: { kind: 'process_exit', opId: budOpId },
          timeoutMs: 5000,
        });
        if (bud.pid) spawnedPids.add(bud.pid);
        if (bud.status !== 'failed' || bud.terminationReason !== 'output_exceeded') {
          throw new Error(`Expected output_exceeded on ${budOpId}, got status=${bud.status} reason=${bud.terminationReason}`);
        }
        counters.budgetStops += 1;
      }

      // 4. Direct CAS vfs_tx (clientA) + periodic isolated workspace_commit_cas 3-way merge (clientB)
      const directTx = await clientA.vfs_tx({
        mutations: [
          { kind: 'write', path: `scratch/file-${iter % 80}.txt`, content: `iter=${iter}\n` },
        ],
      });
      if (directTx.status !== 'committed') {
        throw new Error(`direct vfs_tx failed: ${directTx.errorMessage ?? directTx.status}`);
      }
      counters.directTxs += 1;

      // Read file into SessionView to exercise SessionView LRU & excerpt bounds
      await clientA.blob({ op: 'slice', target: `scratch/file-${iter % 80}.txt`, startLine: 1, endLine: 10 });

      if (iter % 3 === 1) {
        const prevTop = iter === 1 ? '0' : String(iter - 3);
        const prevBottom = iter === 1 ? '0' : String(iter - 3);
        // Refresh both sessions' causal views of shared.txt, then run concurrent disjoint CAS edits!
        await Promise.all([
          clientA.blob({ op: 'slice', target: 'shared.txt', startLine: 1, endLine: 20 }),
          clientB.blob({ op: 'slice', target: 'shared.txt', startLine: 1, endLine: 20 }),
        ]);
        const [casA, casB] = await Promise.all([
          clientA.vfs_tx({
            txId: `soak-cas-a-${iter}`,
            isolated: true,
            mutations: [
              { kind: 'patch', path: 'shared.txt', oldText: `TOP=${prevTop}`, newText: `TOP=${iter}` },
            ],
            gateCmd: 'true',
          }),
          clientB.vfs_tx({
            txId: `soak-cas-b-${iter}`,
            isolated: true,
            mutations: [
              { kind: 'patch', path: 'shared.txt', oldText: `BOTTOM=${prevBottom}`, newText: `BOTTOM=${iter}` },
            ],
            gateCmd: 'true',
          }),
        ]);
        if (casA.status !== 'committed') {
          throw new Error(`casA vfs_tx failed: ${casA.errorMessage ?? casA.status}`);
        }
        if (casB.status !== 'committed') {
          throw new Error(`casB vfs_tx failed: ${casB.errorMessage ?? casB.status}`);
        }
        counters.casMergeTxs += 2;
      }

      // 4b. Periodic strict-mode isolated vfs_tx (verifies zero leaked base snapshots or compaction deadlock)
      if (iter % 4 === 2) {
        const strictTx = await clientB.vfs_tx({
          txId: `soak-strict-${iter}`,
          isolated: true,
          mergeStrategy: 'strict',
          mutations: [{ kind: 'write', path: `scratch/strict-${iter % 16}.txt`, content: `strict=${iter}\n` }],
          gateCmd: 'true',
        });
        if (strictTx.status !== 'committed') {
          throw new Error(`strict vfs_tx failed: ${strictTx.errorMessage ?? strictTx.status}`);
        }
        counters.strictTxs += 1;
      }

      // 5. Chaos SIGKILL external client every 4 iterations
      if (iter === 1 || iter % 4 === 0) {
        const killedPid = await runKilledClientChaos(manifest, tempDir, iter);
        if (killedPid) spawnedPids.add(killedPid);
        await server.pruneDeadSessionsAsync();
        counters.killedClients += 1;
      }

      // Drop already-reaped PIDs periodically so multi-day soaks don't grow `spawnedPids` or trip on OS PID reuse.
      if (spawnedPids.size > 64) {
        for (const pid of [...spawnedPids]) {
          if (!isPidAlive(pid)) spawnedPids.delete(pid);
        }
      }
    }

    // 6. Real host crash recovery check (isolated second domain)
    crashRecovery = await runHostCrashRecoveryChaos(tempDir, values.driver);

    // Final prune & verify cleanly settled state
    await clientA.prune({ maxAgeMs: 0 });
    await server.pruneDeadSessionsAsync();
    takeSample('pre-close');

    await Promise.all([clientA.close(), clientB.close()]);
    clientA = undefined;
    clientB = undefined;

    // Concurrent server.close() verification
    await Promise.all([server.close(), server.close()]);

    // Check residual PIDs, leaked leases, leaked forks, and all 11 invariants
    const residualPids = [...spawnedPids].filter((pid) => isPidAlive(pid));
    const finalSql = measureSqlite(domainPath);
    const forksLeft = fs.existsSync(path.join(domainPath, 'forks'))
      ? fs.readdirSync(path.join(domainPath, 'forks'))
      : [];
    const invariants = runInvariantCheck(domainPath);

    elHistogram.disable();
    const elP50Ms = Number((elHistogram.percentile(50) / 1e6).toFixed(2));
    const elP99Ms = Number((elHistogram.percentile(99) / 1e6).toFixed(2));
    const finalRss = process.memoryUsage().rss;
    const rssGrowthBytes = Math.max(0, finalRss - baselineRss);

    const failures = [];
    if (residualPids.length > 0) failures.push(`Residual PIDs still alive: ${residualPids.join(', ')}`);
    if (finalSql.leasesCount > 0) failures.push(`Leaked resource_leases: ${finalSql.leasesCount}`);
    if (forksLeft.length > 0) failures.push(`Leaked forks in forksDir: ${forksLeft.join(', ')}`);
    if (!invariants.ok) failures.push(`SQLite invariants failed:\n${invariants.output}`);
    if (!crashRecovery?.ok) failures.push(`Host crash recovery check failed: ${JSON.stringify(crashRecovery)}`);
    if (rssGrowthBytes > maxRssGrowthBytes) {
      failures.push(`RSS growth ${(rssGrowthBytes / (1024 * 1024)).toFixed(2)} MiB exceeded ${values['max-rss-growth-mb']} MiB`);
    }
    if (peakSqliteBytes > maxDbBytes) {
      failures.push(`Peak SQLite+WAL ${(peakSqliteBytes / (1024 * 1024)).toFixed(2)} MiB exceeded ${values['max-db-mb']} MiB`);
    }
    if (elP99Ms > maxElP99Ms) {
      failures.push(`Event-loop delay p99 ${elP99Ms} ms exceeded ${maxElP99Ms} ms`);
    }

    const report = {
      status: failures.length === 0 ? 'PASS' : 'FAIL',
      mode,
      driver: driver.name,
      platform: `${process.platform}-${process.arch}`,
      nodeVersion: process.version,
      durationSec: Number(((Date.now() - startMs) / 1000).toFixed(2)),
      counters,
      memory: {
        baselineRssMb: Number((baselineRss / (1024 * 1024)).toFixed(2)),
        peakRssMb: Number((peakRss / (1024 * 1024)).toFixed(2)),
        finalRssMb: Number((finalRss / (1024 * 1024)).toFixed(2)),
        rssGrowthMb: Number((rssGrowthBytes / (1024 * 1024)).toFixed(2)),
      },
      sqlite: {
        peakTotalKb: Number((peakSqliteBytes / 1024).toFixed(1)),
        finalTotalKb: Number((finalSql.totalSqliteBytes / 1024).toFixed(1)),
        finalDbKb: Number((finalSql.dbBytes / 1024).toFixed(1)),
        finalWalKb: Number((finalSql.walBytes / 1024).toFixed(1)),
        peakOpsCount,
        finalOpsCount: finalSql.opsCount,
        peakJournalCount,
        finalJournalCount: finalSql.journalCount,
        finalLeasesCount: finalSql.leasesCount,
      },
      eventLoopDelayMs: { p50: elP50Ms, p99: elP99Ms },
      residuals: { pids: residualPids, forks: forksLeft },
      invariants: { ok: invariants.ok },
      crashRecovery,
      samples,
      failures,
    };

    if (values['report-file']) {
      fs.writeFileSync(path.resolve(values['report-file']), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    }

    if (values.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      console.log(`=== xioflow kernel-soak (${mode}, ${driver.name}, ${report.durationSec}s) ===`);
      console.log(
        `ops: ${counters.iterations} iters (fg=${counters.fgExecs}, bg=${counters.bgExecs}, sig=${counters.customSignals}, budget=${counters.budgetStops}, awaitCancel=${counters.awaitCancels}, tx=${counters.directTxs}+${counters.casMergeTxs}cas+${counters.strictTxs}strict, killedClients=${counters.killedClients})`,
      );
      console.log(
        `memory: baseline=${report.memory.baselineRssMb} MiB, peak=${report.memory.peakRssMb} MiB, final=${report.memory.finalRssMb} MiB (growth=${report.memory.rssGrowthMb} MiB)`,
      );
      console.log(
        `sqlite: peak=${report.sqlite.peakTotalKb} KiB, final=${report.sqlite.finalTotalKb} KiB (db=${report.sqlite.finalDbKb} KiB, wal=${report.sqlite.finalWalKb} KiB), ops=${report.sqlite.finalOpsCount} (peak ${report.sqlite.peakOpsCount}), journal=${report.sqlite.finalJournalCount} (peak ${report.sqlite.peakJournalCount})`,
      );
      console.log(`event-loop delay: p50=${elP50Ms} ms, p99=${elP99Ms} ms`);
      console.log(`residuals: pids=${residualPids.length}, leases=${finalSql.leasesCount}, forks=${forksLeft.length}`);
      console.log(`crash-recovery: ${crashRecovery?.ok ? 'PASS' : 'FAIL'} (recoveredStatus=${crashRecovery?.recoveredStatus})`);
      console.log(`invariants (11/11): ${invariants.ok ? 'PASS' : 'FAIL'}`);
      if (failures.length > 0) {
        console.error('\nFAILURES:');
        for (const f of failures) console.error(`  - ${f}`);
      } else {
        console.log('\nPASS: KernelMedium + WorkspaceArbiterServer soak verified.');
      }
    }

    if (failures.length > 0) {
      failed = true;
      if (values['keep-on-fail']) {
        console.error(`Preserved failure workspace & domain at: ${tempDir}`);
      }
      process.exitCode = 1;
    }
  } catch (err) {
    failed = true;
    console.error('Soak harness threw an unexpected error:', err);
    if (values['keep-on-fail']) {
      console.error(`Preserved failure workspace & domain at: ${tempDir}`);
    }
    process.exitCode = 1;
  } finally {
    if (sampleTimer) clearInterval(sampleTimer);
    elHistogram.disable();
    await clientA?.close().catch(() => {});
    await clientB?.close().catch(() => {});
    await server.close().catch(() => {});
    if (!failed || !values['keep-on-fail']) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }
}

await main();
