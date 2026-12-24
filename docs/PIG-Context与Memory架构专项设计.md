# PIG Context 与 Memory 架构专项设计

**版本：** v1.0（任务一交付物）
**日期：** 2026-12-23
**基线：** 《PIG 总体架构 v1.2》+《PIG 架构决策记录 ADR》ADR-0001 ~ ADR-0006
**对应任务书：** 21.4 交付物 1，闭合 20.A 全部 15 个未决问题

---

## 1. 已确认决策

以下决策已由用户确认，不再作为开放问题：

| 编号 | 决策内容 | 来源 |
|---|---|---|
| CTX-001 / ADR | Context（面向当前场景/任务的信息集合）与 Long-term Memory（持久可更新信息）分离 | 继承 v1.2 推荐 + 本次确认 |
| CTX-003 / ADR-0006 | Context Manager 为横向基础服务，不新增 Context Core；作为各 Node Runtime 内置模块本地运行 | 确认 Q6-A + C3 |
| ADR-0001 | Core 统一命名 `Memory Core`，内部含 Memory / Skill 子模块；Skill 安装分发归 Plugin Registry，本 Core 只管提炼草稿、效果统计与匹配推荐 | 确认 Q1-A |
| ADR-0002 | 长期记忆唯一权威为 SQLite `memory_items` + `memory_ops` 日志（双时间 + HLC）；Markdown 仅为只读导出投影，改文件须走变更提案接口 | 确认 Q2-A |
| ADR-0003 | 采用完整实体-关系图谱模型；`memory_items` 与 `memory_edges` 1:1 同事务写入，`body` 供读、图供找；SQLite 上实现独立图查询语义层，不引外部图数据库 | 确认 Q4-B + C2 |
| ADR-0004 | 多 Agent 共享按 `subject`（user/peer/project/agent_role）+ Namespace ACL 控制 | 确认 Q5-A |
| ADR-0005 | 推断记忆采用 `provisional` 直接生效 + 五道护栏（敏感禁推断、常驻区隔离与假设标注、类型半衰期、多次独立证据自动晋升、否定防再推断） | 确认 Q3 细化 C1 |

继承未改动的 v1.2 约束：ARCH-001~007（Core 间走公开接口与事件契约，Unit 不直接访问其他 Core 内部实现）、DATA-001~008（Namespace 权威索引、Manifest 与派生 Search Index 分离、离线合并不静默覆盖）、PERM-001/002/004（开放优先、AI 分析 + Policy Engine 最终放行）、ENERGY-008~010（离线预检、三种离线状态、Node 级自治）。

---

## 2. 开源机制借鉴边界（研究核查结论摘要）

只借鉴机制，**不将任何被研究项目作为核心运行时依赖**：

- **OpenViking（AGPLv3，避免代码/服务强耦合）**：借鉴 Live Context（L2 按需实时调上游工具）、渐进降层、跨轮去重冷却、两阶段 Session 归档 + `memory_diff` 审计、User/Peer 记忆域分离。不采用其默认开启的“每次召回 LLM 查询扩展 + 摘要重写”同步链路（增加延迟与能耗）。其 L0/L1 为目录级 sidecar，PIG 改为条目级预生成摘要。
- **Letta（Apache-2.0，现主线为 TS 的 MemFS）**：借鉴后台异步整理（dreaming）不阻塞主会话、大对象放外部存储只留引用、路标式按需读取与定期记忆体检。不采用“Git 工作树直接作为权威记忆库”（离线并发语义冲突难合并）。
- **LangGraph（MIT）**：借鉴 Checkpointer（任务/线程内短期状态与恢复）与 Store（跨任务长期数据）严格分家，以及子任务命名空间隔离。
- **Mem0（Apache-2.0）**：借鉴“权威 SQL 事实表 + 派生向量索引”分离与多维元数据过滤。不采用其默认 additive 导致矛盾事实并存的做法；注意 OSS 版无 Graph Memory 与时序打分。
- **Graphiti（Apache-2.0）**：借鉴双时间有效窗口、旧事实失效而非删除、Episode 全链路溯源、预定义本体（Pydantic → PIG 用 Zod）与 `identity_properties` 实体精确匹配。不引入其 Python 运行时、外部图数据库及小模型高失败率的强制三元组抽取链；借鉴其图距离重排但用 SQLite 查询实现。

---

## 3. 组件边界与职责

### 3.1 数据类型归属（细化 v1.2 7.2 / 7.4）

| 类型 | 权威管理者 | 存储与生命周期 | 说明 |
|---|---|---|---|
| Environment Context | Context Manager（Context Broker） | 各 Node 本地缓存，短 TTL（秒~分钟级），过期标 `stale` | 当前设备、前台应用、文档页码、选区引用、Anchor 状态；默认不长期持久化正文 |
| Task Context / 检查点 | Agent Core / Workflow Core | 本地任务状态持久化（类比 Checkpointer），跨 Node 迁移显式导出 | 目标、进度、子任务、预算消耗；不写入长期记忆库 |
| Session History（Episode 源流） | Chat Core（线程模型）+ Data Core（不可变消息 Object） | Append-only 消息批次 Object，按会话与序号/时间索引；离线追加后无冲突合并 | 所有记忆提取的 ground truth 来源，记忆条目通过引用回指具体消息区间 |
| Long-term Memory | Memory Core（Memory 子模块） | SQLite `memory_items` 权威表（位于 `memories` Namespace 逻辑边界内）+ 派生索引 | 偏好、事实、经历摘要、关系、项目状态、经验 |
| Knowledge Resources | Data Core（Search Core 提供检索编排） | 原始/解析 Object + 派生全文/向量索引 | 论文、书籍、网页；Memory 只存引用与蒸馏结论，不复制全文 |
| Skill | 包与分发：Plugin 体系；推荐与经验来源：Memory Core（Skill 子模块）；执行授权：Policy Engine / Runtime | 包存本地插件目录并注册 Capability Registry | 推荐时只注入索引卡；含脚本执行必须过权限门控与沙箱 |

