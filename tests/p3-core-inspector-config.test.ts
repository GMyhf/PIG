/**
 * P3 — Core 内部可视化数据服务 (CoreInspector) 与 分 Core 有效配置项服务 (CoreConfigService) 集成验证。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';
import { CoreConfigService } from '../packages/runtime/src/core-config.js';
import { CoreInspector } from '../packages/runtime/src/core-inspector.js';

const EIGHTEEN_CORES = [
  'setup', 'remote', 'provider', 'calc', 'energy', 'agent', 'analysis', 'chat', 'memory',
  'evolution', 'data', 'search', 'workflow', 'routine', 'life', 'display', 'pet', 'camera',
];

describe('P3 CoreInspector & CoreConfigService', () => {
  let dataDir = '';
  let rt: any;
  let cfg: CoreConfigService;
  let insp: CoreInspector;
  let wfTaskId = '';

  beforeAll(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-p3-inspector-'));
    rt = new NodeRuntime({
      dataDir,
      nodeId: 'node_p3_inspector',
      startHttp: false,
      config: { embedding: { backend: 'hash-fallback' }, quietHours: { start: '23:00', end: '08:00' } },
    });
    await rt.start();

    rt.workflow.registerTransform('p3_identity', (input: any) => ({ echoed: input }));
    wfTaskId = rt.workflow.createTask({
      goal: 'P3 inspector DAG 验证任务',
      dag: [
        { stepId: 'prep', title: '准备输入', kind: 'transform', transform: 'p3_identity', input: { value: 21 } },
        { stepId: 'double', title: '派生结果', kind: 'transform', transform: 'p3_identity', input: { value: 42 }, dependsOn: [0] },
      ],
    });
    await rt.workflow.executeTask(wfTaskId);

    cfg = new CoreConfigService({ dataDir, runtime: rt });
    insp = new CoreInspector({ runtime: rt });
  }, 120_000);

  afterAll(async () => {
    try { await rt?.stop(); } catch { /* ignore */ }
    for (let i = 0; i < 3; i++) {
      try { fs.rmSync(dataDir, { recursive: true, force: true }); break; } catch { await new Promise((r) => setTimeout(r, 200)); }
    }
  }, 60_000);

  it('getTopology 包含 18 个 Core + 横向服务（≥22 节点）与依赖边', () => {
    const topo = insp.getTopology();
    expect(topo.nodes.length).toBeGreaterThanOrEqual(22);
    const ids = new Set(topo.nodes.map((n) => n.id));
    for (const id of EIGHTEEN_CORES) expect(ids.has(id), `missing topology node ${id}`).toBe(true);
    for (const hid of ['context', 'policy', 'vault', 'events', 'connectorFramework', 'packageManager']) {
      expect(ids.has(hid)).toBe(true);
    }
    for (const n of topo.nodes) {
      expect(typeof n.instantiated).toBe('boolean');
      expect(typeof n.group).toBe('string');
      expect(typeof n.deliveryClass).toBe('string');
      expect(typeof n.activeCount).toBe('number');
    }
    expect(topo.edges.length).toBeGreaterThan(15);
    expect(Array.isArray(topo.activeCalls)).toBe(true);
  });

  it('遍历全部 18 个 Core 的 inspectCore 默认调用均正常返回非空对象', async () => {
    for (const id of EIGHTEEN_CORES) {
      const res = await insp.inspectCore(id);
      expect(res, `inspectCore(${id})`).toBeTruthy();
      expect(res.coreId).toBe(id);
      expect(res.error, `inspectCore(${id}) unexpected error: ${String(res.error)}`).toBeUndefined();
      expect(Object.keys(res).length).toBeGreaterThan(2);
    }
    for (const hid of ['policy', 'context', 'vault', 'connectorFramework', 'packageManager']) {
      const res = await insp.inspectCore(hid);
      expect(res.coreId).toBe(hid);
      expect(res.error).toBeUndefined();
    }
  }, 120_000);

  it('workflow 可视化：真实任务 dag.nodes / edges / status / leases 与 list_tasks action', async () => {
    const res: any = await insp.inspectCore('workflow', { taskId: wfTaskId });
    expect(res.dag.nodes.length).toBe(2);
    expect(typeof res.dag.nodes[0].status).toBe('string');
    expect(res.dag.nodes[0].status).toBe('succeeded');
    expect(res.dag.nodes[0].attemptCount).toBeGreaterThanOrEqual(1);
    expect(res.dag.edges.length).toBeGreaterThanOrEqual(1);
    expect(res.dag.edges[0]).toMatchObject({ from: 'prep', to: 'double' });
    expect(Array.isArray(res.leases)).toBe(true);
    expect(res.tasks.length).toBeGreaterThan(0);

    const latest: any = await insp.inspectCore('workflow');
    expect(latest.dag.nodes.length).toBeGreaterThan(0);

    const listAction: any = await insp.inspectCore('workflow', { action: 'list_tasks' });
    expect(listAction.actionResult.ok).toBe(true);
    expect(listAction.actionResult.count).toBeGreaterThanOrEqual(1);
  });

  it('各 Core 关键可视化字段与代表性 action 可用', async () => {
    const mem: any = await insp.inspectCore('memory');
    expect(mem.distributions.kind).toBeInstanceOf(Array);
    expect(mem.recent).toBeInstanceOf(Array);
    expect(typeof mem.provisionalRatio).toBe('number');
    expect(mem.guardrails.provisionalDiscount).toBeCloseTo(0.75);
    const memQ: any = await insp.inspectCore('memory', { action: 'test_query', text: 'PIG 记忆' });
    expect(memQ.actionResult).toBeTruthy();
    expect(typeof memQ.actionResult.ok).toBe('boolean');

    const ag: any = await insp.inspectCore('agent');
    expect(ag.roles.length).toBeGreaterThan(0);
    expect(Array.isArray(ag.sessions)).toBe(true);
    expect(Array.isArray(ag.delegations)).toBe(true);
    expect(Array.isArray(ag.delegationTree)).toBe(true);

    const data: any = await insp.inspectCore('data');
    expect(Array.isArray(data.namespaces)).toBe(true);
    expect(Array.isArray(data.recentObjects)).toBe(true);
    expect(data.manifest).toBeTruthy();
    expect(data.blobCas).toBeTruthy();

    const evo: any = await insp.inspectCore('evolution');
    expect(evo.pipeline).toBeTruthy();
    expect(Array.isArray(evo.installedPlugins)).toBe(true);
    expect(evo.config.autoHotSwap).toBe(true);
    const evoPlugins: any = await insp.inspectCore('evolution', { action: 'list_plugins' });
    expect(evoPlugins.actionResult.ok).toBe(true);

    const prov: any = await insp.inspectCore('provider');
    expect(Array.isArray(prov.providers)).toBe(true);
    expect(Array.isArray(prov.models)).toBe(true);

    const calc: any = await insp.inspectCore('calc');
    expect(Array.isArray(calc.nodes)).toBe(true);
    expect(Array.isArray(calc.nodeMeta)).toBe(true);
    expect(Array.isArray(calc.tasks)).toBe(true);
    const placement: any = await insp.inspectCore('calc', { action: 'score_placement', capabilityId: 'compute.code.exec' });
    expect(placement.actionResult).toBeTruthy();

    const energy: any = await insp.inspectCore('energy');
    expect(energy.snapshot).toBeTruthy();
    expect(energy.budget).toBeTruthy();
    expect(Array.isArray(energy.reservations)).toBe(true);
    expect(Array.isArray(energy.history)).toBe(true);
    const setMode: any = await insp.inspectCore('energy', { action: 'set_mode', mode: 'Balanced' });
    expect(setMode.actionResult.ok).toBe(true);

    const chat: any = await insp.inspectCore('chat');
    expect(Array.isArray(chat.threads)).toBe(true);
    expect(Array.isArray(chat.messages)).toBe(true);
    expect(chat.personas.length).toBeGreaterThan(0);

    const analysis: any = await insp.inspectCore('analysis', { action: 'decompose_test', text: '先收集资料；然后整理摘要；最后保存文件', allowLlm: false });
    expect(analysis.actionResult.ok).toBe(true);
    expect(analysis.steps.length).toBeGreaterThanOrEqual(2);

    const search: any = await insp.inspectCore('search', { action: 'search_test', query: 'PIG' });
    expect(search.actionResult).toBeTruthy();
    expect(Array.isArray(search.actionResult.results)).toBe(true);

    const routine: any = await insp.inspectCore('routine');
    expect(Array.isArray(routine.rules)).toBe(true);
    expect(Array.isArray(routine.proactiveLog)).toBe(true);
    const sim: any = await insp.inspectCore('routine', { action: 'simulate_proactive', category: 'p3_test', urgency: 'low', title: 'P3 模拟', body: '测试' });
    expect(typeof sim.actionResult.deliver).toBe('boolean');
    expect(typeof sim.actionResult.channel).toBe('string');
    const tick: any = await insp.inspectCore('routine', { action: 'tick_now' });
    expect(tick.actionResult.ok).toBe(true);

    const life: any = await insp.inspectCore('life', { action: 'simulate', category: 'p3_life', urgency: 'normal' });
    expect(life.byChannel).toBeTruthy();
    expect(Array.isArray(life.cooldowns)).toBe(true);
    expect(life.actionResult).toBeTruthy();

    const remote: any = await insp.inspectCore('remote');
    expect(Array.isArray(remote.peers)).toBe(true);
    expect(Array.isArray(remote.lanDiscovered)).toBe(true);
    expect(remote.tailscale).toBeTruthy();

    const setup: any = await insp.inspectCore('setup');
    expect(setup.environment).toBeTruthy();
    expect(setup.mobileGuidance).toBeTruthy();

    const policy: any = await insp.inspectCore('policy', { action: 'verify_audit' });
    expect(policy.auditLog).toBeInstanceOf(Array);
    expect(policy.actionResult.ok).toBe(true);
  }, 120_000);

  it('config.list 覆盖全部 18 Core + 横向服务，每个 Core 字段充足', () => {
    const list = cfg.list();
    expect(list.length).toBeGreaterThanOrEqual(18);
    const ids = new Set(list.map((g) => g.coreId));
    for (const id of EIGHTEEN_CORES) expect(ids.has(id), `missing config core ${id}`).toBe(true);
    for (const group of list) {
      expect(group.fields.length, `${group.coreId} field count`).toBeGreaterThanOrEqual(2);
      expect(group.values).toBeTruthy();
    }
    expect(list.length).toBeGreaterThanOrEqual(14);
  });

  it('routine.cooldownMinutes 更新立即生效并原子写盘，重启服务后重新 apply', async () => {
    const r: any = await cfg.update('routine', { cooldownMinutes: 37 });
    expect(r.ok).toBe(true);
    expect(r.applied).toBe(true);
    expect(r.values.cooldownMinutes).toBe(37);
    expect(rt.routine.cooldownMs).toBe(37 * 60_000);

    const file = path.join(dataDir, 'core-configs.json');
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.existsSync(`${file}.tmp`)).toBe(false);
    const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(onDisk.routine.cooldownMinutes).toBe(37);

    // 模拟运行中冷却被外部改回后，新服务实例构造时从磁盘恢复 apply
    rt.routine.cooldownMs = 999;
    const cfg2 = new CoreConfigService({ dataDir, runtime: rt });
    expect(rt.routine.cooldownMs).toBe(37 * 60_000);
    const group = cfg2.list().find((g) => g.coreId === 'routine');
    expect(group?.values.cooldownMinutes).toBe(37);
  });

  it('非法越界与错误类型值被拒绝，不污染运行实例与磁盘', async () => {
    const diskBefore = fs.readFileSync(path.join(dataDir, 'core-configs.json'), 'utf8');
    const reserveBefore = rt.energy.reservePercent;
    const cooldownBefore = rt.routine.cooldownMs;

    const bad1: any = await cfg.update('energy', { reservePercent: 999 });
    expect(bad1.ok).toBe(false);
    expect(bad1.applied).toBe(false);
    expect(Array.isArray(bad1.errors)).toBe(true);

    const bad2: any = await cfg.update('routine', { cooldownMinutes: 'forty-five' });
    expect(bad2.ok).toBe(false);

    const bad3: any = await cfg.update('chat', { defaultHistoryLimit: 999 });
    expect(bad3.ok).toBe(false);

    const bad4: any = await cfg.update('routine', { quietStart: '25:99' });
    expect(bad4.ok).toBe(false);

    expect(rt.energy.reservePercent).toBe(reserveBefore);
    expect(rt.routine.cooldownMs).toBe(cooldownBefore);
    expect(fs.readFileSync(path.join(dataDir, 'core-configs.json'), 'utf8')).toBe(diskBefore);
  });

  it('多个不同 Core 配置真实改变实例字段/行为并持久化（chat/memory/agent/energy/workflow/evolution/analysis）', async () => {
    expect((await cfg.update('chat', { defaultHistoryLimit: 22 })).ok).toBe(true);
    expect(rt.chat.defaultHistoryLimit).toBe(22);

    expect((await cfg.update('memory', { provisionalDiscount: 0.55 })).ok).toBe(true);
    expect(rt.memory.provisionalDiscount).toBe(0.55);

    expect((await cfg.update('agent', { maxDepth: 4, maxChildTurns: 9 })).ok).toBe(true);
    expect(rt.agent.maxDepth).toBe(4);
    expect(rt.agent.maxChildTurns).toBe(9);

    expect((await cfg.update('energy', { reservePercent: 0.35 })).ok).toBe(true);
    expect(rt.energy.reservePercent).toBe(0.35);

    expect((await cfg.update('workflow', { defaultLeaseTtlMs: 45000, maxStepAttempts: 3 })).ok).toBe(true);
    expect(rt.workflow.defaultLeaseTtlMs).toBe(45000);
    expect(rt.workflow.defaultMaxStepAttempts).toBe(3);

    expect((await cfg.update('evolution', { autoHotSwap: false })).ok).toBe(true);
    expect(rt.evolution.autoHotSwap).toBe(false);

    // 包装层真实改变 analysis 拆解行为：关闭默认 LLM 后未指定 allowLlm 时走确定性拆解
    expect((await cfg.update('analysis', { defaultAllowLlm: false })).ok).toBe(true);
    const decomposed = await rt.analysis.decomposeTask({ text: '第一步收集数据；第二步输出报告' });
    expect(decomposed.source).toBe('deterministic');
    expect(rt.analysis.decomposeTask.toString()).not.toBe('async decomposeTask(input) {');

    // 重新实例化服务从磁盘恢复所有持久化参数
    const rt2 = rt;
    const cfgReload = new CoreConfigService({ dataDir, runtime: rt2 });
    expect(rt.chat.defaultHistoryLimit).toBe(22);
    expect(rt.memory.provisionalDiscount).toBe(0.55);
    expect(rt.agent.maxDepth).toBe(4);
    expect(rt.energy.reservePercent).toBe(0.35);
    expect(rt.workflow.defaultLeaseTtlMs).toBe(45000);
    expect(rt.evolution.autoHotSwap).toBe(false);
    expect(cfgReload.getRuntimeSetting('chat', 'defaultHistoryLimit')).toBe(22);

    // reset 恢复默认并立即生效
    const reset = await cfg.reset('memory');
    expect(reset.ok).toBe(true);
    expect(rt.memory.provisionalDiscount).toBe(0.75);
    await cfg.reset('chat');
    await cfg.reset('agent');
    await cfg.reset('analysis');
    await cfg.reset('workflow');
    await cfg.reset('evolution');
  });
});
