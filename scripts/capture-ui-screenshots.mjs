#!/usr/bin/env node
/**
 * 通过 Edge/Chrome DevTools Protocol (CDP) 渲染 PIG Web 总控制台、设置与悬浮球页面并保存真实截图。
 * 无需 Puppeteer 或任何 npm 依赖（使用 Node 24 内置 WebSocket 与 fetch）。
 * 输出目录：docs/screenshots/
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { NodeRuntime, startMockOpenAiServer } from '../packages/runtime/dist/index.js';

const browserCandidates = [
  path.join(process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe'),
  path.join(process.env['ProgramFiles'] || 'C:/Program Files', 'Microsoft/Edge/Application/msedge.exe'),
  path.join(process.env['ProgramFiles'] || 'C:/Program Files', 'Google/Chrome/Application/chrome.exe'),
];
const browserPath = browserCandidates.find(p => fs.existsSync(p));
if (!browserPath) { console.error('未找到 Edge/Chrome 浏览器'); process.exit(1); }

const profDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-cdp-prof-'));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-ui-shot-'));
const mock = await startMockOpenAiServer({ host: '127.0.0.1', port: 0 });
const rt = new NodeRuntime({ dataDir, nodeId: 'node_pig_shot' });
await rt.start();
const srv = await rt.startHttpServer(0, '127.0.0.1');
await rt.provider.addProviderWithSecret({
  providerId: 'demo-llm-provider', type: 'openai-compatible', baseUrl: mock.url,
  models: [{ id: 'demo-model' }], defaultModel: 'demo-model', deployment: 'local', isOwnedEndpoint: true,
}, { apiKey: 'shot-dummy' });
await rt.memory.propose({ body: '用户喜欢冷原子物理与量子光学', kind: 'preference', sourceKind: 'user_stated' });
await fetch(`${srv.url}/v1/ui/demo-approval-task`, { method: 'POST' });

const proc = spawn(browserPath, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  `--user-data-dir=${profDir}`, '--remote-debugging-port=0', '--window-size=1360,920', 'about:blank',
], { stdio: ['ignore', 'pipe', 'pipe'] });

const wsBrowserUrl = await new Promise((resolve, reject) => {
  let err = '';
  proc.stderr.on('data', d => {
    err += d.toString();
    const m = err.match(/DevTools listening on (ws:\/\/[^\s]+)/);
    if (m) resolve(m[1]);
  });
  setTimeout(() => reject(new Error('CDP 启动超时')), 20000);
});
const port = new URL(wsBrowserUrl).port;
const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r, { once: true }));

let seq = 0;
const pending = new Map();
ws.addEventListener('message', ev => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    const p = pending.get(msg.id); pending.delete(msg.id);
    msg.error ? p.reject(new Error(JSON.stringify(msg.error))) : p.resolve(msg.result);
  }
});
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++seq; pending.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params }));
});
const sleep = ms => new Promise(r => setTimeout(r, ms));
const shot = async (file) => {
  const c = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  fs.mkdirSync('docs/screenshots', { recursive: true });
  fs.writeFileSync(path.resolve('docs/screenshots', file), Buffer.from(c.data, 'base64'));
  console.log('Saved docs/screenshots/' + file);
};

await send('Page.enable');
for (const [file, route, w, h] of [
  ['console-overview.png', '/console', 1360, 920],
  ['console-settings.png', '/settings', 1360, 980],
  ['pet-floating.png', '/pet', 380, 580],
]) {
  await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: srv.url + route });
  await sleep(2400);
  await shot(file);
}

// Mobile viewport captures (iPhone 14 Pro size 393x852)
for (const [file, route, w, h] of [
  ['mobile-console.png', '/console', 393, 852],
  ['mobile-settings.png', '/settings', 393, 852],
]) {
  await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: true, screenWidth: w, screenHeight: h });
  await send('Emulation.setTouchEmulationEnabled', { enabled: true });
  await send('Page.navigate', { url: srv.url + route });
  await sleep(2400);
  await shot(file);
}

ws.close();
proc.kill('SIGKILL');
await new Promise(r => setTimeout(r, 400));
await rt.stop();
await mock.close();
try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
try { fs.rmSync(profDir, { recursive: true, force: true }); } catch { /* ignore */ }
process.exit(0);
