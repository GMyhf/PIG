import { pigWordmarkSVG } from '/ui/wordmark.js';

const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => Array.from(root.querySelectorAll(s));
const IS_SHOT = new URLSearchParams(location.search).has('shot');

// 统一中文友好标签：界面绝不直接暴露内部英文枚举 ID
const LABELS = {
  // dataFlow
  owned_nodes_only: '仅限自有设备',
  trusted_grid: '受信网格内',
  public_allowed: '允许外部云端',
  // sourceKind
  user_stated: '我亲口说的',
  inferred: '推测得出',
  tool_derived: '工具整理',
  imported: '外部导入',
  // maturity
  provisional: '待确认假设',
  confirmed: '已确认',
  contested: '存在分歧',
  // memory kind
  fact: '事实',
  preference: '偏好',
  profile: '个人资料',
  experience: '经验',
  // policy decisions
  require_approval: '需要审批',
  permit_consumed: '已凭授权执行',
  policy_allow: '规则放行',
  auto_allow: '自动放行',
  forbid: '已禁止',
  allow: '已允许',
  // connectivity & deployment
  online: '在线', offline: '离线', internet_offline: '断外网（局域网可用）', standalone: '单机离线',
  grid_partition: '网格分区', cloud: '外部云端', local: '本机', lan: '局域网',
  // status
  succeeded: '已完成', failed: '未完成', paused_input_required: '等待审批', paused_checkpoint: '暂停待恢复', running: '执行中', queued: '排队中',
  pass: '通过', fail: '未通过',
};

function labelOf(v, fallback = '其他') {
  if (v === undefined || v === null || v === '') return fallback;
  const s = String(v);
  return LABELS[s] || (s.length > 22 ? s.slice(0, 10) + '…' : s);
}

function humanCapabilityName(capId) {
  const map = {
    'ui.demo.highRiskWrite': '跨设备数据写入（演示）',
    'compute.code.exec': '运行本地代码计算',
    'memory.query': '查询长期记忆',
    'emulator.cloudSync': '模拟器云端同步',
    'ai.pig.llm.complete': '调用外部模型对话',
    'ai.pig.embedding.embed': '生成文本向量',
  };
  return map[capId] || '受权限保护的操作';
}

async function api(path, method = 'GET', body) {
  const opts = { method, headers: {} };
  if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
  const r = await fetch(path, opts);
  const txt = await r.text();
  let data;
  try { data = JSON.parse(txt); } catch { data = { raw: txt }; }
  if (!r.ok || data?.ok === false) {
    const listMsg = Array.isArray(data?.errors) && data.errors.length
      ? data.errors.map(x => (typeof x === 'string' ? x : (x?.message || JSON.stringify(x)))).join('；')
      : '';
    const msg = data?.error?.message || (typeof data?.error === 'string' ? data.error : '') || data?.message || listMsg || `请求失败 (${r.status})`;
    const err = new Error(msg);
    err.status = r.status;
    err.data = data;
    throw err;
  }
  return data;
}

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function toast(msg, type = 'ok') {
  const wrap = $('#toast-wrap');
  const el = document.createElement('div');
  el.className = 'toast' + (type === 'err' ? ' err' : '');
  el.textContent = msg;
  el.onclick = () => el.remove();
  wrap.appendChild(el);
  setTimeout(() => { try { el.remove(); } catch { /* ignore */ } }, 5200);
}

// Mount decorative wordmark (solid color swash italic, no gradient fill)
if ($('#brand-wordmark')) $('#brand-wordmark').textContent = 'PIG';
if ($('#splash-wordmark')) $('#splash-wordmark').innerHTML = pigWordmarkSVG('pig-wordmark-lg');

// ---------- Theme & font ----------
function applyAppearance({ theme, font } = {}) {
  if (theme) { document.documentElement.dataset.theme = theme; localStorage.setItem('pig-theme', theme); }
  if (font) { document.documentElement.dataset.font = font; localStorage.setItem('pig-font', font); }
}
applyAppearance({ theme: localStorage.getItem('pig-theme') || 'auto', font: localStorage.getItem('pig-font') || 'md' });
$('#ui-theme').value = localStorage.getItem('pig-theme') || 'auto';
$('#ui-font').value = localStorage.getItem('pig-font') || 'md';

// ---------- Connect Splash Animation ----------
let splashAnimId = null;
function runConnectSplash() {
  const sp = $('#connect-splash');
  if (!sp) return;
  sp.classList.remove('done');
  cancelAnimationFrame(splashAnimId);
  const c = $('#splash-canvas');
  const ctx = c.getContext('2d');
  const nodes = [
    { x: 160, y: 70, label: '本机' },
    { x: 52, y: 32, label: '服务器' },
    { x: 266, y: 34, label: '设备' },
    { x: 160, y: 126, label: '记忆' },
  ];
  const t0 = performance.now();
  const steps = [
    { at: 0, text: '正在接入个人智能网格…', sub: '初始化本地加密身份与记忆库' },
    { at: 600, text: '正在握手连接远端节点…', sub: '校验设备信任与链路延迟' },
    { at: 1250, text: '网格已接入 ✓', sub: '浮窗、审批与记忆服务就绪' },
  ];
  function draw(now) {
    const elapsed = now - t0;
    ctx.clearRect(0, 0, c.width, c.height);
    const prog = Math.min(1, elapsed / 1150);
    const ease = 1 - Math.pow(1 - prog, 3);
    // Links with growing stroke
    ctx.strokeStyle = 'rgba(124,92,255,0.55)';
    ctx.lineWidth = 2;
    for (const n of nodes.slice(1)) {
      const ex = 160 + (n.x - 160) * ease;
      const ey = 70 + (n.y - 70) * ease;
      ctx.beginPath(); ctx.moveTo(160, 70); ctx.lineTo(ex, ey); ctx.stroke();
      if (prog > 0.4) {
        const t = ((elapsed / 900) % 1);
        const px = 160 + (n.x - 160) * t;
        const py = 70 + (n.y - 70) * t;
        ctx.fillStyle = '#ec4899';
        ctx.beginPath(); ctx.arc(px, py, 3.5, 0, Math.PI * 2); ctx.fill();
      }
    }
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      const scale = i === 0 ? 1 : Math.min(1, Math.max(0, (prog - i * 0.15) * 2));
      if (scale <= 0) continue;
      ctx.beginPath(); ctx.arc(n.x, n.y, (i === 0 ? 22 : 15) * scale, 0, Math.PI * 2);
      ctx.fillStyle = i === 0 ? '#7c5cff' : (i === 1 ? '#0d9488' : i === 2 ? '#db2777' : '#f59e0b');
      ctx.fill();
      ctx.lineWidth = 3; ctx.strokeStyle = '#ffffff'; ctx.stroke();
      ctx.fillStyle = '#322a59'; ctx.font = 'bold 12px sans-serif'; ctx.textAlign = 'center';
      if (scale > 0.6) ctx.fillText(n.label, n.x, n.y + (i === 0 ? -28 : 28));
    }
    for (const s of steps) if (elapsed >= s.at) { $('#splash-text').textContent = s.text; $('#splash-sub').textContent = s.sub; }
    if (elapsed < 1950) splashAnimId = requestAnimationFrame(draw);
    else sp.classList.add('done');
  }
  splashAnimId = requestAnimationFrame(draw);
}
$('#splash-skip').onclick = () => $('#connect-splash').classList.add('done');
$('#connect-splash').addEventListener('click', e => { if (e.target.id === 'connect-splash') $('#connect-splash').classList.add('done'); });
$('#btn-replay-connect').onclick = runConnectSplash;
if (!IS_SHOT && !sessionStorage.getItem('pig-connect-played')) {
  sessionStorage.setItem('pig-connect-played', '1');
  runConnectSplash();
} else {
  $('#connect-splash')?.classList.add('done');
}

// ---------- Tabs ----------
const tabs = ['cores', 'scenarios', 'plugins', 'overview', 'mesh', 'chat', 'approvals', 'memory', 'routine', 'settings'];
let currentTab = 'overview';
function switchTab(tab) {
  if (!tabs.includes(tab)) tab = 'overview';
  currentTab = tab;
  $$('.nav-item').forEach(el => el.classList.toggle('active', el.dataset.tab === tab));
  $$('.page').forEach(p => p.classList.toggle('active', p.id === `page-${tab}`));
  const titles = { cores: 'Core 可视化中心', scenarios: '场景桥接 Studio', plugins: '官方插件市场', overview: '总控制台', mesh: '组网拓扑', chat: '对话与任务', approvals: '审批中心', memory: '记忆库', routine: '自动化日程', settings: '系统设置' };
  document.title = `PIG · ${titles[tab]}`;
  if (typeof syncCorePolling === 'function') syncCorePolling();
  loadTabData(tab);
}
const navPaths = {
  overview: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  cores: 'M5 5h14v14H5z M9 9h6v6H9z M9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3',
  scenarios: 'M3 7h14l-4-4m4 4-4 4M21 17H7l4-4m-4 4 4 4',
  plugins: 'M3 7l9-5 9 5v10l-9 5-9-5z M3 7l9 5 9-5m-9 5v10',
  mesh: 'M9 3h6v5H9z M2 16h6v5H2z M16 16h6v5h-6z M5 16v-4h14v4m-7-4V8',
  chat: 'M3 4h18v13H9l-6 4z M8 9h8m-8 4h5',
  approvals: 'M12 2l8 3v7q0 6-8 10-8-4-8-10V5z M8 12l3 3 5-6',
  memory: 'M5 3h14v18H5z M9 3v18m3-13h4m-4 4h3',
  routine: 'M3 5h18v16H3z M3 10h18M8 2v6m8-6v6m-9 7h4',
  settings: 'M3 6h10m4 0h4M3 12h4m4 0h10M3 18h10m4 0h4 M13 4h4v4h-4z M7 10h4v4H7z M13 16h4v4h-4z',
};
$$('.nav-item').forEach(el => {
  el.tabIndex = 0;
  el.setAttribute('role', 'button');
  el.querySelector('.nav-left').insertAdjacentHTML('afterbegin',
    '<svg viewBox="0 0 24 24" aria-hidden="true" stroke-linejoin="round" stroke-linecap="round"><path d="' + navPaths[el.dataset.tab] + '"/></svg>');
  el.onclick = () => switchTab(el.dataset.tab);
  el.onkeydown = e => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); el.click(); }
  };
});
$$('[data-goto]').forEach(el => el.onclick = () => switchTab(el.dataset.goto));

function loadTabData(tab) {
  if (tab === 'cores') enterCoreCenter();
  if (tab === 'scenarios') enterScenarioStudio();
  if (tab === 'plugins') enterPluginMarket();
  if (tab === 'overview') loadOverview();
  if (tab === 'mesh') { loadTopology(true); refreshWallpaperStatus(); }
  if (tab === 'approvals') loadApprovals();
  if (tab === 'memory') loadMemorySearch();
  if (tab === 'routine') loadRoutines();
  if (tab === 'settings') { loadProviders(); loadModels(); loadSettings(); }
}

// ---------- Overview ----------
async function loadOverview() {
  try {
    const o = await api('/v1/ui/overview');
    $('#sb-node-status').textContent = `节点在线 · ${String(o.nodeId).slice(0, 12)}`;
    $('#panic-banner').classList.toggle('show', Boolean(o.panicActive));
    $('#offline-banner').classList.toggle('show', o.providersCount === 0);
    const energy = o.energy || {};
    const pct = energy.batteryPercent?.value ?? energy.socPercent;
    const mode = labelOf(o.connectivity?.mode || o.connectivity?.connectivityMode || 'online', '在线');
    $('#guide-heading').textContent = o.panicActive ? '已暂停外部操作' : '今天想做点什么？';
    $('#guide-desc').textContent = o.pendingApprovalsCount
      ? '有 ' + o.pendingApprovalsCount + ' 项操作等你确认。'
      : '目前没有待审批的操作。可以和我聊天，或查看今天的日程。';
    $('.node-indicator').classList.add('connected');
    const cards = [
      { label: '网络连接状态', goto: 'mesh', val: mode, hint: `节点 ${String(o.nodeId).slice(0, 12)}` },
      { label: '外部模型服务', goto: 'settings', val: o.providersCount ? `${o.providersCount} 个已接入` : '未配置', hint: '管理对话模型与连接', pill: o.providersCount ? 'ok' : 'warn' },
      { label: '待我审批', val: `${o.pendingApprovalsCount} 项`, hint: '查看请求和处理记录', pill: o.pendingApprovalsCount ? 'warn' : 'ok', goto: 'approvals' },
      { label: '长期记忆', goto: 'memory', val: `${o.memoryCount ?? 0} 条`, hint: '查看或搜索已保存的记忆' },
      { label: '可用能力', goto: 'cores', val: `${o.capabilitiesCount} 项`, hint: '本机工具与远程节点' },
      { label: '垂类模型', goto: 'settings', val: `${o.modelsInstalledCount} 款就绪`, hint: '语音转写与语义检索' },
      { label: '定时规则', goto: 'routine', val: `${o.routineCount} 条`, hint: '查看自动化日程' },
      { label: '急停保护', goto: 'settings', val: o.panicActive ? '已开启急停' : '正常运行', hint: o.panicActive ? '外部操作已冻结' : '无冻结状态', pill: o.panicActive ? 'err' : 'ok' },
    ];
    $('#stat-cards').innerHTML = cards.map(c =>
      '<button type="button" class="card stat-card" data-open-tab="' + c.goto + '">' +
      '<span class="stat-label">' + esc(c.label) + '</span>' +
      '<span class="stat-value ' + (c.pill || '') + '">' + esc(c.val) + '</span>' +
      '<span class="stat-hint">' + esc(c.hint) + '</span></button>').join('');
    $$('[data-open-tab]').forEach(el => el.onclick = () => switchTab(el.dataset.openTab));

    const stText = pct !== undefined && pct !== null ? `${pct}%` : '外接供电';
    $('#energy-pill').textContent = energy.powerSource === 'battery' ? '电池供电' : '外接电源';
    $('#energy-pill').className = 'pill ' + (energy.powerSource === 'battery' && Number(pct) < 20 ? 'warn' : 'ok');
    $('#energy-detail').innerHTML = `电量 <b>${esc(stText)}</b> · ${energy.powerSource === 'battery' ? '电池' : '外接电源'} · ${esc(energy.chargingState === 'full' ? '已充满' : energy.chargingState === 'charging' ? '充电中' : energy.powerSource === 'battery' ? '放电中' : '已接通')}`;

    const badge = $('#nav-approval-badge');
    badge.textContent = String(o.pendingApprovalsCount);
    badge.classList.toggle('hidden', o.pendingApprovalsCount === 0);

    const au = await api('/v1/policy/audit');
    const ok = au.verification?.ok !== false;
    $('#audit-chain-pill').textContent = ok ? `完整无篡改（${(au.entries || au.audit || []).length} 条）` : '记录异常';
    $('#audit-chain-pill').className = 'pill ' + (ok ? 'ok' : 'err');
    const rows = (au.entries || au.audit || []).slice(-6).reverse();
    $('#audit-recent').innerHTML = rows.length
      ? `<table><tr><th>序号</th><th>操作内容</th><th>处理结果</th></tr>${rows.map(r => `<tr><td>${esc(r.seq)}</td><td>${esc(humanCapabilityName(r.action))}</td><td><span class="pill ${String(r.decision).includes('allow') || String(r.decision).includes('consumed') ? 'ok' : String(r.decision) === 'forbid' ? 'err' : 'warn'}">${esc(labelOf(r.decision))}</span></td></tr>`).join('')}</table>`
      : '<div class="empty">暂无权限操作记录</div>';
  } catch (e) {
    $('.node-indicator').classList.remove('connected');
    $('#sb-node-status').textContent = '连接中断';
    toast('暂时连不上本地核心服务，请确认服务已启动', 'err');
  }
}
$('#btn-refresh-overview').onclick = loadOverview;

$('#btn-run-preflight').onclick = async () => {
  try {
    const r = await api('/v1/preflight', 'POST', { offlineMode: 'online' });
    const items = r.checks || r.items || [];
    $('#preflight-summary').innerHTML = `<span class="pill ${r.overall === 'pass' ? 'ok' : 'warn'}">${r.overall === 'pass' ? '全部通过' : '部分受限'}</span>`;
    $('#preflight-result').innerHTML = `<table>${items.map((c, i) => `<tr><td>第 ${i + 1} 项</td><td><span class="pill ${c.ok || c.status === 'pass' ? 'ok' : 'warn'}">${c.ok || c.status === 'pass' ? '通过' : '受限'}</span></td></tr>`).join('')}</table>`;
  } catch (e) { toast('预检失败：' + e.message, 'err'); }
};

async function setPanic(active) {
  try { await api('/v1/policy/panic', 'POST', { active }); toast(active ? '急停保护已开启' : '急停保护已解除'); loadOverview(); loadSettings(); if (typeof onConsolePanicChanged === 'function') onConsolePanicChanged(); }
  catch (e) { toast('操作失败：' + e.message, 'err'); }
}
$('#btn-panic-off-top').onclick = () => setPanic(false);
$('#btn-toggle-panic').onclick = async () => {
  const active = $('#settings-panic-pill').textContent.includes('开启');
  setPanic(!active);
};

// ---------- Mesh Topology Canvas Visualization ----------
let topoCache = { nodes: [], links: [], summary: {} };
let meshAnimId = null;
const canvasPositions = new Map();

function drawTopologyFrame(now) {
  const cv = $('#mesh-canvas');
  if (!cv || currentTab !== 'mesh') { meshAnimId = null; return; }
  const dpr = window.devicePixelRatio || 1;
  const rect = cv.getBoundingClientRect();
  const W = rect.width || 900, H = 430;
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const dark = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim().startsWith('#1') || getComputedStyle(document.documentElement).getPropertyValue('--bg-elev').trim().includes('29');
  ctx.clearRect(0, 0, W, H);

  // Subtle grid dots
  ctx.fillStyle = dark ? 'rgba(180,160,255,0.10)' : 'rgba(124,92,255,0.09)';
  for (let gx = 20; gx < W; gx += 28) for (let gy = 20; gy < H; gy += 28) { ctx.fillRect(gx, gy, 1.5, 1.5); }

  const nodes = topoCache.nodes || [];
  const links = topoCache.links || [];
  // Compute target positions: hub center, satellites in ellipse around hub
  const hub = nodes.find(n => n.kind === 'local') || nodes[0];
  const others = nodes.filter(n => n !== hub);
  const cx = W / 2, cy = H / 2 - 10;
  const targets = new Map();
  if (hub) targets.set(hub.nodeId, { x: cx, y: cy });
  others.forEach((n, i) => {
    const angle = -Math.PI / 2 + (i - (others.length - 1) / 2) * (Math.PI * 1.15 / Math.max(2, others.length)) + Math.PI * 0.25;
    targets.set(n.nodeId, { x: cx + Math.cos(angle) * Math.min(W * 0.36, 330), y: cy + Math.sin(angle) * 135 });
  });
  for (const n of nodes) {
    const t = targets.get(n.nodeId);
    let p = canvasPositions.get(n.nodeId);
    if (!p) { p = { x: cx, y: cy }; canvasPositions.set(n.nodeId, p); }
    p.x += (t.x - p.x) * 0.12; p.y += (t.y - p.y) * 0.12;
  }

  // Draw links & flowing packets
  for (const l of links) {
    const a = canvasPositions.get(l.from), b = canvasPositions.get(l.to);
    if (!a || !b) continue;
    const online = l.status === 'online';
    ctx.save();
    ctx.strokeStyle = online ? 'rgba(22,163,116,0.55)' : 'rgba(225,29,72,0.5)';
    ctx.lineWidth = online ? 2.4 : 2;
    if (!online) ctx.setLineDash([6, 6]);
    ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
    ctx.setLineDash([]);

    if (online) {
      for (let k = 0; k < 3; k++) {
        const t = ((now / 1800) + k / 3) % 1;
        const px = a.x + (b.x - a.x) * t, py = a.y + (b.y - a.y) * t;
        ctx.beginPath(); ctx.arc(px, py, 4, 0, Math.PI * 2);
        ctx.fillStyle = k === 0 ? '#f472b6' : '#34d399'; ctx.fill();
      }
    }
    // Latency pill on midpoint
    if (online && l.latencyMs !== null && l.latencyMs !== undefined) {
      const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      ctx.fillStyle = dark ? '#2a2350' : '#ffffff';
      roundRect(ctx, mx - 30, my - 12, 60, 22, 11); ctx.fill();
      ctx.strokeStyle = 'rgba(124,92,255,0.25)'; ctx.lineWidth = 1; ctx.stroke();
      ctx.fillStyle = dark ? '#e8e0ff' : '#3d2f78'; ctx.font = 'bold 11px sans-serif'; ctx.textAlign = 'center';
      ctx.fillText(`${l.latencyMs}ms`, mx, my + 4);
    }
    ctx.restore();
  }

  // Draw nodes
  for (const n of nodes) {
    const p = canvasPositions.get(n.nodeId);
    const online = n.status === 'online';
    const color = n.kind === 'local' ? '#7c5cff' : n.kind === 'ssh-server' ? '#0d9488' : '#db2777';
    ctx.save();
    // halo pulse
    const halo = 36 + 6 * Math.sin(now / 700 + n.nodeId.length);
    ctx.beginPath(); ctx.arc(p.x, p.y, halo, 0, Math.PI * 2);
    ctx.fillStyle = online ? hexAlpha(color, 0.12) : 'rgba(225,29,72,0.08)'; ctx.fill();

    // card
    const cw = 190, ch = 66;
    ctx.fillStyle = dark ? '#231d42' : '#ffffff';
    ctx.shadowColor = 'rgba(60,40,130,0.12)'; ctx.shadowBlur = 12; ctx.shadowOffsetY = 4;
    roundRect(ctx, p.x - cw / 2, p.y - ch / 2, cw, ch, 15); ctx.fill();
    ctx.shadowBlur = 0; ctx.shadowOffsetY = 0;
    ctx.lineWidth = 2; ctx.strokeStyle = online ? color : '#e11d48';
    roundRect(ctx, p.x - cw / 2, p.y - ch / 2, cw, ch, 15); ctx.stroke();

    // status dot
    ctx.beginPath(); ctx.arc(p.x - cw / 2 + 14, p.y - ch / 2 + 14, 4.5, 0, Math.PI * 2);
    ctx.fillStyle = online ? '#16a34a' : '#e11d48'; ctx.fill();

    ctx.fillStyle = dark ? '#f2edff' : '#241c48'; ctx.font = 'bold 13px sans-serif'; ctx.textAlign = 'center';
    ctx.fillText(String(n.name || '节点').slice(0, 15), p.x + 5, p.y - 4);
    ctx.fillStyle = online ? color : '#e11d48'; ctx.font = 'bold 11px sans-serif';
    const statusTxt = online ? (n.kind === 'ssh-server' ? 'SSH 已连接' : n.kind === 'emulator' ? '模拟节点在线' : '在线') : '离线';
    ctx.fillText(statusTxt, p.x, p.y + 14);
    ctx.restore();
  }
  meshAnimId = requestAnimationFrame(drawTopologyFrame);
}
function hexAlpha(hex, a) {
  const h = hex.replace('#', '');
  const r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
  return `rgba(${r},${g},${b},${a})`;
}
function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}

async function loadTopology(force = false) {
  try {
    const r = await api(force ? '/v1/mesh/probe' : '/v1/mesh/topology', force ? 'POST' : 'GET');
    topoCache = r;
    renderMeshNodeList();
    const s = r.summary || {};
    $('#mesh-status-banner').innerHTML = `当前拓扑共 <b>${s.total}</b> 个节点：<span class="pill ok">${s.online} 个在线</span> ${s.offline ? `<span class="pill err">${s.offline} 个离线</span>` : ''} ${s.demoActive ? '<span class="pill brand">三方模拟网格运行中</span>' : '<span class="kv-text">（点击上方「启动三方模拟网格」即可接入你的真实 SSH webserver 和模拟器节点）</span>'}`;
    if (currentTab === 'mesh' && !meshAnimId && !IS_SHOT) meshAnimId = requestAnimationFrame(drawTopologyFrame);
    if (currentTab === 'mesh' && IS_SHOT) drawTopologyFrame(1000);
  } catch (e) { toast('加载拓扑失败：' + e.message, 'err'); }
}

function renderMeshNodeList() {
  const wrap = $('#mesh-nodes-list');
  const nodes = topoCache.nodes || [];
  wrap.innerHTML = `<table><tr><th>节点名称</th><th>连接说明</th><th>状态</th><th>延迟</th><th>操作</th></tr>${nodes.map(n => `<tr>
    <td><strong>${esc(n.name)}</strong><div class="kv-text">${esc(n.detailText || '')}</div></td>
    <td class="kv-text">${esc(n.connectionLabel || '')}</td>
    <td><span class="pill ${n.status === 'online' ? 'ok' : 'err'}">${n.status === 'online' ? '在线' : '离线'}</span></td>
    <td>${n.latencyMs !== null && n.latencyMs !== undefined ? `${n.latencyMs} ms` : '—'}</td>
    <td><div class="row">
      <button class="btn sm" data-test-node="${esc(n.nodeId)}">测试链路</button>
      ${n.kind !== 'local' ? `<button class="btn sm ghost" data-remove-node="${esc(n.nodeId)}">移除</button>` : ''}
    </div></td>
  </tr>`).join('')}</table>`;
  wrap.querySelectorAll('[data-test-node]').forEach(b => b.onclick = async () => {
    b.textContent = '测试中…'; b.disabled = true;
    try {
      const r = await api('/v1/mesh/test-link', 'POST', { nodeId: b.dataset.testNode });
      toast(`链路正常（${r.latencyMs}ms）：${r.summaryText}`);
      $('#mesh-link-result').innerHTML = `<div class="banner show info" style="margin:0"><span>链路实测通过（${r.latencyMs}ms）：${esc(r.summaryText)}</span></div>`;
    } catch (e) { toast('链路测试未通过：' + e.message, 'err'); }
    loadTopology(true);
  });
  wrap.querySelectorAll('[data-remove-node]').forEach(b => b.onclick = async () => {
    const id = b.dataset.removeNode;
    if (id === 'node_emulator_device') await api('/v1/mesh/demo', 'POST', { action: 'stop' });
    else if (id.startsWith('ssh:') && (topoCache.summary || {}).demoActive) toast('SSH 服务器节点属于当前三方模拟网格，可点击「停止模拟网格」一起关闭');
    else await api('/v1/mesh/remove-node', 'POST', { nodeId: id });
    loadTopology(true);
  });
}

$('#btn-mesh-probe').onclick = () => loadTopology(true);
$('#btn-mesh-start-demo').onclick = async () => {
  const btn = $('#btn-mesh-start-demo');
  btn.disabled = true; btn.textContent = '正在连接节点…';
  try {
    const r = await api('/v1/mesh/demo', 'POST', { action: 'start' });
    toast(r.sshBridgeOk ? '三方模拟网格已启动：已真实连上你的 SSH webserver 与模拟器进程！' : '模拟器已启动，SSH 连接暂未建立（可检查 SSH 免密配置）', r.sshBridgeOk ? 'ok' : 'err');
  } catch (e) { toast('启动失败：' + e.message, 'err'); }
  btn.disabled = false; btn.textContent = '启动三方模拟网格';
  loadTopology(true);
};
$('#btn-mesh-stop-demo').onclick = async () => {
  await api('/v1/mesh/demo', 'POST', { action: 'stop' });
  toast('模拟网格已关闭，子节点已全部回收');
  loadTopology(true);
};

$('#mn-transport').onchange = () => {
  const ssh = $('#mn-transport').value === 'ssh';
  $('#mn-host-field').style.display = ssh ? 'none' : '';
  $('#mn-port-field').style.display = ssh ? 'none' : '';
  $('#mn-alias-field').style.display = ssh ? '' : 'none';
};
(async () => {
  try {
    const a = await api('/v1/mesh/ssh-aliases');
    if ($('#ssh-alias-list')) $('#ssh-alias-list').innerHTML = (a.aliases || []).map(x => `<option value="${esc(x)}">`).join('');
  } catch { /* ignore */ }
})();
$('#btn-mesh-add').onclick = async () => {
  const transport = $('#mn-transport').value;
  const body = {
    name: $('#mn-name').value.trim() || (transport === 'ssh' ? `SSH · ${$('#mn-alias').value}` : '自定义节点'),
    kind: $('#mn-kind').value, transport,
    isOwnedNode: $('#mn-owned').checked,
  };
  if (transport === 'ssh') body.alias = $('#mn-alias').value.trim() || 'webserver';
  else { body.host = $('#mn-host').value.trim(); body.port = Number($('#mn-port').value) || 17890; }
  if (!body.alias && !body.host) { $('#mn-msg').textContent = '请填写地址或 SSH 别名'; return; }
  try {
    await api('/v1/mesh/nodes', 'POST', body);
    $('#mn-msg').textContent = '已添加！'; $('#mn-name').value = '';
    loadTopology(true);
  } catch (e) { $('#mn-msg').textContent = '添加失败：' + e.message; }
};

