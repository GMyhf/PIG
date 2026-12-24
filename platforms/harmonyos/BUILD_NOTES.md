# PIG 猪伙伴 HarmonyOS 原生客户端构建与安装说明

> 本工程为纯 **HarmonyOS ArkTS 原生 Stage 模型**工程（非 WebView 套壳、非 3D 移植），覆盖 **华为手机与华为平板**。

## 1. 基本信息与工具链

- **工程目录**：`platforms/harmonyos`
- **Bundle Name**：`com.pig.companion`（vendor `pig`，versionCode `1000000`，versionName `1.0.0`）
- **设备类型**：`deviceTypes: ["phone", "tablet"]`；方向 `orientation: "auto_rotation"`（跟随系统自动旋转，不写死横屏）
- **目标 SDK**：`targetSdkVersion: "6.1.1(24)"`，`compatibleSdkVersion: "6.1.1(24)"`，`runtimeOS: "HarmonyOS"`
- **本机实测 DevEco 工具链**（DevEco Studio `D:\Code\DevEco Studio`）：
  - DevEco Node：`D:\Code\DevEco Studio\tools\node\node.exe`（v18.20.1）
  - Hvigor 与插件：`@ohos/hvigor` **6.24.3**、`@ohos/hvigor-ohos-plugin` **6.24.3**（DevEco 内置，无需 `pnpm install` / `ohpm install`）
  - HarmonyOS SDK：`D:\Code\DevEco Studio\sdk\default`（HarmonyOS **6.1.1**, API **24**, version **6.1.1.125**, Release）

## 2. 权限声明

`entry/src/main/module.json5` 仅声明两项必要权限：

1. `ohos.permission.INTERNET`（normal/system_grant，直接授予，用于 HTTP 访问局域网电脑节点）
2. `ohos.permission.MICROPHONE`（user_grant）：
   - `reason`: `$string:permission_mic_reason`（已在 `entry/src/main/resources/base/element/string.json` 定义）
   - `usedScene`: `{ abilities: ["EntryAbility"], when: "inuse" }`
   - 运行时通过 `@kit.AbilityKit` `abilityAccessCtrl.createAtManager()` + `checkAccessTokenSync` + `requestPermissionsFromUser` 动态申请；用户可在「设备与权限」页主动点击按钮申请或刷新状态。

相册选图使用系统 `photoAccessHelper.PhotoViewPicker`，由用户亲自选图并授予临时读取 URI 权限，因此**无需声明相册读取权限**，符合最小权限原则。

## 3. ArkTS 页面结构与自适应布局

代码目录：`entry/src/main/ets/`

