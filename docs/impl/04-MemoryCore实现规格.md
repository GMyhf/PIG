# 04 — Memory Core（`@pig/memory-core`）实现规格

## 1. 边界与物理权威
- 名称统一 `Memory Core`（含内部逻辑子模块 `Skill` 推荐/草稿辅助，不做独立 Skill Core，不安装 Skill 包）。
- 权威数据 = `data/memory.db` 中 `memory_items` + `memory_edges`（1:1）+ append-only `memory_ops`（双时间 + HLC）。Markdown 只是只读导出；`memory_fts`、`memory_vectors` 是可重建派生索引。
- 所有 SQLite 写操作在 `SqliteDb.tx(fn)` 同步事务内完成（严禁事务内 `await`；LLM/Embedding 在事务外算完再进 tx 写）。

## 2. 表结构迁移（`memory.db`，迁移版本号 4000~4099）
- `memory_items`（列名与 SQL 精确一致）：`memory_id TEXT PRIMARY KEY, namespace TEXT NOT NULL, kind TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, body TEXT NOT NULL, summary TEXT, maturity TEXT NOT NULL, status TEXT NOT NULL, source_kind TEXT NOT NULL, confidence REAL NOT NULL, valid_from TEXT NOT NULL, valid_to TEXT, recorded_at TEXT NOT NULL, last_reinforced_at TEXT NOT NULL, supersedes_json TEXT NOT NULL DEFAULT '[]', conflict_group_id TEXT, sensitivity TEXT NOT NULL DEFAULT 'normal', scope_namespace TEXT NOT NULL, rev INTEGER NOT NULL DEFAULT 1, hlc TEXT NOT NULL, attrs_json TEXT NOT NULL DEFAULT '{}', provenance_json TEXT NOT NULL DEFAULT '{}', allowed_purposes_json TEXT NOT NULL DEFAULT '[]'`。
  索引：`idx_memory_subject(subject_type, subject_id, status)`、`idx_memory_ns_valid(scope_namespace, status, valid_to)`。
- `memory_edges`（1:1 主键即外键）：`memory_id TEXT PRIMARY KEY REFERENCES memory_items(memory_id), subject_entity_id TEXT NOT NULL, predicate TEXT NOT NULL, object_entity_id TEXT, object_literal TEXT, polarity TEXT NOT NULL DEFAULT 'positive', qualifiers_json TEXT, strength REAL` + CHECK `((object_entity_id IS NOT NULL AND object_literal IS NULL) OR (object_entity_id IS NULL AND object_literal IS NOT NULL))` + 索引 `idx_edges_subj(subject_entity_id, predicate)`、`idx_edges_obj(object_entity_id, predicate)`。主表与边表**同一事务**写入。
- `memory_fts`：`CREATE VIRTUAL TABLE memory_fts USING fts5(memory_id UNINDEXED, tokenized, tokenize = 'unicode61')`（写 `tokenizeForFts(body)`）。
- `memory_vectors`：`memory_id TEXT PRIMARY KEY REFERENCES memory_items(memory_id), model_id TEXT NOT NULL, dim INTEGER NOT NULL, vec BLOB NOT NULL, rev INTEGER NOT NULL DEFAULT 1`（存 Float32Array 底层字节 Buffer）。
- `memory_ops`：`seq INTEGER PRIMARY KEY AUTOINCREMENT, op_id TEXT NOT NULL UNIQUE, batch_id TEXT, memory_id TEXT NOT NULL, op_type TEXT NOT NULL, payload_json TEXT NOT NULL, causal_deps_json TEXT NOT NULL DEFAULT '[]', hlc TEXT NOT NULL, created_at TEXT NOT NULL` + `idx_memory_ops_batch(batch_id)`。
- `suppression_rules`：`rule_id TEXT PRIMARY KEY, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, pattern_key TEXT NOT NULL, source_episode_ref TEXT, expires_at INTEGER` + 索引 `(subject_id, pattern_key)`。
- `entities`：`entity_id TEXT PRIMARY KEY, entity_type TEXT NOT NULL, canonical_name TEXT NOT NULL, summary TEXT, merged_into TEXT, namespace TEXT NOT NULL, identity_json TEXT NOT NULL DEFAULT '{}'`。
- `kv_meta`：`key TEXT PRIMARY KEY, value TEXT`（存 `embeddingModelId` 等元信息）。

