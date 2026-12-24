# 09 — 补充非视觉 Core 实现规格（Setup / Remote / Search / Chat / Analysis / Pet 编排 / Camera 隐私）

为确保 v1.3 §4.1 的 **18 个 Core** 全部有非视觉代码落地（视觉与平面造型除外），以下 Core 以独立模块形式落在 `@pig/runtime` 包内（文件归属本规格固定，Runtime 总装配 `NodeRuntime` 负责实例化并导出）：

| v1.3 Core 名 | 实现类（文件 `packages/runtime/src/`） | 核心边界 |
|---|---|---|
| `Setup` | `SetupCore`（`setup-core.ts`） | 安装初始化/目录与密钥引导/自启动配置生成/环境检查；自启动写 OS 配置默认需显式 `apply: true` |
| `Remote` | `RemoteCore`（`remote-core.ts`） | 组网端点地址簿、SAS 配对码交换与 Ed25519 公钥互信 TrustStore、挑战签名握手验证；不假设同 Wi-Fi 可信 |
| `Search` | `SearchCore`（`search-core.ts`） | 跨源检索编排（Data Search Index + Memory + Connector 可选源）、统一去重与 RRF 排序、实时 ACL 过滤；不写爬虫 |
| `Chat` | `ChatCore`（`chat-core.ts`） | 会话线程索引与元数据 SQLite，原始消息批次归档 Data Core 不可变 Object（Pinned ObjectRef），归档触发记忆整理请求事件；人格提示词配置 |
| `Analysis` | `AnalysisCore`（`analysis-core.ts`） | 需求拆解产出 `TaskComputeProfile`（供 Calc 消费），只拆解画像不执行工具；外部 LLM 不可用时确定性规则拆解兜底 |
| `Pet`（可选接口编排） | `PetOrchestrator`（`pet-camera-core.ts`） | `PetAdapter` 接口（`voice.in/out, ui.floatingInput, motion.play, app.launch, state.report`）；软件 Pet 默认实现只发 UI 数据事件；硬件 motion 校验 `pet.hardware.motion` 权限与限速/限力上限 |
| `Camera`（可选隐私采集） | `CameraManager`（`pet-camera-core.ts`） | 采集状态机与常驻隐私指示事件；默认内存环形缓冲**不存原图**，仅显式授权保存才落盘；外部帧处理回调接口 |

其余 11 个非视觉 Core（Provider、Calc、Energy、Agent、Memory、Evolution、Data、Workflow、Routine（含 Life 主动子模块）、Display 的数据/通知边界）已在文档 03~07 独立成包。

---

## 1. `SetupCore`（`setup-core.ts`）
- `constructor(opts: { nodeId?: string; vault?: any })`
- `async runInit(opts: { dataDir: string; applyAutostart?: boolean }): Promise<InitReport>`：
  - 创建 `dataDir`、`models`、`units`、`blobs`、`vault`、`backups` 子目录；
  - 若 Vault 中没有 `node-identity` 则生成 Ed25519 密钥对并 `vault.putSecret({ privateKeyPem, publicKeyPem })` 存为 `node-identity` 引用（私钥不进 JSON 配置）；
  - 写入初始 `pig.config.json`（若不存在，存在则合并保留用户修改；只存 `nodeId`, `listen`, `deployment`, `life`, `providers`（仅 `credentialRef` 等无秘密字段））；
  - 若 `applyAutostart: true` 调用 `installAutostart({ dataDir, nodeExe: process.execPath, cliPath })`。
- `installAutostart(opts)`：
  - Windows：生成注册表启动项命令或写 `Startup` 文件夹 `.cmd`/`.vbs` 启动脚本（路径含空格正确加引号）或 PowerShell `Set-ItemProperty HKCU:\Software\Microsoft\Windows\CurrentVersion\Run PIG`（通过 `spawnSync('reg', ['add', ...], { shell: false })`）；
  - Linux：写 `~/.config/systemd/user/pig.service`（不写系统目录）；
  - 默认 `dryRun` 返回将写入的内容预览，`apply: true` 才真正执行。