// Wallpaper overlay controls
async function refreshWallpaperStatus() {
  try {
    const r = await api('/v1/wallpaper');
    $('#btn-wallpaper-toggle').textContent = r.enabled ? '关闭并恢复原壁纸' : '开启壁纸接入动画';
    $('#btn-wallpaper-toggle').dataset.on = r.enabled ? '1' : '0';
  } catch { /* ignore */ }
}
$('#btn-wallpaper-toggle').onclick = async () => {
  const next = $('#btn-wallpaper-toggle').dataset.on !== '1';
  const r = await api('/v1/wallpaper', 'POST', { enabled: next });
  toast(r.message);
  refreshWallpaperStatus();
};
$('#btn-wallpaper-preview').onclick = async () => {
  $('#wallpaper-preview-wrap').innerHTML = '<span class="kv-text">正在生成预览图（不会修改你的桌面壁纸）…</span>';
  const r = await api('/v1/wallpaper/preview', 'POST', {});
  $('#wallpaper-preview-wrap').innerHTML = `<img src="${esc(r.previewUrl)}" style="width:100%;max-height:260px;object-fit:cover;border-radius:10px;border:1px solid var(--border)" alt="桌面壁纸接入面板预览" /><div class="kv-text" style="margin-top:5px">这是原壁纸加上接入面板后的效果预览（未改动真实壁纸）。</div>`;
};

// ---------- Chat & Tasks ----------
$('#dag-json').value = JSON.stringify({ goal: '本地计算演示', dag: [{ stepId: 'calc', kind: 'capability', capabilityId: 'compute.code.exec', input: { language: 'node', code: 'console.log(JSON.stringify({ piApprox: 3.1415926 }))' } }] }, null, 2);

function addChatMsg(role, text, metaHtml = '') {
  const box = $('#chat-msgs');
  const el = document.createElement('div');
  el.className = 'msg ' + (role === 'user' ? 'user' : 'bot');
  if (metaHtml) el.innerHTML = `<div class="meta">${metaHtml}</div>`;
  const body = document.createElement('div'); body.className = 'md-body';
  body.innerHTML = globalThis.PigMarkdown ? globalThis.PigMarkdown.render(text) : esc(text);
  el.appendChild(body);
  box.appendChild(el); box.scrollTop = box.scrollHeight;
}
if (!$('#chat-msgs').children.length) {
  addChatMsg('bot', '你好！点右上角「去浮窗对话」可在猪球浮窗里直接聊天、查看历史消息与处理审批。', '<span class="pill brand">提示</span>');
}

async function sendChat() {
  const inp = $('#chat-input');
  const text = inp.value.trim();
  if (!text) return;
  inp.value = ''; addChatMsg('user', text);
  try {
    const selMode = $('#chat-mode').value;
    const body = selMode === 'auto' ? { message: text } : { message: text, mode: selMode };
    const r = await api('/v1/ui/chat', 'POST', body);
    if (r.status === 'paused_input_required' || r.status === 'require_approval') { addChatMsg('bot', r.answer || '这一步需要你的授权才能继续。', '<span class="pill warn">待审批</span>'); switchTab('approvals'); return; }
    const meta = r.mode === 'external_agent'
      ? (r.executed ? `<span class="pill ok">${esc(r.agentLabel || '外部智能体')}</span>` : '<span class="pill warn">外部智能体未完成</span>')
      : r.mode === 'llm' ? `<span class="pill brand">外部模型回答</span>` : r.mode === 'local_intent' ? '<span class="pill ok">本地直接执行</span>' : '<span class="pill warn">离线诚实说明</span>';
    addChatMsg('bot', r.answer || r.text || '', meta);
  } catch (e) { addChatMsg('bot', '调用失败：' + e.message); }
}
$('#btn-send-chat').onclick = sendChat;
$('#chat-input').addEventListener('keydown', e => { if (e.key === 'Enter') sendChat(); });
$$('[data-demo-dag]').forEach(btn => btn.onclick = async () => {
  const k = btn.dataset.demoDag;
  if (k === 'approval') {
    const r = await api('/v1/ui/demo-approval-task', 'POST', {});
    $('#stream-log').textContent = `审批演示任务已挂起（${labelOf(r.status)}），请在审批中心批准。`;
    switchTab('approvals'); return;
  }
  $('#dag-json').value = JSON.stringify(k === 'code' ? { goal: '本地计算演示', dag: [{ stepId: 'calc', kind: 'capability', capabilityId: 'compute.code.exec', input: { language: 'node', code: 'console.log(JSON.stringify({ ok: true, value: 6 * 7 }))' } }] } : { goal: '记忆检索', dag: [{ stepId: 'q', kind: 'capability', capabilityId: 'memory.query', input: { text: '冷原子', limit: 3 } }] }, null, 2);
});
$('#btn-run-dag').onclick = async () => {
  try {
    const spec = JSON.parse($('#dag-json').value);
    const r = await api('/v1/tasks', 'POST', { goal: spec.goal || '流程任务', dag: spec.dag, run: 'sync' });
    const res = r.run || r.task || r;
    $('#stream-log').textContent = `最终状态：${labelOf(res.status || r.status)}\n` + JSON.stringify(res.result ?? r.result ?? res, null, 2).slice(0, 1400);
    toast(`流程任务结束：${labelOf(res.status || r.status)}`);
  } catch (e) { toast('执行失败：' + e.message, 'err'); }
};

// ---------- Approvals ----------
function renderApprovalCard(a, onDone) {
  const div = document.createElement('div');
  div.className = 'approval-card';
  div.innerHTML = `
    <div class="space-between"><strong>${esc(a.goal || '待授权操作')}</strong><span class="pill warn">${esc(humanCapabilityName(a.capabilityId))}</span></div>
    <div class="kv-text" style="margin-top:6px">批准后执行的内容：</div>
    <pre>${esc(JSON.stringify(a.params, null, 2))}</pre>
    <div class="approval-actions">
      <button class="btn primary" data-d="approve_once">批准一次</button>
      <button class="btn" data-d="approve_task">本次任务允许</button>
      <button class="btn" data-d="approve_persistent">长期允许</button>
      <button class="btn danger" data-d="deny">拒绝</button>
    </div>
    <details class="raw-details"><summary>技术详情</summary><div class="kv-text mono">编号：${esc(a.taskId)}</div></details>`;
  div.querySelectorAll('[data-d]').forEach(btn => {
    btn.onclick = async () => {
      div.querySelectorAll('button').forEach(b => b.disabled = true);
      try {
        const r = await api('/v1/approvals/resolve', 'POST', { taskId: a.taskId, decision: btn.dataset.d });
        toast(`处理完成，结果：${labelOf(r.status)}`);
        if (onDone) onDone();
        loadApprovals(); refreshApprovalBadge();
      } catch (e) {
        toast('审批失败：' + e.message, 'err');
        div.querySelectorAll('button').forEach(b => b.disabled = false);
        loadApprovals();
      }
    };
  });
  return div;
}

async function loadApprovals() {
  try {
    const r = await api('/v1/approvals');
    const wrap = $('#approvals-list');
    wrap.innerHTML = '';
    if (!r.items.length) {
      wrap.innerHTML = '<div class="card"><div class="empty">当前没有等你审批的事项。<br/><br/><button class="btn sm" id="empty-demo-btn">生成一条审批演示</button></div></div>';
      $('#empty-demo-btn').onclick = async () => { await api('/v1/ui/demo-approval-task', 'POST', {}); loadApprovals(); refreshApprovalBadge(); };
      return;
    }
    r.items.forEach(a => wrap.appendChild(renderApprovalCard(a)));
  } catch (e) { toast('加载审批失败：' + e.message, 'err'); }
}
$('#btn-refresh-approvals').onclick = loadApprovals;
async function refreshApprovalBadge() {
  try {
    const r = await api('/v1/approvals');
    const b = $('#nav-approval-badge');
    b.textContent = String(r.items.length);
    b.classList.toggle('hidden', r.items.length === 0);
  } catch { /* ignore */ }
}

// ---------- Memory ----------
async function loadMemorySearch() {
  try {
    const slot = $('#mem-slot').value;
    const body = slot ? { slot, limit: 50 } : { text: $('#mem-q').value.trim() || '的', channels: $('#mem-channels').value, limit: 20 };
    const arr = await api('/v1/memory/query', 'POST', body);
    const list = Array.isArray(arr) ? arr : (arr.results || []);
    const wrap = $('#memory-results');
    if (!list.length) { wrap.innerHTML = '<div class="empty">没有找到匹配的记忆。</div>'; return; }
    wrap.innerHTML = list.map(m => {
      const prov = m.maturity === 'provisional';
      return `<div class="card" style="margin-bottom:10px;padding:14px">
        <div class="row">
          ${prov ? '<span class="pill warn">待确认假设</span>' : '<span class="pill ok">已确认</span>'}
          <span class="pill brand">${esc(labelOf(m.kind, '事实'))}</span>
          <span class="kv-text">来源：${esc(labelOf(m.sourceKind))}</span>
        </div>
        <div style="margin:10px 0;font-size:14px;line-height:1.55">${esc(m.body)}</div>
        <div class="row">
          <button class="btn sm" data-mfb="confirm" data-mid="${esc(m.memoryId)}">确认属实</button>
          <button class="btn sm danger" data-mfb="tombstone" data-mid="${esc(m.memoryId)}">删除</button>
        </div>
      </div>`;
    }).join('');
    wrap.querySelectorAll('[data-mfb]').forEach(btn => btn.onclick = async () => {
      await api('/v1/memory/feedback', 'POST', { memoryId: btn.dataset.mid, action: btn.dataset.mfb });
      toast('已更新记忆状态'); loadMemorySearch();
    });
  } catch (e) { $('#memory-results').innerHTML = '<div class="empty">检索失败</div>'; }
}
$('#btn-search-memory').onclick = loadMemorySearch;
$('#mem-q').addEventListener('keydown', e => { if (e.key === 'Enter') loadMemorySearch(); });
$('#btn-add-memory').onclick = async () => {
  const body = $('#mem-new-body').value.trim();
  if (!body) { toast('请输入记忆内容', 'err'); return; }
  const r = await api('/v1/memory/propose', 'POST', { body, kind: $('#mem-new-kind').value, sourceKind: $('#mem-new-source').value });
  $('#mem-add-result').innerHTML = r.status === 'committed' ? '<span class="pill ok">已记住</span>' : `<span class="pill warn">未直接记住</span>（涉及敏感或推断规则，已保护）`;
  $('#mem-new-body').value = '';
};

// ---------- Routines ----------
async function loadRoutines() {
  try {
    const r = await api('/v1/routines');
    const wrap = $('#routine-list');
    if (!r.rules.length) { wrap.innerHTML = '<div class="empty">还没有日程规则。</div>'; return; }
    wrap.innerHTML = r.rules.map(x => {
      const desc = x.kind === 'daily' ? `每天 ${esc(x.timeOfDay || '')} 提醒` : x.kind === 'interval' ? `每隔 ${Math.round(Number(x.intervalMs || 0) / 60000)} 分钟提醒` : '定时提醒一次';
      return `<div class="card" style="margin-bottom:10px;padding:13px">
        <div class="space-between"><strong>${esc(x.name)}</strong>
          <button class="btn sm ${x.enabled ? '' : 'primary'}" data-rt="${esc(x.ruleId || x.id)}" data-en="${x.enabled ? '0' : '1'}">${x.enabled ? '停用' : '启用'}</button></div>
        <div class="kv-text" style="margin-top:4px">${desc}</div>
      </div>`;
    }).join('');
    wrap.querySelectorAll('[data-rt]').forEach(b => b.onclick = async () => {
      await api('/v1/routines/toggle', 'POST', { ruleId: b.dataset.rt, enabled: b.dataset.en === '1' });
      loadRoutines();
    });
  } catch (e) { toast('加载日程失败', 'err'); }
}
$('#btn-refresh-routines').onclick = loadRoutines;
$('#rt-kind').onchange = () => {
  const k = $('#rt-kind').value;
  $('#rt-val').value = k === 'interval' ? '60' : '09:00';
};
$('#btn-add-routine').onclick = async () => {
  try {
    const name = $('#rt-goal').value.trim() || '猪伙伴提醒';
    const kind = $('#rt-kind').value;
    const val = $('#rt-val').value;
    const input = { name, kind, action: { capabilityId: 'ui.notify.bubble', payload: { text: $('#rt-notify').value.trim() || `日程提醒：${name}` } } };
    if (kind === 'interval') input.intervalMs = Math.max(1, Number(val) || 60) * 60_000;
    else if (kind === 'daily') input.timeOfDay = val;
    else input.runAt = new Date(val).toISOString();
    await api('/v1/routines', 'POST', input);
    $('#rt-add-msg').textContent = '已添加规则';
    loadRoutines();
  } catch (e) { $('#rt-add-msg').textContent = '添加失败：' + e.message; }
};

// ---------- Settings ----------
async function loadProviders() {
  try {
    const r = await api('/v1/providers');
    const list = r.providers || [];
    const wrap = $('#provider-list');
    if (!list.length) { wrap.innerHTML = '<div class="empty">尚未配置外部模型服务。</div>'; return; }
    wrap.innerHTML = list.map(p => `<div class="card" style="margin-bottom:10px;padding:13px">
      <div class="space-between"><strong>${esc(p.providerId)}</strong><span class="pill brand">${esc(labelOf(p.deployment || 'cloud', '外部云端'))}</span></div>
      <div class="kv-text" style="margin-top:5px">模型：${esc(p.defaultModel || '默认')} · ${p.hasCredential || p.credentialRef ? '密钥已加密保管 ✓' : '无需密钥'}</div>
      <div class="row" style="margin-top:8px"><button class="btn sm" data-probe="${esc(p.providerId)}">测试能否连通</button></div>
    </div>`).join('');
    wrap.querySelectorAll('[data-probe]').forEach(b => b.onclick = async () => {
      b.textContent = '测试中…'; b.disabled = true;
      try { await api('/v1/providers/probe', 'POST', { providerId: b.dataset.probe }); toast('模型服务可以连通！'); }
      catch (e) { toast('连不上模型服务：' + e.message, 'err'); }
      b.textContent = '测试能否连通'; b.disabled = false;
    });
  } catch { $('#provider-list').innerHTML = '<div class="empty">加载失败</div>'; }
}
$('#btn-refresh-providers').onclick = loadProviders;
$('#btn-add-provider').onclick = async () => {
  const body = { type: $('#pv-type').value, deployment: $('#pv-deployment').value, baseUrl: $('#pv-baseurl').value.trim(), model: $('#pv-model').value.trim() };
  if (!body.baseUrl || !body.model) { toast('请填写接口地址和模型名称', 'err'); return; }
  body.models = [body.model]; body.defaultModel = body.model;
  if ($('#pv-key').value.trim()) body.apiKey = $('#pv-key').value.trim();
  try {
    await api('/v1/providers', 'POST', body);
    $('#pv-key').value = ''; $('#pv-msg').textContent = '已保存';
    toast('模型服务已添加'); loadProviders(); loadOverview();
  } catch (e) { $('#pv-msg').textContent = '保存失败：' + e.message; }
};

async function loadModels() {
  try {
    const r = await api('/v1/models');
    const inst = r.installed || [];
    const keys = new Set(inst.map(x => x.modelKey || x.model_key));
    const rows = (r.catalog || []).map(c => {
      const key = c.modelKey || c.model_key;
      const has = keys.has(key);
      const job = (r.jobs || []).filter(j => j.modelKey === key).slice(-1)[0];
      const niceName = key.includes('asr') ? '中文语音转写模型（Paraformer）' : key.includes('bge') ? '中文语义向量模型（BGE-M3）' : key;
      return `<tr>
        <td><strong>${esc(niceName)}</strong><div class="kv-text">${has ? '已下载并通过哈希完整性校验' : '尚未下载，默认不自动下载'}</div></td>
        <td>${has ? '<span class="pill ok">已就绪</span>' : '<span class="pill">未下载</span>'}</td>
        <td>${job ? `<span class="pill ${job.status === 'done' ? 'ok' : job.status === 'failed' ? 'err' : 'warn'}">${job.status === 'done' ? '下载完成' : job.status === 'failed' ? '下载失败' : '下载中'}</span>` : ''}</td>
        <td><button class="btn sm primary" data-pull="${esc(key)}">${has ? '重新校验' : '下载模型'}</button></td>
      </tr>`;
    }).join('');
    $('#models-list').innerHTML = `<table><tr><th>模型用途</th><th>状态</th><th>进度</th><th>操作</th></tr>${rows}</table>`;
    $('#models-list').querySelectorAll('[data-pull]').forEach(b => b.onclick = async () => {
      await api('/v1/models/pull', 'POST', { modelKey: b.dataset.pull });
      toast('已开始后台下载模型'); setTimeout(loadModels, 1500);
    });
  } catch { $('#models-list').innerHTML = '<div class="empty">模型接口未响应</div>'; }
}
$('#btn-refresh-models').onclick = loadModels;
if (!IS_SHOT) setInterval(() => { if (currentTab === 'settings') loadModels(); }, 4000);

async function loadSettings() {
  try {
    const s = await api('/v1/settings');
    if (s.config?.dataFlow && $('#set-dataflow')) $('#set-dataflow').value = s.config.dataFlow;
    $('#settings-panic-pill').textContent = s.panicActive ? '急停保护已开启' : '运行正常';
    $('#settings-panic-pill').className = 'pill ' + (s.panicActive ? 'err' : 'ok');
    $('#btn-toggle-panic').textContent = s.panicActive ? '解除急停保护' : '触发急停保护';
    const skin = s.ui?.skin || 'mecha';
    $('#ui-skin').value = skin;
    $('#settings-skin-preview').src = skin === 'mochi' ? '/ui/assets/mocha.png' : '/ui/assets/mecha.png';
  } catch { /* ignore */ }
}
$('#ui-skin').onchange = () => { $('#settings-skin-preview').src = $('#ui-skin').value === 'mochi' ? '/ui/assets/mocha.png' : '/ui/assets/mecha.png'; };
$('#btn-save-privacy').onclick = async () => {
  await api('/v1/settings', 'POST', { dataFlow: $('#set-dataflow').value });
  toast('隐私设置已保存');
};
$('#btn-save-appearance').onclick = async () => {
  applyAppearance({ theme: $('#ui-theme').value, font: $('#ui-font').value });
  await api('/v1/pet/skin', 'POST', { skin: $('#ui-skin').value });
  await api('/v1/settings', 'POST', { ui: { theme: $('#ui-theme').value, font: $('#ui-font').value } });
  toast('外观设置已同步');
};

// ============================================================================
// Core 可视化中心 / 场景桥接 Studio / 官方插件市场
// 全部新逻辑独立命名与隔离 try/catch；任何单接口失败不影响原有 7 个 Tab。
// ============================================================================
Object.assign(LABELS, {
  partial: '部分完成', passed: '已通过', pending: '等待中', queued: '排队中', active: '运行中',
  draft: '草稿', ready_for_approval: '待审批上线', rolled_back: '已回滚',
  autonomous_full: '全链路自主桥接', bridged_with_sandbox_fixture: '沙箱夹具桥接',
  popup: '弹窗提醒', inbox_badge: '收件箱角标', deferred: '静默延后',
  balanced: '均衡', performance: '高性能',
});

const DELIVERY_LABELS = {
  official_core: '官方内核', official_plugin: '官方插件', unit: '单元',
  test_fixture: '测试桩', mock_fixture: '回放夹具',
};
function deliveryLabel(v) { return DELIVERY_LABELS[v] || (v ? String(v) : '未标注'); }
function deliveryPill(v) {
  const cls = v === 'official_core' ? 'brand' : v === 'official_plugin' ? 'ok' : v === 'test_fixture' || v === 'mock_fixture' ? 'warn' : 'info';
  return `<span class="pill ${cls}" title="${esc(v || '')}">${esc(deliveryLabel(v))}</span>`;
}
function asArray(v) { return Array.isArray(v) ? v : []; }
function firstDefined(...vals) { for (const v of vals) if (v !== undefined && v !== null) return v; return undefined; }
function shortText(v, n = 120) {
  const s = v === undefined || v === null ? '' : (typeof v === 'string' ? v : JSON.stringify(v));
  return s.length > n ? s.slice(0, n) + '…' : s;
}
function fmtTime(v) {
  if (!v) return '—';
  try { const d = new Date(v); return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleString('zh-CN', { hour12: false }); } catch { return String(v); }
}
function fmtBytes(n) {
  const num = Number(n);
  if (!Number.isFinite(num)) return '—';
  if (num < 1024) return `${num} B`;
  if (num < 1024 ** 2) return `${(num / 1024).toFixed(1)} KB`;
  if (num < 1024 ** 3) return `${(num / 1024 ** 2).toFixed(1)} MB`;
  return `${(num / 1024 ** 3).toFixed(2)} GB`;
}
function statusTone(s) {
  const v = String(s || '').toLowerCase();
  if (['succeeded', 'passed', 'pass', 'ok', 'healthy', 'online', 'active', 'committed', 'confirmed', 'enabled', 'done', 'completed'].some(k => v === k || v.includes(k))) return 'ok';
  if (['failed', 'fail', 'error', 'offline', 'rolled_back', 'forbid', 'denied', 'unhealthy', 'degraded'].some(k => v.includes(k))) return 'err';
  if (['running', 'paused', 'pending', 'provisional', 'draft', 'partial', 'queued', 'waiting', 'fixture'].some(k => v.includes(k))) return 'warn';
  return 'info';
}
function statusPill(s, customText) { return `<span class="pill ${statusTone(s)}">${esc(customText || labelOf(s, s || '未知'))}</span>`; }

