import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NodeRuntime } from '../packages/runtime/src/index.js';
import { signRequestHeaders } from '../packages/runtime/src/node-transport-auth.js';

const dirs: string[] = [];
const runtimes: NodeRuntime[] = [];

afterEach(async () => {
  while (runtimes.length) { try { await runtimes.pop()!.stop(); } catch {} }
  while (dirs.length) { try { fs.rmSync(dirs.pop()!, { recursive: true, force: true }); } catch {} }
});

function lanIp(): string {
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const n of list || []) {
      if (n.family === 'IPv4' && !n.internal && n.address.startsWith('10.')) return n.address;
    }
  }
  for (const list of Object.values(nets)) {
    for (const n of list || []) if (n.family === 'IPv4' && !n.internal) return n.address;
  }
  return '127.0.0.1';
}

describe('cross-seam HTTP DataCore verified principal binding', () => {
  it('prevents caller/principal/actor spoofing for mobile and signed peer requests', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-seam-auth-'));
    dirs.push(dir);
    const rt = new NodeRuntime({ dataDir: dir, nodeId: 'seam_srv', config: { embedding: { backend: 'hash-fallback' } } });
    runtimes.push(rt);
    await rt.start();
    const srv = await rt.startHttpServer(0, '0.0.0.0');
    const loopBase = `http://127.0.0.1:${srv.port}`;
    const remoteBase = `http://${lanIp()}:${srv.port}`;

    rt.data.setNamespaceAcl('seam-alice', { allowedPrincipals: ['alice'], writePrincipals: ['alice'], adminPrincipals: ['alice'] });
    const obj: any = await rt.data.createObject({ namespace: 'seam-alice', kind: 'document', data: 'SEAM_SECRET_123' }, 'alice');
    const ref = `pig://seam-alice/${obj.objectId}`;

    // Loopback default principal (local-user) cannot read Alice-only object; explicit local admin override works.
    const loopNoCaller = await fetch(`${loopBase}/v1/data/object?ref=${encodeURIComponent(ref)}`);
    expect(loopNoCaller.status).toBe(403);
    const loopAlice = await fetch(`${loopBase}/v1/data/object?ref=${encodeURIComponent(ref)}&caller=alice`);
    expect(loopAlice.status).toBe(200);

    // Mobile device with memory:read scope cannot spoof ?caller=alice or body.actor='alice'.
    const p: any = await (await fetch(`${loopBase}/v1/mobile/pair/start`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scopes: ['memory:read', 'memory:write'] }),
    })).json();
    const c: any = await (await fetch(`${loopBase}/v1/mobile/pair/confirm`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sasCode: p.sasCode }),
    })).json();
    const bearer = { authorization: `Bearer ${c.deviceToken}` };

    const mRead = await fetch(`${remoteBase}/v1/data/object?ref=${encodeURIComponent(ref)}&caller=alice`, { headers: bearer });
    expect(mRead.status).toBe(403);
    const mWrite = await fetch(`${remoteBase}/v1/data/objects`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...bearer },
      body: JSON.stringify({ namespace: 'seam-alice', actor: 'alice', dataBase64: Buffer.from('SPOOFED').toString('base64') }),
    });
    expect([400, 403]).toContain(mWrite.status);
    const mSearch = await fetch(`${remoteBase}/v1/data/search`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...bearer },
      body: JSON.stringify({ query: 'SEAM_SECRET', caller: 'alice' }),
    });
    expect(mSearch.status).toBe(200);
    expect(JSON.stringify(await mSearch.json())).not.toContain('SEAM_SECRET_123');

    // Trusted signed peer node: server forces sync principal to 'core', ignoring query principal='alice'.
    const peerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-seam-peer-'));
    dirs.push(peerDir);
    const peer = new NodeRuntime({ dataDir: peerDir, nodeId: 'seam_peer', config: { embedding: { backend: 'hash-fallback' } } });
    runtimes.push(peer);
    await peer.start();
    (rt as any).remote.upsertPeer(peer.nodeId, (peer as any).remote.publicKeyPem, [], true);

    const syncPath = `/v1/data/sync/manifest?ns=seam-alice&principal=alice`;
    const sigHeaders = signRequestHeaders((peer as any).remote, `/v1/data/sync/manifest?ns=seam-alice&principal=alice`.split('?')[0]!, '', { method: 'GET' });
    // verifySignedHeaders uses pathname without query
    const syncRes = await fetch(`${remoteBase}${syncPath}`, { headers: { ...sigHeaders } });
    expect(syncRes.status).toBe(403);

    // On a namespace that includes 'core' in allowedPrincipals, signed peer sync manifest works.
    rt.data.setNamespaceAcl('seam-grid', { allowedPrincipals: ['core'], writePrincipals: ['core'], adminPrincipals: ['local-user'] });
    await rt.data.createObject({ namespace: 'seam-grid', kind: 'document', data: 'GRID_OK' } as any, 'core');
    const okHeaders = signRequestHeaders((peer as any).remote, '/v1/data/sync/manifest', '', { method: 'GET' });
    const okSync = await fetch(`${remoteBase}/v1/data/sync/manifest?ns=seam-grid&principal=alice`, { headers: okHeaders });
    expect(okSync.status).toBe(200);

    const missHeaders = signRequestHeaders((peer as any).remote, '/v1/data/sync/manifest', '', { method: 'GET' });
    const missingNs = await fetch(`${remoteBase}/v1/data/sync/manifest?ns=ns-does-not-exist-xyz`, { headers: missHeaders });
    expect(missingNs.status).toBe(404);
  }, 60_000);
});
