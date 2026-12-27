// Pure JS ESM child-process host script for SubprocessUnitHost (ADR-0042(5), ADR-0044(2)).
// Forked with IPC + advanced serialization (Float32Array / Buffer native clone).
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Redirect console.log to stderr so logs never pollute stdout consumers.
console.log = (...args) => {
  process.stderr.write(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ') + '\n');
};

const unitId = process.env.PIG_UNIT_ID || 'unit';
const entry = process.env.PIG_UNIT_ENTRY || '';
const modelDir = process.env.PIG_MODEL_DIR || '';
const unitDir = process.env.PIG_UNIT_DIR || (entry ? path.dirname(entry) : process.cwd());

const activeControllers = new Map();
const pendingRpc = new Map();
let rpcSeq = 0;
let instance = null;
let mod = null;
let shutdownPromise = null;

function errPayload(err) {
  const rawCode = err && typeof err.code === 'string' ? err.code : '';
  const code = rawCode.startsWith('PIG_') ? rawCode : 'PIG_UPSTREAM_ERROR';
  let message = err && err.message ? String(err.message) : String(err);
  // Strip absolute paths with drive letters or long unix paths from error text (stack traces not sent).
  message = message.replace(/[A-Za-z]:\\[^\s,;)]+/g, '<path>').replace(/\/(?:[A-Za-z0-9_.-]+\/){3,}/g, '<path>');
  if (message.length > 500) message = message.slice(0, 500);
  const retryable = typeof err?.retryable === 'boolean' ? err.retryable : code === 'PIG_TIMEOUT' || code === 'PIG_UPSTREAM_ERROR';
  const details = err && typeof err.details === 'object' && err.details !== null ? JSON.parse(JSON.stringify(err.details, (k, v) => typeof v === 'string' && v.length > 300 ? v.slice(0, 300) : v)) : undefined;
  return { code, message, retryable, details };
}

function hostCall(method, params, unitRequestId) {
  return new Promise((resolve, reject) => {
    if (!process.connected) {
      reject(Object.assign(new Error('host IPC channel unavailable'), { code: 'PIG_CAPABILITY_UNAVAILABLE' }));
      return;
    }
    const rpcRequestId = `rpc-${process.pid}-${Date.now().toString(36)}-${(++rpcSeq).toString(36)}`;
    const timer = setTimeout(() => {
      pendingRpc.delete(rpcRequestId);
      reject(Object.assign(new Error(`host RPC '${String(method)}' timed out`), { code: 'PIG_TIMEOUT' }));
    }, 30_000);
    timer.unref?.();
    pendingRpc.set(rpcRequestId, { resolve, reject, timer });
    try {
      process.send({
        type: 'rpc',
        requestId: rpcRequestId,
        unitRequestId,
        method: String(method),
        params,
      });
    } catch (err) {
      clearTimeout(timer);
      pendingRpc.delete(rpcRequestId);
      reject(err);
    }
  });
}

function failAllPendingRpc(reason) {
  for (const [, entryRpc] of pendingRpc) {
    clearTimeout(entryRpc.timer);
    entryRpc.reject(Object.assign(new Error(reason), { code: 'PIG_CAPABILITY_UNAVAILABLE' }));
  }
  pendingRpc.clear();
}

async function disposeLoadedModules() {
  // Abort active controllers so cooperative async ops unwind before dispose/close.
  for (const ctrl of activeControllers.values()) {
    try { ctrl.abort(); } catch { /* ignore */ }
  }
  const targets = [];
  for (const candidate of [instance, mod, mod && typeof mod.default === 'object' ? mod.default : null, mod && typeof mod.default === 'function' ? mod.default : null]) {
    if (candidate && (typeof candidate === 'object' || typeof candidate === 'function') && !targets.includes(candidate)) {
      targets.push(candidate);
    }
  }
  const seenFns = new Set();
  for (const target of targets) {
    for (const name of ['dispose', 'close']) {
      const fn = target[name];
      if (typeof fn === 'function' && !seenFns.has(fn)) {
        seenFns.add(fn);
        try {
          await fn.call(target);
        } catch { /* best-effort dispose */ }
      }
    }
  }
}

function requestExit(exitCode = 0) {
  failAllPendingRpc('unit host is shutting down');
  if (process.connected) {
    try {
      process.send({ type: 'bye', unitId }, () => process.exit(exitCode));
      // Fallback timer kept ref'd so process exits even if IPC callback never fires.
      setTimeout(() => process.exit(exitCode), 200);
      return;
    } catch { /* fall through */ }
  }
  process.exit(exitCode);
}

