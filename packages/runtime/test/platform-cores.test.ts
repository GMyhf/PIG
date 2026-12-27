import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { SetupCore } from '../src/setup-core.js';
import { RemoteCore } from '../src/remote-core.js';
import { SearchCore } from '../src/search-core.js';
import { ChatCore } from '../src/chat-core.js';
import { AnalysisCore } from '../src/analysis-core.js';
import { PetOrchestrator, SoftwarePetAdapter, CameraManager } from '../src/pet-camera-core.js';
import { SqliteDb } from '@pig/storage';

const tempDirs: string[] = [];
function tmpDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}
afterEach(() => {
  while (tempDirs.length) {
    try { fs.rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function makeKeyPair() {
  const p = crypto.generateKeyPairSync('ed25519');
  return {
    publicKeyPem: p.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: p.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

describe('SetupCore', () => {
  it('initializes data dir and secret-free config, environment check passes', async () => {
    const dir = tmpDir('pig-setup-');
    const secrets = new Map<string, any>();
    const vault = { putSecret: (v: any, o: any) => { secrets.set(o.credentialRef, v); }, getSecret: (r: string) => { if (!secrets.has(r)) throw new Error('not found'); return secrets.get(r); } };
    const setup = new SetupCore({ nodeId: 'node_test_setup', vault });
    const rep = await setup.runInit({ dataDir: dir });
    expect(rep.ok).toBe(true);
    const cfgText = fs.readFileSync(path.join(dir, 'pig.config.json'), 'utf8');
    expect(cfgText).not.toContain('PRIVATE KEY');
    expect(cfgText).toContain('node-identity');
    const env = setup.checkEnvironment();
    expect(env.ok).toBe(true);
    expect(env.checks.find(c => c.name === 'node_sqlite_fts5')?.ok).toBe(true);
    const dry = setup.installAutostart({ dataDir: dir });
    expect(dry.dryRun).toBe(true);
  });
  it('strips pre-existing plaintext secrets on init (atomic config write)', async () => {
    const dir = tmpDir('pig-setup-secret-');
    fs.writeFileSync(path.join(dir, 'pig.config.json'), JSON.stringify({ nodeId: 'n1', apiKey: 'sk-plain-secret-abc', nested: { password: 'pw123' } }));
    const setup = new SetupCore({});
    await setup.runInit({ dataDir: dir });
    const txt = fs.readFileSync(path.join(dir, 'pig.config.json'), 'utf8');
    expect(txt).not.toContain('sk-plain-secret-abc');
    expect(txt).not.toContain('pw123');
  });
});


describe('RemoteCore SAS pairing and handshake proof', () => {
  it('enforces SAS code and Ed25519 handshake signature with timestamp window', () => {
    const dir = tmpDir('pig-remote-');
    const kpA = makeKeyPair();
    const kpB = makeKeyPair();
    const db = new SqliteDb(path.join(dir, 'remote.db'));
    const a = new RemoteCore({ nodeId: 'nodeA', ...kpA, db });
    const s = a.startPairing();
    expect(s.sasCode).toMatch(/^\d{6}$/);
    expect(() => a.confirmPairing(s.sessionId, { peerNodeId: 'nodeB', peerPublicKeyPem: kpB.publicKeyPem, sasCode: 'wrong-code' })).toThrow();
    const ok = a.confirmPairing(s.sessionId, { peerNodeId: 'nodeB', peerPublicKeyPem: kpB.publicKeyPem, sasCode: s.sasCode });
    expect(ok.ok).toBe(true);
    const proof = a.signHandshakeProof(kpB.privateKeyPem, 'nodeB', 'nonce-1');
    expect(a.verifyHandshakeProof(proof).ok).toBe(true);
    expect(a.verifyHandshakeProof({ ...proof, timestamp: new Date(Date.now() - 10 * 60_000).toISOString() }).ok).toBe(false);
    db.close();
  });
});

describe('SearchCore cross-source orchestration', () => {
  it('merges and deduplicates across sources with graceful source failure isolation', async () => {
    const search = new SearchCore({
      dataCore: { search: async () => [{ objectId: 'o1', namespace: 'research', title: 'Cold Atoms', text: 'cold atom physics' }] },
      memory: { query: async () => [
        { memoryId: 'm1', summary: 'Cold Atoms', body: 'cold atom physics', score: 0.8, rev: 1 },
        { memoryId: 'm2', body: '量子光学笔记', score: 0.5, maturity: 'provisional', rev: 1 },
      ] },
      connectorSearch: [{ sourceId: 'broken', search: async () => { throw new Error('connector offline'); } }],
    });
    const res = await search.search({ query: 'cold atom' });
    expect(res.failedSources.length).toBe(1);
    expect(res.results.length).toBeGreaterThanOrEqual(2);
    expect(res.results.some(r => r.alsoFrom && r.alsoFrom.includes('memory'))).toBe(true);
  });
});

describe('ChatCore archival & context refs', () => {
  it('archives messages to Data Core and publishes session archived event', () => {
    const dir = tmpDir('pig-chat-');
    const db = new SqliteDb(path.join(dir, 'rt.db'));
    const events: any[] = [];
    let counter = 0;
    const dataCore = {
      createObject: (input: any) => {
        counter++;
        return { objectId: `obj_${counter}`, namespace: input.namespace, headVersionId: 'sha256:' + String(counter).padStart(64, '0') };
      },
    };
    const chat = new ChatCore({ db, dataCore, events: { publish: (e: any) => events.push(e) } });
    const th = chat.createThread({ title: '物理讨论' });
    chat.appendMessage({ threadId: th, role: 'user', content: '你好，讲下冷原子' });
    chat.appendMessage({ threadId: th, role: 'assistant', content: '冷原子是...' });
    const refs = chat.getContextRefs(th);
    expect(refs.length).toBe(2);
    expect(refs[0]).toMatch(/^pig:\/\/sessions\//);
    const arch = chat.archiveThread(th);
    expect(arch.ok).toBe(true);
    expect(events.some(e => e.type === 'ai.pig.session.archived')).toBe(true);
    db.close();
  });
});

describe('AnalysisCore deterministic offline profile', () => {
  it('produces valid profile offline without executing tools and marks sensitive DataFlow', async () => {
    const core = new AnalysisCore();
    const p = await core.analyzeRequirement('把这段会议录音做离线语音转写并建立向量索引');
    expect(p.computeClass).toBe('npu_opt');
    expect(p.requiredCapabilities).toContain('ai.pig.asr.transcribe');
    expect(p.dataFlow).toBe('owned_nodes_only');
    expect(p.sensitivityLevel).toBe(2);
    expect(p.source).toBe('deterministic_fallback');
  });
});

describe('PetOrchestrator & CameraManager safety boundaries', () => {
  it('enforces hardware motion permission/speed cap and camera default in-memory privacy', async () => {
    const adapter = new SoftwarePetAdapter();
    const pet = new PetOrchestrator({ adapter });
    await expect(pet.playMotion({ action: 'spin', speed: 0.99, hardware: true })).rejects.toThrow();
    const ok = await pet.playMotion({ action: 'wag', speed: 0.99, force: 0.99 });
    expect(ok.speed).toBeLessThanOrEqual(0.6);
    expect(ok.force).toBeLessThanOrEqual(0.5);

    const cam = new CameraManager({ maxBufferFrames: 5 });
    const outDir = tmpDir('pig-cam-save-');
    const sid = cam.startCapture({ source: 'test-webcam', authorized: true, userInitiated: true });
    expect(cam.getIndicatorState().active).toBe(true);
    cam.pushFrame(sid, Buffer.from('fake-image-bytes'));
    expect(fs.readdirSync(outDir).length).toBe(0); // 默认不落盘原图
    expect(() => cam.saveSnapshot(sid, outDir)).toThrow(); // 未授权落盘拒绝
    const saved = cam.saveSnapshot(sid, outDir, { authorized: true });
    expect(fs.existsSync(saved.filePath)).toBe(true);
    cam.stopCapture(sid);
    expect(cam.getIndicatorState().active).toBe(false);
  });
});
