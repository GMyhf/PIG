# 20 — Core 缺失补齐、主链路接线与「官方 Core/Plugin/Unit vs 测试自定义」边界说明

> 日期：2026-12-25（本轮针对源码审计发现的“类写了/单测过了但主链路没接或职责缺失”问题逐项补齐）
> 对照基线：`docs/PIG-总体架构-v1.2.md` 第 4 章与第 21 部分、`docs/PIG-总体架构-v1.3.md` §4.1 Core 总表与相关 ADR。
> 本文件坚持：**外部模型权重（LLM/ASR/BGE）只是可替换的外部执行资源，不计作 Core 的实现**；单测全过也不等同于线上主链路走通。

> **⚠️ 2026-12-27 核实修订说明（对照 `docs/impl/22-任务计划书与实际实现不符审计报告.md` V-4 及 P0/P1 条目）**：
> 本文件正文保留 2026-12-25 当时记录，下列“现在是否真走/已补齐”表述存在过度声明或已被后续整改改变。各修复分支的最终合并验收以主代理 Wave 2/3 报告与最新一次 `verification-report.json` 为准，未合并项不提前宣称修好：
> 1. **`user_stated` 记忆护栏（正文 :42）**：12-25 只改了网关默认分支为 `tool_derived`，HTTP `/v1/memory/propose` 仍默认 `user_stated` 且核心接受显式 `sourceKind:'user_stated'` 击穿护栏。Wave 1 `fix/w1-memctx`（已合入）新增 `requireVerifiedUserSource` 与 `verifiedUserStated` Host 上下文、DataFlow 默认 Gate 等护栏；HTTP `/v1/memory/propose` 与网关真实 caller 接线由 Wave 2 R1/R2 在 `node-runtime.ts`/`http-server.ts` 完成，合并后以最终安全测试为准。
> 2. **DataCore policy 与向量 Promise（正文 :44）**：原“NodeRuntime 已传 policy 与真实向量 embed”在审计时不成立——`PolicyEngine` 当时缺 `checkAccess` 导致外部 Policy 0 调用，`async embed` 返回 Promise 被同步判 `Array.isArray` 导致向量 0 写入。Wave 1 `fix/w1-policy`（补 `checkAccess`）与 `fix/w1-data`（支持异步向量落库 + `flushPendingEmbeddings`）已在各自包内修复并合入 integration，NodeRuntime 的 `embedFn`/`recordResolver`/`getAuthHeaders` 等装配注入属 W2-R1 接线范围，以合并后最终验收为准。
> 3. **LanDiscovery 与跨机同步出站签名**：正文称 Runtime 启动开启 `LanDiscovery`；审计发现 CLI 默认配置下未生效。Wave 2 NodeRuntime 接线由 R1 统一收口，本分支未改 `node-runtime.ts`，最终是否默认启用以合并后源码为准。
> 4. **Camera 抓帧后端（正文 :51）**：审计 P1-RTC-10 证实 `FfmpegCameraBackend` 与 `PythonOpenCvCameraBackend` 全仓 0 实例化，因此“已真实接线、仅无硬件才报不可用”当时不成立（任何机器都报不可用）。后端实例化接线属于 Wave 2/3 待收尾项（对应 `node-runtime.ts` 归 R1），验收以主代理最终报告为准。
> 5. **`/v1/chat` 404 与模型边界（正文 :36）**：审计时 `POST /v1/chat` 路由不存在返回 404（P1-RTC-5）。该路由补建由并行分支 **W2-R2** 负责；本分支（W2-S2）生成 OpenAPI 时已让脚本支持自动扫描 `http-server.ts`/`ui-api.ts`/`ecosystem-api.ts` 源码路由，但当前分支尚未合入 R2 的 `/v1/chat`，故当前 `openapi.json` 如实暂未含 `POST /v1/chat`——**合并 R2 后需主代理再运行一次 `node scripts/generate-openapi.mjs`**。另正文提到的 Anthropic `image` 块转换已由 W1-7 支持。
> 6. **Calc L2 开关与能量门控（正文 :37-38）**：审计指出 `placementL2Enabled` 曾为不控真链路的空旋钮。W1-7 已在 Calc 包内补 `llmRanker` 等支持，NodeRuntime 注入由 W2-R1 完成（以最终报告为准）；Gateway 能量检查异步化（`assertEnergyAllowedAsync`）同属 W2 接线项。
> 7. **Search 联邦（正文 :45）**：构造时快照 `connectorManager` 只能纳入当时已有连接器，后装插件/热装源不进联邦，且直调 `executeOp` 丢 caller（P1-RTC-4）——仍待 Wave 2/3 对应负责人收口，本分支未改 `search-core.ts`。
> 8. **Workflow / Routine 事件触发与跨设备同步（正文 :46-48）**：W1-8 已为 Workflow 补 `scheduleTrigger`/租约续约/预检端口与失败/暂停信封（`__bridgeStepFailed`、`pausedForApproval`），W1-2 补了步骤风险合并过 Policy；但 Routine 规则写 DataCore 跨设备同步（P1-WFE-4）、Event 订阅驱动完整闭环仍须结合 W2-R1 装配核验，不提前写死全修好。
> 9. **Display 阅读器 / Pet / 硬件权限（正文 :49-50）**：审计确认 Display 阅读器缺口在 Web 前端文稿投送/patch 渲染而非“独立进程”（P1-RTC-9）；`SoftwarePetAdapter.floatingInput` 原样回显输入、`voiceTurn` 丢 `sessionId` 且无 TTS（P1-RTC-5）；硬件权限依赖调用方自报 `cmd.hardware`（默认 undefined 可绕过，P0/RTC 硬件门控项）。上述文件不在本 S2 分支所有权内，对应修复状态以负责分支与主代理最终报告为准。
> 10. **Evolution 沙箱与回滚（正文 :43）**：子进程 fixtures 属实且后续 W1-3 又把插件子进程 `ctx` 收敛为 RPC 代理；W1-4 起 L2 无 `shadowRun` 不自动热换（返回 `requires_human_approval`/`shadow_run_required`），`evolution.rollback` 已改 **async**（必须 `await`）。本分支 `scenarios.ts` 技术套件场景 14（T14）在 R1 注入真实 `shadowRun` 前如实失败为 `shadow_run_required`，属预期的待合并收尾项，未塞 mock 伪造通过。

