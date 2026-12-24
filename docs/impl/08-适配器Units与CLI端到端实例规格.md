# 08 — 适配器（MCP / AG-UI / A2A）、垂类 Units、CLI 与端到端实例规格

## 1. 适配器包

### 1.1 `@pig/adapter-mcp`（`adapters/mcp/src/`）
- 导出 `McpToolDefinition`、`mcpToolToCapabilityDescriptor(tool, opts)`、`PigCapabilityToMcpTool`、`McpStdioClient` 与 `McpServerBridge`（不强制外部 SDK，直接用标准 JSON-RPC 2.0 over stdio NDJSON 实现 MCP 协议核心方法，减少原生/版本依赖）。
- 映射规则：MCP `tools/list` 返回的 `tools[]`（`{ name, description, inputSchema }`）映射为 PIG `CapabilityDescriptor`（`capabilityId = 'mcp.' + serverId + '.' + tool.name`，`networkDependency` 按工具属性标 `'online_optional'` 或 `'offline_capable'`，外部工具输出统一标 `untrustedContent` 风险提示，纳入 Policy 污点）。
- `McpStdioClient`：用 `spawn(cmd, args, { shell: false, cwd, env: 白名单 })` 启动 MCP server 子进程，NDJSON JSON-RPC：发送 `initialize`（`protocolVersion: '2024-11-05'`, `capabilities: {}`, `clientInfo: { name: 'pig-mcp-adapter', version: '0.1.0' }`）→ 等响应后发通知 `notifications/initialized` → `listTools()`（`tools/list`）与 `callTool(name, args)`（`tools/call`）。超时 kill 重启；MCP 响应 `isError: true` 映射抛 `PIG_UPSTREAM_ERROR`（`retryable` 依错误内容判定，保留可读错误文本）。
- `McpServerBridge`：把 PIG `CapabilityGateway` 的能力暴露为 MCP Server（处理 `initialize`、`ping`、`tools/list`（把 capabilityId 转为 tool name，inputSchema 从 descriptor 转换）、`tools/call` → 调 `gateway.invoke`；若 Gateway 抛 `PigException` 则返回 MCP 格式 `{ content: [{ type: 'text', text: JSON.stringify(err.toPigError()) }], isError: true }`），提供 `handleJsonRpc(message: object): Promise<object | null>` 纯函数式入口（方便测试与挂接 stdio/HTTP），并提供 `startStdio()` 把 stdin/stdout 用 readline 按行跑起来。
- 测试：起两个本地假 MCP stdio 服务（一个 echo 工具，一个返回 `isError: true` 工具），验证客户端握手、`listTools`、能力映射注册进 `CapabilityGateway`、`callTool` 调用成功与 `isError` → `PIG_UPSTREAM_ERROR`；测 `McpServerBridge.handleJsonRpc` 反向暴露 PIG 能力。

### 1.2 `@pig/adapter-ag-ui`（`adapters/ag-ui/src/`）
- 导出 AG-UI 事件类型常量与映射函数 `streamChunkToAgUi(chunk: StreamChunk, ctx: { threadId: string; runId: string }): AgUiEvent | AgUiEvent[]`：
  - `text_delta` → `{ type: 'TEXT_MESSAGE_CONTENT', messageId, delta }`（若首块附带 `TEXT_MESSAGE_START` 由转换器状态跟踪）；
  - `tool_call_delta` → `TOOL_CALL_START` / `TOOL_CALL_ARGS` / `TOOL_CALL_END`；
  - `progress` → `{ type: 'STEP_STARTED' | 'STEP_FINISHED' }`（按 payload.phase）或 `CUSTOM`（`name: 'pig.progress'`，value 透传）；
  - `checkpoint_notice` → `{ type: 'STATE_SNAPSHOT', snapshot }` 或 `CUSTOM`；
  - `interrupt` → AG-UI 中断/运行挂起映射（`RUN_FINISHED` 带 `outcome: { type: 'interrupt', interrupt: payload }` 或 `CUSTOM` `pig.interrupt`，标注降级说明）；
  - `end` → `{ type: 'RUN_FINISHED', threadId, runId }`；`error` → `{ type: 'RUN_ERROR', message, code }`；`artifact_ref` → `CUSTOM` `{ name: 'pig.artifact', value }`。
