# PIG 协议体系与统一 Contract 设计

**版本：** v1.0（任务四交付物，交付物 5）
**日期：** 2026-12-23
**基线：** PIG 总体架构 v1.2（第 8 部分、PROTO-001~006）+ ADR-0017 ~ ADR-0022（推荐级，自动代定可推翻）

---

## 1. 已确认决策

- PROTO-001（设计目标）：建立 PIG 内部统一 Contract，统一能力描述、身份、事件语义、数据引用、权限、错误与版本兼容。
- PROTO-006（推荐方向）：采用协议 Adapter 兼容外部协议，而不是强制所有功能用单一协议（v1.2 8.2：MCP 不负责所有 Agent 间协调；A2A 不替代所有内部 RPC；AG-UI 不取代 PIG UI；CloudEvents 不负责消息投递和任务调度）。
- 横向基础服务不急于各自独立成 Core（v1.2 8.4）：Protocol Adapter、Event System、Policy Engine、Capability Registry 初期作为 Runtime 横向服务模块部署，独立部署与否由实现阶段性能/隔离需求决定。
- 与任务一/二/三已确认的接口约束衔接：
  - 数据引用统一用 Data Core `ObjectRef`（含版本/哈希），RPC 不重复搬运大文件（DATA-005、任务一 Snapshot）。
  - 事件与记忆溯源带 `traceparent`/因果与权限范围（任务一 provenance、17.3 审计）。
  - 离线任务幂等键、租约 `fencingToken`、`attemptId`、检查点引用是跨 Node 调用的强语义字段（任务二 ADR-0009/0011 相关）。

---

## 2. 推荐设计

### 2.1 协议分层图（逻辑分层与物理承载分离）

```
┌─────────────────────────────────────────────────────────────────────────────┐
│  应用场景 / 外部生态层                                                         │
│  外部 MCP Server    外部独立 Agent (A2A)    兼容 AG-UI 的前端 UI    外部 Event 订阅 │
└─────────┬──────────────────┬──────────────────────┬───────────────────────────┘
          │ MCP (stdio / Streamable HTTP + OAuth2.1)  │ A2A 1.0 (JSON-RPC/REST/SSE) │ AG-UI 1.0 (HTTP+SSE / Protobuf)
          ▼                  ▼                      ▼                           │
┌─────────────────────────────────────────────────────────────────────────────┐
│  L3  Protocol Adapter 层（Runtime 横向服务，非 Core）                           │
│  ├─ MCP Adapter（@modelcontextprotocol/sdk：工具/资源双向映射、OAuth token 走 Vault）│
│  ├─ A2A Adapter（@a2a-js/sdk：AgentCard/Task/contextId 映射、扩展字段与降级告警）   │
│  └─ AG-UI Adapter（@ag-ui/core：8 族事件映射、STATE_SNAPSHOT/DELTA、Interrupt 恢复） │
└─────────────────────────────────┬───────────────────────────────────────────┘
                                  │ 全部转换为统一的 PIG Contract（唯一内部语义权威）
                                  ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│  PIG Core Contract 层（Zod 定义 TS 类型 → 导出 JSON Schema 2020-12）            │
│  ├─ Identity & Auth（NodeId、Principal、能力令牌引用、permitTicket、Policy 上下文） │
│  ├─ Capability Contract（能力描述、发现、调用参数/结果 Schema、流式声明）           │
│  ├─ Task Contract（任务定义、状态机、预算/检查点/租约扩展、取消、中断恢复）           │
│  ├─ Data Reference Contract（ObjectRef、版本 Pin/Floating、Namespace、ACL 引用） │
│  ├─ Event Contract（CloudEvents 1.0 信封 + sequence/namespace/traceparent 扩展） │
│  └─ Error & Stream Contract（统一 PigError 错误码体系、chunkSeq 流分块与断点续传） │
└───────────────┬──────────────────────────────────┬──────────────────────────┘
                │ 逻辑同一接口，物理传输分层           │
                ▼                                  ▼
┌───────────────────────────────┐  ┌──────────────────────────────────────────┐
│  L0 / L1 本机通信层            │  │  L2 Grid 跨 Node 传输层                   │
│  • 同进程调用桥（内存队列）      │  │  • HTTPS / HTTP/2（节点身份 TLS 加密）     │
│  • 本机 IPC：Named Pipe /      │  │  • RPC: POST /v1/rpc/{method}            │
│    Unix Domain Socket          │  │  • 流式: POST /v1/stream/{method} (SSE)  │
│  • 帧格式：长度前缀 JSON/CBOR   │  │  • 控制: cancel / handshake / reconcile │
│  • 共用 CapabilityGateway     │  │  • 每跳本地验签 principalToken 与策略     │
│    （权限、参数校验、超时、审计）│  │  • 断线重连带 lastSeq 增量补差            │
└───────────────────────────────┘  └──────────────────────────────────────────┘

横切支撑（各层共用，不作为独立协议）：
  • Event System：Outbox/Inbox 持久化投递、去重、重试、DLQ（只借 CloudEvents 信封）
  • OpenTelemetry 语义 + W3C traceparent：调用链追踪（默认仅存本地）
```

