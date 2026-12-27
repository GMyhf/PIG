import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { DataCore, createSyncHttpHandler, makeFloatingRef } from '../packages/data-core/src/index.js';
import { RemoteCore, deriveSasCode, detectTailscale } from '../packages/runtime/src/remote-core.js';
import { signRequestHeaders, verifySignedHeaders } from '../packages/runtime/src/node-transport-auth.js';
import { LanDiscovery } from '../packages/runtime/src/lan-discovery.js';
import { SetupCore, loadOrCreateVaultIdentity } from '../packages/runtime/src/setup-core.js';
import { CredentialVault } from '../packages/vault/src/index.js';

const cleanupFns: Array<() => Promise<void> | void> = [];
const tempDirs: string[] = [];

function tmpDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(async () => {
  while (cleanupFns.length) {
    try { await cleanupFns.pop()!(); } catch { /* ignore */ }
  }
  while (tempDirs.length) {
    try { fs.rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function keyPair() {
  const k = crypto.generateKeyPairSync('ed25519');
  return {
    publicKeyPem: k.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: k.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

function makeDataCore(prefix: string, nodeId: string, extra: Record<string, unknown> = {}): DataCore {
  const dir = tmpDir(prefix);
  const core = new DataCore({ dir, nodeId, ...extra });
  cleanupFns.push(() => { try { core.close(); } catch { /* ignore */ } });
  return core;
}

async function startHttpServer(handlerFn: (req: { method: string; url: string; body?: any; rawBody: string }) => Promise<{ status: number; body: any }>): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c as Uint8Array));
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let body: any = undefined;
    if (rawBody.trim()) {
      try { body = JSON.parse(rawBody); } catch { body = { raw: rawBody }; }
    }
    try {
      const out = await handlerFn({ method: req.method || 'GET', url: req.url || '/', body, rawBody });
      res.writeHead(out.status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(out.body));
    } catch (err) {
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: { code: 'PIG_INTERNAL', message: String((err as Error)?.message || err) } }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const close = async () => {
    (server as any).closeAllConnections?.();
    if (!server.listening) return;
    await new Promise<void>((r) => server.close(() => r()));
  };
  cleanupFns.push(close);
  return { url: `http://127.0.0.1:${port}`, close };
}

function wrapSyncCore(core: DataCore, opts?: { tamperBlobHex?: string }) {
  const h = createSyncHttpHandler(core);
  return async (req: { method: string; url: string; body?: any }): Promise<{ status: number; body: any }> => {
    if (opts?.tamperBlobHex && req.method === 'GET' && req.url.startsWith('/v1/data/sync/blob')) {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.searchParams.get('hash') === opts.tamperBlobHex) {
        const fakeBytes = Buffer.from('TAMPERED-BYTES-NOT-MATCHING-HASH');
        return { status: 200, body: { hash: opts.tamperBlobHex, dataBase64: fakeBytes.toString('base64') } };
      }
    }
    return h(req);
  };
}

async function getFreePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = (srv.address() as AddressInfo).port;
      srv.close(() => resolve(p));
    });
  });
}

async function waitFor(cond: () => boolean, timeoutMs: number): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return cond();
}

