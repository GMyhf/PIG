import { createHash } from 'node:crypto';
import type { ConnectorCapabilityDescriptor, ConnectorContractSpec, RiskClass } from './types.js';

export function canonicalJsonStringify(value: unknown): string {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'string') return JSON.stringify(value);
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'number') {
    if (!Number.isFinite(value)) throw new Error(`canonicalJson: non-finite number ${value}`);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => (v === undefined ? 'null' : canonicalJsonStringify(v))).join(',')}]`;
  }
  if (t === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined && typeof obj[k] !== 'function' && typeof obj[k] !== 'symbol')
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonStringify(obj[k])}`).join(',')}}`;
  }
  throw new Error(`canonicalJson: unsupported type ${t}`);
}

export function sha256Hex(input: string | Buffer | Uint8Array): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input);
  return createHash('sha256').update(buf).digest('hex');
}

export function collectSpecPermissions(spec: any): string[] {
  const set = new Set<string>();
  const addList = (list: unknown) => {
    if (Array.isArray(list)) {
      for (const item of list) if (typeof item === 'string' && item) set.add(item);
    }
  };
  addList(spec?.permissions);
  addList(spec?.requiredPermissions);
  addList(spec?.requiredPermissionsSummary);
  if (Array.isArray(spec?.operations)) {
    for (const op of spec.operations) addList(op?.requiredPermissions);
  }
  if (Array.isArray(spec?.events)) {
    for (const ev of spec.events) addList(ev?.requiredPermissions);
  }
  return Array.from(set).sort();
}

/**
 * Permissions digest is computed ONLY over permission-bearing fields (canonical JSON + SHA-256),
 * so code/description changes do not change the digest while permission/risk changes do.
 */
export function computePermissionsDigest(spec: ConnectorContractSpec): string {
  const s = spec as any;
  const permissions = collectSpecPermissions(s);
  const operations = (Array.isArray(s.operations) ? s.operations : [])
    .map((op: any) => ({
      opId: String(op?.opId ?? ''),
      riskClass: String(op?.riskClass ?? ''),
      requiredPermissions: Array.isArray(op?.requiredPermissions)
        ? [...op.requiredPermissions].map(String).sort()
        : [],
    }))
    .sort((a: { opId: string }, b: { opId: string }) => a.opId.localeCompare(b.opId));
  return sha256Hex(canonicalJsonStringify({ permissions, operations }));
}

export function sideEffectClassForRisk(riskClass: string | undefined): string {
  switch (riskClass) {
    case 'read_only':
      return 'none';
    case 'local_write':
      return 'local_write';
    case 'external_side_effect':
      return 'external';
    case 'irreversible':
      return 'irreversible';
    default:
      return 'unknown';
  }
}

export function buildCapabilityDescriptors(spec: ConnectorContractSpec): ConnectorCapabilityDescriptor[] {
  const deliveryClass = (spec as Record<string, unknown>).deliveryClass as string | undefined;
  return (spec.operations ?? []).map((op) => ({
    capabilityId: `connector.${spec.connectorId}.${op.opId}`,
    connectorId: spec.connectorId,
    opId: op.opId,
    riskClass: (op.riskClass ?? 'read_only') as RiskClass,
    sideEffectClass: sideEffectClassForRisk(op.riskClass),
    requiredPermissions: Array.isArray(op.requiredPermissions) ? op.requiredPermissions : [],
    ...(op.description ? { description: op.description } : {}),
    ...(deliveryClass ? { deliveryClass } : {}),
  }));
}
