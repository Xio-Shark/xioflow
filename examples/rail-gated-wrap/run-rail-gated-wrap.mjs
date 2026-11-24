#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ExecutionDomain, ProcessSupervisor } from '@xioflow/kernel';
import { runInVirtualWorkspace } from '@xioflow/kernel/wrap';

function resolveRailBinary() {
  const candidates = [];
  if (process.env.RAIL_BIN) candidates.push(process.env.RAIL_BIN);
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (dir) candidates.push(path.join(dir, 'rail'));
  }
  candidates.push(path.join(os.homedir(), '.local', 'bin', 'rail'));

  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch {}
  }
  throw new Error('rail binary not found (checked RAIL_BIN, PATH, and ~/.local/bin/rail)');
}

function shellQuote(value) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function readJsonRpcResponse(stream, targetId, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for JSON-RPC id=${targetId}`));
    }, timeoutMs);
    timer.unref?.();

    const onData = (chunk) => {
      buffer += chunk.toString('utf8');
      let nl = buffer.indexOf('\n');
      while (nl !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line) {
          try {
            const msg = JSON.parse(line);
            if (msg.id === targetId) {
              cleanup();
              resolve(msg);
              return;
            }
          } catch {}
        }
        nl = buffer.indexOf('\n');
      }
    };

    const onError = (err) => {
      cleanup();
      reject(err);
    };

    const cleanup = () => {
      clearTimeout(timer);
      stream.off('data', onData);
      stream.off('error', onError);
    };

    stream.on('data', onData);
    stream.on('error', onError);
  });
}

const railBin = resolveRailBinary();
const tempBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xioflow-rail-wrap-')));
const repoRoot = path.join(tempBase, 'repo');
const railHome = path.join(tempBase, 'rail-home');
const previousRailHome = process.env.RAIL_HOME;
process.env.RAIL_HOME = railHome;

const isolatedEnv = { ...process.env, RAIL_HOME: railHome };
fs.mkdirSync(repoRoot, { recursive: true });
fs.mkdirSync(railHome, { recursive: true });

let mcpDomain;

try {
  console.log('================================================================');
  console.log('xioflow (@xioflow/kernel) + rail Integration Verification');
  console.log('================================================================\n');

  // 1. Initialize sample git + rail repository
  execFileSync('git', ['init'], { cwd: repoRoot, env: isolatedEnv, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'demo@example.com'], { cwd: repoRoot, env: isolatedEnv });
  execFileSync('git', ['config', 'user.name', 'Demo'], { cwd: repoRoot, env: isolatedEnv });

  const initialMath = 'export function add(a, b) {\n  return a + 0;\n}\n';
  const testCode = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { add } from './math.mjs';",
    "test('add adds two numbers', () => {",
    '  assert.equal(add(2, 3), 5);',
    '});',
    '',
  ].join('\n');

  fs.writeFileSync(path.join(repoRoot, 'math.mjs'), initialMath, 'utf8');
  fs.writeFileSync(path.join(repoRoot, 'math.test.mjs'), testCode, 'utf8');
  execFileSync('git', ['add', 'math.mjs', 'math.test.mjs'], { cwd: repoRoot, env: isolatedEnv });
  execFileSync('git', ['commit', '-m', 'init buggy math'], { cwd: repoRoot, env: isolatedEnv, stdio: 'ignore' });

  execFileSync(railBin, ['init'], { cwd: repoRoot, env: isolatedEnv, stdio: 'ignore' });
  const railCfgPath = path.join(repoRoot, '.rail', 'config.json');
  const railCfg = JSON.parse(fs.readFileSync(railCfgPath, 'utf8'));
  railCfg.default_checks = ['node --test'];
  fs.writeFileSync(railCfgPath, `${JSON.stringify(railCfg, null, 2)}\n`, 'utf8');
  execFileSync(railBin, ['onboard', '--done'], { cwd: repoRoot, env: isolatedEnv, stdio: 'ignore' });
  execFileSync(
    railBin,
    ['start', 'fix-math', '--title', 'Fix add()', '--allow', 'math.mjs', '--check', 'node --test'],
    { cwd: repoRoot, env: isolatedEnv, stdio: 'ignore' },
  );

  const gateCommand = `${shellQuote(railBin)} verify`;

  // Scenario 1: Bad agent change rejected by `rail verify` inside shadow worktree
  console.log('1. Scenario 1: Shadow worktree gate rejects broken change (`rail verify`)...');
  const badAgentScript = "require('node:fs').writeFileSync('math.mjs', 'export function add(a, b) { return a - b; }\\n');";
  const rejected = await runInVirtualWorkspace({
    workspaceRoot: repoRoot,
    domainPath: path.join(tempBase, 'domain-1'),
    domainId: 'rail-wrap-1',
    command: process.execPath,
    args: ['-e', badAgentScript],
    env: { RAIL_HOME: railHome },
    gateCommand,
    inheritStdio: false,
  });
  assert.equal(rejected.status, 'gate_rejected', `expected gate_rejected, got ${rejected.status}`);
  assert.equal(rejected.gateResult?.passed, false);
  assert.equal(fs.readFileSync(path.join(repoRoot, 'math.mjs'), 'utf8'), initialMath);
  console.log(`   - status=${rejected.status}, gatePassed=${rejected.gateResult?.passed}, host file untouched: YES`);

  // Scenario 2: Valid agent fix passes `rail verify` and atomically commits to host workspace
  console.log('2. Scenario 2: Shadow worktree gate commits valid fix (`rail verify`)...');
  const fixAgentScript = "require('node:fs').writeFileSync('math.mjs', 'export function add(a, b) { return a + b; }\\n');";
  const committed = await runInVirtualWorkspace({
    workspaceRoot: repoRoot,
    domainPath: path.join(tempBase, 'domain-2'),
    domainId: 'rail-wrap-2',
    command: process.execPath,
    args: ['-e', fixAgentScript],
    env: { RAIL_HOME: railHome },
    gateCommand,
    inheritStdio: false,
  });
  assert.equal(committed.status, 'committed', `expected committed, got ${committed.status}`);
  assert.equal(committed.gateResult?.passed, true);
  assert.match(fs.readFileSync(path.join(repoRoot, 'math.mjs'), 'utf8'), /return a \+ b/);
  execFileSync('node', ['--test'], { cwd: repoRoot, env: isolatedEnv, stdio: 'ignore' });
  execFileSync(railBin, ['verify'], { cwd: repoRoot, env: isolatedEnv, stdio: 'ignore' });
  console.log(`   - status=${committed.status}, gatePassed=${committed.gateResult?.passed}, host node --test & rail verify: PASS`);

  // Scenario 3: Kernel-supervised `rail mcp` stdio service + confirmed shutdown
  console.log('3. Scenario 3: Supervising `rail mcp` via ProcessSupervisor.startService...');
  mcpDomain = ExecutionDomain.acquire(path.join(tempBase, 'domain-mcp'), 'rail-mcp-domain');
  const store = mcpDomain.getStore();
  const supervisor = new ProcessSupervisor(mcpDomain);
  store.saveTask({
    id: 'task-rail-mcp',
    domainId: mcpDomain.domainId,
    name: 'Rail MCP Supervision',
    createdAt: new Date().toISOString(),
  });
  store.saveRun({
    id: 'run-rail-mcp',
    taskId: 'task-rail-mcp',
    domainId: mcpDomain.domainId,
    owner: 'example-runner',
    status: 'running',
    startedAt: new Date().toISOString(),
  });

  const handle = await supervisor.startService({
    serviceId: 'rail-mcp',
    runId: 'run-rail-mcp',
    command: {
      execPath: railBin,
      args: ['mcp', '--cwd', repoRoot],
      cwd: repoRoot,
      stdinMode: 'stream',
      envWhiteList: { ...process.env, RAIL_HOME: railHome },
    },
    readiness: 'spawned',
    restart: 'never',
    graceMs: 1500,
  });
  await handle.ready;

  const op = store.getOperation(handle.currentInstanceOpId);
  const serverPid = op?.processIdentity?.pid;
  assert.ok(serverPid && serverPid > 0, 'expected valid rail mcp pid');

  const initPromise = readJsonRpcResponse(handle.stdout, 1);
  handle.stdin.write(`${JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'xioflow-example', version: '1.0.0' } },
  })}\n`);
  const initResp = await initPromise;
  assert.equal(initResp.result?.serverInfo?.name, 'rail');

  handle.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  const policyPromise = readJsonRpcResponse(handle.stdout, 2);
  handle.stdin.write(`${JSON.stringify({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'rail_policy', arguments: {} },
  })}\n`);
  const policyResp = await policyPromise;
  const policyText = policyResp.result?.content?.[0]?.text ?? '';
  const policyJson = JSON.parse(policyText);
  assert.ok(policyJson.effective_checks?.includes('node --test'), 'expected effective_checks in rail_policy');

  await handle.stop(1500);
  let alive = true;
  try {
    process.kill(serverPid, 0);
  } catch (err) {
    if (err.code === 'ESRCH') alive = false;
  }
  assert.equal(alive, false, `rail mcp PID ${serverPid} leaked after stop()`);
  console.log(`   - rail_policy returned effective_checks=${JSON.stringify(policyJson.effective_checks)}, PID ${serverPid} alive=${alive}`);

  console.log('\nPASS: xioflow + rail shadow gate & supervised MCP verified with 0 leaked processes!');
} finally {
  if (previousRailHome === undefined) {
    delete process.env.RAIL_HOME;
  } else {
    process.env.RAIL_HOME = previousRailHome;
  }
  mcpDomain?.close();
  fs.rmSync(tempBase, { recursive: true, force: true });
}