- `checkEnvironment(): EnvCheckReport`：检查 Node 版本 ≥24、`node:sqlite` 可用且 FTS5 `CREATE VIRTUAL TABLE ... USING fts5` 实测通过、`crypto.argon2Sync` 是否存在、Cedar WASM 可用性（由外部探测或动态 import）、平台信息（platform/arch/libc），每项给 `{ name, ok, detail }` 与总体 `ok`。

## 2. `RemoteCore`（`remote-core.ts`）
- `constructor(opts: { nodeId: string; publicKeyPem: string; privateKeyPem: string; dataDir?: string; db?: SqliteDb })`（若传 `db` 用迁移版本 8000~8099 建 `remote_peers(node_id TEXT PRIMARY KEY, public_key_pem TEXT NOT NULL, fingerprint TEXT NOT NULL, endpoints_json TEXT NOT NULL, paired_at TEXT NOT NULL, sas_verified INTEGER NOT NULL DEFAULT 1)` 与 `pairing_sessions(session_id TEXT PRIMARY KEY, sas_code TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, verified INTEGER NOT NULL DEFAULT 0)`）。
- `startPairing(): { sessionId: string; sasCode: string; publicKeyFingerprint: string; expiresAt: string }`：生成 **6 位数字 SAS 码**（`crypto.randomInt(100000, 999999)` 或 6 位前导零补满 `String(crypto.randomInt(0, 999999)).padStart(6, '0')`），有效期默认 5 分钟。
- `confirmPairing(sessionId, { peerNodeId, peerPublicKeyPem, peerEndpoints, sasCode }): { ok: boolean; peer?: PairedPeer; reason?: string }`：校验 session 存在、未过期、用户传入的 `sasCode` 与本地生成的 `sasCode` 完全一致（且对方公钥非自己公钥）；通过则计算指纹 `sha256Hex(publicKeyPem).slice(0,32)` 写 `remote_peers` 信任库并标 `sas_verified=1`，发事件/返回信任条目；不一致抛 `PIG_FORBIDDEN`。
- `addManualTrustedPeer({ nodeId, publicKeyPem, endpoints })`：显式手工添加受信节点（管理员配置）。
- `verifyHandshakeProof({ nodeId, timestamp, nonce, signatureHex }): { ok: boolean; reason?: string }`：查 `remote_peers` 公钥，要求 `nodeId` 已配对、`Math.abs(now - Date.parse(timestamp)) < 120_000`（2 分钟防重放窗口），`crypto.verify(null, Buffer.from(JSON.stringify({ nodeId, timestamp, nonce })), publicKeyPem, Buffer.from(signatureHex, 'hex'))` 验签通过（提供 `signHandshakeProof(privateKeyPem, nodeId, nonce)` 静态/实例方法供客户端生成）。
- `getPeers()`、`getTrustedPublicKey(nodeId)`、`resolveEndpoint(nodeId)`。

## 3. `SearchCore`（`search-core.ts`）
- `constructor(opts: { dataCore?: any; memory?: any; connectorSearch?: Array<{ sourceId: string; search: (q: string, opts?: any) => Promise<any[]> }> })`
- `async search(opts: { query: string; sources?: Array<'knowledge'|'memory'|'connector'>; limit?: number; caller?: any; dataFlow?: any }): Promise<{ results: UnifiedSearchResult[]; sourcesQueried: string[]; failedSources: Array<{ source: string; reason: string }>; tookMs: number }>`：
  - 并发查询所选源（每源超时 2s 失败记 `failedSources` 不阻塞整体）。
  - 结果归一为 `{ id, source: 'knowledge'|'memory'|'connector', ref, title, snippet, score, versionId?, metadata? }`。
  - 跨源去重：若 `metadata.objectId` 相同或规范化 URL 相同或 `sha256Hex(normalizeTitle+snippet前100字)` 相同则合并（保留多来源标记 `alsoFrom: string[]` 并累加 RRF 排名分）。
  - 统一 RRF 排序 `Σ 1/(60 + rankInSource)` × 时间新鲜度微调；默认 Memory 结果若 `provisional` 标签注明；返回 Top `limit`（默认 20）。

