import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { SqliteDb } from '@pig/storage';

export const DEFAULT_MOBILE_SCOPES: string[] = [
  'chat',
  'voice',
  'memory:read',
  'memory:write',
  'approvals:read',
  'approvals:decide',
  'scenarios:run',
  'plugins:read',
  'plugins:manage',
  'cores:read',
  'media:camera',
  'media:mic',
];

export const MOBILE_PAIRING_TTL_MS = 5 * 60 * 1000;
export const MAX_PAIRING_ATTEMPTS = 5;
const LAST_SEEN_THROTTLE_MS = 60 * 1000;

export interface MobilePairingStartResult {
  pairingId: string;
  sasCode: string;
  expiresAt: string;
  ttlMs: number;
}

export interface MobilePairingConfirmInput {
  pairingId?: string;
  sasCode?: string;
  deviceName?: string;
  platform?: string;
  scopes?: string[];
}

export interface MobilePairingConfirmResult {
  ok: true;
  deviceToken: string;
  deviceId: string;
  scopes: string[];
}

export type MobileVerifyResult =
  | { ok: true; deviceId: string; name: string; platform?: string; scopes: string[] }
  | { ok: false; reason: string };

export interface MobileDeviceInfo {
  deviceId: string;
  name: string;
  platform?: string;
  scopes: string[];
  createdAt: string;
  lastSeen: string | null;
  revoked: boolean;
}

export function hashDeviceToken(token: string): string {
  return crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
}

function makeAuthError(code: string, message: string): Error {
  const err = new Error(message);
  (err as Error & { code: string }).code = code;
  return err;
}

function cleanStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const s = item.trim();
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

function parseScopesJson(raw: unknown): string[] {
  try {
    return cleanStringList(JSON.parse(String(raw || '[]')));
  } catch {
    return [];
  }
}

/**
 * Mobile device token & granular scope service backed by runtime SqliteDb.
 * Stores only SHA-256 hashes of device tokens; plaintext token is returned once on pairing confirm.
 */
export class MobileAuthService {
  static hashToken(token: string): string {
    return hashDeviceToken(token);
  }

  readonly nodeId: string;
  readonly dataDir: string;
  private readonly db: any;
  private readonly ownsDb: boolean;
  private readonly rawDb: any;

  constructor(opts: { db?: any; nodeId: string; dataDir: string }) {
    this.nodeId = opts.nodeId;
    this.dataDir = opts.dataDir || process.cwd();
    if (opts.db) {
      this.db = opts.db;
      this.ownsDb = false;
    } else {
      fs.mkdirSync(this.dataDir, { recursive: true });
      this.db = new SqliteDb(path.join(this.dataDir, 'mobile-auth.db'));
      this.ownsDb = true;
    }
    this.rawDb = this.db.raw ?? this.db;
    this.migrate();
  }

  private migrate(): void {
    this.db.migrate([
      {
        version: 12000,
        name: 'mobile_auth_tables',
        sql: `
          CREATE TABLE IF NOT EXISTS mobile_pairings (
            pairing_id TEXT PRIMARY KEY,
            sas_code TEXT NOT NULL,
            scopes_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            expires_at TEXT NOT NULL,
            used INTEGER NOT NULL DEFAULT 0,
            attempts INTEGER NOT NULL DEFAULT 0,
            client_token_hint TEXT,
            label TEXT
          );
          CREATE INDEX IF NOT EXISTS idx_mobile_pairings_sas ON mobile_pairings(sas_code, used, attempts);
          CREATE TABLE IF NOT EXISTS mobile_devices (
            device_id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            platform TEXT,
            scopes_json TEXT NOT NULL,
            token_hash TEXT NOT NULL,
            created_at TEXT NOT NULL,
            last_seen TEXT,
            revoked INTEGER NOT NULL DEFAULT 0
          );
          CREATE INDEX IF NOT EXISTS idx_mobile_devices_token_hash ON mobile_devices(token_hash);
        `,
      },
    ]);
  }

  private tx<T>(fn: () => T): T {
    if (typeof this.db.tx === 'function') return this.db.tx(fn);
    return fn();
  }

  private isExpired(row: any, nowMs = Date.now()): boolean {
    const exp = Date.parse(String(row.expires_at || ''));
    return !Number.isFinite(exp) || exp <= nowMs;
  }

  private recordFailure(row: any): void {
    const nextAttempts = Number(row.attempts || 0) + 1;
    this.rawDb.prepare('UPDATE mobile_pairings SET attempts = ? WHERE pairing_id = ?').run(nextAttempts, row.pairing_id);
    row.attempts = nextAttempts;
  }

