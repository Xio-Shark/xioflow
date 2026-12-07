import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { CasWriteItem } from './cas-fs.js';

const execFileAsync = promisify(execFile);

export interface TreeDiffEntry {
  status: 'A' | 'D' | 'M' | 'T';
  path: string;
}

export interface MergeConflictItem {
  path: string;
  kind: 'merge_conflict' | 'delete_or_concurrent_add_conflict';
  conflictText?: string;
}

export async function gitAsync(
  cwd: string,
  args: string[],
  encoding: 'utf8' | 'buffer' = 'utf8',
): Promise<string | Buffer> {
  const { stdout } = await execFileAsync('git', ['-c', 'core.quotePath=false', ...args], {
    cwd,
    encoding: encoding === 'buffer' ? ('buffer' as const) : 'utf8',
    maxBuffer: 50 * 1024 * 1024,
    timeout: 15_000,
  });
  return stdout as string | Buffer;
}

async function readTreeBlobOrNull(repoRoot: string, treeSha: string, repoRelPath: string): Promise<Buffer | null> {
  try {
    const out = await gitAsync(repoRoot, ['show', `${treeSha}:${repoRelPath}`], 'buffer');
    return Buffer.isBuffer(out) ? out : Buffer.from(out, 'utf8');
  } catch {
    return null;
  }
}

async function readTreeEntryMode(repoRoot: string, treeSha: string, repoRelPath: string): Promise<string | null> {
  try {
    const out = String(await gitAsync(repoRoot, ['ls-tree', '-z', treeSha, '--', repoRelPath])).trim();
    if (!out) return null;
    const spaceIdx = out.indexOf(' ');
    return spaceIdx > 0 ? out.slice(0, spaceIdx) : null;
  } catch {
    return null;
  }
}

function mergeFileMode(baseMode: string | null, peerMode: string | null, selfMode: number | null): number | null {
  if (selfMode === null) {
    if (peerMode === '100755') return 0o755;
    if (peerMode === '100644') return 0o644;
    return null;
  }
  if (baseMode === null || peerMode === null) return selfMode;
  const baseExec = baseMode === '100755';
  const peerExec = peerMode === '100755';
  const selfExec = (selfMode & 0o111) !== 0;
  if (selfExec === baseExec && peerExec !== baseExec) {
    return peerExec ? selfMode | 0o111 : selfMode & ~0o111;
  }
  return selfMode;
}

function isBinaryBuffer(buf: Buffer): boolean {
  return buf.subarray(0, Math.min(buf.length, 4096)).includes(0);
}