describe('DataCore HTTP network sync (real node:http, no shared fs paths)', () => {
  it('syncs objects + binary CAS blobs over HTTP between two independent cores and is idempotent', async () => {
    const ns = 'sync_net_ns';
    const coreA = makeDataCore('pig-sync-a-', 'node_A_sync');
    const coreB = makeDataCore('pig-sync-b-', 'node_B_sync');
    const srvA = await startHttpServer(wrapSyncCore(coreA));
    const srvB = await startHttpServer(wrapSyncCore(coreB));

    const binData = crypto.randomBytes(24 * 1024 + 7); // non-UTF8 arbitrary binary payload
    const mBin = coreA.createObject({ namespace: ns, logicalPath: '/data/blob.bin', kind: 'dataset', data: binData, mimeType: 'application/octet-stream' });
    const mTxt = coreA.createObject({ namespace: ns, logicalPath: '/notes/hello.md', kind: 'note', data: 'hello from A\n', mimeType: 'text/markdown' });
    // B also creates a local-only object that should be pushed to A in mode 'both'.
    const mLocalB = coreB.createObject({ namespace: ns, logicalPath: '/notes/from-b.md', kind: 'note', data: 'born on B\n', mimeType: 'text/markdown' });

    const r1 = await coreB.syncWithPeer(srvA.url, { namespace: ns, mode: 'both' });
    expect(r1.namespace).toBe(ns);
    expect(r1.pulledObjects).toBeGreaterThanOrEqual(2);
    expect(r1.pulledBlobs).toBeGreaterThanOrEqual(2);
    expect(r1.pushedObjects).toBeGreaterThanOrEqual(1);
    expect(r1.manifestRoot).toBeTruthy();
    expect(typeof r1.authoritativeNodeId).toBe('string');

    const readBin = coreB.readObject(makeFloatingRef(ns, mBin.objectId));
    expect(Buffer.compare(readBin.data!, binData)).toBe(0);
    expect(coreB.readObject(makeFloatingRef(ns, mTxt.objectId)).data!.toString('utf8')).toBe('hello from A\n');
    expect(coreA.readObject(makeFloatingRef(ns, mLocalB.objectId)).data!.toString('utf8')).toBe('born on B\n');
    expect(srvB.url).toContain('127.0.0.1');
    void srvB;

    // Idempotent re-sync: no duplicate versions or object churn on second pull.
    const headBefore = coreB.getMeta(ns, mBin.objectId)!.headVersionId;
    const r2 = await coreB.syncWithPeer(srvA.url, { namespace: ns, mode: 'pull' });
    expect(r2.pulledObjects).toBe(0);
    expect(coreB.getMeta(ns, mBin.objectId)!.headVersionId).toBe(headBefore);
  });

  it('offline concurrent edits to the same text object trigger 3-way merge preserving conflict branches on both peers', async () => {
    const ns = 'sync_diverge_ns';
    const coreA = makeDataCore('pig-div-a-', 'node_A_div');
    const coreB = makeDataCore('pig-div-b-', 'node_B_div');
    const srvA = await startHttpServer(wrapSyncCore(coreA));
    const srvB = await startHttpServer(wrapSyncCore(coreB));
    void srvB;

    // Shared base on A, pulled to B first.
    const mBase = coreA.createObject({ namespace: ns, logicalPath: '/shared.md', kind: 'note', data: 'L1\nL2\nL3\n', mimeType: 'text/markdown' });
    await coreB.syncWithPeer(srvA.url, { namespace: ns, mode: 'pull' });
    const baseVid = mBase.headVersionId;

    // Overlapping conflict file: both edit line 1 differently while offline.
    const mConf = coreA.createObject({ namespace: ns, logicalPath: '/conflict.md', kind: 'note', data: 'C1\nC2\nC3\n', mimeType: 'text/markdown' });
    await coreB.syncWithPeer(srvA.url, { namespace: ns, mode: 'pull' });

    const aConf = coreA.newVersion(mConf.objectId, { data: 'A-ONLY-LINE1\nC2\nC3\n', parentVersionIds: [mConf.headVersionId] });
    const bConf = coreB.newVersion(mConf.objectId, { data: 'B-ONLY-LINE1\nC2\nC3\n', parentVersionIds: [mConf.headVersionId] });
    expect(mConf.headVersionId).not.toBe(mBase.headVersionId);
    void baseVid;

    // Non-overlapping edits on another line so 3-way merge produces clean merged content.
    const aClean = coreA.newVersion(mBase.objectId, { data: 'L1-A\nL2\nL3\n', parentVersionIds: [baseVid] });
    const bClean = coreB.newVersion(mBase.objectId, { data: 'L1\nL2\nL3-B\n', parentVersionIds: [baseVid] });
    void aClean; void bClean;

    // B pulls (3-way merges) then pushes merged results back to A over real HTTP.
    const resB = await coreB.syncWithPeer(srvA.url, { namespace: ns, mode: 'both' });
    expect(resB.conflicts).toBeGreaterThanOrEqual(1);

    const onB = coreB.readObject(makeFloatingRef(ns, mConf.objectId));
    expect(onB.meta.conflictStatus).toBe('conflicted');
    expect(onB.data!.toString('utf8')).toContain('A-ONLY-LINE1');
    expect(onB.data!.toString('utf8')).toContain('B-ONLY-LINE1');
    expect(onB.conflictWarning).toBeTruthy();

    // Pure conflict branch blobs preserved & pinned & readable on B.
    expect(coreB.getBlobByVersion(aConf.versionId).toString()).toContain('A-ONLY-LINE1');
    expect(coreB.getBlobByVersion(bConf.versionId).toString()).toContain('B-ONLY-LINE1');
    expect(coreB.isPinned(bConf.versionId)).toBe(true);

    // Bidirectional pull from A as well to confirm convergence over real HTTP in both directions.
    await coreA.syncWithPeer(srvB.url, { namespace: ns, mode: 'both' });
    const cleanOnB = coreB.readObject(makeFloatingRef(ns, mBase.objectId)).data!.toString('utf8');
    const cleanOnA = coreA.readObject(makeFloatingRef(ns, mBase.objectId)).data!.toString('utf8');
    expect(cleanOnB).toContain('L1-A');
    expect(cleanOnB).toContain('L3-B');
    expect(cleanOnA).toContain('L1-A');
    expect(cleanOnA).toContain('L3-B');

    // Converged conflict alternatives and pure branches available on authority A too.
    const onA = coreA.readObject(makeFloatingRef(ns, mConf.objectId));
    expect(onA.meta.conflictStatus).toBe('conflicted');
    expect(onA.meta.conflictAlternatives).toHaveLength(2);
    expect(coreA.getBlobByVersion(aConf.versionId).toString()).toContain('A-ONLY-LINE1');
    expect(coreA.getBlobByVersion(bConf.versionId).toString()).toContain('B-ONLY-LINE1');
  });

  it('two real NodeRuntime instances sync data over HTTP and share RemoteCore runtime.db identity keys', async () => {
    const { NodeRuntime } = await import('../packages/runtime/src/node-runtime.js');
    const dirA = path.join(tmpDir('pig-rt-sync-'), 'rtA');
    const dirB = path.join(tmpDir('pig-rt-sync-'), 'rtB');
    const rtA = new NodeRuntime({ dataDir: dirA, nodeId: 'node_rt_sync_A', startHttp: false, config: { embedding: { backend: 'hash-fallback' } } });
    const rtB = new NodeRuntime({ dataDir: dirB, nodeId: 'node_rt_sync_B', startHttp: false, config: { embedding: { backend: 'hash-fallback' } } });
    cleanupFns.push(async () => {
      try { await rtB.stop(); } catch { /* ignore */ }
      try { await rtA.stop(); } catch { /* ignore */ }
    });

    // RemoteCore migrations (8000 + 8001) on shared runtime.db work cleanly.
    expect(rtA.remote.publicKeyPem).toBeTruthy();
    const helloRt = rtA.remote.createPairingHello();
    const ackRt = rtB.remote.acceptPairingHello(helloRt, { autoTrust: true });
    expect(rtA.remote.completePairing(ackRt, undefined, { autoTrust: true }).ok).toBe(true);
    expect(rtB.remote.getTrustedPublicKey('node_rt_sync_A')).toBeTruthy();

    // Vault identity loader reuses NodeRuntime's node-identity.json and persists it into Vault.
    const vaultId = loadOrCreateVaultIdentity(rtA.vault, rtA.dataDir);
    expect(vaultId.publicKeyPem).toBe(rtA.remote.publicKeyPem);

    const ns = 'rt_http_ns';
    const payload = crypto.randomBytes(8192);
    const metaA = rtA.data.createObject({ namespace: ns, logicalPath: '/rt/blob.bin', kind: 'dataset', data: payload, mimeType: 'application/octet-stream' });
    // Server A wraps createSyncHttpHandler(rtA.data) and serves octet-stream directly on /blob for extra protocol coverage.
    const inner = createSyncHttpHandler(rtA.data);
    const octetSrv = http.createServer(async (req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      if (req.method === 'GET' && u.pathname === '/v1/data/sync/blob') {
        const out = await inner({ method: 'GET', url: req.url || '/', body: undefined });
        if (out.status === 200 && out.body?.dataBase64) {
          res.writeHead(200, { 'content-type': 'application/octet-stream' });
          res.end(Buffer.from(String(out.body.dataBase64), 'base64'));
          return;
        }
      }
      let raw = '';
      for await (const c of req) raw += c.toString('utf8');
      const out = await inner({ method: req.method || 'GET', url: req.url || '/', ...(raw ? { body: JSON.parse(raw) } : {}) });
      res.writeHead(out.status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(out.body));
    });
    await new Promise<void>((r) => octetSrv.listen(0, '127.0.0.1', () => r()));
    cleanupFns.push(() => new Promise<void>((r) => { (octetSrv as any).closeAllConnections?.(); octetSrv.close(() => r()); }));
    const portA = (octetSrv.address() as AddressInfo).port;

    const res = await rtB.data.syncWithPeer(`http://127.0.0.1:${portA}`, { namespace: ns, mode: 'pull' });
    expect(res.pulledObjects).toBe(1);
    expect(res.pulledBlobs).toBe(1);
    expect(Buffer.compare(rtB.data.readObject(makeFloatingRef(ns, metaA.objectId)).data!, payload)).toBe(0);
  }, 60_000);

  it('rejects CAS blob with tampered sha256 bytes without landing object or corrupt blob', async () => {
    const ns = 'tamper_ns';
    const coreA = makeDataCore('pig-tam-a-', 'node_tam_a');
    const coreB = makeDataCore('pig-tam-b-', 'node_tam_b');
    const m = coreA.createObject({ namespace: ns, logicalPath: '/f.bin', kind: 'dataset', data: Buffer.from('authentic original bytes'), mimeType: 'application/octet-stream' });
    const hex = m.headVersionId.replace(/^sha256:/, '');

    const srvTamper = await startHttpServer(wrapSyncCore(coreA, { tamperBlobHex: hex }));
    let err: any;
    try {
      await coreB.syncWithPeer(srvTamper.url, { namespace: ns, mode: 'pull' });
    } catch (e) {
      err = e;
    }
    expect(err).toBeTruthy();
    expect(err.code).toBe('PIG_CONFLICT');
    expect(String(err.details?.reason || err.message)).toContain('blob_hash_mismatch');
    expect(coreB.getMeta(ns, m.objectId)).toBeNull();
    expect(fs.existsSync(path.join(coreB.blobsDir, hex.slice(0, 2), hex))).toBe(false);
  });

  it('enforces requireCaller and enforceNamespaceAuthority options while default stays backward compatible', () => {
    const core = makeDataCore('pig-acl-req-', 'node_acl_req');
    const m = core.createObject({ namespace: 'privns', logicalPath: '/s.md', kind: 'note', data: 'secret', mimeType: 'text/markdown' }, 'local-user');
    // Legacy default without caller still works (backward compat).
    expect(core.readObject(makeFloatingRef('privns', m.objectId)).data!.toString()).toBe('secret');
    // requireCaller=true without caller -> PIG_FORBIDDEN.
    expect(() => core.readObject(makeFloatingRef('privns', m.objectId), { requireCaller: true })).toThrowError(expect.objectContaining({ code: 'PIG_FORBIDDEN' }));
    // Caller supplied still checked against ACL.
    expect(() => core.readObject(makeFloatingRef('privns', m.objectId), { requireCaller: true, caller: 'outsider' })).toThrowError(expect.objectContaining({ code: 'PIG_FORBIDDEN' }));
    expect(core.readObject(makeFloatingRef('privns', m.objectId), { requireCaller: true, caller: 'local-user' }).data!.toString()).toBe('secret');

    // Non-authority node with enforceNamespaceAuthority=true (reject mode).
    const nonAuth = makeDataCore('pig-nonauth-', 'node_non_authority', { enforceNamespaceAuthority: true });
    nonAuth.ensureNamespace('sharedns', { authoritativeNodeId: 'node_master_authority', ownerPrincipalId: 'local-user' });
    expect(() => nonAuth.createObject({ namespace: 'sharedns', logicalPath: '/x.md', kind: 'note', data: 'x' }))
      .toThrowError(expect.objectContaining({ code: 'PIG_PRECONDITION_FAILED', details: expect.objectContaining({ reason: 'not_namespace_authority' }) }));

    // Branch mode marks unreplicated branch instead of global head.
    const branchCore = makeDataCore('pig-branch-', 'node_branch_node', { enforceNamespaceAuthority: true, nonAuthorityWriteMode: 'unreplicated_branch' });
    branchCore.ensureNamespace('sharedns', { authoritativeNodeId: 'node_master_authority', ownerPrincipalId: 'local-user' });
    const bm = branchCore.createObject({ namespace: 'sharedns', logicalPath: '/branch.md', kind: 'note', data: 'local branch' });
    expect(bm.attrs?.replicationState).toBe('unreplicated_branch');
  });
});

