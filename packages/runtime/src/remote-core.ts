/**
 * RemoteCore — v1.3 §4.1 Remote Core：端点地址簿、SAS 配对（Ed25519 私钥持有证明）、Ed25519 互信库与防重放挑战签名认证。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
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

export interface PairingHello {
  sessionId: string;
  nodeId: string;
  pubKeyPem: string;
  challenge: string;
  ts: string;
  signature: string;
  endpoints?: string[];
  sasCode?: string;
}

export interface PairingAck {
  /** Initiator session id echoed for lookup; responder session id in responderSessionId. */
  sessionId: string;
  responderSessionId?: string;
  nodeId: string;
  pubKeyPem: string;
  challenge: string;
  ackForChallenge: string;
  sasCode: string;
  ts: string;
  signature: string;
  ackSignature: string;
  endpoints?: string[];
}

export interface TailscalePeerInfo {
  nodeKey: string;
  hostName: string;
  online: boolean;
  ips: string[];
  dnsName?: string;
  os?: string;
}

export interface TailscaleDetectResult {
  installed: boolean;
  running: boolean;
  selfIps: string[];
  selfHostName?: string;
  peers: TailscalePeerInfo[];
  guidance: string;
  version?: string;
}

const PAIR_WINDOW_MS = 5 * 60_000;
const HANDSHAKE_WINDOW_MS = 120_000;
const MAX_PAIR_ATTEMPTS = 5;

function sha256HexClean(input: string | Buffer): string {
  return String(sha256Hex(input)).replace(/^sha256:/, '').toLowerCase();
}

/** Canonical 6-digit Short Authentication String derived identically by both peers. */
export function deriveSasCode(pubKeyA: string, pubKeyB: string): string {
  if (!pubKeyA || !pubKeyB) throw new PigException('PIG_INVALID_ARGUMENT', 'deriveSasCode requires both public keys');
  const pair = [String(pubKeyA).trim(), String(pubKeyB).trim()].sort();
  const digest = crypto.createHash('sha256').update(pair.join('\n'), 'utf8').digest();
  const num = digest.readUIntBE(0, 6) % 1_000_000;
  return String(num).padStart(6, '0');
}

function normalizePem(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new PigException('PIG_INVALID_ARGUMENT', `${label} is required`);
  try {
    crypto.createPublicKey(value);
  } catch {
    throw new PigException('PIG_INVALID_ARGUMENT', `${label} is not a valid public key PEM`);
  }
  return value.trim();
}

function ed25519SignHex(privateKeyPem: string, payload: unknown): string {
  return crypto.sign(null, Buffer.from(JSON.stringify(payload), 'utf8'), crypto.createPrivateKey(privateKeyPem)).toString('hex');
}

function ed25519VerifyHex(publicKeyPem: string, payload: unknown, signatureHex: string): boolean {
  try {
    if (typeof signatureHex !== 'string' || !/^[0-9a-f]+$/i.test(signatureHex)) return false;
    return crypto.verify(null, Buffer.from(JSON.stringify(payload), 'utf8'), crypto.createPublicKey(publicKeyPem), Buffer.from(signatureHex, 'hex'));
  } catch {
    return false;
  }
}

function helloSignPayload(h: { nodeId: string; pubKeyPem: string; challenge: string; ts: string }): Record<string, unknown> {
  return { purpose: 'pig-pair-hello', nodeId: h.nodeId, pubKeyPem: h.pubKeyPem, challenge: h.challenge, ts: h.ts };
}

function ackSignPayload(a: { nodeId: string; pubKeyPem: string; challenge: string; ackForChallenge: string; sasCode: string; ts: string }): Record<string, unknown> {
  return {
    purpose: 'pig-pair-ack',
    nodeId: a.nodeId,
    pubKeyPem: a.pubKeyPem,
    challenge: a.challenge,
    ackForChallenge: a.ackForChallenge,
    sasCode: a.sasCode,
    ts: a.ts,
  };
}