function initiateShutdown(exitCode = 0) {
  if (!shutdownPromise) {
    // Hard fallback timer so a hanging dispose() never prevents child exit (parent also enforces SIGKILL backstop).
    const hardTimer = setTimeout(() => process.exit(exitCode), 1400);
    shutdownPromise = Promise.resolve()
      .then(() => disposeLoadedModules())
      .catch(() => {})
      .finally(() => {
        clearTimeout(hardTimer);
        requestExit(exitCode);
      });
  }
  return shutdownPromise;
}

async function bootstrap() {
  if (!entry) throw new Error('PIG_UNIT_ENTRY is required');
  mod = await import(pathToFileURL(entry).href);
  if (typeof mod.createUnit === 'function') {
    instance = await mod.createUnit();
  } else if (mod.default !== undefined) {
    if (typeof mod.default === 'function') {
      try {
        instance = await mod.default();
      } catch {
        instance = mod.default;
      }
    } else {
      instance = mod.default;
    }
  } else if (mod.unit) {
    instance = mod.unit;
  } else {
    instance = mod;
  }

  process.on('message', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'shutdown') {
      void initiateShutdown(0);
      return;
    }
    if (msg.type === 'cancel') {
      const ctrl = activeControllers.get(msg.requestId);
      if (ctrl) {
        try { ctrl.abort(); } catch { /* ignore */ }
      }
      return;
    }
    if (msg.type === 'rpcResult') {
      const entryRpc = pendingRpc.get(msg.requestId);
      if (!entryRpc) return;
      pendingRpc.delete(msg.requestId);
      clearTimeout(entryRpc.timer);
      if (msg.ok) {
        entryRpc.resolve(msg.result);
      } else {
        const e = msg.error ?? {};
        const err = Object.assign(new Error(e.message || 'host RPC failed'), {
          code: typeof e.code === 'string' ? e.code : 'PIG_UPSTREAM_ERROR',
          retryable: typeof e.retryable === 'boolean' ? e.retryable : false,
          details: e.details,
        });
        entryRpc.reject(err);
      }
      return;
    }
    if (msg.type === 'execute') {
      if (shutdownPromise) {
        if (process.connected) {
          process.send({ type: 'result', requestId: msg.requestId, ok: false, error: { code: 'PIG_CAPABILITY_UNAVAILABLE', message: 'unit host is shutting down', retryable: true } });
        }
        return;
      }
      void handleExecute(msg);
    }
  });

  process.on('SIGTERM', () => {
    void initiateShutdown(0);
  });

  process.send({ type: 'ready', unitId });
}

async function handleExecute(msg) {
  const { requestId, opId, input } = msg;
  const ctrl = new AbortController();
  activeControllers.set(requestId, ctrl);
  const ctx = {
    signal: ctrl.signal,
    modelDir: msg.modelDir || modelDir,
    unitDir,
    requestId,
    opId,
    idempotent: msg.idempotent,
    idempotencyKey: msg.idempotencyKey,
    fencingToken: msg.fencingToken,
    hostCall: (method, params) => hostCall(method, params, requestId),
  };
  try {
    let output;
    if (instance && typeof instance.runOp === 'function') {
      output = await instance.runOp(opId, input, ctx);
    } else if (instance && typeof instance.run === 'function' && (opId === 'run' || !instance.operations)) {
      output = await instance.run(input, ctx);
    } else if (instance && instance.operations && typeof instance.operations[opId] === 'function') {
      output = await instance.operations[opId](input, ctx);
    } else if (mod && mod.operations && typeof mod.operations[opId] === 'function') {
      output = await mod.operations[opId](input, ctx);
    } else if (mod && typeof mod[opId] === 'function') {
      output = await mod[opId](input, ctx);
    } else {
      process.send({
        type: 'result',
        requestId,
        ok: false,
        error: { code: 'PIG_CAPABILITY_UNAVAILABLE', message: 'unknown op ' + opId, retryable: false },
      });
      return;
    }
    if (process.connected) process.send({ type: 'result', requestId, ok: true, output });
  } catch (err) {
    if (process.connected) process.send({ type: 'result', requestId, ok: false, error: errPayload(err) });
  } finally {
    activeControllers.delete(requestId);
  }
}

bootstrap().catch((err) => {
  process.stderr.write(`[unit-host-child] bootstrap failed: ${err?.stack || err}\n`);
  process.exit(1);
});
