# 07 — 执行编排（workflow/agent/routine/display）、扩展（connector/evolution）与 Runtime（含子进程 Unit Host、ModelStore、PackageManager、离线预检、HTTP API）实现规格

## 1. `@pig/workflow-core`（`packages/workflow-core/src/`）

### 1.1 职责与表结构
- 9 态对外状态：`queued | running | paused_checkpoint | paused_input_required | paused_auth_required | succeeded | failed | cancelled | rejected`；内部状态可含 `created, preflight, scheduled, retrying, waiting_partition, reconciling`，对外统一映射到这 9 态之一（存 `status` 用规范 9 态，内部细状态放 `phase` 列）。
- SQLite 迁移（`runtime.db`，版本号 6000~6099）：
  - `wf_tasks(task_id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL, fencing_token INTEGER NOT NULL DEFAULT 1, goal TEXT NOT NULL, status TEXT NOT NULL, phase TEXT, origin_principal TEXT, assigned_agent_id TEXT, assigned_node_id TEXT, priority INTEGER DEFAULT 50, priority_auto_task INTEGER DEFAULT 0, deadline TEXT, latest_start_time TEXT, offline_requirement TEXT DEFAULT 'online_required', network_dependency TEXT, permit_ticket_ref TEXT, checkpoint_support TEXT DEFAULT 'step', checkpoint_ref TEXT, input_refs_json TEXT DEFAULT '[]', budgets_json TEXT DEFAULT '{}', result_ref TEXT, result_json TEXT, error_json TEXT, lease_holder TEXT, lease_expires_at INTEGER, cancel_requested INTEGER DEFAULT 0, deferred_reason TEXT, dag_json TEXT NOT NULL, context_json TEXT DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`
  - `wf_steps(task_id TEXT NOT NULL, step_index INTEGER NOT NULL, step_id TEXT NOT NULL, title TEXT, kind TEXT, capability_id TEXT, status TEXT NOT NULL, input_json TEXT, output_ref TEXT, output_json TEXT, error_json TEXT, attempt_count INTEGER DEFAULT 0, side_effect_class TEXT DEFAULT 'readonly', idempotency_key TEXT, fencing_token INTEGER, started_at TEXT, finished_at TEXT, PRIMARY KEY(task_id, step_index))`
  - `wf_ops(seq INTEGER PRIMARY KEY AUTOINCREMENT, op_id TEXT NOT NULL UNIQUE, task_id TEXT NOT NULL, kind TEXT NOT NULL, payload_json TEXT NOT NULL, hlc TEXT NOT NULL, created_at TEXT NOT NULL)`（事件/任务操作日志，供分区对账重放）
  - `wf_leases(task_id TEXT PRIMARY KEY, holder_node_id TEXT NOT NULL, lease_epoch INTEGER NOT NULL, fencing_token INTEGER NOT NULL, expires_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`
- 类型 `WorkflowStepSpec`：`{ stepId, title?, kind: 'capability'|'llm'|'transform'|'approval'|'parallel'|'condition'|'subgraph', capabilityId?, input?: unknown | ((ctx: { outputs: Record<string, unknown>; input: any; stepResults: Record<number, any>; params: any }) => any), dependsOn?: number[]（前序 stepIndex 数组，默认前一步）, sideEffectClass?: 'readonly'|'pure_local'|'side_effect', retry?: { maxAttempts?: number; backoffMs?: number }, timeoutMs?: number, requiresModel?: boolean, optionalOfflineSkip?: boolean, params?: Record<string, unknown> }`。
- `WorkflowSpec`：`{ workflowId?, name?, version?, steps: WorkflowStepSpec[], description? }`。

