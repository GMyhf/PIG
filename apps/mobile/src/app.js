/* PIG Mobile / Tablet PWA — zero-dependency browser script (plain script, no ES imports). */
(function () {
  'use strict';

  var LS = {
    token: 'pig_device_token',
    baseUrl: 'pig_mobile_base_url',
    deviceId: 'pig_mobile_device_id',
    scopes: 'pig_mobile_scopes',
    threadId: 'pig_mobile_thread_id',
    personaId: 'pig_mobile_persona_id',
    voiceMode: 'pig_mobile_voice_mode',
    theme: 'pig_mobile_theme',
    cache: 'pig_mobile_offline_cache_v1',
  };

  var DEFAULT_SCOPES = [
    'chat', 'voice', 'memory:read', 'memory:write', 'approvals:read', 'approvals:decide',
    'scenarios:run', 'plugins:read', 'plugins:manage', 'cores:read', 'media:camera', 'media:mic',
  ];

  var SCOPE_LABELS = {
    chat: '对话聊天',
    voice: '语音对话与播报',
    'memory:read': '记忆读取',
    'memory:write': '记忆写入',
    'approvals:read': '审批查看',
    'approvals:decide': '审批处理',
    'scenarios:run': '场景运行与桥接',
    'plugins:read': '官方插件查看',
    'plugins:manage': '官方插件管理',
    'cores:read': 'Core 状态查看',
    'media:camera': '相机拍摄辅助',
    'media:mic': '麦克风语音输入',
    admin: '全部权限（管理员）',
  };

  var DEFAULT_PERSONAS = [
    { personaId: 'companion', name: '温柔伙伴', description: '温暖耐心的小P' },
    { personaId: 'concise', name: '极简', description: '直接给结论与要点' },
    { personaId: 'rigorous', name: '严谨', description: '严谨研究与逻辑论证' },
  ];

  var ICONS = {
    chat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
    scenarios: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>',
    approvals: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>',
    ecosystem: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg>',
    device: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="2" width="14" height="20" rx="2.5"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg>',
  };

  var NAV_ITEMS = [
    { id: 'chat', label: '对话', icon: ICONS.chat },
    { id: 'scenarios', label: '场景', icon: ICONS.scenarios },
    { id: 'approvals', label: '审批', icon: ICONS.approvals },
    { id: 'ecosystem', label: '生态', icon: ICONS.ecosystem },
    { id: 'device', label: '设备', icon: ICONS.device },
  ];

  function defaultDeviceName() {
    var ua = (navigator.userAgent || '').toLowerCase();
    var isTablet = /tablet|pad|harmonyos.*pad/.test(ua) || (navigator.maxTouchPoints > 1 && Math.min(screen.width, screen.height) >= 600);
    return isTablet ? '华为平板' : '华为手机';
  }

  function platformLabel() {
    var ua = navigator.userAgent || '';
    if (/HarmonyOS|OpenHarmony/i.test(ua)) return 'HarmonyOS';
    if (/Android/i.test(ua)) return 'Android';
    if (/iPhone|iPad/i.test(ua)) return 'iOS';
    return 'Web';
  }

  function loadOfflineCache() {
    try { return JSON.parse(localStorage.getItem(LS.cache) || '{}') || {}; } catch (_) { return {}; }
  }

  function persistOfflineCache() {
    try {
      localStorage.setItem(LS.cache, JSON.stringify({
        scenarios: state.scenarios,
        plugins: state.plugins,
        threads: state.threads,
        savedAt: new Date().toISOString(),
      }));
    } catch (_) { /* storage full or disabled */ }
  }

  function loadSavedScopes() {
    try {
      var raw = JSON.parse(localStorage.getItem(LS.scopes) || 'null');
      if (Array.isArray(raw)) return raw;
    } catch (_) { /* ignore */ }
    return localStorage.getItem(LS.token) ? DEFAULT_SCOPES.slice() : [];
  }

  var cache0 = loadOfflineCache();
  var state = {
    tab: 'chat',
    baseUrl: localStorage.getItem(LS.baseUrl) || '',
    token: localStorage.getItem(LS.token) || '',
    deviceId: localStorage.getItem(LS.deviceId) || '',
    scopes: loadSavedScopes(),
    online: true,
    offlineMode: false,
    connecting: false,
    nodeName: '本机 PIG 节点',
    theme: localStorage.getItem(LS.theme) || 'light',
    cache: cache0,

    personas: DEFAULT_PERSONAS.slice(),
    personaId: localStorage.getItem(LS.personaId) || 'companion',
    threads: Array.isArray(cache0.threads) ? cache0.threads : [],
    threadId: localStorage.getItem(LS.threadId) || '',
    threadTitle: '新会话',
    uiSkin: 'mecha',
    messages: [],
    attachments: [],
    chatSending: false,
    threadDrawerOpen: false,
    voiceMode: localStorage.getItem(LS.voiceMode) || 'call',
    recording: false,
    recordSeconds: 0,
    transcribing: false,

    scenarios: Array.isArray(cache0.scenarios) ? cache0.scenarios : [],
    selectedScenarioId: null,
    bridgePlan: null,
    bridgePlanLoading: false,
    bridgeRunning: false,
    bridgeResult: null,
    runs: [],
    scenarioTextInput: '',
    scenarioJsonDrafts: {},

    approvals: [],
    approvalsLoaded: false,
    busyApprovals: {},
    inbox: [],

    ecoSub: 'plugins',
    plugins: Array.isArray(cache0.plugins) ? cache0.plugins : [],
    cores: [],
    pluginsLoading: false,
    coresLoading: false,
    pluginBusy: {},
    openPluginConfig: {},
    pluginTestResults: {},
    pluginTestBusy: {},

    pairFormOpen: false,
    pairBaseDraft: null,
    deviceScopesFromServer: [],
    permStatus: { microphone: 'unknown', camera: 'unknown' },
    permRequesting: '',
    healthStatus: '',
    healthChecking: false,
    energy: null,
    energyLoading: false,
    energyError: '',
    tailscale: null,
    tailscaleLoading: false,
    tailscaleError: '',
  };

  var recorder = null;
  var recordTimer = null;
  var activeAudio = null;

  // ---------------- Utilities ----------------
  function el(id) { return document.getElementById(id); }
  function esc(v) {
    return String(v === undefined || v === null ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function shortText(v, n) {
    var s = String(v === undefined || v === null ? '' : v);
    return s.length > n ? s.slice(0, n) + '…' : s;
  }
  function fmtTime(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }
  function toast(msg, isErr) {
    var root = el('toast-root');
    if (!root) return;
    var node = document.createElement('div');
    node.className = 'toast' + (isErr ? ' error' : '');
    node.textContent = String(msg);
    root.appendChild(node);
    setTimeout(function () {
      if (node.parentNode) node.parentNode.removeChild(node);
    }, isErr ? 5200 : 3200);
  }
  function effectiveBase() {
    return (state.baseUrl || location.origin).replace(/\/+$/, '');
  }
  function isLoopbackHost() {
    var h = location.hostname;
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
  }

  function saveSessionInfo(token, deviceId, scopes, baseUrl) {
    state.token = token || '';
    state.deviceId = deviceId || '';
    state.scopes = Array.isArray(scopes) ? scopes : [];
    if (typeof baseUrl === 'string') {
      state.baseUrl = baseUrl.replace(/\/+$/, '');
      localStorage.setItem(LS.baseUrl, state.baseUrl);
    }
    if (token) localStorage.setItem(LS.token, token); else localStorage.removeItem(LS.token);
    if (deviceId) localStorage.setItem(LS.deviceId, deviceId); else localStorage.removeItem(LS.deviceId);
    try { localStorage.setItem(LS.scopes, JSON.stringify(state.scopes)); } catch (_) { /* ignore */ }
  }

  // ---------------- API client ----------------
  function showPairModal(reason) {
    var modal = el('pair-modal');
    if (!modal) return;
    el('pair-base-url').value = state.baseUrl || location.origin;
    if (!el('pair-device-name').value) el('pair-device-name').value = defaultDeviceName();
    if (reason) {
      el('pair-modal-desc').textContent = reason;
    } else {
      el('pair-modal-desc').textContent = '在电脑端控制面板打开「移动配对」获取 6 位 SAS 配对码，手机输入即可安全连接。';
    }
    el('pair-error').classList.add('hidden');
    modal.classList.remove('hidden');
    setTimeout(function () { el('pair-sas-code').focus(); }, 80);
  }

  function closePairModal() {
    el('pair-modal').classList.add('hidden');
    el('pair-error').classList.add('hidden');
  }

  async function api(path, opts) {
    opts = opts || {};
    var method = opts.method || (opts.body !== undefined ? 'POST' : 'GET');
    var headers = { Accept: 'application/json' };
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    if (state.token) headers['Authorization'] = 'Bearer ' + state.token;

    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, opts.timeoutMs || 60000);
    var res;
    try {
      res = await fetch(effectiveBase() + path, {
        method: method,
        headers: headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: ctrl.signal,
        credentials: 'same-origin',
      });
    } catch (netErr) {
      clearTimeout(timer);
      state.online = false;
      state.offlineMode = true;
      updateStatusChrome();
      var errNet = new Error(netErr && netErr.name === 'AbortError' ? '请求超时，PIG 节点响应缓慢' : '无法连接 PIG 电脑节点（网络不可达或离线）');
      errNet.isNetworkError = true;
      throw errNet;
    }
    clearTimeout(timer);

    var data = null;
    try { data = await res.json(); } catch (_) { data = null; }

    var errCode = data && (data.code || (data.error && data.error.code) || (typeof data.error === 'string' ? data.error : ''));
    if (res.status === 401 || errCode === 'PIG_UNAUTHENTICATED') {
      state.online = true;
      updateStatusChrome();
      if (!opts.silentAuth) {
        showPairModal('设备令牌缺失或已失效。请输入电脑端显示的 6 位 SAS 配对码完成认证；本机直连则可直接关闭此窗口。');
      }
      var errAuth = new Error((data && (data.message || (data.error && data.error.message))) || '需要配对认证');
      errAuth.code = 'PIG_UNAUTHENTICATED';
      throw errAuth;
    }

    state.online = true;
    state.offlineMode = false;
    updateStatusChrome();

    if (!res.ok) {
      var msg = (data && (data.message || (data.error && data.error.message) || (typeof data.error === 'string' ? data.error : ''))) || ('HTTP ' + res.status);
      var err = new Error(String(msg));
      err.code = errCode || (data && data.code);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  async function confirmPairingRequest(form) {
    var base = String(form.baseUrl || '').trim().replace(/\/+$/, '') || location.origin;
    var payload = {
      sasCode: String(form.sasCode || '').trim(),
      deviceName: String(form.deviceName || defaultDeviceName()).trim(),
      platform: platformLabel(),
    };
    if (form.pairingId && String(form.pairingId).trim()) payload.pairingId = String(form.pairingId).trim();

    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, 20000);
    var res;
    try {
      res = await fetch(base + '/v1/mobile/pair/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(payload),
        signal: ctrl.signal,
        credentials: 'same-origin',
      });
    } catch (e) {
      clearTimeout(timer);
      throw new Error('无法连接节点地址 ' + base + '，请检查电脑与手机是否在同一局域网');
    }
    clearTimeout(timer);
    var data = await res.json().catch(function () { return null; });
    if (!res.ok || !data || data.ok === false || !data.deviceToken) {
      var msg = (data && (data.message || (data.error && data.error.message))) || ('配对失败（HTTP ' + res.status + '），请确认配对码未过期');
      throw new Error(String(msg));
    }
    saveSessionInfo(data.deviceToken, data.deviceId || '', data.scopes || DEFAULT_SCOPES, base);
    state.healthStatus = '配对成功，已连接';
    return data;
  }

  function updateStatusChrome() {
    var cls = state.online ? (state.offlineMode ? 'offline' : 'online') : 'offline';
    ['top-status-dot', 'side-status-dot'].forEach(function (id) {
      var dot = el(id);
      if (dot) dot.className = 'status-dot ' + (state.connecting ? 'connecting' : cls);
    });
    var label = state.nodeName || 'PIG 节点';
    if (state.connecting) label = '连接中…';
    var topName = el('top-node-name');
    var sideName = el('side-node-name');
    if (topName) topName.textContent = label;
    if (sideName) sideName.textContent = label;
    var badge = el('top-offline-badge');
    if (badge) badge.classList.toggle('hidden', !state.offlineMode && state.online);
    var banner = el('offline-banner');
    if (banner) banner.classList.toggle('hidden', !state.offlineMode);
  }

  function pendingApprovalCount() { return state.approvals.length; }

  function updateNavBadges() {
    document.querySelectorAll('[data-badge-count]').forEach(function (n) {
      var c = pendingApprovalCount();
      n.textContent = c > 99 ? '99+' : String(c);
      n.classList.toggle('hidden', c <= 0);
    });
  }

  function renderNav() {
    var htmlSide = '';
    var htmlBottom = '';
    NAV_ITEMS.forEach(function (item) {
      var active = state.tab === item.id ? ' active' : '';
      var badge = item.id === 'approvals'
        ? '<span class="count-pill' + (pendingApprovalCount() ? '' : ' hidden') + '" data-badge-count="1">' + pendingApprovalCount() + '</span>'
        : '';
      htmlSide += '<button type="button" class="side-nav-btn' + active + '" data-nav-tab="' + item.id + '">' + item.icon + '<span>' + item.label + '</span>' + badge + '</button>';
      htmlBottom += '<button type="button" class="bottom-nav-btn' + active + '" data-nav-tab="' + item.id + '">' + item.icon + '<span>' + item.label + '</span>' + badge + '</button>';
    });
    el('side-nav').innerHTML = htmlSide;
    el('bottom-nav').innerHTML = htmlBottom;
  }

  function switchTab(tabId) {
    if (state.tab === tabId) return;
    if (state.recording && tabId !== 'chat') stopVoiceRecording(true);
    state.tab = tabId;
    renderNav();
    renderTab();
  }

  function renderTab() {
    if (state.tab === 'chat') { renderChat(); }
    else if (state.tab === 'scenarios') { renderScenarios(); loadScenarios(false); }
    else if (state.tab === 'approvals') { renderApprovals(); loadApprovals(); loadInbox(); }
    else if (state.tab === 'ecosystem') { renderEcosystem(); if (state.ecoSub === 'plugins') loadPlugins(); else loadCores(); }
    else if (state.tab === 'device') { renderDevice(); loadDeviceExtras(); }
  }

  // ---------------- Pair overlay events ----------------
  function bindStaticChrome() {
    applyTheme();
    el('btn-theme-top').addEventListener('click', toggleTheme);
    el('btn-theme-side').addEventListener('click', toggleTheme);

    el('side-nav').addEventListener('click', function (e) {
      var b = e.target.closest('[data-nav-tab]');
      if (b) switchTab(b.getAttribute('data-nav-tab'));
    });
    el('bottom-nav').addEventListener('click', function (e) {
      var b = e.target.closest('[data-nav-tab]');
      if (b) switchTab(b.getAttribute('data-nav-tab'));
    });

    el('pair-dismiss').addEventListener('click', function () {
      closePairModal();
      if (!state.token && !isLoopbackHost()) toast('未配对：部分局域网接口可能要求令牌认证');
    });
    el('pair-form').addEventListener('submit', async function (e) {
      e.preventDefault();
      var btn = el('pair-submit');
      var errBox = el('pair-error');
      btn.disabled = true;
      btn.textContent = '正在配对…';
      errBox.classList.add('hidden');
      try {
        var data = await confirmPairingRequest({
          baseUrl: el('pair-base-url').value,
          pairingId: el('pair-pairing-id').value,
          sasCode: el('pair-sas-code').value,
          deviceName: el('pair-device-name').value,
        });
        closePairModal();
        toast('配对成功！已连接为「' + (data.deviceId || '') + '」');
        el('pair-sas-code').value = '';
        el('pair-pairing-id').value = '';
        refreshAfterPair();
      } catch (err) {
        errBox.textContent = err.message || String(err);
        errBox.classList.remove('hidden');
      } finally {
        btn.disabled = false;
        btn.textContent = '配对并连接';
      }
    });

    el('pair-sas-code').addEventListener('input', function (e) {
      e.target.value = e.target.value.replace(/\D/g, '').slice(0, 6);
    });

    el('sheet-overlay').addEventListener('click', function (e) {
      if (e.target === el('sheet-overlay')) closeSheet();
    });

    window.addEventListener('online', function () { state.online = true; updateStatusChrome(); });
    window.addEventListener('offline', function () { state.offlineMode = true; updateStatusChrome(); });
  }

  function toggleTheme() {
    state.theme = state.theme === 'dark' ? 'light' : 'dark';
    localStorage.setItem(LS.theme, state.theme);
    applyTheme();
  }

  function applyTheme() {
    document.documentElement.dataset.theme = state.theme === 'dark' ? 'dark' : 'light';
    document.querySelector('meta[name=theme-color]').content = state.theme === 'dark' ? '#211842' : '#f5f8fc';
  }

  function refreshAfterPair() {
    updateStatusChrome();
    renderTab();
    loadApprovals();
  }

  function closeSheet() {
    el('sheet-overlay').classList.add('hidden');
    el('sheet-panel').innerHTML = '';
  }
  function openSheet(html) {
    el('sheet-panel').innerHTML = html;
    el('sheet-overlay').classList.remove('hidden');
  }

  // ---------------- 1. Chat ----------------
  function normalizePersona(p) {
    return {
      personaId: String(p.personaId || p.id || 'companion'),
      name: String(p.name || p.label || p.title || p.personaId || '伙伴').replace(/^温柔伙伴.*/, '温柔伙伴'),
      rawName: String(p.name || ''),
    };
  }

  async function loadPersonas() {
    try {
      var d = await api('/v1/chat/personas', { timeoutMs: 10000 });
      if (Array.isArray(d && d.personas) && d.personas.length) {
        state.personas = d.personas.map(normalizePersona);
        if (!state.personas.some(function (p) { return p.personaId === state.personaId; })) {
          state.personaId = state.personas[0].personaId;
        }
        if (state.tab === 'chat') renderPersonaPills();
      }
    } catch (_) { /* default personas remain */ }
  }

  async function loadThreads() {
    try {
      var d = await api('/v1/chat/threads', { timeoutMs: 10000 });
      state.threads = (d && (d.threads || d.items)) || [];
      persistOfflineCache();
    } catch (_) { /* keep cached threads */ }
    if (state.tab === 'chat') renderThreadList();
  }

  async function loadMessages(threadId) {
    if (!threadId) { state.messages = []; renderMessages(); return; }
    try {
      var d = await api('/v1/chat/messages?threadId=' + encodeURIComponent(threadId), { timeoutMs: 12000 });
      if (state.threadId !== threadId) return;
      state.messages = ((d && (d.messages || d.items)) || []).map(function (m) {
        return {
          role: m.role === 'user' ? 'user' : 'assistant',
          content: String(m.content !== undefined ? m.content : (m.text || m.message || '')),
          createdAt: m.createdAt || m.created_at || '',
          images: Array.isArray(m.images) ? m.images : [],
        };
      });
      var found = state.threads.find(function (t) { return String(t.threadId || t.id) === String(threadId); });
      state.threadTitle = (found && found.title) || '历史会话';
      if (el('btn-current-thread-title')) el('btn-current-thread-title').textContent = shortText(state.threadTitle, 10);
    } catch (e) {
      toast(e.message || '加载历史消息失败', true);
    }
    renderMessages();
  }

  function toolIcon(name) {
    var paths = {
      photo: 'M3 4h18v16H3z M3 16l5-5 4 4 3-3 6 6 M16 8a1 1 0 1 0 2 0 1 1 0 1 0-2 0',
      camera: 'M3 7h4l2-3h6l2 3h4v13H3z M8 13a4 4 0 1 0 8 0 4 4 0 1 0-8 0',
      mic: 'M9 5a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0z M5 10v1a7 7 0 0 0 14 0v-1 M12 18v4M9 22h6',
      send: 'M12 20V4M5 11l7-7 7 7'
    };
    return '<svg viewBox="0 0 24 24" aria-hidden="true" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="' + paths[name] + '"/></svg>';
  }

  function renderChat() {
    var root = el('view-root');
    var showThreadPane = state.threadDrawerOpen;
    root.innerHTML =
      '<div class="chat-layout">' +
        '<section class="chat-thread-pane' + (showThreadPane ? '' : ' hidden') + '" id="chat-thread-pane">' +
          '<div class="row-between mb8">' +
            '<strong style="font-size:14px">会话列表</strong>' +
            '<button type="button" class="btn btn-sm btn-secondary" id="btn-new-thread-2">新会话</button>' +
          '</div>' +
          '<div class="thread-drawer-mobile" id="thread-list-box"></div>' +
        '</section>' +
        '<section class="chat-main-pane">' +
          '<div class="chat-toolbar">' +
            '<div class="row" style="flex-wrap:nowrap;overflow:hidden;min-width:0">' +
              '<button type="button" class="btn btn-sm btn-ghost btn-thread-drawer" id="btn-thread-drawer">会话</button>' +
              '<select id="persona-select" aria-label="对话角色"></select><div class="pill-row" id="persona-pills" style="flex:1"></div>' +
            '</div>' +
            '<div class="row" style="flex-wrap:nowrap">' +
              '<span id="btn-current-thread-title" class="muted small hide-phone"></span>' +
              '<button type="button" class="btn btn-sm btn-secondary" id="btn-new-thread">新会话</button>' +
            '</div>' +
          '</div>' +
          '<div class="chat-messages" id="chat-messages"></div>' +
          '<div class="chat-composer">' +
            '<div class="voice-bar">' +
              '<div class="seg-control" id="voice-mode-seg">' +
                '<button type="button" class="seg-btn" data-vmode="input">语音输入</button>' +
                '<button type="button" class="seg-btn" data-vmode="call">语音通话</button>' +
              '</div>' +
              '<div class="voice-timer hidden" id="voice-timer">● 00:00</div>' +
              '<span class="muted small" id="voice-hint">点麦克风开始，再点停止</span>' +
            '</div>' +
            '<div class="attach-strip hidden" id="attach-strip"></div>' +
            '<div class="composer-row">' +
              '<button type="button" class="composer-btn" id="btn-pick-image" title="选择图片" aria-label="选择图片">' + toolIcon('photo') + '</button>' +
              '<button type="button" class="composer-btn" id="btn-pick-camera" title="拍照辅助" aria-label="拍照辅助">' + toolIcon('camera') + '</button>' +
              '<button type="button" class="composer-btn" id="btn-voice-mic" title="语音输入（点击开始/再点停止）" aria-label="语音麦克风">' + toolIcon('mic') + '</button>' +
              '<textarea class="composer-textarea" id="chat-input" rows="1" aria-label="消息" placeholder="和小猪聊聊…"></textarea>' +
              '<button type="button" class="composer-btn composer-send" id="btn-chat-send" aria-label="发送">' + toolIcon('send') + '</button>' +
            '</div>' +
            '<input type="file" id="file-image" accept="image/*" multiple class="hidden">' +
            '<input type="file" id="file-camera" accept="image/*" capture="environment" class="hidden">' +
          '</div>' +
        '</section>' +
      '</div>';

    var pane = el('chat-thread-pane');
    el('btn-new-thread').addEventListener('click', startNewThread);
    el('btn-new-thread-2').addEventListener('click', startNewThread);
    el('btn-thread-drawer').addEventListener('click', function () {
      state.threadDrawerOpen = !state.threadDrawerOpen;
      pane.classList.toggle('hidden', !state.threadDrawerOpen);
    });
    el('persona-select').addEventListener('change', function (e) {
      state.personaId = e.target.value;
      localStorage.setItem(LS.personaId, state.personaId);
      renderPersonaPills();
    });
    el('persona-pills').addEventListener('click', function (e) {
      var b = e.target.closest('[data-persona]');
      if (!b) return;
      state.personaId = b.getAttribute('data-persona');
      localStorage.setItem(LS.personaId, state.personaId);
      renderPersonaPills();
    });
    el('voice-mode-seg').addEventListener('click', function (e) {
      var b = e.target.closest('[data-vmode]');
      if (!b) return;
      state.voiceMode = b.getAttribute('data-vmode');
      localStorage.setItem(LS.voiceMode, state.voiceMode);
      updateVoiceBar();
      toast(state.voiceMode === 'input' ? '已切换「语音输入」：录音识别后填入输入框' : '已切换「语音通话」：语音对话并外放语音回答');
    });

    el('btn-pick-image').addEventListener('click', function () { el('file-image').click(); });
    el('btn-pick-camera').addEventListener('click', function () { el('file-camera').click(); });
    el('file-image').addEventListener('change', onFilesPicked);
    el('file-camera').addEventListener('change', onFilesPicked);
    el('btn-voice-mic').addEventListener('click', function () {
      if (state.recording) stopVoiceRecording(false);
      else startVoiceRecording();
    });
    el('btn-chat-send').addEventListener('click', sendChatMessage);

    var ta = el('chat-input');
    ta.addEventListener('input', function () {
      ta.style.height = 'auto';
      ta.style.height = Math.min(ta.scrollHeight, 128) + 'px';
    });
    ta.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        sendChatMessage();
      }
    });

    renderPersonaPills();
    renderThreadList();
    renderMessages();
    updateVoiceBar();
    renderAttachStrip();

    loadPersonas();
    loadThreads();
    if (state.threadId) {
      loadMessages(state.threadId);
    } else {
      state.messages = [];
      renderMessages();
    }
  }

  function renderPersonaPills() {
    var box = el('persona-pills');
    if (!box) return;
    var select = el('persona-select');
    select.innerHTML = state.personas.map(function (p) {
      return '<option value="' + esc(p.personaId) + '">' + esc(p.rawName || p.name) + '</option>';
    }).join('');
    select.value = state.personaId;
    box.innerHTML = state.personas.map(function (p) {
      return '<button type="button" class="pill-btn' + (p.personaId === state.personaId ? ' active' : '') + '" data-persona="' + esc(p.personaId) + '">' + esc(p.rawName || p.name) + '</button>';
    }).join('');
  }

  function renderThreadList() {
    var box = el('thread-list-box');
    if (!box) return;
    if (!state.threads.length) {
      box.innerHTML = '<div class="muted small" style="padding:10px 4px">暂无历史会话，发送第一条消息即可创建。</div>';
      return;
    }
    box.innerHTML = state.threads.map(function (t) {
      var tid = String(t.threadId || t.id || '');
      var active = tid === state.threadId ? ' active' : '';
      return '<button type="button" class="thread-item' + active + '" data-thread-id="' + esc(tid) + '">' +
        '<span class="thread-item-title">' + esc(t.title || '未命名会话') + '</span>' +
        '<span class="muted small">' + esc(fmtTime(t.updatedAt)) + '</span></button>';
    }).join('');
    box.onclick = function (e) {
      var b = e.target.closest('[data-thread-id]');
      if (!b) return;
      state.threadId = b.getAttribute('data-thread-id');
      localStorage.setItem(LS.threadId, state.threadId);
      state.threadDrawerOpen = false;
      el('chat-thread-pane').classList.add('hidden');
      renderThreadList();
      loadMessages(state.threadId);
      var found = state.threads.find(function (t) { return String(t.threadId || t.id) === state.threadId; });
      state.threadTitle = (found && found.title) || '历史会话';
      el('btn-current-thread-title').textContent = shortText(state.threadTitle, 10);
    };
  }

  function startNewThread() {
    state.threadId = '';
    state.threadTitle = '新会话';
    state.messages = [];
    state.threadDrawerOpen = false;
    el('chat-thread-pane').classList.add('hidden');
    localStorage.removeItem(LS.threadId);
    el('btn-current-thread-title').textContent = '';
    renderThreadList();
    renderMessages();
    el('chat-input').focus();
  }

  function loadPcPetSkin() {
    try {
      api('/v1/pet/state', { timeoutMs: 4000 }).then(function (d) {
        if (d && (d.skin === 'mochi' || d.skin === 'mecha')) {
          var changed = state.uiSkin !== d.skin;
          state.uiSkin = d.skin;
          if (changed && state.tab === 'chat' && !state.messages.length) renderMessages();
        }
      }).catch(function () {});
    } catch (_) {}
  }

  function getPigSpriteImage() {
    var skinKey = state.uiSkin === 'mochi' ? 'mochi' : 'mecha';
    window.__pigSpriteImgs = window.__pigSpriteImgs || {};
    if (!window.__pigSpriteImgs[skinKey]) {
      var im = new Image();
      im.src = skinKey === 'mochi' ? './pet-sprite-mocha.png' : './pet-sprite-mecha.png';
      window.__pigSpriteImgs[skinKey] = im;
    }
    return window.__pigSpriteImgs[skinKey];
  }

  function drawMobilePigFrame() {
    var cv = document.getElementById('mobile-pig-canvas');
    if (!cv || !cv.getContext) return;
    var im = getPigSpriteImage();
    if (!im.complete || !im.naturalWidth) return;
    var frame = Math.floor(Date.now() / 95) % 16;
    var sx = (frame % 4) * 192;
    var sy = Math.floor(frame / 4) * 192;
    var ctx = cv.getContext('2d');
    ctx.clearRect(0, 0, cv.width, cv.height);
    ctx.drawImage(im, sx, sy, 192, 192, 0, 0, 192, 192);
  }

  function ensureMobilePigTimer() {
    if (window.__pigHeroTimer) return;
    window.__pigHeroTimer = setInterval(drawMobilePigFrame, 95);
  }

  var lastPigInteractMs = 0;
  var pigBubbleTimer = null;
  function interactWithMobilePig() {
    var now = Date.now();
    // 防抖：双击触发的两次 click 只执行一次互动，绝不打开又关掉
    if (now - lastPigInteractMs < 380) return;
    lastPigInteractMs = now;
    var ta = el('chat-input');
    if (ta) {
      try { ta.focus({ preventScroll: true }); } catch (_) { try { ta.focus(); } catch (__) {} }
      setTimeout(function () {
        try { ta.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (_) {}
        try { ta.focus(); } catch (_) {}
      }, 120);
    }
    var lines = state.uiSkin === 'mochi'
      ? ['嗷呜～看到你啦！想聊什么直接说～', '我是白团子小猪，双击有效哦！键盘给你开好啦', '软乎乎地来陪你聊天啦，说吧～']
      : ['我在呢！双击有效～想聊什么直接输入吧', '收到你的召唤啦！说吧，我听着呢', '键盘已就位，和小猪开始聊天吧！'];
    var b = el('pig-local-bubble');
    if (b) {
      b.textContent = lines[Math.floor(Math.random() * lines.length)];
      b.classList.remove('hidden');
      clearTimeout(pigBubbleTimer);
      pigBubbleTimer = setTimeout(function () { try { b.classList.add('hidden'); } catch (_) {} }, 3600);
    }
  }

  function bindMobilePigStage() {
    var st = el('mobile-pig-stage');
    if (st) {
      st.onclick = function (e) { e.preventDefault(); interactWithMobilePig(); };
      st.ondblclick = function (e) { e.preventDefault(); e.stopPropagation(); interactWithMobilePig(); };
    }
    ensureMobilePigTimer();
    drawMobilePigFrame();
  }

  function renderMessages() {
    var box = el('chat-messages');
    if (!box) return;
    if (!state.messages.length && !state.chatSending) {
      var title = state.uiSkin === 'mochi' ? '你好，我是白团子小猪' : '你好，我是机械小猪';
      box.innerHTML = '<div class="mecha-greeting">' +
        '<button type="button" class="mobile-pig-stage" id="mobile-pig-stage" aria-label="双击或点我和小猪对话"><canvas id="mobile-pig-canvas" width="192" height="192"></canvas></button>' +
        '<div class="pig-tap-hint">双击或点我就能聊天 · 与电脑上的小猪同一只</div>' +
        '<div class="pig-local-bubble hidden" id="pig-local-bubble"></div>' +
        '<h2>' + title + '</h2><p>想聊点什么？也可以拍张照片给我看。</p>' +
        '<div class="prompt-options"><button type="button">规划今天的日程</button>' +
        '<button type="button">帮我整理思路</button></div>' +
        '<div class="inspect-pig-wrap"><a class="inspect-pig" href="/ui/assets/quadruped.html" target="_blank" rel="noopener">查看小猪 3D 模型 ↗</a></div></div>';
      box.querySelectorAll('.prompt-options button').forEach(function (button) {
        button.onclick = function () {
          var input = el('chat-input');
          input.setRangeText(button.textContent, input.selectionStart, input.selectionEnd, 'end');
          input.dispatchEvent(new Event('input'));
          input.focus();
        };
      });
      bindMobilePigStage();
      return;
    }
    var html = state.messages.map(function (m) {
      var imgs = (m.images || []).map(function (src) {
        return '<img src="' + esc(src) + '" alt="附件图片">';
      }).join('');
      return '<div class="msg-row ' + (m.role === 'user' ? 'user' : 'assistant') + '">' +
        '<div class="msg-bubble">' + esc(m.content) +
          (imgs ? '<div class="msg-images">' + imgs + '</div>' : '') +
          (m.createdAt ? '<div class="msg-time">' + esc(fmtTime(m.createdAt)) + '</div>' : '') +
        '</div></div>';
    }).join('');
    if (state.chatSending) {
      html += '<div class="msg-row assistant"><div class="msg-bubble skeleton-bubble"><span></span><span></span><span></span><span class="muted small" style="margin-left:6px">思考中…</span></div></div>';
    }
    box.innerHTML = html;
    box.scrollTop = box.scrollHeight;
  }

  function onFilesPicked(e) {
    var files = Array.prototype.slice.call(e.target.files || []);
    e.target.value = '';
    var remaining = 8 - state.attachments.length;
    files.slice(0, Math.max(0, remaining)).forEach(function (f) {
      var reader = new FileReader();
      reader.onload = function () {
        state.attachments.push({ name: f.name || 'image', dataUrl: String(reader.result || '') });
        renderAttachStrip();
      };
      reader.readAsDataURL(f);
    });
    if (files.length > remaining) toast('最多同时附带 8 张图片');
  }

  function renderAttachStrip() {
    var strip = el('attach-strip');
    if (!strip) return;
    strip.classList.toggle('hidden', state.attachments.length === 0);
    strip.innerHTML = state.attachments.map(function (a, i) {
      return '<div class="attach-thumb"><img src="' + esc(a.dataUrl) + '" alt="附件"><button type="button" class="attach-remove" data-rm-attach="' + i + '" aria-label="删除附件">×</button></div>';
    }).join('');
    strip.querySelectorAll('[data-rm-attach]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.attachments.splice(Number(btn.getAttribute('data-rm-attach')), 1);
        renderAttachStrip();
      });
    });
  }

  async function sendChatMessage() {
    if (state.chatSending) return;
    var ta = el('chat-input');
    var text = String(ta.value || '').trim();
    var images = state.attachments.map(function (a) { return a.dataUrl; }).filter(Boolean);
    if (!text && !images.length) { toast('请输入文字或添加图片', true); return; }

    ta.value = '';
    ta.style.height = 'auto';
    state.attachments = [];
    renderAttachStrip();

    state.messages.push({ role: 'user', content: text || '（图片）', images: images, createdAt: new Date().toISOString() });
    state.chatSending = true;
    el('btn-chat-send').disabled = true;
    renderMessages();

    try {
      var payload = { message: text, images: images, personaId: state.personaId };
      if (state.threadId) payload.threadId = state.threadId;
      var d = await api('/v1/pet/chat', { method: 'POST', body: payload, timeoutMs: 120000 });
      if (d && d.threadId) {
        state.threadId = String(d.threadId);
        localStorage.setItem(LS.threadId, state.threadId);
      }
      var reply = (d && (d.answer || d.reply || d.text)) || (d && d.message) || '（助手未返回内容）';
      if (d && d.ok === false && d.answer) reply = d.answer;
      state.messages.push({ role: 'assistant', content: String(reply), createdAt: new Date().toISOString() });
      state.threadTitle = (state.messages[0] && state.messages[0].content.slice(0, 16)) || '新会话';
      el('btn-current-thread-title').textContent = shortText(state.threadTitle, 10);
      loadThreads();
    } catch (e) {
      state.messages.push({ role: 'assistant', content: '连接失败：' + (e.message || String(e)), createdAt: new Date().toISOString() });
    } finally {
      state.chatSending = false;
      if (el('btn-chat-send')) el('btn-chat-send').disabled = false;
      renderMessages();
    }
  }

  // ---------------- Voice recording & 16k WAV encoding ----------------
  function updateVoiceBar() {
    document.querySelectorAll('#voice-mode-seg [data-vmode]').forEach(function (b) {
      b.classList.toggle('active', b.getAttribute('data-vmode') === state.voiceMode);
    });
    var mic = el('btn-voice-mic');
    if (mic) {
      mic.classList.toggle('recording', state.recording);
      mic.classList.toggle('active-mode', !state.recording && state.voiceMode === 'input');
      mic.innerHTML = state.transcribing ? '…' : (state.recording ? '■' : toolIcon('mic'));
      mic.setAttribute('aria-label', state.recording ? '停止录音' : '开始录音');
      mic.disabled = !!state.transcribing;
    }
    var timer = el('voice-timer');
    if (timer) {
      timer.classList.toggle('hidden', !state.recording);
      timer.textContent = '● ' + formatDuration(state.recordSeconds) + ' 录音中';
    }
    var hint = el('voice-hint');
    if (hint) {
      hint.textContent = state.recording
        ? '正在录音，说完点「■」停止并' + (state.voiceMode === 'input' ? '识别填入' : '发送对话')
        : (state.transcribing ? '正在识别语音…' : (state.voiceMode === 'input' ? '识别后填入输入框' : '语音识别对话并播报'));
    }
  }

  function formatDuration(s) {
    var m = Math.floor(s / 60);
    var r = s % 60;
    return String(m).padStart(2, '0') + ':' + String(r).padStart(2, '0');
  }

  async function startVoiceRecording() {
    if (state.recording || state.transcribing) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      toast('当前浏览器不支持麦克风。请使用 HTTPS 访问或通过 PIG 安全 WebView 打开。', true);
      return;
    }
    var stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, sampleRate: 16000, echoCancellation: true, noiseSuppression: true },
      });
    } catch (err) {
      var name = (err && err.name) || '';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
        toast('麦克风权限被拒绝：请到 系统设置 → 应用 → 浏览器/PIG → 权限管理 开启麦克风', true);
        openSheet('<h3 class="card-title">开启麦克风权限</h3>' +
          '<p>浏览器拒绝了麦克风访问权限。请按以下步骤开启：</p>' +
          '<div class="kv-list"><div class="kv-row"><span class="kv-key">华为系统设置</span><span class="kv-val">设置 → 应用和服务 → 权限管理 → 麦克风</span></div>' +
          '<div class="kv-row"><span class="kv-key">应用权限</span><span class="kv-val">找到当前浏览器或 PIG 应用 → 设为「仅使用期间允许」</span></div>' +
          '<div class="kv-row"><span class="kv-key">安全提示</span><span class="kv-val">网页麦克风在非 localhost 下需 HTTPS 或 PIG WebView 环境</span></div></div>' +
          '<button type="button" class="btn btn-primary btn-block mt12" id="btn-mic-guide-ok">知道了</button>');
        el('btn-mic-guide-ok').addEventListener('click', closeSheet);
      } else {
        toast('无法打开麦克风：' + ((err && err.message) || String(err)), true);
      }
      return;
    }

    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      var ctx = new AC();
      if (ctx.state === 'suspended') { try { await ctx.resume(); } catch (_) {} }
      var source = ctx.createMediaStreamSource(stream);
      var proc = ctx.createScriptProcessor(4096, 1, 1);
      var mute = ctx.createGain();
      mute.gain.value = 0;
      var chunks = [];
      proc.onaudioprocess = function (ev) {
        try { chunks.push(new Float32Array(ev.inputBuffer.getChannelData(0))); } catch (_) {}
      };
      source.connect(proc);
      proc.connect(mute);
      mute.connect(ctx.destination);

      recorder = { stream: stream, ctx: ctx, source: source, proc: proc, mute: mute, chunks: chunks, sampleRate: ctx.sampleRate };
      state.recording = true;
      state.recordSeconds = 0;
      if (recordTimer) clearInterval(recordTimer);
      recordTimer = setInterval(function () {
        state.recordSeconds += 1;
        var t = el('voice-timer');
        if (t && state.recording) t.textContent = '● ' + formatDuration(state.recordSeconds) + ' 录音中';
        if (state.recordSeconds >= 60) stopVoiceRecording(false); // cap 60s for chat UX
      }, 1000);
      updateVoiceBar();
    } catch (e) {
      stream.getTracks().forEach(function (t) { t.stop(); });
      toast('录音初始化失败：' + (e.message || String(e)), true);
    }
  }

  async function stopVoiceRecording(cancelOnly) {
    if (!recorder) return;
    if (recordTimer) { clearInterval(recordTimer); recordTimer = null; }
    var rec = recorder;
    recorder = null;
    state.recording = false;

    try { rec.proc.disconnect(); rec.source.disconnect(); rec.mute.disconnect(); } catch (_) {}
    try { rec.stream.getTracks().forEach(function (t) { t.stop(); }); } catch (_) {}
    try { await rec.ctx.close(); } catch (_) {}

    updateVoiceBar();
    if (cancelOnly) return;

    var pcmChunks = rec.chunks;
    var totalLen = pcmChunks.reduce(function (s, c) { return s + c.length; }, 0);
    if (state.recordSeconds < 1 || totalLen < rec.sampleRate * 0.25) {
      toast('录音时间太短，请说话后再点击停止', true);
      return;
    }

    var merged = new Float32Array(totalLen);
    var offset = 0;
    pcmChunks.forEach(function (c) { merged.set(c, offset); offset += c.length; });

    state.transcribing = true;
    updateVoiceBar();
    try {
      var audioBase64 = encodeWavBase64(merged, rec.sampleRate, 16000);
      if (state.voiceMode === 'input') {
        await runVoiceTranscribeToInput(audioBase64);
      } else {
        await runVoiceTurn(audioBase64);
      }
    } catch (err) {
      toast('语音处理失败：' + ((err && err.message) || String(err)), true);
      if (state.voiceMode === 'call') {
        state.messages.push({ role: 'assistant', content: '语音识别/对话未成功：' + (err.message || String(err)), createdAt: new Date().toISOString() });
        renderMessages();
      }
    } finally {
      state.transcribing = false;
      updateVoiceBar();
    }
  }

  function floatTo16kPcm(samples, srcRate, dstRate) {
    if (Math.abs(srcRate - dstRate) < 1) return samples;
    var ratio = srcRate / dstRate;
    var outLen = Math.max(1, Math.floor(samples.length / ratio));
    var out = new Float32Array(outLen);
    for (var i = 0; i < outLen; i++) {
      var pos = i * ratio;
      var idx = Math.floor(pos);
      var frac = pos - idx;
      var a = samples[idx] || 0;
      var b = idx + 1 < samples.length ? samples[idx + 1] : a;
      out[i] = a + (b - a) * frac;
    }
    return out;
  }

  function encodeWavBase64(floatSamples, srcSampleRate, targetRate) {
    var samples = floatTo16kPcm(floatSamples, srcSampleRate, targetRate || 16000);
    var n = samples.length;
    var buffer = new ArrayBuffer(44 + n * 2);
    var view = new DataView(buffer);
    function writeStr(off, s) { for (var i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); }
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + n * 2, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);           // PCM fmt chunk size
    view.setUint16(20, 1, true);            // PCM format = 1
    view.setUint16(22, 1, true);            // mono channels = 1
    view.setUint32(24, targetRate || 16000, true);
    view.setUint32(28, (targetRate || 16000) * 2, true); // byte rate
    view.setUint16(32, 2, true);            // block align
    view.setUint16(34, 16, true);           // bits per sample = 16
    writeStr(36, 'data');
    view.setUint32(40, n * 2, true);
    for (var i = 0; i < n; i++) {
      var s = Math.max(-1, Math.min(1, samples[i]));
      view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    var bytes = new Uint8Array(buffer);
    var binary = '';
    var step = 0x8000;
    for (var j = 0; j < bytes.length; j += step) {
      binary += String.fromCharCode.apply(null, bytes.subarray(j, Math.min(j + step, bytes.length)));
    }
    return btoa(binary);
  }

  function extractTranscript(d) {
    if (!d) return '';
    var r = d.result !== undefined ? d.result : d;
    if (typeof r === 'string') return r;
    return String((r && (r.text || r.transcript || r.content)) || d.text || d.transcript || '');
  }

  async function invokeSpeechTranscribe(audioBase64) {
    try {
      return await api('/v1/capabilities/invoke', {
        method: 'POST',
        body: { capabilityId: 'speech.transcribe', input: { audioBase64: audioBase64, format: 'wav' } },
        timeoutMs: 90000,
      });
    } catch (firstErr) {
      // Try ensuring official plugins enabled then retry once; graceful error if still unavailable
      try {
        await api('/v1/plugins/ensure', { method: 'POST', body: {}, timeoutMs: 60000 });
      } catch (_) { /* ensure unsupported or failed */ }
      return await api('/v1/capabilities/invoke', {
        method: 'POST',
        body: { capabilityId: 'speech.transcribe', input: { audioBase64: audioBase64, format: 'wav' } },
        timeoutMs: 90000,
      });
    }
  }

  async function runVoiceTranscribeToInput(audioBase64) {
    var d = await invokeSpeechTranscribe(audioBase64);
    var text = extractTranscript(d).trim();
    if (!text) {
      toast('未识别到清晰语音，请靠近麦克风重试', true);
      return;
    }
    var ta = el('chat-input');
    if (ta) {
      var start = typeof ta.selectionStart === 'number' ? ta.selectionStart : ta.value.length;
      var end = typeof ta.selectionEnd === 'number' ? ta.selectionEnd : ta.value.length;
      var before = ta.value.slice(0, start);
      var after = ta.value.slice(end);
      var sep = before && !/\s$/.test(before) ? ' ' : '';
      ta.value = before + sep + text + after;
      ta.style.height = 'auto';
      ta.style.height = Math.min(ta.scrollHeight, 128) + 'px';
      ta.focus();
      try { ta.setSelectionRange((before + sep + text).length, (before + sep + text).length); } catch (_) {}
    }
    toast('语音已转写进输入框，可编辑后发送');
  }

  async function runVoiceTurn(audioBase64) {
    state.messages.push({ role: 'user', content: '🎤 语音通话（识别中…）', createdAt: new Date().toISOString() });
    renderMessages();
    var userBubbleIdx = state.messages.length - 1;

    var payload = { audioBase64: audioBase64, format: 'wav', personaId: state.personaId };
    if (state.threadId) payload.threadId = state.threadId;
    var d = await api('/v1/pet/voice', { method: 'POST', body: payload, timeoutMs: 120000 });

    var transcript = (d && (d.transcript || d.text)) || '';
    state.messages[userBubbleIdx].content = transcript || '🎤 语音消息';
    if (d && d.threadId) {
      state.threadId = String(d.threadId);
      localStorage.setItem(LS.threadId, state.threadId);
    }
    var reply = (d && (d.reply || d.answer)) || (d && d.message) || (d && d.ok === false ? '语音对话失败，请稍后重试' : '（未收到文本回复）');
    state.messages.push({ role: 'assistant', content: String(reply), createdAt: new Date().toISOString() });
    renderMessages();
    loadThreads();

    if (d && d.audioBase64) {
      playAssistantAudio(String(d.audioBase64));
    }
  }

  function playAssistantAudio(b64) {
    try {
      if (activeAudio) { try { activeAudio.pause(); } catch (_) {} }
      var mime = b64.indexOf('UklGR') === 0 ? 'audio/wav' : 'audio/mpeg';
      activeAudio = new Audio('data:' + mime + ';base64,' + b64);
      activeAudio.play().catch(function () { toast('浏览器阻止了自动播放，请点屏幕后再试'); });
    } catch (e) {
      toast('语音播放失败：' + (e.message || e), true);
    }
  }

  // ---------------- 2. Scenarios ----------------
  function normalizeScenario(s) {
    var id = s.scenarioId !== undefined ? s.scenarioId : (s.id !== undefined ? s.id : s.n);
    var coresRaw = s.cores || s.requiredCores || s.coreIds || [];
    var cores = Array.isArray(coresRaw) ? coresRaw.map(function (c) {
      return typeof c === 'string' ? c : String(c.name || c.coreId || c.id || '');
    }).filter(Boolean) : [];
    var ratio = Number(s.readyRatio !== undefined ? s.readyRatio : (s.readiness !== undefined ? s.readiness : 0));
    if (ratio > 1 && ratio <= 100) ratio = ratio / 100;
    if (!isFinite(ratio)) ratio = 0;
    ratio = Math.max(0, Math.min(1, ratio));

    // Bridge badge classification
    var rawTag = String(s.bridgeStatus || s.bridgeClass || s.bridgeability || s.bridgeKind || s.mode || '').toLowerCase();
    var extList = s.externalParams || s.missingExternalParams || s.external || s.externalParamIds || [];
    var extCount = Array.isArray(extList) ? extList.length : (extList ? 1 : 0);
    var bridgeBadge;
    if (rawTag.indexOf('sandbox') >= 0 || rawTag.indexOf('external') >= 0 || rawTag.indexOf('fixture') >= 0 || rawTag.indexOf('partial') >= 0 || s.needsExternalParam) {
      bridgeBadge = { cls: 'badge-gray', text: '需外部参数·沙箱夹具' };
    } else if (rawTag.indexOf('plugin') >= 0 || rawTag.indexOf('ensure') >= 0 || s.needsPlugins || s.autoEnsurePlugins) {
      bridgeBadge = { cls: 'badge-purple', text: '可自动补装官方插件' };
    } else if (extCount > 0 && ratio < 1) {
      bridgeBadge = { cls: 'badge-gray', text: '需外部参数·沙箱夹具' };
    } else {
      bridgeBadge = { cls: 'badge-green', text: '可自主桥接' };
    }
    return {
      id: id,
      title: String(s.title || s.name || ('场景 ' + id)),
      category: String(s.category || s.domain || s.group || '通用场景'),
      description: String(s.description || s.summary || s.goal || ''),
      cores: cores,
      ratio: ratio,
      bridgeBadge: bridgeBadge,
      raw: s,
    };
  }

  async function loadScenarios(forceRender) {
    try {
      var d = await api('/v1/scenarios/catalog', { timeoutMs: 15000 });
      state.scenarios = (d && (d.scenarios || d.items)) || [];
      persistOfflineCache();
      if (state.tab === 'scenarios' && forceRender !== false) renderScenarioListOnly();
      else if (state.tab === 'scenarios') renderScenarioListOnly();
    } catch (e) {
      if (state.tab === 'scenarios') renderScenarioListOnly();
      if (e.code === 'PIG_UNAUTHENTICATED') return;
      toast(e.message || '场景目录加载失败（已保留本地缓存）', true);
    }
  }

  function renderScenarios() {
    var root = el('view-root');
    root.innerHTML =
      '<div class="page-head"><div><h2 class="page-title">15 大基线场景</h2><p class="page-subtitle">查看桥接计划，自动补装官方插件并执行真实闭环</p></div>' +
      '<button type="button" class="btn btn-sm btn-ghost" id="btn-refresh-scenarios">刷新</button></div>' +
      '<div class="scenario-workspace">' +
        '<div><div class="grid grid-scenarios" id="scenario-list"></div>' +
          '<div class="card mt12"><div class="card-title"><span>最近运行历史</span><button type="button" class="btn btn-sm btn-ghost" id="btn-refresh-runs">刷新历史</button></div>' +
          '<div id="scenario-runs-box" class="muted small">点击场景查看详情并拉取历史</div></div>' +
        '</div>' +
        '<div class="scenario-detail-sticky" id="scenario-detail"></div>' +
      '</div>';
    el('btn-refresh-scenarios').addEventListener('click', function () { loadScenarios(true); });
    el('btn-refresh-runs').addEventListener('click', loadScenarioRuns);
    renderScenarioListOnly();
    renderScenarioDetail();
    if (state.selectedScenarioId !== null && state.selectedScenarioId !== undefined) loadScenarioRuns();
  }

  function renderScenarioListOnly() {
    var list = el('scenario-list');
    if (!list) return;
    var items = (state.scenarios || []).map(normalizeScenario).sort(function (a, b) { return Number(a.id) - Number(b.id); });
    if (!items.length) {
      list.innerHTML = '<div class="card muted">正在加载场景目录…若离线将显示本地缓存。</div>';
      return;
    }
    list.innerHTML = items.map(function (s) {
      var sel = String(s.id) === String(state.selectedScenarioId) ? ' selected' : '';
      var cores = s.cores.slice(0, 4).map(function (c) { return '<span class="cap-chip">' + esc(c) + '</span>'; }).join('');
      return '<div class="card scenario-card' + sel + '" data-scenario-id="' + esc(s.id) + '" role="button" tabindex="0">' +
        '<div class="row-between"><span class="badge">' + esc(s.category) + '</span><span class="muted small">#' + esc(s.id) + '</span></div>' +
        '<div class="scenario-title mt8">' + esc(s.title) + '</div>' +
        '<div class="mb8"><span class="badge ' + s.bridgeBadge.cls + '">' + s.bridgeBadge.text + '</span></div>' +
        '<div class="small muted">所需 Core（' + s.cores.length + '）</div><div>' + (cores || '<span class="muted small">基础 Core</span>') + '</div>' +
        '<div class="row-between mt8 small muted"><span>就绪度</span><span>' + Math.round(s.ratio * 100) + '%</span></div>' +
        '<div class="progress-track"><div class="progress-bar" style="width:' + Math.round(s.ratio * 100) + '%"></div></div>' +
      '</div>';
    }).join('');
    list.querySelectorAll('[data-scenario-id]').forEach(function (card) {
      function pick() { selectScenario(card.getAttribute('data-scenario-id')); }
      card.addEventListener('click', pick);
      card.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } });
    });
  }

  function defaultScenarioDraft(id) {
    var n = Number(id);
    var presets = {
      1: { text: '帮我整理今天的任务重点与日程' },
      5: { expression: '1234 * 5678 + 910', text: '计算这个数学算式并核对结果' },
      6: { text: '', audioTranscript: '' },
      12: { text: '作业提醒：晚上 8 点提交物理实验报告' },
    };
    var obj = presets[n] || { text: '测试场景 ' + n + ' 的默认输入请求' };
    return {
      text: obj.text || '',
      json: JSON.stringify(obj, null, 2),
    };
  }

  async function selectScenario(id) {
    state.selectedScenarioId = id;
    state.bridgePlan = null;
    state.bridgePlanLoading = true;
    state.bridgeResult = null;
    var draft = defaultScenarioDraft(id);
    state.scenarioTextInput = draft.text;
    if (!state.scenarioJsonDrafts[id]) state.scenarioJsonDrafts[id] = draft.json;
    renderScenarioListOnly();
    renderScenarioDetail();
    loadScenarioRuns();

    // Mobile: scroll detail into view
    if (window.innerWidth < 860) {
      setTimeout(function () {
        var d = el('scenario-detail');
        if (d) d.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 60);
    }

    try {
      state.bridgePlan = await api('/v1/scenarios/' + encodeURIComponent(String(id)) + '/bridge-plan', { timeoutMs: 20000 });
    } catch (e) {
      state.bridgePlan = { error: e.message || String(e) };
    } finally {
      state.bridgePlanLoading = false;
      renderScenarioDetail();
    }
  }

  function deliveryBadge(dc) {
    var s = String(dc || 'core').toLowerCase();
    if (s.indexOf('plugin') >= 0) return '<span class="badge badge-purple">official_plugin</span>';
    if (s.indexOf('unit') >= 0) return '<span class="badge badge-teal">unit</span>';
    return '<span class="badge badge-green">core</span>';
  }

  function renderBridgePlanHtml(plan) {
    if (!plan) return '';
    if (plan.error) return '<div class="form-error mt8">桥接计划加载失败：' + esc(plan.error) + '</div>';
    var steps = plan.mappings || plan.steps || plan.bridges || plan.items || (plan.plan && (plan.plan.steps || plan.plan.mappings)) || [];
    if (!Array.isArray(steps)) steps = [];
    var html = '<div class="mt12"><div class="muted small mb8">桥接映射计划（' + steps.length + ' 步）</div><div class="stack">';
    if (!steps.length) {
      html += '<div class="muted small">服务端未返回逐步骤映射（可直接点击桥接执行查看实时 trace）</div>';
    }
    steps.forEach(function (st, i) {
      var name = st.capabilityId || st.targetCapabilityId || st.unitId || st.stepId || st.id || ('步骤 ' + (i + 1));
      var ready = st.ready !== undefined ? st.ready : (st.available !== undefined ? st.available : st.installed);
      var icon = ready === true ? '✅' : (ready === false ? '⚠️' : '•');
      html += '<div class="kv-row" style="flex-wrap:wrap"><div style="text-align:left"><div>' + icon + ' <strong>' + esc(name) + '</strong></div>' +
        (st.purpose || st.reason || st.description ? '<div class="muted small mt8">' + esc(st.purpose || st.reason || st.description) + '</div>' : '') + '</div>' +
        '<div>' + deliveryBadge(st.deliveryClass || st.kind || st.source) + '</div></div>';
    });
    html += '</div>';
    var ext = plan.missingExternalParams || plan.externalParams || plan.missingParams || (plan.plan && plan.plan.externalParams);
    if (Array.isArray(ext) && ext.length) {
      html += '<div class="badge badge-gray mt12">外部参数说明（' + ext.length + '）</div><div class="small muted mt8">' + ext.map(function (x) { return esc(typeof x === 'string' ? x : JSON.stringify(x)); }).join('；') + '</div>';
    } else if (typeof ext === 'string' && ext) {
      html += '<div class="small muted mt8">外部参数：' + esc(ext) + '</div>';
    }
    html += '</div>';
    return html;
  }

  function renderScenarioDetail() {
    var box = el('scenario-detail');
    if (!box) return;
    if (state.selectedScenarioId === null || state.selectedScenarioId === undefined) {
      box.innerHTML = '<div class="card muted" style="text-align:center;padding:36px 16px">👆 点击左侧任一场景卡片查看桥接详情、默认输入与实时桥接结果</div>';
      return;
    }
    var norm = (state.scenarios || []).map(normalizeScenario).find(function (s) { return String(s.id) === String(state.selectedScenarioId); }) ||
      { id: state.selectedScenarioId, title: '场景 ' + state.selectedScenarioId, description: '' };
    var isSix = Number(state.selectedScenarioId) === 6;
    var draftJson = state.scenarioJsonDrafts[state.selectedScenarioId] || JSON.stringify({ text: state.scenarioTextInput || '' }, null, 2);

    var html = '<div class="card">' +
      '<div class="row-between"><h3 class="card-title" style="margin:0">#' + esc(norm.id) + ' ' + esc(norm.title) + '</h3><span class="badge ' + norm.bridgeBadge.cls + '">' + norm.bridgeBadge.text + '</span></div>' +
      (norm.description ? '<p class="muted small mt8">' + esc(norm.description) + '</p>' : '') +
      renderBridgePlanHtml(state.bridgePlanLoading ? null : state.bridgePlan) +
      (state.bridgePlanLoading ? '<div class="muted small mt12">正在拉取 bridge-plan…</div>' : '') +
      '<div class="stack mt12">' +
        (isSix
          ? '<label class="field"><span>语音文件（可选 .wav — 浏览器音频 → ASR 转写 → 场景桥接）</span><input type="file" id="sc-wav-file" accept=".wav,audio/*" class="field"></label>' +
            '<div class="muted small">提示：上传后将先调 speech.transcribe 得到文本，再以 text / audioTranscript 传给场景桥接；不上传可直接填文本体验。</div>'
          : '') +
        '<label class="field"><span>' + (Number(state.selectedScenarioId) === 5 ? '数学算式 / 计算需求' : '场景输入描述（可选）') + '</span>' +
          '<input type="text" id="sc-input-text" value="' + esc(state.scenarioTextInput) + '" placeholder="' + (isSix ? '例如：请识别这段语音并执行后续任务' : '输入场景指令或需求') + '"></label>' +
        '<details><summary class="muted small" style="min-height:40px;display:flex;align-items:center;cursor:pointer">高级 JSON 输入参数（可展开编辑）</summary>' +
          '<textarea id="sc-input-json" class="code mono-input" rows="5">' + esc(draftJson) + '</textarea></details>' +
        '<button type="button" class="btn btn-primary btn-block" id="btn-run-bridge"' + (state.bridgeRunning ? ' disabled' : '') + '>' +
          (state.bridgeRunning ? '正在自动准备插件并桥接…' : '自动准备官方插件并桥接') +
        '</button>' +
      '</div>' +
      '<div id="bridge-result-box" class="mt12">' + renderBridgeResultInner(state.bridgeResult) + '</div>' +
    '</div>';

    box.innerHTML = html;

    var textIn = el('sc-input-text');
    textIn.addEventListener('input', function (e) { state.scenarioTextInput = e.target.value; });
    var jsonTa = el('sc-input-json');
    jsonTa.addEventListener('input', function (e) { state.scenarioJsonDrafts[state.selectedScenarioId] = e.target.value; });
    el('btn-run-bridge').addEventListener('click', runScenarioBridge);
  }

  function renderBridgeResultInner(r) {
    if (!r) return '';
    if (r.error && !r.bridgeMode) return '<div class="form-error">' + esc(r.error) + '</div>';
    var mode = r.bridgeMode || (r.summary && r.summary.bridgeMode) || '';
    var badgeHtml = '';
    if (mode === 'autonomous_full') badgeHtml = '<span class="badge badge-green">全真实自主闭环</span>';
    else if (mode === 'bridged_with_sandbox_fixture') badgeHtml = '<span class="badge badge-amber">外部参数缺失·含沙箱夹具</span>';
    else if (mode) badgeHtml = '<span class="badge badge-purple">' + esc(mode) + '</span>';

    var steps = r.steps || (r.trace && r.trace.steps) || (Array.isArray(r.trace) ? r.trace : null) || r.timeline || r.results || [];
    if (!Array.isArray(steps)) steps = [];

    var html = '<div class="row-between mb8"><strong>桥接执行结果</strong>' + badgeHtml + '</div>';
    if (r.summary && typeof r.summary === 'string') html += '<p class="small">' + esc(r.summary) + '</p>';
    else if (r.summary && r.summary.text) html += '<p class="small">' + esc(r.summary.text) + '</p>';

    if (steps.length) {
      html += '<div class="timeline">';
      steps.forEach(function (st, i) {
        var status = String(st.status || '').toLowerCase();
        var ok = status === 'succeeded' || status === 'ok' || status === 'passed' || st.ok === true;
        var fail = status === 'failed' || status === 'error' || st.ok === false;
        var iconCls = ok ? 'ok' : (fail ? 'fail' : 'wait');
        var iconCh = ok ? '✓' : (fail ? '✗' : '⏳');
        var dur = st.durationMs !== undefined ? st.durationMs + 'ms' : (st.elapsedMs !== undefined ? st.elapsedMs + 'ms' : '');
        var cap = st.capabilityId || st.capability || st.stepId || st.id || ('step-' + (i + 1));
        html += '<div class="timeline-step"><div class="timeline-icon ' + iconCls + '">' + iconCh + '</div>' +
          '<div style="flex:1;min-width:0"><div class="row-between"><strong style="font-size:13px;word-break:break-all">' + esc(cap) + '</strong><span class="muted small">' + esc(dur) + '</span></div>' +
          '<div class="row mt8">' + (st.deliveryClass ? deliveryBadge(st.deliveryClass) : '') +
          (st.mockOrFixture ? '<span class="badge badge-amber">' + esc(typeof st.mockOrFixture === 'string' ? st.mockOrFixture : 'mock/fixture') + '</span>' : '') +
          '<span class="muted small">' + esc(st.status || '') + '</span></div></div></div>';
      });
      html += '</div>';
    }

    var ref = r.resultObjectRef || r.objectRef || r.artifactRef;
    if (ref) html += '<div class="kv-row mt12"><span class="kv-key">归档引用</span><span class="kv-val" style="font-size:11px">' + esc(typeof ref === 'string' ? ref : JSON.stringify(ref)) + '</span></div>';

    var preview = r.archivePreview || r.objectPreview || r.archive || (r.output !== undefined ? r.output : (r.result !== undefined ? r.result : null));
    if (preview !== null && preview !== undefined && preview !== '') {
      var txt = typeof preview === 'string' ? preview : JSON.stringify(preview, null, 2);
      html += '<details class="raw-json mt8" open><summary>归档与结果预览</summary><pre class="raw-pre">' + esc(shortText(txt, 4000)) + '</pre></details>';
    }
    return html;
  }

  async function runScenarioBridge() {
    if (state.bridgeRunning || state.selectedScenarioId === null) return;
    var idRaw = state.selectedScenarioId;
    var scenarioId = isNaN(Number(idRaw)) ? idRaw : Number(idRaw);

    var jsonRaw = el('sc-input-json') ? el('sc-input-json').value.trim() : '';
    var input = {};
    if (jsonRaw) {
      try {
        input = JSON.parse(jsonRaw);
        if (!input || typeof input !== 'object' || Array.isArray(input)) input = { value: input };
      } catch (_) {
        toast('高级 JSON 输入格式不正确，请修正后再桥接', true);
        return;
      }
    }
    var text = el('sc-input-text') ? el('sc-input-text').value.trim() : '';
    if (text) {
      input.text = text;
      if (Number(scenarioId) === 5) input.expression = text;
    }

    var wavFile = el('sc-wav-file') && el('sc-wav-file').files && el('sc-wav-file').files[0];
    state.bridgeRunning = true;
    renderScenarioDetail();
    var resultBox = el('bridge-result-box');
    if (resultBox) resultBox.innerHTML = '<div class="row"><span class="badge badge-teal">执行中</span><span class="muted small">' + (wavFile ? '正在处理音频 → 语音识别 → 场景桥接…' : '正在自动检查/安装官方插件并执行场景步骤…') + '</span></div>';

    try {
      if (wavFile) {
        var dataUrl = await new Promise(function (resolve, reject) {
          var r = new FileReader();
          r.onload = function () { resolve(String(r.result || '')); };
          r.onerror = function () { reject(new Error('读取音频文件失败')); };
          r.readAsDataURL(wavFile);
        });
        var b64 = dataUrl.indexOf(',') >= 0 ? dataUrl.split(',')[1] : dataUrl;
        input.audioBase64 = b64;
        input.format = 'wav';
        // Browser file has no server path: transcribe first, pass text + audioTranscript into bridge input
        try {
          var asr = await invokeSpeechTranscribe(b64);
          var transcript = extractTranscript(asr).trim();
          if (transcript) {
            input.audioTranscript = transcript;
            if (!input.text || !String(input.text).trim()) input.text = transcript;
          }
        } catch (asrErr) {
          toast('语音识别未就绪，已附带 audioBase64 继续走场景桥接', true);
        }
      }

      var d = await api('/v1/scenarios/bridge', {
        method: 'POST',
        body: { scenarioId: scenarioId, input: input, autoEnsurePlugins: true },
        timeoutMs: 240000,
      });
      state.bridgeResult = d || {};
    } catch (e) {
      state.bridgeResult = { error: e.message || String(e) };
    } finally {
      state.bridgeRunning = false;
      if (state.tab === 'scenarios' && String(state.selectedScenarioId) === String(idRaw)) {
        renderScenarioDetail();
        loadScenarioRuns();
      }
    }
  }

  async function loadScenarioRuns() {
    var box = el('scenario-runs-box');
    try {
      var d = await api('/v1/scenarios/runs', { timeoutMs: 12000 });
      state.runs = (d && (d.runs || d.items)) || [];
    } catch (_) { /* keep previous */ }
    if (!box) return;
    if (!state.runs.length) {
      box.innerHTML = '<div class="muted small">暂无运行历史</div>';
      return;
    }
    box.innerHTML = '<div class="stack">' + state.runs.slice(0, 12).map(function (r, idx) {
      var sid = r.scenarioId || r.id || '';
      var mode = r.bridgeMode || (r.summary && r.summary.bridgeMode) || r.status || '';
      return '<button type="button" class="btn btn-ghost" style="justify-content:space-between;text-align:left;height:auto;min-height:48px" data-run-idx="' + idx + '">' +
        '<span style="min-width:0"><strong>#' + esc(sid) + '</strong> ' + esc(shortText(r.title || r.goal || '', 20)) + '</span>' +
        '<span class="badge ' + (mode === 'autonomous_full' ? 'badge-green' : 'badge-amber') + '">' + esc(shortText(mode, 24)) + '</span></button>';
    }).join('') + '</div>';
    box.querySelectorAll('[data-run-idx]').forEach(function (b) {
      b.addEventListener('click', function () {
        var r = state.runs[Number(b.getAttribute('data-run-idx'))];
        if (!r) return;
        openSheet('<div class="row-between mb12"><h3 class="card-title" style="margin:0">运行 Trace 回放</h3><button type="button" class="btn btn-sm btn-ghost" id="btn-close-sheet-x">关闭</button></div>' +
          renderBridgeResultInner(r) +
          '<details class="raw-json"><summary>原始运行记录</summary><pre class="raw-pre">' + esc(JSON.stringify(r, null, 2)) + '</pre></details>');
        el('btn-close-sheet-x').addEventListener('click', closeSheet);
      });
    });
  }

  // ---------------- 3. Approvals & Inbox ----------------
  async function loadApprovals() {
    try {
      var d = await api('/v1/approvals', { timeoutMs: 10000 });
      state.approvals = (d && (d.items || d.approvals)) || [];
      state.approvalsLoaded = true;
    } catch (_) { /* offline keep old */ }
    updateNavBadges();
    if (state.tab === 'approvals') renderApprovalsListOnly();
  }

  async function loadInbox() {
    try {
      var d = await api('/v1/display/inbox', { timeoutMs: 10000 });
      state.inbox = (d && (d.inbox || d.items)) || [];
    } catch (_) { /* offline keep old */ }
    if (state.tab === 'approvals') renderInboxOnly();
  }

  function renderApprovals() {
    var root = el('view-root');
    root.innerHTML =
      '<div class="page-head"><div><h2 class="page-title">审批与消息</h2><p class="page-subtitle">高风险操作由你授权后才会执行</p></div>' +
      '<button type="button" class="btn btn-sm btn-ghost" id="btn-refresh-approvals">刷新</button></div>' +
      '<div id="approvals-list-box"></div>' +
      '<div class="card mt12"><div class="card-title"><span>未读与通知收件箱</span><button type="button" class="btn btn-sm btn-secondary" id="btn-mark-all-read">全部已读</button></div>' +
      '<div id="inbox-box"></div></div>';
    el('btn-refresh-approvals').addEventListener('click', function () { loadApprovals(); loadInbox(); });
    el('btn-mark-all-read').addEventListener('click', async function () {
      try {
        await api('/v1/display/mark-read', { method: 'POST', body: { all: true } });
        toast('已全部标记为已读');
        loadInbox();
      } catch (e) { toast(e.message || '操作失败', true); }
    });
    renderApprovalsListOnly();
    renderInboxOnly();
  }

  function renderApprovalsListOnly() {
    var box = el('approvals-list-box');
    if (!box) return;
    var items = state.approvals || [];
    if (!items.length) {
      box.innerHTML = '<div class="card muted" style="text-align:center;padding:30px">✅ 当前没有待处理的审批请求</div>';
      return;
    }
    box.innerHTML = items.map(function (it) {
      var taskId = String(it.taskId || it.id || '');
      var busy = !!state.busyApprovals[taskId];
      var perm = it.permissionRequest || {};
      var risk = it.risk || it.riskReason || perm.risk || perm.riskClass || perm.reason || it.reason || '该操作涉及外部写入或敏感权限，请确认目标与范围。';
      var target = it.goal || it.title || perm.action || perm.target || it.capabilityId || '审批任务';
      return '<div class="card">' +
        '<div class="row-between mb8"><span class="badge badge-amber">待授权</span><span class="muted small">' + esc(shortText(taskId, 18)) + '</span></div>' +
        '<div style="font-weight:700;font-size:15.5px">' + esc(target) + '</div>' +
        (it.capabilityId ? '<div class="small muted mt8">能力：' + esc(it.capabilityId) + '</div>' : '') +
        '<div class="card mt8" style="background:var(--card-elev);box-shadow:none;padding:10px;margin-bottom:10px;font-size:12.5px"><strong>风险说明：</strong>' + esc(typeof risk === 'string' ? risk : JSON.stringify(risk)) + '</div>' +
        '<div class="grid grid-2">' +
          '<button type="button" class="btn btn-primary" data-appr="' + esc(taskId) + '" data-dec="approve_once"' + (busy ? ' disabled' : '') + '>批准一次</button>' +
          '<button type="button" class="btn btn-accent" data-appr="' + esc(taskId) + '" data-dec="approve_task"' + (busy ? ' disabled' : '') + '>批准本次会话</button>' +
          '<button type="button" class="btn btn-secondary" data-appr="' + esc(taskId) + '" data-dec="approve_persistent"' + (busy ? ' disabled' : '') + '>批准持久规则</button>' +
          '<button type="button" class="btn btn-danger" data-appr="' + esc(taskId) + '" data-dec="deny"' + (busy ? ' disabled' : '') + '>拒绝</button>' +
        '</div>' +
        (busy ? '<div class="muted small mt8">正在提交审批决定，请勿重复点击…</div>' : '') +
      '</div>';
    }).join('');

    box.querySelectorAll('[data-appr]').forEach(function (b) {
      b.addEventListener('click', async function () {
        var taskId = b.getAttribute('data-appr');
        var decision = b.getAttribute('data-dec');
        if (state.busyApprovals[taskId]) return;
        state.busyApprovals[taskId] = true;
        renderApprovalsListOnly();
        try {
          var res = await api('/v1/approvals/resolve', { method: 'POST', body: { taskId: taskId, decision: decision }, timeoutMs: 60000 });
          var label = decision === 'deny' ? '已拒绝该请求' : '已批准，任务状态：' + ((res && res.status) || '已提交');
          toast(label);
          try { localStorage.setItem('pig_last_approval_decision', JSON.stringify({ taskId: taskId, decision: decision, at: Date.now() })); } catch (_) {}
          loadInbox();
        } catch (e) {
          toast('审批失败：' + (e.message || String(e)), true);
        } finally {
          delete state.busyApprovals[taskId];
          loadApprovals();
        }
      });
    });
  }

  function renderInboxOnly() {
    var box = el('inbox-box');
    if (!box) return;
    var items = state.inbox || [];
    if (!items.length) {
      box.innerHTML = '<div class="muted small">收件箱为空</div>';
      return;
    }
    box.innerHTML = items.slice(0, 40).map(function (m) {
      var id = String(m.notificationId || m.id || '');
      var unread = !(m.read === true || m.readAt || m.isRead === true);
      return '<div class="card inbox-item' + (unread ? ' unread' : '') + '" style="margin-bottom:10px;padding:12px">' +
        '<div class="row-between"><strong style="font-size:14px">' + esc(m.title || m.subject || 'PIG 通知') + '</strong>' +
          (unread ? '<button type="button" class="btn btn-sm btn-ghost" data-mark-read="' + esc(id) + '">标为已读</button>' : '<span class="badge badge-gray">已读</span>') + '</div>' +
        '<div class="small mt8" style="white-space:pre-wrap">' + esc(m.body || m.text || m.message || m.summary || '') + '</div>' +
        '<div class="muted small mt8">' + esc(fmtTime(m.createdAt || m.timestamp || m.ts)) + '</div>' +
      '</div>';
    }).join('');
    box.querySelectorAll('[data-mark-read]').forEach(function (b) {
      b.addEventListener('click', async function () {
        try {
          await api('/v1/display/mark-read', { method: 'POST', body: { notificationId: b.getAttribute('data-mark-read') } });
          loadInbox();
        } catch (e) { toast(e.message || '操作失败', true); }
      });
    });
  }

  // ---------------- 4. Ecosystem (Official Plugins + Cores) ----------------
  function pluginStatusInfo(p) {
    if (p.running || p.status === 'running' || (p.installed && p.enabled)) return { cls: 'badge-green', text: p.running === false ? '已安装·启用中' : '运行中' };
    if (p.installed || p.status === 'installed' || p.status === 'disabled') return { cls: 'badge-purple', text: p.enabled === false ? '已安装·未启用' : '已安装' };
    return { cls: 'badge-gray', text: '未安装' };
  }

  function extractConfigFields(p) {
    var fields = [];
    var schema = p.configSchema || (p.manifest && p.manifest.configSchema);
    var cfg = p.config || p.configValues || p.settings || {};
    var statusMap = p.configStatus || p.configState || {};
    if (schema && Array.isArray(schema.fields)) {
      schema.fields.forEach(function (f) {
        var key = f.key || f.name || f.id;
        if (!key) return;
        var isSecret = f.secret === true || f.type === 'secret' || f.format === 'password';
        fields.push({
          key: String(key),
          label: f.label || f.title || key,
          secret: isSecret,
          isSet: !!(f.isSet || statusMap[key]),
          value: isSecret ? '' : (f.value !== undefined ? f.value : (cfg[key] !== undefined ? cfg[key] : (f.default !== undefined ? f.default : ''))),
        });
      });
    } else if (schema && schema.properties && typeof schema.properties === 'object') {
      Object.keys(schema.properties).forEach(function (key) {
        var spec = schema.properties[key] || {};
        var isSecret = spec.secret === true || spec.type === 'secret' || spec.format === 'password' || spec['x-secret'] === true || /token|secret|password|app_secret/i.test(key);
        fields.push({
          key: key,
          label: spec.title || spec.description || key,
          secret: isSecret,
          isSet: !!(spec.isSet || statusMap[key]),
          value: isSecret ? '' : (cfg[key] !== undefined ? cfg[key] : (spec.default !== undefined ? spec.default : '')),
        });
      });
    }
    return fields;
  }

  async function loadPlugins() {
    state.pluginsLoading = true;
    try {
      var d = await api('/v1/plugins/catalog', { timeoutMs: 15000 });
      state.plugins = (d && (d.plugins || d.items)) || [];
      persistOfflineCache();
    } catch (e) {
      if (e.code !== 'PIG_UNAUTHENTICATED') toast(e.message || '插件目录加载失败（保留缓存）', true);
    } finally {
      state.pluginsLoading = false;
      if (state.tab === 'ecosystem') renderEcosystemBody();
    }
  }

  function renderEcosystem() {
    var root = el('view-root');
    root.innerHTML =
      '<div class="page-head"><div><h2 class="page-title">官方插件与 Core 生态</h2><p class="page-subtitle">能力全部由后端实时目录提供，不硬编码</p></div>' +
      '<button type="button" class="btn btn-sm btn-ghost" id="btn-refresh-eco">刷新</button></div>' +
      '<div class="seg-control mb12"><button type="button" class="seg-btn" data-eco-sub="plugins">官方插件</button><button type="button" class="seg-btn" data-eco-sub="cores">Core 概览</button></div>' +
      '<div id="eco-body"></div>';
    root.querySelectorAll('[data-eco-sub]').forEach(function (b) {
      b.addEventListener('click', function () {
        state.ecoSub = b.getAttribute('data-eco-sub');
        renderEcosystem();
        if (state.ecoSub === 'plugins') loadPlugins(); else loadCores();
      });
    });
    el('btn-refresh-eco').addEventListener('click', function () {
      if (state.ecoSub === 'plugins') loadPlugins(); else loadCores();
    });
    renderEcosystemBody();
  }

  function renderEcosystemBody() {
    var root = el('view-root');
    root.querySelectorAll('[data-eco-sub]').forEach(function (b) {
      b.classList.toggle('active', b.getAttribute('data-eco-sub') === state.ecoSub);
    });
    var box = el('eco-body');
    if (!box) return;

    if (state.ecoSub === 'cores') {
      if (state.coresLoading && !state.cores.length) { box.innerHTML = '<div class="muted">正在加载 18 个 Core 状态…</div>'; return; }
      if (!state.cores.length) { box.innerHTML = '<div class="card muted">暂无 Core 数据，点击右上角刷新重试。</div>'; return; }
      box.innerHTML = '<div class="grid grid-cores">' + state.cores.map(function (c, i) {
        var id = c.coreId || c.entry || c.id || String(i);
        var active = c.status === 'active' || c.instantiated === true || c.active === true;
        return '<div class="card core-card" data-core-idx="' + i + '">' +
          '<div class="row-between"><strong style="font-size:14px">' + esc(c.name || id) + '</strong><span class="badge ' + (active ? 'badge-green' : 'badge-gray') + '">' + (active ? 'active' : '未激活') + '</span></div>' +
          '<div class="small muted mt8"><span class="core-dot ' + (active ? 'active' : '') + '"></span>' + (c.instantiated ? '已实例化' : '未实例化') + '</div>' +
          '<div class="small muted mt8">' + esc(shortText(c.note || c.description || '', 56)) + '</div>' +
        '</div>';
      }).join('') + '</div>';
      box.querySelectorAll('[data-core-idx]').forEach(function (card) {
        card.addEventListener('click', function () { openCoreInspect(state.cores[Number(card.getAttribute('data-core-idx'))]); });
      });
      return;
    }

    // Official plugins
    if (state.pluginsLoading && !state.plugins.length) {
      box.innerHTML = '<div class="muted">正在拉取官方插件目录…</div>';
      return;
    }
    if (!state.plugins.length) {
      box.innerHTML = '<div class="card muted">暂无官方插件目录数据（若后端尚未挂载目录接口或离线，可稍后刷新）。</div>';
      return;
    }

    box.innerHTML = '<div class="grid grid-eco" style="grid-template-columns:repeat(auto-fill,minmax(min(100%,330px),1fr))">' + state.plugins.map(function (p, idx) {
      var pluginId = String(p.pluginId || p.id || p.name || ('plugin-' + idx));
      var st = pluginStatusInfo(p);
      var caps = p.capabilities || p.capabilityIds || p.providedCapabilities || [];
      if (!Array.isArray(caps)) caps = [];
      var models = p.models || p.sharedModels || [];
      if (!Array.isArray(models)) models = [];
      var isInstalled = !!(p.installed || p.status === 'running' || p.status === 'installed' || p.status === 'disabled');
      var isRunning = !!(p.running || p.status === 'running' || (isInstalled && p.enabled !== false));
      var busy = !!state.pluginBusy[pluginId];

      var modelTags = models.map(function (m) {
        var label = typeof m === 'string' ? m : String(m.label || m.name || m.modelId || JSON.stringify(m));
        return '<div class="badge badge-teal" style="margin:2px 4px 2px 0">模型共享：' + esc(label) + '</div>';
      }).join('');
      var joinedModelText = JSON.stringify(models) + ' ' + pluginId + ' ' + (p.description || '');
      if (/voice|speech|asr|tts|sherpa|语音/i.test(joinedModelText)) {
        modelTags += '<div class="small muted mt8">统一语音模型：同时支撑语音输入 / 通话 / 转写</div>';
      }

      var fields = extractConfigFields(p);
      var showConfig = !!state.openPluginConfig[pluginId];
      var cfgHtml = '';
      if (showConfig) {
        if (!fields.length) {
          cfgHtml = '<div class="card mt12" style="background:var(--input-bg);box-shadow:none"><div class="muted small">该插件声明了 configSchema，但未解析到字段；可直接在 JSON 中配置。</div><textarea class="code mono-input mt8" rows="3" data-cfg-json="' + esc(pluginId) + '" placeholder=\'{"key":"value"}\'></textarea><button type="button" class="btn btn-sm btn-primary btn-block mt8" data-save-cfg-json="' + esc(pluginId) + '">保存配置</button></div>';
        } else {
          cfgHtml = '<div class="card mt12" style="background:var(--input-bg);box-shadow:none"><div class="small mb8" style="font-weight:700">插件参数配置</div><div class="stack-form">' +
            fields.map(function (f, fi) {
              var ph = f.secret ? (f.isSet ? '已配置（输入以更新）' : '请输入 ' + f.key) : '';
              var val = f.secret ? '' : String(f.value === undefined || f.value === null ? '' : (typeof f.value === 'object' ? JSON.stringify(f.value) : f.value));
              return '<label class="field" style="font-size:12.5px"><span>' + esc(f.label) + (f.secret ? ' 🔒' : '') + '</span>' +
                '<input type="' + (f.secret ? 'password' : 'text') + '" data-cfg-field="' + esc(pluginId) + '" data-field-key="' + esc(f.key) + '" data-secret="' + (f.secret ? '1' : '0') + '" data-idx="' + fi + '" value="' + esc(val) + '" placeholder="' + esc(ph) + '" autocomplete="off"></label>';
            }).join('') +
            '<button type="button" class="btn btn-primary btn-block" data-save-cfg="' + esc(pluginId) + '"' + (busy ? ' disabled' : '') + '>保存配置</button>' +
          '</div></div>';
        }
      }

      var testHtml = buildPluginTestHtml(p, pluginId, isInstalled);

      return '<div class="card" data-plugin-card="' + esc(pluginId) + '">' +
        '<div class="row-between"><strong style="font-size:15.5px">' + esc(p.name || p.title || pluginId) + '</strong><span class="badge ' + st.cls + '">' + st.text + '</span></div>' +
        '<div class="row mt8"><span class="badge badge-purple">official_plugin</span>' + (p.version ? '<span class="badge">v' + esc(p.version) + '</span>' : '') + '</div>' +
        '<p class="small muted mt8">' + esc(shortText(p.description || p.summary || '', 120)) + '</p>' +
        (modelTags ? '<div class="mt8">' + modelTags + '</div>' : '') +
        (caps.length ? '<div class="mt8">' + caps.slice(0, 12).map(function (c) { return '<span class="cap-chip">' + esc(typeof c === 'string' ? c : (c.capabilityId || c.id || JSON.stringify(c))) + '</span>'; }).join('') + '</div>' : '') +
        '<div class="row mt12">' +
          (!isInstalled
            ? '<button type="button" class="btn btn-sm btn-primary" data-pl-act="install" data-plugin-id="' + esc(pluginId) + '"' + (busy ? ' disabled' : '') + '>安装官方插件</button>'
            : (isRunning
              ? '<button type="button" class="btn btn-sm btn-ghost" data-pl-act="disable" data-plugin-id="' + esc(pluginId) + '"' + (busy ? ' disabled' : '') + '>禁用</button>'
              : '<button type="button" class="btn btn-sm btn-accent" data-pl-act="enable" data-plugin-id="' + esc(pluginId) + '"' + (busy ? ' disabled' : '') + '>启用</button>')) +
          ((fields.length || p.configSchema) ? '<button type="button" class="btn btn-sm btn-outline" data-pl-cfg="' + esc(pluginId) + '">' + (showConfig ? '收起配置' : '配置') + '</button>' : '') +
        '</div>' +
        cfgHtml +
        testHtml +
      '</div>';
    }).join('') + '</div>';

    box.querySelectorAll('[data-pl-act]').forEach(function (b) {
      b.addEventListener('click', function () {
        pluginAction(b.getAttribute('data-plugin-id'), b.getAttribute('data-pl-act'));
      });
    });
    box.querySelectorAll('[data-pl-cfg]').forEach(function (b) {
      b.addEventListener('click', function () {
        var pid = b.getAttribute('data-pl-cfg');
        state.openPluginConfig[pid] = !state.openPluginConfig[pid];
        renderEcosystemBody();
      });
    });
    box.querySelectorAll('[data-save-cfg]').forEach(function (b) {
      b.addEventListener('click', function () { savePluginConfig(b.getAttribute('data-save-cfg'), false); });
    });
    box.querySelectorAll('[data-save-cfg-json]').forEach(function (b) {
      b.addEventListener('click', function () { savePluginConfig(b.getAttribute('data-save-cfg-json'), true); });
    });
    box.querySelectorAll('[data-pl-test]').forEach(function (b) {
      b.addEventListener('click', function () {
        var pid = b.getAttribute('data-pl-test');
        var kind = b.getAttribute('data-test-kind');
        if (kind === 'voice') runPluginVoiceTest(pid);
        else runPluginCapabilityTest(pid, kind);
      });
    });
  }

  function buildPluginTestHtml(p, pluginId, isInstalled) {
    var text = (pluginId + ' ' + (p.name || '') + ' ' + (p.description || '')).toLowerCase();
    var result = state.pluginTestResults[pluginId];
    var html = '<div class="card mt12" style="background:var(--input-bg);box-shadow:none;padding:12px"><div class="small" style="font-weight:700">小体验区</div>';
    if (text.indexOf('voice') >= 0 || text.indexOf('speech') >= 0 || text.indexOf('asr') >= 0 || text.indexOf('语音') >= 0) {
      html += '<button type="button" class="btn btn-sm btn-secondary btn-block mt8" data-pl-test="' + esc(pluginId) + '" data-test-kind="voice"' + (state.pluginTestBusy[pluginId] ? ' disabled' : '') + '>🎤 语音输入测试</button>';
    }
    if (text.indexOf('feishu') >= 0 || text.indexOf('lark') >= 0 || text.indexOf('飞书') >= 0) {
      html += '<button type="button" class="btn btn-sm btn-secondary btn-block mt8" data-pl-test="' + esc(pluginId) + '" data-test-kind="feishu"' + (state.pluginTestBusy[pluginId] ? ' disabled' : '') + '>飞书连通状态检查</button>';
      if (!isInstalled) html += '<div class="muted small mt8">请先安装并配置飞书插件后再检查连通性。</div>';
    }
    if (html === '<div class="card mt12" style="background:var(--input-bg);box-shadow:none;padding:12px"><div class="small" style="font-weight:700">小体验区</div>') {
      return '';
    }
    if (result) html += '<div class="small mt8" style="word-break:break-word">' + esc(result) + '</div>';
    return html + '</div>';
  }

  async function pluginAction(pluginId, action) {
    if (state.pluginBusy[pluginId]) return;
    state.pluginBusy[pluginId] = true;
    renderEcosystemBody();
    try {
      if (action === 'install') {
        await api('/v1/plugins/install', { method: 'POST', body: { pluginId: pluginId, autoEnable: true, approvedBy: 'mobile-user' }, timeoutMs: 120000 });
        toast('官方插件安装并启用成功');
      } else if (action === 'enable') {
        await api('/v1/plugins/enable', { method: 'POST', body: { pluginId: pluginId, approvedBy: 'mobile-user' }, timeoutMs: 60000 });
        toast('插件已启用');
      } else if (action === 'disable') {
        await api('/v1/plugins/disable', { method: 'POST', body: { pluginId: pluginId, approvedBy: 'mobile-user' }, timeoutMs: 60000 });
        toast('插件已禁用');
      }
    } catch (e) {
      toast('操作失败：' + (e.message || String(e)), true);
    } finally {
      state.pluginBusy[pluginId] = false;
      loadPlugins();
    }
  }

  async function savePluginConfig(pluginId, useJson) {
    var config = {};
    if (useJson) {
      var ta = null;
      document.querySelectorAll('[data-cfg-json]').forEach(function (n) {
        if (n.getAttribute('data-cfg-json') === pluginId) ta = n;
      });
      if (!ta) { toast('找不到配置输入框', true); return; }
      try { config = JSON.parse(ta.value || '{}'); } catch (_) { toast('配置 JSON 格式错误', true); return; }
    } else {
      var inputs = [];
      document.querySelectorAll('[data-cfg-field]').forEach(function (n) {
        if (n.getAttribute('data-cfg-field') === pluginId) inputs.push(n);
      });
      inputs.forEach(function (inp) {
        var k = inp.getAttribute('data-field-key');
        var secret = inp.getAttribute('data-secret') === '1';
        var v = inp.value;
        if (secret && !v) return; // don't overwrite stored secret with empty
        if (!secret && v === '' && inp.placeholder) return;
        config[k] = v;
      });
    }
    if (!Object.keys(config).length) { toast('没有需要保存的新配置项'); return; }
    try {
      await api('/v1/plugins/config', { method: 'POST', body: { pluginId: pluginId, config: config }, timeoutMs: 60000 });
      toast('插件配置已保存');
      state.openPluginConfig[pluginId] = false;
      loadPlugins();
    } catch (e) {
      toast('保存配置失败：' + (e.message || String(e)), true);
    }
  }

  async function runPluginVoiceTest(pluginId) {
    state.pluginTestResults[pluginId] = '请在对话页点击麦克风测试录音与转写（或直接在此录制 3 秒语音）…';
    renderEcosystemBody();
    // Inline quick mic recording via MediaRecorder fallback? Reuse WAV recorder on hidden context
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      state.pluginTestResults[pluginId] = '当前浏览器不支持麦克风访问。';
      renderEcosystemBody();
      return;
    }
    try {
      var stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach(function (t) { t.stop(); });
      var capsProbe = await api('/v1/capabilities', { timeoutMs: 10000 }).catch(function () { null; });
      var caps = (capsProbe && capsProbe.capabilities) || [];
      var hasAsr = caps.some(function (c) { return c.capabilityId === 'speech.transcribe'; });
      state.pluginTestResults[pluginId] = hasAsr
        ? '✅ 麦克风权限正常，speech.transcribe 已就绪。可到「对话」页切换「语音输入」录制测试。'
        : '✅ 麦克风权限正常；speech.transcribe 尚未注册，可先在场景页自动桥接补装语音插件。';
    } catch (e) {
      state.pluginTestResults[pluginId] = '麦克风测试未通过：' + (e.message || e);
    }
    renderEcosystemBody();
  }

  async function runPluginCapabilityTest(pluginId, kind) {
    state.pluginTestBusy[pluginId] = true;
    renderEcosystemBody();
    try {
      var probe = await api('/v1/capabilities', { timeoutMs: 10000 });
      var caps = (probe && probe.capabilities) || [];
      var mine = caps.filter(function (c) {
        var s = String(c.capabilityId || '');
        if (kind === 'feishu') return /feishu|lark/i.test(s);
        return false;
      });
      // Prefer status/ping/list style read capability
      mine.sort(function (a, b) {
        var score = function (x) { return /status|ping|info|list|health|check/i.test(String(x.capabilityId)) ? 0 : 1; };
        return score(a) - score(b);
      });
      if (!mine.length) {
        state.pluginTestResults[pluginId] = '未找到已注册的飞书相关能力。若尚未配置 App ID / App Secret，请先在「配置」中填写凭据并启用插件。';
      } else {
        var target = mine[0].capabilityId;
        var res = await api('/v1/capabilities/invoke', { method: 'POST', body: { capabilityId: target, input: {} }, timeoutMs: 30000 });
        state.pluginTestResults[pluginId] = '已调用 ' + target + '：' + shortText(JSON.stringify(res && res.result !== undefined ? res.result : res), 240);
      }
    } catch (e) {
      state.pluginTestResults[pluginId] = '检查未通过（若未配置凭据请先点「配置」）：' + (e.message || String(e));
    } finally {
      state.pluginTestBusy[pluginId] = false;
      renderEcosystemBody();
    }
  }

  async function loadCores() {
    state.coresLoading = true;
    try {
      var d = await api('/v1/cores/status', { timeoutMs: 15000 });
      state.cores = (d && d.cores) || [];
    } catch (e) {
      if (e.code !== 'PIG_UNAUTHENTICATED') toast(e.message || 'Core 状态加载失败', true);
    } finally {
      state.coresLoading = false;
      if (state.tab === 'ecosystem') renderEcosystemBody();
    }
  }

  async function openCoreInspect(core) {
    if (!core) return;
    var cid = String(core.entry || core.coreId || core.id || '');
    openSheet('<div class="row-between mb12"><h3 class="card-title" style="margin:0">' + esc(core.name || cid) + '</h3><button type="button" class="btn btn-sm btn-ghost" id="btn-sheet-close-core">关闭</button></div>' +
      '<div class="muted">正在检查 Core 内部状态…</div>');
    el('btn-sheet-close-core').addEventListener('click', closeSheet);
    try {
      var d = await api('/v1/cores/inspect/' + encodeURIComponent(cid), { method: 'POST', body: {}, timeoutMs: 15000 });
      var data = (d && d.inspect !== undefined) ? d.inspect : (d && d.result !== undefined ? d.result : d);
      var kvHtml = '<div class="kv-list">';
      var count = 0;
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        Object.keys(data).forEach(function (k) {
          if (k === 'ok' || count >= 14) return;
          var v = data[k];
          var txt;
          if (v === null || v === undefined || typeof v !== 'object') txt = String(v === undefined ? '-' : v);
          else if (Array.isArray(v)) txt = v.length + ' 项列表';
          else {
            var keys = Object.keys(v);
            txt = keys.slice(0, 3).map(function (kk) { return kk + ':' + shortText(typeof v[kk] === 'object' ? JSON.stringify(v[kk]) : v[kk], 18); }).join(', ') || '{}';
          }
          kvHtml += '<div class="kv-row"><span class="kv-key">' + esc(k) + '</span><span class="kv-val">' + esc(shortText(txt, 110)) + '</span></div>';
          count++;
        });
      } else {
        kvHtml += '<div class="kv-row"><span class="kv-key">结果</span><span class="kv-val">' + esc(String(data)) + '</span></div>';
      }
      kvHtml += '</div><details class="raw-json mt12"><summary>原始数据（完整 JSON）</summary><pre class="raw-pre">' + esc(JSON.stringify(data, null, 2)) + '</pre></details>';
      var btnClose = '<div class="row-between mb12"><h3 class="card-title" style="margin:0">' + esc(core.name || cid) + '</h3><button type="button" class="btn btn-sm btn-ghost" id="btn-sheet-close-core2">关闭</button></div>';
      openSheet(btnClose + kvHtml);
      el('btn-sheet-close-core2').addEventListener('click', closeSheet);
    } catch (e) {
      var closeBtn = '<div class="row-between mb12"><h3 class="card-title" style="margin:0">' + esc(core.name || cid) + '</h3><button type="button" class="btn btn-sm btn-ghost" id="btn-sheet-close-core3">关闭</button></div>';
      openSheet(closeBtn + '<div class="form-error">Core 详情拉取失败：' + esc(e.message || e) + '</div><p class="muted small mt8">' + esc(core.note || '') + '</p>');
      el('btn-sheet-close-core3').addEventListener('click', closeSheet);
    }
  }

  // ---------------- 5. Device & Scopes ----------------
  function renderDevice() {
    var root = el('view-root');
    var scopes = (state.scopes && state.scopes.length ? state.scopes : DEFAULT_SCOPES);
    var hasToken = !!state.token;

    root.innerHTML =
      '<div class="page-head"><div><h2 class="page-title">设备与权限</h2><p class="page-subtitle">令牌仅保存在本机浏览器，权限由电脑控制面板集中管理</p></div></div>' +

      '<div class="card">' +
        '<h3 class="card-title">连接节点</h3>' +
        '<div class="stack-form">' +
          '<label class="field"><span>PIG 电脑节点地址（局域网填电脑 IP，例如 http://192.168.1.5:端口）</span>' +
            '<input type="url" id="dev-base-url" value="' + esc(state.baseUrl || location.origin) + '" placeholder="http://192.168.x.x:端口"></label>' +
          '<div class="row"><button type="button" class="btn btn-secondary" id="btn-dev-save-url">保存节点地址</button>' +
          '<button type="button" class="btn btn-primary" id="btn-dev-health"' + (state.healthChecking ? ' disabled' : '') + '>测试连接（GET /health）</button></div>' +
          (state.healthStatus ? '<div class="small muted">' + esc(state.healthStatus) + '</div>' : '') +
        '</div>' +
        '<div class="kv-list mt12">' +
          '<div class="kv-row"><span class="kv-key">本设备状态</span><span class="kv-val">' + (hasToken ? '已配对（令牌已保存）' : (isLoopbackHost() ? '未配对 · 本机直连可用' : '未配对')) + '</span></div>' +
          (state.deviceId ? '<div class="kv-row"><span class="kv-key">Device ID</span><span class="kv-val" style="font-size:11px">' + esc(state.deviceId) + '</span></div>' : '') +
          '<div class="kv-row"><span class="kv-key">当前访问源</span><span class="kv-val" style="font-size:11px">' + esc(location.origin) + '</span></div>' +
        '</div>' +
        (hasToken ? '<button type="button" class="btn btn-danger btn-block mt12" id="btn-dev-clear-token">清除本机配对令牌</button>' : '') +
        '<button type="button" class="btn btn-ghost btn-block mt8" id="btn-toggle-sas-pair">' + (state.pairFormOpen ? '收起 SAS 配对' : '使用 SAS 配对（新配对 / 切换节点）') + '</button>' +
        (state.pairFormOpen
          ? '<form class="stack-form mt12" id="dev-sas-form">' +
            '<label class="field"><span>配对会话 pairingId（选填）</span><input type="text" id="dev-pair-id" placeholder="mp_…"></label>' +
            '<label class="field"><span>6 位 SAS 配对码</span><input type="text" id="dev-sas-code" class="sas-input" inputmode="numeric" maxlength="6" placeholder="000000" required></label>' +
            '<label class="field"><span>设备名称</span><input type="text" id="dev-device-name" value="' + esc(defaultDeviceName()) + '" required></label>' +
            '<button type="submit" class="btn btn-primary btn-block" id="btn-dev-pair-submit">确认配对</button>' +
          '</form>'
          : '') +
      '</div>' +

      '<div class="card">' +
        '<h3 class="card-title">权限与隐私</h3>' +
        '<div class="row">' + scopes.map(function (s) { return '<span class="badge badge-teal">' + esc(SCOPE_LABELS[s] || s) + '</span>'; }).join('') + '</div>' +
        '<p class="muted small mt8">由电脑控制面板管理，可随时撤销。' + (hasToken ? '' : '（当前未配对，以上展示默认配对权限集）') + '</p>' +
        '<div class="kv-list mt12">' +
          '<div class="kv-row"><span class="kv-key">数据流向边界</span><span class="kv-val">owned_nodes_only（仅在你自己拥有的节点之间同步，不上传第三方云）</span></div>' +
          '<div class="kv-row"><span class="kv-key">令牌存储</span><span class="kv-val">电脑端仅存 SHA-256 哈希；明文 token 仅在配对成功时返回一次</span></div>' +
        '</div>' +
        '<div class="kv-list mt12">' +
          '<div class="kv-row"><span class="kv-key">浏览器麦克风权限</span><span class="kv-val">' + esc(state.permStatus.microphone) + '</span></div>' +
          '<div class="kv-row"><span class="kv-key">浏览器摄像头权限</span><span class="kv-val">' + esc(state.permStatus.camera) + '</span></div>' +
        '</div>' +
        '<div class="row mt12"><button type="button" class="btn btn-sm btn-ghost" id="btn-req-mic">请求麦克风权限</button>' +
        '<button type="button" class="btn btn-sm btn-ghost" id="btn-req-cam">请求摄像头权限</button></div>' +
      '</div>' +

      '<div class="card">' +
        '<div class="row-between"><h3 class="card-title" style="margin:0">能源与组网</h3><button type="button" class="btn btn-sm btn-ghost" id="btn-refresh-energy">刷新</button></div>' +
        '<div id="energy-box" class="mt8">' + renderEnergyHtml() + '</div>' +
        '<div class="mt12" id="tailscale-box">' + renderTailscaleHtml() + '</div>' +
      '</div>';

    el('btn-dev-save-url').addEventListener('click', function () {
      var url = el('dev-base-url').value.trim().replace(/\/+$/, '');
      if (url === location.origin) url = '';
      state.baseUrl = url;
      localStorage.setItem(LS.baseUrl, url);
      toast('节点地址已保存：' + (url || location.origin));
    });
    el('btn-dev-health').addEventListener('click', testDeviceHealth);
    var clearBtn = el('btn-dev-clear-token');
    if (clearBtn) clearBtn.addEventListener('click', function () {
      saveSessionInfo('', '', [], state.baseUrl);
      toast('本机配对令牌已清除');
      renderDevice();
    });
    el('btn-toggle-sas-pair').addEventListener('click', function () {
      state.pairFormOpen = !state.pairFormOpen;
      renderDevice();
    });
    var sasForm = el('dev-sas-form');
    if (sasForm) {
      el('dev-sas-code').addEventListener('input', function (e) { e.target.value = e.target.value.replace(/\D/g, '').slice(0, 6); });
      sasForm.addEventListener('submit', async function (e) {
        e.preventDefault();
        var btn = el('btn-dev-pair-submit');
        btn.disabled = true;
        btn.textContent = '配对中…';
        try {
          // Save typed node address too before pairing
          var baseTyped = el('dev-base-url').value.trim();
          await confirmPairingRequest({
            baseUrl: baseTyped,
            pairingId: el('dev-pair-id').value,
            sasCode: el('dev-sas-code').value,
            deviceName: el('dev-device-name').value,
          });
          state.pairFormOpen = false;
          toast('SAS 配对成功，令牌与权限已更新');
          renderDevice();
          loadDeviceExtras();
        } catch (err) {
          toast(err.message || '配对失败', true);
          btn.disabled = false;
          btn.textContent = '确认配对';
        }
      });
    }

    el('btn-req-mic').addEventListener('click', function () { requestMediaPermission('microphone'); });
    el('btn-req-cam').addEventListener('click', function () { requestMediaPermission('camera'); });
    el('btn-refresh-energy').addEventListener('click', loadDeviceExtras);
  }

  async function testDeviceHealth() {
    state.healthChecking = true;
    var baseDraft = el('dev-base-url') ? el('dev-base-url').value.trim() : '';
    state.healthStatus = '正在测试连接…';
    renderDevice();
    var base = (baseDraft || location.origin).replace(/\/+$/, '');
    try {
      var ctrl = new AbortController();
      var t = setTimeout(function () { ctrl.abort(); }, 8000);
      var res = await fetch(base + '/health', { headers: state.token ? { Authorization: 'Bearer ' + state.token } : {}, signal: ctrl.signal });
      clearTimeout(t);
      var data = await res.json().catch(function () { return {}; });
      state.online = res.ok;
      state.offlineMode = !res.ok;
      state.nodeName = (data && (data.nodeName || data.nodeId)) || 'PIG 节点';
      state.healthStatus = res.ok ? '✅ 连接正常（' + (data.status || 'ok') + '）' : ('HTTP ' + res.status + '：节点可达但健康检查异常');
    } catch (e) {
      state.online = false;
      state.healthStatus = '❌ 连接失败：无法访问 ' + base + '/health（请确认手机与电脑同一局域网且地址端口正确）';
    } finally {
      state.healthChecking = false;
      updateStatusChrome();
      if (state.tab === 'device') renderDevice();
    }
  }

  async function queryBrowserPermissions() {
    var p = navigator.permissions;
    async function q(name) {
      if (!p || !p.query) return '浏览器不支持权限查询（可直接点下方按钮授权）';
      try {
        var st = await p.query({ name: name });
        var map = { granted: '已授权', denied: '已拒绝（需去系统设置开启）', prompt: '未请求 / 每次询问' };
        return map[st.state] || st.state;
      } catch (_) { return '暂不支持查询（可直接点下方按钮请求授权）'; }
    }
    state.permStatus.microphone = await q('microphone');
    state.permStatus.camera = await q('camera');
    if (state.tab === 'device') {
      // Only re-render permission card values without resetting energy forms: simple targeted update via full render is fine on entry
      var rows = document.querySelectorAll('#view-root .kv-row');
      rows.forEach(function (r) {
        var k = r.querySelector('.kv-key');
        var v = r.querySelector('.kv-val');
        if (!k || !v) return;
        if (k.textContent.indexOf('浏览器麦克风') >= 0) v.textContent = state.permStatus.microphone;
        if (k.textContent.indexOf('浏览器摄像头') >= 0) v.textContent = state.permStatus.camera;
      });
    }
  }

  async function requestMediaPermission(kind) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      toast('当前浏览器环境不支持直接请求媒体权限', true);
      return;
    }
    var constraints = kind === 'microphone' ? { audio: true } : { video: true };
    try {
      var s = await navigator.mediaDevices.getUserMedia(constraints);
      s.getTracks().forEach(function (t) { t.stop(); });
      toast((kind === 'microphone' ? '麦克风' : '摄像头') + '授权成功');
    } catch (e) {
      toast('授权失败：' + ((e && e.name) || e), true);
    }
    queryBrowserPermissions();
  }

  function renderEnergyHtml() {
    if (state.energyLoading) return '<div class="muted small">正在读取电源状态…</div>';
    if (state.energyError) return '<div class="muted small">能源信息暂不可用：' + esc(state.energyError) + '</div>';
    var en = state.energy;
    if (!en) return '<div class="muted small">暂无能源快照</div>';
    var snap = en.power || en.snapshot || en;
    var src = snap.powerSource || snap.power_source || 'unknown';
    var srcText = src === 'ac' || src === 'mains' ? '外接电源（AC）' : (src === 'battery' ? '电池供电' : src);

    var battVal = null;
    var quality = snap.quality || 'unknown';
    var bp = snap.batteryPercent;
    if (bp && typeof bp === 'object') {
      if (bp.value !== undefined && bp.value !== null) battVal = Number(bp.value);
      quality = (bp.meta && bp.meta.quality) || quality || 'unknown';
    } else if (typeof bp === 'number') battVal = bp;
    else if (typeof snap.socPercent === 'number') { battVal = snap.socPercent; quality = snap.batteryQuality || quality || 'measured'; }

    var battText = (battVal !== null && !isNaN(battVal) && quality !== 'unknown') ? (Math.round(battVal) + '%') : '未上报 / 未知';
    var qualityText = quality === 'measured' ? '实测测量' : (quality === 'estimated' ? '估算' : 'unknown（不伪造百分比）');

    return '<div class="kv-list">' +
      '<div class="kv-row"><span class="kv-key">供电来源</span><span class="kv-val">' + esc(srcText) + '</span></div>' +
      '<div class="kv-row"><span class="kv-key">电量</span><span class="kv-val">' + esc(battText) + '</span></div>' +
      '<div class="kv-row"><span class="kv-key">标注质量</span><span class="kv-val">' + esc(qualityText) + '</span></div>' +
      (snap.capacityLevel ? '<div class="kv-row"><span class="kv-key">容量档位</span><span class="kv-val">' + esc(snap.capacityLevel) + '</span></div>' : '') +
      '</div>';
  }

  function renderTailscaleHtml() {
    if (state.tailscaleLoading) return '<div class="muted small">正在探测 Tailscale（8s 超时保护）…</div>';
    if (state.tailscaleError || !state.tailscale) return '<div class="row-between"><span class="muted small">' + esc(state.tailscaleError || 'Tailscale 未安装或未开启') + '</span><span class="badge badge-gray">组网可选</span></div>';
    var ts = state.tailscale;
    if (ts.installed === false || ts.ok === false) {
      return '<div class="muted small">Tailscale 未安装或未开启' + (ts.guidance ? '：' + esc(shortText(ts.guidance, 80)) : '') + '</div>';
    }
    var ips = Array.isArray(ts.selfIps) && ts.selfIps.length ? ts.selfIps.join(', ') : '';
    var peers = Array.isArray(ts.peers) ? ts.peers.length : (ts.peersCount || 0);
    return '<div class="kv-list">' +
      '<div class="kv-row"><span class="kv-key">Tailscale 组网</span><span class="kv-val">' + (ts.running === false ? '已安装未运行' : '运行中') + '</span></div>' +
      (ips ? '<div class="kv-row"><span class="kv-key">虚拟内网 IP</span><span class="kv-val">' + esc(ips) + '</span></div>' : '') +
      '<div class="kv-row"><span class="kv-key">组网节点数</span><span class="kv-val">' + esc(String(peers)) + '</span></div>' +
    '</div>';
  }

  async function loadDeviceExtras() {
    queryBrowserPermissions();
    state.energyLoading = true;
    state.tailscaleLoading = true;
    state.energyError = '';
    state.tailscaleError = '';

    var eBox = el('energy-box');
    var tBox = el('tailscale-box');
    if (eBox) eBox.innerHTML = renderEnergyHtml();
    if (tBox) tBox.innerHTML = renderTailscaleHtml();

    api('/v1/energy', { timeoutMs: 10000 }).then(function (d) {
      state.energy = d;
      state.energyLoading = false;
      var b = el('energy-box');
      if (b) b.innerHTML = renderEnergyHtml();
    }).catch(function (e) {
      state.energyLoading = false;
      state.energyError = (e && e.code === 'PIG_UNAUTHENTICATED') ? '需要配对授权' : '接口暂不可达';
      var b = el('energy-box');
      if (b) b.innerHTML = renderEnergyHtml();
    });

    api('/v1/remote/tailscale', { timeoutMs: 8000 }).then(function (d) {
      state.tailscale = d;
      state.tailscaleLoading = false;
      state.tailscaleError = d && d.installed === false ? 'Tailscale 未安装或未开启' : '';
      var b = el('tailscale-box');
      if (b) b.innerHTML = renderTailscaleHtml();
    }).catch(function () {
      state.tailscaleLoading = false;
      state.tailscale = null;
      state.tailscaleError = 'Tailscale 未安装或未开启';
      var b = el('tailscale-box');
      if (b) b.innerHTML = renderTailscaleHtml();
    });
  }

  // ---------------- Boot ----------------
  function boot() {
    setTimeout(loadPcPetSkin, 600);
    setInterval(loadPcPetSkin, 20000);
    bindStaticChrome();
    el('pair-device-name').value = defaultDeviceName();
    el('pair-base-url').value = state.baseUrl || location.origin;
    updateStatusChrome();
    renderNav();
    renderTab();
    loadApprovals();
    loadInbox();

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('./sw.js', { scope: '/mobile/' }).catch(function () { /* non-secure context or unsupported WebView */ });
    }

    // Gentle badge refresh when visible
    setInterval(function () {
      if (!document.hidden && !state.recording && state.tab !== 'approvals') loadApprovals();
    }, 30000);

    // Initial unauthenticated guard if token invalid; loopback works without pairing
    api('/health', { timeoutMs: 8000 }).then(function (d) {
      if (d) {
        state.nodeName = d.nodeName || d.nodeId || state.nodeName;
        if (d.nodeId) state.nodeName = String(d.nodeId).slice(0, 24);
      }
      updateStatusChrome();
    }).catch(function () { /* silent; api() handles auth/network state */ });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