## 4. `ChatCore`（`chat-core.ts`）
- `constructor(opts: { db: SqliteDb; dataCore?: any; events?: any; systemPrompt?: string })`（迁移版本 8100~8199 建 `chat_threads(thread_id TEXT PRIMARY KEY, title TEXT, persona_id TEXT, created_at TEXT, updated_at TEXT, last_object_ref TEXT, archived INTEGER DEFAULT 0)` 与 `chat_messages(message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL, object_ref TEXT)`）。
- `createThread({ title?, personaId?, threadId? })` → `threadId`；`setPersona(threadId, personaId, systemPrompt)`（人格/系统提示配置存元数据）。
- `appendMessage({ threadId, role: 'user'|'assistant'|'system'|'tool', content, refs? })` → `messageId`（若注入 `dataCore` 则把消息批次/单条以 JSON Object 写入 Data Core `session` Namespace 得到 Pinned `ObjectRef` 存入 `object_ref` 与 `last_object_ref`，正文同时在本地 `chat_messages` 索引方便快速读取，或者严格以 Data Core Object 为正文权威、`chat_messages` 只存引用——按 ADR 六类权威“Session History = Chat Core 线程 + Data Core Append-only 不可变消息批次 Object”，因此 **`chat_messages` 表不存权威正文，只存 `message_id, thread_id, role, object_ref` 索引**；简单查询正文通过 `dataCore.readObject(object_ref).data` 读取；为兼顾离线/无 DataCore 退化可落本地缓冲表标 `pending_archive`）。实现清晰：存 `content_cache` 字段仅作本地缓存读取，`object_ref` 为归档 Pinned 引用，读取接口优先返回并标 `authoritativeRef`。
- `getHistory(threadId, limit?)` → 消息数组；`getContextRefs(threadId)` → 最近归档 Pinned `ObjectRef[]`（供 ContextManager `recentTurnRefs` 使用）。
- `archiveThread(threadId)`：将未归档消息批次写 Data Core 不可变 Object、标 `archived=1`，发 `ai.pig.session.archived` 事件（载荷 `{ threadId, batchObjectRef, messageCount }`）供后台 MemoryDiff 记忆整理订阅（**会话归档点是 MemoryDiff 三个触发时机之一**）。`listThreads()`。

## 5. `AnalysisCore`（`analysis-core.ts`）
- `TaskComputeProfileSchema` / 类型：`{ computeClass: 'light'|'cpu_heavy'|'gpu_req'|'npu_opt', summary: string, requiredCapabilities: string[], estimatedMemoryMb: number, estimatedDurationSec: { min: number; expected: number; max: number }, offlineRequirement: 'must_offline'|'offline_preferred'|'online_required', sensitivityLevel: number, dataFlow: any, needsLlm: boolean, riskHints: string[] }`。
- `AnalysisCore` `constructor(opts?: { provider?: any })`；`async analyzeRequirement(text, opts?: { preferLocalOnly?: boolean; availableCapabilities?: string[] }): Promise<TaskComputeProfile>`：
  - 若 `provider` 可用则尝试带超时（默认 8s）请求 LLM 输出 JSON 并经 Zod `safeParse` 校验；**任何失败、超时或离线无模型均无缝回退确定性规则拆解**（返回画像标 `source: 'deterministic_fallback'`）。
  - 确定性规则：关键词匹配算力档位（“向量/嵌入/embedding/asr/转写/语音/会议记录” → `npu_opt` 或 `cpu_heavy` 且 requiredCapabilities 加 `ai.pig.embedding.embed` 或 `ai.pig.asr.transcribe`；“训练/渲染/3D 建模” → `gpu_req`；“下载/网页/抓取/搜索” → `light` 或 `online_only` 依赖标记；“代码/脚本/计算/跑批” → `cpu_heavy` 加 `compute.code.exec`）；含敏感词（录音、会议、微信、隐私、内部资料）或 `opts.preferLocalOnly` → `sensitivityLevel=2`、`dataFlow = 'owned_nodes_only'`、`offlineRequirement` 默认 `'offline_preferred'`；否则 `dataFlow = 'owned_nodes_only'` 默认保守或 `'trusted_lan'`。`estimatedDurationSec` 按 computeClass 给合理区间（如 light `{5,20,60}`、cpu_heavy `{30,180,600}`、gpu_req `{30,120,300}`、npu_opt `{5,30,120}`），`estimatedMemoryMb` 对应 `512/4096/8192/2048`。**只返回画像，绝不调用工具执行**。

