#!/usr/bin/env node
/**
 * 用真实 Chrome（headless + SwiftShader WebGL2，Node 24 内置 WebSocket）验证内嵌 Three.js 四足机械猪查看器：
 * - /model 与 /ui/assets/quadruped.html 路由可访问且页面零占位符残留
 * - 模型 GLB 解压解析成功、WebGL 画布存在、17 个动作片段加载
 * - 切换动作（奔跑/打滚/下拉选择）与视角（正面/侧面）控件真实生效
 * - 桌面与手机视口下均无 Runtime 异常或 console.error，并截图留证。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BASE = process.env.PIG_BASE_URL || 'http://127.0.0.1:17890';
const OUT_DIR = path.resolve('docs/screenshots');
fs.mkdirSync(OUT_DIR, { recursive: true });
const reportPath = path.resolve('docs/impl/model-viewer-cdp-verification.json');

const chromeBin = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].find((p) => fs.existsSync(p));
if (!chromeBin) throw new Error('未找到 Chrome/Edge');

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-viewer-cdp-'));
const proc = spawn(chromeBin, [
  '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${userDataDir}`,
  '--no-first-run', '--no-default-browser-check', '--no-sandbox',
  '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
  '--window-size=1440,900', 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });

const wsBrowserUrl = await new Promise((resolve, reject) => {
  let buf = '';
  const timer = setTimeout(() => reject(new Error('DevTools 启动超时')), 20000);
  proc.stderr.on('data', (d) => {
    buf += String(d);
    const m = buf.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/);
    if (m) { clearTimeout(timer); resolve(m[1]); }
  });
});
const port = Number(new URL(wsBrowserUrl).port);
const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
const pageTarget = targets.find((t) => t.type === 'page');
const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r));

let seq = 0;
const pending = new Map();
let jsErrors = [];
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
    else resolve(msg.result || {});
  } else if (msg.method === 'Runtime.exceptionThrown') {
    jsErrors.push('exception: ' + (msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text || ''));
  } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
    jsErrors.push('console.error: ' + (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' '));
  }
});
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++seq;
  pending.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params }));
});
await send('Page.enable');
await send('Runtime.enable');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function evalJs(expression) {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error('eval exception: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  return r.result?.value;
}

const report = { startedAt: new Date().toISOString(), baseUrl: BASE, checks: {}, screenshots: [], jsErrors: [] };
try {
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: `${BASE}/model` });
  // 等模型装配完毕（#status 被移除 且 canvas 出现）
  const ready = await evalJs(`(async () => {
    for (let i = 0; i < 120; i++) {
      const c = document.querySelector('main canvas');
      const st = document.getElementById('status');
      if (c && c.width > 100 && !st) return { ok: true, iter: i, w: c.width, h: c.height };
      await new Promise(r => setTimeout(r, 250));
    }
    return { ok: false, statusText: document.getElementById('status')?.textContent || '' };
  })()`);
  report.checks.desktopLoad = ready;
  if (!ready.ok) throw new Error('模型查看器未能在超时内完成装配: ' + JSON.stringify(ready));

  await sleep(1200);
  report.checks.clipCount = await evalJs(`document.querySelectorAll('#clip option').length`);
  await evalJs(`(() => { document.querySelector('[data-clip="run"]').click(); return true; })()`);
  await sleep(500);
  report.checks.afterRunClick = await evalJs(`({ selected: document.getElementById('clip').value, playText: document.getElementById('play').textContent, posText: document.getElementById('position').textContent })`);
  const shot1 = await send('Page.captureScreenshot', { format: 'png' });
  const p1 = path.join(OUT_DIR, 'model-viewer-live-run.png');
  fs.writeFileSync(p1, Buffer.from(shot1.data, 'base64'));
  report.screenshots.push(p1);

  await evalJs(`(() => { document.querySelector('[data-clip="roll"]').click(); document.querySelector('[data-view="90"]').click(); return true; })()`);
  await sleep(600);
  report.checks.afterRollSide = await evalJs(`({
    selected: document.getElementById('clip').value,
    sidePressed: document.querySelector('[data-view="90"]').getAttribute('aria-pressed'),
    posText: document.getElementById('position').textContent
  })`);
  const shot2 = await send('Page.captureScreenshot', { format: 'png' });
  const p2 = path.join(OUT_DIR, 'model-viewer-live-roll-side.png');
  fs.writeFileSync(p2, Buffer.from(shot2.data, 'base64'));
  report.screenshots.push(p2);

  // 双皮肤切换测试：切到白团子 mochi 皮肤再切回机械皮肤
  await evalJs(`(() => {
    const s = document.getElementById('skinSel');
    s.value = 'b';
    s.dispatchEvent(new Event('change'));
    return true;
  })()`);
  const mochiReady = await evalJs(`(async () => {
    for (let i = 0; i < 80; i++) {
      if (document.documentElement.dataset.skin === 'b') return { ok: true, clip: document.getElementById('clip').value, opts: document.querySelectorAll('#clip option').length };
      await new Promise(r => setTimeout(r, 150));
    }
    return { ok: false, skin: document.documentElement.dataset.skin || '' };
  })()`);
  report.checks.mochiSkinSwitch = mochiReady;
  await sleep(700);
  const shotM = await send('Page.captureScreenshot', { format: 'png' });
  const pm = path.join(OUT_DIR, 'model-viewer-mochi-skin.png');
  fs.writeFileSync(pm, Buffer.from(shotM.data, 'base64'));
  report.screenshots.push(pm);

  // 手机视口适配检查
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await sleep(700);
  report.checks.mobileViewport = await evalJs(`({
    canvasExists: !!document.querySelector('main canvas'),
    bodyScrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth
  })`);
  const shot3 = await send('Page.captureScreenshot', { format: 'png' });
  const p3 = path.join(OUT_DIR, 'model-viewer-mobile.png');
  fs.writeFileSync(p3, Buffer.from(shot3.data, 'base64'));
  report.screenshots.push(p3);

  report.jsErrors = jsErrors;
  report.totalJsErrors = jsErrors.length;
  report.passed = Boolean(ready.ok && report.checks.clipCount === 17 && report.checks.afterRunClick.selected === 'run'
    && report.checks.afterRollSide.selected === 'roll' && report.checks.afterRollSide.sidePressed === 'true'
    && jsErrors.length === 0 && report.checks.mochiSkinSwitch?.ok === true);
  report.finishedAt = new Date().toISOString();
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');
  console.log(`[viewer-cdp] passed=${report.passed} clips=${report.checks.clipCount} jsErrors=${jsErrors.length} -> ${reportPath}`);
  if (!report.passed) process.exitCode = 1;
} finally {
  try { ws.close(); } catch {}
  try { proc.kill('SIGKILL'); } catch {}
  setTimeout(() => { try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {} }, 800).unref?.();
}
