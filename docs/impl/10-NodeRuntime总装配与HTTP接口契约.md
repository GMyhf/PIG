# 10 — NodeRuntime 总装配、Capability Gateway、子进程 Unit 接入与 HTTP/SSE API 精确契约

本文档是 `packages/runtime/src/` 中 **R2 负责文件**（`capability.ts`、`http-server.ts`、`mock-openai.ts`、`node-runtime.ts`、`index.ts`）的实现规范。R2 必须与 R1 文件和主代理已完成的平台 Core 模块精确对接。

## 1. 文件归属隔离（严禁越界）
- R2 只写：`packages/runtime/src/capability.ts`、`http-server.ts`、`mock-openai.ts`、`node-runtime.ts`、`index.ts` 以及测试 `packages/runtime/test/runtime-core.test.ts`。
- 不得改 R1 的文件（`lifecycle.ts`, `unit-host.ts`, `unit-host-child.mjs`, `model-store.ts`, `model-catalog-data.ts`, `package-manager.ts`, `offline.ts`），不得改主代理写的 6 个平台模块（`setup-core.ts`, `remote-core.ts`, `search-core.ts`, `chat-core.ts`, `analysis-core.ts`, `pet-camera-core.ts`）。`index.ts` 只负责统一 re-export。

## 2. 既有可直接复用的模块接口（来自 R1 与主代理）

### 2.1 R1 模块导入路径与导出（R2 从 `./xxx.js` 相对导入）
- `./lifecycle.js`：`LifecycleManager`（`register(mod)`, `topoOrder()`, `init(ctx)`, `start()`, `stop(timeoutMs?)`）、`ServiceModule` 类型。
- `./unit-host.js`：`SubprocessUnitHost`：
  - `constructor(opts: { unitId: string; entryPath: string; capabilities?: string[]; modelDir?: string; idleTimeoutMs?: number; requestTimeoutMs?: number; maxRestartsPerWindow?: number; restartWindowMs?: number; env?: Record<string,string>; onCrash?: (info: any) => void })`
  - `start(): Promise<void>`、`execute(input: unknown, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<unknown>`、`executeOp(opId: string, input: unknown, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<unknown>`、`killChild(signal?: string): void`、`isRunning(): boolean`、`restartCount: number`、`stop(): Promise<void>`。
- `./model-store.js`：`ModelStore`（`constructor({ modelsDir, catalog?, fetchFn? })`，`listCatalog()`, `listInstalled()`, `isInstalled(modelKey)`, `getModelDir(modelKey)`, `getModelFilePath(modelKey, fileName)`, `importFromFile(modelKey, filePath, opts?)`, `verifyIntegrity(modelKey)`, `pull(modelKey, opts?)`）。
- `./package-manager.ts`（导入写 `./package-manager.js`）：`PackageManager`（`constructor({ unitsDir })`，`installFromDir`, `getCurrentDir`, `getCurrentVersion`, `getLock`, `listInstalled`, `rollback`, `uninstall`）。
- `./offline.js`：`ConnectivityMonitor`（`constructor(opts?)`, `setMode(mode, opts?)`, `poll(force?)`, `getState()`, `isStandaloneOffline()`, `isInternetOffline()`, `onChange(fn)`）、`OfflinePreflight`（`constructor({ energy?, modelStore?, dataCore?, calc?, platformCheck?, nodeId? })`, `run(spec, opts?)`, `verifyFresh(report)`）。

### 2.2 主代理已写好的平台模块（从 `./xxx.js` 导入，已完成且测试通过）
- `./setup-core.js`：`SetupCore`（`constructor({ nodeId?, vault? })`，`runInit({ dataDir, applyAutostart? })`, `checkEnvironment()`, `installAutostart(opts)`）。
- `./remote-core.js`：`RemoteCore`（`constructor({ nodeId, publicKeyPem, privateKeyPem, dataDir?, db? })`，`startPairing()`, `confirmPairing(sessionId, input)`, `addManualTrustedPeer(input)`, `getPeers()`, `getTrustedPublicKey(nodeId)`, `verifyHandshakeProof(input)`, `signHandshakeProof(...)`）。
- `./search-core.js`：`SearchCore`（`constructor({ dataCore?, memory?, connectorSearch?, timeoutMs? })`，`search(opts)`）。
- `./chat-core.js`：`ChatCore`（`constructor({ db?, dataDir?, dataCore?, events? })`，`createThread`, `appendMessage`, `getHistory`, `getContextRefs`, `archiveThread`, `listThreads`）。注意：把 `runtime.db`（同一个 `SqliteDb` 实例）传给它建 `chat_*` 表。
- `./analysis-core.js`：`AnalysisCore`（`constructor({ provider? })`，`analyzeRequirement(text, opts?)`）。
- `./pet-camera-core.js`：`PetOrchestrator`（`constructor({ policy?, adapter?, hardwareAuthorized? })`，`reportState`, `bubble`, `playMotion`）、`CameraManager`（`constructor({ maxBufferFrames?, processFrame? })`）。