/** Real Tailscale CLI probe: tailscale version + tailscale status --json (never fabricates IPs). */
export function detectTailscale(): TailscaleDetectResult {
  const installGuidance = [
    'Tailscale 未安装。官方下载地址：https://tailscale.com/download （版本包仓库：https://pkgs.tailscale.com/stable/）。',
    '安装后执行 `tailscale up` 完成登录授权（Windows 也可从开始菜单登录），再重新检测。',
  ].join(' ');

  const candidates = [
    'tailscale',
    ...(process.platform === 'win32'
      ? ['C:\\Program Files\\Tailscale\\tailscale.exe', 'C:\\Program Files (x86)\\Tailscale\\tailscale.exe']
      : ['/usr/bin/tailscale', '/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale']),
  ];

  let cliPath: string | null = null;
  let version = '';
  for (const bin of candidates) {
    if (path.isAbsolute(bin) && !fs.existsSync(bin)) continue;
    try {
      const r = spawnSync(bin, ['version'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
      if (!r.error && r.status === 0) {
        cliPath = bin;
        version = String(r.stdout || '').split('\n')[0].trim();
        break;
      }
    } catch {
      // try next candidate
    }
  }

  if (!cliPath) {
    return { installed: false, running: false, selfIps: [], peers: [], guidance: installGuidance };
  }

  try {
    const st = spawnSync(cliPath, ['status', '--json'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    if (!st.error && st.status === 0 && st.stdout) {
      const j = JSON.parse(st.stdout) as Record<string, any>;
      const self = (j.Self ?? {}) as Record<string, any>;
      const selfIps = Array.isArray(self.TailscaleIPs) ? self.TailscaleIPs.map(String) : [];
      const peers: TailscalePeerInfo[] = [];
      const rawPeers = (j.Peer ?? {}) as Record<string, Record<string, any>>;
      for (const [nodeKey, p] of Object.entries(rawPeers)) {
        if (!p || typeof p !== 'object') continue;
        peers.push({
          nodeKey: String(nodeKey),
          hostName: String(p.HostName ?? p.DNSName ?? ''),
          online: Boolean(p.Online),
          ips: Array.isArray(p.TailscaleIPs) ? p.TailscaleIPs.map(String) : [],
          ...(p.DNSName ? { dnsName: String(p.DNSName) } : {}),
          ...(p.OS ? { os: String(p.OS) } : {}),
        });
      }
      const backendState = typeof j.BackendState === 'string' ? j.BackendState : '';
      const running = backendState ? backendState === 'Running' : Boolean(self.Online);
      const guidance = running
        ? `Tailscale 正在运行（Self=${self.HostName ?? ''}），可将 ${selfIps.join(', ') || 'Tailscale IP'} 作为跨设备 Remote Endpoint 地址。`
        : `Tailscale 已安装但未处于 Running 状态（BackendState=${backendState || 'unknown'}）。请执行 \`tailscale up\` 登录后重试。`;
      return {
        installed: true,
        running,
        selfIps,
        ...(self.HostName ? { selfHostName: String(self.HostName) } : {}),
        peers,
        guidance,
        ...(version ? { version } : {}),
      };
    }
    const errText = String(st.stderr || st.error?.message || '').trim().slice(0, 200);
    return {
      installed: true,
      running: false,
      selfIps: [],
      peers: [],
      guidance: `Tailscale 已安装但 \`tailscale status --json\` 未成功（${errText || 'status_nonzero'}）。请确认 tailscaled 服务运行并执行 \`tailscale up\`。`,
      ...(version ? { version } : {}),
    };
  } catch (err) {
    return {
      installed: true,
      running: false,
      selfIps: [],
      peers: [],
      guidance: `Tailscale 状态解析失败：${(err as Error)?.message || String(err)}。请手动执行 \`tailscale status\` 检查。`,
      ...(version ? { version } : {}),
    };
  }
}

export class RemoteCore {
  static readonly deriveSasCode = deriveSasCode;
  readonly deliveryClass = 'official_core' as const;

  private db: SqliteDb;
  private ownsDb: boolean;
  readonly nodeId: string;
  readonly publicKeyPem: string;
  readonly privateKeyPem: string;
  private readonly strictReplay: boolean;
  private readonly onPeersChanged?: (peers: PairedPeer[]) => void;
  /** 端点可达性探测缓存（endpoint -> { ok, checkedAt }），供 resolveEndpoint 优选可达地址。 */
  private readonly endpointHealth = new Map<string, { ok: boolean; checkedAt: number }>();

  constructor(opts: {
    nodeId: string;
    publicKeyPem: string;
    privateKeyPem: string;
    dataDir?: string;
    db?: SqliteDb;
    strictReplay?: boolean;
    onPeersChanged?: (peers: PairedPeer[]) => void;
  }) {
    this.nodeId = opts.nodeId;
    this.publicKeyPem = opts.publicKeyPem;
    this.privateKeyPem = opts.privateKeyPem;
    this.strictReplay = opts.strictReplay !== false;
    this.onPeersChanged = opts.onPeersChanged;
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
    db.migrate([
      {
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
      },
      {
        version: baseVer + 1,
        name: 'remote_core_pairing_proof_and_nonces',
        sql: `
          ALTER TABLE pairing_sessions ADD COLUMN used INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE pairing_sessions ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE pairing_sessions ADD COLUMN locked INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE pairing_sessions ADD COLUMN challenge TEXT;
          ALTER TABLE pairing_sessions ADD COLUMN remote_challenge TEXT;
          ALTER TABLE pairing_sessions ADD COLUMN peer_node_id TEXT;
          ALTER TABLE pairing_sessions ADD COLUMN peer_pub_key TEXT;
          CREATE INDEX IF NOT EXISTS idx_pairing_sessions_challenge ON pairing_sessions(challenge);
          CREATE TABLE IF NOT EXISTS used_nonces (
            nonce TEXT NOT NULL,
            node_id TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL,
            PRIMARY KEY (nonce, node_id)
          );
          CREATE INDEX IF NOT EXISTS idx_used_nonces_expires ON used_nonces(expires_at);
        `,
      },
      {
        version: baseVer + 2,
        name: 'remote_core_pending_sas_and_endpoint_hints',
        sql: `
          ALTER TABLE pairing_sessions ADD COLUMN peer_endpoints TEXT;
          ALTER TABLE pairing_sessions ADD COLUMN peer_session_id TEXT;
          CREATE INDEX IF NOT EXISTS idx_pairing_sessions_peer_session ON pairing_sessions(peer_session_id);
          CREATE TABLE IF NOT EXISTS remote_endpoint_hints (
            node_id TEXT NOT NULL,
            endpoint TEXT NOT NULL,
            source TEXT NOT NULL DEFAULT 'manual',
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (node_id, endpoint)
          );
        `,
      },
    ]);
  }

  private notifyPeersChanged(): void {
    if (!this.onPeersChanged) return;
    try { this.onPeersChanged(this.getPeers()); } catch { /* listener errors never break DB writes */ }
  }

  getFingerprint(publicKeyPem = this.publicKeyPem): string {
    return sha256Hex(publicKeyPem).slice(0, 32);
  }

  deriveSasCode(peerPublicKeyPem: string): string {
    return deriveSasCode(this.publicKeyPem, peerPublicKeyPem);
  }

  private createSessionRecord(sasCode = ''): { sessionId: string; challenge: string; now: number; expiresAtMs: number } {
    const sessionId = `pair_${crypto.randomBytes(8).toString('hex')}`;
    const challenge = crypto.randomBytes(16).toString('hex');
    const now = Date.now();
    const expiresAtMs = now + PAIR_WINDOW_MS;
    this.db.raw
      .prepare('INSERT INTO pairing_sessions(session_id, sas_code, created_at, expires_at, verified, used, attempts, locked, challenge) VALUES(?,?,?,?,0,0,0,0,?)')
      .run(sessionId, sasCode, now, expiresAtMs, challenge);
    return { sessionId, challenge, now, expiresAtMs };
  }

  /**
   * Begin an authenticated pairing session without leaking a precomputed answer.
   * The SAS code only becomes known once the peer public key is supplied via deriveSasCode.
   */
  beginPairing(): {
    sessionId: string;
    challenge: string;
    expiresAt: string;
    nodeId: string;
    publicKeyPem: string;
    publicKeyFingerprint: string;
  } {
    const rec = this.createSessionRecord('');
    return {
      sessionId: rec.sessionId,
      challenge: rec.challenge,
      expiresAt: new Date(rec.expiresAtMs).toISOString(),
      nodeId: this.nodeId,
      publicKeyPem: this.publicKeyPem,
      publicKeyFingerprint: this.getFingerprint(),
    };
  }

  /** Legacy random-code pairing session (kept for backward compatibility). */
  startPairing(): { sessionId: string; sasCode: string; publicKeyFingerprint: string; expiresAt: string; publicKeyPem: string; nodeId: string } {
    const sasCode = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    const rec = this.createSessionRecord(sasCode);
    return {
      sessionId: rec.sessionId, sasCode, publicKeyPem: this.publicKeyPem, nodeId: this.nodeId,
      publicKeyFingerprint: this.getFingerprint(),
      expiresAt: new Date(rec.expiresAtMs).toISOString(),
    };
  }

  /**
   * @deprecated Legacy out-of-band code entry without peer proof-of-possession.
   * Prefer createPairingHello -> acceptPairingHello -> completePairing.
   */
  confirmPairing(sessionId: string, input: { peerNodeId: string; peerPublicKeyPem: string; peerEndpoints?: string[]; sasCode: string }): { ok: boolean; peer: PairedPeer } {
    const row = this.db.raw.prepare('SELECT * FROM pairing_sessions WHERE session_id=?').get(sessionId) as Record<string, unknown> | undefined;
    if (!row) throw new PigException('PIG_NOT_FOUND', '配对会话不存在');
    if (Number(row.locked) === 1) throw new PigException('PIG_FORBIDDEN', 'SAS 配对会话已因多次失败锁定');
    if (Number(row.expires_at) < Date.now()) throw new PigException('PIG_FORBIDDEN', 'SAS 配对会话已过期');
    if (String(row.sas_code) !== String(input.sasCode)) {
      const attempts = Number(row.attempts ?? 0) + 1;
      const lock = attempts >= MAX_PAIR_ATTEMPTS ? 1 : 0;
      this.db.raw.prepare('UPDATE pairing_sessions SET attempts=?, locked=? WHERE session_id=?').run(attempts, lock, sessionId);
      throw new PigException('PIG_FORBIDDEN', 'SAS 配对码不一致，拒绝交换公钥');
    }
    if (input.peerNodeId === this.nodeId || input.peerPublicKeyPem.trim() === this.publicKeyPem.trim()) {
      throw new PigException('PIG_INVALID_ARGUMENT', '不能把本机添加为远端受信对端');
    }
    crypto.createPublicKey(input.peerPublicKeyPem);
    const peer = this.upsertPeer(input.peerNodeId, input.peerPublicKeyPem, input.peerEndpoints || [], true);
    this.db.raw.prepare('UPDATE pairing_sessions SET verified=1, used=1 WHERE session_id=?').run(sessionId);
    return { ok: true, peer };
  }

  /** Initiator step 1: build signed pairing hello (fresh random 16-byte challenge). */
  createPairingHello(opts?: { sessionId?: string; endpoints?: string[]; peerPublicKeyPem?: string } | string): PairingHello {
    const o = typeof opts === 'string' ? { sessionId: opts } : (opts ?? {});
    let sessionId = o.sessionId;
    let challenge: string;
    if (sessionId) {
      const row = this.db.raw.prepare('SELECT * FROM pairing_sessions WHERE session_id=?').get(sessionId) as Record<string, unknown> | undefined;
      if (!row) throw new PigException('PIG_NOT_FOUND', 'Pairing session not found');
      if (Number(row.expires_at) < Date.now() || Number(row.used) === 1 || Number(row.locked) === 1) {
        throw new PigException('PIG_FORBIDDEN', 'Pairing session is expired, used or locked');
      }
      challenge = String(row.challenge ?? crypto.randomBytes(16).toString('hex'));
      this.db.raw.prepare('UPDATE pairing_sessions SET challenge=? WHERE session_id=?').run(challenge, sessionId);
    } else {
      const rec = this.createSessionRecord('');
      sessionId = rec.sessionId;
      challenge = rec.challenge;
    }
    const ts = new Date().toISOString();
    const fields = { nodeId: this.nodeId, pubKeyPem: this.publicKeyPem, challenge, ts };
    const signature = ed25519SignHex(this.privateKeyPem, helloSignPayload(fields));
    return {
      sessionId,
      ...fields,
      signature,
      ...(o.endpoints ? { endpoints: [...o.endpoints] } : {}),
      ...(o.peerPublicKeyPem ? { sasCode: deriveSasCode(this.publicKeyPem, o.peerPublicKeyPem) } : {}),
    };
  }

  /** Responder step 2: verify hello proof-of-possession, compute SAS and return signed ack. */
  acceptPairingHello(hello: PairingHello, opts?: { autoTrust?: boolean; endpoints?: string[] }): PairingAck {
    if (!hello || !hello.challenge || !hello.nodeId || !hello.pubKeyPem || !hello.ts) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'Invalid pairing hello');
    }
    if (hello.nodeId === this.nodeId || hello.pubKeyPem.trim() === this.publicKeyPem.trim()) {
      throw new PigException('PIG_INVALID_ARGUMENT', '不能把本机添加为远端受信对端');
    }
    normalizePem(hello.pubKeyPem, 'hello.pubKeyPem');
    const tsMs = Date.parse(hello.ts);
    if (!Number.isFinite(tsMs) || Math.abs(Date.now() - tsMs) > PAIR_WINDOW_MS) {
      throw new PigException('PIG_FORBIDDEN', 'Pairing hello timestamp out of freshness window');
    }
    if (!ed25519VerifyHex(hello.pubKeyPem, helloSignPayload(hello), hello.signature)) {
      throw new PigException('PIG_FORBIDDEN', 'Pairing hello signature invalid: peer private key possession not proven');
    }
    // Anti-replay: the same initiator challenge must not be accepted twice by this responder.
    const prior = this.db.raw
      .prepare("SELECT session_id FROM pairing_sessions WHERE remote_challenge = ? AND session_id LIKE 'pair_%' AND peer_node_id = ? LIMIT 1")
      .get(hello.challenge, hello.nodeId) as { session_id?: string } | undefined;
    if (prior) {
      throw new PigException('PIG_FORBIDDEN', 'replay_detected: pairing hello challenge already accepted', {
        details: { reason: 'replay_detected' },
      });
    }

    const sasCode = deriveSasCode(hello.pubKeyPem, this.publicKeyPem);
    const challenge = crypto.randomBytes(16).toString('hex');
    const ts = new Date().toISOString();
    const ackFields = {
      nodeId: this.nodeId,
      pubKeyPem: this.publicKeyPem,
      challenge,
      ackForChallenge: hello.challenge,
      sasCode,
      ts,
    };
    const ackSignature = ed25519SignHex(this.privateKeyPem, ackSignPayload(ackFields));
    const autoTrust = opts?.autoTrust === true;
    const peerEndpoints = [...(opts?.endpoints ?? hello.endpoints ?? [])];
    const bSession = this.createSessionRecord(sasCode);
    // 默认 autoTrust=false：仅暂存待确认对端证明，不写入互信库；verified 表示 SAS 是否已被用户确认。
    this.db.raw
      .prepare('UPDATE pairing_sessions SET verified=?, used=1, challenge=?, remote_challenge=?, peer_node_id=?, peer_pub_key=?, peer_endpoints=?, peer_session_id=? WHERE session_id=?')
      .run(autoTrust ? 1 : 0, challenge, hello.challenge, hello.nodeId, hello.pubKeyPem, JSON.stringify(peerEndpoints), hello.sessionId, bSession.sessionId);

    if (autoTrust) {
      this.upsertPeer(hello.nodeId, hello.pubKeyPem, peerEndpoints, true);
    }

    return {
      sessionId: hello.sessionId,
      responderSessionId: bSession.sessionId,
      ...ackFields,
      signature: ackSignature,
      ackSignature,
      ...(opts?.endpoints ? { endpoints: [...opts.endpoints] } : {}),
    };
  }

  /**
   * Initiator step 3: verify ack signature, challenge binding, SAS match, expiry, attempts and one-time use.
   * 默认仅完成证明校验并暂存待 SAS 确认（不写互信库）；显式 `autoTrust:true` 走受控自动互信测试路径。
   */
  completePairing(
    ackOrSessionId: PairingAck | string,
    maybeAck?: PairingAck | { autoTrust?: boolean },
    opts?: { autoTrust?: boolean },
  ): { ok: true; peer: PairedPeer; sasCode: string; sessionId: string; pendingConfirmation?: boolean; sasVerified?: boolean } {
    const isOptsOnly = maybeAck !== undefined && !('sasCode' in maybeAck) && !('pubKeyPem' in maybeAck);
    const effOpts = (isOptsOnly ? maybeAck : opts) as { autoTrust?: boolean } | undefined;
    const ack = (typeof ackOrSessionId === 'string' ? (isOptsOnly ? undefined : maybeAck) : ackOrSessionId) as PairingAck;
    const sessionIdHint = typeof ackOrSessionId === 'string' ? ackOrSessionId : ack?.sessionId;
    if (!ack || typeof ack !== 'object') throw new PigException('PIG_INVALID_ARGUMENT', 'Pairing ack is required');

    let row = sessionIdHint
      ? (this.db.raw.prepare('SELECT * FROM pairing_sessions WHERE session_id=?').get(sessionIdHint) as Record<string, unknown> | undefined)
      : undefined;
    if (!row && ack.ackForChallenge) {
      row = this.db.raw
        .prepare('SELECT * FROM pairing_sessions WHERE challenge=? ORDER BY created_at DESC LIMIT 1')
        .get(ack.ackForChallenge) as Record<string, unknown> | undefined;
    }
    if (!row) throw new PigException('PIG_NOT_FOUND', 'Pairing session not found for ack challenge');
    const rowSessionId = String(row.session_id);

    if (Number(row.locked) === 1) throw new PigException('PIG_FORBIDDEN', 'Pairing session is locked after >=5 failed attempts');
    if (Number(row.expires_at) < Date.now()) throw new PigException('PIG_FORBIDDEN', 'Pairing session expired (5 minute window)');
    if (Number(row.used) === 1 || Number(row.verified) === 1) {
      throw new PigException('PIG_FORBIDDEN', 'replay_detected: pairing session already used and cannot be replayed', {
        details: { reason: 'replay_detected' },
      });
    }

    const failAttempt = (msg: string): never => {
      const attempts = Number(row!.attempts ?? 0) + 1;
      const locked = attempts >= MAX_PAIR_ATTEMPTS ? 1 : 0;
      this.db.raw.prepare('UPDATE pairing_sessions SET attempts=?, locked=? WHERE session_id=?').run(attempts, locked, rowSessionId);
      throw new PigException('PIG_FORBIDDEN', `${msg}${locked ? ' (session locked after 5 failed attempts)' : ''}`, {
        details: { reason: 'pairing_attempt_failed', attempts, locked: Boolean(locked) },
      });
    };

    if (!ack.challenge || ack.ackForChallenge !== String(row.challenge)) {
      failAttempt('ackForChallenge mismatch: ack is not bound to this pairing session challenge');
    }
    if (ack.nodeId === this.nodeId) failAttempt('Cannot pair with own nodeId');
    try {
      normalizePem(ack.pubKeyPem, 'ack.pubKeyPem');
    } catch {
      failAttempt('Invalid ack public key PEM');
    }
    if (ack.pubKeyPem.trim() === this.publicKeyPem.trim()) failAttempt('Cannot pair with own public key');

    const expectedSas = deriveSasCode(this.publicKeyPem, ack.pubKeyPem);
    if (ack.sasCode !== expectedSas) {
      failAttempt('SAS code mismatch: expected deriveSasCode(localPub, peerPub)');
    }

    const ackTsMs = Date.parse(ack.ts ?? '');
    if (!Number.isFinite(ackTsMs) || Math.abs(Date.now() - ackTsMs) > PAIR_WINDOW_MS) {
      failAttempt('Ack timestamp out of 5 minute freshness window');
    }
    const sigHex = ack.ackSignature || ack.signature;
    if (!ed25519VerifyHex(ack.pubKeyPem, ackSignPayload(ack), sigHex)) {
      failAttempt('Ack signature invalid: peer did not sign challenge/SAS payload with matching private key');
    }

    const autoTrust = effOpts?.autoTrust === true;
    const endpoints = [...(ack.endpoints ?? [])];
    this.db.raw
      .prepare('UPDATE pairing_sessions SET verified=?, used=1, sas_code=?, peer_node_id=?, peer_pub_key=?, peer_endpoints=? WHERE session_id=?')
      .run(autoTrust ? 1 : 0, expectedSas, ack.nodeId, ack.pubKeyPem, JSON.stringify(endpoints), rowSessionId);

    if (autoTrust) {
      const peer = this.upsertPeer(ack.nodeId, ack.pubKeyPem, endpoints, true);
      return { ok: true, peer, sasCode: expectedSas, sessionId: rowSessionId, pendingConfirmation: false, sasVerified: true };
    }
    const pendingPeer: PairedPeer = {
      nodeId: ack.nodeId,
      publicKeyPem: ack.pubKeyPem,
      fingerprint: this.getFingerprint(ack.pubKeyPem),
      endpoints,
      pairedAt: new Date().toISOString(),
      sasVerified: false,
    };
    return { ok: true, peer: pendingPeer, sasCode: expectedSas, sessionId: rowSessionId, pendingConfirmation: true, sasVerified: false };
  }

  /**
   * 用户在两端核对 SAS 数字后显式确认（或拒绝）配对。
   * 支持传本端会话 ID（responderSessionId / 发起方 sessionId）或对端 sessionId；userConfirmed=true 才写入互信库。
   */
  confirmSasPairing(sessionId: string, userConfirmed: boolean): {
    ok: boolean;
    confirmed: boolean;
    peer?: PairedPeer;
    sasCode?: string;
    reason?: string;
  } {
    if (!sessionId || typeof sessionId !== 'string') {
      throw new PigException('PIG_INVALID_ARGUMENT', 'confirmSasPairing requires sessionId');
    }
    const row = this.db.raw
      .prepare('SELECT * FROM pairing_sessions WHERE session_id=? OR peer_session_id=? ORDER BY created_at DESC LIMIT 1')
      .get(sessionId, sessionId) as Record<string, unknown> | undefined;
    if (!row) throw new PigException('PIG_NOT_FOUND', '配对会话不存在');
    if (Number(row.locked) === 1) throw new PigException('PIG_FORBIDDEN', 'SAS 配对会话已锁定');
    if (Number(row.expires_at) < Date.now()) throw new PigException('PIG_FORBIDDEN', 'SAS 配对会话已过期');
    if (!userConfirmed) {
      return { ok: false, confirmed: false, reason: 'user_rejected_sas', sasCode: row.sas_code ? String(row.sas_code) : undefined };
    }
    const peerNodeId = row.peer_node_id ? String(row.peer_node_id) : '';
    const peerPubKey = row.peer_pub_key ? String(row.peer_pub_key) : '';
    if (!peerNodeId || !peerPubKey || Number(row.used) !== 1) {
      throw new PigException('PIG_PRECONDITION_FAILED', '尚未完成配对双方签名证明交换，不能确认互信', {
        details: { reason: 'pairing_proof_incomplete' },
      });
    }
    let endpoints: string[] = [];
    try { endpoints = row.peer_endpoints ? JSON.parse(String(row.peer_endpoints)) : []; } catch { endpoints = []; }
    const peer = this.upsertPeer(peerNodeId, peerPubKey, Array.isArray(endpoints) ? endpoints.map(String) : [], true);
    this.db.raw.prepare('UPDATE pairing_sessions SET verified=1 WHERE session_id=?').run(String(row.session_id));
    return {
      ok: true,
      confirmed: true,
      peer,
      ...(row.sas_code ? { sasCode: String(row.sas_code) } : {}),
    };
  }

  /** 待用户核对 SAS 的配对会话列表（仅返回元数据与 SAS 码，不泄露私钥）。 */
  getPendingPairingSessions(): Array<{ sessionId: string; peerNodeId: string; peerPublicKeyPem: string; sasCode: string; endpoints: string[]; expiresAt: string }> {
    const rows = this.db.raw
      .prepare('SELECT * FROM pairing_sessions WHERE verified=0 AND peer_node_id IS NOT NULL AND peer_pub_key IS NOT NULL AND expires_at >= ? ORDER BY created_at DESC')
      .all(Date.now()) as Array<Record<string, unknown>>;
    return rows.map((r) => {
      let endpoints: string[] = [];
      try { endpoints = r.peer_endpoints ? JSON.parse(String(r.peer_endpoints)) : []; } catch { endpoints = []; }
      return {
        sessionId: String(r.session_id),
        peerNodeId: String(r.peer_node_id),
        peerPublicKeyPem: String(r.peer_pub_key),
        sasCode: String(r.sas_code ?? ''),
        endpoints: Array.isArray(endpoints) ? endpoints.map(String) : [],
        expiresAt: new Date(Number(r.expires_at)).toISOString(),
      };
    });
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
    if (sasVerified) this.notifyPeersChanged();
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

  /** 添加额外端点提示（如 Tailscale IP、端口转发公网地址、额外网卡地址）并参与 resolveEndpoint 优选。 */
  addEndpointHints(nodeId: string, endpoints: string[], source = 'manual'): void {
    const now = Date.now();
    const stmt = this.db.raw.prepare(`
      INSERT INTO remote_endpoint_hints(node_id, endpoint, source, updated_at) VALUES (?,?,?,?)
      ON CONFLICT(node_id, endpoint) DO UPDATE SET updated_at=excluded.updated_at, source=excluded.source
    `);
    for (const raw of endpoints || []) {
      const ep = String(raw || '').trim().replace(/\/+$/, '');
      if (!ep || ep.length > 300) continue;
      try { stmt.run(nodeId, ep, source, now); } catch { /* ignore individual bad hint */ }
    }
  }

  /** 记录端点探测可达结果，供 resolveEndpoint 在多个地址间优先选择当前可达者。 */
  recordEndpointProbeResult(endpoint: string, ok: boolean): void {
    const ep = String(endpoint || '').trim().replace(/\/+$/, '');
    if (ep) this.endpointHealth.set(ep, { ok: Boolean(ok), checkedAt: Date.now() });
  }

  /** 本机 Tailscale selfIps 地址簿缓存 */
  private selfTailscaleIps: string[] = [];

  /** 本机 Tailscale 可达 URL 列表（selfIps 合入地址簿后可供广播/回写本机 endpoints）。 */
  getSelfTailscaleEndpoints(port = 17890): string[] {
    return this.selfTailscaleIps.map((ip) => `http://${ip.includes(':') ? `[${ip}]` : ip}:${port}`);
  }

  /** 将 Tailscale selfIps/peer IP 合入地址簿（对端按 nodeId / hostName / 已有 IP 匹配，端口沿用其对端端点端口）。 */
  mergeTailscalePeers(ts?: TailscaleDetectResult): void {
    const info = ts ?? detectTailscale();
    if (!info) return;
    if (Array.isArray(info.selfIps) && info.selfIps.length > 0) this.selfTailscaleIps = info.selfIps.map(String);
    if (!Array.isArray(info.peers)) return;
    const peers = this.getPeers();
    for (const tp of info.peers) {
      if (!tp || !Array.isArray(tp.ips) || tp.ips.length === 0) continue;
      const dnsHost = tp.dnsName ? tp.dnsName.replace(/\.$/, '') : '';
      const matched = peers.filter((p) => {
        if (p.nodeId === tp.nodeKey || (tp.hostName && p.nodeId === tp.hostName)) return true;
        return p.endpoints.some((ep) => {
          const h = (() => { try { return new URL(ep).hostname; } catch { return ''; } })();
          return h && (h === tp.hostName || h === dnsHost || tp.ips.includes(h));
        });
      });
      for (const peer of matched) {
        const portFromExisting = (() => {
          for (const ep of peer.endpoints) {
            try { const u = new URL(ep); if (u.port) return Number(u.port); } catch { /* ignore */ }
          }
          return 17890;
        })();
        const urls = tp.ips.map((ip) => `http://${ip.includes(':') ? `[${ip}]` : ip}:${portFromExisting}`);
        this.addEndpointHints(peer.nodeId, urls, 'tailscale');
      }
    }
  }

  private isLoopbackEndpoint(ep: string): boolean {
    try {
      const u = new URL(ep.includes('://') ? ep : `http://${ep}`);
      const h = u.hostname.toLowerCase();
      return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
    } catch {
      return false;
    }
  }

  /** 返回按可达性与非回环优先排序的全部候选端点。 */
  resolveEndpointCandidates(nodeId: string): string[] {
    const r = this.db.raw.prepare('SELECT endpoints_json FROM remote_peers WHERE node_id=?').get(nodeId) as { endpoints_json: string } | undefined;
    const out: string[] = [];
    const pushUnique = (raw: unknown) => {
      const s = String(raw || '').trim().replace(/\/+$/, '');
      if (s && !out.includes(s)) out.push(s);
    };
    if (r) {
      try { for (const ep of JSON.parse(r.endpoints_json) as string[]) pushUnique(ep); } catch { /* ignore */ }
    }
    try {
      const hints = this.db.raw.prepare('SELECT endpoint FROM remote_endpoint_hints WHERE node_id=? ORDER BY updated_at DESC').all(nodeId) as Array<{ endpoint: string }>;
      for (const h of hints) pushUnique(h.endpoint);
    } catch { /* table absent on legacy db */ }

    const now = Date.now();
    const score = (ep: string, idx: number): number => {
      let s = idx; // 保持稳定次序
      if (this.isLoopbackEndpoint(ep)) s += 100;
      const health = this.endpointHealth.get(ep);
      if (health && now - health.checkedAt < 60_000) s += health.ok ? -50 : 200;
      return s;
    };
    return out
      .map((ep, idx) => ({ ep, s: score(ep, idx) }))
      .sort((a, b) => a.s - b.s)
      .map((x) => x.ep);
  }

  resolveEndpoint(nodeId: string): string | null {
    const list = this.resolveEndpointCandidates(nodeId);
    return list[0] || null;
  }

  removePeer(nodeId: string): boolean {
    const r = this.db.raw.prepare('DELETE FROM remote_peers WHERE node_id=?').run(nodeId);
    try { this.db.raw.prepare('DELETE FROM remote_endpoint_hints WHERE node_id=?').run(nodeId); } catch { /* ignore */ }
    if (Number(r.changes) > 0) this.notifyPeersChanged();
    return Number(r.changes) > 0;
  }

  signHandshakeProof(
    privateKeyPem: string,
    nodeId: string,
    nonce: string,
    timestamp: string | { timestamp?: string; bodyHash?: string } = new Date().toISOString(),
    bodyHash?: string,
  ): { nodeId: string; timestamp: string; nonce: string; signatureHex: string; bodyHash?: string } {
    let ts = new Date().toISOString();
    let bh = bodyHash;
    if (typeof timestamp === 'object' && timestamp !== null) {
      ts = timestamp.timestamp ?? ts;
      bh = timestamp.bodyHash ?? bh;
    } else if (typeof timestamp === 'string') {
      ts = timestamp;
    }
    const payload = Buffer.from(
      JSON.stringify({ nodeId, timestamp: ts, nonce, ...(bh !== undefined ? { bodyHash: bh } : {}) }),
      'utf8',
    );
    const sig = crypto.sign(null, payload, crypto.createPrivateKey(privateKeyPem));
    return {
      nodeId, timestamp: ts, nonce, signatureHex: sig.toString('hex'),
      ...(bh !== undefined ? { bodyHash: bh } : {}),
    };
  }

  /** Nonce deduplication backed by SQLite used_nonces (survives process restart). */
  consumeNonce(nodeId: string, nonce: string, windowMs = HANDSHAKE_WINDOW_MS): { ok: true } | { ok: false; reason: string } {
    const now = Date.now();
    this.db.raw.prepare('DELETE FROM used_nonces WHERE expires_at < ?').run(now);
    const seen = this.db.raw
      .prepare('SELECT 1 AS x FROM used_nonces WHERE nonce=? AND node_id=? AND expires_at >= ?')
      .get(nonce, nodeId, now) as { x?: number } | undefined;
    if (seen) return { ok: false, reason: 'replay_detected' };
    try {
      this.db.raw
        .prepare('INSERT INTO used_nonces(nonce, node_id, created_at, expires_at) VALUES(?,?,?,?)')
        .run(nonce, nodeId, now, now + windowMs);
    } catch {
      return { ok: false, reason: 'replay_detected' };
    }
    return { ok: true };
  }

  verifyHandshakeProof(
    input: { nodeId: string; timestamp: string; nonce: string; signatureHex: string; bodyHash?: string },
    opts?: { allowReplay?: boolean },
  ): { ok: boolean; reason?: string } {
    const pub = this.getTrustedPublicKey(input.nodeId);
    if (!pub) return { ok: false, reason: 'peer_not_in_trust_store' };
    const ts = Date.parse(input.timestamp);
    if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > HANDSHAKE_WINDOW_MS) return { ok: false, reason: 'timestamp_out_of_window_or_replay' };
    const payload = Buffer.from(
      JSON.stringify({
        nodeId: input.nodeId,
        timestamp: input.timestamp,
        nonce: input.nonce,
        ...(input.bodyHash !== undefined ? { bodyHash: input.bodyHash } : {}),
      }),
      'utf8',
    );
    try {
      const ok = crypto.verify(null, payload, crypto.createPublicKey(pub), Buffer.from(input.signatureHex, 'hex'));
      if (!ok) return { ok: false, reason: 'signature_invalid' };
    } catch {
      return { ok: false, reason: 'signature_invalid' };
    }
    if (this.strictReplay && opts?.allowReplay !== true) {
      const c = this.consumeNonce(input.nodeId, input.nonce, HANDSHAKE_WINDOW_MS);
      if (!c.ok) {
        throw new PigException('PIG_FORBIDDEN', `replay_detected: handshake proof nonce already used within 120s (${input.nonce})`, {
          details: { reason: 'replay_detected', code: 'PIG_REPLAY_FORBIDDEN', replay: true },
        });
      }
    }
    return { ok: true };
  }

  detectTailscale(): TailscaleDetectResult {
    return detectTailscale();
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }
}