- 提供 `AgUiStreamMapper` 类（维护 messageId 是否开启、threadId/runId，方法 `mapChunk(chunk)` 返回 0..n 个事件、`finish()` 补发未关闭 message 的 `TEXT_MESSAGE_END`）与 `agUiEventToDisplayHint(event)` 简单映射供 display-core 消费。测试完整生命周期转换与有损降级标注 `downgradeWarnings`。

### 1.3 `@pig/adapter-a2a`（`adapters/a2a/src/`）
- 导出 `pigStatusToA2A(status)` 与 `a2aStatusToPig(status)`：
  - 正向精确映射：`queued→'SUBMITTED'`（或 `submitted` 小写兼容——定义返回小写 `submitted` 并提供常量枚举说明 A2A v0.3 用 `'submitted'|'working'|'input-required'|'auth-required'|'completed'|'failed'|'canceled'|'rejected'`，同时映射大写输入兼容）、`running→'working'`、`paused_input_required→'input-required'`、`paused_auth_required→'auth-required'`、`succeeded→'completed'`、`failed→'failed'`、`cancelled→'canceled'`、`rejected→'rejected'`；`paused_checkpoint` → 返回 `{ state: 'working', metadata: { pigStatus: 'paused_checkpoint', checkpointNotice: true }, downgradeWarnings: ['paused_checkpoint mapped to working with pigStatus metadata (lossy)'] }`（有损降级带警告）。
- `taskToA2A(task)` / `a2aToPigTask`：`{ id, contextId?, status: { state, message? }, metadata?, artifacts? }` 转换；`contextId ↔ sessionId`；若两者同传且不匹配抛 `PIG_INVALID_ARGUMENT`。
- `A2AJsonRpcAdapter`：`constructor({ workflow, gateway })`，`handleRequest({ jsonrpc:'2.0', id, method, params })` 支持 `'message/send'`（创建并执行 Workflow 或 Gateway 调用，返回 A2A Task 对象）、`'tasks/get'`、`'tasks/cancel'`。测试完整映射与 JSON-RPC 请求。

---

## 2. 垂类 Units（全部实现 `ComputeUnitSpec` 接口或等价 `{ unitId, capabilityId, modelKey?, computeProfile, validateInput(input), run(input, ctx) }` 对象 + 多操作 `operations` map）

### 2.1 `@pig/unit-ocr-contract`（`units/ocr-contract/src/`）
- 按 ADR-0042 只定义契约不装任何包：`OcrInputSchema = { imageRef: string, language?: string }`、`OcrOutputSchema = { fullText: string, lines: Array<{ text, bbox: [number,number,number,number], confidence: number }> }` 及类型 `OcrUnitSpec`（`OcrUnit` 接口签名），不实现 OCR 引擎。写一个 Schema 校验测试。

