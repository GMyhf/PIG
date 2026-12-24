import fs from 'node:fs';
import path from 'node:path';
import { canonicalJsonStringify, sha256Hex } from '@pig/storage';

export interface NormalizeParamsOptions {
  resolvePaths?: boolean;
}

const PATH_KEY_RE = /(path|filepath|dir|directory|folder|filename|file)$/i;
const URL_KEY_RE = /(url|uri|origin|endpoint)$/i;

function normalizeUrlString(value: string): string {
  try {
    const u = new URL(value);
    u.protocol = u.protocol.toLowerCase();
    u.hostname = u.hostname.toLowerCase();
    if ((u.protocol === 'https:' && u.port === '443') || (u.protocol === 'http:' && u.port === '80')) {
      u.port = '';
    }
    u.username = '';
    u.password = '';
    return u.toString();
  } catch {
    return value.normalize('NFC');
  }
}

function normalizePathString(value: string, resolvePaths: boolean): string {
  if (!value) return value;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value)) {
    return normalizeUrlString(value);
  }
  let out: string;
  if (resolvePaths) {
    try {
      out = fs.realpathSync(value);
    } catch {
      out = path.resolve(value);
    }
  } else {
    out = value;
  }
  out = out.normalize('NFC').replace(/\\/g, '/');
  if (process.platform === 'win32') {
    out = out.toLowerCase();
  }
  return out;
}

export function normalizeParamsInternal(params: unknown, opts?: NormalizeParamsOptions, keyHint?: string): unknown {
  const resolvePaths = opts?.resolvePaths ?? false;
  if (params === null || params === undefined) return params ?? null;
  if (typeof params === 'string') {
    const nfc = params.normalize('NFC');
    if (/^https?:\/\//i.test(nfc)) return normalizeUrlString(nfc);
    if (resolvePaths && keyHint && PATH_KEY_RE.test(keyHint)) return normalizePathString(nfc, true);
    if (keyHint && URL_KEY_RE.test(keyHint) && nfc.includes('://')) return normalizeUrlString(nfc);
    return nfc;
  }
  if (typeof params === 'number') {
    if (!Number.isFinite(params)) return String(params);
    return Object.is(params, -0) ? 0 : params;
  }
  if (typeof params === 'boolean') return params;
  if (params instanceof Date) return params.toISOString();
  if (ArrayBuffer.isView(params)) {
    return Buffer.from(params.buffer, params.byteOffset, params.byteLength).toString('base64');
  }
  if (Array.isArray(params)) {
    return params.map((item) => normalizeParamsInternal(item, opts, keyHint));
  }
  if (typeof params === 'object') {
    const src = params as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(src).sort()) {
      const v = src[k];
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      const nk = k.normalize('NFC');
      out[nk] = normalizeParamsInternal(v, opts, k);
    }
    return out;
  }
  return String(params);
}

export function normalizeParams(params: unknown, opts?: NormalizeParamsOptions): unknown {
  return normalizeParamsInternal(params, opts);
}

export function canonicalParamsHash(params: unknown, opts?: NormalizeParamsOptions): string {
  return sha256Hex(canonicalJsonStringify(normalizeParams(params, opts)));
}

const KNOWN_NUMERIC_KEYS = new Set([
  'riskScore',
  'confidenceMilli',
  'blastRadiusCount',
  'sensitivityLevel',
  'nowEpochMs',
  'maxRows',
  'rows',
]);

export function buildCedarContext(input?: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!input) return out;
  for (const [k, v] of Object.entries(input)) {
    if (v === undefined || v === null) continue;
    if (typeof v === 'number') {
      if (Number.isFinite(v)) out[k] = Math.round(v);
      continue;
    }
    if (typeof v === 'boolean' || typeof v === 'string') {
      out[k] = v;
      continue;
    }
    if (Array.isArray(v)) {
      if (v.every((x) => typeof x === 'string' || typeof x === 'boolean' || typeof x === 'number')) {
        out[k] = v.map((x) => (typeof x === 'number' ? Math.round(x) : x));
      }
      continue;
    }
    if (KNOWN_NUMERIC_KEYS.has(k)) {
      // Non-numeric supplied for a numeric field: preserve it so Cedar fails closed on type mismatch.
      out[k] = String(v);
    }
  }
  return out;
}
