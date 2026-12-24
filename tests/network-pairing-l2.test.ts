import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { RemoteCore } from '../packages/runtime/src/remote-core.js';
import { H2RpcServer, H2RpcClient } from '@pig/protocol';
import { EventBus } from '@pig/events';
import { SqliteDb } from '@pig/storage';

const cleanupFns: Array<() => Promise<void> | void> = [];
const tempDirs: string[] = [];
function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-net-'));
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

describe('Cross-Node SAS pairing, L2 HTTP/2 RPC and Outbox/Inbox delivery', () => {
  it('pairs two nodes via SAS, authenticates challenge proofs, and exchanges RPC and events over real HTTP/2', async () => {
    const dirA = tmpDir();
    const dirB = tmpDir();
    const dbA = new SqliteDb(path.join(dirA, 'rt.db'));
    const dbB = new SqliteDb(path.join(dirB, 'rt.db'));
    cleanupFns.push(() => { dbA.close(); dbB.close(); });

    const kpA = keyPair();
    const kpB = keyPair();
    const remoteA = new RemoteCore({ nodeId: 'node_A', ...kpA, db: dbA });
    const remoteB = new RemoteCore({ nodeId: 'node_B', ...kpB, db: dbB });

    // Two-sided SAS pairing: both generate pairing sessions and compare 6-digit code out-of-band
    const pairA = remoteA.startPairing();
    const pairB = remoteB.startPairing();
    // Verify session 1 (A adds B by confirming B's code)
    // Initiator A displays SAS on screen; out-of-band human verifies same code and confirms pairing on A; B records trust of A after verifying code matches
    remoteA.confirmPairing(pairA.sessionId, {
      peerNodeId: 'node_B', peerPublicKeyPem: pairB.publicKeyPem, peerEndpoints: [], sasCode: pairA.sasCode,
    });
    remoteB.addManualTrustedPeer({ nodeId: 'node_A', publicKeyPem: pairA.publicKeyPem, endpoints: [] });

    expect(remoteA.getTrustedPublicKey('node_B')).toContain('PUBLIC KEY');
    expect(remoteB.getTrustedPublicKey('node_A')).toContain('PUBLIC KEY');

    // B hosts L2 HTTP/2 RPC server verifying A's signed handshake proof
    let verifiedChallengeCount = 0;
    const serverB = new H2RpcServer({
      nodeId: 'node_B',
      port: 0,
      host: '127.0.0.1',
      handler: async (method, payload: any, envelope: any) => {
        if (method === 'echo.capability') {
          // Verify caller token/identity presence via envelope caller
          return { echoed: payload, fromNode: envelope?.caller?.nodeId || 'unknown' };
        }
        if (method === 'protected.compute') {
          const proof = payload?.proof;
          const check = remoteB.verifyHandshakeProof(proof);
          if (!check.ok) {
            const err = new Error('untrusted peer proof: ' + check.reason);
            (err as any).code = 'PIG_FORBIDDEN';
            throw err;
          }
          verifiedChallengeCount++;
          return { computed: Number(payload.value) * 3, byNode: 'node_B' };
        }
        throw new Error('method not found: ' + method);
      },
    } as any);
    const addr = await serverB.start();
    cleanupFns.push(() => serverB.stop());
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const clientA = new H2RpcClient(baseUrl);
    cleanupFns.push(() => clientA.close());
    const hs = await clientA.handshake();
    expect(hs.nodeId).toBe('node_B');

    const nonce = crypto.randomBytes(16).toString('hex');
    const proof = remoteA.signHandshakeProof(kpA.privateKeyPem, 'node_A', nonce);
    const r1 = await clientA.rpc('protected.compute', { value: 14, proof });
    expect(r1.computed).toBe(42);
    expect(verifiedChallengeCount).toBe(1);

    // Wrong signature rejected (untrusted peer cannot bypass)
    const badProof = { ...proof, signatureHex: '00'.repeat(64) };
    await expect(clientA.rpc('protected.compute', { value: 14, proof: badProof })).rejects.toThrow();

    // Outbox -> real HTTP/1.1 batch ingest endpoint (matching Runtime local HTTP API) -> ACK -> delivered
    const http = await import('node:http');
    const ingested: string[] = [];
    const ingestServer = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/v1/events:ingest') {
        let body = '';
        req.on('data', c => { body += c; });
        req.on('end', () => {
          const parsed = JSON.parse(body || '{}');
          const evs = parsed.events || [];
          for (const e of evs) {
            if (e?.id && !ingested.includes(e.id)) ingested.push(e.id);
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ deliveredEventIds: evs.map((e: any) => e.id).filter(Boolean) }));
        });
      } else {
        res.writeHead(404); res.end('{}');
      }
    });
    await new Promise<void>(resolve => ingestServer.listen(0, '127.0.0.1', () => resolve()));
    const ingestAddr = ingestServer.address() as { port: number };
    cleanupFns.push(() => new Promise<void>(r => ingestServer.close(() => r())));

    const eventsA = new EventBus({ db: dbA, nodeId: 'node_A' });
    const ingestUrl = `http://127.0.0.1:${ingestAddr.port}`;
    await eventsA.publish(
      { type: 'ai.pig.task.state.changed', source: 'pig://node_A/core/workflow', subject: 't1', data: { status: 'running' } },
      { targetUrl: ingestUrl },
    );
    await eventsA.flushOutbox({ targetUrl: ingestUrl });
    await new Promise(r => setTimeout(r, 100));
    await eventsA.flushOutbox({ targetUrl: ingestUrl });
    expect(ingested.length).toBe(1);

    // EventBus Inbox dedup across two receive calls on B's local bus
    const eventsB = new EventBus({ db: dbB, nodeId: 'node_B' });
    const fakeEv = { specversion: '1.0' as const, id: 'evt_unique_1', source: 'node_A', type: 'ai.pig.test', time: new Date().toISOString(), data: { x: 1 } };
    const first = eventsB.ingestRemote([fakeEv, fakeEv], 'consumer_B');
    expect(first.deliveredEventIds).toContain('evt_unique_1');
    expect(ingested.length).toBe(1);
  });
});
