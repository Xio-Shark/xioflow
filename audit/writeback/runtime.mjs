import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodePlatformDriver, ReaperPlatformDriver } from '../../dist/index.js';
import {
  collectReadTracking,
  normalizeAccessTimes,
  probeReadTracking,
} from '../../dist/workspace/read-tracking.js';

export const ATTEMPT_TOOL_SCHEMA = {
  type: 'function',
  function: {
    name: 'attempt',
    description: 'Run script and accept check atomically against an isolated baseline.',
    parameters: {
      type: 'object',
      properties: {
        script: { type: 'string', description: 'Shell commands to inspect and edit files.' },
        service: { type: 'string', description: 'Optional daemon started before accept and reaped after.' },
        accept: { type: 'string', description: 'Verification command that must exit 0 to write back.' },
        timeoutMs: { type: 'integer', description: 'Timeout in ms.' },
      },
      required: ['script', 'accept'],
      additionalProperties: false,
    },
  },
};

export const ARMS = [
  'inplace-shell',
  'git-worktree-merge',
  'git-worktree-retest-all',
  'xio-writeback',
];

export const WRITEBACK_SYSTEM_PROMPT = [
  'You are a software engineering agent with one tool: `attempt({ script, service?, accept, timeoutMs? })`.',
  'Put inspection/edit shell commands in `script`, any long-lived daemon in `service`, and the verification command in `accept`.',
  'Only clean verified results are written back; if trapped by a failure, conflict, dirty workspace, or stale read, adapt to the reported trap diff and retry.',
].join('\n');

const MAX_OUTPUT_CHARS = 8192;
const LOCK_STALE_MS = 30_000;
const SKIP_VFS_TOP = new Set(['.git', '.xioflow-kernel', '.xioflow']);
const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4));

function nsToMs(ns) {
  return Math.round((Number(ns) / 1e6) * 1000) / 1000;
}

function nowNs() {
  return process.hrtime.bigint();
}

function gitRun(cwd, args, options = {}) {
  return execFileSync('git', ['-c', 'core.quotePath=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
  });
}

export function getHead(repoDir) {
  return gitRun(repoDir, ['rev-parse', 'HEAD']).trim();
}

export function isCleanWorkingTree(repoDir) {
  return gitRun(repoDir, ['status', '--porcelain']).trim() === '';
}

function resolveGitCommonDir(repoDir) {
  const raw = gitRun(repoDir, ['rev-parse', '--git-common-dir']).trim();
  return path.resolve(repoDir, raw);
}

function isPidDead(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return err?.code === 'ESRCH';
  }
}

function tryAcquireDirLock(lockDir) {
  const ownerFile = path.join(lockDir, 'owner.json');
  try {
    fs.mkdirSync(lockDir);
    fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, ts: Date.now() }), 'utf8');
    return true;
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
    try {
      const st = fs.statSync(lockDir);
      const raw = fs.existsSync(ownerFile) ? fs.readFileSync(ownerFile, 'utf8') : null;
      if (raw) {
        const info = JSON.parse(raw);
        if (Date.now() - Number(info.ts ?? 0) > LOCK_STALE_MS && isPidDead(Number(info.pid))) {
          fs.rmSync(lockDir, { recursive: true, force: true });
        }
      } else if (Date.now() - st.mtimeMs > LOCK_STALE_MS * 2) {
        fs.rmSync(lockDir, { recursive: true, force: true });
      }
    } catch {}
    return false;
  }
}

function releaseDirLock(lockDir) {
  fs.rmSync(lockDir, { recursive: true, force: true });
}

export async function withRepoLock(repoDir, fn, { timeoutMs = 10_000 } = {}) {
  const lockDir = path.join(resolveGitCommonDir(repoDir), 'xwb-writeback.lock');
  const deadline = Date.now() + timeoutMs;
  while (!tryAcquireDirLock(lockDir)) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for repository writeback lock: ${lockDir}`);
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  try {
    return await fn();
  } finally {
    releaseDirLock(lockDir);
  }
}

export function withRepoLockSync(repoDir, fn, { timeoutMs = 10_000 } = {}) {
  const lockDir = path.join(resolveGitCommonDir(repoDir), 'xwb-writeback.lock');
  const deadline = Date.now() + timeoutMs;
  while (!tryAcquireDirLock(lockDir)) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for sync repository writeback lock: ${lockDir}`);
    }
    Atomics.wait(SLEEP_ARR, 0, 0, 5);
  }
  try {
    return fn();
  } finally {
    releaseDirLock(lockDir);
  }
}

function createAttemptWrapper(script, accept, statusFile, service, serviceLogFile) {
  const lines = [
    '(',
    script,
    ')',
    '__xwb_script_rc=$?',
    `printf 'script:%d\\n' "$__xwb_script_rc" > ${JSON.stringify(statusFile)}`,
    'if [ "$__xwb_script_rc" -ne 0 ]; then',
    '  exit "$__xwb_script_rc"',
    'fi',
  ];
  if (typeof service === 'string' && service.trim()) {
    lines.push(
      '(',
      service,
      `) </dev/null >${JSON.stringify(serviceLogFile)} 2>&1 &`,
    );
  }
  lines.push(
    'printf "\\n---XWB_ACCEPT_BEGIN---\\n"',
    'printf "\\n---XWB_ACCEPT_BEGIN---\\n" >&2',
    '(',
    accept,
    ')',
    '__xwb_accept_rc=$?',
    `printf 'accept:%d\\n' "$__xwb_accept_rc" >> ${JSON.stringify(statusFile)}`,
    'exit "$__xwb_accept_rc"',
  );
  return lines.join('\n');
}

