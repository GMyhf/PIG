# PIG Data Core 深度设计

**版本：** v1.0（任务六交付物，交付物 7）
**日期：** 2026-12-23
**基线：** PIG 总体架构 v1.2（第 10 部分、DATA-001~008）+ ADR-0029 ~ ADR-0034（推荐级自动代定可推翻）
**覆盖范围：** 20.F 全部 10 个未决问题；协调任务一（Memory `record_set` 与 Pinned 溯源引用）、任务二（检查点/输入 Pin 与离线预检本地化判定）、任务三（抓取原文与插件备份包存储）、任务四（`ObjectRef` URI 与大数据走 Data Core 传输）、任务五（Namespace ACL 继承、Cedar `in` 层级、实时权限复核）。

---

## 1. 已确认决策

| 编号 | 内容 | 状态 |
|---|---|---|
| DATA-001 | Data Core 是 Grid 级统一逻辑服务（逻辑上跨 Grid 统一寻址，物理上由托管各 Namespace 的 Core Instance 协作） | 已确定 |
| DATA-002 | 采用混合数据分布模式（部分集中、部分分布、支持复制缓存、优先本地访问、按需远程拉取、用户可配置策略） | 已确定 |
| DATA-003 | Namespace 拥有独立权威索引/元数据管理体系（不同 Namespace 可由不同 Node 托管权威索引） | 已确定 |
| DATA-004 | Namespace 之间可以互相引用 Object（Pinned / Floating），支持反向引用、权限检查和失效引用检测 | 已确定 + 交叉引用支持 |
| 10.2 约束 | Namespace 支持用户创建与 Agent 提议创建；重要新建（指涉及重大权限/存储策略变更的）、合并和权威迁移应得用户批准 | 继承约束 |
| DATA-005~008 | 统一 Object 概念、Manifest 与派生 Search Index 分离、内容寻址与版本化 Object、支持离线修改与恢复合并 | v1.2 推荐 → 本次深化给出具体落地结构（实现机制标推荐） |
| 跨任务已确认约束 | Memory 权威存 SQLite 领域表不双写（ADR-0002）；任务/检查点与迁移靠 `fencingToken`（任务二）；执行鉴权与哈希链审计（任务五） | 已确认 ADR |

---

## 2. 推荐设计

### 2.1 Data Core 内部架构（四类职责单元 + 两个外部接口面）

```
Data Core（Grid 级逻辑服务；每 Node 可运行 Core Instance 或轻量客户端代理）
├── Namespace Service（Namespace 元数据、成员/ACL 策略、存储策略、权威 Node 与任期 epoch 管理）
├── Manifest Manager（分片 Merkle 桶清单维护、版本 DAG、提交序号分配、离线 pending_changes 合并）
├── Object Store（不可变 blob 分块存储、SHA-256 内容寻址、.tmp 原子落盘、可达性 GC 与 Pin 租约）
├── Placement & Sync Service（Placement Registry、副本角色调度、Meta-first 差异同步、分块拉取与校验）
├── Reference & Lifecycle Service（backlinks 反向引用表、跨 Namespace 权限不放大检查、失效巡检）
└── Search Index Adapter（接口层，具体向量/BM25 实现作为可插拔 Unit；索引独立库文件、Blue-Green 重建）

对外公开接口面：
  • Data Object API（读写、版本、Pin、ACL 检查代理）——经 Capability Gateway 过 Policy Engine
  • Data Sync Protocol（Grid 内跨 Node 元数据桶差异拉取、blob 分块流式拉取、合并提案提交、权威迁移）
```

部署弹性（继承 DATA-001/002 与 2.3 原则）：用户可以把 `personal` 和 `memories` 托管在笔记本（常随身），把 `media` 和 `archive` 托管在家里台式机/服务器（大容量插电）；笔记本离线时照样读写本地托管的 Namespace，对托管在台式机且未本地缓存的 Object 标 `remote_unavailable`（可查看本地缓存的 Manifest 元数据知道它存在及多大，只是正文暂不可拉取），**Node 离线不影响其他 Namespace**。

### 2.2 Object 数据模型（20.F.1 / 20.F.2）

