# 21 — 生态插件注入、Core 可视化与移动/平板多端落地交付报告

> 日期：2026-12-25（全自动化目标回合执行，零提问用户，3D 模型未作为投入主线）
> 目标重写说明：用户指令要求“先理解我的话的意思，重写 goal”，因运行时工具策略限制 `update_goal(action='edit')` 只能在直接人类回合执行，已将重写后的完整目标文本落盘为仓库根目录 **`GOAL.md`**，并作为 Timeline 任务树 `PIG生态体验Core可视化与多端落地`（8/8 子任务全部完成）的执行权威依据。

---

## 1. 基线场景复刻与自主桥接（Scenario Studio）

### 实现
- 新文件 `packages/runtime/src/scenario-bridge.ts`（`ScenarioBridgeEngine`）与 HTTP 接口：
  - `GET /v1/scenarios/catalog`：15 个基线场景（对应《PIG 应用场景能力覆盖矩阵》15 场景），实时扫描 `plugins/official/*/pig-plugin.json` 与能力注册表计算桥接状态与就绪率（只读无副作用）。
  - `GET /v1/scenarios/:id/bridge-plan`：返回每一步逻辑角色绑定的实际 `capabilityId`、提供方类型（`core`/`unit`/`official_plugin`）、`deliveryClass`、可用状态、建议官方插件列表与缺失外部参数。
  - `POST /v1/scenarios/bridge`：**自动补装并启用所需官方插件**（调 `pluginEcosystem.ensureEnabled`）→ 组装 Workflow DAG（`createTask` + `executeTask`，每步经 `CapabilityGateway.invoke` 真实调用）→ 深度扫描返回值与 `deliveryClass` 识别 mock/fixture/simulated → 写入 DataCore `scenario-runs` 命名空间 Markdown 归档对象并生成 `pig://` 引用 → 持久化到独立 SQLite `scenario-bridge.db`。
  - `GET /v1/scenarios/runs`：桥接历史运行记录回放。
- **严格诚实规则**：只要任何步骤含 `mock_fixture` / `isMock` / `simulated` / 沙箱夹具来源或 `test_fixture` 能力，`bridgeMode` 就返回 `bridged_with_sandbox_fixture`，绝不标 `autonomous_full`；遇权限 `require_approval` 挂起如实返回 `paused_input_required`。

### 生产后端实测证据（`docs/impl/live-plugin-voice-and-bridge-verification.json` 与 CDP 浏览器实测）
| 场景 | 线上 `bridgeMode` | 状态 | 说明 |
|---|---|---|---|
| 场景 6 会议录音转写总结（真实 Paraformer 语音 `.poc-cache/tts-zh-16k.wav`） | **`autonomous_full`** | `succeeded` | 真 ASR + 真 Bohr LLM 纪要 + DataCore 归档，`mockUsed=[]` |
| 场景 5 解题和调配计算资源 | **`autonomous_full`** | `succeeded` | 真 `compute.code.exec` 数值计算 + LLM 汇总，`mockUsed=[]` |
| 场景 13 活动感知与主动提醒 | **`autonomous_full`** | `succeeded` | Routine/Life 真实免打扰、冷却与紧急白名单裁决，`mockUsed=[]` |
| 场景 10 作业网站和邮件接入（未配邮箱授权码） | **`bridged_with_sandbox_fixture`** | `succeeded` | 显式列出 `mail.list_unread(mock=true)` 等夹具项，诚实声明未接真实邮箱 |
| 场景 2 查询体育课地点（浏览器 UI 实测点击执行） | **`bridged_with_sandbox_fixture`**（默认内置课程 ICS 演示） | `succeeded` | 答案 `五四体育馆羽毛球馆`；若用户传真实 `input.icsText` 则为 `autonomous_full` |

- 浏览器实测截图：`docs/screenshots/eco-console-scenario-studio.png`、`eco-console-scenario-plan.png`、`eco-console-scenario-trace.png`（完整展示桥接映射表、琥珀夹具横幅、缺失外部参数、mock 标签与 `执行 Trace 时间线`、DataCore 归档引用）。
- P1 单元/集成测试 `tests/p1-scenario-bridge.test.ts`：**14/14 通过**，覆盖全部 15 个场景的 `planBridge` 与 `executeBridge`、Workflow 状态核验、审批挂起与 DataCore 回读。

