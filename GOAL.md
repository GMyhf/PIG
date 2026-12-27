> **历史存档说明（2026-12-27）**：本文件是 2026-12-24/25 生态体验专项回合的目标重写记录，相关有效成果与未完成项已纳入根目录统一总体计划 **[`PLAN.md`](./PLAN.md)** 与 **[`README.md`](./README.md)**（已完成/未完成/规划章节）。本文仅作历史回合记录保留，不再作为独立目标基线。

# PIG 当前目标基线（用户指令理解后重写）

> 说明：用户在目标回合中明确要求“先理解我的话的意思，重写 goal，全自动化任务，不要请求我”。
> 运行时工具策略限制 `update_goal(action='edit')` 只能在直接人类回合调用，故本文件作为重写后的目标权威文本，并已同步到 Timeline 任务树 `PIG生态体验Core可视化与多端落地`，全程自动化执行、不向用户提问。

## 红线与重心
- **全自动化执行**：不调用 ask_user_question，不因缺少外部平台账号而停下来问用户。
- **不把 3D 模型当主线**：现有 3D 垂耳小猪保持可用即可，不投入新渲染；重心是 **用户体验（尤其手机与平板）、UI/权限/接口、Core 透明可控、官方插件生态、基线场景自主桥接**。
- **诚实边界**：外部平台（飞书、邮件、校园、硬件）无真实凭据/设备时，用本地真实协议模拟服务器验证客户端代码路径并显式标注 `mock_fixture` / `partial_external_param` / `simulated`，绝不伪造已连外部平台；外部模型权重不算 Core 实现。

## 五大可验证目标
1. **前端无误 + 基线场景复刻与自主桥接**
   - 验证现有 Web 控制台/设置/Pet 页面无报错。
   - 对照《PIG 应用场景能力覆盖矩阵》15 个场景建设 Scenario Bridge 引擎与前端 Studio：自动分析所需 Core/能力/插件依赖、自动安装启用所需官方插件补齐桥接、经 Workflow/Gateway 执行、展示步骤 Trace 与 DataCore 结果归档，并如实区分 `autonomous_full`（纯内部真实闭环）与 `bridged_with_sandbox_fixture`（外部参数缺失使用沙箱夹具桥接）。
2. **Core 控制面板可视化 + 各 Core 内部可视化 + 足够有效配置项**
   - 控制台新增 Core 可视化中心：18 Core + 横向服务依赖拓扑与实时活跃调用展示；点击任一 Core 展示专属内部领域视图（Workflow DAG 图、Memory 冲突/护栏、Agent 角色与委派树、Data 命名空间/Merkle/版本、Evolution 提案流水线、Provider 候选与熔断、Energy 功率与预算账本、Policy 审计链、Routine 抑制日志等）。
   - 每个 Core 提供 schema 驱动、经校验、持久化且**真实作用于运行中实例**的配置表单与 API。
3. **充足官方插件 + 统一注入生态（一模型多脚本多用途）**
   - 标准插件包格式 `pig-plugin.json`（权限、模型底座声明、能力脚本声明、配置 schema）+ 热插拔加载器（安装/启用/禁用/卸载/回滚、权限差集审批、能力动态注册与注销、秘密进 Vault、`models.get(ref)` 单例模型共享）。
   - **语音套件插件**：同一 Paraformer 语音识别模型 + TTS 底座，通过 3 个注入脚本提供 **语音输入（`speech.transcribe`）**、**语音通话（`speech.voice_turn`，含 VAD 切句、ASR、ChatCore 对话与 TTS WAV 输出）**、**会议/文件转写（`speech.transcribe_file`）**，全前端/桌面/移动端统一调用这套能力而非硬编码语音路由。
   - **飞书官方插件**：群机器人 Webhook HMAC-SHA256 签名发送卡片/文本、自建应用 tenant_access_token 发消息/列群/读消息，凭据进 Vault，未配置如实报未配置。
   - **邮件官方插件**：纯 Node TLS/NET 实现 SMTP 发送与 IMAP 拉取未读/搜索（正确解析 IMAP `{n}` literal），凭据进 Vault，支持本地 EML 沙箱桥接模式并明确标注来源。
   - 另交付 **ICS 日历插件、RSS 订阅插件、网页正文剪藏入库插件**，并接入场景桥接。
4. **手机与平板优先的用户体验、权限接口与华为 DevEco**
   - 移动/平板优先 PWA（`/mobile`）：手机底部大触控 Tab、平板宽屏分栏、浏览器 AudioContext 直录 16kHz WAV 语音输入、相册/拍照附件、TTS 音频播放、审批四按钮、场景一键复刻桥接、插件市场与配置、Core 卡片、SAS 配对绑定设备 Token、细粒度权限作用域展示、PWA 离线壳。
   - 设备令牌与细粒度作用域鉴权（`chat`/`voice`/`memory:read`/`memory:write`/`approvals:*`/`plugins:*`/`cores:*`），支持局域网绑定（`0.0.0.0`）时强制非回环请求持 Bearer 设备 Token 并做接口权限检查。
   - 创建 **HarmonyOS ArkTS 原生工程**（`platforms/harmonyos/`，deviceTypes 覆盖 `phone` 和 `tablet`，API `6.1.1(24)`），包含原生 ArkUI 对话/语音/场景桥接/审批/Core 与插件面板/SAS 配对与设备 Token/动态麦克风权限申请，声明 `INTERNET` 与带 `reason`/`usedScene` 的 `MICROPHONE` 权限；用本机 `D:\Code\DevEco Studio` 的 hvigor + SDK 24 实际编译产出 HAP 并记录构建产物与签名状态。
5. **全链路验证**
   - 全工作区构建与 Vitest 不破坏现有 386 用例并新增生态/桥接/权限/契约测试；用本机 Chrome/Edge 无头 CDP 实测控制台新面板与移动/平板 PWA 页面无控制台报错，留存手机/平板/桌面尺寸截图证据。