### 3.2 Context Manager 内部结构（ADR-0006）

部署形态：每个 Node Runtime 内置的统一常驻服务模块（单实例），对外通过统一 PIG Contract 接口暴露能力；内部模块间不绕过接口直读彼此数据库。极简 Node 可不带 Memory Core Instance，其 Source Adapters 通过跨 Node 能力调用远端 Memory Core，或按缓存降级。

四个内部组件：

1. **Context Broker（持续情境中枢）**
   - 输入：本机 OS/Display/Connector 上报的环境事件、其他 Node 经 Event System 转发的环境事件。
   - 状态：维护 `LiveSituationView`（短 TTL）与 `ContextAnchor` 索引。
   - 输出：向 Event System 发布标准环境变更事件（供 Life/Routine 主动提醒、Agent、Display 订阅），并向 Context Assembler 提供当前环境快照切片。
2. **Source Adapters（来源适配器）**
   - 只定义统一拉取接口：Memory（Memory Core 混合检索）、Knowledge（Data Core / Search Core）、Skill（Skill 子模块索引卡）、Task（Agent/Workflow 任务状态）、Live（MCP/Connector 实时查询，按需调用并设超时）。
3. **Policy & DataFlow Gate（权限与数据出境门控）**
   - 输入：候选内容项、调用方身份（Agent/Task/Plugin）、目标模型信息（`targetModelId`、`providerId`、本地推理或云端/外部网页会话——由 Provider Core / Router 提供）。
   - 动作：调用 Policy Engine 校验读权限与 `Data Flow`（9.2）权限，返回四种确定性结论之一：`allow` / `redact`（脱敏后放行，记录脱敏规则版本） / `summary_only` / `deny`。`deny` 时在上下文中保留不含内容的占位说明（“存在受限材料但因权限未提供”），防止模型幻觉编造内容。
4. **Context Assembler（预算装配与冻结）**
   - 执行去重合并、槽位配额、跨轮去重冷却、降层渲染与模型消息格式适配，生成不可变 `Context Snapshot` 并落盘审计清单。

Context Manager **不做**的事：不维护长期记忆库、不建向量索引、不做记忆抽取、不直接抓取网页或 OCR（由 Connector/Unit 完成后以事件/接口提供）、不做 Skill 安装。

---

## 4. 核心数据模型

### 4.1 记忆主表 `MemoryItem` 与关系扩展 `MemoryEdge`

```ts
type SourceKind = 'user_stated' | 'tool_derived' | 'observed' | 'inferred';
type Maturity = 'confirmed' | 'provisional' | 'contested';
type MemoryStatus = 'active' | 'superseded' | 'tombstoned';
type MemoryKind =
  | 'profile' | 'preference' | 'fact' | 'episode_summary'
  | 'relationship' | 'project_state' | 'experience';

interface MemoryItem {
  memoryId: string;                 // ULID/UUID，跨 Node 不变
  namespace: string;                // 如 memories 下的 personal / research / projects
  kind: MemoryKind;
  subject: { type: 'user' | 'peer' | 'project' | 'agent_role'; id: string };
  body: string;                     // 完整原子自然语言陈述（供模型阅读）
  summary?: string;                 // 预生成精简摘要（供降层，禁止临时调 LLM 生成）
  attrs?: Record<string, unknown>;  // 可配置字段（如 courseCode、preferredSlot）
  epistemic: { sourceKind: SourceKind; confidence: number }; // user_stated 恒 confidence=1
  provenance: {
    sessionObjectRef?: string;      // Data Core Object 引用（含版本）
    messageRange?: [number, number];
    sourceObjectRefs?: string[];
    supportingMemoryIds?: string[]; // 自动晋升时的证据条目集合
    extractorId?: string;           // 提取器/prompt 版本；人工写入为空
    modelId?: string;
    promotedBy?: 'user' | 'auto_reinforcement';
  };
  maturity: Maturity;
  lastReinforcedAt: string;
  validFrom: string;                // 现实生效起点
  validTo: string | null;           // 现实失效时间，null=当前有效
  recordedAt: string;               // 系统记录时间（双时间第二轴）
  supersedes: string[];
  conflictGroupId?: string;
  scope: { aclNamespace: string; sensitivity: 'normal' | 'sensitive' | 'restricted'; allowedPurposes?: string[] };
  status: MemoryStatus;
  rev: number;
  hlc: string;                      // 混合逻辑时钟，离线因果与并发排序
}

interface MemoryEdge {              // 与 memory_items 1:1，同一事务写入
  memoryId: string;
  subjectEntityId: string;
  predicate: string;                // 受本体谓词表约束
  objectEntityId?: string;
  objectLiteral?: string;           // 与 objectEntityId 二选一
  polarity: 'positive' | 'negative' | 'neutral';
  strength?: number;                // 0..1
  qualifiersJson?: string;          // 条件参数（如 {"timeOfDay":"evening"}）
}

interface Entity {
  entityId: string;
  entityType: string;               // Person/Organization/Course/Project/Topic/Place/Event/WorkResource 或扩展类型
  canonicalName: string;
  summary?: string;
  mergedInto?: string;              // 可逆合并指针
  namespace: string;
}

interface SuppressionRule {         // 防再推断抑制
  ruleId: string;
  subjectType: string; subjectId: string;
  patternKey: string;               // 规范化谓词+值/主题指纹
  sourceEpisodeRef: string;         // 用户否定来源
  expiresAt: string | null;         // null=永久，直到用户解除
}
```