### 1.2 `WorkflowEngine` 类 API
`constructor(opts: { db: SqliteDb; gateway: CapabilityGatewayLike; policy?: any; events?: { publish: (e: any, opts?: any) => any }; provider?: any; nodeId: string; dataCore?: any })`（若未传 `db` 自建临时目录 `workflow.db`；把事务与 Gateway 调用严格分开）。
方法：
- `createTask(input: { goal: string; dag: WorkflowSpec | WorkflowStepSpec[]; taskId?: string; input?: any; priority?: number; deadline?: string; offlineRequirement?: string; budgets?: any; checkpointSupport?: string; originPrincipal?: string; inputRefs?: string[] }): string`（生成 `taskId`、`attemptId = 'attempt_1'`、`fencing_token = 1`；dag 归一为数组存 `dag_json`；创建全部 `wf_steps` 初始 `queued` 或 `pending`，写 `wf_ops` `task.created`，返回 `taskId`）。
- `getTask(taskId)`（返回完整任务行解析对象，含 `status` 规范 9 态、`steps` 数组、`leaseEpoch` 等）与 `listTasks(filter?: { status? })`。
- `claimLease(taskId, holderNodeId, ttlMs = 90_000): { fencingToken: number; leaseEpoch: number; expiresAt: number }`：同步 tx 内若当前租约未过期且 holder 不同则抛 `PIG_LEASE_LOST`；否则 `lease_epoch+1`、`fencing_token+1`、更新 `expires_at = now + ttlMs`，返回新 fencing token。
- `renewLease(taskId, holderNodeId, fencingToken, ttlMs = 90_000): boolean`：仅当当前 holder 与 fencing_token 匹配且未过期才延长 `expires_at`，返回是否成功；旧 `fencingToken` 一律拒绝并抛 `PIG_LEASE_LOST`。
- `assertFencing(taskId, fencingToken): void`：token 不等于当前 `wf_tasks.fencing_token` 抛 `PIG_LEASE_LOST`。
- `async executeTask(taskId, opts?: { fencingToken?: number; signal?: AbortSignal; caller?: any; inputs?: any }): Promise<WorkflowRunResult>`：
  - 有副作用（`sideEffectClass === 'side_effect'`）或 DAG 标记 lease 的 DAG 执行前 `claimLease`（未显式传 fencingToken 时自动领取当前有效 fencingToken）；`executeTask` 在租约失配时抛 `PIG_LEASE_LOST`（分区防重测试必验）。
  - 幂等恢复：已 `succeeded` 的步骤**不重复执行**（直接读 `output_json` 填入上下文 `outputs`）；从最近未完成步骤继续。执行前把任务状态置 `running`（写 `wf_ops` 并发 `ai.pig.task.state.changed` 事件）。
  - 按拓扑序执行 steps（串行拓扑执行即可，同层无依赖可并发 Promise.all 最多 4 个——首版串行拓扑执行最稳且易控预算/顺序，遇无依赖步骤顺序按 `stepIndex`）。每步：
    - 若任务 `cancel_requested=1` 或外部 signal abort → 保存检查点，状态转 `cancelled`（或 `paused_checkpoint` 若可恢复取消，统一 `cancelled`）并发事件返回。
    - 计算 input：若 `step.input` 是函数调用 `step.input({ outputs, input: runInput, stepResults, params: step.params })`；若静态对象支持模板字符串 `${step0.text}` / `${steps.0.output}` 变量插值替换（简单实用，文档说明）。
    - `kind === 'approval'`：转 `paused_input_required`（发 `interrupt` StreamChunk：`type='interrupt'`, `payload={ interruptId, reason:'need_permission', permissionRequest:{...} }`），持久化 `context_json` 中的 `interruptId` 与当前 stepIndex 后返回挂起结果（不阻塞进程死等）。
    - `kind === 'llm'` 或 `step.requiresModel`：通过注入 `provider`（若有）或 `gateway.invoke('ai.pig.llm.complete', ...)` 调外部模型；**捕获 `code === 'PIG_CAPABILITY_UNAVAILABLE'`**：将步骤标 `status='queued', error_json={ code, deferred: true }`、任务状态转 **`paused_checkpoint`**，`deferred_reason = 'no_available_model_provider'`，保存检查点（`checkpoint_ref` 与已完成步骤持久结果），返回 `{ status: 'paused_checkpoint', deferredReason: 'no_available_model_provider', ... }`——**绝不伪造 LLM 输出、绝不下载本地 LLM**。若 `step.optionalOfflineSkip` 且离线可跳过，可标 `skipped` 并写警告。
    - `kind === 'transform'`：执行纯本地确定性转换（支持 `step.transform` 预定义名称如 `'json.stringify'`、`'template'`（把 params.template 中的 `{{inputs...}}` 替换）或注册的内置纯函数表，**不用 eval/Function 跑不可信代码**）。
    - `kind === 'capability'`（或默认）：先过 `policy.authorize`（若注入 policy）：若决策为 `require_approval` → 持久化挂起为 **`paused_input_required`** 并发 interrupt 块（含 capability、目标、风险原因）；`forbid` → 步骤失败，任务转 `failed`（或 `rejected` 权限拒绝用 `failed` + `PIG_FORBIDDEN`）；`auto_allow/policy_allow` → 调 `gateway.invoke(step.capabilityId, input, { signal, caller, permitTicket: ... })`。
    - 步骤重试：错误 `retryable === true` 且属于 transient（默认最多 `step.retry?.maxAttempts ?? 2` 次，退避 `backoffMs * 2^k` 加抖动），`resource_energy` 类错误（`PIG_ENERGY_CONSTRAINT`）转 `paused_checkpoint`；`fatal`/非重试 → 标步骤 `failed`，任务 `failed`，写 `error_json`。
    - 步骤成功后先落 `wf_steps`（`output_json`、`output_ref`（若注入 `dataCore.putBlob` 且输出较大或常规将 JSON 存为 checkpoint/blob 版本，`output_ref` 可为 `ObjectRef`）、`status='succeeded'`）并更新 `checkpoint_ref` 与 `context_json` 的 `lastCompletedStepIndex`，再推进下一步（崩溃恢复只到最近落盘步骤）。
  - 全部步骤成功：状态 `succeeded`，`result_json` 存最后输出或 `{ outputs }`，`result_ref` 若有则填，发完成事件，返回 `WorkflowRunResult`（`{ taskId, attemptId, status, result?, outputs, resultRef?, deferredReason? }`）。
- `resumeTask(taskId, opts?: { interruptId?: string; userDecision?: string; permitTicket?: string; params?: Record<string, unknown> })`：
  - 对 `paused_input_required` / `paused_auth_required`：校验 `interruptId` 匹配当前挂起 interrupt（若提供）；`userDecision === 'approve_once'` 且传入 `permitTicket` 时验证执行票（由 policy 核销或记录授权参数覆盖），把挂起步骤的审批决策写入 `context_json.approvedInterrupts[interruptId]` 后重新调 `executeTask`；`userDecision === 'deny'` → 任务转 `rejected`。
  - 对 `paused_checkpoint`（包括因无可用模型挂起）：直接重新执行 `executeTask`（若模型恢复则 LLM 步骤成功继续；若模型仍不可用再次干净地转回 `paused_checkpoint` 返回）。
- `cancel(taskId, opts?: { attemptId?, fencingToken? })`：若传 fencingToken 必须匹配；置 `cancel_requested = 1`、触发内部该 task 的 `AbortController.abort()`、若处于 queued/挂起态直接转 `cancelled` 并写 `wf_ops`。
- 流缓冲与断流恢复：
  - 每次任务运行产生 StreamChunk（`progress`、`text_delta`（LLM 流式 delta）、`checkpoint_notice`、`interrupt`、`end`），写入内存环形缓冲（**默认保留最近 200 条或 60 秒**）与 SQLite 表 `wf_stream_chunks(stream_id TEXT, chunk_seq INTEGER, chunk_json TEXT, created_at INTEGER, PRIMARY KEY(stream_id, chunk_seq))`（迁移加上，便于重启后仍能补推）。`chunk_seq` 每 `streamId = taskId + ':' + attemptId` 单调 +1。
  - `subscribeStream(taskId, lastReceivedChunkSeq, emit)`：先补推缓冲中 `chunkSeq > lastReceivedChunkSeq` 的所有块，然后注册实时监听；若 `lastReceivedChunkSeq` 太旧已不在缓冲窗口内抛 `PIG_RESYNC_REQUIRED`。`resumeStream({ taskId, streamId?, lastReceivedChunkSeq })` 同接口供 RPC 调用（任务已完成时补推剩余块并附 `status='succeeded'` 标记块）。
- `reconcilePartition(taskId)`：按 `wf_ops` 重放与 `fencing_token` 裁决主分支（当前最大 `lease_epoch`/fencing 为权威分支，其余写 `divergent_branch` 记录到 `context_json.divergentBranches` 不覆盖结果；副作用步骤只认已核实 `succeeded`）。

## 2. `@pig/agent-core`（`packages/agent-core/src/`）

**边界**：Agent 任务循环（分派委派、工具调用经 Gateway 与 Policy、检查点、持久中断恢复）；不做权限自批。