```ts
type ObjectKind =
  | 'document' | 'note' | 'image' | 'audio' | 'video'
  | 'web_snapshot' | 'dataset' | 'checkpoint' | 'package'
  | 'external_link' | 'structured_record';
type StorageRole = 'primary' | 'replica' | 'cache' | 'on_demand' | 'external' | 'archive';
type ConflictStatus = 'clean' | 'conflicted';

interface PigObjectMeta {               // Manifest 桶内每个条目的主体（条目精简字段）
  objectId: string;                     // 稳定 ULID，终身不变
  namespace: string;
  logicalPath: string;                  // 展示路径（如 /papers/graph.pdf），改名仅改映射不改身份
  kind: ObjectKind;
  carrier: 'blob' | 'record_set';       // ADR-0029：字节文件 or SQLite 领域记录外壳
  headVersionId: string;                // 当前头版本（内容哈希 sha256:... 或记录集快照哈希）
  mimeType: string;
  sizeBytes: number;                    // blob 总字节数（record_set 为该版本序列化大小估值）
  conflictStatus: ConflictStatus;
  conflictAlternatives?: string[];      // 冲突时另一方的 versionId 列表（原始纯净版本指针）
  aclOverrideRef?: string;              // 仅允许收紧的局部 ACL 策略引用（不指定则继承 Namespace）
  tags: string[];                       // 集合语义合并
  lifecycle: 'active' | 'archived' | 'deleted_tombstone';
  storagePolicyOverride?: Partial<StoragePolicySpec>; // Object 级策略覆盖目录/Namespace 默认
  attrs?: Record<string, string | number | boolean>;  // 小型展示元数据（如 title、页数、课程号；大 JSON 进 blob）
  updatedAtHlc: string;
}

interface ObjectVersion {               // 不可变版本记录（存版本 DAG 表，不随改名改变）
  versionId: string;                    // sha256(规范化版本载荷描述) 或直接 = blob 内容哈希
  objectId: string;
  parents: string[];                    // 父 versionId 数组（普通修改 1 个，合并产生 2 个）
  payloadRef: BlobCid | { recordTable: string; recordKey: string; rev: number; snapshotHash: string };
  createdBy: { nodeId: string; principalId: string };
  createdAt: string;
  hlc: string;
  message?: string;                     // 版本说明（如“合并离线修改”）
}

interface StoragePolicySpec {
  defaultRole: StorageRole;
  replicaCount?: number;                // 对 Replica 策略目标副本数（如 2）
  pinForOfflineTasks?: boolean;         // 是否自动为标记离线任务的对象保持本地 Pin
  maxCacheAgeDays?: number;             // 仅对 cache 角色有效
  preferredReplicaNodes?: string[];     // 用户指定偏好副本 Node（如家里的 NAS/台式机）
}
```

设计细节说明：
- **为什么 `objectId` 不用内容哈希本身**：用户改笔记一个字，如果 `objectId` 变成新哈希，所有指向这篇笔记的 Pinned/Floating 引用和历史版本链就断了（变成新对象）。用“稳定 `objectId` + 内容哈希 `versionId`”兼顾身份连续与内容不可变性；而物理 blob 文件命名按 `versionId`（内容哈希）存放，不同对象引用了相同内容只存一份字节。
- **`logicalPath` 冲突**：不同离线分区都把各自新文件命名为 `/inbox/笔记.md` 时，合并发现路径已映射到另一个 `objectId` → 保留原路径占用者，自动将后合并者映射为 `/inbox/笔记 (2).md`，双方内容都保留并发出 `NamespacePathConflictRenamed` 事件通知用户。

### 2.3 Manifest 结构与版本管理（20.F.3）

**分片 Merkle 清单结构（ADR-0030）：**
- 256 个桶：`bucketKey = sha256(objectIdBytes)[0]`（0~255 均匀分布）。每个桶文件 `buckets/<hex>.json` 包含按 `objectId` 字典序排列的 `PigObjectMeta[]`（只含 active 与非过期墓碑；墓碑压缩期另放 `tombstones.json` 桶防止墓碑无限撑大主清单）。
- 桶哈希：`bucketHash = sha256(canonicalJCS(bucketEntries))`。
- 顶层根对象 `ManifestRoot`：
  ```json
  {
    "namespace": "research",
    "manifestCommitSeq": 1042,
    "epoch": 3,
    "prevCommitHash": "sha256:7fa1...",
    "rootHash": "sha256:9c01...",
    "bucketHashes": ["sha256:...", "共256个"],
    "aclPolicyHash": "sha256:...",
    "storagePolicyHash": "sha256:...",
    "createdByAuthority": "node_pc...",
    "hlc": "2026-12-23T11:00:00.123Z-0001-node_pc...",
    "signature": "Ed25519签名(由权威Node签名)"
  }
  ```
- `rootHash` 对 `{ namespace, manifestCommitSeq, epoch, prevCommitHash, bucketHashes, aclPolicyHash, storagePolicyHash }` 规范化 JSON 计算 SHA-256。形成可审计的 Manifest 提交链（`prevCommitHash` 串起历史）。