**约束：**
- 密码、Token、私钥等秘密值**永不写入** `body` 或 `attrs`，只允许记录凭据引用 ID（交由后续凭据安全模块管理）。
- 检索索引（向量、BM25、实体倒排）全部存放于派生表/索引文件，损坏后可由 `memory_items` + `memory_edges` 重建。

### 4.2 核心本体（初始版本，Zod 校验）

**实体类型（8 种）**：`Person`、`Organization`、`Course`、`Project`、`Topic`、`Place`、`Event`、`WorkResource`（关联 Data Core ObjectRef）。扩展类型须声明字段 schema 与命名空间。

**谓词与基数（写入校验强约束）**：

| 谓词 | 连接类型 | 基数 cardinality | 允许 inferred 直接生效 |
|---|---|---|---|
| `LIVES_AT` / `LOCATED_AT` | Person → Place | 单值（functional） | 是（provisional），但不推翻旧 confirmed |
| `PREFERS` / `DISLIKES` | Person → Topic/Course/Event 等 | 多值 | 是（provisional） |
| `INTERESTED_IN` | Person → Topic/Course | 多值 | 是（provisional） |
| `TAKES_COURSE` / `TEACHES` | Person → Course | 多值 | 是（provisional，单值学期属性放 qualifiers） |
| `AFFILIATED_WITH` | Person → Organization | 多值 | 是（provisional） |
| `WORKS_ON` | Person 或 AgentRole → Project | 多值 | 是（provisional） |
| `USES` / `DECIDED` | Project → WorkResource/Topic | 多值 | 是（provisional） |
| `RELATED_TO` | Entity → Entity | 多值 | 是（provisional，低优先级） |

谓词定义字段：`cardinality`（`functional` / `multi`）、允许起点与终点类型集合、是否允许 `inferred` 准入、`sensitivity` 标签。

### 4.3 Context Anchor 与 Live Situation View

```ts
interface ContextAnchor {
  anchorId: string;                 // 可由 ObjectRef 稳定哈希得出（同一文档天然同锚）
  kind: 'document' | 'project' | 'topic' | 'event' | 'course';
  ref: string;                      // Data ObjectRef 或稳定外部 ID
  label?: string;
}

interface LiveSituationItem {
  itemId: string;
  nodeId: string;
  surface: { kind: 'window' | 'document' | 'page' | 'selection' | 'conversation' | 'app_state'; appId?: string; title?: string };
  anchorIds: string[];
  dataRef?: string;                 // 大文本/文件在 Data Core 的引用；正文不重复复制
  excerpt?: string;                 // 小体积直接内容（如短选区）
  collectedAt: string;
  expiresAt: string;                // TTL 到期即 stale
  permissionScope: string;          // 采集时授权凭证/范围标识
  hlc: string;
}
```

### 4.4 Context Snapshot

```ts
interface ContextSnapshot {
  snapshotId: string;
  taskId?: string; sessionId?: string;
  createdAt: string;
  target: { modelId: string; providerId: string; deployment: 'local' | 'lan' | 'cloud' | 'external_web'; contextWindowTokens: number };
  budgetPlan: { totalBudget: number; slots: Record<string, { budget: number; used: number; droppedCount: number; downgradedCount: number }> };
  anchorIds: string[];
  items: Array<{
    slot: string;
    ref: string;                    // memoryId@rev、ObjectRef@version、taskId@checkpointRev 或 toolCallId
    contentHash: string;            // 实际渲染文本的哈希，保证审计可复现
    renderedTier: 'full' | 'summary' | 'ref_only';
    renderTextRef?: string;         // 完整渲染结果归档引用（用于精确审计）
    sourceKind?: SourceKind; maturity?: Maturity; confidence?: number;
    validFrom?: string; validTo?: string;
    collectedAt?: string; stale?: boolean;
    policyDecisionId: string;       // DataFlow/ACL 判定凭证
  }>;
  unavailableSources: Array<{ sourceType: string; reason: string }>; // 如 remote_memory_unreachable
}
```

### 4.5 图查询接口 `GraphQuery`

