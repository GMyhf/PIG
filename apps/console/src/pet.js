import { pigWordmarkSVG } from '/ui/wordmark.js';

const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));
const IS_SHOT = new URLSearchParams(location.search).has('shot');

const LABELS = {
  succeeded: '已完成', failed: '未成功', rejected: '已拒绝', paused_input_required: '等待审批', running: '进行中',
  approve_once: '批准一次', approve_task: '本次任务允许', approve_persistent: '长期允许', deny: '拒绝',
  inbox_only: '静默记录', delivered_popup: '已弹窗提醒', deferred: '暂缓推送', popup: '弹窗提醒',
};
function L(v, fb = '') { return LABELS[v] || (typeof v === 'string' && v.length < 14 ? v : fb); }
function humanCap(c) {
  const m = { 'ui.demo.highRiskWrite': '跨设备写入演示', 'compute.code.exec': '本地代码执行', 'emulator.cloudSync': '设备数据同步' };
  return m[c] || '权限受控操作';
}
function fmtTime(ts) {
  try { const d = new Date(ts); if (isNaN(d.getTime())) return ''; return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; }
  catch { return ''; }
}
function esc(s) { return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }

async function api(path, method = 'GET', body) {
  const opts = { method, headers: {} };
  if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
  const r = await fetch(path, opts);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data?.error?.message || `请求失败 (${r.status})`);
  return data;
}