**权威写与本地分支协调流程：**
1. 在线且当前 Node 有权威写权限（或普通写者向权威提交提案）：
   - 普通副本 Node 生成变更（本地建 `ObjectVersion`、上传新 blob 到权威或同步可达副本、提交 `ManifestProposal { baseManifestCommitSeq, baseEpoch, changes[] }`）。
   - 权威 Node 检查 `baseEpoch == currentEpoch`（旧 epoch 拒收）、Policy 权限校验、引用合法性、若 `baseManifestCommitSeq == currentSeq` 则直接应用变更生成 `seq+1` 新 `ManifestRoot`；若 `baseSeq < currentSeq`（别人先提交了）则把 `changes` 重放到当前最新桶状态上（大多数字段/不同对象变更可自动合入；同对象 head 竞争则触发 2.6 的版本 DAG 合并）。
   - 权威原子写本地 SQLite Manifest 库 + 新桶文件，广播 `ManifestCommitted` 轻量事件（只带 `{ namespace, seq, epoch, rootHash, changedBuckets[] }`，几十字节到几百字节！）→ 其他订阅 Node 收到后只拉变化的几个桶（甚至事件里带 ≤4KB 小 patch 则直接用，免再发一次拉取请求）。
2. 离线写：Node 本地照常执行同样的 Manifest 变更逻辑，但标记 `pending = true`、记在本地 `manifest_pending_queue` 且本地 head 视图标 `localBranchHead`；UI 显示“离线修改，待同步（1 项）”——用户离线期间随时看到自己刚改的最新版本，不感觉“改了没生效”，同时明确知道尚未合并进全网权威。

### 2.4 读写与复制同步流程（20.F.5）

**读取流程（本地优先、按需远程）：**
1. 输入 `ObjectRef`：Floating 先查本地 Manifest 缓存拿当前已知 head（若本地缓存落后且在线，向权威轻量校验 `headVersionId`；离线则用本地已知版本并在返回元数据标 `resolvedFromStaleManifest: true` 诚实告知）；Pinned 直接用指定 `versionId`。
2. 查 `Placement Registry` 本机是否有该 `versionId` 的完整 blob（`state='complete'`）→ 有则直接本地流式读取（最高优先级，零网络零耗电）。
3. 本地没有：检查存储策略（若本机对该路径策略为 `On-demand` 且调用方允许远程读）→ 查询其他 Node 的 Placement 位置（本地缓存位置目录或向权威/目录节点查询）→ 候选副本按“局域网优先 + 链路延迟低 + 节点在线 + 非高负载/低电”排序（参考 Calc/Energy 节点状态做良性选择）→ 经 PIG Protocol `POST /v1/data/fetch-chunk` 分块拉取（默认块大小 4MB 可配，每块带 offset 与 hash 校验，支持断点续传）→ 写临时文件 `.part` 全部收齐校验总 `sha256` 后原子改名为正式内容文件 → 更新本地 Placement（若策略为 `Cache` 则角色为 `cache`，写访问可更新 LRU 时间戳）。
4. 远程全部不可达：返回 `PIG_CAPABILITY_UNAVAILABLE`（`reason='object_blob_offline'`，附已知大小与“最近拥有它的 Node”列表），调用方（Context Manager / Agent）在上下文或结果里如实说明文件暂不可用，不伪造内容。
5. 权限检查贯穿全程：拉取请求本身在源 Node 也要经过 Policy Engine 验证请求者对该 `objectId` 的 `object:read` 权限（防止绕开源 Node 直接从未加密副本磁盘目录抓文件——副本传输全程走加密认证 RPC，非公开共享文件夹）。

**多 Node 复制策略：**
- `Primary + N Replica`：权威 Node 在 `ManifestCommit` 落盘后向选定 `preferredReplicaNodes` 或自动挑选的合适节点（插电、大容量、在线稳定——通过 Energy/Calc 信息选择，避免把备份自动塞到快没电的笔记本上！）派发复制任务；复制任务经本地任务队列异步执行，达到 `replicaCount` 确认数后更新 Placement 状态。复制未完成不阻塞用户读（本地 Primary 已可读），但达到期望冗余前 Namespace 状态显示 `replication_degraded`。
- 副本校验：定期（默认每周一次或用户手动触发，避开电池供电时段）做后台抽样或全量哈希校验（按电量调度），发现某 Node 文件损坏（哈希不符）→ 隔离本地坏文件（标 `corrupt`，不删原证据前保留到隔离目录可配），自动从健康副本重新拉取并修复 Placement。

### 2.5 Namespace 权限继承与迁移（20.F.4 / 20.F.7）

- **权限模型映射到任务五 Cedar**：
  - Namespace 是 Cedar 实体 `PigNamespace::"<ns>"`，每个对象/子目录资源为 `PigResource::"<ns>/<objectId>"` 且其父级设为该 Namespace（Cedar 中 `resource in PigNamespace::"research"` 成立）。
  - `Namespace` 记录含 `aclPolicyRef`（指向一组 Cedar Grant 策略模板实例：谁对哪个 Namespace 有 `object:read` / `object:write` / `namespace:admin` / `sync:replicate`）。
  - 子对象默认**继承**（不显式存重复 ACL 列表，查时通过实体父链匹配，Namespace 级权限一改全部子对象立即生效，无需重写百万条子对象 ACL 记录！）。Object 有 `aclOverrideRef` 时按“先过 Namespace 外层范围检查、再过收紧 Override 检查”——Override 只能缩减可访问主体集合（策略层校验 Override 生成的 permit 主体集不得超出 Namespace permit 主体集，违反则拒绝保存 Override）。这样从机制上保证“只收紧不放宽”。
  - `namespace:admin` 权限与 `object:write` 权限分离：能改文件的人不能顺带改 Namespace 共享权限或发起权威迁移。