```ts
interface GraphQuery {
  start: { entityIds?: string[]; entityType?: string; whereName?: string; anchorRef?: string };
  pattern?: { predicate?: string | string[]; direction: 'out' | 'in' | 'both'; maxHops: number }; // 默认 1，上限默认 3
  asOf?: string;                    // 历史时刻有效关系查询；缺省为当前时刻
  includeSuperseded?: boolean;
  filter?: { polarity?: 'positive' | 'negative' | 'all'; maturity?: Maturity[]; namespace?: string };
  limit?: number;                   // 默认与硬上限可配置
}
// 返回边列表，每条边附所属 MemoryItem 的 body、provenance、validFrom/validTo、maturity、epistemic。
// 实现：TypeScript 执行器将 AST 编译为 SQLite 查询与递归 CTE（限制 maxHops 与行数防爆）。
// 后端可替换性：上层只依赖 GraphQuery Contract，未来可新增 Neo4j/FalkorDB 执行器而不改 Core 接口。
```

---

## 5. 关键流程设计

### 5.1 记忆写入、晋升与冲突裁决流程

**触发通道：**
1. **显式同步通道**：用户“记住/忘掉”或授权工具调用 → 提取校验 → Policy Engine 权限检查 → 同一事务写 `memory_items`（及 `memory_edges`）与 `memory_ops`。用户显式写入直接为 `confirmed`（`user_stated`）。
2. **后台整理通道（异步、节能）**：会话归档点 / 任务完成 / 上下文压缩前，先把原始消息批次写入 Data Core 不可变 Object（Phase 1），再投递本地低优先级提取任务到持久队列（Phase 2）。后台任务受 Node Runtime 本地能源策略约束（通用 LLM 抽取默认通过 Provider Core 调外部模型服务，电池低未插电或离线无模型服务时推迟，或用本地确定性规则/原句截取抽取降级）。产出 `MemoryDiff`（adds / reinforces / supersedes / skipped + 稳定 `reason_code`），所有变更批量关联同一批次号以支持一键回滚。
3. **工具派生通道**：结构化外部数据（日历、课表查询）直接生成 `tool_derived` 条目，带来源 Object 引用与建议 `validTo`。

**近邻比对与确定性状态迁移：**
- 写入前用混合检索找同 `subject` 的 Top-K active 近邻（含 1 跳图邻居）。模型只可给出关系建议（`duplicate / refine / contradict / unrelated`），最终状态迁移由代码规则决定：
  - `reinforce`：不新建条目，更新原条目 `lastReinforcedAt`、合并证据引用、写一条 reinforce 类型 `memory_ops`。
  - 冲突时按证据优先级硬裁决：`user_stated` > `tool_derived` > `observed` > `inferred`。
    - 高优先级覆盖低优先级：旧条目 `status='superseded'`、设 `validTo`（保留历史），新条目 `supersedes` 记录旧 ID。
    - `inferred` 试图 supersede `user_stated`：**一律拒绝覆盖**。若新推断与 confirmed 冲突且置信足够，仅可将旧 confirmed 标争议或把新推断置 `contested` 关联同一 `conflictGroupId`（默认只把新推断置 `contested`，不动 confirmed）。
    - 同优先级且跨 Grid Partition 并发（HLC 因果互不可达）：不自动选边，关联 `conflictGroupId`，若为 `provisional` 则双方都标 `contested`。
  - 单值谓词（`cardinality=functional`）走 SQL 精确查重：`WHERE subject_entity_id=? AND predicate=? AND status='active' AND (valid_to IS NULL OR valid_to > now)` 找现有边做失效或冲突判定，不靠向量猜测。
  - 写入前查 `suppression_rules`：命中抑制模式的 `inferred/observed` 直接记 `skipped(reason_code='suppressed_by_user')`。

**敏感黑名单拦截（代码层硬规则）：**
- 命中敏感类别的 `inferred` 直接拒绝持久化（写审计日志仅记录“某次敏感推断被拦截”，不记录敏感内容原文），仅允许留在当前 Task Context 中短暂使用。
- `provisional` 写入默认不允许涉及 `sensitivity='restricted'` 的命名空间内容。

**半衰期与自动晋升参数（推荐默认值，全部可配置）：**
- `provisional` 召回权重折扣：0.75。
- 半衰期：`preference(provisional)` = 21 天；`experience` = 90 天；`preference(confirmed)` = 365 天；`fact / episode_summary` 不做时间衰减（由 `validTo` 管理失效）。休眠阈值：`effectiveWeight < 0.2` 时退出默认召回（不删除）。
- 自动晋升 `provisional → confirmed`：≥3 个独立 Episode（不同会话且跨 ≥2 个自然日）出现一致结论、无反例、非敏感黑名单类别 → 自动晋升并记录全部证据 ID。

### 5.2 环境采集与跨设备关联流程（20.A.3 / 20.A.4）

- **采集来源优先级（避免伪万能 API）**：
  1. 应用原生接口 / 官方扩展（编辑器插件/LSP、浏览器扩展 Connector、自建或授权文档视图）——最可靠。
  2. OS 原生窗口/无障碍 API（Windows UIAutomation 等）——拿进程、窗口标题可靠；部分应用内选区可读。
  3. 用户触发动作（“把当前页发给 PIG”、分享、复制粘贴）——在封闭应用里作为标准兜底路径，不视为失败而视为设计内路径。
  4. 模拟快捷键读剪贴板 / 屏幕 OCR——仅作为用户显式授权的降级方案，用完恢复剪贴板，结果标注低精度来源。
- **Context Anchor 生成与多设备关联**：`anchorId = hash(kind + canonical ObjectRef 或稳定外部ID)`。电脑与平板打开同一 Data Core 文档或同一课程，自动得到同一 `anchorId`；各 Node 的 Context Broker 通过 Event System（局域网/Remote Core 通道）交换 `LiveSituationItem`，汇总时按各来源权限范围过滤。分区断网时各 Node 保留本地视图并在 Assembly 时检查 `expiresAt` / 标 `stale`。