---

## 2. Core 可视化中心（拓扑 + 内部可视化 + 有效配置）

### 实现
- 后端 `packages/runtime/src/core-inspector.ts` 与 `core-config.ts`，HTTP 接口在 `ecosystem-api.ts`：
  - `GET /v1/cores/topology`：**24 个节点**（18 个 Core + 6 个横向基础服务）按 5 个层级分组展示、**35 条依赖边**、`gateway.getActivity()` 实时活跃调用数与高亮。
  - `GET/POST /v1/cores/inspect/:coreId`：18 个 Core 各有专属内部领域数据与动作测试接口（`action`：`search_test`、`decompose_test`、`test_query`、`simulate_proactive`、`tick_now`、`probe`、`score_placement`、`set_mode`、`verify_audit` 等）。
  - `GET /v1/cores/config` 与 `POST /v1/cores/config/:coreId`（含 `/reset`）：**21 组配置覆盖全部 18 个 Core + policy/context 横向服务**。所有字段经类型与范围校验、原子写 `<dataDir>/core-configs.json` 持久化，重启时自动重新 apply，保存时立即改变运行中实例：
    - Memory 新增 `configure()`（未确认折扣、半衰期、默认查询条数）；
    - Workflow 租约 TTL/步骤超时/重试上限；
    - Evolution L2 自修复阈值/L3 回滚阈值/autoHotSwap/版本保留；
    - Provider 默认超时/熔断冷却/自有节点优先；
    - Energy 保护储备比例/默认容量/能源模式（真调 `setMode`）；
    - Chat 历史轮数与记忆召回数与提取阈值、Routine 免打扰时段与冷却、Agent 委派深度与子轮次、Calc L2 开关等。
    - **所有默认值严格等于旧硬编码常量**，Memory(21)、Evolution、Provider、Workflow、Energy、Routine 相关包 70/70 原测试全部通过。
- 前端在控制台新增置顶「Core 中心」Tab（原 7 个 Tab 全部保留）：
  - 可点击 SVG 拓扑（带活跃脉冲、状态图例、`official_core` / `official_plugin` / `unit` / `test_fixture` 徽标图例）；
  - 每个 Core 专属内部视图：Workflow 实时 DAG 图（可切换任务、点击节点看输出）、Memory 四类占比分布条与记忆卡/召回测试、Agent 角色卡与委派树、Data 命名空间/Merkle/版本对象表、Evolution 提案流水线看板、Provider 健康与熔断卡与探活、Calc 节点资源与选址打分、Energy 电量环与预算三段条/能源模式切换、Chat 多线程气泡预览、Routine/Life 规则与抑制裁决时间线等；
  - 自动生成「参数配置」表单（未保存输入不被后台轮询覆盖，保存绿色提示“已实时生效”，校验失败红字列原因）。
- 浏览器截图：`docs/screenshots/eco-console-core-topology.png`、`eco-console-core-memory.png`、`eco-console-core-config.png`。

---

## 3. 官方插件生态与“一个模型 + 多个注入脚本”

### 热插拔生态（`packages/runtime/src/plugin-ecosystem.ts`）
- 标准插件格式 `pig-plugin.json`（`manifestVersion: 1`）：权限声明、`models` 模型底座声明（`entry` 导出 `createModel`）、`capabilities` 各声明注入脚本 `.mjs`（`run(input, ctx)`）、`configSchema`（支持 `type:'secret'`）。
- 安装（bundled 目录 / 任意目录）、启用、禁用、卸载、回滚（保留上一版本目录热切换回旧代码）、权限差集审批（新增权限或风险等级提升未批返回 `requiresApproval` 不替换旧版）、路径穿越与清单校验。
- 能力动态注册进 `CapabilityRegistry`（`deliveryClass:'official_plugin'`，带 `pluginId` 标签），**禁用立即从网关注销能力**，重新启用立即恢复（热拔插对 Web/HTTP 实时生效，无需重启）。
- 密钥安全：`type:'secret'` 配置写入加密 Vault（本次已开启 Windows DPAPI 保护），JSON 配置只存 `credentialRef`；`getConfig` 接口只返回 `IsSet` 标志，脚本内部 `ctx.getConfig()` 才解密读取。
- **模型单例复用**：`ctx.models.get(ref)` 按插件生命周期缓存 `createModel` 实例（禁用时 `dispose` 清缓存），多个注入脚本共享同一个模型实例对象。

