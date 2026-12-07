import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  arbiterManifestPath,
  connectWorkspace,
  isProcessAlive,
  readArbiterManifest,
  WorkspaceArbiterClient,
  WorkspaceArbiterServer,
} from '../../src/arbiter/index.js';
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

describe('Micro-Arbiter hardening (remote await cancel, live epoch fencing, dead-client session reaping)', () => {
  let tempDir: string;
  let workspace: string;
  let domainPath: string;

  beforeEach(() => {
    tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xio-arb-harden-')));
    workspace = path.join(tempDir, 'repo');
    domainPath = path.join(tempDir, 'domain');
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(workspace, 'a.txt'), 'hello\n', 'utf8');
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: workspace });
    execFileSync('git', ['config', 'user.email', 'test@xioflow.local'], { cwd: workspace });
    execFileSync('git', ['config', 'user.name', 'Xio Test'], { cwd: workspace });
    execFileSync('git', ['add', '.'], { cwd: workspace });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: workspace });
  });

  afterEach(() => {
    const manifest = readArbiterManifest(domainPath);
    if (manifest && isProcessAlive(manifest.pid)) {
      try {
        process.kill(manifest.pid, 'SIGTERM');
      } catch {}
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('cancels remote await over UDS via AbortSignal without terminating the watched background process', async () => {
    const server = new WorkspaceArbiterServer({
      workspaceRoot: workspace,
      domainPath,
      idleTimeoutMs: 0,
    });
    const manifest = await server.start();
    const client = new WorkspaceArbiterClient(manifest, 'cancel-client');
    await client.registerHello();

    try {
      const unusedPort = await getFreePort();
      const bg = await client.exec({
        opId: 'remote-bg-cancel-test',
        background: true,
        execPath: process.execPath,
        args: ['-e', "console.log('BG_UP'); setTimeout(() => {}, 30000);"],
        waitUntil: { kind: 'output_match', opId: 'remote-bg-cancel-test', pattern: 'BG_UP' },
        timeoutMs: 5000,
      });
      expect(bg.status).toBe('running');

      const ctrl = new AbortController();
      const t0 = Date.now();
      setTimeout(() => ctrl.abort(), 100);
      const waitRes = await client.await({
        condition: { kind: 'port_open', port: unusedPort, opId: bg.opId },
        timeoutMs: 10_000,
        signal: ctrl.signal,
      });
      expect(waitRes.status).toBe('cancelled');
      expect(Date.now() - t0).toBeLessThan(2000);

      // Process MUST still be running (await cancellation does not kill processes)
      const obs = await client.observe();
      expect(obs.activeProcesses.some((p) => p.opId === bg.opId)).toBe(true);

      await client.exec({ stopOpId: bg.opId, graceMs: 500 });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('rejects requests at the IPC authentication layer as soon as the domain epoch is fenced', async () => {
    const server = new WorkspaceArbiterServer({
      workspaceRoot: workspace,
      domainPath,
      idleTimeoutMs: 0,
    });
    const manifest = await server.start();
    const client = new WorkspaceArbiterClient(manifest, 'fence-client');
    await client.registerHello();

    try {
      const before = await client.ping();
      expect(before.ok).toBe(true);

      // Fence the underlying domain store (simulating lost heartbeat / split-brain takeover)
      server.getMedium().domain.getStore().fence();

      await expect(client.observe()).rejects.toThrow(/capability_rejected/);
    } finally {
      await client.close().catch(() => {});
      await server.close();
    }
  });

  it('reaps sessions of SIGKILLed external clients and auto-exits when idle instead of pinning the daemon', async () => {
    const readyFile = path.join(tempDir, 'client-connected.json');
    const distIndexUrl = new URL('../../dist/index.js', import.meta.url).href;
    const workerCode = [
      `import fs from 'node:fs';`,
      `import { connectWorkspace } from ${JSON.stringify(distIndexUrl)};`,
      `const client = await connectWorkspace(${JSON.stringify(workspace)}, {`,
      `  domainPath: ${JSON.stringify(domainPath)},`,
      `  sessionId: 'doomed-child-session',`,
      `  idleTimeoutMs: 250,`,
      `});`,
      `fs.writeFileSync(${JSON.stringify(readyFile)}, JSON.stringify({ arbiterPid: client.manifest.pid, childPid: process.pid }));`,
      `setInterval(() => {}, 10_000);`,
    ].join('\n');

    const child = spawn(process.execPath, ['--input-type=module', '-e', workerCode], {
      cwd: workspace,
      stdio: 'pipe',
    });

    try {
      const deadline = Date.now() + 8000;
      while (!fs.existsSync(readyFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(fs.existsSync(readyFile)).toBe(true);
      const info = JSON.parse(fs.readFileSync(readyFile, 'utf8')) as { arbiterPid: number; childPid: number };
      expect(isProcessAlive(info.arbiterPid)).toBe(true);

      // Abruptly SIGKILL the client process without calling client.close() / bye!
      child.kill('SIGKILL');
      await new Promise<void>((resolve) => child.once('exit', () => resolve()));

      // Arbiter MUST reap the dead child's session and auto-exit cleanly!
      const exitDeadline = Date.now() + 5000;
      while (Date.now() < exitDeadline && isProcessAlive(info.arbiterPid)) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(isProcessAlive(info.arbiterPid)).toBe(false);
      expect(fs.existsSync(arbiterManifestPath(domainPath))).toBe(false);
    } finally {
      try {
        child.kill('SIGKILL');
      } catch {}
    }
  });

  it('aborts in-flight await RPCs owned by a SIGKILLed client so the arbiter auto-exits instead of pinning', async () => {
    let idleShutdown = false;
    const server = new WorkspaceArbiterServer({
      workspaceRoot: workspace,
      domainPath,
      idleTimeoutMs: 200,
      onIdleShutdown: () => {
        idleShutdown = true;
      },
    });
    const manifest = await server.start();
    const readyFile = path.join(tempDir, 'await-worker-ready');
    const distArbiterUrl = new URL('../../dist/arbiter/index.js', import.meta.url).href;
    const workerScript = path.join(tempDir, 'await-worker.mjs');
    fs.writeFileSync(
      workerScript,
      [
        `import fs from 'node:fs';`,
        `import { WorkspaceArbiterClient } from ${JSON.stringify(distArbiterUrl)};`,
        `const client = new WorkspaceArbiterClient(${JSON.stringify(manifest)}, 'doomed-await-session');`,
        `await client.registerHello();`,
        `fs.writeFileSync(${JSON.stringify(readyFile)}, '1');`,
        `await client.await({ condition: { kind: 'file_change', path: 'a.txt' }, timeoutMs: 25000 });`,
      ].join('\n'),
      'utf8',
    );

    const child = spawn(process.execPath, [workerScript], { cwd: workspace, stdio: 'pipe' });
    try {
      const readyDeadline = Date.now() + 5000;
      while (!fs.existsSync(readyFile) && Date.now() < readyDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(fs.existsSync(readyFile)).toBe(true);
      await new Promise((r) => setTimeout(r, 80));

      child.kill('SIGKILL');
      await new Promise<void>((resolve) => child.once('exit', () => resolve()));

      const exitDeadline = Date.now() + 3000;
      while (!idleShutdown && Date.now() < exitDeadline) {
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(idleShutdown).toBe(true);
    } finally {
      try {
        child.kill('SIGKILL');
      } catch {}
      await server.close();
    }
  });

  it('waits for full ipcServer & medium shutdown on concurrent server.close() and detects PID reuse in pruneDeadSessionsAsync()', async () => {
    const server = new WorkspaceArbiterServer({
      workspaceRoot: workspace,
      domainPath,
      idleTimeoutMs: 0,
    });
    const manifest = await server.start();
    const client = new WorkspaceArbiterClient(manifest, 'reuse-client');
    await client.registerHello();

    try {
      // Simulate PID reuse: live PID (process.pid) with a stale OS startTimeMs that does NOT match current process!
      const sessionsMap = (server as any).activeSessions as Map<
        string,
        { pid?: number; startTimeMs: number | null; lastSeenAt: number }
      >;
      sessionsMap.set('reused-pid-session', {
        pid: process.pid,
        startTimeMs: 1_000_000_000_000, // mismatched historical start time
        lastSeenAt: Date.now(),
      });
      server.getMedium().getSession('reused-pid-session');
      expect(server.getDiagnostics().activeSessions).toBe(2);

      // Even though isProcessAlive(process.pid) is TRUE, startTimeMs mismatch MUST reap the recycled-PID session!
      await server.pruneDeadSessionsAsync();
      expect(sessionsMap.has('reused-pid-session')).toBe(false);
      expect(sessionsMap.has('reuse-client')).toBe(true);

      await Promise.all([client.close(), client.close()]);

      // Concurrent close(): second caller MUST NOT return before medium.close() actually finishes!
      const realMedium = server.getMedium();
      let mediumClosed = false;
      const origMediumClose = realMedium.close.bind(realMedium);
      realMedium.close = async () => {
        await new Promise((r) => setTimeout(r, 120));
        await origMediumClose();
        mediumClosed = true;
      };

      const firstClose = server.close();
      const secondClose = server.close();
      await secondClose;
      expect(mediumClosed).toBe(true);
      await firstClose;
      expect(server.getDiagnostics().activeSessions).toBe(0);
      expect(fs.existsSync(manifest.socketPath)).toBe(false);
    } finally {
      await server.close();
    }
  });
});
