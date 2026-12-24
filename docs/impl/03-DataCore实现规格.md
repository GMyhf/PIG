# 03 — Data Core（`@pig/data-core`）实现规格

## 1. 职责与物理位置
目录 `data/manifest.db`（用 `SqliteDb` 打开并迁移）+ 内容寻址 Blob 目录 `data/blobs/<前2位hash>/<sha256hex>`（`.part`/`.tmp` 收齐校验总 SHA-256 后 `fs.renameSync` 原子改名）+ 桶 JSON 缓存目录 `data/manifest/<ns>/buckets/<hex>.json` 与 `tombstones.json`。领域 `record_set`（如记忆）正文**不双写**，只登记 `ObjectMeta`、版本指针与 ACL。

## 2. 数据模型与枚举（精确拼写）
- `ObjectKind`（11）：`'document' | 'note' | 'image' | 'audio' | 'video' | 'web_snapshot' | 'dataset' | 'checkpoint' | 'package' | 'external_link' | 'structured_record'`。
- `StorageRole`（6）：`'primary' | 'replica' | 'cache' | 'on_demand' | 'external' | 'archive'`。Placement 角色仅用 `'primary' | 'replica' | 'cache'`，完整性状态 `'complete' | 'partial' | 'unknown' | 'corrupt'`（暂时离线标 `'unknown'`/unverified 不当丢失，读路径判 `'complete'`）。
- `ConflictStatus`：`'clean' | 'conflicted'`；`lifecycle`：`'active' | 'archived' | 'deleted_tombstone'`。
- `PigObjectMeta`：`objectId, namespace, logicalPath, kind, carrier:'blob'|'record_set', headVersionId, mimeType, sizeBytes, conflictStatus, conflictAlternatives?, aclOverrideRef?, tags: string[], lifecycle, storagePolicyOverride?, attrs?, updatedAtHlc`（`attrs` 禁放秘密）。
- `ObjectVersion`：`{ versionId (即 'sha256:'+hex 或快照哈希 CID), objectId, parents: string[], payloadRef: string | { recordTable: string; recordKey: string; rev: number; snapshotHash: string }, createdBy: { nodeId, principalId }, createdAt: string, hlc: string, message?: string, dataBase64?: string（内存/DB 备份可选，权威字节以 blob 文件为准） }`。
- `ObjectRef` 解析（兼容三种文档写法）：
  - Floating：`pig://<ns>/<objectId>`（返回 `{ namespace, objectId, pinned: false, versionId?: undefined }`）。
  - Pinned hash：`pig://<ns>/<objectId>@sha256:<hex>`；Pinned 简写：`pig://<ns>/<objectId>@v<hashOrRev>`（如 `@v<contentHash16>` 或记忆 `pig://memories/memory/<memoryId>@v<rev>`）。解析返回 `{ namespace, objectId, pinned: boolean, versionTag?: string, rev?: number }`；构造函数 `makeFloatingRef(ns, id)` 与 `makePinnedRef(ns, id, versionIdOrRev)`。

## 3. 导出 API（`DataCore` 类，`src/index.ts` 导出）
`constructor(opts: { dir: string; nodeId: string; acl?: PolicyEngineLike; hlc?: HlcClock; db?: SqliteDb })`（`db` 若传则用 `dir/manifest.db` 迁移）。

