import fs from 'node:fs';
import path from 'node:path';
import { artifactStem, assertArtifactDirectory, removeOwnedArtifact, type OwnedArtifact } from '../artifacts.js';
import type { ExecutionDomain } from '../domain.js';
import { ignoredManifestPath } from '../snapshot/ignored-manifest.js';
import type { SqliteStore } from '../store/sqlite.js';
import type { ArtifactRecord } from '../types.js';

export function pruneDomainArtifacts(
  store: SqliteStore,
  domainPath: string,
  domainId: string,
  filter?: Parameters<ExecutionDomain['pruneArtifacts']>[0],
): { deleted: string[]; retained: string[] } {
  const artifactsDir = path.join(domainPath, 'artifacts');
  if (!fs.lstatSync(artifactsDir, { throwIfNoEntry: false })) {
    return { deleted: [], retained: [] };
  }
  assertArtifactDirectory(artifactsDir);

  const protectedFiles = new Set<string>();
  const allOps = store.getAllOperations(domainId);
  const operations = new Map(allOps.map((op) => [op.id, op]));
  type OwnedFile = { owned: OwnedArtifact; record?: ArtifactRecord };
  const ownedFiles = new Map<string, OwnedFile>();
  const artifactRecords = store.listArtifacts(domainId);
  // A durable row wins over the legacy journal fallback.  This also prevents a
  // historical event from authorizing deletion of a path whose current record
  // is active, unknown-owned, or already marked deleted.
  const knownArtifactPaths = new Set(artifactRecords.map((record) => path.resolve(record.path)));
  for (const record of artifactRecords) {
    if (record.deletionState !== 'present' || !record.ownerOperationId || !path.isAbsolute(record.path)) continue;
    const op = operations.get(record.ownerOperationId);
    const isIndet = op?.result?.status === 'indeterminate' || (op?.result as any)?.kind === 'indeterminate';
    if (!op || op.status !== 'done' || isIndet) continue;
    ownedFiles.set(path.resolve(record.path), {
      owned: {
        path: path.resolve(record.path),
        dev: record.dev,
        ino: record.ino,
        birthtimeNs: record.birthtimeNs,
      },
      record,
    });
  }
  for (const event of store.getJournalEvents(domainId)) {
    if (event.type !== 'ARTIFACT_CREATED' || !event.operationId) continue;
    const op = operations.get(event.operationId);
    if (!op || op.status !== 'done' || !op.result || op.result.status === 'indeterminate') continue;
    const { path: file, dev, ino, birthtimeNs } = event.payload;
    if (typeof file !== 'string' || !path.isAbsolute(file) || typeof dev !== 'string' || typeof ino !== 'string' || typeof birthtimeNs !== 'string') continue;
    const absoluteFile = path.resolve(file);
    if (knownArtifactPaths.has(absoluteFile) || ownedFiles.has(absoluteFile)) continue;
    ownedFiles.set(absoluteFile, { owned: { path: absoluteFile, dev, ino, birthtimeNs } });
  }
  for (const op of allOps) {
    const isIndet = op.result?.status === 'indeterminate' || (op.result as any)?.kind === 'indeterminate';
    const isDone = op.status === 'done';

    if (!isDone || isIndet) {
      // 未终结或 indeterminate：保护所有可能关联的产物
      // Legacy names only participate in basename comparisons; never resolve them as paths.
      for (const stem of new Set([artifactStem(op.id), op.id])) {
        protectedFiles.add(`${stem}-stdout.log`);
        protectedFiles.add(`${stem}-stderr.log`);
        protectedFiles.add(`${stem}.stderr.log`);
        protectedFiles.add(`${stem}-reads.json.gz`);
        if (op.kind === 'snapshot') protectedFiles.add(`${stem}-ignored.manifest`);
      }
      if (op.outputRef) protectedFiles.add(path.basename(op.outputRef));
      if ((op.result as any)?.stdoutRef) protectedFiles.add(path.basename((op.result as any).stdoutRef));
      if ((op.result as any)?.stderrRef) protectedFiles.add(path.basename((op.result as any).stderrRef));
    } else {
      // 已终态：仅保护仍被引用的产物
      if (op.outputRef) protectedFiles.add(path.basename(op.outputRef));
      if ((op.result as any)?.stdoutRef) protectedFiles.add(path.basename((op.result as any).stdoutRef));
      if ((op.result as any)?.stderrRef) protectedFiles.add(path.basename((op.result as any).stderrRef));
    }
    // 读集证据：结果还在，证据就得在，否则 evidenceStatus 只能答 unknown
    if ((op.result as any)?.readEvidence?.ref) protectedFiles.add(path.basename((op.result as any).readEvidence.ref));
  }

  // 仍在的快照的被忽略文件清单：随 pruneSnapshots 删除，不在这里回收
  for (const snapshot of store.listSnapshots(domainId)) {
    if (snapshot.ignoredManifestDigest) {
      protectedFiles.add(path.basename(ignoredManifestPath(domainPath, snapshot.id)));
      protectedFiles.add(`${snapshot.id}-ignored.manifest`);
    }
  }

  const files = fs.readdirSync(artifactsDir);
  const deleted: string[] = [];
  const retained: string[] = [];
  const now = filter?.nowMs ?? Date.now();

  for (const file of files) {
    const filePath = path.join(artifactsDir, file);
    if (!fs.lstatSync(filePath, { throwIfNoEntry: false })?.isFile()) {
      retained.push(filePath);
      continue;
    }
    if (protectedFiles.has(file)) {
      retained.push(filePath);
      continue;
    }

    // 文件名不能证明归属：只清理 journal 确认创建且仍是同一 inode 的文件。
    const owned = ownedFiles.get(path.resolve(filePath));
    if (!owned) {
      retained.push(filePath);
      continue;
    }

    if (filter?.prefix && !file.startsWith(filter.prefix)) {
      retained.push(filePath);
      continue;
    }

    const expiresAt = owned.record?.expiresAt;
    let expired = false;
    if (expiresAt !== undefined) {
      const expiresAtMs = Date.parse(expiresAt);
      if (!Number.isFinite(expiresAtMs)) {
        retained.push(filePath);
        continue;
      }
      expired = expiresAtMs <= now;
      if (!expired) {
        retained.push(filePath);
        continue;
      }
    }

    if (!expired && filter?.olderThanMs !== undefined) {
      try {
        const stat = fs.lstatSync(filePath);
        if (now - stat.mtimeMs < filter.olderThanMs) {
          retained.push(filePath);
          continue;
        }
      } catch {
        retained.push(filePath);
        continue;
      }
    }

    try {
      removeOwnedArtifact(owned.owned);
    } catch {
      retained.push(filePath);
      continue;
    }
    if (owned.record) {
      // The filesystem identity check above is the deletion proof.  A
      // manifest update failure is surfaced instead of silently claiming a
      // durable deletion state that was not persisted.
      store.markArtifactDeleted(domainId, owned.owned, expired ? 'retention_expired' : 'pruned');
    }
    deleted.push(filePath);
  }

  return { deleted, retained };
}