### 2.1 `AgentCore` 类
`constructor(opts: { nodeId: string; gateway: CapabilityGatewayLike; provider?: any; policy?: any; memory?: any; context?: any; workflow?: any; events?: any; dataDir?: string })`
- `createAgentSession({ goal, sessionId?, agentId?, tools?: string[], budget?: { maxTurns?: number; maxTokens? }, memoryNamespace? })` → `sessionId`；内部 SQLite 或 JSON 落盘存 `agent_sessions`（若传 `dataDir` 用 `node:sqlite` 建 `<dataDir>/agent.db` 持久会话、轮次与检查点表，默认持久）。
- `runTask({ goal, sessionId?, agentId?, modelId?, providerId?, maxTurns?, tools?, memoryNamespace?, caller? })` → 执行循环（每轮先检查 `provider` 可用性——通过 `provider.complete`）：
  1. 若注入 `context` 则调 `context.assembleSnapshot({ taskSummary: goal, targetModel: ... })` 组装上下文 `contentBundleText`；否则直接用 goal。
  2. 向 LLM 发系统提示要求返回 JSON 行动格式 `{ "thought": "...", "action": "tool" | "final" | "remember", "toolName"?: "capabilityId", "toolInput"?: any, "answer"?: string, "memoryNote"?: string }`（`responseFormat` 请求 JSON 对象，兼容解析模型返回文本中的第一个 `{...}` JSON 块）。
  3. **无可用模型处理**：捕获 `PIG_CAPABILITY_UNAVAILABLE`（或 `provider.resolveTarget` 抛此码）→ 保存检查点、将任务状态标 `paused_checkpoint`（若绑定 workflow taskId 则调 `workflow.cancel/pause` 或用其接口），返回 `{ status: 'paused_checkpoint', deferredReason: 'no_available_model_provider', turns }`，**绝不编造最终回答**。提供 `resumeAgentTask(sessionId)` 在模型恢复后接着跑。
  4. `action === 'tool'`：校验工具在允许 `tools` 列表内（若指定）；调 `gateway.invoke(toolName, toolInput, { caller, signal })`，把工具返回截断摘要（如 4000 字内）作为观察加入对话历史；若 Gateway 抛 `PIG_FORBIDDEN`（权限拒绝）则记录并把该限制告诉模型或返回 `paused_input_required`（若需用户授权则挂起 `paused_input_required`）。外部工具返回文本在送入模型前标记 `<untrusted_tool_result>`。
  5. `action === 'remember'` 或任务成功结束自动记忆沉淀：若注入 `memory` 则调 `memory.propose({ body, sourceKind: 'tool_derived' 或 'inferred', kind: 'experience'|'fact', subjectType: 'project', subjectId: sessionId, provenance: { sessionObjectRef, episodeId: sessionId } })`（遵守五护栏）；返回 `{ status: 'succeeded', answer, turns, toolCalls, sessionId }`。
  6. 超 `maxTurns`（默认 8）未完成返回 `{ status: 'paused_checkpoint', reason: 'max_turns_reached', ... }` 并保留会话历史可继续。

## 3. `@pig/routine-core`（`packages/routine-core/src/`）

**边界**：Routine 管日程、周期规则与免打扰（Life 主动策略作其子模块，只出 `ProactiveTrigger` 事件不直接做外部副作用；Workflow 管执行）。

### 3.1 `RoutineCore` 类
`constructor(opts: { db?: SqliteDb; events?: any; workflow?: any; gateway?: any; quietHours?: { start: string; end: string }; maxProactivePerHour?: number; cooldownMs?: number })`（迁移版本 7000~7099 建 `routine_rules(rule_id TEXT PRIMARY KEY, name TEXT, kind TEXT, rrule_json TEXT, schedule_time TEXT, action_json TEXT, enabled INTEGER, next_run_at TEXT, last_run_at TEXT)`、`proactive_log(id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, category TEXT, delivered INTEGER, created_at INTEGER)`、`proactive_cooldown(category TEXT PRIMARY KEY, last_at INTEGER)`）。
方法：
- `addRoutine({ name, kind: 'daily'|'interval'|'cron_like'|'once', timeOfDay?: 'HH:mm', intervalMs?, runAt?, action: { capabilityId?, goal?, workflowSpec?, payload? }, enabled? })` → `ruleId`（计算 `next_run_at` ISO）。
- `enableRule(ruleId, enabled)`、`removeRule(ruleId)`、`listRules()`、`tick(now = Date.now())`：找出 `enabled=1` 且 `next_run_at <= now` 的规则：若在静默时段内且非紧急白名单 → 顺延到静默结束（或当日静默结束后第一次触发，不补发过期过久常规提醒）并记日志；否则触发 `action`（调 `workflow.createTask + executeTask` 若提供 workflow，否则 `gateway.invoke`），更新 `last_run_at` 并按周期算下次 `next_run_at`（once 执行后禁用）。`startTimer()`/`stopTimer()`（`unref()`）。
- **Life 主动策略子模块** `evaluateProactive({ category, title, body, urgency: 'low'|'normal'|'high'|'emergency', now? })` → `{ deliver: boolean; channel: 'popup'|'inbox_badge'|'deferred'; trigger?: ProactiveTrigger; reason?: string }`：
  - 硬约束：静默时段（默认 `23:00~08:00` 可配）内非 `emergency` → `deliver: false` 或仅 `inbox_badge`（`channel: 'inbox_badge'` 不弹窗）；同类冷却（默认 `cooldownMs` 2 小时）内 `low/normal` 不重复发；频率上限（默认每小时最多 4 次 `maxProactivePerHour` 可配）超限入收件箱；会议免打扰标志 `setInMeeting(true)` 同样抑制非紧急弹窗；过期超过截止时效的常规提醒不补发。所有触发写 `proactive_log` 持久化冷却。

## 4. `@pig/display-core`（`packages/display-core/src/`）

**边界**：只负责通知、UI 事件契约与投送数据，不做模型推理/权限认证，不含任何平面视觉实现。

### 4.1 导出与 `DisplayCore` 类
- `NotificationCardSchema`：`{ notificationId, title, body, category: string, priority: 'low'|'normal'|'high'|'urgent', actions?: Array<{ id, label, actionType, payload? }>, createdAt, expiresAt?, sourceRef?, petHint?: { mood?, action?, bubbleText? } }`。
- `PetStateEvent` / `PetActionCommand` 纯数据接口（Pet 编排）：`{ kind: 'mood'|'animation'|'bubble'|'pose', value: string, durationMs?, payload? }`（对应 ADR-0037 `PetAdapter`：`voice.in/out, ui.floatingInput, motion.play, app.launch, state.report` 纯接口声明，硬件动作要求 `pet.hardware.motion` 权限与限速参数）。
- `DisplayCore` 类 `constructor(opts?: { events?: any; routine?: any; quietHours?: { start, end }; activeScreens?: string[] })`：
  - `sendNotification(input)` → 经 `routine.evaluateProactive`（若注入 routine）判断静默/冷却：紧急白名单可弹窗（标记 `osNotification: true` 供本机系统通知），常规静默期只入 `inbox`（状态 `'inbox_only'`）；写入本地 SQLite 或内存收件箱（有 `db` 则建 `display_notifications` 表）并发布 `ai.pig.display.notification` 事件与 `uiEvents` 总线；**只投当前活跃屏 `activeScreens`**（若空默认主设备 inbox 静默，不多屏连发）。
  - `actOnNotification(notificationId, actionId)`：执行卡片按钮动作（返回 `payload` 或调注入回调，供权限审批按钮触发恢复任务）。
  - `emitUiEvent(type, data, opts?)` / `subscribeUi(handler)`（支持 AG-UI Adapter 订阅转换）；`getInbox(filter?)`、`markRead(notificationId)`、`registerPetAdapter(adapter)` 与 `petCommand(cmd)`（校验硬件 motion 权限/限速接口调用注入 `policy`）。
  - `requestPermissionCard(req)`：生成四态审批卡片数据（含真实目标/参数摘要/风险原因与 `approve_once`/`approve_task`/`approve_persistent`/`deny` 动作按钮），`resolvePermissionCard` 回调交给 Agent/Workflow 恢复挂起。

