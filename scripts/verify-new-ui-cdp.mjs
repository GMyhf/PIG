#!/usr/bin/env node
/**
 * 用真实 Chrome（headless CDP）验证强模型升级后的控制台总览与功能 Tab、/pet 网页悬浮球、
 * /mobile 手机与平板视图以及 /model 3D 查看器链接连通性；收集 Runtime 异常与 console.error 并截图。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BASE = process.env.PIG_BASE_URL || 'http://127.0.0.1:17890';
const OUT_DIR = path.resolve('docs/screenshots');
fs.mkdirSync(OUT_DIR, { recursive: true });
const reportPath = path.resolve('docs/impl/ui-cdp-verification.json');

const chromeBin = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].find((p) => fs.existsSync(p));

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-ui-cdp-'));
const proc = spawn(chromeBin, [
  '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${userDataDir}`,
  '--no-first-run', '--no-default-browser-check', '--no-sandbox',
  '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
  '--window-size=1440,900', 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });

const wsBrowserUrl = await new Promise((resolve, reject) => {
  let buf = '';
  const timer = setTimeout(() => reject(new Error('DevTools timeout')), 20000);
  proc.stderr.on('data', (d) => {
    buf += String(d);
    const m = buf.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/);
    if (m) { clearTimeout(timer); resolve(m[1]); }
  });
});
const port = Number(new URL(wsBrowserUrl).port);
const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
const ws = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r));

let seq = 0;
const pending = new Map();
let errorsByLabel = {};
let label = 'boot';
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
    else resolve(msg.result || {});
  } else if (msg.method === 'Runtime.exceptionThrown') {
    (errorsByLabel[label] ||= []).push('exception: ' + (msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text || ''));
  } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
    (errorsByLabel[label] ||= []).push('console.error: ' + (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' '));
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

async function go(lbl, url, width, height, mobile = false) {
  label = lbl;
  errorsByLabel[lbl] = [];
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile });
  if (mobile) await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  else await send('Emulation.setTouchEmulationEnabled', { enabled: false });
  const loaded = new Promise((resolve) => {
    const timer = setTimeout(resolve, 8000);
    const handler = (ev) => {
      const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
      if (msg.method === 'Page.loadEventFired') { clearTimeout(timer); ws.removeEventListener('message', handler); resolve(true); }
    };
    ws.addEventListener('message', handler);
  });
  await send('Page.navigate', { url });
  await loaded;
  // Node 端按次短轮询，允许导航切换期间偶发 context destroyed 并重试
  for (let i = 0; i < 80; i++) {
    try {
      const ok = await evalJs(`(() => {
        if (!document || !document.body) return false;
        const vr = document.getElementById('view-root');
        const t = document.body.innerText || '';
        return Boolean((vr && vr.innerHTML.length > 400) || t.length > 420);
      })()`);
      if (ok) break;
    } catch { /* context switching during navigation */ }
    await sleep(150);
  }
  await sleep(600);
}

async function shot(name) {
  const s = await send('Page.captureScreenshot', { format: 'png' });
  const p = path.join(OUT_DIR, `${name}.png`);
  fs.writeFileSync(p, Buffer.from(s.data, 'base64'));
  return p;
}

async function clickNavByText(needle) {
  return evalJs(`(() => {
    const nodes = Array.from(document.querySelectorAll('.nav-item, button, [role="tab"]')).filter(e => e.offsetParent !== null);
    const n = ${JSON.stringify(needle)};
    const hit = nodes.find(e => (e.innerText || '').includes(n) || (e.dataset.tab || '') === n);
    if (hit) { hit.click(); return { ok: true, text: (hit.innerText || '').slice(0, 30), tab: hit.dataset.tab || '' }; }
    return { ok: false };
  })()`);
}