function createRetestWrapper(accept, service, serviceLogFile) {
  if (typeof service === 'string' && service.trim()) {
    return [
      '(',
      service,
      `) </dev/null >${JSON.stringify(serviceLogFile)} 2>&1 &`,
      '(',
      accept,
      ')',
    ].join('\n');
  }
  return accept;
}

function parsePhaseStatus(statusFile, rawExitCode) {
  let scriptExitCode = rawExitCode ?? 1;
  let acceptExitCode = null;
  try {
    const lines = fs.readFileSync(statusFile, 'utf8').trim().split('\n');
    for (const line of lines) {
      if (line.startsWith('script:')) scriptExitCode = Number(line.slice(7));
      else if (line.startsWith('accept:')) acceptExitCode = Number(line.slice(7));
    }
  } catch {}
  return {
    phase: acceptExitCode !== null ? 'accept' : 'script',
    scriptExitCode,
    acceptExitCode,
  };
}

function splitOutputPhases(combined) {
  const marker = '---XWB_ACCEPT_BEGIN---';
  const idx = combined.indexOf(marker);
  if (idx === -1) return { scriptOut: combined, acceptOut: '' };
  return {
    scriptOut: combined.slice(0, idx),
    acceptOut: combined.slice(idx + marker.length),
  };
}

function truncateTail(str, maxChars = MAX_OUTPUT_CHARS) {
  if (str.length <= maxChars) return str;
  return `...[truncated ${str.length - maxChars} chars]...\n${str.slice(-maxChars)}`;
}

function appendServiceLogIfPresent(output, serviceLogFile) {
  if (!serviceLogFile || !fs.existsSync(serviceLogFile)) return output;
  try {
    const svc = fs.readFileSync(serviceLogFile, 'utf8').trim();
    if (!svc) return output;
    return `${output}\n---service log---\n${svc}`;
  } catch {
    return output;
  }
}

function buildCleanChildEnv(envExtra = {}, scratchDir = null) {
  const env = {};
  for (const [k, v] of Object.entries({ ...process.env, ...envExtra })) {
    if (typeof v !== 'string') continue;
    if (k.startsWith('NODE_TEST_') || k === 'NODE_COMPILE_CACHE' || k === 'PYTHONPYCACHEPREFIX') continue;
    env[k] = v;
  }
  if (scratchDir) {
    const pycacheDir = path.join(scratchDir, 'pycache');
    fs.mkdirSync(pycacheDir, { recursive: true });
    env.PYTHONPYCACHEPREFIX = pycacheDir;
  }
  return env;
}

async function runPlainShell(command, cwd, envExtra, timeoutMs = 15_000, options = {}) {
  return await new Promise((resolve) => {
    const child = spawn('/bin/sh', ['-c', command], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: buildCleanChildEnv(envExtra, options.scratchDir ?? null),
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const cap = 64 * 1024;
    child.stdout.on('data', (chunk) => {
      if (stdout.length < cap) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < cap) stderr += chunk.toString('utf8');
    });
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch {}
    }, timeoutMs);
    child.once('error', (err) => {
      clearTimeout(timer);
      resolve({ exitCode: 127, signal: null, timedOut: false, stdout, stderr: err.message, vfsEvents: undefined });
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({
        exitCode: timedOut ? 124 : (code ?? (signal ? 128 : 1)),
        signal,
        timedOut,
        stdout,
        stderr,
        vfsEvents: undefined,
      });
    });
  });
}

async function runSupervisedShell(driver, command, cwd, envExtra, timeoutMs = 15_000, options = {}) {
  const cleanEnv = buildCleanChildEnv(envExtra, options.scratchDir ?? null);
  const handle = await driver.spawn(
    {
      execPath: '/bin/sh',
      args: ['-c', command],
      cwd,
      envWhiteList: cleanEnv,
    },
    { vfsTrace: Boolean(options.vfsTrace) },
  );

  let stdout = '';
  let stderr = '';
  const cap = 64 * 1024;
  handle.stdout.on('data', (chunk) => {
    const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    if (stdout.length < cap) stdout += text;
  });
  handle.stderr.on('data', (chunk) => {
    const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    if (stderr.length < cap) stderr += text;
  });

  handle.releaseGate?.();

  let timedOut = false;
  let timer;
  const exitResult = await Promise.race([
    (handle.onRootExit ?? handle.onExit),
    new Promise((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve({ exitCode: 124, signal: null });
      }, timeoutMs);
    }),
  ]);
  clearTimeout(timer);

  await driver.settleTree?.(handle.identity, 50).catch(() => {});
  const stopResult = await driver.terminate(handle.identity, 150).catch(() => ({
    stopped: 'cannot_determine',
    scope: 'unknown',
  }));
  await Promise.race([
    handle.onExit.catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, 250)),
  ]);
  const vfsEvents = driver.consumeVfsEvents?.(handle.identity);

  return {
    exitCode: timedOut ? 124 : (exitResult?.exitCode ?? (exitResult?.signal ? 128 : 1)),
    signal: exitResult?.signal ?? null,
    timedOut,
    stdout,
    stderr,
    stopResult,
    vfsEvents,
  };
}

function createWorktree(repoDir, worktreeDir, commitSha) {
  gitRun(repoDir, ['worktree', 'add', '--detach', '--quiet', worktreeDir, commitSha]);
  return fs.realpathSync(worktreeDir);
}

function removeWorktree(repoDir, worktreeDir) {
  if (!worktreeDir) return;
  try {
    gitRun(repoDir, ['worktree', 'remove', '--force', worktreeDir]);
  } catch {}
  fs.rmSync(worktreeDir, { recursive: true, force: true });
  try {
    gitRun(repoDir, ['worktree', 'prune']);
  } catch {}
}

function parseNameStatusOutput(raw) {
  const entries = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    const status = parts[0]?.[0];
    const relPath = parts[1];
    if (status && relPath) entries.push({ status, path: relPath });
  }
  return entries;
}

