import {
  checkCapabilityAdmission,
  DEFAULT_CAPABILITY_LIMITS,
  normalizeScope,
  validateScopeNarrowing,
  type CapabilityAdmissionResult,
} from '../capability/index.js';
import type { ExecutionDomain } from '../domain.js';
import type { SqliteStore } from '../store/sqlite.js';
import {
  CapabilityViolationError,
  type Capability,
  type CapabilityIssueRequest,
  type CapabilityLimits,
  type CapabilityScopeInput,
} from '../types.js';

type CapabilityDomain = Pick<ExecutionDomain, 'domainId' | 'getEpoch'>;

function normalizeCapabilityLimits(limits: Partial<CapabilityLimits> | undefined): CapabilityLimits {
  const merged = { ...DEFAULT_CAPABILITY_LIMITS, ...(limits ?? {}) };
  for (const key of ['cpuMs', 'memoryBytes', 'outputBytes', 'concurrentOps', 'processes'] as const) {
    const value = merged[key];
    if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`Capability limit '${key}' must be a non-negative safe integer`);
  }
  return merged;
}

function narrowCapabilityLimits(parent: CapabilityLimits, requested: Partial<CapabilityLimits> | undefined): CapabilityLimits {
  const child = normalizeCapabilityLimits({ ...parent, ...(requested ?? {}) });
  for (const key of ['cpuMs', 'memoryBytes', 'outputBytes', 'concurrentOps', 'processes'] as const) {
    if (child[key] > parent[key]) {
      throw new CapabilityViolationError('attenuation_widened', `Cannot widen capability limit '${key}' from ${parent[key]} to ${child[key]}`);
    }
  }
  return child;
}