---

## 1. 交付物分类标记体系（在代码与 HTTP 接口中机器可读）

Gateway 的 `CapabilityRegistry.list()` 每条能力现在都带 `deliveryClass` 与 `coreTag` 字段；同时提供聚合接口 `GET /v1/cores/status` 一次性返回 18 个 Core 的实例化状态、官方插件/Unit 能力与测试专用桩清单。

| `deliveryClass` | 含义 | 典型例子 |
|---|---|---|
| `official_core` | 官方 Core 包或 Runtime 横向基础服务的正式领域能力 | `memory.query`、`memory.propose`、`data.put_object`、`search.query`、`analysis.decompose`、`agent.delegate` |
| `official_plugin` | 官方连接器插件（Connector）暴露的能力，经 ConnectorManager 权限与生命周期管理 | `connector.file-local.search`、`connector.file-local.list_items`、`connector.schedule-ics.*` |
| `unit` | 官方垂类 Unit 子进程能力（具体计算实现，模型文件就绪后才可用） | `compute.code.exec`、`ai.pig.asr.transcribe`、`ai.pig.embedding.embed` |
| `test_fixture` | **仅为测试/演示管线搭建的显式桩，绝不是产品真实能力** | `unit.echo`（回显桩）、`ai.pig.asr.transcribe.local-mock`（回显文本假 ASR） |
| `mock_adapter` / `mock_fixture`（数据源级标记） | 未配置真实外部地址时使用的本地回放数据 | 校园树洞 / PKUKnow / 作业邮箱未配 `baseUrl` 时返回的 `mock_fixture` 条目（字段显式带 `sourceMode:'mock_fixture'`） |

