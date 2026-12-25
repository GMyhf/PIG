# PIG Android 原生保活壳与本地能力桥（ADR-0010 / ADR-0041 / ADR-0042）

本目录提供 PIG 移动端非视觉 Android 原生壳的完整源码工程（Kotlin + Gradle KTS）。
> 更新（2026-12-25）：已使用本机 `D:/Code/Android/Sdk`（Android SDK，`android-35` 平台 + build-tools `35.0.0`）与 Android Studio JBR（JDK 21）、Gradle 9.4.1 编译真实生成 Debug APK：`app/build/outputs/apk/debug/app-debug.apk`（包名 `ai.pig.mobile`、compileSdk 35、minSdk 26、debug 签名）。当前 `adb devices` 无已连接设备，未做真机安装运行截图。验证哈希见 `docs/impl/android-apk-build-verification.json`。

## 职责与设计边界
1. **双层分工（ADR-0010）**：Android 原生壳负责系统级保活（前台服务 + 部分唤醒锁 + 开机自启广播 + 电源遥测采集），执行环境运行在 **Termux** 中的 PIG Node Runtime。原生壳通过 **Termux 官方公开的 `com.termux.app.RUN_COMMAND` Intent**（参数为数组形式传递，非拼接 shell 字符串）在后台安全启动 Termux 内的 `pig` 进程；Termux 需在 `~/.termux/termux.properties` 开启 `allow-external-apps = true`。
2. **本地垂类 ASR 能力桥（`ai.pig.asr.transcribe`）**：通过 `SherpaAsrBridge.kt` 定义 JNI 原生接口（`System.loadLibrary("sherpa-onnx-jni")` 动态加载，ABI `arm64-v8a`），`LoopbackAsrHttpServer.kt` 在 **仅回环地址 `127.0.0.1`** 监听带一次性随机 Bearer Token 校验的 HTTP 接口。PIG 的 `CalcCore` 把手机的 ASR 能力当作标准 Compute Unit 注册进 `CapabilityRegistry`，与 PC 上 Node Addon 的 `ai.pig.asr.transcribe` 同名同契约，由 Calc 结合 Energy/电量/网络/偏好动态选址（**不写死手机禁止或必须跑模型**）。
3. **电源遥测桥（`PowerTelemetryBridge.kt`）**：读取系统电池广播状态与 `BatteryManager` 遥测数据，按 PIG `PowerSnapshot` 契约 POST 到本地/局域网 Runtime 的 `/v1/energy/report` 接口供 `EnergyCore` 消费。
4. **模型边界（ADR-0040）**：本工程**不打包任何本地通用 LLM/VLM 权重或推理引擎**；唯一预留的 JNI 原生库接口是 `sherpa-onnx` 的 Paraformer ASR（垂类小模型），模型文件需用户显式导入。

## 目录结构
```
platforms/android/
├── build.gradle.kts
├── settings.gradle.kts
├── README.md
└── src/main/
    ├── AndroidManifest.xml
    └── java/ai/pig/mobile/
        ├── PigKeepAliveService.kt     # 前台保活服务 + WakeLock + Termux 拉起
        ├── TermuxCommandBridge.kt     # Termux RUN_COMMAND 官方 Intent 数组参数桥
        ├── SherpaAsrBridge.kt         # Paraformer ASR JNI 封装与能力注册描述
        ├── LoopbackAsrHttpServer.kt   # 127.0.0.1 回环 + Token 鉴权的最小 HTTP 能力服务
        ├── PowerTelemetryBridge.kt    # 电池遥测读取与 /v1/energy/report 上报
        └── BootCompletedReceiver.kt   # 开机自启广播接收器
```

## 构建与部署说明（诚实状态）

