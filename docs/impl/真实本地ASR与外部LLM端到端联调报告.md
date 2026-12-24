# PIG 真实本地 ASR（Paraformer ONNX）→ 记忆 → 外部 LLM 总结 端到端联调报告

- 联调时间：2026-12-23T19:16:17.838Z
- 总体结论：**真实闭环跑通（全部真实模型推理，无伪造转写）**

## 1. 语音 → 真实本地 ASR（独立 OS 子进程隔离执行）
- 输入语音来源：玻尔 TTS 合成的中文语音《今天我们讨论冷原子物理与激光制冷技术，以及玻色爱因斯坦凝聚》（转为 16kHz 单声道 WAV，文件：`tts-zh-16k.wav`）。
- ASR 引擎：官方 `sherpa-onnx-node@2.0.4`（原生 `sherpa-onnx.node` / ONNX Runtime，**非 mock 桩**），Paraformer int8 模型（232MB）。
- 模型获取：通过 PIG 自身 `ModelStore.pull` 从 `hf-mirror.com` 显式拉取（耗时 27.6s），并在模型目录预锁定官方 SHA-256（实测 SHA-256 一致性 `verifyIntegrity = true`）。**严格遵守 ADR-0042：绝不后台自动下载，仅显式执行 model pull 时拉取**。
- 原生依赖隔离：`sherpa-onnx-node` 只安装在独立目录 `.poc-cache/sherpa-runtime`（不写入任何核心包的 `package.json`），在 `SubprocessUnitHost` 独立子进程里运行（**子进程 PID 7044 ≠ 主进程 PID 13036**）。
- ASR 推理耗时（含子进程首次加载 ONNX 图）：**2621 ms**。
- `isMock` 标记：**false**（false 表示真实模型识别）。
- 分段数：2；术语纠错应用：`["玻色爱因斯坦","激光制冷"]`。
- **原始转写结果（rawText）**：`今天我们讨论冷原子物理与激光遇冷技术以及波瑟爱因斯坦凝聚`
- **纠错后最终转写（text）**：`今天我们讨论冷原子物理与激光制冷技术以及玻色爱因斯坦凝聚`

## 2. 主进程故障与负载隔离验证
在子进程首次加载 232MB ONNX 模型并执行原生推理期间，主进程同步 HTTP 心跳端点共探测 **68** 次：
- 平均延迟：**0.3 ms**
- 最大延迟：**11.31 ms**（目标 <50ms，证明原生 ONNX 重负载完全隔离在子进程，主进程流畅响应）

## 3. 转写文本进入 PIG Memory 与外部真实 LLM 摘要
- 写入 PIG `MemoryCore`（`sourceKind: 'tool_derived'`，如实标记机器派生来源而非用户亲口陈述）后，中文检索命中条数：**1**。
- 调用真实外部大模型（玻尔网关 OpenAI 兼容接口，模型 `doubao-seed-2-1-lite-260915`）总结这段 ASR 文本：
> **本次会议围绕冷原子物理、激光制冷技术以及玻色-爱因斯坦凝聚相关学术主题展开讨论。**

## 4. 诚实说明与复现
- ASR 为 100% 本地真实 Paraformer 模型推理（转写文本与合成原文对比即知真实准确度，未做任何人工替换修饰）；LLM 摘要为真实云端外部模型生成。
- 模型文件与临时 sherpa 原生库保留在本地 `.poc-cache/` 缓存目录（不进任何包声明与仓库发布物），随时可重新执行：
  `node scripts/verify-real-asr-e2e.mjs --wav <任意中文语音WAV路径>`
