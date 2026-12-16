import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { KernelMedium } from '../../src/index.js';
import { IdleSleepCoordinator, type IdleSleepChildHandle } from '../../src/driver/idle-sleep.js';

const tempDirs: string[] = [];

function createTempDir(prefix = 'xioflow-persistent-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Kernel await timer, IdleSleepCoordinator, and compaction preservation', () => {
  it('satisfies await timer condition cleanly and handles zero duration', async () => {
    const dir = createTempDir();
    const medium = await KernelMedium.open(dir, {
      domainPath: path.join(dir, '.xioflow'),
    });
    try {
      const zero = await medium.await({
        condition: { kind: 'timer', durationMs: 0 },
      });
      expect(zero.status).toBe('satisfied');
      expect(zero.satisfiedCondition).toBe('timer');

      const shortTimer = await medium.await({
        condition: { kind: 'timer', durationMs: 40 },
      });
      expect(shortTimer.status).toBe('satisfied');
      expect(shortTimer.satisfiedCondition).toBe('timer');
      expect(shortTimer.durationMs).toBeGreaterThanOrEqual(25);
    } finally {
      await medium.close();
    }
  });

  it('respects explicit shorter timeoutMs and AbortSignal cancellation on timer await', async () => {
    const dir = createTempDir();
    const medium = await KernelMedium.open(dir, {
      domainPath: path.join(dir, '.xioflow'),
    });
    try {
      const timedOut = await medium.await({
        condition: { kind: 'timer', durationMs: 5000 },
        timeoutMs: 35,
      });
      expect(timedOut.status).toBe('timeout');

      const controller = new AbortController();
      setTimeout(() => controller.abort(), 30);
      const cancelled = await medium.await({
        condition: { kind: 'timer', durationMs: 5000 },
        signal: controller.signal,
      });
      expect(cancelled.status).toBe('cancelled');

      await expect(
        medium.await({ condition: { kind: 'timer', durationMs: -1 } }),
      ).rejects.toThrow(/finite durationMs/i);
    } finally {
      await medium.close();
    }
  });

  it('composes timer inside any() with process_exit without killing early', async () => {
    const dir = createTempDir();
    const medium = await KernelMedium.open(dir, {
      domainPath: path.join(dir, '.xioflow'),
    });
    try {
      const bg = await medium.exec({
        cmd: `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 250)"`,
        background: true,
      });
      expect(bg.status).toBe('running');

      const timerFirst = await medium.await({
        condition: {
          kind: 'any',
          conditions: [
            { kind: 'process_exit', opId: bg.opId },
            { kind: 'timer', durationMs: 40 },
          ],
        },
        timeoutMs: 2000,
      });
      expect(timerFirst.status).toBe('satisfied');
      expect(timerFirst.satisfiedCondition).toBe('timer');

      const procExit = await medium.await({
        condition: { kind: 'process_exit', opId: bg.opId },
        timeoutMs: 2000,
      });
      expect(procExit.status).toBe('satisfied');
      expect(procExit.satisfiedCondition).toBe('process_exit');
    } finally {
      await medium.close();
    }
  });

  it('reference-counts IdleSleepCoordinator spawns cleanly and releases idempotently', () => {
    const spawns: Array<{ command: string; args: string[]; killed: string[] }> = [];
    const coordinator = new IdleSleepCoordinator({
      platform: 'darwin',
      pid: 4242,
      spawnFn: (command, args) => {
        const entry = { command, args, killed: [] as string[] };
        spawns.push(entry);
        const ee = new EventEmitter();
        const handle: IdleSleepChildHandle = {
          pid: 9001,
          unref: () => {},
          kill: (signal = 'SIGTERM') => {
            entry.killed.push(signal);
            return true;
          },
          on: (event, listener) => ee.on(event, listener),
        };
        return handle;
      },
    });

    const rel1 = coordinator.acquire('round-1');
    const rel2 = coordinator.acquire('wait-1');
    expect(coordinator.getRefCount()).toBe(2);
    expect(coordinator.isActive()).toBe(true);
    expect(spawns).toHaveLength(1);
    expect(spawns[0]!.command).toBe('caffeinate');
    expect(spawns[0]!.args).toEqual(['-i', '-w', '4242']);

    rel1();
    rel1(); // idempotent duplicate release
    expect(coordinator.getRefCount()).toBe(1);
    expect(spawns[0]!.killed).toHaveLength(0);

    rel2();
    expect(coordinator.getRefCount()).toBe(0);
    expect(coordinator.isActive()).toBe(false);
    expect(spawns[0]!.killed).toEqual(['SIGTERM']);

    coordinator.close();
    const afterClose = coordinator.acquire('after-close');
    afterClose();
    expect(coordinator.getRefCount()).toBe(0);
    expect(spawns).toHaveLength(1);
  });

  it('preserves latest preserveLatestEventTypes and all protectedEventTypes across journal compaction', async () => {
    const dir = createTempDir();
    const medium = await KernelMedium.open(dir, {
      domainPath: path.join(dir, '.xioflow'),
    });
    try {
      const store = medium.domain.getStore();
      const domainId = medium.domain.domainId;
      const now = Date.now();
      const oldTs = new Date(now - 48 * 60 * 60 * 1000).toISOString();

      for (let i = 1; i <= 4; i += 1) {
        store.recordEventAndTransitionState({
          domainId,
          type: 'XIOCODE_GOAL',
          payload: { version: i },
          timestamp: oldTs,
        });
      }
      for (let i = 1; i <= 2; i += 1) {
        store.recordEventAndTransitionState({
          domainId,
          type: 'AUDIT_PIN',
          payload: { seq: i },
          timestamp: oldTs,
        });
      }
      for (let i = 1; i <= 40; i += 1) {
        store.recordEventAndTransitionState({
          domainId,
          type: 'EPHEMERAL_NOISE',
          payload: { n: i },
          timestamp: oldTs,
        });
      }

      medium.domain.compactJournal({
        maxAgeMs: 0,
        maxRetainedNonOpEvents: 1,
        preserveLatestEventTypes: new Set(['XIOCODE_GOAL']),
        protectedEventTypes: new Set(['AUDIT_PIN']),
        vacuum: false,
      });

      const remainingGoals = store.getJournalEvents(domainId, 0, undefined, ['XIOCODE_GOAL']);
      expect(remainingGoals).toHaveLength(1);
      expect(remainingGoals[0]!.payload).toEqual({ version: 4 });

      const remainingPins = store.getJournalEvents(domainId, 0, undefined, ['AUDIT_PIN']);
      expect(remainingPins).toHaveLength(2);

      const releaseGuard = medium.acquireIdleSleepGuard('test');
      expect(typeof releaseGuard).toBe('function');
      releaseGuard();
    } finally {
      await medium.close();
    }
  });
});
