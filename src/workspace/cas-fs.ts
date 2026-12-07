import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { applyTextEdits } from '../kernel/medium-helpers.js';
import type { VfsMutation } from '../kernel/syscalls.js';
import type { GitShadowSnapshotDriver } from '../snapshot/git-shadow.js';
import type { SnapshotRef } from '../types.js';

export interface CasWriteItem {
  status: 'A' | 'D' | 'M' | 'T';
  path: string;
  content: Buffer | null;
  mode: number | null;
  symlinkTarget?: string;
}

function assertContainedRelativePath(realRoot: string, relPath: string, label: string): string {
  const target = path.resolve(realRoot, relPath);
  const relFromRoot = path.relative(realRoot, target);
  if (
    !relFromRoot ||
    relFromRoot === '..' ||
    relFromRoot.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relFromRoot)
  ) {
    throw new Error(`Refusing to access "${relPath}": escapes ${label} "${realRoot}"`);
  }
  return target;
}

export function safeLstat(target: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(target);
  } catch (err: any) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return undefined;
    throw err;
  }
}

export function assertNoSymlinkedParent(root: string, target: string): void {
  let dir = path.dirname(target);
  while (dir !== root) {
    const rel = path.relative(root, dir);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) break;
    const st = safeLstat(dir);
    if (st?.isSymbolicLink()) {
      throw new Error(`Refusing to apply into ${target}: ${dir} is a symbolic link`);
    }
    const next = path.dirname(dir);
    if (next === dir) break;
    dir = next;
  }
}