| 文件 | 职责 |
| --- | --- |
| `entryability/EntryAbility.ets` | `UIAbility` 入口，`onWindowStageCreate` 加载 `pages/Index` |
| `pages/Index.ets` | 根页面与宽度断点 `< 600vp` / `>= 600vp` 自适应：手机端底部 `Tabs` 大触控标签栏（60vp 高），平板端左侧 232vp 竖排侧栏 + 右侧内容分栏 |
| `views/ChatView.ets` | **对话页**：人格选择（自动拉取 `/v1/chat/personas`，离线有兜底）、多轮气泡流、文本发送 `/v1/pet/chat`；真相册选图（`PhotoViewPicker` + `fileIo` 读字节 + `util.Base64Helper` 编码 dataURL 缩略图预览可删除）、图片 URL/`file://` 兜底输入预览；原生语音录音（`AudioCapturer` `readData` 回调采集 16kHz 单声道 16bit PCM，封装 WAV 后 POST `/v1/pet/voice`），收到返回 `audioBase64` 时自动通过 `AVPlayer` 播放 TTS 语音，气泡支持重播 |
| `views/BridgeView.ets` | **场景桥接页**：`GET /v1/scenarios/catalog` 场景卡片与分类筛选、就绪度进度条；点选 `GET /v1/scenarios/:id/bridge-plan` 展示能力绑定与规划步骤；`POST /v1/scenarios/bridge`（`{ scenarioId, input, autoEnsurePlugins: true }`）展示 `bridgeMode` 中文标签、`summary`、各步骤状态/耗时/输出摘要与缺失外部参数；平板端左侧目录+右侧详情分栏，手机端主从导航切换 |
| `views/ApprovalView.ets` | **审批与消息页**：`GET /v1/approvals` 卡片列表，支持 `approve_once`（批准一次）、`approve_task`（批准会话）、`deny`（拒绝）调 `POST /v1/approvals/resolve`；通知收件箱 `GET /v1/display/inbox` 单条/全部标已读（`POST /v1/display/mark-read`）；内置「生成演示」按钮调现有 `/v1/ui/demo-approval-task` 方便无待办时立即联调 |
| `views/EcoCoreView.ets` | **生态与 Core 页**：`GET /v1/plugins/catalog` 官方插件列表与能力风险标签，启用/停用调 `POST /v1/plugins/enable`（带 `approvedBy: 'harmony-user'`）/ `/disable`（`{ pluginId }`）；`GET /v1/cores/status` Core 卡片，点击展开调 `POST /v1/cores/inspect/:coreId`（用 `entry` 短键）并解析 `data` 渲染键值摘要 |
| `views/DeviceView.ets` | **设备与权限页**：节点地址输入（默认提示填电脑局域网 IP:17890，持久化）与测试连接；6 位 SAS 配对码调 `POST /v1/mobile/pair/confirm` `{ sasCode, deviceName }` 获取 `deviceToken`、`deviceId`、`scopes` 立即生效并持久化，支持解除配对；scopes 标签展示；动态麦克风权限申请与状态查询 |
| `common/PigModels.ets` | 严格 ArkTS 数据模型接口、`Record<string, Object>` 安全 JSON 解析辅助函数、`PigStore`（`preferences.getPreferencesSync` 持久化封装） |
| `common/PigApi.ets` | `http.createHttp()` 客户端封装：自动拼接 `Authorization: Bearer <deviceToken>`、超时 30s（对话/语音/桥接 120s）、统一中文 `PigError` 错误提示、外部签名无关的连接会话单例 `session` |
| `common/MediaUtils.ets` | 相册选图与 base64 编码、麦克风权限检查/申请、PCM→WAV 封装、`WavReplyPlayer`（AVPlayer 播放 WAV） |
| `common/VoiceRecorder.ets` | 基于 `AudioCapturer` `on('readData')` 的 PCM 录音器 |

## 4. 命令行构建（DevEco 内置 Hvigor CLI）

### 默认构建（无需签名配置，产出未签名 debug HAP）

在仓库根目录执行：

```bash
node scripts/build-harmony-hap.mjs
# 可选参数：--clean（先 clean 再 assembleHap） / --release（buildMode=release）
```

脚本自动完成：

1. 检查 DevEco 内置 Node、hvigorw.js、SDK `default` 目录与 `build-profile.json5`；
2. 写入本机 `local.properties`（已被 `.gitignore` 忽略）：
   - `sdk.dir=D:/Code/DevEco Studio/sdk/default`
   - `ohos.sdk.root=D:/Code/DevEco Studio/sdk/default/openharmony`
3. 设置子进程环境变量：
   - `NODE_HOME=D:\Code\DevEco Studio\tools\node`
   - `JAVA_HOME=D:\Code\DevEco Studio\jbr`
   - `DEVECO_SDK_HOME=D:\Code\DevEco Studio\sdk`、`HOS_SDK_HOME` 同值
   - `PATH` 前置 `tools\node`、`jbr\bin`、`tools\ohpm\bin`、`sdk\default\openharmony\toolchains`
4. 以 DevEco 内置 Node 执行入口脚本（等价于 `hvigorw.bat` 内部调用，避免 `.bat` 参数转义问题）：

   ```text
   "D:\Code\DevEco Studio\tools\node\node.exe" "D:\Code\DevEco Studio\tools\hvigor\bin\hvigorw.js" assembleHap --mode module -p product=default -p buildMode=debug --no-daemon
   ```