### 2.2 `@pig/unit-code-exec`（`units/code-exec/src/`）
- 导出 `CodeExecUnit`（对象或类实现 `ComputeUnitSpec`）`unitId: '@pig/unit-code-exec'`、`capabilityId: 'compute.code.exec'`、`computeProfile: { cpuThreadsDefault: 1, estimatedRamMb: 256, loadWattsHint: 15 }`。
- `validateInput`（Zod）：`{ language: 'node'|'python', code?: string, scriptPath?: string, args?: string[], timeoutMs?: number(默认 15000，上限 120000), maxOutputBytes?: number(默认 65536), env?: Record<string,string>, allowedEnvKeys?: string[] }`（code 与 scriptPath 二选一）。
- `run(input, ctx: { signal?, modelDir? })`：在 `os.tmpdir()` 下建随机隔离目录 `pig-exec-XXXX`（把 code 写为 `script.mjs` 或 `script.py`），用 `spawn(exe, args, { shell: false, cwd: sandboxDir, env: 白名单 env（仅 PATH/SystemRoot/TEMP/TMP/LANG + input.env）, stdio: ['ignore','pipe','pipe'] })`：node 可执行文件用 `process.execPath`，python 默认 `'python'`（找不到时返回明确错误码，Windows 可探测 `'py'` 不存在则如实返回 `python_not_found`）；超时 `setTimeout` 或 `ctx.signal` abort 时 `child.kill('SIGKILL')` 并返回 `{ ok: false, exitCode: null, timedOut: true, stdout, stderr, durationMs }`；stdout/stderr 超 `maxOutputBytes` 截断并标 `truncated: true`；返回 `{ ok: exitCode===0, exitCode, stdout, stderr, durationMs, sandboxDir: 'cleaned' }`，结束后清理临时脚本目录（除非 `keepSandbox: true`）。
- 提供多操作导出 `operations = { exec: (input, ctx) => unit.run(input, ctx) }` 方便 Unit Host 子进程加载（用普通 JS/TS 子进程入口也支持）。测试 node 正常计算 stdout、超时杀进程、非零退出码捕获、env 不泄漏宿主秘密环境变量（测试设置宿主 `process.env.PIG_TEST_SECRET='xyz'`，子进程默认 env 不含它）。

### 2.3 `@pig/unit-power-pc`（`units/power-pc/src/`）
- 导出 `PowerPcUnit`（`unitId: '@pig/unit-power-pc'`，`capabilityId: 'system.power.sample'`，`computeProfile: { cpuThreadsDefault: 1, estimatedRamMb: 32, loadWattsHint: 0.2 }`）。
- `samplePower()` 纯 Node 实现：
  - Linux：读 `/sys/class/power_supply/*` 目录（`type` 为 `Battery` 的 `capacity`、`status`、`energy_now`/`charge_now`、`energy_full`/`charge_full`、`power_now`）与 `/sys/class/thermal` 温度（可选 try/catch）。
  - Windows/macOS：用 `execFile`/`spawn` 调 PowerShell（Windows：`powershell -NoProfile -Command "Get-CimInstance Win32_Battery | Select-Object EstimatedChargeRemaining,BatteryStatus | ConvertTo-Json"`，数组安全参数 `shell:false`，3s 超时；无电池台式机查询返回空 → 返回台式机 AC 快照 `batteryPercent.value = null, powerSource: 'ac', netDischarging: false`）。PowerShell 不可用或出错时回退默认 AC 快照并在 `meta.source` 标 `'fallback_default_ac'`（诚实标注 estimated/fallback 来源）。
  - 温度读取可用 CIM `Win32_PerfFormattedData_PerfOS_Processor` 或默认 `thermal.status = 'unknown'`（不伪造 measured）。CPU 利用率用 `os.loadavg()` 或 `os.cpus()` 两次采样差估算可给近似值标 `estimated`。

### 2.4 `@pig/unit-embedding-bge`（`units/embedding-bge/src/`）
- 导出 `EmbeddingBgeUnit`（`unitId: '@pig/unit-embedding-bge'`、`capabilityId: 'ai.pig.embedding.embed'`、`modelKey: 'embedding-bge-m3-q8'`、`computeProfile: { cpuThreadsDefault: 2, estimatedRamMb: 1024, loadWattsHint: 25 }`）。
- `validateInput`（Zod）：`{ texts: string[] (1..128), modelId?: string }`。
- 后端策略：
  - `backend: 'transformers'`（默认当配置了 `modelDir` 且文件存在时）：懒加载动态 `import('@huggingface/transformers')`（**不在 package.json 强依赖原生包**，声明为 optional peerDependencies 或文档说明手动 `pnpm --filter @pig/unit-embedding-bge add @huggingface/transformers@4.3.2`），设置 `env.cacheDir = modelDir` 或 `env.localModelPath = modelDir`（本地缓存时 `allowRemoteModels = false` 防离线偷下），`pipeline('feature-extraction', modelIdOrPath, { dtype: 'q8' })`，`extractor(texts, { pooling: 'cls', normalize: true })` 输出 `Float32Array[]`（1024 维）。
  - `backend: 'hash-fallback'`（显式配置的离线开发/测试后端）：纯 JS 确定性语义哈希向量（1024 维 Float32Array，对文本做中文 bigram+英文词 token 哈希投影并 L2 归一化——**确定性**、相同文本余弦=1、共享关键词多者余弦更高，**结果元数据与 modelId 明确标 `'pig-deterministic-hash-1024'` 绝不冒充 bge-m3 模型输出**）。若用户请求真实 transformers 但未安装模型/包 → 抛 `PIG_CAPABILITY_UNAVAILABLE`（`details.reason = 'embedding_unit_not_installed_or_model_missing'`），绝不悄悄伪装成 bge-m3。
  - 类方法 `getModelId()` 返回实际后端 modelId（供 `MemoryCore` 向量隔离使用）。
