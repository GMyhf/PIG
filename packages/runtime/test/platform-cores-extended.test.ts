import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { PetOrchestrator, CameraManager } from '../src/pet-camera-core.js';
import { SearchCore } from '../src/search-core.js';
import { RemoteCore } from '../src/remote-core.js';
import { ChatCore } from '../src/chat-core.js';
import { MemoryCore } from '@pig/memory-core';
import { SqliteDb } from '@pig/storage';

const dirs: string[] = [];
const cleanupFns: Array<() => void> = [];
afterEach(() => {
  while (cleanupFns.length) { try { cleanupFns.pop()!(); } catch { /* ignore */ } }
  while (dirs.length) { try { fs.rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ } }
});
function tmpDir(p = 'pig-plat-ext-'): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), p));
  dirs.push(d);
  return d;
}

describe('Extended safety and resilience contracts for platform cores', () => {
  it('PetOrchestrator: hardware motion requires permission and clamps speed <= 0.6 / force <= 0.5', async () => {
    const motions: any[] = [];
    const adapter: any = { motion: { play: async (m: any) => { motions.push(m); } }, state: { report: async () => {} } };

    const unauth = new PetOrchestrator({ adapter, hardwareAuthorized: false });
    await expect(unauth.playMotion({ action: 'spin', speed: 1, force: 1, hardware: true })).rejects.toThrow();
    expect(motions.length).toBe(0);

    // Software/visual motion without hardware flag clamps and executes
    const soft = await unauth.playMotion({ action: 'wiggle', speed: 5, force: -2 });
    expect(soft).toMatchObject({ executed: true, speed: 0.6, force: 0 });
    expect(motions[0]).toMatchObject({ speed: 0.6, force: 0 });

    // Policy deny/require_approval blocks hardware motion even when instance flag true
    const denyPolicy = { authorize: async () => ({ decision: 'require_approval', allowed: false }) };
    const gated = new PetOrchestrator({ adapter, policy: denyPolicy, hardwareAuthorized: true });
    await expect(gated.playMotion({ action: 'push', hardware: true })).rejects.toThrow('pet.hardware.motion');
    expect(motions.length).toBe(1); // not called by gated attempt

    // Authorized hardware motion clamps speed 99 -> 0.6 and force 99 -> 0.5
    const allowPolicy = { authorize: async () => ({ decision: 'policy_allow', allowed: true }) };
    const hw = new PetOrchestrator({ adapter, policy: allowPolicy });
    const r = await hw.playMotion({ action: 'roll', speed: 99, force: 99, hardware: true });
    expect(r).toMatchObject({ executed: true, speed: 0.6, force: 0.5 });
    expect(motions[motions.length - 1]).toMatchObject({ speed: 0.6, force: 0.5 });
  });

  it('CameraManager: privacy indicator, bounded ring buffer, explicit-authorized snapshot and post-stop guard', () => {
    const outDir = tmpDir('pig-cam-out-');
    const cam = new CameraManager({ maxBufferFrames: 5 });
    const indEvents: any[] = [];
    cam.onIndicatorChange(e => indEvents.push(e));

    const sid = cam.startCapture({ source: 'laptop-cam', purpose: 'study-note', authorized: true, userInitiated: true });
    expect(cam.getIndicatorState().active).toBe(true);
    expect(indEvents[indEvents.length - 1].sources).toContain('laptop-cam');

    for (let i = 1; i <= 12; i++) {
      const r = cam.pushFrame(sid, Buffer.from(`FRAME_${i}`), { seq: i });
      expect(r.buffered).toBeLessThanOrEqual(5);
    }

    // Unauthorized persistence forbidden even though frames are in memory
    expect(() => cam.saveSnapshot(sid, outDir, { fileName: 'no-auth.bin' })).toThrow();
    expect(fs.existsSync(path.join(outDir, 'no-auth.bin'))).toBe(false);

    // Authorized snapshot saves the LATEST frame (ring buffer evicted old frames)
    const snap = cam.saveSnapshot(sid, outDir, { authorized: true, fileName: 'latest.bin' });
    expect(fs.readFileSync(snap.filePath, 'utf8')).toBe('FRAME_12');

    cam.stopCapture(sid);
    expect(cam.getIndicatorState().active).toBe(false);
    expect(() => cam.pushFrame(sid, Buffer.from('late'))).toThrow();
  });

  it('SearchCore: merges memory results, labels provisional items, and degrades on source failure/timeout', async () => {
    const dir = tmpDir('pig-search-ext-');
    const db = new SqliteDb(path.join(dir, 'm.db'));
    const mem = new MemoryCore({ db, nodeId: 'n_search' });
    cleanupFns.push(() => { try { mem.close(); } catch { /* ignore */ } try { db.close(); } catch { /* ignore */ } });

    // Confirmed fact and provisional inference
    await mem.propose({ body: '冷原子物理需要超高真空环境', kind: 'fact', sourceKind: 'user_stated' });
    const inf = await mem.propose({ body: '用户可能对冷原子玻色子统计感兴趣', kind: 'preference', sourceKind: 'inferred' });
    expect(inf.status).toBe('committed');

    const search = new SearchCore({
      memory: mem,
      dataCore: { search: async () => { throw new Error('index temporarily offline'); } },
      connectorSearch: [{
        sourceId: 'slow-campus',
        search: async () => { await new Promise(r => setTimeout(r, 4000)); return []; },
      }],
      timeoutMs: 120,
    });

    const t0 = Date.now();
    const res = await search.search({ query: '冷原子', sources: ['memory', 'knowledge', 'connector'], limit: 10 });
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(1500); // timeout budget enforced, never waits 4s
    expect(res.sourcesQueried).toBeTruthy();
    expect(res.failedSources.some(f => f.source === 'knowledge')).toBe(true);
    expect(res.failedSources.some(f => f.source === 'slow-campus')).toBe(true);

    const memHits = res.results.filter(r => r.source === 'memory');
    expect(memHits.length).toBeGreaterThanOrEqual(1);
    // Provisional items if present must carry [未确认假设] label
    for (const h of memHits) {
      if (h.metadata?.maturity === 'provisional') expect(h.metadata.label).toBe('[未确认假设]');
    }
  }, 15000);

  it('RemoteCore: handshake proof enforces trust store, +/-120s time window, signature integrity and removal', () => {
    const dir = tmpDir('pig-remote-ext-');
    const db = new SqliteDb(path.join(dir, 'r.db'));
    cleanupFns.push(() => { try { db.close(); } catch { /* ignore */ } });
    const kA = crypto.generateKeyPairSync('ed25519');
    const kB = crypto.generateKeyPairSync('ed25519');
    const toPem = (k: any) => k.export({ type: 'spki', format: 'pem' }).toString();
    const toPriv = (k: any) => k.export({ type: 'pkcs8', format: 'pem' }).toString();

    const b = new RemoteCore({ nodeId: 'node_b', publicKeyPem: toPem(kB.publicKey), privateKeyPem: toPriv(kB.privateKey), db });
    // Untrusted peer rejected even with valid signature
    const freshProof = b.signHandshakeProof(toPriv(kA.privateKey), 'node_a', 'nonce-123');
    expect(b.verifyHandshakeProof(freshProof)).toEqual({ ok: false, reason: 'peer_not_in_trust_store' });

    b.addManualTrustedPeer({ nodeId: 'node_a', publicKeyPem: toPem(kA.publicKey) });
    expect(b.verifyHandshakeProof(freshProof).ok).toBe(true);

    // Stale timestamp (>120s) rejected as replay window even if properly signed
    const staleTs = new Date(Date.now() - 5 * 60_000).toISOString();
    const staleProof = b.signHandshakeProof(toPriv(kA.privateKey), 'node_a', 'nonce-old', staleTs);
    expect(b.verifyHandshakeProof(staleProof).reason).toBe('timestamp_out_of_window_or_replay');

    // Tampered payload rejected by Ed25519
    const tampered = { ...freshProof, nonce: 'attacker-changed-nonce' };
    expect(b.verifyHandshakeProof(tampered).reason).toBe('signature_invalid');

    // Peer removal revokes verification immediately
    b.removePeer('node_a');
    expect(b.verifyHandshakeProof(freshProof).ok).toBe(false);
  });

  it('ChatCore: thread history order/limit and archive metadata persistence', () => {
    const dir = tmpDir('pig-chat-ext-');
    const chat = new ChatCore({ dataDir: dir });
    cleanupFns.push(() => chat.close());
    const tid = chat.createThread({ title: '物理学习讨论' });
    chat.setPersona(tid, 'physics-tutor', '你是严谨的物理助教');
    for (let i = 1; i <= 6; i++) {
      chat.appendMessage({ threadId: tid, role: i % 2 === 1 ? 'user' : 'assistant', content: `第${i}条关于量子力学的消息` });
    }
    const hist = chat.getHistory(tid, 3);
    expect(hist.length).toBe(3);
    expect(hist.map(m => m.content)).toEqual([
      '第4条关于量子力学的消息',
      '第5条关于量子力学的消息',
      '第6条关于量子力学的消息',
    ]);
    const arch = chat.archiveThread(tid);
    expect(arch.ok).toBe(true);
    expect(arch.messageCount).toBe(6);
    const threads = chat.listThreads();
    expect(threads.length).toBeGreaterThanOrEqual(1);
  });
});
