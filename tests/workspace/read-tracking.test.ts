import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectReadSet, collectReadTracking, normalizeAccessTimes, probeReadTracking, resetAccessTime } from '../../src/workspace/read-tracking.js';

describe('access-time read tracking', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'xio-atime-'));
    fs.mkdirSync(path.join(root, 'dir'));
    fs.writeFileSync(path.join(root, 'read.txt'), 'read');
    fs.writeFileSync(path.join(root, 'unread.txt'), 'unread');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('records files and directory listings even when atime equals mtime', () => {
    normalizeAccessTimes(root);
    // Deterministically reproduce a read within the filesystem timestamp tick.
    for (const entry of ['read.txt', 'dir']) {
      const file = path.join(root, entry);
      const mtime = fs.statSync(file).mtimeMs / 1000;
      fs.utimesSync(file, mtime, mtime);
    }
    expect(collectReadSet(root)).toEqual(['dir/', 'read.txt']);
  });

  it('does not classify normalized entries or a stat-only access as reads', () => {
    normalizeAccessTimes(root);
    fs.statSync(path.join(root, 'unread.txt'));
    expect(collectReadSet(root)).toEqual([]);
  });

  it('skips git metadata and does not change symlink targets', () => {
    fs.mkdirSync(path.join(root, '.git'));
    fs.writeFileSync(path.join(root, '.git/index'), 'index');
    fs.symlinkSync('.git/index', path.join(root, 'link'));
    const before = fs.statSync(path.join(root, '.git/index'), { bigint: true });
    normalizeAccessTimes(root);
    expect(fs.statSync(path.join(root, '.git/index'), { bigint: true }).atimeNs).toBe(before.atimeNs);
    expect(collectReadSet(root)).toEqual([]);
  });

  it('keeps symlink paths separate from observed reads without following directory, dangling or external links', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'xio-atime-outside-'));
    try {
      fs.writeFileSync(path.join(outside, 'external.txt'), 'outside');
      fs.symlinkSync(outside, path.join(root, 'external'));
      fs.symlinkSync('dir', path.join(root, 'directory'));
      fs.symlinkSync('missing', path.join(root, 'dangling'));
      fs.symlinkSync('read.txt', path.join(root, 'file'));
      const before = fs.statSync(path.join(outside, 'external.txt'), { bigint: true });
      expect(() => normalizeAccessTimes(path.join(root, 'external'))).toThrow('not a real directory');
      expect(normalizeAccessTimes(root)).toEqual(['dangling', 'directory', 'external', 'file']);
      expect(collectReadTracking(root)).toEqual({ readSet: [], pathDependencies: ['dangling', 'directory', 'external', 'file'] });
      const after = fs.statSync(path.join(outside, 'external.txt'), { bigint: true });
      expect([after.atimeNs, after.mtimeNs, after.ctimeNs]).toEqual([before.atimeNs, before.mtimeNs, before.ctimeNs]);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it.each(['equal', 'unchanged'] as const)('probes actual atime advancement when the read timestamp is %s', (mode) => {
    const readFileSync = fs.readFileSync;
    vi.spyOn(fs, 'readFileSync').mockImplementation((file, options) => {
      if (typeof file === 'number') throw new Error('Expected an atime probe path, not a file descriptor');
      const before = fs.statSync(file, { bigint: true });
      const value = readFileSync(file, options);
      const mtime = Number(before.mtimeNs) / 1e9;
      let atime = mode === 'equal' ? mtime : Number(before.atimeNs) / 1e9;
      fs.utimesSync(file, atime, mtime);
      if (mode === 'unchanged') {
        // float64 seconds can round up by 1 ULP (~238ns) on nanosecond filesystems (e.g. Linux ext4);
        // step down until the written atimeNs is provably <= before.atimeNs to faithfully simulate noatime.
        for (let i = 0; i < 4 && fs.statSync(file, { bigint: true }).atimeNs > before.atimeNs; i++) {
          atime -= Math.abs(atime) * Number.EPSILON || 1e-9;
          fs.utimesSync(file, atime, mtime);
        }
      }
      return value;
    });
    expect(probeReadTracking(root)).toBe(mode === 'equal' ? 'atime' : 'unobserved');
    expect(fs.readdirSync(root).some((name) => name.startsWith('.xioflow-atime-probe-'))).toBe(false);
  });

  it('keeps mtime within 1us of the original nanosecond timestamp even under microsecond-truncating utimes', () => {
    const file = path.join(root, 'boundary.txt');
    fs.writeFileSync(file, 'boundary');
    const calls: number[] = [];
    vi.spyOn(fs, 'utimesSync').mockImplementation((_path, _atime, mtime) => {
      calls.push(Number(mtime));
    });

    // 1795517472.000001s rounds down to .00000095367s in float64; microsecond truncation would drop 1000ns.
    const boundaryNs = 1795517472_000_001_000n;
    const fakeStat = { ...fs.lstatSync(file, { bigint: true }), mtimeNs: boundaryNs };
    resetAccessTime(file, fakeStat);

    expect(calls).toHaveLength(1);
    const writtenSec = Math.floor(calls[0]);
    const truncatedUs = Math.floor((calls[0] - writtenSec) * 1e6);
    const truncatedNs = BigInt(writtenSec) * 1_000_000_000n + BigInt(truncatedUs) * 1000n;
    const nsDiff = BigInt(Math.round(calls[0] * 1e9)) - boundaryNs;
    expect(boundaryNs - truncatedNs).toBeLessThan(1000n);
    expect(nsDiff >= 0n ? nsDiff : -nsDiff).toBeLessThan(1000n);
  });
});