## 5. `@pig/connector-core`（`packages/connector-core/src/`）

### 5.1 契约 Schema（Evolution §2.3 精确字段）
- `ConnectorContractSpecSchema`：`contractVersion: z.literal('1.0')`、`connectorId`、`kind`（`'api'|'browser'|'cli'|'os'|'file'|'notification'|'device'`）、`sandboxTier`（`'W'|'P'|'N'`，或扩展 `'L'` 表示内置官方审计本地连接器——保持 `'W'|'P'|'N'` 为标准，`sandboxTier:'N'` 用于内置官方 TS 连接器；若需要内建 TS 直接标注 `'N'` 并在文档注明 `'N'`=官方审计原生内置）、`platforms: string[]`、`unitDependencies`、`capabilities: string[]`、`auth`（`{ authType: 'none'|'api_key'|'oauth2'|'password_form'|'browser_session'|'cookie_ref', credentialSlots: Array<{ slot, purpose, injectMode: 'header'|'cookie'|'env'|'browser_profile' }>, oauthConfigRef?, loginUrlHint? }`）、`operations: Array<{ opId, description?, inputSchema?: any, outputSchema?: any, riskClass: 'read_only'|'local_write'|'external_side_effect'|'irreversible', requiredPermissions: string[], idempotent: boolean, networkDependency: 'offline_capable'|'online_optional'|'online_only', timeoutMsDefault: number, rateLimit?, supportsStreaming? }>`、`events: Array<{ eventSourceId, eventType, payloadSchema?, delivery: 'poll'|'push_callback'|'subscription', pollIntervalMs?, resumeSupport: 'cursor'|'since_time'|'none', requiredPermissions: string[], networkDependency }>`、`errorTaxonomy: Record<string, { retryable: boolean; userActionHint?: string }>`、`riskClass`、`networkDependency`、`permissionsDigest?: string`。
- `ConnectorResult`：`{ ok: true; output: unknown; meta?: { fetchedAt?: string; sourceUrl?: string; cacheTtlMs?: number; cursor?: string; untrustedContent?: boolean } } | { ok: false; error: { code: string; retryable: boolean; retryAfterMs?: number; messageSafe: string; detailRef?: string } }`。

### 5.2 沙箱与 ConnectorHost / ConnectorManager
- `ConnectorManager` 类 `constructor(opts: { db?: SqliteDb; policy?: any; vault?: any; gateway?: any; events?: any; nodeId: string; connectorsDir?: string })`（迁移版本 7200~7299 建 `connectors(connector_id TEXT PRIMARY KEY, manifest_json TEXT, status TEXT, source_tier TEXT, version TEXT, entry_path TEXT, installed_at TEXT)`）。
- `registerBuiltinConnector(connectorModule: { spec: ConnectorContractSpec; execute(ctx, opId, input): Promise<ConnectorResult>; subscribe?(...) })`：校验 `spec`（Zod）并校验 `permissionsDigest = sha256Hex(canonicalJsonStringify(spec.requiredPermissionsSummary || permissionsList))`；注册所有 `opId` 映射到 `CapabilityGateway`（capabilityId 用 `connector.<connectorId>.<opId>`）通过注入 `registerCapability` 回调或自身 `executeOp(connectorId, opId, input, ctx)` 分发。每次 `executeOp`：
  - 根据 operation `riskClass` 与参数污点调 `policy.authorize`（若注入 policy）：`forbid` → 返回 `{ ok:false, error:{ code:'FORBIDDEN', retryable:false, messageSafe:'权限策略拒绝' } }`；`require_approval` → 返回 `{ ok:false, error:{ code:'AUTH_REQUIRED', ... } }`（外层任务据此转 `paused_input_required`）。
  - 凭据注入：`auth.credentialSlots` 只把 `credentialRef` 交给内部 host；Tier-P 子进程如需秘密，由宿主 `CredentialProxy` 代加 Header（对 Tier-P 子进程优先只给 slot 引用与网关 URL，避免把秘密直接给子进程；对确需 env 的授权插件走白名单 env 并记审计）。
- **Tier-P 独立子进程沙箱宿主（`TierPConnectorHost`）**：
  - 用 `spawn(command, args, { shell: false, cwd: connectorDir, env: sanitizedEnv, stdio: ['pipe','pipe','pipe'] })`；`sanitizedEnv` 为干净白名单（`PATH, SystemRoot, TEMP, TMP, LANG, USERPROFILE` + 显式 `allowedEnv`），**绝不继承完整 `process.env`**。
  - 通信采用 **NDJSON（换行分隔 JSON-RPC 2.0）**：请求 `{ jsonrpc:'2.0', id, method: 'execute'|'init'|'shutdown', params }` 一行一 JSON；响应一行 `{ jsonrpc:'2.0', id, result }` 或 `{ id, error:{ code, message, data? } }`；日志只能写 stderr（stdout 非 JSON 行忽略并计数告警）。支持设置 `timeoutMs` 超时 kill 子进程；进程退出后下一次调用自动重启子进程。
  - `Tier-W` 接口契约预留（定义 `TierWHost` 接口类骨架标注 Phase 5，或使用 Node 内置 `WebAssembly.instantiate` 提供最小 WASM 模块实例化与 64~256MB 内存上限校验 + 仅注入 `host_log` 的白名单 imports 演示类 `WasmSandbox`——能实现轻量真实 WASM 沙箱实例化与超时 Worker 终止更好，但不要过度拖延核心链路；文档标注 WASM 网络/Host 白名单网关接口已定义）。
  - **严禁 `node:vm`** 执行不可信连接器代码。