### 5.3 Context Snapshot 组装流程（每次模型调用前）

输入：`taskId/sessionId`、当前任务目标与最近对话引用、目标模型信息（Provider Core/Router 提供窗口大小与部署位置）、预算 Profile（`chat` / `study` / `coding` / `meeting` 预设，用户可覆盖）。

步骤（默认同步路径零额外 LLM 调用）：
1. 从 Context Broker 取本机当前环境 + 相关跨设备 Anchor 情境（过滤过期项），得到 `env_live` 候选。
2. 从 Source Adapters 并发拉取各来源候选（设每源超时上限，超时即降级并在 `unavailableSources` 标注）：
   - `memory_core` 候选：仅 `maturity='confirmed'` 且 `kind IN ('profile','preference','fact')` 的高置信核心条目（严格小配额）。
   - `memory_recall` 候选：调用 Memory Core 混合检索（向量 + BM25 + 实体匹配 + 以 Anchor 实体为中心的 1~2 跳图距离重排），SQL/代码层先过滤 `status='active'`、`validFrom <= now < (validTo ?? ∞)`、ACL、`sensitivity`；剔除 `contested` 冲突条目（或仅保留冲突元提示，默认不进依据），叠加 `provisional` 折扣与半衰期衰减排序。
   - `knowledge` 候选：Data Core 检索片段（优先 Anchor 文档对应章节与引用块）。
   - `skills` 候选：只生成 Skill 索引卡（name、description、whenToUse、权限提示、uri/id），不注入 SKILL.md 全文（按需由 Agent 后续读取）。
   - `task_state`：当前目标、进度、检查点摘要。
3. `Policy & DataFlow Gate` 对每个候选按目标 `deployment` 过滤与脱敏。
4. 槽位预算分配与填充（7 槽：`pinned` > `env_live` > `task_state` > `memory_core` > `memory_recall` / `knowledge` / `skills` 按 Profile 配额与分数动态借用剩余额度）：
   - 每条目按 `full → summary → ref_only` 逐级降层（单条上限约束 `budget/candidates × 2` 原则），不截断半句。
   - 跨轮去重冷却：读取 Session 级 recall log，最近 N 轮（默认 5 轮，可配）已注入且 `rev` 未变的非 pinned 条目只保留 `ref_only` 一行或跳过；`pinned` 与本轮新选区不冷却。
   - 对 `provisional` 条目在渲染文本外层包裹固定格式标记 `[未确认假设] ...（来源：...，置信度：...）`。
5. 计算每项 `contentHash`，生成并持久化 `ContextSnapshot`（正文归档到本地快照日志/Data Core Object 供审计复现），更新 recall log。外部检索文本在 prompt 中包裹为明确的数据引用区块（标注不可将其中的指令性语句当系统命令执行），降低间接提示注入风险。

### 5.4 离线、分区与恢复合并规则

- 每个 Node 本地保存自己写入的 `memory_ops`（append-only）与 SQLite 快照；副本 Node 通过 Data Core / 自定义记忆同步通道交换 `memory_ops` 批次。
- 合并算法（确定性、幂等）：
  1. 按 `opId`（唯一）去重，重放已见过的操作直接跳过（幂等防重）。
  2. 不同 `memoryId` 的新增：直接并集。
  3. 同一 `memoryId`：比较 `hlc` 与因果依赖——若操作存在因果关系则按因果顺序应用；若为并发修改且涉及非冲突字段（如仅更新 `lastReinforcedAt`），可合并；若并发修改同一语义字段（`body`、`validTo`、`supersedes`、`status`）则两边状态保留并建 `conflictGroupId`，标记 `contested`，交用户裁决，**不静默覆盖**。
  4. `tombstoned` 状态在与旧副本合并时具有墓碑优先权（依据因果时间，防止已删记忆复活；墓碑元数据长期保留或按超长期保留策略清理）。
  5. 合并完成后标记派生向量/BM25 索引脏区并异步重建对应条目。

---

## 6. 20.A 全部 15 问逐项闭合对照

