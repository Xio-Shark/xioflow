import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isPathContained } from '../capability/path-utils.js';
import { buildHeadTailFromFile, buildHeadTailPreview, countLinesInBuffer } from './medium-helpers.js';
import { computeBytesRev, readDiskSnapshot, type SessionView } from './session-view.js';
import type { BlobDescriptor, BlobGrepMatch, BlobSyscallRequest, BlobSyscallResult } from './syscalls.js';

const GREP_SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', '.next', 'coverage', '.xiotask']);
const DEFAULT_MAX_BLOB_INDEX_ENTRIES = 1024;

export interface MediumBlobStoreOptions {
  /** Maximum in-memory blob index entries (LRU cache; disk blobs remain resolvable; default 1024). */
  maxIndexEntries?: number;
}

interface StoredBlobEntry {
  blobRef: string;
  filePath: string;
  sha256: string;
  totalBytes: number;
  totalLines: number;
}

export class MediumBlobStore {
  public readonly directory: string;
  private readonly maxIndexEntries: number;
  private readonly blobIndex = new Map<string, StoredBlobEntry>();

  constructor(directory: string, options?: MediumBlobStoreOptions) {
    this.directory = directory;
    this.maxIndexEntries = Math.max(1, options?.maxIndexEntries ?? DEFAULT_MAX_BLOB_INDEX_ENTRIES);
  }

  public getIndexSize(): number {
    return this.blobIndex.size;
  }

  private getIndexEntry(blobRef: string): StoredBlobEntry | undefined {
    const existing = this.blobIndex.get(blobRef);
    if (!existing) return undefined;
    // Refresh LRU order
    this.blobIndex.delete(blobRef);
    this.blobIndex.set(blobRef, existing);
    return existing;
  }

  private setIndexEntry(blobRef: string, entry: StoredBlobEntry): void {
    this.blobIndex.delete(blobRef);
    this.blobIndex.set(blobRef, entry);
    while (this.blobIndex.size > this.maxIndexEntries) {
      const oldest = this.blobIndex.keys().next().value;
      if (oldest === undefined) break;
      this.blobIndex.delete(oldest);
    }
  }

  private registerBlobFromBuffer(buf: Buffer): StoredBlobEntry {
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const blobRef = `blob:${sha256.slice(0, 24)}`;
    const existing = this.getIndexEntry(blobRef);
    if (existing && fs.existsSync(existing.filePath)) return existing;
    const filePath = path.join(this.directory, `${sha256.slice(0, 24)}.blob`);
    if (!fs.existsSync(filePath)) {
      fs.writeFileSync(filePath, buf, { mode: 0o600 });
    }
    const entry: StoredBlobEntry = {
      blobRef,
      filePath,
      sha256,
      totalBytes: buf.length,
      totalLines: countLinesInBuffer(buf),
    };
    this.setIndexEntry(blobRef, entry);
    return entry;
  }