describe('RemoteCore SAS pairing with private-key proof, replay protection and transport auth', () => {
  it('computes identical SAS on A and B and establishes mutual trust via hello/ack proofs', () => {
    const kpA = keyPair();
    const kpB = keyPair();
    const dir = tmpDir('pig-sas-');
    const remoteA = new RemoteCore({ nodeId: 'node_pair_A', ...kpA, dataDir: path.join(dir, 'A') });
    const remoteB = new RemoteCore({ nodeId: 'node_pair_B', ...kpB, dataDir: path.join(dir, 'B') });
    cleanupFns.push(() => { remoteA.close(); remoteB.close(); });

    expect(deriveSasCode(kpA.publicKeyPem, kpB.publicKeyPem)).toBe(deriveSasCode(kpB.publicKeyPem, kpA.publicKeyPem));
    expect(deriveSasCode(kpA.publicKeyPem, kpB.publicKeyPem)).toMatch(/^\d{6}$/);

    const begun = remoteA.beginPairing();
    expect(begun.challenge).toHaveLength(32);
    expect('sasCode' in begun).toBe(false); // must not leak answer in advance

    const hello = remoteA.createPairingHello({ sessionId: begun.sessionId });
    expect(hello.challenge).toBe(begun.challenge);
    const ack = remoteB.acceptPairingHello(hello);
    const localSasA = remoteA.deriveSasCode(ack.pubKeyPem);
    expect(ack.sasCode).toBe(localSasA);
    expect(ack.sasCode).toBe(deriveSasCode(kpA.publicKeyPem, kpB.publicKeyPem));
    expect(ack.ackForChallenge).toBe(hello.challenge);

    const done = remoteA.completePairing(ack);
    expect(done.ok).toBe(true);
    expect(done.sasCode).toBe(ack.sasCode);
    // Wave 2 P1-RTC-11：默认 autoTrust=false 先验证证明并展示 SAS，用户确认后才写入互信库
    expect(remoteA.getTrustedPublicKey('node_pair_B')).toBeNull();
    expect(remoteB.getTrustedPublicKey('node_pair_A')).toBeNull();
    expect(remoteA.confirmSasPairing(done.sessionId, true).ok).toBe(true);
    expect(remoteB.confirmSasPairing(ack.responderSessionId || ack.sessionId, true).ok).toBe(true);
    expect(remoteA.getTrustedPublicKey('node_pair_B')).toBe(kpB.publicKeyPem);
    expect(remoteB.getTrustedPublicKey('node_pair_A')).toBe(kpA.publicKeyPem);

    // Replaying the same ack must be rejected.
    expect(() => remoteA.completePairing(ack)).toThrowError(expect.objectContaining({ code: 'PIG_FORBIDDEN' }));
    try { remoteA.completePairing(ack); } catch (e: any) { expect(e.message).toContain('replay'); }
  });

  it('rejects wrong SAS, forged ack signature, wrong challenge, replayed hello, lockout after 5 tries and expiry', () => {
    const kpA = keyPair();
    const kpB = keyPair();
    const kpEvil = keyPair();
    const dir = tmpDir('pig-sas-neg-');
    const remoteA = new RemoteCore({ nodeId: 'node_neg_A', ...kpA, dataDir: path.join(dir, 'A') });
    const remoteB = new RemoteCore({ nodeId: 'node_neg_B', ...kpB, dataDir: path.join(dir, 'B') });
    cleanupFns.push(() => { remoteA.close(); remoteB.close(); });

    // 1) Replayed hello to B rejected.
    const hello0 = remoteA.createPairingHello();
    remoteB.acceptPairingHello(hello0);
    expect(() => remoteB.acceptPairingHello(hello0)).toThrowError(/replay/i);

    // 2) Forged ack signature (signed by attacker's key instead of B) rejected, valid ack still works after (<5 attempts).
    const hello1 = remoteA.createPairingHello();
    const ack1 = remoteB.acceptPairingHello(hello1);
    const forgedAck = { ...ack1, ackSignature: crypto.sign(null, Buffer.from('wrong payload'), kpEvil.privateKeyPem).toString('hex'), signature: '' };
    expect(() => remoteA.completePairing(forgedAck)).toThrowError(expect.objectContaining({ code: 'PIG_FORBIDDEN' }));
    expect(remoteA.getTrustedPublicKey('node_neg_B')).toBeNull();
    expect(remoteA.completePairing(ack1).ok).toBe(true);

    // 3) Wrong SAS code with otherwise valid structure rejected.
    const hello2 = remoteA.createPairingHello();
    const ack2 = remoteB.acceptPairingHello(hello2);
    expect(() => remoteA.completePairing({ ...ack2, sasCode: ack2.sasCode === '000000' ? '000001' : '000000' })).toThrowError(expect.objectContaining({ code: 'PIG_FORBIDDEN' }));

    // 4) Mismatched ackForChallenge rejected.
    const hello3 = remoteA.createPairingHello();
    const ack3 = remoteB.acceptPairingHello(hello3);
    expect(() => remoteA.completePairing({ ...ack3, sessionId: hello3.sessionId, ackForChallenge: 'f'.repeat(32) })).toThrowError(expect.objectContaining({ code: 'PIG_FORBIDDEN' }));
    expect(remoteA.completePairing(ack3).ok).toBe(true);

    // 5) 5 consecutive bad attempts lock session permanently.
    const hello5 = remoteA.createPairingHello();
    const ack5 = remoteB.acceptPairingHello(hello5);
    const badAck = { ...ack5, ackSignature: '00'.repeat(64), signature: '00'.repeat(64) };
    for (let i = 0; i < 5; i++) {
      expect(() => remoteA.completePairing(badAck)).toThrowError(expect.objectContaining({ code: 'PIG_FORBIDDEN' }));
    }
    expect(() => remoteA.completePairing(ack5)).toThrowError(/locked/i);

    // 6) Expired session rejected.
    const hello6 = remoteA.createPairingHello();
    const ack6 = remoteB.acceptPairingHello(hello6);
    (remoteA as any).db.raw.prepare('UPDATE pairing_sessions SET expires_at = ? WHERE session_id = ?').run(Date.now() - 1000, hello6.sessionId);
    expect(() => remoteA.completePairing(ack6)).toThrowError(/expired/i);

    // 7) Unproven private key on hello (signature invalid) rejected by acceptPairingHello.
    const badHello = { ...remoteA.createPairingHello(), signature: crypto.sign(null, Buffer.from('not-hello'), kpEvil.privateKeyPem).toString('hex') };
    expect(() => remoteB.acceptPairingHello(badHello)).toThrowError(expect.objectContaining({ code: 'PIG_FORBIDDEN' }));
  });

  it('persists used_nonces in SQLite across RemoteCore instances and rejects replay with PIG_FORBIDDEN', () => {
    const kpA = keyPair();
    const kpB = keyPair();
    const dirB = path.join(tmpDir('pig-nonce-'), 'Bdb');
    const remoteB = new RemoteCore({ nodeId: 'node_nonce_B', ...kpB, dataDir: dirB });
    remoteB.addManualTrustedPeer({ nodeId: 'node_nonce_A', publicKeyPem: kpA.publicKeyPem });
    const aSigner = new RemoteCore({ nodeId: 'node_nonce_A', ...kpA, dataDir: path.join(tmpDir('pig-nonce-a-'), 'A') });
    cleanupFns.push(() => { try { aSigner.close(); } catch { /* ignore */ } });

    const bodyHash = crypto.createHash('sha256').update('payload-body').digest('hex');
    const proof = aSigner.signHandshakeProof(kpA.privateKeyPem, 'node_nonce_A', 'nonce-persist-1', undefined, bodyHash);
    // bodyHash tamper rejected without consuming nonce
    expect(remoteB.verifyHandshakeProof({ ...proof, bodyHash: '00'.repeat(32) }).ok).toBe(false);
    expect(remoteB.verifyHandshakeProof(proof)).toEqual({ ok: true });
    expect(() => remoteB.verifyHandshakeProof(proof)).toThrowError(expect.objectContaining({ code: 'PIG_FORBIDDEN' }));
    try {
      remoteB.verifyHandshakeProof(proof);
    } catch (e: any) {
      expect(/replay/i.test(e.message) || /replay/i.test(String(e.details?.reason))).toBe(true);
    }
    remoteB.close();

    // Reopen RemoteCore from same dataDir -> used_nonces persisted across restart.
    const remoteB2 = new RemoteCore({ nodeId: 'node_nonce_B', ...kpB, dataDir: dirB });
    cleanupFns.push(() => { try { remoteB2.close(); } catch { /* ignore */ } });
    expect(() => remoteB2.verifyHandshakeProof(proof)).toThrowError(expect.objectContaining({ code: 'PIG_FORBIDDEN' }));
  });

  it('signRequestHeaders / verifySignedHeaders bind method/path/body and reject replay & body tampering', () => {
    const kpA = keyPair();
    const kpB = keyPair();
    const dir = tmpDir('pig-hdr-');
    const remoteA = new RemoteCore({ nodeId: 'node_hdr_A', ...kpA, dataDir: path.join(dir, 'A') });
    const remoteB = new RemoteCore({ nodeId: 'node_hdr_B', ...kpB, dataDir: path.join(dir, 'B') });
    remoteB.addManualTrustedPeer({ nodeId: 'node_hdr_A', publicKeyPem: kpA.publicKeyPem });
    cleanupFns.push(() => { remoteA.close(); remoteB.close(); });

    const body = { capabilityId: 'ai.pig.test', input: { x: 42 } };
    const rawBody = JSON.stringify(body);
    const pathUrl = '/v1/capabilities/invoke';
    const hdrs = signRequestHeaders(remoteA, pathUrl, body, { method: 'POST' });
    expect(Object.keys(hdrs).sort()).toEqual(['X-Pig-Node', 'X-Pig-Nonce', 'X-Pig-Sig', 'X-Pig-Ts']);

    expect(verifySignedHeaders(remoteB, hdrs, 'POST', pathUrl, rawBody, { required: true })).toEqual({ ok: true, nodeId: 'node_hdr_A' });
    // Same headers replayed -> rejected.
    const replayVerdict = verifySignedHeaders(remoteB, hdrs, 'POST', pathUrl, rawBody, { required: true });
    expect(replayVerdict.ok).toBe(false);
    expect(replayVerdict.reason).toContain('replay');

    // Fresh nonce with tampered body -> signature_invalid.
    const hdrs2 = signRequestHeaders(remoteA, pathUrl, body, { method: 'POST' });
    expect(verifySignedHeaders(remoteB, hdrs2, 'POST', pathUrl, JSON.stringify({ capabilityId: 'evil' }), { required: true }).reason).toBe('signature_invalid');
    // Missing headers behavior with required flag.
    expect(verifySignedHeaders(remoteB, {}, 'POST', pathUrl, rawBody, { required: true }).ok).toBe(false);
    expect(verifySignedHeaders(remoteB, {}, 'POST', pathUrl, rawBody, { required: false }).ok).toBe(true);
  });
});