**Namespace 权威迁移流程（20.F.4，安全有序）：**
1. 触发：用户手动发起 / Agent 提议（显示理由：如主力笔记本常关盖，建议把 `memories` 权威迁到常开台式机）→ 用户批准（或命中用户预设的自动故障转移条件）。
2. 准备阶段：目标 Node 先通过 Meta-first 与 blob 同步追平当前权威 `manifestCommitSeq` 及全部 `Replica` 要求的正文（保证迁移后不丢历史版本正文；追平期间旧权威继续提供服务，通过短暂冻结写窗口秒级追最后几个 commit）。
3. 切换阶段：
   - 生成新的任期号 `newEpoch = oldEpoch + 1`，签发 `AuthorityTransferCert { namespace, newAuthorityNodeId, newEpoch, baseManifestCommitSeq, signedByUserGrant }`（用用户授权根或 Namespace `namespace:admin` Grant 签发的 Policy 执行票授权）。
   - 新权威 Node 验证证书合法且自己数据水位 ≥ `baseManifestCommitSeq` → 本地原子激活为权威并开始对外签发 `epoch=newEpoch` 的 `ManifestRoot`。
   - 通过事件与下次同步向所有可达副本广播新权威地址与 `epoch`。
4. 旧权威收敛：旧权威收到 `epoch` 更高的证书后立即把本地状态从 `authoritative` 降为 `replica`；若旧权威处于离线分区没收到通知，恢复后提交变更时携带旧 `epoch` 被新权威拒绝并返回 `currentEpoch` 与新权威地址 → 旧权威按 ADR-0030 自动降级并把自己的离线修改打包成 `ManifestProposal` 重新走合并，**绝不发生双主各自推进分叉清单**。

### 2.6 离线修改与恢复合并协议（20.F.6，细化 ADR-0031）

当权威 Node 收到一个 `baseManifestCommitSeq` 落后于当前、且涉及与当前 head 同一 `objectId` 的 `ObjectVersion`（其 `parents` 指向旧 head）时：

1. **构建分叉图**：以对象版本 DAG 找到共同祖先版本 `baseVersionId`（LCA；离线分支 DAG 在对象版本表中可查）。
2. **分类型三方合并**：

| 数据类别 | 判定依据 | 自动合并规则 | 冲突结果表现 |
|---|---|---|---|
| 纯文本 | MIME `text/plain`、`text/markdown` 且 UTF-8 编码有效 | diff3 行级三路对比（base, ours, theirs）：不重叠区间修改全部保留合入 | 重叠区间冲突时：保存包含标准冲突块标记的合并候选文本为新对象版本，`conflictStatus='conflicted'`，`conflictAlternatives=[oursVersionId, theirsVersionId]`；原始两版永久保留可 Pinned 读取。任务未决前向模型注入冲突摘要而非混入矛盾文本当事实 |
| JSON 文档 | `application/json`（非内部表） | 递归比对 JSON Pointer 路径的增/删/改操作集；不冲突路径并集 | 同路径冲突或数组并发修改无法判序时：冲突路径记录在 `mergeConflicts[]`（含三值），`conflictStatus='conflicted'`，正文合并版本中标 `__conflict__` 结构字段；UI 提供并排对比选择器一键合并定稿 |
| 记忆/任务等结构化表 | `carrier='record_set'` 且指定 `recordTable` | 调用领域合并器：`memory_ops`（任务一 5.4 节 HLC+因果+冲突组）/ `task_ops`（任务二对账） | 领域 `conflictGroupId` 管理；Manifest 只把快照版本指针推进到合并后的新快照，冲突状态同步反映在对应记录上 |
| 二进制与富媒体 | PDF、图片、音视频、压缩包等 | 不做自动内容合并 | 两版都在 DAG 上；canonical head 标 `conflictStatus='conflicted'` 并指向默认候选（如 ours），`conflictAlternatives` 给另一版；检索与 Context 遇到 `conflicted` 默认提示存在多版本冲突，Pinned 两版均可读取 |
| 删除 vs 修改并发 | 一边 tombstone 删除，另一边修改内容 | **修改胜过静默删除（防丢数据）**：把被删对象恢复为 active 但加标签 `resurrected_from_delete_conflict` 并发通知，而不是一边删了一边改了结果被无声抹掉 | 若用户删除时是显式“彻底删除并确认回收站清理”，则按删除墓碑优先但保留墓碑与审计说明；普通删除遇到并发修改默认恢复提示用户，宁可多留不可误删 |