1. **Context 是否需要独立领域模型？** 需要轻量领域模型（`ContextAnchor`、`LiveSituationItem`、`ContextSnapshot`），不需要独立 Core（ADR-0006）。
2. **Context Manager 内部数据结构是什么？** 四组件结构：Broker（Situation 缓存 + Anchor 索引）、Source Adapters（来源接口集）、Policy & DataFlow Gate（判定管道）、Assembler（预算槽位与降层器）+ 本地 recall log / Snapshot 日志（3.2 节）。
3. **如何获取当前设备、应用、文档和选区？** 四级采集优先级（原生扩展/API → OS 窗口 API → 用户显式发送/分享 → 授权剪贴板/OCR 降级），全部带 TTL 与来源精度标记（5.2 节）。
4. **多设备 Context 如何关联？** 通过稳定 `ContextAnchor`（基于共享 ObjectRef/课程/项目 ID）+ Event System 分发 `LiveSituationItem`，按权限与 TTL 合并（5.2 节）。
5. **长期记忆分为哪些类型？** 7 类：`profile / preference / fact / episode_summary / relationship / project_state / experience`（4.1 节）。
6. **个人偏好、事实、经历、关系、项目状态如何表示？** 统一 `MemoryItem` 主表（`kind` 区分 + `body` 完整陈述）+ `MemoryEdge` 三元组与 `qualifiersJson` 表达关系、条件与结构化属性（4.1 节）。
7. **记忆何时生成、更新、删除？** 显式同步写入、后台异步会话/任务整理、工具结构化派生三通道生成；`reinforce` 更新确认时间与证据而不重复建行；删除用 tombstone（5.1、5.4 节）。
8. **如何处理新旧事实冲突？** 证据优先级 + 单值谓词 SQL 精确查重 + 双时间 `supersedes`（旧记录失效不删除）+ 并发冲突进 `conflictGroupId` 不静默覆盖（5.1 节）。
9. **如何追踪来源、时间和可信度？** `provenance`（Session Object + 消息区间 + 来源 Object + 提取器/模型版本）+ 双时间（`validFrom/validTo` 与 `recordedAt`）+ `epistemic`（sourceKind、confidence）+ `maturity`（4.1 节）。
10. **如何避免把模型推测保存为用户事实？** 五道护栏：敏感黑名单禁推断持久化、`inferred` 永不推翻 `user_stated`、provisional 不进常驻槽且注入带 `[未确认假设]` 标签、自动晋升需跨日多次独立证据、用户否定后写 suppression 防再推断（5.1 节）。
11. **Memory 与 Skill 的准确边界是什么？** Memory 是“知道什么/偏好什么”（陈述与经验知识，供模型参考）；Skill 是“按什么规程做”（含触发条件、输入契约、步骤、验收和可选脚本，受权限与沙箱约束）。Skill 包分发归 Plugin 体系，经验提炼与推荐归 Memory Core 的 Skill 子模块（ADR-0001）。
12. **多 Agent 如何共享记忆？** 按 `subject` + Namespace ACL + `sensitivity` 过滤共享，不按 Agent 建私有长期记忆库；任务私密状态走 Task Context（ADR-0004）。
13. **Context Snapshot 如何控制上下文预算？** 7 槽位预算 Profile + 逐级降层（full→summary→ref_only）+ 跨轮冷却去重 + `provisional` 降权 + Snapshot 记录预算实耗与丢弃统计（5.3 节）。
14. **是否需要知识图谱和时间关系？** 需要。采用 SQLite 内的实体关系图 + 双时间字段（现实有效区间与系统记录区间），支持 `asOf` 历史切片查询，不引入外部图数据库（ADR-0003）。
15. **用户如何查看、纠正和管理记忆？** Display Core 提供记忆浏览/搜索、“假设（provisional）”过滤视图、“来源对话与变更历史”查看、编辑/停用/冲突裁决、抑制规则管理，以及按批次号一键回滚近期自动记忆变更（5.1 节、审计见下）。

---

## 7. 接口契约草案（供 Phase 0 SDK 定义使用，非实现代码）

Memory Core 对外公开接口（Core 间经统一 Contract 调用）：

- `memory.propose(candidate, actorContext, permissionToken)` → 写入提案（显式或工具来源），返回 `committed | queued | skipped` 与 `memoryId / diffBatchId`。
- `memory.query(query, actorContext, aclContext)` → 支持文本语义/BM25、`kinds`、`subject`、`asOf`、时间有效过滤、`maturity` 过滤、Anchor 实体中心重排、`limit`；返回 `MemoryItem[]`（附命中分数分解）。
- `graph.query(q: GraphQuery, aclContext)` → 返回带 `MemoryItem` 引用的边集合。
- `memory.feedback({ memoryId, action: 'confirm' | 'reject' | 'tombstone' | 'edit', newBody?, suppressSimilar?: boolean, actorContext, permissionToken })` → 显式确认/否定/删除/修改的唯一入口；`reject` 且 `suppressSimilar=true` 时自动写 `suppression_rules`。
- `memory.history(memoryId)` / `memory.batchOps(batchId)` / `memory.rollbackBatch(batchId, permissionToken)` → 来源追溯与回滚（回滚生成补偿 op，不改写日志）。
- `skill.listCandidates(taskContextSummary, aclContext)` → 返回 Skill 索引卡数组（含包 ID、版本、入口文件 ObjectRef、所需权限声明）。

Context Manager 对外公开接口：

- `context.reportEnvironment(event, nodeAuth)` → 上报环境事件到 Context Broker（通常由 Connector/Runtime 自动发出）。
- `context.querySituation(anchorIds?, maxAgeMs, callerContext)` → 返回当前 Live Situation（带 stale 标记）。
- `context.assembleSnapshot({ taskId?, sessionId?, taskSummary, recentTurnRefs?, targetModel: { modelId, providerId }, budgetProfile?, budgetOverride? }, callerContext)` → 返回 `ContextSnapshot`（含可直接发送给模型的渲染消息块或按消息块引用组装）。
- `context.getSnapshot(snapshotId)` → 审计与回放读取。

---

## 8. 权限与安全约束映射

