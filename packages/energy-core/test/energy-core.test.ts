import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteDb } from '@pig/storage';
import { PigException } from '@pig/contract';
import {
  EnergyCore,
  PowerSnapshotSchema,
  makeDefaultDesktopSnapshot,
  normalizePowerSnapshot,
  type PowerSnapshot,
} from '@pig/energy-core';

const tempDirs: string[] = [];
const dbs: SqliteDb[] = [];
const cores: EnergyCore[] = [];

function makeDb(label = 'energy'): { db: SqliteDb; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pig-ec-test-${label}-`));
  tempDirs.push(dir);
  const file = path.join(dir, 'energy.db');
  const db = new SqliteDb(file);
  dbs.push(db);
  return { db, file };
}

function makeCore(db: SqliteDb, opts: Partial<ConstructorParameters<typeof EnergyCore>[0]> = {}): EnergyCore {
  const core = new EnergyCore({ nodeId: 'pc-1', db, ...opts });
  cores.push(core);
  return core;
}

afterEach(() => {
  for (const c of cores.splice(0)) c.close();
  for (const d of dbs.splice(0)) {
    try {
      d.close();
    } catch {
      // ignore
    }
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe('PowerSnapshot normalization & desktop default', () => {
  it('normalizes flat numeric inputs and keeps batteryPercent null on AC desktop', () => {
    const flat = normalizePowerSnapshot({ socPercent: 80, isCharging: true }, 'pc-1');
    expect(flat.batteryPercent.value).toBe(80);
    expect(flat.netDischarging).toBe(false);
    expect(flat.batteryPercent.meta.quality).toBe('measured');
    expect(flat.nodeId).toBe('pc-1');
    expect(PowerSnapshotSchema.safeParse(flat).success).toBe(true);

    const schemaFlat = PowerSnapshotSchema.parse({ socPercent: 65, isCharging: false });
    expect(schemaFlat.batteryPercent.value).toBe(65);

    const nested = normalizePowerSnapshot(
      {
        powerSource: 'battery',
        netDischarging: true,
        batteryPercent: { value: 42, meta: { quality: 'estimated', source: 'test' } },
      },
      'laptop',
    );
    expect(nested.batteryPercent.value).toBe(42);
    expect(nested.batteryPercent.meta.source).toBe('test');
    expect(nested.netDischarging).toBe(true);

    const desktop = makeDefaultDesktopSnapshot('desk-1');
    expect(desktop.powerSource).toBe('ac');
    expect(desktop.chargingState).toBe('full');
    expect(desktop.netDischarging).toBe(false);
    expect(desktop.batteryPercent.value).toBeNull();
    expect(desktop.capacityLevel).toBe('full');
    expect(desktop.thermal.status).toBe('nominal');
  });

  it('setSnapshot/getPowerSnapshot persists to real SQLite and never writes 100 to batteryPercent on desktop', () => {
    const { db } = makeDb();
    const core = makeCore(db);
    const saved = core.setSnapshot(makeDefaultDesktopSnapshot('pc-1'));
    expect(saved.nodeId).toBe('pc-1');
    const got = core.getPowerSnapshot() as PowerSnapshot;
    expect(got.batteryPercent.value).toBeNull();
    expect(got.expiresAt).toBeTruthy();
  });

  it('persists snapshots on a real file across connections', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-ec-persist-'));
    tempDirs.push(dir);
    const file = path.join(dir, 'energy.db');
    const db1 = new SqliteDb(file);
    const c1 = new EnergyCore({ nodeId: 'pc-p', db: db1 });
    c1.setSnapshot(makeDefaultDesktopSnapshot('pc-p'));
    db1.close();

    const db2 = new SqliteDb(file);
    dbs.push(db2);
    const c2 = new EnergyCore({ nodeId: 'pc-p', db: db2 });
    const snap = c2.getPowerSnapshot() as PowerSnapshot;
    expect(snap.nodeId).toBe('pc-p');
    expect(snap.batteryPercent.value).toBeNull();
  });
});

describe('Task energy estimation & EWMA self-calibration', () => {
  it('uses template priors, 1.4 conservative factor and sample-count confidence bands', () => {
    const { db } = makeDb();
    const core = makeCore(db);

    expect(core.estimateTaskEnergy({ computeClass: 'light', expectedDurationSec: 3600 }).expectedWatts ?? 8).toBe(8);
    const light = core.estimateTaskEnergy({ computeClass: 'light', expectedDurationSec: 3600 });
    expect(light.energyWh.expected).toBeCloseTo(8, 6);
    expect(light.energyWh.conservative).toBe(1.4 * light.energyWh.expected);
    expect(light.runtimeSec.conservative).toBe(1.4 * light.runtimeSec.expected);
    expect(light.energyWh.min).toBe(light.energyWh.expected * 0.8);
    expect(light.confidence).toBe('low');

    expect(core.estimateTaskEnergy({ computeClass: 'cpu_heavy' }).expectedWatts).toBe(45);
    expect(core.estimateTaskEnergy({ computeClass: 'gpu_req' }).expectedWatts).toBe(120);
    expect(core.estimateTaskEnergy({ computeClass: 'npu_opt' }).expectedWatts).toBe(18);

    const profile = { unitId: 'u-asr', modelId: 'paraformer', sizeBucket: 'm', computeClass: 'cpu_heavy' as const };
    for (let i = 0; i < 4; i++) {
      core.recordExecutionEnergy({ ...profile, durationSec: 100, avgWatts: 50 });
    }
    const s4 = core.estimateTaskEnergy({ ...profile });
    expect(s4.samples).toBe(4);
    expect(s4.confidence).toBe('low');

    core.recordExecutionEnergy({ ...profile, durationSec: 100, avgWatts: 50 });
    const s5 = core.estimateTaskEnergy({ ...profile });
    expect(s5.samples).toBe(5);
    expect(s5.confidence).toBe('medium');
    expect(s5.energyWh.conservative).toBe(1.4 * s5.energyWh.expected);

    for (let i = 0; i < 25; i++) {
      core.recordExecutionEnergy({ ...profile, durationSec: 100, avgWatts: 50 });
    }
    const s30 = core.estimateTaskEnergy({ ...profile });
    expect(s30.samples).toBe(30);
    expect(s30.confidence).toBe('high');
    expect(s30.expectedWatts).toBeCloseTo(50, 1);
    // Duration learned from history when expectedDurationSec omitted
    expect(s30.runtimeSec.expected).toBeCloseTo(100, 1);
  });

  it('raises conservative factor to 1.5 when historical variance is high', () => {
    const { db } = makeDb();
    const core = makeCore(db);
    const p = { unitId: 'u-var', computeClass: 'light' as const };
    for (let i = 0; i < 12; i++) {
      core.recordExecutionEnergy({ ...p, durationSec: 60, avgWatts: i % 2 === 0 ? 5 : 40 });
    }
    const est = core.estimateTaskEnergy({ ...p });
    expect(est.confidence).toBe('medium');
    expect(est.energyWh.conservative).toBeCloseTo(1.5 * est.energyWh.expected, 8);
  });

  it('survives SQLite reopen and rejects invalid history records', () => {
    const { db, file } = makeDb('hist-persist');
    const core = makeCore(db);
    core.recordExecutionEnergy({ unitId: 'u1', durationSec: 50, avgWatts: 20 });
    expect(() => core.recordExecutionEnergy({ durationSec: -1, avgWatts: 20 })).toThrow(PigException);

    const db2 = new SqliteDb(file);
    dbs.push(db2);
    const core2 = new EnergyCore({ nodeId: 'pc-1', db: db2 });
    expect(core2.estimateTaskEnergy({ unitId: 'u1' }).samples).toBe(1);
  });
});

describe('Energy budget ledger & reservations', () => {
  it('deducts E_reserve (20%) and E_committed, reserves/releases adjust allocatable', () => {
    const { db } = makeDb();
    const core = makeCore(db);
    core.setSnapshot({
      nodeId: 'pc-1',
      powerSource: 'battery',
      chargingState: 'discharging',
      netDischarging: true,
      batteryPercent: 50,
      availableEnergyWh: 25,
      usableFullCapacityWh: 50,
      capacityLevel: 'normal',
      estimatedRuntimeSec: 3600,
    });

    const b0 = core.getBudgetState();
    expect(b0.acPower).toBe(false);
    expect(b0.E_now).toBe(25);
    expect(b0.E_reserve).toBeCloseTo(10, 6);
    expect(b0.E_committed).toBe(0);
    expect(b0.E_allocatable).toBeCloseTo(15, 6);

    const r1 = core.reserveEnergy({ taskId: 'task-a', energyWh: 5, ttlMs: 60_000 });
    expect(r1.state).toBe('active');
    expect(r1.taskId).toBe('task-a');
    expect(r1.energyWh).toBe(5);
    expect(typeof r1.validUntilTaskStart).toBe('number');

    const b1 = core.getBudgetState();
    expect(b1.E_committed).toBeCloseTo(5, 6);
    expect(b1.E_allocatable).toBeCloseTo(10, 6);

    core.releaseReservation(r1.reservationId);
    const b2 = core.getBudgetState();
    expect(b2.E_committed).toBe(0);
    expect(b2.E_allocatable).toBeCloseTo(15, 6);
  });

  it('expires stale reservations and handles AC / battery_unknown states', async () => {
    const { db } = makeDb();
    const core = makeCore(db, { reservePercent: 0.25 });
    core.setSnapshot({
      powerSource: 'battery',
      netDischarging: true,
      availableEnergyWh: 40,
      usableFullCapacityWh: 40,
      batteryPercent: 100,
    });
    expect(core.getBudgetState().E_reserve).toBeCloseTo(10, 6);
    const r = core.reserveEnergy({ taskId: 't-ttl', energyWh: 7, ttlMs: 15 });
    expect(core.getBudgetState().E_committed).toBeCloseTo(7, 6);
    await new Promise((res) => setTimeout(res, 35));
    expect(core.getBudgetState().E_committed).toBe(0);
    core.releaseReservation(r.reservationId); // idempotent

    core.setSnapshot(makeDefaultDesktopSnapshot('pc-1'));
    const ac = core.getBudgetState();
    expect(ac.acPower).toBe(true);
    expect(ac.E_allocatable).toBe(Number.POSITIVE_INFINITY);

    core.setSnapshot({ powerSource: 'unknown', netDischarging: true, capacityLevel: 'unknown' });
    const unknown = core.getBudgetState();
    expect(unknown.battery_unknown).toBe(true);
  });
});

describe('Energy red lines, modes, discharge drift and stale refresh', () => {
  it('enforces thermal critical, Emergency Reserve, critical battery and budget limits', () => {
    const { db } = makeDb();
    const core = makeCore(db);

    core.setSnapshot({
      powerSource: 'battery',
      netDischarging: true,
      batteryPercent: 60,
      availableEnergyWh: 30,
      usableFullCapacityWh: 50,
      thermal: { status: 'critical', tempC: 100, quality: 'measured' },
    });
    expect(core.getEnergyConstraint().allowed).toBe(false);
    expect(core.getEnergyConstraint().reason).toBe('thermal_critical');
    expect(core.getEnergyConstraint().thermalStatus).toBe('critical');

    core.setSnapshot({
      powerSource: 'battery',
      netDischarging: true,
      batteryPercent: 60,
      availableEnergyWh: 30,
      usableFullCapacityWh: 50,
      thermal: { status: 'nominal', tempC: 40, quality: 'measured' },
    });
    core.setMode('Emergency Reserve');
    const em = core.getEnergyConstraint();
    expect(em.allowed).toBe(false);
    expect(em.reason).toBe('emergency_reserve_protected');
    // P1-CEN-6: bare allowEmergencyReserve=true can no longer bypass Emergency Reserve.
    expect(core.getEnergyConstraint({ allowEmergencyReserve: true }).allowed).toBe(false);
    expect(core.getEnergyConstraint({ interactive: true }).allowed).toBe(true);
    expect(core.getEnergyConstraint({ taskPriority: 'interactive', taskEnergyWh: 100 }).reason).toBe(
      'energy_budget_exceeded',
    );

    core.setMode('Balanced');
    expect(core.getEnergyConstraint({ taskEnergyWh: 10 }).allowed).toBe(true);
    const over = core.getEnergyConstraint({ taskEnergyWh: 25 }); // allocatable = 30 - 10 = 20
    expect(over.allowed).toBe(false);
    expect(over.reason).toBe('energy_budget_exceeded');

    // Critical capacityLevel on battery (not AC)
    core.setSnapshot({
      powerSource: 'battery',
      netDischarging: true,
      batteryPercent: 5,
      capacityLevel: 'critical',
      availableEnergyWh: 2.5,
      usableFullCapacityWh: 50,
    });
    expect(core.getEnergyConstraint().reason).toBe('emergency_reserve_protected');
  });

  it('supports all 5 modes and persists mode across instances', () => {
    const { db, file } = makeDb('modes');
    const core = makeCore(db);
    expect(core.getMode()).toBe('Balanced');
    const modes = ['Balanced', 'Performance', 'Battery Saver', 'Emergency Reserve', 'Offline Completion'] as const;
    for (const m of modes) {
      core.setMode(m);
      expect(core.getMode()).toBe(m);
    }
    const db2 = new SqliteDb(file);
    dbs.push(db2);
    const core2 = new EnergyCore({ nodeId: 'pc-1', db: db2 });
    expect(core2.getMode()).toBe('Offline Completion');
    expect(() => core.setMode('Bogus' as never)).toThrow(PigException);
  });

  it('observeDischargeRate triggers recalibrate only after 2 consecutive high cycles', () => {
    const { db } = makeDb();
    const core = makeCore(db);
    core.setSnapshot({
      powerSource: 'battery',
      netDischarging: true,
      availableEnergyWh: 20,
      batteryPercent: 40,
      dischargeWatts: 40,
    });
    expect(core.observeDischargeRate(100).recalibrate).toBe(false);
    expect(core.observeDischargeRate(40).recalibrate).toBe(false); // breaks streak

    const c1 = core.observeDischargeRate(120); // > 1.5 * 40
    expect(c1.recalibrate).toBe(false);
    const c2 = core.observeDischargeRate(120);
    expect(c2.recalibrate).toBe(true);
    expect(typeof c2.adjustedEremainingEst).toBe('number');
    expect(c2.adjustedEremainingEst).toBeGreaterThan(0);
    expect(core.observeDischargeRate(120).recalibrate).toBe(false); // counter reset
  });

  it('marks expired snapshots stale and refreshes via injected sampler on expiry', async () => {
    const { db } = makeDb();
    const core = makeCore(db);
    const pastCollected = new Date(Date.now() - 120_000).toISOString();
    core.setSnapshot({
      ...makeDefaultDesktopSnapshot('pc-1'),
      collectedAt: pastCollected,
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const stale = core.getPowerSnapshot() as PowerSnapshot;
    expect(stale.stale).toBe(true);
    expect(stale.collectedAt).toBe(pastCollected);

    let calls = 0;
    core.setPowerSampler(async () => {
      calls++;
      return { ...makeDefaultDesktopSnapshot('pc-1'), collectedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() };
    });
    const fresh = await core.getPowerSnapshot();
    expect(calls).toBe(1);
    expect(fresh.stale).toBe(false);
    expect(Date.parse(fresh.expiresAt)).toBeGreaterThan(Date.now());

    const refreshed = await core.refreshSnapshot();
    expect(calls).toBe(2);
    expect(refreshed.batteryPercent.value).toBeNull();
  });
});