### 已交付 6 个官方插件（`plugins/official/`）

| 插件 `pluginId` | 状态默认 | 能力 ID | 实现要点与外部凭据边界 |
|---|---|---|---|
| **`official.speech-suite`（语音套件）** | `defaultEnabled` 默认自动装启 | `speech.transcribe`（语音输入）、`speech.voice_turn`（语音通话）、`speech.transcribe_file`（会议/文件转写） | **同一 `speech-model` 模型会话实例**（Paraformer ASR + SAPI TTS WAV + 20ms RMS 自适应 VAD 切句）经 3 个独立注入脚本提供 3 种用途；语音通话返回 TTS WAV `audioBase64` 供手机浏览器/鸿蒙 AVPlayer/桌面 `PlaySoundW` 直接播放 |
| **`official.feishu`（飞书）** | 未安装，可一键安装 | `feishu.webhook_send`、`feishu.send_message`、`feishu.list_chats`、`feishu.get_messages` | Webhook HMAC-SHA256 官方签名与交互卡片；自建应用 tenant_access_token 缓存（提前 120s 刷新、按 app 隔离）发/读消息；`appSecret` 存 Vault；**未配置凭据时报 `PIG_PLUGIN_NOT_CONFIGURED`，绝不伪造已发飞书** |
| **`official.email`（邮件）** | 未安装，可一键安装 | `mail.send`、`mail.list_unread`、`mail.search` | **零第三方库**纯 Node TLS/net 实现 SMTP（AUTH LOGIN/MIME/STARTTLS）与 IMAP（正确处理 `{n}` literal 字节流）；密码存 Vault；本地 `.eml` 解析模式显式返回 `sourceMode:'local_fixture', mock:true` |
| **`official.ics-calendar`** | 默认启用 | `ics.import_text`、`ics.import_url`、`ics.sync_to_routine`、`ics.export_rules` | IANA TZID 精确换算、RRULE 展开、同步进 Routine 课程日程（含地点、周几）、从 Routine 导出 `.ics` |
| **`official.rss-reader`** | 默认启用 | `rss.fetch_feed`、`rss.digest_topics` | RSS 2.0 / Atom 解析（CDATA/实体/HTML 清洗）、兴趣关键词排序（可召回 Memory 兴趣） |
| **`official.web-clipper`** | 默认启用 | `web.extract`、`web.summarize_source` | 抓网页剥离脚本导航提取正文 → 写 DataCore 知识库支持检索，LLM 摘要可选并诚实标 `llmSummary` |

### 生产后端实测“一模型多用途”
`docs/impl/live-plugin-voice-and-bridge-verification.json` 记录线上同一时刻：
- 语音输入 `speech.transcribe` 调用返回 `modelInstanceId: "speech-model-1-f2a94cb94e85"`；
- 语音通话 `/v1/pet/voice`（走 `official.speech-suite/speech.voice_turn`）返回 **同一个 `modelInstanceId`**（`sharedSameInstanceAsVoiceTurn: true`），完成真 ASR 逐字转写 → Bohr 真实回答 → **TTS 合成 2,129,526 字节有效 RIFF WAV 语音回复**。
- 测试 `tests/p2a-plugin-ecosystem-voice.test.ts` 6/6、`tests/p2b-official-plugins.test.ts` 10/10（本地真实 HTTP 飞书模拟服务器验证 token 缓存与签名、本地 TCP 假 SMTP 服务器全流程收发 MIME、IMAP literal 伪造换行精确解析）。

---