// 通用美化结构渲染器：数组→小表格、对象→键值网格、深嵌套折叠，原始 JSON 单独折叠
function prettyTree(val, depth = 0) {
  if (val === undefined || val === null || val === '') return '<span class="viz-muted">—</span>';
  if (typeof val === 'boolean') return `<span class="pill ${val ? 'ok' : ''}">${val ? 'true' : 'false'}</span>`;
  if (typeof val === 'number') return `<span class="mono">${esc(Number.isFinite(val) ? val : String(val))}</span>`;
  if (typeof val !== 'object') return `<span>${esc(shortText(String(val), 360))}</span>`;
  if (Array.isArray(val)) {
    if (!val.length) return '<span class="viz-muted">（空列表）</span>';
    const list = val.slice(0, 12);
    let body;
    if (list.every(x => x === null || typeof x !== 'object')) {
      body = `<div class="viz-pill-row">${list.map(x => `<span class="pill">${esc(shortText(x, 60))}</span>`).join('')}${val.length > 12 ? `<span class="viz-muted">… 共 ${val.length} 项</span>` : ''}</div>`;
    } else {
      const keys = [];
      for (const row of list) if (row && typeof row === 'object') for (const k of Object.keys(row)) if (!keys.includes(k) && keys.length < 6) keys.push(k);
      if (keys.length) {
        body = `<div class="viz-mini-table-wrap"><table><thead><tr>${keys.map(k => `<th>${esc(k)}</th>`).join('')}</tr></thead><tbody>${list.map(row => `<tr>${keys.map(k => `<td>${row && typeof row === 'object' ? (typeof row[k] === 'object' && row[k] !== null ? `<span class="viz-muted">${esc(shortText(JSON.stringify(row[k]), 70))}</span>` : esc(shortText(row[k], 110))) : '<span class="viz-muted">—</span>'}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
      } else {
        body = `<div class="viz-muted">共 ${val.length} 个复合元素，展开详情查看</div>`;
      }
    }
    const inner = `${body}${val.length > 12 ? `<details class="viz-details"><summary>查看前 30 项摘要（共 ${val.length} 项）</summary>${val.slice(12, 30).map(x => `<div style="margin-top:6px">${prettyTree(x, depth + 2)}</div>`).join('')}</details>` : ''}`;
    return depth >= 2 ? `<details class="viz-details"><summary>列表 · ${val.length} 项（点击展开）</summary><div style="margin-top:8px">${inner}</div></details>` : inner;
  }
  const entries = Object.entries(val).filter(([, v]) => v !== undefined);
  if (!entries.length) return '<span class="viz-muted">（空对象）</span>';
  const limit = depth === 0 ? 24 : 14;
  const grid = `<div class="viz-kv-grid">${entries.slice(0, limit).map(([k, v]) => `<div class="viz-kv-item"><div class="viz-kv-key">${esc(k)}</div><div class="viz-kv-val">${prettyTree(v, depth + 1)}</div></div>`).join('')}</div>`;
  const more = entries.length > limit ? `<details class="viz-details"><summary>其余 ${entries.length - limit} 个字段</summary>${prettyTree(Object.fromEntries(entries.slice(limit)), depth + 1)}</details>` : '';
  return (depth >= 3 ? `<details class="viz-details"><summary>嵌套对象 · ${entries.length} 个字段</summary>` : '') + grid + more + (depth >= 3 ? '</details>' : '');
}
function rawJsonDetails(obj, label = '查看原始 JSON（开发者）') {
  let txt;
  try { txt = JSON.stringify(obj, null, 2); } catch { txt = String(obj); }
  return `<details class="viz-raw"><summary>${esc(label)}</summary><pre class="viz-json-pre mono">${esc(txt)}</pre></details>`;
}
function inlineErrorHtml(msg) { return `<div class="viz-error">${esc(msg)}</div>`; }
function summaryTextOf(obj) {
  if (obj === undefined || obj === null) return '';
  if (typeof obj === 'string') return obj;
  return firstDefined(obj.summary, obj.text, obj.body, obj.message, obj.outputSummary, obj.description, '') || '';
}
function metricNumber(v) {
  if (typeof v === 'number') return v;
  if (v && typeof v === 'object' && v.value !== undefined) return Number(v.value);
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}
function metricQualityOf(v) { return (v && typeof v === 'object' && (v.quality || v.meta?.quality)) || undefined; }
function qualityLabel(q) { return q === 'measured' ? '实测' : q === 'estimated' ? '估算' : q === 'unknown' ? '未知' : ''; }

const CORE_ORDER = [
  'setup', 'remote', 'provider', 'vault', 'policy', 'context', 'events', 'connectorFramework', 'packageManager',
  'data', 'memory', 'search', 'energy', 'calc', 'workflow',
  'analysis', 'agent', 'chat', 'routine', 'life', 'evolution', 'display', 'pet', 'camera',
];
const CORE_GROUPS = [
  { key: 'infra', label: '基础设施与横向服务', short: '基础与横向', color: '#7c5cff', ids: ['setup', 'remote', 'provider', 'vault', 'policy', 'context', 'events', 'connectorFramework', 'packageManager'] },
  { key: 'data', label: '数据与记忆层', short: '数据与记忆', color: '#0d9488', ids: ['data', 'memory', 'search'] },
  { key: 'compute', label: '调度与能源层', short: '调度与能源', color: '#d97706', ids: ['energy', 'calc', 'workflow'] },
  { key: 'intel', label: '智能与自动层', short: '智能与自动', color: '#db2777', ids: ['analysis', 'agent', 'chat', 'routine', 'life', 'evolution'] },
  { key: 'ui', label: '交互展示层', short: '交互展示', color: '#2563eb', ids: ['display', 'pet', 'camera'] },
];
const CORE_META = {
  setup: { label: '环境初始化', short: '环境初始化', pkg: '@pig/runtime' },
  remote: { label: '远程连接', short: '远程连接', pkg: '@pig/runtime' },
  provider: { label: '模型服务', short: '模型服务', pkg: '@pig/provider-core' },
  calc: { label: '科学计算', short: '科学计算', pkg: '@pig/calc-core' },
  energy: { label: '能源管理', short: '能源管理', pkg: '@pig/energy-core' },
  agent: { label: '智能体调度', short: '智能体', pkg: '@pig/agent-core' },
  analysis: { label: '任务拆解', short: '任务拆解', pkg: '@pig/analysis-core' },
  chat: { label: '对话引擎', short: '对话引擎', pkg: '@pig/chat-core' },
  memory: { label: '记忆系统', short: '记忆系统', pkg: '@pig/memory-core' },
  evolution: { label: '自进化流水线', short: '自进化', pkg: '@pig/evolution-core' },
  data: { label: '数据对象存储', short: '数据存储', pkg: '@pig/data-core' },
  search: { label: '跨源检索', short: '跨源检索', pkg: '@pig/search-core' },
  workflow: { label: '工作流引擎', short: '工作流', pkg: '@pig/workflow-core' },
  routine: { label: '日常自动化', short: '日程规则', pkg: '@pig/runtime' },
  life: { label: '生活主动服务', short: '主动服务', pkg: '@pig/runtime' },
  display: { label: '通知展示', short: '通知展示', pkg: '@pig/display-core' },
  pet: { label: '桌宠交互', short: '桌宠交互', pkg: '@pig/pet-core' },
  camera: { label: '视觉感知', short: '视觉感知', pkg: '@pig/camera-core' },
  context: { label: '上下文快照', short: '上下文', pkg: '@pig/runtime' },
  policy: { label: '权限与策略', short: '权限策略', pkg: '@pig/runtime' },
  vault: { label: '密钥保险箱', short: '密钥保险箱', pkg: '@pig/runtime' },
  events: { label: '事件总线', short: '事件总线', pkg: '@pig/runtime' },
  connectorFramework: { label: '连接器框架', short: '连接器框架', pkg: '@pig/runtime' },
  packageManager: { label: '包管理器', short: '包管理器', pkg: '@pig/runtime' },
};
function groupOfCore(id) { return CORE_GROUPS.find(g => g.ids.includes(id)) || CORE_GROUPS[0]; }
function normCoreId(raw, item) {
  const s = String(raw || '');
  if (CORE_META[s]) return s;
  if (s === 'routine.evaluateProactive' || /Life Core/i.test(String(item?.name || ''))) return 'life';
  if (CORE_META[s.split('.')[0]]) return s.split('.')[0];
  return s || 'unknown';
}

const coreState = {
  loaded: false, loadingAll: false, topoLoading: false, statusLoading: false,
  autoTopo: true, pollTimer: null, topology: { nodes: [], edges: [], activeCalls: [] },
  status: null, selectedId: 'workflow', summaryRenderedFor: null, subTab: 'inspect',
  inspectData: null, inspectCoreId: null, inspectLoading: false, inspectSeq: 0, workflowTaskId: '',
  configs: [], configsLoaded: false, configsLoading: false, configFormCoreId: null, configInitialRaw: {},
  configDirty: false, configSavedText: '', quickBusy: false,
};

function statusByCoreId() {
  const map = new Map();
  for (const c of asArray(coreState.status?.cores)) map.set(normCoreId(c.entry || c.name, c), c);
  return map;
}
function mergedCoreNodes() {
  const stMap = statusByCoreId();
  const tNodes = asArray(coreState.topology?.nodes);
  const byId = new Map();
  for (const id of CORE_ORDER) byId.set(id, { id });
  for (const n of tNodes) {
    const id = normCoreId(n.id || n.name, n);
    byId.set(id, { ...(byId.get(id) || {}), ...n, id });
  }
  for (const [id, s] of stMap) if (!byId.has(id)) byId.set(id, { id });
  return [...byId.values()].map(n => {
    const st = stMap.get(n.id) || {};
    const meta = CORE_META[n.id] || {};
    const grp = groupOfCore(n.id);
    const label = meta.label || (/[一-龥]/.test(String(n.name || '')) ? n.name : (n.name || n.id));
    const note = st.note || n.note || n.description || '';
    const pkg = n.package || st.package || meta.pkg || '—';
    return { ...st, ...n, id: n.id, label, shortName: meta.short || label, group: grp.key, groupColor: grp.color, note, package: pkg, statusItem: st };
  });
}
function selectedCoreInfo() { return mergedCoreNodes().find(n => n.id === coreState.selectedId) || { id: coreState.selectedId, label: coreState.selectedId, shortName: coreState.selectedId, note: '', deliveryClass: 'official_core' }; }

function rectBorderPoint(rect, tx, ty) {
  const dx = tx - rect.cx, dy = ty - rect.cy;
  if (!dx && !dy) return { x: rect.cx, y: rect.cy };
  const scale = 1 / Math.max(Math.abs(dx) / (rect.w / 2), Math.abs(dy) / (rect.h / 2));
  return { x: rect.cx + dx * scale, y: rect.cy + dy * scale };
}

function renderCoreTopologySvg() {
  const svg = $('#core-topology-svg');
  if (!svg) return;
  const nodes = mergedCoreNodes();
  const byId = new Map(nodes.map(n => [n.id, n]));
  const positions = new Map();
  const laneHtml = [];
  CORE_GROUPS.forEach((grp, gi) => {
    const y = 8 + gi * 110;
    const members = nodes.filter(n => n.group === grp.key);
    const gap = 8, availW = 956;
    const cw = members.length ? Math.min(132, (availW - (members.length - 1) * gap) / members.length) : 100;
    const totalW = members.length * cw + Math.max(0, members.length - 1) * gap;
    const startX = 22 + (956 - totalW) / 2;
    laneHtml.push(`<rect x="8" y="${y}" width="984" height="104" rx="14" fill="${grp.color}" fill-opacity="0.045" stroke="${grp.color}" stroke-opacity="0.2" />
      <text x="20" y="${y + 20}" font-size="12" font-weight="800" fill="${grp.color}">${esc(grp.label)} · ${members.length}</text>`);
    members.forEach((n, i) => {
      const x = startX + i * (cw + gap), cy = y + 31;
      positions.set(n.id, { x, y: cy, w: cw, h: 63, cx: x + cw / 2, cy: cy + 31.5 });
    });
  });

  const activeCalls = asArray(coreState.topology?.activeCalls);
  const activeIds = new Set(activeCalls.map(c => String(c.coreTag || '')));
  const selected = coreState.selectedId;
  const edges = asArray(coreState.topology?.edges);
  const edgeHtml = [];
  edges.slice(0, 220).forEach(e => {
    const a = positions.get(String(e.from)), b = positions.get(String(e.to));
    if (!a || !b) return;
    const relatedSel = String(e.from) === selected || String(e.to) === selected;
    const active = Boolean(e.active) || activeIds.has(String(e.to));
    const p1 = rectBorderPoint(a, b.cx, b.cy), p2 = rectBorderPoint(b, a.cx, a.cy);
    const my = (p1.y + p2.y) / 2;
    const d = Math.abs(p1.y - p2.y) > 24
      ? `M ${p1.x.toFixed(1)} ${p1.y.toFixed(1)} C ${p1.x.toFixed(1)} ${my.toFixed(1)}, ${p2.x.toFixed(1)} ${my.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`
      : `M ${p1.x.toFixed(1)} ${p1.y.toFixed(1)} C ${((p1.x + p2.x) / 2).toFixed(1)} ${p1.y.toFixed(1)}, ${((p1.x + p2.x) / 2).toFixed(1)} ${p2.y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
    const stroke = active || relatedSel ? '#7c5cff' : '#9c8cc9';
    const opacity = active ? 0.8 : relatedSel ? 0.55 : 0.16;
    const width = active ? 2.4 : relatedSel ? 1.8 : 1.1;
    edgeHtml.push(`<path d="${d}" fill="none" stroke="${stroke}" stroke-opacity="${opacity}" stroke-width="${width}" marker-end="url(#${active ? 'core-arrow-active' : 'core-arrow'})" />`);
    if (e.label && (active || (relatedSel && edges.length < 50))) {
      edgeHtml.push(`<text x="${((p1.x + p2.x) / 2).toFixed(1)}" y="${(my - 3).toFixed(1)}" font-size="9" fill="var(--text-2)" text-anchor="middle">${esc(shortText(e.label, 12))}</text>`);
    }
  });

  const nodeHtml = nodes.filter(n => positions.has(n.id)).map(n => {
    const p = positions.get(n.id);
    const activeCount = Number(n.activeCount || 0);
    const isActive = activeCount > 0 || n.active === true || activeIds.has(n.id);
    const inst = n.instantiated !== false && n.statusItem?.instantiated !== false && n.instantiated !== undefined ? Boolean(n.instantiated) : Boolean(n.statusItem?.instantiated);
    const dotColor = inst ? '#16a374' : '#94a3b8';
    const metric = n.metricText ? shortText(n.metricText, Math.max(8, Math.floor((p.w - 22) / 10))) : (inst ? '已实例化' : '未实例化');
    const nameFont = p.w < 92 ? 11 : 12;
    const maxChars = Math.max(3, Math.floor((p.w - 32) / nameFont));
    const title = `${n.label}（${n.id}）\n包：${n.package}\ndeliveryClass：${n.deliveryClass || '—'}${n.note ? '\n' + n.note : ''}`;
    return `<g class="core-topo-node ${n.id === selected ? 'selected' : ''}" data-core-id="${esc(n.id)}">
      <title>${esc(title)}</title>
      ${isActive ? `<rect class="core-node-active-ring" x="${p.x - 2}" y="${p.y - 2}" width="${p.w + 4}" height="${p.h + 4}" rx="13" />` : ''}
      <rect class="core-node-bg" x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" rx="11" stroke="${n.groupColor}" stroke-width="${n.id === selected ? 3 : 1.4}" />
      <circle cx="${p.x + 14}" cy="${p.y + 20}" r="4.5" fill="${dotColor}" />
      <text x="${p.x + 23}" y="${p.y + 24}" font-size="${nameFont}" font-weight="700" fill="var(--text)">${esc(shortText(n.shortName, maxChars))}</text>
      <text x="${p.x + 11}" y="${p.y + 45}" font-size="10" font-weight="600" fill="${isActive ? '#7c5cff' : 'var(--text-2)'}">${esc(isActive && !n.metricText ? `活跃调用 ×${Math.max(1, activeCount)}` : metric)}</text>
      <text x="${p.x + 11}" y="${p.y + 57}" font-size="8.5" fill="var(--muted)">${esc(deliveryLabel(n.deliveryClass || 'official_core'))}</text>
      ${activeCount > 0 ? `<rect x="${p.x + p.w - 27}" y="${p.y - 6}" width="25" height="17" rx="8.5" fill="#7c5cff" /><text x="${p.x + p.w - 14.5}" y="${p.y + 6}" text-anchor="middle" font-size="10" font-weight="800" fill="#fff">${activeCount > 99 ? '99+' : activeCount}</text>` : ''}
    </g>`;
  }).join('');

  svg.innerHTML = `<defs>
    <marker id="core-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5.5" markerHeight="5.5" orient="auto-start-reverse"><path d="M 0 1 L 9 5 L 0 9 z" fill="#9c8cc9" fill-opacity="0.5" /></marker>
    <marker id="core-arrow-active" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 9 5 L 0 9 z" fill="#7c5cff" /></marker>
  </defs>${laneHtml.join('')}${edgeHtml.join('')}${nodeHtml}`;
}

async function loadCoreTopologyOnly(silent = true) {
  if (coreState.topoLoading) return;
  coreState.topoLoading = true;
  try {
    const r = await api('/v1/cores/topology');
    coreState.topology = { nodes: asArray(r.nodes), edges: asArray(r.edges), activeCalls: asArray(r.activeCalls) };
    const inst = coreState.topology.nodes.filter(n => n.instantiated).length;
    if ($('#core-topology-meta')) $('#core-topology-meta').innerHTML = `共 <b>${coreState.topology.nodes.length}</b> 个拓扑节点（已实例化 ${inst}）· ${coreState.topology.edges.length} 条依赖边 · ${coreState.topology.activeCalls.length} 个活跃调用 · 更新于 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`;
    if (currentTab === 'cores') {
      renderCoreTopologySvg();
      renderCoreActiveCalls();
      refreshOpenProviderQuickOptions();
    }
  } catch (e) {
    if ($('#core-topology-meta')) $('#core-topology-meta').innerHTML = `<span style="color:var(--err)">拓扑读取失败：${esc(e.message)}（保留上次画面）</span>`;
    if (!silent) toast('刷新拓扑失败：' + e.message, 'err');
  } finally { coreState.topoLoading = false; }
}

async function loadCoreStatusInfo(silent = true) {
  if (coreState.statusLoading) return;
  coreState.statusLoading = true;
  try {
    const r = await api('/v1/cores/status');
    coreState.status = r;
  } catch (e) { if (!silent) toast('Core 状态读取失败：' + e.message, 'err'); }
  finally { coreState.statusLoading = false; }
}

function syncCorePolling() {
  if (coreState.pollTimer) { clearInterval(coreState.pollTimer); coreState.pollTimer = null; }
  coreState.autoTopo = $('#core-topo-auto') ? $('#core-topo-auto').checked : coreState.autoTopo;
  if (currentTab === 'cores' && coreState.autoTopo && !IS_SHOT) {
    coreState.pollTimer = setInterval(() => {
      if (currentTab !== 'cores' || !coreState.autoTopo) { syncCorePolling(); return; }
      loadCoreTopologyOnly(true);
    }, 3000);
  }
}

async function enterCoreCenter() {
  syncCorePolling();
  if (coreState.loaded || coreState.loadingAll) return;
  coreState.loadingAll = true;
  try {
    await Promise.all([loadCoreTopologyOnly(true), loadCoreStatusInfo(true)]);
    renderCoreTopologySvg();
    renderCoreSummaryStatic();
    renderCoreActiveCalls();
    coreState.loaded = true;
    loadCoreInspect();
    loadCoreConfigs(false);
  } catch (e) {
    if ($('#core-inspect-body')) $('#core-inspect-body').innerHTML = inlineErrorHtml('Core 中心加载异常：' + e.message);
  } finally { coreState.loadingAll = false; }
}

function renderCoreActiveCalls() {
  const wrap = $('#core-active-calls');
  if (!wrap) return;
  const all = asArray(coreState.topology?.activeCalls);
  const mine = all.filter(c => String(c.coreTag || '') === coreState.selectedId);
  const list = mine.length ? mine : [];
  wrap.innerHTML = list.length
    ? list.slice(0, 8).map(c => `<div class="space-between" style="font-size:12px;padding:4px 0;border-bottom:1px solid var(--border)"><span class="mono">${esc(c.capabilityId || '调用中')}</span><span class="pill brand">${Math.round(Number(c.elapsedMs || 0))} ms</span></div>`).join('') + (all.length ? `<div class="viz-muted" style="margin-top:5px">全局共 ${all.length} 个活跃调用</div>` : '')
    : `<div class="viz-muted">${all.length ? `该 Core 当前空闲（全局共 ${all.length} 个其他活跃调用）` : '当前无正在执行的活跃调用'}</div>`;
}

function renderCoreSummaryStatic() {
  const n = selectedCoreInfo();
  coreState.summaryRenderedFor = n.id;
  const head = $('#core-summary-head');
  if (head) {
    const inspect = coreState.inspectCoreId === n.id ? coreState.inspectData : null;
    const support = inspect?.support || inspect?.data?.support;
    const healthFlag = firstDefined(inspect?.healthy, inspect?.available, inspect?.ready);
    // status=active 仅代表实例存在；若 inspect 返回后端可用性/健康字段为 false，额外提示未就绪，不冒充可正常工作
    const backendNotReady = (support && support.supported === false) || healthFlag === false;
    const backendReady = (support && support.supported === true) || healthFlag === true;
    const readinessPill = backendNotReady
      ? `<span class="pill warn" title="运行时实例已创建，但实际后端能力未就绪，不代表可正常抓帧或执行">${n.id === 'camera' ? '⚠ 抓帧后端未就绪' : '⚠ 后端能力未就绪'}</span>`
      : backendReady
        ? `<span class="pill ok">${n.id === 'camera' ? '抓帧后端可用' : '后端能力可用'}</span>`
        : '';
    head.innerHTML = `<div class="space-between"><div><h2 style="margin:0;font-size:20px">${esc(n.label)}</h2><div class="viz-muted mono" style="margin-top:2px">${esc(n.id)}</div></div>${deliveryPill(n.deliveryClass || n.statusItem?.deliveryClass || 'official_core')}</div>
      <div class="viz-pill-row" style="margin-top:9px">${n.instantiated !== undefined ? statusPill(n.instantiated ? 'active' : 'offline', n.instantiated ? '已实例化' : '未实例化') : ''}${n.status ? statusPill(n.status, n.status === 'active' && backendNotReady ? '实例 active（未就绪）' : undefined) : ''}${readinessPill}<span class="pill">包：${esc(n.package || '—')}</span></div>
      <div class="viz-muted" style="margin-top:9px">${esc(n.note || '内核运行时组件，点击上方拓扑节点可切换查看。')}</div>`;
  }
  renderCoreQuickTest();
  renderCoreActiveCalls();
}

function quickProviderList() {
  return coreState.inspectCoreId === 'provider' ? asArray(coreState.inspectData?.providers) : [];
}
function quickTaskList() {
  return coreState.inspectCoreId === 'workflow' ? asArray(coreState.inspectData?.tasks) : [];
}
function renderCoreQuickTest() {
  const box = $('#core-quick-test');
  if (!box) return;
  const id = coreState.selectedId;
  let html = '';
  if (id === 'search') {
    html = `<div class="field"><label>跨源检索关键词</label><input id="qt-search-q" value="PIG 个人智能网格" placeholder="输入搜索词" /></div><button class="btn primary sm" data-qt-action="search">跨源检索测试</button>`;
  } else if (id === 'analysis') {
    html = `<div class="field"><label>需求文本（拆解为小步骤 DAG）</label><textarea id="qt-analysis-text" rows="3">明天下午整理项目会议纪要，拆解行动项并设置周五前提醒</textarea></div><label class="kv-text row" style="margin-bottom:8px;gap:6px"><input type="checkbox" id="qt-analysis-llm" style="width:auto" /> 允许调用外部 LLM 拆解</label><br/><button class="btn primary sm" data-qt-action="analysis">任务拆解测试</button>`;
  } else if (id === 'memory') {
    html = `<div class="field"><label>记忆召回问题</label><input id="qt-memory-q" value="我的研究偏好是什么" placeholder="输入要召回的问题" /></div><button class="btn primary sm" data-qt-action="memory">召回测试</button>`;
  } else if (id === 'routine' || id === 'life') {
    html = `<div class="form-row"><div class="field"><label>类别</label><select id="qt-pro-cat"><option value="schedule">日程 schedule</option><option value="health">健康 health</option><option value="study">学习 study</option><option value="life">生活 life</option><option value="system">系统 system</option></select></div><div class="field"><label>紧急度</label><select id="qt-pro-urgency"><option value="low">低 low</option><option value="normal" selected>普通 normal</option><option value="high">高 high</option><option value="urgent">紧急 urgent</option></select></div></div>
      <div class="field"><label>通知标题</label><input id="qt-pro-title" value="喝水与起身活动提醒" /></div><div class="field"><label>通知正文</label><input id="qt-pro-body" value="已连续工作一段时间，建议起身喝水并眺望远处。" /></div>
      <div class="row"><button class="btn primary sm" data-qt-action="proactive">模拟主动裁决</button><button class="btn sm" data-qt-action="tick">一键 tick_now</button></div>`;
  } else if (id === 'workflow') {
    html = `<div class="field"><label>最近流程任务</label><select id="qt-wf-select">${renderTaskOptionsHtml(quickTaskList(), coreState.workflowTaskId)}</select></div><button class="btn primary sm" data-qt-action="wf-view">在下方查看内部 DAG</button>`;
  } else if (id === 'provider') {
    html = `<div class="field"><label>Provider 服务</label><select id="qt-provider-select">${renderProviderOptionsHtml(quickProviderList())}</select></div><button class="btn primary sm" data-qt-action="probe">探活测试</button>`;
  } else if (id === 'policy') {
    html = `<div class="kv-text" style="margin-bottom:10px">策略与急停保护直接影响外部写入和高耗操作，急停切换会真实作用于运行实例。</div><div class="row"><button class="btn danger sm" data-qt-action="panic-on">触发急停</button><button class="btn sm" data-qt-action="panic-off">解除急停</button><button class="btn sm primary" data-qt-action="verify-audit">校验审计链</button></div>`;
  } else {
    const descMap = {
      setup: '环境初始化与自检信息可在下方「内部可视化」查看；此处提供即时数据刷新。',
      remote: '查看 SAS 配对、Tailscale 与局域网发现节点状态，验证组网连通信息。',
      data: '查看 Namespace 分布、最近归档对象、Manifest 与 CAS Blob 存储概况。',
      calc: '下方提供节点资源卡片与 L1/L2 选址评分测试器，可输入 capabilityId 打分。',
      energy: '下方展示电量、预算三段分配、能源模式实时切换与功率 EWMA 曲线。',
      agent: '下方展示角色卡、委派父子树与最近会话状态。',
      evolution: '下方以看板展示连接器草稿、待审批、已上线与回滚流水线。',
      chat: '下方展示对话线程、气泡预览与人设标签。',
      display: '查看通知收件箱、未读计数与最近投递记录。',
      pet: '查看桌宠交互事件流与陪伴状态。',
      camera: '查看摄像头隐私指示灯与硬件支持检测状态（只读透视，不擅自开启摄像头）。',
    };
    html = `<div class="viz-soft-box"><div class="kv-text">${esc(descMap[id] || '该 Core / 横向服务提供运行期内部状态透视。')}</div><div style="margin-top:10px"><button class="btn primary sm" data-qt-action="refresh-inspect">刷新内部数据</button></div></div>`;
  }
  box.innerHTML = html + '<div id="qt-result" class="core-quick-result"></div>';
}
function renderTaskOptionsHtml(tasks, selected) {
  if (!tasks.length) return `<option value="${esc(selected || '')}">${selected ? esc(shortText(selected, 36)) : '默认当前 DAG（暂无任务列表）'}</option>`;
  return tasks.slice(0, 60).map(t => {
    const id = String(t.taskId || t.id || '');
    const title = t.title || t.goal || t.name || id;
    return `<option value="${esc(id)}" ${String(selected || '') === id ? 'selected' : ''}>${esc(shortText(title, 28))}${t.status ? `（${esc(labelOf(t.status))}）` : ''}</option>`;
  }).join('');
}
function renderProviderOptionsHtml(providers) {
  if (!providers.length) return '<option value="">默认 Provider（未指定）</option>';
  return providers.map((p, i) => {
    const id = String(p.providerId || p.id || p.name || `provider-${i}`);
    return `<option value="${esc(id)}">${esc(shortText(p.name || p.providerId || id, 28))}${p.enabled === false ? '（停用）' : ''}</option>`;
  }).join('');
}
function refreshOpenProviderQuickOptions() {
  const sel = $('#qt-provider-select');
  if (sel && coreState.selectedId === 'provider' && coreState.inspectCoreId === 'provider') {
    const prev = sel.value;
    sel.innerHTML = renderProviderOptionsHtml(quickProviderList());
    if ([...sel.options].some(o => o.value === prev)) sel.value = prev;
  }
}
function updateQuickWorkflowOptions() {
  const sel = $('#qt-wf-select');
  if (sel && coreState.selectedId === 'workflow') {
    const prev = coreState.workflowTaskId || sel.value;
    sel.innerHTML = renderTaskOptionsHtml(quickTaskList(), prev);
  }
}

function renderMemoryHitCards(listLike, limit = 15) {
  const list = Array.isArray(listLike) ? listLike : (asArray(listLike?.results).length ? listLike.results : asArray(listLike?.items || listLike?.hits || listLike?.memories));
  if (!list.length) return '<div class="viz-muted">没有命中的记忆条目（可换关键词或先写入记忆）。</div>';
  return `<div class="viz-muted" style="margin-bottom:7px">命中 <b>${list.length}</b> 条记忆</div>` + list.slice(0, limit).map(m => {
    const prov = m.maturity === 'provisional' || m.isProvisional === true;
    const body = m.body ?? m.text ?? m.content ?? m.title ?? summaryTextOf(m);
    const score = firstDefined(m.score, m.similarity, m.rankScore);
    return `<div class="mem-hit-card"><div class="viz-pill-row">
      ${prov ? '<span class="pill warn">[未确认假设] provisional</span>' : statusPill(m.maturity || 'confirmed', m.maturity === 'confirmed' ? '已确认' : undefined)}
      <span class="pill brand">${esc(labelOf(m.kind, m.kind || '记忆'))}</span>
      ${m.sourceKind ? `<span class="pill">${esc(labelOf(m.sourceKind, m.sourceKind))}</span>` : ''}
      ${score !== undefined ? `<span class="pill info">score ${esc(Number(score).toFixed ? Number(score).toFixed(3) : score)}</span>` : ''}
    </div><div class="mem-hit-body">${esc(shortText(body, 420))}</div></div>`;
  }).join('');
}
function unwrapActionResult(r) {
  if (r && r.actionResult !== undefined) return r.actionResult;
  if (r && r.result !== undefined && r.dag === undefined && r.snapshot === undefined) return r.result;
  return r;
}

async function runQuickCoreAction(action, btn) {
  const out = $('#qt-result');
  const setOut = html => { if (out && out.isConnected) out.innerHTML = html; };
  if (btn) { btn.disabled = true; btn.dataset.oldText = btn.textContent; btn.textContent = '执行中…'; }
  setOut(`<div class="viz-muted"><span class="viz-spinner"></span>正在调用 Core 测试接口…</div>`);
  const cid = coreState.selectedId;
  try {
    if (action === 'search') {
      const query = $('#qt-search-q')?.value.trim() || 'PIG';
      const r = await api(`/v1/cores/inspect/${encodeURIComponent(cid)}`, 'POST', { action: 'search_test', query });
      const ar = unwrapActionResult(r) || {};
      const results = asArray(ar.results || ar.items || ar.hits || (Array.isArray(ar) ? ar : []));
      const bySource = ar.bySource || ar.sourceCounts || (ar.sources && !Array.isArray(ar.sources) ? ar.sources : null);
      setOut(`<div class="viz-ok-box">跨源检索返回 <b>${firstDefined(ar.total, ar.count, results.length)}</b> 条结果</div>
        ${bySource ? `<div class="viz-section-title">各来源命中统计</div><div class="viz-pill-row">${Object.entries(bySource).map(([k, v]) => `<span class="pill brand">${esc(k)}：${esc(typeof v === 'object' ? (v.count ?? v.hits ?? JSON.stringify(v)) : v)}</span>`).join('')}</div>` : ''}
        <div style="margin-top:10px">${results.slice(0, 12).map(item => {
          const title = item.title || item.name || item.sourceName || item.source || '检索结果';
          const snip = item.snippet || item.summary || item.text || item.content || item.body || '';
          const url = item.url || item.link || item.href;
          return `<div class="mem-hit-card"><div class="space-between"><strong style="font-size:13px">${esc(shortText(title, 80))}</strong>${item.source ? `<span class="pill info">${esc(item.source)}</span>` : ''}</div><div class="viz-muted" style="margin-top:5px">${esc(shortText(snip, 200))}</div>${url ? `<div style="margin-top:5px"><a href="${esc(url)}" target="_blank" rel="noopener noreferrer" style="font-size:12px">打开来源链接 ↗</a></div>` : ''}</div>`;
        }).join('') || prettyTree(ar)}</div>`);
    } else if (action === 'analysis') {
      const text = $('#qt-analysis-text')?.value.trim() || '';
      if (!text) throw new Error('请输入需求文本');
      const allowLlm = Boolean($('#qt-analysis-llm')?.checked);
      const r = await api(`/v1/cores/inspect/${encodeURIComponent(cid)}`, 'POST', { action: 'decompose_test', text, allowLlm });
      const ar = unwrapActionResult(r) || {};
      const steps = asArray(ar.steps || ar.dag?.nodes || (Array.isArray(ar.dag) ? ar.dag : (Array.isArray(ar) ? ar : [])));
      setOut(`<div class="viz-ok-box">拆解完成：共 <b>${steps.length || firstDefined(ar.nodeCount, 0)}</b> 个步骤${ar.mode ? ` · 模式 ${esc(ar.mode)}` : ''}</div>
        ${steps.length ? `<div class="timeline-list" style="margin-top:10px">${steps.map((s, i) => `<div class="timeline-item" style="border-left-color:var(--brand)"><div class="space-between"><strong>${i + 1}. ${esc(shortText(s.title || s.name || s.id || s.stepId || '步骤', 60))}</strong><span class="pill brand">${esc(s.kind || s.type || 'step')}</span></div><div class="viz-muted" style="margin-top:4px">ID：${esc(s.id || s.stepId || '—')} · dependsOn：${esc(asArray(s.dependsOn || s.deps).join(', ') || '无（起始步骤）')}</div>${s.capabilityId ? `<div class="viz-muted mono">capability：${esc(s.capabilityId)}</div>` : ''}</div>`).join('')}</div>` : prettyTree(ar)}`);
    } else if (action === 'memory') {
      const text = $('#qt-memory-q')?.value.trim() || '';
      if (!text) throw new Error('请输入记忆召回问题');
      const r = await api('/v1/cores/inspect/memory', 'POST', { action: 'test_query', text });
      setOut(renderMemoryHitCards(unwrapActionResult(r)));
    } else if (action === 'proactive') {
      const payload = {
        action: 'simulate_proactive',
        category: $('#qt-pro-cat')?.value || 'life',
        title: $('#qt-pro-title')?.value.trim() || '模拟提醒',
        body: $('#qt-pro-body')?.value.trim() || '模拟主动通知内容',
        urgency: $('#qt-pro-urgency')?.value || 'normal',
      };
      const r = await api(`/v1/cores/inspect/${encodeURIComponent(cid)}`, 'POST', payload);
      const ar = unwrapActionResult(r) || {};
      renderProactiveDecision(setOut, ar);
    } else if (action === 'tick') {
      const r = await api(`/v1/cores/inspect/${encodeURIComponent(cid)}`, 'POST', { action: 'tick_now' });
      const ar = unwrapActionResult(r);
      setOut(`<div class="viz-ok-box">tick_now 已执行</div>${ar && (ar.channel || ar.decision || ar.delivered !== undefined) ? `<div style="margin-top:8px">${decisionSummaryHtml(ar)}</div>` : ''}<div style="margin-top:8px">${prettyTree(ar, 1)}</div>`);
    } else if (action === 'probe') {
      const providerId = $('#qt-provider-select')?.value || undefined;
      const r = await api('/v1/cores/inspect/provider', 'POST', { action: 'probe', ...(providerId ? { providerId } : {}) });
      const ar = unwrapActionResult(r) || {};
      setOut(`<div class="${ar.ok === false || ar.healthy === false ? 'viz-error' : 'viz-ok-box'}">Provider 探活${ar.ok === false || ar.healthy === false ? '未通过' : '完成'}${ar.latencyMs !== undefined ? ` · 延迟 ${esc(ar.latencyMs)} ms` : ''}</div><div style="margin-top:8px">${prettyTree(ar, 1)}</div>`);
      loadCoreInspect();
    } else if (action === 'wf-view') {
      const taskId = $('#qt-wf-select')?.value || '';
      setCoreSubTab('inspect');
      await loadCoreInspect(taskId || undefined);
      return;
    } else if (action === 'panic-on' || action === 'panic-off') {
      await setPanic(action === 'panic-on');
      if (coreState.selectedId === 'policy') loadCoreInspect();
      return;
    } else if (action === 'verify-audit') {
      const r = await api('/v1/cores/inspect/policy', 'POST', { action: 'verify_audit' });
      const ar = unwrapActionResult(r) || {};
      setOut(`<div class="${ar.ok === false ? 'viz-error' : 'viz-ok-box'}">审计链校验：${ar.ok === false ? '存在异常' : '通过 / 完整'}</div><div style="margin-top:8px">${prettyTree(ar, 1)}</div>`);
    } else if (action === 'refresh-inspect') {
      setCoreSubTab('inspect');
      await loadCoreInspect();
      setOut('<div class="viz-ok-box">内部数据已刷新（见下方「内部可视化」面板）。</div>');
      return;
    }
  } catch (e) {
    setOut(inlineErrorHtml('测试未完成：' + e.message));
    toast('Core 测试失败：' + e.message, 'err');
  } finally {
    if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = btn.dataset.oldText || '重新测试'; }
  }
}
function decisionSummaryHtml(ar) {
  const d = ar.decision && typeof ar.decision === 'object' ? { ...ar.decision, ...ar } : ar;
  const ch = d.channel || d.deliveryChannel || d.action || (d.popup === true ? 'popup' : d.popup === false ? 'inbox_badge' : '');
  const chText = ch === 'popup' ? '弹窗提醒（popup）' : ch === 'inbox_badge' ? '收件箱角标（inbox_badge）' : ch === 'deferred' ? '静默延后（deferred）' : (ch || '已记录裁决');
  const reason = d.reason || d.decisionReason || d.rationale || d.detail || '—';
  return `<div class="quick-decision-banner" style="border-left:4px solid ${ch === 'popup' ? '#7c5cff' : ch === 'inbox_badge' ? '#2563eb' : '#64748b'}"><strong>裁决结果：${esc(chText)}</strong><div class="kv-text" style="margin-top:5px">原因：${esc(reason)}</div></div>`;
}
function renderProactiveDecision(setOut, ar) {
  setOut(decisionSummaryHtml(ar) + `<details class="viz-details"><summary>完整裁决与上下文</summary>${prettyTree(ar, 1)}</details>`);
}

function onConsolePanicChanged() {
  if (currentTab === 'cores' && coreState.selectedId === 'policy') loadCoreInspect();
}

async function selectCore(id) {
  if (!id) return;
  coreState.selectedId = id;
  if (coreState.selectedId !== 'workflow') coreState.workflowTaskId = '';
  if (coreState.selectedId !== 'chat') coreState.chatThreadId = '';
  renderCoreTopologySvg();
  renderCoreSummaryStatic();
  if ($('#core-inspect-title')) $('#core-inspect-title').textContent = `${selectedCoreInfo().label} · 内部结构透视`;
  if (coreState.subTab === 'inspect') loadCoreInspect();
  else {
    if ($('#core-config-select')) $('#core-config-select').value = id;
    renderCoreConfigForm(id);
  }
}

function setCoreSubTab(tab) {
  coreState.subTab = tab === 'config' ? 'config' : 'inspect';
  $$('#core-subtabs [data-core-subtab]').forEach(b => b.classList.toggle('active', b.dataset.coreSubtab === coreState.subTab));
  $('#core-sub-inspect').style.display = coreState.subTab === 'inspect' ? '' : 'none';
  $('#core-sub-config').style.display = coreState.subTab === 'config' ? '' : 'none';
  if (coreState.subTab === 'inspect') {
    if (coreState.inspectCoreId !== coreState.selectedId || !coreState.inspectData) loadCoreInspect();
  } else {
    if (!coreState.configsLoaded) loadCoreConfigs(false).then(() => renderCoreConfigForm(coreState.selectedId));
    else {
      populateConfigSelect();
      renderCoreConfigForm(coreState.selectedId);
    }
  }
}

async function loadCoreInspect(taskId) {
  const coreId = coreState.selectedId;
  if (taskId !== undefined) coreState.workflowTaskId = String(taskId || '');
  const seq = ++coreState.inspectSeq;
  coreState.inspectLoading = true;
  if ($('#core-inspect-title')) $('#core-inspect-title').textContent = `${selectedCoreInfo().label} · 正在读取内部数据…`;
  const bodyEl = $('#core-inspect-body');
  if (bodyEl && coreState.inspectCoreId !== coreId) bodyEl.innerHTML = `<div class="empty"><span class="viz-spinner"></span>正在加载 ${esc(selectedCoreInfo().label)} 内部结构…</div>`;
  const body = {};
  if (coreId === 'workflow' && (taskId || coreState.workflowTaskId)) body.taskId = taskId || coreState.workflowTaskId;
  if (coreId === 'chat' && coreState.chatThreadId) body.threadId = coreState.chatThreadId;
  try {
    const r = await api(`/v1/cores/inspect/${encodeURIComponent(coreId)}`, 'POST', body);
    if (seq !== coreState.inspectSeq || coreId !== coreState.selectedId) return;
    const data = r && r.inspect && typeof r.inspect === 'object' ? r.inspect : r;
    coreState.inspectData = data;
    coreState.inspectCoreId = coreId;
    if ($('#core-inspect-title')) $('#core-inspect-title').textContent = `${selectedCoreInfo().label} · 数据更新于 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`;
    renderCoreSummaryStatic();
    try { renderCoreInspectBody(coreId, data); }
    catch (renderErr) { if (bodyEl) bodyEl.innerHTML = inlineErrorHtml('内部视图渲染降级：' + renderErr.message) + prettyTree(data, 1) + rawJsonDetails(data); }
    updateQuickWorkflowOptions();
    refreshOpenProviderQuickOptions();
  } catch (e) {
    if (seq !== coreState.inspectSeq || coreId !== coreState.selectedId) return;
    if (bodyEl) bodyEl.innerHTML = inlineErrorHtml(`读取 ${coreId} 内部数据失败：${e.message}`) + `<div class="row" style="margin-top:8px"><button class="btn sm primary" data-retry-inspect="1">重试加载</button></div>`;
  } finally { if (seq === coreState.inspectSeq) coreState.inspectLoading = false; }
}

function renderCoreInspectBody(coreId, data) {
  const el = $('#core-inspect-body');
  if (!el) return;
  const renderers = {
    workflow: renderWfInspect, memory: renderMemoryInspect, agent: renderAgentInspect, data: renderDataInspect,
    evolution: renderEvolutionInspect, provider: renderProviderInspect, calc: renderCalcInspect, energy: renderEnergyInspect,
    chat: renderChatInspect, routine: renderRoutineInspect, life: renderRoutineInspect, policy: renderPolicyInspect,
  };
  const fn = renderers[coreId];
  el.innerHTML = fn ? fn(data) : renderGenericCoreInspect(coreId, data);
}

async function loadCoreConfigs(force = false) {
  if (coreState.configsLoading) return;
  if (coreState.configsLoaded && !force) return;
  coreState.configsLoading = true;
  try {
    const r = await api('/v1/cores/config');
    coreState.configs = Array.isArray(r) ? r : asArray(r.configs);
    coreState.configsLoaded = true;
    populateConfigSelect();
  } catch (e) {
    if ($('#core-config-status')) $('#core-config-status').innerHTML = inlineErrorHtml('参数配置定义读取失败：' + e.message);
    populateConfigSelect();
  } finally { coreState.configsLoading = false; }
}
function populateConfigSelect() {
  const sel = $('#core-config-select');
  if (!sel) return;
  const prev = sel.value || coreState.selectedId;
  const ids = [...new Set([...coreState.configs.map(c => String(c.coreId || '')), ...CORE_ORDER].filter(Boolean))];
  sel.innerHTML = ids.map(id => {
    const cfg = coreState.configs.find(c => String(c.coreId) === id);
    return `<option value="${esc(id)}">${esc(cfg?.label || CORE_META[id]?.label || id)}（${esc(id)}）${cfg ? '' : ' · 默认托管'}</option>`;
  }).join('');
  if (ids.includes(prev)) sel.value = prev;
}
function cfgFieldRawValue(ctrl) {
  if (!ctrl) return '';
  if (ctrl.type === 'checkbox') return ctrl.checked ? 'true' : 'false';
  return String(ctrl.value ?? '');
}
function updateConfigDirtyFlag() {
  const form = $('#core-config-form');
  if (!form) return;
  let dirty = false;
  form.querySelectorAll('[data-cfg-key]').forEach(ctrl => {
    if (cfgFieldRawValue(ctrl) !== String(coreState.configInitialRaw[ctrl.dataset.cfgKey] ?? '')) dirty = true;
  });
  coreState.configDirty = dirty;
  const hint = $('#core-config-dirty-hint');
  if (hint) hint.innerHTML = dirty ? '<span class="pill warn">有未保存的修改</span>' : '<span class="pill ok">表单与已加载值一致</span>';
}
function renderCoreConfigForm(coreId) {
  const wrap = $('#core-config-form');
  if (!wrap) return;
  coreState.configFormCoreId = coreId;
  coreState.configDirty = false;
  const cfg = coreState.configs.find(c => String(c.coreId) === String(coreId));
  const saveBtn = $('#btn-core-config-save'), resetBtn = $('#btn-core-config-reset');
  if (saveBtn) saveBtn.disabled = !cfg;
  if (resetBtn) resetBtn.disabled = !cfg;
  if (!cfg) {
    coreState.configInitialRaw = {};
    wrap.innerHTML = `<div class="viz-soft-box"><div class="kv-text"><b>${esc(CORE_META[coreId]?.label || coreId)}</b>（${esc(coreId)}）暂无可编辑参数表单，运行参数由内核自动托管。</div>${coreState.configs.length ? `<div class="viz-muted" style="margin-top:6px">当前已开放配置的 Core：${esc(coreState.configs.map(c => c.coreId).join('、'))}</div>` : '<div class="viz-muted" style="margin-top:6px">可点击「重新读取配置」重试连接配置接口。</div>'}</div>`;
    return;
  }
  const vals = cfg.values || {};
  const fields = asArray(cfg.fields);
  coreState.configInitialRaw = {};
  const html = fields.map(f => {
    const key = f.key;
    const rawVal = vals[key] !== undefined ? vals[key] : f.default;
    const restartTag = f.restartRequired ? '<span class="pill warn">重启后完全生效</span>' : '<span class="pill ok">运行时实时生效</span>';
    let inputHtml = '';
    if (f.type === 'boolean') {
      const checked = Boolean(rawVal);
      inputHtml = `<label class="cfg-switch-label"><input type="checkbox" data-cfg-key="${esc(key)}" data-cfg-type="boolean" ${checked ? 'checked' : ''} /><span class="cfg-switch-ui"></span><span class="kv-text">${checked ? '已开启' : '已关闭'}</span></label>`;
    } else if (f.type === 'select') {
      const opts = asArray(f.options).map(o => (o && typeof o === 'object') ? o : { value: o, label: o });
      const hasCur = opts.some(o => String(o.value) === String(rawVal));
      inputHtml = `<select data-cfg-key="${esc(key)}" data-cfg-type="select">${!hasCur && rawVal !== undefined ? `<option value="${esc(rawVal)}" selected>${esc(rawVal)}</option>` : ''}${opts.map(o => `<option value="${esc(o.value)}" ${String(o.value) === String(rawVal) ? 'selected' : ''}>${esc(o.label ?? o.value)}</option>`).join('')}</select>`;
    } else if (f.type === 'object') {
      const txt = typeof rawVal === 'string' ? rawVal : JSON.stringify(rawVal ?? {}, null, 2);
      inputHtml = `<textarea rows="4" class="mono" data-cfg-key="${esc(key)}" data-cfg-type="object">${esc(txt)}</textarea>`;
    } else if (f.type === 'number') {
      inputHtml = `<input type="number" step="any" ${f.min !== undefined ? `min="${esc(f.min)}"` : ''} ${f.max !== undefined ? `max="${esc(f.max)}"` : ''} value="${esc(rawVal ?? '')}" data-cfg-key="${esc(key)}" data-cfg-type="number" />`;
    } else {
      inputHtml = `<input type="text" value="${esc(rawVal ?? '')}" data-cfg-key="${esc(key)}" data-cfg-type="string" />`;
    }
    return `<div class="cfg-field-card"><div class="cfg-field-head"><label>${esc(f.label || key)}</label><div class="viz-pill-row"><span class="pill">${esc(f.type || 'string')}</span>${restartTag}</div></div>${inputHtml}<div class="cfg-help">${esc(f.help || `配置键：${key}`)}</div></div>`;
  }).join('');
  wrap.innerHTML = `<div class="space-between" style="margin-bottom:10px"><div><strong>${esc(cfg.label || coreId)}</strong><div class="viz-muted">${esc(cfg.description || '')}</div></div><span id="core-config-dirty-hint" class="pill ok">表单与已加载值一致</span></div>${html || '<div class="empty">该 Core 暂无可配置字段</div>'}`;
  // 同步记录初始原始值（不依赖异步 setTimeout 的时序）
  wrap.querySelectorAll('[data-cfg-key]').forEach(ctrl => { coreState.configInitialRaw[ctrl.dataset.cfgKey] = cfgFieldRawValue(ctrl); });
}

async function saveCoreConfigForm() {
  const coreId = coreState.configFormCoreId || coreState.selectedId;
  const cfg = coreState.configs.find(c => String(c.coreId) === String(coreId));
  const statusEl = $('#core-config-status');
  if (!cfg) { toast('该 Core 暂无可保存的配置表单', 'err'); return; }
  const patch = {};
  const errors = [];
  $('#core-config-form')?.querySelectorAll('[data-cfg-key]').forEach(ctrl => {
    const key = ctrl.dataset.cfgKey, type = ctrl.dataset.cfgType;
    ctrl.classList.remove('cfg-input-invalid');
    const raw = cfgFieldRawValue(ctrl);
    if (raw === String(coreState.configInitialRaw[key] ?? '')) return;
    if (type === 'boolean') patch[key] = Boolean(ctrl.checked);
    else if (type === 'number') {
      const n = Number(raw);
      if (raw === '' || !Number.isFinite(n)) { errors.push(`${key}：请输入有效数字`); ctrl.classList.add('cfg-input-invalid'); }
      else patch[key] = n;
    } else if (type === 'object') {
      try { patch[key] = JSON.parse(raw); } catch (e) { errors.push(`${key}：JSON 格式不正确（${e.message}）`); ctrl.classList.add('cfg-input-invalid'); }
    } else patch[key] = raw;
  });
  if (errors.length) { statusEl.innerHTML = `<div class="viz-error">${errors.map(esc).join('<br/>')}</div>`; toast('请先修正表单中的校验错误', 'err'); return; }
  if (!Object.keys(patch).length) { toast('没有需要保存的参数修改'); return; }
  const btn = $('#btn-core-config-save');
  if (btn) { btn.disabled = true; btn.textContent = '正在应用…'; }
  try {
    const r = await api(`/v1/cores/config/${encodeURIComponent(coreId)}`, 'POST', { patch });
    const errList = r && r.errors !== undefined && r.errors !== null
      ? (Array.isArray(r.errors) ? r.errors : [r.errors])
      : [];
    const appliedValue = r?.applied;
    // 诚实判定：仅 ok !== false 且 applied !== false 且后端无错误列表时才显示绿色成功
    const appliedOk = r?.ok !== false && r?.applied !== false && errList.length === 0;
    if (appliedOk) {
      cfg.values = r.values && typeof r.values === 'object' ? r.values : { ...(cfg.values || {}), ...patch };
      renderCoreConfigForm(coreId);
      const now = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      $('#core-config-saved-at').textContent = `最近保存：${now}`;
      statusEl.innerHTML = `<div class="viz-ok-box">✓ 已保存并应用到运行实例${appliedValue !== undefined && typeof appliedValue !== 'object' ? `（applied：${esc(appliedValue)}）` : ''}</div>`;
      toast('已保存并应用到运行实例', 'ok');
    } else {
      const detailLines = errList.map(e => esc(typeof e === 'string' ? e : (e?.message || JSON.stringify(e))));
      if (!detailLines.length && appliedValue !== undefined) {
        detailLines.push(`applied：${esc(typeof appliedValue === 'object' ? JSON.stringify(appliedValue) : appliedValue)}`);
      }
      statusEl.innerHTML = `<div class="viz-warn-box" role="alert">⚠️ 配置已写入或校验未通过但未应用到运行实例，请修正后重试${detailLines.length ? `<div style="margin-top:7px">${detailLines.join('<br/>')}</div>` : ''}<div class="viz-muted" style="margin-top:6px">表单中的修改已保留，可修正后再次保存。</div></div>`;
      toast('配置未应用到运行实例，请查看错误并重试', 'err');
    }
  } catch (e) {
    const rawErrors = e?.data && e.data.errors !== undefined && e.data.errors !== null
      ? (Array.isArray(e.data.errors) ? e.data.errors : [e.data.errors])
      : [];
    const lines = [];
    if (e?.message) lines.push(e.message);
    for (const item of rawErrors) {
      const text = typeof item === 'string' ? item : (item?.message || JSON.stringify(item));
      if (text && !lines.includes(text)) lines.push(text);
    }
    const httpTag = e?.status ? `（HTTP ${esc(e.status)}${e?.data?.applied === false ? '，applied: false' : ''}）` : '';
    statusEl.innerHTML = `<div class="viz-error" role="alert">保存失败（未应用到运行实例）${httpTag}：配置已写入或校验未通过但未应用到运行实例，请修正后重试<div style="margin-top:7px">${lines.map(esc).join('<br/>')}</div><div style="margin-top:6px;font-weight:500">表单中的修改已保留。</div></div>`;
    toast('配置保存失败：' + (lines[0] || e.message), 'err');
  } finally { if (btn) { btn.disabled = false; btn.textContent = '保存并应用到运行实例'; } }
}

async function resetCoreConfigForm() {
  const coreId = coreState.configFormCoreId || coreState.selectedId;
  const cfg = coreState.configs.find(c => String(c.coreId) === String(coreId));
  if (!cfg) return;
  const statusEl = $('#core-config-status');
  try {
    const r = await api(`/v1/cores/config/${encodeURIComponent(coreId)}/reset`, 'POST', {});
    const defaults = {};
    asArray(cfg.fields).forEach(f => { defaults[f.key] = f.default; });
    cfg.values = r.values && typeof r.values === 'object' ? r.values : defaults;
    renderCoreConfigForm(coreId);
    $('#core-config-saved-at').textContent = `恢复默认于 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`;
    statusEl.innerHTML = '<div class="viz-ok-box">✓ 已恢复默认参数并应用到运行实例</div>';
    toast('已恢复该 Core 默认配置');
  } catch (e) { statusEl.innerHTML = inlineErrorHtml('恢复默认失败：' + e.message); toast('恢复默认失败：' + e.message, 'err'); }
}

function renderGenericCoreInspect(coreId, data) {
  const obj = data && typeof data === 'object' ? data : { value: data };
  const entries = Object.entries(obj).filter(([k]) => !['ok'].includes(k));
  const scalars = entries.filter(([, v]) => v === null || typeof v !== 'object');
  const arrays = entries.filter(([, v]) => Array.isArray(v));
  const objects = entries.filter(([, v]) => v && typeof v === 'object' && !Array.isArray(v));
  let html = `<div class="viz-stat-strip">${(scalars.length ? scalars : [['Core', coreId]]).slice(0, 8).map(([k, v]) => `<div class="viz-stat-box"><div class="k">${esc(k)}</div><div class="v" style="font-size:16px;word-break:break-all">${esc(shortText(v === null ? '—' : v, 42))}</div></div>`).join('')}</div>`;
  if (arrays.length) {
    html += arrays.slice(0, 6).map(([k, arr]) => {
      const titleMap = { inbox: '通知收件箱', events: '事件时间线', peers: '远端节点', lanDiscovered: '局域网发现设备', audit: '审计记录', messages: '消息记录', mobileGuidance: '移动端引导' };
      const cards = arr.slice(0, 15).map(item => {
        if (item && typeof item === 'object') {
          const title = shortText(firstDefined(item.title, item.name, item.capabilityId, item.type, item.kind, item.event, item.id) || '记录', 60);
          const time = item.time || item.createdAt || item.timestamp ? `<span class="pill">${esc(fmtTime(item.time || item.createdAt || item.timestamp))}</span>` : '';
          return `<div class="timeline-item"><div class="space-between"><strong>${esc(title)}</strong>${time}</div><div class="viz-muted" style="margin-top:4px">${esc(summaryTextOf(item) || shortText(JSON.stringify(item), 180))}</div></div>`;
        }
        return `<div class="timeline-item"><span class="kv-text">${esc(shortText(item, 180))}</span></div>`;
      }).join('');
      return `<div class="viz-section-title">${esc(titleMap[k] || k)} <span class="pill brand">${arr.length} 条</span></div>${arr.length ? `<div class="timeline-list">${cards}</div>${arr.length > 15 ? `<div class="viz-muted" style="margin-top:5px">仅展示前 15 条，完整内容见底部原始 JSON</div>` : ''}` : '<div class="viz-muted">当前为空</div>'}`;
    }).join('');
  }
  if (objects.length) {
    html += `<div class="viz-section-title">结构化详情卡片</div><div class="viz-grid-cards">${objects.slice(0, 10).map(([k, v]) => `<div class="viz-mini-card"><h4>${esc(k)}</h4>${prettyTree(v, 1)}</div>`).join('')}</div>`;
  }
  if (!arrays.length && !objects.length && scalars.length) html += `<div class="viz-soft-box" style="margin-top:12px">${prettyTree(obj, 0)}</div>`;
  return html + rawJsonDetails(data);
}

// ---------- Core 内部专属可视化组件 ----------
const WF_STATUS_COLORS = {
  succeeded: '#16a374', completed: '#16a374', passed: '#16a374', running: '#2563eb',
  failed: '#e11d48', error: '#e11d48', paused_input_required: '#d97706', paused_checkpoint: '#d97706',
  pending: '#94a3b8', queued: '#94a3b8', deferred: '#64748b',
};
function wfStatusColor(s) { return WF_STATUS_COLORS[String(s || '').toLowerCase()] || '#7c5cff'; }
function normalizeWfDag(dagRaw, data) {
  const nodesIn = asArray(Array.isArray(dagRaw) ? dagRaw : (dagRaw?.nodes || data?.nodes || []));
  const nodes = nodesIn.map((n, i) => {
    const key = String(n.id ?? n.nodeId ?? n.stepId ?? `step_${i}`);
    return { key, title: n.title || n.name || n.goal || n.label || key, kind: n.kind || n.type || 'step', status: n.status || 'pending', attemptCount: firstDefined(n.attemptCount, n.attempts, 0), outputPreview: firstDefined(n.outputPreview, n.outputSummary, n.summary, n.output), error: n.error || n.errorMessage, dependsOn: asArray(n.dependsOn || n.deps), raw: n };
  });
  const known = new Set(nodes.map(n => n.key));
  const edgeMap = new Map();
  const addEdge = (f, t) => { const fs = String(f || ''), ts = String(t || ''); if (known.has(fs) && known.has(ts) && fs !== ts) edgeMap.set(`${fs}->${ts}`, { from: fs, to: ts }); };
  asArray(!Array.isArray(dagRaw) ? dagRaw?.edges : []).forEach(e => {
    if (Array.isArray(e)) addEdge(e[0], e[1]); else addEdge(e.from ?? e.source, e.to ?? e.target);
  });
  nodes.forEach(n => n.dependsOn.forEach(d => addEdge(d, n.key)));
  return { nodes, edges: [...edgeMap.values()] };
}
function layoutWfDag(model) {
  const levels = new Map(model.nodes.map(n => [n.key, 0]));
  for (let pass = 0; pass < model.nodes.length; pass++) {
    let changed = false;
    for (const e of model.edges) {
      const next = Math.min(model.nodes.length - 1, (levels.get(e.from) || 0) + 1);
      if ((levels.get(e.to) || 0) < next) { levels.set(e.to, next); changed = true; }
    }
    if (!changed) break;
  }
  const cols = new Map();
  model.nodes.forEach(n => { const l = levels.get(n.key) || 0; if (!cols.has(l)) cols.set(l, []); cols.get(l).push(n); });
  const w = 178, h = 58, gapX = 42, gapY = 28, padX = 26, padY = 24;
  let maxRows = 1;
  const pos = new Map();
  [...cols.entries()].sort((a, b) => a[0] - b[0]).forEach(([l, list]) => {
    maxRows = Math.max(maxRows, list.length);
    list.forEach((n, row) => pos.set(n.key, { x: padX + l * (w + gapX), y: padY + row * (h + gapY), w, h }));
  });
  const svgW = Math.max(720, Math.max(0, ...cols.keys()) * (w + gapX) + w + padX * 2);
  const svgH = Math.max(210, maxRows * (h + gapY) + padY * 2);
  return { pos, w, h, svgW, svgH };
}
function renderWfNodeDetail(n) {
  if (!n) return '<div class="viz-muted">点击 DAG 中的任意步骤节点，查看输出预览、错误与参数详情。</div>';
  return `<div class="space-between"><strong style="font-size:14px">${esc(n.title)}</strong>${statusPill(n.status)}</div>
    <div class="viz-pill-row" style="margin-top:7px"><span class="pill brand">ID：${esc(n.key)}</span><span class="pill">kind：${esc(n.kind)}</span><span class="pill">尝试次数：${esc(n.attemptCount)}</span></div>
    ${n.outputPreview !== undefined && n.outputPreview !== null ? `<div class="trace-out" style="margin-top:9px">${esc(typeof n.outputPreview === 'string' ? n.outputPreview : JSON.stringify(n.outputPreview, null, 2))}</div>` : ''}
    ${n.error ? `<div class="viz-error" style="margin-top:8px">错误：${esc(typeof n.error === 'string' ? n.error : JSON.stringify(n.error))}</div>` : ''}
    ${rawJsonDetails(n.raw, '查看步骤原始字段')}`;
}
function renderWfInspect(data) {
  const tasks = asArray(data?.tasks);
  const taskId = coreState.workflowTaskId || String(data?.taskId || data?.dag?.taskId || tasks[0]?.taskId || tasks[0]?.id || '');
  if (taskId) coreState.workflowTaskId = taskId;
  const model = normalizeWfDag(data?.dag || data?.graph, data);
  const lay = layoutWfDag(model);
  coreState.wfNodeMap = new Map(model.nodes.map(n => [n.key, n]));
  const edgesHtml = model.edges.map(e => {
    const a = lay.pos.get(e.from), b = lay.pos.get(e.to);
    if (!a || !b) return '';
    const x1 = a.x + a.w, y1 = a.y + a.h / 2, x2 = b.x, y2 = b.y + b.h / 2;
    return `<path d="M ${x1} ${y1} C ${x1 + 28} ${y1}, ${x2 - 28} ${y2}, ${x2} ${y2}" fill="none" stroke="#9b8ac7" stroke-opacity="0.55" stroke-width="1.6" marker-end="url(#wf-dag-arrow)" />`;
  }).join('');
  const nodesHtml = model.nodes.map(n => {
    const p = lay.pos.get(n.key), c = wfStatusColor(n.status);
    return `<g class="wf-dag-node" data-wf-node="${esc(n.key)}">
      <rect class="wf-box ${n.status === 'running' ? 'wf-running-box' : ''}" x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" rx="11" stroke="${c}" stroke-width="2" />
      <rect x="${p.x}" y="${p.y + 8}" width="4" height="${p.h - 16}" rx="2" fill="${c}" />
      <circle cx="${p.x + 18}" cy="${p.y + 20}" r="4.5" fill="${c}" />
      <text x="${p.x + 28}" y="${p.y + 24}" font-size="12" font-weight="700" fill="var(--text)">${esc(shortText(n.title, 19))}</text>
      <text x="${p.x + 14}" y="${p.y + 43}" font-size="10" font-weight="600" fill="var(--text-2)">${esc(labelOf(n.status, n.status))} · ${esc(shortText(n.kind, 10))}${Number(n.attemptCount) > 1 ? ` ×${esc(n.attemptCount)}` : ''}</text>
    </g>`;
  }).join('');
  const legend = [['succeeded', '已完成（绿）'], ['running', '执行中（蓝脉冲）'], ['failed', '失败（红）'], ['paused_input_required', '待输入/审批（琥珀）'], ['pending', '待执行（灰）']];
  const defaultNode = model.nodes.find(n => n.status === 'running') || model.nodes[0];
  return `<div class="viz-toolbar-inline">
      <label class="kv-text" style="white-space:nowrap;font-weight:700">流程任务</label>
      <select id="wf-task-select" style="max-width:420px">${renderTaskOptionsHtml(tasks, taskId)}${!tasks.some(t => String(t.taskId || t.id) === taskId) && taskId ? `<option value="${esc(taskId)}" selected>当前指定任务 ${esc(taskId)}</option>` : ''}</select>
      ${data?.status ? statusPill(data.status) : ''}<span class="pill brand">节点 ${model.nodes.length} · 连线 ${model.edges.length}</span>
    </div>
    <div class="core-legend-row" style="margin-bottom:10px">${legend.map(([k, t]) => `<span><i style="background:${wfStatusColor(k)};width:10px;height:10px;border-radius:3px;display:inline-block;margin-right:4px"></i>${t}</span>`).join('')}</div>
    ${model.nodes.length ? `<div class="wf-dag-wrap"><svg class="wf-dag-svg" viewBox="0 0 ${lay.svgW} ${lay.svgH}" style="max-width:${lay.svgW}px">
      <defs><marker id="wf-dag-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M 0 1 L 9 5 L 0 9 z" fill="#9b8ac7" /></marker></defs>
      ${edgesHtml}${nodesHtml}
    </svg></div><div class="card viz-soft-box" id="wf-node-detail" style="margin-top:12px">${renderWfNodeDetail(defaultNode)}</div>`
    : `<div class="viz-soft-box">当前返回中没有可绘制的 DAG 节点。${tasks.length ? '可在上方选择具体任务加载其 DAG。' : '可点击「刷新内部数据」重试。'}</div>${prettyTree(data?.dag || data?.status, 1)}`}
    <div class="viz-section-title">任务概览（${tasks.length}）</div>
    ${tasks.length ? `<div class="viz-mini-table-wrap"><table><thead><tr><th>任务</th><th>taskId</th><th>状态</th><th>步骤数</th></tr></thead><tbody>${tasks.slice(0, 20).map(t => `<tr><td><button type="button" class="btn sm ghost" style="padding:2px 6px;font-weight:700;text-align:left" data-wf-load-task="${esc(t.taskId || t.id || '')}">${esc(shortText(t.title || t.goal || t.name || t.taskId, 50))}</button></td><td class="mono">${esc(shortText(t.taskId || t.id, 28))}</td><td>${statusPill(t.status)}</td><td>${esc(asArray(t.dag?.nodes || t.steps || t.dag).length || t.nodeCount || '—')}</td></tr>`).join('')}</tbody></table></div>` : '<div class="viz-muted">暂无最近任务列表</div>'}
    ${rawJsonDetails(data)}`;
}

function renderDistCard(title, dist) {
  const entries = dist && typeof dist === 'object' && !Array.isArray(dist) ? Object.entries(dist) : [];
  const total = entries.reduce((s, [, v]) => s + (Number(v) || 0), 0);
  const colors = ['#7c5cff', '#b57bff', '#16a374', '#0d9488', '#d97706', '#2563eb', '#db2777', '#64748b'];
  return `<div class="viz-mini-card"><h4>${esc(title)} <span class="pill">${total}</span></h4>
    ${entries.length ? entries.slice(0, 10).map(([k, v], i) => {
      const num = Number(v) || 0, pct = total ? Math.round(num / total * 100) : 0;
      return `<div class="viz-bar-row"><div class="viz-bar-head"><span>${esc(labelOf(k, k))}</span><span>${num}（${pct}%）</span></div><div class="dist-bar-track"><div class="dist-bar-fill" style="width:${pct}%;background:${colors[i % colors.length]}"></div></div></div>`;
    }).join('') : '<div class="viz-muted">暂无分布统计</div>'}
  </div>`;
}
function renderMemoryInspect(data) {
  const d = data?.distributions || {};
  const items = asArray(data?.items);
  const conflicts = asArray(data?.conflicts);
  const byMat = d.byMaturity || {};
  const matTotal = Object.values(byMat).reduce((s, v) => s + (Number(v) || 0), 0);
  const provRatio = firstDefined(data?.provisionalRatio, matTotal ? (Number(byMat.provisional) || 0) / matTotal : undefined);
  return `<div class="viz-stat-strip">
      <div class="viz-stat-box"><div class="k">当前样本记忆数</div><div class="v">${items.length || matTotal || 0}</div></div>
      <div class="viz-stat-box"><div class="k">待确认假设占比</div><div class="v" style="color:${Number(provRatio) > 0.3 ? 'var(--warn)' : 'var(--brand)'}">${provRatio !== undefined ? (Number(provRatio) * 100).toFixed(1) + '%' : '—'}</div></div>
      <div class="viz-stat-box"><div class="k">冲突组数</div><div class="v" style="color:${conflicts.length ? 'var(--warn)' : 'var(--ok)'}">${conflicts.length}</div></div>
    </div>
    <div class="dist-card-grid">
      ${renderDistCard('按类型 kind', d.byKind)}
      ${renderDistCard('按成熟度 maturity', d.byMaturity)}
      ${renderDistCard('按来源 sourceKind', d.bySourceKind)}
      ${d.byStatus ? renderDistCard('按状态 status', d.byStatus) : ''}
    </div>
    <div class="viz-soft-box" style="margin-bottom:14px">
      <div class="kv-text" style="font-weight:700;margin-bottom:7px">记忆召回测试（test_query）</div>
      <div class="viz-toolbar-inline" style="margin-bottom:0"><input id="insp-mem-q" value="我的研究偏好" placeholder="输入要召回的问题" /><button class="btn primary sm" data-inspect-action="memory-query" style="flex:0 0 auto">测试召回</button></div>
      <div id="insp-mem-query-result" style="margin-top:8px"></div>
    </div>
    <div class="viz-section-title">记忆卡片列表 <span class="pill brand">${items.length}</span></div>
    ${items.length ? `<div class="viz-grid-cards">${items.slice(0, 30).map(m => `<div class="viz-mini-card">
      <div class="viz-pill-row">${m.maturity === 'provisional' ? '<span class="pill warn">provisional · 未确认假设</span>' : statusPill(m.maturity || 'confirmed', m.maturity === 'confirmed' ? 'confirmed · 已确认' : undefined)}<span class="pill brand">${esc(labelOf(m.kind, m.kind || 'fact'))}</span></div>
      <div class="mem-hit-body">${esc(shortText(m.body ?? m.text ?? m.content ?? m.title ?? summaryTextOf(m), 260))}</div>
      <div class="viz-muted">来源：${esc(labelOf(m.sourceKind, m.sourceKind || '—'))} · ID：${esc(shortText(m.memoryId || m.id || '—', 22))}</div>
    </div>`).join('')}</div>${items.length > 30 ? `<div class="viz-muted" style="margin-top:6px">仅展示前 30 条，全部见底部原始 JSON。</div>` : ''}` : '<div class="viz-muted">items 列表为空（统计分布仍见上方）。</div>'}
    <div class="viz-section-title">冲突组（${conflicts.length}）</div>
    ${conflicts.length ? conflicts.map((c, i) => `<details class="viz-details"><summary>冲突组 #${i + 1} · ${esc(shortText(c.reason || c.topic || c.type || c.id || c.groupId || `${Object.keys(c).length} 个字段`, 70))}</summary><div style="margin-top:8px">${prettyTree(c, 1)}</div></details>`).join('') : '<div class="viz-muted">当前无待处理冲突组</div>'}
    ${rawJsonDetails(data)}`;
}

function buildDelegationHierarchy(items) {
  const list = asArray(items);
  if (!list.length) return [];
  if (!list.some(x => x && (x.parentId || x.parentDelegationId || x.parent))) return list;
  const nodes = new Map(list.map(x => { const id = String(x.delegationId || x.id || x.taskId || Math.random()); return [id, { ...x, _key: id, children: asArray(x.children) }]; }));
  const roots = [];
  for (const n of nodes.values()) {
    const pid = n.parentId || n.parentDelegationId || n.parent;
    if (pid && nodes.has(String(pid)) && String(pid) !== n._key) nodes.get(String(pid)).children.push(n);
    else roots.push(n);
  }
  return roots;
}
function renderDelegationTree(items, depth = 0) {
  const list = asArray(items);
  if (!list.length) return depth === 0 ? '<div class="viz-muted">暂无委派树记录</div>' : '';
  return `<div class="agent-tree" style="${depth ? 'margin-top:7px' : ''}">${list.slice(0, 40).map(n => {
    const title = n.title || n.task || n.goal || n.description || n.summary || n.delegationId || n.id || '委派任务';
    const kids = n.children || n.subtasks || n.subDelegations || n.nodes;
    return `<div class="agent-tree-node" style="margin-left:${Math.min(depth, 6) * 14}px;border-left-color:${statusTone(n.status) === 'ok' ? 'var(--ok)' : statusTone(n.status) === 'err' ? 'var(--err)' : statusTone(n.status) === 'warn' ? 'var(--warn)' : 'var(--brand)'}">
      <div class="space-between"><strong style="font-size:13px">${esc(shortText(title, 70))}</strong><div class="viz-pill-row">${n.role ? `<span class="pill brand">${esc(n.role)}</span>` : ''}${statusPill(n.status || 'queued')}</div></div>
      ${asArray(kids).length && depth < 6 ? renderDelegationTree(kids, depth + 1) : ''}
    </div>`;
  }).join('')}</div>`;
}
function renderAgentInspect(data) {
  const roles = asArray(data?.roles);
  const sessions = asArray(data?.sessions);
  const tree = asArray(data?.delegationTree).length ? data.delegationTree : buildDelegationHierarchy(data?.delegations);
  return `<div class="viz-section-title">角色卡片（roles）<span class="pill brand">${roles.length}</span></div>
    ${roles.length ? `<div class="viz-grid-cards">${roles.slice(0, 24).map(r => `<div class="viz-mini-card">
      <div class="space-between"><h4>${esc(r.name || r.roleId || r.id || '角色')}</h4>${r.maxTurns !== undefined ? `<span class="pill">maxTurns ${esc(r.maxTurns)}</span>` : ''}</div>
      <div class="viz-muted">${esc(shortText(r.systemPrompt || r.prompt || r.description || r.summary || '—', 150))}</div>
      ${asArray(r.tools || r.capabilities).length ? `<div class="viz-pill-row" style="margin-top:7px">${asArray(r.tools || r.capabilities).slice(0, 6).map(t => `<span class="pill">${esc(typeof t === 'string' ? t : (t.capabilityId || t.name || '工具'))}</span>`).join('')}</div>` : ''}
      ${(r.systemPrompt || r.prompt) && String(r.systemPrompt || r.prompt).length > 150 ? `<details class="viz-details"><summary>完整提示词</summary><div class="kv-text" style="margin-top:6px;white-space:pre-wrap">${esc(r.systemPrompt || r.prompt)}</div></details>` : ''}
    </div>`).join('')}</div>` : '<div class="viz-muted">暂无角色数据</div>'}
    <div class="viz-section-title">委派树（delegationTree / delegations）</div>
    ${renderDelegationTree(tree)}
    <div class="viz-section-title">最近会话（sessions）<span class="pill brand">${sessions.length}</span></div>
    ${sessions.length ? `<div class="viz-mini-table-wrap"><table><thead><tr><th>会话</th><th>状态</th><th>角色</th><th>消息/轮次</th><th>更新时间</th></tr></thead><tbody>${sessions.slice(0, 20).map(s => `<tr><td><strong>${esc(shortText(s.title || s.goal || s.sessionId || s.id, 42))}</strong></td><td>${statusPill(s.status)}</td><td>${esc(s.role || s.persona || '—')}</td><td>${esc(firstDefined(s.messageCount, s.turns, '—'))}</td><td>${esc(fmtTime(firstDefined(s.updatedAt, s.lastActiveAt, s.createdAt)))}</td></tr>`).join('')}</tbody></table></div>` : '<div class="viz-muted">暂无会话记录</div>'}
    ${rawJsonDetails(data)}`;
}

function renderDataInspect(data) {
  const namespaces = asArray(data?.namespaces);
  const objects = asArray(data?.recentObjects);
  const nsNorm = namespaces.map(n => typeof n === 'string' ? { name: n, count: undefined } : { name: n.namespace || n.name || n.id || 'ns', count: firstDefined(n.count, n.objectCount, n.objects, n.items), bytes: firstDefined(n.sizeBytes, n.bytes), raw: n });
  const maxCount = Math.max(1, ...nsNorm.map(n => Number(n.count) || 0));
  const blobs = data?.blobs;
  const blobCount = Array.isArray(blobs) ? blobs.length : firstDefined(blobs?.count, blobs?.blobCount, '—');
  const blobBytes = Array.isArray(blobs) ? blobs.reduce((s, b) => s + (Number(b?.sizeBytes || b?.size || 0)), 0) : firstDefined(blobs?.totalBytes, blobs?.bytes, undefined);
  return `<div class="viz-stat-strip">
      <div class="viz-stat-box"><div class="k">Namespace 数</div><div class="v">${nsNorm.length}</div></div>
      <div class="viz-stat-box"><div class="k">最近对象样本</div><div class="v">${objects.length}</div></div>
      <div class="viz-stat-box"><div class="k">CAS Blob 数量</div><div class="v">${esc(blobCount)}</div></div>
      <div class="viz-stat-box"><div class="k">CAS Blob 容量</div><div class="v" style="font-size:18px">${blobBytes !== undefined ? esc(fmtBytes(blobBytes)) : '—'}</div></div>
      <div class="viz-stat-box"><div class="k">数据冲突计数</div><div class="v" style="color:${Number(data?.conflictsCount || 0) ? 'var(--warn)' : 'var(--ok)'}">${esc(data?.conflictsCount ?? 0)}</div></div>
    </div>
    <div class="viz-grid-cards" style="margin-bottom:14px">
      <div class="viz-mini-card" style="grid-column:span 1"><h4>Namespace 对象分布</h4>${nsNorm.length ? nsNorm.slice(0, 12).map(n => `<div class="viz-bar-row"><div class="viz-bar-head"><span>${esc(n.name)}</span><span>${n.count !== undefined ? esc(n.count) : ''}${n.bytes !== undefined ? ' · ' + esc(fmtBytes(n.bytes)) : ''}</span></div>${n.count !== undefined ? `<div class="viz-progress"><i style="width:${Math.max(4, Math.round(n.count / maxCount * 100))}%"></i></div>` : ''}</div>`).join('') : '<div class="viz-muted">暂无 namespace 列表</div>'}</div>
      <div class="viz-mini-card"><h4>Manifest 摘要</h4>${data?.manifest ? prettyTree(data.manifest, 1) : '<div class="viz-muted">未返回 manifest</div>'}</div>
      <div class="viz-mini-card"><h4>CAS Blob 详情</h4>${blobs !== undefined && !Array.isArray(blobs) ? prettyTree(blobs, 1) : (Array.isArray(blobs) ? `<div class="kv-text">共 ${blobs.length} 个内容寻址块，合计 ${esc(fmtBytes(blobBytes || 0))}</div>` : '<div class="viz-muted">未返回 blobs 详情</div>')}</div>
    </div>
    <div class="viz-section-title">最近对象（recentObjects）<span class="pill brand">${objects.length}</span></div>
    ${objects.length ? `<div class="viz-mini-table-wrap"><table><thead><tr><th>Namespace</th><th>Kind</th><th>标题 / 名称</th><th>版本 / 短哈希</th><th>大小</th><th>时间</th></tr></thead><tbody>${objects.slice(0, 30).map(o => `<tr><td><span class="pill brand">${esc(o.namespace || o.ns || '—')}</span></td><td>${esc(o.kind || o.type || '—')}</td><td><strong>${esc(shortText(o.title || o.name || o.label || '未命名对象', 50))}</strong></td><td class="mono">${esc(shortText(o.versionHash || o.contentHash || o.hash || o.version || o.objectRef || o.ref || '—', 18))}</td><td>${o.sizeBytes !== undefined || o.size !== undefined ? esc(fmtBytes(o.sizeBytes ?? o.size)) : '—'}</td><td>${esc(fmtTime(firstDefined(o.createdAt, o.updatedAt, o.timestamp)))}</td></tr>`).join('')}</tbody></table></div>` : '<div class="viz-muted">暂无最近对象记录</div>'}
    ${rawJsonDetails(data)}`;
}

function renderEvolutionInspect(data) {
  const pipe = data?.pipeline;
  const proposals = asArray(data?.proposals);
  let buckets = {};
  if (Array.isArray(pipe)) {
    pipe.forEach(p => { const k = p.status || p.stage || 'draft'; (buckets[k] = buckets[k] || []).push(p); });
  } else if (pipe && typeof pipe === 'object') {
    for (const [k, v] of Object.entries(pipe)) if (Array.isArray(v)) buckets[k] = v;
    else if (v && typeof v === 'object' && k !== 'meta') buckets[k] = asArray(v.items || v.list);
  }
  if (!Object.keys(buckets).length && proposals.length) proposals.forEach(p => { const k = p.status || p.stage || 'draft'; (buckets[k] = buckets[k] || []).push(p); });
  const preferred = ['draft', 'ready_for_approval', 'active', 'rolled_back'];
  const colKeys = [...preferred.filter(k => buckets[k] !== undefined || preferred.includes(k)), ...Object.keys(buckets).filter(k => !preferred.includes(k))];
  const colTitle = { draft: '草稿 Draft', ready_for_approval: '待审批上线 Ready', active: '当前生效 Active', rolled_back: '已回滚 Rolled back' };
  return `<div class="space-between" style="margin-bottom:10px"><div class="kv-text">连接器自进化流水线看板：从草稿生成、权限门禁审批到热加载上线与异常自动回滚。</div><span class="pill warn">🔒 热更新锁定标记遵循审批与租约保护</span></div>
    <div class="pipeline-board">${colKeys.map(k => {
      const items = asArray(buckets[k]);
      return `<div class="pipeline-col"><div class="pipeline-col-head"><span>${esc(colTitle[k] || k)}</span><span class="pill ${statusTone(k)}">${items.length}</span></div>
        ${items.length ? items.slice(0, 25).map(it => {
          const locked = it.locked || it.lock || it.hotUpdateLocked || it.hotReloadLocked || it.lockedByLease || it.lockState === 'locked';
          return `<div class="pipeline-item"><div class="space-between"><strong class="mono" style="font-size:12px">${esc(shortText(it.connectorId || it.pluginId || it.name || it.id || 'connector', 24))}</strong>${it.version ? `<span class="pill">v${esc(it.version)}</span>` : ''}</div>
            ${it.title || it.summary ? `<div class="viz-muted" style="margin-top:4px">${esc(shortText(it.title || it.summary, 60))}</div>` : ''}
            <div class="viz-pill-row" style="margin-top:6px">${it.status ? statusPill(it.status) : ''}${locked ? '<span class="pill warn">🔒 热更新锁定</span>' : ''}${it.hotReload === true ? '<span class="pill ok">热更新</span>' : ''}</div>
          </div>`;
        }).join('') : '<div class="viz-muted" style="padding:16px 4px;text-align:center">空</div>'}
      </div>`;
    }).join('')}</div>
    <div class="viz-section-title">提案记录（proposals）<span class="pill brand">${proposals.length}</span></div>
    ${proposals.length ? `<div class="viz-mini-table-wrap"><table><thead><tr><th>提案 / 连接器</th><th>状态</th><th>版本</th><th>时间</th></tr></thead><tbody>${proposals.slice(0, 20).map(p => `<tr><td>${esc(shortText(p.title || p.summary || p.connectorId || p.proposalId || p.id, 50))}</td><td>${statusPill(p.status)}</td><td>${esc(p.version || '—')}</td><td>${esc(fmtTime(firstDefined(p.createdAt, p.updatedAt)))}</td></tr>`).join('')}</tbody></table></div>` : '<div class="viz-muted">暂无提案记录</div>'}
    ${data?.plugins ? `<div class="viz-section-title">关联插件 / 连接器（plugins）</div><div class="viz-pill-row">${asArray(data.plugins).slice(0, 30).map(p => `<span class="pill brand">${esc(typeof p === 'string' ? p : (p.pluginId || p.connectorId || p.name || JSON.stringify(p).slice(0, 30)))}</span>`).join('')}</div>` : ''}
    ${rawJsonDetails(data)}`;
}

function safeHost(url) { try { return new URL(String(url)).host || String(url); } catch { return url ? String(url) : '—'; } }
function renderProviderInspect(data) {
  const providers = asArray(data?.providers);
  const models = asArray(data?.models);
  return `<div id="provider-inline-probe-result"></div>
    <div class="viz-section-title">Provider 服务卡片 <span class="pill brand">${providers.length}</span></div>
    ${providers.length ? `<div class="viz-grid-cards">${providers.slice(0, 24).map((p, i) => {
      const pid = String(p.providerId || p.id || p.name || `provider-${i}`);
      const health = firstDefined(p.health, p.status, p.circuitState, p.circuitBreaker?.state, p.healthy === false ? 'offline' : p.enabled === false ? 'offline' : 'healthy');
      const modelList = asArray(p.models).map(m => typeof m === 'string' ? m : (m.id || m.model || m.name || m.ref || '')).filter(Boolean);
      const barColor = statusTone(health) === 'ok' ? 'var(--ok)' : statusTone(health) === 'err' ? 'var(--err)' : 'var(--warn)';
      return `<div class="viz-mini-card"><div class="space-between"><h4>${esc(p.name || pid)}</h4>${p.enabled === false ? '<span class="pill">已停用</span>' : '<span class="pill ok">已启用</span>'}</div>
        <div class="viz-pill-row" style="margin-bottom:8px"><span class="pill info">${esc(labelOf(p.deployment || 'cloud', p.deployment || '外部云端'))}</span><span class="pill brand">${esc(safeHost(p.baseUrl || p.endpoint || p.url))}</span>${deliveryPill(p.deliveryClass || 'official_core')}</div>
        <div class="viz-bar-head"><span>健康 / 熔断状态</span><span>${esc(labelOf(health, health))}</span></div><div class="viz-progress"><i style="width:${statusTone(health) === 'ok' ? 100 : statusTone(health) === 'err' ? 22 : 60}%;background:${barColor}"></i></div>
        <div class="viz-muted" style="margin:8px 0 5px">默认模型：${esc(p.defaultModel || modelList[0] || '—')} · ${p.hasCredential || p.credentialRef || p.hasApiKey ? '密钥已在 Vault ✓' : '本地/无需密钥或未配密钥'}</div>
        <div class="viz-pill-row">${(modelList.length ? modelList : (p.defaultModel ? [p.defaultModel] : [])).slice(0, 8).map(m => `<span class="pill mono" style="font-size:11px">${esc(shortText(m, 28))}</span>`).join('') || '<span class="viz-muted">未列出模型</span>'}</div>
        <div class="row" style="margin-top:10px"><button class="btn sm" data-provider-probe-inline="${esc(pid)}">探活此服务</button></div>
      </div>`;
    }).join('')}</div>` : '<div class="viz-muted">尚未配置 Provider，可在「系统设置」添加。</div>'}
    ${models.length ? `<div class="viz-section-title">模型目录摘要 <span class="pill">${models.length}</span></div><div class="viz-pill-row">${models.slice(0, 30).map(m => `<span class="pill brand">${esc(typeof m === 'string' ? m : (m.ref || m.id || m.model || m.name || 'model'))}</span>`).join('')}</div>` : ''}
    ${rawJsonDetails(data)}`;
}

function resourceBarHtml(label, percent, note = '') {
  const has = percent !== undefined && percent !== null && Number.isFinite(Number(percent));
  const pct = has ? Math.max(0, Math.min(100, Number(percent))) : 0;
  const color = pct > 85 ? 'var(--err)' : pct > 65 ? 'var(--warn)' : 'var(--brand)';
  return `<div class="viz-bar-row"><div class="viz-bar-head"><span>${esc(label)}</span><span>${has ? Number(percent).toFixed(1) + '%' : '—'}${note ? ' · ' + esc(note) : ''}</span></div><div class="viz-progress"><i style="width:${pct}%;background:${color}"></i></div></div>`;
}
function renderCalcInspect(data) {
  const nodes = asArray(data?.nodes);
  const meta = asArray(data?.nodeMeta);
  const tasks = asArray(data?.tasks);
  return `<div class="viz-soft-box" style="margin-bottom:14px">
      <div class="kv-text" style="font-weight:700;margin-bottom:8px">L1/L2 选址评分测试器（score_placement）</div>
      <div class="viz-toolbar-inline" style="margin-bottom:0"><input id="calc-cap-id" value="compute.code.exec" placeholder="输入 capabilityId，如 compute.code.exec" /><button class="btn primary sm" data-inspect-action="calc-score" style="flex:0 0 auto">测试候选节点打分</button></div>
      <div id="calc-score-result" style="margin-top:10px"></div>
    </div>
    <div class="viz-section-title">计算节点资源（nodes）<span class="pill brand">${nodes.length}</span></div>
    ${nodes.length ? `<div class="viz-grid-cards">${nodes.slice(0, 20).map((n, i) => {
      const memPct = firstDefined(n.memoryPercent, n.memPercent, n.memory?.percent, n.mem?.percent, n.memoryUsedPercent);
      const memUsed = firstDefined(n.memoryUsedBytes, n.memUsedBytes, n.memory?.usedBytes), memTotal = firstDefined(n.memoryTotalBytes, n.memTotalBytes, n.memory?.totalBytes);
      const computedMem = memPct !== undefined ? memPct : (memUsed !== undefined && memTotal ? Number(memUsed) / Number(memTotal) * 100 : undefined);
      const capCount = firstDefined(n.capabilityCount, n.capabilitiesCount, asArray(n.capabilities).length || undefined);
      return `<div class="viz-mini-card"><div class="space-between"><h4>${esc(n.name || n.nodeName || n.nodeId || n.id || `节点 ${i + 1}`)}</h4>${n.status || n.online !== undefined ? statusPill(n.status || (n.online ? 'online' : 'offline'), n.online === true && !n.status ? '在线' : undefined) : ''}</div>
        ${resourceBarHtml('CPU 负载', firstDefined(n.cpuPercent, n.cpuUsage, n.cpu?.percent, n.loadPercent))}
        ${resourceBarHtml('内存占用', computedMem, memTotal ? `${fmtBytes(memUsed)} / ${fmtBytes(memTotal)}` : '')}
        ${resourceBarHtml('GPU 利用率', firstDefined(n.gpuPercent, n.gpu?.percent, n.gpu?.utilization), firstDefined(n.gpuName, n.gpu?.name, ''))}
        <div class="kv-text" style="margin-top:4px">可执行能力数：<b>${capCount !== undefined ? esc(capCount) : '—'}</b>${n.isLocal || n.local ? ' · 本机节点' : ''}</div>
      </div>`;
    }).join('')}</div>` : '<div class="viz-muted">暂无节点资源数据</div>'}
    ${meta.length ? `<div class="viz-section-title">节点元信息（nodeMeta）<span class="pill">${meta.length}</span></div><div class="viz-mini-table-wrap"><table><thead><tr>${['nodeId', 'name', 'kind', 'capabilities', 'tags'].map(k => `<th>${k}</th>`).join('')}</tr></thead><tbody>${meta.slice(0, 20).map(m => `<tr><td class="mono">${esc(shortText(m.nodeId || m.id, 26))}</td><td>${esc(m.name || '—')}</td><td>${esc(m.kind || m.type || '—')}</td><td>${esc(m.capabilityCount ?? (Array.isArray(m.capabilities) ? m.capabilities.length : m.capabilities) ?? '—')}</td><td>${esc(shortText(m.tags || m.labels || '—', 40))}</td></tr>`).join('')}</tbody></table></div>` : ''}
    ${tasks.length ? `<div class="viz-section-title">计算任务（tasks）</div>${prettyTree(tasks, 1)}` : ''}
    ${rawJsonDetails(data)}`;
}

function renderEnergyInspect(data) {
  const snap = data?.snapshot || {};
  const budget = data?.budget || {};
  const socRaw = firstDefined(snap.batteryPercent, snap.socPercent, snap.soc, snap.chargePercent, snap.battery?.percent);
  const soc = metricNumber(socRaw);
  const socPct = soc !== undefined ? Math.max(0, Math.min(100, soc)) : 0;
  const r = 66, circ = 2 * Math.PI * r;
  const quality = metricQualityOf(socRaw) || snap.quality || metricQualityOf(snap.powerW) || 'unknown';
  const powerSource = String(firstDefined(snap.powerSource, snap.source, snap.acOnline === true ? 'ac' : snap.onBattery === true ? 'battery' : 'ac'));
  const isBattery = powerSource.includes('battery') || powerSource === 'dc';
  const temp = metricNumber(firstDefined(snap.temperatureC, snap.temperature, snap.tempC, snap.thermal?.temperatureC));
  const mode = firstDefined(snap.mode, data?.mode, budget.mode, 'Balanced');
  const modes = [['Balanced', '均衡 Balanced'], ['Performance', '高性能 Performance'], ['Battery Saver', '省电 Battery Saver'], ['Emergency Reserve', '应急预留 Emergency'], ['Offline Completion', '离线完成 Offline']];
  const eRes = Number(firstDefined(budget.E_reserve, budget.reserveWh, budget.reserve, budget.reserveEnergy, 0)) || 0;
  const eCom = Number(firstDefined(budget.E_committed, budget.committedWh, budget.committed, budget.committedEnergy, 0)) || 0;
  const eAll = Number(firstDefined(budget.E_allocatable, budget.allocatableWh, budget.allocatable, budget.allocatableEnergy, 0)) || 0;
  const eSum = eRes + eCom + eAll;
  const hist = asArray(data?.history || snap.history);
  const vals = hist.map(h => metricNumber(h && typeof h === 'object' ? firstDefined(h.ewma, h.ewmaW, h.powerW, h.watts, h.value) : h)).filter(v => v !== undefined);
  let spark = '<div class="viz-muted">暂无足够功率历史样本绘制 EWMA 曲线</div>';
  if (vals.length >= 2) {
    const min = Math.min(...vals), max = Math.max(...vals), span = Math.max(1e-6, max - min);
    const pts = vals.map((v, i) => `${(30 + i / (vals.length - 1) * 540).toFixed(1)},${(96 - (v - min) / span * 76).toFixed(1)}`).join(' ');
    spark = `<svg viewBox="0 0 600 120" style="width:100%;height:120px;background:var(--bg-soft);border-radius:10px;border:1px solid var(--border)"><line x1="30" y1="96" x2="570" y2="96" stroke="var(--border-strong)" /><polyline points="${pts}" fill="none" stroke="#7c5cff" stroke-width="2.6" stroke-linejoin="round" /><text x="30" y="16" font-size="11" fill="var(--text-2)">最高 ${max.toFixed(2)} W · 最新 ${vals[vals.length - 1].toFixed(2)} W</text><text x="30" y="112" font-size="10" fill="var(--muted)">最低 ${min.toFixed(2)} W</text></svg>`;
  }
  return `<div class="energy-top-grid">
      <div class="energy-ring-wrap">
        <svg viewBox="0 0 180 180" style="width:168px;height:168px"><circle cx="90" cy="90" r="${r}" fill="none" stroke="var(--bg-hover)" stroke-width="14" /><circle cx="90" cy="90" r="${r}" fill="none" stroke="${socPct < 20 ? '#e11d48' : socPct < 40 ? '#d97706' : '#16a374'}" stroke-width="14" stroke-linecap="round" stroke-dasharray="${circ.toFixed(1)}" stroke-dashoffset="${(circ * (1 - socPct / 100)).toFixed(1)}" transform="rotate(-90 90 90)" /><text x="90" y="89" text-anchor="middle" font-size="28" font-weight="800" fill="var(--text)">${soc !== undefined ? soc.toFixed(0) + '%' : 'AC'}</text><text x="90" y="112" text-anchor="middle" font-size="11" fill="var(--text-2)">电量 SOC</text></svg>
        <div class="viz-pill-row" style="justify-content:center"><span class="pill ${isBattery ? 'warn' : 'ok'}">${isBattery ? '电池供电' : '外接电源 AC'}</span><span class="pill info">${esc(qualityLabel(quality) || '状态')}</span></div>
      </div>
      <div>
        <div class="viz-pill-row" style="margin-bottom:10px"><span class="pill brand">当前模式：${esc(modes.find(m => m[0] === mode)?.[1] || mode)}</span>${temp !== undefined ? `<span class="pill ${temp > 70 ? 'err' : 'ok'}">温度 ${temp.toFixed(1)} ℃</span>` : ''}${snap.chargingState ? `<span class="pill">${esc(snap.chargingState)}</span>` : ''}</div>
        <div class="kv-text" style="margin-bottom:8px">指标质量说明：<b>${esc(qualityLabel(quality) || '—')}</b>（measured=系统实测 / estimated=模型估算 / unknown=平台未知）</div>
        <div class="viz-section-title" style="margin-top:6px">切换能源模式（实时调用 set_mode）</div>
        <div class="row">${modes.map(([v, l]) => `<button class="btn sm energy-mode-btn ${mode === v ? 'active' : ''}" data-energy-mode="${esc(v)}">${esc(l)}</button>`).join('')}</div>
        <div id="energy-mode-msg" style="margin-top:9px"></div>
      </div>
    </div>
    <div class="viz-soft-box" style="margin-bottom:14px">
      <div class="space-between"><strong>能量预算三段分配（Energy Budget）</strong><span class="kv-text">${eSum ? `预算合计 ${eSum.toFixed(2)} Wh` : '暂无预算分段数值'}</span></div>
      ${eSum ? `<div class="energy-budget-bar"><div style="width:${eRes / eSum * 100}%;background:#64748b" title="E_reserve"></div><div style="width:${eCom / eSum * 100}%;background:#d97706" title="E_committed"></div><div style="width:${eAll / eSum * 100}%;background:#16a374" title="E_allocatable"></div></div>
      <div class="viz-pill-row" style="margin-top:8px"><span class="pill" style="background:rgba(100,116,139,.16);color:#475569">E_reserve 预留：${eRes.toFixed(2)} Wh</span><span class="pill warn">E_committed 已承诺：${eCom.toFixed(2)} Wh</span><span class="pill ok">E_allocatable 可分配：${eAll.toFixed(2)} Wh</span></div>` : prettyTree(budget, 1)}
    </div>
    <div class="viz-section-title">近期功率 / EWMA 趋势</div>${spark}
    ${rawJsonDetails(data)}`;
}

function renderChatInspect(data) {
  const threads = asArray(data?.threads);
  const personas = asArray(data?.personas);
  const selected = String(firstDefined(coreState.chatThreadId, data?.selectedThreadId, threads[0]?.threadId, threads[0]?.id, ''));
  if (selected) coreState.chatThreadId = selected;
  const allMsgs = asArray(data?.messages);
  const scoped = selected && allMsgs.some(m => m.threadId || m.conversationId) ? allMsgs.filter(m => String(m.threadId || m.conversationId) === selected) : allMsgs;
  return `<div class="viz-section-title">人设 Personas <span class="pill">${personas.length}</span></div>
    <div class="viz-pill-row" style="margin-bottom:12px">${personas.length ? personas.map(p => `<span class="pill brand" title="${esc(shortText(p.systemPrompt || p.description || '', 200))}">${esc(p.name || p.title || p.personaId || p.id || 'persona')}</span>`).join('') : '<span class="viz-muted">未返回人设列表</span>'}</div>
    <div class="chat-preview-grid">
      <div class="chat-thread-list">${threads.length ? threads.slice(0, 40).map(t => {
        const tid = String(t.threadId || t.id || '');
        return `<button class="chat-thread-btn ${tid === selected ? 'active' : ''}" data-chat-thread-id="${esc(tid)}"><strong>${esc(shortText(t.title || t.topic || t.name || tid || '未命名线程', 24))}</strong><div class="viz-muted">${t.messageCount !== undefined ? `${t.messageCount} 条消息 · ` : ''}${esc(fmtTime(firstDefined(t.updatedAt, t.lastMessageAt)))}</div></button>`;
      }).join('') : '<div class="viz-muted">暂无对话线程</div>'}</div>
      <div>
        <div class="kv-text" style="margin-bottom:6px">线程预览：${esc(selected || '默认线程')}（共 ${scoped.length} 条消息样本）</div>
        <div class="chat-bubble-preview">${scoped.length ? scoped.slice(-40).map(m => {
          const role = String(m.role || m.sender || m.from || 'assistant');
          const isUser = role === 'user' || role === 'human';
          const text = m.content ?? m.text ?? m.body ?? m.message ?? summaryTextOf(m);
          return `<div class="msg ${isUser ? 'user' : 'bot'}" style="max-width:88%;font-size:13px"><div class="meta">${esc(isUser ? '我' : (m.persona || m.role || '助手'))}</div>${esc(shortText(text, 600))}</div>`;
        }).join('') : '<div class="empty">该线程暂无消息样本</div>'}</div>
      </div>
    </div>${rawJsonDetails(data)}`;
}

function countdownText(v) {
  if (!v) return '—';
  const t = typeof v === 'number' && v < 1e12 ? v * 1000 : (typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : new Date(v).getTime());
  if (!Number.isFinite(t)) return String(v);
  const diff = t - Date.now();
  if (diff <= 0) return '已到期待触发 / 刚刚到期';
  const min = Math.floor(diff / 60000), sec = Math.floor((diff % 60000) / 1000);
  if (min >= 60) return `${Math.floor(min / 60)} 小时 ${min % 60} 分后`;
  if (min > 0) return `${min} 分 ${sec} 秒后`;
  return `${Math.max(1, sec)} 秒后`;
}
function renderRoutineInspect(data, coreId = 'routine') {
  const rules = asArray(data?.rules || data?.routines);
  const logs = asArray(data?.proactiveLog || data?.proactiveLogs || data?.decisionLog || data?.history);
  const quiet = data?.quietHours ?? data?.quietWindow;
  const cooldown = data?.cooldowns ?? data?.cooldownTable ?? data?.cooldownState;
  return `<div class="viz-stat-strip">
      <div class="viz-stat-box"><div class="k">日程规则数</div><div class="v">${rules.length}</div></div>
      <div class="viz-stat-box"><div class="k">主动裁决日志样本</div><div class="v">${logs.length}</div></div>
      <div class="viz-stat-box" style="grid-column:span 1"><div class="k">静默时段 quietHours</div><div style="font-size:13px;font-weight:800;margin-top:6px;color:var(--brand)">${esc(quiet ? (typeof quiet === 'string' ? quiet : `${quiet.start || quiet.from || ''} – ${quiet.end || quiet.to || ''}`) : '未启用 / 未返回')}</div></div>
    </div>
    <div class="viz-section-title">日程规则（rules）<span class="pill brand">${rules.length}</span></div>
    ${rules.length ? `<div class="viz-mini-table-wrap"><table><thead><tr><th>规则名称</th><th>触发计划</th><th>下次执行倒计时</th><th>状态</th><th>静默标签</th></tr></thead><tbody>${rules.slice(0, 30).map(r => {
      const kind = r.kind || r.scheduleKind || (r.intervalMs ? 'interval' : r.timeOfDay ? 'daily' : 'once');
      const sched = kind === 'daily' ? `每天 ${r.timeOfDay || ''}` : kind === 'interval' || r.intervalMs ? `每 ${Math.round(Number(r.intervalMs || 0) / 60000)} 分钟` : (r.cron || (r.runAt ? fmtTime(r.runAt) : String(kind)));
      const next = firstDefined(r.nextRunAt, r.nextRun, r.nextAt, r.dueAt);
      return `<tr><td><strong>${esc(r.name || r.title || r.goal || r.ruleId || '提醒规则')}</strong></td><td>${esc(sched)}</td><td>${next ? `<span class="pill info">${esc(countdownText(next))}</span>` : '—'}</td><td>${r.enabled === false ? '<span class="pill">已停用</span>' : '<span class="pill ok">启用中</span>'}</td><td><span class="pill ${r.respectQuietHours === false || r.allowInQuietHours ? 'warn' : ''}">${r.respectQuietHours === false || r.allowInQuietHours ? '夜间可弹窗' : '夜间静默保护'}</span></td></tr>`;
    }).join('')}</tbody></table></div>` : '<div class="viz-muted">暂无日程规则</div>'}
    <div class="viz-section-title">主动裁决日志时间线（proactiveLog）</div>
    ${logs.length ? `<div class="timeline-list">${logs.slice(0, 30).map(l => {
      const ch = l.channel || l.deliveryChannel || l.decision?.channel || (l.popup ? 'popup' : 'inbox_badge');
      const cls = ch === 'popup' ? 'brand' : ch === 'inbox_badge' ? 'info' : '';
      return `<div class="timeline-item" style="border-left-color:${ch === 'popup' ? '#7c5cff' : ch === 'inbox_badge' ? '#2563eb' : '#64748b'}"><div class="space-between"><strong>${esc(shortText(l.title || l.category || '主动通知裁决', 50))}</strong><div class="viz-pill-row"><span class="pill ${cls}">${esc(labelOf(ch, ch))} · ${esc(ch)}</span>${l.urgency ? `<span class="pill">urgency ${esc(l.urgency)}</span>` : ''}${l.time || l.createdAt || l.timestamp ? `<span class="viz-muted">${esc(fmtTime(l.time || l.createdAt || l.timestamp))}</span>` : ''}</div></div><div class="viz-muted" style="margin-top:4px">原因：${esc(l.reason || l.decisionReason || l.rationale || l.body || '—')}</div></div>`;
    }).join('')}</div>` : '<div class="viz-muted">暂无主动裁决日志</div>'}
    ${cooldown !== undefined ? `<div class="viz-section-title">冷却表（Cooldown）</div><div class="viz-soft-box">${prettyTree(cooldown, 1)}</div>` : ''}
    ${rawJsonDetails(data)}`;
}

function renderPolicyInspect(data) {
  const v = data?.verification || {};
  const audit = asArray(data?.audit || data?.entries);
  const panic = Boolean(data?.panicActive);
  return `<div class="space-between viz-soft-box" style="margin-bottom:14px">
      <div class="viz-pill-row">${statusPill(panic ? 'err' : 'ok', panic ? '急停保护开启中' : '系统正常运行')}<span class="pill ${v.ok === false ? 'err' : 'ok'}">审计链${v.ok === false ? '异常' : '校验通过'}</span>${v.count !== undefined || v.length !== undefined ? `<span class="pill">记录 ${esc(firstDefined(v.count, v.length))}</span>` : ''}</div>
      <div class="row"><button class="btn sm ${panic ? 'primary' : 'danger'}" data-policy-panic="${panic ? '0' : '1'}">${panic ? '解除急停' : '触发急停保护'}</button><button class="btn sm" data-inspect-action="policy-verify">执行 verify_audit</button></div>
    </div>
    <div id="policy-inspect-result"></div>
    <div class="viz-section-title">权限审计记录（audit）<span class="pill brand">${audit.length}</span></div>
    ${audit.length ? `<div class="viz-mini-table-wrap"><table><thead><tr><th>序号</th><th>操作 / 能力</th><th>裁决</th><th>时间</th></tr></thead><tbody>${audit.slice(-20).reverse().map(a => `<tr><td>${esc(a.seq ?? a.index ?? '—')}</td><td class="mono">${esc(shortText(a.action || a.capabilityId || a.tool || '—', 45))}</td><td>${statusPill(a.decision || a.status || (a.ok ? 'allow' : 'deny'), labelOf(a.decision, a.decision))}</td><td>${esc(fmtTime(a.ts || a.timestamp || a.createdAt))}</td></tr>`).join('')}</tbody></table></div>` : '<div class="viz-muted">暂无审计记录样本</div>'}
    ${rawJsonDetails(data)}`;
}

async function runInlineInspectAction(action, btn) {
  const cid = coreState.selectedId;
  try {
    if (btn) { btn.disabled = true; btn.dataset.oldText = btn.textContent; btn.textContent = '执行中…'; }
    if (action === 'memory-query') {
      const text = $('#insp-mem-q')?.value.trim() || '';
      if (!text) throw new Error('请输入召回问题');
      const box = $('#insp-mem-query-result');
      if (box) box.innerHTML = '<div class="viz-muted"><span class="viz-spinner"></span>正在召回…</div>';
      const r = await api('/v1/cores/inspect/memory', 'POST', { action: 'test_query', text });
      if (box) box.innerHTML = renderMemoryHitCards(unwrapActionResult(r), 10);
    } else if (action === 'calc-score') {
      const capabilityId = $('#calc-cap-id')?.value.trim() || 'compute.code.exec';
      const box = $('#calc-score-result');
      if (box) box.innerHTML = '<div class="viz-muted"><span class="viz-spinner"></span>正在计算选址得分…</div>';
      const r = await api('/v1/cores/inspect/calc', 'POST', { action: 'score_placement', capabilityId });
      const ar = unwrapActionResult(r) || {};
      const candidates = asArray(ar.candidates || ar.scores || ar.placements || (Array.isArray(ar) ? ar : []));
      if (box) {
        box.innerHTML = candidates.length
          ? `<div class="kv-text" style="margin-bottom:6px">能力 <b class="mono">${esc(capabilityId)}</b> 候选节点评分排名：</div>` + candidates.map((c, i) => {
            const score = Number(firstDefined(c.score, c.totalScore, c.rankScore, 0)) || 0;
            return `<div class="viz-mini-card" style="margin-bottom:7px;padding:10px"><div class="space-between"><strong>#${i + 1} ${esc(c.nodeName || c.name || c.nodeId || c.target || '候选节点')}</strong><span class="pill ${i === 0 ? 'ok' : 'brand'}">score ${score.toFixed(2)}</span></div>${c.reason || c.rationale ? `<div class="viz-muted" style="margin-top:4px">${esc(shortText(c.reason || c.rationale, 160))}</div>` : ''}</div>`;
          }).join('') + rawJsonDetails(ar, '查看评分明细 JSON')
          : `<div class="viz-ok-box">选址评估已返回</div><div style="margin-top:8px">${prettyTree(ar, 1)}</div>`;
      }
    } else if (action === 'policy-verify') {
      const r = await api('/v1/cores/inspect/policy', 'POST', { action: 'verify_audit' });
      const ar = unwrapActionResult(r);
      if ($('#policy-inspect-result')) $('#policy-inspect-result').innerHTML = `<div class="${ar?.ok === false ? 'viz-error' : 'viz-ok-box'}" style="margin-bottom:10px">verify_audit 结果：${ar?.ok === false ? '未通过' : '校验通过 / 已执行'}</div>${prettyTree(ar, 1)}`;
    }
  } catch (e) {
    toast('测试执行失败：' + e.message, 'err');
    const target = action === 'memory-query' ? '#insp-mem-query-result' : action === 'calc-score' ? '#calc-score-result' : '#policy-inspect-result';
    if ($(target)) $(target).innerHTML = inlineErrorHtml('执行失败：' + e.message);
  } finally { if (btn) { btn.disabled = false; btn.textContent = btn.dataset.oldText || '执行'; } }
}

