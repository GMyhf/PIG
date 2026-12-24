# 17 — Web 总控制台、设置与悬浮球 UI 实现规格

本文档规定 PIG 非视觉后端之上的**可交互用户界面**实现方案。所有界面均直接由 `NodeRuntime` 的 HTTP 服务托管，零外部 CDN、可完全离线打开，所有数据与操作来自真实后端 API。

## 1. 页面与路由结构

| 入口路径 | 页面 | 内容 |
|---|---|---|
| `/`、`/console` | **PIG 总控制台（SPA）** | 左侧导航切换：总览总控、对话与任务、审批中心、记忆库、自动化日程、**系统设置**（也支持 `/settings` 直达设置页） |
| `/settings` | 总控制台（默认打开“系统设置”标签） | 外部模型、垂类模型、权限隐私与急停、主题/字号/猪球皮肤、自动化与离线预检 |
| `/pet` | **悬浮球 Pet 窗** | 专为无边框小窗设计的页面：双皮肤猪球（默认机械猪球 `mecha`，可切白团子 `mochi`）、贴窗探头形象、气泡、快捷聊天与指令、实时权限审批弹窗卡、跳转总控制台 |
| `/ui/styles.css`、`/ui/app.js`、`/ui/pet.css`、`/ui/pet.js`、`/ui/assets/*.png` | 静态资源 | 由 `scripts/build-ui.mjs` 把源码与**原画抠图 PNG** 编码进 `packages/runtime/src/ui-bundle.ts`，经 `tsc`/`esbuild` 编译进 dist 与单文件 CLI，彻底脱离磁盘路径运行 |

## 2. 视觉与 IP 规范（遵循已确认决策）

1. **角色一律使用 `design/assets/pig-sprites/` 下的原画抠图透明 PNG**（绝不手拼几何 SVG 冒充角色）：
   - 机械猪球 `mecha`（默认皮肤）：`mecha_front.png`、探头 `mecha_peek.png`、桌面趴沿 `mecha_table.png`、睡眠 `mecha_sleep.png`；
   - 白团子小猪 `mochi`（副皮肤）：`mochi1.png`、`mochi2.png`、`mochi4.png`；
   - 少年向导：`boy_front.png`（控制台助手/向导提示头像）、`boy_cheer.png`；
   - 称呼统一为“猪伙伴 / 猪球”（两只都是猪）。
2. **配色**：紫罗兰、柔紫、柔粉、蓝紫、深靛蓝柔和主调；浅色/深色/跟随系统（`prefers-color-scheme`）三态主题切换；5 档字号令牌。
3. 悬浮球页面支持在纯透明窗口背景模式与柔和毛玻璃卡片模式间切换（默认毛玻璃卡片模式，通用浏览器打开都美观；在无边框 `--app` 小窗里也可切换透明底让猪球直接“浮”在桌面观感上）。

## 3. 新增后端 UI 接口（`packages/runtime/src/ui-api.ts`）

挂在 `createHttpApiServer` 路由最前，静态资源与 UI API 由它处理返回 `true`，其余路由继续走原有 API。SSE 响应加入 `server.sseClients` 集合确保 `runtime.stop()` 统一关闭。

- `GET /v1/ui/overview`：聚合返回 `health/nodeId/connectivity/energy/providersCount/modelsInstalled/modelsCatalogCount/capabilitiesCount/tasksSummary/pendingApprovalsCount/panicActive/routineCount`。
- `GET /v1/display/inbox`、`POST /v1/display/notify`：收件箱查询与测试通知发送（走 `DisplayCore.sendNotification` 真规则路由，区分静默/角标/弹窗）。
- `GET /v1/display/events`（SSE）：把 `DisplayCore.subscribeUi` 的真实 UI 事件实时推给 `/pet` 和 `/console`（含 `pet.bubble`、`notification.popup`、`notification.inbox` 等）。
- `POST /v1/pet/bubble`：广播猪伙伴气泡到所有 `/pet` 窗口并走 `PetOrchestrator.bubble` 适配器。
- `GET /v1/pet/state`、`POST /v1/pet/skin`：读取/保存猪球皮肤偏好（写 `<dataDir>/ui-settings.json`，跨重启持久化，多窗口共享）。
- `POST /v1/pet/chat`：猪球对话桥：
  - 支持本地免模型意图直接真实执行（查电量/状态/待办数、写入或查询记忆库）；
  - 通用对话调用外部 `ProviderCore.complete`（带猪伙伴人设和召回记忆）；若离线无模型，**绝不伪造大模型回答**，返回明确标注 `offline: true` 的诚实本地应答（报告找到的相关记忆并提示如何添加模型）。
- `POST /v1/ui/chat`：总控制台对话（支持 `mode: 'agent'` 走 `AgentCore` 带工具循环，或默认 `mode: 'chat'` 走 Provider + 记忆召回；离线时如实返回状态）。
- `GET /v1/approvals`：列出 `status === 'paused_input_required'` 任务及其 `context.pendingInterrupt`、`stepIndex`、插值后的真实 `input` 参数。
- `POST /v1/approvals/resolve`：UI 审批四按钮后端闭环：
  - `approve_once`：`policy.issuePermit(maxUses: 1, params: step.input 精确绑定)` 签发 Once 票 → `workflow.resumeTask(taskId, { interruptId, userDecision: 'approve_once', permitTicket })`；
  - `approve_task` / `approve_persistent`：在签发本次执行票恢复任务之外，额外尝试 `policy.addGrant` 写入任务级/持久授权（不阻断主恢复流程）；
  - `deny`：`workflow.resumeTask(taskId, { interruptId, userDecision: 'deny' })`；
  - 已非挂起状态的任务重复审批返回 409 冲突，**不会重复执行副作用**。
