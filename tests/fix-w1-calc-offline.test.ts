import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { EnergyCore, isAcPowerSource, makeDefaultDesktopSnapshot, normalizePowerSnapshot } from '@pig/energy-core';
import { CalcCore, createProviderLlmRanker } from '@pig/calc-core';
import { ProviderCore } from '@pig/provider-core';
import { ModelStore } from '../packages/runtime/src/model-store.js';
import { OfflinePreflight } from '../packages/runtime/src/offline.js';
import { mapPowerPcOutput } from '../packages/runtime/src/power-sampler.js';
import { buildFallbackAcSnapshot } from '../units/power-pc/src/index.js';

const tmpDirs: string[] = [];
const closables: Array<{ close?: () => void }> = [];

function tmpDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

afterEach(async () => {
  while (closables.length) {
    const c = closables.pop()!;
    try { c.close?.(); } catch { /* ignore */ }
  }
  while (tmpDirs.length) {
    try { fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function track<T extends { close?: () => void }>(x: T): T {
  closables.push(x);
  return x;
}

const sha256 = (buf: Buffer | string) => crypto.createHash('sha256').update(buf).digest('hex');

describe('W1-Calc P1-CEN-1 Provider network awareness, trust & token ledger', () => {
  it('internet_offline fails public endpoints immediately without HTTP, prefers LAN/local, and recovers on reconnect', async () => {
    const fetchFn = vi.fn(async (url: string) => {
      if (String(url).includes('openai.com')) throw new Error('public internet must not be dialed in internet_offline');
      return new Response(JSON.stringify({
        model: 'lan-model',
        choices: [{ message: { content: 'lan-ok' } }],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const core = track(new ProviderCore({
      fetchFn: fetchFn as unknown as typeof fetch,
      configs: [
        { providerId: 'cloud', type: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', models: ['gpt-cloud'] },
        { providerId: 'lan', type: 'openai-compatible', baseUrl: 'http://192.168.10.20:8000/v1', models: ['lan-model'] },
      ],
    }));
    core.noteInternetOffline(true);
    const targets = await core.listTargets();
    const cloudTarget = targets.find((t) => t.providerId === 'cloud')!;
    const lanTarget = targets.find((t) => t.providerId === 'lan')!;
    expect(cloudTarget.available).toBe(false);
    expect(cloudTarget.reason).toContain('internet_offline');
    expect(lanTarget.available).toBe(true);

    const cands = core.collectCandidates();
    expect(cands.map((c) => c.target.providerId)).toEqual(['lan']);
    const res = await core.complete({ messages: [{ role: 'user', content: 'hi' }] });
    expect(res.content).toBe('lan-ok');
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(String(fetchFn.mock.calls[0]![0])).toContain('192.168.10.20');

    // Cloud-only provider in internet_offline fails fast with zero HTTP dials.
    const cloudOnlyFetch = vi.fn(async () => new Promise<Response>(() => {}));
    const cloudOnly = track(new ProviderCore({
      fetchFn: cloudOnlyFetch as unknown as typeof fetch,
      configs: [{ providerId: 'c1', type: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', models: ['gpt-cloud'] }],
    }));
    cloudOnly.setConnectivityProvider({ getState: () => ({ mode: 'internet_offline', wanReachable: false }) });
    const t0 = Date.now();
    await expect(cloudOnly.complete({ messages: [{ role: 'user', content: 'x' }] })).rejects.toMatchObject({
      code: 'PIG_CAPABILITY_UNAVAILABLE',
    });
    expect(Date.now() - t0).toBeLessThan(500);
    expect(cloudOnlyFetch).not.toHaveBeenCalled();

    // WAN recovery clears offline restriction and allows probing public providers again.
    cloudOnly.noteInternetOffline(true);
    cloudOnly.noteInternetOffline(false);
    expect(cloudOnly.collectCandidates().some((c) => c.target.providerId === 'c1')).toBe(true);
  });

  it('owned_nodes_only uses injected trust callback / ownedEndpoints, never blind self-report on cloud', async () => {
    const c1 = track(new ProviderCore({
      configs: [{ providerId: 'fake', type: 'openai-compatible', baseUrl: 'https://evil.example.com/v1', isOwnedEndpoint: true, models: ['m'] }],
    }));
    const t1 = await c1.listTargets();
    expect(t1[0]!.isOwnedNode).toBe(false);
    await expect(c1.resolveTarget({ dataFlow: 'owned_nodes_only' })).rejects.toMatchObject({ code: 'PIG_FORBIDDEN' });

    const c2 = track(new ProviderCore({
      isTrustedPeer: (u) => u.includes('192.168.1.99'),
      configs: [
        { providerId: 'lanClaim', type: 'openai-compatible', baseUrl: 'http://192.168.1.50:8000/v1', isOwnedEndpoint: true, models: ['m'] },
        { providerId: 'lanPeer', type: 'openai-compatible', baseUrl: 'http://192.168.1.99:8000/v1', isOwnedEndpoint: true, models: ['m'] },
      ],
    }));
    const t2 = await c2.listTargets();
    expect(t2.find((t) => t.providerId === 'lanClaim')!.isOwnedNode).toBe(false);
    expect(t2.find((t) => t.providerId === 'lanPeer')!.isOwnedNode).toBe(true);

    const c3 = track(new ProviderCore({
      ownedEndpoints: ['http://192.168.1.77:8000'],
      configs: [{ providerId: 'lanConfigured', type: 'openai-compatible', baseUrl: 'http://192.168.1.77:8000/v1', models: ['m'] }],
    }));
    expect((await c3.listTargets())[0]!.isOwnedNode).toBe(true);
    expect(c3.resolveDeployment({ baseUrl: 'http://127.0.0.1:1234/v1' }).isOwnedNode).toBe(true);
  });

  it('accumulates token usage in SQLite and converts Anthropic image_url blocks to base64 image source', async () => {
    const bodies: any[] = [];
    const fetchFn = vi.fn(async (_url: any, init: any) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({
        model: 'claude-test',
        content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 10, output_tokens: 4 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const core = track(new ProviderCore({
      fetchFn: fetchFn as unknown as typeof fetch,
      configs: [{ providerId: 'ant', type: 'anthropic', baseUrl: 'http://127.0.0.1:9000', models: ['claude-test'] }],
    }));
    const req = {
      providerId: 'ant',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: '看图' },
          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QUJDRA==' } },
        ],
      }],
    };
    await core.complete(req as any);
    await core.complete(req as any);

    const rows = core.getTokenUsage({ providerId: 'ant' });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ promptTokens: 20, completionTokens: 8, totalTokens: 28, callCount: 2 });
    expect(core.listProviders()[0]!.usage!.totalTokens).toBe(28);

    const content = bodies[0].messages[0].content;
    expect(content).toContainEqual({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'QUJDRA==' } });
  });
});

describe('W1-Calc P1-CEN-2/3/4/12 PowerSnapshot truthfulness and Energy ledger', () => {
  it('power-sampler and fallback never turn collection errors into AC / soc=100', () => {
    const legacyShapedError = {
      powerSource: 'ac',
      socPercent: 100,
      adapterOrInputQuality: 'adequate',
      capacityLevel: 'full',
      batteryPercent: { value: null, meta: { quality: 'unknown', source: 'err' } },
      metadata: { fallbackDetail: 'linux_sysfs_error' },
    };
    const mapped = mapPowerPcOutput(legacyShapedError);
    expect(mapped.powerSource).toBe('unknown');
    expect(mapped.socPercent).toBeNull();
    expect(mapped.capacityLevel).toBe('unknown');
    expect(mapped.adapterOrInputQuality).toBe('unknown');
    expect((mapped.metadata as Record<string, unknown>).noBattery).toBeUndefined();

    const fail = buildFallbackAcSnapshot('n', 'unsupported_platform_darwin');
    expect(fail.socPercent).toBeNull();
    expect(fail.powerSource).toBe('unknown');
    const flat = normalizePowerSnapshot({ powerSource: 'unknown', batteryPercent: { value: null, meta: { quality: 'unknown', source: 'x' } } });
    expect(flat.socPercent).toBeNull();
  });

  it('USB netDischarging / non-adequate USB is not free AC budget', () => {
    for (const s of [
      { powerSource: 'usb', adapterOrInputQuality: 'adequate', netDischarging: true },
      { powerSource: 'usb', adapterOrInputQuality: 'unknown', netDischarging: false },
      { powerSource: 'usb', adapterOrInputQuality: 'limited', netDischarging: false },
      { powerSource: 'ac', adapterOrInputQuality: 'limited', netDischarging: false },
    ]) {
      const snap = normalizePowerSnapshot({ ...s, batteryPercent: 80, usableFullCapacityWh: 50 });
      expect(isAcPowerSource(snap)).toBe(false);
    }
    const core = track(new EnergyCore({ nodeId: 'usb-n' }));
    core.setSnapshot({ powerSource: 'usb', adapterOrInputQuality: 'limited', netDischarging: true, batteryPercent: 80, availableEnergyWh: 40, usableFullCapacityWh: 50 });
    expect(core.getBudgetState().acPower).toBe(false);
    expect(core.getBudgetState().E_allocatable).not.toBe(Number.POSITIVE_INFINITY);
  });

  it('does not double-multiply health ratio in E_reserve', () => {
    const core = track(new EnergyCore({ nodeId: 'h-n' }));
    core.setSnapshot({
      powerSource: 'battery', netDischarging: true, batteryPercent: 50,
      availableEnergyWh: 20, usableFullCapacityWh: 40,
      health: { cycleCount: 500, fullChargeDesignRatio: 0.8 },
    });
    const b = core.getBudgetState();
    expect(b.E_reserve).toBeCloseTo(8, 6);
    expect(b.E_allocatable).toBeCloseTo(12, 6);
  });

  it('rejects assurance budget on expired snapshot, refreshes via async sampler, and computes from computeClass', async () => {
    const core = track(new EnergyCore({ nodeId: 'stale-n' }));
    core.setSnapshot({
      powerSource: 'battery', netDischarging: true, batteryPercent: 95,
      availableEnergyWh: 47.5, usableFullCapacityWh: 50,
      collectedAt: new Date(Date.now() - 120_000).toISOString(),
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const staleCheck = core.getEnergyConstraint({ taskEnergyWh: 1 });
    expect(staleCheck.allowed).toBe(false);
    expect(staleCheck.reason).toBe('stale_power_snapshot');
    expect(() => core.reserveEnergy({ taskId: 'stale-res', energyWh: 1 })).toThrowError(/stale_power_snapshot/);

    const sampler = vi.fn(async () => ({
      powerSource: 'battery', netDischarging: true, batteryPercent: 90,
      availableEnergyWh: 45, usableFullCapacityWh: 50,
    }));
    core.setPowerSampler(sampler);
    const freshCheck = await core.getEnergyConstraintAsync({ taskEnergyWh: 1 });
    expect(freshCheck.allowed).toBe(true);
    expect(sampler).toHaveBeenCalled();

    // Battery unknown: computeClass triggers estimation and rejects guaranteed check + reservation.
    const unk = track(new EnergyCore({ nodeId: 'unk-n' }));
    unk.setSnapshot({ powerSource: 'battery', netDischarging: true, powerSourceRaw: undefined, capacityLevel: 'unknown' } as any);
    // Force batteryPercent & availableEnergyWh null on non-AC source
    unk.setSnapshot({ powerSource: 'battery', netDischarging: true, batteryPercent: { value: null, meta: { quality: 'unknown', source: 'none' } } });
    expect(unk.getEnergyConstraint({ computeClass: 'light' }).allowed).toBe(false);
    expect(() => unk.reserveEnergy({ taskId: 'u1', computeClass: 'light' })).toThrowError(/battery unknown|battery_unknown/i);
  });

  it('reserves conservative Wh with explicit validUntil and renews reservations (E_committed stays counted)', async () => {
    const core = track(new EnergyCore({ nodeId: 'res-n' }));
    core.setSnapshot({ powerSource: 'battery', netDischarging: true, batteryPercent: 100, availableEnergyWh: 40, usableFullCapacityWh: 40 });
    const r = core.reserveEnergy({ taskId: 'long-task', computeClass: 'light', expectedDurationSec: 3600 });
    // light 8W * 1h = 8Wh expected -> 11.2Wh conservative
    expect(r.energyWh).toBeCloseTo(11.2, 6);
    expect(core.getBudgetState().E_committed).toBeCloseTo(11.2, 6);

    const shortTtl = core.reserveEnergy({ taskId: 't2', energyWh: 3, ttlMs: 60_000 });
    const renewed = core.renewReservation(shortTtl.reservationId, 120_000);
    expect(renewed.validUntil!).toBeGreaterThan(shortTtl.validUntil!);
    expect(renewed.state).toBe('active');
    expect(renewed.validUntilTaskStart).toBe(renewed.validUntil);
  });

  it('observeDischargeRate reports remaining task energy in Wh and supports injected callback', () => {
    const events: any[] = [];
    const core = track(new EnergyCore({ nodeId: 'd-n', onRecalibrate: (info) => events.push(info) }));
    core.setSnapshot({ powerSource: 'battery', netDischarging: true, availableEnergyWh: 30, usableFullCapacityWh: 60, batteryPercent: 50, dischargeWatts: 40 });
    core.observeDischargeRate(120);
    const second = core.observeDischargeRate(120, { remainingRuntimeSec: 600 });
    expect(second.recalibrate).toBe(true);
    // 120W * 600s / 3600 = 20 Wh (remaining task energy), NOT seconds.
    expect(second.adjustedEremainingEst).toBeCloseTo(20, 4);
    expect(events).toHaveLength(1);
    expect(events[0].adjustedEremainingEst).toBeCloseTo(20, 4);
  });
});

describe('W1-Calc P1-CEN-5/6 six-layer priority, five modes, L2 ranker & conservative dispatch', () => {
  function setupCalc(nodeId = 'pc', opts: ConstructorParameters<typeof CalcCore>[0] extends infer O ? Partial<O> : never = {}) {
    const energy = track(new EnergyCore({ nodeId }));
    energy.setSnapshot(makeDefaultDesktopSnapshot(nodeId));
    const calc = track(new CalcCore({ nodeId, energy, ...opts }));
    return { energy, calc };
  }

  it('layer 6 does not override user-active protection without authorization, and lastUserInputAt works', async () => {
    const { calc } = setupCalc('pc');
    const d = { capabilityId: 'bg.job', networkDependency: 'offline_capable' as const, modelReady: true };
    calc.registerCapability('pc', d);
    calc.registerCapability('idle-node', d);
    calc.setNodeMeta('pc', { lastUserInputAt: Date.now() - 30_000 }); // active within 2-min window
    calc.setNodeMeta('idle-node', {
      isOwnedNode: true,
      userActiveNow: false,
      powerSnapshot: { powerSource: 'ac', adapterOrInputQuality: 'adequate', netDischarging: false, thermal: { status: 'nominal' } },
    });

    const res = await calc.scorePlacement({
      capabilityId: 'bg.job', priorityAutoTask: true, userInteractive: false,
      computeProfile: { computeClass: 'cpu_heavy', expectedDurationSec: 60 },
    });
    expect(res.ok).toBe(true);
    const pcCand = res.candidates.find((c) => c.nodeId === 'pc')!;
    expect(pcCand.priorityTier).toBeGreaterThanOrEqual(5);
    expect(pcCand.reasons.join(' ')).toContain('手边保护');
    expect(res.selectedNodeId).toBe('idle-node');

    // With preset authorization active device may be released in limited tier 3 (not unconditional tier 1).
    calc.configure({ allowUserDeviceDuringActive: true });
    const allowed = await calc.scorePlacement({
      capabilityId: 'bg.job', priorityAutoTask: true, userInteractive: false,
      computeProfile: { computeClass: 'cpu_heavy', expectedDurationSec: 60 },
    });
    expect(allowed.candidates.find((c) => c.nodeId === 'pc')!.priorityTier).toBe(3);
  });

  it('triggers deduplicated onContactUser when no candidate passes hard gates, and not on hard red lines', async () => {
    const contact = vi.fn();
    const { calc } = setupCalc('pc', { onContactUser: contact });
    calc.registerCapability('pc', { capabilityId: 'hot.job', networkDependency: 'offline_capable' });
    calc.setNodeMeta('pc', { powerSnapshot: { powerSource: 'ac', thermal: { status: 'critical' }, batteryPercent: 80 } });

    const r1 = await calc.scorePlacement({ capabilityId: 'hot.job', priorityAutoTask: true });
    expect(r1.ok).toBe(false);
    expect(contact).toHaveBeenCalledTimes(1);
    expect(contact.mock.calls[0]![0]).toBe('no_eligible_candidate');
    expect((contact.mock.calls[0]![1] as any).quantifiedGap).toBeDefined();
    await calc.scorePlacement({ capabilityId: 'hot.job', priorityAutoTask: true });
    expect(contact).toHaveBeenCalledTimes(1); // deduped within 60s
    // Selected never includes thermal critical node.
    expect(r1.selectedNodeId).toBeNull();
  });

  it('Battery Saver penalizes battery background heavy work; Emergency Reserve only allows interactive/forced', async () => {
    const { energy, calc } = setupCalc('pc');
    energy.setSnapshot({ powerSource: 'battery', netDischarging: true, batteryPercent: 80, availableEnergyWh: 40, usableFullCapacityWh: 50 });
    calc.registerCapability('pc', { capabilityId: 'work', networkDependency: 'offline_capable', modelReady: true });
    calc.registerCapability('ac-box', { capabilityId: 'work', networkDependency: 'offline_capable', modelReady: true });
    calc.setNodeMeta('ac-box', {
      powerSnapshot: { powerSource: 'ac', adapterOrInputQuality: 'adequate', netDischarging: false, thermal: { status: 'nominal' } },
    });

    energy.setMode('Battery Saver');
    const saver = await calc.scorePlacement({ capabilityId: 'work', userInteractive: false, computeProfile: { computeClass: 'cpu_heavy', expectedDurationSec: 60 } });
    expect(saver.selectedNodeId).toBe('ac-box');

    energy.setMode('Emergency Reserve');
    const blocked = await calc.scorePlacement({ capabilityId: 'work', userInteractive: false });
    expect(blocked.ok).toBe(false);
    expect(blocked.rejected.some((r) => r.reason === 'emergency_reserve_protected')).toBe(true);
    const bareBypass = await calc.scorePlacement({ capabilityId: 'work', allowEmergencyReserve: true } as any);
    expect(bareBypass.ok).toBe(false);
    const interactive = await calc.scorePlacement({ capabilityId: 'work', userInteractive: true, taskPriority: 'interactive' });
    expect(interactive.ok).toBe(true);
  });

  it('dispatchTask reserves conservative Wh (not expected)', async () => {
    const { energy } = setupCalc('pc');
    const reserveSpy = vi.spyOn(energy, 'reserveEnergy');
    const settleSpy = vi.spyOn(energy, 'settleReservation');
    const calc = track(new CalcCore({
      nodeId: 'pc', energy,
      gateway: { invoke: async () => ({ ok: true, energyWh: 0.5, durationMs: 60_000 }) },
    }));
    calc.registerCapability('pc', { capabilityId: 'sim.run', networkDependency: 'offline_capable' });
    const out = await calc.dispatchTask({ capabilityId: 'sim.run', computeProfile: { computeClass: 'cpu_heavy', expectedDurationSec: 60 } });
    expect(out.dispatchedNodeId).toBe('pc');
    expect(reserveSpy).toHaveBeenCalledTimes(1);
    // cpu_heavy 45W * 60s = 0.75Wh expected -> 1.05Wh conservative.
    expect(reserveSpy.mock.calls[0]![0].energyWh).toBeCloseTo(1.05, 6);
    expect(settleSpy).toHaveBeenCalledWith(expect.any(String), 0.5, expect.any(Object));
  });

  it('L2 llmRanker supports runtime setter/factory, triggers on constrained conflicts, and persists audit rows', async () => {
    const { calc } = setupCalc('a-node');
    const d = { capabilityId: 'c.l2', networkDependency: 'offline_capable' as const, modelReady: true };
    calc.registerCapability('a-node', d);
    calc.registerCapability('b-node', d);
    calc.setNodeMeta('b-node', {
      isOwnedNode: true,
      powerSnapshot: { powerSource: 'ac', adapterOrInputQuality: 'adequate', netDischarging: false, thermal: { status: 'nominal' } },
    });

    const fakeProvider = {
      complete: vi.fn(async () => ({ content: '分析完成 {"rankedNodeIds":["b-node"],"reason":"电量预算更稳"}' })),
    };
    const ranker = createProviderLlmRanker(fakeProvider);
    calc.configure({ llmRanker: ranker });

    // Routine close candidates without deadline/budget -> 0 LLM calls.
    const routine = await calc.scorePlacement({ capabilityId: 'c.l2' });
    expect(routine.usedLayer).toBe('L1');
    expect(fakeProvider.complete).not.toHaveBeenCalled();

    // With budget constraint and close candidates -> L2 invoked and persisted to SQLite audit table.
    const arbitrated = await calc.scorePlacement({ capabilityId: 'c.l2', budgetWh: 5 });
    expect(fakeProvider.complete).toHaveBeenCalledTimes(1);
    expect(arbitrated.usedLayer).toBe('L2');
    expect(arbitrated.selectedNodeId).toBe('b-node');
    expect(calc.listL2Decisions().length).toBeGreaterThanOrEqual(1);
  });
});

describe('W1-Calc P1-CEN-9 ModelStore completeness & OfflinePreflight 9-item truthfulness', () => {
  it('detects incomplete multi-file catalog models via isInstalled/verifyIntegrity/checkModelComplete and serializes pull with fetchFn', async () => {
    const dir = tmpDir('models');
    const f1 = Buffer.from('config-json-content');
    const f2 = Buffer.from('tokenizer-json-content');
    const catalog = {
      'm-multi': {
        modelKey: 'm-multi', description: 'multi', license: 'MIT',
        files: [
          { name: 'config.json', urls: ['https://example.invalid/config.json'], mirrorUrls: [], sha256: sha256(f1) },
          { name: 'tokenizer.json', urls: ['https://example.invalid/tokenizer.json'], mirrorUrls: [], sha256: sha256(f2) },
        ],
      },
    };
    const store = track(new ModelStore({ modelsDir: path.join(dir, 'm') , catalog })) as ModelStore;
    const src1 = path.join(dir, 'local-config.json');
    fs.writeFileSync(src1, f1);
    store.importFromFile('m-multi', src1, { fileName: 'config.json' });
    expect(store.isInstalled('m-multi')).toBe(false);
    expect(store.verifyIntegrity('m-multi').ok).toBe(false);
    expect(store.checkModelComplete('m-multi').missingFiles).toContain('tokenizer.json');

    // Concurrent pull from two instances on the same dir serializes and uses per-call fetchFn without cross-file sha confusion.
    const modelsDir = path.join(dir, 'shared-m');
    const sA = track(new ModelStore({ modelsDir, catalog }));
    const sB = track(new ModelStore({ modelsDir, catalog }));
    let calls = 0;
    const customFetch = vi.fn(async (url: any) => {
      calls++;
      return new Response(String(url).includes('tokenizer') ? f2 : f1, { status: 200 });
    });
    const [p1, p2] = await Promise.all([
      sA.pull('m-multi', { fetchFn: customFetch as unknown as typeof fetch, expectedSha256: sha256(f1) }),
      sB.pull('m-multi', { fetchFn: customFetch as unknown as typeof fetch, expectedSha256: sha256(f1) }),
    ]);
    expect(p1.ok).toBe(true);
    expect(p2.ok).toBe(true);
    expect(calls).toBe(2); // second queued pull reuses verified files instead of racing .part
    expect(sA.isInstalled('m-multi')).toBe(true);
    expect(store).toBeDefined();
  });

  it('preflight parses pig:// correctly, fails without DataCore for inputRefs, and fails online must_offline with online_only', async () => {
    const localStorageStatus = vi.fn((ns: string, id: string) =>
      ns === 'docs' && id === 'doc-1' ? 'localized_ready' : 'remote_unavailable');
    const pf = new OfflinePreflight({
      dataCore: { localStorageStatus, isPinned: () => false },
      platformCheck: () => ({ ok: true }),
    });
    const r1 = await pf.run({ inputRefs: ['pig://docs/doc-1@sha256:abcd1234'] });
    expect(r1.checks.find((c) => c.id === 'check_2')!.status).toBe('pass');
    expect(localStorageStatus).toHaveBeenCalledWith('docs', 'doc-1');

    const r2 = await pf.run({ inputRefs: ['pig://docs/remote-obj@v1'] });
    expect(r2.checks.find((c) => c.id === 'check_2')!.status).toBe('fail');

    const pfNoData = new OfflinePreflight();
    const r3 = await pfNoData.run({ inputRefs: ['pig://docs/doc-1'] });
    expect(r3.checks.find((c) => c.id === 'check_2')!.status).toBe('fail');

    const r4 = await pf.run(
      { offlineRequirement: 'must_offline', steps: [{ stepId: 'web', capabilityId: 'web.extract', networkDependency: 'online_only' }] },
      { offlineMode: 'online', wanReachable: true },
    );
    expect(r4.checks.find((c) => c.id === 'check_5')!.status).toBe('fail');
    expect(r4.overall).toBe('fail');
  });

  it('preflight checks model completeness and auto-maps ASR capabilityId to model files without forbidden LLM advice', async () => {
    const modelStore = {
      isInstalled: vi.fn((mk: string) => mk === 'ok-model'),
      checkModelComplete: vi.fn((mk: string) => mk === 'ok-model'
        ? { ok: true, missingFiles: [] }
        : { ok: false, missingFiles: ['config.json', 'tokenizer.json'] }),
      verifyIntegrity: vi.fn(() => ({ ok: true })),
    };
    const pf = new OfflinePreflight({ modelStore, platformCheck: () => ({ ok: true }) });

    const partial = await pf.run({ modelKeys: ['partial-model'] });
    expect(partial.checks.find((c) => c.id === 'check_1')!.status).toBe('fail');
    expect(JSON.stringify(partial.checks.find((c) => c.id === 'check_1'))).toContain('config.json');

    const asrMissing = await pf.run({ steps: [{ stepId: 'a1', capabilityId: 'ai.pig.asr.transcribe' }] });
    expect(asrMissing.checks.find((c) => c.id === 'check_1')!.status).toBe('fail');
    expect(modelStore.isInstalled).toHaveBeenCalledWith('asr-paraformer-zh-int8');

    const llmOffline = await pf.run({ steps: [{ kind: 'llm' }] }, { offlineMode: 'standalone', wanReachable: false });
    const c1 = llmOffline.checks.find((c) => c.id === 'check_1')!;
    expect(c1.status).toBe('fail');
    expect(c1.missingItems).toContain('no_reachable_llm_endpoint');
    expect(JSON.stringify(llmOffline)).not.toContain('本地安装离线 LLM');
    expect(JSON.stringify(llmOffline)).not.toContain('本地离线 LLM');
    expect(c1.suggestedFixes.join(' ')).toContain('局域网');
  });

  it('preflight verifies plugins against injected Registry rather than self-report, handles energy catch/reserve, and attaches task-start guard', async () => {
    const pluginRegistry = { get: (name: string) => ({ id: name, version: '2.0.0', signatureValid: false }) };
    const reserveEnergy = vi.fn(() => ({ reservationId: 'res-pf-1', taskId: 'task-x', energyWh: 1, validUntil: Date.now() + 600_000, validUntilTaskStart: Date.now() + 600_000 }));
    const energy = {
      getBudgetState: () => ({ acPower: true, E_allocatable: Number.POSITIVE_INFINITY, snapshot: { thermal: { status: 'nominal' } } }),
      estimateTaskEnergy: () => ({ runtimeSec: { expected: 10, conservative: 14 }, energyWh: { min: 0.05, expected: 0.1, conservative: 0.14 } }),
      reserveEnergy,
    };
    const pf = new OfflinePreflight({ pluginRegistry, energy, platformCheck: () => ({ ok: true }) });

    const pluginSelfReportLie = await pf.run({
      pluginRequirements: ['p1@2.0.0'],
      installedPlugins: [{ id: 'p1', version: '2.0.0', signatureValid: true }],
    });
    expect(pluginSelfReportLie.checks.find((c) => c.id === 'check_3')!.status).toBe('fail');

    // Bad registry -> not trusted either.
    pluginRegistry.get = () => ({ id: 'p1', version: '2.0.0', signatureValid: true });
    const resReport = await pf.run({ pluginRequirements: ['p1@2.0.0'], taskId: 'task-x' }, { reserve: true });
    expect(resReport.overall).toBe('pass');
    expect(resReport.reservationId).toBe('res-pf-1');
    expect(reserveEnergy).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'task-x', energyWh: 0.14 }));
    expect(resReport.ticketInput).toMatchObject({ taskId: 'task-x', tConservativeSec: 14 });

    // Budget query exception must NOT silently pass.
    const badEnergyPf = new OfflinePreflight({
      energy: { ...energy, getBudgetState: () => { throw new Error('ledger broken'); } },
      platformCheck: () => ({ ok: true }),
    });
    const badReport = await badEnergyPf.run({ steps: [{ kind: 'tool' }] });
    expect(badReport.checks.find((c) => c.id === 'check_7')!.status).not.toBe('pass');

    // Long task with unknown checkpointSupport -> requires_user_ack / fail, never silent pass.
    const longUnk = await pf.run({ expectedDurationSec: 1000, checkpointThresholdSec: 5 });
    const c8 = longUnk.checks.find((c) => c.id === 'check_8')!;
    expect(c8.status).toBe('fail');
    expect(c8.requiresUserAck).toBe(true);

    // attachToTaskStart hook throws on failing task and passes on healthy task.
    const gate = pf.attachToTaskStart();
    await expect(gate({ offlineRequirement: 'must_offline', steps: [{ networkDependency: 'online_only' }] }))
      .rejects.toMatchObject({ code: 'PIG_PRECONDITION_FAILED' });
    const ok = await gate({ steps: [{ kind: 'tool' }] });
    expect(ok.overall).toBe('pass');
  });

  it('preflight uses providerResolver for LAN LLM availability in standalone/internet_offline without faking false or true', async () => {
    const providerResolver = vi.fn(async () => ({ available: true, deployment: 'lan' }));
    const pf = new OfflinePreflight({ providerResolver, platformCheck: () => ({ ok: true }) });
    const lanLan = await pf.run({ steps: [{ kind: 'llm' }] }, { offlineMode: 'internet_offline', wanReachable: false });
    expect(lanLan.checks.find((c) => c.id === 'check_1')!.status).toBe('pass');
    expect(providerResolver).toHaveBeenCalled();

    // Standalone allows local loopback endpoint returned by ProviderCore listTargets, not cloud.
    const fakeProviderCore = {
      listTargets: async () => [
        { providerId: 'local-llm', deployment: 'local', available: true },
        { providerId: 'cloud-llm', deployment: 'cloud', available: true },
      ],
    };
    const pf2 = new OfflinePreflight({ providerResolver: fakeProviderCore });
    const st = await pf2.run({ steps: [{ kind: 'llm' }] }, { offlineMode: 'standalone', wanReachable: false });
    expect(st.checks.find((c) => c.id === 'check_1')!.status).toBe('pass');
  });
});