此外还有两类**非产品能力、仅为测试/演示存在的代码模块**，不计入官方 Core/Plugin 交付：
- `packages/runtime/src/mock-openai.ts`：本地假 OpenAI 服务，供单测和场景脚本确定性测试协议/流式/熔断。
- `packages/runtime/src/scenarios.ts`：15 场景演示脚本。其中场景脚本里的样例 Connector 代码字符串与手工喂入的故障指标属于**脚本夹具（scenario fixture）**——本轮场景 14 已升级为在真实 `ConnectorManager` 里安装 v1 → 热替换 v2 → 故障率超标自动回滚到 v1 并实测活模块返回值变化，但脚本里的候选代码字符串本身仍是脚本给定而非 LLM 现场生成（LLM 现场生成能力单独由 `EvolutionCore.generateConnectorPackage` 与专门单测验证）。`mesh-api.ts` 中拉起的“模拟器节点”子进程在 UI 和 `sourceType` 中显式标 `simulated`（电量硬编码 86%），不与真实设备混淆。
- 向量/嵌入开发回退：`embedding-bge` 的 `hash-fallback` 是显式命名的哈希向量开发后端（`pig-deterministic-hash-1024`），与神经向量 `Xenova/bge-m3` 在 `modelId` 上强制隔离。

---

## 2. 18 个 Core 本轮补齐情况对照表

> 下表中的“已上线实测”证据见 `docs/impl/live-core-verification.json`，以及 `tests/core-live-wiring-contracts.test.ts` 黑盒接线测试（专门不手动调内部方法、不注入假参数，验证 Runtime 装配本身）。