## 3. 已完成的各包核心类构造函数与关键方法签名（已实测通过）

- `@pig/storage`：`SqliteDb(filePath)`（`.raw`, `.tx(fn)`, `.migrate()`, `.close()`）、`HlcClock(nodeId)`（`.now()`, `.observe()`）。
- `@pig/contract`：`PigException(code, message, opts?)`（`.code`, `.details`, `.toPigError()`）、`toPigException(err)`、`ulid()`, `newId(prefix)`、`DataFlowClass` 类型。
- `@pig/policy`：`PolicyEngine`（构造可传 `{ db: SqliteDb, policies?: string[] }`）：
  - `authorize(req: { principal: { type: string; id: string }, action: string, resource: string, params?: any, permitTicket?: any, riskClass?: string, context?: Record<string, unknown> }): Promise<{ decision: 'auto_allow'|'policy_allow'|'require_approval'|'forbid', allowed: boolean, reason?: string, riskScore?: number }>`。
  - `issuePermit({ principal, action, resourceRef?, params, maxUses?, ttlMs?, ... })` → `ExecutionPermit` 对象（含 `permitId` 与 `signature`——注意传给 Gateway 核销时 `consumePermit` 接受 `permitId` 字符串或票对象；**Workflow 的 `opts.permitTicket` 传 `permit.permitId` 字符串最稳**，Gateway 调 `policy.consumePermit(ticketIdOrObj, { action, params, ... })`）。
  - `consumePermit(ticket: string | ExecutionPermit, req: { action: string; params?: any; aud?: string }): any`（原子核销 Once 票，重放/篡改抛 `PIG_FORBIDDEN`）。
  - `verifyAuditChain()`, `triggerPanic()`, `isPanicActive()`, `clearPanic()`, `revoke(...)`, `assessRisk(...)`, `setPolicies`/`addPolicies`。
- `@pig/vault`：`CredentialVault`（`constructor({ dir: string, protection?: 'file_key'|'passphrase'|'dpapi', passphrase?: string })`，`putSecret(secret, opts?)` 返回 `{ credentialRef }`、`getSecret(ref)`、`deleteSecret`、`listRefs()`、`rotateSecret`），`redactSecrets`。
- `@pig/events`：`EventBus`（`constructor({ db: SqliteDb, nodeId?, fetchFn? })`——传 `runtime.db`，`publish(input, opts?)`, `subscribe(pattern, handler, opts?)` 返回退订函数, `flushOutbox(opts?)`, `ingestRemote(events, consumerId?)`, `getPendingCount()`, `getDlqCount()`）。`publish` 的 `input` 形如 `{ type, source, subject?, data? }`。
- `@pig/memory-core`：`MemoryCore`（`constructor({ db: SqliteDb, nodeId?, hlc?, embedder?, embeddingModelId?, aclCheck?, logger? })`）：
  - `propose(candidate, ctx?)` → Promise `{ status: 'committed'|'queued'|'skipped', memoryId?, diffBatchId, reason_code? }`（`candidate` 支持 `{ body, kind, sourceKind, maturity?, confidence?, subject: { type, id }, namespace?, scopeNamespace?, sensitivity?, validTo?, provenance?, edge? }`）。
  - `query(q)` → Promise 数组（参数 `{ text?, kinds?, slot?: 'memory_core'|'memory_recall', limit?, caller?, allowedPurpose?, maturity?... }`）。
  - `graphQuery(q)`, `feedback({ memoryId, action, newBody?, suppressSimilar?, caller? })`, `history(id)`, `rollbackBatch(batchId, token?)`, `listProvisional()`, `recordSkillIndexCard(card)`, `skillListCandidates(q)`。
  - 注意：**调用 `propose` 时若 `sourceKind` 未指定**：用户显式调用传 `sourceKind: 'user_stated'`；Memory Agent 自动推断传 `'inferred'`；工具派生传 `'tool_derived'`。显式 `user_stated` 默认 maturity 自动为 confirmed（MemoryCore 内部处理）。
- `@pig/data-core`：`DataCore`（`constructor(opts: { dir: string; nodeId?: string; policy?: any; hlc?: HlcClock; db?: SqliteDb })`——注意 `dir` 是 Data Core 根目录，会在此目录下建 `manifest.db`；传 `dir: path.join(dataDir, 'data-core')` 最干净，`db` 不要与 runtime.db 混用则直接让 DataCore 自建 manifest.db）：
  - 方法：`putBlob`, `getBlobByVersion`, `createObject({ namespace, logicalPath, kind, carrier?, data?, mimeType?, tags?, storagePolicyOverride? }, actor?)`（actor 可为对象或字符串，传宽松参数）、`newVersion`, `readObject(ref, opts?)`（返回含 `data?: Buffer`、`meta`、`version`）、`parseObjectRef`（本包也导出）、`pin`, `unpin`, `runSafeGC`, `mergeObject`, `submitProposal`, `transferAuthority`, `rebuildIndex`, `search({ namespace?, query, limit?, caller? })`, `localStorageStatus`, `getBacklinks`。
  - **DataCore 目录约定**：给 `new DataCore({ dir: path.join(dataDir, 'data'), nodeId })`（或 `path.join(dataDir, 'dc')`），它会自己管自己的 `manifest.db` 与 `blobs/` 和 `search-index/`。确认其 `createObject` 的 `data` 接受 `Buffer | string`。
