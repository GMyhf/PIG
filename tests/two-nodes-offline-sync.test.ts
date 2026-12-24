/**
 * 双 Node 离线协作与同步集成测试
 *  1. 两个独立 MemoryCore（各自独立 memory.db / nodeId / HlcClock）分区离线写入 + 重连 memory_ops 确定性合并与重复投递幂等（步骤 A）
 *  2. 分区并发编辑同一记忆不静默覆盖：标 contested / 确定性 conflictGroupId / 保留双方 op 分支（步骤 B）
 *  3. tombstone 防复活：一端墓碑 + 另一端离线 reinforce/edit，重连与迟到旧 op 重放均不复活（步骤 C）
 *  4. 两个真实 NodeRuntime 实例：本机 HTTP /v1/memory/propose 与 EventBus Outbox -> /v1/events:ingest 互通、ACK 与 Inbox 去重
 *  5. 两个独立 DataCore：内容寻址 versionId 去重、跨节点 Manifest 元数据同步后缺 blob 如实报 object_blob_offline、文件拷贝后 SHA-256 校验读取成功
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { HlcClock, SqliteDb } from '@pig/storage';
import { MemoryCore } from '@pig/memory-core';
import type { MemoryItem, MemoryOpRecord } from '@pig/memory-core';
import { DataCore, makePinnedRef } from '@pig/data-core';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';

const cleanups: Array<() => void | Promise<void>> = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    try {
      await fn();
    } catch {
      // best-effort teardown
    }
  }
  while (tmpDirs.length) {
    const dir = tmpDirs.pop()!;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 150));
      }
    }
  }
}, 60_000);

function makeTmpDir(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pig-2node-${label}-`));
  tmpDirs.push(dir);
  return dir;
}

function makeMemoryNode(label: string, nodeId: string): { core: MemoryCore; db: SqliteDb; dir: string } {
  const dir = makeTmpDir(label);
  const db = new SqliteDb(path.join(dir, 'memory.db'));
  const hlc = new HlcClock(nodeId);
  const core = new MemoryCore({ db, nodeId, hlc });
  cleanups.push(() => {
    try {
      db.close();
    } catch {
      // ignore
    }
  });
  return { core, db, dir };
}

/** 按 memory-core.test.ts 验证过的真实字段格式导出 memory_ops（camelCase 字段名） */
function exportOpsWhere(db: SqliteDb, whereSql = '1=1', params: unknown[] = []): MemoryOpRecord[] {
  const rows = db.raw.prepare(`SELECT * FROM memory_ops WHERE ${whereSql} ORDER BY seq ASC`).all(...params) as any[];
  return rows.map((r) => ({
    seq: Number(r.seq),
    opId: String(r.op_id),
    batchId: r.batch_id ?? null,
    memoryId: String(r.memory_id),
    opType: String(r.op_type),
    payload: JSON.parse(String(r.payload_json)),
    payloadJson: String(r.payload_json),
    causalDeps: JSON.parse(String(r.causal_deps_json ?? '[]')),
    hlc: String(r.hlc),
    createdAt: String(r.created_at),
  }));
}

function exportOpsForMemory(db: SqliteDb, memoryId: string): MemoryOpRecord[] {
  return exportOpsWhere(db, 'memory_id = ?', [memoryId]);
}

function activeMemoryIds(core: MemoryCore): string[] {
  const rows = core.db.raw.prepare("SELECT memory_id FROM memory_items WHERE status = 'active' ORDER BY memory_id ASC").all() as any[];
  return rows.map((r) => String(r.memory_id));
}

function localOpIds(db: SqliteDb): string[] {
  const rows = db.raw.prepare('SELECT op_id FROM memory_ops ORDER BY op_id ASC').all() as any[];
  return rows.map((r) => String(r.op_id));
}

function countOps(db: SqliteDb): number {
  return Number((db.raw.prepare('SELECT COUNT(*) AS c FROM memory_ops').get() as any).c);
}

