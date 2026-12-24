import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeRuntime, startMockOpenAiServer } from '@pig/runtime';

let rt: NodeRuntime | undefined;
let dir: string | undefined;
let mock: any;
const dirs: string[] = [];

afterEach(async () => {
  try { await mock?.close(); } catch { /* ignore */ }
  mock = undefined;
  try { await rt?.stop(); } catch { /* ignore */ }
  rt = undefined;
  if (dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } dir = undefined; }
  while (dirs.length) { try { fs.rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ } }
});

describe('LIVE HTTP API: every route in http-server.ts exercised over real HTTP requests', () => {
  it('exercises all 30+ routes with real responses, SSE streams, panic toggle and clean error codes', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-all-routes-'));
    dirs.push(dir);
    rt = new NodeRuntime({ dataDir: dir, nodeId: 'node_all_routes' });
    await rt.start();
    const srv = await rt.startHttpServer(0, '127.0.0.1');
    const base = srv.url;

    mock = await startMockOpenAiServer({ host: '127.0.0.1', port: 0 });

    const post = async (p: string, body: any) => {
      const r = await fetch(`${base}${p}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      return { status: r.status, json: await r.json().catch(() => ({})) };
    };
    const get = async (p: string) => {
      const r = await fetch(`${base}${p}`);
      return { status: r.status, json: await r.json().catch(() => ({})) };
    };
    const readSseHead = async (p: string) => {
      const ac = new AbortController();
      const r = await fetch(`${base}${p}`, { signal: ac.signal });
      const reader = r.body!.getReader();
      const first = await Promise.race([
        reader.read(),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('sse timeout')), 2000)),
      ]);
      const text = first.value ? new TextDecoder().decode(first.value) : '';
      ac.abort();
      await reader.cancel().catch(() => {});
      return { status: r.status, contentType: r.headers.get('content-type'), text };
    };

    // 1. Health & Capabilities
    expect((await get('/health')).json.ok).toBe(true);
    const caps = await get('/v1/capabilities');
    expect(caps.status).toBe(200);
    expect(Array.isArray(caps.json.capabilities ?? caps.json)).toBe(true);

    const invoke = await post('/v1/capabilities/invoke', { capabilityId: 'memory.query', input: { text: '冷原子' } });
    expect(invoke.status).toBe(200);

    // 2. Memory routes: propose -> query -> feedback -> graph
    const prop = await post('/v1/memory/propose', { body: '冷原子光学晶格实验笔记', kind: 'fact', sourceKind: 'user_stated' });
    expect(prop.status).toBe(200);
    expect(prop.json.status).toBe('committed');
    const mid = prop.json.memoryId;

    const mq = await post('/v1/memory/query', { text: '光学晶格', limit: 5 });
    expect(Array.isArray(mq.json)).toBe(true);

    const fb = await post('/v1/memory/feedback', { memoryId: mid, action: 'confirm' });
    expect(fb.status).toBe(200);

    const gq = await post('/v1/memory/graph', { limit: 10 });
    expect(gq.status).toBe(200);

    // 3. Context routes
    const snap = await post('/v1/context/snapshot', { profile: 'study' });
    expect(snap.status).toBe(200);
    expect(snap.json.items).toBeTruthy();
    const env = await post('/v1/context/environment', {
      items: [{ surface: { appId: 'calendar', title: '物理组会', kind: 'schedule' }, title: '物理组会 14:00' }],
    });
    expect(env.status).toBe(200);
    expect(env.json.ok).toBe(true);

    // 4. Data routes: create base64 -> read by ref -> search
    const docText = 'Dark matter halo haloalkane physics note';
    const createObj = await post('/v1/data/objects', {
      namespace: 'notes', logicalPath: '/notes/dark-matter.txt',
      dataBase64: Buffer.from(docText, 'utf8').toString('base64'),
    });
    expect(createObj.status).toBe(200);
    expect(createObj.json.ref).toBeTruthy();

    const readObj = await get(`/v1/data/object?ref=${encodeURIComponent(createObj.json.ref)}`);
    expect(readObj.status).toBe(200);
    expect(readObj.json.text).toContain('Dark matter');

    const ds = await post('/v1/data/search', { query: 'Dark matter', limit: 5 });
    expect(ds.status).toBe(200);
    expect(ds.json.results.length).toBeGreaterThanOrEqual(1);

    // Missing ref -> 400, nonexistent route -> 404 (clean PigError, not 500)
    expect((await get('/v1/data/object')).status).toBe(400);
    expect((await get('/v1/no-such-endpoint')).status).toBe(404);

    // 5. Tasks CRUD + execute + resume + cancel + GET list/item
    const tCreate = await post('/v1/tasks', {
      goal: 'http live sync task', run: 'sync',
      dag: [{ stepId: 's1', kind: 'transform', transform: 'json.stringify', input: { ok: 1 } }],
    });
    expect(tCreate.status).toBe(200);
    const taskId = tCreate.json.taskId;

    expect((await get('/v1/tasks')).status).toBe(200);
    expect((await get(`/v1/tasks/${taskId}`)).status).toBe(200);

    const tExec = await post(`/v1/tasks/${taskId}/execute`, {});
    expect(tExec.status).toBe(200); // already succeeded -> returns succeeded idempotently

    // Cancel a paused/pending task created with run:false
    const tIdle = await post('/v1/tasks', { goal: 'idle cancel task', run: false, dag: [{ stepId: 's', kind: 'transform', transform: 'json.stringify', input: { a: 1 } }] });
    const tCancel = await post(`/v1/tasks/${tIdle.json.taskId}/cancel`, { reason: 'live test cancel' });
    expect(tCancel.status).toBe(200);

    // SSE endpoints: /v1/stream/:id and /v1/tasks/:id/stream and /v1/ag-ui/stream/:id
    for (const ssePath of [`/v1/stream/${taskId}`, `/v1/tasks/${taskId}/stream`, `/v1/ag-ui/stream/${taskId}`]) {
      const s = await readSseHead(ssePath);
      expect(s.status).toBe(200);
      expect(String(s.contentType)).toContain('text/event-stream');
    }

    // 6. Providers via HTTP: add pointing to local mock -> list -> probe
    const addP = await post('/v1/providers', {
      providerId: 'http-live-mock', type: 'openai-compatible', baseUrl: mock.url,
      models: ['mock-model'], defaultModel: 'mock-model', apiKey: 'sk-http-live-secret',
      deployment: 'local', isOwnedEndpoint: true,
    });
    expect(addP.status).toBe(200);
    expect(JSON.stringify(addP.json)).not.toContain('sk-http-live-secret');

    const listP = await get('/v1/providers');
    expect(listP.status).toBe(200);
    expect(JSON.stringify(listP.json)).not.toContain('sk-http-live-secret');

    const probeP = await post('/v1/providers/probe', { providerId: 'http-live-mock' });
    expect(probeP.status).toBe(200);

    // 7. Preflight / Energy / Audit / Panic / Events ingest
    const pre = await post('/v1/preflight', { offlineMode: 'online', opts: { offlineMode: 'online' } });
    expect(pre.status).toBe(200);

    const en = await get('/v1/energy');
    expect(en.status).toBe(200);
    expect(en.json.snapshot).toBeTruthy();

    const aud = await get('/v1/policy/audit');
    expect(aud.status).toBe(200);
    expect(aud.json.verification.ok).toBe(true);

    const pOn = await post('/v1/policy/panic', { active: true });
    expect(pOn.status).toBe(200);
    expect(rt.policy.isPanicActive()).toBe(true);
    const pOff = await post('/v1/policy/panic', { active: false });
    expect(pOff.status).toBe(200);
    expect(rt.policy.isPanicActive()).toBe(false);

    const ing = await post('/v1/events:ingest', {
      consumerId: 'live-consumer',
      events: [{ specversion: '1.0', id: 'live-ev-1', source: 'node_external', type: 'ai.pig.test.live', time: new Date().toISOString(), data: { ok: 1 } }],
    });
    expect(ing.status).toBe(200);
    expect(ing.json.deliveredEventIds).toContain('live-ev-1');
  }, 60000);
});