建表（迁移 SQL）：
- `namespaces(ns TEXT PRIMARY KEY, authoritative_node_id TEXT, epoch INTEGER NOT NULL DEFAULT 1, acl_policy_ref TEXT, default_policy_json TEXT, manifest_commit_seq INTEGER NOT NULL DEFAULT 0, root_hash TEXT NOT NULL DEFAULT '', acl_policy_hash TEXT NOT NULL DEFAULT '', storage_policy_hash TEXT NOT NULL DEFAULT '', bucket_bits INTEGER NOT NULL DEFAULT 8)`
- `object_meta(namespace TEXT NOT NULL, object_id TEXT NOT NULL, logical_path TEXT NOT NULL, meta_json TEXT NOT NULL, PRIMARY KEY(namespace, object_id))` + 唯一索引 `(namespace, logical_path)`（冲突重命名由代码处理）。
- `object_versions(version_id TEXT NOT NULL, object_id TEXT NOT NULL, namespace TEXT NOT NULL, parents_json TEXT NOT NULL, version_json TEXT NOT NULL, PRIMARY KEY(version_id, namespace))` + 索引 `object_id`。
- `object_blobs(version_id TEXT PRIMARY KEY, namespace TEXT NOT NULL, sha256_hex TEXT NOT NULL, size_bytes INTEGER NOT NULL, mime TEXT NOT NULL, local_path TEXT NOT NULL)`。
- `placement(namespace TEXT NOT NULL, version_id TEXT NOT NULL, node_id TEXT NOT NULL, role TEXT NOT NULL, state TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(namespace, version_id, node_id))`。
- `object_pins(pin_id TEXT PRIMARY KEY, version_id TEXT NOT NULL, namespace TEXT NOT NULL, holder_task_id TEXT, node_id TEXT, expires_at INTEGER NOT NULL)`。
- `backlinks(from_namespace TEXT NOT NULL, from_object_id TEXT NOT NULL, from_version_id TEXT, to_ref TEXT NOT NULL, ref_kind TEXT NOT NULL, to_object_id TEXT, status TEXT NOT NULL DEFAULT 'ok')`。
- `manifest_commits(namespace TEXT NOT NULL, seq INTEGER NOT NULL, epoch INTEGER NOT NULL, root_hash TEXT NOT NULL, root_json TEXT NOT NULL, PRIMARY KEY(namespace, seq))`。
- `pending_changes(id INTEGER PRIMARY KEY AUTOINCREMENT, namespace TEXT NOT NULL, proposal_json TEXT NOT NULL, created_at TEXT NOT NULL)`。
- `object_grants(object_key TEXT PRIMARY KEY, allow_principals_json TEXT NOT NULL, is_public INTEGER NOT NULL DEFAULT 0)`（简化确定性 ACL 底座：Namespace 默认 ACL + Object override 只能收紧）。

### 3.1 核心方法与语义
1. Blob 与对象：
   - `putBlob(data: Buffer | Uint8Array | string, opts?: { mimeType?, namespace? })` → `{ versionId: 'sha256:<hex>', sha256Hex, sizeBytes, blobPath }`（流式/Buffer 哈希校验，`.tmp` 后 rename；已存在去重直接返回）。
   - `getBlobByVersion(versionId, opts?: { namespace?, allowUnpinned? })` → `Buffer`（校验 Placement 或本地 blob 文件存在；本地无正文时查 Placement 有 `'complete'` 的远端/持有者信息，抛 `PIG_CAPABILITY_UNAVAILABLE`（`details.reason = 'object_blob_offline'`、附 `holders` 与 `sizeBytes`），**绝不伪造空内容**）。
   - `createObject({ namespace, logicalPath, kind, carrier?, data?, mimeType?, tags?, acl?, storagePolicyOverride? }, actor)` → `PigObjectMeta`：namespace 不存在则自动创建（`epoch=1`、seq=0）；路径撞名时创建新路径自动加 ` (2)` 后缀并发事件；`objectId` 用 ULID（终身不变），写 `object_meta`、初始 `ObjectVersion`（`parents: []`）、`placement`（本机 `primary`/`complete`）与初始提交推进 Manifest。
   - `newVersion(objectId, { data?, payload?, message?, namespace?, parentVersionIds?, tags? }, actor)` → 新版本（普通 parents 1 个；合并 2 个）；`carrier='record_set'` 时 `payload` 传领域记录指针 `{ recordTable, recordKey, rev }`，本机快照哈希 = JCS(JSON) 的 sha256。
   - `readObject(ref: string, opts?: { caller?, verifyAcl?: boolean }): { meta: PigObjectMeta; version: ObjectVersion; data?: Buffer; record?: unknown; resolvedVersion: string; conflictWarning?: string; fromStaleManifest?: boolean }`：
     - Floating 解析到当前 `headVersionId` 并返回 `resolvedVersion`；Pinned 严格读指定版本（`@v<rev>` 用于 record_set 时解析版本列表索引或 `rev` 映射）。
     - **ACL 独立复核**：若传 `caller`（或 ACL 开启时）检查 caller 对该 namespace/object 的读权限（跨 Namespace 引用不放大权限：有 A 的读权不代表有 B 的读权，无权限抛 `PIG_FORBIDDEN`）。
     - `meta.conflictStatus === 'conflicted'` 时返回 `conflictWarning` 摘要（禁止把冲突文本当确定事实注入）。
     - `meta.lifecycle === 'deleted_tombstone'` 抛 `PIG_NOT_FOUND`（并提示 tombstone）。
   - `logicalPath` 映射：`resolvePath(namespace, path)` → `objectId | null`。
