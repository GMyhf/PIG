/**
 * RemoteCore — v1.3 §4.1 Remote Core：端点地址簿、SAS 配对、Ed25519 互信库与挑战签名认证。
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { PigException } from '@pig/contract';
import { SqliteDb, sha256Hex } from '@pig/storage';

export interface PairedPeer {
  nodeId: string;
  publicKeyPem: string;
  fingerprint: string;
  endpoints: string[];
  pairedAt: string;
  sasVerified: boolean;
}

export class RemoteCore {
  private db: SqliteDb;
  private ownsDb: boolean;
  readonly nodeId: string;
  readonly publicKeyPem: string;
  readonly privateKeyPem: string;

  constructor(opts: { nodeId: string; publicKeyPem: string; privateKeyPem: string; dataDir?: string; db?: SqliteDb }) {
    this.nodeId = opts.nodeId;
    this.publicKeyPem = opts.publicKeyPem;
    this.privateKeyPem = opts.privateKeyPem;
    if (opts.db) {
      this.db = opts.db;
      this.ownsDb = false;
      this.migrate(this.db, 8000);
    } else {
      this.db = new SqliteDb(path.join(opts.dataDir || process.cwd(), 'remote.db'));
      this.ownsDb = true;
      this.migrate(this.db, 8000);
    }
  }

  private migrate(db: SqliteDb, baseVer: number): void {
    db.migrate([{
      version: baseVer,
      name: 'remote_core_init',
      sql: `
        CREATE TABLE IF NOT EXISTS remote_peers (
          node_id TEXT PRIMARY KEY,
          public_key_pem TEXT NOT NULL,
          fingerprint TEXT NOT NULL,
          endpoints_json TEXT NOT NULL,
          paired_at TEXT NOT NULL,
          sas_verified INTEGER NOT NULL DEFAULT 1
        );
        CREATE TABLE IF NOT EXISTS pairing_sessions (
          session_id TEXT PRIMARY KEY,
          sas_code TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          verified INTEGER NOT NULL DEFAULT 0
        );
      `,
    }]);
  }

  getFingerprint(publicKeyPem = this.publicKeyPem): string {
    return sha256Hex(publicKeyPem).slice(0, 32);
  }

  startPairing(): { sessionId: string; sasCode: string; publicKeyFingerprint: string; expiresAt: string; publicKeyPem: string; nodeId: string } {
    const sessionId = `pair_${crypto.randomBytes(8).toString('hex')}`;
    const sasCode = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    const now = Date.now();
    const expiresAtMs = now + 5 * 60_000;
    this.db.raw.prepare('INSERT INTO pairing_sessions(session_id, sas_code, created_at, expires_at, verified) VALUES(?,?,?,?,0)')
      .run(sessionId, sasCode, now, expiresAtMs);
    return {
      sessionId, sasCode, publicKeyPem: this.publicKeyPem, nodeId: this.nodeId,
      publicKeyFingerprint: this.getFingerprint(),
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  confirmPairing(sessionId: string, input: { peerNodeId: string; peerPublicKeyPem: string; peerEndpoints?: string[]; sasCode: string }): { ok: boolean; peer: PairedPeer } {
    const row = this.db.raw.prepare('SELECT * FROM pairing_sessions WHERE session_id=?').get(sessionId) as Record<string, unknown> | undefined;
    if (!row) throw new PigException('PIG_NOT_FOUND', '配对会话不存在');
    if (Number(row.expires_at) < Date.now()) throw new PigException('PIG_FORBIDDEN', 'SAS 配对会话已过期');
    if (String(row.sas_code) !== String(input.sasCode)) {
      throw new PigException('PIG_FORBIDDEN', 'SAS 配对码不一致，拒绝交换公钥');
    }
    if (input.peerNodeId === this.nodeId || input.peerPublicKeyPem.trim() === this.publicKeyPem.trim()) {
      throw new PigException('PIG_INVALID_ARGUMENT', '不能把本机添加为远端受信对端');
    }
    // 验证公钥格式合法
    crypto.createPublicKey(input.peerPublicKeyPem);
    const peer = this.upsertPeer(input.peerNodeId, input.peerPublicKeyPem, input.peerEndpoints || [], true);
    this.db.raw.prepare('UPDATE pairing_sessions SET verified=1 WHERE session_id=?').run(sessionId);
    return { ok: true, peer };
  }

  addManualTrustedPeer(input: { nodeId: string; publicKeyPem: string; endpoints?: string[] }): PairedPeer {
    crypto.createPublicKey(input.publicKeyPem);
    return this.upsertPeer(input.nodeId, input.publicKeyPem, input.endpoints || [], true);
  }

  private upsertPeer(nodeId: string, publicKeyPem: string, endpoints: string[], sasVerified: boolean): PairedPeer {
    const fingerprint = this.getFingerprint(publicKeyPem);
    const pairedAt = new Date().toISOString();
    this.db.raw.prepare(`
      INSERT INTO remote_peers(node_id, public_key_pem, fingerprint, endpoints_json, paired_at, sas_verified)
      VALUES(?,?,?,?,?,?)
      ON CONFLICT(node_id) DO UPDATE SET public_key_pem=excluded.public_key_pem, fingerprint=excluded.fingerprint, endpoints_json=excluded.endpoints_json, sas_verified=excluded.sas_verified
    `).run(nodeId, publicKeyPem, fingerprint, JSON.stringify(endpoints), pairedAt, sasVerified ? 1 : 0);
    return { nodeId, publicKeyPem, fingerprint, endpoints, pairedAt, sasVerified };
  }

  getPeers(): PairedPeer[] {
    const rows = this.db.raw.prepare('SELECT * FROM remote_peers ORDER BY paired_at DESC').all() as Array<Record<string, unknown>>;
    return rows.map(r => ({
      nodeId: String(r.node_id), publicKeyPem: String(r.public_key_pem), fingerprint: String(r.fingerprint),
      endpoints: JSON.parse(String(r.endpoints_json)), pairedAt: String(r.paired_at), sasVerified: Boolean(r.sas_verified),
    }));
  }

  getTrustedPublicKey(nodeId: string): string | null {
    const r = this.db.raw.prepare('SELECT public_key_pem FROM remote_peers WHERE node_id=? AND sas_verified=1').get(nodeId) as { public_key_pem: string } | undefined;
    return r ? r.public_key_pem : null;
  }

  resolveEndpoint(nodeId: string): string | null {
    const r = this.db.raw.prepare('SELECT endpoints_json FROM remote_peers WHERE node_id=?').get(nodeId) as { endpoints_json: string } | undefined;
    if (!r) return null;
    const list = JSON.parse(r.endpoints_json) as string[];
    return list[0] || null;
  }

  removePeer(nodeId: string): boolean {
    const r = this.db.raw.prepare('DELETE FROM remote_peers WHERE node_id=?').run(nodeId);
    return Number(r.changes) > 0;
  }

  signHandshakeProof(privateKeyPem: string, nodeId: string, nonce: string, timestamp = new Date().toISOString()): { nodeId: string; timestamp: string; nonce: string; signatureHex: string } {
    const payload = Buffer.from(JSON.stringify({ nodeId, timestamp, nonce }), 'utf8');
    const sig = crypto.sign(null, payload, privateKeyPem);
    return { nodeId, timestamp, nonce, signatureHex: sig.toString('hex') };
  }

  verifyHandshakeProof(input: { nodeId: string; timestamp: string; nonce: string; signatureHex: string }): { ok: boolean; reason?: string } {
    const pub = this.getTrustedPublicKey(input.nodeId);
    if (!pub) return { ok: false, reason: 'peer_not_in_trust_store' };
    const ts = Date.parse(input.timestamp);
    if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > 120_000) return { ok: false, reason: 'timestamp_out_of_window_or_replay' };
    const payload = Buffer.from(JSON.stringify({ nodeId: input.nodeId, timestamp: input.timestamp, nonce: input.nonce }), 'utf8');
    try {
      const ok = crypto.verify(null, payload, pub, Buffer.from(input.signatureHex, 'hex'));
      return ok ? { ok: true } : { ok: false, reason: 'signature_invalid' };
    } catch {
      return { ok: false, reason: 'signature_invalid' };
    }
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }
}
