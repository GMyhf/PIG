import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PowerSnapshotSchema } from '@pig/contract';
import { PowerPcUnit, samplePower, operations, buildFallbackAcSnapshot, sampleLinuxPower } from '../src/index.js';

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length) {
    try { fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('@pig/unit-power-pc', () => {
  it('exposes ComputeUnitSpec metadata and accepts {} in validateInput', () => {
    const unit = new PowerPcUnit();
    expect(unit.unitId).toBe('@pig/unit-power-pc');
    expect(unit.capabilityId).toBe('system.power.sample');
    expect(unit.computeProfile.cpuThreadsDefault).toBe(1);
    expect(unit.validateInput({})).toEqual({});
  });

  it('samplePower returns honest nested { value, meta } snapshot without fabricating 100% on failure', async () => {
    const snap = await samplePower();
    expect(typeof snap.source).toBe('string');
    expect(['ac', 'battery', 'usb', 'wireless', 'dock', 'unknown']).toContain(snap.powerSource);
    expect(typeof snap.netDischarging).toBe('boolean');
    expect(snap.socPercent === null || typeof snap.socPercent === 'number').toBe(true);
    expect(typeof snap.isCharging).toBe('boolean');
    const bp = snap.batteryPercent as { value: number | null; meta: { quality: string; source: string } };
    expect(bp).toHaveProperty('value');
    expect(['measured', 'estimated', 'unknown']).toContain(bp.meta.quality);
    if (bp.value === null || bp.meta.quality === 'unknown') {
      expect(snap.socPercent).toBeNull();
      // Legacy contract schema requires numeric soc; rich nullable snapshot verified here.
      if (snap.powerSource !== 'ac') expect(['unknown', 'battery']).toContain(snap.powerSource);
    } else {
      expect(PowerSnapshotSchema.safeParse(snap).success).toBe(true);
    }
  }, 20_000);

  it('failure/unsupported fallback never fakes AC/100/full, while known no-battery desktop is explicit', () => {
    const fail = buildFallbackAcSnapshot('n1', 'linux_sysfs_error', 'permission denied');
    expect(fail.powerSource).toBe('unknown');
    expect(fail.socPercent).toBeNull();
    expect(fail.capacityLevel).toBe('unknown');
    expect(fail.adapterOrInputQuality).toBe('unknown');
    expect((fail.batteryPercent as { value: number | null }).value).toBeNull();

    const unsupported = buildFallbackAcSnapshot('n1', 'unsupported_platform_darwin');
    expect(unsupported.powerSource).toBe('unknown');
    expect(unsupported.socPercent).toBeNull();

    const desk = buildFallbackAcSnapshot('n1', 'linux_sysfs_no_battery', undefined, { knownNoBattery: true });
    expect(desk.powerSource).toBe('ac');
    expect(desk.batteryPercent).toMatchObject({ value: null });
    expect(desk.socPercent).toBeNull();
  });

  it('Linux charge_now*uV uses /1e12 Wh magnitude (and energy_now uWh /1e6)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-sysfs-'));
    tmpDirs.push(dir);
    const bat = path.join(dir, 'BAT0');
    fs.mkdirSync(bat, { recursive: true });
    fs.writeFileSync(path.join(bat, 'type'), 'Battery');
    fs.writeFileSync(path.join(bat, 'capacity'), '50');
    fs.writeFileSync(path.join(bat, 'status'), 'Discharging');
    // 2 Ah (2e6 uAh) at 12 V (12e6 uV) -> 24 Wh; full 4 Ah -> 48 Wh.
    fs.writeFileSync(path.join(bat, 'charge_now'), '2000000');
    fs.writeFileSync(path.join(bat, 'charge_full'), '4000000');
    fs.writeFileSync(path.join(bat, 'voltage_now'), '12000000');

    const s1 = sampleLinuxPower('linux-1', dir, path.join(dir, 'no-thermal'));
    expect(s1.powerSource).toBe('battery');
    expect((s1.availableEnergyWh as { value: number }).value).toBeCloseTo(24, 6);
    expect((s1.usableFullCapacityWh as { value: number }).value).toBeCloseTo(48, 6);
    expect(s1.socPercent).toBe(50);

    // Switch to energy_now / energy_full in uWh: 24 Wh = 24e6 uWh.
    fs.writeFileSync(path.join(bat, 'energy_now'), '24000000');
    fs.writeFileSync(path.join(bat, 'energy_full'), '48000000');
    fs.writeFileSync(path.join(bat, 'energy_full_design'), '60000000');
    const s2 = sampleLinuxPower('linux-1', dir, path.join(dir, 'no-thermal'));
    expect((s2.availableEnergyWh as { value: number }).value).toBeCloseTo(24, 6);
    expect((s2.usableFullCapacityWh as { value: number }).value).toBeCloseTo(48, 6);

    const errSnap = sampleLinuxPower('linux-1', path.join(dir, 'does-not-exist'));
    expect(errSnap.socPercent).toBeNull();
    expect(errSnap.powerSource).toBe('unknown');
  });

  it('run({}) and operations.sample delegate to samplePower and return JSON-serializable output', async () => {
    const unit = new PowerPcUnit();
    const snap = await unit.run({});
    const viaOps = await operations.sample({}, undefined);
    expect(snap.powerSource).toBe(viaOps.powerSource);
    expect(() => JSON.stringify(snap)).not.toThrow();
  }, 20_000);
});