3. **生成合并提交**：权威生成新 `ObjectVersion`（`parents=[oursVersionId, theirsVersionId]`）与新 `ManifestRoot`（`manifestCommitSeq+1`），向双方分发合并结果。冲突对象在 Display 界面出现醒目标记，提供一键“采用我的 / 采用对方的 / 并排编辑合并”入口；解决后产生一个 `conflictStatus='clean'` 的新子版本，冲突分支历史仍留存在版本 DAG 可回溯。
4. **数据完整性验证（20.F.10）**：每次接收 blob 块与整文件都验证哈希；每次应用 Manifest 桶文件先校验其 `bucketHash` 是否等于 `ManifestRoot.bucketHashes[i]`（不匹配则拒绝该桶更新并重拉，绝不把损坏或篡改的元数据写进权威库）；定期验证版本 DAG 父指针无环（DAG 性质保证：新版本 `versionId` 依赖父 `versionId` 哈希，构造上不可能产生自引用环，因为哈希里包含父哈希！——内容寻址 DAG 天然无环，这是把父哈希放进版本哈希计算输入的一大好处）。

### 2.7 Search Index 与 Manifest 协作重建流程（20.F.8）

- **物理隔离**：目录上明确分开——`data/manifest/<ns>/`（权威 SQLite + 桶缓存 + 版本表）与 `data/search-index/<ns>/<indexEpoch>/`（FTS5 库、向量库/文件、分块映射表 `chunks(chunkId, objectId, indexedVersionId, pageOrLineRange, byteOffset...)`）。备份用户数据时只需备份 Manifest 与 blob（或持久 Replica），Search Index 可不备份以省空间。
- **增量维护**：`ManifestCommitted` 事件进入索引器队列 → 检查某 `objectId` 的 `headVersionId` 与索引内 `indexedVersionId`：不同则从 Object Store 取正文 → 提取文本（PDF 解析 Unit / 文本直接读 / 音频转写由 ASR Unit 异步产文本再索引）→ 分块并记录偏移 → 生成 embedding（可延迟到插电/空闲能源窗口，但文本 BM25 立即可建）→ 同事务替换该对象的 chunk 与索引行并更新 `indexedVersionId`。
- **Blue-Green 全量重建流程**：
  1. 新建 `indexEpoch = N+1` 目录与空库，标记状态 `building`，记录启动时 Manifest `startSeq`。
  2. 分页扫描 Manifest 当前桶快照中的 `active` 对象（`carrier='blob'` 的可提取文本类型 + `structured_record` 中需要全文检索的字段），拉取正文分块索引，记录每批进度 `rebuildCursor` 支持中断后从游标继续（离线节能暂停也不丢进度）。
  3. 追平水位：索引器消费构建期间积压在变更队列里的 `Manifest` 变更，直到追上当前 `manifestCommitSeq` 且无失败项（失败项列入重试表；若某源文件本地无正文且远端暂不可达，标 `pending_blob_fetch` 并在报告中如实列出“有 X 个对象因正文不在本地暂未索引”，而不是静默漏掉假装 100% 完整）。
  4. 完整性校验：对比 `active` 应索引对象计数（扣除标明的不可达待补项）与抽检哈希 → 原子更新本地配置 `activeIndexEpoch = N+1` → 后台安全删除旧 `N` 目录。
  5. 查询期间无论新旧索引，返回结果前都过 2.5 的实时 ACL 与当前版本有效性过滤（ADR-0033）。

### 2.8 跨 Namespace 引用与 Memory 引用落地细节（20.F.9 补充）

- `backlinks` 表结构：`(fromObjectId, fromVersionId, toObjectRefPinnedOrFloating, refKind: 'pinned'|'floating'|'derived_from', toObjectIdResolved)`。建立反向索引 `toObjectIdResolved` 方便快速回答“哪些笔记/记忆引用了这份 PDF”。
- **清理保留（Retention Pin）**：Manifest 内部维护 `retainedVersionIds` 计数或引用标记（由活跃 Pinned `backlinks` 自动生成）。只要还有别的对象 Pinned 引用某历史版本，该版本 blob 就不会被 GC 回收（哪怕它已不是 head）——真正实现“Pinned 固定版本长期可用”。当引用它的对象删除时，对应 retention 标记在事务内清除，GC 才有权回收该老版本字节。

---

## 3. 20.F 十问闭合对照