- `@pig/context`：`ContextManager`（`constructor({ nodeId: string, memoryCoreSource?, memoryRecallSource?, knowledgeSource?, skillSource?, taskSource?, sourceTimeoutMs?, snapshotsDir? })`——**source 适配器注意**：从 Context 报告里，构造选项支持 `memoryCoreSource` / `memoryRecallSource` / `knowledgeSource` / `skillSource` / `taskSource` 函数！请先读 `packages/context/src/manager.ts` 或 `adapters.ts` 确认 source 函数期望的签名（是零参 `() => Promise<CandidateItem[]>` 还是 `(input) => Promise<...>`）——SourceAdapters 文档定义是函数形式；写适配器时用 `async (input?: any) => ...` 兼容所有调用方式并返回候选数组，候选数组元素可返回 `{ body/text/fullText, summary, kind, maturity, sourceKind, confidence, ref, priorityScore/score, ... }`，建议读一眼 `packages/context/src/adapters.ts` 的候选归一化函数按它识别的字段名返回（例如 `fullText` 或 `body`），保证 Memory 候选真正进 7 槽！）。
  - 方法：`reportEnvironment`, `querySituation`, `assembleSnapshot(input, callerContext?)`（input `{ taskSummary, taskId?, sessionId?, targetModel: { modelId, providerId, deployment, origin?, contextWindowTokens?, isOwnedNode? }, budgetProfile? }`），`getSnapshot(id)`, `getRenderedContext(id)`。
- `@pig/provider-core`：`ProviderCore`（`constructor({ configs?, vault?, policy?, events?, fetchFn?, circuitCooldownMs? })`，`addProvider(cfg)`, `addProviderWithSecret(cfg, secret)`, `listProviders()`, `listTargets()`, `resolveTarget(opts?)` 返回 `{ providerId, modelId, deployment, contextWindowTokens, isOwnedNode, ... }`, `complete({ providerId?, modelId?, messages, ... })`, `stream(req)`）。注意 `resolveTarget` 返回字段 `contextWindowTokens`（ContextManager 的 `targetModel` 字段名是 `contextWindowTokens` 还是 `contextWindow`？ContextManager 接受 `contextWindowTokens` 按 05 文档，直接传 `contextWindowTokens`）。
- `@pig/energy-core`：`EnergyCore`（`constructor({ nodeId, db?, reservePercent? })`——传 `db` 时用迁移版本 5000 系列，可与 runtime.db 共用，或自建 `energy.db` 在子目录；传 `db` 直接复用 `runtime.db` 方便），`setPowerSampler`, `refreshSnapshot()`, `getPowerSnapshot()`, `setSnapshot`, `estimateTaskEnergy`, `getBudgetState`, `reserveEnergy`, `releaseReservation`, `getEnergyConstraint`, `setMode`, `getMode`。
- `@pig/calc-core`：`CalcCore`（`constructor({ nodeId, energy, gateway?, db?, llmRanker? })`——`db` 可传 `runtime.db`），`registerCapability`, `registerNodeCapabilities`, `setNodeMeta`, `listCapabilities`, `scorePlacement(req)`。
- `@pig/workflow-core`：`WorkflowEngine`（`constructor({ db, gateway, policy?, events?, provider?, nodeId, dataCore? })`），`createTask({ goal, dag, ... })`, `executeTask(taskId, opts?)`, `resumeTask(taskId, opts?)`, `getTask(taskId)`, `cancel(taskId, opts?)`, `subscribeStream(taskId, lastSeq, emit)`, `resumeStream(...)`。
  - **接线注意**：Workflow 捕获权限挂起依赖两种途径之一（文档 07 §1 与 §8 均已要求实现）：Policy `authorize` 返回 `require_approval` 或 Gateway 抛 `PIG_FORBIDDEN`（`details.decision === 'require_approval'`）。因此 **Gateway 在需要审批且未给有效 permitTicket 时，必须抛 `new PigException('PIG_FORBIDDEN', '操作需要权限审批', { details: { decision: 'require_approval', capabilityId, permissionRequest } })`**，这样 Workflow 就能稳稳识别并挂起为 `paused_input_required`！同时 Policy 内可能自己内置了 `auto_allow` 默认规则，所以内置 Unit 注册 descriptor 时 `requiredPermissions` 不要给普通只读能力乱加空规则拦死正常测试；Policy `policies` 配置可给默认放行非副作用内建 core 调用的策略（见 §4.3）。
