import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteDb } from '@pig/storage';
import { MobileAuthService, DEFAULT_MOBILE_SCOPES, hashDeviceToken } from '../packages/runtime/src/mobile-auth.js';

let dir: string;
let db: SqliteDb;
let svc: MobileAuthService;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-mobile-auth-'));
  db = new SqliteDb(path.join(dir, 'runtime.db'));
  svc = new MobileAuthService({ db, nodeId: 'node-test-1', dataDir: dir });
});

afterEach(() => {
  try { db.close(); } catch { /* ignore */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

function expectCode(fn: () => unknown, code: string): void {
  try {
    fn();
    throw new Error(`expected error with code ${code}, but nothing thrown`);
  } catch (err: any) {
    expect(err?.code).toBe(code);
  }
}

describe('MobileAuthService (P4 mobile token & granular scope service)', () => {
  it('runs full start -> confirm -> verifyToken flow with SHA-256-only token storage and non-repeating SAS', () => {
    const p1 = svc.startPairing();
    const p2 = svc.startPairing();
    expect(p1.pairingId.startsWith('mp_')).toBe(true);
    expect(p1.sasCode).toMatch(/^\d{6}$/);
    expect(p2.sasCode).not.toBe(p1.sasCode);
    expect(p1.ttlMs).toBe(5 * 60 * 1000);
    expect(Date.parse(p1.expiresAt)).toBeGreaterThan(Date.now());

    const confirmed = svc.confirmPairing({ pairingId: p1.pairingId, sasCode: p1.sasCode, deviceName: '华为手机', platform: 'HarmonyOS' });
    expect(confirmed.ok).toBe(true);
    expect(confirmed.deviceToken.startsWith('devtok_')).toBe(true);
    expect(confirmed.scopes).toEqual(DEFAULT_MOBILE_SCOPES);

    const verified = svc.verifyToken(confirmed.deviceToken);
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.deviceId).toBe(confirmed.deviceId);
      expect(verified.name).toBe('华为手机');
      expect(verified.platform).toBe('HarmonyOS');
      expect(verified.scopes).toContain('chat');
    }

    // Raw DB must never hold plaintext token
    const rows = db.raw.prepare('SELECT * FROM mobile_devices').all() as any[];
    expect(JSON.stringify(rows)).not.toContain(confirmed.deviceToken);
    expect(rows[0].token_hash).toBe(hashDeviceToken(confirmed.deviceToken));
    expect(MobileAuthService.hashToken(confirmed.deviceToken)).toBe(rows[0].token_hash);

    expect(svc.verifyToken('bad-token')).toEqual({ ok: false, reason: expect.any(String) });
    expect(svc.verifyToken(null).ok).toBe(false);
    expect(svc.hasScope(verified.ok ? verified : null, 'chat')).toBe(true);
    expect(svc.hasScope({ scopes: ['admin'] }, 'anything')).toBe(true);
    expect(svc.hasScope(null, 'chat')).toBe(false);
  });

  it('supports SAS-only confirm and truncates requested scopes to allowed pairing scopes', () => {
    const p = svc.startPairing({ scopes: ['chat', 'memory:read'] });
    const c = svc.confirmPairing({
      sasCode: `  ${p.sasCode} `,
      scopes: ['chat', 'memory:read', 'plugins:manage'],
      deviceName: '华为平板',
    });
    expect(c.scopes).toEqual(['chat', 'memory:read']);
    expect(svc.hasScope({ scopes: c.scopes }, 'plugins:manage')).toBe(false);
  });

  it('increments attempts on wrong SAS, locks at 5 failures, and rejects afterwards', () => {
    const p = svc.startPairing();
    for (let i = 1; i <= 5; i++) {
      expectCode(() => svc.confirmPairing({ pairingId: p.pairingId, sasCode: p.sasCode === '000000' ? '111111' : '000000' }), 'PIG_FORBIDDEN');
    }
    // Locked: even correct SAS cannot redeem now
    expectCode(() => svc.confirmPairing({ pairingId: p.pairingId, sasCode: p.sasCode }), 'PIG_PRECONDITION_FAILED');
    // Anti-DoS (P0-10): SAS-only wrong guesses that match NO pairing must not lock an unrelated active pairing.
    const p2 = svc.startPairing();
    const wrong = p2.sasCode === '999999' ? '888888' : '999999';
    for (let i = 0; i < 5; i++) {
      expectCode(() => svc.confirmPairing({ sasCode: wrong }), 'PIG_FORBIDDEN');
    }
    const rowP2 = db.raw.prepare('SELECT attempts FROM mobile_pairings WHERE pairing_id = ?').get(p2.pairingId) as any;
    expect(Number(rowP2.attempts)).toBe(0);
    expect(svc.confirmPairing({ pairingId: p2.pairingId, sasCode: p2.sasCode }).ok).toBe(true);
  });

  it('rejects pairingId-only confirm without SAS and isolates failure counts to the addressed pairingId', () => {
    const p1 = svc.startPairing();
    const p2 = svc.startPairing();
    expectCode(() => svc.confirmPairing({ pairingId: p1.pairingId }), 'PIG_FORBIDDEN');
    for (let i = 0; i < 3; i++) {
      const wrong = p2.sasCode === '000000' ? '111111' : '000000';
      expectCode(() => svc.confirmPairing({ pairingId: p2.pairingId, sasCode: wrong }), 'PIG_FORBIDDEN');
    }
    const rows = db.raw.prepare('SELECT pairing_id, attempts FROM mobile_pairings').all() as any[];
    const byId = new Map(rows.map((r) => [r.pairing_id, Number(r.attempts)]));
    expect(byId.get(p1.pairingId)).toBe(0);
    expect(byId.get(p2.pairingId)).toBe(3);
  });

  it('prevents replay of an already-used pairing token', () => {
    const p = svc.startPairing();
    const first = svc.confirmPairing({ sasCode: p.sasCode, deviceName: '首台设备' });
    expect(first.deviceToken).toBeTruthy();
    expectCode(() => svc.confirmPairing({ pairingId: p.pairingId, sasCode: p.sasCode }), 'PIG_PRECONDITION_FAILED');
    // SAS-only lookup no longer finds a used pairing -> 403 (PIG_FORBIDDEN) without touching any active session
    expectCode(() => svc.confirmPairing({ sasCode: p.sasCode }), 'PIG_FORBIDDEN');
  });

  it('rejects expired pairings with PIG_PRECONDITION_FAILED and cleans expired rows on new startPairing', () => {
    const p = svc.startPairing({ ttlMs: -1000 });
    expectCode(() => svc.confirmPairing({ pairingId: p.pairingId, sasCode: p.sasCode }), 'PIG_PRECONDITION_FAILED');
    svc.startPairing();
    const stale = db.raw.prepare('SELECT * FROM mobile_pairings WHERE pairing_id = ?').get(p.pairingId);
    expect(stale).toBeUndefined();
    expectCode(() => svc.confirmPairing({ pairingId: 'mp_nonexistent', sasCode: '123456' }), 'PIG_PRECONDITION_FAILED');
  });

  it('applies updateScopes and revokeDevice immediately to verifyToken, and listDevices never leaks tokenHash', () => {
    const p = svc.startPairing();
    const c = svc.confirmPairing({ sasCode: p.sasCode, deviceName: '荣耀手机' });

    expect(svc.updateScopes(c.deviceId, ['chat', 'approvals:read'])).toBe(true);
    const afterScope = svc.verifyToken(c.deviceToken);
    expect(afterScope.ok && afterScope.scopes).toEqual(['chat', 'approvals:read']);
    expect(svc.updateScopes('dev_missing', ['chat'])).toBe(false);

    const listed = svc.listDevices();
    expect(listed).toHaveLength(1);
    expect(listed[0].deviceId).toBe(c.deviceId);
    expect(listed[0].revoked).toBe(false);
    expect(listed[0].scopes).toEqual(['chat', 'approvals:read']);
    expect('tokenHash' in listed[0]).toBe(false);
    expect('token' in listed[0]).toBe(false);
    expect(JSON.stringify(listed)).not.toContain(hashDeviceToken(c.deviceToken));

    expect(svc.revokeDevice(c.deviceId)).toBe(true);
    expect(svc.revokeDevice(c.deviceId)).toBe(true); // still exists -> changes=1 in SQLite UPDATE or check
    expect(svc.revokeDevice('dev_nonexistent')).toBe(false);
    expect(svc.verifyToken(c.deviceToken)).toEqual({ ok: false, reason: 'device_revoked' });
    expect(svc.listDevices()[0].revoked).toBe(true);
  });
});