**为什么不让 A2A 或 MCP 直接充当 L2 内部总线：**
- MCP 假设“客户端—工具服务器”主从调用模型，工具调用无 PIG 的任务租约/能源账本/跨分区对账语义；若拿 MCP 当所有 Node 通信协议，所有非工具消息（状态同步、数据流、权限变更）都得硬塞进 tool call 里，语义扭曲。
- A2A 明确追求 opaque execution（黑盒对等 Agent 协作），不暴露内部记忆/工具结构，也不定义电量预算与 fencing token；而且 A2A 1.0 规范要求不支持未声明能力时报错（如不声明 streaming 调流式接口返回 `UnsupportedOperationError`），这种严格面向外部黑盒 Agent 的规则不适合自己控制的 PIG 节点间紧密协作（自家节点应当共享明确的内部版本协商与全量语义）。

### 2.2 协议映射表（内部 Contract ↔ 外部协议）

| 维度 | PIG 内部 Contract（唯一权威） | MCP（适配工具/资源） | A2A 1.0（适配外部 Agent） | AG-UI 1.0（适配兼容 UI） | CloudEvents 1.0（事件信封） |
|---|---|---|---|---|---|
| **角色定位** | 全系统通用语义核心 | Agent ↔ 工具/资源/提示上下文 | 独立对等 Agent ↔ Agent | 前端应用 ↔ Agent 运行流 | 通用事件描述格式（不含投递） |
| **身份与发现** | `CapabilityDescriptor` + NodeId 公钥指纹 + Platform Profile | `tools/list`、`resources/list`、`prompts/list` | `AgentCard`（`skills`、ordered `supportedInterfaces`、`securitySchemes`、`signatures` JWS） | `Capabilities` / 应用配置的 Agent endpoint | `source` + `type`（反域名，如 `ai.pig.node.battery.low`） |
| **核心调用模型** | `capability.invoke` / `task.submit` / `stream` | `tools/call`、`resources/read` | `SendMessage` / `SendStreamingMessage` / `GetTask` / `CancelTask`（规范层 JSON-RPC 等绑定） | POST `RunInput`（含 threadId/runId/messages/state/tools）→ SSE 事件流 | 信封本身无调用 RPC，映射到 PIG Event 订阅分发 |
| **标识对应** | `taskId`、`sessionId`、`contextSnapshotId` | `requestId`、（工具自管会话） | `taskId` ↔ PIG `taskId`（外部映射表）；`contextId` ↔ PIG `sessionId`（**严格校验匹配**：contextId 与 taskId 不匹配必须拒绝，与 A2A 规范一致） | `threadId` ↔ PIG `sessionId`；`runId` ↔ PIG `agentRunId` | `id` = 确定性幂等事件 ID；`correlationid` ↔ `taskId`/`sessionId`；`subject` ↔ 实体或资源 ID |
| **任务状态映射** | `queued / running / paused_input_required / paused_auth_required / paused_checkpoint / succeeded / failed / cancelled / rejected` | 同步工具返回或 MCP 任务机制（按 SDK 支持可选映射） | `SUBMITTED→queued`、`WORKING→running`、`INPUT_REQUIRED→paused_input_required`、`AUTH_REQUIRED→paused_auth_required`、`COMPLETED→succeeded`、`FAILED→failed`、`CANCELED→cancelled`、`REJECTED→rejected`；`paused_checkpoint` 外部映射为 `WORKING` + metadata 扩展说明（有损降级需 warning） | 由 `RUN_STARTED` / `RUN_FINISHED` / `RUN_ERROR` / `STEP_STARTED` / `STEP_FINISHED` 承载运行生命周期；HITL 中断映射 Interrupt 事件组 | 任务状态变更同时发 `ai.pig.task.state.changed` 事件，不与 RPC 响应混为一谈 |
| **工具/能力暴露** | Capability Registry 统一注册（含权限、平台、Schema） | MCP `tool`（inputSchema JSON Schema 天然契合）→ PIG Capability；PIG Capability → MCP tool 经 Adapter 导出 | A2A `AgentSkill` 只描述“Agent 会做什么”（注意 A2A `skills` ≠ PIG `Skill` 包！映射时记清：A2A Skill → PIG Agent 能力简介，不直接注册成 PIG 可执行 Skill 包） | `tools` 入参声明 + `TOOL_CALL_START/ARGS/END` 事件转发 UI 工具审批/渲染 | 事件携带工具结果 `ObjectRef` |
| **数据与文件** | `ObjectRef`（`pig://ns/id@vHash`），大二进制不走 RPC | MCP `resource_link` / `embedded resource` ↔ `ObjectRef` 转换 | `Part`（file URL/bytes/data）↔ 大文件统一落 Data Core 转 URL/ObjectRef 引用，小文本直接 inline | `messages` 多模态 content parts ↔ ObjectRef URL | `datacontenttype` 建议 `application/json`，大载荷只放 `ObjectRef` 引用 |
| **流式与分块** | `StreamChunk { streamId, chunkSeq, type, payload }` | SDK 的 streamable HTTP 通知/进度 ↔ `StreamChunk` | `SendStreamingMessage` SSE 流（`TaskStatusUpdateEvent`/`ArtifactUpdateEvent`）↔ 状态与产物流 | `TEXT_MESSAGE_START/CONTENT/END`、`TOOL_CALL_START/ARGS/END` ↔ `StreamChunk` 流重组与拆分 | 流不走普通 CloudEvents 洪泛，关键检查点/产物完成才发事件 |
| **权限/鉴权** | Ed25519 能力令牌链 + `permitTicket`（参数哈希绑定） | HTTP：OAuth 2.1（PKCE、RFC8707 `resource`、RFC9728 元数据、`iss` 校验、step-up scope 并集）；stdio：env 凭据（遵守官方授权章节约束） | `AgentCard.securitySchemes`（API Key / OAuth2 / HTTP Auth）+ `securityRequirements`；跨 PIG 外部边界可映射短期 Bearer 令牌 | HTTP Authorization Header / Cookie 会话（由部署 Adapter 处理），不能匿名裸露写接口 | `acl`/`namespace` 扩展字段描述受众范围（只作元数据，不作凭证本身！） |
| **错误处理** | `PigError { code, message, retryable, retryAfterMs?, detailsRef? }` | MCP JSON-RPC error / 工具 `isError:true` 内容 ↔ `PigError`（区分协议错误与工具业务错误） | A2A 标准错误码（`UnsupportedOperationError`、`PushNotificationNotSupportedError`、`ExtendedAgentCardNotConfiguredError` 等按能力声明先检查再调用） | `RUN_ERROR` ↔ `PigError`（保证错误详情非空） | 解析失败不投递业务处理，进入 DLQ 记 `schema_version` |
| **版本兼容** | `contractVersion` + 握手协商 + 无损/有损降级告警规则（ADR-0022） | SDK 自带协议版本协商（initialize） | `AgentCard.version` + 协议接口声明（1.0.0） | 遵循 AG-UI 1.0 兼容规范（添加安全、未知材料存活、降级不发明含义、有损降级必告警） | `specversion: "1.0"` 固定；扩展属性遵循 CloudEvents 扩展命名规范 |

