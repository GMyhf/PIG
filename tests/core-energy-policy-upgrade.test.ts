import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { SqliteDb } from '@pig/storage';
import { PigException } from '@pig/contract';
import { EnergyCore, makeDefaultDesktopSnapshot } from '@pig/energy-core';
import { CalcCore } from '@pig/calc-core';
import { CredentialVault } from '@pig/vault';
import { EventBus } from '@pig/events';
import { OfflinePreflight } from '../packages/runtime/src/offline.js';
import { createPowerPcSampler } from '../packages/runtime/src/power-sampler.js';

const dirs: string[] = [];
const dbs: SqliteDb[] = [];
const closables: Array<() => void | Promise<void>> = [];

function tempDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
}

function makeDb(tag: string): SqliteDb {
  const db = new SqliteDb(path.join(tempDir(`pig-up-${tag}-`), 'test.db'));
  dbs.push(db);
  return db;
}

async function waitFor(cond: () => boolean, timeoutMs = 4000, stepMs = 40): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  if (!cond()) throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

afterEach(async () => {
  for (const fn of closables.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      // ignore cleanup errors
    }
  }
  for (const db of dbs.splice(0)) {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
  for (const d of dirs.splice(0)) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe('EnergyCore transactional reservations, settlement, assertEnergyAllowed & capacity adjustments', () => {
  it('prevents non-AC oversell inside tx, supports idempotent reservationId and atomic settleReservation delta', () => {
    const core = new EnergyCore({ nodeId: 'bat-pc', db: makeDb('en-res'), reservePercent: 0.2 });
    closables.push(() => core.close());
    core.setSnapshot({
      nodeId: 'bat-pc',
      powerSource: 'battery',
      netDischarging: true,
      chargingState: 'discharging',
      batteryPercent: 50,
      availableEnergyWh: 25,
      usableFullCapacityWh: 50,
      thermal: { status: 'nominal', tempC: 40, quality: 'measured' },
    });
    expect(core.getBudgetState().E_allocatable).toBeCloseTo(15, 6);

    const r1 = core.reserveEnergy({ taskId: 't1', energyWh: 10, reservationId: 'res-fixed-1' });
    expect(r1.state).toBe('active');
    const replay = core.reserveEnergy({ taskId: 't1', energyWh: 10, reservationId: 'res-fixed-1' });
    expect(replay.reservationId).toBe('res-fixed-1');
    expect(core.getBudgetState().E_committed).toBeCloseTo(10, 6);

    // Only 5Wh allocatable left; 6Wh must be rejected with PIG_ENERGY_CONSTRAINT.
    let rejected: unknown;
    try {
      core.reserveEnergy({ taskId: 't2', energyWh: 6 });
    } catch (err) {
      rejected = err;
    }
    expect((rejected as { code?: string }).code).toBe('PIG_ENERGY_CONSTRAINT');
    expect(core.getBudgetState().E_committed).toBeCloseTo(10, 6);

    const r2 = core.reserveEnergy({ taskId: 't2', energyWh: 5 });
    expect(core.getBudgetState().E_allocatable).toBeCloseTo(0, 6);

    const settled = core.settleReservation(r1.reservationId, 8, { durationSec: 60, computeClass: 'light' });
    expect(settled.reservedWh).toBe(10);
    expect(settled.actualWh).toBe(8);
    expect(settled.deltaWh).toBeCloseTo(-2, 6);
    expect(settled.released).toBe(true);
    // r1 released (8Wh historical actual not counted in committed), r2 still active (5Wh) -> committed=5, allocatable=10.
    expect(core.getBudgetState().E_committed).toBeCloseTo(5, 6);
    expect(core.getBudgetState().E_allocatable).toBeCloseTo(10, 6);

    // Settlement is idempotent and writes energy_history.
    const histRow1 = core.db.raw.prepare('SELECT samples FROM energy_history').all() as Array<{ samples: number }>;
    const totalSamples1 = histRow1.reduce((s, r) => s + Number(r.samples), 0);
    expect(totalSamples1).toBeGreaterThanOrEqual(1);
    const settledAgain = core.settleReservation(r1.reservationId, 8);
    expect(settledAgain.actualWh).toBe(8);
    const histRow2 = core.db.raw.prepare('SELECT samples FROM energy_history').all() as Array<{ samples: number }>;
    expect(histRow2.reduce((s, r) => s + Number(r.samples), 0)).toBe(totalSamples1);

    core.releaseReservation(r2.reservationId);
    expect(core.getBudgetState().E_committed).toBe(0);
  });

  it('assertEnergyAllowed throws PigException code PIG_ENERGY_CONSTRAINT, returns reasons, and recordExecutionEnergy accepts durationMs/energyWh', () => {
    const core = new EnergyCore({ nodeId: 'pc-x', db: makeDb('en-assert') });
    closables.push(() => core.close());
    core.setSnapshot({
      powerSource: 'battery',
      netDischarging: true,
      batteryPercent: 50,
      availableEnergyWh: 20,
      usableFullCapacityWh: 40,
      thermal: { status: 'critical', tempC: 100, quality: 'measured' },
    });
    const constraint = core.getEnergyConstraint();
    expect(constraint.allowed).toBe(false);
    expect(Array.isArray(constraint.reasons)).toBe(true);
    expect(constraint.reasons).toContain('thermal_critical');

    let err: unknown;
    try {
      core.assertEnergyAllowed({ energyWh: 1, computeClass: 'cpu_heavy', durationS: 10 });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(PigException);
    expect((err as PigException).code).toBe('PIG_ENERGY_CONSTRAINT');

    core.recordExecutionEnergy({ unitId: 'u1', computeClass: 'light', durationMs: 2000, energyWh: 0.05 });
    const est = core.estimateTaskEnergy({ unitId: 'u1', computeClass: 'light' });
    expect(est.samples).toBe(1);
    expect(est.expectedWatts).toBeCloseTo(90, 6);
  });

  it('treats usableFullCapacityWh as health-adjusted (no double ratio multiply) and tightens E_allocatable under Battery Saver / batterySaverOn', () => {
    const core = new EnergyCore({ nodeId: 'bat-h', db: makeDb('en-cap'), reservePercent: 0.2 });
    closables.push(() => core.close());
    core.setSnapshot({
      powerSource: 'battery',
      netDischarging: true,
      batteryPercent: 50,
      availableEnergyWh: 25,
      usableFullCapacityWh: 50,
      health: { fullChargeDesignRatio: 0.8, cycleCount: 300 },
      batterySaverOn: false,
    });
    const normal = core.getBudgetState();
    expect(normal.usableFullCapacityWh).toBeCloseTo(50, 6);
    expect(normal.E_reserve).toBeCloseTo(10, 6);
    expect(normal.E_allocatable).toBeCloseTo(15, 6);

    core.setMode('Battery Saver');
    core.setSnapshot({
      powerSource: 'battery',
      netDischarging: true,
      batteryPercent: 50,
      availableEnergyWh: 25,
      usableFullCapacityWh: 50,
      health: { fullChargeDesignRatio: 0.8 },
      batterySaverOn: true,
    });
    const saver = core.getBudgetState();
    expect(saver.E_allocatable).toBeLessThan(normal.E_allocatable);
    expect(saver.reservePercent).toBeGreaterThan(0.2);
  });
});

describe('power-sampler createPowerPcSampler', () => {
  it('maps power-pc to EnergyCore setSnapshot input with honest watt quality, caching and single-flight', async () => {
    const sampler = createPowerPcSampler({ nodeId: 'sampler-pc', cacheTtlMs: 20_000 });
    const [a, b] = await Promise.all([sampler(), sampler()]);
    expect(a.nodeId).toBe('sampler-pc');
    expect(a.powerSource).toBe(b.powerSource);

    const dw = a.dischargeWatts as { value: number | null; meta: { quality: string; source: string } };
    if (process.platform === 'win32' && dw.value === null) {
      expect(dw.meta.quality).toBe('unknown');
      expect(dw.meta.source).toBe('power-pc:cim');
    }
    const bp = a.batteryPercent as { value: number | null; meta: { quality: string; source: string } };
    if (bp.value !== null) expect(typeof bp.value).toBe('number');

    const core = new EnergyCore({ nodeId: 'sampler-pc', db: makeDb('sampler') });
    closables.push(() => core.close());
    core.setPowerSampler(sampler);
    const refreshed = await core.refreshSnapshot();
    expect(refreshed.stale).toBe(false);
    expect(refreshed.source.startsWith('power-pc')).toBe(true);
    const budget = core.getBudgetState();
    expect(typeof budget.acPower).toBe('boolean');
  }, 30_000);
});

describe('CalcCore probeLocalResources, placement metadata, dispatchTask & fenced task migration', () => {
  it('probeLocalResources populates node_meta and scorePlacement exposes endpointUrl/resourceSnapshot', async () => {
    const calc = new CalcCore({ nodeId: 'local-calc', db: makeDb('calc-res') });
    closables.push(() => calc.close());
    const res = await calc.probeLocalResources();
    expect(res.deliveryClass).toBe('official_core');
    expect(typeof res.cpuModel).toBe('string');
    expect(res.cpuCores).toBeGreaterThan(0);
    expect(res.totalMemoryMb).toBeGreaterThan(0);
    expect(res.availableMemoryMb).toBeGreaterThan(0);
    expect(Array.isArray(res.gpuModels)).toBe(true);
    expect(calc.getNodeMeta('local-calc').availableMemoryMb).toBe(res.availableMemoryMb);

    calc.registerCapability('remote-n1', { capabilityId: 'cap.x', modelReady: true, endpointUrl: 'http://127.0.0.1:19999' });
    calc.setNodeMeta('remote-n1', { endpointUrl: 'http://127.0.0.1:19999', resourceSnapshot: { cpuModel: 'RemoteCPU' } });
    const placement = await calc.scorePlacement({ capabilityId: 'cap.x' });
    const c = placement.candidates.find((x) => x.nodeId === 'remote-n1');
    expect(c).toBeDefined();
    expect(c!.endpointUrl).toBe('http://127.0.0.1:19999');
    expect(c!.resourceSnapshot).toMatchObject({ cpuModel: 'RemoteCPU' });
  }, 20_000);

  it('dispatchTask reserves & settles energy locally, releases on failure, and blocks when budget exceeded', async () => {
    const energy = new EnergyCore({ nodeId: 'local-calc', db: makeDb('calc-disp-en') });
    closables.push(() => energy.close());
    const acEnergy = makeDefaultDesktopSnapshot('local-calc');
    energy.setSnapshot(acEnergy);

    const calls: Array<{ id: string; opts: any }> = [];
    let shouldFail = false;
    const gateway = {
      invoke: async (id: string, _input: unknown, opts: any) => {
        calls.push({ id, opts });
        if (shouldFail) throw new PigException('PIG_UPSTREAM_ERROR', 'mock execution failed');
        return { ok: true, durationMs: 120, avgWatts: 30 };
      },
    };
    const calc = new CalcCore({ nodeId: 'local-calc', energy, gateway, db: makeDb('calc-disp') });
    closables.push(() => calc.close());
    calc.registerCapability('local-calc', { capabilityId: 'cap.local', modelReady: true });
    calc.setNodeMeta('local-calc', { powerSnapshot: acEnergy });

    const okRes = await calc.dispatchTask({ capabilityId: 'cap.local', taskId: 'task-d1', input: { a: 1 } });
    expect(okRes.dispatchedNodeId).toBe('local-calc');
    expect(calls[0].opts.targetNodeId).toBe('local-calc');
    expect(energy.getBudgetState().E_committed).toBe(0);
    const histCount = Number((energy.db.raw.prepare('SELECT COUNT(*) AS c FROM energy_history').get() as { c: number }).c);
    expect(histCount).toBeGreaterThanOrEqual(1);

    shouldFail = true;
    await expect(calc.dispatchTask({ capabilityId: 'cap.local', taskId: 'task-d2' })).rejects.toThrow('mock execution failed');
    expect(energy.getBudgetState().E_committed).toBe(0);

    // Battery with zero allocatable energy -> rejects before calling gateway.
    shouldFail = false;
    const lowSnap = energy.setSnapshot({
      powerSource: 'battery',
      netDischarging: true,
      batteryPercent: 5,
      capacityLevel: 'low',
      availableEnergyWh: 1,
      usableFullCapacityWh: 20,
      thermal: { status: 'nominal', tempC: 30 },
    });
    calc.setNodeMeta('local-calc', { powerSnapshot: lowSnap });
    const before = calls.length;
    const lowDispatch = await calc.dispatchTask({ capabilityId: 'cap.local', taskId: 'task-d3' });
    // L1 placement now enforces computed battery budget before dispatch; non-eligible placement never invokes gateway.
    expect(lowDispatch.dispatchedNodeId).toBeNull();
    expect(lowDispatch.placement.ok).toBe(false);
    expect(lowDispatch.placement.rejected.some((r) => r.reason === 'energy_constraint')).toBe(true);
    expect(calls.length).toBe(before);
    expect(energy.getBudgetState().E_committed).toBe(0);
  });

  it('beginTask/heartbeat/assertTaskFencing/migrateTask perform fenced checkpoint handoff and block split-brain', async () => {
    const events: string[] = [];
    let failStop = false;
    const gateway = {
      invoke: async (capId: string, input: any, opts: any) => {
        events.push(`${capId}@${opts?.targetNodeId}`);
        if (capId === 'task.stop') {
          if (failStop) throw new Error('old node unreachable / busy');
          return { stopped: true };
        }
        return { ok: true, receivedToken: input.fencingToken };
      },
    };
    const calc = new CalcCore({ nodeId: 'coord-1', gateway, db: makeDb('calc-mig') });
    closables.push(() => calc.close());

    const begun = calc.beginTask('mt-1', 'old-node', { capabilityId: 'task.run', checkpointRef: 'ckpt-1' });
    expect(begun.fencingToken).toBe(1);
    expect(begun.attemptId).toBe(1);
    const hb = calc.heartbeatTask('mt-1', 1, { checkpointRef: 'ckpt-2' });
    expect(hb.checkpointRef).toBe('ckpt-2');

    const migrated = await calc.migrateTask('mt-1', 'new-node', { checkpointRef: 'ckpt-2' });
    expect(migrated.fencingToken).toBe(2);
    expect(migrated.attemptId).toBe(2);
    expect(migrated.nodeId).toBe('new-node');
    expect(events).toEqual(['task.stop@old-node', 'task.run@new-node']);
    expect(() => calc.assertTaskFencing('mt-1', 1)).toThrowError(expect.objectContaining({ code: 'PIG_LEASE_LOST' }));
    expect(calc.assertTaskFencing('mt-1', 2).nodeId).toBe('new-node');
    const oldAttempt = calc.db.raw
      .prepare("SELECT status FROM calc_task_attempts WHERE task_id = 'mt-1' AND attempt_id = 1")
      .get() as { status: string };
    expect(oldAttempt.status).toBe('migrating_old_stopped');

    // Old node refuses/fails to stop -> reject migration and leave old owner/token intact (no split-brain).
    calc.beginTask('mt-2', 'old-node', { capabilityId: 'task.run' });
    events.length = 0;
    failStop = true;
    await expect(calc.migrateTask('mt-2', 'new-node', { checkpointRef: 'ckpt-x' })).rejects.toBeDefined();
    const after = calc.getTask('mt-2')!;
    expect(after.nodeId).toBe('old-node');
    expect(after.fencingToken).toBe(1);
    expect(calc.assertTaskFencing('mt-2', 1).status).toBe('running');
    expect(events).toEqual(['task.stop@old-node']); // never started task.run on new-node
  });
});

describe('CredentialVault real Windows DPAPI & upgradeProtection migration', () => {
  it('uses real Windows DPAPI without plaintext kek.bin and reopens encrypted vault', () => {
    const dir = tempDir('pig-vault-dpapi-');
    const v1 = new CredentialVault({ dir, protection: 'dpapi' });
    expect(v1.getEffectiveProtection()).toBe(process.platform === 'win32' ? 'dpapi' : 'file_key');
    if (process.platform === 'win32') {
      expect(fs.existsSync(path.join(dir, 'kek.dpapi'))).toBe(true);
      expect(fs.existsSync(path.join(dir, 'kek.bin'))).toBe(false);
    }
    const { credentialRef } = v1.putSecret({ token: 'real-dpapi-secret-778899' }, { label: 'dpapi-label' });

    // Reopen without explicit protection: auto-detects stored dpapi meta.
    const v2 = new CredentialVault({ dir });
    expect(v2.getEffectiveProtection()).toBe(v1.getEffectiveProtection());
    expect(v2.getSecret(credentialRef)).toEqual({ token: 'real-dpapi-secret-778899' });
  }, 30_000);

  it('upgradeProtection migrates an existing file_key vault to DPAPI and keeps prior secrets readable', () => {
    const dir = tempDir('pig-vault-upgrade-');
    const fk = new CredentialVault({ dir, protection: 'file_key' });
    const { credentialRef } = fk.putSecret({ apiKey: 'sk-before-upgrade-999' });
    expect(fs.existsSync(path.join(dir, 'kek.bin'))).toBe(true);

    const up = fk.upgradeProtection();
    if (process.platform === 'win32') {
      expect(up.ok).toBe(true);
      expect(up.deliveryClass).toBe('official_core');
      expect(fk.getEffectiveProtection()).toBe('dpapi');
      expect(fs.existsSync(path.join(dir, 'kek.dpapi'))).toBe(true);
      expect(fs.existsSync(path.join(dir, 'kek.bin'))).toBe(false);
      expect(fk.getSecret(credentialRef)).toEqual({ apiKey: 'sk-before-upgrade-999' });
    } else {
      expect(up.ok).toBe(false);
      expect(typeof up.reason).toBe('string');
    }

    const reopened = new CredentialVault({ dir, protection: 'dpapi' });
    expect(reopened.getSecret(credentialRef)).toEqual({ apiKey: 'sk-before-upgrade-999' });
  }, 30_000);
});

describe('EventBus startAutoFlush / stopAutoFlush', () => {
  it('delivers row target_url and override targetUrl to a real local HTTP endpoint on timer ticks', async () => {
    const received: any[] = [];
    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/v1/events:ingest') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          const parsed = JSON.parse(body) as { events: any[] };
          received.push(...parsed.events);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ deliveredEventIds: parsed.events.map((e) => e.id) }));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${addr.port}`;
    closables.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

    const bus = new EventBus({ db: makeDb('ev-auto') });
    closables.push(() => bus.close());

    const ev1 = bus.publish({ type: 'ai.pig.test.auto1', data: { n: 1 } }, { targetUrl: url });
    bus.startAutoFlush({ intervalMs: 50 });
    await waitFor(() => bus.getOutboxRow(ev1.id)?.status === 'delivered', 4000);
    expect(received.some((e) => e.id === ev1.id)).toBe(true);

    // Row without target_url delivered via override targetUrl.
    bus.stopAutoFlush();
    const ev2 = bus.publish({ type: 'ai.pig.test.auto2', data: { n: 2 } });
    expect(bus.getOutboxRow(ev2.id)?.target_url).toBeNull();
    bus.startAutoFlush({ intervalMs: 50, targetUrl: url, consumerId: 'auto-consumer-1' });
    await waitFor(() => bus.getOutboxRow(ev2.id)?.status === 'delivered', 4000);
    expect(received.some((e) => e.id === ev2.id)).toBe(true);

    // stopAutoFlush halts further timer deliveries.
    bus.stopAutoFlush();
    const ev3 = bus.publish({ type: 'ai.pig.test.auto3', data: { n: 3 } }, { targetUrl: url });
    await new Promise((r) => setTimeout(r, 200));
    expect(bus.getOutboxRow(ev3.id)?.status).toBe('pending');
  });
});

describe('OfflinePreflight computeClass mapping and check_7 thermal field fix', () => {
  it('passes cpu_heavy instead of medium to estimateTaskEnergy and reads thermal from snapshot/budget/snapshot probe', async () => {
    const seenClasses: string[] = [];
    const mockEnergy = {
      estimateTaskEnergy: (p: { computeClass?: string }) => {
        seenClasses.push(String(p.computeClass));
        return {
          runtimeSec: { expected: 30, conservative: 42 },
          energyWh: { min: 0.4, expected: 0.5, conservative: 0.7 },
        };
      },
      getBudgetState: () => ({
        acPower: true,
        E_allocatable: Number.POSITIVE_INFINITY,
        snapshot: { thermal: { status: 'critical' } },
      }),
    };
    const preflight = new OfflinePreflight({ energy: mockEnergy });
    const reportLlm = await preflight.run({ steps: [{ kind: 'llm', requiresModel: true }] });
    const reportLight = await preflight.run({ steps: [{ kind: 'tool' }] });
    expect(seenClasses).toEqual(['cpu_heavy', 'light']);
    const c7 = reportLlm.checks.find((c) => c.id === 'check_7')!;
    expect(c7.status).toBe('fail');
    expect(c7.missingItems).toContain('thermal_critical');

    // Real EnergyCore budget shape (no thermal field on budget, thermal via getPowerSnapshot) also works.
    const core = new EnergyCore({ nodeId: 'off-pc', db: makeDb('off-en') });
    closables.push(() => core.close());
    core.setSnapshot({ ...makeDefaultDesktopSnapshot('off-pc'), thermal: { status: 'critical', tempC: 105, quality: 'measured' } });
    const pf2 = new OfflinePreflight({ energy: core });
    const rep2 = await pf2.run({ steps: [] });
    expect(rep2.checks.find((c) => c.id === 'check_7')!.status).toBe('fail');
    expect(reportLight.overall).toBeDefined();
  });
});