## 3. 枚举与字段映射
- `kind`：`profile | preference | fact | episode_summary | relationship | project_state | experience`。
- `SourceKind`：`user_stated`（恒 `confidence=1`）/ `tool_derived` / `observed` / `inferred`。
- `maturity`：`confirmed | provisional | contested`；`status`：`active | superseded | tombstoned`（正交！provisional 默认写入即 `status='active'` + `maturity='provisional'` 立即可召回）。
- `sensitivity`：`normal | sensitive | restricted`。
- `subject` 三维：`subject_type`（`user | peer | project | agent_role`）+ `subject_id`；命名空间 `namespace`（写库）与 `scope_namespace`（ACL 过滤域）。
- TS `MemoryItem` 用 camelCase（如 `memoryId, scopeNamespace, sourceKind, validFrom, validTo, recordedAt, lastReinforcedAt, conflictGroupId`），SQL 映射函数 `rowToItem` / `itemToRowParams` 在本包内部实现。

## 4. Provisional 五护栏（代码硬实现，全部有测试覆盖）
1. **准入白名单/黑名单**：
   - `inferred` 命中敏感黑名单（`kind`/`attrs`/分类标签 或文本正则命中：`health/diagnosis/mental/心理/诊断/健康/财务账户/bank/account/password/token/密钥/密码/credential/宗教/政治立场/permission_grant/权限授权/对外承诺/promise`）→ **硬拒**，返回 `{ status: 'skipped', reason_code: 'provisional_blacklist_blocked' }`（只记无原文审计事件或本地计数，不把敏感原文写进日志/`body`）。
   - `provisional` 不得写入 `sensitivity === 'restricted'` 或敏感域命名空间。
   - `inferred` **永不 supersede `confirmed` 或 `sourceKind === 'user_stated'`** 的条目（若同主题冲突，新推断标 `maturity='contested'` 并共用 `conflictGroupId`，不改 confirmed 状态）。
2. **槽位与标注隔离**：
   - `memory_core` 槽严格只查 `maturity === 'confirmed' && status === 'active' && kind IN ('profile','preference','fact')`（供 Context 调用接口 `queryCoreSlot`）。
   - `provisional` 只在召回检索中出现，权重乘 **`0.75`**（`maturityDiscount = 0.75`）；提供 `renderMemoryBlock(item)` 输出固定包裹 `[未确认假设] <body>（来源：<sourceKind>，置信度：<confidence>，时间：<recordedAt/validFrom>）`；confirmed 条目渲染用普通 `<body>`（可用 `[用户确认]` 标签）。
3. **半衰期与休眠**：
   - 半衰期（天）：`preference` provisional = **21**，`experience` = **90**，`preference` confirmed = **365**；`fact` / `episode_summary` / 其他 kind 不衰减（`halfLife = Infinity`）。
   - 公式：`ageDays = max(0, (nowMs - Date.parse(lastReinforcedAt)) / 86400000)`，`decay = 0.5 ** (ageDays / halfLifeDays)`；`finalScore = rrfScore * maturityDiscount * decay`。
   - **休眠阈值 `effectiveWeight = maturityDiscount * decay < 0.2`**（或不乘折扣的衰减权重 `<0.2`——统一采用 `decay * maturityDiscount < 0.2` 判断休眠，并在测试里对纯 `fact` 不衰减做区分；注意文档定义 `effectiveWeight = decay * maturityDiscount`）→ 退出默认召回（仍可显式 `includeDormant: true` 查出），不删除。
4. **自动晋升/确认**：
   - 自动晋升条件（在 reinforce 或显式 `evaluatePromotion` 时检查）：同主题近义/同 pattern 的有效支撑记录涉及 **≥3 个独立 Episode**（`provenance.episodeId` 或 `sourceEpisodeIds` 不同，且跨 **≥2 个自然日**，根据 `recordedAt`/`occurredAt` 日期 UTC 天不同数 ≥2）、无反例、非黑名单 → `provisional → confirmed`，证据 ID 合并写入 `provenance.supportingMemoryIds`（及 `episodeIds`），`provenance.promotedBy = 'auto_reinforcement'`，`rev+1` 并写 `promote` `memory_ops`。
   - `memory.feedback({ memoryId, action: 'confirm' })` → 立即晋升 `confirmed`，`promotedBy = 'user'`。
   - Agent 通过 `propose` 直接提交 `maturity='confirmed'` 且 `sourceKind='inferred'` 时强制降级为 `provisional`（不得自改 confirmed）。
