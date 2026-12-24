// Pure JS ESM child-process host script for SubprocessUnitHost (ADR-0042(5)).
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
let instance = null;
let mod = null;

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
      try {
        if (instance && typeof instance.dispose === 'function') instance.dispose();
      } catch { /* ignore */ }
      if (process.connected) {
        process.send({ type: 'bye', unitId }, () => process.exit(0));
        setTimeout(() => process.exit(0), 300).unref();
      } else {
        process.exit(0);
      }
      return;
    }
    if (msg.type === 'cancel') {
      const ctrl = activeControllers.get(msg.requestId);
      if (ctrl) ctrl.abort();
      return;
    }
    if (msg.type === 'execute') {
      void handleExecute(msg);
    }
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