- 包签名与 `.pigpkg` 门禁（提供 `PackageVerifier`）：
  - `computePermissionsDigest(spec)`；`verifyPackageManifest({ manifest, checksums, signature, publicKeyPem, expectedKeyId? })`（Ed25519 `crypto.verify` 验签 Manifest JCS + 校验每个文件 SHA-256 哈希匹配 `checksums`）；信任分级 `Official`（钉扎公钥）、`Community`（TOFU 首次信任 keyid 持久记录，换公钥拒绝除非显式重批）、`AI Generated`（标 `local_ai_generated`，**一律不允许自动静默安装**，必须人工确认 + 权限差集检查）/`Private`（本机私钥签名）。
  - `canAutoInstall(manifest, { trustTier, grantedPermissions, newPermissions })`：只有可信来源（Official 或已 TOFU Community）+ 权限差集为空（`newPermissions ⊆ grantedPermissions`）+ 非 Tier-P 原生风险白名单规则（文档规定 Tier-P 一律人批 → Tier-P 返回 `false`）才返回 `{ ok: true }`，否则 `{ ok: false, reasons: [...] }`。保留 `previousStableVersion` 与 `autoUpdateHold` 字段支持回滚接口。
- 内置连接器（放 `packages/connector-core/src/builtin/`）：
  1. **本地文件连接器**（`file-local`）：`read_text`（限定白名单根目录 `allowedRoots` 内 realpath 防 `../` 越界）、`list_dir`、`write_text`（`local_write` 风险、权限门控）。
  2. **课表 ICS/CSV 连接器**（`schedule-ics` —— 针对开放外部参数 `U-02` 提供完整可用的本地文件/URL ICS 解析实现！）：实现 RFC 5545 `BEGIN:VCALENDAR ... BEGIN:VEVENT` 解析（`SUMMARY, DTSTART, DTEND, LOCATION, DESCRIPTION, RRULE:FREQ=WEEKLY;COUNT=...` 简单周展开、`TZID` 时区字段保留或按配置 `timezone` 偏移处理、folded lines 折行展开），也支持 CSV 课表（列 `name,weekday,start,end,location,weeks`）转换为统一 `CourseEvent { courseId, title, startAt, endAt, location?, weekday?, weekRange?, teacher? }` 数组，并输出到 `memory.propose` 工具派生通道（`sourceKind: 'tool_derived'`）接口。URL 模式经网关 HTTP 拉取（数据白名单）。
  3. **树洞 / PKUKnow / 作业邮箱占位适配器（`U-01, U-03, U-04`）**：实现**接口契约不变 + 配置驱动 URL 白名单与 Mock/本地回放数据后端**的统一 `CampusConnector`（参数 `platform: 'treehole'|'pkuknow'|'homework_email'`，未配置真实 endpoint 时默认返回本地 `fixtures` 或显式标记 `mode: 'mock_fixture'` 的数据，绝不把 mock 数据冒充真实线上数据——输出 `meta: { sourceMode: 'mock_fixture' | 'live_api' }`；配置真实 `baseUrl` 后走标准 HTTP fetch + Vault Header 注入并映射已知通用 JSON 字段，`errorTaxonomy` 含 `UPSTREAM_CHANGED`、`AUTH_EXPIRED`、`NETWORK_OFFLINE`）。

## 6. `@pig/evolution-core`（`packages/evolution-core/src/`）

**边界（ADR-0016）**：非生产运行时组件；不自签权限、不改策略库、不未批碰生产凭据。

### 6.1 `EvolutionCore` 类
`constructor(opts: { db?: SqliteDb; provider?: any; connectorManager?: any; policy?: any; sandboxRunner?: (codePath: string, testInput: any) => Promise<any>; dataDir?: string })`（迁移版本 7400~7499 建 `evo_proposals(proposal_id TEXT PRIMARY KEY, kind TEXT, status TEXT, version TEXT, permissions_digest TEXT, manifest_json TEXT, test_report_json TEXT, created_at TEXT, updated_at TEXT)`、`evo_metrics(connector_id TEXT PRIMARY KEY, op_id TEXT, total INTEGER, failures INTEGER, consecutive_crashes INTEGER, baseline_error_rate REAL)`）。
方法：
- `proposeConnectorDraft({ connectorId, spec, code, fixtures, description? })` → `proposalId`：
  - **无 fixtures（脱敏回放夹具）直接拒绝自动流转**（返回状态 `'rejected'`，原因 `'missing_replay_fixtures'`）；
  - 校验 `spec` Schema、计算 `permissionsDigest`；落草稿文件到隔离目录 `<dataDir>/proposals/<id>/`（不直接写生产目录）。
- `runDraftTests(proposalId)`：对回放 fixtures 逐一运行沙箱测试（若注入 `sandboxRunner` 用注入沙箱跑；否则静态检查代码语法 `new vm.SourceTextModule` 不用！用 `node --check <file>` 子进程做语法检查 + JSON Schema 校验 fixtures 输入输出结构——**不用 node:vm 执行不可信代码**），产出 `test_report_json`；测试全过才进入 `'ready_for_approval'`。
- `approveAndStage(proposalId, { approvedBy, autoInstall? })`：检查 `approvedBy`（人批凭证或 Policy 授权标记）且状态为 `ready_for_approval`；权限差集非空时 `autoInstall` 强制拒绝，必须由人工批准标记；通过则调用 `connectorManager` 安装并记录状态 `'staged'` / `'active'`。保存最近 3 版记录支持 `rollback(proposalOrConnectorId)`（回滚 `previousStableVersion` 并设 `autoUpdateHold = true`）。
- **L1/L2/L3 自修复闭环（确定性规则驱动）**：
  - `recordConnectorOutcome({ connectorId, opId, ok, errorCode?, retryAfterMs? })`：累计指标并评估 L3 回滚——若基线错误率（初始 `<0.02`）升至 `>0.20`（样本 ≥10）或 `consecutiveCrashes >= 3` → 自动触发 `rollback`（回滚上一稳定版 + `autoUpdateHold = true`）并返回 `{ action: 'rolled_back', reason }`。
  - L1 确定性修复建议 `getL1Remediation(errorCode, meta)`：`401/403` → 提示重新登录（`AUTH_EXPIRED` 挂 `paused_auth_required`）；`429` → 按 `Retry-After` 退避（不盲目重试）；`NETWORK_OFFLINE` → 离线快速失败挂起。OAuth 单飞刷新锁 Map（同 credentialRef 并发只刷新一次）接口。
  - L2 生成只读解析修复提案 `proposeSelfHeal({ connectorId, failureRate, sampleCount, newCode, fixtures })`：仅当 `failureRate >= 0.30 && sampleCount >= 10` 且 `newSpec` 的 `permissionsDigest` 与原版本**完全相等**才允许走自动热换候选流程（要求通过原夹具+新样本双测并在 shadow 回调 `shadowRun` 双跑 3~10 次无回归），否则返回 `requires_human_approval: true`（改权限/域名必批）。