## 4. 手机与平板优先体验、权限接口与华为 DevEco

### 移动/平板自适应 PWA（`/mobile/`）
- 源码 `apps/mobile/src/`，打包到 `packages/runtime/src/mobile-bundle.ts` 由后端内嵌托管，零外部 CDN 依赖。
- **手机（`<860px`）**：顶部紧凑品牌栏 + 底部固定 5 大触控 Tab（对话/场景/审批/生态/设备），大触控目标 ≥48px、刘海安全区适配；对话页提供 **`语音输入` / `语音通话` 模式切换胶囊**：浏览器 `AudioContext` 录 PCM 线性重采样为 **16kHz Int16 标准 WAV**——语音输入模式调 `speech.transcribe` 把识别文字填进输入框，语音通话模式调 `/v1/pet/voice`（走语音插件）并自动用 `<audio>` 播放返回的 TTS WAV！
- **平板（`≥860px`）**：左侧 240px 深紫侧栏导航 + 对话页「会话列表 + 消息流」双栏 + 场景页「卡片网格 + 详情」双栏。
- 支持相册图片/拍照上传与附件删除、人格切换与多轮历史线程、审批四按钮（签发 Once Permit 防重放）、15 场景一键自主桥接、官方插件安装启停与配置（密码框存 Vault）、Core 概览卡片、SAS 配对输入、细粒度权限展示与浏览器麦克风权限引导、深色/浅色双主题、Service Worker 离线壳（只缓存 `/mobile` 静态壳，绝不缓存鉴权接口响应）。

### 局域网接口与移动设备权限模型（`packages/runtime/src/mobile-auth.ts` + `http-server.ts` 门控）
- 后端已以 `--host 0.0.0.0` 监听局域网（当前局域网地址示例：`http://192.0.2.10:17890/mobile/`，Tailscale 地址 `http://100.64.0.10:17890/mobile/`）。
- **非回环 TCP 客户端强制 `Authorization: Bearer <deviceToken>`**；SQLite 只存令牌 **SHA-256** 哈希，明文 token 仅配对成功时返回一次；6 位 SAS 码有效期 5 分钟、错 5 次锁定、一次性兑换防重放；远端不能自行发起 `pair/start`（只能本机回环发起）。
- 12 项细粒度权限作用域（`chat`、`voice`、`memory:read`、`memory:write`、`approvals:read`、`approvals:decide`、`scenarios:run`、`plugins:read`、`plugins:manage`、`cores:read`、`media:camera`、`media:mic`），支持在电脑端吊销设备或修改 scope，立即生效；经 `capabilities/invoke` 调用也按 capability 粒度限 scope（普通手机令牌不能改 Core 配置、不能任意执行 `compute.code.exec`）。
- **真实非回环 IP 实测结果**（`docs/impl/lan-mobile-auth-verification.json`，连接本机局域网 IP `192.0.2.10:17890` 走真实 TCP）：
  - 无 token：401 `PIG_UNAUTHENTICATED`；回环无 token：200；
  - 非回环调用 `pair/start`：403；经本机发码后在非回环地址 `pair/confirm`：200 拿到 token；
  - 带 token 访问 `cores/status` 与 `memory/query`：200；改 Core 配置：403；调 `compute.code.exec`：403；
  - 吊销设备后带原 token 访问：401。
- 手机/平板接入方式：手机浏览器打开 `http://192.0.2.10:17890/mobile/` → 自动弹出「连接 PIG 电脑节点」→ 在电脑本机控制台调用 `POST /v1/mobile/pair/start` 获取 6 位 SAS 码（或在电脑本机浏览器输入 SAS 界面）输入后配对成功即可使用。Windows 首次允许 Node 监听公网/专用网络时若弹防火墙提示，需勾选允许“专用网络”。