describe('Tailscale real detection & LanDiscovery real UDP discovery', () => {
  it('detectTailscale returns real structure and official guidance without fake IPs when absent', () => {
    const r = detectTailscale();
    expect(typeof r.installed).toBe('boolean');
    expect(typeof r.running).toBe('boolean');
    expect(Array.isArray(r.selfIps)).toBe(true);
    expect(Array.isArray(r.peers)).toBe(true);
    expect(typeof r.guidance).toBe('string');
    expect(r.guidance.length).toBeGreaterThan(10);
    if (!r.installed) {
      expect(r.selfIps).toEqual([]);
      expect(r.guidance).toContain('https://tailscale.com/download');
      expect(r.guidance).toContain('tailscale up');
    }
  });

  it('two LanDiscovery instances on different UDP ports discover each other via multicast or broadcast', async () => {
    const kp = keyPair();
    const p1 = await getFreePort();
    const p2 = await getFreePort();
    const dir = tmpDir('pig-lan-');
    void dir;

    const runPair = async (mode: 'multicast' | 'broadcast'): Promise<{ ok: boolean; stop: () => Promise<void> }> => {
      const seenA: any[] = [];
      const seenB: any[] = [];
      const base = {
        targetPorts: [p1, p2],
        intervalMs: 400,
        peerTtlMs: 60_000,
        emitIntervalMs: 400,
      };
      const a = new LanDiscovery({
        ...base,
        nodeId: 'node_lan_disc_A',
        endpointUrl: 'http://192.168.1.10:17890',
        pubKeyPem: kp.publicKeyPem,
        port: p1,
        ...(mode === 'multicast'
          ? { multicastAddress: '239.255.42.99', broadcastAddresses: [] }
          : { broadcastAddresses: ['127.255.255.255'] }),
        onPeer: (p) => seenA.push(p),
      });
      const b = new LanDiscovery({
        ...base,
        nodeId: 'node_lan_disc_B',
        endpointUrl: 'http://192.168.1.11:17891',
        pubKeyPem: kp.publicKeyPem,
        port: p2,
        ...(mode === 'multicast'
          ? { multicastAddress: '239.255.42.99', broadcastAddresses: [] }
          : { broadcastAddresses: ['127.255.255.255'] }),
        onPeer: (p) => seenB.push(p),
      });
      await a.start();
      await b.start();
      const found = await waitFor(
        () => (seenA.some((p) => p.nodeId === 'node_lan_disc_B') && seenB.some((p) => p.nodeId === 'node_lan_disc_A')),
        4500,
      );
      const stop = async () => { await a.stop(); await b.stop(); };
      if (found) {
        const bPeer = seenA.find((p) => p.nodeId === 'node_lan_disc_B');
        expect(bPeer.endpointUrl).toBe('http://192.168.1.11:17891');
        expect(bPeer.pubKeyPem).toBe(kp.publicKeyPem);
        expect(typeof bPeer.lastSeen).toBe('number');
        // Dedup cache: repeated beacons do not create duplicate entries in getPeers().
        expect(a.getPeers().filter((p) => p.nodeId === 'node_lan_disc_B')).toHaveLength(1);
      }
      return { ok: found, stop };
    };

    // Windows loopback multicast may be filtered depending on NIC/firewall; fall back to loopback subnet broadcast.
    // Both paths exercise real UDP sockets, memberships and beacon serialization (never mock callbacks).
    const mc = await runPair('multicast');
    if (!mc.ok) {
      await mc.stop();
      const bc = await runPair('broadcast');
      if (!bc.ok) await bc.stop();
      expect(bc.ok).toBe(true);
      await bc.stop();
    } else {
      await mc.stop();
    }
  });
});