### 2.3 PIG 内部核心 Contract 数据结构

统一信封（所有 L0/L1/L2 通信共用，确保 L0 本地调用未来无缝改为跨进程/跨机器调用）：

```ts
type PigMessageKind = 'request' | 'response' | 'event' | 'stream_chunk' | 'cancel';

interface PigEnvelope<T = unknown> {
  contractVersion: string;          // 如 "1.0.0"
  kind: PigMessageKind;
  messageId: string;                // ULID，单次物理消息唯一
  method?: string;                  // request 必填，如 'memory.query'、'context.assembleSnapshot'
  correlationId: string;            // 关联到 taskId / sessionId / 请求链根 ID
  causationId?: string;             // 触发本条消息的上一消息 messageId（因果链）
  caller: {
    nodeId: string;
    principalType: 'user' | 'agent' | 'plugin' | 'core' | 'connector' | 'system';
    principalId: string;            // 如 agentRoleId、pluginId（反向域名）
  };
  auth: {
    principalToken: string;         // Ed25519 衰减能力令牌（引用或紧凑串；本机可信模块可用短期会话票据句柄）
    permitTicket?: string;          // 单次敏感操作的 ExecutionPermit（任务五定义）
  };
  trace: { traceId: string; spanId: string; parentSpanId?: string }; // 32/16 位 hex，与 W3C traceparent 互通
  deadlineMs?: number;              // 绝对截止建议时间（UTC epoch ms）或超时预算，跨跳传播时转换为剩余预算
  payload: T;
}

interface PigError {
  code:
    | 'PIG_INVALID_ARGUMENT' | 'PIG_UNAUTHENTICATED' | 'PIG_FORBIDDEN' | 'PIG_NOT_FOUND'
    | 'PIG_CAPABILITY_UNAVAILABLE' | 'PIG_PLATFORM_UNSUPPORTED' | 'PIG_RESOURCE_EXHAUSTED'
    | 'PIG_ENERGY_CONSTRAINT' | 'PIG_RATE_LIMITED' | 'PIG_TIMEOUT' | 'PIG_CANCELLED'
    | 'PIG_PRECONDITION_FAILED' | 'PIG_LEASE_LOST' | 'PIG_CONFLICT' | 'PIG_UPSTREAM_ERROR'
    | 'PIG_SCHEMA_MISMATCH' | 'PIG_VERSION_INCOMPATIBLE' | 'PIG_RESYNC_REQUIRED' | 'PIG_INTERNAL';
  message: string;                  // 面向开发者的安全描述（不含秘密）
  retryable: boolean;
  retryAfterMs?: number;
  detailsRef?: string;              // 详细诊断上下文存 Data Core 的引用
  fieldViolations?: Array<{ path: string; reason: string }>;
}
```

能力描述契约（Capability Registry 存储与跨 Node 发布的条目）：

```ts
interface CapabilityDescriptor {
  capabilityId: string;             // 反域名，如 'ai.pig.memory.query'
  version: string;                  // 遵循 SemVer
  owner: { kind: 'core' | 'unit' | 'connector' | 'agent'; id: string };
  providedBy: { nodeId: string; instanceId: string }[]; // 哪些 Node 的实例当前可提供服务
  inputSchema: Record<string, unknown>;   // JSON Schema
  outputSchema: Record<string, unknown>;
  streaming: 'none' | 'server_stream' | 'bidi_optional';
  networkDependency: 'offline_capable' | 'online_optional' | 'online_only';
  requiredPermissions: string[];    // Policy Engine 评估所需权限模板
  resourceHints: { cpuIntensive?: boolean; gpuHint?: boolean; typicalLatencyMs?: number };
  partitionPolicy: 'stateless_repliable' | 'lease_required_side_effect' | 'pinned_to_authority';
}
```

Data 引用统一格式：
- `ObjectRef` 字符串：`pig://<namespace>/<objectId>@v<contentHash前16位>` 为 Pinned（锁定不可变内容版本）；`pig://<namespace>/<objectId>` 为 Floating（解析时返回当前 head 版本并在响应里附带实际解析出的 `resolvedVersion`——**审计与记忆 provenance 必须存解析后的 Pinned 形式**，避免事后追查看的是被改过的最新版！呼应任务一审计要求）。

### 2.4 跨 Node 传输与握手机制