- **当前状态**：Kotlin 源码、工程配置与 APK 打包均已在本机真实构建通过。本机 Android 环境位于自定义目录（未设 `ANDROID_HOME` 系统环境变量，故默认路径探测容易漏判）：
  - Android SDK：`D:\Code\Android\Sdk`（`platforms/android-35`、`build-tools/35.0.0`、`platform-tools/adb.exe`）
  - Android Studio：`D:\Code\Android Studio`（JBR JDK 21：`jbr/bin/java.exe`）
  - Gradle 发行版：`D:\Code\GradleDist\gradle-9.4.1`（及 `C:\Users\user\.gradle` 下 8.14.4），缓存 `D:\Code\GradleHome`
  - `JAVA_HOME` 系统变量为 `D:\Code\JavaJDK`（Temurin 17）

  构建脚本在 `build.gradle.kts` 中通过 `buildscript classpath` 固定使用 AGP `9.2.0` 与 Kotlin 插件 `2.2.10`，并在 `gradle.properties` 配置 `android.builtInKotlin=false`、`android.newDsl=false` 兼容独立 Kotlin 插件。本机重编命令（PowerShell）：
  ```powershell
  $env:ANDROID_HOME = 'D:\Code\Android\Sdk'
  $env:ANDROID_SDK_ROOT = 'D:\Code\Android\Sdk'
  $env:JAVA_HOME = 'D:\Code\Android Studio\jbr'
  $env:GRADLE_USER_HOME = 'D:\Code\GradleHome'
  & 'D:\Code\GradleDist\gradle-9.4.1\bin\gradle.bat' -p 'D:\Work\PIG\platforms\android' assembleDebug --no-daemon
  ```
  若首次补齐缺失传递依赖需联网（后续离线加 `--offline` 即可）；工程根 `local.properties` 写 `sdk.dir=D:/Code/Android/Sdk`（已加入 `.gitignore` 不入库）。
- 构建 APK：在本机安装 Android Studio（或 Android command-line tools + SDK Platform 34 / Build-Tools），在 `platforms/android` 目录执行 `gradle :assembleRelease`（或 `./gradlew` 由 Android Studio 自动生成 wrapper）。
- 原生 ASR `.so`：放置官方 `sherpa-onnx` Android AAR 中的 `libsherpa-onnx-jni.so` 与 `libsherpa-onnx-c-api.so`（`arm64-v8a` 与 `armeabi-v7a`）到 `src/main/jniLibs/<abi>/`，并在模型导入后通过参数传入模型路径（`model.int8.onnx` + `tokens.txt`，模型不在 APK 内捆绑）。
- Termux 端配置：在 Termux 中编辑 `~/.termux/termux.properties` 加入 `allow-external-apps = true` 后执行 `termux-reload-settings`。PIG 端使用 `scripts/termux/setup-termux.sh` 安装 Node 环境。

## 三种移动端使用方式（2026-12-24 补齐）

1. **手机浏览器 / PWA 访问电脑上的 PIG（最快，免编译 APK）**：
   - 电脑上执行 `node apps/cli/dist/cli.js start --dir ./data --host 0.0.0.0 --port 17890`，CLI 输出 `lanUrls`（局域网访问地址）。
   - 手机与电脑连同一 Wi-Fi（Windows 防火墙首次弹窗允许 Node 专用网络访问），手机浏览器打开 `http://<电脑局域网IP>:17890/console`。
   - 界面已针对手机窄屏做响应式适配，并带 `manifest.webmanifest` + Service Worker：在手机 Chrome「添加到主屏幕」或 iPhone Safari「分享 → 添加到主屏幕」后可全屏当 App 使用（访问局域网 HTTP 时 Service Worker 受安全上下文限制自动跳过不影响网页功能；本机 HTTPS 或 localhost 时完整启用 PWA）。
2. **手机本地原生 App（本工程 `MainActivity.kt`）**：
   - 手机已装 Termux 并在 Termux 里跑起 `pig start`（或连接局域网 PC 的地址）时，APK 内是一个纯 Android 原生壳（无外部 UI 库依赖）：原生顶部按钮（启动 Termux 后端 / 开启系统悬浮球）+ WebView 三标签切换「总控制台 / 设置 / 猪球预览」。
3. **系统级原生悬浮猪球（本工程 `FloatingPetService.kt`）**：
   - 使用 Android `WindowManager` `TYPE_APPLICATION_OVERLAY`，**真正浮在手机所有 App 上方**（不只是网页）。
   - 直接使用打包进 `res/drawable-nodpi/` 的原画抠图 `mecha_front.png` / `mochi1.png`（透明窗 `PixelFormat.TRANSLUCENT`），可手指拖动换位；单击换肤、双击打开总控制台 App；后台每 6 秒轮询本地 `/v1/approvals`，有待审批事项自动冒泡，点按弹出**原生 `AlertDialog`**，点「批准一次」直接 POST `/v1/approvals/resolve` 签发并核销 Once 执行票。