- `GET /v1/models`、`POST /v1/models/pull`：查看模型目录与已安装锁定哈希；后台启动 `ModelStore.pull` 或 `importFromFile` 并记录进度任务供 UI 轮询。
- `GET /v1/routines`、`POST /v1/routines`、`POST /v1/routines/toggle`：桥接 `RoutineCore` 规则列表、新增和启停。
- `GET /v1/settings`、`POST /v1/settings`：读取/合并写入 `pig.config.json`（强制经 `stripPlaintextSecrets` 剥离敏感键 + 原子写），并返回主题/字号/隐私/能源等当前生效配置。

## 4. 一键启动与测试

- `scripts/windows/start-pig-desktop.ps1`：自动拉起 Runtime（若未启动）→ 打开浏览器总控制台 → 用 Edge/Chrome `--app=` 无边框小窗模式打开 `/pet` 悬浮球。
- 根目录 `start-pig-desktop.cmd` 方便 Windows 双击启动。
- Vitest 测试 `tests/ui-server-and-flows.test.ts` 覆盖：页面 HTML 与 CSS/JS/PNG 抠图资源全部 200 且含真实 IP 图片内容、皮肤持久化、权限审批按钮签发 Once 票恢复执行且不可重复触发、猪球气泡 SSE 推送、离线聊天不伪造 LLM 回复。

## 5. 实现完成与浏览器实测验证（10:40 实测）

- **官方全量验证刷新**：`node scripts/verify-all.mjs` 重新执行，`verification-report.json` 更新为 **`ok: true`**（`build.code=0` 28 包全过、`typecheck.code=0`、`passed=330` 零失败，含新增 `tests/ui-server-and-flows.test.ts` 3 项 UI 测试）；ADR 审计仍为 **8/8 PASS**。
- **真实浏览器 DOM 点击闭环测试**：通过 CDP 控制真实 Edge 打开 `/pet` 并执行点击「批准一次」按钮，点击后后端返回 `status: "succeeded"`，浏览器内实测状态为：
  `{"bubble":"谢谢批准！事情已经办好，结果是「succeeded」。","approvalHidden":true,"apprCount":"0"}`。
- **绿色单文件包内嵌验证**：绿色发行 zip（含 `start-desktop.cmd`）内的 `cli.mjs` 拷至陌生目录运行后，`/console` `/pet` `/ui/app.js` 均返回 HTTP 200，`/ui/assets/mecha_front.png` 精确返回 100,200 字节原图。
- **真实渲染截图（Edge CDP 捕获）**：
  - 总控制台（浅色）：`docs/screenshots/console-overview.png`
  - 系统设置页：`docs/screenshots/console-settings.png`
  - 深色主题总控制台（含 Once 票 `permit_consumed` 审计记录）：`docs/screenshots/console-dark.png`
  - 机械猪球悬浮球（带审批卡）：`docs/screenshots/pet-floating.png`
  - 白团子小猪皮肤悬浮球（带气泡）：`docs/screenshots/pet-floating-mochi.png`
- 截图复现脚本：`node scripts/capture-ui-screenshots.mjs`（零 npm 依赖，Node 内置 WebSocket 走 CDP）。

## 6. 跨设备扩展（手机网页 / PWA / Android 原生 App 与原生悬浮球）补充验证

- **手机窄屏网页**：`styles.css` / `pet.css` 增加 `@media (max-width: 680px)` 与 `(display-mode: standalone)` 适配（顶部双行标签、双列卡片、触控友好按钮，去除毛玻璃滚动容器在移动端 GPU 合成伪影）；393×852 手机视口 CDP 实测截图：`docs/screenshots/mobile-console.png`、`mobile-settings.png`。
- **局域网监听与 PWA**：`pig start --host 0.0.0.0` 绑定所有网卡并输出 `consoleUrl/petUrl/lanUrls`；新增 `/manifest.webmanifest`、`/sw.js` 和 192/512 图标（由 `ui-api.ts` 内嵌提供）。
- **原生 Android 端源码**：新增 `MainActivity.kt`（原生顶栏 + WebView 三标签）与 `FloatingPetService.kt`（`WindowManager` 系统级悬浮猪球、原生 `AlertDialog` Once 审批），并在 `AndroidManifest.xml` 声明 `MainActivity` LAUNCHER、`SYSTEM_ALERT_WINDOW`、`FloatingPetService` 与图标；原画抠图 PNG 已原样复制进 `res/drawable-nodpi/`（测试断言字节与原画完全一致）。
- **测试与报告**：`tests/mobile-web-and-native.test.ts`（3 项）通过；官方 `verify-all.mjs` 刷新为 **`ok: true`（59 测试文件、`passed: 333`）**；绿色发行 zip 重打为 **5.58MB**（SHA-256 `58d630f2...`），隔离冒烟通过。APK 仍需 Android SDK 编译（本机无 SDK，未生成 APK 二进制）。