- **握手接口 `GET /v1/handshake`**（需有效配对信任，未配对节点只暴露受限配对端点）：
  - 请求/响应交换：`nodeId`、公钥指纹与 TLS 证书绑定证明（用节点私钥对 `{peerNonce, timestamp, nodeId}` 做 Ed25519 挑战签名，服务端验证防止伪造 nodeId）、`supportedContractMajors`、`preferredMinor`、`encodings`（`["json","cbor"]`）、`maxInlineBytes`、时钟偏移估计（测量 RTT/2 校正 HLC 偏差，配合任务一时间偏移告警）。
  - 会话建立后，后续请求走长连接 HTTP/2 多路复用流（避免每请求 TLS 握手开销，移动端省电）；空闲时保持低频心跳（局域网默认 10~15s，移动网络经 Remote Core 合并心跳防频繁唤醒射频模块耗电——能源友好细节！）。
- **节点发现与连接编排（与 Remote Core 边界）**：协议层只负责“给定目标 `nodeId` 找到当前可达端点 URL 并建安全连接”；发现、NAT 穿透、Tailscale 引导归 Remote Core（可返回多个候选地址：Tailscale 地址、局域网 mDNS 地址，按延迟与在线状态择优，自动故障切换地址但保持同一 `nodeId` 认证不变）。

### 2.5 事件投递、去重、重试与持久化（Event System 实现方案）

1. **发布路径（Transactional Outbox）**：
   - 模块（如 Memory Core 或 Task 服务）在本地 SQLite 事务里同时写 `业务表更新` 与 `event_outbox(eventId, type, subject, payloadJson, sequence, targetTopic, nextAttemptAt, status='pending')`。
   - 提交事务后异步唤醒 Outbox Dispatcher：本地订阅者直接内存派发（同时落已投递游标），远端订阅者按订阅路由表批量发送 `POST /v1/events:ingest`（批次上限 100 条）。
   - 收到接收端 ACK（带接收成功的 `eventId` 列表）后将 Outbox 标记 `delivered`；网络失败或超时按 `(1s, 2s, 4s, 8s...)` + ±20% 抖动重试，超过最大重试（默认 15 次或持续 24 小时）转入 DLQ 表保留现场并发出系统告警（DLQ 本身有上限与磁盘配额保护，防离线数月撑爆磁盘）。
2. **消费路径（Inbox 去重）**：
   - 接收端持久化接收 `event_inbox(eventId PRIMARY KEY, source, sequence, receivedAt)`。
   - 消费处理逻辑与写入去重键在**同一数据库事务**内完成（若业务在另一个库无法同事务，则以 `(consumerId, eventId)` 做幂等处理日志表 + 先写处理占位再执行业务补偿的幂等设计）。
   - 返回 ACK 只对已成功提交去重记录的事件确认，确保发送端不会误以为未处理的事件已消费。
3. **顺序与分区空洞处理**：
   - 全局顺序不保证也不强求；只在 `(source, streamPartition)`（如某个任务 `taskId` 或某个记忆主体）内用 `sequence` 保证严格递增。
   - 消费方发现 `sequence` 跳号（如收到 5，上次是 3，缺 4）→ 暂缓处理 5 或将 4 标记缺口，立即向源拉取 `/v1/events:range?from=4&to=4`（源本地 Outbox 或持久事件日志保留期内补齐）；超过重排窗口（默认 5 秒）仍未补齐则按“允许乱序事件配置”处理或触发状态全量拉取快照对齐（对任务状态永远建议直接拉 `GetTask` 快照兜底）。
   - 断网恢复时订阅者发送 `{ lastAckedSeqBySource }`，源直接推送缺失区间——**支持真正的断点续传，不丢分区期间事件**。

### 2.6 协议 Adapter 详细转换规则

**MCP Adapter（双向）：**
- *入向（PIG 调外部 MCP 工具）*：把远端 MCP Server 的每个 `tool`（name, description, inputSchema）包装成一个 `CapabilityDescriptor`（`capabilityId = mcp.<serverAlias>.<toolName>`），`owner.kind='connector'`。调用时经 PIG Policy Engine 检查（把 MCP `tool` 参数作为 resource/args 上下文），通过后由 MCP Client 发 `tools/call`。返回的 content blocks（text/image/resource）转换：文本拼为结构或保留数组；大文件/resource blob 存 Data Core 换 `ObjectRef`。错误区分协议层 JSON-RPC error 与工具结果 `isError: true`（后者映射 `PIG_UPSTREAM_ERROR` 并保留工具返回的可读错误文本供模型自纠正）。
- *出向（外部 MCP 客户端调 PIG 能力）*：只导出用户/策略明确标记 `exposableViaMcp: true` 的能力，默认空集合。每个导出的 MCP tool 调用都会映射到一个受限 `principal`（MCP 客户端身份）并走完整 Policy Engine 检查与速率限制。绝不因为来自本机 MCP 端口就放行所有内部 Core 方法。

