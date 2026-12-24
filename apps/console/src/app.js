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
    const err = new Error(data?.error?.message || data?.message || `请求失败 (${r.status})`);
    err.status = r.status;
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
if ($('#brand-wordmark')) $('#brand-wordmark').innerHTML = pigWordmarkSVG('pig-wordmark');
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
const tabs = ['overview', 'mesh', 'chat', 'approvals', 'memory', 'routine', 'settings'];
let currentTab = 'overview';
function switchTab(tab) {
  if (!tabs.includes(tab)) tab = 'overview';
  currentTab = tab;
  $$('.nav-item').forEach(el => el.classList.toggle('active', el.dataset.tab === tab));
  $$('.page').forEach(p => p.classList.toggle('active', p.id === `page-${tab}`));
  const titles = { overview: '总控制台', mesh: '组网拓扑', chat: '对话与任务', approvals: '审批中心', memory: '记忆库', routine: '自动化日程', settings: '系统设置' };
  document.title = `PIG · ${titles[tab]}`;
  loadTabData(tab);
}
$$('.nav-item').forEach(el => el.onclick = () => switchTab(el.dataset.tab));
$$('[data-goto]').forEach(el => el.onclick = () => switchTab(el.dataset.goto));

function loadTabData(tab) {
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
    const cards = [
      { label: '网络连接状态', val: mode, hint: `节点 ${String(o.nodeId).slice(0, 12)}` },
      { label: '外部模型服务', val: o.providersCount ? `${o.providersCount} 个已接入` : '未配置', hint: '所有对话走外部模型，不内置本地大模型', pill: o.providersCount ? 'ok' : 'warn' },
      { label: '待我审批', val: `${o.pendingApprovalsCount} 项`, hint: '高影响操作在等你点头', pill: o.pendingApprovalsCount ? 'warn' : 'ok', goto: 'approvals' },
      { label: '长期记忆', val: `${o.memoryCount ?? 0} 条`, hint: '区分亲口事实与推测假设' },
      { label: '可用能力', val: `${o.capabilitiesCount} 项`, hint: '本地工具与远端网格节点能力' },
      { label: '垂类模型', val: `${o.modelsInstalledCount} 款就绪`, hint: '语音转写与语义向量，手动下载' },
      { label: '定时规则', val: `${o.routineCount} 条`, hint: '夜间静默不打扰' },
      { label: '急停保护', val: o.panicActive ? '已开启急停' : '正常运行', hint: o.panicActive ? '外部操作已冻结' : '无冻结状态', pill: o.panicActive ? 'err' : 'ok' },
    ];
    $('#stat-cards').innerHTML = cards.map(c => `<div class="card stat-card" ${c.goto ? `data-open-tab="${c.goto}" style="cursor:pointer"` : ''}>
      <div class="stat-label">${esc(c.label)}</div><div class="stat-value">${esc(c.val)}</div><div class="stat-hint">${esc(c.hint)}</div></div>`).join('');
    $$('[data-open-tab]').forEach(el => el.onclick = () => switchTab(el.dataset.openTab));

    const stText = pct !== undefined && pct !== null ? `${pct}%` : '外接供电';
    $('#energy-pill').textContent = energy.powerSource === 'battery' ? '电池供电' : '外接电源';
    $('#energy-pill').className = 'pill ' + (energy.powerSource === 'battery' && Number(pct) < 20 ? 'warn' : 'ok');
    $('#energy-detail').innerHTML = `电量 <b>${esc(stText)}</b> · ${energy.powerSource === 'battery' ? '电池' : '外接电源'} · ${esc(energy.chargingState === 'full' ? '已充满' : energy.chargingState === 'charging' ? '充电中' : '放电中')}<br/>热状态：正常 · 状态良好`;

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
  try { await api('/v1/policy/panic', 'POST', { active }); toast(active ? '急停保护已开启' : '急停保护已解除'); loadOverview(); loadSettings(); }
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
  const span = document.createElement('span'); span.textContent = text;
  el.appendChild(span);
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
    const r = await api('/v1/ui/chat', 'POST', { message: text, mode: $('#chat-mode').value });
    if (r.status === 'paused_input_required') { addChatMsg('bot', '这一步需要你的授权才能继续。', '<span class="pill warn">待审批</span>'); switchTab('approvals'); return; }
    const meta = r.mode === 'llm' ? `<span class="pill brand">外部模型回答</span>` : r.mode === 'local_intent' ? '<span class="pill ok">本地直接执行</span>' : '<span class="pill warn">离线诚实说明</span>';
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
    $('#settings-skin-preview').src = skin === 'mochi' ? '/ui/assets/mochi1.png' : '/ui/assets/mecha_front.png';
  } catch { /* ignore */ }
}
$('#ui-skin').onchange = () => { $('#settings-skin-preview').src = $('#ui-skin').value === 'mochi' ? '/ui/assets/mochi1.png' : '/ui/assets/mecha_front.png'; };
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
        $('#settings-skin-preview').src = d.skin === 'mochi' ? '/ui/assets/mochi1.png' : '/ui/assets/mecha_front.png';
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

switchTab(location.pathname === '/settings' ? 'settings' : (location.hash ? location.hash.slice(2) : 'overview'));