| Core | 本轮补齐的真实代码（均在官方包内） | 主链路接线（现在是否真走） | 仍然保留的诚实边界 |
|---|---|---|---|
| **Setup Core** | Termux / Termux:API / ADB 探测，`mobileBootstrapGuidance()` 返回真实签名一致性说明（F-Droid/GitHub 同源、`apksigner verify --print-certs`）与 ADB 保活命令；Linux 真跑 `systemctl --user daemon-reload` 与 `enable`、macOS LaunchAgents；`loadOrCreateVaultIdentity` 统一 Vault 与文件身份 | HTTP `/v1/setup/check`、`/v1/setup/mobile-guidance`；`OfflinePreflight` 环境检查 | Termux/ADB 引导给真实命令序列，不在无连接安卓设备时假装执行成功 |
| **Remote Core** | `deriveSasCode` 由双方公钥排序哈希派生（两端独立计算一致）；三步 `createPairingHello`/`acceptPairingHello`/`completePairing` 双向 Ed25519 签名证明私钥持有、challenge 绑定、5 次错误锁定、一次性防复用；`used_nonces` 表持久化防重放；`node-transport-auth.ts` 请求签名头（绑定 method/path/bodyHash/ts/nonce）；真实 `detectTailscale()`（解析 CLI `status --json`）+ UDP `LanDiscovery` 广播/组播自动发现 | HTTP 传输层：非 loopback 请求强制验签（loopback 可选但带签名必验），验签通过后强制以认证出的节点身份作为 `caller` 防伪造主体；Gateway `invokeRemote` 对已 SAS 互信对端自动附带签名头；Runtime 启动时开启 `LanDiscovery`（只发现候选不自动互信） | UDP 广播只发现地址与公钥指纹，是否互信仍需完成 SAS 配对 |
| **Provider Core（含内置 Router）** | 保持已有协议/SSE/熔断/Vault 注钥；`ChatCore` 统一经由 ProviderCore 多轮调用（不再由 Pet 路由里直接裸拼单句 prompt） | `/v1/pet/chat`、`/v1/chat`、Workflow、Agent 全走 ProviderCore；Pet 内保留 Bohr Key 401/额度自动刷新重试作为该网关适配层策略 | 订阅/价格/配额账本仍未实现（需真实计费数据源）；路由仍为候选过滤+顺序回退而非多目标智能排序；Anthropic 原生 `image` 块转换未做（OpenAI 兼容 `image_url` 已支持） |
| **Calc Core** | `probeLocalResources()` 真实采集 CPU 型号/核数/负载/可用内存与 Windows CIM GPU 型号；候选带 `endpointUrl`；`dispatchTask` 走能量检查与预留/结算；`beginTask`/`heartbeatTask`/`migrateTask`/`assertTaskFencing` 实现带递增 fencingToken 的应用级 checkpoint 迁移协调（先确认旧节点 `task.stop` 停旧再启新，防双跑） | `registerCapability` 同步进 Calc；`CapabilityGateway` 支持 `opts.preferRemote` / `input.preferRemote` 主动请求 Grid 选址并带 `targetNodeId` 远端调用；本地有执行器时仍默认本地执行（低延迟、离线可用） | 迁移是**应用级任务 checkpoint 迁移**（非 CPU 指令级进程热迁移）；非 loopback 跨机调用要求对端已配对互信 |
| **Energy Core** | `reserveEnergy` 在 `BEGIN IMMEDIATE` 事务内重算 `E_allocatable` 防超卖（拒绝时真抛 `PIG_ENERGY_CONSTRAINT`）；`settleReservation` 原子差额结算入 `energy_executions`；`assertEnergyAllowed` 抛真 `PIG_ENERGY_CONSTRAINT`（Workflow 自动接住转 `paused_checkpoint`）；Battery Saver 与 `fullChargeDesignRatio` 容量折算生效 | NodeRuntime 已挂 `createPowerPcSampler`（`units/power-pc` 真实 Win32/Linux 电源采集，20s 缓存+单飞）；Gateway 对子进程 Unit 执行前查 Energy 硬约束；HTTP `/v1/settings` 与 `/v1/energy/mode` 真调 `setMode` | Windows `Win32_Battery` 无瓦数功率计时，`dischargeWatts` 如实为 `unknown`（EWMA 估算区间标明 estimated）；修复了离线预检热检查读错字段 bug |
| **Agent Core** | 新表 `agent_roles`（角色 system_prompt/model/tools/maxTurns）与 `agent_delegations`；内置 planner/researcher/coder；`delegate` 受控子 Agent 递归（maxDepth≤2、Token 预算、审计落库、`<untrusted_tool_result>` 回传）；经验记忆写稳定主题哈希 subject 供跨天晋升护栏 | HTTP `/v1/agent/roles`、`/v1/agent/delegate`；`/v1/pet/chat` `mode:'agent'` 传 `roleId`；能力 `agent.delegate` | 委派为父循环内同步等待子 Agent（非多子并发扇出） |
| **Analysis Core** | `decomposeTask` 用 LLM 产出 JSON 步骤 + Zod 严格校验 + Kahn 拓扑校验（拒环/幽灵依赖），失败回退确定性多步拆解（拆句、串行/并行依赖、审批/副作用标注、每步算力画像） | `/v1/pet/chat` `mode:'plan'`（`run:true` 时直接组装 DAG 交 Workflow 执行）；HTTP `/v1/analysis/decompose`；能力 `analysis.decompose` | 确定性回退按语言连接词拆解，复杂跨领域任务依赖 LLM 生成质量 |
| **Chat Core** | `chat()` 真多轮对话：预设人格（companion/rigorous/concise/creative）+ 保留 `system_prompt` 的 upsert 修复 + 最近 12 条交替历史 + 可选 Memory 召回注入 + 多模态 `image_url` + 写入 `chat_messages` 与 DataCore Pinned Object + 情绪语气标签；修复 `getMeta` 参数颠倒 | **桌面 Pet `/v1/pet/chat` 默认对话已切到 ChatCore**（在线实测第 3 轮准确回忆暗号 7391、图片读取 `PIG-8520`）；语音 `/v1/pet/voice` 对话也走 ChatCore | 长期记忆表权威仍在 MemoryCore，ChatCore 只存会话索引与消息对象 |
| **Memory Core（含 Skill）** | 新增 `MemoryExtractor`（LLM 抽取稳定事实/偏好 → 本地黑名单粗筛 → `propose(sourceKind:'inferred')` 落 provisional 带五护栏标签 → 关联 `batchId` 支持 `rollbackBatch`；≥8 条新消息且 ≥5 分钟节流）；`SkillDraft` 修复 provider 对象参数格式 | `/v1/pet/chat` 与 `/v1/pet/voice` 回复后后台触发 `maybeAutoExtract`；HTTP `/v1/memory/extract` 与 `/rollback`；修复了网关 `memory.propose` 默认伪造 `sourceKind:'user_stated'` 的问题（改为显式传参或默认 `'tool_derived'`） | 推断事实黑名单仍是正则级护栏，极委婉敏感表述需用户定期在记忆管理页审查；Skill 包分发仍归 Package/Plugin 层 |
| **Evolution Core** | LLM 真代码生成 `generateConnectorPackage`（`provider.complete({messages})` 输出 JSON `{manifest, code, fixtures}` + 外部接口 `researchInterface(url)` 真抓取解析）；默认 `defaultSubprocessSandboxRunner` **真子进程执行候选代码跑 fixtures**（干净环境白名单、超时强杀，支持 `executeOp`/`execute`/`run` 入口，不再是 `node --check`）；`approveAndStage`/`rollback`/`proposeSelfHeal` 真调 ConnectorManager 热装/回滚方法，不再静默吞异常；L3 接入 `recordConnectorOutcome` | NodeRuntime 挂了 `connector.setOutcomeListener` 回流真实执行指标；HTTP `/v1/evolution/generate|propose|approve|rollback|status` | 子进程沙箱是 OS 子进程 + 环境隔离 + 超时，非独立低权限用户/seccomp 系统级沙箱（代码注释如实说明） |
| **Data Core** | `sync.ts`：`syncWithPeer(peerUrl)` 走 HTTP 拉 manifest/版本 DAG/CAS blob（sha256 `importBlob` 校验防篡改）/推 proposal；分叉自动走 `mergeObject` 三路合并并保留冲突备选；`createSyncHttpHandler` 供服务端挂载；`requireCaller` 选项 | HTTP `/v1/data/sync/manifest|object|blob|propose` 已挂载（非 loopback 强制验签）；`NodeRuntime` 构造 DataCore 已传 `policy` 与真实向量 `embed` | 同步触发仍需调用方发起（HTTP `/v1/remote/sync` 或 `syncWithPeer`），未做后台常驻全量定时同步守护进程 |
| **Search Core** | 构造接入 `connectorManager` 自动把内置 connector 的 `search` op 纳入联邦；URL 去 `utm_*`/规范化去重；`score` 归一化并保留 `rrfScore`；内置 5 个 connector 全部实现 `search` op；`Connector` 能力全部注册进网关（`official_plugin`） | HTTP `GET/POST /v1/search`、能力 `search.query`、Pet“查一下”本地意图已改走 SearchCore 跨源联邦 | 跨源去重对标题差异极大的同网页仍有限 |
| **Workflow Core** | 网关侧修复：Workflow 步骤传入的 `sideEffectClass`（映射为标准 `local_write`/`external_side_effect` 等）现在也触发 Policy 检查（堵住 descriptor 标 `read_only` 绕过审批的漏洞）；能源/LLM 不可用抛 `PIG_ENERGY_CONSTRAINT`/`PIG_CAPABILITY_UNAVAILABLE` 时真转 checkpoint 暂停 | HTTP `/v1/tasks*`、审批中心、MCP/A2A/AG-UI 网关全链路；连接器经网关调用后热替换立即生效（handler 动态分发） | 节点内步骤仍按拓扑序串行 await（并行/分支剪枝语义尚未扩展为并发执行器）；定时/事件触发由 Routine/Event 订阅侧驱动（Routine 已真启动定时器调 Workflow） |
| **Routine Core** | `NodeRuntime` 生命周期启动 `routine.startTimer(5_000)`（启动即跑一次 + 5s 周期），停机停定时器；纯提醒规则（无 workflow/capability）通过 `onReminder` **真调 `DisplayCore.sendNotification`**（走 Life 免打扰/冷却裁决）且 `delivered` 如实记录；真 5 段 cron 解析 `nextCronOccurrenceMs`、`daysOfWeek`、`findConflicts`、`scheduleAt` 课程时间查询 | 在线实测：凌晨 2 点非紧急提醒被正确顺延至 08:00（免打扰生效），紧急提醒 9 秒内自动进入 Display 未读收件箱；黑盒测试不手动调 `tick()` 验证定时器自动触发 | 周期规则跨设备冲突同步仍依赖 DataCore 同步周期 |
| **Life Core（Routine 子模块）** | 合并于 Routine `evaluateProactive`，通知出口真走它；UI `proactiveEnabled` 开关现在真实控制定时器启停 | `DisplayCore.sendNotification` 每次发送都调 `evaluateProactive` 决定 `popup` vs `inbox_badge` | 会议状态 `in_meeting` 仍需外部事件/设置写入，未直接接 OS 专注助手 API |
| **Display Core** | 通知持久化与已读状态接口 `markRead` 补齐 HTTP；SSE 事件总线正常服务 Web 浮窗 | 桌面 Python 猪每 3s 轮询 `/v1/display/inbox?unread=1` 获取真实未读数驱动盔甲彩纹与数字红点，点悬浮球查看并可“全部标为已读”；审批请求不再强制弹窗打断，改为红点 + 猪举手 `policy` 动作 + 点击查看 | 跨设备 ObjectRef 文稿直传增量 patch 阅读器属于 Web 前端扩展，未另起独立进程 |
| **Pet Core** | `SoftwarePetAdapter` 真实现 `floatingInput` 与 `app.launch`（Windows 真 spawn `cmd /c start` 并检查结果，失败如实返回 `ok:false`）；`drainEvents(sinceSeq)` 增量事件队列；`voiceTurn` 接入真实 `transcribeWav` ASR 与 `ChatCore` | 桌面 Python 轮询 `/v1/pet/orchestrator-events?sinceSeq=` 消费后端气泡（不再进内存死信）；`/v1/pet/voice` 走真 ASR + ChatCore，Python 端 WinMM 麦克风录音 + SAPI 中文 Huihui 朗读构成完整语音通话循环；`/v1/pet/activity` 暴露网关活跃 Core 驱动专属动作 | 机械猪硬件 BLE/串口适配器仍属外部设备 Connector 扩展（硬件参数未提供） |
| **Camera Core** | 空闲超时自动休眠真定时器；`FfmpegCameraBackend`（Windows dshow）与 `PythonOpenCvCameraBackend` 真实抓帧后端（环境探测）；`saveSnapshot` 可写入 DataCore `Object` 并返回 `pig://` 引用、支持 Policy 检查 | HTTP `/v1/camera/support|capture-once|stop|snapshot` 均已接线（无摄像头/ffmpeg 时如实报 `PIG_CAPABILITY_UNAVAILABLE`，绝不返回假帧） | 桌面圈选屏幕视觉走的是屏幕截图 + 视觉模型（不是摄像头），摄像头硬件需本机有可用摄像头设备 |