2. ACL 与跨 Namespace（ADR-0034）：
   - Namespace 表存 `acl`（默认 principal 白名单或 `'public_read'`，私有默认 owner 与 `core`/`system`）；Object 级 `aclOverride` 只能收紧（校验 `allowedPrincipals ⊆ namespaceAllowedPrincipals`，超集直接抛 `PIG_FORBIDDEN` 拒绝保存）。
   - `checkAccess(callerPrincipal, namespace, objectId, action: 'read'|'write'|'admin')` → boolean；`backlinks(fromObjectId)` 与 `getBacklinks(objectId)` 的结果**按每个目标对象 ACL 过滤**，不泄露私有标题。
   - 跨 Namespace 复制到公开命名空间须显式方法 `publishObject(sourceRef, targetNamespace, actor)`（要求 `namespace:admin` 权限与显式确认标志），绝不靠改 `aclOverride` 在私有 namespace 内放宽公开。
3. 分片 Merkle Manifest（ADR-0030，按 DataCore §2.3 约定）：
   - 256 桶：`bucketIndex(objectId)` = `Buffer.from(sha256HexOf(objectIdBytes), 'hex')[0]`（0..255）；每桶 active 与非过期墓碑 `PigObjectMeta[]` 按 `objectId` 字典序；`bucketHash = 'sha256:' + sha256Hex(canonicalJsonStringify(entries))`（内部统一比较时去掉前缀或统一带 `'sha256:'` 前缀字符串——内部存 `'sha256:'+hex`）。
   - `ManifestRoot`：`{ namespace, manifestCommitSeq, epoch, prevCommitHash, rootHash, bucketHashes: string[](长度256), aclPolicyHash, storagePolicyHash, createdByAuthority, hlc, signature }`。`rootHash` 仅对 `{ namespace, manifestCommitSeq, epoch, prevCommitHash, bucketHashes, aclPolicyHash, storagePolicyHash }` 做 JCS 后 SHA-256（hex 字符串）。
   - 每次对象/版本提交原子推进 `manifestCommitSeq + 1`、更新变更桶、写 `manifest_commits`、持久化桶 JSON 文件与 `rootHash` 签名；提供 `exportBucket(ns, idx)`、`verifyBucket(root, idx, entries)`（验 `bucketHash` 不符抛 `PIG_CONFLICT` 提示重拉）。
   - 提案合并 `submitProposal({ namespace, baseManifestCommitSeq, baseEpoch, changes })`：`baseEpoch !== currentEpoch` 抛 `PIG_PRECONDITION_FAILED`（`details.currentEpoch` 与新权威）；`baseManifestCommitSeq < currentSeq` 重放到最新桶再应用 `changes`。
   - 权威迁移 `transferAuthority({ namespace, newAuthorityNodeId, certSignature?, approve: boolean })`：`newEpoch = oldEpoch + 1`，旧权威降为 replica，写 `AuthorityTransferCert` 记录到审计/kv 表并推进 epoch，防双主。