1. **Object 粒度。** 以用户语义上一个独立版本与引用单位为准（一篇论文 PDF、一篇 Markdown 笔记、一段会议录音、一次网页快照、一个任务检查点包）；检索分块只放派生 Search Index 并记录回原文偏移（页码/字符/行区间），不把段落碎拆成 Object；目录只是路径映射集合不打包成大 Object（ADR-0029、2.2 节）。
2. **Object 元数据。** `PigObjectMeta` 包含身份 `objectId`、命名空间、路径、类型与载体（`blob/record_set`）、头版本哈希、MIME、大小、冲突状态与备选版本、收紧型 ACL Override、tags、生命周期与存储策略覆盖、小型 `attrs`、HLC 时间（2.2 节）。密码等秘密严禁放元数据 `attrs`。
3. **Manifest 版本管理。** 256 分片桶文件 + 顶层 `ManifestRoot`（含单调 `manifestCommitSeq`、`epoch`、前向哈希链 `prevCommitHash`、256 桶哈希、ACL/存储策略哈希与权威 Ed25519 签名）；支持只对比哈希拉差异桶（ADR-0030、2.3 节）。
4. **Namespace 权威索引迁移。** 用户批准（或预设 failover 条件满足）→ 目标追平数据与 `manifestCommitSeq` → 冻结短写窗口追差 → 签发更高 `newEpoch` 的 `AuthorityTransferCert` → 新权威激活、旧权威凭 `epoch`  fencing 自动降级并把未发提案重走合并，防双主脑裂（2.5 节）。
5. **多 Node 复制。** `Primary + 可配置 Replica` 异步复制到优选插电/大容量节点；Placement Registry 跟踪各 Node 原件/副本/缓存与完整性状态（离线标 `unverified` 不误判丢失）；Meta-first 差异桶同步先同步元数据、正文按策略和本地优先拉取；定期哈希巡检自动隔离损坏并从健康副本修复（2.4 节）。
6. **离线数据合并。** 基于版本 DAG 找 LCA 三方合并：文本 diff3（冲突不丢原始两版且喂模型标冲突）、JSON 字段/JSON Pointer 级操作集合并、记忆与任务走领域 `ops` 日志合并（禁 SQLite 文件字节合并）、二进制保留双版本交用户裁决、删除与修改并发默认防误删恢复（2.6 节）。
7. **Namespace 权限继承。** 默认实体父链继承 Namespace ACL（Cedar `resource in Namespace`），改 Namespace 权限即时全子树生效；Object `aclOverride` 只允许收紧不允许放宽；`namespace:admin` 与 `object:write` 权限分离（2.5 节）。
8. **搜索索引重建。** 独立库存储与 Manifest 分离；增量消费 Manifest 提交事件更新 `indexedVersionId`；全量重建用 Blue-Green 新目录构建、游标断点续建、追平 `manifestCommitSeq`、诚实报告未拉取正文项后原子切换；检索返回前实时核对当前 ACL 防撤权泄露；向量按 `embeddingModelId` 隔离（ADR-0033、2.7 节）。
9. **Memory 与 Data 的对象引用关系。** 记忆以 `record_set` 在 `memories` Namespace 登记获得统一 `ObjectRef` 与 ACL，权威仍存 Memory SQLite 不双写；记忆 `provenance` 用 Pinned `ObjectRef` 锚定原始消息/文档版本；源 Knowledge 对象删除不级联硬删记忆，但标 `source_missing` 提示复核并降展示可信度（ADR-0034）。
10. **冲突处理和数据完整性验证。** 冲突绝不静默覆盖、绝不物理销毁任一分支、冲突态对模型与 UI 显式可见；传输逐块与整文件 SHA-256 校验、Manifest 桶哈希对照根清单核验、内容寻址父哈希版本 DAG 天然无环、定期副本哈希巡检修复、GC 多重保留条件防误删唯一原件（2.4、2.6 节、ADR-0032）。

---

## 4. 待议事项

1. **分桶数量固定 256 是否足够**：初期（单 Namespace <50 万对象）256 桶足够均匀（平均每桶约 2KB~10KB 元数据）；若未来单 Namespace 超百万对象且频繁改同一桶，可在 Namespace 元数据里设 `bucketBits`（如 8→10 位 1024 桶）在 Blue-Green 迁移时扩桶，初期固定 8 位简单可靠。
2. **大文件分块去重（CDC）是否首版引入**：固定 4MB 分块传输已支持断点续传；但大视频改一小段用固定偏移切块仍会导致后续块哈希全变。首版建议**整文件内容寻址 + 4MB 传输分块**（简单可靠），超过阈值（如 1GB）且频繁追加修改的日志/视频类型后续再引入内容定义分块（FastCDC）作为 Object Store 优化项，不改对外 `ObjectRef` 契约。
3. **默认 Namespace 划分模板**：v1.2 给了示例（`personal / research / projects / memories / media / archive`）。建议首启向导提供这套默认模板但允许用户自定义增删；`memories` 默认建议开启较高副本保护（至少用户确认的重要记忆副本到一台插电节点，但须考虑隐私——跨节点复制仅限用户 Trust Store 内的自有设备，加密传输且不写第三方云盘除非用户显式配置 External Archive）。
4. **历史版本保留窗口默认策略**：`personal/research` 文档建议默认保留“全部标签 Pin 版本 + 最近 30 天未 Pin 版本历史”（平衡空间与回溯能力）；`media` 大二进制默认仅保留当前 head 加显式 Pin 版本，避免旧缓存版本占满磁盘。