async function mergeFileThreeWay(
  selfBuf: Buffer,
  baseBuf: Buffer,
  peerBuf: Buffer,
  scratchRoot: string,
): Promise<{ clean: true; merged: Buffer } | { clean: false; conflictText: string }> {
  const dir = fs.mkdtempSync(path.join(scratchRoot, 'mf-'));
  try {
    const selfPath = path.join(dir, 'self');
    const basePath = path.join(dir, 'base');
    const peerPath = path.join(dir, 'peer');
    fs.writeFileSync(selfPath, selfBuf);
    fs.writeFileSync(basePath, baseBuf);
    fs.writeFileSync(peerPath, peerBuf);
    try {
      const out = await execFileAsync(
        'git',
        ['merge-file', '-p', '-L', 'yours', '-L', 'base', '-L', 'peer', selfPath, basePath, peerPath],
        { encoding: 'buffer', maxBuffer: 50 * 1024 * 1024, timeout: 10_000 },
      );
      return { clean: true, merged: Buffer.from(out.stdout) };
    } catch (err: any) {
      const exitCode = typeof err?.code === 'number' ? err.code : typeof err?.status === 'number' ? err.status : null;
      if (exitCode !== null && exitCode > 0 && err?.stdout) {
        return { clean: false, conflictText: Buffer.from(err.stdout).toString('utf8') };
      }
      throw err;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export async function resolveThreeWayMerge(
  repoRoot: string,
  prefix: string,
  baseTree: string,
  targetTree: string,
  selfWrites: readonly CasWriteItem[],
  peerChanges: readonly TreeDiffEntry[],
  scratchRoot: string,
): Promise<{ mergedWrites: CasWriteItem[]; conflicts: MergeConflictItem[] }> {
  const peerByPath = new Map(peerChanges.map((p) => [p.path, p.status]));
  const mergedWrites: CasWriteItem[] = [];
  const conflicts: MergeConflictItem[] = [];

  for (const item of selfWrites) {
    const peerStatus = peerByPath.get(item.path);
    if (!peerStatus) {
      mergedWrites.push(item);
      continue;
    }

    const repoRel = prefix ? path.posix.join(prefix, item.path) : item.path;
    const [baseMode, peerMode] = await Promise.all([
      readTreeEntryMode(repoRoot, baseTree, repoRel),
      peerStatus === 'D' ? Promise.resolve(null) : readTreeEntryMode(repoRoot, targetTree, repoRel),
    ]);
    const selfIsSymlink = item.symlinkTarget !== undefined;
    const peerIsSymlink = peerMode === '120000';
    const baseIsSymlink = baseMode === '120000';

    if (selfIsSymlink || peerIsSymlink || baseIsSymlink || item.status === 'T' || peerStatus === 'T') {
      if (item.status === 'D' && peerStatus === 'D') {
        mergedWrites.push({ status: 'D', path: item.path, content: null, mode: null });
        continue;
      }
      if (selfIsSymlink && peerIsSymlink) {
        const peerTarget = await readTreeBlobOrNull(repoRoot, targetTree, repoRel);
        if (peerTarget && peerTarget.toString('utf8') === item.symlinkTarget) {
          mergedWrites.push(item);
          continue;
        }
      }
      conflicts.push({
        path: item.path,
        kind: 'merge_conflict',
        conflictText: '<symlink or file-type conflict>',
      });
      continue;
    }

    const baseBuf = await readTreeBlobOrNull(repoRoot, baseTree, repoRel);
    const peerBuf = peerStatus === 'D' ? null : await readTreeBlobOrNull(repoRoot, targetTree, repoRel);
    const selfBuf = item.status === 'D' ? null : item.content;
    const mergedMode = mergeFileMode(baseMode, peerMode, item.mode);

    if (selfBuf === null && peerBuf === null) {
      mergedWrites.push({ status: 'D', path: item.path, content: null, mode: null });
      continue;
    }
    if (selfBuf !== null && peerBuf !== null && selfBuf.equals(peerBuf)) {
      mergedWrites.push({ ...item, content: selfBuf, mode: mergedMode });
      continue;
    }
    if (baseBuf === null || peerBuf === null || selfBuf === null) {
      conflicts.push({
        path: item.path,
        kind: 'delete_or_concurrent_add_conflict',
        conflictText: peerBuf ? peerBuf.toString('utf8') : '<deleted by peer>',
      });
      continue;
    }
    if (isBinaryBuffer(baseBuf) || isBinaryBuffer(peerBuf) || isBinaryBuffer(selfBuf)) {
      conflicts.push({
        path: item.path,
        kind: 'merge_conflict',
        conflictText: '<binary file conflict>',
      });
      continue;
    }
    const merged = await mergeFileThreeWay(selfBuf, baseBuf, peerBuf, scratchRoot);
    if (merged.clean) {
      mergedWrites.push({ ...item, content: merged.merged, mode: mergedMode });
    } else {
      conflicts.push({
        path: item.path,
        kind: 'merge_conflict',
        conflictText: merged.conflictText,
      });
    }
  }

  return { mergedWrites, conflicts };
}

function parseGitPorcelainZ(raw: string): Array<{ x: string; y: string; path: string }> {
  const entries: Array<{ x: string; y: string; path: string }> = [];
  const tokens = raw.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok || tok.length < 4) continue;
    const x = tok[0]!;
    const y = tok[1]!;
    const filePath = tok.slice(3).replace(/\\/g, '/');
    entries.push({ x, y, path: filePath });
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      i += 1;
    }
  }
  return entries;
}

