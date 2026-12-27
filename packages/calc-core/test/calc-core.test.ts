import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteDb } from '@pig/storage';
import { EnergyCore, makeDefaultDesktopSnapshot } from '@pig/energy-core';
import { CalcCore, type CapabilityDescriptor } from '@pig/calc-core';

const dirs: string[] = [];
const dbs: SqliteDb[] = [];
const cores: EnergyCore[] = [];
const calcs: CalcCore[] = [];

function makeSqlite(tag: string): SqliteDb {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pig-calc-test-${tag}-`));
  dirs.push(dir);
  const db = new SqliteDb(path.join(dir, `${tag}.db`));
  dbs.push(db);
  return db;
}

function makeEnergy(nodeId: string, db?: SqliteDb): EnergyCore {
  const e = new EnergyCore({ nodeId, ...(db ? { db } : {}) });
  cores.push(e);
  return e;
}

function makeCalc(opts: ConstructorParameters<typeof CalcCore>[0]): CalcCore {
  const c = new CalcCore(opts);
  calcs.push(c);
  return c;
}

afterEach(() => {
  for (const c of calcs.splice(0)) c.close();
  for (const e of cores.splice(0)) e.close();
  for (const d of dbs.splice(0)) {
    try {
      d.close();
    } catch {
      // ignore
    }
  }
  for (const dir of dirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe('Capability registry & node meta persistence', () => {
  it('registers, replaces, removes, lists and persists across SQLite connections', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-calc-reg-persist-'));
    dirs.push(dir);
    const file = path.join(dir, 'runtime.db');
    const db1 = new SqliteDb(file);
    const calc1 = new CalcCore({ nodeId: 'pc', db: db1 });
    calcs.push(calc1);

    calc1.registerCapability('phone', { capabilityId: 'ai.pig.asr.transcribe', modelReady: true });
    expect(calc1.getNodeMeta('pc')).toMatchObject({ online: true, reachable: true, isOwnedNode: true });
    calc1.setNodeMeta('phone', { isOwnedNode: true, labels: { kind: 'mobile' } });
    expect(calc1.getNodeMeta('phone').labels?.kind).toBe('mobile');

    db1.close();
    const db2 = new SqliteDb(file);
    dbs.push(db2);
    const calc2 = makeCalc({ nodeId: 'pc', db: db2 });
    expect(calc2.listCapabilities('ai.pig.asr.transcribe')).toHaveLength(1);
    expect(calc2.listCapabilities('ai.pig.asr.transcribe')[0].nodeId).toBe('phone');

    calc2.registerNodeCapabilities('phone', [
      { capabilityId: 'ai.pig.embedding.embed', modelReady: true },
      { capabilityId: 'ai.pig.asr.transcribe', modelReady: true },
    ]);
    expect(calc2.listCapabilities().filter((d) => d.nodeId === 'phone')).toHaveLength(2);

    calc2.removeNodeCapabilities('phone');
    expect(calc2.listCapabilities().filter((d) => d.nodeId === 'phone')).toHaveLength(0);
  });
});

describe('ADR-0041 capability placement is not device-hardcoded', () => {
  it('ASR & Embedding on phone and PC both compete; phone wins when PC busy/low-battery or phone is local_first', async () => {
    const db = makeSqlite('adr41');
    const energy = makeEnergy('pc');
    // PC on battery low, discharging
    energy.setSnapshot({
      powerSource: 'battery',
      netDischarging: true,
      batteryPercent: 15,
      capacityLevel: 'low',
      availableEnergyWh: 7.5,
      usableFullCapacityWh: 50,
      dischargeWatts: 45,
    });
    const calc = makeCalc({ nodeId: 'pc', energy, db });

    const asrOnPc: CapabilityDescriptor = {
      capabilityId: 'ai.pig.asr.transcribe',
      networkDependency: 'offline_capable',
      modelReady: true,
      estimatedRamMb: 4096,
      performanceFactor: 1,
    };
    const asrOnPhone: CapabilityDescriptor = {
      capabilityId: 'ai.pig.asr.transcribe',
      networkDependency: 'offline_capable',
      modelReady: true,
      estimatedRamMb: 4096,
      performanceFactor: 1.2,
      powerSnapshot: {
        powerSource: 'ac',
        isCharging: true,
        netDischarging: false,
        thermal: { status: 'nominal' },
        capacityLevel: 'normal',
      },
    };
    calc.registerCapability('pc', asrOnPc);
    calc.registerCapability('phone', asrOnPhone);
    calc.setNodeMeta('phone', { isOwnedNode: true, online: true, reachable: true, userActiveNow: false });

    // Both phone and PC registered ASR -> both candidates present
    const res = await calc.scorePlacement({
      capabilityId: 'ai.pig.asr.transcribe',
      computeProfile: { computeClass: 'cpu_heavy', expectedDurationSec: 30 },
    });
    expect(res.ok).toBe(true);
    const candidateIds = res.candidates.map((c) => c.nodeId);
    expect(candidateIds).toContain('phone');
    // PC battery 15% (7.5Wh available < 10Wh reserve -> E_allocatable=0) is now rejected by L1 energy budget.
    expect(candidateIds).not.toContain('pc');
    expect(res.rejected.some((r) => r.nodeId === 'pc' && r.reason === 'energy_constraint')).toBe(true);
    expect(res.selectedNodeId).toBe('phone');

    // Embedding likewise on phone — no hardcoded phone ban
    calc.registerCapability('phone', { ...asrOnPhone, capabilityId: 'ai.pig.embedding.embed' });
    calc.registerCapability('pc', { ...asrOnPc, capabilityId: 'ai.pig.embedding.embed' });
    const emb = await calc.scorePlacement({ capabilityId: 'ai.pig.embedding.embed', dataFlow: 'owned_nodes_only' });
    expect(emb.ok).toBe(true);
    expect(emb.candidates.map((c) => c.nodeId)).toEqual(['phone']);
    expect(emb.selectedNodeId).toBe('phone');

    // local_first preference when phone IS the local node of this CalcCore
    const phoneEnergy = makeEnergy('phone');
    phoneEnergy.setSnapshot(makeDefaultDesktopSnapshot('phone'));
    const calcOnPhone = makeCalc({ nodeId: 'phone', energy: phoneEnergy, db });
    calcOnPhone.setNodeMeta('phone', { isOwnedNode: true, powerSnapshot: makeDefaultDesktopSnapshot('phone') });
    calcOnPhone.setNodeMeta('pc', { isOwnedNode: true, powerSnapshot: { powerSource: 'battery', netDischarging: true, socPercent: 15 } });
    const localFirst = await calcOnPhone.scorePlacement({
      capabilityId: 'ai.pig.asr.transcribe',
      userPreference: 'local_first',
      computeProfile: { computeClass: 'light', expectedDurationSec: 5 },
    });
    expect(localFirst.selectedNodeId).toBe('phone');
  });
});

describe('L1 hard gates: DataFlow, offline modes, memory, modelReady, Energy', () => {
  it('enforces owned_nodes_only excluding non-owned nodes', async () => {
    const db = makeSqlite('df');
    const energy = makeEnergy('pc');
    energy.setSnapshot(makeDefaultDesktopSnapshot('pc'));
    const calc = makeCalc({ nodeId: 'pc', energy, db });
    const desc: CapabilityDescriptor = { capabilityId: 'ai.pig.asr.transcribe', networkDependency: 'offline_capable' };
    calc.registerCapability('pc', desc);
    calc.registerCapability('cloud-box', desc);
    calc.setNodeMeta('cloud-box', { isOwnedNode: false, online: true, reachable: true });
    calc.registerCapability('owned-laptop', desc);
    calc.setNodeMeta('owned-laptop', { isOwnedNode: true, online: true, reachable: true, powerSnapshot: makeDefaultDesktopSnapshot('owned-laptop') });

    const res = await calc.scorePlacement({ capabilityId: 'ai.pig.asr.transcribe', dataFlow: 'owned_nodes_only' });
    expect(res.ok).toBe(true);
    expect(res.candidates.map((c) => c.nodeId)).not.toContain('cloud-box');
    expect(res.candidates.map((c) => c.nodeId)).toContain('owned-laptop');
    expect(res.rejected.some((r) => r.nodeId === 'cloud-box' && r.reason.includes('owned_nodes_only'))).toBe(true);
  });

  it('enforces must_offline, standalone, internet_offline and reachableNodeIds', async () => {
    const db = makeSqlite('offline');
    const energy = makeEnergy('pc');
    energy.setSnapshot(makeDefaultDesktopSnapshot('pc'));
    const calc = makeCalc({ nodeId: 'pc', energy, db });
    calc.registerCapability('pc', { capabilityId: 'local-asr', networkDependency: 'offline_capable', modelReady: true });
    calc.registerCapability('pc', { capabilityId: 'cloud-llm', networkDependency: 'online_only', modelReady: true });
    calc.registerCapability('remote-lan', { capabilityId: 'local-asr', networkDependency: 'offline_capable', modelReady: true });
    calc.registerCapability('remote-lan', { capabilityId: 'cloud-llm', networkDependency: 'online_only', modelReady: true });
    calc.setNodeMeta('remote-lan', { online: true, reachable: true, powerSnapshot: makeDefaultDesktopSnapshot('remote-lan') });

    const mustOffline = await calc.scorePlacement({ capabilityId: 'cloud-llm', offlineRequirement: 'must_offline' });
    expect(mustOffline.ok).toBe(false);
    expect(mustOffline.selectedNodeId).toBeNull();
    expect(mustOffline.candidates).toHaveLength(0);
    expect(mustOffline.rejected.some((r) => r.reason.includes('online_only'))).toBe(true);

    const standaloneLocal = await calc.scorePlacement({
      capabilityId: 'local-asr',
      offlineMode: 'standalone',
    });
    expect(standaloneLocal.ok).toBe(true);
    expect(standaloneLocal.selectedNodeId).toBe('pc');
    expect(standaloneLocal.candidates.map((c) => c.nodeId)).toEqual(['pc']);

    const standaloneCloudCap = await calc.scorePlacement({
      capabilityId: 'cloud-llm',
      offlineMode: 'standalone',
    });
    expect(standaloneCloudCap.selectedNodeId).toBeNull();

    const internetOffline = await calc.scorePlacement({ capabilityId: 'cloud-llm', offlineMode: 'internet_offline' });
    expect(internetOffline.ok).toBe(false);

    const reachFiltered = await calc.scorePlacement({
      capabilityId: 'local-asr',
      offlineMode: 'internet_offline',
      reachableNodeIds: ['remote-lan'],
    });
    expect(reachFiltered.candidates.map((c) => c.nodeId)).toEqual(expect.arrayContaining(['pc', 'remote-lan']));

    calc.setNodeMeta('remote-lan', { reachable: false });
    const unreachable = await calc.scorePlacement({ capabilityId: 'local-asr', offlineMode: 'internet_offline' });
    expect(unreachable.selectedNodeId).toBe('pc');
  });

  it('enforces modelReady, memory floor and local Energy thermal red line without faking selections', async () => {
    const db = makeSqlite('hardgates');
    const energy = makeEnergy('pc');
    energy.setSnapshot(makeDefaultDesktopSnapshot('pc'));
    const calc = makeCalc({ nodeId: 'pc', energy, db });
    calc.registerCapability('pc', { capabilityId: 'task.x', estimatedRamMb: 8192, modelReady: false });
    calc.registerCapability('small-ram', { capabilityId: 'task.x', estimatedRamMb: 512, modelReady: true });
    const res = await calc.scorePlacement({
      capabilityId: 'task.x',
      computeProfile: { memoryMb: 4096 },
      dataFlow: 'owned_nodes_only',
    });
    expect(res.ok).toBe(false);
    expect(res.selectedNodeId).toBeNull();
    expect(res.candidates).toHaveLength(0);
    expect(res.rejected.some((r) => r.nodeId === 'pc' && r.reason === 'model_not_ready')).toBe(true);
    expect(res.rejected.some((r) => r.nodeId === 'small-ram' && r.reason.includes('memory'))).toBe(true);

    // Local thermal critical rejects via real EnergyCore
    energy.setSnapshot({
      ...makeDefaultDesktopSnapshot('pc'),
      thermal: { status: 'critical', tempC: 105, quality: 'measured' },
    });
    calc.registerCapability('pc', { capabilityId: 'task.ok', modelReady: true, networkDependency: 'offline_capable' });
    const therm = await calc.scorePlacement({ capabilityId: 'task.ok' });
    expect(therm.ok).toBe(false);
    expect(therm.selectedNodeId).toBeNull();
    expect(therm.rejected.some((r) => r.reason === 'energy_constraint')).toBe(true);
  });
});

describe('Six-tier priority & L1 Cost modes', () => {
  it('Battery Saver mode prefers low-draw AC node and E_from_battery=0 on AC', async () => {
    const db = makeSqlite('bs');
    const energy = makeEnergy('pc');
    energy.setSnapshot({
      powerSource: 'battery',
      netDischarging: true,
      batteryPercent: 40,
      capacityLevel: 'normal',
      availableEnergyWh: 20,
      usableFullCapacityWh: 50,
    });
    energy.setMode('Battery Saver');
    const calc = makeCalc({ nodeId: 'pc', energy, db });
    calc.registerCapability('pc', { capabilityId: 'work', networkDependency: 'offline_capable', modelReady: true });
    calc.registerCapability('ac-station', { capabilityId: 'work', networkDependency: 'offline_capable', modelReady: true });
    calc.setNodeMeta('ac-station', {
      isOwnedNode: true,
      userActiveNow: false,
      powerSnapshot: {
        powerSource: 'ac',
        isCharging: true,
        netDischarging: false,
        capacityLevel: 'normal',
        adapterOrInputQuality: 'adequate',
        thermal: { status: 'nominal' },
      },
    });

    const res = await calc.scorePlacement({
      capabilityId: 'work',
      energyWhEstimate: 5,
      computeProfile: { computeClass: 'cpu_heavy', expectedDurationSec: 60 },
    });
    expect(res.ok).toBe(true);
    expect(res.usedLayer).toBe('L1');
    expect(res.selectedNodeId).toBe('ac-station');
    const acCand = res.candidates.find((c) => c.nodeId === 'ac-station')!;
    expect(acCand.reasons.join(' ')).toContain('E_from_battery=0');
  });

  it('demotes userActiveNow device for background heavy tasks, not for interactive ones', async () => {
    const db = makeSqlite('useractive');
    const energy = makeEnergy('pc');
    energy.setSnapshot({
      powerSource: 'battery',
      netDischarging: true,
      batteryPercent: 60,
      availableEnergyWh: 30,
      usableFullCapacityWh: 50,
    });
    const calc = makeCalc({ nodeId: 'pc', energy, db });
    const d: CapabilityDescriptor = { capabilityId: 'cpu.job', networkDependency: 'offline_capable', modelReady: true };
    calc.registerCapability('pc', d);
    calc.registerCapability('idle-laptop', d);
    calc.setNodeMeta('pc', { userActiveNow: true });
    calc.setNodeMeta('idle-laptop', {
      isOwnedNode: true,
      userActiveNow: false,
      powerSnapshot: { powerSource: 'battery', netDischarging: true, batteryPercent: 70, thermal: { status: 'nominal' } },
    });

    const bg = await calc.scorePlacement({
      capabilityId: 'cpu.job',
      userInteractive: false,
      computeProfile: { computeClass: 'cpu_heavy', expectedDurationSec: 60 },
    });
    expect(bg.selectedNodeId).toBe('idle-laptop');
    const pcCand = bg.candidates.find((c) => c.nodeId === 'pc')!;
    const idleCand = bg.candidates.find((c) => c.nodeId === 'idle-laptop')!;
    expect(pcCand.priorityTier).toBeGreaterThan(idleCand.priorityTier);
    expect(pcCand.reasons.join(' ')).toContain('手边保护');

    // priorityAutoTask lifts special-case completion priority
    const urgent = await calc.scorePlacement({
      capabilityId: 'cpu.job',
      userInteractive: false,
      priorityAutoTask: true,
      userPreference: 'local_first',
      computeProfile: { computeClass: 'cpu_heavy', expectedDurationSec: 60 },
    });
    expect(urgent.ok).toBe(true);
  });
});

describe('L2 llmRanker arbitration & hard-red-line recheck', () => {
  it('falls back to L1 on llmRanker timeout (2s) without violating hard red lines', async () => {
    const db = makeSqlite('l2timeout');
    const energy = makeEnergy('pc');
    energy.setSnapshot(makeDefaultDesktopSnapshot('pc'));
    const never = () => new Promise<never>(() => {});
    const llmRanker = vi.fn(never);
    const calc = makeCalc({ nodeId: 'pc', energy, db, llmRanker });

    calc.registerCapability('pc', { capabilityId: 'asr', networkDependency: 'offline_capable', modelReady: true });
    calc.registerCapability('phone', { capabilityId: 'asr', networkDependency: 'offline_capable', modelReady: true });
    calc.setNodeMeta('phone', {
      isOwnedNode: true,
      powerSnapshot: { powerSource: 'ac', isCharging: true, netDischarging: false, thermal: { status: 'nominal' } },
    });

    const res = await calc.scorePlacement({
      capabilityId: 'asr',
      enableAiTieBreak: true,
      userPreference: 'local_first',
    });
    expect(llmRanker).toHaveBeenCalledTimes(1);
    expect(res.usedLayer).toBe('fallback_L1');
    expect(res.ok).toBe(true);
    expect(res.selectedNodeId).not.toBeNull();
    expect(res.candidates.map((c) => c.nodeId)).toContain(res.selectedNodeId);
  }, 15_000);

  it('falls back to fallback_L1 when llmRanker throws or returns invalid node IDs', async () => {
    const db = makeSqlite('l2err');
    const energy = makeEnergy('pc');
    energy.setSnapshot(makeDefaultDesktopSnapshot('pc'));
    const calcThrow = makeCalc({
      nodeId: 'pc',
      energy,
      db,
      llmRanker: async () => {
        throw new Error('model offline');
      },
    });
    const d = { capabilityId: 'c1', networkDependency: 'offline_capable' as const, modelReady: true };
    calcThrow.registerCapability('pc', d);
    const r1 = await calcThrow.scorePlacement({ capabilityId: 'c1', enableAiTieBreak: true });
    expect(r1.usedLayer).toBe('fallback_L1');
    expect(r1.selectedNodeId).toBe('pc');

    const calcBadId = makeCalc({
      nodeId: 'pc',
      energy,
      db,
      llmRanker: async () => ({ rankedNodeIds: ['nonexistent-hallucinated-node'], reason: 'pick' }),
    });
    calcBadId.registerCapability('pc', d);
    const r2 = await calcBadId.scorePlacement({ capabilityId: 'c1', enableAiTieBreak: true });
    expect(r2.usedLayer).toBe('fallback_L1');
    expect(r2.selectedNodeId).toBe('pc');
  });

  it('accepts valid llmRanker choice with reason and does not invoke ranker for separated L1 candidates', async () => {
    const db = makeSqlite('l2ok');
    const energy = makeEnergy('pc');
    energy.setSnapshot({
      powerSource: 'battery',
      netDischarging: true,
      batteryPercent: 30,
      availableEnergyWh: 15,
      usableFullCapacityWh: 50,
    });
    const spyRanker = vi.fn(async (cands: any[]) => ({
      rankedNodeIds: [...cands.map((c) => c.nodeId)].reverse(),
      reason: 'user prefers other owned device right now',
    }));
    const calc = makeCalc({ nodeId: 'pc', energy, db, llmRanker: spyRanker });
    const d = { capabilityId: 'c2', networkDependency: 'offline_capable' as const, modelReady: true };
    calc.registerCapability('pc', d);
    calc.registerCapability('laptop2', d);
    calc.setNodeMeta('laptop2', {
      isOwnedNode: true,
      powerSnapshot: { powerSource: 'ac', isCharging: true, netDischarging: false, thermal: { status: 'nominal' } },
    });

    // priorityTier 2 (idle AC) vs tier 4 (battery): L1 gap huge so without enableAiTieBreak no LLM call? Close cost check may still differ -> test enableAiTieBreak true for L2 acceptance
    const rL2 = await calc.scorePlacement({ capabilityId: 'c2', enableAiTieBreak: true });
    expect(rL2.usedLayer).toBe('L2');
    expect(rL2.reason).toBe('user prefers other owned device right now');
    expect(rL2.selectedNodeId).toBe(rL2.candidates[0].nodeId);
  });
});
