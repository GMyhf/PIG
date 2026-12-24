import { createHash } from 'node:crypto';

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
  return createHash('sha256').update(input).digest('hex');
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

export function computePermissionsDigest(spec: any): string {
  const permissions = collectSpecPermissions(spec);
  const operations = (Array.isArray(spec?.operations) ? spec.operations : [])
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

const VALID_KINDS = new Set(['api', 'browser', 'cli', 'os', 'file', 'notification', 'device']);
const VALID_RISKS = new Set(['read_only', 'local_write', 'external_side_effect', 'irreversible']);

export function validateConnectorSpecLocal(spec: any, expectedConnectorId?: string): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    return { ok: false, errors: ['spec 必须是对象'] };
  }
  if (spec.contractVersion !== undefined && spec.contractVersion !== '1.0') {
    errors.push("contractVersion 必须为 '1.0'");
  }
  if (typeof spec.connectorId !== 'string' || spec.connectorId.length === 0) {
    errors.push('spec.connectorId 缺失');
  } else if (expectedConnectorId && spec.connectorId !== expectedConnectorId) {
    errors.push(`spec.connectorId (${spec.connectorId}) 与 connectorId (${expectedConnectorId}) 不一致`);
  }
  if (spec.kind !== undefined && !VALID_KINDS.has(spec.kind)) {
    errors.push(`非法 kind: ${String(spec.kind)}`);
  }
  if (spec.sandboxTier !== undefined && !['W', 'P', 'N'].includes(spec.sandboxTier)) {
    errors.push(`非法 sandboxTier: ${String(spec.sandboxTier)}`);
  }
  if (spec.operations !== undefined) {
    if (!Array.isArray(spec.operations)) {
      errors.push('spec.operations 必须为数组');
    } else {
      for (const op of spec.operations) {
        if (!op || typeof op.opId !== 'string') errors.push('operation 缺少 opId');
        if (op?.riskClass !== undefined && !VALID_RISKS.has(op.riskClass)) {
          errors.push(`非法 operation riskClass: ${String(op.riskClass)}`);
        }
      }
    }
  }
  return { ok: errors.length === 0, errors };
}