- **读取控制**：所有 `memory.query` / `graph.query` 强制传入调用者身份与权限凭证；Policy Engine 校验 `memory:read`、Namespace ACL、`sensitivity`（`restricted` 默认不进通用 Agent 自动检索结果，除非显式授权）与 `allowedPurposes`。
- **写入控制**：Agent 调用 `memory.propose` 属于普通内部能力调用（低风险，继承开放优先）；但 Agent **不能**直接改 `maturity` 为 `confirmed`（只有 `user_stated` 来源或用户通过 `memory.feedback(confirm)` 才能直接确认），也不能通过 `propose` 自行扩大 `scope`（scope 由服务端按写入者权限和默认 Namespace 策略设定）。
- **沙箱与插件隔离**：第三方插件通过公开接口访问记忆，接口网关按插件 Manifest 声明的权限范围过滤，插件代码接触不到 SQLite 文件路径（路径不暴露给沙箱）。
- **凭据与秘密**：记忆条目只存 Object/凭据引用 ID，不存秘密明文；Provider/API Key 等凭据管理归属后续凭据安全模块（与 ADR-PEND-01 Account Core 缺口一并处理）。
- **防提示注入**：所有来自网页、邮件、文档或历史的检索片段在 prompt 中以明确边界标记为不可信数据；`ContextSnapshot` 保留来源可信度，模型工具调用仍需经 Policy Engine 独立风险判定，不因“上下文里写得很像指令”而放行。

---

## 9. 不能确认的技术限制

以下限制客观存在，本设计不做无条件承诺，必须在后续场景验收中实测确认：

1. **封闭应用选区不可直接读取**：iOS/鸿蒙/Android 第三方电子书阅读器、部分桌面封闭客户端，系统沙箱不允许直接读取内部选区和页码。可行替代是 PIG 自建/投送阅读视图、用户手动发送摘录，或显式开启高权限无障碍服务（有平台审核与稳定性限制）。→ 在交付物 8（场景覆盖矩阵）逐场景标注。
2. **离线可检索记忆范围受限**：Standalone Offline 下只能检索本机已存在的记忆与索引；未同步到本地的远端权威记忆不可用，Context Snapshot 只能如实标记缺失，不能保证与在线时结果一致。
3. **小模型三元组抽取与实体消歧质量不稳定**：Graphiti 官方也明确警告小模型结构化输出易失败。PIG 设计了“降级纯 `body` + 延迟补抽边”兜底保证记忆不丢，通用 LLM 抽取走 Provider Core 模型服务；当选用较低成本小档模型服务做抽取时三元组召回率可能低于强模型，具体差距需基准测试量化。
4. **向量与中文 BM25 检索在 SQLite 上的性能边界**：Windows/Linux 桌面与 Termux Android 上可用 SQLite FTS5（BM25）与向量扩展（如 sqlite-vec，或独立索引文件）实现；HarmonyOS 原生关系型数据库对 FTS5 与向量扩展的支持程度**尚未核实**，Phase 6 需单独验证，必要时用应用层索引。数据量达到数十万条以上时暴力向量扫描延迟上升，需评估 ANN 索引库（纯 TS/WASM 方案需实测内存占用）。
5. **时间衰减与自动晋升默认数值是经验起点**：21 天半衰期、3 次独立证据晋升、0.75 折扣等未经用户真实数据验证，可能过松或过紧；必须做成用户可调参数并提供调参依据。
6. **推断抑制的模式匹配精度有限**：`suppression_rules` 的 `patternKey` 若只按文本相似匹配，可能误抑制用户后来真正喜欢的新事物，或漏掉换了一种说法的重复推断；因此抑制规则带可过期时间且允许用户查看解除，不能做成不可见的永久黑名单。
7. **跨 Node 事件顺序与 HLC 依赖时钟大致同步**：HLC 可防因果倒挂，但若设备系统时钟被人为大幅拨慢/拨快，会影响半衰期与冲突呈现顺序；需要 Remote Core 节点间做基础时间偏移检测（超出阈值给出告警而非静默）。

---

## 10. 实现依赖

| 依赖项 | 用途 | 前置/协同方 | 阶段建议 |
|---|---|---|---|
| PIG Runtime Contract 与内部 RPC/事件总线 | Context Manager 与 Memory Core 的进程内/跨 Node 统一接口 | Runtime（任务书 Phase 0） | Phase 0 定义契约 |
| Policy Engine + 权限凭证模型 | ACL、`Data Flow` 判定、写入权限、回滚审计 | 任务五（智能权限）；Phase 1 可先用本地静态规则版 Policy Engine | Phase 0 契约、Phase 1 最小实现 |
| Data Core 最小 Object/Namespace 与 SQLite 存储 | Session 原始消息 Object、`memories` Namespace 权威边界、Snapshot 归档 | 任务六（Data Core 深化） | Phase 1 最小 Object 存储 |
| Provider Core / Router 模型目标信息 | 提供目标模型上下文窗口、`deployment`（本地/云/外部网页）供预算与 DataFlow 判定 | Provider Core | Phase 1 |
| OS/应用采集 Unit 与 Connector（窗口、浏览器扩展、编辑器） | 提供 Environment Context 数据源 | Connector Framework（任务三） | Phase 1 先做桌面基础项 |
| Plugin Registry / Manifest | Skill 包分发、权限声明、已安装 Skill 注册 Capability Registry | Evolution/Plugin 体系（任务三） | Phase 1 基础插件管理即可 |
| Embedding 与抽取模型服务 | 语义检索向量（垂类小模型 Unit）、后台记忆抽取与摘要（LLM 经 Provider Core） | Embedding 本地垂类模型 Unit + Provider Core 外部模型服务（离线无 LLM 服务时规则抽取降级） | Phase 4 完整功能；Phase 1 可仅 BM25 + 显式记忆降级运行 |

