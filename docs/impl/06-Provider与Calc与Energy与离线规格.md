# 06 — Provider Core、Energy Core、Calc Core 实现规格

## 1. `@pig/provider-core`（`packages/provider-core/src/`）

**边界（ADR-0035、0040）**：只接外部模型服务（用户 OpenAI 兼容 API、用户自部署的 OpenAI 兼容端点、Anthropic API、经浏览器 Connector 的网页会话预留接口）；不内置、不下载、不启动本地通用 LLM。密钥只存 `credentialRef`（明文只在 `Vault` 内部读取后放进请求 Header，绝不写日志、绝不进错误 message）。Provider 内置路由（`model.route` 预留），不独立设 Router Core。

### 1.1 类型与导出
- `ProviderConfigSchema`：`{ providerId: string, type: 'openai-compatible'|'anthropic', baseUrl: string, models: Array<string | { id: string; contextWindowTokens?: number }>, credentialRef?: string, defaultModel?: string, deployment?: 'local'|'lan'|'cloud'|'external_web', isOwnedEndpoint?: boolean, timeoutMs?: number, headers?: Record<string,string>, enabled?: boolean }`。提供归一化辅助 `normalizeProviderConfig(cfg)`（把 models 字符串项规范成带默认 `contextWindowTokens: 32768` 的对象，enabled 默认 true，timeoutMs 默认 60000）。
- `ProviderTarget` 类型：`{ providerId: string; modelId: string; deployment: 'local'|'lan'|'cloud'|'external_web'; origin: string; contextWindowTokens: number; available: boolean; reason?: string; isOwnedNode: boolean }`。
- `ModelUnavailableError` 可用 `new PigException('PIG_CAPABILITY_UNAVAILABLE', '当前无可用模型服务（外部 Provider 不可达或处于离线状态）', { retryable: true, details: { reason: 'no_available_model_provider' } })`（重试恢复后由 Workflow 唤醒）。

### 1.2 `ProviderCore` 类 API
`constructor(opts?: { configs?: ProviderConfig[]; vault?: any; policy?: any; events?: any; fetchFn?: typeof fetch })`
- `addProvider(cfg)`：Zod 校验 + 归一化；若 `cfg` 携带临时 `apiKey`/`secret` 字段则要求先经 `vault.putSecret` 转为 `credentialRef`（提供 `addProviderWithSecret(cfg, secret)` 一步完成并返回脱敏配置），**绝不把 `apiKey` 明文留在内部 `configs` 字段里**。写内存 Map。
- `removeProvider(providerId)`、`listProviders()`（返回配置副本去掉任何敏感 header 值，附 `hasCredential: Boolean(credentialRef)`）、`updateHealth(providerId, ok, reason?)`。
- `resolveDeployment(cfg)`：若显式传 `deployment` 用配置值，否则解析 `baseUrl`：host 为 `127.0.0.1`/`localhost`/`::1` → `'local'`；私网 IPv4（`10.`、`192.168.`、`172.16~31.`）或 `.local` → `'lan'`；其余 → `'cloud'`。`isOwnedNode`：若显式 `isOwnedEndpoint` 用它；否则 loopback（本机进程）默认 `true`，`deployment === 'lan'` 默认 `false`（陌生 LAN 主机不算自有受信 Node），外部公网默认 `false`。
- `listTargets(): Promise<ProviderTarget[]>`：返回所有 enabled 配置的目标列表，附当前可用性缓存（初始未探测标 `available: true` 除非已知离线不可用，路由失败时才按熔断期标不可用）。
- `resolveTarget(opts?: { providerId?: string; modelId?: string; dataFlow?: DataFlowClass; preferOwned?: boolean }): Promise<ProviderTarget>`：
  - 过滤 enabled、未在熔断冷却期、且若传 `dataFlow` 经 `evaluateDataFlow`（或本包内实现同逻辑）判定 `'allow'` 的 Provider（owned_nodes_only 对非自有受信目标拒绝；`cloud` 需要模型在 models 列表匹配）。
  - 若全部候选因 DataFlow 被拒 → 抛 `PIG_FORBIDDEN`（message 说明 DataFlow 策略不允许发往外部云端）；若因熔断/离线不可用全部被排除 → 抛 `PIG_CAPABILITY_UNAVAILABLE`（`details.reason = 'no_available_model_provider'`）。