export function writeFileAtomicallyNoFollow(targetAbs: string, content: Buffer, mode?: number): void {
  const tmpPath = path.join(
    path.dirname(targetAbs),
    `.xio-mut-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmpPath, flags, mode !== undefined ? mode & 0o777 : 0o600);
    let offset = 0;
    while (offset < content.length) {
      const written = fs.writeSync(fd, content, offset, content.length - offset);
      if (written <= 0) throw new Error(`Short write while writing "${targetAbs}"`);
      offset += written;
    }
    fs.closeSync(fd);
    fd = undefined;
    if (mode !== undefined) {
      fs.chmodSync(tmpPath, mode & 0o777);
    }
    fs.renameSync(tmpPath, targetAbs);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {}
    throw err;
  }
}

export function readFileNoFollowBytes(
  targetAbs: string,
  relPath: string,
  contextLabel: string,
): { bytes: Buffer; mode: number } {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = fs.openSync(targetAbs, flags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Cannot read non-file "${relPath}" in ${contextLabel}`);
    }
    const bytes = fs.readFileSync(fd);
    return { bytes, mode: st.mode & 0o777 };
  } catch (err: any) {
    if (err?.code === 'ELOOP') {
      throw new Error(`Refusing to read through symbolic link "${relPath}" in ${contextLabel}`);
    }
    if (err?.code === 'ENOENT') {
      throw new Error(`Cannot read missing file "${relPath}" in ${contextLabel}`);
    }
    throw err;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function readFileNoFollowUtf8(targetAbs: string, relPath: string, contextLabel: string): { text: string; mode: number } {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = fs.openSync(targetAbs, flags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Cannot patch non-file "${relPath}" in ${contextLabel}`);
    }
    const text = fs.readFileSync(fd, 'utf8');
    return { text, mode: st.mode & 0o777 };
  } catch (err: any) {
    if (err?.code === 'ELOOP') {
      throw new Error(`Refusing to patch through symbolic link "${relPath}" in ${contextLabel}`);
    }
    if (err?.code === 'ENOENT') {
      throw new Error(`Cannot patch missing file "${relPath}" in ${contextLabel}`);
    }
    throw err;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

/**
 * Apply structured `VfsMutation[]` inside `rootDir` while refusing any lexical escape,
 * symlinked parent directory, or symbolic-link target traversal.
 */
export function applyStructuredMutationsToRoot(
  rootDir: string,
  mutations: readonly VfsMutation[],
  contextLabel: string = 'isolated fork root',
): void {
  if (mutations.length === 0) return;
  const realRoot = fs.realpathSync(rootDir);

  for (const mut of mutations) {
    const targetAbs = assertContainedRelativePath(realRoot, mut.path, contextLabel);
    assertNoSymlinkedParent(realRoot, targetAbs);
    const existing = safeLstat(targetAbs);

    if (mut.kind === 'delete') {
      if (existing) {
        if (existing.isDirectory()) {
          throw new Error(`Cannot delete directory "${mut.path}" in ${contextLabel}`);
        }
        fs.unlinkSync(targetAbs);
      }
      continue;
    }

    if (mut.kind === 'write') {
      if (existing?.isSymbolicLink()) {
        throw new Error(`Refusing to write through symbolic link "${mut.path}" in ${contextLabel}`);
      }
      if (existing?.isDirectory()) {
        throw new Error(`Cannot overwrite directory "${mut.path}" in ${contextLabel}`);
      }
      fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
      assertNoSymlinkedParent(realRoot, targetAbs);
      const preservedMode = existing?.isFile() ? existing.mode & 0o777 : 0o644;
      writeFileAtomicallyNoFollow(targetAbs, Buffer.from(mut.content, 'utf8'), preservedMode);
      continue;
    }

    // mut.kind === 'patch'
    if (!existing) {
      throw new Error(`Cannot patch missing file "${mut.path}" in ${contextLabel}`);
    }
    if (existing.isSymbolicLink()) {
      throw new Error(`Refusing to patch through symbolic link "${mut.path}" in ${contextLabel}`);
    }
    if (!existing.isFile()) {
      throw new Error(`Cannot patch non-file "${mut.path}" in ${contextLabel}`);
    }
    const { text, mode } = readFileNoFollowUtf8(targetAbs, mut.path, contextLabel);
    const patched = applyTextEdits(mut.path, text, mut);
    writeFileAtomicallyNoFollow(targetAbs, Buffer.from(patched, 'utf8'), mode);
  }
}

function removeEmptyDirTree(dirPath: string): void {
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const child = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      removeEmptyDirTree(child);
    } else {
      throw Object.assign(new Error(`Directory not empty: ${dirPath}`), { code: 'ENOTEMPTY' });
    }
  }
  fs.rmdirSync(dirPath);
}

export function orderWriteItems(writes: readonly CasWriteItem[]): CasWriteItem[] {
  const deletes = writes
    .filter((w) => w.status === 'D')
    .sort((a, b) => {
      const depthDiff = b.path.split('/').length - a.path.split('/').length;
      return depthDiff !== 0 ? depthDiff : b.path.localeCompare(a.path);
    });
  const nonDeletes = writes
    .filter((w) => w.status !== 'D')
    .sort((a, b) => a.path.localeCompare(b.path));
  return [...deletes, ...nonDeletes];
}

export function applyWritesToRoot(rootDir: string, writes: readonly CasWriteItem[]): void {
  const realRoot = fs.realpathSync(rootDir);
  for (const item of orderWriteItems(writes)) {
    const target = assertContainedRelativePath(realRoot, item.path, 'root');
    assertNoSymlinkedParent(realRoot, target);
    if (item.status === 'D') {
      const existing = fs.lstatSync(target, { throwIfNoEntry: false });
      if (existing) {
        if (existing.isDirectory()) removeEmptyDirTree(target);
        else fs.unlinkSync(target);
      }
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    assertNoSymlinkedParent(realRoot, target);
    const existing = fs.lstatSync(target, { throwIfNoEntry: false });
    if (existing?.isDirectory()) {
      removeEmptyDirTree(target);
    }
    const tmpPath = path.join(
      path.dirname(target),
      `.xio-cas-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`,
    );
    try {
      if (item.symlinkTarget !== undefined) {
        fs.symlinkSync(item.symlinkTarget, tmpPath);
        fs.renameSync(tmpPath, target);
      } else if (item.content !== null) {
        fs.writeFileSync(tmpPath, item.content);
        if (typeof item.mode === 'number') {
          fs.chmodSync(tmpPath, item.mode);
        }
        fs.renameSync(tmpPath, target);
      }
    } catch (writeErr) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {}
      throw writeErr;
    }
  }
}

export async function collectForkWriteItems(
  snapshotDriver: GitShadowSnapshotDriver,
  baseSnapshot: SnapshotRef,
  forkRoot: string,
): Promise<CasWriteItem[]> {
  const forkTree = await snapshotDriver.fingerprint([forkRoot], { against: baseSnapshot });
  const { repoRoot: forkRepo } = await snapshotDriver.assertGitRepo(forkRoot);
  const prefix = path.relative(forkRepo, forkRoot).split(path.sep).join('/');
  const diff = await snapshotDriver.diffTrees(
    forkRepo,
    baseSnapshot.treeFingerprint,
    forkTree,
    [prefix || '.'],
  );

  const items: CasWriteItem[] = [];
  for (const entry of diff) {
    const relPath = prefix ? path.posix.relative(prefix, entry.path) : entry.path;
    const abs = path.resolve(forkRoot, relPath);
    const st = entry.status === 'D' ? undefined : fs.lstatSync(abs, { throwIfNoEntry: false });
    if (!st) {
      items.push({ status: 'D', path: relPath, content: null, mode: null });
      continue;
    }
    if (st.isSymbolicLink()) {
      items.push({
        status: entry.status,
        path: relPath,
        content: null,
        mode: null,
        symlinkTarget: fs.readlinkSync(abs),
      });
    } else {
      items.push({
        status: entry.status,
        path: relPath,
        content: fs.readFileSync(abs),
        mode: st.mode & 0o777,
      });
    }
  }
  return orderWriteItems(items);
}