- 测试：hash-fallback 输出维度 1024、L2 范数 ≈1、重复向量确定性一致、语义共享词比无关词余弦高；多列与 Workflow 集成兼容（可放入子进程 Unit Host 测一次跨进程 embed）。

### 2.5 `@pig/unit-asr-paraformer`（`units/asr-paraformer/src/`）
- 导出 `AsrParaformerUnit`（`unitId: '@pig/unit-asr-paraformer'`，`capabilityId: 'ai.pig.asr.transcribe'`，`modelKey: 'asr-paraformer-zh-int8'`，`computeProfile: { cpuThreadsDefault: 2, estimatedRamMb: 512, loadWattsHint: 20 }`）。
- `validateInput`（Zod）：`{ wavPath?: string, samplesBase64?: string（Float32 PCM）, sampleRate?: number, termCorrections?: Record<string,string>, backend?: 'sherpa'|'mock' }`（wavPath 与 samplesBase64 二选一）。
- 纯 JS 工具函数（均单独导出便于单测）：
  - `readWavPcm16(filePathOrBuffer)`：解析 RIFF/WAVE 头（支持 PCM fmt chunk 16-bit 单声道/多声道混单声道、正确处理 fmt chunk 扩展字节数），返回 `{ samples: Float32Array（归一化到 [-1,1]）, sampleRate }`；非 16kHz 时提供简单线性重采样 `resampleLinear(samples, fromRate, toRate)` 到 16000Hz。
  - `segmentByEnergy(samples, sampleRate, opts?: { minSilenceMs?, maxSegmentSec?: number（默认 25s）, overlapSec?: number（默认 0.8s） })`：计算 20ms 帧 RMS 能量，低于动态阈值（如最大能量的 8% 或自适应底噪倍数）且静音持续超过 `minSilenceMs`（默认 500ms）处切分，避免超过 `maxSegmentSec`（默认 25s）的长段；相邻段保留重叠窗口，返回 `{ startSec, endSec, samples: Float32Array }[]`。
  - `longestCommonOverlapSuffixPrefix(prevText, nextText): number`：计算 prev 尾部与 next 头部最长公共子串长度（去重拼接，如 `"今天我们讲冷原子物理"` 与 `"冷原子物理的基本概念"` 去重后 `"今天我们讲冷原子物理的基本概念"`），`mergeSegmentTexts(texts)` 用它拼接所有段。
  - `applyTermCorrections(text, table)`：按术语纠错表把同音/错词替换（默认内置一小张示例物理术语表如 `{ '冷原子物理': ..., '玻色爱因斯坦凝聚' 常见同音错写: '玻色爱因斯坦凝聚', '激光制冷': '激光制冷' 等，支持传入覆盖 }`），返回修正后文本与 `correctionsApplied` 列表（保留原文版本 `rawText` 字段）。