  startPairing(opts?: { scopes?: string[]; ttlMs?: number; label?: string }): MobilePairingStartResult {
    const nowMs = Date.now();
    // Clean expired pairing rows (all expires_at values are ISO-8601 UTC strings of fixed width)
    this.rawDb.prepare('DELETE FROM mobile_pairings WHERE expires_at <= ?').run(new Date(nowMs).toISOString());

    // Generate non-repeating 6-digit SAS among currently active pairings
    const activeSasRows = this.rawDb
      .prepare('SELECT sas_code FROM mobile_pairings WHERE used = 0 AND attempts < ?')
      .all(MAX_PAIRING_ATTEMPTS) as Array<{ sas_code: string }>;
    const usedCodes = new Set(activeSasRows.map((r) => String(r.sas_code)));
    let sasCode = '';
    for (let i = 0; i < 200; i++) {
      const candidate = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
      if (!usedCodes.has(candidate)) {
        sasCode = candidate;
        break;
      }
    }
    if (!sasCode) {
      throw makeAuthError('PIG_PRECONDITION_FAILED', '当前活跃配对码已耗尽，请稍后再试');
    }

    const ttlMs =
      typeof opts?.ttlMs === 'number' && Number.isFinite(opts.ttlMs)
        ? Math.max(0, opts.ttlMs)
        : MOBILE_PAIRING_TTL_MS;
    const scopes = opts?.scopes ? cleanStringList(opts.scopes) : [...DEFAULT_MOBILE_SCOPES];
    const pairingId = `mp_${crypto.randomBytes(12).toString('hex')}`;
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlMs).toISOString();

    this.rawDb
      .prepare(
        `INSERT INTO mobile_pairings(pairing_id, sas_code, scopes_json, created_at, expires_at, used, attempts, client_token_hint, label)
         VALUES(?,?,?,?,?,0,0,NULL,?)`,
      )
      .run(pairingId, sasCode, JSON.stringify(scopes), createdAt, expiresAt, opts?.label ? String(opts.label).slice(0, 120) : null);