5. **否定防再推断与回滚**：
   - `feedback({ memoryId, action: 'reject', suppressSimilar: true })`：原条目 `status='tombstoned'`、`rev+1`（写 `tombstone` op），并写 `suppression_rules`（`patternKey` = 规范化指纹：优先 `subject_entity_id + '|' + predicate + '|' + normalizedValueKey` 或文本归一化 key 哈希），`expires_at` 可传 TTL（`null`=永久）。
   - 之后 `propose` 的 `inferred`/`observed` 若命中有效 suppression_rule → 返回 `{ status: 'skipped', reason_code: 'suppressed_by_user' }` 不写条目；只有 `user_stated` 新证据可绕过（并在用户明确陈述时可提示或清除对应 suppression）。
   - `rollbackBatch(batchId, permissionToken?)`：读取该 `batch_id` 的所有 op 的逆操作**追加补偿 op**（新增回滚产生的 op 而非删改历史日志，恢复被 supersede 的原条目 `status='active'`、对被本批新增条目写 tombstone 补偿、撤销本批 update 恢复前值），实现一键回滚。

## 5. 冲突与优先级
- 优先级：`user_stated(4) > tool_derived(3) > observed(2) > inferred(1)`。
- 高优先级覆盖低优先级（同 subject + 同 slot/key 或同单值谓词 `LIVES_AT / LOCATED_AT`）：旧 `status='superseded'`、`valid_to=now`、写 `supersede` op，新 `supersedes` 数组记旧 `memory_id`。
- `inferred` 撞 `confirmed` → 新推断标 `contested` 共用 `conflictGroupId`，`confirmed` 保持不动。`contested` 在默认检索中剔除（或 `includeContested: true` 时单独标记返回供用户裁决，绝不作为确定事实注入）。
- 同优先级并发写同语义字段（HLC 不可因果判定）：标同一 `conflictGroupId` 与 `contested`；不同非冲突字段可合并。
- 单值谓词 SQL 查重：`SELECT * FROM memory_edges e JOIN memory_items m ON e.memory_id=m.memory_id WHERE e.subject_entity_id=? AND e.predicate=? AND m.status='active'` 再过滤有效时间。

## 6. 混合检索（BM25 + 向量 RRF）与 `memory_ops` 合并
- BM25：写入/更新同事务同步 `memory_fts`（先 `DELETE FROM memory_fts WHERE memory_id=?` 再 INSERT `tokenizeForFts(body)`）。查询 `buildFtsQuery(q)` 非空时执行 `SELECT memory_id, bm25(memory_fts) AS bm FROM memory_fts WHERE memory_fts MATCH ? ORDER BY bm LIMIT 50`，原始分 `raw = -bm`。
- 向量：注入 `embedder?: (texts: string[]) => Promise<Float32Array[]>`（跨 Core 由 Gateway 调 `ai.pig.embedding.embed` 的闭包注入，不直接 import 任何 embedding 实现类）。写入时在事务外算 embedding（失败可降级只走 BM25 并记录原因），事务内写 `memory_vectors`（`model_id` 取 `embeddingModelId` 参数，默认 `'default'`，切换 `modelId` 时旧向量不混搜）。查询时对 SQL 粗筛（`status='active'`、namespace/时间过滤）出的候选计算余弦 Top 50（Float32Array 解码 Buffer `new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength/4)`）。
- 融合：`rrfScore = 1.0/(60 + rankBm25) + 1.0/(60 + rankVec)`（某路无结果则该路跳过；两路都空时返回空或近义 anchor 结果）。乘以 `maturityDiscount`（provisional 0.75、confirmed 1.0）与 `decay`；过滤 `status !== 'active'`、未到 `validFrom` 或已过 `validTo`、剔除 `contested`、休眠 `<0.2` 默认剔除、实时 ACL/allowedPurposes 过滤（若传 `acl` 回调则调用）→ 按 `finalScore` 降序取 Top-K，返回 `MemoryItem & { score: number; scoreBreakdown?: { rrf, maturityDiscount, decay } }`（附 `unconfirmedLabel?: string` 若 provisional）。
- 去重/重述写前检测：同 subject 查 Top-5 active 近邻（关键词重叠或向量余弦 ≥0.9），若高度近似且语义一致 → `reinforce`（不新建条目，只更新 `last_reinforced_at`、合并 supporting evidence 到 `provenance`、`rev` 不变或 +1、写 `reinforce` op），写 `reinforces` 到本批 `MemoryDiff`。
- `memory_ops` 确定性合并 5 步（提供 `mergeRemoteOps(ops: MemoryOpRecord[])`）：按 `op_id` 去重 → 不同 memoryId 新增并集 → 同 memoryId 按 HLC 与因果顺序应用 → 并发改同一语义字段标 `conflictGroupId`/`contested` → tombstone 依因果优先防复活（永久墓碑元数据保留）→ 标脏重建派生索引。

