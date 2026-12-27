import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PigException } from '@pig/contract';
import { SqliteDb } from '@pig/storage';
import { PolicyEngine } from '@pig/policy';
import { MemoryCore } from '@pig/memory-core';
import type { MemoryItem } from '@pig/memory-core';
import { ContextManager } from '@pig/context';
import type { CandidateItem } from '@pig/context';
import { DataCore, makeFloatingRef, makePinnedRef, parseObjectRef } from '@pig/data-core';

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
    const d = tmpDirs.pop()!;
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // Windows file locks can lag briefly
    }
  }
});

function makeTmpDir(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pig-x-${label}-`));
  tmpDirs.push(dir);
  return dir;
}

function trackDb(filePath: string): SqliteDb {
  const db = new SqliteDb(filePath);
  cleanups.push(() => db.close());
  return db;
}

async function captureError(run: () => unknown | Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (err) {
    return err;
  }
  throw new Error('Expected operation to throw, but it succeeded');
}

function coreCandidateFromMemory(item: MemoryItem): CandidateItem {
  return {
    slot: 'memory_core',
    ref: item.memoryId,
    fullText: item.body,
    kind: item.kind,
    maturity: item.maturity,
    sourceKind: item.sourceKind,
    confidence: item.confidence,
    validFrom: item.validFrom,
    validTo: item.validTo ?? undefined,
    rev: item.rev,
    sensitivity: item.sensitivity,
    dataFlow: item.attrs?.dataFlow as CandidateItem['dataFlow'],
    priorityScore: item.maturity === 'confirmed' ? 20 : 5,
  };
}

function recallCandidateFromMemory(item: MemoryItem & { score?: number; scoreBreakdown?: unknown }): CandidateItem {
  return {
    slot: 'memory_recall',
    ref: item.memoryId,
    fullText: item.body,
    kind: item.kind,
    maturity: item.maturity,
    sourceKind: item.sourceKind,
    confidence: item.confidence,
    validFrom: item.validFrom,
    validTo: item.validTo ?? undefined,
    rev: item.rev,
    sensitivity: item.sensitivity,
    dataFlow: item.attrs?.dataFlow as CandidateItem['dataFlow'],
    priorityScore: item.score ?? 1,
    scoreBreakdown: item.scoreBreakdown,
  };
}

function assertBudgetInvariants(snapshot: Awaited<ReturnType<ContextManager['assembleSnapshot']>>): void {
  let sumUsed = 0;
  for (const [slotName, stat] of Object.entries(snapshot.budgetPlan.slots)) {
    expect(stat.used, `slot ${slotName} used <= budget`).toBeLessThanOrEqual(stat.budget);
    expect(stat.budget).toBeGreaterThanOrEqual(0);
    sumUsed += stat.used;
  }
  expect(snapshot.budgetPlan.totalBudget).toBeGreaterThan(0);
  expect(sumUsed).toBeLessThanOrEqual(snapshot.budgetPlan.totalBudget);
}

describe('跨 Core 集成：Memory + Context + Policy（真实 SQLite 与默认 PolicyEngine）', () => {
  it('MemoryCore.propose 五护栏 + Context 7 槽组装：confirmed/provisional 隔离、0.75 折扣、标签与 DataFlow Gate', async () => {
    const dir = makeTmpDir('memctx');
    const memDb = trackDb(path.join(dir, 'memory.db'));
    const runtimeDb = trackDb(path.join(dir, 'runtime.db'));

    const policy = new PolicyEngine({ db: runtimeDb });
    cleanups.push(() => policy.close());
    const memory = new MemoryCore({ db: memDb, nodeId: 'node_mem_ctx' });

    // 1) user_stated preference -> confirmed, confidence=1
    const pref = await memory.propose({
      body: '用户喜欢量子光学',
      kind: 'preference',
      sourceKind: 'user_stated',
      subjectType: 'user',
      subjectId: 'u-main',
      attrs: { dataFlow: { kind: 'approved_cloud_providers', providers: ['cloud-provider-x'] } },
    });
    expect(pref.status).toBe('committed');
    expect(pref.item!.maturity).toBe('confirmed');
    expect(pref.item!.confidence).toBe(1);

    // 2) inferred preference -> provisional, never auto-confirmed
    const provPref = await memory.propose({
      body: '用户或许也喜欢量子光学中的纠缠光源实验',
      kind: 'preference',
      sourceKind: 'inferred',
      confidence: 0.7,
      subjectType: 'user',
      subjectId: 'u-main',
      attrs: { dataFlow: { kind: 'approved_cloud_providers', providers: ['cloud-provider-x'] } },
    });
    expect(provPref.status).toBe('committed');
    expect(provPref.item!.maturity).toBe('provisional');

    // 3) sensitive blacklist inferences -> hard skip, no raw text in memory_items / memory_ops / memory_diffs
    const passwordSecret = 'Qwerty!SuperSecretPwd_778899';
    const healthSecret = '罕见综合征秘密诊断XYZ';
    const blkPwd = await memory.propose({
      body: `推测用户的登录密码是 ${passwordSecret}`,
      kind: 'fact',
      sourceKind: 'inferred',
      subjectType: 'user',
      subjectId: 'u-main',
    });
    const blkHealth = await memory.propose({
      body: `推测用户患有${healthSecret}`,
      kind: 'fact',
      sourceKind: 'inferred',
      subjectType: 'user',
      subjectId: 'u-main',
    });
    expect(blkPwd.status).toBe('skipped');
    expect(blkPwd.reason_code).toBe('provisional_blacklist_blocked');
    expect(blkHealth.status).toBe('skipped');
    expect(blkHealth.reason_code).toBe('provisional_blacklist_blocked');

    const allBodies = JSON.stringify(memDb.raw.prepare('SELECT body FROM memory_items').all());
    const allOps = JSON.stringify(memDb.raw.prepare('SELECT payload_json FROM memory_ops').all());
    const allDiffs = JSON.stringify(memDb.raw.prepare('SELECT diff_json FROM memory_diffs').all());
    for (const forbiddenRaw of [passwordSecret, healthSecret]) {
      expect(allBodies).not.toContain(forbiddenRaw);
      expect(allOps).not.toContain(forbiddenRaw);
      expect(allDiffs).not.toContain(forbiddenRaw);
    }

    // 4) ordinary fact (confirmed, contains 量子光学 so recall query matches both confirmed & provisional)
    const fact = await memory.propose({
      body: '课题组量子光学实验室配有钛宝石飞秒激光器',
      kind: 'fact',
      sourceKind: 'user_stated',
      subjectType: 'project',
      subjectId: 'lab-optics',
    });
    expect(fact.status).toBe('committed');
    expect(fact.item!.maturity).toBe('confirmed');

    // Extra confirmed facts exercising DataFlow owned_nodes_only and sensitivity redaction on cloud.
    const ownedFact = await memory.propose({
      body: '实验室内部未公开暗号：蓝莓七号机密样本',
      kind: 'fact',
      sourceKind: 'user_stated',
      sensitivity: 'normal',
      attrs: { dataFlow: 'owned_nodes_only' },
      subjectType: 'project',
      subjectId: 'lab-optics',
    });
    const sensitiveFact = await memory.propose({
      body: '课题组对外联络邮箱为 photon-lab@example.edu.cn',
      kind: 'fact',
      sourceKind: 'user_stated',
      sensitivity: 'sensitive',
      subjectType: 'project',
      subjectId: 'lab-optics',
      attrs: { dataFlow: { kind: 'approved_cloud_providers', providers: ['cloud-provider-x'] } },
    });
    expect(ownedFact.status).toBe('committed');
    expect(sensitiveFact.status).toBe('committed');

    // Direct MemoryCore slot & scoring invariants.
    const coreSlotDirect = memory.queryCoreSlot({ subjectId: undefined });
    expect(coreSlotDirect.length).toBeGreaterThanOrEqual(4);
    for (const it of coreSlotDirect) {
      expect(it.maturity).toBe('confirmed');
      expect(['profile', 'preference', 'fact']).toContain(it.kind);
    }
    expect(coreSlotDirect.some((it) => it.memoryId === provPref.memoryId)).toBe(false);

    const recallHits = await memory.query({ text: '量子光学', limit: 20 });
    const provHit = recallHits.find((h) => h.memoryId === provPref.memoryId);
    const confHit = recallHits.find((h) => h.memoryId === pref.memoryId);
    expect(provHit).toBeTruthy();
    expect(confHit).toBeTruthy();
    expect(provHit!.scoreBreakdown.maturityDiscount).toBe(0.75);
    expect(confHit!.scoreBreakdown.maturityDiscount).toBe(1);
    expect(provHit!.score).toBeCloseTo(
      provHit!.scoreBreakdown.rrf * 0.75 * provHit!.scoreBreakdown.decay,
      10,
    );
    expect(provHit!.labelText).toContain('[未确认假设]');
    expect(provHit!.unconfirmedLabel).toContain('（来源：inferred，置信度：0.7，');

    // Real ContextManager with Memory sources + external knowledge source + real PolicyEngine risk gate.
    const ownedOnlyBody = ownedFact.item!.body;
    const externalOwnedBody = '外部协作白板私有原文：严禁外发内容998877';
    const context = new ContextManager({
      nodeId: 'node_mem_ctx',
      memoryCoreSource: () => memory.queryCoreSlot().map(coreCandidateFromMemory),
      memoryRecallSource: async ({ query, limit }) => {
        const rows = await memory.query({ text: query, limit });
        return rows.map(recallCandidateFromMemory);
      },
      knowledgeSource: async () => [
        {
          slot: 'knowledge',
          ref: 'knowledge:external-whiteboard-1',
          fullText: externalOwnedBody,
          summaryText: undefined,
          dataFlow: 'owned_nodes_only',
          sourceKind: 'external_doc',
          rev: 1,
        },
      ],
      policyGate: async (item, _caller, target) => {
        // Delegate external_web high-sensitivity risk veto to real PolicyEngine risk model.
        const risk = policy.assessRisk({
          riskClass: 'read_only',
          action: 'context.inject',
          targetDeployment: target?.deployment ?? 'local',
          sensitivityLevel: item.sensitivity === 'restricted' ? 3 : item.sensitivity === 'sensitive' ? 2 : 0,
        });
        return risk.decision === 'forbid' ? 'deny' : undefined;
      },
    });
    cleanups.push(() => context.close());

    // Target A: owned local deployment.
    const localSnap = await context.assembleSnapshot({
      sessionId: 'sess-local-only',
      taskSummary: '量子光学 纠缠光源 实验',
      targetModel: {
        modelId: 'local-model',
        providerId: 'owned-local-provider',
        deployment: 'local',
        origin: 'http://127.0.0.1:11434',
        contextWindowTokens: 16384,
      },
      budgetProfile: 'study',
    });
    assertBudgetInvariants(localSnap);

    const localCoreRefs = localSnap.items.filter((i) => i.slot === 'memory_core').map((i) => i.ref);
    const localRecallRefs = localSnap.items.filter((i) => i.slot === 'memory_recall').map((i) => i.ref);
    expect(localCoreRefs).toContain(pref.memoryId!);
    expect(localCoreRefs).toContain(fact.memoryId!);
    expect(localCoreRefs).toContain(ownedFact.memoryId!);
    expect(localCoreRefs).not.toContain(provPref.memoryId!);
    expect(localRecallRefs).toContain(provPref.memoryId!);

    expect(localSnap.contentBundleText).toContain(pref.item!.body);
    expect(localSnap.contentBundleText).toContain(ownedOnlyBody);
    expect(localSnap.contentBundleText).toContain(externalOwnedBody);
    const provIdxLocal = localSnap.items.findIndex((i) => i.slot === 'memory_recall' && i.ref === provPref.memoryId);
    expect(provIdxLocal).toBeGreaterThanOrEqual(0);
    const provRenderedLocal = localSnap.renderedTexts[provIdxLocal];
    expect(provRenderedLocal).toContain('[未确认假设]');
    expect(provRenderedLocal).toContain(provPref.item!.body);
    expect(provRenderedLocal).toContain('来源：inferred，置信度：0.7');
    expect(provRenderedLocal).not.toContain('[未确认假设] [未确认假设]');
    expect(localSnap.items[provIdxLocal].maturity).toBe('provisional');
    expect(context.getSnapshot(localSnap.snapshotId)?.snapshotId).toBe(localSnap.snapshotId);
    expect(context.verifyItemContentHash(localSnap.snapshotId, provIdxLocal)).toBe(true);

    // Target B: external cloud deployment (not owned).
    const cloudSnap = await context.assembleSnapshot({
      sessionId: 'sess-cloud-only',
      taskSummary: '量子光学 纠缠光源 实验',
      targetModel: {
        modelId: 'cloud-model',
        providerId: 'cloud-provider-x',
        deployment: 'cloud',
        origin: 'https://llm.example.com',
        contextWindowTokens: 16384,
      },
      budgetProfile: 'study',
    });
    assertBudgetInvariants(cloudSnap);

    const cloudCoreRefs = cloudSnap.items.filter((i) => i.slot === 'memory_core').map((i) => i.ref);
    expect(cloudCoreRefs).toContain(pref.memoryId!);
    expect(cloudCoreRefs).not.toContain(provPref.memoryId!);
    expect(cloudSnap.items.some((i) => i.slot === 'memory_recall' && i.ref === provPref.memoryId!)).toBe(true);

    // owned_nodes_only memory + external context must NOT leak raw body to cloud.
    expect(cloudSnap.contentBundleText).not.toContain(ownedOnlyBody);
    expect(cloudSnap.contentBundleText).not.toContain('蓝莓七号机密样本');
    expect(cloudSnap.contentBundleText).not.toContain(externalOwnedBody);
    expect(cloudSnap.contentBundleText).not.toContain('严禁外发内容998877');
    // Placeholder omits raw content (policy-omitted notice only).
    expect(cloudSnap.contentBundleText).toContain('已按策略省略的非公开上下文条目');

    // sensitivity === 'sensitive' is redacted for cloud targets ([EMAIL] substituted, raw email gone).
    expect(cloudSnap.contentBundleText).not.toContain('photon-lab@example.edu.cn');
    expect(cloudSnap.contentBundleText).toContain('[EMAIL]');

    // Provisional recall still carries label to cloud when its own DataFlow permits cloud.
    const provIdxCloud = cloudSnap.items.findIndex((i) => i.slot === 'memory_recall' && i.ref === provPref.memoryId);
    expect(provIdxCloud).toBeGreaterThanOrEqual(0);
    expect(cloudSnap.renderedTexts[provIdxCloud]).toContain('[未确认假设]');
  });
});

describe('跨 Core 集成：DataCore + MemoryCore 溯源 Pin、跨 Namespace ACL 与检索防泄露', () => {
  it('课程讲义 Object Pin + Pinned ObjectRef 写入 Memory 溯源；跨 Namespace 读拒绝；权限收紧/删除后 search 不泄露', async () => {
    const dir = makeTmpDir('datamem');
    const dataCore = new DataCore({ dir: path.join(dir, 'data'), nodeId: 'node_data_int', defaultPrincipal: 'alice' });
    cleanups.push(() => dataCore.close());

    const memDb = trackDb(path.join(dir, 'memory.db'));
    const memory = new MemoryCore({ db: memDb, nodeId: 'node_data_int' });

    // Private course namespace readable by alice & bob at namespace level; object ACL initially tighter (alice only).
    dataCore.ensureNamespace('ns_course', {
      ownerPrincipalId: 'alice',
      allowedPrincipals: ['alice', 'bob'],
      publicRead: false,
    });
    const handoutText =
      '量子光学课程讲义（第三讲）：本章系统介绍光场压缩态、里德伯原子缀饰与贝尔不等式实验。量子纠缠光子对是核心实验资源。';
    const handout = dataCore.createObject(
      {
        namespace: 'ns_course',
        logicalPath: '/lectures/quantum-optics-03.md',
        kind: 'document',
        mimeType: 'text/markdown',
        data: handoutText,
        acl: { allowedPrincipals: ['alice'] },
        attrs: { title: '量子光学第三讲讲义' },
      },
      { principalId: 'alice' },
    );

    const pinRec = dataCore.pin(handout.headVersionId, { holderTaskId: 'task-memory-prov', ttlMs: 60_000 });
    expect(pinRec.versionId).toBe(handout.headVersionId);
    expect(dataCore.isPinned(handout.headVersionId)).toBe(true);

    const pinnedRef = makePinnedRef('ns_course', handout.objectId, handout.headVersionId);
    const parsed = parseObjectRef(pinnedRef);
    expect(parsed.pinned).toBe(true);
    expect(parsed.namespace).toBe('ns_course');
    expect(parsed.objectId).toBe(handout.objectId);
    expect(parsed.versionId).toBe(handout.headVersionId);

    // Memory proposal referencing Pinned ObjectRef in provenance.
    const memProp = await memory.propose({
      body: '量子光学讲义第三讲指出光场压缩态可通过里德伯原子缀饰方案实现',
      kind: 'fact',
      sourceKind: 'tool_derived',
      subjectType: 'project',
      subjectId: 'course-quantum-optics',
      provenance: {
        sourceObjectRefs: [pinnedRef],
        sessionObjectRef: pinnedRef,
        episodeId: 'episode-lecture-03',
      },
    });
    expect(memProp.status).toBe('committed');
    expect(memProp.item!.provenance.sourceObjectRefs).toContain(pinnedRef);

    const memHits = await memory.query({ text: '光场压缩态' });
    expect(memHits.some((h) => h.memoryId === memProp.memoryId)).toBe(true);

    // Read pinned ref under ACL: exact pinned version + original bytes.
    const pinnedRead = dataCore.readObject(pinnedRef, { caller: 'alice', verifyAcl: true });
    expect(pinnedRead.resolvedVersion).toBe(handout.headVersionId);
    expect(pinnedRead.data?.toString('utf8')).toBe(handoutText);

    // Even after a new head version, the Pinned ObjectRef resolves the pinned version (immutable provenance).
    const v2 = dataCore.newVersion(handout.objectId, {
      namespace: 'ns_course',
      data: `${handoutText}\n补充：新版讲义新增了连续变量量子隐形传态章节。`,
      parentVersionIds: [handout.headVersionId],
    });
    expect(v2.versionId).not.toBe(handout.headVersionId);
    const pinnedAfterV2 = dataCore.readObject(pinnedRef, { caller: 'alice', verifyAcl: true });
    expect(pinnedAfterV2.resolvedVersion).toBe(handout.headVersionId);
    expect(pinnedAfterV2.data?.toString('utf8')).toBe(handoutText);
    expect(dataCore.readObject(makeFloatingRef('ns_course', handout.objectId)).resolvedVersion).toBe(v2.versionId);

    // Provenance check with real DataCore readObject ACL + existence verification: nothing missing yet.
    const missingBefore = await memory.checkProvenanceSources(async (ref) => {
      try {
        dataCore.readObject(String(ref), { caller: 'alice', verifyAcl: true });
        return true;
      } catch {
        return false;
      }
    });
    expect(missingBefore.some((it) => it.memoryId === memProp.memoryId)).toBe(false);

    // Cross-Namespace ACL: private namespace owned by bob only; alice's reference never amplifies permission.
    dataCore.ensureNamespace('ns_private_bob', {
      ownerPrincipalId: 'bob',
      allowedPrincipals: ['bob'],
      publicRead: false,
    });
    const bobSecret = dataCore.createObject(
      {
        namespace: 'ns_private_bob',
        logicalPath: '/private/diary.md',
        kind: 'note',
        data: 'Bob 的私人日记：包含绝密行程与银行密码提示。',
        mimeType: 'text/plain',
      },
      { principalId: 'bob' },
    );
    const bobRef = makePinnedRef('ns_private_bob', bobSecret.objectId, bobSecret.headVersionId);
    expect(dataCore.checkAccess('alice', 'ns_private_bob', bobSecret.objectId, 'read')).toBe(false);
    expect(dataCore.checkAccess('bob', 'ns_private_bob', bobSecret.objectId, 'read')).toBe(true);

    const crossErr = await captureError(() =>
      dataCore.readObject(bobRef, { caller: 'alice', verifyAcl: true }),
    );
    expect(crossErr).toBeInstanceOf(PigException);
    expect((crossErr as PigException).code).toBe('PIG_FORBIDDEN');

    // Bob can read his own object; bob cannot read alice's ACL-tightened handout yet.
    expect(dataCore.readObject(bobRef, { caller: 'bob', verifyAcl: true }).data?.toString('utf8')).toContain('私人日记');
    const bobReadHandoutErr = await captureError(() => dataCore.readObject(pinnedRef, { caller: 'bob', verifyAcl: true }));
    expect((bobReadHandoutErr as PigException).code).toBe('PIG_FORBIDDEN');

    // Chinese bigram search + real-time ACL filtering.
    const aliceHitsBefore = dataCore.search({ namespace: 'ns_course', query: '光场压缩态', caller: 'alice' });
    expect(aliceHitsBefore.map((h) => h.objectId)).toContain(handout.objectId);
    // Bob currently excluded by object-level ACL (only alice), even though namespace allows bob.
    const bobHitsBefore = dataCore.search({ namespace: 'ns_course', query: '光场压缩态', caller: 'bob' });
    expect(bobHitsBefore.map((h) => h.objectId)).not.toContain(handout.objectId);

    // Tighten/change object ACL to bob only (subset of namespace allowedPrincipals) -> search updates immediately without reindex.
    dataCore.setObjectAcl(handout.objectId, { allowedPrincipals: ['bob'] }, { namespace: 'ns_course' });
    const aliceHitsAfterAcl = dataCore.search({ namespace: 'ns_course', query: '光场压缩态', caller: 'alice' });
    expect(aliceHitsAfterAcl.map((h) => h.objectId)).not.toContain(handout.objectId);
    const bobHitsAfterAcl = dataCore.search({ namespace: 'ns_course', query: '光场压缩态', caller: 'bob' });
    expect(bobHitsAfterAcl.map((h) => h.objectId)).toContain(handout.objectId);
    const aliceReadErr = await captureError(() =>
      dataCore.readObject(makeFloatingRef('ns_course', handout.objectId), { caller: 'alice', verifyAcl: true }),
    );
    expect((aliceReadErr as PigException).code).toBe('PIG_FORBIDDEN');

    // Delete object -> search no longer leaks to anyone, readObject rejects tombstone, memory provenance marked source_missing.
    dataCore.deleteObject(handout.objectId, { actor: 'bob' });
    expect(dataCore.search({ namespace: 'ns_course', query: '光场压缩态', caller: 'bob' })).toHaveLength(0);
    expect(dataCore.search({ namespace: 'ns_course', query: '光场压缩态', caller: 'alice' })).toHaveLength(0);

    const tombErr = await captureError(() => dataCore.readObject(pinnedRef, { caller: 'bob', verifyAcl: true }));
    expect((tombErr as PigException).code).toBe('PIG_NOT_FOUND');

    const missingAfterDelete = await memory.checkProvenanceSources(async (ref) => {
      try {
        dataCore.readObject(String(ref), { caller: 'bob', verifyAcl: true });
        return true;
      } catch {
        return false;
      }
    });
    expect(missingAfterDelete.some((it) => it.memoryId === memProp.memoryId)).toBe(true);
    const memoryAfter = await memory.query({ text: '光场压缩态', subjectId: 'course-quantum-optics' });
    const surviving = memoryAfter.find((m) => m.memoryId === memProp.memoryId);
    expect(surviving).toBeTruthy();
    expect(surviving!.status).toBe('active');
    expect(surviving!.provenance.source_missing).toBe(true);
  });
});
