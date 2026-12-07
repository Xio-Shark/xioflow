import type { DatabaseSync } from 'node:sqlite';
import type { ArtifactRecord, SnapshotRef } from '../types.js';

export function recordArtifact(db: DatabaseSync, record: ArtifactRecord): void {
  db.prepare(`
    INSERT INTO artifacts (
      artifact_id, domain_id, owner_operation_id, creating_instruction_id, path,
      sha256, size_bytes, created_at, expires_at, sensitivity, encryption_state,
      deletion_state, dev, ino, birthtime_ns, deleted_at, deletion_reason
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    record.id,
    record.domainId,
    record.ownerOperationId ?? null,
    record.creatingInstructionId ?? null,
    record.path,
    record.sha256 ?? null,
    record.sizeBytes ?? null,
    record.createdAt,
    record.expiresAt ?? null,
    record.sensitivity,
    record.encryptionState,
    record.deletionState,
    record.dev,
    record.ino,
    record.birthtimeNs,
    record.deletedAt ?? null,
    record.deletionReason ?? null,
  );
}

export function finalizeArtifact(
  db: DatabaseSync,
  domainId: string,
  identity: Pick<ArtifactRecord, 'path' | 'dev' | 'ino' | 'birthtimeNs'>,
  facts: { sha256: string; sizeBytes: number },
): void {
  db.prepare(`
    UPDATE artifacts
    SET sha256 = ?, size_bytes = ?
    WHERE domain_id = ? AND dev = ? AND ino = ? AND birthtime_ns = ?
  `).run(facts.sha256, facts.sizeBytes, domainId, identity.dev, identity.ino, identity.birthtimeNs);
}

export function markArtifactDeleted(
  db: DatabaseSync,
  domainId: string,
  identity: Pick<ArtifactRecord, 'path' | 'dev' | 'ino' | 'birthtimeNs'>,
  reason: string,
): void {
  db.prepare(`
    UPDATE artifacts
    SET deletion_state = 'deleted', deleted_at = ?, deletion_reason = ?
    WHERE domain_id = ? AND dev = ? AND ino = ? AND birthtime_ns = ?
  `).run(new Date().toISOString(), reason, domainId, identity.dev, identity.ino, identity.birthtimeNs);
}

export function markArtifactUnknown(
  db: DatabaseSync,
  domainId: string,
  identity: Pick<ArtifactRecord, 'path' | 'dev' | 'ino' | 'birthtimeNs'>,
  reason: string,
): void {
  db.prepare(`
    UPDATE artifacts
    SET deletion_state = 'unknown', deletion_reason = ?
    WHERE domain_id = ? AND dev = ? AND ino = ? AND birthtime_ns = ?
  `).run(reason, domainId, identity.dev, identity.ino, identity.birthtimeNs);
}

function mapArtifactRow(row: any): ArtifactRecord {
  return {
    id: row.artifact_id,
    domainId: row.domain_id,
    ownerOperationId: row.owner_operation_id || undefined,
    creatingInstructionId: row.creating_instruction_id || undefined,
    path: row.path,
    sha256: row.sha256 || undefined,
    sizeBytes: row.size_bytes === null || row.size_bytes === undefined ? undefined : Number(row.size_bytes),
    createdAt: row.created_at,
    expiresAt: row.expires_at || undefined,
    sensitivity: row.sensitivity,
    encryptionState: row.encryption_state,
    deletionState: row.deletion_state,
    dev: row.dev,
    ino: row.ino,
    birthtimeNs: row.birthtime_ns,
    deletedAt: row.deleted_at || undefined,
    deletionReason: row.deletion_reason || undefined,
  };
}

export function getArtifact(db: DatabaseSync, idOrPath: string, domainId?: string): ArtifactRecord | null {
  const row = domainId === undefined
    ? db.prepare('SELECT * FROM artifacts WHERE artifact_id = ? OR path = ? ORDER BY created_at DESC LIMIT 1').get(idOrPath, idOrPath)
    : db.prepare('SELECT * FROM artifacts WHERE domain_id = ? AND (artifact_id = ? OR path = ?) ORDER BY created_at DESC LIMIT 1').get(domainId, idOrPath, idOrPath);
  return row ? mapArtifactRow(row) : null;
}

export function listArtifacts(
  db: DatabaseSync,
  domainId: string,
  states?: readonly ArtifactRecord['deletionState'][],
): ArtifactRecord[] {
  const rows = states && states.length > 0
    ? db.prepare(`SELECT * FROM artifacts WHERE domain_id = ? AND deletion_state IN (${states.map(() => '?').join(',')}) ORDER BY created_at, artifact_id`).all(domainId, ...states)
    : db.prepare('SELECT * FROM artifacts WHERE domain_id = ? ORDER BY created_at, artifact_id').all(domainId);
  return (rows as any[]).map((row) => mapArtifactRow(row));
}

export function recordSnapshot(db: DatabaseSync, snapshot: SnapshotRef): void {
  const stmt = db.prepare(`
    INSERT OR REPLACE INTO snapshots (
      id, domain_id, op_id, driver, roots, coverage, tree_fingerprint, commit_hash, journal_seq, created_at, tree_size_bytes,
      ignored_manifest_digest
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  stmt.run(
    snapshot.id,
    snapshot.domainId,
    snapshot.opId,
    snapshot.driver,
    JSON.stringify(snapshot.roots),
    snapshot.coverage,
    snapshot.treeFingerprint,
    snapshot.commitHash ?? null,
    snapshot.journalSeq ?? null,
    snapshot.createdAt,
    snapshot.treeSizeBytes ?? null,
    snapshot.ignoredManifestDigest ?? null
  );
}

export function getSnapshot(db: DatabaseSync, id: string): SnapshotRef | null {
  const stmt = db.prepare(`SELECT * FROM snapshots WHERE id = ?`);
  const row = stmt.get(id) as any;
  if (!row) return null;
  return mapSnapshotRow(row);
}

export function findSnapshotAtOrBefore(db: DatabaseSync, domainId: string, seq: number): SnapshotRef | null {
  const stmt = db.prepare(`
    SELECT * FROM snapshots
    WHERE domain_id = ? AND journal_seq <= ?
    ORDER BY journal_seq DESC
    LIMIT 1
  `);
  const row = stmt.get(domainId, seq) as any;
  if (!row) return null;
  return mapSnapshotRow(row);
}

export function listSnapshots(db: DatabaseSync, domainId: string): SnapshotRef[] {
  const stmt = db.prepare(`
    SELECT * FROM snapshots
    WHERE domain_id = ?
    ORDER BY created_at ASC
  `);
  const rows = stmt.all(domainId) as any[];
  return rows.map((r) => mapSnapshotRow(r));
}

export function deleteSnapshot(db: DatabaseSync, id: string): void {
  const stmt = db.prepare(`DELETE FROM snapshots WHERE id = ?`);
  stmt.run(id);
}

function mapSnapshotRow(row: any): SnapshotRef {
  return {
    id: row.id,
    domainId: row.domain_id,
    opId: row.op_id,
    driver: row.driver,
    roots: JSON.parse(row.roots),
    coverage: row.coverage,
    treeFingerprint: row.tree_fingerprint,
    commitHash: row.commit_hash || undefined,
    journalSeq: row.journal_seq !== null ? Number(row.journal_seq) : undefined,
    createdAt: row.created_at,
    treeSizeBytes: row.tree_size_bytes !== null ? Number(row.tree_size_bytes) : undefined,
    ignoredManifestDigest: row.ignored_manifest_digest || undefined,
  };
}