- **Skill/Workflow 草稿提炼辅助**：`distillSkillDraft(experienceItems: Array<{ body, memoryId }>)`：用确定性模板或注入 provider（若可用）提炼 Skill 索引卡草稿（`name, whenToUse, summary, sourceMemoryIds`）交 `memory.recordSkillIndexCard` 候选——LLM 不可用时可纯规则生成摘要草稿并标 `draft: true`，不伪造验证结果。

## 7. `@pig/runtime`（`packages/runtime/src/`）

Runtime 负责把所有部件装配起来并承担横向服务：Capability Registry、Capability Gateway、子进程 Unit Host、Package Manager、ModelStore、离线预检、HTTP JSON/SSE API、生命周期拓扑装配。

### 7.1 `ServiceModule` 生命周期（`lifecycle.ts`）
`export interface ServiceModule { readonly id: string; readonly dependsOn: readonly string[]; init?(ctx: ModuleContext): Promise<void> | void; start?(): Promise<void> | void; stop(timeoutMs?: number): Promise<void> | void }`（`ModuleContext` 含 `config`, `logger`, `getService(id)`）。`LifecycleManager` 做拓扑排序（检测循环依赖抛 `PIG_PRECONDITION_FAILED`），启动 `init` 正序 → `start` 正序；停机逆序 `stop`，每个 `stop` 包 `Promise.race` 5s 超时强制继续。

### 7.2 `CapabilityRegistry` 与 `CapabilityGateway`（`capability.ts`）
- `CapabilityRegistry`：`register(descriptor: CapabilityDescriptor & { handler?: LocalHandler; unitHost?: SubprocessUnitHost; endpointUrl?: string; timeoutMs?: number })`、`unregister(capabilityId, nodeId?)`、`list(filter?)`、`resolve(capabilityId)`（本地/远端候选列表）、`syncToCalc(calcCore)`（把注册能力同步给 CalcCore 用于跨机选址）。
- `CapabilityGateway`：`constructor(opts: { registry: CapabilityRegistry; policy?: PolicyEngine; calc?: CalcCore; localNodeId: string; remoteRpcClientFactory?: (endpoint: string) => { rpc(...): Promise<any> } })`
  - `invoke<T = unknown>(capabilityId: string, input: unknown, opts?: { signal?: AbortSignal; caller?: any; timeoutMs?: number; targetNodeId?: string; permitTicket?: string; riskClass?: string; action?: string }): Promise<T>`：
    1. **所有调用（L0 与远程）走完全相同的 Zod/函数校验和 Policy 门控**：先查注册 descriptor（无本地且配置了 Calc 时通过 `calc.scorePlacement` 选目标 Node 远程执行；若目标是远端 Node 且有 `endpointUrl` 则走 `H2RpcClient.rpc('gateway.invoke', ...)` 远程调用，保证 L0/L2 路径同构）。
    2. Policy 检查：若 `descriptor.requiredPermissions` 非空或 `opts.riskClass` 非 readonly，调 `policy.authorize({ principal: caller || { type:'core', id:'runtime' }, action: opts.action || capabilityId, resource: descriptor.resourceRef || capabilityId, params: input, permitTicket: opts.permitTicket, context: { riskScore, targetDeployment, paramsContainUntrusted } })`：若返回 `decision === 'require_approval'` 且存在 `opts.permitTicket` → 用 `policy.consumePermit` 核销放行；无票则抛 `PIG_FORBIDDEN`（`details.decision = 'require_approval'`，带 `permissionRequest` 摘要供上层 Workflow 捕获转 `paused_input_required`！注意：Workflow 调 Gateway 时若捕获 `PIG_FORBIDDEN` 且 `details.decision === 'require_approval'`，把任务转为 `paused_input_required` 挂起并发 interrupt——请在 Workflow 侧支持这一点，与本节协作闭环）。若返回 `forbid` 抛 `PIG_FORBIDDEN`。
    3. 执行：本地函数 handler（包超时与 `signal` 取消）或调用 Subprocess Unit Host `.execute(payload, { timeoutMs, signal })`。输入 Zod 校验（若 descriptor 配 `inputSchema` 的 safeParse 或 zod schema）。异常统一经 `toPigException` 转换抛出。

### 7.3 独立子进程 `Unit Host`（`unit-host.ts`）——ADR-0042(5) 与技术方案 §5.6 硬要求
- 含原生模型或需要隔离的 Unit 用 **`child_process.fork`** 起独立子进程运行专用宿主脚本（`packages/runtime/src/unit-host-child.ts`，编译后为 `.js`），**绝不放在 `worker_threads`**（C++ 段错误会杀死主进程）。
- 通信协议：父子进程用 `child_process.fork` 的 IPC channel（`process.send` / `process.on('message')`）传控制 JSON 消息（简单可靠，无缓冲拆包问题；二进制大载荷如 Float32Array/音频样本存临时文件 `.f32`/`.wav` 传路径或 base64——提供 helper 对 >64KB 数据自动落临时文件传 `{ __pigFileRef: path, encoding: 'base64'|'f32' }` 在宿主两端透明转换）。
  消息类型：
  - 子→父 `{ type: 'ready', unitId, capabilities: [...] }`（子进程启动加载完 module 后发出）
  - 父→子 `{ type: 'execute', requestId, opId, input, modelDir }`
  - 子→父 `{ type: 'result', requestId, ok: true, output }` 或 `{ type: 'result', requestId, ok: false, error: PigError }`
  - 父→子 `{ type: 'cancel', requestId }`（子进程尽力 abort）
  - 子→父 `{ type: 'log', level, message }`（stderr 也捕获写日志，防管道堵塞）
- 宿主脚本 `unit-host-child.ts` 接口：启动参数 `process.env.PIG_UNIT_ENTRY`（Unit 模块 JS 路径）与 `PIG_UNIT_DIR`（工作目录）；动态 `import(pathToFileURL(entry).href)`：
  - 若模块默认导出或 `unit` 对象实现 `ComputeUnitSpec`（`run(input, ctx)`）或导出 `createUnit()` 工厂 → 用其实例处理 `execute`（opId 可传给多能力 Unit 的 `runOp(opId, input, ctx)` 或 dispatch）；
  - 若模块导出普通函数 map（`export const operations = { opName: async (input, ctx) => ... }`）→ 按 `opId` 调对应函数。
