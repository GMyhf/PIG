import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteDb } from '@pig/storage';
import { MemoryCore, renderMemoryBlock, MEMORY_MIGRATIONS } from '../src/index.js';
import type { MemoryItem, MemoryOpRecord } from '../src/index.js';

const cleanups: Array<() => void> = [];

function makeDb(label = 'mem'): { db: SqliteDb; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pig-${label}-`));
  const file = path.join(dir, 'memory.db');
  const db = new SqliteDb(file);
  cleanups.push(() => {
    try { db.close(); } catch { /* noop */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { db, dir };
}

afterEach(() => {
  while (cleanups.length) {
    const fn = cleanups.pop();
    try { fn?.(); } catch { /* noop */ }
  }
});

function daysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString();
}

describe('MemoryCore schema & 1:1 graph consistency', () => {
  it('creates all tables in versions 4000~4099 and enforces edge CHECK and 1:1 tx writes', async () => {
    const { db } = makeDb();
    const core = new MemoryCore({ db, nodeId: 'node_a' });

    const versions = (db.raw.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as any[]).map((r) => Number(r.version));
    expect(versions.every((v) => v >= 4000 && v < 4100)).toBe(true);
    expect(versions).toEqual(MEMORY_MIGRATIONS.map((m) => m.version).sort((a, b) => a - b));

    const res = await core.propose({
      body: '用户常住北京朝阳',
      kind: 'profile',
      sourceKind: 'user_stated',
      subject: { type: 'user', id: 'u1' },
      scopeNamespace: 'personal',
      namespace: 'personal',
      edge: { subjectEntityId: 'u1', predicate: 'LIVES_AT', objectLiteral: '北京', polarity: 'positive' },
    });
    expect(res.status).toBe('committed');
    const item = res.item!;
    expect(item.memoryId).toBeTruthy();
    expect(item.scopeNamespace).toBe('personal');
    expect(item.sourceKind).toBe('user_stated');
    expect(item.confidence).toBe(1);
    expect(item.maturity).toBe('confirmed');
    expect(item.status).toBe('active');

    const itemCount = (db.raw.prepare('SELECT COUNT(*) AS c FROM memory_items').get() as any).c;
    const edgeCount = (db.raw.prepare('SELECT COUNT(*) AS c FROM memory_edges').get() as any).c;
    expect(itemCount).toBe(1);
    expect(edgeCount).toBe(1);

    // CHECK constraint: object_entity_id and object_literal both present -> rejected
    expect(() => {
      db.raw.prepare(
        "INSERT INTO memory_edges (memory_id, subject_entity_id, predicate, object_entity_id, object_literal, polarity) VALUES ('bad', 'a', 'R', 'e1', 'lit', 'positive')",
      ).run();
    }).toThrow();
  });
});

describe('Provisional 五护栏', () => {
  it('护栏1a: inferred 敏感黑名单硬拒且不写原文到 DB / 日志 / ops', async () => {
    const { db } = makeDb();
    const logs: any[] = [];
    const core = new MemoryCore({ db, nodeId: 'node_a', logger: { warn: (...args: any[]) => logs.push(args) } });
    const secret = 'SuperSecretPassword_987654';
    const res = await core.propose({
      body: `用户的密码是 ${secret}`,
      kind: 'fact',
      sourceKind: 'inferred',
      subject: { type: 'user', id: 'u1' },
      confidence: 0.9,
    });
    expect(res.status).toBe('skipped');
    expect(res.reason_code).toBe('provisional_blacklist_blocked');
    expect(res.memoryId).toBeUndefined();

    const allBodies = (db.raw.prepare('SELECT body FROM memory_items').all() as any[]).map((r) => r.body);
    expect(allBodies).toHaveLength(0);
    const opsJson = JSON.stringify(db.raw.prepare('SELECT payload_json FROM memory_ops').all());
    expect(opsJson).not.toContain(secret);
    expect(JSON.stringify(logs)).not.toContain(secret);
    const diffJson = JSON.stringify(db.raw.prepare('SELECT diff_json FROM memory_diffs').all());
    expect(diffJson).not.toContain(secret);

    // category / attrs 黑名单命中
    const res2 = await core.propose({
      body: '用户每周去两次某机构',
      kind: 'fact',
      sourceKind: 'inferred',
      attrs: { category: 'health' },
      subjectType: 'user',
      subjectId: 'u1',
    });
    expect(res2.status).toBe('skipped');
    expect(res2.reason_code).toBe('provisional_blacklist_blocked');

    // user_stated 不属于 inferred 黑名单自动拦截（用户显式陈述可写）
    const res3 = await core.propose({ body: '我的健康目标是每天走路八千步', kind: 'profile', sourceKind: 'user_stated' });
    expect(res3.status).toBe('committed');
  });

  it('护栏1b: provisional 不得为 restricted 或敏感命名空间', async () => {
    const { db } = makeDb();
    const core = new MemoryCore({ db });
    const r1 = await core.propose({ body: '临时敏感假设', sourceKind: 'inferred', sensitivity: 'restricted' });
    expect(r1.status).toBe('skipped');
    const r2 = await core.propose({ body: '临时密钥域假设', sourceKind: 'observed', namespace: 'vault/personal', sensitivity: 'sensitive' });
    expect(r2.status).toBe('skipped');
    expect((db.raw.prepare('SELECT COUNT(*) c FROM memory_items').get() as any).c).toBe(0);
  });

  it('护栏1c+冲突优先级: inferred 永不 supersede confirmed/user_stated，撞 confirmed 标 contested 共用 conflictGroupId', async () => {
    const { db } = makeDb();
    const core = new MemoryCore({ db });
    const c = await core.propose({
      body: '用户住在北京市海淀区',
      kind: 'fact',
      sourceKind: 'user_stated',
      subjectType: 'user',
      subjectId: 'u1',
      edge: { subjectEntityId: 'u1', predicate: 'LIVES_AT', objectLiteral: '北京海淀' },
    });
    const cid = c.memoryId!;

    const inf = await core.propose({
      body: '用户可能住在天津',
      kind: 'fact',
      sourceKind: 'inferred',
      subjectType: 'user',
      subjectId: 'u1',
      confidence: 0.95,
      maturity: 'confirmed', // 强制降级护栏也会触发；即使发生占位冲突也不 supersede
      edge: { subjectEntityId: 'u1', predicate: 'LIVES_AT', objectLiteral: '天津' },
    });
    expect(inf.status).toBe('committed');
    const infItem = core.getItem(inf.memoryId!)!;
    expect(infItem.maturity).toBe('contested');
    expect(infItem.conflictGroupId).toBeTruthy();

    const confirmedAfter = core.getItem(cid)!;
    expect(confirmedAfter.status).toBe('active');
    expect(confirmedAfter.maturity).toBe('confirmed');
    expect(confirmedAfter.validTo).toBeNull();
    expect(confirmedAfter.conflictGroupId).toBe(infItem.conflictGroupId);

    // contested 默认检索剔除，includeContested 单独标记返回
    const qDefault = await core.query({ text: '天津 北京', includeContested: false });
    expect(qDefault.some((x) => x.memoryId === inf.memoryId)).toBe(false);
    const qContested = await core.query({ text: '天津', includeContested: true });
    const foundC = qContested.find((x) => x.memoryId === inf.memoryId)!;
    expect(foundC).toBeTruthy();
    expect(foundC.labelText).toContain('冲突');
    expect(foundC.contestedNote).toBeTruthy();

    // inferred 也不能 supersede 非 confirmed 的 user_stated? user_stated 默认 confirmed，但显式 provisional user_stated 同样受保护
    const up = await core.propose({
      body: '用户暂居苏州（明确自述）',
      sourceKind: 'user_stated',
      maturity: 'provisional',
      subjectType: 'peer',
      subjectId: 'p9',
      edge: { subjectEntityId: 'p9', predicate: 'LIVES_AT', objectLiteral: '苏州' },
    });
    const inf2 = await core.propose({
      body: '推断对方在杭州',
      sourceKind: 'inferred',
      subjectType: 'peer',
      subjectId: 'p9',
      edge: { subjectEntityId: 'p9', predicate: 'LIVES_AT', objectLiteral: '杭州' },
    });
    expect(core.getItem(up.memoryId!)!.status).toBe('active');
    expect(core.getItem(inf2.memoryId!)!.maturity).toBe('contested');
  });

  it('护栏2: memory_core 槽严格 confirmed + profile/preference/fact；provisional 0.75 折扣与固定标签', async () => {
    const { db } = makeDb();
    const core = new MemoryCore({ db });
    const f1 = await core.propose({ body: '用户是一名物理系学生', kind: 'profile', sourceKind: 'user_stated' });
    await core.propose({ body: '用户喜欢清淡饮食', kind: 'preference', sourceKind: 'user_stated' });
    await core.propose({ body: '用户养了一只猫', kind: 'fact', sourceKind: 'user_stated' });
    // 不在三类白名单内的 confirmed
    await core.propose({ body: '某次项目经验总结已确认', kind: 'experience', sourceKind: 'user_stated' });
    // provisional preference
    const prov = await core.propose({ body: '用户喜欢清淡饮食的搭配茶饮', kind: 'preference', sourceKind: 'inferred', confidence: 0.8 });

    const coreSlot = core.queryCoreSlot();
    expect(coreSlot).toHaveLength(3);
    expect(coreSlot.every((x) => x.maturity === 'confirmed' && x.status === 'active')).toBe(true);
    expect(coreSlot.some((x) => x.kind === 'experience')).toBe(false);
    expect(coreSlot.some((x) => x.memoryId === f1.memoryId)).toBe(true);

    const viaQuery = await core.query({ slot: 'memory_core' });
    expect(viaQuery).toHaveLength(3);

    const block = renderMemoryBlock(prov.item!);
    expect(block).toBe(`[未确认假设] ${prov.item!.body}（来源：inferred，置信度：0.8，时间：${prov.item!.recordedAt}）`);
    expect(core.renderMemoryBlock(prov.item!)).toBe(block);

    const recalled = await core.query({ text: '茶饮', limit: 5 });
    const hit = recalled.find((x) => x.memoryId === prov.memoryId)!;
    expect(hit).toBeTruthy();
    expect(hit.scoreBreakdown.maturityDiscount).toBe(0.75);
    expect(hit.unconfirmedLabel).toContain('[未确认假设]');
    expect(hit.labelText).toContain('[未确认假设]');
  });

  it('护栏3: 半衰期 21/90/365、fact 不衰减与 <0.2 休眠默认剔除、includeDormant 可查', async () => {
    const { db } = makeDb();
    const core = new MemoryCore({ db });
    // 10 天前 provisional preference: decay = 0.5^(10/21)
    const p10 = await core.propose({
      body: '偏好使用 Vim 键位编辑文档',
      kind: 'preference',
      sourceKind: 'inferred',
      lastReinforcedAt: daysAgo(10),
    });
    // 60 天前 provisional preference: 0.75 * 0.5^(60/21) ≈ 0.107 < 0.2 -> dormant
    const pDorm = await core.propose({
      body: '偏好使用 Emacs 键位编辑文档',
      kind: 'preference',
      sourceKind: 'inferred',
      lastReinforcedAt: daysAgo(60),
    });
    // 100 天前 confirmed preference: halfLife 365
    const pConf = await core.propose({
      body: '偏好使用钢笔手写笔记',
      kind: 'preference',
      sourceKind: 'user_stated',
      lastReinforcedAt: daysAgo(100),
    });
    // 1000 天前 fact: 不衰减
    const fOld = await core.propose({
      body: '地球围绕太阳公转周期约一年',
      kind: 'fact',
      sourceKind: 'user_stated',
      lastReinforcedAt: daysAgo(1000),
      recordedAt: daysAgo(1000),
    });
    // 60 天前 experience (halfLife 90) confirmed -> decay = 0.5^(60/90)
    await core.propose({
      body: '一次调优推理延迟的工程经验记录',
      kind: 'experience',
      sourceKind: 'user_stated',
      lastReinforcedAt: daysAgo(60),
    });

    const qProv = await core.query({ text: 'Vim 键位' });
    const r10 = qProv.find((x) => x.memoryId === p10.memoryId)!;
    expect(r10).toBeTruthy();
    expect(r10.scoreBreakdown.decay).toBeCloseTo(Math.pow(0.5, 10 / 21), 2);
    expect(r10.score).toBeCloseTo(r10.scoreBreakdown.rrf * 0.75 * r10.scoreBreakdown.decay, 10);

    const qDefault = await core.query({ text: 'Emacs 键位' });
    expect(qDefault.some((x) => x.memoryId === pDorm.memoryId)).toBe(false);
    const qDorm = await core.query({ text: 'Emacs 键位', includeDormant: true });
    const rDorm = qDorm.find((x) => x.memoryId === pDorm.memoryId)!;
    expect(rDorm).toBeTruthy();
    expect(rDorm.dormant).toBe(true);
    expect(rDorm.scoreBreakdown.maturityDiscount * rDorm.scoreBreakdown.decay).toBeLessThan(0.2);

    const qConf = await core.query({ text: '钢笔 手写', includeDormant: true });
    const rConf = qConf.find((x) => x.memoryId === pConf.memoryId)!;
    expect(rConf.scoreBreakdown.decay).toBeCloseTo(Math.pow(0.5, 100 / 365), 2);
    expect(rConf.dormant).toBe(false);

    const qFact = await core.query({ text: '地球 太阳' });
    const rFact = qFact.find((x) => x.memoryId === fOld.memoryId)!;
    expect(rFact).toBeTruthy();
    expect(rFact.scoreBreakdown.decay).toBe(1);
    expect(rFact.dormant).toBe(false);

    // 休眠条目仍存在数据库中未删除
    expect(core.getItem(pDorm.memoryId!)!.status).toBe('active');
  });

  it('护栏4: ≥3 独立 Episode 跨 ≥2 自然日自动晋升 auto_reinforcement，用户 confirm 晋升 user', async () => {
    const { db } = makeDb();
    const core = new MemoryCore({ db });
    const d1 = '2026-12-20T10:00:00.000Z';
    const d2 = '2026-12-21T10:00:00.000Z';

    const r1 = await core.propose({
      body: '用户睡前喜欢阅读纸质书',
      kind: 'preference',
      sourceKind: 'inferred',
      episodeId: 'ep1',
      occurredAt: d1,
      recordedAt: d1,
      lastReinforcedAt: d1,
    });
    expect(r1.item!.maturity).toBe('provisional');

    const r2 = await core.propose({
      body: '用户睡前喜欢阅读纸质书',
      kind: 'preference',
      sourceKind: 'inferred',
      episodeId: 'ep2',
      occurredAt: d1,
      recordedAt: d1,
    });
    // 重述合并不新建条目
    expect(r2.memoryId).toBe(r1.memoryId);
    expect((db.raw.prepare('SELECT COUNT(*) c FROM memory_items').get() as any).c).toBe(1);
    // 同日同 2 episodes -> 未跨 2 天或未达 3 episode，不晋升
    expect(r2.item!.maturity).toBe('provisional');

    const r3 = await core.propose({
      body: '用户睡前喜欢阅读纸质书',
      kind: 'preference',
      sourceKind: 'inferred',
      episodeId: 'ep3',
      occurredAt: d2,
      recordedAt: d2,
    });
    expect(r3.memoryId).toBe(r1.memoryId);
    expect(r3.item!.maturity).toBe('confirmed');
    expect(r3.item!.provenance.promotedBy).toBe('auto_reinforcement');
    expect(r3.item!.provenance.episodeIds).toEqual(expect.arrayContaining(['ep1', 'ep2', 'ep3']));
    expect(r3.item!.provenance.supportingMemoryIds!.length).toBeGreaterThanOrEqual(0);
    const ops = core.batchOps(r3.diffBatchId);
    expect(ops.some((o) => o.opType === 'promote')).toBe(true);
    expect(ops.some((o) => o.opType === 'reinforce')).toBe(true);
    const reinforceDiff = core.getDiff(r2.diffBatchId)!;
    expect(reinforceDiff.reinforces).toContain(r1.memoryId);

    // 用户 confirm 晋升
    const u1 = await core.propose({ body: '用户偶尔晨跑', kind: 'preference', sourceKind: 'inferred' });
    const confirmed = await core.feedback({ memoryId: u1.memoryId!, action: 'confirm' });
    expect(confirmed.maturity).toBe('confirmed');
    expect(confirmed.provenance.promotedBy).toBe('user');
  });

  it('护栏4补充: 同日 3 个不同 episode 不自动晋升；用户显式 confirm 不受天数限制', async () => {
    const { db } = makeDb();
    const core = new MemoryCore({ db });
    const d1 = '2026-12-20T01:00:00.000Z';
    const d2 = '2026-12-20T05:00:00.000Z';
    const d3 = '2026-12-20T09:00:00.000Z';
    await core.propose({ body: '用户通勤喜欢听播客节目', kind: 'preference', sourceKind: 'inferred', episodeId: 's1', occurredAt: d1 });
    await core.propose({ body: '用户通勤喜欢听播客节目', kind: 'preference', sourceKind: 'inferred', episodeId: 's2', occurredAt: d2 });
    const r3 = await core.propose({ body: '用户通勤喜欢听播客节目', kind: 'preference', sourceKind: 'inferred', episodeId: 's3', occurredAt: d3 });
    expect(r3.item!.maturity).toBe('provisional');
  });

  it('护栏5: reject + suppressSimilar 写 suppression_rules 防再推断、user_stated 绕过并清除', async () => {
    const { db } = makeDb();
    const core = new MemoryCore({ db });
    const p = await core.propose({
      body: '用户喜欢吃苦瓜炒蛋',
      kind: 'preference',
      sourceKind: 'inferred',
      subjectType: 'user',
      subjectId: 'u1',
      edge: { subjectEntityId: 'u1', predicate: 'PREFERS', objectLiteral: '苦瓜' },
    });
    const beforeRev = core.getItem(p.memoryId!)!.rev;
    const rejected = await core.feedback({ memoryId: p.memoryId!, action: 'reject', suppressSimilar: true });
    expect(rejected.status).toBe('tombstoned');
    expect(rejected.rev).toBe(beforeRev + 1);
    expect(rejected.hlc).toBeTruthy();
    const rules = core.listSuppressionRules({ subjectId: 'u1' });
    expect(rules).toHaveLength(1);
    const opsForItem = db.raw.prepare('SELECT op_type FROM memory_ops WHERE memory_id=?').all(p.memoryId) as any[];
    expect(opsForItem.some((o) => o.op_type === 'tombstone')).toBe(true);

    // 同 edge 重推断 -> suppressed_by_user
    const again = await core.propose({
      body: '用户再次表现出喜欢苦瓜',
      kind: 'preference',
      sourceKind: 'inferred',
      subjectType: 'user',
      subjectId: 'u1',
      edge: { subjectEntityId: 'u1', predicate: 'PREFERS', objectLiteral: '苦瓜' },
    });
    expect(again.status).toBe('skipped');
    expect(again.reason_code).toBe('suppressed_by_user');
    expect(again.memoryId).toBeUndefined();

    // observed 同样被拦截
    const obs = await core.propose({
      body: '观察到用户吃苦瓜',
      sourceKind: 'observed',
      subjectType: 'user',
      subjectId: 'u1',
      edge: { subjectEntityId: 'u1', predicate: 'PREFERS', objectLiteral: '苦瓜' },
    });
    expect(obs.status).toBe('skipped');
    expect(obs.reason_code).toBe('suppressed_by_user');

    // user_stated 可绕过并清除对应 suppression
    const stated = await core.propose({
      body: '我明确喜欢吃苦瓜',
      kind: 'preference',
      sourceKind: 'user_stated',
      subjectType: 'user',
      subjectId: 'u1',
      edge: { subjectEntityId: 'u1', predicate: 'PREFERS', objectLiteral: '苦瓜' },
    });
    expect(stated.status).toBe('committed');
    expect(core.listSuppressionRules({ subjectId: 'u1' })).toHaveLength(0);
    expect((db.raw.prepare("SELECT COUNT(*) c FROM memory_items WHERE subject_id='u1' AND status='active'").get() as any).c).toBe(1);
  });

  it('rollbackBatch: 追加补偿 op 恢复被 supersede 条目并 tombstone 本批新增，不改历史日志', async () => {
    const { db } = makeDb();
    const core = new MemoryCore({ db });
    const base = await core.propose({
      body: '用户常驻地是南京',
      kind: 'profile',
      sourceKind: 'user_stated',
      subjectType: 'user',
      subjectId: 'u1',
      edge: { subjectEntityId: 'u1', predicate: 'LIVES_AT', objectLiteral: '南京' },
    });
    const baseId = base.memoryId!;
    const baseHlcBefore = base.item!.hlc;

    // 批次 B: 覆盖旧条目 + 新增一条记忆
    const b1 = await core.propose({
      body: '用户常驻地改到杭州',
      kind: 'profile',
      sourceKind: 'user_stated',
      subjectType: 'user',
      subjectId: 'u1',
      batchId: 'batch_rb_1',
      edge: { subjectEntityId: 'u1', predicate: 'LIVES_AT', objectLiteral: '杭州' },
    });
    const b2 = await core.propose({
      body: '用户新项目使用 Rust 编写',
      kind: 'project_state',
      sourceKind: 'user_stated',
      subjectType: 'project',
      subjectId: 'proj1',
      batchId: 'batch_rb_1',
    });
    expect(b1.status).toBe('committed');
    expect(b2.status).toBe('committed');
    expect(core.getItem(baseId)!.status).toBe('superseded');
    expect(b1.item!.supersedes).toContain(baseId);

    const totalOpsBefore = (db.raw.prepare('SELECT COUNT(*) c FROM memory_ops').get() as any).c;
    const origOpsBefore = core.batchOps('batch_rb_1').filter((o) => o.opType !== 'rollback');
    expect(origOpsBefore.length).toBeGreaterThanOrEqual(3);

    const comp = core.rollbackBatch('batch_rb_1', 'perm-test');
    expect(comp.length).toBeGreaterThanOrEqual(3);

    const restoredOld = core.getItem(baseId)!;
    expect(restoredOld.status).toBe('active');
    expect(restoredOld.validTo).toBeNull();
    expect(restoredOld.body).toBe('用户常驻地是南京');
    expect(core.getItem(b1.memoryId!)!.status).toBe('tombstoned');
    expect(core.getItem(b2.memoryId!)!.status).toBe('tombstoned');

    // 日志未被删改，而是追加
    const totalOpsAfter = (db.raw.prepare('SELECT COUNT(*) c FROM memory_ops').get() as any).c;
    expect(totalOpsAfter).toBe(totalOpsBefore + comp.length);
    const origRowsStill = db.raw.prepare('SELECT op_id, hlc FROM memory_ops').all() as any[];
    expect(origRowsStill.some((r) => r.op_id === origOpsBefore[0]!.opId)).toBe(true);
    const baseRow = core.getItem(baseId)!;
    void baseHlcBefore;
    expect(baseRow.rev).toBeGreaterThan(2);

    // 重复回滚幂等
    const comp2 = core.rollbackBatch('batch_rb_1');
    expect(comp2).toHaveLength(0);
    expect(core.getItem(baseId)!.status).toBe('active');
  });
});

describe('混合检索 BM25 bigram + 向量 RRF + model 隔离 + ACL', () => {
  it('中文查询“物理”能通过 bigram 召回“大学物理”', async () => {
    const { db } = makeDb();
    const core = new MemoryCore({ db });
    const p = await core.propose({
      body: '小明这学期选修了大学物理课程',
      kind: 'fact',
      sourceKind: 'user_stated',
    });
    const res = await core.query({ text: '物理' });
    expect(res.map((x) => x.memoryId)).toContain(p.memoryId);
    expect(res[0]!.score).toBeGreaterThan(0);
    expect(res[0]!.scoreBreakdown.maturityDiscount).toBe(1);
  });

  it('假 embedder 向量与 BM25 RRF 融合，两路命中权重更高', async () => {
    const { db } = makeDb();
    const embedder = async (texts: string[]) => texts.map((t) => {
      if (t.includes('量子力学') || t === '量子') return new Float32Array([1, 0, 0]);
      if (t.includes('希尔伯特')) return new Float32Array([0.9, 0.1, 0]);
      return new Float32Array([0, 0, 1]);
    });
    const core = new MemoryCore({ db, embedder, embeddingModelId: 'fake-v1' });
    const a = await core.propose({ body: '量子力学基础原理', kind: 'fact', sourceKind: 'user_stated' });
    const b = await core.propose({ body: '希尔伯特空间简介', kind: 'fact', sourceKind: 'user_stated' });
    await core.propose({ body: '古典诗词格律研究', kind: 'fact', sourceKind: 'user_stated' });

    const res = await core.query({ text: '量子' });
    expect(res.length).toBeGreaterThanOrEqual(2);
    expect(res[0]!.memoryId).toBe(a.memoryId);
    // A 两路命中: rrf = 1/(60+1) + 1/(60+rankVecA)
    expect(res[0]!.scoreBreakdown.rrf).toBeCloseTo(1 / 61 + 1 / 61, 8);
    expect(res[0]!.score).toBeCloseTo(res[0]!.scoreBreakdown.rrf * 1 * 1, 8);
    const rb = res.find((x) => x.memoryId === b.memoryId)!;
    expect(rb).toBeTruthy();
    expect(rb.scoreBreakdown.rrf).toBeLessThan(res[0]!.scoreBreakdown.rrf);
  });

  it('不同 embeddingModelId 向量不混搜', async () => {
    const { db } = makeDb();
    const embedder = async (texts: string[]) => texts.map((t) => {
      if (t.includes('alpha')) return new Float32Array([1, 0, 0, 0]);
      if (t.includes('beta')) return new Float32Array([0, 1, 0, 0]);
      if (t === 'gamma') return new Float32Array([1, 0, 0, 0]); // 与 modelA 的向量完全同向
      return new Float32Array([0, 0, 1, 0]);
    });
    const coreA = new MemoryCore({ db, nodeId: 'na', embedder, embeddingModelId: 'modelA' });
    const coreB = new MemoryCore({ db, nodeId: 'nb', embedder, embeddingModelId: 'modelB' });
    const a = await coreA.propose({ body: 'alpha 专用向量条目', kind: 'fact', sourceKind: 'user_stated' });
    const b = await coreB.propose({ body: 'beta 专用向量条目', kind: 'fact', sourceKind: 'user_stated' });

    const mRows = db.raw.prepare('SELECT memory_id, model_id FROM memory_vectors').all() as any[];
    expect(mRows.find((r) => r.memory_id === a.memoryId)!.model_id).toBe('modelA');
    expect(mRows.find((r) => r.memory_id === b.memoryId)!.model_id).toBe('modelB');

    // gamma 与 modelA 向量余弦=1，但 coreB 只用 modelB 向量检索 -> 不得召回 modelA 条目
    const resB = await coreB.query({ text: 'gamma' });
    expect(resB.some((x) => x.memoryId === a.memoryId)).toBe(false);
    expect(resB.some((x) => x.memoryId === b.memoryId)).toBe(true);
  });

  it('实时 ACL 与 allowedPurposes 过滤', async () => {
    const { db } = makeDb();
    const core = new MemoryCore({
      db,
      aclCheck: (caller: any, item: MemoryItem) => {
        if (item.sensitivity === 'sensitive' && caller?.principalId !== 'owner') return false;
        return true;
      },
    });
    const s = await core.propose({ body: '内部敏感研究代号朱雀', kind: 'fact', sourceKind: 'user_stated', sensitivity: 'sensitive' });
    const n = await core.propose({ body: '公开研究代号青龙', kind: 'fact', sourceKind: 'user_stated', allowedPurposes: ['research'] });

    const rDenied = await core.query({ text: '代号', caller: { principalId: 'guest' } });
    expect(rDenied.some((x) => x.memoryId === s.memoryId)).toBe(false);
    const rAllowed = await core.query({ text: '代号', caller: { principalId: 'owner' } });
    expect(rAllowed.some((x) => x.memoryId === s.memoryId)).toBe(true);

    const rPurpose = await core.query({ text: '代号', caller: { principalId: 'owner' }, allowedPurpose: 'unrelated_purpose' });
    expect(rPurpose.some((x) => x.memoryId === n.memoryId)).toBe(false);
    const rPurposeOk = await core.query({ text: '代号', caller: { principalId: 'owner' }, allowedPurpose: 'research' });
    expect(rPurposeOk.some((x) => x.memoryId === n.memoryId)).toBe(true);
  });
});

describe('graphQuery、冲突优先级与 provenance', () => {
  it('graphQuery 2 跳遍历、body 返回、方向/谓词/跳数限制', async () => {
    const { db } = makeDb();
    const core = new MemoryCore({ db });
    core.upsertEntity({ entityId: 'alice', entityType: 'Person', canonicalName: 'Alice' });
    core.upsertEntity({ entityId: 'beijing', entityType: 'Place', canonicalName: '北京' });

    const e1 = await core.propose({
      body: 'Alice 目前居住在北京',
      kind: 'fact',
      sourceKind: 'user_stated',
      subjectType: 'peer',
      subjectId: 'alice',
      edge: { subjectEntityId: 'alice', predicate: 'LIVES_AT', objectEntityId: 'beijing' },
    });
    const e2 = await core.propose({
      body: '北京是中国的一个直辖市',
      kind: 'fact',
      sourceKind: 'user_stated',
      subjectType: 'project',
      subjectId: 'geo',
      edge: { subjectEntityId: 'beijing', predicate: 'LOCATED_AT', objectEntityId: 'china' },
    });
    const e3 = await core.propose({
      body: '中国位于亚洲东部',
      kind: 'fact',
      sourceKind: 'user_stated',
      subjectType: 'project',
      subjectId: 'geo',
      edge: { subjectEntityId: 'china', predicate: 'LOCATED_AT', objectEntityId: 'asia' },
    });

    const g2 = core.graphQuery({ start: { entityIds: ['alice'] }, pattern: { direction: 'out', maxHops: 2 } });
    expect(g2.edges.map((x) => x.memory.memoryId).sort()).toEqual([e1.memoryId, e2.memoryId].sort());
    const hopMap = new Map(g2.edges.map((x) => [x.memory.memoryId, x.hop]));
    expect(hopMap.get(e1.memoryId!)).toBe(1);
    expect(hopMap.get(e2.memoryId!)).toBe(2);
    for (const row of g2.edges) {
      expect(row.memory.body.length).toBeGreaterThan(0);
      expect(row.edge.predicate).toBeTruthy();
    }

    // 3 跳上限但 start 到 asia 需 3 跳 -> maxHops 2 不含 e3，maxHops 3 包含 e3
    const g3 = core.graphQuery({ start: { entityIds: ['alice'] }, pattern: { direction: 'out', maxHops: 3 } });
    expect(g3.edges.some((x) => x.memory.memoryId === e3.memoryId)).toBe(true);

    // whereName 起点 + predicate 过滤
    const gName = core.graphQuery({ start: { whereName: 'Alice' }, pattern: { direction: 'out', maxHops: 2, predicate: 'LIVES_AT' } });
    expect(gName.edges).toHaveLength(1);
    expect(gName.edges[0]!.memory.memoryId).toBe(e1.memoryId);

    // 反向 in 查询
    const gIn = core.graphQuery({ start: { entityIds: ['beijing'] }, pattern: { direction: 'in', maxHops: 1, predicate: 'LIVES_AT' } });
    expect(gIn.edges).toHaveLength(1);
    expect(gIn.edges[0]!.memory.body).toBe('Alice 目前居住在北京');
  });

  it('冲突优先级 user_stated > tool_derived > observed > inferred 逐级 supersede 与 history 链', async () => {
    const { db } = makeDb();
    const core = new MemoryCore({ db });
    const obs = await core.propose({
      body: '工具观察到用户在咖啡厅办公',
      kind: 'fact',
      sourceKind: 'observed',
      subjectType: 'user',
      subjectId: 'u1',
      edge: { subjectEntityId: 'u1', predicate: 'LIVES_AT', objectLiteral: '咖啡厅' },
    });
    const tool = await core.propose({
      body: '定位工具显示用户在办公室',
      kind: 'fact',
      sourceKind: 'tool_derived',
      subjectType: 'user',
      subjectId: 'u1',
      edge: { subjectEntityId: 'u1', predicate: 'LIVES_AT', objectLiteral: '办公室' },
    });
    expect(tool.item!.supersedes).toContain(obs.memoryId);
    expect(core.getItem(obs.memoryId!)!.status).toBe('superseded');

    // observed 不能覆盖 tool_derived -> contested
    const obs2 = await core.propose({
      body: '再次观察到用户在地铁站',
      kind: 'fact',
      sourceKind: 'observed',
      subjectType: 'user',
      subjectId: 'u1',
      edge: { subjectEntityId: 'u1', predicate: 'LIVES_AT', objectLiteral: '地铁站' },
    });
    expect(obs2.item!.maturity).toBe('contested');
    expect(core.getItem(tool.memoryId!)!.status).toBe('active');

    // user_stated 覆盖 tool_derived
    const usr = await core.propose({
      body: '我现在确实在办公室办公',
      kind: 'fact',
      sourceKind: 'user_stated',
      subjectType: 'user',
      subjectId: 'u1',
      edge: { subjectEntityId: 'u1', predicate: 'LIVES_AT', objectLiteral: '办公室确认' },
    });
    expect(core.getItem(tool.memoryId!)!.status).toBe('superseded');
    const hist = core.history(usr.memoryId!);
    expect(hist.map((x) => x.memoryId)).toContain(usr.memoryId);
    expect(hist.map((x) => x.memoryId)).toContain(tool.memoryId);
    expect(hist.map((x) => x.memoryId)).toContain(obs.memoryId);
  });

  it('provenance 源 Object 删除标 source_missing 且不删除记忆', async () => {
    const { db } = makeDb();
    const core = new MemoryCore({ db });
    const p1 = await core.propose({
      body: '从论文 PDF 提取的结论一',
      kind: 'fact',
      sourceKind: 'tool_derived',
      provenance: { sourceObjectRefs: ['obj:alive'] },
    });
    const p2 = await core.propose({
      body: '从已删网页提取的结论二',
      kind: 'fact',
      sourceKind: 'tool_derived',
      provenance: { sourceObjectRefs: ['obj:deleted'] },
    });
    const marked = await core.checkProvenanceSources(async (ref) => ref !== 'obj:deleted');
    expect(marked.map((x) => x.memoryId)).toContain(p2.memoryId);
    expect(marked.map((x) => x.memoryId)).not.toContain(p1.memoryId);
    expect(core.getItem(p2.memoryId!)!.status).toBe('active');
    expect(core.getItem(p2.memoryId!)!.provenance.source_missing).toBe(true);
    const r = await core.query({ text: '结论二' });
    expect(r.find((x) => x.memoryId === p2.memoryId)?.labelText).toContain('来源对象已缺失');
  });
});

describe('mergeRemoteOps 幂等、tombstone 防复活与并发冲突', () => {
  it('两个节点互换 ops 并集一致、重复投递幂等、墓碑防复活', async () => {
    const { db: dbA } = makeDb('A');
    const { db: dbB } = makeDb('B');
    const coreA = new MemoryCore({ db: dbA, nodeId: 'nodeA' });
    const coreB = new MemoryCore({ db: dbB, nodeId: 'nodeB' });

    const ra = await coreA.propose({ body: '节点A独立记忆内容', kind: 'fact', sourceKind: 'user_stated', subjectType: 'user', subjectId: 'uA' });
    const rb = await coreB.propose({ body: '节点B独立记忆内容', kind: 'fact', sourceKind: 'user_stated', subjectType: 'user', subjectId: 'uB' });

    const opsA = coreA.batchOps(ra.diffBatchId);
    const opsB = coreB.batchOps(rb.diffBatchId);

    coreA.mergeRemoteOps(opsB);
    coreB.mergeRemoteOps(opsA);

    expect(coreA.getItem(rb.memoryId!)?.body).toBe('节点B独立记忆内容');
    expect(coreB.getItem(ra.memoryId!)?.body).toBe('节点A独立记忆内容');

    // 交换两份 ops 重复投递两次 -> 幂等
    const res1 = coreA.mergeRemoteOps(opsB);
    expect(res1.applied).toBe(0);
    expect(coreA.getItem(ra.memoryId!)!.status).toBe('active');
    expect(coreA.getItem(rb.memoryId!)!.status).toBe('active');
    const countAfter = (dbA.raw.prepare('SELECT COUNT(*) c FROM memory_ops').get() as any).c;
    coreA.mergeRemoteOps(opsA);
    coreA.mergeRemoteOps(opsB);
    expect((dbA.raw.prepare('SELECT COUNT(*) c FROM memory_ops').get() as any).c).toBe(countAfter);

    // tombstone 防复活: 先把记忆同步到两端
    coreB.mergeRemoteOps(opsA);
    // A 离线修改该条目，B 删除该条目，然后合并 -> 保持 tombstoned
    await coreA.feedback({ memoryId: ra.memoryId!, action: 'edit', newBody: 'A端离线修改但另一端已删除' });
    const opsEditA: MemoryOpRecord[] = dbA.raw
      .prepare('SELECT * FROM memory_ops WHERE memory_id=? ORDER BY seq').all(ra.memoryId)
      .map((r: any) => ({
        opId: r.op_id,
        batchId: r.batch_id,
        memoryId: r.memory_id,
        opType: r.op_type,
        payload: JSON.parse(r.payload_json),
        causalDeps: JSON.parse(r.causal_deps_json),
        hlc: r.hlc,
        createdAt: r.created_at,
      }));
    const allAOps = coreA.batchOps(ra.diffBatchId);
    const extraAOps = opsEditA.filter((o) => !allAOps.some((x) => x.opId === o.opId));
    await coreB.feedback({ memoryId: ra.memoryId!, action: 'tombstone' });
    const bTombOps = dbB.raw
      .prepare('SELECT * FROM memory_ops WHERE memory_id=? ORDER BY seq').all(ra.memoryId)
      .map((r: any) => ({
        opId: r.op_id,
        batchId: r.batch_id,
        memoryId: r.memory_id,
        opType: r.op_type,
        payload: JSON.parse(r.payload_json),
        causalDeps: JSON.parse(r.causal_deps_json),
        hlc: r.hlc,
        createdAt: r.created_at,
      }));

    // B 先合并 A 的并发 edit（此时 B 已 tombstone 本地，也不得复活），A 再合并 B 的 tombstone
    coreB.mergeRemoteOps(extraAOps);
    expect(coreB.getItem(ra.memoryId!)!.status).toBe('tombstoned');
    coreA.mergeRemoteOps(bTombOps);
    expect(coreA.getItem(ra.memoryId!)!.status).toBe('tombstoned');
  });

  it('mergeRemoteOps 并发改同一语义字段标 conflictGroupId / contested', () => {
    const { db } = makeDb();
    const core = new MemoryCore({ db, nodeId: 'nodeLocal' });
    const baseOp: MemoryOpRecord = {
      opId: 'op_base_1',
      batchId: 'b0',
      memoryId: 'mem_c1',
      opType: 'add',
      payload: {
        item: {
          memoryId: 'mem_c1',
          namespace: 'personal',
          kind: 'fact',
          subjectType: 'user',
          subjectId: 'u1',
          body: '基础正文版本零',
          maturity: 'confirmed',
          status: 'active',
          sourceKind: 'user_stated',
          confidence: 1,
          validFrom: '2026-12-01T00:00:00.000Z',
          validTo: null,
          recordedAt: '2026-12-01T00:00:00.000Z',
          lastReinforcedAt: '2026-12-01T00:00:00.000Z',
          supersedes: [],
          sensitivity: 'normal',
          scopeNamespace: 'personal',
          rev: 1,
          hlc: '2026-12-01T00:00:00.000Z-0000-nodeA',
          attrs: {},
          provenance: {},
          allowedPurposes: [],
        },
      },
      causalDeps: [],
      hlc: '2026-12-01T00:00:00.000Z-0000-nodeA',
      createdAt: '2026-12-01T00:00:00.000Z',
    };
    core.mergeRemoteOps([baseOp]);
    // 两个并发 edit 都只依赖 baseOp，互不知晓对方
    const e1: MemoryOpRecord = {
      opId: 'op_edit_A',
      batchId: 'bA',
      memoryId: 'mem_c1',
      opType: 'edit',
      payload: { before: baseOp.payload.item, after: { body: '节点A并发修改版本', rev: 2 } },
      causalDeps: ['op_base_1'],
      hlc: '2026-12-02T00:00:00.000Z-0001-nodeA',
      createdAt: '2026-12-02T00:00:00.000Z',
    };
    const e2: MemoryOpRecord = {
      opId: 'op_edit_B',
      batchId: 'bB',
      memoryId: 'mem_c1',
      opType: 'edit',
      payload: { before: baseOp.payload.item, after: { body: '节点B并发修改版本', rev: 2 } },
      causalDeps: ['op_base_1'],
      hlc: '2026-12-02T00:00:00.001Z-0001-nodeB',
      createdAt: '2026-12-02T00:00:00.001Z',
    };
    core.mergeRemoteOps([e1, e2]);
    const merged = core.getItem('mem_c1')!;
    expect(merged.maturity).toBe('contested');
    expect(merged.conflictGroupId).toBeTruthy();

    // 幂等重放
    core.mergeRemoteOps([e2, e1]);
    expect(core.getItem('mem_c1')!.maturity).toBe('contested');
  });
});

describe('Skill 索引卡与导出', () => {
  it('recordSkillIndexCard / skillListCandidates / recordSkillOutcome / exportMarkdown', async () => {
    const { db } = makeDb();
    const core = new MemoryCore({ db });
    core.recordSkillIndexCard({
      skillId: 'skill_pdf',
      name: 'PDF 文献精读',
      description: '阅读学术论文 PDF 并提取公式',
      whenToUse: '当用户给出论文 PDF 链接或文件时',
      version: '1.2.0',
      entryObjectRef: 'pig://object/skill_pdf/index.js',
      requiredPermissions: ['fs.read'],
      tags: ['paper', 'pdf', 'physics'],
    });
    core.recordSkillIndexCard({
      skillId: 'skill_cook',
      name: '菜谱推荐',
      description: '推荐家常菜做法',
      whenToUse: '用户询问晚餐吃什么',
      version: '0.1.0',
      entryObjectRef: 'pig://object/skill_cook/main',
      requiredPermissions: [],
      tags: ['food'],
    });

    const cands = core.skillListCandidates({ keywords: ['论文', 'PDF'], tags: ['physics'] });
    expect(cands[0]!.skillId).toBe('skill_pdf');
    const cands2 = core.skillListCandidates('帮我看看这篇 physics 论文');
    expect(cands2.some((c) => c.skillId === 'skill_pdf')).toBe(true);

    const afterOutcome = core.recordSkillOutcome('skill_pdf', true)!;
    expect(afterOutcome.successCount).toBe(1);
    const failOutcome = core.recordSkillOutcome('skill_pdf', false)!;
    expect(failOutcome.failCount).toBe(1);

    const m = await core.propose({ body: '用户偏好用 LaTeX 写物理推导', kind: 'preference', sourceKind: 'inferred' });
    const md = core.exportMarkdown(m.memoryId);
    expect(md).toContain(m.memoryId!);
    expect(md).toContain('用户偏好用 LaTeX 写物理推导');
    expect(md).toContain('[未确认假设]');
    expect(core.listProvisional().some((x) => x.memoryId === m.memoryId)).toBe(true);
    expect(core.skill.listCandidates({ keywords: ['pdf'] })[0]!.skillId).toBe('skill_pdf');
  });

  it('rollbackBatch 撤销本批 reinforce/promote 恢复前值，suppression TTL 到期自动失效', async () => {
    const { db } = makeDb();
    const core = new MemoryCore({ db });
    const p = await core.propose({
      body: '用户喜欢去山里徒步旅行',
      kind: 'preference',
      sourceKind: 'inferred',
      episodeId: 'epA',
      occurredAt: '2026-12-20T10:00:00.000Z',
    });
    const beforeProv = JSON.stringify(p.item!.provenance);

    // 第二批对同条目 reinforce 两次，其中一次晋升
    const r2 = await core.propose({
      body: '用户喜欢去山里徒步旅行',
      kind: 'preference',
      sourceKind: 'inferred',
      episodeId: 'epB',
      occurredAt: '2026-12-21T10:00:00.000Z',
      batchId: 'batch_rf',
    });
    const r3 = await core.propose({
      body: '用户喜欢去山里徒步旅行',
      kind: 'preference',
      sourceKind: 'inferred',
      episodeId: 'epC',
      occurredAt: '2026-12-21T12:00:00.000Z',
      batchId: 'batch_rf',
    });
    expect(r3.memoryId).toBe(p.memoryId);
    expect(r3.item!.maturity).toBe('confirmed');

    core.rollbackBatch('batch_rf');
    const afterRb = core.getItem(p.memoryId!)!;
    expect(afterRb.maturity).toBe('provisional');
    expect(afterRb.provenance.promotedBy).toBeUndefined();
    expect(afterRb.provenance).toEqual(p.item!.provenance);
    void beforeProv;

    // suppression TTL 过期后不再拦截
    const rej = await core.feedback({ memoryId: p.memoryId!, action: 'reject', suppressSimilar: true, ttlMs: 1 });
    expect(rej.status).toBe('tombstoned');
    await new Promise((r) => setTimeout(r, 15));
    const afterTtl = await core.propose({
      body: '用户喜欢去山里徒步旅行',
      kind: 'preference',
      sourceKind: 'inferred',
      episodeId: 'epD',
    });
    expect(afterTtl.status).toBe('committed');
  });
});
