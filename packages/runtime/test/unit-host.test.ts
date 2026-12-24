import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SubprocessUnitHost } from '../src/unit-host.js';
import { LifecycleManager } from '../src/lifecycle.js';

const tempDirs: string[] = [];
const hosts: SubprocessUnitHost[] = [];

function tmpDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function writeTestUnit(dir: string): string {
  const entry = path.join(dir, 'unit.mjs');
  fs.writeFileSync(entry, `
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function createUnit() {
  return {
    async run(input) {
      return { sum: input.a + input.b, ts: Date.now(), pid: process.pid };
    },
    async runOp(opId, input, ctx) {
      if (opId === 'run') return { sum: input.a + input.b, ts: Date.now(), pid: process.pid };
      if (opId === 'typed') return { arr: new Float32Array([input.x, 2]), echo: input.buf };
      if (opId === 'slow') {
        const ms = (input && input.ms) || 2000;
        await sleep(ms);
        return { done: true, slept: ms };
      }
      if (opId === 'crash') {
        process.exit(99);
      }
      throw Object.assign(new Error('bad op'), { code: 'PIG_CAPABILITY_UNAVAILABLE' });
    },
  };
}
export const operations = {
  viaModule: async (input) => ({ viaModule: true, value: input.value }),
};
`, 'utf8');
  return entry;
}

function makeHost(opts: Partial<ConstructorParameters<typeof SubprocessUnitHost>[0]> & { dir?: string } = {}): SubprocessUnitHost {
  const dir = opts.dir ?? tmpDir('pig-unit-host-');
  const entryPath = opts.entryPath ?? writeTestUnit(dir);
  const host = new SubprocessUnitHost({
    unitId: opts.unitId ?? 'test-unit',
    entryPath,
    idleTimeoutMs: opts.idleTimeoutMs ?? 600_000,
    requestTimeoutMs: opts.requestTimeoutMs ?? 20_000,
    maxRestartsPerWindow: opts.maxRestartsPerWindow,
    restartWindowMs: opts.restartWindowMs,
    onCrash: opts.onCrash,
  });
  hosts.push(host);
  return host;
}

afterEach(async () => {
  while (hosts.length) {
    try { await hosts.pop()!.stop(); } catch { /* ignore */ }
  }
  await sleep(100);
  while (tempDirs.length) {
    try { fs.rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('SubprocessUnitHost', () => {
  it('executes normally, survives child process.exit(99) crash with auto-restart and subsequent recovery', async () => {
    const crashInfos: Array<{ exitCode?: number | null; signal?: string | null; restartCount: number }> = [];
    const host = makeHost({
      onCrash: (info) => crashInfos.push(info),
    });

    const r1 = await host.execute({ a: 2, b: 3 });
    expect(r1).toMatchObject({ sum: 5 });
    expect(host.isRunning()).toBe(true);
    const firstPid = host.pid;
    expect(firstPid).toBeGreaterThan(0);

    // Module-level operations dispatch via fallback (instance has runOp -> runOp handles unknown; test operations on a unit without runOp)
    // Advanced serialization check: Float32Array + Buffer roundtrip without base64.
    const typed = await host.executeOp('typed', { x: 1.5, buf: Buffer.from('abc') }) as any;
    expect(typed.arr[0]).toBeCloseTo(1.5);
    expect(Buffer.from(typed.echo).toString()).toBe('abc');

    // Crash inside child process -> parent stays alive, crash callback fires, restartCount increments.
    await expect(host.executeOp('crash', {})).rejects.toBeTruthy();
    expect(crashInfos.length).toBeGreaterThanOrEqual(1);
    expect(crashInfos.some((c) => c.exitCode === 99)).toBe(true);
    expect(host.restartCount).toBeGreaterThanOrEqual(1);

    await sleep(200);
    const r2 = await host.execute({ a: 10, b: 20 }) as any;
    expect(r2.sum).toBe(30);
    expect(r2.pid).not.toBe(firstPid);
  }, 30_000);

  it('recovers from external killChild(SIGKILL) and survives request timeout by restarting cleanly', async () => {
    const host = makeHost();
    const r1 = await host.execute({ a: 1, b: 1 }) as any;
    expect(r1.sum).toBe(2);

    host.killChild('SIGKILL');
    // Subsequent (or auto-retried) execution re-launches child and succeeds.
    const r2 = await host.execute({ a: 3, b: 4 }) as any;
    expect(r2.sum).toBe(7);

    // Timeout request (3s slow task, 500ms timeout) rejects with PIG_TIMEOUT and kills hung child.
    let caught: any = null;
    try {
      await host.executeOp('slow', { ms: 3000 }, { timeoutMs: 500 });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeTruthy();
    expect(caught.code).toBe('PIG_TIMEOUT');

    // Subsequent request still works after timeout kill.
    const r3 = await host.execute({ a: 8, b: 9 }) as any;
    expect(r3.sum).toBe(17);
  }, 30_000);

  it('reclaims idle child process and re-spawns on next request; stop leaves no orphan', async () => {
    const host = makeHost({ idleTimeoutMs: 800 });
    await host.execute({ a: 5, b: 6 });
    expect(host.isRunning()).toBe(true);
    await sleep(1500);
    expect(host.isRunning()).toBe(false);

    const r = await host.execute({ a: 7, b: 8 }) as any;
    expect(r.sum).toBe(15);
    expect(host.isRunning()).toBe(true);
    const pid = host.pid!;

    await host.stop();
    expect(host.isRunning()).toBe(false);
    await sleep(100);
    let alive = true;
    try { process.kill(pid, 0); } catch { alive = false; }
    expect(alive).toBe(false);
  }, 20_000);
});

describe('LifecycleManager', () => {
  it('orders init/start topologically, stops in reverse with timeout guard, and rejects cycles', async () => {
    const lm = new LifecycleManager();
    const events: string[] = [];
    lm.register({
      id: 'b',
      dependsOn: ['a'],
      init: () => { events.push('init:b'); },
      start: () => { events.push('start:b'); },
      stop: async () => { await new Promise((r) => setTimeout(r, 5000)); },
    });
    lm.register({ id: 'a', dependsOn: [], init: () => { events.push('init:a'); } });
    expect(lm.topoOrder()).toEqual(['a', 'b']);
    await lm.init({});
    await lm.start();
    await lm.stop(50);
    expect(events).toEqual(['init:a', 'init:b', 'start:b']);

    const cyc = new LifecycleManager();
    cyc.register({ id: 'x', dependsOn: ['y'] });
    cyc.register({ id: 'y', dependsOn: ['x'] });
    expect(() => cyc.topoOrder()).toThrowError(/cycle|circular/i);
    try { cyc.topoOrder(); } catch (e: any) { expect(e.code).toBe('PIG_PRECONDITION_FAILED'); }
  });
});
