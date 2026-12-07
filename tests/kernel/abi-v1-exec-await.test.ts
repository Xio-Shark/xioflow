import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ExecutionDomain } from '../../src/domain.js';
import { NodePlatformDriver } from '../../src/driver/node-driver.js';
import { ReaperPlatformDriver } from '../../src/driver/reaper-driver.js';
import type { ManagedProcessHandle, PlatformDriver, ProcessIdentity, StopProcessResult, StructuredCommand } from '../../src/driver/types.js';
import { KernelMedium } from '../../src/kernel/index.js';
import { ProcessSupervisor } from '../../src/supervisor/supervisor.js';
import { OperationIdConflictError, ResourceConflictError, UnsupportedCapabilityError } from '../../src/types.js';
import { buildDist } from '../support/build-dist.js';

buildDist();

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === 'EPERM';
  }
}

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

describe('Kernel ABI v1: exec_tree background parity & await_event cancellation/composition', () => {
  let tempDir: string;
  let workspace: string;
  let domainPath: string;
  let medium: KernelMedium | undefined;
  const cleanupPids: number[] = [];

  beforeEach(async () => {
    tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xio-abi-v1-')));
    workspace = path.join(tempDir, 'repo');
    domainPath = path.join(tempDir, 'domain');
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(workspace, 'watch.txt'), 'initial\n', 'utf8');
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: workspace });
    execFileSync('git', ['config', 'user.email', 'test@xioflow.local'], { cwd: workspace });
    execFileSync('git', ['config', 'user.name', 'Xio Test'], { cwd: workspace });
    execFileSync('git', ['add', '.'], { cwd: workspace });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: workspace });
  });

  afterEach(async () => {
    for (const pid of cleanupPids.splice(0)) {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {}
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
    if (medium) {
      await medium.close();
      medium = undefined;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('enforces idempotent join, recorded replay, and OperationIdConflictError on background exec', async () => {
    medium = await KernelMedium.open(workspace, { domainPath });
    const counterFile = path.join(tempDir, 'effects.log');
    const script = `require('fs').appendFileSync(${JSON.stringify(counterFile)}, 'tick\\n'); console.log('READY'); setTimeout(() => {}, 10000);`;

    const first = await medium.exec({
      opId: 'bg-idem-1',
      background: true,
      execPath: process.execPath,
      args: ['-e', script],
      waitUntil: { kind: 'output_match', opId: 'bg-idem-1', pattern: 'READY', stream: 'stdout' },
      timeoutMs: 5000,
    });
    expect(first.status, first.stderr).toBe('running');
    expect(first.replayed).toBeUndefined();

    // Identical retry while live joins existing op without re-spawning
    const joined = await medium.exec({
      opId: 'bg-idem-1',
      background: true,
      execPath: process.execPath,
      args: ['-e', script],
    });
    expect(joined.status).toBe('running');
    expect(joined.replayed).toBe(true);
    expect(joined.pid).toBe(first.pid);

    // Different input with the same opId is rejected before effects
    await expect(
      medium.exec({
        opId: 'bg-idem-1',
        background: true,
        execPath: process.execPath,
        args: ['-e', "console.log('different')"],
      }),
    ).rejects.toBeInstanceOf(OperationIdConflictError);

    // Stop once -> stopped; stopping a second time replays without signaling a dead PID
    const stopped = await medium.exec({ stopOpId: 'bg-idem-1', graceMs: 500 });
    expect(stopped.status).toBe('stopped');
    const stoppedAgain = await medium.exec({ stopOpId: 'bg-idem-1', graceMs: 500 });
    expect(stoppedAgain.status).toBe('stopped');
    expect(stoppedAgain.replayed).toBe(true);

    // Identical retry after completion replays recorded result without re-running command
    const replayedAfterStop = await medium.exec({
      opId: 'bg-idem-1',
      background: true,
      execPath: process.execPath,
      args: ['-e', script],
    });
    expect(replayedAfterStop.replayed).toBe(true);
    expect(replayedAfterStop.status).toBe('cancelled');

    const lines = fs.readFileSync(counterFile, 'utf8').trim().split('\n').filter(Boolean);
    expect(lines).toHaveLength(1);
    assertDomainInvariants(domainPath);
  });

  it('safely encodes opaque/traversal opIds for background log artifacts and passes all SQLite invariants', async () => {
    medium = await KernelMedium.open(workspace, { domainPath });
    const hostileOpId = '../../escape/../../evil-op';
    const outsideProbe = path.resolve(domainPath, 'blobs', `${hostileOpId}.stdout.log`);

    const res = await medium.exec({
      opId: hostileOpId,
      background: true,
      cmd: `${JSON.stringify(process.execPath)} -e "console.log('SAFE_ARTIFACT_LINE')"`,
      waitUntil: { kind: 'process_exit', opId: hostileOpId },
      timeoutMs: 5000,
    });
    expect(res.status).toBe('succeeded');
    expect(fs.existsSync(outsideProbe)).toBe(false);

    const blobFiles = fs.readdirSync(path.join(domainPath, 'blobs'));
    expect(blobFiles.some((f) => f.startsWith('~xio-id-') && f.endsWith('.stdout.log'))).toBe(true);
    assertDomainInvariants(domainPath);
  });

  it('settles orphaned descendants on natural root exit of a background process', async () => {
    medium = await KernelMedium.open(workspace, { domainPath });
    const childPidFile = path.join(tempDir, 'orphan.pid');

    const res = await medium.exec({
      opId: 'bg-orphan-settle',
      background: true,
      cmd: `sleep 30 & echo $! > ${JSON.stringify(childPidFile)}; exit 0`,
      waitUntil: { kind: 'process_exit', opId: 'bg-orphan-settle' },
      timeoutMs: 5000,
    });
    expect(res.status).toBe('succeeded');

    const childPid = Number(fs.readFileSync(childPidFile, 'utf8').trim());
    expect(childPid).toBeGreaterThan(0);
    cleanupPids.push(childPid);

    // Wait briefly for OS exit reap if needed; process must already be gone
    const deadline = Date.now() + 1000;
    while (Date.now() < deadline && isPidAlive(childPid)) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(isPidAlive(childPid)).toBe(false);
    assertDomainInvariants(domainPath);
  });

  it('persists indeterminate on unconfirmed background stop, retains leases, rotates active Run, preserves logs, and releases only on adjudicate', async () => {
    const baseDriver: PlatformDriver = ReaperPlatformDriver.isAvailable()
      ? new ReaperPlatformDriver()
      : new NodePlatformDriver();
    let failTerminateOnce = true;
    let stuckIdentity: ProcessIdentity | undefined;

    const faultDriver: PlatformDriver = {
      name: baseDriver.name,
      capabilities: baseDriver.capabilities,
      spawn: async (cmd: StructuredCommand, opts) => {
        const handle = await baseDriver.spawn(cmd, opts);
        if (!stuckIdentity) stuckIdentity = handle.identity;
        return handle;
      },
      terminate: async (identity: ProcessIdentity, graceMs: number): Promise<StopProcessResult> => {
        if (failTerminateOnce && stuckIdentity && identity.pid === stuckIdentity.pid) {
          failTerminateOnce = false;
          return {
            stopped: 'not_stopped',
            scope: 'process_group',
            residualPids: [identity.pid],
            errorDetails: 'simulated unconfirmed stop',
          };
        }
        return baseDriver.terminate(identity, graceMs);
      },
      verifyIdentity: (identity) => baseDriver.verifyIdentity(identity),
      ...(baseDriver.settleTree ? { settleTree: (id, ms) => baseDriver.settleTree!(id, ms) } : {}),
      ...(baseDriver.getGroupEvidence ? { getGroupEvidence: (pgid) => baseDriver.getGroupEvidence!(pgid) } : {}),
      ...(baseDriver.readBootId ? { readBootId: () => baseDriver.readBootId!() } : {}),
      ...(baseDriver.terminateGroup ? { terminateGroup: (pgid, ms) => baseDriver.terminateGroup!(pgid, ms) } : {}),
    };

    medium = await KernelMedium.open(workspace, { domainPath, driver: faultDriver });
    const bg = await medium.exec({
      opId: 'bg-stuck-1',
      background: true,
      requiredResources: ['port:19999'],
      cmd: `${JSON.stringify(process.execPath)} -e "console.log('STUCK_READY'); setTimeout(() => {}, 30000);"`,
      waitUntil: { kind: 'output_match', opId: 'bg-stuck-1', pattern: 'STUCK_READY' },
      timeoutMs: 5000,
    });
    expect(bg.status).toBe('running');
    if (bg.pid) cleanupPids.push(bg.pid);

    const stopAttempt = await medium.exec({ stopOpId: 'bg-stuck-1', graceMs: 200 });
    expect(stopAttempt.status).toBe('indeterminate');
    expect(stopAttempt.reason).toContain('simulated unconfirmed stop');

    // SQLite & observe() MUST honestly show indeterminate and retain the exclusive lease
    const obs = await medium.observe();
    expect(obs.indeterminateOperations.some((o) => o.opId === 'bg-stuck-1')).toBe(true);
    expect(medium.domain.getResourceOwner('port:19999')).toBe('bg-stuck-1');

    // await(process_exit) on an in-memory indeterminate op MUST refuse to claim confirmed exit!
    await expect(
      medium.await({ condition: { kind: 'process_exit', opId: 'bg-stuck-1' }, timeoutMs: 500 }),
    ).rejects.toThrow(/indeterminate/i);

    // Unrelated work MUST NOT be bricked by the indeterminate Run (Run rotates cleanly)
    const unrelated = await medium.exec({ cmd: 'echo still-healthy' });
    expect(unrelated.status).toBe('succeeded');
    expect(unrelated.stdout.trim()).toBe('still-healthy');

    // Exclusive resource lease MUST remain blocked until adjudicated
    await expect(
      medium.exec({
        cmd: 'echo blocked',
        requiredResources: ['port:19999'],
      }),
    ).rejects.toBeInstanceOf(ResourceConflictError);

    // Prune MUST preserve indeterminate op's log artifacts
    const logPath = path.join(domainPath, 'blobs', 'bg-stuck-1.stdout.log');
    expect(fs.existsSync(logPath)).toBe(true);
    medium.prune({ maxAgeMs: 0 });
    expect(fs.existsSync(logPath)).toBe(true);

    // Re-submitting same opId replays indeterminate without re-executing
    const replayedIndet = await medium.exec({
      opId: 'bg-stuck-1',
      background: true,
      requiredResources: ['port:19999'],
      cmd: `${JSON.stringify(process.execPath)} -e "console.log('STUCK_READY'); setTimeout(() => {}, 30000);"`,
    });
    expect(replayedIndet.status).toBe('indeterminate');
    expect(replayedIndet.replayed).toBe(true);

    // Actually stop the residual process, then adjudicate -> releases lease cleanly!
    const realStop = await baseDriver.terminate(stuckIdentity!, 1000);
    expect(realStop.stopped).toBe('confirmed_stopped');

    const adj = await medium.adjudicate({
      opId: 'bg-stuck-1',
      verdict: 'confirmed_stopped',
      actor: 'operator-test',
      note: 'verified residual terminated',
    });
    expect(adj.adjudication.verdict).toBe('confirmed_stopped');
    expect(medium.domain.getResourceOwner('port:19999')).toBeUndefined();

    const afterAdj = await medium.exec({
      cmd: 'echo lease-free',
      requiredResources: ['port:19999'],
    });
    expect(afterAdj.status).toBe('succeeded');
    assertDomainInvariants(domainPath);
  });

  it('prevents N4 orphan leak when background activation fails after driver.spawn', async () => {
    const driver = ReaperPlatformDriver.isAvailable() ? new ReaperPlatformDriver() : new NodePlatformDriver();
    const domain = ExecutionDomain.acquire(domainPath, 'n4-test');
    const supervisor = new ProcessSupervisor(domain, driver);
    medium = new KernelMedium({ workspaceRoot: workspace, domain, driver, supervisor, ownsDomain: true });

    const store = domain.getStore();
    const origUpdate = store.updateOperationStatus.bind(store);
    let spawnedPid: number | undefined;
    let injected = false;
    store.updateOperationStatus = ((opId: any, status: any, identity: any) => {
      if (!injected && opId === 'bg-n4-fail' && status === 'active') {
        injected = true;
        spawnedPid = identity?.pid;
        throw new Error('simulated activation failure');
      }
      return origUpdate(opId, status, identity);
    }) as typeof store.updateOperationStatus;

    await expect(
      medium.exec({
        opId: 'bg-n4-fail',
        background: true,
        cmd: `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 30000)"`,
      }),
    ).rejects.toThrow('simulated activation failure');

    expect(spawnedPid).toBeGreaterThan(0);
    cleanupPids.push(spawnedPid!);
    expect(isPidAlive(spawnedPid!)).toBe(false);

    const rec = store.getOperation('bg-n4-fail');
    expect(rec?.status).toBe('done');
    expect(rec?.result?.status).toBe('failed');
    assertDomainInvariants(domainPath);
  });

  it('honestly finalizes running background processes during KernelMedium.close()', async () => {
    medium = await KernelMedium.open(workspace, { domainPath });
    const bg = await medium.exec({
      opId: 'bg-clean-close',
      background: true,
      cmd: `${JSON.stringify(process.execPath)} -e "console.log('ALIVE'); setTimeout(() => {}, 30000);"`,
      waitUntil: { kind: 'output_match', opId: 'bg-clean-close', pattern: 'ALIVE' },
      timeoutMs: 5000,
    });
    expect(bg.status).toBe('running');
    if (bg.pid) cleanupPids.push(bg.pid);

    await medium.close();
    medium = undefined;

    expect(bg.pid ? isPidAlive(bg.pid) : false).toBe(false);

    // Re-open: operation must already be cleanly finalized as 'cancelled', NOT stuck active!
    const reopened = ExecutionDomain.acquire(domainPath, 'reopen-check');
    try {
      const op = reopened.getStore().getOperation('bg-clean-close');
      expect(op?.status).toBe('done');
      expect(op?.result?.status).toBe('cancelled');
    } finally {
      reopened.close();
    }
    assertDomainInvariants(domainPath);
  });

  it('supports serialized AbortSignal cancellation in await without killing the watched process', async () => {
    medium = await KernelMedium.open(workspace, { domainPath });
    const unusedPort = await getFreePort();
    const bg = await medium.exec({
      opId: 'bg-await-cancel',
      background: true,
      cmd: `${JSON.stringify(process.execPath)} -e "console.log('UP'); setTimeout(() => {}, 30000);"`,
      waitUntil: { kind: 'output_match', opId: 'bg-await-cancel', pattern: 'UP' },
      timeoutMs: 5000,
    });
    expect(bg.status).toBe('running');

    const ctrl = new AbortController();
    const t0 = Date.now();
    setTimeout(() => ctrl.abort(), 80);
    const awaited = await medium.await({
      condition: { kind: 'port_open', port: unusedPort, opId: 'bg-await-cancel' },
      timeoutMs: 10_000,
      signal: ctrl.signal,
    });
    const elapsed = Date.now() - t0;
    expect(awaited.status).toBe('cancelled');
    expect(elapsed).toBeLessThan(1500);

    // Cancellation MUST leave process termination to exec_tree (process still running!)
    const obs = await medium.observe();
    expect(obs.activeProcesses.some((p) => p.opId === 'bg-await-cancel')).toBe(true);

    // Pre-aborted signal returns immediately
    const preAborted = await medium.await({
      condition: { kind: 'port_open', port: unusedPort },
      timeoutMs: 5000,
      signal: ctrl.signal,
    });
    expect(preAborted.status).toBe('cancelled');

    await medium.exec({ stopOpId: 'bg-await-cancel', graceMs: 500 });
  });

  it('evaluates nested any/all concurrently with accurate file_change baseline, early-exit short-circuit, and early-output match', async () => {
    medium = await KernelMedium.open(workspace, { domainPath });
    const deadPort1 = await getFreePort();
    const deadPort2 = await getFreePort();

    // 1. Nested `any([all([never]), file_change])` must NOT spuriously trigger on existing watch.txt
    //    and MUST NOT block on the slow `all` branch once watch.txt is modified!
    const t0 = Date.now();
    const modifyTimer = setTimeout(() => {
      fs.writeFileSync(path.join(workspace, 'watch.txt'), 'updated-v2\n', 'utf8');
    }, 150);
    const anyRes = await medium.await({
      condition: {
        kind: 'any',
        conditions: [
          {
            kind: 'all',
            conditions: [
              { kind: 'port_open', port: deadPort1 },
              { kind: 'port_open', port: deadPort2 },
            ],
          },
          { kind: 'file_change', path: 'watch.txt' },
        ],
      },
      timeoutMs: 8000,
    });
    clearTimeout(modifyTimer);
    const anyElapsed = Date.now() - t0;
    expect(anyRes.status).toBe('satisfied');
    expect(anyRes.satisfiedCondition).toBe('file_change');
    expect(anyElapsed).toBeGreaterThanOrEqual(100);
    expect(anyElapsed).toBeLessThan(2500);

    // 2. Concurrent `all`: branch 2 crashes quickly while branch 1 waits on deadPort1 -> immediate short-circuit!
    const crashBg = await medium.exec({
      opId: 'bg-all-crash',
      background: true,
      cmd: `${JSON.stringify(process.execPath)} -e "setTimeout(() => process.exit(3), 80)"`,
    });
    const tAll = Date.now();
    const allRes = await medium.await({
      condition: {
        kind: 'all',
        conditions: [
          { kind: 'port_open', port: deadPort1 },
          { kind: 'port_open', port: deadPort2, opId: crashBg.opId },
        ],
      },
      timeoutMs: 8000,
    });
    expect(allRes.status).toBe('process_exited_early');
    expect(allRes.processExit?.exitCode).toBe(3);
    expect(Date.now() - tAll).toBeLessThan(2500);

    // 3. `output_match` finds early startup banner even after >24KB of subsequent stdout noise!
    const noisy = await medium.exec({
      opId: 'bg-noisy-banner',
      background: true,
      inlineMaxBytes: 2048,
      cmd: `${JSON.stringify(process.execPath)} -e "console.log('EARLY_BANNER_771'); for(let i=0;i<400;i++) console.log('pad '.repeat(20)); setTimeout(()=>{}, 10000);"`,
      waitUntil: { kind: 'output_match', opId: 'bg-noisy-banner', pattern: 'EARLY_BANNER_771' },
      timeoutMs: 5000,
    });
    expect(noisy.waitOutcome?.status).toBe('satisfied');
    expect(noisy.waitOutcome?.matchedLine).toBe('EARLY_BANNER_771');
    await medium.exec({ stopOpId: 'bg-noisy-banner', graceMs: 500 });

    // 4. Validation rejects invalid inputs fast
    await expect(
      medium.await({ condition: { kind: 'any', conditions: [] }, timeoutMs: 1000 }),
    ).rejects.toThrow(TypeError);
    await expect(
      medium.await({ condition: { kind: 'port_open', port: 0 }, timeoutMs: 1000 }),
    ).rejects.toThrow(RangeError);
    await expect(
      medium.await({ condition: { kind: 'port_open', port: 80 }, timeoutMs: -1 }),
    ).rejects.toThrow(RangeError);
  });

  it('recovers a SIGKILLed host background op, settles artifact invariants (I-ISA-6), and replays without repeating side effects', async () => {
    const effectFile = path.join(tempDir, 'sigkill-effects.log');
    const readyFile = path.join(tempDir, 'sigkill-ready.json');
    const distIndexUrl = new URL('../../dist/index.js', import.meta.url).href;
    const bgScript = `require('fs').appendFileSync(${JSON.stringify(effectFile)}, 'ran\\n'); console.log('BG_CRASH_READY'); setTimeout(() => {}, 30000);`;

    const hostWorker = [
      `import fs from 'node:fs';`,
      `import { KernelMedium } from ${JSON.stringify(distIndexUrl)};`,
      `const m = await KernelMedium.open(${JSON.stringify(workspace)}, { domainPath: ${JSON.stringify(domainPath)} });`,
      `const res = await m.exec({`,
      `  opId: 'bg-sigkill-host',`,
      `  background: true,`,
      `  execPath: process.execPath,`,
      `  args: ['-e', ${JSON.stringify(bgScript)}],`,
      `  waitUntil: { kind: 'output_match', opId: 'bg-sigkill-host', pattern: 'BG_CRASH_READY' },`,
      `  timeoutMs: 5000,`,
      `});`,
      `fs.writeFileSync(${JSON.stringify(readyFile)}, JSON.stringify({ bgPid: res.pid }));`,
      `setInterval(() => {}, 10000);`,
    ].join('\n');

    const child = spawn(process.execPath, ['--input-type=module', '-e', hostWorker], {
      cwd: workspace,
      stdio: 'pipe',
    });

    try {
      const deadline = Date.now() + 8000;
      while (!fs.existsSync(readyFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(fs.existsSync(readyFile)).toBe(true);
      const { bgPid } = JSON.parse(fs.readFileSync(readyFile, 'utf8')) as { bgPid: number };
      expect(bgPid).toBeGreaterThan(0);
      cleanupPids.push(bgPid);

      // Abruptly SIGKILL the host process while the background op is active!
      child.kill('SIGKILL');
      await new Promise<void>((resolve) => child.once('exit', () => resolve()));

      // Reopen KernelMedium -> RecoveryEngine must settle orphan & finalize its artifacts (I-ISA-6)
      medium = await KernelMedium.open(workspace, { domainPath });

      const deadDeadline = Date.now() + 2000;
      while (Date.now() < deadDeadline && isPidAlive(bgPid)) {
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(isPidAlive(bgPid)).toBe(false);

      // Retrying the same opId MUST replay the recovered result without re-executing!
      const replayed = await medium.exec({
        opId: 'bg-sigkill-host',
        background: true,
        execPath: process.execPath,
        args: ['-e', bgScript],
      });
      expect(replayed.replayed).toBe(true);
      expect(['cancelled', 'failed']).toContain(replayed.status);

      const lines = fs.readFileSync(effectFile, 'utf8').trim().split('\n').filter(Boolean);
      expect(lines).toHaveLength(1);
      assertDomainInvariants(domainPath);
    } finally {
      try {
        child.kill('SIGKILL');
      } catch {}
    }
  });

  it('coalesces concurrent Promise.all same-opId background execs and preserves exact small output on replay', async () => {
    medium = await KernelMedium.open(workspace, { domainPath });
    const req = {
      opId: 'bg-concurrent-join',
      background: true,
      execPath: process.execPath,
      args: ['-e', "console.log('EXACT_SMALL'); setTimeout(() => {}, 10000);"],
    };

    const [a, b] = await Promise.all([medium.exec(req), medium.exec(req)]);
    expect(a.status).toBe('running');
    expect(b.status).toBe('running');
    expect(a.pid).toBe(b.pid);
    expect([Boolean(a.replayed), Boolean(b.replayed)].filter(Boolean)).toHaveLength(1);
    if (a.pid) cleanupPids.push(a.pid);

    await medium.exec({ stopOpId: 'bg-concurrent-join', graceMs: 500 });

    // Small completed background op replay must return exact text without false stdoutTruncated
    const smallReq = {
      opId: 'bg-small-exact',
      background: true,
      execPath: process.execPath,
      args: ['-e', "console.log('exact-line')"],
    };
    await medium.exec({ ...smallReq, waitUntil: { kind: 'process_exit', opId: 'bg-small-exact' }, timeoutMs: 3000 });
    const replayed = await medium.exec(smallReq);
    expect(replayed.replayed).toBe(true);
    expect(replayed.stdout).toBe('exact-line\n');
    expect(replayed.stdoutTruncated).toBeUndefined();
    assertDomainInvariants(domainPath);
  });

  it('only settles await process_exit AFTER durable finalization and requiredResources release', async () => {
    const base = new NodePlatformDriver();
    const slowDriver: PlatformDriver = {
      name: base.name,
      capabilities: base.capabilities,
      spawn: (cmd, opts) => base.spawn(cmd, opts),
      terminate: (id, graceMs) => base.terminate(id, graceMs),
      verifyIdentity: async (id) => {
        await new Promise((r) => setTimeout(r, 120));
        return base.verifyIdentity(id);
      },
    };
    medium = await KernelMedium.open(workspace, { domainPath, driver: slowDriver });

    await medium.exec({
      opId: 'bg-exit-atomic',
      background: true,
      requiredResources: ['lock:atomic-exit'],
      execPath: process.execPath,
      args: ['-e', 'process.exit(0)'],
    });
    const waitRes = await medium.await({ condition: { kind: 'process_exit', opId: 'bg-exit-atomic' }, timeoutMs: 4000 });
    expect(waitRes.status).toBe('satisfied');
    expect(medium.domain.getResourceOwner('lock:atomic-exit')).toBeUndefined();
    expect(medium.domain.getStore().getOperation('bg-exit-atomic')?.status).toBe('done');

    // Immediate next op on the same exclusive resource and immediate replay must both succeed cleanly!
    const nextOp = await medium.exec({ cmd: 'echo ok', requiredResources: ['lock:atomic-exit'] });
    expect(nextOp.status).toBe('succeeded');
    const replay = await medium.exec({
      opId: 'bg-exit-atomic',
      background: true,
      requiredResources: ['lock:atomic-exit'],
      execPath: process.execPath,
      args: ['-e', 'process.exit(0)'],
    });
    expect(replay.replayed).toBe(true);
    expect(replay.status).toBe('succeeded');
    assertDomainInvariants(domainPath);
  });

  it('cleans up SQLite artifact ownership on background spillError (I-ISA-6) and syncs deletion_state during prune()', async () => {
    medium = await KernelMedium.open(workspace, { domainPath });

    // Part 1: Normal background op -> prune() must update SQLite artifacts deletion_state = 'deleted'
    await medium.exec({
      opId: 'bg-prune-sync',
      background: true,
      cmd: 'echo hello-prune',
      waitUntil: { kind: 'process_exit', opId: 'bg-prune-sync' },
      timeoutMs: 3000,
    });
    medium.prune({ maxAgeMs: 0 });
    const prunedArts = medium.domain
      .getStore()
      .listArtifacts(medium.domain.domainId)
      .filter((a) => a.ownerOperationId === 'bg-prune-sync');
    expect(prunedArts.length).toBeGreaterThanOrEqual(2);
    for (const art of prunedArts) {
      expect(art.deletionState).toBe('deleted');
      expect(fs.existsSync(art.path)).toBe(false);
    }

    // Part 2: Injected spill stream failure -> must record stdoutSpillError, omit stdoutRef, and pass I-ISA-6
    const origCws = fs.createWriteStream;
    let injected = false;
    (fs as any).createWriteStream = function (...args: Parameters<typeof fs.createWriteStream>) {
      const stream = origCws.apply(this, args);
      if (!injected && String(args[0]).endsWith('.stdout.log')) {
        injected = true;
        setTimeout(() => stream.destroy(new Error('simulated ENOSPC')), 10);
      }
      return stream;
    };
    try {
      await medium.exec({
        opId: 'bg-spill-enospc',
        background: true,
        execPath: process.execPath,
        args: ['-e', "setTimeout(() => console.log('spill-line'), 60)"],
        waitUntil: { kind: 'process_exit', opId: 'bg-spill-enospc' },
        timeoutMs: 3000,
      });
    } finally {
      (fs as any).createWriteStream = origCws;
    }

    const op = medium.domain.getStore().getOperation('bg-spill-enospc');
    expect(op?.status).toBe('done');
    expect((op?.result as any)?.stdoutSpillError).toBeTruthy();
    expect((op?.result as any)?.stdoutRef).toBeUndefined();
    assertDomainInvariants(domainPath);
  });

  it('enforces hard await deadline on stalled HTTP servers and cleanly drains in-flight vfs_tx & awaits during close()', async () => {
    const srv = http.createServer((_req, _res) => {
      // Intentionally stall response forever
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const port = (srv.address() as net.AddressInfo).port;
    medium = await KernelMedium.open(workspace, { domainPath });
    try {
      const t0 = Date.now();
      const stalled = await medium.await({
        condition: { kind: 'http_ready', url: `http://127.0.0.1:${port}/` },
        timeoutMs: 70,
      });
      expect(stalled.status).toBe('timeout');
      expect(Date.now() - t0).toBeLessThan(350);

      // Start an active await and an in-flight isolated vfs_tx, then call close() concurrently!
      const waitPromise = medium.await({
        condition: { kind: 'file_change', path: 'watch.txt' },
        timeoutMs: 10_000,
      });
      const started = path.join(tempDir, 'close-vfs-started');
      const bScript = path.join(tempDir, 'close-vfs.cjs');
      fs.writeFileSync(
        bScript,
        `const fs = require('fs'); fs.writeFileSync(${JSON.stringify(started)}, '1'); const end = Date.now() + 250; while (Date.now() < end) {}`,
      );
      const txPromise = medium.vfs_tx({
        txId: 'tx-drain-on-close',
        isolated: true,
        mutations: [{ kind: 'write', path: 'drained.txt', content: 'clean\n' }],
        branchCmd: `${JSON.stringify(process.execPath)} ${JSON.stringify(bScript)}`,
        gateCmd: 'true',
      });
      const readyDeadline = Date.now() + 4000;
      while (!fs.existsSync(started) && Date.now() < readyDeadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(fs.existsSync(started)).toBe(true);

      await Promise.all([medium.close(), medium.close()]);
      medium = undefined;

      const [waitRes, txRes] = await Promise.all([waitPromise, txPromise]);
      expect(waitRes.status).toBe('cancelled');
      expect(txRes.status).toBe('committed');
      expect(fs.readdirSync(path.join(domainPath, 'forks'))).toHaveLength(0);
      assertDomainInvariants(domainPath);
    } finally {
      srv.closeAllConnections?.();
      srv.close();
    }
  });

  it('delivers custom signals (SIGUSR1/SIGHUP) on ReaperPlatformDriver, NodePlatformDriver, and drivers without rawProcess', async () => {
    const driversToTest: Array<{ label: string; create: () => PlatformDriver }> = [];
    if (ReaperPlatformDriver.isAvailable()) {
      driversToTest.push({ label: 'reaper', create: () => new ReaperPlatformDriver() });
    }
    driversToTest.push({ label: 'node', create: () => new NodePlatformDriver() });
    driversToTest.push({
      label: 'no-rawProcess',
      create: () => {
        const inner = new NodePlatformDriver();
        return {
          name: 'custom-no-raw',
          capabilities: inner.capabilities,
          spawn: async (cmd, opts) => {
            const h = await inner.spawn(cmd, opts);
            return { ...h, rawProcess: undefined };
          },
          verifyIdentity: (id) => inner.verifyIdentity(id),
          terminate: (id, ms) => inner.terminate(id, ms),
          settleTree: (id, ms) => inner.settleTree(id, ms),
        };
      },
    });

    for (const entry of driversToTest) {
      const subDomain = path.join(tempDir, `sig-${entry.label}`);
      const m = await KernelMedium.open(workspace, { domainPath: subDomain, driver: entry.create() });
      try {
        const opId = `bg-sig-${entry.label}`;
        const bg = await m.exec({
          opId,
          background: true,
          execPath: process.execPath,
          args: [
            '-e',
            "process.on('SIGUSR1', () => console.log('GOT_SIGUSR1')); process.on('SIGHUP', () => console.log('GOT_SIGHUP')); console.log('SIG_READY'); setTimeout(() => {}, 20000);",
          ],
          waitUntil: { kind: 'output_match', opId, pattern: 'SIG_READY' },
          timeoutMs: 5000,
        });
        expect(bg.status).toBe('running');
        if (bg.pid) cleanupPids.push(bg.pid);

        const sig1 = await m.exec({ stopOpId: opId, signal: 'SIGUSR1' });
        expect(sig1.status).toBe('running');
        const wait1 = await m.await({
          condition: { kind: 'output_match', opId, pattern: 'GOT_SIGUSR1' },
          timeoutMs: 3000,
        });
        expect(wait1.status, `${entry.label} SIGUSR1`).toBe('satisfied');

        const sig2 = await m.exec({ stopOpId: opId, signal: 'SIGHUP' });
        expect(sig2.status).toBe('running');
        const wait2 = await m.await({
          condition: { kind: 'output_match', opId, pattern: 'GOT_SIGHUP' },
          timeoutMs: 3000,
        });
        expect(wait2.status, `${entry.label} SIGHUP`).toBe('satisfied');

        await expect(m.exec({ stopOpId: opId, signal: 'SIGFAKE' as NodeJS.Signals })).rejects.toThrow(RangeError);

        const stopped = await m.exec({ stopOpId: opId, graceMs: 500 });
        expect(stopped.status).toBe('stopped');
      } finally {
        await m.close();
      }
      assertDomainInvariants(subDomain);
    }
  });

  it('enforces resourceBudget on background exec (soft output_exceeded, observe peaks, hard admission rejection, sampling error)', async () => {
    medium = await KernelMedium.open(workspace, { domainPath });

    // 1. Hard memory limit rejected at admission before registering intent on unsupported driver
    if (!medium.driver.capabilities.memoryHardLimit) {
      await expect(
        medium.exec({
          opId: 'bg-hard-rejected',
          background: true,
          resourceBudget: { enforcement: 'hard', maxMemoryBytes: 64 * 1024 * 1024 },
          execPath: process.execPath,
          args: ['-e', 'console.log("never")'],
        }),
      ).rejects.toBeInstanceOf(UnsupportedCapabilityError);
      expect(medium.domain.getStore().getOperation('bg-hard-rejected')).toBeNull();
    }

    // 2. Soft maxOutputBytes stops a flooding background process cleanly with output_exceeded
    const floodRes = await medium.exec({
      opId: 'bg-budget-output',
      background: true,
      requiredResources: ['lock:bg-budget'],
      resourceBudget: { enforcement: 'soft', maxOutputBytes: 4096 },
      execPath: process.execPath,
      args: ['-e', "const chunk = 'X'.repeat(2048); setInterval(() => process.stdout.write(chunk), 10);"],
      waitUntil: { kind: 'process_exit', opId: 'bg-budget-output' },
      timeoutMs: 5000,
    });
    expect(floodRes.status).toBe('failed');
    expect(floodRes.terminationReason).toBe('output_exceeded');
    expect(medium.domain.getResourceOwner('lock:bg-budget')).toBeUndefined();

    // 2b. Zero-limit soft maxOutputBytes matches supervisor zero-limit semantics (disabled, succeeds)
    const zeroBudgetRes = await medium.exec({
      opId: 'bg-budget-zero',
      background: true,
      resourceBudget: { enforcement: 'soft', maxOutputBytes: 0 },
      execPath: process.execPath,
      args: ['-e', "console.log('ZERO_LIMIT_OK')"],
      waitUntil: { kind: 'process_exit', opId: 'bg-budget-zero' },
      timeoutMs: 5000,
    });
    expect(zeroBudgetRes.status).toBe('succeeded');
    expect(zeroBudgetRes.stdout).toContain('ZERO_LIMIT_OK');

    // 3. Observe mode records peak memory / CPU metrics without stopping the process
    const obsBg = await medium.exec({
      opId: 'bg-budget-observe',
      background: true,
      resourceBudget: { enforcement: 'observe' },
      execPath: process.execPath,
      args: ['-e', "const a = Buffer.alloc(1024 * 1024, 1); setTimeout(() => console.log('OBS_DONE', a.length), 250);"],
      waitUntil: { kind: 'process_exit', opId: 'bg-budget-observe' },
      timeoutMs: 5000,
    });
    expect(obsBg.status).toBe('succeeded');
    const obsOp = medium.domain.getStore().getOperation('bg-budget-observe');
    expect((obsOp?.result as any)?.peakMemoryBytes).toBeGreaterThan(0);

    // 4. Soft mode sampling failure triggers observation_failed on background exec
    await medium.close();
    medium = undefined;

    const failSampleDomain = path.join(tempDir, 'bg-sample-fail');
    const base = new NodePlatformDriver();
    const failSampleDriver: PlatformDriver = {
      name: 'failing-sampler',
      capabilities: base.capabilities,
      spawn: (cmd, opts) => base.spawn(cmd, opts),
      verifyIdentity: (id) => base.verifyIdentity(id),
      terminate: (id, ms) => base.terminate(id, ms),
      settleTree: (id, ms) => base.settleTree(id, ms),
      sampleMetrics: async () => {
        throw new Error('simulated procfs unavailable');
      },
    };
    const mFail = await KernelMedium.open(workspace, { domainPath: failSampleDomain, driver: failSampleDriver });
    try {
      const obsFail = await mFail.exec({
        opId: 'bg-obs-fail',
        background: true,
        resourceBudget: { enforcement: 'soft', maxMemoryBytes: 512 * 1024 * 1024 },
        execPath: process.execPath,
        args: ['-e', 'setTimeout(() => {}, 10000);'],
        waitUntil: { kind: 'process_exit', opId: 'bg-obs-fail' },
        timeoutMs: 5000,
      });
      expect(obsFail.status).toBe('failed');
      expect(obsFail.terminationReason).toBe('observation_failed');
      expect(obsFail.resourceSamplingError).toContain('simulated procfs unavailable');
    } finally {
      await mFail.close();
    }
    assertDomainInvariants(domainPath);
    assertDomainInvariants(failSampleDomain);
  });

  it('persists UTF-8-safe Head+Tail (not tail-only) when background output exceeds capture limit', async () => {
    medium = await KernelMedium.open(workspace, { domainPath });
    const script = [
      "process.stdout.write('HEAD_SENTINEL_ALPHA_001\\n');",
      "const pad = '中文测试🚀'.repeat(20) + '\\n';",
      "for (let i = 0; i < 600; i++) process.stdout.write(pad);",
      "process.stdout.write('TAIL_SENTINEL_OMEGA_999\\n');",
    ].join(' ');

    const res = await medium.exec({
      opId: 'bg-head-tail-persist',
      background: true,
      execPath: process.execPath,
      args: ['-e', script],
      waitUntil: { kind: 'process_exit', opId: 'bg-head-tail-persist' },
      timeoutMs: 5000,
    });
    expect(res.status).toBe('succeeded');
    // Both the returned ExecSyscallResult AND persisted SQLite result MUST carry UTF-8-safe Head+Tail + blob!
    expect(res.stdoutTruncated).toBe(true);
    expect(res.stdoutBlob?.blobRef).toMatch(/^blob:/);
    expect(res.stdout).toContain('HEAD_SENTINEL_ALPHA_001');
    expect(res.stdout).toContain('TAIL_SENTINEL_OMEGA_999');
    expect(res.stdout).not.toContain('\uFFFD');

    const stored = medium.domain.getStore().getOperation('bg-head-tail-persist');
    expect(stored?.status).toBe('done');
    const procRes = stored?.result as any;
    expect(procRes.isTruncated).toBe(true);
    expect(procRes.stdout).toContain('HEAD_SENTINEL_ALPHA_001');
    expect(procRes.stdout).toContain('TAIL_SENTINEL_OMEGA_999');
    expect(procRes.stdout).toMatch(/\[\.\.\. truncated \d+ bytes \.\.\.\]/);
    // Must not contain U+FFFD replacement char from broken UTF-8 multibyte cuts
    expect(procRes.stdout).not.toContain('\uFFFD');

    // Stopping a long-running background process after >64 KiB output also returns Head+Tail + blob!
    const stopScript = [
      "process.stdout.write('STOP_HEAD_001\\n');",
      "const pad = '中文停止🚀'.repeat(20) + '\\n';",
      "for (let i = 0; i < 600; i++) process.stdout.write(pad);",
      "process.stdout.write('STOP_TAIL_999\\n');",
      "setTimeout(() => {}, 20000);",
    ].join(' ');
    const runningBg = await medium.exec({
      opId: 'bg-head-tail-stop',
      background: true,
      execPath: process.execPath,
      args: ['-e', stopScript],
      waitUntil: { kind: 'output_match', opId: 'bg-head-tail-stop', pattern: 'STOP_TAIL_999' },
      timeoutMs: 5000,
    });
    expect(runningBg.status).toBe('running');
    const stoppedBg = await medium.exec({ stopOpId: 'bg-head-tail-stop', graceMs: 500 });
    expect(stoppedBg.status).toBe('stopped');
    expect(stoppedBg.stdoutTruncated).toBe(true);
    expect(stoppedBg.stdoutBlob?.blobRef).toMatch(/^blob:/);
    expect(stoppedBg.stdout).toContain('STOP_HEAD_001');
    expect(stoppedBg.stdout).toContain('STOP_TAIL_999');
    expect(stoppedBg.stdout).not.toContain('\uFFFD');
    assertDomainInvariants(domainPath);
  });
});