- `sherpa` 后端：动态 `import('sherpa-onnx-node')`（try/catch），`new OfflineRecognizer(config)` 按技术方案 §2.2 精确 `featConfig: { sampleRate: 16000, featureDim: 80 }, modelConfig: { paraformer: { model: '<modelDir>/model.int8.onnx' }, tokens: '<modelDir>/tokens.txt', numThreads, provider: 'cpu', debug: false }`，每段 `createStream()` → `acceptWaveform` → `decode` → `getResult().text` → `mergeSegmentTexts` → `applyTermCorrections` 返回 `{ text, rawText, segments: number, modelId: 'paraformer-zh-int8', correctionsApplied }`。未安装 sherpa 或模型文件不存在抛 `PIG_CAPABILITY_UNAVAILABLE`（`details.reason = 'asr_model_or_runtime_missing'`），绝不伪造转写文本。
- `mock` 后端（仅显式传 `backend: 'mock'` 或测试显式启用）：返回确定性占位结构 `{ text: '[mock-asr 显式测试桩]', modelId: 'mock-asr-test-stub', segments: ... }`，标清楚 `isMock: true`（只用于测试 Unit Host 调度和崩溃恢复链路，绝不默认开启）。
- 测试：合成 16kHz PCM WAV（静音+正弦音段模拟语音与停顿）测 `readWavPcm16`、分段重叠数量、LCS 重叠去重拼接、术语纠错替换、未装模型时 sherpa 后端明确报错不伪装。放到子进程 Unit Host 测一次调度调用。

---

## 3. `@pig/cli`（`apps/cli/src/`）

### 3.1 入口与命令
- `src/cli.ts`（`#!/usr/bin/env node`）与 `src/index.ts`（导出可编程函数 `runCli(argv: string[], opts?: { stdout?, stderr? })` 方便 Vitest 直接调测）。`src/cli.js` 作为 `bin.pig` 入口（package.json 的 `bin` 与 `main` 已配置 `dist/cli.js`/`dist/index.js`，让 `cli.ts` 检测直接运行执行 `runCli(process.argv.slice(2))`）。
- 命令列表（纯参数解析自写 ~60 行解析器，支持 `--key value` 与 `--flag`）：
  1. `pig init --dir <dataDir>`：调用 `NodeRuntime` 初始化（建目录、生成 Node Ed25519 密钥对把私钥存入 Vault `node-identity` 引用、初始化 SQLite 迁移、写默认 `pig.config.json`（不含明文秘密）并打印 JSON 摘要）。
  2. `pig start --dir <dataDir> [--port <port>]`：启动 `NodeRuntime` 与 HTTP JSON/SSE API 服务，打印监听 URL，监听 `SIGINT/SIGTERM` 优雅停机；`--once-check` 模式启动后立即健康自检再退出（供测试验证 POC-1 干净启动）。
  3. `pig model pull <modelKey> [--dir <dataDir>] [--file <localPath>] [--sha256 <hex>]`：调 `ModelStore.importFromFile` 或 `.pull` 拉取垂类模型并校验 SHA-256。
  4. `pig provider add --dir <dataDir> --type openai-compatible --base-url <url> [--model <id>] [--api-key <key> 或 --api-key-env <ENV名>]`：若传 key 则存入 Vault 得到 `credentialRef` 存配置（**绝不把明文 key 写进 pig.config.json**）；`pig provider list` 脱敏列出。
  5. `pig memory add --body "..." [--kind fact] [--source user_stated]` / `pig memory query --q "..."` / `pig task run --goal "..." --dag <file.json>`：对运行中的 HTTP 服务发请求（或直连本地 runtime `--local` 模式）执行并输出格式化 JSON。
  6. `pig scenario <1..15> [--dir <dataDir>]` 与 `pig demo [--dir <dataDir>]`：运行非视觉端到端场景演示实例（见 §4）并输出结构化 JSON 执行报告（每个场景标明 `implemented_offline_ok` / `uses_mock_provider` / `requires_external_param` 等诚实状态）。
- 构建支持：`apps/cli/tsconfig.json` 已设 `rootDir: './src', outDir: './dist'`（若根目录生成的 tsconfig 把 `src/index.ts` include 进去会编译 `dist/cli.js` 与 `dist/index.js`；`pig demo` 指向 `node apps/cli/dist/cli.js demo`，确保 `cli.ts` 编译产物是 `dist/cli.js`）。同时提供根 `scripts/bundle-cli.mjs` 用 esbuild 把 `apps/cli/src/cli.ts` 打成单文件 `dist-bundle/cli.mjs`（外部化 `node:*`、cedar-wasm、原生可选包），方便绿色分发。