- `probeProvider(providerId, timeoutMs?): Promise<{ ok: boolean; reason?: string }>`：`GET {baseUrl}/models`（OpenAI 兼容；Anthropic 可发最小 `/v1/models` 或只做连通 HEAD，401 也代表端点在线可达——把 401/403 视为端点可达但凭据问题，标 `ok: true, authWarning: true`）；网络异常/超时返回 `{ ok: false }`。
- `complete(req: { providerId?: string; modelId?: string; messages: Array<{ role: string; content: string }>; temperature?: number; maxTokens?: number; responseFormat?: unknown; dataFlow?: DataFlowClass; timeoutMs?: number; signal?: AbortSignal }): Promise<{ content: string; modelId: string; providerId: string; usage?: Record<string, number>; deployment: string }>`：
  - 按优先级/偏好选目标（`resolveTarget` + 若指定 `providerId` 只试该 provider；否则按 owned 优先或列表顺序尝试多个健康 Provider）。
  - OpenAI 兼容：POST 到规范化 URL（`baseUrl` 去尾 `/`；若以 `/chat/completions` 结尾直接用，若以 `/v1` 结尾加 `/chat/completions`，否则加 `/v1/chat/completions`）。Header：`Content-Type: application/json`；若有 `credentialRef` 且 `vault` 存在则取 secret（字符串直接作 token，对象取 `apiKey || token || password`）加 `Authorization: Bearer <key>`，但**不覆盖调用方 `headers` 中显式非秘密头**。Body：`{ model, messages, temperature?, max_tokens?, stream: false, response_format? }`。
  - Anthropic：POST `{baseUrl}/v1/messages`（若 baseUrl 已含 `/v1` 则 `/messages`），Header `x-api-key`, `anthropic-version: 2023-06-01`，把 `role==='system'` 合并到顶层 `system` 字段，messages 仅 user/assistant，`max_tokens` 默认 1024，解析 `content[].text` 拼接。
  - 超时控制：`AbortSignal.timeout(timeoutMs)` 与外部 `signal` 合并（`AbortSignal.any`）；网络错误/超时（`ECONNREFUSED`、`fetch failed`、`TimeoutError`、`AbortError` 非外部主动取消）标记熔断（默认冷却 10s）并尝试下一候选 Provider；HTTP 429 / 5xx 标 retryable 尝试下一候选；全部候选失败抛 `PIG_CAPABILITY_UNAVAILABLE`（`retryable: true`）。HTTP 400 参数错误不盲目换 provider（可抛 `PIG_UPSTREAM_ERROR` 或尝试一次备用模型，简单起见标记非重试错误）。
- `async *stream(req): AsyncGenerator<{ delta: string; done?: boolean; modelId?: string; usage?: Record<string, number> }>`：与 `complete` 相同的选址/鉴权/脱敏规则，OpenAI 请求 `stream: true`，解析 SSE 流（按 `\n\n` 分事件块、提取 `data: ...` 行、跳过空行和 `[DONE]`，解析 `choices[0].delta.content`），逐块 yield `{ delta }`，结束 yield `{ delta: '', done: true, modelId }`；Anthropic 解析 `content_block_delta` 的 `delta.text`。对外部信号取消抛 `PIG_CANCELLED`。

## 2. `@pig/energy-core`（`packages/energy-core/src/`）

**边界（ADR-0007、0008）**：Energy Core 每 Node 必有本地实例，管快照、能耗区间估算、账本与能源约束红线；**不替 Calc 选址**。

### 2.1 `PowerSnapshot` 数据模型
提供 `PowerSnapshotSchema` 与类型（支持嵌套 `{ value, meta: { quality: 'measured'|'estimated'|'unknown', source } }` 结构，并提供 `normalizePowerSnapshot(input)` 同时兼容简单平铺数字字段方便注入）：
- `nodeId, collectedAt(ISO), expiresAt(ISO 默认 collectedAt+60s)`、`powerSource: 'ac'|'battery'|'usb'|'wireless'|'dock'|'unknown'`、`chargingState: 'charging'|'discharging'|'full'|'not_charging'|'unknown'`、`netDischarging: boolean`（true 表示耗电，含插电倒扣）；
- 嵌套 `V` 字段：`batteryPercent`（无电池时 `value: null`，**不能写 100**）、`availableEnergyWh`、`usableFullCapacityWh`、`dischargeWatts`（正数耗电）、`estimatedRuntimeSec`；
- `adapterOrInputQuality: 'adequate'|'limited'|'unknown'`、`batterySaverOn: boolean|null`、`capacityLevel: 'critical'|'low'|'normal'|'high'|'full'|'unknown'`；
- `thermal: { status: 'nominal'|'fair'|'serious'|'critical'|'unknown', tempC: number|null, quality }`、`health: { cycleCount: number|null, fullChargeDesignRatio: number|null }`、`systemLoad: { cpuUtil: number|null, gpuUtil: number|null, memAvailableBytes: number|null }`。
提供 `makeDefaultDesktopSnapshot(nodeId)`（台式机无电池默认 `powerSource: 'ac'`, `chargingState: 'full'`, `netDischarging: false`, `batteryPercent.value = null`, `capacityLevel: 'full'`, `thermal.status: 'nominal'`）方便桌面测试与默认实例。