- `@pig/agent-core`：`AgentCore`（`constructor({ nodeId, gateway, provider?, policy?, memory?, context?, workflow?, events?, dataDir? })`），`createAgentSession`, `runTask`, `resumeAgentTask`, `getSession`（异步/同步兼容用 `await` 调用）。
- `@pig/routine-core`：`RoutineCore`（`constructor({ db?, events?, workflow?, gateway?, quietHours?, maxProactivePerHour?, cooldownMs? })`），`addRoutine`, `tick`, `evaluateProactive`, `startTimer`, `stopTimer`。
- `@pig/display-core`：`DisplayCore`（`constructor({ db?, events?, routine?, quietHours?, activeScreens? })`），`sendNotification`, `actOnNotification`, `getInbox`, `subscribeUi`, `requestPermissionCard`, `emitUiEvent`。
- `@pig/connector-core`：导出 `ConnectorManager` 与 `createBuiltinConnectors(opts?)`（R2 先用 `new ConnectorManager({ nodeId, policy, vault, gateway, events, db? })` 并 `for (const c of createBuiltinConnectors({ ... })) cm.registerBuiltinConnector(c)`；注册前先看一眼 `packages/connector-core/src/index.ts` 实际导出的工厂签名做防御适配 `typeof factory === 'function' ? factory(...) : []`）。`cm.executeOp(connectorId, opId, input, ctx)` 可调操作。
- `@pig/evolution-core`：`EvolutionCore`（`constructor({ db?, provider?, connectorManager?, policy?, dataDir? })`）。

---

## 4. R2 各文件详细实现要求

### 4.1 `capability.ts` — `CapabilityRegistry` 与 `CapabilityGateway`
- `CapabilityRegistry`：
  - `register(descriptor: Record<string, any> & { capabilityId: string; handler?: (input: any, ctx: any) => Promise<any> | any; unitHost?: SubprocessUnitHost; hostOpId?: string; endpointUrl?: string; timeoutMs?: number })`：内部记录 `{ ...descriptor, nodeId: descriptor.nodeId || localNodeId }`。
  - `unregister(capabilityId, nodeId?)`、`list(filter?)`（返回去掉 `handler` 函数指针的可序列化描述副本）、`resolve(capabilityId)`（返回完整含 handler/unitHost 的内部记录，供 Gateway 内部使用）。
- `CapabilityGateway`：
  - `constructor(opts: { registry: CapabilityRegistry; policy?: any; calc?: any; localNodeId: string; events?: any })`
  - `async invoke<T = unknown>(capabilityId: string, input: unknown = {}, opts?: { signal?: AbortSignal; caller?: any; timeoutMs?: number; targetNodeId?: string; permitTicket?: string | any }): Promise<T>`：
    1. 从 registry `resolve(capabilityId)` 找目标：若指定了 `opts.targetNodeId` 且该 capability 有匹配 `nodeId` 的记录则用对应记录；否则优先本机记录。
    2. 若本机无记录但有 `endpointUrl`（远端节点）→ 用 `@pig/protocol` 的 `H2RpcClient`（或直接 fetch/http2）调远端 `gateway.invoke` RPC（保证 L0/L2 同路径）；若本机无记录且注册表无匹配但有 `calc` → 调 `calc.scorePlacement({ capabilityId, ... })` 选一个远端 Node 走远程调用；实在无候选抛 `PIG_CAPABILITY_UNAVAILABLE`。
    3. **Policy 与 Permit 门控（本地与远程统一执行）**：
       - 判断是否需要权限评估：若 `descriptor.requiredPermissions?.length > 0` 或 `descriptor.riskClass` 为 `'local_write'|'external_side_effect'|'irreversible'` 或 `opts.permitTicket` 非空或 `policy` 配置了严格模式 → 调 `policy.authorize({ principal: { type: caller?.principalType || 'core', id: caller?.principalId || 'runtime' }, action: capabilityId, resource: descriptor.resourceRef || capabilityId, params: input, riskClass: descriptor.riskClass, context: descriptor.cedarContext || {} })`。
       - 若返回 `decision === 'forbid'` 或 `!allowed && decision !== 'require_approval'` → 抛 `PIG_FORBIDDEN`（无 `require_approval` 标记）。
       - 若返回 `decision === 'require_approval'`：
         - 若 `opts.permitTicket` 提供 → 调 `policy.consumePermit(opts.permitTicket, { action: capabilityId, params: input })` 原子核销（抛错即不放行）；
         - 若未提供 `opts.permitTicket` → 抛 `new PigException('PIG_FORBIDDEN', '该操作需要用户审批授权', { details: { decision: 'require_approval', capabilityId, permissionRequest: { capability: capabilityId, summary: ... } } })`。
       - 若 descriptor 没有风险标记（默认普通只读或纯本地 Unit）且传了 `opts.permitTicket`：也可调用 `consumePermit` 做显式核销。内置只读能力默认直接放行保证流畅调用。
    4. 执行本地 handler（包 `Promise.race` 超时——默认 `descriptor.timeoutMs` 或 `opts.timeoutMs` 或 60s，并尊重 `opts.signal` abort）或 `descriptor.unitHost`（若 `hostOpId` 指定或有多个操作则 `unitHost.executeOp(opId, input, ...)`，默认 `unitHost.execute(input, ...)`）。输出若有 `descriptor.outputSchema.safeParse` 可做安全校验（非强制宽松通过）。事件广播 `ai.pig.capability.invoked`（不含大载荷与秘密）。