**A2A Adapter：**
- *能力映射*：远端 A2A `AgentCard` 校验其 `signatures`（若提供 JWS 且用户配置了信任钥）与 `supportedInterfaces`（按顺序优先第一个支持的协议绑定）；将 `AgentCard.skills` 映射为 PIG `CapabilityDescriptor`（kind 标注为 `remote_agent_skill`，与内部可执行 Skill 包类型区分，避免 LLM 把它当 SKILL.md 包安装）。
- *调用映射*：PIG 委派任务给外部 A2A Agent → `SendMessage`（带生成的 `contextId` 映射）。本地维护映射表 `externalTaskMap(pigTaskId ↔ a2aTaskId, contextId)`；当 PIG 任务对同一 A2A task 继续发消息时，**同时带上正确的 `taskId` 和 `contextId`**，满足 A2A 规范“两者同时给出必须匹配，否则必须拒绝”的要求。
- *状态与产物*：远端 `INPUT_REQUIRED` / `AUTH_REQUIRED` 转成 PIG 持久中断状态（2.1 ADR-0021），向用户发提问/授权卡片；用户回复作为带同一 `taskId`/`contextId` 的新 `Message` 发回 A2A Agent。远端产物 `Artifact`（Part）含文本的直接提取、含 URL 的转 Data Core `External` Object 引用下载落盘（校验权限与下载体积上限），保证结果不随外部临时链接过期而丢失。

**AG-UI Adapter：**
- *入向（PIG → AG-UI 前端）*：将 Agent 的一次执行映射为一个 AG-UI Run（`RUN_STARTED` → 各步骤 `STEP_STARTED`/`STEP_FINISHED` 或 `TEXT_MESSAGE_*`/`TOOL_CALL_*` → `RUN_FINISHED`/`RUN_ERROR`）。PIG 流分块 `text_delta` 累积映射成 `TEXT_MESSAGE_CONTENT`（附对应 `messageId`），工具调用参数增量映射 `TOOL_CALL_ARGS`。
- *状态同步*：任务结构化状态（进度百分比、步骤列表、预算剩余）映射为 AG-UI `STATE_SNAPSHOT`（首次/重连对齐）与 `STATE_DELTA`（JSON Patch RFC 6902 增量，只 patch 变更路径，省流量）。PIG 独有的“跨设备投送提示/能源调度提示”若前端声明支持对应 custom 事件则走 `CUSTOM`（opt-in）或 `ACTIVITY_SNAPSHOT/DELTA` 卡片，否则按降级规则不干扰主消息流。
- *反向（AG-UI 前端 → PIG）*：接收 `RunInput` 创建 PIG 任务；用户批准某个工具调用/权限申请时，映射为带 `interruptId` 的恢复输入发回 PIG Agent（对应 PIG `paused_*` 状态恢复机制）。

---

## 3. 端到端完整示例（跨设备 + 流式 + 权限传递 + 中断恢复）

**场景**（组合原始场景“平板电子书辅助学习”+“电脑生成平板展示”）：
平板（Node-Pad，`nodeId=node_pad...`）上用户选中一段电子书文字提问“这段话和我们冷原子笔记里的能级分裂有什么关系？”，Memory Core 权威实例和该笔记 Object 在台式机（Node-PC，`nodeId=node_pc...`）上，期望模型为局域网内或云端模型，回答需要流式显示在平板 Display 上；中途平板网络闪断 Wi-Fi 30 秒后重连并恢复流。

### 步骤 1：能力发现与本地组装请求

平板 Context Manager 组装 `ContextSnapshot`（本地环境选区在本地，远程 Memory/Knowledge 通过 PIG Contract 跨 Node 调用 `memory.query` 与 Data Core 拉取）：

```http
POST /v1/rpc/memory.query HTTP/2
Host: node-pc.pig.local:7443
Authorization: PIG-Token <Ed25519签名的衰减能力令牌：允许 principal=agent:study-assistant 对 namespace=memories/research 执行 memory:query，30分钟后过期，aud=node_pc...>
Traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01
Content-Type: application/json

{
  "contractVersion": "1.0.0",
  "kind": "request",
  "messageId": "msg_01J...A1",
  "correlationId": "task_01J...T9",
  "method": "memory.query",
  "caller": { "nodeId": "node_pad...", "principalType": "agent", "principalId": "agent:study-assistant" },
  "auth": { "principalToken": "<同上令牌>" },
  "trace": { "traceId": "4bf92f3577b34da6a3ce929d0e0e4736", "spanId": "00f067aa0ba902b7" },
  "deadlineMs": 1790000015000,
  "payload": {
    "query": "冷原子 能级分裂 与选段公式关联",
    "kinds": ["fact", "experience"],
    "anchorEntityIds": ["ent_topic_cold_atom"],
    "limit": 8,
    "maturity": ["confirmed", "provisional"]
  }
}
```
Node-PC 本地 `CapabilityGateway` 验签令牌 → 本地 Policy Engine 检查 `memory:query` 权限（含 `sensitivity` 过滤）→ Memory Core 执行图+向量检索返回 `MemoryItem[]`（每条带 `body`、`maturity` 和 `ObjectRef@v...` 的 `provenance.sessionObjectRef`）。若某条来源原文要发给外部云端模型，在后续组装时还会过 `DataFlow` 门控。

### 步骤 2：流式提交 Agent 任务（SSE）

平板向 Node-PC 的 Agent Core（或本地 Agent Core 调用远端 Memory 后自行执行，本例演示任务跑在算力充足的 Node-PC 上、结果投送回平板）发流式调用：

```http
POST /v1/stream/agent.run HTTP/2
Content-Type: application/json
Accept: text/event-stream

{
  "contractVersion": "1.0.0",
  "kind": "request",
  "messageId": "msg_01J...B2",
  "correlationId": "task_01J...U1",
  "caller": { "nodeId": "node_pad...", "principalType": "user", "principalId": "user:owner" },
  "auth": { "principalToken": "<令牌：允许在PC上运行任务、读research与授权Memory、预算maxTokens=4000>" },
  "trace": { "traceId": "aa17...", "spanId": "b001..." },
  "payload": {
    "goal": "解释选中物理段落与冷原子能级分裂的关系",
    "contextSnapshotRef": "pig://research/snapshots@sha256:9ab2...",
    "budgets": { "maxTokens": 4000, "maxSteps": 8 },
    "permissions": ["memory:read", "object:read:research"]
  }
}
```