const report = { checks: {}, screenshots: [], jsErrorsByPage: {} };
try {
  // 1. Console overview
  await go('console_overview', `${BASE}/console`, 1440, 900);
  await sleep(1500);
  report.checks.consoleOverview = await evalJs(`({
    hasMechaLink: !!document.querySelector('a.mecha-stage'),
    mechaHref: document.querySelector('a.mecha-stage')?.getAttribute('href') || '',
    statCards: document.querySelectorAll('#stat-cards .stat-card, .stat-card').length,
    bodyTextLen: document.body.innerText.length,
  })`);
  report.screenshots.push(await shot('ui-console-overview'));

  // Core tab
  report.checks.clickCoreTab = await clickNavByText('Core');
  await sleep(1800);
  report.screenshots.push(await shot('ui-console-cores'));
  // Scenarios tab
  report.checks.clickScenarioTab = await clickNavByText('场景桥接');
  await sleep(1800);
  report.screenshots.push(await shot('ui-console-scenarios'));
  // Plugins tab
  report.checks.clickPluginTab = await clickNavByText('插件市场');
  await sleep(1800);
  report.screenshots.push(await shot('ui-console-plugins'));

  // 2. Viewer direct link /ui/assets/quadruped.html (same URL used by buttons)
  await go('viewer_direct', `${BASE}/ui/assets/quadruped.html`, 1280, 800);
  const vOk = await evalJs(`(async () => {
    for (let i = 0; i < 60; i++) {
      if (document.querySelector('main canvas') && !document.getElementById('status')) return true;
      await new Promise(r => setTimeout(r, 200));
    }
    return false;
  })()`);
  report.checks.quadrupedLinkViewerLoads = vOk;

  // 3. /pet web floating pet page
  await go('web_pet_page', `${BASE}/pet`, 420, 680, true);
  report.checks.webPet = await evalJs(`({
    spriteSrc: document.getElementById('pet-sprite')?.getAttribute('src') || '',
    spriteLoaded: Boolean(document.getElementById('pet-sprite')?.complete && document.getElementById('pet-sprite')?.naturalWidth > 0),
    bodyLen: document.body.innerText.length,
  })`);
  report.screenshots.push(await shot('ui-web-pet-page'));

  // 4. Mobile PWA phone & tablet
  await go('mobile_phone', `${BASE}/mobile/`, 390, 844, true);
  report.checks.mobilePhone = await evalJs(`({
    brandLogoLoaded: Array.from(document.querySelectorAll('img')).some(im => im.src.includes('mecha.png') && im.complete && im.naturalWidth > 0),
    bodyLen: document.body.innerText.length
  })`);
  report.checks.mobileChatInspectLink = await evalJs(`({ inspectLink: !!document.querySelector('a.inspect-pig'), inspectHref: document.querySelector('a.inspect-pig')?.getAttribute('href') || '' })`);
  report.screenshots.push(await shot('ui-mobile-phone-chat'));
  await clickNavByText('生态');
  await sleep(2000);
  report.checks.mobileEco = await evalJs(`({ hasPluginCards: (document.getElementById('view-root')?.innerText || '').includes('官方插件') || (document.body.innerText || '').includes('official_plugin'), viewLen: (document.getElementById('view-root')?.innerText || '').length })`);
  report.screenshots.push(await shot('ui-mobile-phone-eco'));

  await go('tablet_landscape', `${BASE}/mobile/`, 1180, 820, true);
  report.screenshots.push(await shot('ui-tablet-landscape-chat'));

  // Summarize JS errors
  report.jsErrorsByPage = errorsByLabel;
  const jsErrorCount = Object.values(errorsByLabel).reduce((acc, arr) => acc + arr.filter((e) => !e.includes('Failed to load resource')).length, 0);
  report.totalJsErrors = jsErrorCount;
  report.passed = (jsErrorCount === 0
    && report.checks.consoleOverview.hasMechaLink
    && report.checks.quadrupedLinkViewerLoads
    && report.checks.webPet.spriteLoaded
    && report.checks.mobilePhone.brandLogoLoaded
    && report.checks.mobileChatInspectLink.inspectLink && report.checks.mobileEco.hasPluginCards);
  report.finishedAt = new Date().toISOString();
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');
  console.log(`[ui-cdp] passed=${report.passed} totalJsErrors=${jsErrorCount} -> ${reportPath}`);
  if (!report.passed) console.log('details:', JSON.stringify(report, null, 2).slice(0, 2000));
  if (!report.passed) process.exitCode = 1;
} finally {
  try { ws.close(); } catch {}
  try { proc.kill('SIGKILL'); } catch {}
  setTimeout(() => { try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {} }, 800).unref?.();
}