---

## 3. 横向基础服务本轮同步修复

1. **Credential Vault（`packages/vault`）**：彻底移除写死 `roundtripOk = false` 的假桩与 koffi，改用 Windows 自带 .NET `ProtectedData`（CurrentUser 作用域，PowerShell 子进程经 stdin/stdout 传 base64，命令行与日志零明文密钥）做**真实 DPAPI** 保护主密钥，先做真实加密-解密自检，成功后将 `kek.bin` 迁移为 `kek.dpapi`（副本实测原有秘密 100% 保留解密一致）。非 Windows 或自检失败如实回退 `file_key` 并写原因到 `vault-protection.json`。修复了重开 Vault 时显式传 `file_key` 覆盖磁盘 DPAPI 元数据导致解不开秘密的 bug。
2. **Event System（`packages/events`）**：`startAutoFlush({ intervalMs })` 后台单飞自动投递 Outbox，NodeRuntime 启动时挂载、停机停止。
3. **Policy Engine 与网关**：非严格模式下 `riskClass !== 'read_only'` 或步骤传入非只读 `sideEffectClass` 的能力都会进入 Policy 求值；远端经过签名验证的请求以认证出的节点身份作为 `principal`，防止 body 里伪造 `caller` 提权。

---

## 4. 桌面 3D 装甲猪垂耳与交互改造配套说明