### 4.2 `mock-openai.ts` — 本地 OpenAI 兼容 Mock 服务
导出 `startMockOpenAiServer(opts?: { port?: number; host?: string; replyText?: string; replyFn?: (body: any) => string; onRequest?: (body: any, headers: any) => void })`：
- 基于 `node:http` `createServer` 监听 `127.0.0.1`（`port: 0` 默认随机端口）。
- `GET /v1/models` → `{ object: 'list', data: [{ id: 'mock-external-llm', object: 'model' }] }`。
- `POST /v1/chat/completions`：记录 headers 与 body；若 `body.stream === true` → 返回 `text/event-stream`，把回复文本切 3 段以 `data: {"id":"chatcmpl-mock","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"..."}}]}\n\n` 输出，最后 `data: [DONE]\n\n` 并结束；否则返回标准 JSON `{ id: 'chatcmpl-mock', object: 'chat.completion', created, model: body.model || 'mock-external-llm', choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } }`。
- 默认 `replyFn`：若 `body.messages` 的 system prompt 包含“JSON”或“action”（Agent 循环用），按上下文智能返回 JSON 字符串：如果消息里还没有 `<untrusted_tool_result>` 且请求可用工具 → 返回 `{"action":"tool","toolName":"compute.code.exec","toolInput":{...}}`？更简单：默认 `replyFn` 返回固定 `"这是来自本地 Mock 外部模型服务的回答。"`，若调用方需要 Agent 工具调用测试可传自定义 `replyFn`；同时若 `opts.mode === 'agent-demo'` 支持内置演示回复逻辑（第一次返回 `action:'final'` 带具体文本，避免默认 demo 卡死）。
- 返回 `{ url: 'http://127.0.0.1:<port>', port, close(): Promise<void>, receivedRequests: any[] }`。