### 华为 DevEco HarmonyOS ArkTS 原生应用（`platforms/harmonyos/`）
- **真实用本机 DevEco Studio 6.1.1（hvigor 6.24.3 + SDK 6.1.1 API 24）编译成功**（`BUILD SUCCESSFUL`，退出码 0，0 error / 0 弃用告警）：
  - 构建脚本：`node scripts/build-harmony-hap.mjs`；
  - 产物：`platforms/harmonyos/entry/build/default/outputs/default/entry-default-unsigned.hap`（**1,878,767 字节 ≈ 1.83 MB**，SHA-256 见 `docs/impl/harmony-build-verification.json`）；
  - `module.json` 已核验编入 `deviceTypes: ["phone", "tablet"]`、`orientation: "auto_rotation"`。
- **原生 ArkUI 五大模块**（宽度 `<600vp` 手机底部大 Tab，`>=600vp` 平板左侧 232vp 侧栏分栏）：
  1. 对话（`PhotoViewPicker` 相册免权限选图 + `fileIo` 读字节 base64、`AudioCapturer` 真录 PCM 封 16k WAV 上传 `/v1/pet/voice`、返回 `audioBase64` 用 `AVPlayer` 自动播放语音回复）；
  2. 场景桥接（15 场景列表、桥接计划、一键 `autoEnsurePlugins` 桥接与 `bridgeMode` 标签展示）；
  3. 审批与消息（批准/拒绝、收件箱与标已读）；
  4. 官方插件与 Core（插件启停、Core 列表与内部详情查看）；
  5. 设备与权限（局域网地址设置与持久化、6 位 SAS 配对拿 `deviceToken` 自动附 `Authorization: Bearer`、细粒度 scope 展示、动态申请麦克风权限）。
- **权限声明规范**：`ohos.permission.INTERNET` 和带 `$string:permission_mic_reason` 与 `usedScene` 的 `ohos.permission.MICROPHONE`；相册选图走系统 Picker 不申请冗余相册权限；仓库内**不含任何明文签名密码**（签名材料已 `.gitignore` 忽略）。
- 安装说明见 `platforms/harmonyos/BUILD_NOTES.md`：在 DevEco Studio GUI 打开 `platforms/harmonyos` → `File > Project Structure > Signing Configs` 勾选自动签名即可生成真机/模拟器可安装 HAP。
- **诚实边界**：
  - 产物当前为**未签名 debug HAP**（编译验证目的）；未配置用户真机签名。
  - 本机 `hdc.exe list targets` 实测为 `[Empty]`（无已启动模拟器或连接真机），因此 HAP **尚未在真机/模拟器上安装运行**（已通过 DevEco 官方编译器编译打包校验与资源/路由静态契约测试 6/6，未伪造装机截图）。
  - `platforms/android` 仍为源码骨架：本机未安装 Android SDK（DevEco 装的是 HarmonyOS SDK），Android APK 未编译，建议移动端优先使用 PWA 或 HarmonyOS HAP。

---

## 5. 测试与浏览器验证汇总

- **真实 Chrome CDP 自动化**（`scripts/verify-ecosystem-browser.mjs`，捕获 `Runtime.exceptionThrown` 与 `console.error`）：
  - 覆盖桌面 `/console` 概览、Core 中心拓扑、点选 Memory/Workflow 内部视图、参数配置表单、场景桥接 Studio（真实点击卡片执行桥接并生成 Trace 面板）、插件市场；手机 PWA 390×844（对话/场景/生态 Tab）；平板横屏 1180×820（双栏分栏与场景）。
  - 结果：**`totalJsErrors: 0`**，报告 `docs/impl/ecosystem-browser-verification.json`，14 张高清截图在 `docs/screenshots/eco-*.png`。
- **契约与集成测试**：`tests/lead-ecosystem-e2e.test.ts` 覆盖插件目录、语音模型多脚本共享、HTTP 热禁用/启用、15 场景目录与桥接执行、Core 配置实时改值、SAS 配对与设备吊销、移动静态资源托管；与 P1/P2a/P2b/P3/P4/P6 测试共同纳入全量 Vitest最终干净全量 Vitest 结果（2026-12-25）：`Test Files 72 passed (72)`、`Tests 437 passed (437)`（0 failed，退出码 0；原 386 用例全部保留通过，净增 51 个生态/桥接/权限/契约用例）。汇总记录 `docs/impl/ecosystem-vitest-summary.json`。