async function runInlineProviderProbe(providerId, btn) {
  const box = $('#provider-inline-probe-result');
  if (btn) { btn.disabled = true; btn.textContent = '探活中…'; }
  if (box) box.innerHTML = '<div class="viz-soft-box" style="margin-bottom:10px"><span class="viz-spinner"></span>正在探活模型服务…</div>';
  try {
    const r = await api('/v1/cores/inspect/provider', 'POST', { action: 'probe', providerId });
    const ar = unwrapActionResult(r) || {};
    const ok = ar.ok !== false && ar.healthy !== false;
    if (box) box.innerHTML = `<div class="${ok ? 'viz-ok-box' : 'viz-error'}" style="margin-bottom:10px">Provider ${esc(providerId)} 探活${ok ? '成功' : '失败'}${ar.latencyMs !== undefined ? `（${esc(ar.latencyMs)} ms）` : ''}</div>${prettyTree(ar, 1)}`;
    toast(`Provider 探活${ok ? '成功' : '返回异常'}`, ok ? 'ok' : 'err');
  } catch (e) { if (box) box.innerHTML = inlineErrorHtml(`探活失败：${e.message}`); toast('探活失败：' + e.message, 'err'); }
  finally { if (btn) { btn.disabled = false; btn.textContent = '探活此服务'; } }
}

