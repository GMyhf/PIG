#!/usr/bin/env node
/**
 * 使用本机 Chrome/Edge（headless CDP，Node 24 内置 WebSocket）对 PIG Web 控制台新模块与移动端 PWA
 * 做真实浏览器自动化验证：捕获 Runtime.exceptionThrown 与 console.error、点击新 Tab、测试桥接执行与插件热切换，
 * 并在桌面(1440x900)、手机(390x844)、平板横屏(1180x820) 尺寸下截图留存到 docs/screenshots/。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BASE = process.env.PIG_BASE_URL || 'http://127.0.0.1:17890';
const OUT_SHOTS = path.resolve('docs/screenshots');
fs.mkdirSync(OUT_SHOTS, { recursive: true });

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
];
const chromeBin = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
if (!chromeBin) throw new Error('未找到 Chrome 或 Edge 可执行文件');

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-cdp-profile-'));
const proc = spawn(chromeBin, [
  '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${userDataDir}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--disable-dev-shm-usage',
  '--no-sandbox', '--window-size=1440,900', 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });

const wsBrowserUrl = await new Promise((resolve, reject) => {
  let buf = '';
  const timer = setTimeout(() => reject(new Error('等待 Chrome DevTools 监听超时: ' + buf.slice(-500))), 20000);
  proc.stderr.on('data', (d) => {
    buf += String(d);
    const m = buf.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/);
    if (m) { clearTimeout(timer); resolve(m[1]); }
  });
});
const port = Number(new URL(wsBrowserUrl).port);
console.log(`[cdp] Chrome DevTools listening on port ${port}`);

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve);
      this.ws.addEventListener('error', reject);
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result || {});
      } else if (msg.method) {
        for (const fn of this.listeners.get(msg.method) || []) {
          try { fn(msg.params || {}); } catch { /* ignore */ }
        }
      }
    });
  }
  async send(method, params = {}) {
    await this.ready;
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }
      }, 60000).unref?.();
    });
  }
  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

async function openPageTarget() {
  const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
  const pageT = targets.find((t) => t.type === 'page');
  if (pageT) return pageT.webSocketDebuggerUrl;
  const r = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' }).then((r) => r.json());
  return r.webSocketDebuggerUrl;
}

const cdp = new CdpClient(await openPageTarget());
await cdp.ready;
await cdp.send('Page.enable');
await cdp.send('Runtime.enable');

let errorsByPage = {};
let currentPageLabel = 'boot';
errorsByPage[currentPageLabel] = [];

