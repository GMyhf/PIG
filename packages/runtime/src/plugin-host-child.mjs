// Pure JS ESM child-process host for official/external PIG plugin sandbox (P0-3 / P0-4).
// Runs one plugin per long-lived OS child process with advanced IPC serialization.
// The script receives ONLY a narrowed RPC `ctx` proxy: no main-process object references.

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

// Keep stdout clean for any non-IPC consumers; route console.log to stderr.
const origConsoleLog = console.log.bind(console);
console.log = (...args) => {
  try {
    process.stderr.write(args.map((a) => (typeof a === 'string' ? a : safeJson(a))).join(' ') + '\n');
  } catch { /* ignore */ }
};

function safeJson(v) {
  try { return JSON.stringify(v); } catch { return String(v); }
}

const activeControllers = new Map();
const scriptModules = new Map();
const modelsCache = new Map();
const pendingMainRpc = new Map();
const nsProxyCache = new Map();
let topFnCache = new Map();

let rpcSeq = 0;
let shuttingDown = false;
let initialized = false;

const state = {
  pluginId: process.env.PIG_PLUGIN_ID || '',
  pluginDir: process.env.PIG_PLUGIN_DIR || '',
  nodeId: process.env.PIG_NODE_ID || 'local',
  manifest: {},
  baseConfig: {},
  serviceSurface: { namespaces: {}, functions: [] },
  entryPath: '',
  hasEntry: false,
  entryMod: null,
  entryError: undefined,
  servicesProxy: null,
  syncMethodSet: new Set(),
};

// Minimal helper used ONLY to bridge synchronous host functions (e.g. DataCore.createObject)
// when a plugin script reads the return value synchronously without `await`. The child blocks on
// a short-lived helper process; the parent's event loop serves the loopback HTTP request freely.
const SYNC_HTTP_CLIENT_CODE = [
  "const http = require('node:http');",
  "let body = '';",
  "process.stdin.on('data', (c) => { body += c; });",
  "process.stdin.on('end', () => {",
  "  const u = new URL(process.env.PIG_SYNC_B_URL);",
  "  const req = http.request({ hostname: '127.0.0.1', port: u.port, path: u.pathname, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'authorization': 'Bearer ' + process.env.PIG_SYNC_B_TOKEN } }, (res) => {",
  "    let out = ''; res.setEncoding('utf8'); res.on('data', (c) => { out += c; }); res.on('end', () => { process.stdout.write(out); });",
  "  });",
  "  req.on('error', (e) => { process.stdout.write(JSON.stringify({ ok: false, error: { code: 'PIG_UPSTREAM_ERROR', message: e.message } })); });",
  "  req.setTimeout(30000, () => { req.destroy(new Error('sync bridge timeout')); });",
  "  req.end(body);",
  "});",
].join('\n');

function reviveJsonBuffers(v) {
  if (!v || typeof v !== 'object') return v;
  if (v.type === 'Buffer' && Array.isArray(v.data)) return Buffer.from(v.data);
  if (Array.isArray(v)) return v.map(reviveJsonBuffers);
  const out = {};
  for (const [k, val] of Object.entries(v)) out[k] = reviveJsonBuffers(val);
  return out;
}

function callSyncServiceBridge(namespace, method, args) {
  const url = process.env.PIG_SYNC_B_URL || '';
  const token = process.env.PIG_SYNC_B_TOKEN || '';
  if (!url || !token) {
    throw deserializeError({ code: 'PIG_CAPABILITY_UNAVAILABLE', message: 'sync service bridge not configured' });
  }
  const payload = JSON.stringify({ namespace, method, args: cleanValue(args) });
  const res = spawnSync(process.execPath, ['-e', SYNC_HTTP_CLIENT_CODE], {
    input: payload,
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
    env: {
      SystemRoot: process.env.SystemRoot || process.env.SYSTEMROOT || '',
      PATH: process.env.PATH || '',
      PIG_SYNC_B_URL: url,
      PIG_SYNC_B_TOKEN: token,
    },
  });
  if (res.error || !res.stdout) {
    throw deserializeError({ code: 'PIG_UPSTREAM_ERROR', message: `sync service bridge failed: ${res.error?.message || res.stderr || 'no response'}` });
  }
  let parsed;
  try { parsed = JSON.parse(res.stdout); } catch { throw new Error('invalid sync service bridge response'); }
  if (!parsed.ok) throw deserializeError(parsed.error || {});
  return reviveJsonBuffers(parsed.result);
}

