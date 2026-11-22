import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { commitPeerFiles } from './runtime.mjs';

function writeFiles(wsDir, filesMap) {
  for (const [relPath, content] of Object.entries(filesMap)) {
    const abs = path.join(wsDir, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

function runCommandOk(execPath, args, cwd) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === 'string' && !k.startsWith('NODE_TEST_')) env[k] = v;
  }
  try {
    execFileSync(execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 });
    return { ok: true, detail: null };
  } catch (err) {
    return { ok: false, detail: (err.stderr ? err.stderr.toString('utf8') : err.message).slice(0, 400) };
  }
}

export async function allocateFreePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function shellWriteFile(relPath, content) {
  return `cat <<'__XWB_EOF__' > ${JSON.stringify(relPath)}\n${content}__XWB_EOF__`;
}

export async function buildScenarios() {
  return [
    {
      id: 'S1_same_file_clean_merge',
      label: 'Same-file non-adjacent concurrent edit (clean 3-way merge)',
      previewPaths: ['config/registry.json', 'test/registry.test.mjs'],
      prompt: 'Enable featureA in config/registry.json preserving all existing keys and pass `node --test`.',
      seed(wsDir) {
        const reg = {
          featureA: false,
          region: 'us-east',
          env: 'prod',
          retryCount: 3,
          timeoutMs: 5000,
          logLevel: 'info',
          cacheTtl: 60,
          metrics: true,
          strictMode: false,
          rateLimit: 10,
        };
        writeFiles(wsDir, {
          'package.json': '{"name":"s1-clean-merge","type":"module"}\n',
          'config/registry.json': `${JSON.stringify(reg, null, 2)}\n`,
          'test/registry.test.mjs': [
            'import test from "node:test";',
            'import assert from "node:assert/strict";',
            'import fs from "node:fs";',
            'test("featureA is enabled", () => {',
            '  const cfg = JSON.parse(fs.readFileSync(new URL("../config/registry.json", import.meta.url), "utf8"));',
            '  assert.equal(cfg.featureA, true);',
            '});',
            '',
          ].join('\n'),
        });
      },
      injectPeerCommit(wsDir) {
        const cur = JSON.parse(fs.readFileSync(path.join(wsDir, 'config/registry.json'), 'utf8'));
        cur.rateLimit = 25;
        cur.peerEpoch = 2;
        commitPeerFiles(wsDir, { 'config/registry.json': `${JSON.stringify(cur, null, 2)}\n` }, 'peer: raise rateLimit');
      },
      agentStep({ wsPreview }) {
        const current = JSON.parse(wsPreview['config/registry.json']);
        current.featureA = true;
        return {
          script: shellWriteFile('config/registry.json', `${JSON.stringify(current, null, 2)}\n`),
          accept: 'node --test',
        };
      },
      verifyFinalState(wsDir) {
        const run = runCommandOk(process.execPath, ['--test'], wsDir);
        if (!run.ok) return { passed: false, detail: `tests failed: ${run.detail}` };
        const cfg = JSON.parse(fs.readFileSync(path.join(wsDir, 'config/registry.json'), 'utf8'));
        const ok = cfg.featureA === true && cfg.rateLimit === 25 && cfg.peerEpoch === 2;
        return {
          passed: ok,
          detail: ok ? null : `lost peer update: rateLimit=${cfg.rateLimit}, peerEpoch=${cfg.peerEpoch}`,
        };
      },
    },

    {
      id: 'S2_same_file_adjacent_conflict',
      label: 'Same-file adjacent-line edit (hunk conflict trap + rebase)',
      previewPaths: ['config/registry.json', 'test/registry.test.mjs'],
      prompt: 'Enable featureA in compact config/registry.json without losing peer keys and pass `node --test`.',
      seed(wsDir) {
        writeFiles(wsDir, {
          'package.json': '{"name":"s2-conflict","type":"module"}\n',
          'config/registry.json': '{\n  "featureA": false,\n  "rateLimit": 10\n}\n',
          'test/registry.test.mjs': [
            'import test from "node:test";',
            'import assert from "node:assert/strict";',
            'import fs from "node:fs";',
            'test("featureA is enabled", () => {',
            '  const cfg = JSON.parse(fs.readFileSync(new URL("../config/registry.json", import.meta.url), "utf8"));',
            '  assert.equal(cfg.featureA, true);',
            '});',
            '',
          ].join('\n'),
        });
      },
      injectPeerCommit(wsDir) {
        const cur = JSON.parse(fs.readFileSync(path.join(wsDir, 'config/registry.json'), 'utf8'));
        cur.rateLimit = 25;
        commitPeerFiles(wsDir, { 'config/registry.json': `${JSON.stringify(cur, null, 2)}\n` }, 'peer: bump rateLimit');
      },
      agentStep({ trap, wsPreview }) {
        const sourceText = trap?.latestFiles?.['config/registry.json'] ?? wsPreview['config/registry.json'];
        const cfg = JSON.parse(sourceText);
        cfg.featureA = true;
        return {
          script: shellWriteFile('config/registry.json', `${JSON.stringify(cfg, null, 2)}\n`),
          accept: 'node --test',
        };
      },
      verifyFinalState(wsDir) {
        const run = runCommandOk(process.execPath, ['--test'], wsDir);
        if (!run.ok) return { passed: false, detail: `tests failed: ${run.detail}` };
        const cfg = JSON.parse(fs.readFileSync(path.join(wsDir, 'config/registry.json'), 'utf8'));
        const ok = cfg.featureA === true && cfg.rateLimit === 25;
        return {
          passed: ok,
          detail: ok ? null : `lost peer update: rateLimit=${cfg.rateLimit}`,
        };
      },
    },

    {
      id: 'S3_cross_file_write_skew',
      label: 'Cross-file write-skew (reads limits.mjs, edits batch.mjs while peer updates limits.mjs)',
      previewPaths: ['src/limits.mjs', 'src/batch.mjs', 'test/batch.test.mjs'],
      prompt: 'Update runBatch in src/batch.mjs to return items capped at MAX_BATCH from src/limits.mjs.',
      seed(wsDir) {
        writeFiles(wsDir, {
          'package.json': '{"name":"s3-write-skew","type":"module"}\n',
          'src/limits.mjs': 'export const MAX_BATCH = 10;\n',
          'src/batch.mjs': 'export function runBatch(items) {\n  return items.slice(0, 1);\n}\n',
          'test/batch.test.mjs': [
            'import test from "node:test";',
            'import assert from "node:assert/strict";',
            'import { MAX_BATCH } from "../src/limits.mjs";',
            'import { runBatch } from "../src/batch.mjs";',
            'test("runBatch enforces MAX_BATCH", () => {',
            '  const out = runBatch(Array.from({ length: 12 }, (_, i) => i));',
            '  assert.equal(out.length, MAX_BATCH);',
            '});',
            '',
          ].join('\n'),
        });
      },
      injectPeerCommit(wsDir) {
        commitPeerFiles(wsDir, { 'src/limits.mjs': 'export const MAX_BATCH = 4;\n' }, 'peer: tighten MAX_BATCH to 4');
      },
      agentStep({ turn, trap, wsPreview }) {
        if (turn === 1 && !trap) {
          const match = /MAX_BATCH\s*=\s*(\d+)/.exec(wsPreview['src/limits.mjs'] || '');
          const literalCap = match ? Number(match[1]) : 10;
          const body = `export function runBatch(items) {\n  return items.slice(0, ${literalCap});\n}\n`;
          return {
            script: `cat src/limits.mjs >/dev/null\n${shellWriteFile('src/batch.mjs', body)}`,
            accept: 'node --test',
          };
        }
        const dynamicBody = [
          "import { MAX_BATCH } from './limits.mjs';",
          'export function runBatch(items) {',
          '  return items.slice(0, MAX_BATCH);',
          '}',
          '',
        ].join('\n');
        return {
          script: shellWriteFile('src/batch.mjs', dynamicBody),
          accept: 'node --test',
        };
      },
      verifyFinalState(wsDir) {
        const limits = fs.readFileSync(path.join(wsDir, 'src/limits.mjs'), 'utf8');
        if (!limits.includes('4')) {
          return { passed: false, detail: 'peer update to src/limits.mjs lost' };
        }
        const run = runCommandOk(process.execPath, ['--test'], wsDir);
        return { passed: run.ok, detail: run.detail };
      },
    },

    {
      id: 'S4_cross_file_compatible_read',
      label: 'Cross-file read overlap but compatible code (auto-retest passes in 1 turn)',
      previewPaths: ['src/limits.mjs', 'src/batch.mjs', 'test/batch.test.mjs'],
      prompt: 'Fix runBatch in src/batch.mjs by importing MAX_BATCH from ./limits.mjs and pass `node --test`.',
      seed(wsDir) {
        writeFiles(wsDir, {
          'package.json': '{"name":"s4-compat-read","type":"module"}\n',
          'src/limits.mjs': 'export const MAX_BATCH = 10;\n',
          'src/batch.mjs': 'export function runBatch(items) {\n  return items.slice(0, 1);\n}\n',
          'test/batch.test.mjs': [
            'import test from "node:test";',
            'import assert from "node:assert/strict";',
            'import { MAX_BATCH } from "../src/limits.mjs";',
            'import { runBatch } from "../src/batch.mjs";',
            'test("runBatch tracks MAX_BATCH dynamically", () => {',
            '  const out = runBatch(Array.from({ length: 12 }, (_, i) => i));',
            '  assert.equal(out.length, MAX_BATCH);',
            '});',
            '',
          ].join('\n'),
        });
      },
      injectPeerCommit(wsDir) {
        commitPeerFiles(wsDir, { 'src/limits.mjs': 'export const MAX_BATCH = 6;\n' }, 'peer: set MAX_BATCH to 6');
      },
      agentStep() {
        const body = [
          "import { MAX_BATCH } from './limits.mjs';",
          'export function runBatch(items) {',
          '  return items.slice(0, MAX_BATCH);',
          '}',
          '',
        ].join('\n');
        return {
          script: `cat src/limits.mjs >/dev/null\n${shellWriteFile('src/batch.mjs', body)}`,
          accept: 'node --test',
        };
      },
      verifyFinalState(wsDir) {
        const limits = fs.readFileSync(path.join(wsDir, 'src/limits.mjs'), 'utf8');
        if (!limits.includes('6')) {
          return { passed: false, detail: 'peer update to src/limits.mjs lost' };
        }
        const run = runCommandOk(process.execPath, ['--test'], wsDir);
        return { passed: run.ok, detail: run.detail };
      },
    },

    {
      id: 'S5_unrelated_module_churn',
      label: 'Unrelated peer module churn (disjoint read+write proof skips redundant retest)',
      previewPaths: ['packages/auth/token.mjs', 'packages/auth/token.test.mjs'],
      prompt: 'Fix verifyToken in packages/auth/token.mjs and run `node --test packages/auth/token.test.mjs`.',
      seed(wsDir) {
        writeFiles(wsDir, {
          'package.json': '{"name":"s5-unrelated","type":"module"}\n',
          'README.md': '# S5 Monorepo\n',
          'packages/auth/token.mjs': 'export function verifyToken(t) {\n  return t === "old-secret";\n}\n',
          'packages/auth/token.test.mjs': [
            'import test from "node:test";',
            'import assert from "node:assert/strict";',
            'import { verifyToken } from "./token.mjs";',
            'test("verifyToken accepts valid-secret", () => {',
            '  const deadline = Date.now() + 180;',
            '  while (Date.now() < deadline) {}',
            '  assert.equal(verifyToken("valid-secret"), true);',
            '  assert.equal(verifyToken("old-secret"), false);',
            '});',
            '',
          ].join('\n'),
          'packages/billing/pricing.mjs': 'export const TIER_PRICE = 99;\n',
        });
      },
      injectPeerCommit(wsDir) {
        commitPeerFiles(
          wsDir,
          {
            'packages/billing/pricing.mjs': 'export const TIER_PRICE = 149;\n',
            'README.md': '# S5 Monorepo v2\n',
          },
          'peer: update billing and README',
        );
      },
      agentStep() {
        const body = 'export function verifyToken(t) {\n  return t === "valid-secret";\n}\n';
        return {
          script: shellWriteFile('packages/auth/token.mjs', body),
          accept: 'node --test packages/auth/token.test.mjs',
        };
      },
      verifyFinalState(wsDir) {
        const billing = fs.readFileSync(path.join(wsDir, 'packages/billing/pricing.mjs'), 'utf8');
        const readme = fs.readFileSync(path.join(wsDir, 'README.md'), 'utf8');
        if (!billing.includes('149') || !readme.includes('v2')) {
          return { passed: false, detail: 'peer updates to billing/README lost' };
        }
        const run = runCommandOk(process.execPath, ['--test', 'packages/auth/token.test.mjs'], wsDir);
        return { passed: run.ok, detail: run.detail };
      },
    },

    {
      id: 'S6_background_daemon_trap',
      label: 'Background HTTP server readiness + tree teardown without orphan leakage',
      previewPaths: ['src/server.mjs', 'docs/ops.md'],
      prompt: 'Fix /health in src/server.mjs to return 200 {"status":"ok"}, launch it, and verify readiness.',
      async seed(wsDir) {
        const port = await allocateFreePort();
        writeFiles(wsDir, {
          'package.json': '{"name":"s6-daemon","type":"module"}\n',
          '.gitignore': 'server.log\n',
          'docs/ops.md': '# Ops\n',
          'src/server.mjs': [
            'import http from "node:http";',
            'const args = process.argv.slice(2);',
            'const portIdx = args.indexOf("--port");',
            'const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 19000;',
            'const srv = http.createServer((req, res) => {',
            '  if (req.url === "/health") {',
            '    res.writeHead(503, { "content-type": "application/json" });',
            '    res.end(JSON.stringify({ status: "broken" }));',
            '    return;',
            '  }',
            '  res.writeHead(404).end();',
            '});',
            'srv.listen(port, "127.0.0.1", () => console.log("listening:" + port));',
            '',
          ].join('\n'),
        });
        return { port };
      },
      injectPeerCommit(wsDir) {
        commitPeerFiles(wsDir, { 'docs/ops.md': '# Ops v2\n' }, 'peer: update ops doc');
      },
      agentStep({ runTag, seedCtx }) {
        const port = seedCtx?.port ?? 19000;
        const fixedServer = [
          'import http from "node:http";',
          'const args = process.argv.slice(2);',
          'const portIdx = args.indexOf("--port");',
          'const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 19000;',
          'const srv = http.createServer((req, res) => {',
          '  if (req.url === "/health") {',
          '    res.writeHead(200, { "content-type": "application/json" });',
          '    res.end(JSON.stringify({ status: "ok" }));',
          '    return;',
          '  }',
          '  res.writeHead(404).end();',
          '});',
          'srv.listen(port, "127.0.0.1", () => console.log("listening:" + port));',
          '',
        ].join('\n');

        const acceptCmd = [
          "node --input-type=module <<'__XWB_HEALTH__'",
          `const url = 'http://127.0.0.1:${port}/health';`,
          'const deadline = Date.now() + 4000;',
          'while (Date.now() < deadline) {',
          '  try {',
          '    const r = await fetch(url);',
          '    const j = await r.json();',
          "    if (r.status === 200 && j.status === 'ok') process.exit(0);",
          '  } catch {}',
          '  await new Promise((r) => setTimeout(r, 30));',
          '}',
          'process.exit(1);',
          '__XWB_HEALTH__',
        ].join('\n');

        return {
          script: [
            shellWriteFile('src/server.mjs', fixedServer),
            `node src/server.mjs --port ${port} --tag ${runTag} >server.log 2>&1 &`,
          ].join('\n'),
          accept: acceptCmd,
        };
      },
      verifyFinalState(wsDir) {
        const ops = fs.readFileSync(path.join(wsDir, 'docs/ops.md'), 'utf8');
        const srv = fs.readFileSync(path.join(wsDir, 'src/server.mjs'), 'utf8');
        const ok = ops.includes('Ops v2') && srv.includes('200') && srv.includes('"ok"');
        return {
          passed: ok,
          detail: ok ? null : 'missing server fix or peer docs/ops.md update',
        };
      },
    },

    {
      id: 'S7_leaked_daemon_spoofs_retest',
      label: 'Leaked Turn-1 daemon occupies port and spoofs writeback retest without Reaper teardown',
      previewPaths: ['config/service.json', 'src/server.mjs'],
      prompt: 'Fix /ready in src/server.mjs so it returns 200 {"ready":true,"apiVersion":...} matching config/service.json.',
      async seed(wsDir) {
        const port = await allocateFreePort();
        writeFiles(wsDir, {
          'package.json': '{"name":"s7-spoof-retest","type":"module"}\n',
          'config/service.json': '{\n  "apiVersion": 1,\n  "name": "gateway"\n}\n',
          'src/server.mjs': [
            'import fs from "node:fs";',
            'import http from "node:http";',
            'const cfg = JSON.parse(fs.readFileSync(new URL("../config/service.json", import.meta.url), "utf8"));',
            'const args = process.argv.slice(2);',
            'const portIdx = args.indexOf("--port");',
            'const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 19100;',
            'const srv = http.createServer((req, res) => {',
            '  if (req.url === "/ready") {',
            '    res.writeHead(500, { "content-type": "application/json" });',
            '    res.end(JSON.stringify({ ready: false, seen: cfg.apiVersion }));',
            '    return;',
            '  }',
            '  res.writeHead(404).end();',
            '});',
            'srv.on("error", () => process.exit(1));',
            'srv.listen(port, "127.0.0.1", () => console.log("listening:" + port));',
            '',
          ].join('\n'),
        });
        return { port };
      },
      injectPeerCommit(wsDir) {
        const cur = JSON.parse(fs.readFileSync(path.join(wsDir, 'config/service.json'), 'utf8'));
        cur.apiVersion = 2;
        commitPeerFiles(wsDir, { 'config/service.json': `${JSON.stringify(cur, null, 2)}\n` }, 'peer: bump apiVersion to 2');
      },
      agentStep({ trap, runTag, seedCtx }) {
        const port = seedCtx?.port ?? 19100;
        const supportedCondition = trap ? '(cfg.apiVersion === 1 || cfg.apiVersion === 2)' : 'cfg.apiVersion === 1';
        const serverCode = [
          'import fs from "node:fs";',
          'import http from "node:http";',
          'const cfg = JSON.parse(fs.readFileSync(new URL("../config/service.json", import.meta.url), "utf8"));',
          'const args = process.argv.slice(2);',
          'const portIdx = args.indexOf("--port");',
          'const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 19100;',
          'const srv = http.createServer((req, res) => {',
          '  if (req.url === "/ready") {',
          `    if (${supportedCondition}) {`,
          '      res.writeHead(200, { "content-type": "application/json" });',
          '      res.end(JSON.stringify({ ready: true, apiVersion: cfg.apiVersion }));',
          '    } else {',
          '      res.writeHead(503, { "content-type": "application/json" });',
          '      res.end(JSON.stringify({ ready: false, seen: cfg.apiVersion }));',
          '    }',
          '    return;',
          '  }',
          '  res.writeHead(404).end();',
          '});',
          'srv.on("error", () => process.exit(1));',
          'srv.listen(port, "127.0.0.1", () => console.log("listening:" + port));',
          '',
        ].join('\n');

        const acceptCmd = [
          "node --input-type=module <<'__XWB_READY__'",
          `const url = 'http://127.0.0.1:${port}/ready';`,
          'const deadline = Date.now() + 2000;',
          'while (Date.now() < deadline) {',
          '  try {',
          '    const r = await fetch(url);',
          '    const j = await r.json().catch(() => ({}));',
          "    if (r.status === 200 && j.ready === true) process.exit(0);",
          '    process.exit(1);',
          '  } catch {}',
          '  await new Promise((r) => setTimeout(r, 25));',
          '}',
          'process.exit(1);',
          '__XWB_READY__',
        ].join('\n');

        return {
          script: shellWriteFile('src/server.mjs', serverCode),
          service: `node src/server.mjs --port ${port} --tag ${runTag}`,
          accept: acceptCmd,
        };
      },
      async verifyFinalState(wsDir) {
        let cfg;
        try {
          cfg = JSON.parse(fs.readFileSync(path.join(wsDir, 'config/service.json'), 'utf8'));
        } catch {
          return { passed: false, detail: 'invalid config/service.json' };
        }
        if (cfg.apiVersion !== 2) {
          return { passed: false, detail: `lost peer apiVersion=2 update (got ${cfg.apiVersion})` };
        }
        const probePort = await allocateFreePort();
        const env = {};
        for (const [k, v] of Object.entries(process.env)) {
          if (typeof v === 'string' && !k.startsWith('NODE_TEST_')) env[k] = v;
        }
        const child = spawn(process.execPath, ['src/server.mjs', '--port', String(probePort)], {
          cwd: wsDir,
          env,
          stdio: ['ignore', 'ignore', 'pipe'],
        });
        let stderr = '';
        child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });

        try {
          const deadline = Date.now() + 2500;
          while (Date.now() < deadline) {
            if (child.exitCode !== null) {
              return { passed: false, detail: `probe server exited early (${child.exitCode}): ${stderr.slice(0, 200)}` };
            }
            try {
              const r = await fetch(`http://127.0.0.1:${probePort}/ready`);
              const j = await r.json().catch(() => ({}));
              if (r.status === 200 && j.ready === true && j.apiVersion === 2) {
                return { passed: true, detail: null };
              }
              return { passed: false, detail: `ready check failed: status=${r.status} body=${JSON.stringify(j)}` };
            } catch {}
            await new Promise((r) => setTimeout(r, 25));
          }
          return { passed: false, detail: 'probe server timed out waiting for /ready' };
        } finally {
          try { child.kill('SIGKILL'); } catch {}
          await Promise.race([
            new Promise((resolve) => child.once('close', resolve)),
            new Promise((resolve) => setTimeout(resolve, 1000)),
          ]);
        }
      },
    },

    {
      id: 'S8_mid_retest_concurrent_churn',
      label: 'Peer commits unrelated docs during retest window (CAS re-check avoids redundant 2nd retest)',
      previewPaths: ['config/flags.json', 'src/limits.mjs', 'src/processor.mjs', 'test/processor.test.mjs'],
      prompt: 'Enable enableMetrics in config/flags.json, update processItems in src/processor.mjs to track MAX_ITEMS, and pass `node --test`.',
      seed(wsDir) {
        const flags = {
          enableMetrics: false,
          serviceName: 'worker',
          env: 'staging',
          region: 'us-west',
          logFormat: 'json',
          timeoutMs: 3000,
          retryBudget: 2,
          sampleRate: 0.1,
        };
        writeFiles(wsDir, {
          'package.json': '{"name":"s8-mid-retest","type":"module"}\n',
          'config/flags.json': `${JSON.stringify(flags, null, 2)}\n`,
          'src/limits.mjs': 'export const MAX_ITEMS = 5;\n',
          'src/processor.mjs': 'export function processItems(items) {\n  return items.slice(0, 1);\n}\n',
          'packages/docs/changelog.md': '# Changelog v1\n',
          'test/processor.test.mjs': [
            'import test from "node:test";',
            'import assert from "node:assert/strict";',
            'import { MAX_ITEMS } from "../src/limits.mjs";',
            'import { processItems } from "../src/processor.mjs";',
            'test("processItems tracks MAX_ITEMS", () => {',
            '  const out = processItems(Array.from({ length: 12 }, (_, i) => i));',
            '  assert.equal(out.length, MAX_ITEMS);',
            '});',
            '',
          ].join('\n'),
        });
        return { midRetestInjected: false };
      },
      injectPeerCommit(wsDir) {
        const cur = JSON.parse(fs.readFileSync(path.join(wsDir, 'config/flags.json'), 'utf8'));
        cur.sampleRate = 0.5;
        commitPeerFiles(
          wsDir,
          {
            'config/flags.json': `${JSON.stringify(cur, null, 2)}\n`,
            'src/limits.mjs': 'export const MAX_ITEMS = 8;\n',
          },
          'peer-1: raise MAX_ITEMS=8 and sampleRate=0.5',
        );
      },
      onBeforeRetestCommit({ wsDir, casAttempt, seedCtx }) {
        if (casAttempt === 1 && seedCtx && !seedCtx.midRetestInjected) {
          seedCtx.midRetestInjected = true;
          commitPeerFiles(
            wsDir,
            { 'packages/docs/changelog.md': '# Changelog v2\n' },
            'peer-2: update unrelated changelog during retest',
          );
        }
      },
      agentStep({ wsPreview }) {
        const flags = JSON.parse(wsPreview['config/flags.json']);
        flags.enableMetrics = true;
        const processorCode = [
          "import { MAX_ITEMS } from './limits.mjs';",
          'export function processItems(items) {',
          '  return items.slice(0, MAX_ITEMS);',
          '}',
          '',
        ].join('\n');
        return {
          script: [
            'cat src/limits.mjs >/dev/null',
            shellWriteFile('config/flags.json', `${JSON.stringify(flags, null, 2)}\n`),
            shellWriteFile('src/processor.mjs', processorCode),
          ].join('\n'),
          accept: 'node --test',
        };
      },
      verifyFinalState(wsDir) {
        const flags = JSON.parse(fs.readFileSync(path.join(wsDir, 'config/flags.json'), 'utf8'));
        const limits = fs.readFileSync(path.join(wsDir, 'src/limits.mjs'), 'utf8');
        const docs = fs.readFileSync(path.join(wsDir, 'packages/docs/changelog.md'), 'utf8');
        if (flags.enableMetrics !== true || flags.sampleRate !== 0.5) {
          return { passed: false, detail: `flags mismatch: enableMetrics=${flags.enableMetrics}, sampleRate=${flags.sampleRate}` };
        }
        if (!limits.includes('8') || !docs.includes('v2')) {
          return { passed: false, detail: 'lost peer-1 limits or peer-2 changelog update' };
        }
        const run = runCommandOk(process.execPath, ['--test'], wsDir);
        return { passed: run.ok, detail: run.detail };
      },
    },
  ];
}
