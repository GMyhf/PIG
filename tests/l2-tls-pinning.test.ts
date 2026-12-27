import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';
import { deriveNodeTlsCertificate, verifyNodeCertMatchesIdentity } from '../packages/runtime/src/node-tls-identity.js';
import { H2RpcClient } from '@pig/protocol';

function nonLoopbackIp(): string | null {
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const n of list || []) {
      if (n.family === 'IPv4' && !n.internal) return n.address;
    }
  }
  return null;
}

const rts: NodeRuntime[] = [];
afterEach(async () => {
  while (rts.length) {
    const rt = rts.pop()!;
    try { await rt.stop(); } catch { /* ignore */ }
    try { fs.rmSync(rt.dataDir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* ignore */ }
  }
});

function makeRt(): NodeRuntime {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-l2tls-'));
  const rt = new NodeRuntime({ dataDir: dir });
  rts.push(rt);
  return rt;
}

describe('P0-1 L2 TLS encryption + SAS identity pinning', () => {
  it('derives deterministic Ed25519 X509 cert bound to node identity key', () => {
    const kp = crypto.generateKeyPairSync('ed25519');
    const pub = kp.publicKey.export({ format: 'pem', type: 'spki' }).toString();
    const priv = kp.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
    const a = deriveNodeTlsCertificate(pub, priv);
    const b = deriveNodeTlsCertificate(pub, priv);
    expect(a.certPem).toBe(b.certPem);
    expect(verifyNodeCertMatchesIdentity(a.certPem, pub).ok).toBe(true);
    const otherPub = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' }).toString();
    expect(verifyNodeCertMatchesIdentity(a.certPem, otherPub).ok).toBe(false);
  });

  it('defaults non-loopback L2 to TLS, serves cross-node calls over h2s://, rejects unpinned and wrong-key peers', async () => {
    const ip = nonLoopbackIp() || '127.0.0.1';
    const rtA = makeRt();
    const rtB = makeRt();

    const l2B = await rtB.startL2RpcServer(0, '0.0.0.0');
    expect(l2B.tls).toBe(true);
    expect(l2B.url.startsWith('https://')).toBe(true);
    expect(l2B.l2Url.startsWith('h2s://')).toBe(true);

    rtB.registerCapability({
      capabilityId: 'l2.tls.probe', riskClass: 'read_only',
      handler: async () => ({ ok: true, servedBy: rtB.nodeId, transport: 'l2-tls' }),
    } as any);

    const l2Url = `h2s://${ip}:${l2B.port}`;
    // Real SAS pairing is mutual: A trusts B and B trusts A
    (rtA.remote as any).upsertPeer(rtB.nodeId, rtB.getNodeTlsCertificate().publicKeyPem, [l2Url], true);
    (rtB.remote as any).upsertPeer(rtA.nodeId, rtA.getNodeTlsCertificate().publicKeyPem, [l2Url], true);
    (rtA.capabilities as any).register({
      capabilityId: 'l2.tls.probe', nodeId: rtB.nodeId, endpointUrl: l2Url, riskClass: 'read_only',
      handler: async () => { throw new Error('should route remote over L2'); },
    });

    const res = await (rtA.gateway as any).invoke('l2.tls.probe', {}, { targetNodeId: rtB.nodeId, riskClass: 'read_only', timeoutMs: 15_000 });
    expect(res).toMatchObject({ ok: true, servedBy: rtB.nodeId, transport: 'l2-tls' });

    // Plaintext h2c to the TLS L2 port must fail
    const plainClient = new H2RpcClient(`http://${ip}:${l2B.port}`, { timeoutMs: 2500 });
    await expect(plainClient.rpc('health', {})).rejects.toBeTruthy();
    plainClient.close?.();

    // Un-trusted nodeId (no SAS peer record) must be refused before connecting
    const rtC = makeRt();
    (rtC.capabilities as any).register({
      capabilityId: 'l2.tls.probe', nodeId: rtB.nodeId, endpointUrl: l2Url, riskClass: 'read_only',
      handler: async () => ({}),
    });
    await expect((rtC.gateway as any).invoke('l2.tls.probe', {}, { targetNodeId: rtB.nodeId, riskClass: 'read_only' }))
      .rejects.toSatisfy((e: any) => e?.code === 'PIG_FORBIDDEN' || /互信|SAS/.test(String(e?.message || '')));

    // Wrong SAS peer public key (MITM cert substitution) must be refused
    const rtD = makeRt();
    const wrongPub = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' }).toString();
    (rtD.remote as any).upsertPeer(rtB.nodeId, wrongPub, [l2Url], true);
    (rtD.capabilities as any).register({
      capabilityId: 'l2.tls.probe', nodeId: rtB.nodeId, endpointUrl: l2Url, riskClass: 'read_only',
      handler: async () => ({}),
    });
    await expect((rtD.gateway as any).invoke('l2.tls.probe', {}, { targetNodeId: rtB.nodeId, riskClass: 'read_only' }))
      .rejects.toMatchObject({ code: 'PIG_FORBIDDEN' });
  }, 45_000);
});