// ============================================================================
// 场景桥接 Studio
// ============================================================================
const scenarioState = {
  loaded: false, loading: false, scenarios: [], selectedKey: null, selectedScenario: null,
  plan: null, planForKey: null, planLoading: false, planError: '',
  running: false, runs: [], runsLoading: false, sampleImageDataUrl: '',
  lastResultHtml: '', lastResultForKey: null,
};
function scKey(s) { return String(s?.scenarioId ?? s?.code ?? s?.title ?? ''); }
function scNum(s) {
  const raw = s?.code !== undefined && s?.code !== null && s?.code !== '' ? String(s.code) : String(s?.scenarioId ?? '');
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) return n;
  const m = raw.match(/(\d+)/);
  return m ? Number(m[1]) : null;
}
function scBadgeText(s) {
  const n = scNum(s);
  return n !== null ? `场景 ${String(n).padStart(2, '0')}` : `场景 ${String(s?.code || s?.scenarioId || '—')}`;
}
function isMeetingScenario(s) { return scNum(s) === 6 || /会议|meeting|录音转写/i.test(`${s?.title || ''} ${s?.code || ''}`); }
function isVisionScenario(s) { return scNum(s) === 12 || /看图|图片理解|视觉问答|vision|image.*qa/i.test(`${s?.title || ''} ${s?.code || ''}`); }
function externalListOf(s, plan) { return asArray(plan?.externalParamsNeeded !== undefined ? plan?.externalParamsNeeded : s?.externalParamsNeeded); }
function scBridgeBadge(s, plan) {
  const raw = String(s?.bridgeStatus || '');
  const ext = externalListOf(s, plan);
  let cls = 'ok', label = '可自主桥接';
  if (/沙箱|外部参数|sandbox|external|fixture/i.test(raw) || (ext.length > 0 && !/plugin|插件/i.test(raw))) { cls = 'sandbox'; label = '外部参数·沙箱桥接'; }
  else if (/插件|plugin/i.test(raw) || (plan?.suggestedPlugins || []).some(p => !p.installed || !p.enabled)) { cls = 'plugin'; label = '自动补装官方插件'; }
  if (raw === '可自主桥接' || raw === '自动补装官方插件' || raw === '外部参数·沙箱桥接') { label = raw; cls = raw === '可自主桥接' ? 'ok' : raw === '自动补装官方插件' ? 'plugin' : 'sandbox'; }
  return `<span class="bridge-status-pill ${cls}">${label}</span>`;
}
function readyRatioPct(s) {
  const r = Number(s?.readyRatio);
  if (!Number.isFinite(r)) return null;
  return Math.max(0, Math.min(100, Math.round(r > 1 ? r : r * 100)));
}
function defaultScenarioSample(s) {
  const n = scNum(s);
  const map = {
    1: '查询今天的校内树洞与校园讨论，生成本地摘要并归档到 Data Core',
    2: '今天体育课在哪里上',
    3: '检索 PKUKnow 课程资料中的关键要求并归档到本地对象库',
    4: '帮我制定本周学习自测计划，解释核心概念并记录推断记忆',
    5: '计算 17 阶矩阵范数并验证热传导数值解',
    6: '请整理本次线上会议纪要：讨论项目进度、风险阻塞与下周计划，提取待办事项',
    7: '对当前引用块执行权限实时复核并组装 Context Snapshot',
    8: '离线前执行 9 项预检并预留电量，确认离线学习包可用',
    9: '把计算任务选址到合适的自有节点并保护手边机不超载',
    10: '汇总作业截止与邮箱提醒，在静默时段内选择合适渠道提醒我',
    11: '模拟断外网环境，切换到局域网模型并继续完成本地任务',
    12: '识别这张图片中的主要内容，并给出结构化描述与离线处理说明',
    13: '检查网格分区时的租约与 fencing 状态，防止旧主写入',
    14: '检查连接器健康状态，在权限门禁保护下评估自修复与回滚',
    15: '检查 Vault 凭据保管与审计哈希链完整性，确认急停恢复流程',
  };
  if (map[n]) return map[n];
  return s?.description ? `请执行该场景：${shortText(s.description, 80)}` : '请执行该基线场景的核心任务并输出结构化结果摘要';
}