服务端返回 `200 Content-Type: text/event-stream`，每个分块是一条 PIG `stream_chunk`（同时也是 AG-UI Adapter 转成 AG-UI 事件的来源）：

```
id: task_01J...U1:attempt1:1
event: pig.chunk
data: {"streamId":"task_01J...U1:attempt1","chunkSeq":1,"type":"progress","payload":{"stage":"context_ready","snapshotId":"snap_01"}} 

id: task_01J...U1:attempt1:2
event: pig.chunk
data: {"streamId":"task_01J...U1:attempt1","chunkSeq":2,"type":"text_delta","payload":{"messageId":"m1","delta":"这段公式描述的是二能级原子在外场下的"}} 

id: task_01J...U1:attempt1:3
event: pig.chunk
data: {"streamId":"task_01J...U1:attempt1","chunkSeq":3,"type":"text_delta","payload":{"messageId":"m1","delta":"缀饰态能级移动……"}} 
```

同时 PC 本地 Outbox 发出事件（供其他订阅者如手机通知、日志看板消费）：

```json
{
  "specversion": "1.0",
  "id": "task_01J...U1-step-1-completed",
  "source": "pig://node/node_pc.../core/agent",
  "type": "ai.pig.task.step.completed",
  "subject": "task_01J...U1",
  "time": "2026-12-23T10:15:02.312Z",
  "datacontenttype": "application/json",
  "traceparent": "00-aa17...-b001...-01",
  "sequence": 1042,
  "correlationid": "task_01J...U1",
  "namespace": "projects/physics",
  "data": { "stepIndex": 1, "taskId": "task_01J...U1", "checkpointRef": "pig://archive/checkpoints@sha256:c11e..." }
}
```

### 步骤 3：中途权限中断（高风险步骤需用户确认）

假设 Agent 下一步想把生成的物理笔记摘要发到一个外部共享文档（`external_side_effect` 且向第三方发送数据）。Agent 不能直接调 Connector，而是发起策略检查 → Policy Engine 判定“中高风险且当前授权为 Session 内未包含外发外部文档” → 返回需要用户授权：
- 任务状态原子变为 `paused_input_required`（本地 SQLite 落盘），流中发送控制块 `chunkSeq=4, type='interrupt', payload={ interruptId:'int_01', reason:'need_permission', permissionRequest: { capability:'doc.write', target:'external-site.example', summary:'创建一篇包含物理推导摘要的公开协作文档', riskFactors:['数据外发到第三方'] } }`，并关闭当前 SSE 流（`end` 标明 `status='interrupted'`）。
- 平板 Display 收到该事件渲染确认卡片。用户在平板上点“允许一次” → Policy Engine 签发单次 `ExecutionPermit`（绑定目标 URL 与内容摘要哈希），Agent 通过新请求携带 `{ taskId, interruptId:'int_01', userDecision:'approve_once', permitTicket }` 恢复执行。因为中断状态已持久化在 SQLite，**就算这 30 秒里 PC 上的 Runtime 重启了，恢复请求依然能找到任务现场继续跑**。

### 步骤 4：流闪断重连恢复

假设在收到 `chunkSeq=3` 后平板 Wi-Fi 断开：
- PC 端检测流断开，**不会自动取消任务**（任务仍可继续完成或跑至下一个检查点，除非任务配置了 `abortOnDisconnect: true`；默认后台任务继续，交互轻任务可配置取消省能）。
- 30 秒后平板重连，重新与 PC 握手并调用 `POST /v1/rpc/task.resumeStream`：

```json
{ "taskId": "task_01J...U1", "attemptId": "attempt1", "streamId": "task_01J...U1:attempt1", "lastReceivedChunkSeq": 3 }
```
- PC 本地流缓冲（或持久化任务事件日志）里还有 `chunkSeq=4,5...` → 从 `chunkSeq=4` 继续推送（SSE `id` 单调递增，客户端按 `chunkSeq` 去重忽略重复块）。
- 若任务在这 30 秒里已跑完：直接返回 `status='succeeded'` 加缺失的尾部块和最终 `artifactRef`（结果笔记已存为 Data Core `ObjectRef`），平板一次性补齐显示，无需重跑模型、不重复消耗 Token！

---

## 4. 20.C 六问闭合对照