## 7. 图查询与 Skill 子模块接口
- `graphQuery(q: GraphQuery)`：支持 `start{ entityIds?, entityType?, whereName?, anchorRef? }`、`pattern{ predicate?: string|string[], direction: 'out'|'in'|'both', maxHops? }`（默认 maxHops=1、上限 3）、`asOf?`、`filter{ polarity?, maturity?, namespace? }`、`limit?`。用 SQLite 逐跳查询/递归 CTE（限跳数和行数上限 500）返回 `{ edges: Array<{ edge, memory: MemoryItem, hop: number }> }`，遵守“图负责找，body 负责读”（返回关联的完整 `memory.body` 等条目字段）。Anchor 重排：`query` 传 `anchorEntityIds` 时对图距离 1~2 跳命中的记忆加权（如 ×1.15）。
- `provenance` 源缺失：`checkProvenanceSources(objectExistsFn)` 若源 Object 被删不级联硬删记忆，标 `provenance.source_missing = true` 并在结果展示提示。
- Skill 子模块（轻量）：`recordSkillIndexCard(card: { skillId, name, description, whenToUse, version, entryObjectRef, requiredPermissions: string[], successCount?, failCount?, tags? })`、`skill.listCandidates({ keywords?, contextSummary?, tags?, limit? })` 返回匹配 Skill 索引卡（仅存索引卡与元数据，不含脚本执行逻辑；使用效果反馈接口 `recordSkillOutcome(skillId, ok)`）。

## 8. 公开方法签名（供契约/测试对齐）
`class MemoryCore`（`constructor(opts: { db: SqliteDb; nodeId?: string; hlc?: HlcClock; embedder?: (texts: string[]) => Promise<Float32Array[]>; embeddingModelId?: string; aclCheck?: (caller, item) => boolean | Promise<boolean>; logger?: any })`）：
- `propose(candidate: ProposeCandidate, ctx?: { caller?, permissionToken?, actor? })` → `{ status: 'committed' | 'queued' | 'skipped'; memoryId?: string; diffBatchId: string; reason_code?: string; item?: MemoryItem }`
- `query(q: { text?: string; kinds?: string[]; subjectType?: string; subjectId?: string; namespace?: string; scopeNamespace?: string; asOf?: string; includeSuperseded?: boolean; includeContested?: boolean; includeDormant?: boolean; limit?: number; slot?: 'memory_core' | 'memory_recall'; caller?: any; allowedPurpose?: string; anchorEntityIds?: string[] })` → `Promise<Array<MemoryItem & { score?: number; labelText?: string }>>`（`slot === 'memory_core'` 时直接同步精确过滤 confirmed 三类）
- `graphQuery(q)`、`feedback({ memoryId, action: 'confirm'|'reject'|'tombstone'|'edit', newBody?, suppressSimilar?, caller? })`
- `history(memoryId)`（返回该 memoryId 及 supersedes 链历史版本）、`batchOps(batchId)`（返回该批 `memory_ops` 记录列表）、`rollbackBatch(batchId, permissionToken?)`、`mergeRemoteOps(ops)`
- `listProvisional()`（供“只看假设”视图）、`exportMarkdown(memoryId)`（只读投影）、`recordSkillIndexCard` / `skillListCandidates` / `recordSkillOutcome`。
- `MemoryDiff` 记录：每次 `propose` 批次把 `{ adds: [], reinforces: [], supersedes: [], skipped: [] }` 汇总写 `memory_diffs(batch_id TEXT PRIMARY KEY, created_at TEXT, diff_json TEXT)` 表（迁移加上），供 `batchOps` 与审计查询。