### 3.2 Runtime 内置 HTTP 与 Mock 模型服务器辅助
- `packages/runtime/src/mock-openai.ts` 导出 `startMockOpenAiServer(opts?: { port?: number; replyText?: string; handler?: (body, res) => any; requireAuth?: string; failUntil?: ... })`：本机回环 Mock 模型服务（支持 `/v1/models`、`/v1/chat/completions` JSON 和 SSE 流式返回固定/自定义/按提示词函数生成的文本，模拟真实 LLM 的 JSON 行动返回），测试和 `pig demo` 用它演示外部 Provider HTTP/SSE 链路（报告中明确标 `mockExternalProvider: true`，不冒充真实云端大模型）。

## 4. 端到端演示实例与场景矩阵映射（非视觉部分全部可跑）

实现 `packages/runtime/src/scenarios.ts` 导出 `runScenario(runtime: NodeRuntime, n: number): Promise<ScenarioReport>` 与 `runAllScenarios(opts)`：
覆盖 15 场景矩阵中非视觉流程的代码闭环实例（对外部参数 U-01~U-06 与硬件部分用契约+Mock/本地后端演示并如实标状态）：
1. **场景 1（树洞 U-01）**：调用 `connector-core` 树洞 Connector `list_posts`（默认 `mock_fixture` 数据，`meta.sourceMode='mock_fixture'`，或显式配置 URL 后走 API）→ 本地摘要/归档到 Data Core → 标记 `requires_external_param: 'U-01'`。
2. **场景 2（课表同步 U-02）**：用内置 ICS 文本 fixture（3 门课含周重复 RRULE 展开）经 `schedule-ics` Connector 解析为 `CourseEvent[]` → 经工具派生通道写入 `MemoryCore`（`tool_derived` 记忆）→ 检索某节课时间与地点成功。完整离线闭环（U-02 来源可换真实 ICS 文件/URL）。
3. **场景 3/7（PKUKnow 资料检索 U-03）**：用本地 Mock fixture 或 Data Core 导入的 PDF/文本资料 Object → Search Index 中文 bigram 检索 → 带权限实时复核的引用块返回给 ContextManager 组装 Snapshot。标 `requires_external_param: 'U-03'`（域名/公开性）。
4. **场景 4（学习问答/自测）**：把课程资料写入 Data Core → ContextManager 组装 `study` Profile 快照（7 槽预算不超限）→ 调外部 Provider（测试/演示时指向本地 Mock OpenAI 服务器，演示真实 HTTP/SSE 调用）生成回答 → 记忆提炼通道写入 1 条推断记忆（provisional，`maturity='provisional'` 带 0.75 权重与标签，不进 `memory_core`）。
5. **场景 5（项目代码/资料协作与权限审批）**：Agent/Workflow 请求执行 `code-exec` 或文件写入（风险 `local_write`/`external_side_effect`）→ Policy 判 `require_approval` → 任务持久化为 `paused_input_required` 并发 `interrupt` StreamChunk → 模拟用户批准签发 Once `ExecutionPermit` → `resumeTask` 原子核销执行成功 → 再重放同一张票被拒（防重放测试）。
6. **场景 6（线上会议录音与本地 ASR 链路，U-06 敏感默认 `owned_nodes_only`）**：用合成 WAV 输入 `asr-paraformer` Unit（无真实模型时用显式 mock ASR 子进程桩跑通 Unit Host 调度链路并如实标 `asrBackend: 'mock-stub'`，或若本机已装真实模型则跑真实 sherpa）→ 转写文本 DataFlow 默认 `owned_nodes_only`：尝试让 ContextManager 发往 `cloud` 模型目标验证**被 DataFlow Gate 拒绝**（只保留本地处理/本地检索），验证 ADR-0040 + U-06 隐私边界。
7. **场景 8（离线学习包与能源预留）**：本机 AC 或电池充足时跑 `OfflinePreflight` 9 项输出报告；人为构造低电量/thermal critical 快照验证预检 fail 或能源预留拦截（`PIG_ENERGY_CONSTRAINT`），模型不可用则相关步骤挂起而非强跑。
8. **场景 9（跨设备 Calc 选址与手边机保护）**：Calc 注册 3 个虚拟 Node 能力（PC 插电、手机本机、远端备用 Node），根据 `userActiveNow`、电量、模式和用户偏好选址；模拟 `userActiveNow` 手机不被后台重活占用；模拟手机本地 ASR 被选（ADR-0041 能力位置不写死）。
9. **场景 10（作业与邮箱提醒 U-04）**：本地作业/邮箱 fixture 经 Connector 拉取 → RoutineCore 注册日程规则 → 在静默时段（23:00~08:00）触发 `evaluateProactive` 验证只入 inbox 角标不弹窗、紧急截止白名单放行 → 恢复非静默时段正常投送 DisplayCore。
10. **场景 11（断外网 Internet Offline）**：`ConnectivityMonitor` 设 `internet_offline`（WAN false、LAN PC 可达）→ 通用 LLM 路由到 LAN 内可达 OpenAI 兼容端点（Mock LAN server）成功，公网外部 provider 熔断排除；本地 BM25/文件/纯脚本任务照常跑。
11. **场景 12（单机彻底离线 Standalone Offline 与 LLM 恢复闭环）**：关掉全部 Mock 外部模型服务器（无可用端点）→ 跑含 LLM 步骤 + 本地检索步骤的 DAG/Agent：LLM 步骤持久化为 `paused_checkpoint`（`deferred_reason='no_available_model_provider'`），本地非 LLM 检索步骤与 `code-exec` 计算步骤正常完成（设计 DAG 让本地步骤在 LLM 前完成）→ 重启本地 Mock Provider 服务后调 `resumeTask` → LLM 步骤从外部 Mock Provider 得到真实 HTTP 回答，任务转 `succeeded`。全程未下载任何本地 LLM。
12. **场景 13（Grid Partition 租约与 fencing 防重）**：对副作用步骤任务节点 A 持租约（`fencingToken=1`），模拟分区过期或节点 B 抢占新租约（`fencingToken=2`），验证旧 token 写操作被拒绝 `PIG_LEASE_LOST`，副作用 Once 步骤凭幂等键与 `fencing_token` 只生效一次；对账合并标 `divergent_branch` 不静默覆盖。
13. **场景 14（Evolution Connector 自修复与门禁）**：构造一个只读解析 Connector 草稿（带脱敏回放 fixtures）→ `EvolutionCore` 沙箱测试（无 fixtures 草稿直接拒绝）→ 权限不变且失败率 ≥30%（样本≥10）触发 L2 候选验证；权限 Digest 改变则强制 `requires_human_approval`；模拟错误率飙升 >20% 触发 L3 自动回滚与 `autoUpdateHold`。
14. **场景 15（凭据 Vault、审计哈希链与撤销急停闭环）**：向 Vault 存 API 密钥 → Provider/Connector 通过 `credentialRef` 注入 Authorization 调外部请求成功，而 `ContextSnapshot`、配置 JSON、审计 detail、日志文本中**搜索不到秘密明文** → `verifyAuditChain()` 为 true → 调用 `revoke` 撤销权限票/Grant 或 `triggerPanic` 急停 → 后续写副作用立即被拒 → 解除急停恢复。

每个场景返回统一 `ScenarioReport`：`{ scenarioId: number; title: string; status: 'passed' | 'partial_external_param' | 'failed'; externalParams: string[]; mockOrStubUsed: string[]; evidence: Record<string, unknown>; durationMs: number; error?: string }`。`runAllScenarios` 顺序跑完并汇总 `{ total, passed, partial, failed, reports }`，测试断言**0 failed** 且需要 Mock/外部参数的都在 `mockOrStubUsed`/`externalParams` 里如实列出（绝不冒充真实线上打通）。
