/**
 * Node-to-node HTTP transport authentication headers (Ed25519 signed, timestamp-windowed, nonce-deduplicated).
 *
 * Sender integration (e.g. CapabilityGateway.invokeRemote):
 *   const headers = {
 *     'content-type': 'application/json',
 *     ...signRequestHeaders(remoteCore, '/v1/capabilities/invoke', bodyObj, { method: 'POST' }),
 *   };
 *   fetch(url, { method: 'POST', headers, body: JSON.stringify(bodyObj) });
 *
 * Receiver integration (e.g. RuntimeHttpServer gateway):
 *   const verdict = verifySignedHeaders(remoteCore, req.headers, method, pathname, rawBody, { required: requireSignedRemote });
 *   // Loopback callers may be exempted by checking remoteAddress before requiring signatures;
 *   // when verdict.ok is true and verdict.nodeId is set, it is the authenticated peer nodeId.
 */
import crypto from 'node:crypto';
import { PigException } from '@pig/contract';
import type { RemoteCore } from './remote-core.js';

export interface SignedHeaders {
  'X-Pig-Node': string;
  'X-Pig-Ts': string;
  'X-Pig-Nonce': string;
  'X-Pig-Sig': string;
}

export type SignedHeadersInput =
  | Record<string, string | string[] | number | undefined>
  | Map<string, string>
  | { get(name: string): string | null | undefined };

export function computeBodyHash(body: unknown): string {
  let buf: Buffer;
  if (body === undefined || body === null) buf = Buffer.from('', 'utf8');
  else if (Buffer.isBuffer(body)) buf = body;
  else if (typeof body === 'string') buf = Buffer.from(body, 'utf8');
  else if (body instanceof Uint8Array) buf = Buffer.from(body);
  else buf = Buffer.from(JSON.stringify(body), 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function canonicalSignString(method: string, urlPath: string, bodyHash: string, ts: string, nonce: string, nodeId: string): string {
  return JSON.stringify({
    method: String(method || 'POST').toUpperCase(),
    path: urlPath,
    bodyHash,
    ts,
    nonce,
    nodeId,
  });
}

export function signRequestHeaders(
  remoteCore: RemoteCore,
  urlPath: string,
  bodyObj: unknown,
  opts?: { method?: string; timestamp?: string; nonce?: string } | string,
): SignedHeaders {
  const o = typeof opts === 'string' ? { method: opts } : (opts ?? {});
  const method = (o.method ?? (bodyObj === undefined ? 'GET' : 'POST')).toUpperCase();
  const ts = o.timestamp ?? new Date().toISOString();
  const nonce = o.nonce ?? crypto.randomBytes(16).toString('hex');
  const bodyHash = computeBodyHash(bodyObj);
  const payload = Buffer.from(canonicalSignString(method, urlPath, bodyHash, ts, nonce, remoteCore.nodeId), 'utf8');
  const sig = crypto.sign(null, payload, crypto.createPrivateKey(remoteCore.privateKeyPem)).toString('hex');
  return {
    'X-Pig-Node': remoteCore.nodeId,
    'X-Pig-Ts': ts,
    'X-Pig-Nonce': nonce,
    'X-Pig-Sig': sig,
  };
}

function readHeader(headers: SignedHeadersInput | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  const h = headers as { get?: (k: string) => string | null | undefined };
  if (typeof h.get === 'function') {
    const v = h.get(name) ?? h.get(target);
    return v === null || v === undefined ? undefined : String(v);
  }
  const rec = headers as Record<string, unknown>;
  for (const k of Object.keys(rec)) {
    if (k.toLowerCase() !== target) continue;
    const v = rec[k];
    if (Array.isArray(v)) return v.length > 0 ? String(v[0]) : undefined;
    if (v !== undefined && v !== null) return String(v);
  }
  return undefined;
}

/**
 * Verifies Ed25519 request signature + 120s timestamp window + persistent nonce replay protection + trust store.
 * Semantics of opts.required:
 * - All 4 headers absent: returns { ok: !required } (unsigned local/optional mode yields ok:true with NO authenticated nodeId).
 * - Partial or invalid headers: always { ok: false, reason } even when required=false.
 */
export function verifySignedHeaders(
  remoteCore: RemoteCore,
  headers: SignedHeadersInput | undefined,
  method: string,
  urlPath: string,
  rawBody: unknown,
  opts?: { required?: boolean; allowReplay?: boolean; windowMs?: number },
): { ok: boolean; nodeId?: string; reason?: string } {
  const nodeId = readHeader(headers, 'X-Pig-Node');
  const ts = readHeader(headers, 'X-Pig-Ts');
  const nonce = readHeader(headers, 'X-Pig-Nonce');
  const sigHex = readHeader(headers, 'X-Pig-Sig');
  const presentCount = [nodeId, ts, nonce, sigHex].filter((v) => v !== undefined && v !== '').length;

  if (presentCount === 0) {
    return opts?.required ? { ok: false, reason: 'missing_signature_headers' } : { ok: true };
  }
  if (!nodeId || !ts || !nonce || !sigHex) {
    return { ok: false, reason: 'incomplete_signature_headers' };
  }

  const tsMs = /^\d+$/.test(ts) ? Number(ts) : Date.parse(ts);
  const windowMs = opts?.windowMs ?? 120_000;
  if (!Number.isFinite(tsMs) || Math.abs(Date.now() - tsMs) > windowMs) {
    return { ok: false, reason: 'timestamp_out_of_window' };
  }

  const pub = remoteCore.getTrustedPublicKey(nodeId);
  if (!pub) return { ok: false, reason: 'peer_not_in_trust_store' };

  const bodyHash = computeBodyHash(rawBody);
  const payload = Buffer.from(canonicalSignString(method, urlPath, bodyHash, ts, nonce, nodeId), 'utf8');
  try {
    const ok = crypto.verify(null, payload, crypto.createPublicKey(pub), Buffer.from(sigHex, 'hex'));
    if (!ok) return { ok: false, reason: 'signature_invalid' };
  } catch {
    return { ok: false, reason: 'signature_invalid' };
  }

  if (opts?.allowReplay !== true) {
    const c = remoteCore.consumeNonce(nodeId, nonce, windowMs);
    if (!c.ok) return { ok: false, reason: 'replay_detected' };
  }
  return { ok: true, nodeId };
}