- `SubprocessUnitHost` 类（父进程侧）：
  - `constructor(opts: { unitId: string; entryPath: string; capabilities?: string[]; idleTimeoutMs?: number（默认 10 分钟 600000）; requestTimeoutMs?: number（默认 120000）; maxRestartsPerWindow?: number（默认 60s 内最多 5 次）; env?: Record<string,string> })`。
  - `start(): Promise<void>`（spawn 子进程并等 `ready` 或超时）；`execute(opIdOrInput, inputOrOpts?, opts?)`（支持 `execute(input, opts)` 默认 op 与 `executeOp(opId, input, opts)` 显式 op；请求挂入 Map 设超时计时器，超时 `child.kill('SIGKILL')` 拒绝该请求并自动重启干净子进程）；收到 `result` 清理计时器 resolve/reject 并重置空闲回收计时器。
  - **崩溃自愈**：监听 `child.on('exit', (code, signal))`——非主动关闭退出时，将所有未完成 pending 请求中**幂等可重试的**（标记 `idempotent !== false` 或默认安全只读 Unit）自动在新拉起的子进程上**重试 1 次**，若子进程连续崩溃超窗口上限则拒绝所有 pending（`PIG_CAPABILITY_UNAVAILABLE`）；`onCrash` 回调计数暴露给测试（验收：人为 `host.killChild()` 模拟原生崩溃，Runtime 主进程不死、下一次或当前幂等请求自动恢复成功、主进程 HTTP 心跳延迟 <50ms）。
  - `idleTimeoutMs` 到期无请求自动 `stop()` 子进程释放模型内存（下次 `execute` 自动重新拉起）；`stop()` 优雅发 `shutdown` 后限时 2s SIGTERM→SIGKILL。

### 7.4 `PackageManager` 与 `ModelStore`（`package-manager.ts`、`model-store.ts`）
- `PackageManager`：
  - 目录 `<dataDir>/units/<unitId>/versions/<version>/`，原子 symlink 或指针文件 `current.json` 指向当前版本目录；支持从本地目录安装内置/本地 Unit 包（复制文件 + `lock.json` 记录依赖与 `permissionsDigest`）、版本回滚 `rollback(unitId)`（切回上一版本）、反向引用保护卸载（检查 `CapabilityRegistry` 是否有其他包依赖）。
  - `model-catalog.json`（放 `packages/runtime/src/model-catalog.json` 或 `model-catalog.ts` 常量并随构建复制——**推荐写成 TS 常量文件 `src/model-catalog-data.ts` 避免 tsc 不复制 json 的问题**，内容含 `asr-paraformer-zh-int8`（`csukuangfj/sherpa-onnx-paraformer-zh-2023-09-14` 的 `model.int8.onnx` 与 `tokens.txt`，URL 候选 HF 原站 + `https://hf-mirror.com/...` + `PIG_HF_ENDPOINT` 环境变量覆盖，大小提示 243.4MB，SHA-256 字段允许 `null` 或已核实固定值——**诚实处理**：文档锁要求预锁哈希，若未填已核实哈希时对于 `--file` 本地导入文件计算并记录哈希入 `data/models/<key>/manifest.lock.json`，在线下载首次锁定需用户配置哈希或显式允许记录哈希；为符合技术方案“不用下载时哈希自证清白”原则，`pull` 时若 catalog 条目 `sha256` 为 null 则要求用户提供 `expectedSha256` 参数或先记录显式确认，默认测试走本地 `--file` 导入 + 预计算哈希清单校验）与 `embedding-bge-m3-q8`（`Xenova/bge-m3` 的 `onnx/model_quantized.onnx` 等配置与 tokenizer 文件清单）目录项。
- `ModelStore`：
  - `listCatalog()`、`listInstalled()`（扫 `data/models/<modelKey>/manifest.lock.json`）、`isInstalled(modelKey)`、`getModelDir(modelKey)`。
  - `importFromFile(modelKey, localFilePath, opts?: { fileName?, sha256? })`：复制到 `data/models/<modelKey>/<fileName>`，计算 SHA-256 校验（若传 `sha256` 必须一致否则抛 `PIG_INVALID_ARGUMENT`），写入 `manifest.lock.json`（含文件列表、各自真实 SHA-256、导入来源与导入时间），**重复导入同哈希直接命中缓存不重复复制**。
  - `pull(modelKey, opts?: { expectedSha256?, fetchFn?, onProgress?, allowUnverifiedLock?: boolean })`：只对**已显式调用**的垂类模型下载（绝不自动预下载！）。若 catalog 有非空 `sha256` 则强制匹配；若 catalog 哈希未固化则要求 `opts.expectedSha256` 或显式 `allowUnverifiedLock: true`（用户显式确认并写入 lock 后锁定哈希）。支持 HTTP `Range` + `.part` 文件断点续传（读取已有 `.part` 字节数 `existingBytes`，发 `Range: bytes=${existingBytes}-`，服务器回 206 则追加，回 200 则重写 `.part`），多镜像 URL 候选失败自动切下一镜像，下载完校验哈希后改名并更新 `manifest.lock.json`。

### 7.5 离线状态与 9 项预检（`offline.ts`）
- `ConnectivityMonitor`：`{ mode: 'online' | 'internet_offline' | 'grid_partition' | 'standalone' | 'reconciling', wanReachable: boolean, reachableNodeIds: string[], partitionViewHash?: string, detectedAt, staleAfterMs }`，方法 `setProbe(probeFn)`、`async poll(force?)`（可注入网络探测函数如探测外网 URL 与 Grid peers 心跳）、`isStandaloneOffline()`（`mode === 'standalone'` 且 `!wanReachable`）、事件广播 `ai.pig.connectivity.changed`。
- `OfflinePreflight` 类（`run(taskOrSpec, opts?)` → `PreflightReport`）：实现报告中的**全部 9 项检查**（每项独立 `{ id: 'check_1_llm' ... 'check_9_deadline', status: 'pass'|'warn'|'fail', detail, missingItems, suggestedFixes }`）：
  1. LLM 步骤外部/局域网模型端点可达性（无则 fail `no_reachable_llm_endpoint`）与本地垂类模型文件存在且 SHA-256 与 lock 清单一致；
  2. 输入 `ObjectRef` 本地化（`dataCore.localStorageStatus` 为 `localized_ready` 或有效 Pin，非 `On-demand`）；
  3. Skill/Plugin 版本与签名匹配（检查 PackageManager lock 与签名状态）；
  4. Platform Profile 与 Unit 依赖自检（含可用磁盘空间检查 `fs.statfsSync` 可用字节 > 阈值）；
  5. 静态 DAG 不含 `networkDependency === 'online_only'` 或不可离线的 `online_required` 步骤（若有 LLM 步骤且无本地可达端点在此项或第 1 项标 fail；未知外部调用标 `warn`）；
  6. 最小算力资源满足（`minComputeCapability` 内存/CPU/磁盘与 Calc 本机能力比对）；
  7. 能源约束：`estimate.conservative <= E_allocatable`（非 AC 电池时）且预计供电续航 ≥ `runtimeSec.conservative`（AC 直接过）；
  8. 超过阈值（默认 15 分钟）或关键任务须 `checkpointSupport !== 'none'`（豁免需显式 `acknowledgeRerunRisk: true` 标 warn）；
  9. 截止时间可完成：`now + T_queue + runtimeSec.conservative <= deadline`（若有 deadline）。
  - `PreflightReport`：`{ overall: 'pass'|'warn'|'fail', checks: [...], estimate, checkedAt, validUntil }`（有效期默认 5 分钟，提供 `verifyFresh(report)`）。