function isAbortSignal(v) {
  return typeof AbortSignal !== 'undefined' && v instanceof AbortSignal;
}

/** Strip functions / AbortSignals / circular refs so payloads pass structured clone cleanly. */
function cleanValue(v, seen = new WeakSet(), depth = 0) {
  if (v === null || v === undefined) return v;
  const t = typeof v;
  if (t === 'number' || t === 'string' || t === 'boolean' || t === 'bigint') return v;
  if (t === 'function' || t === 'symbol' || t === 'undefined') return undefined;
  if (isAbortSignal(v)) return undefined;
  if (Buffer.isBuffer(v)) return v;
  if (v instanceof ArrayBuffer || ArrayBuffer.isView(v) || v instanceof Date) return v;
  if (typeof v === 'object' && !(v instanceof ArrayBuffer) && !ArrayBuffer.isView(v) && !(v instanceof Date)) {
    if (depth > 24 || seen.has(v)) return undefined;
    seen.add(v);
    try {
      if (Array.isArray(v)) return v.map((x) => cleanValue(x, seen, depth + 1));
      if (v instanceof Map) {
        const m = new Map();
        for (const [k, val] of v.entries()) m.set(cleanValue(k, seen, depth + 1), cleanValue(val, seen, depth + 1));
        return m;
      }
      if (v instanceof Set) {
        const s = new Set();
        for (const val of v.values()) s.add(cleanValue(val, seen, depth + 1));
        return s;
      }
      const out = {};
      for (const [k, val] of Object.entries(v)) {
        if (k === 'signal' && isAbortSignal(val)) continue;
        if (k === 'signal' && typeof val === 'object' && val !== null && typeof val.aborted === 'boolean') continue;
        const cv = cleanValue(val, seen, depth + 1);
        if (cv !== undefined || val === undefined) out[k] = cv;
      }
      return out;
    } finally {
      seen.delete(v);
    }
  }
  return v;
}

function errorPayload(err) {
  const code = typeof err?.code === 'string' && err.code ? err.code : 'PIG_PLUGIN_EXEC_ERROR';
  const message = String(err?.message ?? err ?? 'plugin execution failed').slice(0, 1000);
  const details = err?.details !== undefined ? cleanValue(err.details) : undefined;
  return {
    code,
    message,
    ...(details !== undefined ? { details } : {}),
    ...(typeof err?.retryable === 'boolean' ? { retryable: err.retryable } : {}),
  };
}

function deserializeError(payload) {
  const err = new Error(payload?.message || 'sandbox host RPC failed');
  err.name = payload?.code === 'PIG_FORBIDDEN' || payload?.code === 'PIG_TIMEOUT' ? 'PigException' : 'Error';
  err.code = payload?.code || 'PIG_UPSTREAM_ERROR';
  if (payload?.details !== undefined) err.details = payload.details;
  if (payload?.retryable !== undefined) err.retryable = payload.retryable;
  return err;
}

function sendSafe(msg, cb) {
  if (!process.connected || typeof process.send !== 'function') {
    if (cb) cb(new Error('IPC disconnected'));
    return false;
  }
  try {
    process.send(msg, (err) => { if (cb && err) cb(err); });
    return true;
  } catch (err) {
    if (cb) cb(err);
    return false;
  }
}

