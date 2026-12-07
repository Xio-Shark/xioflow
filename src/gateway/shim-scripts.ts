import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const SHIM_CLIENT_CODE = `#!/usr/bin/env node
import http from 'node:http';

const [, , realShell, commandStr] = process.argv;
const proxyUrl = process.env.XIO_GATEWAY_URL;
if (!proxyUrl || !commandStr) {
  process.exit(1);
}

const payload = JSON.stringify({
  command: commandStr,
  shell: realShell || '/bin/sh',
  cwd: process.cwd(),
  env: process.env,
});

const url = new URL('/__xio_exec', proxyUrl);
const req = http.request(
  {
    hostname: url.hostname,
    port: url.port,
    path: url.pathname,
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(payload),
    },
  },
  (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => {
      try {
        const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (result.stdout) process.stdout.write(result.stdout);
        if (result.stderr) process.stderr.write(result.stderr);
        process.exit(typeof result.exitCode === 'number' ? result.exitCode : 1);
      } catch {
        process.exit(1);
      }
    });
  }
);

req.on('error', () => {
  process.exit(137);
});

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    req.destroy();
    process.exit(130);
  });
}

req.write(payload);
req.end();
`;

/**
 * Watchdog worker script: runs reparented to PID 1 (via double-fork), holds no sandbox path in argv,
 * tracks all descendant PIDs of the wrapped harness and tool processes, and immediately SIGKILLs the
 * entire tree if the host xio wrap process dies unexpectedly (e.g., SIGKILL).
 */
export const WATCHDOG_WORKER_CODE = `import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const port = Number(process.env.XIO_WATCHDOG_PORT || process.argv[1] || process.argv[2]);
const hostPid = Number(process.env.XIO_HOST_PID || 0);
if (!port) process.exit(0);

const rootPids = new Set();
const trackedPids = new Map(); // pid -> startToken
const trackedPgids = new Set();
let hostPgid = 0;
let domainPath = process.env.XIO_DOMAIN_PATH || '';
let shuttingDown = false;
let handled = false;
let scanning = false;

async function scanProcessTable() {
  const rows = [];
  const byPid = new Map();
  if (process.platform === 'linux') {
    let names = [];
    try {
      names = fs.readdirSync('/proc');
    } catch {
      return byPid;
    }
    for (const name of names) {
      const c0 = name.charCodeAt(0);
      if (c0 < 48 || c0 > 57) continue;
      const pid = Number(name);
      if (!Number.isInteger(pid) || pid <= 0) continue;
      try {
        const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
        const rparen = stat.lastIndexOf(')');
        if (rparen < 0) continue;
        const fields = stat.slice(rparen + 2).trim().split(/\\s+/);
        const state = fields[0];
        if (state === 'Z' || state === 'X') continue;
        const ppid = Number(fields[1]);
        const pgid = Number(fields[2]);
        const start = fields[19];
        if (!start) continue;
        const entry = { pid, ppid, pgid, start };
        rows.push(entry);
        byPid.set(pid, entry);
      } catch {}
    }
  } else {
    let out = '';
    try {
      const res = await execFileAsync('ps', ['-A', '-o', 'pid=,ppid=,pgid=,lstart='], {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, LC_ALL: 'C' },
      });
      out = res.stdout || '';
    } catch {
      return byPid;
    }
    for (const line of out.split('\\n')) {
      const m = /^\\s*(\\d+)\\s+(\\d+)\\s+(\\d+)\\s+(\\S+\\s+\\S+\\s+\\S+\\s+\\S+\\s+\\S+)\\s*$/.exec(line);
      if (!m) continue;
      const entry = { pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), start: m[4] };
      rows.push(entry);
      byPid.set(entry.pid, entry);
    }
  }
  const hostRow = byPid.get(hostPid);
  if (hostRow && hostRow.pgid > 1) {
    hostPgid = hostRow.pgid;
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const r of rows) {
      if (r.pid === process.pid || r.pid === hostPid) continue;
      if (trackedPids.has(r.pid)) continue;
      if (
        // 只跟踪显式 watch 过的 root 及其后代：同一宿主进程里可能并发跑着多个被包裹的
        // 运行（xio race 的候选就是这样），若把宿主的每个 detached 子进程都算进来，
        // 先结束的那个运行的 watchdog 收场时会把它兄弟一并 SIGKILL。
        rootPids.has(r.pid) ||
        (r.ppid > 1 && trackedPids.has(r.ppid)) ||
        (r.pgid > 1 && r.pgid !== hostPgid && trackedPgids.has(r.pgid))
      ) {
        trackedPids.set(r.pid, r.start);
        if (r.pgid > 1 && r.pgid !== hostPid && r.pgid !== hostPgid) {
          trackedPgids.add(r.pgid);
        }
        changed = true;
      }
    }
  }
  return byPid;
}

scanProcessTable().catch(() => {});

async function reapAll() {
  const byPid = await scanProcessTable();
  for (const pgid of trackedPgids) {
    if (pgid > 1 && pgid !== process.pid && pgid !== hostPid && pgid !== hostPgid) {
      try { process.kill(-pgid, 'SIGKILL'); } catch {}
    }
  }
  for (const [pid, start] of trackedPids.entries()) {
    if (pid === process.pid || pid === hostPid || pid <= 1) continue;
    const current = byPid.get(pid);
    if (current && current.start === start) {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
  }
}

function markInterruptedIfNeeded() {
  if (!domainPath) return;
  try {
    const stateFile = path.join(domainPath, 'gateway-state.json');
    if (!fs.existsSync(stateFile)) return;
    const data = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (data.inFlightToolCall && !data.interruptedToolCall) {
      data.interruptedToolCall = { ...data.inFlightToolCall, reapedByWatchdog: true };
      data.inFlightToolCall = null;
      fs.writeFileSync(stateFile, JSON.stringify(data, null, 2));
    }
  } catch {}
}

const timer = setInterval(() => {
  if (hostPid > 1) {
    try {
      process.kill(hostPid, 0);
    } catch (e) {
      if (e && e.code === 'ESRCH') {
        onHostGone();
        return;
      }
    }
  }
  if ((rootPids.size > 0 || hostPid > 1) && !scanning) {
    scanning = true;
    scanProcessTable().finally(() => { scanning = false; });
  }
}, 20);
timer.unref();

async function onHostGone() {
  if (handled) return;
  handled = true;
  clearInterval(timer);
  if (!shuttingDown) {
    markInterruptedIfNeeded();
  }
  await reapAll();
  setTimeout(async () => {
    await reapAll();
    process.exit(0);
  }, 25);
}

const req = http.get({ hostname: '127.0.0.1', port, path: '/__xio_watchdog' }, (res) => {
  let buf = '';
  res.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.type === 'init') {
          domainPath = msg.domainPath || domainPath;
        } else if (msg.type === 'watch' && typeof msg.pid === 'number') {
          rootPids.add(msg.pid);
          if (msg.pid > 1) trackedPgids.add(msg.pid);
          scanProcessTable().catch(() => {});
        } else if (msg.type === 'scan') {
          scanProcessTable().catch(() => {});
        } else if (msg.type === 'shutdown') {
          shuttingDown = true;
          onHostGone();
        }
      } catch {}
    }
  });
  res.on('end', onHostGone);
  res.on('close', onHostGone);
  res.on('error', onHostGone);
});
req.on('error', onHostGone);
req.on('close', onHostGone);
`;