  public registerBlobFromFile(filePath: string, knownSha256?: string): StoredBlobEntry {
    let totalBytes = 0;
    let newlines = 0;
    let lastByte = -1;
    const hasher = knownSha256 ? null : crypto.createHash('sha256');
    const chunk = Buffer.allocUnsafe(64 * 1024);
    const fd = fs.openSync(filePath, 'r');
    try {
      while (true) {
        const bytesRead = fs.readSync(fd, chunk, 0, chunk.length, null);
        if (bytesRead <= 0) break;
        const slice = bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead);
        totalBytes += bytesRead;
        lastByte = slice[bytesRead - 1]!;
        if (hasher) hasher.update(slice);
        for (let i = 0; i < bytesRead; i += 1) {
          if (slice[i] === 0x0a) newlines += 1;
        }
      }
    } finally {
      fs.closeSync(fd);
    }
    const sha256 = knownSha256 || hasher!.digest('hex');
    const blobRef = `blob:${sha256.slice(0, 24)}`;
    const totalLines = totalBytes === 0 ? 0 : lastByte === 0x0a ? newlines : newlines + 1;
    const entry: StoredBlobEntry = {
      blobRef,
      filePath,
      sha256,
      totalBytes,
      totalLines,
    };
    this.setIndexEntry(blobRef, entry);
    return entry;
  }

  public formatStreamOutput(
    inlineText: string,
    spillRef: string | undefined,
    spillHash: string | undefined,
    inlineMaxBytes: number,
  ): { text: string; truncated: boolean; blob?: BlobDescriptor } {
    if (spillRef && fs.existsSync(spillRef)) {
      const entry = this.registerBlobFromFile(spillRef, spillHash);
      const descriptor: BlobDescriptor = {
        blobRef: entry.blobRef,
        sha256: entry.sha256,
        totalBytes: entry.totalBytes,
        totalLines: entry.totalLines,
      };
      return {
        text: buildHeadTailFromFile(entry.filePath, descriptor),
        truncated: true,
        blob: descriptor,
      };
    }
    const byteLen = Buffer.byteLength(inlineText, 'utf8');
    if (byteLen > inlineMaxBytes) {
      const entry = this.registerBlobFromBuffer(Buffer.from(inlineText, 'utf8'));
      const descriptor: BlobDescriptor = {
        blobRef: entry.blobRef,
        sha256: entry.sha256,
        totalBytes: entry.totalBytes,
        totalLines: entry.totalLines,
      };
      return {
        text: buildHeadTailPreview(inlineText, descriptor),
        truncated: true,
        blob: descriptor,
      };
    }
    return { text: inlineText, truncated: false };
  }

  public access(req: BlobSyscallRequest, session: SessionView, workspaceRoot: string, domainPath: string): BlobSyscallResult {
    if (req.op === 'put') {
      const entry = this.registerBlobFromBuffer(Buffer.from(req.content, 'utf8'));
      return {
        op: 'put',
        target: entry.blobRef,
        blobRef: entry.blobRef,
        sha256: entry.sha256,
        totalBytes: entry.totalBytes,
        totalLines: entry.totalLines,
      };
    }

    if (req.op === 'stat') {
      const resolved = this.resolveBlobOrFileTarget(session, domainPath, req.target, { includeContent: false });
      return {
        op: 'stat',
        target: resolved.label,
        ...(resolved.blobRef ? { blobRef: resolved.blobRef } : {}),
        ...(resolved.rev ? { rev: resolved.rev } : {}),
        sha256: resolved.sha256,
        totalBytes: resolved.totalBytes,
        totalLines: resolved.totalLines,
      };
    }

    if (req.op === 'slice') {
      const resolved = this.resolveBlobOrFileTarget(session, domainPath, req.target, {
        recordSessionRead: true,
        symbols: req.symbols,
        startLine: req.startLine,
        endLine: req.endLine,
      });
      const lines = resolved.text.split('\n');
      const totalLines = resolved.totalLines;
      const startLine = Math.max(1, req.startLine ?? 1);
      const endLine = Math.min(Math.max(startLine, req.endLine ?? startLine + 199), Math.max(1, totalLines));
      const sliceLines = totalLines === 0 ? [] : lines.slice(startLine - 1, endLine);
      const numbered = sliceLines.map((line, idx) => `${startLine + idx}|${line}`).join('\n');
      return {
        op: 'slice',
        target: resolved.label,
        ...(resolved.blobRef ? { blobRef: resolved.blobRef } : {}),
        ...(resolved.rev ? { rev: resolved.rev } : {}),
        sha256: resolved.sha256,
        totalBytes: resolved.totalBytes,
        totalLines,
        startLine,
        endLine: totalLines === 0 ? 0 : endLine,
        hasMore: endLine < totalLines,
        content: numbered,
      };
    }

    // op === 'grep'
    const maxMatches = Math.max(1, Math.min(500, req.maxMatches ?? 50));
    const contextLines = Math.max(0, Math.min(10, req.contextLines ?? 0));
    const flags = req.caseSensitive === false ? 'i' : '';
    const matcher = req.isRegex
      ? new RegExp(req.pattern, flags)
      : new RegExp(req.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);

    const targetSpec = req.target ?? '.';
    const matches: BlobGrepMatch[] = [];
    let truncatedMatches = false;
    let totalBytes = 0;
    let totalLines = 0;

    const grepText = (label: string, text: string) => {
      const lines = text.split('\n');
      totalBytes += Buffer.byteLength(text, 'utf8');
      totalLines += lines.length;
      for (let i = 0; i < lines.length; i++) {
        if (matcher.test(lines[i])) {
          if (matches.length >= maxMatches) {
            truncatedMatches = true;
            return false;
          }
          matches.push({
            target: label,
            line: i + 1,
            text: lines[i].slice(0, 500),
            ...(contextLines > 0
              ? {
                  contextBefore: lines.slice(Math.max(0, i - contextLines), i).map((l) => l.slice(0, 300)),
                  contextAfter: lines.slice(i + 1, Math.min(lines.length, i + 1 + contextLines)).map((l) => l.slice(0, 300)),
                }
              : {}),
          });
        }
      }
      return true;
    };

    if (targetSpec.startsWith('blob:')) {
      const resolved = this.resolveBlobOrFileTarget(session, domainPath, targetSpec);
      grepText(resolved.label, resolved.text);
    } else {
      const { absPath, relPath } = session.resolveWorkspacePath(targetSpec);
      const st = fs.lstatSync(absPath, { throwIfNoEntry: false });
      if (!st) {
        throw new Error(`grep target "${targetSpec}" does not exist`);
      }
      if (st.isFile()) {
        const snap = readDiskSnapshot(absPath);
        if (snap.text !== undefined) grepText(relPath || path.basename(absPath), snap.text);
      } else if (st.isDirectory()) {
        const walkDir = (dirAbs: string): boolean => {
          const entries = fs.readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
          for (const entry of entries) {
            if (entry.isDirectory()) {
              if (GREP_SKIP_DIRS.has(entry.name)) continue;
              if (!walkDir(path.join(dirAbs, entry.name))) return false;
            } else if (entry.isFile()) {
              const fileAbs = path.join(dirAbs, entry.name);
              const fileStat = fs.lstatSync(fileAbs, { throwIfNoEntry: false });
              if (!fileStat || fileStat.size > 2 * 1024 * 1024) continue;
              const snap = readDiskSnapshot(fileAbs);
              if (snap.text === undefined) continue;
              const fileRel = path.relative(workspaceRoot, fileAbs).split(path.sep).join('/');
              if (!grepText(fileRel, snap.text)) return false;
            }
          }
          return true;
        };
        walkDir(absPath);
      }
    }

    return {
      op: 'grep',
      target: targetSpec,
      totalBytes,
      totalLines,
      matches,
      truncatedMatches,
    };
  }

  private resolveBlobOrFileTarget(
    session: SessionView,
    domainPath: string,
    target: string,
    opts?: { includeContent?: boolean; recordSessionRead?: boolean; symbols?: string[]; startLine?: number; endLine?: number },
  ): {
    label: string;
    blobRef?: string;
    rev?: string;
    sha256: string;
    totalBytes: number;
    totalLines: number;
    text: string;
  } {
    const includeContent = opts?.includeContent !== false;
    if (target.startsWith('blob:')) {
      const hexId = target.slice('blob:'.length);
      if (!/^[a-f0-9]{16,64}$/u.test(hexId)) {
        throw new Error(`Invalid blob reference "${target}"`);
      }
      let entry = this.getIndexEntry(target);
      if (!entry) {
        const candidate = path.resolve(this.directory, `${hexId}.blob`);
        if (isPathContained(this.directory, candidate) && fs.existsSync(candidate)) {
          entry = this.registerBlobFromFile(candidate);
        }
      }
      if (!entry || !fs.existsSync(entry.filePath)) {
        throw new Error(`Unknown blob reference "${target}"`);
      }
      return {
        label: entry.blobRef,
        blobRef: entry.blobRef,
        sha256: entry.sha256,
        totalBytes: entry.totalBytes,
        totalLines: entry.totalLines,
        text: includeContent ? fs.readFileSync(entry.filePath, 'utf8') : '',
      };
    }

    if (path.isAbsolute(target) && isPathContained(domainPath, path.resolve(target))) {
      const resolvedTarget = path.resolve(target);
      const realDomain = fs.realpathSync(domainPath);
      const realTarget = fs.realpathSync(resolvedTarget);
      if (!isPathContained(realDomain, realTarget)) {
        throw new Error(`Path "${target}" escapes domain directory via symlink`);
      }
      const entry = this.registerBlobFromFile(realTarget);
      return {
        label: entry.blobRef,
        blobRef: entry.blobRef,
        sha256: entry.sha256,
        totalBytes: entry.totalBytes,
        totalLines: entry.totalLines,
        text: includeContent ? fs.readFileSync(entry.filePath, 'utf8') : '',
      };
    }

    const { absPath, relPath } = session.resolveWorkspacePath(target);
    if (!fs.existsSync(absPath) || !fs.lstatSync(absPath).isFile()) {
      throw new Error(`Workspace file "${relPath}" does not exist`);
    }
    if (!includeContent && !opts?.recordSessionRead) {
      let totalBytes = 0;
      let newlines = 0;
      let lastByte = -1;
      const hasher = crypto.createHash('sha256');
      const chunk = Buffer.allocUnsafe(64 * 1024);
      const fd = fs.openSync(absPath, 'r');
      try {
        while (true) {
          const bytesRead = fs.readSync(fd, chunk, 0, chunk.length, null);
          if (bytesRead <= 0) break;
          const slice = bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead);
          totalBytes += bytesRead;
          lastByte = slice[bytesRead - 1]!;
          hasher.update(slice);
          for (let i = 0; i < bytesRead; i += 1) {
            if (slice[i] === 0x0a) newlines += 1;
          }
        }
      } finally {
        fs.closeSync(fd);
      }
      const sha256 = hasher.digest('hex');
      const totalLines = totalBytes === 0 ? 0 : lastByte === 0x0a ? newlines : newlines + 1;
      return {
        label: relPath,
        rev: sha256.slice(0, 16),
        sha256,
        totalBytes,
        totalLines,
        text: '',
      };
    }
    const buf = fs.readFileSync(absPath);
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const rev = computeBytesRev(buf);
    if (opts?.recordSessionRead) {
      session.recordRead(relPath, {
        symbols: opts.symbols,
        startLine: opts.startLine,
        endLine: opts.endLine,
      });
    }
    return {
      label: relPath,
      rev,
      sha256,
      totalBytes: buf.length,
      totalLines: countLinesInBuffer(buf),
      text: includeContent ? buf.toString('utf8') : '',
    };
  }

  public prune(
    activeLogPaths: ReadonlySet<string>,
    maxAgeMs: number,
    now: number,
    deleteFile?: (fullPath: string) => boolean,
  ): { deletedBlobs: number; freedBytes: number } {
    let deletedBlobs = 0;
    let freedBytes = 0;

    if (fs.existsSync(this.directory)) {
      for (const entry of fs.readdirSync(this.directory, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const fullPath = path.resolve(this.directory, entry.name);
        if (activeLogPaths.has(fullPath)) continue;
        try {
          const st = fs.lstatSync(fullPath);
          if (maxAgeMs > 0 && now - st.mtimeMs < maxAgeMs) continue;
          const removed = deleteFile ? deleteFile(fullPath) : (fs.rmSync(fullPath, { force: true }), true);
          if (!removed) continue;
          deletedBlobs += 1;
          freedBytes += st.size;
          for (const [ref, meta] of this.blobIndex.entries()) {
            if (path.resolve(meta.filePath) === fullPath) {
              this.blobIndex.delete(ref);
            }
          }
        } catch {}
      }
    }

    return { deletedBlobs, freedBytes };
  }
}
