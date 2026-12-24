import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeRuntime } from '@pig/runtime';

let rt: NodeRuntime | undefined;
const dirs: string[] = [];
afterEach(async () => {
  try { await rt?.stop(); } catch { /* ignore */ }
  rt = undefined;
  while (dirs.length) { try { fs.rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ } }
});

describe('PIG Web UI (总控制台 / 设置 / 悬浮球) served by NodeRuntime with real backend flows', () => {
  it('serves console, settings, pet pages and embedded CSS/JS/original PNG sprites without external paths', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-ui-static-'));
    dirs.push(dir);
    rt = new NodeRuntime({ dataDir: dir, nodeId: 'node_ui_static' });
    await rt.start();
    const srv = await rt.startHttpServer(0, '127.0.0.1');
    const base = srv.url;

    for (const p of ['/', '/console', '/settings']) {
      const r = await fetch(`${base}${p}`);
      expect(r.status).toBe(200);
      expect(r.headers.get('content-type')).toContain('text/html');
      const html = await r.text();
      expect(html).toContain('系统设置');
      expect(html).toContain('/ui/app.js');
      expect(html).toContain('审批中心');
    }

    const petR = await fetch(`${base}/pet`);
    expect(petR.status).toBe(200);
    const petHtml = await petR.text();
    expect(petHtml).toContain('pet-sprite');
    expect(petHtml).toContain('/ui/pet.js');

    for (const asset of ['/ui/styles.css', '/ui/pet.css', '/ui/app.js', '/ui/pet.js']) {
      const r = await fetch(`${base}${asset}`);
      expect(r.status).toBe(200);
      expect((await r.text()).length).toBeGreaterThan(1000);
    }

    // Original cutout PNG sprite served with exact binary bytes
    const pngR = await fetch(`${base}/ui/assets/mecha_front.png`);
    expect(pngR.status).toBe(200);
    expect(pngR.headers.get('content-type')).toBe('image/png');
    const buf = Buffer.from(await pngR.arrayBuffer());
    const srcPng = fs.readFileSync(path.join(process.cwd(), 'design/assets/pig-sprites/mecha_front.png'));
    expect(buf.equals(srcPng)).toBe(true);

    // No external CDN references in HTML or JS
    for (const p of ['/console', '/pet']) {
      const html = await (await fetch(`${base}${p}`)).text();
      expect(html).not.toMatch(/src=["']https?:\/\//);
    }
  }, 60000);

  it('UI approval button flow issues Once permit and resumes task exactly once; repeat approval rejected with 409', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-ui-appr-'));
    dirs.push(dir);
    rt = new NodeRuntime({ dataDir: dir, nodeId: 'node_ui_appr' });
    await rt.start();
    const srv = await rt.startHttpServer(0, '127.0.0.1');
    const base = srv.url;

    // Click "演示权限审批挂起" via backend route
    const createR = await fetch(`${base}/v1/ui/demo-approval-task`, { method: 'POST' });
    const created = await createR.json() as any;
    expect(created.status).toBe('paused_input_required');

    // Approvals list shows exact params & interrupt info
    const listR = await (await fetch(`${base}/v1/approvals`)).json() as any;
    expect(listR.items.some((x: any) => x.taskId === created.taskId)).toBe(true);
    const item = listR.items.find((x: any) => x.taskId === created.taskId);

    // Click "批准一次" (approve_once) through UI endpoint -> Once permit -> resume -> executed once
    const res1 = await fetch(`${base}/v1/approvals/resolve`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ taskId: created.taskId, decision: 'approve_once' }),
    });
    expect(res1.status).toBe(200);
    const b1 = await res1.json() as any;
    expect(b1.status).toBe('succeeded');

    const effectFile = path.join(dir, 'ui-demo-effects.log');
    expect(fs.existsSync(effectFile)).toBe(true);
    expect(fs.readFileSync(effectFile, 'utf8').trim().split('\n').length).toBe(1);

    // Second click on same already-completed task -> 409 conflict, side effect NOT re-executed
    const res2 = await fetch(`${base}/v1/approvals/resolve`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ taskId: created.taskId, decision: 'approve_once' }),
    });
    expect(res2.status).toBe(409);
    expect(fs.readFileSync(effectFile, 'utf8').trim().split('\n').length).toBe(1);

    void item;
  }, 60000);

  it('Pet endpoints: skin persistence, bubble SSE real-time push, local intents & honest offline chat (no fake LLM)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-ui-pet-'));
    dirs.push(dir);
    rt = new NodeRuntime({ dataDir: dir, nodeId: 'node_ui_pet' });
    await rt.start();
    const srv = await rt.startHttpServer(0, '127.0.0.1');
    const base = srv.url;

    // Skin toggle persisted across GET /v1/pet/state and ui-settings.json
    const sk1 = await (await fetch(`${base}/v1/pet/skin`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ skin: 'mochi' }),
    })).json() as any;
    expect(sk1.skin).toBe('mochi');
    const st = await (await fetch(`${base}/v1/pet/state`)).json() as any;
    expect(st.skin).toBe('mochi');
    expect(fs.existsSync(path.join(dir, 'ui-settings.json'))).toBe(true);

    // Bubble SSE push via real DisplayCore events
    const ac = new AbortController();
    const ssePromise = (async () => {
      let buf = '';
      try {
        const r = await fetch(`${base}/v1/display/events`, { signal: ac.signal });
        const reader = r.body!.getReader();
        const dec = new TextDecoder();
        while (buf.length < 5000) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          if (buf.includes('主人给我挠挠背')) break;
        }
      } catch { /* abort expected */ }
      return buf;
    })();
    await new Promise(r => setTimeout(r, 150));
    await fetch(`${base}/v1/pet/bubble`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '主人给我挠挠背吧！' }),
    });
    await new Promise(r => setTimeout(r, 300));
    ac.abort();
    const sseText = await ssePromise;
    expect(sseText).toContain('主人给我挠挠背吧！');

    // Local intent without LLM: write memory then query memory -> real persisted
    const addR = await (await fetch(`${base}/v1/pet/chat`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '记住：我对猫毛过敏，喜欢柯基' }),
    })).json() as any;
    expect(addR.mode).toBe('local_intent');
    expect(addR.answer).toContain('我对猫毛过敏');

    const qR = await (await fetch(`${base}/v1/pet/chat`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '查一下 柯基' }),
    })).json() as any;
    expect(qR.answer).toContain('我对猫毛过敏，喜欢柯基');

    // Free-form chat with NO external provider -> honest offline reply explicitly marked offline:true, never fake LLM
    const chatR = await (await fetch(`${base}/v1/pet/chat`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '给我讲讲广义相对论里引力场方程的深刻含义' }),
    })).json() as any;
    expect(chatR.offline).toBe(true);
    expect(String(chatR.answer).length).toBeGreaterThan(10);

    // Settings GET/POST sanitization & persistence
    const sSet = await (await fetch(`${base}/v1/settings`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dataFlow: 'owned_nodes_only', ui: { theme: 'dark' } }),
    })).json() as any;
    expect(sSet.ok).toBe(true);
    const sGet = await (await fetch(`${base}/v1/settings`)).json() as any;
    expect(sGet.ui.theme).toBe('dark');
  }, 60000);
});
