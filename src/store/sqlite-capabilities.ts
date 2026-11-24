import type { DatabaseSync } from 'node:sqlite';
import type { Capability } from '../types.js';

export function recordCapability(db: DatabaseSync, capability: Capability): void {
  const stmt = db.prepare(`
    INSERT OR REPLACE INTO capabilities (
      id, domain_id, parent_id, issued_by, scope, policy_version, reason, limits,
      epoch, expires_at, created_at, revoked_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  stmt.run(
    capability.id,
    capability.domainId,
    capability.parentId ?? null,
    capability.issuedBy,
    JSON.stringify(capability.scope),
    capability.policyVersion,
    capability.reason,
    JSON.stringify(capability.limits),
    capability.epoch,
    capability.expiresAt,
    capability.createdAt,
    capability.revokedAt ?? null
  );
}

export function getCapability(db: DatabaseSync, id: string): Capability | null {
  const stmt = db.prepare(`SELECT * FROM capabilities WHERE id = ?`);
  const row = stmt.get(id) as any;
  if (!row) return null;
  return mapCapabilityRow(row);
}

export function listCapabilities(db: DatabaseSync, domainId: string): Capability[] {
  const stmt = db.prepare(`
    SELECT * FROM capabilities
    WHERE domain_id = ?
    ORDER BY created_at ASC
  `);
  const rows = stmt.all(domainId) as any[];
  return rows.map((r) => mapCapabilityRow(r));
}

export function revokeCapability(db: DatabaseSync, id: string, domainId: string, revokedAt: string): void {
  const stmt = db.prepare(`
    UPDATE capabilities
    SET revoked_at = ?
    WHERE id = ? AND domain_id = ?
  `);
  stmt.run(revokedAt, id, domainId);
}

function mapCapabilityRow(row: any): Capability {
  const legacyLimits = {
    cpuMs: 315_360_000_000,
    memoryBytes: 1_099_511_627_776,
    outputBytes: 107_374_182_400,
    concurrentOps: 4096,
    processes: 65_536,
  };
  const rawScope = JSON.parse(row.scope);
  const paths = Array.isArray(rawScope.paths) ? rawScope.paths : (Array.isArray(rawScope.write) ? rawScope.write : []);
  const scope = {
    write: Array.isArray(rawScope.write) ? rawScope.write : paths,
    exclusive: Array.isArray(rawScope.exclusive) ? rawScope.exclusive : [],
    opcodes: Array.isArray(rawScope.opcodes) ? rawScope.opcodes : [],
    workspaces: Array.isArray(rawScope.workspaces) ? rawScope.workspaces : [],
    paths,
    secrets: Array.isArray(rawScope.secrets) ? rawScope.secrets : [],
  };
  return {
    id: row.id,
    domainId: row.domain_id,
    parentId: row.parent_id || undefined,
    issuedBy: row.issued_by,
    issuer: row.issued_by,
    policyVersion: row.policy_version || 'legacy/0',
    reason: row.reason || 'legacy-capability',
    limits: row.limits ? { ...legacyLimits, ...JSON.parse(row.limits) } : legacyLimits,
    scope,
    epoch: Number(row.epoch),
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    revokedAt: row.revoked_at || undefined,
  };
}