async function enterScenarioStudio() {
  if (!scenarioState.loaded && !scenarioState.loading) loadScenarioAll(false);
  else if (!scenarioState.runs.length && !scenarioState.runsLoading) loadScenarioRuns(true);
}
async function loadScenarioAll(manual = false) {
  scenarioState.loading = true;
  const btn = $('#btn-scenarios-refresh');
  if (btn) { btn.disabled = true; btn.textContent = '正在刷新…'; }
  await Promise.all([loadScenarioCatalog(manual), loadScenarioRuns(true)]);
  scenarioState.loaded = true;
  scenarioState.loading = false;
  if (btn) { btn.disabled = false; btn.textContent = '全部刷新状态'; }
}
async function loadScenarioCatalog(manual = false) {
  const errBox = $('#scenario-catalog-error'), grid = $('#scenario-catalog-grid');
  try {
    const r = await api('/v1/scenarios/catalog');
    scenarioState.scenarios = Array.isArray(r) ? r : asArray(r.scenarios);
    if (errBox) errBox.innerHTML = '';
    renderScenarioCards();
    if (scenarioState.selectedKey && !scenarioState.scenarios.some(s => scKey(s) === scenarioState.selectedKey)) {
      scenarioState.selectedKey = null; scenarioState.selectedScenario = null; scenarioState.plan = null;
    }
    if (manual) toast(`已刷新 ${scenarioState.scenarios.length} 个场景与桥接状态`);
  } catch (e) {
    if (errBox) errBox.innerHTML = inlineErrorHtml('场景目录加载失败：' + e.message + '（可点击右上角「全部刷新状态」重试）');
    if (grid && !scenarioState.scenarios.length) grid.innerHTML = `<div class="card" style="grid-column:1/-1"><div class="empty">暂时无法读取场景目录：${esc(e.message)}</div></div>`;
    if (manual) toast('场景目录刷新失败：' + e.message, 'err');
  }
}
function renderScenarioCards() {
  const grid = $('#scenario-catalog-grid');
  if (!grid) return;
  const list = scenarioState.scenarios;
  if (!list.length) { grid.innerHTML = '<div class="card" style="grid-column:1/-1"><div class="empty">当前目录没有场景记录</div></div>'; return; }
  grid.innerHTML = list.map(s => {
    const key = scKey(s), selected = key === scenarioState.selectedKey;
    const cores = asArray(s.requiredCores);
    const ratio = readyRatioPct(s);
    const ext = asArray(s.externalParamsNeeded);
    return `<article class="scenario-card ${selected ? 'selected' : ''}" data-scenario-key="${esc(key)}">
      <div class="space-between"><span class="scenario-code-badge">${esc(scBadgeText(s))}</span>${scBridgeBadge(s)}</div>
      <div class="scenario-title">${esc(s.title || `基线场景 ${key}`)}</div>
      ${s.category ? `<span class="pill">${esc(s.category)}</span>` : ''}
      <div class="scenario-desc">${esc(s.description || '对照基线能力矩阵自动组装 Core 与官方插件执行链。')}</div>
      <div class="viz-pill-row" style="margin-bottom:14px">${cores.length ? cores.slice(0, 5).map(c => `<span class="pill brand" style="font-size:10.5px;padding:2px 7px">${esc(CORE_META[c]?.short || c)}</span>`).join('') + (cores.length > 5 ? `<span class="pill" style="font-size:10.5px">+${cores.length - 5}</span>` : '') : '<span class="viz-muted">Core 绑定由桥接计划动态匹配</span>'}${ext.length ? '<span class="pill warn" style="font-size:10.5px">含外部参数</span>' : ''}</div>
      <div class="space-between" style="margin-top:auto;padding-bottom:4px"><span class="kv-text" style="font-weight:700;color:var(--brand);font-size:12.5px">查看桥接计划 →</span>${ratio !== null ? `<span class="viz-muted">就绪 ${ratio}%</span>` : ''}</div>
      ${ratio !== null ? `<div class="scenario-ready-track"><i style="width:${ratio}%"></i></div>` : ''}
    </article>`;
  }).join('');
}

async function selectScenarioByKey(key, scroll = true) {
  const s = scenarioState.scenarios.find(x => scKey(x) === key);
  if (!s) return;
  scenarioState.selectedKey = key;
  scenarioState.selectedScenario = s;
  scenarioState.plan = null;
  scenarioState.planForKey = null;
  scenarioState.planError = '';
  scenarioState.planLoading = true;
  scenarioState.sampleImageDataUrl = '';
  scenarioState.lastResultHtml = '';
  scenarioState.lastResultForKey = null;
  renderScenarioCards();
  renderScenarioWorkbench(s);
  if (scroll) { try { $('#scenario-workbench')?.scrollIntoView({ behavior: IS_SHOT ? 'auto' : 'smooth', block: 'start' }); } catch { /* ignore */ } }
  try {
    const plan = await api(`/v1/scenarios/${encodeURIComponent(String(s.scenarioId ?? s.code ?? key))}/bridge-plan`);
    if (scenarioState.selectedKey !== key) return;
    scenarioState.plan = plan || {};
    scenarioState.planForKey = key;
  } catch (e) {
    if (scenarioState.selectedKey !== key) return;
    scenarioState.planError = e.message || String(e);
  } finally {
    if (scenarioState.selectedKey === key) { scenarioState.planLoading = false; updateScenarioPlanZones(s); }
  }
}