---

## 5. 不能确认的技术限制

1. **跨机 GC 与唯一副本安全依赖在线确认或保守副本数**：如果某文件只有唯一一份 Primary 在离线笔记本 A 上，而云端/台式机 B 只看得到元数据没有正文，B 端清理策略绝不能因为它“看起来是旧版本”去要求删 A 的副本。本设计通过“无确认其他持久副本或 Pin 不清理”防丢，但副作用是长期单机离线设备的垃圾回收偏保守（磁盘清理滞后），需要向用户说明“安全优先，暂不清理可能唯一的数据”。
2. **文本 diff3 自动合并无标记冲突 ≠ 语义正确**：两段文字修改落在不同段落、diff3 不报文本冲突，但合起来语义可能矛盾（例如第 1 段写“会议改在周一”，第 3 段写“周一日程已取消”）。文本三方合并只保证“文本行不重叠地合并”，**不保证自然语言语义一致**。同理 JSON 不同字段同时改可能违反跨字段业务约束——因此重要文档自动合并后建议跑一次轻量规则/摘要检查或标“自动合并自离线分支”，不宣称逻辑绝对无误。
3. **大容量外部引用链接不稳定**：`External` 类型或网页来源的原始 URL 随时可能失效或内容变更；虽然系统提供失效巡检和 `web_snapshot` 快照存档建议，但若用户只存 `External` 不抓快照，无法保证以后还能打开原链接内容。
4. **跨设备时钟误差影响 HLC 排序细节**：HLC 用物理时间上限与逻辑计数修正因果，但节点时钟相差数分钟时仍可能让离线并发的先后顺序看起来与用户直觉不符（尤其 `logicalPath` 并发重命名后缀编号顺序）。HLC 能保证因果一致性（不会把已知前序排在后序前），但不能把不同设备的人工墙钟对齐到毫秒级绝对精确。
5. **搜索结果新鲜度与远程正文的延迟差**：Meta-first 同步让文件名/版本秒级可见，但远端新正文尚未拉到本地时，本地全文检索暂时搜不到只存在远端的新内容——搜索引擎只能索引本地已有或可访问正文的副本；检索结果应标注索引覆盖状态或提供“同时远程检索权威节点”的选项（在线时向权威节点发联合查询合并结果，缓解本地未同步全文导致的漏搜）。

---

## 6. 实现依赖

- SQLite（建议 `better-sqlite3` 或等效同步事务绑定用于 Node.js Runtime 主进程——注意其原生模块在 Windows/Linux 有 prebuild，在 Termux Android bionic 需源码编译安装 `python`/`make`/`clang` 支持包，Termux 官方仓库本身也有编译好的 nodejs 与 sqlite 包支持；封装在 Runtime Storage 适配层内，对 Core 只暴露统一接口）。
- BLAKE3 或 SHA-256：首版统一用 Node `crypto` 内置 **SHA-256**（全平台零依赖、硬件加速指令成熟；以后若要大文件更快速哈希可在内部块校验引入 BLAKE3，但 `versionId` 与 `ObjectRef` 哈希算法字段预留前缀 `sha256:` 便于未来算法迁移共存）。
- PIG 统一协议层（任务四）：Data Sync RPC（分块拉取流式接口、桶拉取、提案提交、权威证书验证）与事件订阅（`ManifestCommitted` 走 Outbox/Event System，小增量可直接内嵌事件 payload）。
- Policy Engine 与 Cedar 实体父链模型（任务五）：Namespace 继承与 `aclOverride` 收紧校验；跨 Node 拉取时的令牌验证。
- Energy Core / Calc Core 状态查询（选副本 Node 和后台校验/复制时机时参考电量与供电状态；Energy 未就绪前默认优先选 `powerSource='ac'` 或常开 Profile 节点）。
- 文件提取与解析 Unit（PDF/Office/图片 OCR/音频转写产生文本供 Search Index 消费；以 Unit 插件形式按平台加载，缺失某类解析 Unit 时该类型文件只建文件名/标签/元数据索引并在索引状态如实标注“未提取正文全文”）。

---

## 7. 验收方法

### 7.1 数据模型与读写完整性测试