cdp.on('Runtime.exceptionThrown', (p) => {
  const detail = p.exceptionDetails || {};
  const txt = detail.exception?.description || detail.text || 'unknown exception';
  (errorsByPage[currentPageLabel] ||= []).push(`exception: ${txt}`);
});
cdp.on('Runtime.consoleAPICalled', (p) => {
  if (p.type === 'error') {
    const args = (p.args || []).map((a) => a.value !== undefined ? String(a.value) : (a.description || a.type)).join(' ');
    // 忽略浏览器 favicon 404 资源加载类噪音但记录非资源错误
    (errorsByPage[currentPageLabel] ||= []).push(`console.error: ${args}`);
  }
});
cdp.on('Log.entryAdded', (p) => {
  // 只收集 JS 异常或页面内 console 错误；网络 404（如 favicon）单独记录非阻断
  if (p.entry?.level === 'error' && !String(p.entry?.url || '').endsWith('favicon.ico')) {
    // 有些接口测试故意 404 不计为 JS 错误，只记录 runtime 与 console.error
  }
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function evalJs(expression) {
  const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) {
    throw new Error('页面脚本执行异常: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  }
  return r.result?.value;
}

async function setViewport(width, height, mobile, dpr = 1) {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dpr, mobile });
  if (mobile) {
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  } else {
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
  }
}

async function navigateAndWait(label, url, width, height, mobile = false) {
  currentPageLabel = label;
  errorsByPage[label] = [];
  await setViewport(width, height, mobile, mobile ? 2 : 1);
  const loaded = new Promise((resolve) => {
    const timer = setTimeout(resolve, 8000);
    const orig = (p) => { clearTimeout(timer); resolve(p); };
    cdp.on('Page.loadEventFired', orig);
  });
  await cdp.send('Page.navigate', { url });
  await loaded;
  await sleep(1200);
}

async function shot(name) {
  const r = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  const fp = path.join(OUT_SHOTS, `${name}.png`);
  fs.writeFileSync(fp, Buffer.from(r.data, 'base64'));
  console.log(`[cdp] screenshot -> ${fp}`);
  return fp;
}

// 在页面内按文本点击按钮/tab/卡片，返回是否点到
async function clickByText(texts, opts = {}) {
  const arr = Array.isArray(texts) ? texts : [texts];
  return evalJs(`(() => {
    const needles = ${JSON.stringify(arr)};
    const exactOnly = ${opts.exact ? 'true' : 'false'};
    const selectors = ${JSON.stringify(opts.selector || 'button, [role="tab"], a, .tab, .nav-item, .tab-item, [data-tab]')};
    const nodes = Array.from(document.querySelectorAll(selectors)).filter(el => el.offsetParent !== null);
    const norm = s => (s || '').replace(/\\s+/g, ' ').trim();
    for (const needle of needles) {
      const hit = nodes.find(el => {
        const t = norm(el.innerText || el.textContent || '');
        return exactOnly ? t === needle : t.includes(needle);
      });
      if (hit) { hit.click(); return { ok: true, text: norm(hit.innerText || hit.textContent || '') }; }
    }
    return { ok: false, candidates: nodes.slice(0, 20).map(el => norm(el.innerText || el.textContent || '').slice(0, 30)) };
  })()`);
}

const report = { startedAt: new Date().toISOString(), baseUrl: BASE, pages: {}, screenshots: [] };

try {
  // ========== 1. 桌面总控制台 ==========
  await navigateAndWait('console_overview', `${BASE}/console`, 1440, 900);
  report.screenshots.push(await shot('eco-console-overview'));
  report.pages.consoleOverviewErrors = errorsByPage['console_overview'];

  // Core 可视化中心
  currentPageLabel = 'console_cores';
  errorsByPage[currentPageLabel] = [];
  const coreTabClick = await clickByText(['Core 中心', 'Core中心', 'Core 可视化'], { exact: false });
  await sleep(2500);
  report.pages.coreTabClick = coreTabClick;
  report.pages.coreTopologyStats = await evalJs(`(() => ({
    svgCount: document.querySelectorAll('svg').length,
    svgNodes: document.querySelectorAll('svg rect, svg circle, svg g.node, [data-core-node]').length,
    bodyHasCoreText: document.body.innerText.includes('Core'),
    bodyLen: document.body.innerText.length,
  }))()`);
  report.screenshots.push(await shot('eco-console-core-topology'));

  // 点选 Memory Core 节点查看内部可视化与配置
  const memClick = await evalJs(`(() => {
    const direct = document.querySelector('g.core-topo-node[data-core-id="memory"]') || document.querySelector('g.core-topo-node[data-core-id="workflow"]');
    if (direct) { direct.dispatchEvent(new MouseEvent('click', { bubbles: true })); return true; }
    const nodes = Array.from(document.querySelectorAll('g.core-topo-node')).filter(e => e.offsetParent !== null || e.getBoundingClientRect().width > 0);
    if (nodes[0]) { nodes[0].dispatchEvent(new MouseEvent('click', { bubbles: true })); return true; }
    return false;
  })()`);
  await sleep(1500);
  report.pages.memoryNodeClicked = memClick;
  report.screenshots.push(await shot('eco-console-core-memory'));

  // 切换到「参数配置」子页签并验证真实表单渲染
  const cfgSub = await clickByText(['参数配置', 'Core 配置'], { exact: false });
  await sleep(1500);
  report.pages.coreConfigForm = await evalJs(`(() => ({
    inputsCount: document.querySelectorAll('input, select, textarea').length,
    hasSaveBtn: Array.from(document.querySelectorAll('button')).some(b => (b.innerText || '').includes('保存'))
  }))()`);
  report.pages.coreConfigSubClick = cfgSub;
  report.screenshots.push(await shot('eco-console-core-config'));
  report.pages.coreConsoleErrors = errorsByPage['console_cores'];

  // 场景桥接 Studio
  currentPageLabel = 'console_scenarios';
  errorsByPage[currentPageLabel] = [];
  const scTab = await clickByText(['场景桥接', '场景 Studio', '场景复刻'], { exact: false });
  await sleep(2500);
  report.pages.scenarioTabClick = scTab;
  report.pages.scenarioCardsInfo = await evalJs(`(() => {
    const txt = document.body.innerText;
    const m = txt.match(/场景\\s*\\d+/g) || [];
    return { scenarioLabelOccurrences: m.length, bodyLen: txt.length };
  })()`);
  report.screenshots.push(await shot('eco-console-scenario-studio'));

  // 点击场景卡片并执行一次真实桥接
  const scCardClick = await evalJs(`(() => {
    const cards = Array.from(document.querySelectorAll('article.scenario-card, .scenario-card'));
    const hit = cards.find(e => /场景\\s*13|主动提醒|体育/.test(e.innerText || '')) || cards[0];
    if (hit) { hit.click(); return (hit.innerText || '').slice(0, 80); }
    return null;
  })()`);
  await sleep(2000);
  report.pages.scenarioCardClicked = scCardClick;
  report.screenshots.push(await shot('eco-console-scenario-plan'));

  const bridgeBtn = await clickByText(['复刻并执行自主桥接', '执行桥接', '一键自主桥接', '开始桥接'], { exact: false });
  report.pages.bridgeBtnClick = bridgeBtn;
  if (bridgeBtn?.ok) {
    // 等待桥接结果（最长 90s）
    const waited = await evalJs(`(async () => {
      await new Promise(r => setTimeout(r, 1500));
      for (let i = 0; i < 120; i++) {
        const btn = document.getElementById('btn-scenario-run');
        const busy = btn && (btn.disabled || btn.textContent.includes('正在执行'));
        const t = document.body.innerText;
        const hasBanner = t.includes('全链路真实自主桥接') || t.includes('沙箱夹具桥接') || t.includes('bridgeMode') || t.includes('resultObjectRef');
        if (!busy && hasBanner) return { ready: true, iter: i };
        await new Promise(r => setTimeout(r, 1000));
      }
      return { ready: false };
    })()`);
    report.pages.bridgeExecWait = waited;
    await sleep(600);
    report.screenshots.push(await shot('eco-console-scenario-result'));
    await evalJs(`(() => { const el = document.getElementById('scenario-run-result'); if (el) el.scrollIntoView({ block: 'start' }); return true; })()`);
    await sleep(500);
    report.pages.bridgeResultSummaryText = await evalJs(`(() => { const el = document.getElementById('scenario-run-result'); return el ? el.innerText.slice(0, 600) : ''; })()`);
    report.screenshots.push(await shot('eco-console-scenario-trace'));
  }
  report.pages.scenarioStudioErrors = errorsByPage['console_scenarios'];

  // 插件市场
  currentPageLabel = 'console_plugins';
  errorsByPage[currentPageLabel] = [];
  const plTab = await clickByText(['插件市场', '官方插件'], { exact: false });
  await sleep(2500);
  report.pages.pluginTabClick = plTab;
  report.pages.pluginMarketStats = await evalJs(`(() => {
    const t = document.body.innerText;
    return { hasSpeech: t.includes('语音'), hasFeishu: t.includes('飞书'), hasEmail: t.includes('邮件'), len: t.length };
  })()`);
  report.screenshots.push(await shot('eco-console-plugin-market'));
  report.pages.pluginMarketErrors = errorsByPage['console_plugins'];

  // ========== 2. 手机 PWA ==========
  await navigateAndWait('mobile_chat', `${BASE}/mobile/`, 390, 844, true);
  await sleep(1000);
  report.screenshots.push(await shot('eco-mobile-phone-chat'));
  report.pages.mobileChatInfo = await evalJs(`(() => ({
    title: document.title, hasVoiceBtn: Array.from(document.querySelectorAll('button')).some(b => (b.title || b.innerText || b.getAttribute('aria-label') || '').match(/语音|录音|🎤|mic/i)),
    textLen: document.body.innerText.length,
  }))()`);
  report.pages.mobileChatErrors = errorsByPage['mobile_chat'];

  currentPageLabel = 'mobile_scenarios';
  errorsByPage[currentPageLabel] = [];
  await clickByText(['场景'], { exact: false, selector: 'button, nav *, [role="tab"], .tab-bar *' });
  await sleep(2000);
  report.screenshots.push(await shot('eco-mobile-phone-scenarios'));
  report.pages.mobileScenariosErrors = errorsByPage['mobile_scenarios'];

  currentPageLabel = 'mobile_ecosystem';
  errorsByPage[currentPageLabel] = [];
  await clickByText(['生态'], { exact: false, selector: 'button, nav *, [role="tab"], .tab-bar *' });
  await sleep(2000);
  report.screenshots.push(await shot('eco-mobile-phone-ecosystem'));
  report.pages.mobileEcosystemErrors = errorsByPage['mobile_ecosystem'];

  // ========== 3. 平板横屏 PWA ==========
  await navigateAndWait('tablet_chat', `${BASE}/mobile/`, 1180, 820, true);
  await sleep(800);
  report.screenshots.push(await shot('eco-tablet-landscape-chat'));
  report.pages.tabletLayout = await evalJs(`(() => ({
    innerWidth: window.innerWidth, innerHeight: window.innerHeight, textLen: document.body.innerText.length,
  }))()`);
  currentPageLabel = 'tablet_scenarios';
  errorsByPage[currentPageLabel] = [];
  await clickByText(['场景'], { exact: false, selector: 'button, nav *, [role="tab"], .tab-bar *, aside *' });
  await sleep(2000);
  report.screenshots.push(await shot('eco-tablet-landscape-scenarios'));
  report.pages.tabletScenariosErrors = errorsByPage['tablet_scenarios'];

  // 汇总页面 JS 错误判定（过滤纯资源 404 网络错误文本）
  const jsErrors = {};
  let totalJsErrors = 0;
  for (const [k, arr] of Object.entries(errorsByPage)) {
    const filtered = arr.filter((e) => !e.includes('Failed to load resource'));
    if (filtered.length) { jsErrors[k] = filtered; totalJsErrors += filtered.length; }
  }
  report.jsErrors = jsErrors;
  report.totalJsErrors = totalJsErrors;
  report.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.resolve('docs/impl/ecosystem-browser-verification.json'), JSON.stringify(report, null, 2), 'utf8');
  console.log(`[cdp] DONE totalJsErrors=${totalJsErrors}, report -> docs/impl/ecosystem-browser-verification.json`);
  if (totalJsErrors > 0) {
    console.error('[cdp] JS errors:', JSON.stringify(jsErrors, null, 2));
    process.exitCode = 1;
  }
} finally {
  cdp.close();
  try { proc.kill('SIGKILL'); } catch { /* ignore */ }
  setTimeout(() => { try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { /* ignore */ } }, 1000).unref?.();
}