function collectForkWriteSet(forkDir, baseHead) {
  const trackedRaw = gitRun(forkDir, ['diff', '--name-status', '--no-renames', baseHead]);
  const map = new Map();
  for (const e of parseNameStatusOutput(trackedRaw)) {
    map.set(e.path, e.status);
  }
  const untrackedRaw = gitRun(forkDir, ['ls-files', '--others', '--exclude-standard']);
  for (const rel of untrackedRaw.split('\n')) {
    const trimmed = rel.trim();
    if (trimmed && !map.has(trimmed)) map.set(trimmed, 'A');
  }
  const writes = [];
  for (const [relPath, status] of [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const abs = path.join(forkDir, relPath);
    if (status === 'D' || !fs.existsSync(abs)) {
      writes.push({ status: 'D', path: relPath, content: null, mode: null });
    } else {
      const st = fs.lstatSync(abs);
      writes.push({
        status,
        path: relPath,
        content: fs.readFileSync(abs),
        mode: st.mode & 0o777,
      });
    }
  }
  return writes;
}

function diffCommits(repoDir, fromSha, toSha) {
  if (fromSha === toSha) return [];
  return parseNameStatusOutput(gitRun(repoDir, ['diff', '--name-status', '--no-renames', fromSha, toSha]));
}

function readGitBlobOrNull(repoDir, sha, relPath) {
  try {
    return execFileSync('git', ['-c', 'core.quotePath=false', 'show', `${sha}:${relPath}`], {
      cwd: repoDir,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    return null;
  }
}

function readWorktreePreview(repoDir, relPaths) {
  const files = {};
  for (const relPath of relPaths) {
    const abs = path.join(repoDir, relPath);
    if (fs.existsSync(abs) && fs.lstatSync(abs).isFile()) {
      files[relPath] = fs.readFileSync(abs, 'utf8');
    }
  }
  return files;
}

function collectSymlinkDeps(rootDir, rel = '', out = []) {
  for (const name of fs.readdirSync(rootDir)) {
    if (!rel && SKIP_VFS_TOP.has(name)) continue;
    const abs = path.join(rootDir, name);
    const childRel = rel ? `${rel}/${name}` : name;
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) out.push(childRel);
    else if (st.isDirectory()) collectSymlinkDeps(abs, childRel, out);
  }
  return out;
}

function resolveVfsPathToRel(realRoot, candidatePath, forceDir) {
  const joined = path.isAbsolute(candidatePath) ? candidatePath : path.resolve(realRoot, candidatePath);
  let resolved;
  let isDir = forceDir;
  try {
    const st = fs.lstatSync(joined);
    if (st.isSymbolicLink()) return null;
    isDir = isDir || st.isDirectory();
    resolved = fs.realpathSync(joined);
  } catch {
    resolved = path.resolve(joined);
  }
  if (resolved !== realRoot && !resolved.startsWith(`${realRoot}${path.sep}`)) {
    return null;
  }
  const rel = path.relative(realRoot, resolved).split(path.sep).join('/');
  if (rel.startsWith('..')) return null;
  const top = rel.split('/')[0];
  if (top && SKIP_VFS_TOP.has(top)) return null;
  if (isDir) return `${rel || '.'}/`;
  return rel || './';
}

export function collectVfsReadTracking(forkDir, vfsEvents) {
  if (!vfsEvents || vfsEvents.shimLoaded !== true || (vfsEvents.unobservedExecs?.length ?? 0) > 0) {
    return { observed: false, readSet: null, pathDependencies: null };
  }
  const realRoot = fs.realpathSync(forkDir);
  const pathDependencies = collectSymlinkDeps(realRoot).sort();
  const readSet = new Set();
  for (const p of vfsEvents.reads ?? []) {
    const entry = resolveVfsPathToRel(realRoot, p, false);
    if (entry) readSet.add(entry);
  }
  for (const d of vfsEvents.listedDirs ?? []) {
    const entry = resolveVfsPathToRel(realRoot, d, true);
    if (entry) readSet.add(entry);
  }
  return {
    observed: true,
    readSet: [...readSet].sort(),
    pathDependencies,
  };
}

function parseGitPorcelainZ(raw) {
  const entries = [];
  const tokens = raw.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok || tok.length < 4) continue;
    const x = tok[0];
    const y = tok[1];
    const filePath = tok.slice(3).replace(/\\/g, '/');
    entries.push({ x, y, path: filePath });
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      i += 1;
    }
  }
  return entries;
}

export function checkDirtyWorkspaceConflict(wsDir, candidateWrites, effectiveReadSet, effectivePathDeps = null) {
  const raw = gitRun(wsDir, [
    '-c',
    'status.renames=false',
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=all',
  ]);
  const entries = parseGitPorcelainZ(raw);
  if (entries.length === 0) return { conflict: false, dirtyPaths: [] };

  const writePaths = new Set(candidateWrites.map((w) => w.path));
  const readPaths = effectiveReadSet === null ? null : new Set(effectiveReadSet);
  const depPaths = effectivePathDeps === null ? null : new Set(effectivePathDeps);
  const dirtyPaths = [];

  for (const entry of entries) {
    const isStaged = entry.x !== ' ' && entry.x !== '?';
    const isUntracked = entry.x === '?' && entry.y === '?';
    const isTrackedUnstaged = !isUntracked && entry.y !== ' ';
    if (isStaged) {
      dirtyPaths.push(entry.path);
    } else if (writePaths.has(entry.path)) {
      dirtyPaths.push(entry.path);
    } else if (readPaths !== null && (readPaths.has(entry.path) || (depPaths && depPaths.has(entry.path)))) {
      dirtyPaths.push(entry.path);
    } else if (readPaths === null && isTrackedUnstaged && candidateWrites.length > 0) {
      dirtyPaths.push(entry.path);
    }
  }

  return {
    conflict: dirtyPaths.length > 0,
    dirtyPaths: [...new Set(dirtyPaths)].sort(),
  };
}

