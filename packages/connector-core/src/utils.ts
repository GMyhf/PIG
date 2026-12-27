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

export function extractAllowedHostsFromSpec(spec: any): string[] {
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
  const baseUrl = spec?.baseUrl ?? spec?.endpoint ?? spec?.network?.baseUrl;
  if (typeof baseUrl === 'string' && baseUrl) addHost(baseUrl);
  for (const key of ['allowedHosts', 'networkAllowlist', 'allowedDomains']) {
    const v = spec?.[key];
    if (Array.isArray(v)) for (const item of v) addHost(typeof item === 'string' ? item : item?.host);
  }
  const netPerms = spec?.permissions?.network;
  if (Array.isArray(netPerms)) for (const item of netPerms) addHost(typeof item === 'string' ? item : item?.host);
  return Array.from(hosts).sort();
}

/**
 * Permissions digest is computed ONLY over permission-bearing fields (canonical JSON + SHA-256),
 * including object-style permissions, baseUrl and allowed domain whitelist so domain changes force re-approval.
 */
export function computePermissionsDigest(spec: ConnectorContractSpec | Record<string, any>): string {
  const s = (spec ?? {}) as any;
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
  const allowedHosts = extractAllowedHostsFromSpec({ ...s, baseUrl: undefined, endpoint: undefined });
  return sha256Hex(canonicalJsonStringify({ permissions, ...(objectPermissions ? { objectPermissions } : {}), operations, baseUrl, allowedHosts }));
}