function callMainRpc(method, params, timeoutMs = 130_000) {
  return new Promise((resolve, reject) => {
    if (!process.connected) {
      reject(deserializeError({ code: 'PIG_CAPABILITY_UNAVAILABLE', message: 'plugin sandbox IPC disconnected' }));
      return;
    }
    const rpcId = `c-${process.pid}-${(++rpcSeq).toString(36)}-${Date.now().toString(36)}`;
    const timer = setTimeout(() => {
      if (!pendingMainRpc.has(rpcId)) return;
      pendingMainRpc.delete(rpcId);
      reject(deserializeError({ code: 'PIG_TIMEOUT', message: `plugin host RPC ${method} timed out` }));
    }, timeoutMs);
    timer.unref?.();
    pendingMainRpc.set(rpcId, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    try {
      process.send({ type: 'mainRpc', rpcId, method, params: cleanValue(params) });
    } catch (err) {
      pendingMainRpc.delete(rpcId);
      reject(err);
    }
  });
}

function buildHeadersObject(rawHeaders) {
  const lower = {};
  for (const [k, v] of Object.entries(rawHeaders || {})) lower[String(k).toLowerCase()] = String(v);
  const h = {
    ...lower,
    get(name) { return lower[String(name).toLowerCase()] ?? null; },
    has(name) { return Object.prototype.hasOwnProperty.call(lower, String(name).toLowerCase()); },
    forEach(cb, thisArg) { for (const [k, v] of Object.entries(lower)) cb.call(thisArg, v, k, h); },
    entries() { return Object.entries(lower)[Symbol.iterator](); },
    keys() { return Object.keys(lower)[Symbol.iterator](); },
    values() { return Object.values(lower)[Symbol.iterator](); },
    [Symbol.iterator]() { return Object.entries(lower)[Symbol.iterator](); },
  };
  return h;
}

async function proxiedFetch(url, init = {}) {
  const safeInit = {};
  if (init && typeof init === 'object') {
    for (const [k, v] of Object.entries(init)) {
      if (k === 'signal' || k === 'allowLoopback') continue;
      if (typeof v === 'function') continue;
      if (k === 'headers' && v && typeof Headers !== 'undefined') {
        try {
          const hdrs = {};
          new Headers(v).forEach((val, key) => { hdrs[key] = val; });
          safeInit.headers = hdrs;
          continue;
        } catch { /* fall through */ }
      }
      if (k === 'body' && typeof URLSearchParams !== 'undefined' && v instanceof URLSearchParams) {
        safeInit.body = v.toString();
        continue;
      }
      safeInit[k] = cleanValue(v);
    }
  }
  const res = await callMainRpc('fetch', {
    url: String(url),
    init: safeInit,
    allowLoopback: init?.allowLoopback === true,
  }, Number(init?.timeoutMs) > 0 ? Number(init.timeoutMs) + 5000 : 65_000);
  const buf = Buffer.from(String(res?.bodyBase64 || ''), 'base64');
  const headers = buildHeadersObject(res?.headers || {});
  let streamUsed = false;
  const bodyStream = new ReadableStream({
    start(controller) {
      if (!streamUsed) {
        streamUsed = true;
        try { controller.enqueue(new Uint8Array(buf)); } catch { /* ignore */ }
      }
      try { controller.close(); } catch { /* ignore */ }
    },
  });
  return {
    ok: Boolean(res?.ok),
    status: Number(res?.status || 0),
    statusText: String(res?.statusText || ''),
    url: String(res?.url || url),
    headers,
    redirected: Boolean(res?.redirected),
    body: bodyStream,
    bodyUsed: false,
    async text() { return buf.toString('utf8'); },
    async json() { const s = buf.toString('utf8'); return s ? JSON.parse(s) : {}; },
    async arrayBuffer() { const ab = new ArrayBuffer(buf.length); new Uint8Array(ab).set(buf); return ab; },
  };
}

function getNamespaceProxy(namespace) {
  if (nsProxyCache.has(namespace)) return nsProxyCache.get(namespace);
  const allowed = new Set(state.serviceSurface.namespaces?.[namespace] || []);
  const p = new Proxy(Object.create(null), {
    get(_target, prop) {
      if (prop === 'then' || typeof prop === 'symbol') return undefined;
      const method = String(prop);
      if (!allowed.has(method)) return undefined;
      if (state.syncMethodSet.has(`${namespace}.${method}`)) {
        return (...args) => callSyncServiceBridge(namespace, method, args);
      }
      return (...args) => callMainRpc('service', { namespace, method, args: cleanValue(args) });
    },
    has(_target, prop) {
      return typeof prop === 'string' && allowed.has(prop);
    },
  });
  nsProxyCache.set(namespace, p);
  return p;
}

function getServicesProxy() {
  if (state.servicesProxy) return state.servicesProxy;
  const namespaces = state.serviceSurface.namespaces || {};
  const fnSet = new Set(state.serviceSurface.functions || []);
  const target = Object.create(null);
  state.servicesProxy = new Proxy(target, {
    get(_t, prop) {
      // Never expose raw host secret/policy handles even if a caller probes for them.
      if (prop === 'vault' || prop === 'policy' || prop === 'then' || typeof prop === 'symbol') return undefined;
      const key = String(prop);
      if (Object.prototype.hasOwnProperty.call(namespaces, key)) return getNamespaceProxy(key);
      if (fnSet.has(key)) {
        if (!topFnCache.has(key)) {
          if (key === 'fetch') topFnCache.set(key, (url, init) => proxiedFetch(url, init));
          else topFnCache.set(key, (...args) => callMainRpc('service', { namespace: key, method: '', args: cleanValue(args) }));
        }
        return topFnCache.get(key);
      }
      return undefined;
    },
    has(_t, prop) {
      if (typeof prop !== 'string' || prop === 'vault' || prop === 'policy') return false;
      return Object.prototype.hasOwnProperty.call(namespaces, prop) || fnSet.has(prop);
    },
    ownKeys() {
      return [...Object.keys(namespaces), ...Array.from(fnSet).filter((f) => !(f in namespaces))];
    },
    getOwnPropertyDescriptor() { return { enumerable: true, configurable: true }; },
  });
  return state.servicesProxy;
}

function getModelsApi(pluginDir, defaultModelRef) {
  return {
    get: (ref) => getSharedModel(ref || defaultModelRef, pluginDir || state.pluginDir),
  };
}

async function getSharedModel(ref, pluginDir) {
  const models = Array.isArray(state.manifest?.models) ? state.manifest.models : [];
  if (models.length === 0) throw Object.assign(new Error(`plugin ${state.pluginId} declares no models`), { code: 'PIG_NOT_FOUND' });
  const spec = models.find((m) => m.ref === ref) || models[0];
  const key = spec.ref;
  if (modelsCache.has(key)) return modelsCache.get(key);
  const baseDir = pluginDir || state.pluginDir;
  const entryAbs = path.resolve(baseDir, spec.entry);
  if (entryAbs !== baseDir && !entryAbs.startsWith(path.resolve(baseDir) + path.sep)) {
    throw Object.assign(new Error(`model entry escapes plugin dir: ${spec.entry}`), { code: 'PIG_FORBIDDEN' });
  }
  const services = getServicesProxy();
  const p = (async () => {
    const mod = await import(pathToFileURL(entryAbs).href);
    if (typeof mod.createModel !== 'function') {
      throw new Error(`model entry ${spec.entry} does not export createModel`);
    }
    const getConfigFn = () => ({ ...state.baseConfig });
    return mod.createModel({
      ref: spec.ref,
      modelRef: spec.ref,
      getConfig: getConfigFn,
      config: { ...state.baseConfig },
      services,
      pluginDir: baseDir,
      pluginId: state.pluginId,
    });
  })();
  modelsCache.set(key, p);
  try {
    return await p;
  } catch (err) {
    modelsCache.delete(key);
    throw err;
  }
}

function makePluginCtx(requestId, capId, runConfig, defaultModelRef) {
  const ctrl = new AbortController();
  activeControllers.set(requestId, ctrl);
  const pluginDir = state.pluginDir;
  const cfgSnapshot = { ...(runConfig || state.baseConfig) };
  return {
    ctx: {
      pluginId: state.pluginId,
      pluginDir,
      nodeId: state.nodeId,
      capabilityId: capId,
      signal: ctrl.signal,
      getConfig: () => ({ ...state.baseConfig, ...cfgSnapshot }),
      setConfig: async (patch) => {
        const next = await callMainRpc('setConfig', { patch: cleanValue(patch || {}) });
        state.baseConfig = { ...(next || {}) };
        return state.baseConfig;
      },
      putSecret: (value, label) => callMainRpc('putSecret', { value: cleanValue(value), label }),
      getSecret: (ref) => callMainRpc('getSecret', { ref: String(ref || '') }),
      services: getServicesProxy(),
      models: getModelsApi(pluginDir, defaultModelRef),
    },
    ctrl,
  };
}

async function withTimeout(promise, ms) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve) => { timer = setTimeout(() => resolve(undefined), ms); timer.unref?.(); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function disposeModelsAndEntry() {
  for (const ctrl of activeControllers.values()) {
    try { ctrl.abort(); } catch { /* ignore */ }
  }
  const cached = Array.from(modelsCache.values());
  modelsCache.clear();
  await Promise.all(cached.map(async (p) => {
    try {
      const m = await withTimeout(Promise.resolve(p), 800);
      if (m && typeof m.dispose === 'function') await withTimeout(Promise.resolve(m.dispose()), 800);
    } catch { /* ignore */ }
  }));
  if (state.entryMod && typeof state.entryMod.deactivate === 'function') {
    try {
      await withTimeout(Promise.resolve(state.entryMod.deactivate({ pluginId: state.pluginId })), 800);
    } catch { /* ignore */ }
  }
}

async function handleRpc(msg) {
  const { requestId, method, params = {} } = msg;
  try {
    let result;
    if (method === 'load') {
      state.pluginId = params.pluginId || state.pluginId;
      state.pluginDir = params.pluginDir || state.pluginDir;
      state.nodeId = params.nodeId || state.nodeId;
      state.manifest = params.manifest || {};
      state.baseConfig = { ...(params.config || {}) };
      state.serviceSurface = params.serviceSurface || { namespaces: {}, functions: [] };
      state.syncMethodSet = new Set(state.serviceSurface.syncMethods || []);
      state.entryPath = params.entryPath || '';
      state.hasEntry = Boolean(params.hasEntry && state.entryPath);
      state.servicesProxy = null;
      nsProxyCache.clear();
      topFnCache = new Map();
      state.entryError = undefined;
      state.entryMod = null;
      if (state.hasEntry) {
        try {
          state.entryMod = await import(pathToFileURL(state.entryPath).href);
        } catch (err) {
          // Optional entry.mjs load failure must not block capability scripts (legacy behavior).
          state.entryError = String(err?.message || err);
        }
      }
      initialized = true;
      result = { ok: true, childPid: process.pid, entryLoaded: Boolean(state.entryMod), ...(state.entryError ? { entryError: state.entryError } : {}) };
    } else if (method === 'activate') {
      if (!initialized) throw new Error('plugin host not loaded');
      if (params.config) state.baseConfig = { ...params.config };
      let activateError;
      if (state.entryMod && typeof state.entryMod.activate === 'function') {
        try {
          await state.entryMod.activate({
            pluginId: state.pluginId,
            pluginDir: state.pluginDir,
            config: { ...state.baseConfig },
            getConfig: () => ({ ...state.baseConfig }),
            services: getServicesProxy(),
          });
        } catch (err) {
          activateError = String(err?.message || err);
        }
      }
      result = { ok: true, activated: true, ...(activateError ? { activateError } : {}) };
    } else if (method === 'runCapability') {
      if (!initialized) throw new Error('plugin host not loaded');
      if (params.config) state.baseConfig = { ...params.config };
      const scriptPath = String(params.scriptPath || '');
      const scriptAbs = path.resolve(state.pluginDir, scriptPath);
      const rootAbs = path.resolve(state.pluginDir);
      if (scriptAbs !== rootAbs && !scriptAbs.startsWith(rootAbs + path.sep)) {
        throw Object.assign(new Error(`script path escapes plugin dir: ${scriptPath}`), { code: 'PIG_FORBIDDEN' });
      }
      let mod = scriptModules.get(scriptAbs);
      if (!mod) {
        mod = await import(pathToFileURL(scriptAbs).href);
        scriptModules.set(scriptAbs, mod);
      }
      if (typeof mod.run !== 'function') {
        throw new Error(`plugin script ${scriptPath} does not export run(input, ctx)`);
      }
      const { ctx, ctrl } = makePluginCtx(requestId, params.capabilityId, params.config, params.defaultModelRef);
      try {
        const out = await mod.run(params.input ?? {}, ctx);
        result = cleanValue(out);
      } finally {
        activeControllers.delete(requestId);
      }
      // Ensure ctrl reference released.
      void ctrl;
    } else if (method === 'callModelMethod') {
      if (!initialized) throw new Error('plugin host not loaded');
      if (params.config) state.baseConfig = { ...params.config };
      const model = await getSharedModel(params.ref, params.pluginDir || state.pluginDir);
      const fn = model?.[params.method];
      if (typeof fn !== 'function') throw new Error(`model method not found: ${String(params.method)}`);
      result = cleanValue(await fn.apply(model, cleanValue(params.args || [])));
    } else if (method === 'deactivate') {
      await disposeModelsAndEntry();
      result = { ok: true, deactivated: true };
    } else {
      throw Object.assign(new Error(`unknown plugin sandbox method: ${String(method)}`), { code: 'PIG_INVALID_ARGUMENT' });
    }
    sendSafe({ type: 'rpcResult', requestId, ok: true, result });
  } catch (err) {
    activeControllers.delete(requestId);
    sendSafe({ type: 'rpcResult', requestId, ok: false, error: errorPayload(err) });
  }
}

process.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'mainRpcResult') {
    const p = pendingMainRpc.get(msg.rpcId);
    if (!p) return;
    pendingMainRpc.delete(msg.rpcId);
    if (msg.ok) p.resolve(msg.result);
    else p.reject(deserializeError(msg.error || {}));
    return;
  }
  if (msg.type === 'cancel') {
    const ctrl = activeControllers.get(msg.requestId);
    if (ctrl) { try { ctrl.abort(); } catch { /* ignore */ } }
    return;
  }
  if (msg.type === 'configUpdate') {
    state.baseConfig = { ...(msg.config || {}) };
    return;
  }
  if (msg.type === 'shutdown') {
    if (shuttingDown) return;
    shuttingDown = true;
    const done = () => {
      if (process.connected) {
        try { process.send({ type: 'bye' }, () => process.exit(0)); } catch { process.exit(0); }
      } else process.exit(0);
      setTimeout(() => process.exit(0), 200);
    };
    Promise.resolve(disposeModelsAndEntry()).then(done, done);
    setTimeout(() => process.exit(0), 1400);
    return;
  }
  if (msg.type === 'rpc') {
    void handleRpc(msg);
  }
});

process.on('disconnect', () => {
  try { process.exit(0); } catch { /* ignore */ }
});

process.on('unhandledRejection', (err) => {
  try { process.stderr.write(`[plugin-host-child] unhandledRejection: ${String(err?.stack || err)}\n`); } catch { /* ignore */ }
});

sendSafe({ type: 'ready', pid: process.pid, pluginId: process.env.PIG_PLUGIN_ID || '' });
void origConsoleLog;