5. 完整日志脱敏后写入 `platforms/harmonyos/build-logs/`（gitignored），并定位 HAP 产物，计算大小与 SHA-256；
6. 执行 `hdc.exe list targets` 探测已连接真机/模拟器；
7. 写出 `docs/impl/harmony-build-verification.json`。

**默认产物**：

- `platforms/harmonyos/entry/build/default/outputs/default/entry-default-unsigned.hap`
- 大小约 **1.83 MB**（1,878,767 字节），报告中明确 `signed: false`。

### 环境变量覆盖与可选签名注入

- `PIG_DEVECO_HOME`：若 DevEco 安装在其他路径，用它指定根目录（例如 `set PIG_DEVECO_HOME=C:\Program Files\Huawei\DevEco Studio`）。
- `PIG_HARMONY_SIGNING_JSON`：指向**仓库外**的本地签名配置 JSON 文件（如 `C:\Users\<你>\pig-signing-external.json`），支持三种形态：
  - 直接的 `signingConfigs` 数组：`[{ "name": "default", "type": "HarmonyOS", "material": { ... } }]`
  - `{ "signingConfigs": [...], "signingConfigName": "default" }`
  - 单个含 `material` 的 signingConfig 对象

  脚本会在构建期间临时合并进 `build-profile.json5` 并给 `default` product 指定 `signingConfig`，在 `finally` 中**按原始字节恢复** `build-profile.json5`，并对日志/终端输出中的 `keyPassword`、`storePassword` 及外部文件内密码原文做 `<REDACTED>` 脱敏。**密码绝不写入仓库、报告 JSON 或提交文件。**

## 5. 在 DevEco Studio GUI 打开、同步与签名安装到真机/模拟器

> 说明：未签名 `entry-default-unsigned.hap` 仅用于验证编译打包链路通过，不能直接 `hdc install` 到正式签名校验的设备（会报签名校验失败）。要在华为真机或模拟器运行，请按下面步骤配置自动签名。

### 5.1 GUI 打开与同步

1. 打开 **DevEco Studio 6.1.1**，选择 **Open**（不要选 Open HarmonyOS Sample），选择目录 `D:\Work\PIG\platforms\harmonyos`。
2. 首次打开后右下角提示 Sync/Trust 时点击信任；菜单 **File → Sync Project with Gradle Files / Sync Now**（HarmonyOS 工程为 **Sync Now**）触发 hvigor 同步。
3. 检查 SDK 路径：DevEco Studio **Settings / Preferences → Build, Execution, Deployment → SDK**：
   - HarmonyOS SDK location 选择 `D:\Code\DevEco Studio\sdk`（能看到 API 24 / 6.1.1 已安装）。
4. 确认工程可编译：菜单 **Build → Build Hap(s)/APP(s) → Build Hap(s)**，或在底部 Terminal 运行 `hvigorw assembleHap --no-daemon`。

### 5.2 真机自动签名与运行

1. 用 USB 连接华为手机/平板（或启动 DevEco Device Manager 中的本地模拟器），在开发者选项中开启 USB 调试并授权电脑；命令行验证：

   ```bash
   "D:\Code\DevEco Studio\sdk\default\openharmony\toolchains\hdc.exe" list targets
   ```

2. 打开菜单 **File → Project Structure → Project → Signing Configs**。
3. 勾选 **Automatically generate signature**（自动生成签名/自动签名）；首次使用点击 **Sign In** 登录华为开发者账号（需实名认证），DevEco 会自动向 AppGallery Connect 申请调试证书与 Profile，并生成本地 `.p12` / `.cer` / `.p7b` 到用户目录（通常在 `%USERPROFILE%\.ohos\config\`）。
4. 点击 **OK** 后，DevEco 会把 `signingConfigs` 写入本地 `build-profile.json5`。
   - 注意：不要把含 `keyPassword` / `storePassword` 的本地签名配置提交到 Git；本工程 `.gitignore` 已忽略 `.cer` / `.p12` / `.p7b` / `local.properties` 等文件，提交前也请确认 `git diff build-profile.json5` 不含密码字段。
5. 顶部工具栏设备下拉框选择已连接的华为手机、平板或模拟器，点击绿色三角 **Run 'entry'**；DevEco 会编译签名 HAP 并通过 `hdc` 安装启动。

### 5.3 与电脑 PIG 节点联调步骤

1. 在电脑上启动 PIG 运行时 HTTP 服务（确认监听局域网地址，端口通常为 `17890`；Windows 防火墙首次弹窗请允许专用网络访问）。
2. 手机/平板与电脑连接**同一 Wi-Fi**，打开 PIG 猪伙伴 App 进入「设备」页：
   - 节点地址填 `http://<电脑局域网IP>:17890`（模拟器访问宿主机一般填 `http://10.0.2.2:17890`），点「保存并测试连接」。
   - 在电脑端 PIG 界面开启移动端配对拿到 6 位 SAS 码，填入手机「SAS 安全配对」点击「确认配对」。
   - 配对成功后 `deviceToken` 与 `scopes` 自动保存到 `preferences`，后续所有请求自动附带 `Authorization: Bearer <token>`。