### 2.2 `EnergyCore` 类
`constructor(opts: { nodeId: string; db?: SqliteDb; reservePercent?: number; defaultFullCapacityWh?: number })`（若未传 `db` 在临时目录建独立 `energy.db`；迁移版本号 5000~5099）：
表：
- `power_snapshots(node_id TEXT PRIMARY KEY, snapshot_json TEXT NOT NULL, updated_at INTEGER NOT NULL)`
- `energy_history(key TEXT PRIMARY KEY, samples INTEGER NOT NULL, ewma_watts REAL NOT NULL, ewma_duration_sec REAL NOT NULL, m2 REAL NOT NULL DEFAULT 0, updated_at TEXT NOT NULL)`
- `energy_reservations(reservation_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, energy_wh REAL NOT NULL, state TEXT NOT NULL, valid_until INTEGER NOT NULL, created_at TEXT NOT NULL, released_at TEXT)`。
方法：
- `setSnapshot(snapshot)`（归一化补 `expiresAt` 与 `nodeId`，落库并返回）、`getPowerSnapshot()`（返回最近一次快照，若已过期标记 `stale: true` 字段但不伪造新测量；若注入 `sampler` 回调 `setPowerSampler(fn)` 且过期则先调用 `await sampler()` 更新再返回）。`async refreshSnapshot(): Promise<PowerSnapshot>`。
- `estimateTaskEnergy(profile: { computeClass?: 'light'|'cpu_heavy'|'gpu_req'|'npu_opt'; unitId?: string; modelId?: string; sizeBucket?: string; expectedDurationSec?: number; defaultWattsHint?: number })`：
  - 先验功率模板（W）：`light: 8`, `cpu_heavy: 45`, `gpu_req: 120`, `npu_opt: 18`（台式机插电也给出估算但标注来源）。
  - 查 `energy_history` 键 `${unitId??'-'}:${modelId??'-'}:${sizeBucket??'default'}:${profile.computeClass??'light'}`：`samples < 5` → `confidence: 'low'`，`>=5` → `'medium'`，`>=30` → `'high'`；有历史时用 `ewmaWatts` 与 `ewmaDurationSec`（若未显式给 `expectedDurationSec`）。
  - `expected` runtimeSec = 估计时长；`conservative` runtimeSec = `expected * 1.4`；能耗 Wh：`expected = expectedWatts * expectedRuntimeSec / 3600`，`min = expected * 0.8`，`conservative = expected * 1.4`（若历史样本方差大系数上调到 1.5）。返回 `{ runtimeSec: { expected, conservative }, energyWh: { min, expected, conservative }, confidence }`。
- `recordExecutionEnergy({ unitId?, modelId?, sizeBucket?, computeClass?, durationSec, avgWatts })`：更新对应 key 的 `samples+1`、EWMA（α=0.3）与 `m2` 方差递推。
- `getBudgetState(snapshot?)`：读当前快照，`E_now` = `availableEnergyWh.value`（若为 null 且接 AC 电返回 `{ acPower: true, E_now: null, E_allocatable: Infinity, ... }` 方便桌面 AC 预算判断；`E_now unknown` 且非 AC 时账本标注 `battery_unknown` 不接离线保障预留）。电池模式：`E_reserve = usableFullCapacityWh.value * reservePercent`（reservePercent 默认 `0.20`），`E_committed = Σ active 且未过期 energy_reservations.energy_wh`，`E_allocatable = max(0, E_now - E_reserve - E_committed)`。
- `reserveEnergy({ taskId, energyWh, ttlMs? }): EnergyReservation`（创建 `state: 'active'` 记录，返回 `{ reservationId, taskId, energyWh, validUntilTaskStart: epochMs, state: 'active' }`）；`releaseReservation(reservationId, actualWh?): void`（标 `released` 并结算/释放 committed）。
- `getEnergyConstraint(opts?: { taskEnergyWh?: number; allowEmergencyReserve?: boolean }): { allowed: boolean; reason?: string; hardConstraints: string[]; thermalStatus: string }`：
  - 若 `thermal.status === 'critical'` → 硬拒 `allowed: false, reason: 'thermal_critical'`；
  - 若当前模式为 `'Emergency Reserve'` 或电池 `capacityLevel === 'critical'` 且非插电且非 `allowEmergencyReserve` → `allowed: false, reason: 'emergency_reserve_protected'`；
  - 若电池模式且传了 `taskEnergyWh`：`taskEnergyWh > E_allocatable` → `allowed: false, reason: 'energy_budget_exceeded'`（同时检查预计续航时间）。