1. **哪些协议直接采用，哪些仅适配？** 直接采用：CloudEvents 1.0 信封字段（内部事件基础）与 W3C `traceparent`/OTel 追踪上下文；通过官方客户端 SDK 直接对接：MCP（仅工具/资源层适配接口处用 `@modelcontextprotocol/sdk`）；边界适配（内部核心 Contract 之外仅作外部适配器）：A2A 1.0（外部对等 Agent 协作）与 AG-UI 1.0（兼容外部 UI 前端），内部 Node 间走 PIG Native Contract（ADR-0018）。
2. **Node 内部调用和跨 Node 调用是否分离？** **逻辑接口 Contract 统一，物理传输与网关分层**：Node 内（L0 内存桥/Worker 消息）与本机跨进程（L1 Named Pipe/UDS）与跨 Node（L2 HTTP/2 + SSE）共用 `PigEnvelope` 与同一 `CapabilityGateway` 权限/校验/审计拦截器；L3 外部协议走独立 Adapter（ADR-0017）。分离的是传输通道和信任边界，不是接口语义，避免写两套业务代码。
3. **事件投递、去重、重试和持久化如何实现？** SQLite Transactional Outbox 保证业务与事件同生共死；后台投递器批量推送 + 指数退避抖动重试 + DLQ；Inbox 去重表同事务记录已消费 `eventId`；`source+sequence` 单调序列支持断线拉缺失区间补洞；本地热保留默认 7 天可配，长期证据走 Data Core（ADR-0020、2.5 节）。
4. **多协议如何映射身份和权限？** 内部每跳都验证 Ed25519 衰减能力令牌（`aud` 绑定目标 Node/服务，权限单调衰减）与执行票；MCP HTTP 侧严格按官方 OAuth 2.1（PKCE、RFC8707 audience 绑定、RFC9728 发现、`iss` 校验、step-up scope 并集）把 token 存 Vault 后换取调用；A2A 按 `AgentCard.securitySchemes` 配外部凭据；AG-UI 在 HTTP 边缘鉴权后映射为 PIG principal（绝不把外部原始 OAuth token 透传给不可信插件子进程）。
5. **任务状态如何同步？** 事件增量（CloudEvents 状态变更）+ 流式分块（`chunkSeq`）为主，客户端断线重连带 `lastReceivedChunkSeq` / `lastAckedSeq` 增量拉差，超出缓冲窗口返回 `PIG_RESYNC_REQUIRED` 拉 `GetTask` 权威快照对齐；持久中断（input/auth required）落 SQLite 支持跨进程重启恢复（ADR-0021、步骤 3/4 示例）。
6. **协议版本如何兼容？** 握手协商 `supportedContractMajors/preferredMinor/encodings/maxInlineBytes`；主版本不同拒绝直连除非专用桥接；同主版本内新增可选字段安全忽略、关键语义必须在主字段、枚举采用开放字符串；向旧版降级区分无损静默与有损必带 `downgradeWarnings` 且禁止伪造值，安全/租约关键语义缺失时拒绝降级执行（ADR-0022）。

---

## 5. 待议事项

1. **跨 Node RPC 编码默认 JSON 还是默认 CBOR**：JSON 可读性/调试最好，CBOR 更省流量（尤其电池和窄带移动网络）。建议默认 JSON 保持 Phase 1 简单，握手保留 `cbor` 选项在移动端窄带场景开启；需在真实移动链路上测一次体积差再定默认值。
2. **双向流式 `/v1/ws` 是否纳入 Phase 2 必备**：基础版 HTTP/2 POST + SSE 已能覆盖任务下发与流式输出、取消与中断恢复；全双工 `/v1/ws`（高频小控制帧如实时音频/语音流、双向取消）对后续语音交互（Pet 语音聊天）很有价值，建议作为 Phase 2 可选项、语音功能前补齐。
3. **节点配对信任的用户体验细节**：SAS 6 位数字配对码在小型 Grid（家庭几台设备）最实用；若未来支持临时访客设备/一次性沙箱设备，可考虑限时邀请链接 + 限定权限预授权证书（归属任务五能力令牌策略）。
4. **Event System 是否独立部署**：建议 Phase 1/2 作为 Runtime 内置模块（基于本地 SQLite），不为它单独维护消息队列集群（符合 v1.2 非目标“不为分布式引入不必要复杂集群系统”）；当某个 Grid 节点数 >20 或吞吐成为瓶颈再评估专用消息代理适配器。

---

## 6. 不能确认的技术限制

1. **网络分区期间无法保证实时跨分区流与实时权限吊销**：分区期间对端不可达，在线检查令牌吊销列表不可能完成。缓解靠“令牌短 TTL（如默认 15 分钟~1 小时，高敏权限更短）+ 本地缓存吊销列表在分区前已同步的部分 + 分区期间副作用租约约束（ADR-0009）”，但不能保证“刚在 A 设备点了撤销，处于断联分区的 B 设备 1 秒内立即停止手里已发出的只读计算”。撤销对正在执行的远端任务需要发送 `cancel` 尽力送达并在恢复后强制终止。
2. **SSE 跨中间代理/校园网网关的空闲超时**：部分校园网或 NAT 网关会在 60 秒左右切断无数据的 HTTP 长连接。SSE 流协议必须每 15~20 秒发送心跳注释帧（`: ping\n\n`）保活，客户端对“超过心跳阈值未收到字节”要主动重连；即便如此，校园网防火墙若限制入站连接，跨网段流需依赖 Tailscale/反向连接（由发起方主动外连服务端模式，Remote Core 解决可达性，协议层统一支持“反向通道注册”）。
3. **ArkTS / 鸿蒙网络库对 HTTP/2 SSE 与 UDS 的兼容性未实测**：不同鸿蒙 API 版本 `@ohos.net.http` 或 socket 接口对自定义 HTTP/2 帧和 SSE 流式读取的支持粒度（如是否强制缓冲完整响应）需在任务六真机验证。若某平台系统 HTTP 客户端不支持流式分块回调，降级用其原生 TCP socket/TLS 接口自行实现 HTTP/1.1 chunked 或帧流解析。
4. **外部协议版本漂移**：MCP、A2A、AG-UI 都在快速演进（AG-UI 已有 0.x → 1.0 迁移；MCP 规范近月仍在增加授权扩展）。Adapter 层必须用官方 SDK 的锁定主版本依赖 + 契约测试矩阵跟进升级，不能假设外部规范字段永久不变。特别是 MCP 文档提到 Dynamic Client Registration（DCR）部分草案机制处于演进状态，OAuth 客户端注册策略需按目标 MCP Server 实际支持方式适配。