describe('SetupCore environment, mobile guidance, vault identity and autostart', () => {
  it('checkEnvironment includes termux/termuxApi/adb without breaking readiness and mobileBootstrapGuidance has real commands', () => {
    const setup = new SetupCore({});
    const env = setup.checkEnvironment();
    expect(env.ok).toBe(true);
    for (const name of ['termux', 'termuxApi', 'adb']) {
      const item = env.checks.find((c) => c.name === name);
      expect(item).toBeTruthy();
      expect(typeof item!.ok).toBe('boolean');
      expect(typeof item!.detail).toBe('string');
    }
    const g: any = setup.mobileBootstrapGuidance();
    expect(g.executed).toBe(false);
    expect(JSON.stringify(g.termuxApi.signatureCheckCommands)).toContain('apksigner verify --print-certs');
    const cmds = g.adbKeepAlive.commands.map((c: any) => c.cmd).join('\n');
    expect(cmds).toContain('settings put global stay_on_while_plugged_in 3');
    expect(cmds).toContain('dumpsys deviceidle whitelist');
  });

  it('loadOrCreateVaultIdentity persists to real CredentialVault and reuses keypair and mirrors node-identity.json', async () => {
    const dir = tmpDir('pig-vault-id-');
    const vaultDir = path.join(dir, 'vault');
    const vault = new CredentialVault({ dir: vaultDir, protection: 'file_key' });
    const first = loadOrCreateVaultIdentity(vault, dir);
    expect(first.privateKeyPem).toContain('PRIVATE KEY');
    expect(first.source).toBe('generated');
    const second = loadOrCreateVaultIdentity(vault, dir);
    expect(second.privateKeyPem).toBe(first.privateKeyPem);
    expect(second.publicKeyPem).toBe(first.publicKeyPem);
    expect(second.source).toBe('vault');

    const mirrored = JSON.parse(fs.readFileSync(path.join(dir, 'node-identity.json'), 'utf8'));
    expect(mirrored.publicKeyPem).toBe(first.publicKeyPem);
    expect(mirrored.privateKeyPem).toBe(first.privateKeyPem);

    // SetupCore method shares the exact same identity and runInit writes no PEM into config.
    const setup = new SetupCore({ vault });
    const viaSetup = setup.ensureNodeIdentity();
    expect(viaSetup.publicKeyPem).toBe(first.publicKeyPem);
    const initRes = await setup.runInit({ dataDir: dir });
    expect(initRes.ok).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'pig.config.json'), 'utf8')).not.toContain('PRIVATE KEY');
  });

  it('installAutostart dry-run returns commands and unit/plist preview without applying changes on Windows', () => {
    const dir = tmpDir('pig-autostart-');
    const setup = new SetupCore({});
    const dry = setup.installAutostart({ dataDir: dir });
    expect(dry.dryRun).toBe(true);
    expect(dry.applied).toBe(false);
  });
});