- 模式管理：`getMode(): EnergyMode`、`setMode(mode)`（支持 `'Balanced' | 'Performance' | 'Battery Saver' | 'Emergency Reserve' | 'Offline Completion'`）；放电速率漂移 `observeDischargeRate(actualWatts)` 连续 2 周期 `actual > 1.5*estimated` 时触发回调或返回 `{ recalibrate: true, adjustedEremainingEst }`。

## 3. `@pig/calc-core`（`packages/calc-core/src/`）

**边界（ADR-0041、0008、0011）**：能力匹配与选址评分，不决定电量是否可用（问 Energy Core）。算力位置不写死。

### 3.1 `CalcCore` 类与导出
- `CapabilityDescriptor`（从 `@pig/contract` 或本包导出宽松 interface）含：`capabilityId, version?, owner?, nodeId, computeProfile?, networkDependency?: 'offline_capable'|'online_optional'|'online_only', requiredPermissions?: string[], partitionPolicy?, modelReady?: boolean, estimatedRamMb?, labels?: Record<string, unknown>`。
- `constructor(opts: { nodeId: string; energy?: any; gateway?: { invoke: (...a: any[]) => Promise<any> }; db?: SqliteDb; policy?: any; llmRanker?: (candidates: any[]) => Promise<{ rankedNodeIds?: string[]; reason?: string }> | null })`（迁移版本号 5500~5599 建 `node_capabilities(capability_id TEXT, node_id TEXT, descriptor_json TEXT, updated_at TEXT, PRIMARY KEY(capability_id, node_id))` 与 `node_meta(node_id TEXT PRIMARY KEY, meta_json TEXT, updated_at TEXT)`）。
- `registerCapability(nodeId, descriptor)`（`descriptor.nodeId = nodeId` 存 SQLite）、`registerNodeCapabilities(nodeId, descriptors)`（替换该 Node 的能力列表）、`removeNodeCapabilities(nodeId)`、`listCapabilities(capabilityId?)`。
- `setNodeMeta(nodeId, meta)` / `getNodeMeta(nodeId)`（`meta: { online?: boolean; wanReachable?: boolean; reachable?: boolean; userActiveNow?: boolean; isOwnedNode?: boolean; powerSnapshot?: any; labels?: Record<string, unknown> }`）。本机默认 `online: true, reachable: true, isOwnedNode: true`。
- `scorePlacement(req: { capabilityId: string; taskId?: string; computeProfile?: { expectedDurationSec?: number; computeClass?: string; memoryMb?: number; dataSizeMb?: number }; offlineRequirement?: 'must_offline'|'offline_preferred'|'online_required'; offlineMode?: 'online'|'internet_offline'|'grid_partition'|'standalone'; wanReachable?: boolean; reachableNodeIds?: string[]; requiredLabels?: Record<string, unknown>; dataFlow?: DataFlowClass; priorityAutoTask?: boolean; userInteractive?: boolean; deadline?: string; userPreference?: 'local_first'|'lan_prefer'|'remote_prefer'; energyWhEstimate?: number; enableAiTieBreak?: boolean })` → `Promise<PlacementResult>`：
  - `PlacementResult = { selectedNodeId: string | null; ok: boolean; candidates: Array<{ nodeId: string; score: number; cost: number; priorityTier: number; reasons: string[] }>; rejected: Array<{ nodeId: string; reason: string }>; usedLayer: 'L1' | 'L2' | 'fallback_L1'; reason?: string; latestStartTime?: string }`。
  - **L1 硬门槛**（逐候选排除并写 `rejected` 原因）：
    1. 能力已注册匹配 `capabilityId`；
    2. Node 可达性：离线模式为 `standalone` 仅允许 `nodeId === this.nodeId`；`internet_offline` 禁止公网依赖且排除 `online_only` 能力；若传 `reachableNodeIds` 则仅列表内或本机可达；`must_offline` 排除 `networkDependency === 'online_only'`；
    3. 模型/Unit 就绪：若 descriptor `modelReady === false` 拒绝（`model_not_ready`）；
    4. 资源下限：`computeProfile.memoryMb` 超过 descriptor `estimatedRamMb` 或节点可用内存则拒绝（若有声明）；
    5. DataFlow：若 `req.dataFlow` 非空，按候选 Node `isOwnedNode` 和标签数据流判断（`owned_nodes_only` 仅允许 `isOwnedNode === true` 的候选 Node）；
    6. Energy 约束：调用本候选 Node 的 energy 约束（本机候选直接查注入的 `this.energy.getEnergyConstraint({ taskEnergyWh })`；远端候选若 descriptor 携带 `energyConstraint` 或 `powerSnapshot` 则查 `thermal.status === 'critical'` / `emergency` 拒绝，无远端能源数据时不盲目拒但加软风险分）——硬拒原因 `energy_constraint`。
  - **六层优先级 `priorityTier`（数字越小越优先）**：①安全权限硬红线（`thermal serious/critical` 或权限拒绝 tier 1，严重受限非必要不派）②用户体验/手边保护（候选 `userActiveNow === true` 且后台重任务 `!userInteractive && computeClass` 非 light → tier 2 降权）③联系用户保底（无法完成但需通知为 tier 3 标记位，常规计算不进此档除非用户标记必须联系）④核心保电/常规优先级（默认 tier 4）⑤闲置插电优先（候选节点 `powerSource==='ac'` 或 `isCharging` 且 `userActiveNow === false` → tier 5 优先）⑥特殊情况优先完成（`priorityAutoTask` 或距 deadline < `t_conservative*1.5` 的紧急任务可提升档位到 tier 2.5/数字 2）。实现清晰可解释的 `priorityTier` 数值与排序，并把六层说明写入 `reasons`。
  - **L1 公式**：`Cost = w_t*(T_queue + T_run_expected) + w_e*E_from_battery + w_d*T_data_transfer + w_r*RiskScore - w_u*UserBonus`（默认权重 `{ w_t: 1, w_e: 2.5, w_d: 0.2, w_r: 1, w_u: 3 }`，按 Energy 模式调节：`Battery Saver` 加大 `w_e` 到 8、`Performance` 加大 `w_t` 到 2.5 减 `w_e`、`Emergency Reserve` 只选 AC 或近零耗电、`Offline Completion` 偏好本地可达）；`E_from_battery` 仅电池放电时按 `energyWh` 计，AC 插电为 0；用户偏好 `'local_first'` 给本机 `UserBonus` 加分。
  - 排序先按 `(priorityTier ASC, cost ASC)` 取 Top 候选；`selectedNodeId = 第一名 nodeId`。若无任何候选通过硬门槛：若 `userPreference` 允许降级且无离线硬要求可适当放宽软约束（不放宽 DataFlow 和 Energy 红线），仍无则 `ok: false, selectedNodeId: null` 附全部 `rejected` 原因（上层据此离线挂起或延后，不伪造完成）。
  - **L2 A-B 三层 AI 冲突裁决**（`enableAiTieBreak` 或前两名 `cost` 差距 < 5% 且 `llmRanker` 注入时）：把 Top-3 量化后果（预计耗时、耗电 Wh、是否占手边机、风险分）传给 `llmRanker`，在其返回合法候选 ID 时采用其排序理由，再用本地硬红线复核（复核不过回退 L1，`usedLayer = 'fallback_L1'`）；`llmRanker` 报错或超时（2s 超时 `Promise.race`）回退 L1（`usedLayer = 'fallback_L1'`）。

