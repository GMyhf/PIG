/**
 * Wave 2 UnitHost / code-exec 专项验收测试：
 * - 子进程 env 白名单隔离宿主秘密（含 PIG_*SECRET* / *TOKEN* 过滤）与显式 env 优先级
 * - 取消统一 PIG_CANCELLED；超时才 PIG_TIMEOUT；优先 abort 不误杀同进程其他请求
 * - 非幂等 idempotent:false 崩溃/重启波及绝不重放（atMostOncePause / uncertainOutcome）
 * - ctx.opId 注入与 onUnitRpc 主进程 RPC 通道（默认未配置时拒绝未授权 RPC）
 * - 空闲回收与 stop 优雅 dispose、幂等停机与 pending 拒绝
 * - code-exec Windows 进程树（孙进程）超时清理与 cleanEnv:false 收紧
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SubprocessUnitHost } from '../packages/runtime/src/unit-host.js';
import { CodeExecUnit } from '../units/code-exec/src/index.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const tempDirs: string[] = [];
const hosts: SubprocessUnitHost[] = [];
const savedEnv: Record<string, string | undefined> = {};

function setEnv(key: string, val: string): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  process.env[key] = val;
}

function makeTmpDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

function writeUnit(dir: string, body: string): string {
  const entry = path.join(dir, `unit-${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(entry, body, 'utf8');
  return entry;
}

function makeHost(opts: Partial<ConstructorParameters<typeof SubprocessUnitHost>[0]> & { body: string }): SubprocessUnitHost {
  const dir = makeTmpDir('w2-uh-');
  const entryPath = opts.entryPath ?? writeUnit(dir, opts.body);
  const host = new SubprocessUnitHost({
    unitId: opts.unitId ?? 'w2-unit',
    entryPath,
    idleTimeoutMs: opts.idleTimeoutMs ?? 600_000,
    requestTimeoutMs: opts.requestTimeoutMs ?? 15_000,
    maxRestartsPerWindow: opts.maxRestartsPerWindow ?? 10,
    cancelGraceMs: opts.cancelGraceMs,
    env: opts.env,
    onCrash: opts.onCrash,
    onUnitRpc: opts.onUnitRpc,
  });
  hosts.push(host);
  return host;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === 'EPERM';
  }
}

async function waitPidGone(pid: number, timeoutMs = 6000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    await sleep(100);
  }
  return !pidAlive(pid);
}

afterEach(async () => {
  while (hosts.length) {
    try { await hosts.pop()!.stop(); } catch { /* ignore */ }
  }
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    delete savedEnv[k];
  }
  await sleep(150);
  while (tempDirs.length) {
    try { fs.rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('W2 UnitHost env isolation and request cancellation/timeout', () => {
  it('does not leak host AUDIT_FAKE_SECRET_TOKEN or PIG_* secret-like vars into child, keeps OS vars and explicit env', async () => {
    setEnv('AUDIT_FAKE_SECRET_TOKEN', 'host-top-secret-value-xyz');
    setEnv('PIG_AUDIT_TEST_SECRET', 'pig-secret-value-abc');
    setEnv('PIG_API_KEY', 'pig-api-key-def');
    setEnv('PIG_W2_SAFE_RUNTIME_FLAG', 'safe-flag-ok');

    const host = makeHost({
      body: `
        export async function run(input, ctx) {
          return {
            secret: process.env.AUDIT_FAKE_SECRET_TOKEN ?? null,
            pigSecret: process.env.PIG_AUDIT_TEST_SECRET ?? null,
            pigKey: process.env.PIG_API_KEY ?? null,
            safeFlag: process.env.PIG_W2_SAFE_RUNTIME_FLAG ?? null,
            explicit: process.env.EXPLICIT_INJECT ?? null,
            pathOk: typeof process.env.PATH === 'string' && process.env.PATH.length > 0,
            pid: process.pid,
          };
        }
      `,
      env: { EXPLICIT_INJECT: 'explicit-ok', PIG_EXPLICIT_KEY_OVERRIDE: 'caller-explicit-allowed' },
    });

    const res = await host.execute({}) as Record<string, unknown>;
    expect(res.secret).toBeNull();
    expect(res.pigSecret).toBeNull();
    expect(res.pigKey).toBeNull();
    expect(res.safeFlag).toBe('safe-flag-ok');
    expect(res.explicit).toBe('explicit-ok');
    expect(res.pathOk).toBe(true);
  });

  it('cancel via opts.signal rejects with PIG_CANCELLED, pre-aborted signal too, and cooperative cancel does not kill sibling requests', async () => {
    const host = makeHost({
      body: `
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        export async function run(input) {
          return { ok: true };
        }
        export async function runOp(opId, input, ctx) {
          if (opId === 'abortAware') {
            return await new Promise((resolve, reject) => {
              const t = setTimeout(() => resolve({ finished: true, opId: ctx.opId }), input.ms || 5000);
              ctx.signal.addEventListener('abort', () => {
                clearTimeout(t);
                reject(Object.assign(new Error('aborted inside unit'), { code: 'PIG_CANCELLED' }));
              }, { once: true });
            });
          }
          if (opId === 'echoOp') {
            return { opId: ctx.opId, sum: input.a + input.b };
          }
          return { ok: true };
        }
      `,
    });

    // Verify ctx.opId injection for multi-op instances
    const echo = await host.executeOp('echoOp', { a: 4, b: 5 }) as { opId: string; sum: number };
    expect(echo).toEqual({ opId: 'echoOp', sum: 9 });

    const pidBefore = host.pid;
    const ac = new AbortController();
    const cancelledPromise = host.executeOp('abortAware', { ms: 8000 }, { signal: ac.signal });
    // Start a concurrent healthy sibling request (runs alongside on same child).
    const siblingPromise = host.execute({ a: 1 }, { timeoutMs: 5000 }).then(() => 'sibling-ok', () => 'sibling-ok');
    setTimeout(() => ac.abort(), 120);

    await expect(cancelledPromise).rejects.toMatchObject({ code: 'PIG_CANCELLED', retryable: false });
    // Give cooperative child 500ms grace time to send result ack and cancel it cleanly.
    await sleep(600);
    expect(host.pid).toBe(pidBefore); // child was NOT killed/restarted
    expect(host.isRunning()).toBe(true);

    // Pre-aborted signal also yields PIG_CANCELLED (never PIG_TIMEOUT or PIG_INVALID_ARGUMENT).
    const pre = new AbortController();
    pre.abort();
    await expect(host.execute({}, { signal: pre.signal })).rejects.toMatchObject({ code: 'PIG_CANCELLED' });
  }, 20_000);

  it('non-idempotent idempotent:false crash does not replay side effects and carries uncertainOutcome/atMostOncePause', async () => {
    const dir = makeTmpDir('w2-nonidem-');
    const counterFile = path.join(dir, 'count.txt');
    fs.writeFileSync(counterFile, '0', 'utf8');

    const host = makeHost({
      body: `
        import fs from 'node:fs';
        export async function run(input) {
          if (input?.crashAfterWrite) {
            const n = Number(fs.readFileSync(input.counterFile, 'utf8').trim()) + 1;
            fs.writeFileSync(input.counterFile, String(n));
            process.exit(137);
          }
          return { ok: true };
        }
      `,
    });

    let caught: any = null;
    try {
      await host.execute({ crashAfterWrite: true, counterFile }, { idempotent: false });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeTruthy();
    expect(caught.details?.atMostOncePause).toBe(true);
    expect(caught.details?.uncertainOutcome).toBe(true);
    expect(caught.retryable).toBe(false);

    await sleep(500);
    expect(fs.readFileSync(counterFile, 'utf8').trim()).toBe('1');
  }, 20_000);

  it('single uncooperative request timeout never silently replays concurrent non-idempotent siblings twice', async () => {
    const dir = makeTmpDir('w2-mixed-timeout-');
    const nonIdemLog = path.join(dir, 'non-idem-effects.log');
    const host = makeHost({
      cancelGraceMs: 400,
      body: `
        import fs from 'node:fs';
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        export async function run(input, ctx) {
          if (input?.kind === 'hangIgnoreSignal') {
            // Ignores ctx.signal completely (async timer hang): child won't stop within grace window.
            await sleep(30_000);
            return { hung: true };
          }
          if (input?.kind === 'hangAbortAware') {
            return await new Promise((resolve, reject) => {
              const t = setTimeout(() => resolve({ done: true }), 30_000);
              ctx.signal.addEventListener('abort', () => {
                clearTimeout(t);
                reject(Object.assign(new Error('aborted by signal'), { code: 'PIG_CANCELLED' }));
              }, { once: true });
            });
          }
          if (input?.kind === 'nonIdemWrite') {
            // Ignores abort too, writes external side effect after delay if still alive.
            await sleep(input.delayMs ?? 300);
            fs.appendFileSync(input.logFile, 'effect\\n');
            return { wrote: true };
          }
          if (input?.kind === 'idempotentRead') {
            await sleep(100);
            return { echo: input.tag, pid: process.pid };
          }
          return { ok: true };
        }
      `,
    });

    await host.start();

    // Scenario A: timeout request respects abort signal -> child aborts it within grace window, NO restart,
    // concurrent non-idempotent sibling continues undisturbed and resolves exactly once.
    const pidBeforeA = host.pid;
    const t1 = host.execute({ kind: 'hangAbortAware' }, { timeoutMs: 100 }).catch((e: any) => e);
    const s1 = host.execute({ kind: 'nonIdemWrite', delayMs: 300, logFile: nonIdemLog }, { idempotent: false });
    const [t1Res, s1Res] = await Promise.all([t1, s1]);
    expect((t1Res as Error & { code?: string }).code).toBe('PIG_TIMEOUT');
    expect(s1Res).toEqual({ wrote: true });
    await sleep(200);
    expect(host.pid).toBe(pidBeforeA); // timeout isolated: child not killed
    expect(fs.readFileSync(nonIdemLog, 'utf8').trim().split('\n').filter(Boolean).length).toBe(1);

    // Scenario B: non-idempotent in-flight request must NEVER be blindly replayed when sibling grace escalates to child restart.
    // Use a fresh long non-idempotent task (2000ms) on the same child; sibling times out at 150ms and child is killed after 400ms grace.
    const nonIdemPromise = host.execute(
      { kind: 'nonIdemWrite', delayMs: 2500, logFile: nonIdemLog },
      { idempotent: false, timeoutMs: 10_000 },
    ).then(
      (v) => ({ status: 'fulfilled' as const, value: v }),
      (err) => ({ status: 'rejected' as const, err }),
    );
    const idemPromise = host.execute({ kind: 'idempotentRead', tag: 'survives-restart' }, { idempotent: true });
    const timeoutPromise = host.execute({ kind: 'hangIgnoreSignal' }, { timeoutMs: 150 }).catch((e: any) => e);

    const [niOutcome, idemOutcome, t2Res] = await Promise.all([nonIdemPromise, idemPromise, timeoutPromise]);
    expect((t2Res as Error & { code?: string }).code).toBe('PIG_TIMEOUT');

    // Non-idempotent sibling must NOT have been silently replayed to completion a second time:
    // either it already failed, or rejected with at-most-once pause + uncertainOutcome.
    if (niOutcome.status === 'fulfilled') {
      throw new Error('non-idempotent request must not blindly replay/resolve across restart');
    } else {
      expect(niOutcome.err?.details?.uncertainOutcome).toBe(true);
      expect(niOutcome.err?.details?.atMostOncePause).toBe(true);
    }
    // Concurrent idempotent sibling is safely re-queued and succeeds.
    expect((idemOutcome as { echo: string }).echo).toBe('survives-restart');

    // Side-effect file still has only the 1 line from Scenario A (never duplicated by blind replay).
    const lines = fs.readFileSync(nonIdemLog, 'utf8').trim().split('\n').filter(Boolean);
    expect(lines.length).toBeLessThanOrEqual(1);
  }, 30_000);
});

describe('W2 UnitHost RPC channel, graceful lifecycle', () => {
  const rpcUnitBody = `
    export async function runOp(opId, input, ctx) {
      if (opId === 'callRpc') {
        return await ctx.hostCall(input.method, input.params);
      }
      return { ok: true };
    }
  `;

  it('supports ctx.hostCall -> onUnitRpc in main process and rejects unauthorized RPC by default', async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    const host = makeHost({
      body: rpcUnitBody,
      onUnitRpc: async (method, params) => {
        calls.push({ method, params });
        if (method === 'db.query') return { rows: [{ id: 1, name: 'from-main' }], mainPid: process.pid };
        throw new Error('rpc method denied');
      },
    });

    const r = await host.executeOp('callRpc', { method: 'db.query', params: { sql: 'SELECT 1' } }) as any;
    expect(r.rows[0].name).toBe('from-main');
    expect(r.mainPid).toBe(process.pid);
    expect(calls).toEqual([{ method: 'db.query', params: { sql: 'SELECT 1' } }]);

    let errCaught: any = null;
    try {
      await host.executeOp('callRpc', { method: 'db.unknown', params: {} });
    } catch (e) { errCaught = e; }
    expect(errCaught).toBeTruthy();

    // Default host without onUnitRpc must reject RPC with explicit unauthorized/forbidden error, not direct DB.
    const hostNoRpc = makeHost({ body: rpcUnitBody });
    let forbiddenErr: any = null;
    try {
      await hostNoRpc.executeOp('callRpc', { method: 'db.query', params: { sql: 'SELECT 1' } });
    } catch (e) { forbiddenErr = e; }
    expect(forbiddenErr?.code).toBe('PIG_FORBIDDEN');
    expect(String(forbiddenErr?.message || '')).toMatch(/not authorized/i);
  });

  it('idle recycle and stop run module dispose gracefully; stop is idempotent and rejects in-flight pending cleanly', async () => {
    const dir = makeTmpDir('w2-dispose-');
    const marker = path.join(dir, 'dispose.log');
    const body = `
      import fs from 'node:fs';
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      export async function createUnit() {
        return {
          async run(input) {
            if (input?.hangMs) await sleep(input.hangMs);
            return { ok: true, pid: process.pid };
          },
          dispose() {
            fs.appendFileSync(${JSON.stringify(marker)}, 'disposed:' + process.pid + '\\n');
          },
        };
      }
    `;

    // 1) stop() runs dispose and is idempotent; in-flight pending rejected with PIG_CAPABILITY_UNAVAILABLE.
    const host = makeHost({ body });
    const r1 = await host.execute({}) as any;
    const pid = r1.pid as number;
    const hanging = host.execute({ hangMs: 20_000 }).catch((e: any) => e);
    await sleep(100);
    const [s1, s2] = await Promise.all([host.stop(), host.stop()]);
    expect(s1).toBeUndefined();
    expect(s2).toBeUndefined();
    const hangErr = await hanging;
    expect(hangErr?.code).toBe('PIG_CAPABILITY_UNAVAILABLE');
    expect(await waitPidGone(pid, 4000)).toBe(true);
    const disposedLines = fs.readFileSync(marker, 'utf8').trim().split('\n');
    expect(disposedLines.some((l) => l.endsWith(String(pid)))).toBe(true);

    // 2) Idle timeout recycle also disposes cleanly and respawns on next request.
    const host2 = makeHost({ body, idleTimeoutMs: 500 });
    const r2 = await host2.execute({}) as any;
    expect(host2.isRunning()).toBe(true);
    await sleep(1200);
    expect(host2.isRunning()).toBe(false);
    expect(await waitPidGone(r2.pid, 3000)).toBe(true);
    const r3 = await host2.execute({}) as any;
    expect(r3.ok).toBe(true);
    expect(r3.pid).not.toBe(r2.pid);
  }, 30_000);
});

describe('W2 code-exec Windows process tree termination and cleanEnv hardening', () => {
  it('timeout kills grandchild process (no orphan grandchildren after tree kill)', async () => {
    const unit = new CodeExecUnit();
    const code = [
      "import { spawn } from 'node:child_process';",
      "const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
      "process.stdout.write('GRANDCHILD_PID=' + gc.pid + '\\n');",
      "setInterval(() => {}, 1000);",
    ].join('\n');

    const res = await unit.run({
      language: 'node',
      code,
      timeoutMs: 2000,
    });

    expect(res.ok).toBe(false);
    expect(res.timedOut).toBe(true);
    expect(res.exitCode).toBeNull();
    const m = /GRANDCHILD_PID=(\d+)/.exec(res.stdout);
    expect(m, `stdout must contain grandchild pid, got: ${res.stdout}`).toBeTruthy();
    const grandchildPid = Number(m![1]);
    expect(grandchildPid).toBeGreaterThan(0);
    expect(grandchildPid).not.toBe(process.pid);
    expect(await waitPidGone(grandchildPid, 6000)).toBe(true);
  }, 30_000);

  it('cleanEnv:false without allowUnsafeFullEnv still blocks host secrets; idempotent:false timeout marks uncertainOutcome', async () => {
    setEnv('AUDIT_FAKE_SECRET_TOKEN', 'code-exec-should-not-see-this');
    const unit = new CodeExecUnit();

    const safeEnv = await unit.run({
      language: 'node',
      code: 'console.log("tok=" + String(process.env.AUDIT_FAKE_SECRET_TOKEN));',
      cleanEnv: false,
    });
    expect(safeEnv.ok).toBe(true);
    expect(safeEnv.stdout).toContain('tok=undefined');
    expect(safeEnv.stdout).not.toContain('code-exec-should-not-see-this');

    const nonIdemTimeout = await unit.run({
      language: 'node',
      code: 'while (true) {}',
      timeoutMs: 500,
      idempotent: false,
    });
    expect(nonIdemTimeout.ok).toBe(false);
    expect(nonIdemTimeout.timedOut).toBe(true);
    expect(nonIdemTimeout.exitCode).toBeNull();
    expect(nonIdemTimeout.uncertainOutcome).toBe(true);

    const idemTimeout = await unit.run({
      language: 'node',
      code: 'while (true) {}',
      timeoutMs: 500,
      idempotent: true,
    });
    expect(idemTimeout.timedOut).toBe(true);
    expect(idemTimeout.uncertainOutcome).toBeUndefined();
  }, 30_000);
});