### 4.3 `node-runtime.ts` — `NodeRuntime` 总装配类
`constructor(opts?: { dataDir?: string; nodeId?: string; config?: Record<string, any>; providerConfigs?: any[]; startHttp?: boolean; port?: number })`（构造同步建目录、SqliteDb 句柄，重型初始化放 `async init()` 或构造函数直接同步建大部分对象，`start()` 完成异步启动）：
- 实例属性名（下游场景脚本、CLI 和测试都直接读这些属性）：
  - `dataDir: string`、`nodeId: string`、`config: any`
  - `db: SqliteDb`（`<dataDir>/runtime.db`）、`memoryDb: SqliteDb`（`<dataDir>/memory.db`）
  - `hlc: HlcClock`、`policy: PolicyEngine`（传 `{ db: this.db, policies: defaultPermissiveForCorePolicies }`：默认策略文本给 `permit(principal, action, resource);` 允许常规调用，但 Cedar `forbid`（如 `external_web && sensitivityLevel >= 2`）与 Grant/riskClass 评估仍生效——**注意**：Cedar `permit` 会让 Cedar 层返回 allow，但 `PolicyEngine.authorize` 自身的四态 `assessRisk`（按 riskClass 如 `external_side_effect` → 中/高分 → `require_approval`）依然把高风险外部副作用判为 `require_approval`！不要绕过 `assessRisk`。测试权限挂起时可用 `riskClass: 'external_side_effect'` 或调用显式声明了需审批的 capability 验证）、`vault: CredentialVault`（`<dataDir>/vault`，`file_key` 默认快速稳定）、`events: EventBus`（传 `this.db`）、`lifecycle: LifecycleManager`。
  - `capabilities: CapabilityRegistry`、`gateway: CapabilityGateway`（别名 `registry = capabilities`）。
  - `memory: MemoryCore`（挂 `memoryDb`；`embedder` 注入一个闭包：`async (texts: string[]) => { 调 gateway.invoke('ai.pig.embedding.embed', { texts })，若失败返回 null 让 Memory 自动降级纯 BM25 }`——MemoryCore 的 `embedder` 期望返回 `Float32Array[]`，我们的 embedding-bge 返回 `{ vectors: number[][] }`，闭包里转换为 `result.vectors.map(v => new Float32Array(v))`；若抛错 catch 返回空让 Memory 降级 BM25 不报错）、`embeddingModelId` 固定默认 `'pig-deterministic-hash-1024'`（因为 Runtime 默认注册 hash-fallback 开发向量 Unit 供离线检索跑通，生产切 bge 后自动换 modelId 隔离索引！）。
  - `data: DataCore`（`dir: path.join(dataDir, 'data-core')`、`nodeId`、`hlc`）。
  - `context: ContextManager`（注入 memoryCoreSource / memoryRecallSource / knowledgeSource / skillSource / taskSource 适配函数到 Memory/Data/Skill/Workflow 查询——**先读 `packages/context/src/adapters.ts` 确认函数签名与返回字段归一化**，并配 `archiveRenderer` 可选）。
  - `provider: ProviderCore`（`configs` 来自 `opts.providerConfigs` 或 `config.providers` 或空数组——**默认 Runtime 配置 `providers` 为空，表示外部模型未配置/不可用，演示离线 LLM 挂起最诚实！** 提供 `providerConfigs` 或 `addProvider` 时可用 Mock 服务测通）、`energy: EnergyCore`（`db: this.db` 或独立文件）、`calc: CalcCore`（`energy`, `gateway`, `db: this.db`）。
  - `workflow: WorkflowEngine`（`db: this.db`, `gateway`, `policy`, `events`, `provider`, `nodeId`, `dataCore: data`）。
  - `agent: AgentCore`、`routine: RoutineCore`（传 quietHours 配置）、`display: DisplayCore`（传 routine）、`connector: ConnectorManager`（注册内置 Connectors）、`evolution: EvolutionCore`。
  - `modelStore: ModelStore`（`<dataDir>/models`）、`packageManager: PackageManager`（`<dataDir>/units`）。
  - `connectivity: ConnectivityMonitor`（默认 `online` 或按 `probeWan` 探测，支持手动 `setMode` 模拟离线；默认初始用 `setMode('online')` 避免测试时真实外网探测慢或误判，提供 `startConnectivityProbe` 手动开启轮询）、`preflight: OfflinePreflight`（注入 energy, modelStore, dataCore, calc, platformCheck: `() => ({ ok: this.setup.checkEnvironment().ok })`）。
  - 平台 Core 实例属性：`setup: SetupCore`、`remote: RemoteCore`（传 Ed25519 密钥——从 Vault 读 `node-identity` 或新生成临时密钥对，传 `db: this.db`）、`search: SearchCore`（传 `dataCore: this.data`, `memory: this.memory`）、`chat: ChatCore`（传 `db: this.db`, `dataCore: this.data`, `events: this.events`）、`analysis: AnalysisCore`（传 `provider: this.provider`）、`pet: PetOrchestrator`（传 policy）、`camera: CameraManager`。
- **内置注册到 CapabilityRegistry 与 Calc 的能力（`start()` 中注册）**：
  - 本地存储/记忆/上下文能力：`memory.propose`, `memory.query`, `memory.graph`（`graphQuery`）, `memory.feedback`, `data.put_object`, `data.read_object`, `data.search`, `context.assemble`。
  - LLM 能力 ID：同时注册 `'ai.pig.llm.complete'` 和 `'model.complete'` → handler 调 `this.provider.complete(input)`（如此 Workflow/Agent 通过 Gateway 调 LLM 也统一经过 Provider 外部端点与离线 `PIG_CAPABILITY_UNAVAILABLE` 语义；失败由 Provider 抛 `PIG_CAPABILITY_UNAVAILABLE` 向上传播给 Workflow 挂起）。在 Calc 中注册为 `networkDependency: 'online_optional'`（离线 WAN 断时 LAN 端点仍可用，全不可达时 Gateway 调用抛 `PIG_CAPABILITY_UNAVAILABLE`）。
  - 子进程 Unit Host 接入（**证明子进程独立运行**）：
    - Runtime 默认把 `@pig/unit-code-exec` 和 `@pig/unit-embedding-bge`（`backend:'hash-fallback'` 显式开发向量）通过 **`SubprocessUnitHost`** 子进程方式加载（`entryPath` 指向各 Unit 编译后的 `dist/index.js` 或源码入口 JS——注意 Unit Host 的 `.mjs` 宿主脚本用动态 `import()` 加载目标文件，Node 24 不能直接 import TS `.ts` 文件？Node 24 内置 type stripping **可以** import `.ts`！但更稳妥：Runtime 默认指向 `units/code-exec/dist/index.js` 与 `units/embedding-bge/dist/index.js`（编译后 JS 文件，且这两包保证导出 `operations` map 或 `createUnit`——已在 08 文档要求 `units/code-exec` 导出 `operations = { exec }` 与 `createUnit`，`units/embedding-bge` 请用 `operations` 适配或在 Runtime 里写一个很小的包装器模块 `.mjs` 放到 `dataDir/unit-wrappers/<name>.mjs` 由子进程 fork 加载！**写包装器方案最稳**：Runtime 生成 `dataDir/unit-wrappers/echo.mjs`（或直接内置写 `packages/runtime/src/builtin-units/` 下的纯 `.mjs` 包装文件？生成到 dataDir 最干净无跨包耦合）：在 `dataDir/unit-wrappers/` 写 `code-exec-runner.mjs` 直接内含纯净子进程执行函数（`operations = { run: async (input) => ... }` 调用 spawn node/python）作为内置代码执行 Unit 入口，以及写 `echo-runner.mjs`（支持 echo 和可控 `sleep`/`exit` 用于测试）！同时若 `units/code-exec/dist/index.js` 存在也提供注册入口支持）。
    - 默认注册内置能力：
      - `'compute.code.exec'` → `unitHost`（code-exec 子进程宿主，隔离运行用户脚本）；
      - `'ai.pig.embedding.embed'` → 本机直接函数 handler 调 hash-fallback（或在需要演示子进程时用子进程；默认注册子进程版可验证跨进程 embed 正常返回 `{ vectors, dim, modelId }`）；
      - `'ai.pig.asr.transcribe'` → 若 `units/asr-paraformer/dist` 存在则注册包装（默认 `backend: 'mock'` 仅在用户/场景显式传参时启用，默认传 `sherpa` 时模型缺失如实报 `PIG_CAPABILITY_UNAVAILABLE`——这样诚实符合 ADR-0042，同时提供 `'ai.pig.asr.transcribe.local-mock'` 显式测试桩能力供链路演示，场景报告如实标注 mock）。
    - 同时把本机注册的能力 `calc.registerCapability(this.nodeId, { capabilityId, networkDependency, modelReady: true })` 同步给 Calc Core。
