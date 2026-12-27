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
  const addList = (list: unknown, categoryPrefix?: string) => {
    if (Array.isArray(list)) {
      for (const item of list) {
        if (typeof item === 'string' && item) {
          set.add(item);
        } else if (item && typeof item === 'object' && !Array.isArray(item)) {
          const o = item as Record<string, unknown>;
          const label = (typeof o.host === 'string' && o.host) || (typeof o.namespace === 'string' && o.namespace) || (typeof o.name === 'string' && o.name) || canonicalJsonStringify(o);
          set.add(categoryPrefix ? `${categoryPrefix}:${label}` : String(label));
        }
      }
    }
  };
  const collectPermissionsField = (p: unknown) => {
    if (Array.isArray(p)) {
      addList(p);
    } else if (p && typeof p === 'object') {
      for (const [category, val] of Object.entries(p as Record<string, unknown>)) {
        if (Array.isArray(val)) addList(val, category);
        else if (typeof val === 'string' && val) set.add(`${category}:${val}`);
        else if (typeof val === 'boolean') set.add(`${category}:${val}`);
      }
    }
  };
  collectPermissionsField(spec?.permissions);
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

function normalizeBaseUrl(v: unknown): string | null {
  if (typeof v !== 'string' || !v.trim()) return null;
  const trimmed = v.trim();
  try {
    const u = new URL(trimmed);
    const pathPart = u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, '');
    return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${pathPart}${u.search || ''}`;
  } catch {
    return trimmed.replace(/\/+$/, '');
  }
}

function extractAllowedHostsForDigest(spec: any): string[] {
  const hosts = new Set<string>();
  const addHost = (h: unknown) => {
    if (typeof h !== 'string' || !h.trim()) return;
    const raw = h.trim().toLowerCase();
    try {
      const u = new URL(raw.includes('://') ? raw : `https://${raw}`);
      if (u.hostname) hosts.add(u.hostname);
    } catch {
      hosts.add(raw.split(':')[0].split('/')[0]);
    }
  };
  for (const key of ['allowedHosts', 'networkAllowlist', 'allowedDomains']) {
    const v = spec?.[key];
    if (Array.isArray(v)) for (const item of v) addHost(typeof item === 'string' ? item : item?.host);
  }
  const netPerms = spec?.permissions?.network;
  if (Array.isArray(netPerms)) for (const item of netPerms) addHost(typeof item === 'string' ? item : item?.host);
  return Array.from(hosts).sort();
}

export function computePermissionsDigest(spec: any): string {
  const s = spec ?? {};
  const permissions = collectSpecPermissions(s);
  const objectPermissions =
    s.permissions && typeof s.permissions === 'object' && !Array.isArray(s.permissions) ? s.permissions : undefined;
  const operations = (Array.isArray(s.operations) ? s.operations : [])
    .map((op: any) => ({
      opId: String(op?.opId ?? ''),
      riskClass: String(op?.riskClass ?? ''),
      requiredPermissions: Array.isArray(op?.requiredPermissions)
        ? [...op.requiredPermissions].map(String).sort()
        : [],
    }))
    .sort((a: { opId: string }, b: { opId: string }) => a.opId.localeCompare(b.opId));
  const baseUrl = normalizeBaseUrl(s.baseUrl ?? s.endpoint ?? s.network?.baseUrl);
  const allowedHosts = extractAllowedHostsForDigest(s);
  return sha256Hex(canonicalJsonStringify({ permissions, ...(objectPermissions ? { objectPermissions } : {}), operations, baseUrl, allowedHosts }));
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
