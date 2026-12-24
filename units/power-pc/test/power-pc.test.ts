import { describe, it, expect } from 'vitest';
import { PowerSnapshotSchema } from '@pig/contract';
import { PowerPcUnit, samplePower, operations } from '../src/index.js';

describe('@pig/unit-power-pc', () => {
  it('exposes ComputeUnitSpec metadata and accepts {} in validateInput', () => {
    const unit = new PowerPcUnit();
    expect(unit.unitId).toBe('@pig/unit-power-pc');
    expect(unit.capabilityId).toBe('system.power.sample');
    expect(unit.computeProfile.cpuThreadsDefault).toBe(1);
    expect(unit.validateInput({})).toEqual({});
  });

  it('samplePower returns EnergyCore-compatible nested { value, meta } snapshot', async () => {
    const snap = await samplePower();
    expect(typeof snap.source).toBe('string');
    expect(['ac', 'battery', 'usb', 'wireless', 'dock', 'unknown']).toContain(snap.powerSource);
    expect(typeof snap.netDischarging).toBe('boolean');
    expect(typeof snap.socPercent).toBe('number');
    expect(typeof snap.isCharging).toBe('boolean');
    const bp = snap.batteryPercent as { value: number | null; meta: { quality: string; source: string } };
    expect(bp).toHaveProperty('value');
    expect(['measured', 'estimated', 'unknown']).toContain(bp.meta.quality);
    expect(typeof bp.meta.source).toBe('string');
    expect(typeof snap.quality).toBe('string');

    // Contract-level PowerSnapshot schema must parse cleanly.
    const parsed = PowerSnapshotSchema.safeParse(snap);
    expect(parsed.success).toBe(true);
  });

  it('run({}) and operations.sample delegate to samplePower and return JSON-serializable output', async () => {
    const unit = new PowerPcUnit();
    const snap = await unit.run({});
    const viaOps = await operations.sample({}, undefined);
    expect(snap.powerSource).toBe(viaOps.powerSource);
    expect(() => JSON.stringify(snap)).not.toThrow();
  }, 20_000);
});