function mergeFileSync(selfBuf, baseBuf, peerBuf, scratchRoot) {
  const dir = fs.mkdtempSync(path.join(scratchRoot, 'mf-'));
  try {
    const selfPath = path.join(dir, 'self');
    const basePath = path.join(dir, 'base');
    const peerPath = path.join(dir, 'peer');
    fs.writeFileSync(selfPath, selfBuf);
    fs.writeFileSync(basePath, baseBuf);
    fs.writeFileSync(peerPath, peerBuf);
    try {
      const stdout = execFileSync(
        'git',
        ['merge-file', '-p', '-L', 'yours', '-L', 'base', '-L', 'peer', selfPath, basePath, peerPath],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      return { clean: true, merged: stdout };
    } catch (err) {
      if (typeof err.status === 'number' && err.status > 0 && err.stdout) {
        return { clean: false, conflictText: Buffer.from(err.stdout).toString('utf8') };
      }
      throw err;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function resolveThreeWayMerge(repoDir, baseSha, targetSha, selfWrites, peerChanges, scratchRoot) {
  const peerByPath = new Map(peerChanges.map((p) => [p.path, p.status]));
  const mergedWrites = [];
  const conflicts = [];

  for (const item of selfWrites) {
    const peerStatus = peerByPath.get(item.path);
    if (!peerStatus) {
      mergedWrites.push(item);
      continue;
    }
    const baseBuf = readGitBlobOrNull(repoDir, baseSha, item.path);
    const peerBuf = peerStatus === 'D' ? null : readGitBlobOrNull(repoDir, targetSha, item.path);
    const selfBuf = item.status === 'D' ? null : item.content;

    if (selfBuf === null && peerBuf === null) {
      mergedWrites.push({ status: 'D', path: item.path, content: null, mode: null });
      continue;
    }
    if (selfBuf !== null && peerBuf !== null && selfBuf.equals(peerBuf)) {
      mergedWrites.push({ ...item, content: selfBuf });
      continue;
    }
    if (baseBuf === null || peerBuf === null || selfBuf === null) {
      conflicts.push({
        path: item.path,
        reason: 'delete_or_concurrent_add_conflict',
        conflictText: peerBuf ? peerBuf.toString('utf8') : '<deleted by peer>',
      });
      continue;
    }
    const merged = mergeFileSync(selfBuf, baseBuf, peerBuf, scratchRoot);
    if (merged.clean) {
      mergedWrites.push({ ...item, content: merged.merged });
    } else {
      conflicts.push({
        path: item.path,
        reason: 'merge_conflict',
        conflictText: merged.conflictText,
      });
    }
  }
  return { mergedWrites, conflicts };
}

function applyWritesToRoot(rootDir, writes) {
  const resolvedRoot = fs.realpathSync(rootDir);
  for (const item of writes) {
    const target = path.resolve(resolvedRoot, item.path);
    if (target !== resolvedRoot && !target.startsWith(`${resolvedRoot}${path.sep}`)) {
      throw new Error(`Write path escapes workspace: ${item.path}`);
    }
    if (item.status === 'D') {
      fs.rmSync(target, { force: true });
    } else {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, item.content);
      if (typeof item.mode === 'number') {
        fs.chmodSync(target, item.mode);
      }
    }
  }
}

function commitWritesToMain(repoDir, writes, message) {
  applyWritesToRoot(repoDir, writes);
  if (writes.length > 0) {
    gitRun(repoDir, ['add', '--', ...writes.map((w) => w.path)]);
    const pathsStatus = gitRun(repoDir, ['status', '--porcelain', '--', ...writes.map((w) => w.path)]).trim();
    if (pathsStatus !== '') {
      gitRun(repoDir, ['commit', '-q', '-m', message, '--', ...writes.map((w) => w.path)]);
    }
  }
  return getHead(repoDir);
}

function intersectsReadsOrWrites(peerChanges, writeSet, readSet, pathDependencies) {
  if (readSet === null || pathDependencies === null) {
    return { hit: true, reason: 'unobserved_reads', touchedPaths: peerChanges.map((p) => p.path) };
  }
  const myWrites = new Set(writeSet.map((w) => w.path));
  const myReads = new Set(readSet);
  const symDeps = new Set(pathDependencies);
  const touched = [];

  for (const peer of peerChanges) {
    if (myWrites.has(peer.path) || myReads.has(peer.path) || symDeps.has(peer.path)) {
      touched.push(peer.path);
      continue;
    }
    if (peer.status === 'A' || peer.status === 'D') {
      const parent = path.posix.dirname(peer.path);
      const dirKey = parent === '.' ? './' : `${parent}/`;
      if (myReads.has(dirKey)) touched.push(peer.path);
    }
  }
  return {
    hit: touched.length > 0,
    reason: touched.length > 0 ? 'causal_overlap' : 'disjoint',
    touchedPaths: touched,
  };
}

function buildPeerDiffText(repoDir, baseSha, targetSha, relPaths) {
  if (relPaths.length === 0) return '';
  try {
    return gitRun(repoDir, ['diff', baseSha, targetSha, '--', ...relPaths]);
  } catch {
    return '';
  }
}

function byteLen(val) {
  return Buffer.byteLength(typeof val === 'string' ? val : JSON.stringify(val), 'utf8');
}

export function findTaggedPids(tag) {
  const pids = [];
  try {
    const out = execFileSync('ps', ['-eo', 'pid=,ppid=,args='], { encoding: 'utf8' });
    for (const line of out.split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      if (!m) continue;
      const pid = Number(m[1]);
      if (pid === process.pid) continue;
      if (m[3].includes(tag)) pids.push(pid);
    }
  } catch {}
  return pids;
}

export function cleanupTaggedPids(tag) {
  for (const pid of findTaggedPids(tag)) {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
}

export async function runEpisode({
  arm,
  workspaceDir,
  scenario,
  seedCtx = {},
  maxTurns = 5,
  runTag,
  driverOverride = null,
  readTrackingPreference = 'auto',
  decideStep = null,
  onBeforeRetestCommit = null,
  cleanupOnExit = true,
}) {
  if (!ARMS.includes(arm)) {
    throw new Error(`Unknown arm "${arm}"`);
  }
  const wsDir = fs.realpathSync(workspaceDir);
  const effectiveTag = runTag ?? `xwb-${scenario.id}-${arm}-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
  const scratchRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xwb-run-')));
  const driver = driverOverride ?? (
    arm === 'xio-writeback'
      ? (ReaperPlatformDriver.isAvailable() ? new ReaperPlatformDriver() : new NodePlatformDriver())
      : null
  );

  const tEpisodeStart = nowNs();
  let forkNs = 0n;
  let execNs = 0n;
  let writebackNs = 0n;
  let retestNs = 0n;
  let retestForkNs = 0n;
  let retestExecNs = 0n;

  let turns = 0;
  let retests = 0;
  let casAttemptsTotal = 0;
  let wireBytes = 0;
  let peerInjected = false;
  let baseHead = getHead(wsDir);
  let peerCommitHead = null;
  let readTrackingMode = null;
  let lastReadSet = null;
  let lastWriteSet = [];
  let lastOverlap = null;
  let committed = false;
  let trap = null;
  const trapHistory = [];
  const previewPaths = scenario.previewPaths ?? [];
  const usageTotals = { promptTokens: 0, completionTokens: 0, totalTokens: 0, requests: 0 };

  const history = [
    {
      role: 'user',
      content: JSON.stringify({
        task: scenario.prompt,
        files: readWorktreePreview(wsDir, previewPaths),
      }),
    },
  ];

  try {
    for (let turnIdx = 1; turnIdx <= maxTurns; turnIdx++) {
      turns += 1;
      const wsPreview = readWorktreePreview(wsDir, previewPaths);
      let action;
      if (typeof decideStep === 'function') {
        action = await decideStep({
          turn: turnIdx,
          trap,
          wsPreview,
          runTag: effectiveTag,
          seedCtx,
          history,
          scenario,
          arm,
          workspaceDir: wsDir,
          recordUsage(u) {
            if (!u) return;
            usageTotals.promptTokens += Number(u.promptTokens ?? 0);
            usageTotals.completionTokens += Number(u.completionTokens ?? 0);
            usageTotals.totalTokens += Number(u.totalTokens ?? 0);
            usageTotals.requests += 1;
          },
        });
      } else {
        action = scenario.agentStep({ turn: turnIdx, trap, wsPreview, runTag: effectiveTag, seedCtx });
      }
      if (!action) {
        turns -= 1;
        break;
      }
      if (action._usage) {
        usageTotals.promptTokens += Number(action._usage.promptTokens ?? 0);
        usageTotals.completionTokens += Number(action._usage.completionTokens ?? 0);
        usageTotals.totalTokens += Number(action._usage.totalTokens ?? 0);
        usageTotals.requests += 1;
      }

      const reqBytes = byteLen({
        system: WRITEBACK_SYSTEM_PROMPT,
        tools: [ATTEMPT_TOOL_SCHEMA],
        messages: history,
      });

      const callId = action._toolCallId || `call_t${turnIdx}`;
      const toolArgs = {
        script: action.script,
        ...(action.service ? { service: action.service } : {}),
        accept: action.accept,
        ...(action.timeoutMs ? { timeoutMs: action.timeoutMs } : {}),
      };
      const assistantMsg = {
        role: 'assistant',
        content: action._assistantText ?? null,
        tool_calls: [
          {
            id: callId,
            type: 'function',
            function: {
              name: 'attempt',
              arguments: JSON.stringify(toolArgs),
            },
          },
        ],
      };
      history.push(assistantMsg);

      const statusFile = path.join(scratchRoot, `status-t${turnIdx}.txt`);
      const attemptServiceLog = path.join(scratchRoot, `svc-t${turnIdx}.log`);
      const turnScratchDir = path.join(scratchRoot, `cache-t${turnIdx}`);
      const wrapperCmd = createAttemptWrapper(action.script, action.accept, statusFile, action.service, attemptServiceLog);
      const timeoutMs = action.timeoutMs ?? 15_000;

      let toolReply;

      if (arm === 'inplace-shell') {
        if (!peerInjected && typeof scenario.injectPeerCommit === 'function') {
          scenario.injectPeerCommit(wsDir, { seedCtx, runTag: effectiveTag });
          peerCommitHead = getHead(wsDir);
          peerInjected = true;
        }
        const tExec0 = nowNs();
        const run = await runPlainShell(wrapperCmd, wsDir, { XWB_STATUS_FILE: statusFile }, timeoutMs, {
          scratchDir: turnScratchDir,
        });
        execNs += nowNs() - tExec0;
        const phaseInfo = parsePhaseStatus(statusFile, run.exitCode);
        const { acceptOut } = splitOutputPhases(`${run.stdout}\n${run.stderr}`);
        if (run.exitCode === 0) {
          committed = true;
          toolReply = { status: 'committed', phase: 'accept', exitCode: 0 };
        } else {
          let failOut = phaseInfo.phase === 'accept' ? acceptOut : `${run.stdout}\n${run.stderr}`;
          if (phaseInfo.phase === 'accept') failOut = appendServiceLogIfPresent(failOut, attemptServiceLog);
          trap = {
            kind: phaseInfo.phase === 'script' ? 'ScriptFailed' : 'AcceptFailed',
            turn: turnIdx,
            exitCode: run.exitCode,
            outputTail: truncateTail(failOut),
            latestFiles: readWorktreePreview(wsDir, previewPaths),
          };
          trapHistory.push(trap.kind);
          toolReply = { status: 'trapped', ...trap };
        }
      } else {
        let turnBaseHead;
        let forkDir = null;
        let readMode = 'unobserved';
        let initialLinkDeps = [];

        try {
          const tFork0 = nowNs();
          await withRepoLock(wsDir, () => {
            turnBaseHead = getHead(wsDir);
            if (turnIdx === 1) baseHead = turnBaseHead;
            forkDir = createWorktree(wsDir, path.join(scratchRoot, `fork-t${turnIdx}`), turnBaseHead);
          });

          if (arm === 'xio-writeback') {
            const canVfs = Boolean(driver?.capabilities?.vfsTracing);
            if (readTrackingPreference === 'off') {
              readMode = 'unobserved';
            } else if (readTrackingPreference === 'vfs' || (readTrackingPreference === 'auto' && canVfs)) {
              readMode = canVfs ? 'vfs' : 'unobserved';
            } else {
              readMode = probeReadTracking(forkDir);
              if (readMode === 'atime') {
                initialLinkDeps = normalizeAccessTimes(forkDir);
              }
            }
            readTrackingMode = readMode;
          }
          forkNs += nowNs() - tFork0;

          if (!peerInjected && typeof scenario.injectPeerCommit === 'function') {
            scenario.injectPeerCommit(wsDir, { seedCtx, runTag: effectiveTag });
            peerCommitHead = getHead(wsDir);
            peerInjected = true;
          }

          const tExec0 = nowNs();
          const run = arm === 'xio-writeback'
            ? await runSupervisedShell(driver, wrapperCmd, forkDir, { XWB_STATUS_FILE: statusFile }, timeoutMs, {
                vfsTrace: readMode === 'vfs',
                scratchDir: turnScratchDir,
              })
            : await runPlainShell(wrapperCmd, forkDir, { XWB_STATUS_FILE: statusFile }, timeoutMs, {
                scratchDir: turnScratchDir,
              });
          execNs += nowNs() - tExec0;

          const phaseInfo = parsePhaseStatus(statusFile, run.exitCode);
          const { acceptOut } = splitOutputPhases(`${run.stdout}\n${run.stderr}`);

          if (run.exitCode !== 0) {
            let failOut = phaseInfo.phase === 'accept' ? acceptOut : `${run.stdout}\n${run.stderr}`;
            if (phaseInfo.phase === 'accept') failOut = appendServiceLogIfPresent(failOut, attemptServiceLog);
            trap = {
              kind: phaseInfo.phase === 'script' ? 'ScriptFailed' : 'AcceptFailed',
              turn: turnIdx,
              exitCode: run.exitCode,
              outputTail: truncateTail(failOut),
              latestFiles: readWorktreePreview(wsDir, previewPaths),
            };
            trapHistory.push(trap.kind);
            toolReply = { status: 'trapped', ...trap };
          } else {
            const tWb0 = nowNs();
            // CRITICAL: collect ReadSet BEFORE any git diff/status reads files inside forkDir.
            let readSet = null;
            let pathDeps = null;
            if (arm === 'xio-writeback') {
              if (readMode === 'vfs') {
                const tracked = collectVfsReadTracking(forkDir, run.vfsEvents);
                if (tracked.observed) {
                  readSet = tracked.readSet;
                  pathDeps = tracked.pathDependencies;
                } else {
                  readTrackingMode = 'unobserved';
                }
              } else if (readMode === 'atime') {
                const tracked = collectReadTracking(forkDir);
                readSet = tracked.readSet;
                pathDeps = [...new Set([...initialLinkDeps, ...tracked.pathDependencies])].sort();
              } else {
                readTrackingMode = 'unobserved';
              }
              lastReadSet = readSet;
            }

            const selfWrites = collectForkWriteSet(forkDir, turnBaseHead);
            lastWriteSet = selfWrites.map((w) => ({ status: w.status, path: w.path }));

            const MAX_CAS_ATTEMPTS = 4;
            let verifiedAgainstHead = turnBaseHead;
            let effectiveReadSet = readSet;
            let effectivePathDeps = pathDeps;
            let retestsThisTurn = 0;
            let casAttempt = 0;
            let turnCommitted = false;
            let turnTrap = null;

            while (casAttempt < MAX_CAS_ATTEMPTS && !turnCommitted && !turnTrap) {
              casAttempt += 1;
              casAttemptsTotal += 1;

              const lockOutcome = await withRepoLock(wsDir, () => {
                const bNow = getHead(wsDir);
                const allPeerChanges = diffCommits(wsDir, turnBaseHead, bNow);

                let candidateWrites = selfWrites;
                let mergeConflicts = [];
                if (bNow !== turnBaseHead && allPeerChanges.length > 0) {
                  const merged = resolveThreeWayMerge(wsDir, turnBaseHead, bNow, selfWrites, allPeerChanges, scratchRoot);
                  candidateWrites = merged.mergedWrites;
                  mergeConflicts = merged.conflicts;
                }

                if (mergeConflicts.length > 0) {
                  return {
                    action: 'trap',
                    trap: {
                      kind: 'MergeConflict',
                      turn: turnIdx,
                      conflicts: mergeConflicts,
                      latestFiles: readWorktreePreview(wsDir, previewPaths),
                    },
                  };
                }

                const dirtyCheck = checkDirtyWorkspaceConflict(wsDir, candidateWrites, effectiveReadSet, effectivePathDeps);
                if (dirtyCheck.conflict) {
                  return {
                    action: 'trap',
                    trap: {
                      kind: 'DirtyWorkspace',
                      turn: turnIdx,
                      dirtyPaths: dirtyCheck.dirtyPaths,
                      latestFiles: readWorktreePreview(wsDir, previewPaths),
                    },
                  };
                }

                const deltaChanges = diffCommits(wsDir, verifiedAgainstHead, bNow);
                let needsRetest = false;
                let deltaOverlap = null;

                if (deltaChanges.length > 0) {
                  if (arm === 'git-worktree-retest-all') {
                    needsRetest = true;
                    deltaOverlap = {
                      hit: true,
                      reason: 'head_changed_retest_all',
                      touchedPaths: deltaChanges.map((p) => p.path),
                    };
                  } else if (arm === 'git-worktree-merge') {
                    const selfPaths = new Set(selfWrites.map((w) => w.path));
                    const writeOverlap = deltaChanges.filter((p) => selfPaths.has(p.path)).map((p) => p.path);
                    needsRetest = writeOverlap.length > 0;
                    deltaOverlap = {
                      hit: needsRetest,
                      reason: needsRetest ? 'write_overlap' : 'write_disjoint',
                      touchedPaths: writeOverlap,
                    };
                  } else if (arm === 'xio-writeback') {
                    deltaOverlap = intersectsReadsOrWrites(deltaChanges, selfWrites, effectiveReadSet, effectivePathDeps);
                    needsRetest = deltaOverlap.hit;
                  }
                  lastOverlap = deltaOverlap;
                } else if (verifiedAgainstHead === turnBaseHead) {
                  lastOverlap = { hit: false, reason: 'no_peer_change', touchedPaths: [] };
                }

                if (!needsRetest) {
                  const msg = retestsThisTurn > 0
                    ? `xwb: verified merge commit ${arm} turn ${turnIdx}`
                    : `xwb: commit ${arm} turn ${turnIdx}`;
                  commitWritesToMain(wsDir, candidateWrites, msg);
                  return {
                    action: 'committed',
                    changedFiles: candidateWrites.map((w) => w.path),
                  };
                }

                return {
                  action: 'retest',
                  bNow,
                  candidateWrites,
                  deltaOverlap,
                  allPeerChanges,
                };
              });

              if (lockOutcome.action === 'committed') {
                committed = true;
                turnCommitted = true;
                toolReply = {
                  status: 'committed',
                  phase: 'writeback',
                  exitCode: 0,
                  retested: retestsThisTurn > 0,
                  casAttempts: casAttempt,
                  changedFiles: lockOutcome.changedFiles,
                };
                break;
              }

              if (lockOutcome.action === 'trap') {
                turnTrap = lockOutcome.trap;
                break;
              }

              retests += 1;
              retestsThisTurn += 1;
              const { bNow, candidateWrites, deltaOverlap, allPeerChanges } = lockOutcome;
              const tRetest0 = nowNs();
              let verifyDir = null;
              let retestRun;
              const retestServiceLog = path.join(scratchRoot, `retest-svc-t${turnIdx}-c${casAttempt}.log`);
              const retestScratchDir = path.join(scratchRoot, `retest-cache-t${turnIdx}-c${casAttempt}`);
              let retestTracked = null;

              try {
                const tRfork0 = nowNs();
                verifyDir = await withRepoLock(wsDir, () =>
                  createWorktree(wsDir, path.join(scratchRoot, `verify-t${turnIdx}-c${casAttempt}`), bNow),
                );
                applyWritesToRoot(verifyDir, candidateWrites);

                let retestAtimeLinks = [];
                let retestAtimeReady = false;
                if (arm === 'xio-writeback' && readMode === 'atime') {
                  if (probeReadTracking(verifyDir) === 'atime') {
                    retestAtimeLinks = normalizeAccessTimes(verifyDir);
                    retestAtimeReady = true;
                  }
                }
                const rForkElapsed = nowNs() - tRfork0;
                forkNs += rForkElapsed;
                retestForkNs += rForkElapsed;

                const retestCmd = createRetestWrapper(action.accept, action.service, retestServiceLog);
                const tRexec0 = nowNs();
                retestRun = arm === 'xio-writeback'
                  ? await runSupervisedShell(driver, retestCmd, verifyDir, {}, timeoutMs, {
                      vfsTrace: readMode === 'vfs',
                      scratchDir: retestScratchDir,
                    })
                  : await runPlainShell(retestCmd, verifyDir, {}, timeoutMs, { scratchDir: retestScratchDir });
                retestExecNs += nowNs() - tRexec0;

                if (arm === 'xio-writeback') {
                  if (readMode === 'vfs') {
                    const vt = collectVfsReadTracking(verifyDir, retestRun.vfsEvents);
                    retestTracked = vt;
                    if (!vt.observed) readTrackingMode = 'unobserved';
                  } else if (readMode === 'atime' && retestAtimeReady) {
                    const at = collectReadTracking(verifyDir);
                    retestTracked = {
                      observed: true,
                      readSet: at.readSet,
                      pathDependencies: [...new Set([...retestAtimeLinks, ...at.pathDependencies])].sort(),
                    };
                  } else {
                    retestTracked = { observed: false, readSet: null, pathDependencies: null };
                    readTrackingMode = 'unobserved';
                  }
                }
              } finally {
                const tRclean0 = nowNs();
                await withRepoLock(wsDir, () => removeWorktree(wsDir, verifyDir));
                const rCleanElapsed = nowNs() - tRclean0;
                forkNs += rCleanElapsed;
                retestForkNs += rCleanElapsed;
              }
              retestNs += nowNs() - tRetest0;

              if (arm === 'xio-writeback' && retestTracked) {
                if (!retestTracked.observed || effectiveReadSet === null) {
                  effectiveReadSet = null;
                  effectivePathDeps = null;
                } else {
                  effectiveReadSet = [...new Set([...effectiveReadSet, ...retestTracked.readSet])].sort();
                  effectivePathDeps = [...new Set([...(effectivePathDeps ?? []), ...(retestTracked.pathDependencies ?? [])])].sort();
                }
                lastReadSet = effectiveReadSet;
              }

              const preCommitHook = onBeforeRetestCommit ?? scenario.onBeforeRetestCommit;
              if (typeof preCommitHook === 'function') {
                await preCommitHook({ wsDir, bNow, casAttempt, arm, turn: turnIdx, seedCtx, runTag: effectiveTag });
              }

              if (retestRun.exitCode === 0) {
                verifiedAgainstHead = bNow;
                continue;
              }

              const peerDiffText = buildPeerDiffText(
                wsDir,
                turnBaseHead,
                bNow,
                deltaOverlap?.touchedPaths?.length ? deltaOverlap.touchedPaths : allPeerChanges.map((p) => p.path),
              );
              const failOut = appendServiceLogIfPresent(`${retestRun.stdout}\n${retestRun.stderr}`, retestServiceLog);
              turnTrap = {
                kind: 'StaleInputFailedAccept',
                turn: turnIdx,
                exitCode: retestRun.exitCode,
                touchedPaths: deltaOverlap?.touchedPaths ?? [],
                peerDiff: truncateTail(peerDiffText, 2048),
                outputTail: truncateTail(failOut),
                latestFiles: readWorktreePreview(wsDir, previewPaths),
              };
            }

            if (!turnCommitted && !turnTrap) {
              turnTrap = {
                kind: 'WritebackContentionExceeded',
                turn: turnIdx,
                casAttempts: casAttempt,
                latestFiles: readWorktreePreview(wsDir, previewPaths),
              };
            }
            if (turnTrap) {
              trap = turnTrap;
              trapHistory.push(trap.kind);
              toolReply = { status: 'trapped', ...trap };
            }
            writebackNs += nowNs() - tWb0;
          }
        } finally {
          const tForkClean0 = nowNs();
          await withRepoLock(wsDir, () => removeWorktree(wsDir, forkDir));
          forkNs += nowNs() - tForkClean0;
        }
      }

      const toolMsg = {
        role: 'tool',
        tool_call_id: callId,
        name: 'attempt',
        content: JSON.stringify(toolReply),
      };
      history.push(toolMsg);
      const respBytes = byteLen(assistantMsg) + byteLen(toolMsg);
      wireBytes += reqBytes + respBytes;

      if (committed) break;
    }

    const orphanPidsBeforeCleanup = findTaggedPids(effectiveTag);
    const orphanSurvivors = orphanPidsBeforeCleanup.length;
    const verification = await scenario.verifyFinalState(wsDir, { runTag: effectiveTag, seedCtx });
    const falseAccepted = committed && !verification.passed;
    const totalNs = nowNs() - tEpisodeStart;
    const forkMs = nsToMs(forkNs);
    const execMs = nsToMs(execNs);
    const writebackMs = nsToMs(writebackNs);
    const retestMs = nsToMs(retestNs);
    const totalWallMs = nsToMs(totalNs);

    return {
      scenarioId: scenario.id,
      arm,
      runTag: effectiveTag,
      committed,
      passed: committed && verification.passed,
      falseAccepted,
      verificationDetail: verification.detail ?? null,
      peerInjected,
      baseHead,
      peerCommitHead,
      finalHead: getHead(wsDir),
      orphanSurvivors,
      orphanPids: orphanPidsBeforeCleanup,
      turns,
      retests,
      casAttempts: casAttemptsTotal,
      trapHistory,
      readTrackingMode,
      readSet: lastReadSet,
      writeSet: lastWriteSet,
      overlap: lastOverlap,
      wireBytes,
      approxTokens: Math.ceil(wireBytes / 4),
      usage: usageTotals.requests > 0 ? { ...usageTotals } : null,
      timings: {
        forkMs,
        execMs,
        writebackMs,
        retestMs,
        retestForkMs: nsToMs(retestForkNs),
        retestExecMs: nsToMs(retestExecNs),
        totalWallMs,
        forkSharePct: totalWallMs > 0 ? Math.round((forkMs / totalWallMs) * 1000) / 10 : 0,
      },
    };
  } finally {
    if (cleanupOnExit) cleanupTaggedPids(effectiveTag);
    fs.rmSync(scratchRoot, { recursive: true, force: true });
  }
}

export async function initTempRepo(prefix, seedFn) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const wsDir = path.join(root, 'repo');
  fs.mkdirSync(wsDir, { recursive: true });
  const ctx = await seedFn(wsDir);
  gitRun(wsDir, ['init', '-q']);
  gitRun(wsDir, ['config', 'user.email', 'xio-bench@example.invalid']);
  gitRun(wsDir, ['config', 'user.name', 'Xio Bench']);
  gitRun(wsDir, ['config', 'commit.gpgsign', 'false']);
  gitRun(wsDir, ['add', '-A']);
  gitRun(wsDir, ['commit', '-q', '-m', 'seed']);
  return { root, wsDir, ctx };
}

export function commitPeerFiles(wsDir, filesMap, message) {
  withRepoLockSync(wsDir, () => {
    for (const [relPath, content] of Object.entries(filesMap)) {
      const abs = path.join(wsDir, relPath);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, 'utf8');
    }
    gitRun(wsDir, ['add', '--', ...Object.keys(filesMap)]);
    const pathsStatus = gitRun(wsDir, ['status', '--porcelain', '--', ...Object.keys(filesMap)]).trim();
    if (pathsStatus !== '') {
      gitRun(wsDir, ['commit', '-q', '-m', message, '--', ...Object.keys(filesMap)]);
    }
  });
}
