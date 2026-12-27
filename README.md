# PIG — Personal Intelligence Grid（PIG 猪伙伴个人智能网格）

> GitHub 仓库与发行下载：[github.com/Very12345/PIG](https://github.com/Very12345/PIG) · [Releases（含 Windows 绿色发行包、Android Debug APK 与四足机甲猪模型资产）](https://github.com/Very12345/PIG/releases)

本仓库包含 PIG 依据 `docs/PIG-总体架构-v1.3.md` 与 44 条架构决策记录（ADR-0001~0044）实现的 **TypeScript / Node.js 非视觉核心软件系统**（Monorepo，共 28 个工作区包）。

> **范围与模型边界（ADR-0040）**：本实现不含平面 UI 视觉设计（Display Core 仅提供通知、状态、Pet 指令数据与 UI 事件契约）。通用大模型（LLM）一律通过外部 Provider 接入，PIG **不内置、不预下载、不打包本地通用 LLM**。本地垂类小模型仅 ASR（Paraformer）与 Embedding（bge-m3），OCR 仅接口契约。单机彻底离线且无可用外部模型端点时，LLM 步骤会如实持久化为挂起（`paused_checkpoint` / `deferredReason: no_available_model_provider`）等待恢复，本地检索、纯脚本计算与已就绪垂类计算照常离线运行。

> **⚠️ 2026-12-27 核实修订说明（PIG 计划不符分批整改 Wave 2）**：
> - **测试与审计状态以最新实跑为准**：此前 README 引用的“`audit-adr` 当前 8/8 PASS”与“`verification-report.json` 已证明当前代码全过（336/326/437 等数字）”均为 **2026-12-24 / 12-25 历史快照**，不能代表当前代码。本轮已修复 `verify-all.mjs` 漏判 `typecheck` 与 CLI 冒烟失败、未同步 UI bundle、未结构化解析 Vitest 失败文件等问题；全量测试与通过率**以最新一次运行 `node scripts/verify-all.mjs` 生成的 `docs/impl/verification-report.json`（或主代理 Wave 3 最终验收报告）为准**。`audit-adr.mjs` 现把 `plugins/official/**/*.mjs` 纳入扫描、去除 SetupCore/沙箱/动态加载硬编码假文案且 `--json` 只输出到 stdout；按当前源码实跑结果为 `WARN`（PASS=6 / WARN=2 / FAIL=0，其中 2 个 WARN 分别为内嵌 `mobile-bundle.ts` 前端文本触发的 ADR-0041 启发式匹配与插件解密失败日志形参 `${f.key}` 名称命中，详见审计 JSON 明细，不以硬编码掩盖为 8/8 PASS）。
> - **场景编号不再混用（P1-SCN-1）**：`pig scenario <n>`（含 `pig scenario run <n>`）与 `pig demo` 默认运行《应用场景能力覆盖矩阵》**矩阵场景 1..15**（`ScenarioBridgeEngine`，返回 `suite: 'matrix_scenarios'`、矩阵 `title` 及诚实的 `status`/`bridgeMode`）。旧 impl08 脚本 15 个仅作回归用的流程改归**技术验证套件**（`T01..T15`、`suite: 'technical_verification'`），通过 `pig techcheck [n]`、`pig scenario <n> --legacy-tech` 或 `pig demo --legacy-tech` 运行。发布冒烟场景 5 现在真实检查矩阵 S05“解题和调配计算资源”，不再拿旧权限票脚本冒充。
> - **ScenarioBridge 诚实口径**：`autonomous_full` 必须同时满足业务 `status === 'succeeded'`、Workflow 成功、无任何 mock/fixture/simulated/`hash-fallback` 标记、无部分/跳过步骤且无必需外部参数缺失；否则返回 `bridged_with_sandbox_fixture` 并在 `bridgeModeNote` 说明原因。审批挂起与失败步骤通过 Workflow 信封真正阻断下游并停止/挂起任务。默认短 TTS 样例音频标 `sampleAudioFixture:true`，S10 配置真实 IMAP 后不再强塞 `.eml` 夹具，S11 无远端平板 endpoint 不拿本机内存事件冒充平板回执。
> - **绿色发行包**：现已打包完整 `plugins/official/`（6 个官方插件全部 `.mjs`/清单/库文件）、`unit-host-child.mjs` 与 `plugin-host-child.mjs`，打包前强制重跑 `bundle-cli.mjs` 内嵌当前 `mobile-bundle.ts`；隔离解压冒烟新增官方插件 ≥6、`GET /v1/plugins/catalog` 插件数 ≥6、`/mobile/` 当前缓存版本一致性以及矩阵场景 5 检查（支持 `--out-dir` / `--report` 输出到指定临时目录）。

## 快速开始

环境要求：**Node.js ≥ 24.0.0**（已在 Node `v24.22.1` 验证）与 **pnpm**（`packageManager` 锁定 `pnpm@12.30.1`）。

```bash
# 1. 安装依赖（核心 Runtime 零 C++ 原生依赖编译）
pnpm install

# 2. 按依赖拓扑顺序编译全部 28 个工作区包
pnpm -r --sort build

# 3. 运行全量 Vitest 测试（单元 + 跨包集成 + 混沌故障注入）
npx vitest run

# 4. 初始化数据目录并自检启动
node apps/cli/dist/cli.js init --dir ./data
node apps/cli/dist/cli.js start --dir ./data --once-check

# 5. 运行《应用场景能力覆盖矩阵》15 场景桥接（默认）
node apps/cli/dist/cli.js demo
# 输出纯 JSON 报告：
node apps/cli/dist/cli.js demo --json
# 单独运行矩阵场景 5（解题和调配计算资源）：
node apps/cli/dist/cli.js scenario 5
# 如需运行旧 impl08 技术验证脚本（T01..T15，非矩阵编号）：
node apps/cli/dist/cli.js techcheck 5
```


## 内置图形界面（总控制台、设置与悬浮球）

运行 `node apps/cli/dist/cli.js start --dir ./data` 后，直接由 PIG 后端内嵌托管（零外部 CDN，离线可开）：

| 界面 | 打开地址 | 功能 |
|---|---|---|
| **总控制台** | `http://127.0.0.1:17890/console` | 运行总览、电源与预检、对话与任务（Agent 循环 / SSE 实时流）、审批中心、记忆库、自动化日程 |
| **系统设置** | `http://127.0.0.1:17890/settings` | 外部模型 Provider 与 Vault 凭据、垂类模型显式下载进度、急停与隐私等级、主题（浅/深/自动）/5 档字号/双猪球皮肤 |
| **悬浮球 Pet 页** | `http://127.0.0.1:17890/pet` | 双皮肤猪球（默认机械小猪，可切白团子小猪）、气泡提醒、快捷聊天、实时审批四按钮弹窗、趴窗探头/贴边收起模式 |
| **3D 模型查看器** | `http://127.0.0.1:17890/model`（或 `/ui/assets/quadruped.html`） | 内嵌 Three.js + GLB 的四足机械小猪交互查看器（拖动旋转/缩放、正/侧/背面视角、17 个动作片段切换与进度拖动，零外部 CDN） |
| **移动/平板 PWA** | `http://127.0.0.1:17890/mobile/` | 手机底部大 Tab / 平板侧栏分栏自适应客户端：对话与语音输入/语音通话、场景桥接、审批、官方插件配置、Core 概览、SAS 配对与设备权限，可直接跳到 3D 模型查看器 |

### 双皮肤新版四足小猪模型与桌面宠物链路

- **双皮肤新模型**：`skin a` **机械小猪（冷白珍珠 + 青绿阳极氧化 + 冰蓝灯环）** 与 `skin b` **白团子小猪（暖奶白珍珠 + 蜜桃粉甲带/灯环 + 粉珊瑚紫光谱）**，两者都由同一套新四足骨骼模型 `design/tools/pig3d/mecha_pig.py` 生成（17 个动作片段、独立头/耳/腿/尾关节）。两套模型的 GLB 与 Blender 源在 `design/assets/pig3d/quadruped/`（`PIG-Quadruped.glb` / `.blend` 与 `PIG-Quadruped-mochi.glb` / `.blend`）。`/model` 网页查看器底部可用下拉切换两套皮肤。
- **桌面序列帧管线（高帧率低采样、零重影）**：`scripts/render-pig3d-mecha.py --skin {a|b} --samples 4 --res 448 --publish` 在独立暂存区并行渲染：循环动作 `idle/run/walk` 采用 **30fps 密集渲染帧**，其余动作 24fps；转身过渡采用 **13 个精确方位角（每 4°）× 4 个 `walk` 迈步相位**，使转身时四条腿真实交替迈步，不再出现“钉脚原地旋转”。全部机位与投影元数据校验通过后才原子替换到 `a_fold*` / `b_fold*`。可用 `python scripts/render-all-quadruped-skins.py` 一键完整构建并发布两个皮肤（支持 `--resume` 断点续跑）。
- **零重影单帧播放器**：`scripts/windows/pig3d_player.py` 保证屏幕任意一帧只来自**唯一一张 Cycles 渲染原图**，不在姿态、角度或机位之间做像素级叠加（彻底杜绝半透明重影）；动作调速保持播放相位，只在安静站立时按屏幕位置平滑转身（左半屏向右看、右半屏向左看，非待机动作不乱转头）。桌面端 `scripts/windows/desktop-pet-minimal.py` 以 ~50fps 定时刷新。

**Windows 一键桌面体验**：双击根目录 `start-pig-desktop.cmd`（或执行 `powershell -ExecutionPolicy Bypass -File scripts/windows/start-pig-desktop.ps1`）——会自动拉起后端、打开浏览器总控制台，并启动原生透明机械小猪。只启动桌宠和后端可双击 `start-transparent-pet.cmd`。可用 `-WebPet` 切换网页版，或用 `-NoBrowser` 禁止打开浏览器。默认使用仓库已有的 `data`，也可传入 `-DataDir`。原生桌宠需要 Python、Pillow 和 NumPy，可用环境变量 `PIG_PYTHON` 指定解释器。启动错误见 `logs/pig-*.err.log`。绿色发行 zip 内同样附带 `start-desktop.cmd` 且单文件 `cli.mjs` 已内嵌全部 UI 和 PNG 素材。

**手机 / 平板跨设备使用（网页 / PWA / 原生 Android 三方式）**：
1. **手机或平板浏览器直连电脑**：电脑上执行 `node apps/cli/dist/cli.js start --dir ./data --host 0.0.0.0 --port 17890`，CLI 启动行会输出 `lanUrls` 局域网地址；手机与电脑同一 Wi-Fi 下打开 `http://<电脑局域网IP>:17890/console` 即可。界面已做窄屏响应式适配，并支持 PWA 添加到主屏幕（Android Chrome / iOS Safari）。
2. **Android 原生 App 壳**：`platforms/android` 内含 `MainActivity.kt`（WebView 三标签：控制台/设置/猪球，原生按钮一键拉起 Termux 后端）与 `FloatingPetService.kt`（`WindowManager` **系统级原生悬浮猪球**，浮在手机所有 App 上方，原生 PNG 抠图、拖动、换肤，待审批时弹原生对话框真调 Once 票接口）。需在装有 Android SDK 的机器上用 Gradle 编译 APK。

---


## 组网可视化、浮窗主交互与桌面 Connect 接入

- **组网拓扑可视化**：总控制台左侧「组网拓扑」页提供实时拓扑连线图与延迟标签；点击「启动三方模拟网格」可一键接入你的真实 SSH 服务器（通过 `~/.ssh/config` 别名免密连接，远端纯内存执行计算不留文件）和本机独立进程模拟器节点。独立验证脚本 `node scripts/run-mesh-simulation.mjs webserver` 已实测 7/7 项基本功能通过（报告见 `docs/impl/组网模拟验证报告.md`）。
- **以浮窗为主交互**：`/pet` 默认展开为浮窗会话面板（对话、消息历史、审批与审批历史三视图，后端持久化历史），可缩成桌面小猪球；顶部猪球趴窗探头与侧边向导探头位置已预留（向导专属动画美术后续专项设计）。
- **PIG 花体字标与可读性**：花体斜体衬线带拖尾卷曲线字标（纯色非渐变）；界面全面去除 `owned_nodes_only` 等内部英文枚举 ID，改为「仅限自有设备」等中文短语，文字对比度增强。
- **桌面 Connect 壁纸动画**：在「组网拓扑 → 壁纸接入 Connect 动画」一键开启/关闭，开启时原山景/桌面背景右下角出现脉冲接入面板；关闭程序自动恢复原壁纸（即使进程被强杀，心跳看门狗也会在 ~22 秒内自动恢复）。

---

## 常用命令与脚本

| 命令 | 作用 |
|---|---|
| `pnpm build` | 拓扑顺序 `tsc` 编译所有 workspace 包到各自 `dist/` |
| `pnpm test` | 运行 Vitest 全量测试 |
| `pnpm pig <args>` | 调用 CLI（`init`, `start`, `model pull`, `provider add/list`, `memory`, `task`, `preflight`, `scenario`（矩阵）、`demo`（矩阵）、`techcheck`（技术验证）） |
| `node scripts/verify-all.mjs` | 先同步内嵌桌面/移动 UI bundle，再全量构建 + 类型检查 + 全量 Vitest（JSON 统计）+ CLI 冒烟；任一失败 `ok=false` 且退出码非 0 |
| `node scripts/package-release.mjs` | 重新打包最新 `cli.mjs` 并生成含 6 个官方插件、子进程脚本的自包含绿色 zip；解压隔离冒烟（支持 `--out-dir` / `--report`） |
| `node scripts/generate-openapi.mjs` | 生成 OpenAPI 3.1 规范 `docs/api/openapi.json`（有测试保证 100% 路由同步） |
| `node scripts/soak-test.mjs --duration 300` | 长稳运行故障注入测试（SIGKILL 子进程与模型断网恢复循环） |
| `node scripts/bundle-cli.mjs` | 使用 esbuild 打包单文件绿色 CLI `dist-bundle/cli.mjs`（可选原生/WASM 依赖外部化） |
| `node scripts/benchmark.mjs` | 运行性能基准（检索延迟、权限票吞吐、子进程 IPC 与崩溃恢复） |
| `node scripts/audit-adr.mjs` | 运行 ADR 硬约束静态合规审计（覆盖官方插件 `.mjs`；默认写结果 JSON，`--json` 仅 stdout；结果以实跑为准） |
| `node scripts/verify-live-llm.mjs` | 可选：用本机玻尔凭据联调真实外部 LLM 非流式 / SSE / Workflow |
| `node scripts/verify-real-asr-e2e.mjs` | 可选：拉真实 Paraformer ONNX 在独立子进程跑中文语音识别 + Memory + 外部 LLM |
| `node scripts/verify-real-embedding.mjs` | 可选：拉真实 BGE-M3 q8 ONNX 在独立子进程验证语义向量 |

## Monorepo 结构

- `packages/contract`、`storage`、`policy`、`vault`、`events`、`protocol` — 基础契约、内置 `node:sqlite` 存储、Cedar WASM 权限与执行票、凭据保险库、CloudEvents Outbox/Inbox、HTTP/2+SSE RPC 协议。
- `packages/data-core`、`memory-core`、`context` — 数据对象与版本 DAG/Merkle 清单/安全 GC/三路合并、长期记忆与五护栏/混合检索/图谱、四组件 Context Manager。
- `packages/provider-core`、`calc-core`、`energy-core` — 外部模型适配与路由、能力匹配与选址评分、能耗估算与能源账本。
- `packages/workflow-core`、`agent-core`、`routine-core`、`display-core` — DAG 执行与租约 fencing/流恢复、Agent 循环、日程与主动服务免打扰、通知与 UI 事件契约。
- `packages/connector-core`、`evolution-core`、`packages/runtime` — 连接器沙箱（Tier-P 子进程 / WASM 白名单）与内置课表/文件/校园连接器、自修复门禁、总装配（Capability Gateway、子进程 Unit Host、ModelStore、PackageManager、离线 9 项预检、HTTP/SSE API，以及 Setup/Remote/Search/Chat/Analysis/Pet/Camera 模块）。
- `adapters/` — MCP（stdio JSON-RPC 双向桥）、AG-UI、A2A 适配器。
- `units/` — `ocr-contract`（仅契约）、`code-exec`、`power-pc`、`embedding-bge`、`asr-paraformer`。
- `apps/cli` — 可执行 `pig` CLI。
- `platforms/android` — ADR-0010 移动端 Android Kotlin 原生保活壳、Termux 桥、JNI ASR 桥源码（需 Android SDK 编译 APK）；`scripts/termux` 与 `scripts/windows` 提供部署脚本。

## 文档索引

- **架构与决策原文**：`docs/PIG-总体架构-v1.3.md`、`docs/PIG-架构决策记录-ADR.md` 及 7 份专项设计文档。
- **代码实现文档（文档先行基线）**：`docs/impl/00` ~ `docs/impl/12`（总纲、各包契约与算法规格、NodeRuntime 总装配契约、补充 Core 规格、合规审计报告、用户部署手册等）。
- **交付验收与增量记录**：`docs/impl/14-交付验收报告.md`、`docs/impl/15-增量能力与补充验证记录.md`、`docs/api/openapi.json`。
- **运维与故障排查**：`docs/impl/16-运维与故障排查手册.md`（PigError 码表、权限票恢复、离线/模型断点续传、审计与 Windows 共享内存受限排障指南）。
- **验证与基准产物**：`docs/impl/verification-report.json`、`docs/impl/performance-benchmark.json`、`docs/impl/performance-*.md`（运行脚本后生成）。