let skin = 'mecha';
let mode = new URLSearchParams(location.search).get('mode') || 'panel'; // default: full floating window main interaction
let currentView = 'chat';
let petThreadId = null;
try { petThreadId = localStorage.getItem('pig_pet_thread_id') || null; } catch (_) {}
function renderMd(text) {
  if (globalThis.PigMarkdown) return globalThis.PigMarkdown.render(text);
  return esc(text);
}
function plainSummary(text, max = 120) {
  return String(text || '').replace(/```[\s\S]*?```/g, '[代码块]').replace(/[*_`#>]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
}
let historyCache = [];
let approvalHistCache = [];
let lastApprSig = '';

function applySkin() {
  const s = $('#pet-sprite');
  if (skin === 'mochi') { s.src = '/ui/assets/mocha.png'; $('#pig-wrap').classList.add('mochi'); $('#pb-tag').textContent = '白团子小猪'; $('#perch-img').src = '/ui/assets/mocha.png'; }
  else { s.src = '/ui/assets/mecha.png'; $('#pig-wrap').classList.remove('mochi'); $('#pb-tag').textContent = '机械小猪'; $('#perch-img').src = '/ui/assets/mecha.png'; }
}

function setMode(m) {
  mode = m;
  document.body.className = 'mode-' + m;
}

function bounce() {
  const w = $('#pig-wrap');
  if (!w || mode !== 'ball') return;
  w.classList.remove('bounce'); void w.offsetWidth; w.classList.add('bounce');
}

function showBallBubble(text, tag, ms = 7000) {
  const b = $('#pet-bubble');
  b.classList.remove('hidden');
  $('#pb-text').textContent = text;
  if (tag) $('#pb-tag').textContent = tag;
  clearTimeout(showBallBubble._t);
  showBallBubble._t = setTimeout(() => b.classList.add('hidden'), ms);
}

// ---------- History & Rendering ----------
function renderHistory() {
  const box = $('#chat-scroll');
  box.innerHTML = '';
  if (!historyCache.length) {
    box.innerHTML = `<div class="empty-tip">我是你的猪伙伴！<br/>在这里直接聊天、查消息或处理审批。<br/>对我说“记住：……”我就会帮你长期记住。</div>`;
  }
  for (const item of historyCache) {
    const div = document.createElement('div');
    const cls = item.role === 'user' ? 'user' : item.role === 'pet' ? 'pet' : item.role === 'notice' ? 'system' : 'approval';
    div.className = 'bubble ' + cls;
    const meta = item.role === 'user' ? '你' : item.role === 'pet' ? (item.tag || '猪伙伴') : item.role === 'notice' ? '网格消息' : '审批记录';
    div.innerHTML = `<div class="bubble-meta">${esc(meta)} · ${fmtTime(item.ts)}</div><div class="bubble-md md-body"></div>`;
    div.querySelector('.bubble-md').innerHTML = renderMd(item.text || '');
    box.appendChild(div);
  }
  box.scrollTop = box.scrollHeight;
}

async function loadHistory() {
  try {
    const r = await api('/v1/pet/history');
    const pendingLocal = historyCache.filter(x => x.pendingLocal);
    historyCache = (r.items || []).filter(x => x.role !== 'notice');
    for (const p of pendingLocal) historyCache.push(p);
    approvalHistCache = r.approvalHistory || [];
    renderHistory();
    renderApprovalsView(lastApprovalsCache);
    renderNoticeView();
  } catch { /* offline */ }
}

async function pushHistory(item) {
  historyCache.push(item);
  renderHistory();
  try { await api('/v1/pet/history', 'POST', { item }); } catch { /* best effort */ }
}

let lastApprovalsCache = [];
let lastInbox = [];
function renderNoticeView() {
  const box = $('#notice-list');
  // Merge inbox items with persisted notice items in history
  const items = [];
  for (const n of lastInbox) {
    items.push({ title: n.title || '网格通知', text: n.body || n.text || n.title || '收到一条提醒', ts: n.createdAt || n.created_at || '', channel: n.status || n.channel || '' });
  }
  for (const h of historyCache.filter(x => x.role === 'notice')) {
    if (!items.some(i => i.text === h.text)) items.push({ title: h.tag || '网格消息', text: h.text, ts: h.ts, channel: '' });
  }
  items.sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
  if (!items.length) { box.innerHTML = '<div class="empty-tip">暂时没有收到消息提醒。日程或系统有新动态时会出现在这里。</div>'; return; }
  box.innerHTML = items.slice(0, 50).map(m => `<div class="hist-item"><span class="pill">${esc(L(m.channel, '通知'))}</span> <strong style="margin-left:6px">${esc(m.title)}</strong><div style="margin-top:5px">${esc(m.text)}</div><div style="font-size:11px;color:var(--text2);margin-top:3px">${fmtTime(m.ts)}</div></div>`).join('');
}

async function loadInbox() {
  try {
    const r = await api('/v1/display/inbox');
    lastInbox = Array.isArray(r.inbox) ? r.inbox : [];
    renderNoticeView();
  } catch { /* ignore */ }
}

function renderApprovalsView(items) {
  const box = $('#approval-list');
  box.innerHTML = '';
  if (items.length) {
    items.forEach(a => box.appendChild(makeApprovalCard(a)));
  }
  // Approval history section
  const hWrap = document.createElement('div');
  hWrap.innerHTML = `<div style="font-size:12.5px;font-weight:800;margin:12px 0 8px;color:var(--text2)">审批历史记录</div>`;
  if (!approvalHistCache.length) {
    hWrap.innerHTML += '<div class="kv-text" style="font-size:12px;color:var(--text2)">还没有处理过审批事项</div>';
  } else {
    for (const h of approvalHistCache.slice(-20).reverse()) {
      const div = document.createElement('div');
      div.className = 'hist-item';
      div.innerHTML = `<span class="pill ${h.decision === 'deny' ? 'err' : 'ok'}">${esc(L(h.decision, h.decision === 'deny' ? '已拒绝' : '已批准'))}</span> <span class="pill ${h.status === 'succeeded' ? 'ok' : ''}">${esc(L(h.status, '已处理'))}</span><div style="margin-top:5px"></div><div style="font-size:11px;color:var(--text2);margin-top:3px">${esc(h.goal || '').slice(0, 40)} · ${fmtTime(h.ts)}</div>`;
      div.querySelector('div').textContent = h.decision === 'deny' ? '你已拒绝这次操作' : '你已授权执行';
      hWrap.appendChild(div);
    }
  }
  box.appendChild(hWrap);
}

function makeApprovalCard(a) {
  const div = document.createElement('div');
  div.className = 'appr-card';
  div.dataset.taskId = a.taskId;
  div.innerHTML = `
    <div class="appr-title">🛡️ ${esc(a.goal || '需要你批准的操作')}</div>
    <div class="appr-cap">${esc(humanCap(a.capabilityId))}</div>
    <pre>${esc(JSON.stringify(a.params, null, 2))}</pre>
    <div class="appr-btns">
      <button class="pbtn primary" data-pa="approve_once">批准一次</button>
      <button class="pbtn" data-pa="approve_task">本次允许</button>
      <button class="pbtn" data-pa="approve_persistent">长期允许</button>
      <button class="pbtn deny" data-pa="deny">拒绝</button>
    </div>`;
  div.querySelectorAll('[data-pa]').forEach(btn => btn.onclick = async () => {
    div.querySelectorAll('button').forEach(b => b.disabled = true);
    const decision = btn.dataset.pa;
    try {
      const r = await api('/v1/approvals/resolve', 'POST', { taskId: a.taskId, decision });
      const text = decision === 'deny' ? `你拒绝了「${(a.goal || '').slice(0, 24)}」。` : `你已批准执行，结果：${L(r.status, '已处理')}。`;
      showBallBubble(text, '审批结果');
      // Reload history from backend (server already appended approval message to chat history)
      setTimeout(() => { loadHistory(); loadInbox(); refreshApprovals(false); }, 250);
    } catch (e) {
      showBallBubble('处理失败：' + e.message, '提示');
      div.querySelectorAll('button').forEach(b => b.disabled = false);
      refreshApprovals(false);
    }
  });
  return div;
}

async function refreshApprovals(animate = true) {
  try {
    const r = await api('/v1/approvals');
    const items = r.items || [];
    lastApprovalsCache = items;
    const n = items.length;
    $('#appr-dot').textContent = String(n);
    $('#appr-dot').classList.toggle('hidden', n === 0);
    $('#ball-badge').textContent = String(n);
    $('#ball-badge').classList.toggle('hidden', n === 0);
    // Update approval view (avoid re-rendering if signature unchanged so user isn't clicking moving buttons)
    const sig = items.map(x => x.taskId).join(',') + '|' + approvalHistCache.length;
    if (sig !== lastApprSig) { lastApprSig = sig; renderApprovalsView(items); }
    if (n > 0 && animate) bounce();
  } catch { $('#pet-dot').classList.add('offline'); }
}

// Tabs
function switchView(v) {
  currentView = v;
  $$('.wt').forEach(b => b.classList.toggle('active', b.dataset.wt === v));
  $$('.wv').forEach(s => s.classList.toggle('active', s.id === `wv-${v}`));
  if (v === 'messages') { $('#msg-dot').classList.add('hidden'); loadInbox(); }
  if (v === 'approvals') refreshApprovals(false);
}
$$('.wt').forEach(b => b.onclick = () => switchView(b.dataset.wt));

// Ball interactions
function openPetChatFromPig() {
  if (lastApprovalsCache.length) { setMode('panel'); switchView('approvals'); return; }
  setMode('panel'); switchView('chat');
  setTimeout(() => {
    const inp = $('#pet-input');
    if (inp) { try { inp.focus({ preventScroll: true }); } catch (_) { try { inp.focus(); } catch (__) {} } }
  }, 60);
}
$('#pig-wrap').onclick = (e) => { if (e) e.preventDefault(); openPetChatFromPig(); };
$('#pig-wrap').ondblclick = (e) => { e.preventDefault(); openPetChatFromPig(); };
$('#pet-bubble').onclick = () => { setMode('panel'); switchView('chat'); };
$('#btn-to-ball').onclick = () => setMode('ball');
api('/v1/pet/state').then(s => { if (s && (s.skin === 'mochi' || s.skin === 'mecha') && s.skin !== skin) { skin = s.skin; applySkin(); } }).catch(() => {});
$('#btn-skin').onclick = async () => {
  skin = skin === 'mecha' ? 'mochi' : 'mecha';
  applySkin();
  try { await api('/v1/pet/skin', 'POST', { skin }); } catch { /* ignore */ }
  const txt = skin === 'mecha' ? '我换回机械猪球皮肤啦！' : '白团子小猪来陪你～';
  showBallBubble(txt, '换肤');
  pushHistory({ role: 'pet', text: txt, tag: '换肤' });
};

// Send chat
async function sendMessage(text) {
  const msg = (text ?? $('#pet-input').value).trim();
  if (!msg) return;
  $('#pet-input').value = '';
  await pushHistory({ role: 'user', text: msg });
  const thinking = { role: 'pet', text: '正在思考或调度外部智能体…（复杂任务可能需要几十秒）', tag: '处理中', pendingLocal: true, ts: new Date().toISOString() };
  historyCache.push(thinking); renderHistory();
  try {
    const r = await api('/v1/pet/chat', 'POST', { message: msg, ...(petThreadId ? { threadId: petThreadId } : {}) });
    if (r.threadId) { petThreadId = String(r.threadId); try { localStorage.setItem('pig_pet_thread_id', petThreadId); } catch (_) {} }
    historyCache = historyCache.filter(x => x !== thinking);
    const tag = r.mode === 'external_agent'
      ? (r.status === 'require_approval' ? '待审批授权' : r.executed ? (r.agentLabel || '外部智能体') : '外部智能体 · 未完成')
      : r.offline ? '离线诚实应答' : r.mode === 'llm' ? '外部模型' : '猪伙伴';
    await pushHistory({ role: 'pet', text: r.answer || '', tag });
    showBallBubble(plainSummary(r.answer), tag);
  } catch (e) {
    historyCache = historyCache.filter(x => x !== thinking);
    await pushHistory({ role: 'pet', text: '暂时连不上本地核心服务，请确认 `pig start` 正在运行。', tag: '连接提示' });
  }
}
$('#pet-send').onclick = () => sendMessage();
$('#pet-input').addEventListener('keydown', e => { if (e.key === 'Enter') sendMessage(); });
$$('[data-qs]').forEach(b => b.onclick = () => {
  const k = b.dataset.qs;
  sendMessage(k === 'status' ? '系统状态怎么样' : '现在电量多少');
});
$('#btn-replay-anim-note').onclick = async () => {
  try {
    await api('/v1/display/notify', 'POST', { title: '猪球测试提醒', body: '这是一条测试通知，会同时进入消息历史。' });
    showBallBubble('测试通知已发送！切到「消息」标签可以查看历史。', '测试完成');
  } catch (e) { toastNote('发送失败：' + e.message); }
};
function toastNote(t) { pushHistory({ role: 'notice', text: t, tag: '系统' }); }
$('#btn-msg-refresh').onclick = loadInbox;

// Live Display SSE events -> bubble & persist notice into history
if (!IS_SHOT) {
  const es = new EventSource('/v1/display/events');
  let lastNoticeSig = '';
  es.addEventListener('ui', ev => {
    try {
      const e = JSON.parse(ev.data);
      const d = e.data ?? e.payload ?? e;
      if (e.type === 'pet.skin' && d.skin) { skin = d.skin; applySkin(); }
      else if (e.type === 'pet.bubble' && d.text) {
        showBallBubble(String(d.text), '猪球 · 实时提醒');
        if (currentView !== 'chat') { $('#msg-dot').classList.remove('hidden'); }
      } else if (e.type === 'notification.popup' || e.type === 'notification.inbox') {
        const sig = `${e.type}:${d.title || d.notificationId || ''}:${d.body || ''}`;
        if (sig !== lastNoticeSig) {
          lastNoticeSig = sig;
          const text = `${d.title || '新提醒'}：${d.body || d.text || '收到一条系统消息'}`;
          pushHistory({ role: 'notice', text, tag: '网格通知' }).then(() => { loadHistory(); });
          $('#msg-dot').textContent = String(Number($('#msg-dot').textContent || 0) + 1);
          $('#msg-dot').classList.remove('hidden');
        }
      }
      refreshApprovals(false);
    } catch { /* ignore */ }
  });
}

// Init
(async function initPet() {
  applySkin();
  if (new URLSearchParams(location.search).get('ball') === '1') mode = 'ball';
  setMode(mode);
  await Promise.all([loadSkinSafe(), loadHistory(), refreshApprovals(false), loadInbox()]);
  if (!IS_SHOT) {
    setInterval(() => refreshApprovals(false), 6000);
    setInterval(() => loadHistory(), 15000);
  }
})();

async function loadSkinSafe() {
  try { const s = await api('/v1/pet/state'); skin = s.skin || 'mecha'; applySkin(); } catch { /* ignore */ }
}