## 6. `PetOrchestrator` 与 `CameraManager`（`pet-camera-core.ts`）
- `PetAdapter` interface（对应 ADR-0037）：`voice?: { in?(opts): any; out?(text, opts?): Promise<any> }`, `ui?: { floatingInput?(opts): Promise<string | null> }`, `motion?: { play?(command: { action: string; speed: number; force: number; durationMs?: number }): Promise<any> }`, `app?: { launch?(appId: string): Promise<any> }`, `state: { report(event: PetStateEvent): void | Promise<void> }`。
- `PetOrchestrator` `constructor(opts?: { policy?: any; adapter?: PetAdapter })`：默认注入 `SoftwarePetAdapter`（把 `state.report` 与动画/气泡动作转发到回调数组供软件桌宠 UI 事件消费，不发硬件指令）。`setAdapter(adapter)`、`reportState(mood, activity, extra?)`、`playMotion(cmd)`（先检查硬件权限 `pet.hardware.motion`（若注入 policy 调 `policy.authorize` 检查否则要求显式 `hardwareAuthorized: true`），强制 `speed` 截断到 `[0, 1]` 上限 `maxSpeed ?? 0.6`，`force` 截断 `[0, maxForce ?? 0.5]` 且超上限拒绝硬动作）、`launchApp(appId)`（权限检查）。
- `CameraManager` `constructor(opts?: { maxBufferFrames?: number（默认 30）; retentionTtlMs?: number })`：`startCapture({ source, fps?, purpose? })` → `sessionId`（状态 `idle → capturing`，广播 `camera.indicator.changed { active: true, source, sessionId }` 常驻指示事件）；`pushFrame(frame: Buffer | Uint8Array, meta?)`（**只存内存环形数组最近 `maxBufferFrames` 帧，绝不写盘**；`processFrame` 外部注入回调在内存处理）；`saveSnapshot(sessionId, outDir, opts?: { authorized?: boolean })`（仅当 `authorized === true` 或权限通过时才显式落盘写 PNG/原始字节并返回文件路径与审计记录）；`stopCapture(sessionId)`（清空内存缓冲、状态 `idle`、广播 `camera.indicator.changed { active: false }`）；`getIndicatorState()`（`{ active, sessionIds, sourceList }` 供 Pet/UI 常驻隐私指示订阅）。

## 7. 测试要求
每个补充模块写 Vitest 用例：Setup 初始化生成配置无私钥明文且环境检查 `node:sqlite`+FTS5 通过；Remote SAS 6 位码一致配对成功/错误码拒绝/挑战签名过期拒绝；Search 跨源去重合并与故障源隔离；Chat 消息归档产生 Pinned ObjectRef 且 `ai.pig.session.archived` 事件发布、ContextRefs 非空；Analysis 离线无 Provider 也能产出合法 `TaskComputeProfile` 且不执行任何工具；Pet 硬件 motion 未授权拦截且超限速参数被截断；Camera 默认抓帧后磁盘无原图文件、指示状态正确翻转、仅显式授权 `saveSnapshot` 落盘。