- 生命周期：`async start(opts?: { port?: number }): Promise<this>`（初始化 Setup 环境目录/密钥或简化初始化 → 各模块就绪 → 注册内置能力与 Connectors → 若 `opts.port !== undefined` 或构造传了 `port` / `startHttp: true` 则调 `startHttpServer`）；`async startHttpServer(port = 0, host = '127.0.0.1')` → 返回 `{ host, port, url: 'http://127.0.0.1:<port>' }` 并记 `this.httpUrl`；`async stop()`（先 `stopTimer` 停 Routine、关 HTTP server、停全部 SubprocessUnitHost、`policy`/`events` 定时器清理、关闭所有 `SqliteDb` 句柄——**所有 SQLite 句柄关闭后测试才能正常删除临时目录（Windows 文件锁）！** 确保 `db.close()`、`memoryDb.close()`、以及 data/memory-core 若自己开了别的 DB 也 close 或暴露 close）。

### 4.4 `http-server.ts` — 本机 JSON + SSE API 服务（`node:http` HTTP/1.1）
导出 `createHttpApiServer(runtime: NodeRuntime)` 返回原生 `http.Server`（调用方负责 `server.listen`）或封装类 `RuntimeHttpServer`（`start(port, host)` → `{ host, port, url }`，`stop()` 关闭所有活跃 SSE 响应连接与 server，`url` 属性）。
路由（全部 JSON 请求/响应 UTF-8，CORS `Access-Control-Allow-Origin: *` 方便本机浏览器调试，处理 `OPTIONS` 预检 204）：
- `GET /health` → 200 `{ ok: true, nodeId, status: 'ok', timestamp }`（用于子进程崩溃期间并发测主进程心跳延迟 <50ms）。
- `GET /v1/capabilities` → `{ capabilities }`；`POST /v1/capabilities/invoke` body `{ capabilityId, input, targetNodeId? }` → 调 `runtime.gateway.invoke` 返回 `{ ok: true, result }`。
- `POST /v1/memory/propose`（body 即 candidate）→ MemoryCore `propose`；`POST /v1/memory/query` → `query`；`POST /v1/memory/feedback` → `feedback`；`POST /v1/memory/graph` → `graphQuery`。
- `POST /v1/context/snapshot` → `context.assembleSnapshot(body)`；`POST /v1/context/environment` → `context.reportEnvironment(body)`。
- `POST /v1/data/objects` → `data.createObject`（若 body.dataBase64 则转 Buffer）；`GET /v1/data/object?ref=<ObjectRef>` → `data.readObject`（结果含 `data` Buffer 时转 `{ ...result, dataBase64: result.data.toString('base64'), data: undefined }` 返回 JSON 安全）；`POST /v1/data/search` → `data.search`。
- `POST /v1/tasks` body `{ goal, dag, input?, run?: boolean }` → `workflow.createTask`，若 `body.run !== false` 后台启动 `workflow.executeTask`（不阻塞响应立即返回 `taskId` 与初始任务对象；若 `body.run === 'sync'` 则 await 执行完返回结果）→ 返回 `{ taskId, task }`。
- `GET /v1/tasks/:id` → `workflow.getTask`；`POST /v1/tasks/:id/execute` → 执行；`POST /v1/tasks/:id/resume` → `workflow.resumeTask(id, body)`；`POST /v1/tasks/:id/cancel` → `workflow.cancel(id)`；`GET /v1/tasks` → `workflow.listTasks()`。
- SSE `GET /v1/stream/:taskId?lastSeq=<n>`（也支持 `/v1/tasks/:id/stream`）→ 设置 `Content-Type: text/event-stream; charset=utf-8`、`Cache-Control: no-cache`、`Connection: keep-alive`，写 `: connected\n\n`，调用 `runtime.workflow.subscribeStream(taskId, Number(lastSeq||0), (chunk) => res.write('id: ...\\nevent: pig.chunk\\ndata: ...\\n\\n'))`（注意 `subscribeStream` 返回的可能是取消订阅函数或带 `unsubscribe` 的对象，做兼容处理 `typeof sub === 'function' ? sub : sub?.unsubscribe?.()`）；15s `: ping\n\n` 定时器（`unref`）；客户端 `req.on('close')` 时清除心跳与退订。
- `GET /v1/providers` → `provider.listProviders()`；`POST /v1/providers` → `provider.addProviderWithSecret`（若 body 含 `apiKey`）或 `addProvider`；`POST /v1/providers/probe` → `probeProvider`。
- `POST /v1/preflight` → `preflight.run(body)`；`GET /v1/energy` → `{ snapshot: energy.getPowerSnapshot(), budget: energy.getBudgetState() }`；`GET /v1/policy/audit` → 审计列表与 `policy.verifyAuditChain()`；`POST /v1/policy/panic` → `{ active: body.active ? (policy.triggerPanic(), true) : (policy.clearPanic(), false) }`（返回值统一 `{ ok: true, active: policy.isPanicActive() }`）；`POST /v1/events:ingest` → `events.ingestRemote(body.events, body.consumerId)`。
- 统一错误处理：捕获任何异常用 `toPigException` 转 `PigError`，按 code 映射 HTTP 状态（`PIG_INVALID_ARGUMENT` 400、`PIG_UNAUTHENTICATED` 401、`PIG_FORBIDDEN` 403、`PIG_NOT_FOUND` 404、`PIG_LEASE_LOST`/`PIG_CONFLICT`/`PIG_PRECONDITION_FAILED` 409、`PIG_TIMEOUT` 504、`PIG_CAPABILITY_UNAVAILABLE`/`PIG_ENERGY_CONSTRAINT` 503、其他 500），响应 `{ ok: false, error: pigError }`。