export function issueCapability(
  domain: CapabilityDomain,
  store: SqliteStore,
  scopeOrRequest: CapabilityScopeInput | CapabilityIssueRequest,
  actor?: string,
  ttlMs?: number,
): Capability {
  const isV1Request = typeof scopeOrRequest === 'object'
    && 'issuer' in scopeOrRequest
    && 'policyVersion' in scopeOrRequest
    && 'reason' in scopeOrRequest
    && 'limits' in scopeOrRequest;
  const request = isV1Request ? scopeOrRequest as CapabilityIssueRequest : undefined;
  const now = new Date();
  const issuer = request?.issuer ?? actor;
  if (!issuer) throw new TypeError('Capability issuer is required');
  const requestedTtl = request?.ttlMs ?? ttlMs;
  const expiresAt = request?.expiresAt
    ?? new Date(now.getTime() + (requestedTtl ?? 60_000)).toISOString();
  const expiryMs = new Date(expiresAt).getTime();
  if (!Number.isFinite(expiryMs) || expiryMs <= now.getTime()) throw new TypeError('Capability expiration must be a future ISO timestamp');
  const idPrefix = request ? 'cap:' : 'cap-';
  const id = `${idPrefix}${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
  const sourceScope: CapabilityScopeInput = request ? request.scope : scopeOrRequest as CapabilityScopeInput;
  const normalizedScope = normalizeScope(sourceScope);
  const limits = normalizeCapabilityLimits(request?.limits);
  const cap: Capability = {
    id,
    domainId: domain.domainId,
    scope: normalizedScope,
    issuedBy: issuer,
    issuer,
    policyVersion: request?.policyVersion ?? 'legacy/0',
    reason: request?.reason ?? 'legacy-capability',
    limits,
    expiresAt,
    epoch: domain.getEpoch(),
    createdAt: now.toISOString(),
  };

  store.recordCapability(cap);
  store.recordJournalEvent({
    domainId: domain.domainId,
    type: 'CAPABILITY_ISSUED',
    payload: {
      capabilityId: id,
      actor: issuer,
      issuer,
      policyVersion: cap.policyVersion,
      reason: cap.reason,
      scope: normalizedScope,
      limits,
      expiresAt,
      epoch: cap.epoch,
    },
    timestamp: cap.createdAt,
  });

  return cap;
}

export function attenuate(
  domain: CapabilityDomain,
  store: SqliteStore,
  capId: string,
  narrowerScope: CapabilityScopeInput,
  actor: string,
  ttlOrOptions?: number | {
    ttlMs?: number;
    policyVersion?: string;
    reason?: string;
    limits?: Partial<CapabilityLimits>;
  },
): Capability {
  const parent = store.getCapability(capId);
  if (!parent) throw new CapabilityViolationError('revoked', `Parent capability '${capId}' not found`);
  if (parent.epoch !== domain.getEpoch()) {
    throw new CapabilityViolationError('epoch_mismatch', `Parent capability '${capId}' epoch ${parent.epoch} does not match current epoch ${domain.getEpoch()}`);
  }
  if (parent.revokedAt) throw new CapabilityViolationError('revoked', `Parent capability '${capId}' is revoked`);
  const now = Date.now();
  const parentExpiry = new Date(parent.expiresAt).getTime();
  if (parentExpiry <= now) throw new CapabilityViolationError('expired', `Parent capability '${capId}' has expired`);

  let curAncestorId = parent.parentId;
  while (curAncestorId) {
    const anc = store.getCapability(curAncestorId);
    if (!anc || anc.revokedAt) throw new CapabilityViolationError('revoked', `Parent capability ancestor '${curAncestorId}' was revoked or not found`);
    if (anc.epoch !== domain.getEpoch()) throw new CapabilityViolationError('epoch_mismatch', `Parent capability ancestor '${curAncestorId}' epoch mismatch`);
    if (new Date(anc.expiresAt).getTime() <= now) throw new CapabilityViolationError('expired', `Parent capability ancestor '${curAncestorId}' has expired`);
    curAncestorId = anc.parentId;
  }

  const childScope = validateScopeNarrowing(parent.scope, narrowerScope);
  const config = typeof ttlOrOptions === 'number' ? { ttlMs: ttlOrOptions } : (ttlOrOptions ?? {});
  if (config.policyVersion !== undefined && config.policyVersion !== parent.policyVersion) {
    throw new CapabilityViolationError('policy_mismatch', `Child policy version '${config.policyVersion}' cannot differ from parent '${parent.policyVersion}'`);
  }
  const childLimits = narrowCapabilityLimits(parent.limits, config.limits);
  const requestedExpiry = config.ttlMs === undefined ? parentExpiry : now + config.ttlMs;
  const childExpiresAt = new Date(Math.min(requestedExpiry, parentExpiry)).toISOString();
  const idPrefix = parent.id.startsWith('cap:') ? 'cap:' : 'cap-';
  const id = `${idPrefix}${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
  const childCap: Capability = {
    id,
    domainId: domain.domainId,
    parentId: parent.id,
    scope: childScope,
    issuedBy: actor,
    issuer: actor,
    policyVersion: parent.policyVersion,
    reason: config.reason ?? 'attenuation',
    limits: childLimits,
    expiresAt: childExpiresAt,
    epoch: domain.getEpoch(),
    createdAt: new Date().toISOString(),
  };

  store.recordCapability(childCap);
  store.recordJournalEvent({
    domainId: domain.domainId,
    type: 'CAPABILITY_ATTENUATED',
    payload: {
      capabilityId: id,
      parentId: parent.id,
      actor,
      issuer: actor,
      policyVersion: childCap.policyVersion,
      reason: childCap.reason,
      scope: childScope,
      limits: childLimits,
      expiresAt: childExpiresAt,
      epoch: childCap.epoch,
    },
    timestamp: childCap.createdAt,
  });

  return childCap;
}

export function revokeCapability(store: SqliteStore, domainId: string, capId: string, actor: string): void {
  const cap = store.getCapability(capId);
  if (!cap) return;
  const now = new Date().toISOString();
  store.revokeCapability(capId, domainId, now);
  store.recordJournalEvent({
    domainId,
    type: 'CAPABILITY_REVOKED',
    payload: {
      capabilityId: capId,
      actor,
      revokedAt: now,
    },
    timestamp: now,
  });
}

export function admitCapability(
  domain: CapabilityDomain,
  store: SqliteStore,
  options: Parameters<ExecutionDomain['checkCapabilityAdmission']>[0],
): CapabilityAdmissionResult {
  const active = store.getAllOperations(domain.domainId)
    .filter((operation) => operation.capabilityId === options.capabilityId && operation.id !== options.opId && operation.status !== 'done');
  return checkCapabilityAdmission({
    domainId: domain.domainId,
    currentEpoch: domain.getEpoch(),
    store,
    capabilityId: options.capabilityId,
    requiredResources: options.requiredResources,
    mutationRoots: options.mutationRoots,
    opcode: options.opcode,
    workspace: options.workspace,
    secretRefs: options.secretRefs,
    requestedLimits: options.requestedLimits,
    currentConcurrentOps: active.length,
    currentProcesses: active.filter((operation) => operation.kind === 'process' || operation.kind === 'service').length,
    policyVersion: options.policyVersion,
    runId: options.runId,
    opId: options.opId,
  });
}