export function createShellShimDir(options: {
  shimDir: string;
  proxyUrl: string;
}): { shimDir: string; bashPath: string; shPath: string; zshPath: string } {
  const { shimDir } = options;
  fs.mkdirSync(shimDir, { recursive: true });
  const clientPath = path.join(shimDir, 'shim-client.mjs');
  fs.writeFileSync(clientPath, SHIM_CLIENT_CODE, { mode: 0o755 });

  const writeShellWrapper = (name: string, realShell: string) => {
    const file = path.join(shimDir, name);
    const script = `#!/bin/sh
if [ "\${XIO_SHIM_BYPASS:-}" = "1" ]; then
  exec ${realShell} "$@"
fi
if [ "$1" = "-c" ] && [ $# -eq 2 ]; then
  XIO_SHIM_BYPASS=1 XIO_TRACE_BYPASS=1 exec "${process.execPath}" "${clientPath}" "${realShell}" "$2"
fi
if [ "$1" = "-lc" ] && [ $# -eq 2 ]; then
  XIO_SHIM_BYPASS=1 XIO_TRACE_BYPASS=1 exec "${process.execPath}" "${clientPath}" "${realShell}" "$2"
fi
if [ "$1" = "-c" ] && [ "$2" = "-l" ] && [ $# -eq 3 ]; then
  XIO_SHIM_BYPASS=1 XIO_TRACE_BYPASS=1 exec "${process.execPath}" "${clientPath}" "${realShell}" "$3"
fi
if [ "$1" = "-l" ] && [ "$2" = "-c" ] && [ $# -eq 3 ]; then
  XIO_SHIM_BYPASS=1 XIO_TRACE_BYPASS=1 exec "${process.execPath}" "${clientPath}" "${realShell}" "$3"
fi
XIO_SHIM_BYPASS=1 exec ${realShell} "$@"
`;
    fs.writeFileSync(file, script, { mode: 0o755 });
    return file;
  };

  const bashPath = writeShellWrapper('bash', '/bin/bash');
  const shPath = writeShellWrapper('sh', '/bin/sh');
  writeShellWrapper('dash', fs.existsSync('/bin/dash') ? '/bin/dash' : '/bin/sh');
  const zshPath = writeShellWrapper('zsh', '/bin/zsh');
  return { shimDir, bashPath, shPath, zshPath };
}

/**
 * Spawn a double-forked watchdog process whose ppid becomes 1 and whose argv contains no sandbox path.
 */
export async function startDoubleForkedWatchdog(port: number, domainPath: string): Promise<void> {
  const launcherCode = `
import { spawn } from 'node:child_process';
const child = spawn(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(WATCHDOG_WORKER_CODE)}], {
  cwd: '/',
  detached: true,
  stdio: 'ignore',
  env: {
    PATH: process.env.PATH || '/usr/bin:/bin',
    XIO_WATCHDOG_PORT: process.env.XIO_WATCHDOG_PORT || '',
    XIO_DOMAIN_PATH: process.env.XIO_DOMAIN_PATH || '',
    XIO_HOST_PID: process.env.XIO_HOST_PID || '',
  },
});
child.unref();
process.exit(0);
`;
  await new Promise<void>((resolve) => {
    const middle = spawn(process.execPath, ['--input-type=module', '-e', launcherCode], {
      cwd: '/',
      stdio: 'ignore',
      env: {
        PATH: process.env.PATH || '/usr/bin:/bin',
        XIO_WATCHDOG_PORT: String(port),
        XIO_DOMAIN_PATH: domainPath,
        XIO_HOST_PID: String(process.pid),
      },
    });
    middle.on('exit', () => resolve());
    middle.on('error', () => resolve());
  });
}