### 4.5 `index.ts` 导出
统一 re-export：`NodeRuntime`、`CapabilityRegistry`、`CapabilityGateway`、`createHttpApiServer` / `RuntimeHttpServer`、`startMockOpenAiServer`，以及从 R1 和平台模块 re-export `SubprocessUnitHost`、`ModelStore`、`PackageManager`、`OfflinePreflight`、`ConnectivityMonitor`、`LifecycleManager`、`SetupCore`、`RemoteCore`、`SearchCore`、`ChatCore`、`AnalysisCore`、`PetOrchestrator`、`CameraManager`。

## 5. R2 自测要求（写在 `packages/runtime/test/runtime-core.test.ts`）
用真实临时目录 `dataDir` 起完整 `NodeRuntime`：
1. `start()` 后各核心属性非空；`gateway.invoke('memory.propose', ...)` 写入一条 `user_stated` 记忆，`gateway.invoke('memory.query', ...)` 中文检索召回成功；`data.createObject` 写入文本后 `data.search` 命中。
2. `startHttpServer(0)` 后用全局 `fetch` 调 `/health`、`/v1/memory/query`、`POST /v1/tasks`（一个 transform + capability 简单 DAG）与 SSE `/v1/stream/:id` 收到 chunk；测完 `stop()` 干净关闭所有句柄与服务器。
3. 子进程 Unit Host 接入 Gateway：`compute.code.exec` 经 `gateway.invoke` 执行 node 计算成功；模拟子进程 `killChild` 期间循环请求 `GET /health` 验证 Runtime 主进程 HTTP 心跳响应 <50ms（允许偶发波动取平均或中位数 <50ms）且子进程之后恢复。
4. 权限闭环：调一个 `riskClass: 'external_side_effect'` 的注册 capability（比如注册一个测试写外部世界的假 capability `test.external.write`，`riskClass: 'external_side_effect'`）→ `workflow.createTask` + `executeTask` → Policy 判 `require_approval`（若默认 permit 策略让 Cedar allow 但 assessRisk 判中高风险 require_approval，验证真实 PolicyEngine 行为；若 PolicyEngine 默认策略直接 `auto_allow`，则在测试里显式给 PolicyEngine 传一条 forbid 或 policy grant 规则配置，确保权限门控真实生效并把请求流程跑通）。如验证 Policy 默认策略与预期有出入，请在返回报告中如实说明实际 `PolicyEngine.authorize` 的判定逻辑以便主代理统一调整。