- 垂耳模型：Blender 参数 `--ear fold`（原生下垂耳型），全套动作对耳朵骨骼摆动做 `0.35` 阻尼，确保任何动作耳朵始终耷拉不往上立。
- 高采样平滑渲染：Cycles SSS=0 + 24 采样 + OIDN 降噪 + `adaptive_threshold=0.035` + **512×512 超采样分辨率**（桌面显示约 350px，LANCZOS 超采样缩小）+ 窗面预乘 alpha 四舍五入消除边缘锯齿。
- 动作映射：
  - 平时：`idle`（正常站着）或闲置后 `lie → sleep`（趴下/睡下）；停下后永远 `front` 正面面对用户。
  - 思考：`pace`（绕偏航 360° 原地打转）与 `work`（坐下抱笔记本敲键盘）每 7 秒交替；有具体 Core 调用时切对应 Core 动作：`memory`→`mem`（记忆光晶环绕）、`search`→`search`（举蹄张望探索）、`compute`/`connector`→`work`、`policy`/待审批→`policy`（举手请求批准）、`energy`→`charge`（趴坐充能光晶环绕）。
  - 空间奔跑：向上拖→`az175` 背面奔跑（背对镜头向屏幕深处跑），向下拖→`az10` 迎面跑来，左右拖→`az90` 侧跑（右向自动镜像），斜向拖按角度连续插值选择 `az10/50/90/135/175` 机位并带 0.25s 淡入淡出；按住不动时恢复站立。
