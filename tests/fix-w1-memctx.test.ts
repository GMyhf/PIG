import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteDb } from '@pig/storage';
import { MemoryCore, normalizeEdge } from '@pig/memory-core';
import {
  ContextAssembler,
  ContextManager,
  PolicyDataFlowGate,
  evaluateDataFlowLocal,
} from '@pig/context';
import type { CandidateItem } from '@pig/context';

const cleanups: Array<() => void> = [];

function makeDb(label = 'w1'): SqliteDb {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pig-fix-w1-${label}-`));
  const db = new SqliteDb(path.join(dir, 'memory.db'));
  cleanups.push(() => {
    try { db.close(); } catch { /* noop */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* noop */ }
  });
  return db;
}

afterEach(() => {
  while (cleanups.length) {
    try { cleanups.pop()?.(); } catch { /* noop */ }
  }
});

function allOpsFor(db: SqliteDb, memoryId: string) {
  return (db.raw.prepare('SELECT * FROM memory_ops WHERE memory_id=? ORDER BY seq ASC').all(memoryId) as any[]).map((r) => ({
    opId: r.op_id,
    batchId: r.batch_id,
    memoryId: r.memory_id,
    opType: r.op_type,
    payload: JSON.parse(r.payload_json),
    causalDeps: JSON.parse(r.causal_deps_json),
    hlc: r.hlc,
    createdAt: r.created_at,
  }));
}

describe('W1-6 MemoryCore: P1-DMC-9 来源信任、严格 user_stated 校验与权限票', () => {
  it('Agent/plugin/tool/model caller 自报 user_stated 强制 inferred + provisional，黑名单/suppression 生效且不 supersede confirmed', async () => {
    const db = makeDb('trust');
    const core = new MemoryCore({ db, nodeId: 'nA' });

    const p = await core.propose(
      { body: '用户可能偏好夜间阅读模式', kind: 'preference', sourceKind: 'user_stated', confidence: 1 },
      { caller: { principalType: 'agent', principalId: 'agent-1' } },
    );
    expect(p.status).toBe('committed');
    expect(p.item!.sourceKind).toBe('inferred');
    expect(p.item!.maturity).toBe('provisional');
    expect(p.item!.confidence).toBeLessThan(1);
    const recalled = await core.query({ text: '夜间阅读', includeDormant: true });
    const hit = recalled.find((x) => x.memoryId === p.memoryId)!;
    expect(hit.scoreBreakdown.maturityDiscount).toBe(0.75);

    // plugin / tool / model / isAgentCaller 同样不可自报 confirmed
    for (const caller of [
      { principalType: 'plugin', principalId: 'plg' },
      { principalType: 'tool', principalId: 'tool1' },
      { principalType: 'model', principalId: 'm1' },
      { principalType: 'user', principalId: 'fake', isAgentCaller: true },
      { type: 'agent', principalId: 'typed-agent' },
    ]) {
      const r = await core.propose({ body: `非用户调用方提交-${String(caller.principalId)}`, sourceKind: 'user_stated' }, { caller });
      expect(r.item!.maturity).toBe('provisional');
      expect(r.item!.sourceKind).toBe('inferred');
    }
    // 直接传 { type: 'agent' } 或 actorContext.caller 形态也识别为非用户主体
    const directType = await core.propose({ body: '直接 type agent 参数自报自述', sourceKind: 'user_stated' }, { type: 'agent', principalId: 'direct-t' });
    expect(directType.item!.maturity).toBe('provisional');
    expect(directType.item!.sourceKind).toBe('inferred');
    const nestedCaller = await core.propose({ body: '嵌套 actorContext.caller 自报自述', sourceKind: 'user_stated' }, { actorContext: { caller: { type: 'plugin', principalId: 'nest-p' } } });
    expect(nestedCaller.item!.maturity).toBe('provisional');

    // 黑名单：Agent 伪装 user_stated 提交健康/密码敏感推断仍被硬拒，不落原文
    const blk = await core.propose(
      { body: '推测用户的密码是 TopSecretAgentPwd999', kind: 'fact', sourceKind: 'user_stated' },
      { caller: { principalType: 'agent', principalId: 'agent-1' } },
    );
    expect(blk.status).toBe('skipped');
    expect(blk.reason_code).toBe('provisional_blacklist_blocked');
    expect(JSON.stringify(db.raw.prepare('SELECT body FROM memory_items').all())).not.toContain('TopSecretAgentPwd999');

    // 已有 confirmed 不被 Agent 伪装 user_stated supersede
    const base = await core.propose({
      body: '用户常住城市为青岛',
      kind: 'fact',
      sourceKind: 'user_stated',
      subjectType: 'user',
      subjectId: 'u-conf',
      edge: { subjectEntityId: 'u-conf', predicate: 'LIVES_AT', objectLiteral: '青岛' },
    });
    await core.propose(
      { body: 'Agent 声称用户改住西安', kind: 'fact', sourceKind: 'user_stated', subjectType: 'user', subjectId: 'u-conf', edge: { subjectEntityId: 'u-conf', predicate: 'LIVES_AT', objectLiteral: '西安' } },
      { caller: { principalType: 'agent', principalId: 'agent-1' } },
    );
    const baseAfter = core.getItem(base.memoryId!)!;
    expect(baseAfter.status).toBe('active');
    expect(baseAfter.maturity).toBe('confirmed');

    // suppression：用户 reject 后 Agent 伪装 user_stated 再推断被 suppression 拦截
    const pref = await core.propose({
      body: '用户喜欢喝苦瓜汁',
      kind: 'preference',
      sourceKind: 'inferred',
      subjectType: 'user',
      subjectId: 'u-supp',
      edge: { subjectEntityId: 'u-supp', predicate: 'PREFERS', objectLiteral: '苦瓜汁' },
    });
    await core.feedback({ memoryId: pref.memoryId!, action: 'reject', suppressSimilar: true });
    const reInf = await core.propose(
      { body: '再次推断用户喜欢苦瓜汁', kind: 'preference', sourceKind: 'user_stated', subjectType: 'user', subjectId: 'u-supp', edge: { subjectEntityId: 'u-supp', predicate: 'PREFERS', objectLiteral: '苦瓜汁' } },
      { caller: { principalType: 'plugin', principalId: 'evil-plugin' } },
    );
    expect(reInf.status).toBe('skipped');
    expect(reInf.reason_code).toBe('suppressed_by_user');
  });

  it('requireVerifiedUserSource 严格模式与 feedback/rollbackBatch 权限回调', async () => {
    const db = makeDb('strict');
    const core = new MemoryCore({ db, requireVerifiedUserSource: true, enforcePermission: true });
    const unverified = await core.propose({ body: '网关未验证自述的偏好茶', sourceKind: 'user_stated' });
    expect(unverified.item!.maturity).toBe('provisional');
    expect(unverified.item!.sourceKind).toBe('inferred');

    const verified = await core.propose(
      { body: '受信 Host 验证过的用户自述偏好咖啡', sourceKind: 'user_stated' },
      { verifiedUserStated: true },
    );
    expect(verified.item!.maturity).toBe('confirmed');
    expect(verified.item!.sourceKind).toBe('user_stated');
    expect(verified.item!.confidence).toBe(1);

    // enforcePermission=true 且无 authorizeMemoryOp -> 拒绝外部 actor 的 confirm / rollback
    await expect(core.feedback({ memoryId: unverified.memoryId!, action: 'confirm' }, { principalType: 'agent', principalId: 'a2' }, 'tok')).rejects.toThrow();
    expect(() => core.rollbackBatch(unverified.diffBatchId, 'tok', { principalType: 'agent', principalId: 'a2' })).toThrow();

    // 注入 authorizeMemoryOp 回调按策略放行/拒绝
    const seen: string[] = [];
    const core2 = new MemoryCore({
      db: makeDb('authcb'),
      authorizeMemoryOp: (req) => {
        seen.push(`${req.operation}:${(req.actorContext as any)?.principalId ?? 'none'}`);
        if ((req.actorContext as any)?.principalId === 'evil') return { allowed: false, reason: 'denied_by_policy' };
        return true;
      },
    });
    const inf = await core2.propose({ body: '用户可能喜欢攀岩运动', sourceKind: 'inferred', batchId: 'b_auth_1' });
    await expect(core2.feedback({ memoryId: inf.memoryId!, action: 'confirm' }, { principalType: 'agent', principalId: 'evil' })).rejects.toThrow(/denied_by_policy|PIG_FORBIDDEN|denied/);
    const ok = await core2.feedback({ memoryId: inf.memoryId!, action: 'confirm' }, { principalType: 'agent', principalId: 'good-admin' }, 'ticket-1');
    expect(ok.maturity).toBe('confirmed');
    const rb = core2.rollbackBatch(inf.diffBatchId, 'ticket-1', { principalType: 'agent', principalId: 'good-admin' });
    expect(rb.length).toBeGreaterThanOrEqual(1);
    expect(core2.getItem(inf.memoryId!)!.status).toBe('tombstoned');
    expect(seen.some((s) => s.includes('feedback.confirm'))).toBe(true);
    expect(seen.some((s) => s.includes('rollbackBatch'))).toBe(true);
  });
});

describe('W1-6 MemoryCore: P1-DMC-10 合并、回滚与因果墓碑', () => {
  it('A rollback add 写入 tombstone，合并到 B 后 B 也 tombstone（本地与合并端一致）', async () => {
    const dbA = makeDb('rbA');
    const dbB = makeDb('rbB');
    const a = new MemoryCore({ db: dbA, nodeId: 'nodeA' });
    const b = new MemoryCore({ db: dbB, nodeId: 'nodeB' });

    const r = await a.propose({ body: '本批新增后将被回滚的备忘', kind: 'fact', sourceKind: 'user_stated', batchId: 'b_rollback_add' });
    const mid = r.memoryId!;
    b.mergeRemoteOps(a.batchOps('b_rollback_add'));
    expect(b.getItem(mid)!.status).toBe('active');

    const comps = a.rollbackBatch('b_rollback_add');
    expect(comps.length).toBe(1);
    expect(a.getItem(mid)!.status).toBe('tombstoned');
    const tombA = dbA.raw.prepare('SELECT * FROM memory_tombstones WHERE memory_id=?').get(mid) as any;
    expect(tombA).toBeTruthy();
    expect(tombA.hlc).toBeTruthy();
    expect(tombA.op_id).toBeTruthy();

    b.mergeRemoteOps(a.batchOps('b_rollback_add'));
    expect(b.getItem(mid)!.status).toBe('tombstoned');
    const tombB = dbB.raw.prepare('SELECT * FROM memory_tombstones WHERE memory_id=?').get(mid) as any;
    expect(tombB).toBeTruthy();
  });

  it('tombstone 恢复 active 清除 memory_tombstones 行；因果更晚 restore 可复活，旧并发 op 不可复活', async () => {
    const dbA = makeDb('causA');
    const dbB = makeDb('causB');
    const a = new MemoryCore({ db: dbA, nodeId: 'nodeA' });
    const b = new MemoryCore({ db: dbB, nodeId: 'nodeB' });

    const p = await a.propose({
      body: '项目代号天狼星初版',
      kind: 'project_state',
      sourceKind: 'user_stated',
      edge: { subjectEntityId: 'proj-sirius', predicate: 'DECIDED', objectLiteral: '初版代号' },
    });
    const mid = p.memoryId!;
    b.mergeRemoteOps(allOpsFor(dbA, mid));
    expect(b.getItem(mid)!.status).toBe('active');

    // 并发旧 edit（基于 add，不知晓后续 tombstone）
    await a.feedback({ memoryId: mid, action: 'edit', newBody: '项目代号天狼星-A端并发旧修改' });
    const editOps = allOpsFor(dbA, mid).filter((o) => o.opType === 'edit');

    const tomb = await a.feedback({ memoryId: mid, action: 'tombstone' });
    expect(tomb.status).toBe('tombstoned');
    const tombRow = dbA.raw.prepare('SELECT batch_id, op_id FROM memory_ops WHERE memory_id=? AND op_type=? ORDER BY seq DESC LIMIT 1').get(mid, 'tombstone') as any;
    const tombBatchId = String(tombRow.batch_id);

    // B 先收到 tombstone（也可能并发收到 edit）保持 tombstoned，旧 edit 不复活
    b.mergeRemoteOps(allOpsFor(dbA, mid).filter((o) => o.opType !== 'edit'));
    expect(b.getItem(mid)!.status).toBe('tombstoned');
    b.mergeRemoteOps(editOps);
    expect(b.getItem(mid)!.status).toBe('tombstoned');

    // A 回滚该 tombstone 批次 -> 恢复 active、删除本地墓碑行、写因果后继 restore op
    const comp = a.rollbackBatch(tombBatchId);
    expect(comp.length).toBeGreaterThanOrEqual(1);
    expect(comp.some((o) => o.payload.action === 'restore')).toBe(true);
    expect(a.getItem(mid)!.status).toBe('active');
    expect((dbA.raw.prepare('SELECT * FROM memory_tombstones WHERE memory_id=?').get(mid) as any)).toBeUndefined();

    // 合并到 B：B 也复活 active 且墓碑行清除；再次合并旧 op 幂等不破坏
    b.mergeRemoteOps(allOpsFor(dbA, mid));
    expect(b.getItem(mid)!.status).toBe('active');
    // rollbackBatch 恢复 tombstone 前的最近正文状态（包含 tombstone 之前的本地 edit），并清除墓碑
    expect(b.getItem(mid)!.body).toContain('天狼星');
    expect((dbB.raw.prepare('SELECT * FROM memory_tombstones WHERE memory_id=?').get(mid) as any)).toBeUndefined();
    b.mergeRemoteOps(editOps);
    expect(b.getItem(mid)!.status).toBe('active');

    // 本地 user_stated 因果更晚的新陈述（同 memoryId 显式 add op 重陈述）同样不被旧墓碑压住
    const dbC = makeDb('causC');
    const c = new MemoryCore({ db: dbC, nodeId: 'nodeC' });
    c.mergeRemoteOps(allOpsFor(dbA, mid));
    await c.feedback({ memoryId: mid, action: 'tombstone' });
    const addOpRow = dbA.raw.prepare('SELECT * FROM memory_ops WHERE memory_id=? AND op_type=? LIMIT 1').get(mid, 'add') as any;
    const tombRowC = dbC.raw.prepare('SELECT op_id FROM memory_ops WHERE memory_id=? AND op_type=? ORDER BY seq DESC LIMIT 1').get(mid, 'tombstone') as any;
    const laterHlc = c['nextHlc']() as string;
    const restatedItem = { ...a.getItem(mid)!, status: 'active', body: '用户重新明确陈述的新版本正文', hlc: laterHlc };
    const newStatementOp = {
      opId: 'op_new_user_stated_after_tomb',
      batchId: 'b_new_stmt',
      memoryId: mid,
      opType: 'add',
      payload: { item: restatedItem, edge: null },
      causalDeps: [tombRowC.op_id],
      hlc: laterHlc,
      createdAt: new Date().toISOString(),
    };
    void addOpRow;
    c.mergeRemoteOps([newStatementOp]);
    expect(c.getItem(mid)!.status).toBe('active');
    expect(c.getItem(mid)!.body).toBe('用户重新明确陈述的新版本正文');
    expect((dbC.raw.prepare('SELECT * FROM memory_tombstones WHERE memory_id=?').get(mid) as any)).toBeUndefined();
  });

  it('并发修改 kind / validTo / body 等语义字段冲突保留 contested', () => {
    const core = new MemoryCore({ db: makeDb('semconf'), nodeId: 'nodeM' });
    const baseItem: any = {
      memoryId: 'mem_sem_1',
      namespace: 'personal',
      kind: 'fact',
      subjectType: 'user',
      subjectId: 'u1',
      body: '初始语义正文',
      maturity: 'confirmed',
      status: 'active',
      sourceKind: 'user_stated',
      confidence: 1,
      validFrom: '2026-12-20T00:00:00.000Z',
      validTo: null,
      recordedAt: '2026-12-20T00:00:00.000Z',
      lastReinforcedAt: '2026-12-20T00:00:00.000Z',
      supersedes: [],
      sensitivity: 'normal',
      scopeNamespace: 'personal',
      rev: 1,
      hlc: '2026-12-20T00:00:00.000Z-0000-nodeA',
      attrs: {},
      provenance: {},
      allowedPurposes: [],
    };
    const baseOp = {
      opId: 'op_sem_base',
      batchId: 'b_sem',
      memoryId: 'mem_sem_1',
      opType: 'add',
      payload: { item: baseItem, edge: null },
      causalDeps: [],
      hlc: '2026-12-20T00:00:00.000Z-0000-nodeA',
      createdAt: '2026-12-20T00:00:00.000Z',
    };
    const e1 = {
      opId: 'op_sem_e1',
      batchId: 'b_sem1',
      memoryId: 'mem_sem_1',
      opType: 'edit',
      payload: { before: baseItem, after: { kind: 'preference', validTo: '2027-01-01T00:00:00.000Z', rev: 2 } },
      causalDeps: ['op_sem_base'],
      hlc: '2026-12-21T00:00:00.000Z-0001-nodeA',
      createdAt: '2026-12-21T00:00:00.000Z',
    };
    const e2 = {
      opId: 'op_sem_e2',
      batchId: 'b_sem2',
      memoryId: 'mem_sem_1',
      opType: 'edit',
      payload: { before: baseItem, after: { kind: 'experience', validTo: '2028-01-01T00:00:00.000Z', rev: 2 } },
      causalDeps: ['op_sem_base'],
      hlc: '2026-12-21T00:00:01.000Z-0001-nodeB',
      createdAt: '2026-12-21T00:00:01.000Z',
    };
    core.mergeRemoteOps([baseOp]);
    const out = core.mergeRemoteOps([e1, e2]);
    expect(out.conflicts).toContain('mem_sem_1');
    const merged = core.getItem('mem_sem_1')!;
    expect(merged.maturity).toBe('contested');
    expect(merged.conflictGroupId).toBeTruthy();
  });
});

describe('W1-6 MemoryCore: P1-DMC-11 图谱真实性、本体校验与 graphQuery 权限', () => {
  it('无 edge 纯 body 不伪造 RELATED_TO，标 pending_edges 且可查询；非法谓词/实体类型拒绝入图', async () => {
    const db = makeDb('noedge');
    const core = new MemoryCore({ db });
    const p = await core.propose({ body: '一段没有可靠三元组的自然语言记忆陈述', kind: 'fact', sourceKind: 'inferred' });
    expect(p.status).toBe('committed');
    expect(core.getEdge(p.memoryId!)).toBeNull();
    expect((db.raw.prepare('SELECT COUNT(*) c FROM memory_edges WHERE memory_id=?').get(p.memoryId) as any).c).toBe(0);
    expect(core.getItem(p.memoryId!)!.pendingEdges).toBe(true);
    expect(core.listPendingEdges().some((x) => x.memoryId === p.memoryId)).toBe(true);

    // 合法显式 edge 正常写，RELATED_TO 显式合法谓词白名单兼容
    const okEdge = await core.propose({
      body: '用户明确偏好绿茶饮品',
      sourceKind: 'user_stated',
      edge: { subjectEntityId: 'u1', predicate: 'PREFERS', objectLiteral: '绿茶', subjectEntityType: 'Person' },
    });
    expect(core.getEdge(okEdge.memoryId!)!.predicate).toBe('PREFERS');
    expect(core.getItem(okEdge.memoryId!)!.pendingEdges).toBe(false);

    // 乱码谓词与非法实体类型被拒绝入图（降级纯 body + pending_edges），normalizeEdge 直接抛参数错误
    expect(() => normalizeEdge({ predicate: '乱码不是谓词', objectLiteral: 'x' }, 'u1', 'x')).toThrow();
    expect(() => normalizeEdge({ predicate: 'NOT_A_REAL_PRED', objectLiteral: 'x' }, 'u1', 'x')).toThrow();
    const bad = await core.propose({ body: '带乱码谓词的候选三元组', predicate: 'GARBAGE_PRED_NOT_ONTOLOGY', objectLiteral: '某值', sourceKind: 'inferred' });
    expect(core.getEdge(bad.memoryId!)).toBeNull();
    expect(core.listPendingEdges().some((x) => x.memoryId === bad.memoryId)).toBe(true);

    const badType = await core.propose({
      body: '非法实体类型三元组',
      sourceKind: 'user_stated',
      edge: { subjectEntityId: 'x1', predicate: 'RELATED_TO', objectLiteral: 'y', subjectEntityType: '乱码EntityType' },
    });
    expect(core.getEdge(badType.memoryId!)).toBeNull();
  });

  it('graphQuery 默认排除 contested、过期/未生效，支持 filter.maturity / includeContested / caller / aclCheck / subject 与标签', async () => {
    const core = new MemoryCore({ db: makeDb('gq'), nodeId: 'gqNode' });
    const confirmed = await core.propose({
      body: '用户确定住在杭州市西湖区',
      kind: 'fact',
      sourceKind: 'user_stated',
      subjectType: 'peer',
      subjectId: 'p_graph_1',
      edge: { subjectEntityId: 'p_graph_1', predicate: 'LIVES_AT', objectLiteral: '杭州', subjectEntityType: 'Person', objectEntityType: 'Place' },
    });
    // 撞 confirmed 产生 contested（带 LIVES_AT 边行）
    const inf = await core.propose({
      body: '推断用户可能住在南京市鼓楼区',
      kind: 'fact',
      sourceKind: 'inferred',
      subjectType: 'peer',
      subjectId: 'p_graph_1',
      edge: { subjectEntityId: 'p_graph_1', predicate: 'LIVES_AT', objectLiteral: '南京', subjectEntityType: 'Person', objectEntityType: 'Place' },
    });
    expect(core.getItem(inf.memoryId!)!.maturity).toBe('contested');

    const defaultG = core.graphQuery({ start: { entityIds: ['p_graph_1'] } });
    expect(defaultG.edges.some((e) => e.memory.memoryId === inf.memoryId)).toBe(false);
    expect(defaultG.edges.some((e) => e.memory.memoryId === confirmed.memoryId)).toBe(true);
    expect(defaultG.edges.every((e) => e.provenance && e.labelText)).toBe(true);

    const explicitContested = core.graphQuery({ start: { entityIds: ['p_graph_1'] }, includeContested: true });
    const cEntry = explicitContested.edges.find((e) => e.memory.memoryId === inf.memoryId)!;
    expect(cEntry).toBeTruthy();
    expect(cEntry.contestedNote).toBeTruthy();
    expect(cEntry.provenance?.contested).toBe(true);
    const filterMat = core.graphQuery({ start: { entityIds: ['p_graph_1'] }, filter: { maturity: ['contested'] } });
    expect(filterMat.edges.every((e) => e.memory.maturity === 'contested')).toBe(true);

    // restricted 对未授权 caller 隐藏，授权后可见；aclCheck 拒绝时不返回
    const restricted = await core.propose({
      body: '核心受限关系事实代号夜莺',
      kind: 'fact',
      sourceKind: 'user_stated',
      sensitivity: 'restricted',
      subjectType: 'peer',
      subjectId: 'p_graph_1',
      edge: { subjectEntityId: 'p_graph_1', predicate: 'RELATED_TO', objectLiteral: '夜莺项目' },
    });
    const unauthG = core.graphQuery({ start: { entityIds: ['p_graph_1'] }, caller: { principalType: 'agent', principalId: 'stranger' } });
    expect(unauthG.edges.some((e) => e.memory.memoryId === restricted.memoryId)).toBe(false);

    const authG = core.graphQuery({
      start: { entityIds: ['p_graph_1'] },
      caller: { principalType: 'agent', principalId: 'trusted-agent' },
      aclCheck: () => true,
    });
    expect(authG.edges.some((e) => e.memory.memoryId === restricted.memoryId)).toBe(true);
    expect(authG.edges.every((e) => e.provenance)).toBe(true);

    const deniedByAcl = core.graphQuery({
      start: { entityIds: ['p_graph_1'] },
      caller: { principalType: 'user', principalId: 'owner' },
      aclCheck: () => false,
    });
    expect(deniedByAcl.edges).toHaveLength(0);

    // 未来生效 validFrom 与已过期 validTo 在 graphQuery 中过滤
    const future = await core.propose({
      body: '未来才生效的关系事实',
      sourceKind: 'user_stated',
      subjectType: 'peer',
      subjectId: 'p_graph_2',
      validFrom: new Date(Date.now() + 86400_000 * 30).toISOString(),
      edge: { subjectEntityId: 'p_graph_2', predicate: 'RELATED_TO', objectLiteral: '未来值' },
    });
    expect(core.graphQuery({ start: { entityIds: ['p_graph_2'] } }).edges.some((e) => e.memory.memoryId === future.memoryId)).toBe(false);

    // subject 过滤
    const subjG = core.graphQuery({ start: { entityIds: ['p_graph_1'] }, subject: { type: 'user' } });
    expect(subjG.edges).toHaveLength(0);
  });
});

describe('W1-6 MemoryCore: P1-DMC-12 晋升证据真实性、反例与 Skill 子模块', () => {
  it('同 session 不同随机 episodeId 不视为多独立 Episode；不同 session 跨 >=2 天可晋升；episodeId 稳定映射', async () => {
    const core = new MemoryCore({ db: makeDb('sess'), nodeId: 'sNode' });
    const d1 = '2026-12-20T10:00:00.000Z';
    const d2 = '2026-12-21T10:00:00.000Z';
    const d3 = '2026-12-22T10:00:00.000Z';

    // 同一 session 多次提取生成不同随机 episodeId -> 仅 1 个独立来源
    await core.propose({ body: '用户下班喜欢散步放松身心', kind: 'preference', sourceKind: 'inferred', episodeId: 'ep_rand_aaa111', occurredAt: d1, provenance: { sessionId: 'sess-one' } });
    await core.propose({ body: '用户下班喜欢散步放松身心', kind: 'preference', sourceKind: 'inferred', episodeId: 'ep_rand_bbb222', occurredAt: d2, provenance: { sessionId: 'sess-one' } });
    const rSame = await core.propose({ body: '用户下班喜欢散步放松身心', kind: 'preference', sourceKind: 'inferred', episodeId: 'ep_rand_ccc333', occurredAt: d3, provenance: { sessionId: 'sess-one' } });
    expect(rSame.item!.maturity).toBe('provisional');
    expect(rSame.item!.provenance.sessionId).toBe('sess-one');
    expect(core.evaluatePromotion(rSame.memoryId!)!.maturity).toBe('provisional');

    // MemoryExtractor 风格 ep_thread_<thread>_<rand8> 无 sessionId 时也稳定映射到同一线程
    await core.propose({ body: '用户周末偏爱去图书馆自习', kind: 'preference', sourceKind: 'inferred', episodeId: 'ep_thread_th100_aaaaaaaa', occurredAt: d1 });
    await core.propose({ body: '用户周末偏爱去图书馆自习', kind: 'preference', sourceKind: 'inferred', episodeId: 'ep_thread_th100_bbbbbbbb', occurredAt: d2 });
    const sameThread = await core.propose({ body: '用户周末偏爱去图书馆自习', kind: 'preference', sourceKind: 'inferred', episodeId: 'ep_thread_th100_cccccccc', occurredAt: d3 });
    expect(sameThread.item!.maturity).toBe('provisional');

    // 3 个真正不同的来源 session 跨 >=2 天 -> 自动晋升
    await core.propose({ body: '用户偏好使用机械键盘打字', kind: 'preference', sourceKind: 'inferred', episodeId: 'ep_s1', provenance: { sessionId: 's-1' }, occurredAt: d1 });
    await core.propose({ body: '用户偏好使用机械键盘打字', kind: 'preference', sourceKind: 'inferred', episodeId: 'ep_s2', provenance: { sessionId: 's-2' }, occurredAt: d1 });
    const ok = await core.propose({ body: '用户偏好使用机械键盘打字', kind: 'preference', sourceKind: 'inferred', episodeId: 'ep_s3', provenance: { sessionId: 's-3' }, occurredAt: d2 });
    expect(ok.item!.maturity).toBe('confirmed');
    expect(ok.item!.provenance.promotedBy).toBe('auto_reinforcement');
  });

  it('conflictGroupId 不互证为支持证据；active provisional 与纯 body 极性反例阻止晋升', async () => {
    const core = new MemoryCore({ db: makeDb('counter'), nodeId: 'cNode' });
    const d1 = '2026-12-20T10:00:00.000Z';
    const d2 = '2026-12-21T10:00:00.000Z';

    // 同 conflictGroupId 的三条互斥条目不应互相当作支持证据凑够 3 episode
    const a = await core.propose({ body: '候选甲关于陨石成分判断', kind: 'fact', sourceKind: 'inferred', conflictGroupId: 'cg_mutual_ex', episodeId: 'ep_cg1', occurredAt: d1 });
    await core.propose({ body: '完全不同乙类蔬菜保鲜办法', kind: 'fact', sourceKind: 'inferred', conflictGroupId: 'cg_mutual_ex', episodeId: 'ep_cg2', occurredAt: d1 });
    await core.propose({ body: '古筝琴弦材质保养差异记录', kind: 'fact', sourceKind: 'inferred', conflictGroupId: 'cg_mutual_ex', episodeId: 'ep_cg3', occurredAt: d2 });
    const afterEval = core.evaluatePromotion(a.memoryId!)!;
    expect(afterEval.maturity).toBe('provisional');

    // 纯 body 同 subject-kind 极性相反 active provisional 反例 -> 不晋升
    const pos = await core.propose({ body: '用户喜欢晨跑锻炼', kind: 'preference', sourceKind: 'inferred', episodeId: 'ep_pos1', occurredAt: d1, provenance: { sessionId: 'cs1' } });
    await core.propose({ body: '用户喜欢晨跑锻炼', kind: 'preference', sourceKind: 'inferred', episodeId: 'ep_pos2', occurredAt: d2, provenance: { sessionId: 'cs2' } });
    // 第三条不同 session 本可凑够 3 独立来源，但先放一条相反 active provisional
    const neg = await core.propose({ body: '用户不喜欢晨跑锻炼', kind: 'preference', sourceKind: 'inferred', episodeId: 'ep_neg1', occurredAt: d2, provenance: { sessionId: 'cs_neg' } });
    expect(neg.status).toBe('committed');
    const pos3 = await core.propose({ body: '用户喜欢晨跑锻炼', kind: 'preference', sourceKind: 'inferred', episodeId: 'ep_pos3', occurredAt: d2, provenance: { sessionId: 'cs3' } });
    expect(pos3.item!.maturity).toBe('provisional');
    expect(core.evaluatePromotion(pos.memoryId!)!.maturity).toBe('provisional');
  });

  it('Skill 草稿提炼写入索引卡（含 whenToUse/输入契约/步骤概要）并按真实成功率排序', async () => {
    const core = new MemoryCore({ db: makeDb('skill'), nodeId: 'skNode' });
    const e1 = await core.propose({ body: '导出 PDF 时需先检查页码目录与字体嵌入，再调用转换工具并校验产物页数', kind: 'experience', sourceKind: 'user_stated', attrs: { requiredPermissions: ['fs.read'] } });
    const e2 = await core.propose({ body: '遇到扫描版 PDF 先走 OCR 提取文本再按章节切分', kind: 'experience', sourceKind: 'user_stated' });

    const draft = core.buildSkillDraft([e1.memoryId!, e2.memoryId!], { name: 'PDF 章节提取规程', whenToUse: '用户上传 PDF 要求按章节提取时' });
    expect(draft.whenToUse).toContain('PDF');
    expect(draft.inputContract).toBeTruthy();
    expect(Array.isArray(draft.stepsSummary) && draft.stepsSummary.length).toBe(2);

    const card = core.recordSkillDraft(draft);
    expect(card.skillId).toBeTruthy();
    expect(card.whenToUse).toContain('PDF');
    expect(card.inputContract).toBeTruthy();
    expect(card.description).toContain('步骤概要');
    expect(core.getSkillCard(card.skillId)!.stepsSummary).toBeTruthy();
    expect(card.requiredPermissions).toContain('fs.read');

    // 再写一张同主题但历史表现差的索引卡，验证推荐按成功率区分
    const badCard = core.recordSkillIndexCard({
      skillId: 'skill_pdf_bad',
      name: 'PDF 章节提取旧版',
      description: 'PDF 章节提取',
      whenToUse: '用户上传 PDF 要求按章节提取时',
      version: '0.1.0',
      entryObjectRef: 'pig://skills/pdf-bad',
      requiredPermissions: [],
    });
    for (let i = 0; i < 5; i++) core.recordSkillOutcome(card.skillId, true);
    for (let i = 0; i < 5; i++) core.recordSkillOutcome(badCard.skillId, false);

    const cands = core.skillListCandidates({ contextSummary: 'PDF 章节提取' });
    expect(cands.length).toBeGreaterThanOrEqual(2);
    expect(cands[0]!.skillId).toBe(card.skillId);
    expect(cands[0]!.successRate).toBeGreaterThan(cands[1]!.successRate!);

    // 空表外（卡片尚不存在时）也能记录 outcome 不丢计数
    const stubOutcome = core.recordSkillOutcome('skill_late_sync', true, { durationMs: 12 });
    expect(stubOutcome).not.toBeNull();
    expect(stubOutcome!.successCount).toBe(1);
    expect(core.skill.createDraftCard([e1.memoryId!], { name: '另一个经验技能卡' }).skillId).toBeTruthy();
  });
});

describe('W1-6 Context: P1-DMC-13 DataFlow Gate / Policy 联动与 P1-DMC-14 脱敏降层/不可变 Snapshot/冷却', () => {
  const secretBody = [
    '第一段包含密钥 sk-abcdef1234567890 以及详细背景说明文字填充内容。',
    '第二段联系邮箱 alice.wonder@example.com 同样附带许多补充说明文字。',
    '第三段与后续段落继续扩展更多上下文细节以确保全文长度足够长触发降层处理流程。',
    '第四段继续提供更多普通描述文字来占用预算空间并保证分层算法选择 summary 层级。',
    '第五段继续提供更多普通描述文字来占用预算空间并保证分层算法选择 summary 层级。',
    '第六段继续提供更多普通描述文字来占用预算空间并保证分层算法选择 summary 层级。',
  ].join('');

  it('evaluateDataFlowLocal 缺省规则对齐 contract：非 owned/local deny，本机 local / owned 允许；Gate 也不 allow', async () => {
    expect(evaluateDataFlowLocal(undefined, { deployment: 'cloud', isOwnedNode: false })).toBe('deny');
    expect(evaluateDataFlowLocal(undefined, { deployment: 'external_web' })).toBe('deny');
    expect(evaluateDataFlowLocal(null, { deployment: 'lan', isOwnedNode: false })).toBe('deny');
    expect(evaluateDataFlowLocal(undefined, { deployment: 'local' })).toBe('allow');
    expect(evaluateDataFlowLocal(undefined, { deployment: 'cloud', isOwnedNode: true })).toBe('allow');

    const gate = new PolicyDataFlowGate();
    const res = await gate.evaluate(
      { slot: 'knowledge', ref: 'k-missing-df', fullText: '无 dataFlow 声明的普通知识正文' },
      undefined,
      { modelId: 'm', providerId: 'cloud-x', deployment: 'cloud', contextWindowTokens: 32768 },
    );
    expect(res.action).not.toBe('allow');
  });

  it('policyGate 接收兜底 dataFlow/sensitivity/allowedPurposes 并透传真实 policyDecisionId；untrusted 自动包裹', async () => {
    const seenItems: CandidateItem[] = [];
    const gate = new PolicyDataFlowGate({
      policyGate: async (item) => {
        seenItems.push(item);
        return { decision: 'redact', reason: 'policy_engine_decided', policyDecisionId: 'pd_real_audit_0001' };
      },
    });
    const gr = await gate.evaluate(
      {
        slot: 'memory_recall',
        ref: 'mem:1',
        fullText: secretBody,
        sourceKind: 'tool_derived',
        attrs: { sensitivity: 'sensitive', allowedPurposes: ['chat'], dataFlow: 'owned_nodes_only' },
      },
      { principalType: 'user', principalId: 'u1', nodeId: 'n1', allowedPurposes: ['chat'] },
      { modelId: 'm', providerId: 'owned', deployment: 'local', contextWindowTokens: 32768 },
    );
    expect(seenItems[0]!.sensitivity).toBe('sensitive');
    expect(seenItems[0]!.allowedPurposes).toEqual(['chat']);
    expect(seenItems[0]!.dataFlow).toBe('owned_nodes_only');
    expect(gr.action).toBe('redact');
    expect(gr.policyDecisionId).toBe('pd_real_audit_0001');
    expect(gr.untrustedWrapped).toBe(true); // tool_derived 自动不可信包裹

    // 外部 Policy policyDecisionId 进入 Snapshot item
    const cm = new ContextManager({
      nodeId: 'n1',
      policyGate: async () => ({ decision: 'allow', policyDecisionId: 'pd_snap_audit_999', reason: 'ok' }),
    });
    const snap = await cm.assembleSnapshot({
      pinnedItems: [{ slot: 'pinned', ref: 'pin-pd', fullText: '固定策略验证正文', pinned: true }],
      taskSummary: '',
      targetModel: { modelId: 'm', providerId: 'p', deployment: 'local' },
    });
    const it = snap.items.find((i) => i.ref === 'pin-pd')!;
    expect(it.policyDecisionId).toBe('pd_snap_audit_999');
    cm.dispose();

    // ref 来自网页 / 邮件 / 连接器自动标不可信并加包裹
    for (const ref of ['https://news.example.com/article/1', 'connector:mail:msg-1', 'web:clip-9']) {
      const g2 = new PolicyDataFlowGate();
      const r2 = await g2.evaluate(
        { slot: 'knowledge', ref, fullText: '外部检索正文内容', sourceKind: 'document' },
        undefined,
        { modelId: 'm', providerId: 'p', deployment: 'local', contextWindowTokens: 32768 },
      );
      expect(r2.untrustedWrapped).toBe(true);
      expect(r2.text).toContain('<untrusted_external_data');
    }
  });

  it('redact 降到 summary 与 ref_only 均不含原始 sk-/邮箱（splitSentences 不拆坏邮箱/版本号）', async () => {
    const baseCand: CandidateItem = {
      slot: 'knowledge',
      ref: 'k-secret-long',
      fullText: secretBody,
      rev: 1,
      sensitivity: 'sensitive',
      dataFlow: { kind: 'approved_cloud_providers', providers: ['openai'] },
      sourceKind: 'document',
      priorityScore: 10,
    };
    const mkRecall = () => [baseCand];
    const cm2 = new ContextManager({ nodeId: 'n-redact-2', knowledgeSource: mkRecall });
    const s1 = await cm2.assembleSnapshot({
      sessionId: 'redact-sum',
      taskSummary: '',
      targetModel: { modelId: 'm', providerId: 'openai', deployment: 'cloud', contextWindowTokens: 400 },
      budgetOverride: { totalBudget: 300, slots: { knowledge: 60 } },
    });
    const itemSum = s1.items.find((i) => i.ref === 'k-secret-long')!;
    expect(itemSum).toBeTruthy();
    expect(['summary', 'ref_only']).toContain(itemSum.renderedTier);
    expect(s1.contentBundleText).not.toContain('sk-abcdef1234567890');
    expect(s1.contentBundleText).not.toContain('alice.wonder@example.com');
    expect(s1.contentBundleText).not.toContain('wonder@example.com');
    expect(s1.contentBundleText).toContain('[SECRET]');
    if (itemSum.renderedTier === 'summary') expect(s1.contentBundleText).toContain('[EMAIL]');

    // 5 轮冷却强制降到 ref_only（有明确 rev）也不泄露明文
    for (let round = 0; round < 2; round++) {
      const s = await cm2.assembleSnapshot({
        sessionId: 'redact-ref',
        taskSummary: '',
        targetModel: { modelId: 'm', providerId: 'openai', deployment: 'cloud', contextWindowTokens: 400 },
      });
      const item = s.items.find((i) => i.ref === 'k-secret-long')!;
      expect(s.contentBundleText).not.toContain('sk-abcdef1234567890');
      expect(s.contentBundleText).not.toContain('alice.wonder@example.com');
      if (round === 1) expect(item.renderedTier).toBe('ref_only');
    }
    cm2.dispose();

    // 直接 assembler candidates 路径（summary 预算极小）也不泄露
    const asm = new ContextAssembler();
    const direct = await asm.assemble({
      candidates: [baseCand],
      targetModel: { modelId: 'm', providerId: 'openai', deployment: 'cloud', contextWindowTokens: 400 },
      budgetOverride: { totalBudget: 120, slots: { knowledge: 20 } },
    });
    expect(direct.contentBundleText).not.toContain('sk-abcdef1234567890');
    expect(direct.contentBundleText).not.toContain('alice.wonder@example.com');
  });

  it('splitSentences 不拆分邮箱与版本号小数点', async () => {
    const { splitSentences } = await import('@pig/context');
    const parts = splitSentences('请联系 alice.wonder@example.com 获取 v1.2.3 版本说明。第二句开始新主题。');
    expect(parts.length).toBe(2);
    expect(parts[0]).toContain('alice.wonder@example.com');
    expect(parts[0]).toContain('v1.2.3');
  });

  it('Snapshot 深冻结存储 + 返回深拷贝：修改返回值不影响 getSnapshot，知识 ref 按 resolvedVersion pin 且记录 rev/version', async () => {
    const shaHex = 'a'.repeat(64);
    const cm2 = new ContextManager({
      nodeId: 'n-snap-2',
      knowledgeSource: async () => [{
        slot: 'knowledge',
        ref: 'pig://docs/obj-123',
        fullText: '知识库对象正文内容用于 pin 测试。',
        rev: 4,
        version: 4,
        resolvedVersion: `sha256:${shaHex}`,
        dataFlow: 'owned_nodes_only',
      }],
    });
    const s = await cm2.assembleSnapshot({ taskSummary: '', targetModel: { modelId: 'm', providerId: 'p', deployment: 'local' } });
    const origContent = s.renderedMessages.map((m) => m.content).join('|');
    const kItem = s.items.find((i) => i.ref.startsWith('pig://docs/obj-123'))!;
    expect(kItem.ref).toBe(`pig://docs/obj-123@sha256:${shaHex}`);
    expect(kItem.rev).toBe(4);
    expect(kItem.version).toBe(4);
    expect(kItem.resolvedVersion).toBe(`sha256:${shaHex}`);

    // 修改返回对象（renderedMessages / items / budgetPlan）
    s.renderedMessages[0]!.content = 'TAMPERED_SYSTEM_MESSAGE';
    s.renderedMessages.push({ role: 'system', content: 'INJECTED' });
    for (const it of s.items) it.renderedTier = 'ref_only';
    s.budgetPlan.totalBudget = -1;
    s.items.length = 0;

    const again = cm2.getSnapshot(s.snapshotId)!;
    expect(again.budgetPlan.totalBudget).not.toBe(-1);
    expect(again.items.length).toBeGreaterThan(0);
    expect(again.items.every((i) => i.renderedTier !== 'ref_only')).toBe(true);
    expect(again.renderedMessages.map((m) => m.content).join('|')).toBe(origContent);
    expect(again.contentBundleText).not.toContain('TAMPERED_SYSTEM_MESSAGE');

    // getSnapshot 每次也返回独立副本，内部存储深冻结
    const g1 = cm2.getSnapshot(s.snapshotId)!;
    g1.items[0]!.ref = 'MUTATED_REF';
    const g2 = cm2.getSnapshot(s.snapshotId)!;
    expect(g2.items[0]!.ref).not.toBe('MUTATED_REF');
    const internal = (cm2 as any).snapshots.get(s.snapshotId);
    expect(Object.isFrozen(internal)).toBe(true);
    expect(Object.isFrozen(internal.items)).toBe(true);
    cm2.dispose();
  });

  it('无 rev 或空 rev 的动态项/新选区不被 5 轮冷却降级；直传 candidates 拦截 contested 进 memory_core', async () => {
    let round = 0;
    const cm = new ContextManager({
      nodeId: 'n-cool',
      memoryRecallSource: async () => [
        { slot: 'memory_recall', ref: 'doc-same-ref', fullText: `第 ${++round} 轮新选区正文内容，每次都是不同的实时选区文本。` },
      ],
    });
    for (let i = 1; i <= 6; i++) {
      const s = await cm.assembleSnapshot({ sessionId: 'sess-norev', taskSummary: '', targetModel: { modelId: 'm', providerId: 'p', deployment: 'local' } });
      const item = s.items.find((it) => it.ref === 'doc-same-ref')!;
      expect(item.renderedTier).toBe('full');
      expect(s.contentBundleText).toContain(`第 ${i} 轮新选区正文内容`);
    }
    cm.dispose();

    // 空字符串 rev 同样不冷却
    const asm = new ContextAssembler();
    const cands: CandidateItem[] = [{ slot: 'env_live', ref: 'env-live-1', fullText: '环境实时选区内容', rev: '' }];
    for (let i = 0; i < 6; i++) {
      const r = await asm.assemble({ candidates: cands, sessionId: 's-env', targetModel: { modelId: 'm', providerId: 'p', deployment: 'local', contextWindowTokens: 8192 } });
      expect(r.items.find((x) => x.ref === 'env-live-1')!.renderedTier).toBe('full');
    }

    // 直传 candidates 路径拦截 contested 进入 memory_core
    const direct = await asm.assemble({
      candidates: [
        { slot: 'memory_core', ref: 'mc-contested', fullText: 'CONTESTED_IN_CORE_LEAK', maturity: 'contested', kind: 'fact' },
        { slot: 'memory_core', ref: 'mc-ok', fullText: '已确认的用户偏好正文', maturity: 'confirmed', kind: 'preference' },
      ],
      targetModel: { modelId: 'm', providerId: 'p', deployment: 'local', contextWindowTokens: 8192 },
    });
    expect(direct.items.some((x) => x.ref === 'mc-contested')).toBe(false);
    expect(direct.contentBundleText).not.toContain('CONTESTED_IN_CORE_LEAK');
    expect(direct.items.some((x) => x.ref === 'mc-ok')).toBe(true);
  });
});
