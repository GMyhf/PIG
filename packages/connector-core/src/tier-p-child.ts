/**
 * Embedded plain-ESM Tier-P connector child runner (zero external package imports).
 * Written to disk by ConnectorManager so it works identically from src, dist, or release bundles.
 * Communicates with the host over stdio NDJSON JSON-RPC 2.0 and never receives the host Vault instance.
 */
export const TIER_P_CHILD_SOURCE = String.raw`
import { pathToFileURL } from 'node:url';

const defaultEntry = process.argv[2] || '';
const defaultManifestJson = process.argv[3] || '{}';
let bootManifestHint = {};
try { bootManifestHint = JSON.parse(defaultManifestJson) || {}; } catch {}

// Prevent connector console.log from corrupting the NDJSON protocol on stdout.
console.log = (...args) => {
  try { process.stderr.write(args.map((a) => typeof a === 'string' ? a : JSON.stringify(a)).join(' ') + '\n'); } catch {}
};

let buf = '';
let modulePromise = null;
let initManifestHint = { ...bootManifestHint };
let nextHostRpcId = 1;
const hostRpcPending = new Map();
const controllers = new Map();

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function callHost(method, params) {
  return new Promise((resolve, reject) => {
    const id = 'ch-' + (nextHostRpcId++);
    hostRpcPending.set(id, { resolve, reject });
    try {
      send({ jsonrpc: '2.0', id, method, params });
    } catch (err) {
      hostRpcPending.delete(id);
      reject(err);
    }
  });
}

async function ensureModule(params = {}) {
  if (params.manifest && typeof params.manifest === 'object') {
    initManifestHint = { ...initManifestHint, ...params.manifest };
  }
  if (!modulePromise) {
    const entryPath = params.entryPath || defaultEntry;
    modulePromise = (async () => {
      if (!entryPath) throw Object.assign(new Error('缺少 connector 入口路径 entryPath'), { code: 'CONNECTOR_LOAD_FAILED' });
      let ns;
      try {
        ns = await import(pathToFileURL(entryPath).href);
      } catch (err) {
        throw Object.assign(new Error('connector 模块加载失败: ' + (err && err.message ? err.message : String(err))), { code: 'CONNECTOR_LOAD_FAILED' });
      }
      const defObj = ns.default && typeof ns.default === 'object' ? ns.default : undefined;
      let invoke = null;
      let factorySpec = undefined;
      if (typeof ns.createConnector === 'function') {
        const inst = await ns.createConnector(initManifestHint);
        if (!inst || typeof inst.execute !== 'function') {
          throw Object.assign(new Error('createConnector() 返回值必须包含 execute 方法'), { code: 'CONNECTOR_LOAD_FAILED' });
        }
        factorySpec = inst.spec;
        invoke = (opId, input, ctx) => inst.execute(ctx, opId, input);
      }
      const rawSpec = factorySpec || ns.manifest || ns.spec || defObj?.spec || initManifestHint;
      if (!rawSpec || typeof rawSpec !== 'object') {
        throw Object.assign(new Error('connector 模块缺少 manifest/spec'), { code: 'CONNECTOR_LOAD_FAILED' });
      }
      if (rawSpec.connectorId && initManifestHint.connectorId && rawSpec.connectorId !== initManifestHint.connectorId) {
        throw Object.assign(new Error('模块 connectorId (' + rawSpec.connectorId + ') 与目标 (' + initManifestHint.connectorId + ') 不一致'), { code: 'CONNECTOR_ID_MISMATCH' });
      }
      if (!invoke) {
        const execOp = ns.executeOp || defObj?.executeOp;
        const execFn = ns.execute || defObj?.execute || (typeof ns.default === 'function' ? ns.default : undefined);
        const runFn = ns.run || defObj?.run;
        if (typeof execOp === 'function') invoke = (opId, input, ctx) => execOp(opId, input, ctx);
        else if (typeof execFn === 'function') invoke = (opId, input, ctx) => (execFn.length >= 3 ? execFn(ctx, opId, input) : execFn(opId, input, ctx));
        else if (typeof runFn === 'function') invoke = (opId, input, ctx) => runFn(input, ctx, opId);
      }
      if (!invoke) {
        throw Object.assign(new Error('模块未导出可执行入口（executeOp / execute / createConnector / run）'), { code: 'CONNECTOR_LOAD_FAILED' });
      }
      return { rawSpec, invoke };
    })();
    modulePromise.catch(() => { modulePromise = null; });
  }
  return modulePromise;
}

function withTimeout(promise, ms) {
  if (!ms || ms <= 0) return promise;
  let t;
  return Promise.race([
    Promise.resolve(promise).finally(() => { if (t) clearTimeout(t); }),
    new Promise((_, rej) => {
      t = setTimeout(() => rej(Object.assign(new Error('operation timed out after ' + ms + 'ms'), { code: 'TIER_P_TIMEOUT', crashed: true })), ms);
    }),
  ]);
}

async function handleExecute(msg) {
  const params = msg.params || {};
  const opId = String(params.opId || '');
  const callId = String(params.callId || msg.id);
  const controller = new AbortController();
  controllers.set(callId, controller);
  let timer;
  try {
    const { invoke } = await ensureModule({});
    const ctx = Object.assign({}, params.context || {}, { signal: controller.signal });
    ctx.httpRequest = (req) => callHost('host.httpRequest', req || {});
    ctx.host = {
      httpRequest: ctx.httpRequest,
      log: (m) => { try { send({ jsonrpc: '2.0', method: 'host.log', params: { message: String(m) } }); } catch {} },
    };
    const timeoutMs = Number(params.timeoutMs) > 0 ? Number(params.timeoutMs) : 0;
    const runPromise = Promise.resolve().then(() => invoke(opId, params.input, ctx));
    let out;
    if (timeoutMs > 0) {
      const timeoutPromise = new Promise((_, rej) => {
        timer = setTimeout(() => rej(Object.assign(new Error('operation timed out after ' + timeoutMs + 'ms'), { code: 'TIER_P_TIMEOUT', crashed: true })), timeoutMs);
      });
      try {
        out = await Promise.race([runPromise, timeoutPromise]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    } else {
      out = await runPromise;
    }
    if (controller.signal.aborted) {
      send({ jsonrpc: '2.0', id: msg.id, result: { ok: false, error: { code: 'PIG_CANCELLED', retryable: false, messageSafe: '操作已取消' } } });
      return;
    }
    const normalized = out && typeof out === 'object' && typeof out.ok === 'boolean'
      ? out
      : { ok: true, output: out === undefined ? null : out };
    send({ jsonrpc: '2.0', id: msg.id, result: normalized });
  } catch (err) {
    const code = err && typeof err.code === 'string' ? err.code : (err && err.name === 'AbortError' ? 'PIG_CANCELLED' : 'UPSTREAM_ERROR');
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        ok: false,
        error: {
          code,
          retryable: typeof err?.retryable === 'boolean' ? err.retryable : (code === 'UPSTREAM_ERROR' || code === 'RATE_LIMITED'),
          messageSafe: String(err?.messageSafe || err?.message || 'connector 执行失败').slice(0, 200),
          ...(err?.crashed === true ? { crashed: true } : {}),
          ...(err?.uncertainOutcome === true ? { uncertainOutcome: true } : {}),
        },
      },
    });
  } finally {
    controllers.delete(callId);
  }
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\n')) !== -1) {
    const raw = buf.slice(0, idx).replace(/\r$/, '');
    buf = buf.slice(idx + 1);
    const line = raw.trim();
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (!msg || typeof msg !== 'object') continue;

    // Response to a child-issued host RPC request (no method field).
    if (!msg.method && msg.id !== undefined && hostRpcPending.has(msg.id)) {
      const p = hostRpcPending.get(msg.id);
      hostRpcPending.delete(msg.id);
      if (msg.error) {
        const err = new Error(msg.error.message || 'host RPC error');
        err.code = msg.error.data?.code || msg.error.code || 'HOST_RPC_ERROR';
        p.reject(err);
      } else {
        p.resolve(msg.result);
      }
      continue;
    }

    if (!msg.method) continue;
    if (msg.method === 'cancel' || msg.method === '$/cancelRequest') {
      const targetCallId = String(msg.params?.callId ?? msg.params?.id ?? '');
      const c = controllers.get(targetCallId);
      if (c) c.abort(new Error('cancelled by host'));
      continue;
    }
    if (msg.method === 'init') {
      ensureModule(msg.params || {})
        .then(({ rawSpec }) => send({ jsonrpc: '2.0', id: msg.id, result: { ok: true, spec: rawSpec, pid: process.pid } }))
        .catch((err) => send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: String(err?.message || err), data: { code: err?.code || 'CONNECTOR_LOAD_FAILED' } } }));
      continue;
    }
    if (msg.method === 'execute') {
      handleExecute(msg);
      continue;
    }
    if (msg.method === 'subscribe') {
      // Optional subscribe lifecycle on connector module: child calls mod.subscribe and forwards events via notifications.
      (async () => {
        try {
          const ns = await import(pathToFileURL(msg.params?.entryPath || defaultEntry).href);
          const fn = ns.subscribe || ns.default?.subscribe;
          if (typeof fn !== 'function') throw new Error('connector 未导出 subscribe');
          const p = msg.params || {};
          const handle = await fn({ signal: undefined, httpRequest: (r) => callHost('host.httpRequest', r || {}) }, p.eventSourceId, p.cursor, (ev) => {
            send({ jsonrpc: '2.0', method: 'event', params: { connectorId: p.connectorId, eventSourceId: p.eventSourceId, payload: ev } });
          });
          send({ jsonrpc: '2.0', id: msg.id, result: { ok: true, subscribed: true, hasUnsubscribe: Boolean(handle && typeof handle.unsubscribe === 'function') } });
        } catch (err) {
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: String(err?.message || err), data: { code: 'SUBSCRIBE_UNSUPPORTED' } } });
        }
      })();
      continue;
    }
    if (msg.method === 'shutdown') {
      if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
      process.exit(0);
    }
  }
});
process.on('SIGTERM', () => { try { process.exit(0); } catch {} });
`;