3. 回到「对话」「场景桥接」「审批消息」「生态Core」页即可直接调用真实后端接口。

## 6. 编译踩坑与修复记录

1. **hvigor 调用方式与 Node 版本**：直接用系统 Node 24 跑 hvigor 可能有兼容性风险，改用 DevEco 自带 Node v18.20.1 直接执行 `tools/hvigor/bin/hvigorw.js`，绕过 `.bat` 的 CMD 参数解析，并配合 `NODE_HOME` / `JAVA_HOME` / `DEVECO_SDK_HOME` 环境变量一次跑通。
2. **`DEVECO_SDK_HOME` 与 `sdk.dir` 层级不同**：`DEVECO_SDK_HOME` 指向 `...\sdk`，而 `local.properties` 的 `sdk.dir` 指向 `...\sdk\default`（与 `D:\HPadTest` 的 `dev-env.ps1` 实测一致），配置错误会导致插件找不到 SDK 组件。
3. **内置插件解析**：本工程与 `D:\HPadTest` 一样无需本地 `node_modules`，`hvigor-config.json5` 保持 `dependencies: {}`，`hvigorfile.ts` 导入 `@ohos/hvigor-ohos-plugin` 的 `appTasks` / `entry/hvigorfile.ts` 的 `hapTasks` 即可自动使用 DevEco 内置 6.24.3 插件。
4. **资源重复声明告警**：最初在 `AppScope/resources/base/element/string.json` 与 entry `string.json` 同时声明 `app_name` 触发 `WARN: 'app_name' conflict, first declared`，已移除 AppScope 重复字符串定义，保留 entry 内唯一定义，告警消除。
5. **严格 ArkTS 语法约束**：
   - 避免 `any`/`unknown` 与无类型对象字面量：所有 JSON 响应经 `Record<string, Object>` + `asObj/str/num/bool/objList` 显式解析为强类型接口模型；HTTP `header` 与 `body` 先声明 `Record<string, string>` / `Record<string, Object>` 再逐字段赋值，避免对象 spread（ArkTS 限制对象展开）。
   - 数组更新用 `.concat()` / `.slice()` + 显式构造同接口新对象（不依赖对象展开），保证 `@State` 触发刷新且通过 `arkts-no-any-unknown`。
   - 严格模式 `caseSensitiveCheck: true` + `useNormalizedOHMUrl: true`：所有 import 路径大小写与文件名完全一致且不写 `.ets` 后缀，不使用动态 `import('...')` 类型引用。
   - `@Link` 双向绑定从父组件传参必须加 `$` 前缀（`baseUrlInput: $baseUrlInput` 等），子组件不赋初值。
6. **API 弃用告警清理**：将已弃用的 `getContext(this)` 替换为 `this.getUIContext().getHostContext()`，静态 `promptAction.showToast` 替换为 `this.getUIContext().getPromptAction().showToast`，`AudioCapturer.read()` 轮询替换为非弃用的 `cap.on('readData', (buf: ArrayBuffer) => ...)` 事件回调（并对回调 buffer 做 `slice(0)` 拷贝防止底层复用覆盖）。最终构建 0 error。