    return { pairingId, sasCode, expiresAt, ttlMs };
  }

  confirmPairing(input: MobilePairingConfirmInput = {}): MobilePairingConfirmResult {
    const nowMs = Date.now();
    const sasInput = typeof input.sasCode === 'string' ? input.sasCode.trim().replace(/\s+/g, '') : '';
    let row: any = null;

    if (input.pairingId) {
      row = this.rawDb.prepare('SELECT * FROM mobile_pairings WHERE pairing_id = ?').get(String(input.pairingId)) as any;
      if (!row || row.used || Number(row.attempts) >= MAX_PAIRING_ATTEMPTS || this.isExpired(row, nowMs)) {
        throw makeAuthError('PIG_PRECONDITION_FAILED', '配对会话不存在、已使用、已作废或已过期');
      }
      if (!sasInput) {
        // pairingId alone is a high-entropy random bearer handle; allow direct confirm when sasCode omitted
      } else if (row.sas_code !== sasInput) {
        this.recordFailure(row);
        throw makeAuthError('PIG_FORBIDDEN', `SAS 配对码错误（已尝试 ${row.attempts}/${MAX_PAIRING_ATTEMPTS} 次）`);
      }
    } else if (sasInput) {
      const candidates = this.rawDb
        .prepare('SELECT * FROM mobile_pairings WHERE sas_code = ? AND used = 0 AND attempts < ? ORDER BY created_at DESC, rowid DESC')
        .all(sasInput, MAX_PAIRING_ATTEMPTS) as any[];
      row = candidates.find((r) => !this.isExpired(r, nowMs)) || null;
      if (!row) {
        // Brute-force protection: wrong SAS against an outstanding active pairing increments its attempts
        const activeRows = this.rawDb
          .prepare('SELECT * FROM mobile_pairings WHERE used = 0 AND attempts < ? ORDER BY created_at DESC, rowid DESC')
          .all(MAX_PAIRING_ATTEMPTS) as any[];
        const active = activeRows.find((r) => !this.isExpired(r, nowMs));
        if (active) {
          this.recordFailure(active);
          throw makeAuthError('PIG_FORBIDDEN', `SAS 配对码错误（已尝试 ${active.attempts}/${MAX_PAIRING_ATTEMPTS} 次）`);
        }
        throw makeAuthError('PIG_PRECONDITION_FAILED', '未找到有效且未过期的配对会话，请先发起配对');
      }
    } else {
      throw makeAuthError('PIG_PRECONDITION_FAILED', '请提供 pairingId 或 6 位 sasCode');
    }

    const allowedScopes = parseScopesJson(row.scopes_json);
    const grantedScopes = input.scopes !== undefined
      ? cleanStringList(input.scopes).filter((s) => allowedScopes.includes(s))
      : allowedScopes;

    const deviceToken = `devtok_${crypto.randomBytes(32).toString('hex')}`;
    const tokenHash = hashDeviceToken(deviceToken);
    const deviceId = `dev_${crypto.randomBytes(8).toString('hex')}`;
    const nowIso = new Date(nowMs).toISOString();
    const name = (input.deviceName && String(input.deviceName).trim()) || row.label || '移动设备';
    const platform = input.platform ? String(input.platform).slice(0, 80) : 'web';
    const hint = `${deviceToken.slice(0, 12)}…`;

    this.tx(() => {
      this.rawDb
        .prepare('UPDATE mobile_pairings SET used = 1, client_token_hint = ? WHERE pairing_id = ?')
        .run(hint, row.pairing_id);
      this.rawDb
        .prepare(
          `INSERT INTO mobile_devices(device_id, name, platform, scopes_json, token_hash, created_at, last_seen, revoked)
           VALUES(?,?,?,?,?,?,?,0)`,
        )
        .run(deviceId, String(name).slice(0, 120), platform, JSON.stringify(grantedScopes), tokenHash, nowIso, nowIso);
    });

    return { ok: true, deviceToken, deviceId, scopes: grantedScopes };
  }

  verifyToken(token: string | undefined | null): MobileVerifyResult {
    if (typeof token !== 'string') return { ok: false, reason: 'missing_token' };
    const t = token.trim();
    if (!t.startsWith('devtok_')) return { ok: false, reason: 'invalid_token_prefix' };
    const tokenHash = hashDeviceToken(t);
    const row = this.rawDb.prepare('SELECT * FROM mobile_devices WHERE token_hash = ?').get(tokenHash) as any;
    if (!row) return { ok: false, reason: 'unknown_token' };
    if (Number(row.revoked)) return { ok: false, reason: 'device_revoked' };

    const nowMs = Date.now();
    const prevMs = row.last_seen ? Date.parse(String(row.last_seen)) : 0;
    if (!prevMs || !Number.isFinite(prevMs) || nowMs - prevMs > LAST_SEEN_THROTTLE_MS) {
      this.rawDb
        .prepare('UPDATE mobile_devices SET last_seen = ? WHERE device_id = ?')
        .run(new Date(nowMs).toISOString(), row.device_id);
    }

    return {
      ok: true,
      deviceId: String(row.device_id),
      name: String(row.name || '移动设备'),
      ...(row.platform ? { platform: String(row.platform) } : {}),
      scopes: parseScopesJson(row.scopes_json),
    };
  }

  hasScope(auth: { scopes?: string[] } | null | undefined, requiredScope: string): boolean {
    if (!auth || !Array.isArray(auth.scopes)) return false;
    return auth.scopes.includes('admin') || auth.scopes.includes(requiredScope);
  }

  listDevices(): MobileDeviceInfo[] {
    // Never select token_hash here: list API must not leak hashes.
    const rows = this.rawDb
      .prepare('SELECT device_id, name, platform, scopes_json, created_at, last_seen, revoked FROM mobile_devices ORDER BY created_at DESC, rowid DESC')
      .all() as any[];
    return rows.map((r) => ({
      deviceId: String(r.device_id),
      name: String(r.name || '移动设备'),
      ...(r.platform !== null && r.platform !== undefined ? { platform: String(r.platform) } : {}),
      scopes: parseScopesJson(r.scopes_json),
      createdAt: String(r.created_at || ''),
      lastSeen: r.last_seen ? String(r.last_seen) : null,
      revoked: Boolean(Number(r.revoked)),
    }));
  }

  revokeDevice(deviceId: string): boolean {
    const res = this.rawDb.prepare('UPDATE mobile_devices SET revoked = 1 WHERE device_id = ?').run(String(deviceId));
    return Number(res?.changes ?? 0) > 0;
  }

  updateScopes(deviceId: string, scopes: string[]): boolean {
    const exists = this.rawDb.prepare('SELECT device_id FROM mobile_devices WHERE device_id = ?').get(String(deviceId));
    if (!exists) return false;
    const clean = cleanStringList(scopes);
    this.rawDb.prepare('UPDATE mobile_devices SET scopes_json = ? WHERE device_id = ?').run(JSON.stringify(clean), String(deviceId));
    return true;
  }

  close(): void {
    if (this.ownsDb && typeof this.db.close === 'function') this.db.close();
  }
}

export default MobileAuthService;