1. **身份与去重测试**：创建 `objectA` 写入内容 X，再创建 `objectB` 也写入完全相同内容 X → 磁盘上物理 blob 文件只有 1 份（按 `versionId` 计），但 Manifest 中 `objectA` 和 `objectB` 有各自独立 `objectId` 和版本历史；修改 `objectA` 为 Y → `objectA` 的 `objectId` 不变、`headVersionId` 变为 Y 的哈希，历史版本 X 仍可按 Pinned 读取，`objectB` 仍为 X。
2. **改名不断引用测试**：Floating 和 Pinned 分别引用某文件 → 将该文件从 `/inbox/a.md` 移动到 `/papers/物理学/a-final.md` → 原 Floating 和 Pinned `objectId` 引用都能解析到正确对象且内容不变；元数据 `logicalPath` 已更新。
3. **Manifest 桶哈希与防篡改校验**：拉取一个被测试脚本篡改过 1 个字符的桶 JSON → 计算 `bucketHash` 与 `ManifestRoot` 记录不一致 → 拒绝写入本地权威 Manifest 缓存，保留旧有效版本并报校验错误。提交携带旧 `epoch` 的 `ManifestProposal` 给已迁移的新权威 → 返回拒绝并告知当前 `epoch`。

### 7.2 权限与索引隔离测试

4. **ACL 继承与只收紧测试**：Namespace `research` 授权给角色 A → 其中 10 个文件不单独设 ACL，角色 A 全部可读；对其中一个文件设置仅角色 A 和 B 更窄的 Override（如排除角色 A 仅留特定子角色）生效；尝试把私有 `research` 下某文件 Override 成“任何人公开可读”→ 被策略校验拒绝。撤销角色 A 对 Namespace 的读权限 → 立即生效，无需重写 10 个子文件记录。
5. **跨 Namespace 引用不放大测试**：开放文档 A 包含指向私有文档 B 的链接和 `backlinks` → 只有 A 权限、无 B 权限的用户读取 A 正常，但请求 B 正文返回 `PIG_FORBIDDEN`；查询 B 的反向引用列表（谁能看到这条引用）也按 B 权限过滤，不泄露私有标题。
6. **撤权后旧索引不泄密测试**：先把敏感文档写入并建好全文与向量索引 → 搜索敏感关键词能命中 → 撤销测试用户对该 Namespace 的权限（索引尚未重建）→ 用原关键词再搜 → **0 条结果返回**（证明查询时做了实时 ACL 过滤而非直接信索引）。
7. **Blue-Green 索引损坏重建测试**：随机损坏/删除 Search Index 数据库文件 → 重启后 Data Core 权威读写完全正常（零数据丢失）→ 触发重建：构建期间旧索引（若可恢复）或降级元数据检索可用，新索引追平构建期间新增/修改/删除操作后原子切换；若某文件正文只在离线远端导致本地未索引 → 重建报告明确列出该项 `pending_blob_fetch` 而不谎报全量成功。

### 7.3 离线合并、迁移与 GC 安全测试

8. **三方合并分类型测试**（两台 Node 断网各自改同一对象后恢复）：
   - 文本：A 改第 2 行、B 改第 10 行 → 合并结果同时含两处修改且 `conflictStatus='clean'`，版本 DAG 父指针含 ours 和 theirs 两个父；A 和 B 都改第 2 行为不同内容 → 标 `conflicted`，且 `conflictAlternatives` 里两个原始纯净版本均可完整读取、内容一字不差，无静默覆盖。
   - JSON：A 改 `title`、B 改 `dueDate` → 字段级合并两者兼得；同改 `title` → 记录三值冲突不丢值。
   - 二进制（PDF）：两边不同修改 → 两份版本字节完整保留、标 `conflicted`。
   - 删除 vs 修改并发：A 普通删除、B 修改正文 → 默认恢复保留 B 的修改并标记来源冲突通知，不发生无声数据丢失。
9. **权威迁移 fencing 测试**：`memories` 权威从 Node A（`epoch=1`）迁移到 Node B（`epoch=2`）→ 随后模拟恢复处于离线分区的旧权威 Node A（它不知道已迁移，尝试以 `epoch=1` 推送本地离线修改）→ Node B 拒绝旧 `epoch` 并回传新 `epoch` 与权威地址；Node A 自动降级为副本并重新提交合并提案 → 最终权威只有 Node B，且 A 离线期间的修改被合入不丢失。
10. **GC 不误删唯一原件与 Pin 测试**：
    - 构造一个无任何其他副本、只存在本机旧版本历史里的文件，磁盘空间模拟紧张 → GC 运行后该唯一字节仍保留（未确认有外部持久副本不删）；
    - 某历史版本仍被开放文档 Pinned 引用 → GC 不清理该版本；解除引用并过保留期且确认有副本后 GC 才回收；
    - 离线任务持有 `ObjectPin` 的输入 blob → 无论磁盘多满 Cache 清理均跳过该 blob；任务完成释放 Pin 且属于可清理 Cache 后才可清理。
