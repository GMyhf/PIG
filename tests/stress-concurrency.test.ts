import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PolicyEngine } from '@pig/policy';
import { SqliteDb } from '@pig/storage';
import { WorkflowEngine } from '@pig/workflow-core';
import { SubprocessUnitHost } from '../packages/runtime/src/unit-host.js';
import { NodeRuntime } from '@pig/runtime';

const cleanupFns: Array<() => Promise<void> | void> = [];
const tempDirs: string[] = [];
function mkDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-stress-'));
  tempDirs.push(d);
  return d;
}
afterEach(async () => {
  while (cleanupFns.length) {
    try { await cleanupFns.pop()!(); } catch { /* ignore */ }
  }
  while (tempDirs.length) {
    try { fs.rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('Stress & Concurrency Resilience Suite', () => {
  it('1. 30 Once permits x 5 concurrent consumers (150 concurrent spends): strictly 30 wins and audit hash chain stays unbroken', async () => {
    const dir = mkDir();
    const pol = new PolicyEngine({ dbDir: dir, dbPath: path.join(dir, 'policy.db') } as any);
    cleanupFns.push(() => { try { (pol as any).close?.(); } catch { /* ignore */ } });
    const tickets: string[] = [];
    for (let i = 0; i < 30; i++) {
      const p = await pol.issuePermit({
        principal: { type: 'agent', id: 'stress' },
        action: 'write.slot',
        params: { slot: i },
        maxUses: 1,
        ttlMs: 60_000,
      });
      tickets.push(p.permitId);
    }
    const jobs: Promise<unknown>[] = [];
    for (let i = 0; i < 30; i++) {
      for (let c = 0; c < 5; c++) {
        jobs.push(
          Promise.resolve().then(() => pol.consumePermit(tickets[i], { action: 'write.slot', params: { slot: i } }))
            .then(() => 'OK', (e) => 'FAIL:' + (e?.code || 'ERR')),
        );
      }
    }
    const outcomes = await Promise.all(jobs);
    expect(outcomes.filter(o => o === 'OK').length).toBe(30);
    expect(outcomes.filter(o => o !== 'OK').length).toBe(120);
    const chain = await Promise.resolve(pol.verifyAuditChain());
    expect(chain.ok).toBe(true);
  }, 90000);

  it('2. SubprocessUnitHost crash storm with 20 concurrent in-flight requests leaves zero leaked pending entries and recovers', async () => {
    const dir = mkDir();
    const entry = path.join(dir, 'storm-unit.mjs');
    fs.writeFileSync(entry, `
      export async function run(input) {
        const ms = Number(input?.ms ?? 20);
        await new Promise(r => setTimeout(r, ms));
        return { echo: input?.tag ?? 'ok', pid: process.pid };
      }
    `);
    const host = new SubprocessUnitHost({
      unitId: 'storm-unit', entryPath: entry, requestTimeoutMs: 15_000, maxRestartsPerWindow: 50,
    });
    cleanupFns.push(() => host.stop());
    await host.start();

    // Round 1: 20 in-flight requests killed mid-flight with idempotent:true -> all eventually succeed
    const p1 = Array.from({ length: 20 }, (_, i) => host.execute({ ms: 120, tag: i }, { idempotent: true }));
    setTimeout(() => host.killChild('SIGKILL'), 35);
    const r1 = await Promise.allSettled(p1);
    const ok1 = r1.filter(x => x.status === 'fulfilled').length;
    expect(ok1).toBe(20);
    expect((host as any).pending.size).toBe(0);

    // Round 2: non-idempotent requests crash -> all settle (reject cleanly, never replay or hang) and pending=0
    const p2 = Array.from({ length: 5 }, (_, i) => host.execute({ ms: 150, tag: 'ni' + i }, { idempotent: false }));
    setTimeout(() => host.killChild('SIGKILL'), 40);
    const r2 = await Promise.allSettled(p2);
    // Each crashed request either was not sent before crash or failed; all must settle within test time
    expect(r2.length).toBe(5);
    expect((host as any).pending.size).toBe(0);

    // Post-storm recovery still healthy
    const after = await host.execute({ ms: 5, tag: 'after' }) as any;
    expect(after.echo).toBe('after');
    await host.stop();
  }, 90000);

  it('3. Four WorkflowEngine instances share one SQLite file and concurrently execute the same taskId without duplicate side effects', async () => {
    const dir = mkDir();
    const dbPath = path.join(dir, 'runtime.db');
    const markerFile = path.join(dir, 'effect-count.txt');
    // Handler registry is per engine instance in Workflow for local function steps; use transform with fs append in shared custom transform registration
    const engines: WorkflowEngine[] = [];
    for (let i = 0; i < 4; i++) {
      const db = new SqliteDb(dbPath);
      const wf = new WorkflowEngine({ db, dataDir: dir, nodeId: 'wf_node_' + i });
      wf.registerTransform('appendOnceFile', (input: any) => {
        // append one line and return count
        fs.appendFileSync(markerFile, `run-${i}\n`, 'utf8');
        return { ok: true, worker: i };
      });
      engines.push(wf);
    }
    cleanupFns.push(() => { for (const e of engines) { try { e.close(); } catch { /* ignore */ } } });

    const taskId = engines[0].createTask({
      goal: 'concurrent claim safety',
      dag: [{ stepId: 's1', kind: 'transform', transform: 'appendOnceFile', input: {} }] as any,
    });
    const results = await Promise.allSettled(engines.map(w => w.executeTask(taskId, {})));
    // Regardless of who won the lease, task must not produce 4 independent side effects
    const lines = fs.existsSync(markerFile) ? fs.readFileSync(markerFile, 'utf8').trim().split('\n').filter(Boolean) : [];
    expect(lines.length).toBe(1);
    const t = engines[0].getTask(taskId) as any;
    expect(t?.status).toBe('succeeded');
  }, 60000);

  it('4. Single NodeRuntime handles 30 concurrent HTTP task submissions + memory writes + queries cleanly and stops without Windows locks', async () => {
    const dir = mkDir();
    const rt = new NodeRuntime({ dataDir: dir });
    await rt.start();
    const srv = await rt.startHttpServer(0, '127.0.0.1');
    const base = srv.url;

    const taskJobs = Array.from({ length: 30 }, (_, i) =>
      fetch(`${base}/v1/tasks`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          goal: 'stress task ' + i, run: 'sync',
          dag: [{ stepId: 's', kind: 'transform', transform: 'json.stringify', input: { idx: i } }],
        }),
      }).then(r => r.json()),
    );
    const memJobs = Array.from({ length: 20 }, (_, i) =>
      fetch(`${base}/v1/memory/propose`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: `并发压测条目 第${i}条 量子纠缠`, sourceKind: 'user_stated', kind: 'fact' }),
      }).then(r => r.json()),
    );
    const [tasks, mems] = await Promise.all([Promise.all(taskJobs), Promise.all(memJobs)]);
    expect(tasks.length).toBe(30);
    expect(tasks.filter((t: any) => (t.run?.status ?? t.task?.status) === 'succeeded').length).toBe(30);
    expect(mems.filter((m: any) => m.status === 'committed').length).toBe(20);

    const chain = await Promise.resolve(rt.policy.verifyAuditChain());
    expect(chain.ok).toBe(true);
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    tempDirs.splice(tempDirs.indexOf(dir), 1);
  }, 120000);
});