function providerTypeBadgeHtml(b) {
  const raw = String(b?.providerType || b?.providerKind || '').toLowerCase();
  const dc = String(b?.deliveryClass || '').toLowerCase();
  if (raw.includes('plugin') || dc === 'official_plugin') return '<span class="provider-type-badge plugin">官方插件</span>';
  if (raw.includes('unit') || dc === 'unit') return '<span class="provider-type-badge unit">Unit</span>';
  if (dc === 'test_fixture' || dc === 'mock_fixture' || b?.isMockOrFixture) return '<span class="provider-type-badge fixture">沙箱夹具</span>';
  return '<span class="provider-type-badge core">Core</span>';
}
function renderScenarioWorkbench(s) {
  const wrap = $('#scenario-workbench');
  if (!wrap) return;
  const key = scKey(s);
  const meeting = isMeetingScenario(s), vision = isVisionScenario(s);
  wrap.innerHTML = `<div class="card">
    <div class="scenario-workbench-head">
      <div><div class="row" id="scenario-plan-badges"><span class="scenario-code-badge">${esc(scBadgeText(s))}</span>${s.category ? `<span class="pill">${esc(s.category)}</span>` : ''}${scBridgeBadge(s)}</div>
      <h2 id="scenario-plan-title" style="margin:9px 0 6px;font-size:20px">${esc(s.title || scBadgeText(s))}</h2>
      <div class="kv-text">${esc(s.description || '')}</div>
      <div id="scenario-plan-rationale"></div></div>
      <span id="scenario-can-auto-pill" class="pill brand">正在预检桥接计划…</span>
    </div>
    <div id="scenario-ext-params-zone"></div>
    <div class="viz-section-title">桥接映射计划（capabilityBindings）</div>
    <div id="scenario-plan-table-zone"></div>
    <div class="space-between" style="margin-bottom:14px">
      <div class="viz-pill-row" id="scenario-suggested-zone"><strong class="kv-text">建议官方插件：</strong><span class="viz-muted">读取中…</span></div>
      <div class="row" style="gap:8px">
        <label class="cfg-switch-label kv-text" style="font-weight:700"><input type="checkbox" id="scenario-auto-ensure" checked /><span class="cfg-switch-ui"></span><span>自动补齐插件 (autoEnsurePlugins)</span></label>
        <button type="button" class="btn sm" id="btn-scenario-ensure-run" title="立即以 autoEnsurePlugins:true 执行桥接">执行时自动补装并启用所需官方插件</button>
      </div>
    </div>
    <div id="scenario-planned-steps-zone"></div>

    <div class="viz-section-title">场景输入</div>
    <div class="field"><label>任务 / 需求文本</label><textarea id="scenario-input-text" rows="3">${esc(defaultScenarioSample(s))}</textarea></div>
    ${meeting ? `<div class="viz-soft-box" style="margin-bottom:12px;border-color:rgba(124,92,255,0.35)"><div class="kv-text" style="font-weight:700;margin-bottom:6px">本地 .wav 会议录音（可选，真实走语音转写能力）</div><input type="file" id="scenario-audio-file" accept=".wav,audio/wav,audio/x-wav,audio/*" /><div class="viz-muted" style="margin-top:6px">选择后先读取文件转 base64，调用 <code>speech.transcribe</code> 获取真实转写文本作为 input.text / input.transcript；若本机 ASR 不可用则退回演示转写并在结果顶部显著标注。</div><div id="scenario-audio-meta" class="viz-muted" style="margin-top:4px"></div></div>` : ''}
    ${vision ? `<div class="viz-soft-box" style="margin-bottom:12px"><div class="kv-text" style="font-weight:700;margin-bottom:6px">场景图片（可选 FileReader dataURL 作为 input.image）</div><div class="row"><input type="file" id="scenario-image-file" accept="image/*" style="max-width:340px" /><button class="btn sm" id="btn-scenario-sample-image" type="button">使用本地示例图（猪球）</button></div><div id="scenario-image-preview" style="margin-top:8px"><span class="viz-muted">未选择图片时将按文本输入执行桥接。</span></div></div>` : ''}
    <details class="viz-details"><summary>附加 JSON 参数（高级，可选；默认 {}）</summary><textarea id="scenario-extra-json" rows="3" class="mono" style="margin-top:8px">{}</textarea></details>

    <div class="row" style="margin-top:14px;align-items:center;gap:14px">
      <button class="btn primary scenario-run-btn" id="btn-scenario-run" ${scenarioState.running ? 'disabled' : ''}>${scenarioState.running ? '正在执行桥接…' : '复刻并执行自主桥接'}</button>
      <span id="scenario-run-stage" class="kv-text">将真实组装执行链；mock 与外部参数缺失项会逐项明示</span>
    </div>
    <div id="scenario-run-result" style="margin-top:16px">${scenarioState.lastResultForKey === key ? scenarioState.lastResultHtml : ''}</div>
  </div>`;
  updateScenarioPlanZones(s);
}
function updateScenarioPlanZones(s) {
  if (!s || scenarioState.selectedKey !== scKey(s)) return;
  const plan = scenarioState.planForKey === scKey(s) ? scenarioState.plan : null;
  const extParams = externalListOf(s, plan);
  const bindings = asArray(plan?.capabilityBindings);
  const suggested = asArray(plan?.suggestedPlugins);
  const badges = $('#scenario-plan-badges');
  if (badges) badges.innerHTML = `<span class="scenario-code-badge">${esc(scBadgeText(s))}</span>${s.category ? `<span class="pill">${esc(s.category)}</span>` : ''}${scBridgeBadge(s, plan)}${plan?.bridgeReadiness !== undefined ? `<span class="pill info">bridgeReadiness：${esc(typeof plan.bridgeReadiness === 'number' ? (plan.bridgeReadiness <= 1 ? Math.round(plan.bridgeReadiness * 100) + '%' : Math.round(plan.bridgeReadiness) + '%') : plan.bridgeReadiness)}</span>` : ''}`;
  if ($('#scenario-plan-title') && plan?.title) $('#scenario-plan-title').textContent = plan.title;
  const canPill = $('#scenario-can-auto-pill');
  if (canPill) { canPill.className = 'pill ' + (plan?.canAutoBridge === false ? 'warn' : plan ? 'ok' : 'brand'); canPill.textContent = scenarioState.planLoading ? '正在预检桥接计划…' : plan?.canAutoBridge === false ? '含外部依赖 · 沙箱兜底' : '支持自动桥接编排'; }
  if ($('#scenario-plan-rationale')) $('#scenario-plan-rationale').innerHTML = plan?.rationale ? `<div class="viz-soft-box" style="margin-top:10px"><div class="kv-text"><b>桥接依据：</b>${esc(typeof plan.rationale === 'string' ? plan.rationale : JSON.stringify(plan.rationale))}</div></div>` : '';
  if ($('#scenario-ext-params-zone')) $('#scenario-ext-params-zone').innerHTML = extParams.length ? `<div class="viz-warn-box" style="margin-bottom:14px"><div>所需外部平台参数 / 凭据（${extParams.length}）：</div><div class="viz-pill-row" style="margin-top:7px">${extParams.map(p => `<span class="pill warn">${esc(typeof p === 'string' ? p : (p.label || p.name || p.key || JSON.stringify(p)))}</span>`).join('')}</div><div style="margin-top:7px;font-weight:500;color:var(--text-2)">未提供真实外部参数时，对应步骤将明确使用本地沙箱夹具并在 Trace 中打上 <code>mock/fixture</code> 标记，绝不冒充真实外部平台连接。</div></div>` : '';
  const planBody = scenarioState.planLoading
    ? `<div class="empty"><span class="viz-spinner"></span>正在拉取该场景的桥接映射计划（只读预演，不安装插件）…</div>`
    : scenarioState.planError
      ? inlineErrorHtml('桥接计划预检接口暂未就绪或返回错误：' + scenarioState.planError + '（仍可直接执行桥接，由后端在运行时生成计划）')
      : bindings.length
        ? `<div class="bridge-plan-table-wrap"><table><thead><tr><th>逻辑角色</th><th>绑定能力 capabilityId</th><th>提供方</th><th>deliveryClass</th><th>就绪状态</th></tr></thead><tbody>${bindings.map(b => {
          const pluginSuggested = suggested.some(sp => String(sp.capabilityId || '').includes(String(b.capabilityId || '').split('.')[0]) || (b.providerId && String(sp.pluginId || '') === String(b.providerId)));
          const isPlugin = String(b.providerType || '').toLowerCase().includes('plugin') || b.deliveryClass === 'official_plugin' || pluginSuggested;
          return `<tr><td><strong>${esc(b.role || '—')}</strong></td><td class="mono">${esc(b.capabilityId || '—')}${b.providerId ? `<div class="viz-muted">${esc(b.providerId)}</div>` : ''}</td><td>${providerTypeBadgeHtml(b)}${b.isMockOrFixture ? ' <span class="pill warn" style="font-size:10px">夹具</span>' : ''}</td><td>${deliveryPill(b.deliveryClass)}</td><td>${b.available === true ? '<span class="pill ok">✓ 已就绪</span>' : isPlugin ? '<span class="pill brand">⚡ 将自动启用插件</span>' : b.available === undefined ? '<span class="pill">待执行时判定</span>' : '<span class="pill warn">⚠ 需外部参数 / 沙箱</span>'}</td></tr>`;
        }).join('')}</tbody></table></div>`
        : `<div class="viz-muted">${plan ? '计划未返回逐行 capabilityBindings，执行桥接时将按后端自动编排生成 Trace。' : '尚未加载桥接映射表。'}</div>`;
  if ($('#scenario-plan-table-zone')) $('#scenario-plan-table-zone').innerHTML = planBody;
  if ($('#scenario-suggested-zone')) $('#scenario-suggested-zone').innerHTML = `<strong class="kv-text">建议官方插件：</strong>${suggested.length ? suggested.map(sp => `<span class="pill ${sp.enabled ? 'ok' : sp.installed ? 'brand' : ''}">${esc(sp.pluginId)}${sp.enabled ? ' · 运行中' : sp.installed ? ' · 已装未启用' : ' · 未安装'}</span>`).join('') : '<span class="viz-muted">无需额外官方插件</span>'}`;
  if ($('#scenario-planned-steps-zone')) $('#scenario-planned-steps-zone').innerHTML = plan?.plannedSteps && asArray(plan.plannedSteps).length ? `<details class="viz-details" style="margin-bottom:14px"><summary>预演执行步骤 plannedSteps（${plan.plannedSteps.length} 步）</summary><div style="margin-top:8px">${prettyTree(plan.plannedSteps, 1)}</div></details>` : '';
}

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  return btoa(binary);
}
function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result || ''));
    fr.onerror = () => reject(fr.error || new Error('FileReader 读取失败'));
    fr.readAsDataURL(blob);
  });
}
function extractTranscriptText(res) {
  const r = res && res.result !== undefined ? res.result : res;
  if (typeof r === 'string') return r;
  if (!r || typeof r !== 'object') return '';
  if (typeof r.text === 'string' && r.text.trim()) return r.text.trim();
  if (typeof r.transcript === 'string' && r.transcript.trim()) return r.transcript.trim();
  if (typeof r.transcription === 'string' && r.transcription.trim()) return r.transcription.trim();
  if (r.data && typeof r.data.text === 'string') return r.data.text.trim();
  if (Array.isArray(r.segments)) return r.segments.map(s => s.text || s.transcript || '').join(' ').trim();
  return '';
}

function renderTraceStepsHtml(steps) {
  const list = asArray(steps);
  if (!list.length) return '<div class="viz-muted">本次记录未返回 steps 明细（可在原始记录字段中查看）。</div>';
  return `<div class="trace-list">${list.map((st, i) => {
    const ok = !st.status || ['succeeded', 'passed', 'ok', 'completed', 'done'].includes(String(st.status));
    const color = ok ? '#16a374' : String(st.status).includes('fail') || st.status === 'error' ? '#e11d48' : '#d97706';
    const out = st.outputSummary !== undefined && st.outputSummary !== null ? (typeof st.outputSummary === 'string' ? st.outputSummary : JSON.stringify(st.outputSummary, null, 2)) : '';
    return `<div class="trace-step"><div class="trace-num">${i + 1}</div><div>
      <div class="space-between"><strong style="font-size:13.5px"><i class="core-dot" style="background:${color};display:inline-block;margin-right:6px"></i>${esc(st.title || st.stepId || `步骤 ${i + 1}`)}</strong><div class="viz-pill-row">${st.status ? statusPill(st.status) : ''}${st.deliveryClass ? deliveryPill(st.deliveryClass) : ''}${st.durationMs !== undefined ? `<span class="pill">${esc(st.durationMs)} ms</span>` : ''}${st.mockOrFixture ? '<span class="pill warn">mock/fixture</span>' : ''}</div></div>
      ${st.capabilityId ? `<div class="viz-muted mono" style="margin-top:4px">capabilityId: ${esc(st.capabilityId)}${st.stepId ? ` · stepId: ${esc(st.stepId)}` : ''}</div>` : ''}
      ${out ? (out.length > 220 ? `<details class="viz-details" style="margin-bottom:0"><summary>查看输出摘要（${out.length} 字）</summary><div class="trace-out">${esc(out)}</div></details>` : `<div class="trace-out">${esc(out)}</div>`) : ''}
      ${st.error ? `<div class="viz-error" style="margin-bottom:0">${esc(typeof st.error === 'string' ? st.error : JSON.stringify(st.error))}</div>` : ''}
    </div></div>`;
  }).join('')}</div>`;
}
function renderBridgeResultHtml(r, transcriptInfo) {
  const mode = r?.bridgeMode || '';
  const st = r?.status || 'unknown';
  // 徽标诚实性：只有 status === 'succeeded' 且 bridgeMode === 'autonomous_full' 才亮纯绿自主闭环
  const isFull = mode === 'autonomous_full' && st === 'succeeded';
  const missing = asArray(r?.missingExternalParams), mocks = asArray(r?.mockUsed);
  let html = '';
  if (transcriptInfo) {
    html += transcriptInfo.usedFixture
      ? `<div class="bridge-result-banner warn">⚠️ 本地音频真实转写未成功，已按约定退回演示转写 fixture（未冒充真实音频识别结果）。原因：${esc(transcriptInfo.error || 'ASR 未返回文本')}</div>`
      : `<div class="bridge-result-banner ok">🎙️ 本地音频已通过 <b>${esc(transcriptInfo.capabilityId || 'speech.transcribe')}</b> 完成转写${transcriptInfo.bytes ? `（${fmtBytes(transcriptInfo.bytes)}）` : ''}，下方桥接使用该转写文本。</div>`;
  }
  if (isFull) {
    html += `<div class="bridge-result-banner ok" style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
        <span>✅ 全链路真实自主桥接完成（无外部 mock）</span>
        <span class="pill ${statusTone(st)}">status：${esc(st)}（${esc(labelOf(st, st))}）</span>
      </div>`;
  } else if (mode === 'autonomous_full') {
    // 防御旧后端或缓存：bridgeMode 虽为 autonomous_full，但 status 为 partial/paused_input_required/failed 等未完成态
    const stateHeadline = st === 'paused_input_required'
      ? '等待审批 / 补充外部输入（桥接未完成）'
      : st === 'partial' ? '部分完成（未达全链路闭环）' : (st === 'failed' ? '执行未完成（failed）' : `状态为 ${labelOf(st, st)}（未完成确认）`);
    html += `<div class="bridge-result-banner warn" style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
        <div><div>⚠️ ${esc(stateHeadline)}</div>
        <div class="viz-warn-box" style="margin-top:8px;font-weight:600">琥珀色提示：尽管 bridgeMode 标记为 <code>autonomous_full</code>，本次真实执行 <code>status=${esc(st)}</code>（${esc(labelOf(st, st))}）。结果徽标以真实执行状态 status 为准，不展示纯绿闭环标识，也不代表全链路已成功。</div></div>
        <span class="pill ${statusTone(st)}">status：${esc(st)}（${esc(labelOf(st, st))}）</span>
      </div>`;
  } else {
    html += `<div class="bridge-result-banner warn" style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
        <span>${st === 'succeeded' ? '⚠️ 已完成沙箱夹具桥接（含明确标注的本地夹具数据，未冒充外部真实平台）' : `⚠️ 沙箱桥接未完全成功（当前状态：${esc(labelOf(st, st))} / ${esc(st)}），不冒充已完成闭环`}</span>
        <span class="pill ${statusTone(st)}">status：${esc(st)}（${esc(labelOf(st, st))}）</span>
      </div>`;
  }
  if (transcriptInfo) {
    html += `<div class="viz-soft-box" style="margin-bottom:12px"><div class="kv-text" style="font-weight:700">语音转写原文摘要</div><div class="mem-hit-body">${esc(shortText(transcriptInfo.text, 360))}</div><details class="viz-details"><summary>查看完整转写原文（${transcriptInfo.text.length} 字）</summary><div class="kv-text" style="white-space:pre-wrap;margin-top:6px">${esc(transcriptInfo.text)}</div></details></div>`;
  }
  html += `<div class="viz-soft-box" style="margin-bottom:12px"><div class="kv-text" style="font-weight:800;margin-bottom:4px">执行结论摘要 summary ${r?.runId ? `<span class="pill brand mono" style="font-weight:600">runId: ${esc(shortText(r.runId, 30))}</span>` : ''}</div>${r?.summary ? (typeof r.summary === 'string' ? `<div class="kv-text" style="white-space:pre-wrap">${esc(r.summary)}</div>` : prettyTree(r.summary, 1)) : '<div class="viz-muted">后端未返回 summary 字段</div>'}</div>`;
  if (r?.matrixAcceptance) {
    const ma = r.matrixAcceptance;
    const tone = ma.matrixReady ? 'ok' : 'warn';
    const missingEv = asArray(ma.missingEvidence);
    html += `<div class="viz-soft-box" style="margin-bottom:12px;border-left:3px solid ${ma.matrixReady ? '#16a34a' : '#d97706'}"><div class="space-between" style="margin-bottom:6px"><strong>矩阵 12 项验收覆盖（matrixAcceptance）</strong><span class="pill ${tone}">${ma.verifiedCount}/12 项 verified · matrixReady=${ma.matrixReady ? 'true' : 'false'}</span></div><div class="viz-muted kv-text" style="margin-bottom:6px">${esc(ma.note || '')}</div>${missingEv.length ? `<div class="kv-text" style="margin-bottom:6px">缺四类基础证据：${missingEv.map(x => esc(x)).join('；')}</div>` : ''}<div class="viz-pill-row">${asArray(ma.items).map(it => `<span class="pill ${it.status === 'verified' ? 'ok' : (it.status === 'fixture' || it.status === 'partial' ? 'warn' : 'err')}" title="${esc(it.reason || it.evidence || '')}">${esc(it.label)}: ${esc(it.status)}</span>`).join('')}</div></div>`;
  }
  if (missing.length) html += `<div class="viz-warn-box" style="margin-bottom:12px">缺失的外部参数（<b>${missing.length}</b>）：<div class="viz-pill-row" style="margin-top:6px">${missing.map(m => `<span class="pill warn">${esc(typeof m === 'string' ? m : JSON.stringify(m))}</span>`).join('')}</div></div>`;
  if (mocks.length) html += `<div class="viz-soft-box" style="margin-bottom:12px"><div class="kv-text" style="font-weight:700;margin-bottom:6px">明确使用的 mock / fixture（${mocks.length}）</div><div class="viz-pill-row">${mocks.map(m => `<span class="pill warn">${esc(typeof m === 'string' ? m : JSON.stringify(m))}</span>`).join('')}</div></div>`;
  const ref = r?.resultObjectRef;
  if (ref) {
    const refStr = typeof ref === 'string' ? ref : String(ref.ref || ref.objectRef || ref.id || JSON.stringify(ref));
    html += `<div class="viz-soft-box" style="margin-bottom:12px"><div class="space-between"><div><div class="kv-text" style="font-weight:700">归档结果对象 resultObjectRef</div><div class="mono kv-text">${esc(refStr)}</div></div><button class="btn sm" data-sc-load-ref="${esc(refStr)}">加载归档正文</button></div><div data-sc-ref-body style="margin-top:8px"></div></div>`;
  }
  html += `<div class="viz-section-title">执行 Trace 时间线（steps）<span class="pill brand">${asArray(r?.steps).length} 步</span></div>${renderTraceStepsHtml(r?.steps)}`;
  html += rawJsonDetails(r, '查看桥接返回完整 JSON');
  return html;
}

async function runSelectedScenario() {
  if (scenarioState.running) { toast('当前已有桥接任务正在执行，请勿重复点击'); return; }
  const s = scenarioState.selectedScenario;
  if (!s) { toast('请先选择一个场景卡片', 'err'); return; }
  const textEl = $('#scenario-input-text'), extraEl = $('#scenario-extra-json'), btn = $('#btn-scenario-run'), stage = $('#scenario-run-stage');
  const userText = textEl?.value.trim() || defaultScenarioSample(s);
  let extra = {};
  if (extraEl?.value.trim()) {
    try { extra = JSON.parse(extraEl.value); if (!extra || typeof extra !== 'object' || Array.isArray(extra)) throw new Error('附加参数需为 JSON 对象'); }
    catch (e) { toast('附加 JSON 参数格式错误：' + e.message, 'err'); extraEl.focus(); return; }
  }
  scenarioState.running = true;
  if (btn) { btn.disabled = true; btn.textContent = '正在执行桥接…'; }
  const stages = ['正在生成桥接映射与能力绑定…', '正在匹配 Core / Unit / 官方插件提供方…', '正在按需补装并启用官方插件…', '正在逐步骤执行能力调用与 Trace 采集…'];
  let stIdx = 0;
  const setStage = txt => { if (stage) stage.innerHTML = `<span class="viz-spinner"></span>${esc(txt)}`; };
  setStage(stages[0]);
  const timer = setInterval(() => { stIdx = (stIdx + 1) % stages.length; setStage(stages[stIdx]); }, 1800);
  const resultWrap = $('#scenario-run-result');
  if (resultWrap) resultWrap.innerHTML = `<div class="viz-soft-box"><span class="viz-spinner"></span>正在执行场景桥接，完成后此处展示真实结果横幅、结论与逐步 Trace…</div>`;

  let transcriptInfo = null;
  try {
    const input = { ...extra, text: userText };
    const audioFile = $('#scenario-audio-file')?.files?.[0];
    if (isMeetingScenario(s) && audioFile) {
      setStage(`正在读取 ${audioFile.name} 并调用 speech.transcribe 转写…`);
      const audioBase64 = arrayBufferToBase64(await audioFile.arrayBuffer());
      let transcript = '', asrErr = '', usedCap = 'speech.transcribe';
      try {
        const ar = await api('/v1/capabilities/invoke', 'POST', { capabilityId: 'speech.transcribe', input: { audioBase64 } });
        transcript = extractTranscriptText(ar);
        if (!transcript) asrErr = 'speech.transcribe 返回为空文本';
      } catch (e1) {
        asrErr = e1.message;
        try {
          usedCap = 'ai.pig.asr.transcribe';
          const ar2 = await api('/v1/capabilities/invoke', 'POST', { capabilityId: usedCap, input: { audioBase64 } });
          transcript = extractTranscriptText(ar2);
          if (transcript) asrErr = '';
          else asrErr += '；本地 ASR 同样返回空文本';
        } catch (e2) { asrErr = `${e1.message}；备用 ASR：${e2.message}`; }
      }
      if (transcript) {
        input.text = transcript; input.transcript = transcript; input.prompt = userText;
        transcriptInfo = { usedFixture: false, text: transcript, bytes: audioFile.size, capabilityId: usedCap };
      } else {
        const fixtureText = '【演示转写 fixture】会议讨论了项目进度、当前风险阻塞与下周计划，待办由相关负责人跟进。（本段为本地演示夹具文本，非音频真实识别）';
        input.text = fixtureText; input.transcript = fixtureText; input.prompt = userText;
        transcriptInfo = { usedFixture: true, text: fixtureText, error: asrErr || '未获取到转写文本' };
      }
    }
    const imgFile = $('#scenario-image-file')?.files?.[0];
    if (isVisionScenario(s) && imgFile) {
      setStage(`正在读取图片 ${imgFile.name}…`);
      input.image = await blobToDataUrl(imgFile);
    } else if (isVisionScenario(s) && scenarioState.sampleImageDataUrl) {
      input.image = scenarioState.sampleImageDataUrl;
    }
    setStage('正在执行 /v1/scenarios/bridge 自主桥接链…');
    const r = await api('/v1/scenarios/bridge', 'POST', {
      scenarioId: s.scenarioId !== undefined && s.scenarioId !== null ? s.scenarioId : (s.code || scenarioState.selectedKey),
      input,
      autoEnsurePlugins: $('#scenario-auto-ensure')?.checked !== false,
    });
    const html = renderBridgeResultHtml(r, transcriptInfo);
    scenarioState.lastResultHtml = html;
    scenarioState.lastResultForKey = scenarioState.selectedKey;
    if (resultWrap) resultWrap.innerHTML = html;
    toast(`${r.status === 'succeeded' ? '桥接已完成' : '桥接未全链路成功（以 status 为准）'}：${labelOf(r.status, r.status || '已返回')}`, r.status === 'succeeded' ? 'ok' : 'err');
    loadScenarioRuns(true);
    loadScenarioCatalog(false);
  } catch (e) {
    const html = inlineErrorHtml('桥接请求失败：' + e.message + (transcriptInfo ? `（已生成${transcriptInfo.usedFixture ? '演示夹具' : '真实转写'}文本，但未完成桥接调用）` : ''));
    scenarioState.lastResultHtml = html; scenarioState.lastResultForKey = scenarioState.selectedKey;
    if (resultWrap) resultWrap.innerHTML = html;
    toast('场景桥接失败：' + e.message, 'err');
  } finally {
    clearInterval(timer);
    scenarioState.running = false;
    if (btn) { btn.disabled = false; btn.textContent = '复刻并执行自主桥接'; }
    if (stage) stage.textContent = `完成于 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}（结果如下）`;
  }
}

async function loadScenarioRuns(silent = false) {
  if (scenarioState.runsLoading) return;
  scenarioState.runsLoading = true;
  try {
    const r = await api('/v1/scenarios/runs');
    scenarioState.runs = Array.isArray(r) ? r : asArray(r.runs);
    renderScenarioRuns();
  } catch (e) {
    if ($('#scenario-runs-list')) $('#scenario-runs-list').innerHTML = `<div class="viz-muted">最近桥接记录暂未加载：${esc(e.message)}</div>`;
    if (!silent) toast('桥接记录刷新失败：' + e.message, 'err');
  } finally { scenarioState.runsLoading = false; }
}
function parseRunSteps(run) {
  if (Array.isArray(run?.steps)) return run.steps;
  let raw = firstDefined(run?.trace_json, run?.traceJson, run?.trace);
  if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { return []; } }
  if (Array.isArray(raw)) return raw;
  return asArray(raw?.steps || raw?.trace);
}
function renderScenarioRuns() {
  const wrap = $('#scenario-runs-list');
  if (!wrap) return;
  const list = scenarioState.runs;
  if (!list.length) { wrap.innerHTML = '<div class="empty">还没有桥接运行记录。执行一次上方场景后，记录会出现在这里。</div>'; return; }
  wrap.innerHTML = list.slice(0, 25).map((run, i) => `<div class="run-history-item">
    <div class="space-between"><div class="row"><strong>${esc(shortText(run.title || run.scenarioTitle || `场景 ${run.scenarioId ?? run.scenarioCode ?? run.scenarioKey ?? ''}`, 48))}</strong>${run.bridgeMode ? `<span class="pill ${run.bridgeMode === 'autonomous_full' && run.status === 'succeeded' ? 'ok' : 'warn'}">${esc(labelOf(run.bridgeMode, run.bridgeMode))}</span>` : ''}${run.status ? statusPill(run.status) : ''}</div><div class="row"><span class="viz-muted">${esc(fmtTime(firstDefined(run.createdAt, run.startedAt, run.finishedAt, run.timestamp)))}</span><button class="btn sm" data-run-replay="${i}">回放 Trace</button></div></div>
    ${run.summary ? `<div class="kv-text" style="margin-top:6px">${esc(shortText(summaryTextOf(run.summary) || run.summary, 180))}</div>` : ''}
    <div id="run-replay-${i}" class="run-replay-box" data-run-idx="${i}" style="display:none;margin-top:10px"></div>
  </div>`).join('');
}