/**
 * Trap staged index entries that could conflict with the candidate writeback.
 * Unstaged working-tree edits from peer `vfs_tx` commits are handled through
 * `B0 -> B_now` 3-way merge + read-set coherence rather than rejected upfront.
 */
export async function checkStagedDirtyConflict(
  repoRoot: string,
  prefix: string,
  candidateWrites: readonly CasWriteItem[],
  effectiveReadSet: readonly string[] | null,
  effectivePathDeps: readonly string[] | null,
): Promise<{ conflict: boolean; dirtyPaths: string[] }> {
  if (candidateWrites.length === 0) return { conflict: false, dirtyPaths: [] };
  const raw = String(
    await gitAsync(repoRoot, [
      '-c',
      'status.renames=false',
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=no',
    ]),
  );
  const entries = parseGitPorcelainZ(raw);
  if (entries.length === 0) return { conflict: false, dirtyPaths: [] };

  const writePaths = new Set(candidateWrites.map((w) => w.path));
  const readPaths = effectiveReadSet === null ? null : new Set(effectiveReadSet);
  const depPaths = effectivePathDeps === null ? null : new Set(effectivePathDeps);
  const dirtyPaths: string[] = [];

  for (const entry of entries) {
    const isStaged = entry.x !== ' ' && entry.x !== '?';
    const isUnmerged = entry.x === 'U' || entry.y === 'U';
    if (!isStaged && !isUnmerged) continue;
    const relPath = prefix
      ? entry.path.startsWith(`${prefix}/`)
        ? entry.path.slice(prefix.length + 1)
        : null
      : entry.path;
    if (!relPath) continue;
    const parent = path.posix.dirname(relPath);
    const dirKey = parent === '.' ? './' : `${parent}/`;
    const touchesDirListing =
      readPaths !== null &&
      (entry.x === 'A' || entry.x === 'D' || entry.y === 'D' || isUnmerged) &&
      readPaths.has(dirKey);
    if (
      isUnmerged ||
      writePaths.has(relPath) ||
      readPaths === null ||
      readPaths.has(relPath) ||
      touchesDirListing ||
      (depPaths !== null && depPaths.has(relPath))
    ) {
      dirtyPaths.push(relPath);
    }
  }

  return {
    conflict: dirtyPaths.length > 0,
    dirtyPaths: [...new Set(dirtyPaths)].sort(),
  };
}

export function intersectsCausalDependencies(
  peerChanges: readonly TreeDiffEntry[],
  writeSet: readonly Pick<CasWriteItem, 'path'>[],
  readSet: readonly string[] | null,
  pathDependencies: readonly string[] | null,
): { hit: boolean; reason: 'unobserved_reads' | 'causal_overlap' | 'disjoint'; touchedPaths: string[] } {
  if (peerChanges.length === 0) {
    return { hit: false, reason: 'disjoint', touchedPaths: [] };
  }
  if (readSet === null || pathDependencies === null) {
    return { hit: true, reason: 'unobserved_reads', touchedPaths: peerChanges.map((p) => p.path) };
  }
  const myWrites = new Set(writeSet.map((w) => w.path));
  const myReads = new Set(readSet);
  const symDeps = new Set(pathDependencies);
  const touched: string[] = [];

  for (const peer of peerChanges) {
    if (myWrites.has(peer.path) || myReads.has(peer.path) || symDeps.has(peer.path)) {
      touched.push(peer.path);
      continue;
    }
    if (peer.status === 'A' || peer.status === 'D') {
      const parent = path.posix.dirname(peer.path);
      const dirKey = parent === '.' ? './' : `${parent}/`;
      if (myReads.has(dirKey)) {
        touched.push(peer.path);
      }
    }
  }

  return {
    hit: touched.length > 0,
    reason: touched.length > 0 ? 'causal_overlap' : 'disjoint',
    touchedPaths: touched,
  };
}