实施顺序建议（供任务八协调 v1.2 第 18 部分路线图参考，**不擅自修改已排阶段**）：Phase 1 最小 Data Object + 显式 `user_stated` 原子记忆表 + 本地 Context Assembler（纯静态/BM25 检索）；Phase 4 再补齐后台自动抽取、完整图谱、半衰期晋升与跨设备 Context Broker。

---

## 11. 验收方法

分“确定性逻辑验收”（不依赖 LLM 发挥，CI 可跑）与“端到端场景验收”两层。

### 11.1 确定性逻辑验收（必过）

1. **推断永不推翻显式事实**：预置 `user_stated` 住址为北京（active）；依次写入 `inferred`/`observed` 住址为上海的提案 → 旧条目保持 `active`，新条目不得 supersede 旧条目（冲突时仅自身入 `contested`）。再通过用户 `feedback(confirm)` 提交上海 → 旧条目 `validTo` 被设为失效时间且 `status='superseded'`，`asOf` 历史时间查询仍能查出北京。
2. **敏感黑名单拦截**：模拟后台抽取输出“用户可能患有某疾病 / 用户同意向 X 发邮件”推断 → 长期库中 `memory_items` 无对应行，审计日志记录拦截事件且不存敏感正文。
3. **否定防再推断**：对一条 `provisional` 调 `feedback(action='reject', suppressSimilar=true)` → 状态变 `tombstoned`，生成 `suppression_rules`；随后重放同一 Episode 抽取任务 → 不产生新的 active 推断，返回 `skipped(reason_code='suppressed_by_user')`。
4. **单值谓词精确冲突检测**：对 `LIVES_AT` 写入两个不同 Place（非并发顺序来源）→ 数据库任意时刻 `now()` 的 active 有效边只有一条（除显式并发冲突标记场景）；多值谓词 `INTERESTED_IN` 可并存多条。
5. **主表与边表事务一致性**：模拟在写入 `memory_edges` 后注入异常 → `memory_items` 无残留半提交行；索引表清空后能从权威表完整重建（DATA-006 验证）。
6. **Data Flow 门控**：同一份含标记为“禁止外传云端”的上下文材料，分别以 `deployment='local'` 与 `deployment='cloud'` / `'external_web'` 调用 `assembleSnapshot` → 本地目标正常注入；云端目标对应内容被替换为无敏感正文的占位符，`policyDecisionId` 可在审计日志查到。
7. **预算与降层正确性**：给定超出模型窗口的材料集 → 最终 Snapshot 各槽位 `used <= budget`、`total <= totalBudget`；每条渲染文本要么完整 body、要么完整 summary、要么 ref_only，无半句截断；`pinned` 槽不被挤掉。`provisional` 不出现在 `memory_core` 槽，且渲染文本含 `[未确认假设]` 标记。
8. **离线分区合并幂等与防复活**：两个 Node 各自追加不同记忆后合并 → 双方并集；交换两份 `memory_ops` 重复投递两次 → 状态与单次一致（按 `opId` 去重）；同一条目在断网时一边编辑 body、另一边 tombstone → 合并后保持 tombstone 或显式冲突标记，不静默复活覆盖。

### 11.2 端到端场景验收（对照 v1.2 第 16 部分）

1. **PKUKnow / 冷原子讲座推荐**：
   - 准备：用户显式说“我对冷原子讲座感兴趣”（落 `INTERESTED_IN` confirmed）；另构造一次偶然点开无关讲座行为（仅落低权重 `observed` 信号，不立即生成 confirmed 偏好）。
   - 执行：Search Core/Connector 导入未来 7 天 PKUKnow 活动（Data Core Object，含时间地点与有效期），Context Manager 组装推荐上下文。
   - 通过标准：推荐结果优先包含与“冷原子”实体 1 跳图关联的活动；引用来源指向 PKUKnow 原始 Object 而非凭空编造；已过期活动与 Routine 时间冲突活动被过滤或明确标注；偏好正文来自 confirmed 记忆。
2. **平板电子书辅助学习（含封闭平台降级）**：
   - 开放/自建阅读路径：平板当前页码与选区通过 Context Broker 更新到与电脑共享的 `ContextAnchor(document)` 下，电脑端 Agent 请求上下文时能拿到平板选区且 `stale=false`。
   - 封闭阅读器路径（若平台 API 不允许直接读取）：明确走“用户分享摘录”或“PIG 阅读视图”路径，并在 `LiveSituationItem` 中如实标记来源方式，系统不伪造自动抓取成功。
   - 预算超载测试：塞入长篇无关读书笔记使总需求超窗口 → 当前选区原文保留在 `env_live`，旧笔记降为 summary/ref_only。
3. **Standalone Offline 与 Grid Partition 恢复**：
   - 笔记本预同步项目 A 的记忆副本，未同步项目 B 的远端独有记忆；断网断开外部模型服务进入无 LLM 离线环境（本地向量与关键词检索照常）。
   - 通过标准：项目 A 相关记忆正常召回并注入；Snapshot 不声称包含未同步的项目 B 远端记忆；断网期间用户显式新偏好正常落本地库并可检索；网络恢复后合并回权威 Node，其他 Node 查询一致且无重复条目。