## 4. 测试必验项
- Provider：本地起 Mock OpenAI HTTP 服务器测 `complete`（非流式 JSON）与 `stream`（SSE 多 chunk 拼接），验证 Vault `credentialRef` 注入 `Authorization` 而 `listProviders()` 与错误消息不含明文 key；Mock 服务器全关停时 `complete` 抛 `PIG_CAPABILITY_UNAVAILABLE`（`details.reason='no_available_model_provider'`）且 provider 熔断标记生效；`owned_nodes_only` 拒绝向未标 owned 的 cloud provider 发送；Anthropic 请求格式测试。
- Energy：区间估算 `conservative = 1.4*expected` 与历史样本 `<5 low / >=5 medium`；`E_allocatable` 扣除 `E_reserve`（默认 20%）与 `E_committed`；预留/释放账本增减；thermal critical 与 Emergency Reserve 硬拒；无电池台式机 `batteryPercent.value === null`。
- Calc：能力不写死（手机/电脑同名 `ai.pig.asr.transcribe` 都注册都能入选）；`owned_nodes_only` 排除非自有 Node；`must_offline` / `standalone` 排除在线依赖与远端；Battery Saver 模式偏好低耗电 AC；`userActiveNow` 手边机后台重活降档；`llmRanker` 超时时回退 L1 且不违反硬红线。
