import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import type { BlobDescriptor, VfsMutation } from './syscalls.js';

export const PREVIEW_HEAD_LINES = 30;
export const PREVIEW_TAIL_LINES = 30;
export const PREVIEW_SIDE_MAX_BYTES = 4096;

export function countLinesInBuffer(buf: Buffer): number {
  if (buf.length === 0) return 0;
  let newlines = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) newlines++;
  }
  return buf[buf.length - 1] === 0x0a ? newlines : newlines + 1;
}

export function buildHeadTailPreview(text: string, blob: BlobDescriptor): string {
  const lines = text.split('\n');
  if (lines.length <= PREVIEW_HEAD_LINES + PREVIEW_TAIL_LINES + 4 && Buffer.byteLength(text, 'utf8') <= PREVIEW_SIDE_MAX_BYTES * 2) {
    return `${text}\n[full output stored at ${blob.blobRef} (${blob.totalBytes} bytes, ${blob.totalLines} lines)]`;
  }
  const head = lines.slice(0, PREVIEW_HEAD_LINES).join('\n').slice(0, PREVIEW_SIDE_MAX_BYTES);
  const tail = lines.slice(-PREVIEW_TAIL_LINES).join('\n').slice(-PREVIEW_SIDE_MAX_BYTES);
  const omittedLines = Math.max(0, blob.totalLines - PREVIEW_HEAD_LINES - PREVIEW_TAIL_LINES);
  return [
    head,
    `... [spilled to ${blob.blobRef}: ${blob.totalBytes} bytes, ${blob.totalLines} total lines, ~${omittedLines} lines omitted; use inspect/blob slice or grep] ...`,
    tail,
  ].join('\n');
}

export function buildHeadTailFromFile(filePath: string, blob: BlobDescriptor): string {
  const stat = fs.statSync(filePath);
  if (stat.size <= PREVIEW_SIDE_MAX_BYTES * 2) {
    return buildHeadTailPreview(fs.readFileSync(filePath, 'utf8'), blob);
  }
  const fd = fs.openSync(filePath, 'r');
  try {
    const headBuf = Buffer.alloc(PREVIEW_SIDE_MAX_BYTES);
    const tailBuf = Buffer.alloc(PREVIEW_SIDE_MAX_BYTES);
    const headRead = fs.readSync(fd, headBuf, 0, PREVIEW_SIDE_MAX_BYTES, 0);
    const tailRead = fs.readSync(fd, tailBuf, 0, PREVIEW_SIDE_MAX_BYTES, Math.max(0, stat.size - PREVIEW_SIDE_MAX_BYTES));
    const headText = headBuf.subarray(0, headRead).toString('utf8');
    const tailText = tailBuf.subarray(0, tailRead).toString('utf8');
    return [
      headText,
      `... [spilled to ${blob.blobRef}: ${blob.totalBytes} bytes, ${blob.totalLines} total lines; use inspect/blob slice or grep] ...`,
      tailText,
    ].join('\n');
  } finally {
    fs.closeSync(fd);
  }
}

export function applyTextEdits(
  relPath: string,
  original: string,
  mut: Extract<VfsMutation, { kind: 'patch' }>,
): string {
  const edits =
    mut.edits && mut.edits.length > 0
      ? mut.edits
      : mut.oldText !== undefined && mut.newText !== undefined
        ? [{ oldText: mut.oldText, newText: mut.newText, replaceAll: mut.replaceAll }]
        : [];
  if (edits.length === 0) {
    throw new Error(`Patch on "${relPath}" must specify oldText/newText or non-empty edits[]`);
  }
  let current = original;
  for (const edit of edits) {
    if (!edit.oldText) {
      throw new Error(`Patch on "${relPath}" has an empty oldText`);
    }
    const parts = current.split(edit.oldText);
    const occurrences = parts.length - 1;
    if (occurrences === 0) {
      throw new Error(`Patch target oldText not found in "${relPath}"`);
    }
    if (!edit.replaceAll && occurrences > 1) {
      throw new Error(`Patch target oldText matched ${occurrences} locations in "${relPath}"; provide more context or set replaceAll: true`);
    }
    current = edit.replaceAll ? parts.join(edit.newText) : current.replace(edit.oldText, () => edit.newText);
  }
  return current;
}

export function probeTcpPort(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = net.connect({ host, port });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

export function probeHttpUrl(urlStr: string, timeoutMs: number): Promise<{ ok: boolean; status: number; body: string }> {
  return new Promise((resolve) => {
    let parsed: URL;
    try {
      parsed = new URL(urlStr);
    } catch {
      resolve({ ok: false, status: 0, body: '' });
      return;
    }
    const client = parsed.protocol === 'https:' ? https : http;
    const req = client.get(parsed, { timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      let total = 0;
      res.on('data', (chunk: Buffer) => {
        if (total < 16_384) {
          chunks.push(chunk);
          total += chunk.length;
        }
      });
      res.on('end', () => {
        resolve({
          ok: true,
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, status: 0, body: '' });
    });
    req.on('error', () => {
      resolve({ ok: false, status: 0, body: '' });
    });
  });
}

export function dirSizeBytes(targetPath: string): number {
  let total = 0;
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isFile() || st.isSymbolicLink()) return st.size;
    if (!st.isDirectory()) return 0;
    for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
      total += dirSizeBytes(path.join(targetPath, entry.name));
    }
  } catch {}
  return total;
}