- 交互：
  - 单击猪：直接展开/收起绕猪 3 个纯图标圆（无“收起菜单”、无文字标签）：① 2 倍大皮肤头像圆（点击换肤保持菜单开着）② 四宫格菜单图标圆（打开 `/console` 真实面板）③ 麦克风语音图标圆（进入语音通话大卡，WinMM 录音 → `/v1/pet/voice` 真 ASR+ChatCore → SAPI Huihui 中文朗读循环，带挂断停止录音/朗读）。
  - 未读提示：未读消息 + 未处理请求数 >0 时，胸甲护板浮现彩色流动电路纹（裁剪在猪轮廓内、避开五官），肩侧悬浮通知球右上角亮数字红点；点击悬浮球开大卡片查看审批/消息并可一键标已读。
  - 大输入框：更大胶囊 + 左侧 `+` 添加图片/文件按钮（真 Win32 文件对话框多选，也支持拖拽文件入窗、Ctrl+V 粘贴剪贴板图片或文件列表）；附件缩略图/文件卡右上角 `×` 可删除；右键输入框弹出大菜单（复制/粘贴贴图/添加图片文件/全选），完整保留 Ctrl+C/V/X/A/Z、选词、光标定位和 IME 拼音串/候选窗位置；发送时图片与文件摘要一起交给多模态 ChatCore。
  - 圈选：拖动地面只留淡淡爪印贴图（无荧光线、无虚线牵引尾巴）；闭合圈选松手后先截图并弹出大号询问卡「已圈选一块屏幕，要加入输入框吗？」→「加入输入框」（作为可删除图片附件放入输入框）/「直接问 AI」（立即走视觉模型解读）/「忽略」。
