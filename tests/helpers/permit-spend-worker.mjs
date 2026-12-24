// Cross-process Once execution permit consumer worker for chaos tests (ADR-0024).
// Usage: node permit-spend-worker.mjs <dbPath> <permitId> [paramsJson] [action] [barrierFile]
// Env:   PIG_POLICY_PUBLIC_KEY (PEM string used to verify issuer signature)
// Output: READY (once engine is open), then SPEND_OK (exit 0) or SPEND_FAIL:<code> (exit 1).
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const policyModuleUrl = pathToFileURL(
  fileURLToPath(new URL('../../packages/policy/dist/index.js', import.meta.url)),
).href;
const storageModuleUrl = pathToFileURL(
  fileURLToPath(new URL('../../packages/storage/dist/index.js', import.meta.url)),
).href;

const { PolicyEngine } = await import(policyModuleUrl);
const { SqliteDb } = await import(storageModuleUrl);

const [dbPath, permitId, paramsJson, actionArg, barrierFile] = process.argv.slice(2);
const params = paramsJson !== undefined ? JSON.parse(paramsJson) : { amount: 100, target: 'account_x' };
const action = actionArg || 'wallet.transfer';
const publicKeyPem = process.env.PIG_POLICY_PUBLIC_KEY || undefined;

let db;
try {
  db = new SqliteDb(dbPath);
  const policy = new PolicyEngine({
    db,
    keyPair: publicKeyPem ? { publicKeyPem, privateKeyPem: publicKeyPem } : undefined,
  });

  process.stdout.write('READY\n');
  if (barrierFile) {
    // Barrier file contains a precise future epoch-ms timestamp shared by all racers.
    const startAtMs = await new Promise((resolve) => {
      const check = () => {
        try {
          if (fs.existsSync(barrierFile)) {
            const ts = Number(fs.readFileSync(barrierFile, 'utf8').trim());
            if (Number.isFinite(ts) && ts > 0) {
              resolve(ts);
              return;
            }
          }
        } catch {
          // transient read before writer finishes — retry
        }
        setTimeout(check, 1);
      };
      check();
    });
    // Coarse sleep then tight spin so all OS processes cross the start line in the same millisecond.
    const sab = new Int32Array(new SharedArrayBuffer(4));
    for (;;) {
      const remaining = startAtMs - Date.now();
      if (remaining <= 0) break;
      if (remaining > 3) Atomics.wait(sab, 0, 0, Math.min(remaining - 2, 25));
    }
  }

  try {
    policy.consumePermit(permitId, { action, params });
    process.stdout.write('SPEND_OK\n');
    process.exitCode = 0;
  } catch (err) {
    const code = (err && typeof err.code === 'string' && err.code) || 'UNKNOWN_ERROR';
    const message = err && err.message ? String(err.message) : String(err);
    process.stdout.write(`SPEND_FAIL:${code}\n`);
    process.stdout.write(`SPEND_DETAIL:${JSON.stringify({ code, message })}\n`);
    process.exitCode = 1;
  }
} catch (err) {
  const code = (err && typeof err.code === 'string' && err.code) || 'WORKER_INIT_ERROR';
  const message = err && err.message ? String(err.message) : String(err);
  process.stdout.write(`SPEND_FAIL:${code}\n`);
  process.stdout.write(`SPEND_DETAIL:${JSON.stringify({ code, message, stage: 'init' })}\n`);
  process.exitCode = 1;
} finally {
  try {
    if (db) db.close();
  } catch {
    // ignore close errors
  }
}