/** Lightweight JSON Schema (draft subset) + Zod schema runtime validator. */
export function validateJsonSchema(
  schema: any,
  value: unknown,
  opts?: { maxErrors?: number },
): { ok: boolean; errors: string[] } {
  if (schema === undefined || schema === null) return { ok: true, errors: [] };
  if (typeof schema === 'boolean') {
    return schema ? { ok: true, errors: [] } : { ok: false, errors: ['schema 为 false，拒绝任何值'] };
  }
  if (typeof schema.safeParse === 'function') {
    const r = schema.safeParse(value);
    return r.success
      ? { ok: true, errors: [] }
      : { ok: false, errors: (r.error?.issues ?? []).map((i: any) => `${(i.path ?? []).join('.')}: ${i.message}`) };
  }
  const maxErrors = opts?.maxErrors ?? 20;
  const errors: string[] = [];
  const push = (msg: string) => {
    if (errors.length < maxErrors) errors.push(msg);
  };

  const checkType = (t: string, v: unknown): boolean => {
    switch (t) {
      case 'object':
        return typeof v === 'object' && v !== null && !Array.isArray(v);
      case 'array':
        return Array.isArray(v);
      case 'string':
        return typeof v === 'string';
      case 'number':
        return typeof v === 'number' && Number.isFinite(v);
      case 'integer':
        return typeof v === 'number' && Number.isInteger(v);
      case 'boolean':
        return typeof v === 'boolean';
      case 'null':
        return v === null;
      default:
        return true;
    }
  };

  const walk = (sch: any, v: unknown, path: string, depth: number): void => {
    if (errors.length >= maxErrors || depth > 32 || sch === undefined || sch === null || typeof sch === 'boolean') {
      if (sch === false) push(`${path || '$'}: 不被 schema 允许`);
      return;
    }
    if (Array.isArray(sch.enum) && !sch.enum.some((e: unknown) => canonicalJsonStringify(e) === canonicalJsonStringify(v))) {
      push(`${path || '$'}: 值不在 enum 允许范围内`);
    }
    if ('const' in sch && canonicalJsonStringify(sch.const) !== canonicalJsonStringify(v)) {
      push(`${path || '$'}: 值不等于 const 约束`);
    }
    if (sch.type) {
      const types: string[] = Array.isArray(sch.type) ? sch.type : [String(sch.type)];
      if (!types.some((t) => checkType(t, v))) {
        push(`${path || '$'}: 类型应为 ${types.join('|')}，实际 ${Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v}`);
        return;
      }
    }
    if (Array.isArray(sch.anyOf) && sch.anyOf.length > 0) {
      const anyOk = sch.anyOf.some((sub: any) => validateJsonSchema(sub, v, { maxErrors: 1 }).ok);
      if (!anyOk) push(`${path || '$'}: 不满足 anyOf 任一分支`);
    }
    if (Array.isArray(sch.oneOf) && sch.oneOf.length > 0) {
      const okCount = sch.oneOf.filter((sub: any) => validateJsonSchema(sub, v, { maxErrors: 1 }).ok).length;
      if (okCount !== 1) push(`${path || '$'}: 不满足 oneOf 唯一分支约束`);
    }
    if (Array.isArray(sch.allOf)) {
      for (const sub of sch.allOf) walk(sub, v, path, depth + 1);
    }
    if (sch.not && typeof sch.not === 'object' && validateJsonSchema(sch.not, v, { maxErrors: 1 }).ok) {
      push(`${path || '$'}: 命中 not 禁止约束`);
    }

    if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
      const obj = v as Record<string, unknown>;
      if (Array.isArray(sch.required)) {
        for (const req of sch.required) {
          if (typeof req === 'string' && !(req in obj)) push(`${path ? path + '.' : ''}${req}: 缺少必填字段`);
        }
      }
      if (sch.properties && typeof sch.properties === 'object') {
        for (const [k, subSch] of Object.entries(sch.properties)) {
          if (k in obj) walk(subSch, obj[k], path ? `${path}.${k}` : k, depth + 1);
        }
        if (sch.additionalProperties === false) {
          const allowed = new Set(Object.keys(sch.properties));
          for (const k of Object.keys(obj)) {
            if (!allowed.has(k)) push(`${path ? path + '.' : ''}${k}: additionalProperties=false 不允许额外字段`);
          }
        } else if (sch.additionalProperties && typeof sch.additionalProperties === 'object') {
          const allowed = new Set(Object.keys(sch.properties));
          for (const k of Object.keys(obj)) {
            if (!allowed.has(k)) walk(sch.additionalProperties, obj[k], path ? `${path}.${k}` : k, depth + 1);
          }
        }
      } else if (sch.additionalProperties === false) {
        if (Object.keys(obj).length > 0) push(`${path || '$'}: additionalProperties=false 不允许任何字段`);
      }
    }

    if (Array.isArray(v)) {
      if (typeof sch.minItems === 'number' && v.length < sch.minItems) push(`${path || '$'}: 数组长度小于 minItems=${sch.minItems}`);
      if (typeof sch.maxItems === 'number' && v.length > sch.maxItems) push(`${path || '$'}: 数组长度大于 maxItems=${sch.maxItems}`);
      if (sch.items && !Array.isArray(sch.items)) {
        for (let i = 0; i < v.length; i++) walk(sch.items, v[i], `${path}[${i}]`, depth + 1);
      } else if (Array.isArray(sch.items)) {
        for (let i = 0; i < Math.min(v.length, sch.items.length); i++) walk(sch.items[i], v[i], `${path}[${i}]`, depth + 1);
      }
    }

    if (typeof v === 'number' && Number.isFinite(v)) {
      if (typeof sch.minimum === 'number' && v < sch.minimum) push(`${path || '$'}: 小于 minimum=${sch.minimum}`);
      if (typeof sch.maximum === 'number' && v > sch.maximum) push(`${path || '$'}: 大于 maximum=${sch.maximum}`);
      if (typeof sch.exclusiveMinimum === 'number' && v <= sch.exclusiveMinimum) push(`${path || '$'}: 不大于 exclusiveMinimum`);
      if (typeof sch.exclusiveMaximum === 'number' && v >= sch.exclusiveMaximum) push(`${path || '$'}: 不小于 exclusiveMaximum`);
    }
    if (typeof v === 'string') {
      if (typeof sch.minLength === 'number' && v.length < sch.minLength) push(`${path || '$'}: 字符串长度小于 minLength=${sch.minLength}`);
      if (typeof sch.maxLength === 'number' && v.length > sch.maxLength) push(`${path || '$'}: 字符串长度大于 maxLength=${sch.maxLength}`);
      if (typeof sch.pattern === 'string') {
        try {
          if (!new RegExp(sch.pattern).test(v)) push(`${path || '$'}: 不匹配 pattern`);
        } catch {
          // invalid schema regex: ignore rather than crash
        }
      }
    }
  };

  walk(schema, value, '', 0);
  return { ok: errors.length === 0, errors };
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