// ============================================================================
// 官方插件市场
// ============================================================================
const pluginState = { loaded: false, loading: false, plugins: [], query: '', kind: '', ui: new Map() };
function pluginUiOf(id) {
  if (!pluginState.ui.has(id)) pluginState.ui.set(id, { configOpen: false, testOpen: false, testCap: '', testInput: '', testResultHtml: '' });
  return pluginState.ui.get(id);
}
async function enterPluginMarket() { if (!pluginState.loaded && !pluginState.loading) loadPluginCatalog(false); }
async function loadPluginCatalog(manual = false) {
  pluginState.loading = true;
  const btn = $('#btn-plugins-refresh');
  if (btn) { btn.disabled = true; btn.textContent = '正在扫描…'; }
  const errBox = $('#plugin-catalog-error');
  try {
    const r = await api('/v1/plugins/catalog');
    pluginState.plugins = Array.isArray(r) ? r : asArray(r.plugins);
    pluginState.loaded = true;
    if (errBox) errBox.innerHTML = '';
    populatePluginKindFilter();
    renderPluginStats();
    renderPluginGrid();
    if (manual) toast(`插件目录已重新扫描（共 ${pluginState.plugins.length} 款官方插件）`);
  } catch (e) {
    if (errBox) errBox.innerHTML = inlineErrorHtml('官方插件目录读取失败：' + e.message + '（可点击「重新扫描目录」重试）');
    if (!pluginState.plugins.length) $('#plugin-catalog-grid').innerHTML = `<div class="card" style="grid-column:1/-1"><div class="empty">暂时无法加载插件市场：${esc(e.message)}</div></div>`;
    if (manual) toast('插件目录刷新失败：' + e.message, 'err');
  } finally {
    pluginState.loading = false;
    if (btn) { btn.disabled = false; btn.textContent = '重新扫描目录'; }
  }
}
function populatePluginKindFilter() {
  const sel = $('#plugin-kind-filter');
  if (!sel) return;
  const kinds = [...new Set(pluginState.plugins.map(p => String(p.kind || 'official_plugin')).filter(Boolean))];
  sel.innerHTML = '<option value="">全部类型</option>' + kinds.map(k => `<option value="${esc(k)}">${esc(k)}</option>`).join('');
  sel.value = kinds.includes(pluginState.kind) ? pluginState.kind : '';
}
function renderPluginStats() {
  const box = $('#plugin-stats');
  if (!box) return;
  const total = pluginState.plugins.length;
  const enabled = pluginState.plugins.filter(p => p.enabled).length;
  const installed = pluginState.plugins.filter(p => p.installed).length;
  box.innerHTML = `<div class="card stat-card"><div class="stat-label">官方插件总数</div><div class="stat-value">${total}</div><div class="stat-hint">全部来自官方插件目录 · official_plugin</div></div>
    <div class="card stat-card"><div class="stat-label">已启用（运行中）</div><div class="stat-value" style="color:var(--ok)">${enabled}</div><div class="stat-hint">能力已挂载到运行时路由器</div></div>
    <div class="card stat-card"><div class="stat-label">已安装</div><div class="stat-value" style="color:var(--brand)">${installed}</div><div class="stat-hint">含已安装未启用 ${Math.max(0, installed - enabled)} 款</div></div>`;
}
function sharedByNames(sharedBy) {
  const list = asArray(sharedBy).map(x => typeof x === 'string' ? x : (x.name || x.pluginId || '')).filter(Boolean);
  return list.map(nameOrId => {
    const found = pluginState.plugins.find(p => p.pluginId === nameOrId || p.name === nameOrId);
    return found ? found.name : nameOrId;
  });
}
function isProtectedSpeechPlugin(p) {
  if (p.allowUninstall === true) return false;
  if (p.protected || p.isDefaultCore || p.defaultCore || p.coreProtected) return true;
  return /(^|[.-])(default[-.]speech|core[-.]speech|speech[-.]core|local[-.]speech)([.-]|$)/i.test(String(p.pluginId || ''));
}
function isFeishuOrMailPlugin(p) {
  const hay = `${p.pluginId || ''} ${p.name || ''} ${p.kind || ''} ${asArray(p.capabilities).map(c => c.capabilityId).join(' ')}`;
  return /feishu|lark|飞书|mail|email|smtp|邮箱|邮件/i.test(hay);
}
function defaultPluginTestInput(capId) {
  const c = String(capId || '');
  if (/search|query|retrieve/i.test(c)) return JSON.stringify({ query: 'PIG 个人智能网格' }, null, 2);
  if (/notify|message|send|bubble/i.test(c)) return JSON.stringify({ text: '插件市场测试消息' }, null, 2);
  if (/embed/i.test(c)) return JSON.stringify({ text: '测试语义向量' }, null, 2);
  if (/calendar|schedule/i.test(c)) return JSON.stringify({ action: 'list' }, null, 2);
  return '{}';
}
function renderPluginGrid() {
  const grid = $('#plugin-catalog-grid');
  if (!grid) return;
  const q = pluginState.query.trim().toLowerCase(), kind = pluginState.kind;
  const filtered = pluginState.plugins.filter(p => {
    if (kind && String(p.kind || '') !== kind) return false;
    if (!q) return true;
    const hay = `${p.name || ''} ${p.pluginId || ''} ${p.description || ''} ${asArray(p.capabilities).map(c => c.capabilityId).join(' ')}`.toLowerCase();
    return hay.includes(q);
  });
  if (!filtered.length) { grid.innerHTML = `<div class="card" style="grid-column:1/-1"><div class="empty">${pluginState.plugins.length ? '没有匹配搜索条件的插件' : '插件目录为空'}</div></div>`; return; }
  grid.innerHTML = filtered.map(p => {
    const id = String(p.pluginId || p.id || p.name);
    const ui = pluginUiOf(id);
    const statusHtml = p.enabled && p.installed !== false
      ? '<span class="pill ok">运行中</span>'
      : p.installed
        ? '<span class="pill">已安装·未启用</span>'
        : '<span class="pill" style="background:transparent;color:var(--brand);border:1px solid var(--border-strong)">未安装</span>';
    const models = asArray(p.models);
    const caps = asArray(p.capabilities);
    const schema = asArray(p.configSchema);
    const showUninstall = p.installed && !isProtectedSpeechPlugin(p);
    let panelHtml = '';
    if (ui.configOpen) {
      panelHtml = `<div class="plugin-inline-panel" data-pcfg-panel="${esc(id)}">
        <div class="space-between" style="margin-bottom:9px"><strong style="font-size:13.5px">插件参数配置</strong><span class="pill">密钥写入加密 Vault</span></div>
        ${schema.length ? schema.map(f => {
          const def = f.default;
          let input;
          if (f.type === 'secret') input = `<input type="password" data-pcfg-key="${esc(f.key)}" data-pcfg-type="secret" autocomplete="off" value="" placeholder="已配置时输入新值以覆盖，留空保持不变" />`;
          else if (f.type === 'boolean') input = `<label class="cfg-switch-label"><input type="checkbox" data-pcfg-key="${esc(f.key)}" data-pcfg-type="boolean" ${def ? 'checked' : ''} /><span class="cfg-switch-ui"></span><span class="kv-text">${def ? '已开启' : '已关闭'}</span></label>`;
          else if (f.type === 'number') input = `<input type="number" step="any" data-pcfg-key="${esc(f.key)}" data-pcfg-type="number" value="${def !== undefined && def !== null ? esc(def) : ''}" />`;
          else input = `<input type="text" data-pcfg-key="${esc(f.key)}" data-pcfg-type="string" value="${def !== undefined && def !== null ? esc(def) : ''}" placeholder="${esc(f.help || '')}" />`;
          return `<div class="field"><label>${esc(f.label || f.key)}${f.type === 'secret' ? ' <span class="pill warn">Vault</span>' : ''}</label>${input}${f.help ? `<div class="cfg-help">${esc(f.help)}</div>` : ''}</div>`;
        }).join('') : '<div class="viz-muted">该插件未声明可配置字段（configSchema 为空）。</div>'}
        <div class="row" style="margin-top:8px"><button class="btn primary sm" data-pcfg-save="${esc(id)}">保存插件配置</button><button class="btn sm" data-pcfg-reload="${esc(id)}">重新读取</button></div>
        <div data-pcfg-status class="viz-muted" style="margin-top:7px">正在读取当前配置…</div>
      </div>`;
    } else if (ui.testOpen) {
      const capSelected = ui.testCap && caps.some(c => c.capabilityId === ui.testCap) ? ui.testCap : (caps[0]?.capabilityId || '');
      const inputText = ui.testInput || defaultPluginTestInput(capSelected);
      panelHtml = `<div class="plugin-inline-panel" data-ptest-panel="${esc(id)}">
        <div class="field"><label>选择要测试的能力</label>${caps.length ? `<select data-ptest-cap="${esc(id)}">${caps.map(c => `<option value="${esc(c.capabilityId)}" ${c.capabilityId === capSelected ? 'selected' : ''}>${esc(c.capabilityId)}</option>`).join('')}</select>` : '<div class="viz-muted">该插件未声明 capabilities</div>'}</div>
        <div class="field"><label>调用 input（JSON）</label><textarea rows="4" class="mono" data-ptest-input="${esc(id)}">${esc(inputText)}</textarea></div>
        <div class="row"><button class="btn primary sm" data-ptest-run="${esc(id)}" ${caps.length ? '' : 'disabled'}>运行能力测试</button><button class="btn sm" data-ptest-example="${esc(id)}">填入示例参数</button></div>
        <div class="plugin-test-result" data-ptest-result>${ui.testResultHtml}</div>
      </div>`;
    }
    return `<article class="card plugin-card" data-plugin-card="${esc(id)}">
      <div class="plugin-card-head"><div><div class="plugin-title">${esc(p.name || id)}</div><div class="plugin-id">${esc(id)} · v${esc(p.version || p.installedVersion || '—')}</div></div><span class="pill brand">official_plugin</span></div>
      <div class="space-between"><div class="viz-pill-row">${statusHtml}${p.kind ? `<span class="pill info">${esc(p.kind)}</span>` : ''}</div>${p.activeVersion || p.installedVersion ? `<span class="viz-muted">当前 ${esc(p.activeVersion || p.installedVersion)}</span>` : ''}</div>
      <div class="plugin-desc">${esc(p.description || '官方插件扩展包。')}</div>
      ${models.length ? `<div class="plugin-model-box">${models.map(m => {
        const shared = sharedByNames(m.sharedBy);
        return `<div style="margin-bottom:6px"><div class="plugin-model-ref">模型底座：${esc(m.ref || m.id || m.model || 'model')}</div>${m.description ? `<div>${esc(m.description)}</div>` : ''}<div style="font-weight:700;margin-top:3px">${shared.length ? `🔁 模型共享：同一模型支撑 ${esc(shared.join('、'))}` : '🔁 模型共享：本插件独立挂载该模型资源'}</div></div>`;
      }).join('')}</div>` : ''}
      <div><div class="viz-muted" style="margin-bottom:5px">能力标签（悬停查看说明与风险）：</div><div class="viz-pill-row">${caps.length ? caps.map(c => `<span class="plugin-cap-pill" title="${esc((c.description || c.capabilityId || '') + '\n风险等级 riskClass：' + (c.riskClass || '未标注'))}">${esc(c.capabilityId)}</span>`).join('') : '<span class="viz-muted">未声明 capabilities</span>'}</div></div>
      ${isFeishuOrMailPlugin(p) ? `<div class="viz-soft-box" style="border-color:rgba(217,119,6,0.32);font-size:12px;line-height:1.6;color:var(--text-2)">💡 未配置真实凭据时不会伪造连接成功，调用会返回未配置提示；可先在本地配置 Webhook/邮箱授权码。</div>` : ''}
      <div class="plugin-actions">
        ${!p.installed ? `<button class="btn sm primary" data-paction="install" data-pid="${esc(id)}">安装</button>` : ''}
        ${p.installed && !p.enabled ? `<button class="btn sm primary" data-paction="enable" data-pid="${esc(id)}">启用</button>` : ''}
        ${p.installed && p.enabled ? `<button class="btn sm" data-paction="disable" data-pid="${esc(id)}">禁用</button>` : ''}
        <button class="btn sm ghost" data-paction="rollback" data-pid="${esc(id)}" title="回滚到上一已安装版本">回滚</button>
        ${showUninstall ? `<button class="btn sm danger" data-paction="uninstall" data-pid="${esc(id)}">卸载</button>` : ''}
        <button class="btn sm" data-pui="config" data-pid="${esc(id)}">${ui.configOpen ? '收起配置' : '配置'}</button>
        <button class="btn sm ${ui.testOpen ? 'primary' : ''}" data-pui="test" data-pid="${esc(id)}">${ui.testOpen ? '收起测试' : '能力测试'}</button>
      </div>
      ${panelHtml}
    </article>`;
  }).join('');
  filtered.forEach(p => {
    const id = String(p.pluginId || p.id || p.name);
    const ui = pluginUiOf(id);
    const card = findPluginCardEl(id);
    if (ui.configOpen && card && card.dataset.cfgLoaded !== '1') { card.dataset.cfgLoaded = '1'; loadPluginConfigValues(id); }
  });
}
function findPluginCardEl(id) { return $$('#plugin-catalog-grid [data-plugin-card]').find(el => el.dataset.pluginCard === id) || null; }

async function loadPluginConfigValues(pluginId) {
  const card = findPluginCardEl(pluginId);
  const status = card?.querySelector('[data-pcfg-status]');
  try {
    const r = await api(`/v1/plugins/config?pluginId=${encodeURIComponent(pluginId)}`);
    const cfg = r?.config && typeof r.config === 'object' ? r.config : (r?.values && typeof r.values === 'object' ? r.values : (r || {}));
    const cardNow = findPluginCardEl(pluginId);
    if (!cardNow) return;
    cardNow.querySelectorAll('[data-pcfg-key]').forEach(ctrl => {
      const key = ctrl.dataset.pcfgKey, type = ctrl.dataset.pcfgType;
      if (type === 'secret') {
        const isSet = Boolean(firstDefined(cfg[`${key}IsSet`], r?.[`${key}IsSet`], cfg.secretsSet?.[key], cfg.secretSet?.[key], ctrl.dataset.secretIsSet === '1' ? true : undefined));
        if (isSet) ctrl.dataset.secretIsSet = '1';
        ctrl.value = '';
        ctrl.placeholder = isSet ? '已配置（输入新值以覆盖），存储于加密 Vault' : '输入新密钥（留空不写入），存储于加密 Vault';
      } else if (ctrl.dataset.userEdited !== '1') {
        const v = cfg[key];
        if (v !== undefined && v !== null && typeof v !== 'object') {
          if (type === 'boolean') { ctrl.checked = Boolean(v); const t = ctrl.parentElement?.querySelector('.kv-text'); if (t) t.textContent = ctrl.checked ? '已开启' : '已关闭'; }
          else ctrl.value = String(v);
        }
      }
    });
    if (status) status.textContent = '已加载当前配置 · 密钥不回显明文';
  } catch (e) {
    if (status) status.innerHTML = `<span style="color:var(--err)">当前配置读取失败：${esc(e.message)}（可手动填写后保存）</span>`;
  }
}

async function savePluginConfigForm(pluginId, btn) {
  const card = findPluginCardEl(pluginId);
  if (!card) return;
  const status = card.querySelector('[data-pcfg-status]');
  const config = {};
  card.querySelectorAll('[data-pcfg-key]').forEach(ctrl => {
    const key = ctrl.dataset.pcfgKey, type = ctrl.dataset.pcfgType;
    if (type === 'secret') {
      const v = ctrl.value.trim();
      if (v) config[key] = ctrl.value;
    } else if (type === 'boolean') config[key] = Boolean(ctrl.checked);
    else if (type === 'number') { if (ctrl.value.trim() !== '' && Number.isFinite(Number(ctrl.value))) config[key] = Number(ctrl.value); }
    else config[key] = ctrl.value;
  });
  if (btn) { btn.disabled = true; btn.textContent = '保存中…'; }
  try {
    await api('/v1/plugins/config', 'POST', { pluginId, config });
    toast('插件配置已保存（密钥字段仅提交非空新值）');
    await loadPluginCatalog(false);
    const cardAfter = findPluginCardEl(pluginId);
    if (cardAfter) cardAfter.dataset.cfgLoaded = '1';
  } catch (e) {
    if (status) status.innerHTML = `<span style="color:var(--err)">保存失败：${esc(e.message)}</span>`;
    toast('插件配置保存失败：' + e.message, 'err');
  } finally { if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = '保存插件配置'; } }
}

async function runPluginCapabilityTest(pluginId, btn) {
  const card = findPluginCardEl(pluginId);
  if (!card) return;
  const sel = card.querySelector('[data-ptest-cap]'), ta = card.querySelector('[data-ptest-input]'), out = card.querySelector('[data-ptest-result]');
  const capabilityId = sel?.value || '';
  const ui = pluginUiOf(pluginId);
  ui.testCap = capabilityId; ui.testInput = ta?.value || '';
  let input;
  try { input = ta?.value.trim() ? JSON.parse(ta.value) : {}; }
  catch (e) { if (out) out.innerHTML = `<pre class="plugin-test-out" style="color:var(--err)">JSON 输入格式错误：${esc(e.message)}</pre>`; return; }
  if (btn) { btn.disabled = true; btn.textContent = '调用中…'; }
  if (out) out.innerHTML = `<div class="plugin-test-out"><span class="viz-spinner"></span>正在调用 ${esc(capabilityId)}…</div>`;
  try {
    const r = await api('/v1/capabilities/invoke', 'POST', { capabilityId, input });
    const result = r && r.result !== undefined ? r.result : r;
    let text;
    if (typeof result === 'string') { try { text = JSON.stringify(JSON.parse(result), null, 2); } catch { text = result; } }
    else text = JSON.stringify(result, null, 2);
    ui.testResultHtml = `<div class="viz-ok-box" style="margin-top:8px">调用成功 · ${esc(capabilityId)}</div><pre class="plugin-test-out">${esc(text)}</pre>${rawJsonDetails(r, '查看完整响应')}`;
    if (out) out.innerHTML = ui.testResultHtml;
  } catch (e) {
    ui.testResultHtml = `<div class="plugin-test-out" style="border-color:rgba(225,29,72,.35);color:var(--err);margin-top:8px">调用失败：${esc(e.message)}${e.status ? `\nHTTP / 状态码：${esc(e.status)}` : ''}\n\n提示：若能力需要外部凭据或特定输入文件，请确认已在「配置」中填写真实参数。</div>`;
    if (out) out.innerHTML = ui.testResultHtml;
  } finally { if (btn) { btn.disabled = false; btn.textContent = '运行能力测试'; } }
}

async function performPluginAction(action, pluginId, btn) {
  const labels = { install: '安装并启用', enable: '启用', disable: '禁用', uninstall: '卸载', rollback: '回滚' };
  if (action === 'uninstall' && !confirm(`确认卸载插件「${pluginId}」？已保存的加密配置按系统策略保留或清理。`)) return;
  const endpoints = {
    install: ['/v1/plugins/install', { pluginId, autoEnable: true, approvedBy: 'console-user' }],
    enable: ['/v1/plugins/enable', { pluginId, approvedBy: 'console-user' }],
    disable: ['/v1/plugins/disable', { pluginId }],
    uninstall: ['/v1/plugins/uninstall', { pluginId }],
    rollback: ['/v1/plugins/rollback', { pluginId }],
  };
  const pair = endpoints[action];
  if (!pair) return;
  if (btn) { btn.disabled = true; btn.textContent = '处理中…'; }
  try {
    const r = await api(pair[0], 'POST', pair[1]);
    toast(`${pluginId} ${labels[action]}完成${r.message ? '：' + r.message : ''}`, r.ok === false ? 'err' : 'ok');
  } catch (e) {
    toast(`${labels[action]}失败（${pluginId}）：${e.message}`, 'err');
    if ($('#plugin-catalog-error')) $('#plugin-catalog-error').innerHTML = inlineErrorHtml(`${pluginId} ${labels[action]}失败：${e.message}`);
  } finally {
    await loadPluginCatalog(false);
  }
}

// ---------- 新增三大模块 DOM 事件绑定（一次性绑定，动态内容用事件委托） ----------
if ($('#core-topology-svg')) $('#core-topology-svg').addEventListener('click', e => { const g = e.target.closest('[data-core-id]'); if (g) selectCore(g.dataset.coreId); });
$('#btn-core-topology-refresh')?.addEventListener('click', async () => { await Promise.all([loadCoreTopologyOnly(false), loadCoreStatusInfo(false)]); renderCoreTopologySvg(); renderCoreActiveCalls(); toast('Core 拓扑已刷新'); });
$('#core-topo-auto')?.addEventListener('change', () => { coreState.autoTopo = $('#core-topo-auto').checked; syncCorePolling(); toast(coreState.autoTopo ? '已开启拓扑 3 秒自动刷新' : '已暂停拓扑自动刷新'); });
$('#btn-cores-refresh')?.addEventListener('click', async () => {
  await Promise.all([loadCoreTopologyOnly(true), loadCoreStatusInfo(true), loadCoreConfigs(true)]);
  renderCoreTopologySvg(); renderCoreSummaryStatic();
  if (coreState.subTab === 'inspect') loadCoreInspect();
  else renderCoreConfigForm($('#core-config-select')?.value || coreState.selectedId);
  toast('Core 中心状态已全部刷新');
});
$('#btn-core-config-goto')?.addEventListener('click', () => setCoreSubTab(coreState.subTab === 'config' ? 'inspect' : 'config'));
$('#core-subtabs')?.addEventListener('click', e => { const b = e.target.closest('[data-core-subtab]'); if (b) setCoreSubTab(b.dataset.coreSubtab); });
$('#btn-core-inspect-refresh')?.addEventListener('click', () => loadCoreInspect());
$('#core-config-select')?.addEventListener('change', e => {
  const next = e.target.value;
  if (coreState.configDirty && next !== coreState.configFormCoreId) toast('已切换 Core 配置表单，上一表单的未保存修改未提交');
  renderCoreConfigForm(next);
});
$('#btn-core-config-reload')?.addEventListener('click', async () => { await loadCoreConfigs(true); const id = $('#core-config-select')?.value || coreState.selectedId; renderCoreConfigForm(id); $('#core-config-status').innerHTML = '<div class="viz-muted">已重新读取最新配置定义与运行值。</div>'; });
$('#btn-core-config-save')?.addEventListener('click', saveCoreConfigForm);
$('#btn-core-config-reset')?.addEventListener('click', resetCoreConfigForm);
$('#core-config-form')?.addEventListener('input', e => { if (e.target.type === 'checkbox') { const t = e.target.parentElement?.querySelector('.kv-text'); if (t) t.textContent = e.target.checked ? '已开启' : '已关闭'; } updateConfigDirtyFlag(); });
$('#core-config-form')?.addEventListener('change', updateConfigDirtyFlag);

$('#core-quick-test')?.addEventListener('click', e => { const b = e.target.closest('[data-qt-action]'); if (b) runQuickCoreAction(b.dataset.qtAction, b); });
$('#core-quick-test')?.addEventListener('change', e => { if (e.target.id === 'qt-wf-select') coreState.workflowTaskId = e.target.value; });
$('#core-quick-test')?.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.tagName === 'INPUT') { const b = $('#core-quick-test [data-qt-action]'); if (b) { e.preventDefault(); b.click(); } } });

$('#core-inspect-body')?.addEventListener('click', e => {
  const retry = e.target.closest('[data-retry-inspect]'); if (retry) { loadCoreInspect(); return; }
  const wn = e.target.closest('[data-wf-node]');
  if (wn) {
    $$('#core-inspect-body .wf-dag-node').forEach(g => g.classList.toggle('selected', g.dataset.wfNode === wn.dataset.wfNode));
    const node = coreState.wfNodeMap?.get(wn.dataset.wfNode);
    if ($('#wf-node-detail')) $('#wf-node-detail').innerHTML = renderWfNodeDetail(node);
    return;
  }
  const loadTask = e.target.closest('[data-wf-load-task]'); if (loadTask) { coreState.workflowTaskId = loadTask.dataset.wfLoadTask; loadCoreInspect(coreState.workflowTaskId); return; }
  const ia = e.target.closest('[data-inspect-action]'); if (ia) { runInlineInspectAction(ia.dataset.inspectAction, ia); return; }
  const pp = e.target.closest('[data-provider-probe-inline]'); if (pp) { runInlineProviderProbe(pp.dataset.providerProbeInline, pp); return; }
  const em = e.target.closest('[data-energy-mode]');
  if (em) {
    em.disabled = true;
    api('/v1/cores/inspect/energy', 'POST', { action: 'set_mode', mode: em.dataset.energyMode })
      .then(r => { const msg = $('#energy-mode-msg'); if (msg) msg.innerHTML = `<div class="viz-ok-box">✓ 能源模式已切换为 ${esc(em.dataset.energyMode)}</div>${prettyTree(unwrapActionResult(r), 1)}`; toast(`能源模式已切换：${em.dataset.energyMode}`); setTimeout(() => { if (coreState.selectedId === 'energy') loadCoreInspect(); }, 350); })
      .catch(err => { const msg = $('#energy-mode-msg'); if (msg) msg.innerHTML = inlineErrorHtml('模式切换失败：' + err.message); toast('能源模式切换失败：' + err.message, 'err'); })
      .finally(() => { if (em.isConnected) em.disabled = false; });
    return;
  }
  const th = e.target.closest('[data-chat-thread-id]'); if (th) { coreState.chatThreadId = th.dataset.chatThreadId; loadCoreInspect(); return; }
  const pol = e.target.closest('[data-policy-panic]'); if (pol) { setPanic(pol.dataset.policyPanic === '1'); return; }
});
$('#core-inspect-body')?.addEventListener('change', e => { if (e.target.id === 'wf-task-select') { coreState.workflowTaskId = e.target.value; loadCoreInspect(e.target.value); } });

$('#scenario-catalog-grid')?.addEventListener('click', e => { const c = e.target.closest('[data-scenario-key]'); if (c) selectScenarioByKey(c.dataset.scenarioKey, true); });
$('#btn-scenarios-refresh')?.addEventListener('click', () => loadScenarioAll(true));
$('#btn-scenario-runs-refresh')?.addEventListener('click', () => loadScenarioRuns(false));
$('#scenario-workbench')?.addEventListener('click', async e => {
  if (e.target.closest('#btn-scenario-ensure-run')) { const c = $('#scenario-auto-ensure'); if (c) c.checked = true; runSelectedScenario(); return; }
  if (e.target.closest('#btn-scenario-run')) { runSelectedScenario(); return; }
  const sampleBtn = e.target.closest('#btn-scenario-sample-image');
  if (sampleBtn) {
    sampleBtn.disabled = true;
    try {
      let dataUrl;
      try { const resp = await fetch('/ui/assets/mecha.png'); if (!resp.ok) throw new Error('asset'); dataUrl = await blobToDataUrl(await resp.blob()); }
      catch { dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='; }
      scenarioState.sampleImageDataUrl = dataUrl;
      if ($('#scenario-image-preview')) $('#scenario-image-preview').innerHTML = `<img src="${esc(dataUrl)}" style="max-height:110px;border-radius:10px;border:1px solid var(--border)" alt="示例图预览" /><div class="viz-muted" style="margin-top:4px">已载入本地示例资产（非外部用户图片）。</div>`;
    } finally { sampleBtn.disabled = false; }
    return;
  }
  const refBtn = e.target.closest('[data-sc-load-ref]');
  if (refBtn) {
    const box = refBtn.closest('.viz-soft-box')?.querySelector('[data-sc-ref-body]');
    refBtn.disabled = true;
    if (box) box.innerHTML = '<div class="viz-muted"><span class="viz-spinner"></span>正在从 Data Core 读取归档正文…</div>';
    try {
      const r = await api('/v1/data/object?ref=' + encodeURIComponent(refBtn.dataset.scLoadRef));
      if (box) box.innerHTML = r && typeof r.text === 'string' ? `<div class="ref-text-body">${esc(r.text)}</div>` : `<div class="ref-text-body">${esc(typeof r === 'string' ? r : JSON.stringify(r, null, 2))}</div>`;
    } catch (err) { if (box) box.innerHTML = inlineErrorHtml('归档正文读取失败：' + err.message); }
    finally { refBtn.disabled = false; }
  }
});
$('#scenario-workbench')?.addEventListener('change', async e => {
  if (e.target.id === 'scenario-audio-file') {
    const f = e.target.files?.[0];
    if ($('#scenario-audio-meta')) $('#scenario-audio-meta').textContent = f ? `已选择：${f.name}（${fmtBytes(f.size)}），执行桥接时将先进行本地转写。` : '未选择音频文件。';
  } else if (e.target.id === 'scenario-image-file') {
    const f = e.target.files?.[0];
    if (f) {
      try { scenarioState.sampleImageDataUrl = await blobToDataUrl(f); if ($('#scenario-image-preview')) $('#scenario-image-preview').innerHTML = `<img src="${esc(scenarioState.sampleImageDataUrl)}" style="max-height:110px;border-radius:10px;border:1px solid var(--border)" alt="所选图片预览" /><div class="viz-muted" style="margin-top:4px">${esc(f.name)} · ${esc(fmtBytes(f.size))}</div>`; }
      catch (err) { toast('图片读取失败：' + err.message, 'err'); }
    }
  }
});
$('#scenario-runs-list')?.addEventListener('click', e => {
  const b = e.target.closest('[data-run-replay]'); if (!b) return;
  const idx = Number(b.dataset.runReplay), box = $(`#run-replay-${idx}`);
  if (!box) return;
  if (box.style.display !== 'none') { box.style.display = 'none'; b.textContent = '回放 Trace'; return; }
  const run = scenarioState.runs[idx];
  const steps = parseRunSteps(run || {});
  box.innerHTML = (steps.length ? renderTraceStepsHtml(steps) : '<div class="viz-muted" style="margin-bottom:6px">该记录没有内联 steps / trace_json 步骤明细。</div>') + rawJsonDetails(run, '查看历史运行完整记录');
  box.style.display = ''; b.textContent = '收起 Trace';
});

$('#btn-plugins-refresh')?.addEventListener('click', () => loadPluginCatalog(true));
$('#plugin-search')?.addEventListener('input', e => { pluginState.query = e.target.value || ''; renderPluginGrid(); });
$('#plugin-kind-filter')?.addEventListener('change', e => { pluginState.kind = e.target.value || ''; renderPluginGrid(); });
$('#plugin-catalog-grid')?.addEventListener('click', e => {
  const act = e.target.closest('[data-paction]');
  if (act) { performPluginAction(act.dataset.paction, act.dataset.pid, act); return; }
  const uiBtn = e.target.closest('[data-pui]');
  if (uiBtn) {
    const id = uiBtn.dataset.pid, ui = pluginUiOf(id);
    if (uiBtn.dataset.pui === 'config') { ui.configOpen = !ui.configOpen; ui.testOpen = false; }
    else { ui.testOpen = !ui.testOpen; ui.configOpen = false; }
    renderPluginGrid();
    return;
  }
  const saveBtn = e.target.closest('[data-pcfg-save]'); if (saveBtn) { savePluginConfigForm(saveBtn.dataset.pcfgSave, saveBtn); return; }
  const reloadBtn = e.target.closest('[data-pcfg-reload]'); if (reloadBtn) { loadPluginConfigValues(reloadBtn.dataset.pcfgReload); return; }
  const testBtn = e.target.closest('[data-ptest-run]'); if (testBtn) { runPluginCapabilityTest(testBtn.dataset.ptestRun, testBtn); return; }
  const exBtn = e.target.closest('[data-ptest-example]');
  if (exBtn) {
    const id = exBtn.dataset.ptestExample, card = findPluginCardEl(id);
    const cap = card?.querySelector('[data-ptest-cap]')?.value || '', ta = card?.querySelector('[data-ptest-input]');
    if (ta) { ta.value = defaultPluginTestInput(cap); ta.dataset.userEdited = '1'; pluginUiOf(id).testInput = ta.value; }
  }
});
$('#plugin-catalog-grid')?.addEventListener('input', e => {
  if (e.target.matches('[data-pcfg-key]')) e.target.dataset.userEdited = '1';
  if (e.target.matches('[data-ptest-input]')) { e.target.dataset.userEdited = '1'; pluginUiOf(e.target.dataset.ptestInput).testInput = e.target.value; }
});
$('#plugin-catalog-grid')?.addEventListener('change', e => {
  if (e.target.matches('[data-pcfg-key]')) {
    e.target.dataset.userEdited = '1';
    if (e.target.type === 'checkbox') { const t = e.target.parentElement?.querySelector('.kv-text'); if (t) t.textContent = e.target.checked ? '已开启' : '已关闭'; }
  }
  if (e.target.matches('[data-ptest-cap]')) {
    const id = e.target.dataset.ptestCap, ui = pluginUiOf(id), card = findPluginCardEl(id), ta = card?.querySelector('[data-ptest-input]');
    ui.testCap = e.target.value;
    if (ta && !ta.dataset.userEdited) { ta.value = defaultPluginTestInput(ui.testCap); ui.testInput = ta.value; }
  }
});
// ---------- SSE Live Events ----------
if (!IS_SHOT) {
  const es = new EventSource('/v1/display/events');
  es.addEventListener('ui', ev => {
    try {
      const e = JSON.parse(ev.data);
      const d = e.data ?? e.payload ?? e;
      if (e.type === 'mesh.changed' && currentTab === 'mesh') loadTopology(false);
      else if (e.type === 'pet.skin') {
        $('#ui-skin').value = d.skin;
        $('#settings-skin-preview').src = d.skin === 'mochi' ? '/ui/assets/mocha.png' : '/ui/assets/mecha.png';
      } else if (e.type === 'notification.popup' || e.type === 'pet.bubble') {
        refreshApprovalBadge();
      }
    } catch { /* ignore */ }
  });
  setInterval(() => {
    loadOverview();
    refreshApprovalBadge();
    if (currentTab === 'mesh') loadTopology(false);
  }, 6000);
}

switchTab(location.pathname === '/settings' ? 'settings' : (location.hash ? (location.hash.replace(/^#\/?/, '') || 'overview') : 'overview'));
