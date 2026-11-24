import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');

export async function runTestProcess(label, args) {
  process.stdout.write(`\n[test] ${label}: ${JSON.stringify([process.execPath, ...args])}\n`);
  const child = spawn(process.execPath, args, { cwd: root, stdio: 'inherit' });
  const handlers = new Map(['SIGINT', 'SIGTERM'].map((signal) => [signal, () => child.kill(signal)]));
  for (const [signal, handler] of handlers) process.on(signal, handler);
  try {
    return await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => {
        if (signal) {
          process.stderr.write(`[test] ${label} terminated by ${signal}\n`);
          resolve(128 + (os.constants.signals[signal] ?? 1));
        } else resolve(code ?? 1);
      });
    });
  } finally {
    for (const [signal, handler] of handlers) process.off(signal, handler);
  }
}