4. Placement、策略继承、Pin 与安全 GC（ADR-0032）：
   - 策略优先级 `Object.storagePolicyOverride > 目录/Namespace默认策略`；`pin(objectIdOrVersionId, { holderTaskId, ttlMs?, nodeId? })` / `unpin(pinId)`；`isPinned(versionId, now)`；`retainedVersionIds` 由有效 Pin + 活跃 Pinned backlinks + head 组成。
   - `localStorageStatus(namespace, objectId)`：本机 Placement `'complete'` 且（有有效 Pin 或角色为 `primary`/`replica`）→ `'localized_ready'`，供离线预检使用。
   - `runSafeGC({ retentionDaysDefault?: number = 30 })`：**严格同时满足 5 条件才删 blob 文件与对象版本正文**：①不可达于当前 `ManifestRoot` 各 head 且超出保留窗口（默认最近 30 天未 Pin 历史保留）②无有效 `ObjectPin` ③不被 `conflictAlternatives` 引用 ④删除墓碑超 30 天（普通老版本若仍被 manifest 历史窗口引用则保留）⑤**有其他持久 Node 的 `'complete'` Placement 副本或本版本只是 `cache` 角色非唯一副本**（绝不删本机唯一原件！）。返回 `{ deletedVersions, keptReasons }` 报告。
5. 三路合并（ADR-0031，`mergeObject(objectId, oursVersionId, theirsVersionId, opts?)`）：
   - 求 DAG 最近公共祖先 `baseVersionId`（BFS 父指针深度最小公共祖先；无祖先则用空 base）。
   - **纯文本**（`mimeType` 为 `text/plain` 或 `text/markdown`）：实现行级 diff3（简单 LCS diff 双侧操作合并：非重叠区域取两侧变更；重叠冲突区域生成标准 `<<<<<<< ours\n...\n=======\n...\n>>>>>>> theirs` 标记块，`conflictStatus='conflicted'`，`conflictAlternatives=[ours, theirs]` 并写 Pin 保留两个纯净原版）。合并版本 `parents=[ours, theirs]`。
   - **JSON**（`application/json`）：按 JSON Pointer（RFC 6901 `/a/b/0` 路径）扁平化三路合并，非冲突路径取并集；同路径异值或数组并发冲突写入 `__conflict__` 结构并返回 `mergeConflicts: Array<{ path, base, ours, theirs }>`，`conflictStatus='conflicted'`（兼容读取 `conflicts`）。
   - **二进制/富媒体**：不自动合并，`head` 取 ours 候选但 `conflictStatus='conflicted'`，`conflictAlternatives=[ours, theirs]`（冲突分支不参与自动 GC）。
   - **删除 vs 修改**：一侧删除墓碑、另一侧有非墓碑新修改 → **修改胜**（恢复 `lifecycle='active'`、tags 加 `'resurrected_from_delete_conflict'`、发通知事件回调）；双侧删除保持墓碑。
   - **tags**：集合语义 add-wins 并集（支持显式 `removedTags` 集合差）；`record_set` 不合并 SQLite 文件，标冲突交领域 `memory_ops`/`task_ops` 合并。
6. Search Index 分离与实时复核（ADR-0033）：
   - 索引物理存于独立 SQLite 文件 `data/search-index/<ns>/index_<epoch>.db`（`object_id, indexed_version_id, chunk_id, text, tokenized` 与 `chunks_fts` FTS5 表），**绝不把索引文件当权威**。
   - `indexObject(objectId)`：按当前 head 分块（如每块 1500 字符带 200 重叠）写入活动索引目录并更新 `indexed_version_id`；支持 Blue-Green `rebuildIndex({ embeddingModelId? })`：新建 `index_<N+1>.db` 状态 `building`、记录 `startSeq` 与 `rebuildCursor`（断点续建分页扫 active 对象），追平后校验计数原子切 `activeIndexEpoch` 并异步清理旧索引文件；向量（若注入 embedding 回调）按 `embeddingModelId` 分表隔离，不跨模型混搜。
   - `search({ namespace?, query, limit?, caller?, embedding?: Float32Array, embeddingModelId? })`：FTS `buildFtsQuery` BM25 候选 Top 50（可加向量 RRF 融合），**返回前逐条实时调用当前 Manifest meta + `checkAccess` 与 `headVersionId` 有效性核对**（索引里的旧 ACL/旧版本一律不信；`lifecycle !== 'active'` 或 ACL 拒绝则剔除；默认只返回 `headVersionId === indexedVersionId` 的块，版本落后可标 `stale_index` 并触发重建或仅返回有效 head）。