---

## 7. 实现依赖

- Node 原生模块：`crypto`（Ed25519 签名验签、随机数）、`http2`、`tls`、`net`（UDS/Named Pipe）、`worker_threads`（WASM 沙箱宿主隔离）；无需重型原生编译依赖即可实现基础通信层（利于 Termux 与跨平台打包）。
- Schema 与契约工具：Zod（定义 TS 类型）+ JSON Schema 导出器，配合 CI 契约 diff 检查（禁止同 major 内破坏性改字段类型/删除必填路径）。
- 官方外部 SDK（按需可选安装，Adapter 隔离）：`@modelcontextprotocol/sdk`（MIT）、`@a2a-js/sdk`（Apache-2.0）、`@ag-ui/core` 与 `@ag-ui/encoder`（MIT）。安装包时只打包用到的 Adapter，不强迫无外部互操作需求的极简 Node 安装全部 SDK。
- Data Core（提供 `ObjectRef` 流式分块读写与哈希校验接口）与 Policy Engine（任务五，接收 `principalToken` 和 `permitTicket` 做每跳放行决策）。
- Remote Core（地址簿、NAT/Tailscale 可达性端点列表、节点配对公钥存储 Trust Store 的底层 KV 安全存储）。
- 本地 SQLite 数据库访问层（Outbox/Inbox/流缓冲/任务持久化共用基础设施）。

---

## 8. 验收方法

### 8.1 契约与映射测试（CI 自动）

1. **Schema 同源一致性**：CI 从 TS Zod 定义导出 JSON Schema，验证 MCP `tools/list` 导出的 inputSchema 与 PIG Capability 的 `inputSchema` 完全等价（无字段丢失或类型变窄）；检查每个 `PigEnvelope` 序列化/反序列化往返一致。
2. **A2A 状态与 contextId 映射测试**：覆盖全部 8 种 `TaskState` 映射断言；模拟客户端传不匹配 `contextId` 与 `taskId` → 系统按规范返回拒绝错误而不静默改写 `contextId`；模拟远端 `AgentCard.capabilities.streaming=false` → 调用流式接口前先被 Adapter 拦截报能力不支持，不盲发请求吃远端错误。
3. **AG-UI 兼容与降级测试**：将 PIG 任务流转换为 AG-UI 事件流，用 `@ag-ui/core` schema 验证每个事件合法；模拟旧前端不认识某扩展 → 主消息文本与 `RUN_FINISHED` 结果不受影响（满足“关键结果必须在主字段”）；构造一次有损降级 → 响应元数据必含 `downgradeWarnings` 且审计有记录；构造“旧节点不支持 fencing 但任务需副作用” → 返回拒绝错误而非静默降级。

### 8.2 可靠性与故障注入测试

4. **Outbox 防丢**：在写业务状态与事件到 SQLite 事务提交后、网络发送前立刻 kill 进程 → 重启后 Outbox Dispatcher 扫描 `pending` 记录把事件补发出去，远端最终收到（不丢）。
5. **Inbox 幂等去重**：网络模拟让同一 `eventId` 重复投递 5 次（包括接收端已提交业务事务但 ACK 在网络中丢失的情况）→ 接收端业务计数器只增加 1 次，其余 4 次正常返回 ACK 但不重复执行业务逻辑。
6. **顺序缺口补齐**：让事件序列 1, 2, 4, 3 乱序到达 → 消费方通过空洞检测拉取或重排缓冲得到正确序列 1,2,3,4；模拟事件 3 永久延迟超过重排窗口 → 触发对任务状态的全量 `GetTask` 快照对齐，最终状态与源一致。
7. **流断线续传不重复不丢块**：客户端收到 `chunkSeq=1..5` 后断开 TCP，期间服务端继续产出 6..12 并完成 → 客户端用 `lastReceivedChunkSeq=5` 重连 → 收到 6..12 且最终文本拼接与无断网基线完全一致，模型未被重复调用（服务端 LLM 调用次数记录=1）。
8. **权限每跳验证与篡改拦截**：修改 `PigEnvelope` 中 `payload` 字段（如改大查询条数）而不换 `permitTicket` → 中间转发跳和目标跳执行前均因参数哈希不匹配拒绝执行（防中间人或 AI 改参数）；过期 `principalToken`、错误 `aud`（令牌是签发给 Node B 的却发给 Node C）一律返回 `PIG_UNAUTHENTICATED` / `PIG_FORBIDDEN`。
9. **大对象不内联测试**：提交含 5MB 结果的响应 → RPC 主响应体尺寸 ≤ 256KB（只含 `ObjectRef` 和元数据），客户端通过 Data Core 分块拉取 5MB 内容并校验 SHA-256 一致；断点续传下载到 60% 断网再继续，哈希仍匹配。

### 8.3 端到端跨协议演示验收

10. 运行第 3 节完整场景（平板提问 → 跨 Node 查 PC 记忆 → PC 流式推理回传 → 高风险外发中断请求平板确认 → 确认后单次授权放行 → 中途 Wi-Fi 断 30 秒重连续传 → 完成并在平板 Display 展示）：全程 `traceId` 一致，能在本地追踪视图看到平板请求、PC 记忆查询、模型调用、Policy 放行与确认、Data Core 存结果的完整调用链；使用 AG-UI 兼容前端连 AG-UI Adapter 端点时也能正常收到文本流、中断卡片和最终完成状态。