### 7.6 HTTP JSON/SSE API 服务与 `NodeRuntime` 总装配（`http-server.ts`、`node-runtime.ts`）
- `createHttpApiServer(runtime: NodeRuntime, opts?: { host?: string; port?: number })`：用 `node:http` 提供本机（默认 `127.0.0.1`）JSON API 与 SSE：
  - `GET /health` → `{ ok: true, nodeId, version, uptimeSec }`（用于测试心跳延迟 <50ms）；
  - `GET /v1/capabilities` → 列出 CapabilityDescriptor；`POST /v1/capabilities/invoke` body `{ capabilityId, input, caller? }` → 调 `gateway.invoke`（异常转标准 `{ error: PigError }` HTTP 状态）；
  - `POST /v1/memory/propose`、`POST /v1/memory/query`、`POST /v1/memory/feedback`、`POST /v1/memory/graph` → 转发 MemoryCore；
  - `POST /v1/context/snapshot`、`POST /v1/context/environment` → 转发 ContextManager；
  - `POST /v1/data/objects`、`GET /v1/data/object?ref=...`、`POST /v1/data/search` → 转发 DataCore（blob 用 base64 编码 JSON 传输）；
  - `POST /v1/tasks`（创建并可选立即执行 Workflow）、`GET /v1/tasks/:id`、`POST /v1/tasks/:id/resume`、`POST /v1/tasks/:id/cancel`、`POST /v1/tasks/:id/execute`；
  - `GET /v1/tasks/:id/events?lastSeq=` 或 `/v1/stream/:taskId`：SSE 流式输出任务 StreamChunk（`id: <streamId>:<chunkSeq>\nevent: pig.chunk\ndata: ...\n\n`），15s `: ping` 心跳（定时器 unref），支持断线后按 `lastSeq` 补推；
  - `POST /v1/providers`、`GET /v1/providers`（脱敏）、`POST /v1/providers/probe`；
  - `POST /v1/preflight`（离线预检报告）、`GET /v1/energy`、`GET /v1/policy/audit`（审计列表与链校验结果）、`POST /v1/policy/panic`（急停触发/解除）、`POST /v1/events:ingest`（供远端 EventBus 投递）。
- `NodeRuntime` 类（`constructor(opts?: { dataDir?: string; nodeId?: string; config?: Partial<PigConfig>; startHttp?: boolean; port?: number })`）：
  - 创建 `dataDir`（默认 `./data`）下各库路径；实例化 `SqliteDb`（`runtime.db`、`memory.db`、`manifest.db`）、`HlcClock`、`PolicyEngine`（挂到 `runtime.db`）、`CredentialVault`（目录 `<dataDir>/vault`）、`EventBus`（挂 `runtime.db`）、`CapabilityRegistry` 与 `CapabilityGateway`、`MemoryCore`（注入 embedder 通过 Gateway 调 `ai.pig.embedding.embed` 的闭包——**先用 Gateway 闭包包装延迟查找**，运行时再解析，避免循环依赖）、`DataCore`、`ContextManager`（注入 Memory/Data/Skill/Task Source 适配器与 DataFlow Gate）、`ProviderCore`（Vault 注入）、`EnergyCore`（注入 PC Power Unit 采样器若可用）、`CalcCore`、`WorkflowEngine`（注入 Gateway/Policy/Provider/EventBus/DataCore）、`AgentCore`、`RoutineCore`、`DisplayCore`、`ConnectorManager`（内置注册 file-local、schedule-ics、Campus Mock 连接器）、`EvolutionCore`、`ModelStore`、`PackageManager`、`ConnectivityMonitor` 与 `OfflinePreflight`。
  - 按 `ServiceModule` 注册进 `LifecycleManager`，`async start()` 完成迁移、`init`/`start`、注册内置能力（`memory.*`, `data.*`, `context.*`, `ai.pig.llm.complete`（内部包装 provider.complete 走 Gateway 权限门控）、`connector.*`、本地内置 Units 经 `SubprocessUnitHost` 或直接注册到 Gateway 根据 Unit `computeProfile`/原生标记决定），`async startHttpServer(port?)` 返回实际监听 URL，`async stop()` 逆序停机（先关 HTTP 与 EventBus 定时器，再停子进程 Unit Host 与 SQLite 句柄，保证进程干净退出）。
  - 配置加载 `loadConfig(dataDir)` / `saveConfig`：`pig.config.json` 用 Zod 校验，禁止明文 `apiKey/token/password` 字段（若检测到配置对象含明文秘密字段抛 `PIG_INVALID_ARGUMENT` 提示改用 `credentialRef`）。

## 8. 关键协作闭环（Runtime 集成注意）
- Workflow 调 `gateway.invoke` 抛 `PIG_FORBIDDEN` 且 `details.decision === 'require_approval'` 时，Workflow 必须捕获并把任务持久化为 `paused_input_required`（发 interrupt chunk），而不是直接失败；用户审批后拿 `permitTicket`（ExecutionPermit）调 `resumeTask` → Workflow 重新执行该步骤时把 `permitTicket` 传给 `gateway.invoke` → Gateway 用 `policy.consumePermit` 核销后执行真实副作用（Once 票防重放）。这是 ADR-0024/0027/0021 端到端核心闭环，必须打通并写 E2E 测试。
- LLM 离线挂起恢复闭环：单机无可用 Provider → `provider.complete` 抛 `PIG_CAPABILITY_UNAVAILABLE` → Workflow `llm` 步骤/Agent 返回 `paused_checkpoint`（`deferred_reason='no_available_model_provider'`）→ 用户后续 `pig provider add` 加好外部端点或 Mock 服务上线 → 调 `resumeTask` / `resumeAgentTask` → LLM 步骤成功完成。必须写 E2E 测试。