function expectPigOfflineBlob(err: unknown, expectedVersionId?: string): void {
  expect(err, 'expected offline blob error to be thrown').toBeTruthy();
  const e = err as { code?: string; details?: Record<string, any> };
  expect(e.code).toBe('PIG_CAPABILITY_UNAVAILABLE');
  expect(e.details?.reason).toBe('object_blob_offline');
  if (expectedVersionId) expect(e.details?.versionId).toBe(expectedVersionId);
}

describe('双 Node 离线协作与同步集成', () => {
  it('步骤 A：双 MemoryCore 分区离线各自写 + reinforce，重连 memory_ops 双向交换收敛且重复投递幂等', async () => {
    const { core: coreA, db: dbA } = makeMemoryNode('mem-a', 'node_A');
    const { core: coreB, db: dbB } = makeMemoryNode('mem-b', 'node_B');

    // 联网初始态：Node A 写入 user_stated 记忆 m1
    const m1Body = '用户最喜欢清晨手冲耶加雪菲咖啡，水温九十二度';
    const p1 = await coreA.propose({
      body: m1Body,
      kind: 'preference',
      sourceKind: 'user_stated',
      subjectType: 'user',
      subjectId: 'user_sync_a',
      episodeId: 'ep_initial_m1',
    });
    expect(p1.status).toBe('committed');
    expect(p1.action).toBe('add');
    const m1Id = p1.memoryId!;

    // 模拟断网分区：A 对 m1 做 reinforce（同主体同正文近似重复触发 reinforce op），B 新增不同 memoryId 的 m2
    const reinforceRes = await coreA.propose({
      body: m1Body,
      kind: 'preference',
      sourceKind: 'user_stated',
      subjectType: 'user',
      subjectId: 'user_sync_a',
      episodeId: 'ep_offline_reinforce_a',
    });
    expect(reinforceRes.action).toBe('reinforce');
    expect(reinforceRes.memoryId).toBe(m1Id);

    const m2Body = '节点B离线记录：周四下午要去滨江物理实验室调试示波器';
    const p2 = await coreB.propose({
      body: m2Body,
      kind: 'fact',
      sourceKind: 'user_stated',
      subjectType: 'user',
      subjectId: 'user_sync_b',
      episodeId: 'ep_offline_b_m2',
    });
    expect(p2.status).toBe('committed');
    expect(p2.action).toBe('add');
    const m2Id = p2.memoryId!;
    expect(m2Id).not.toBe(m1Id);

    // 分区期互不可见
    expect(coreB.getItem(m1Id)).toBeNull();
    expect(coreA.getItem(m2Id)).toBeNull();

    const opsFromA = exportOpsForMemory(dbA, m1Id);
    const opsFromB = exportOpsForMemory(dbB, m2Id);
    expect(opsFromA.map((o) => o.opType)).toEqual(['add', 'reinforce']);
    expect(opsFromB.map((o) => o.opType)).toEqual(['add']);

    // 重连第一次交换：A 新产生的 memory_ops 喂给 B，B 的喂给 A
    const rB1 = coreB.mergeRemoteOps(opsFromA);
    const rA1 = coreA.mergeRemoteOps(opsFromB);
    expect(rB1.applied).toBe(opsFromA.length);
    expect(rA1.applied).toBe(opsFromB.length);

    // 两边再次交换全量 ops（模拟 gossip 多轮收敛，把对端学到的新 op 再回灌）
    const secondA = exportOpsWhere(dbA);
    const secondB = exportOpsWhere(dbB);
    coreA.mergeRemoteOps(secondB);
    coreB.mergeRemoteOps(secondA);

    // 两个独立库最终收敛到相同的 active 记忆集合与正文/来源
    expect(activeMemoryIds(coreA)).toEqual(activeMemoryIds(coreB));
    expect(activeMemoryIds(coreA).sort()).toEqual([m1Id, m2Id].sort());
    expect(localOpIds(dbA)).toEqual(localOpIds(dbB));
    expect(coreA.getItem(m1Id)!.body).toBe(coreB.getItem(m1Id)!.body);
    expect(coreA.getItem(m2Id)!.body).toBe(coreB.getItem(m2Id)!.body);
    expect(coreB.getItem(m1Id)!.provenance.episodeIds).toContain('ep_offline_reinforce_a');
    expect(coreA.getItem(m2Id)!.provenance.episodeIds).toContain('ep_offline_b_m2');

    // mergeRemoteOps 同步重建 FTS，跨节点记忆可被检索到
    const qB = await coreB.query({ text: '耶加雪菲' });
    expect(qB.some((x) => x.memoryId === m1Id)).toBe(true);
    const qA = await coreA.query({ text: '示波器' });
    expect(qA.some((x) => x.memoryId === m2Id)).toBe(true);

    // 幂等验证：同一批 ops 再重复投递两次，不产生重复记忆、不重复写日志、不重复执行 reinforce 副作用
    const snapshotA = {
      count: countOps(dbA),
      active: activeMemoryIds(coreA),
      m1: coreA.getItem(m1Id)! as MemoryItem,
      m2: coreA.getItem(m2Id)! as MemoryItem,
    };
    const snapshotB = {
      count: countOps(dbB),
      active: activeMemoryIds(coreB),
      m1: coreB.getItem(m1Id)! as MemoryItem,
      m2: coreB.getItem(m2Id)! as MemoryItem,
    };

    for (let round = 0; round < 2; round++) {
      for (const res of [coreA.mergeRemoteOps(opsFromB), coreA.mergeRemoteOps(opsFromA)]) {
        expect(res.applied).toBe(0);
      }
      for (const res of [coreB.mergeRemoteOps(opsFromA), coreB.mergeRemoteOps(opsFromB)]) {
        expect(res.applied).toBe(0);
      }
    }

    expect(countOps(dbA)).toBe(snapshotA.count);
    expect(countOps(dbB)).toBe(snapshotB.count);
    expect(activeMemoryIds(coreA)).toEqual(snapshotA.active);
    expect(activeMemoryIds(coreB)).toEqual(snapshotB.active);
    expect(coreA.getItem(m1Id)!.rev).toBe(snapshotA.m1.rev);
    expect(coreB.getItem(m1Id)!.rev).toBe(snapshotB.m1.rev);
    expect(coreA.getItem(m1Id)!.provenance.episodeIds).toEqual(snapshotA.m1.provenance.episodeIds);
    expect(coreB.getItem(m1Id)!.provenance.episodeIds).toEqual(snapshotB.m1.provenance.episodeIds);
    expect(coreA.getItem(m2Id)!.body).toBe(snapshotA.m2.body);
    expect(coreB.getItem(m2Id)!.body).toBe(snapshotB.m2.body);
  }, 60_000);

  it('步骤 B：并发修改同一记忆不静默覆盖——双方标 contested、相同 conflictGroupId 且保留两个 op 分支', async () => {
    const { core: coreA, db: dbA } = makeMemoryNode('conf-a', 'node_A');
    const { core: coreB, db: dbB } = makeMemoryNode('conf-b', 'node_B');

    // 先同步基础版本到两端，使两端 memory_ops 都含 add op（同一 add opId）
    const base = await coreA.propose({
      body: '共同基础正文：项目周会定在周二上午十点',
      kind: 'fact',
      sourceKind: 'user_stated',
      subjectType: 'user',
      subjectId: 'user_conflict_base',
    });
    const mId = base.memoryId!;
    coreB.mergeRemoteOps(exportOpsForMemory(dbA, mId));
    expect(coreB.getItem(mId)!.body).toBe(coreA.getItem(mId)!.body);

    // 断网分区：A 与 B 各自基于同一个 add op（互不因果依赖）编辑同一条记忆正文
    const bodyA = '节点A离线修改：项目周会改到周三上午九点半';
    const bodyB = '节点B离线修改：项目周会改到周四下午三点整';
    const editedA = await coreA.feedback({ memoryId: mId, action: 'edit', newBody: bodyA });
    const editedB = await coreB.feedback({ memoryId: mId, action: 'edit', newBody: bodyB });
    expect(editedA.body).toBe(bodyA);
    expect(editedB.body).toBe(bodyB);

    const opsA = exportOpsForMemory(dbA, mId);
    const opsB = exportOpsForMemory(dbB, mId);
    const editOpA = opsA.find((o) => o.opType === 'edit')!;
    const editOpB = opsB.find((o) => o.opType === 'edit')!;
    expect(editOpA).toBeTruthy();
    expect(editOpB).toBeTruthy();
    expect(editOpA.opId).not.toBe(editOpB.opId);
    // 两条 edit 的 causalDeps 都只指向同一个 add op，互不知晓对方
    expect(editOpA.causalDeps).not.toContain(editOpB.opId);
    expect(editOpB.causalDeps).not.toContain(editOpA.opId);

    // 重连合并：双方互相投递对方 ops
    const resOnB = coreB.mergeRemoteOps(opsA);
    const resOnA = coreA.mergeRemoteOps(opsB);
    expect(resOnA.conflicts).toContain(mId);
    expect(resOnB.conflicts).toContain(mId);

    const mergedOnA = coreA.getItem(mId)!;
    const mergedOnB = coreB.getItem(mId)!;
    expect(mergedOnA.maturity).toBe('contested');
    expect(mergedOnB.maturity).toBe('contested');
    expect(mergedOnA.conflictGroupId).toBeTruthy();
    expect(mergedOnA.conflictGroupId).toBe(mergedOnB.conflictGroupId);
    expect(mergedOnA.body).toBe(mergedOnB.body);
    expect([bodyA, bodyB]).toContain(mergedOnA.body);

    // 双方分支 op 均完整保留在两端 append-only memory_ops 日志中（无静默覆盖丢数据）
    for (const db of [dbA, dbB]) {
      const ids = localOpIds(db);
      expect(ids).toContain(editOpA.opId);
      expect(ids).toContain(editOpB.opId);
    }

    // 反序重放同一批并发 op：幂等且 contested / conflictGroupId 不被覆盖冲掉
    const opCountA = countOps(dbA);
    const opCountB = countOps(dbB);
    const repA = coreA.mergeRemoteOps([editOpB, editOpA, ...opsB].reverse());
    const repB = coreB.mergeRemoteOps([editOpA, editOpB, ...opsA].reverse());
    expect(repA.applied).toBe(0);
    expect(repB.applied).toBe(0);
    expect(countOps(dbA)).toBe(opCountA);
    expect(countOps(dbB)).toBe(opCountB);
    expect(coreA.getItem(mId)!.maturity).toBe('contested');
    expect(coreB.getItem(mId)!.maturity).toBe('contested');
    expect(coreA.getItem(mId)!.conflictGroupId).toBe(mergedOnA.conflictGroupId);
    expect(coreB.getItem(mId)!.conflictGroupId).toBe(mergedOnA.conflictGroupId);
  }, 60_000);

  it('步骤 C：tombstone 防复活——一端 tombstone 与另一端离线 reinforce/update 合并后墓碑优先且迟到旧 op 不复活', async () => {
    const { core: coreA, db: dbA } = makeMemoryNode('tomb-a', 'node_A');
    const { core: coreB, db: dbB } = makeMemoryNode('tomb-b', 'node_B');

    // 先把记忆同步到两端
    const base = await coreA.propose({
      body: '临时偏好：最近迷上了冷萃茶饮料',
      kind: 'preference',
      sourceKind: 'user_stated',
      subjectType: 'user',
      subjectId: 'user_tomb_subject',
      episodeId: 'ep_tomb_base',
    });
    expect(base.status).toBe('committed');
    const mId = base.memoryId!;
    coreB.mergeRemoteOps(exportOpsForMemory(dbA, mId));
    expect(coreB.getItem(mId)!.status).toBe('active');

    // 断网分区：B 基于旧版本做 reinforce（同文近似重复）与 update（edit）
    const bReinforce = await coreB.propose({
      body: '临时偏好：最近迷上了冷萃茶饮料',
      kind: 'preference',
      sourceKind: 'user_stated',
      subjectType: 'user',
      subjectId: 'user_tomb_subject',
      episodeId: 'ep_b_offline_reinforce',
    });
    expect(bReinforce.action).toBe('reinforce');
    expect(bReinforce.memoryId).toBe(mId);
    const bEdited = await coreB.feedback({
      memoryId: mId,
      action: 'edit',
      newBody: '临时偏好：最近迷上了冷萃茶饮料——B端离线补充备注',
    });
    expect(bEdited.status).toBe('active');
    const opsBOffline = exportOpsForMemory(dbB, mId);
    expect(opsBOffline.some((o) => o.opType === 'reinforce')).toBe(true);
    expect(opsBOffline.some((o) => o.opType === 'edit')).toBe(true);

    // 同时 A 在分区里把记忆标记 tombstoned（写入 memory_tombstones 与 tombstone op）
    const tombed = await coreA.feedback({ memoryId: mId, action: 'tombstone' });
    expect(tombed.status).toBe('tombstoned');
    const opsATomb = exportOpsForMemory(dbA, mId);
    expect(opsATomb.some((o) => o.opType === 'tombstone')).toBe(true);

    // 重连双向合并：两边都必须保持 tombstoned，不被 B 的并发 edit/reinforce 复活
    coreB.mergeRemoteOps(opsATomb);
    expect(coreB.getItem(mId)!.status).toBe('tombstoned');

    coreA.mergeRemoteOps(opsBOffline);
    expect(coreA.getItem(mId)!.status).toBe('tombstoned');
    expect(coreB.getItem(mId)!.status).toBe('tombstoned');

    // 墓碑表两端均已落盘，且 query 检索不会返回 tombstoned 条目
    for (const db of [dbA, dbB]) {
      const tRow = db.raw.prepare('SELECT * FROM memory_tombstones WHERE memory_id=?').get(mId);
      expect(tRow).toBeTruthy();
    }
    const qA = await coreA.query({ text: '冷萃茶' });
    expect(qA.some((x) => x.memoryId === mId)).toBe(false);
    const qB = await coreB.query({ text: '冷萃茶' });
    expect(qB.some((x) => x.memoryId === mId)).toBe(false);

    // 迟到的 B 端旧 update / reinforce 再次投递给 A（含全新重放批次组合）仍不复活
    const lateReplay = coreA.mergeRemoteOps([...opsBOffline, ...opsBOffline].reverse());
    expect(lateReplay.applied).toBe(0);
    expect(coreA.getItem(mId)!.status).toBe('tombstoned');
    expect(coreB.getItem(mId)!.status).toBe('tombstoned');
  }, 60_000);

  it('两个 NodeRuntime 实例：HTTP /v1/memory/propose 互通 + Outbox 投递 /v1/events:ingest ACK 与重复去重', async () => {
    const rootDir = makeTmpDir('runtime-pair');
    const dirA = path.join(rootDir, 'node-A');
    const dirB = path.join(rootDir, 'node-B');
    const rtA = new NodeRuntime({ dataDir: dirA, nodeId: 'node_A_rt', startHttp: false });
    const rtB = new NodeRuntime({ dataDir: dirB, nodeId: 'node_B_rt', startHttp: false });
    cleanups.push(async () => {
      await rtB.stop();
      await rtA.stop();
    });

    await rtA.start();
    await rtB.start();
    const infoA = await rtA.startHttpServer(0);
    const infoB = await rtB.startHttpServer(0);
    expect(infoA.url).toBeTruthy();
    expect(infoB.url).toBeTruthy();
    expect(infoA.port).not.toBe(infoB.port);

    // 1) HTTP 向 A 写入一条记忆：A 本地可见，B 本地不自动出现
    const httpBody = '通过HTTP跨节点接口写入的记忆：喜欢紫罗兰色机械键盘的段落感';
    const proposeRes = await fetch(`${infoA.url}/v1/memory/propose`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        body: httpBody,
        kind: 'preference',
        sourceKind: 'user_stated',
        subject: { type: 'user', id: 'user_rt_a' },
      }),
    });
    expect(proposeRes.status).toBe(200);
    const proposeJson = (await proposeRes.json()) as { status: string; memoryId: string };
    expect(proposeJson.status).toBe('committed');
    expect(proposeJson.memoryId).toBeTruthy();
    expect(rtA.memory.getItem(proposeJson.memoryId)?.body).toBe(httpBody);
    expect(rtB.memory.getItem(proposeJson.memoryId)).toBeNull();

    // 2) EventBus：B 发布带 targetUrl 的 CloudEvent 到 Outbox，经 flushOutbox 投递到 A 的 /v1/events:ingest
    let ingestHandlerCalls = 0;
    const receivedIds: string[] = [];
    rtA.events.subscribe(
      'ai.pig.test.offline-sync',
      (ev) => {
        ingestHandlerCalls += 1;
        receivedIds.push(ev.id);
      },
      { consumerId: 'consumer-A-offline-sync' },
    );

    const published = rtB.events.publish(
      {
        type: 'ai.pig.test.offline-sync',
        subject: 'two-node-http-sync',
        data: { message: '跨节点事件负载hello', memoryId: proposeJson.memoryId },
      },
      { targetUrl: infoA.url },
    );
    expect(published.id).toBeTruthy();
    expect(rtB.events.getOutboxRow(published.id)?.status).toBe('pending');
    expect(rtB.events.getOutboxRow(published.id)?.target_url).toBe(infoA.url);

    // 注意：当前 NodeRuntime 的 /v1/events:ingest 返回信封是 { ok: true, result: { deliveredEventIds } }，
    // 而 EventBus.flushOutbox 默认 fetch 解析顶层 body.deliveredEventIds（见最终报告的接口包装不一致说明）。
    // 这里通过 flushOutbox 公开支持的自定义 fetchFn 参数透传真实 HTTP 并适配 ACK 信封形状：
    const ackAdaptingFetch: typeof fetch = async (input, init) => {
      const realRes = await fetch(input, init);
      const json = (await realRes.json()) as any;
      const deliveredEventIds = json?.deliveredEventIds ?? json?.result?.deliveredEventIds ?? [];
      return new Response(JSON.stringify({ deliveredEventIds }), {
        status: realRes.status,
        headers: { 'content-type': 'application/json' },
      });
    };
    const flushRes = await rtB.events.flushOutbox(ackAdaptingFetch);
    expect(flushRes.attempted).toBe(1);
    expect(flushRes.delivered).toBe(1);
    expect(flushRes.failed).toBe(0);
    expect(rtB.events.getOutboxRow(published.id)?.status).toBe('delivered');
    const pendingTargeted = rtB.db.raw
      .prepare("SELECT COUNT(*) AS c FROM event_outbox WHERE status = 'pending' AND target_url IS NOT NULL")
      .get() as { c: number };
    expect(Number(pendingTargeted.c)).toBe(0);

    // 等 A 的异步本地派发微任务执行完
    await new Promise((r) => setTimeout(r, 150));
    expect(ingestHandlerCalls).toBe(1);
    expect(receivedIds).toEqual([published.id]);

    // 3) 原生 HTTP 直连 /v1/events:ingest 重复投递两次：两次都成功 ACK，Inbox 去重保证业务只处理一次
    for (let i = 0; i < 2; i++) {
      const rawRes = await fetch(`${infoA.url}/v1/events:ingest`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ events: [published] }),
      });
      expect(rawRes.status).toBe(200);
      const rawJson = (await rawRes.json()) as { ok: boolean; result: { deliveredEventIds: string[] } };
      expect(rawJson.ok).toBe(true);
      expect(rawJson.result.deliveredEventIds).toContain(published.id);
    }
    await new Promise((r) => setTimeout(r, 150));
    expect(ingestHandlerCalls).toBe(1);
    // event_inbox 主键为 (consumer_id, event_id)：默认远端 consumer 与订阅 consumer 各占 1 行，同一 consumer 下绝不重复
    const inboxDefault = rtA.db.raw
      .prepare("SELECT COUNT(*) AS c FROM event_inbox WHERE event_id = ? AND consumer_id = 'remote:node_A_rt'")
      .get(published.id) as { c: number };
    const inboxSub = rtA.db.raw
      .prepare("SELECT COUNT(*) AS c FROM event_inbox WHERE event_id = ? AND consumer_id = 'consumer-A-offline-sync'")
      .get(published.id) as { c: number };
    expect(Number(inboxDefault.c)).toBe(1);
    expect(Number(inboxSub.c)).toBe(1);

    // 显式干净关闭所有句柄与子进程
    await rtB.stop();
    await rtA.stop();
  }, 60_000);

  it('Data Core 对象跨 Node 内容寻址去重、缺 blob 如实报 object_blob_offline 与文件拷贝后哈希校验读取', async () => {
    const dirA = makeTmpDir('data-a');
    const dirB = makeTmpDir('data-b');
    const dataA = new DataCore({ dir: dirA, nodeId: 'node_A' });
    const dataB = new DataCore({ dir: dirB, nodeId: 'node_B' });
    cleanups.push(() => {
      try {
        dataB.close();
      } catch {
        // ignore
      }
      try {
        dataA.close();
      } catch {
        // ignore
      }
    });

    const ns = 'shared-research';
    const content = Buffer.from('跨节点共享的物理实验原始数据：Bell-CHSH S = 2.71 ± 0.04 🐷', 'utf8');
    const expectedShaHex = crypto.createHash('sha256').update(content).digest('hex');

    // 两边各自写入完全相同字节 -> 同一个 versionId（SHA-256 内容哈希），不同 objectId
    const metaA = dataA.createObject(
      { namespace: ns, logicalPath: '/exp/bell-data.txt', kind: 'document', data: content, mimeType: 'text/plain' },
      'user:local',
    );
    const metaB = dataB.createObject(
      { namespace: ns, logicalPath: '/exp/bell-data.txt', kind: 'document', data: content, mimeType: 'text/plain' },
      'user:local',
    );
    expect(metaA.headVersionId).toBe(`sha256:${expectedShaHex}`);
    expect(metaB.headVersionId).toBe(metaA.headVersionId);
    expect(metaA.objectId).not.toBe(metaB.objectId);

    // 同节点重复内容再次落盘也内容寻址去重（blobs 目录仅 1 个物理 blob 文件）
    dataA.createObject(
      { namespace: ns, logicalPath: '/exp/copy-of-bell.txt', kind: 'document', data: content, mimeType: 'text/plain' },
      'user:local',
    );
    const listPhysicalBlobs = (core: DataCore): string[] => {
      const out: string[] = [];
      for (const sub of fs.readdirSync(core.blobsDir)) {
        for (const f of fs.readdirSync(path.join(core.blobsDir, sub))) {
          if (!f.endsWith('.tmp')) out.push(path.join(core.blobsDir, sub, f));
        }
      }
      return out;
    };
    expect(listPhysicalBlobs(dataA)).toHaveLength(1);
    expect(listPhysicalBlobs(dataB)).toHaveLength(1);

    // A 的本地 blob 读取正常且 SHA-256 一致
    expect(dataA.getBlobByVersion(metaA.headVersionId).equals(content)).toBe(true);

    // 再准备一个“仅 A 本地持有 blob 正文、B 从未写过”的对象，验证 B 拿到版本元数据但缺 blob 正文的真实离线场景
    const onlyOnAContent = Buffer.from('仅A持有的超大遥感附件正文-chunk-8848-紫罗兰', 'utf8');
    const metaOnlyA = dataA.createObject(
      { namespace: ns, logicalPath: '/exp/only-on-a.bin', kind: 'dataset', data: onlyOnAContent, mimeType: 'application/octet-stream' },
      'user:local',
    );
    const onlyAVersionId = metaOnlyA.headVersionId;
    const onlyAHex = onlyAVersionId.slice('sha256:'.length);
    const versionOnlyA = dataA.getVersion(ns, metaOnlyA.objectId, onlyAVersionId)!;
    const metaOnlyAFull = dataA.getMeta(ns, metaOnlyA.objectId)!;
    dataB.submitProposal({
      namespace: ns,
      changes: [
        {
          type: 'upsert',
          objectId: metaOnlyA.objectId,
          logicalPath: metaOnlyA.logicalPath,
          headVersionId: onlyAVersionId,
          meta: metaOnlyAFull as any,
          version: versionOnlyA as any,
        },
      ],
    });
    dataB.setPlacement({ namespace: ns, versionId: onlyAVersionId, nodeId: 'node_A', role: 'replica', state: 'complete' });
    expect(dataB.getMeta(ns, metaOnlyA.objectId)?.headVersionId).toBe(onlyAVersionId);
    expect(fs.existsSync(path.join(dataB.blobsDir, onlyAHex.slice(0, 2), onlyAHex))).toBe(false);

    // B 本地只有元数据无 blob 正文：getBlobByVersion / readObject 如实抛 PIG_CAPABILITY_UNAVAILABLE(object_blob_offline)
    let blobErr: unknown;
    try {
      dataB.getBlobByVersion(onlyAVersionId);
    } catch (err) {
      blobErr = err;
    }
    expectPigOfflineBlob(blobErr, onlyAVersionId);
    expect((blobErr as any).details.holderNodeIds).toContain('node_A');

    let readErr: unknown;
    try {
      dataB.readObject(makePinnedRef(ns, metaOnlyA.objectId, onlyAVersionId));
    } catch (err) {
      readErr = err;
    }
    expectPigOfflineBlob(readErr, onlyAVersionId);

    let readByIdErr: unknown;
    try {
      dataB.readObject(metaOnlyA.objectId, { namespace: ns });
    } catch (err) {
      readByIdErr = err;
    }
    expectPigOfflineBlob(readByIdErr, onlyAVersionId);

    // B 通过文件拷贝拿到 blob 文件（按内容寻址路径拷入本地 CAS blobs 目录）后读取成功且 SHA-256 完全一致
    const srcBlobPath = path.join(dataA.blobsDir, onlyAHex.slice(0, 2), onlyAHex);
    const stagingCopy = path.join(dirB, 'transported-blob.bin');
    const dstBlobPath = path.join(dataB.blobsDir, onlyAHex.slice(0, 2), onlyAHex);
    fs.mkdirSync(path.dirname(dstBlobPath), { recursive: true });
    fs.copyFileSync(srcBlobPath, stagingCopy);
    fs.copyFileSync(stagingCopy, dstBlobPath);

    const fetchedBytes = dataB.getBlobByVersion(onlyAVersionId);
    expect(fetchedBytes.equals(onlyOnAContent)).toBe(true);
    expect(crypto.createHash('sha256').update(fetchedBytes).digest('hex')).toBe(onlyAHex);
    expect(fetchedBytes.toString('utf8')).toBe(onlyOnAContent.toString('utf8'));

    const readBack = dataB.readObject(makePinnedRef(ns, metaOnlyA.objectId, onlyAVersionId));
    expect(readBack.data?.equals(onlyOnAContent)).toBe(true);
    expect(readBack.data?.toString('utf8')).toBe(onlyOnAContent.toString('utf8'));
  }, 60_000);
});
