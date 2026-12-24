# PIG 技术选型与代码实现方案

**版本：** v1.0（开工前工程基线方案）
**日期：** 2026-12-23
**地位：** 在 10 份架构与契约文档之上，把“用什么模型、用什么框架和库、代码放哪、具体怎么写”钉死为可直接照做的工程基线。
**约束来源：** 用户已确认模型边界（ADR-0040）、计算调度不写死原则（ADR-0041）及本轮对 npm / PyPI / HuggingFace / Termux 仓库 / 源码 `.d.ts` 与实机 `node:sqlite` 的实测核查结果。

---

## 1. 已确认决策（用户直接拍板，不再讨论）

1. **通用大模型只走 Provider Core 外部模型服务**：PIG 接入用户已有的模型服务商 API、订阅账号（及经授权的网页会话）；**PIG 不内置、不预下载、不打包任何本地通用 LLM（离线大模型）底座**。
2. **本地只跑垂化领域专用小模型**：
   - 主要做：**语音转写（ASR）**、**RAG 检索（向量嵌入 Embedding）**。
   - **OCR 待定**（本轮只定接口契约，不定模型，不装包）。
   - 垂类小模型是计算组件用的能力模型，不是给聊天当大脑用的。
3. **离线不造“离线大模型”**：断外网/离线时，外部云端模型不可用就标不可用；若局域网内还有可达的模型服务 Provider 端点则可用局域网的；单机彻底离线没有可用模型服务时，LLM 步骤如实报告“当前无可用模型”并挂起等待恢复或延后，只继续执行不依赖 LLM 的事（查本地文件/日程、BM25 关键词检索、纯脚本计算、本地录音存盘，以及本地已装垂类小模型任务）。
4. **计算位置不写死在架构里（属于 Calc 的事）**：
   - 垂类小模型（ASR、Embedding）都封装为标准 **Compute Unit** 注册进 Capability Registry。
   - 任何 Node 能否执行该垂类计算，取决于：本机是否安装了该 Unit 与模型文件、算力是否满足、权限是否允许；**选哪台 Node 跑（手机本机 vs 局域网 PC）由 Calc Core 结合 Energy Core 能源约束、用户设备偏好与数据位置动态决定**。
   - 手机**允许**跑 ASR 或 Embedding 这类垂类小模型（例如离线语音转写）；默认预装哪些 Unit 只是可配置的**部署模板（Deployment Policy）**，不是“手机禁止跑模型”的硬编码禁令。

---

## 2. 垂类开源模型选型（精确到仓库、文件、体积、许可证与跑法）

所有模型文件都由 `ModelStore`（Runtime 内组件，非 Core）统一登记在数据目录 `data/models/<modelKey>/` 下，按 SHA-256 清单校验；**只在使用该垂类 Unit 的 Node 上下载**（不静默全 Grid 分发），支持手动从本地文件导入和配置 HuggingFace 镜像端点（`HF_ENDPOINT`）应对国内直连 HF 慢/不稳的问题。

### 2.1 RAG 向量嵌入（Embedding）——首选锁定 `bge-m3` ONNX

| 项目 | 锁定选型 | 已核实事实 |
|---|---|---|
| 模型权重（ONNX） | **`Xenova/bge-m3`**（原始模型 `BAAI/bge-m3`） | HF 模型卡片 `license: mit`，已标明 `library_name: transformers.js`；稠密向量维度 **1024**；中英跨语言检索强 |
| 推理运行时库 | **`@huggingface/transformers@4.3.2`**（Transformers.js） | npm 核实：Apache-2.0；自带 `@huggingface/tokenizers`（分词器）和 `onnxruntime-node` 1.30.0（ONNX 推理引擎） |
| 量化与体积 | 用 `dtype: 'q8'` 量化档 | 原始 bge-m3 GGUF Q8 参考约 0.63GB，ONNX q8 同量级（确切文件大小在 WP 安装 POC 时记录入锁文件）；常驻内存约 0.8~1.2GB（含运行时） |
| 运行位置与调用方式 | 仅安装在运行 `EmbeddingUnit` 的 Node（默认 PC/服务器；移动端可选） | 在该 Unit 的**独立 Worker 线程**内懒加载（不卡主事件循环）；支持空闲 10 分钟自动释放模型内存（下次请求重载约 1~3 秒） |
| 备选轻量档 | `fastembed@3.0.0`（MIT）内置枚举 `EmbeddingModel.BGESmallZH`（`BAAI/bge-small-zh-v1.5`，MIT，512 维） | 已核实 `fastembed` 3.0.0 的 `EmbeddingModel` TS 枚举只有 `AllMiniLML6V2 / BGEBaseEN(V15) / BGESmallEN(V15) / BGESmallZH / MLE5Large / CUSTOM`，**没有内置 bge-m3**——所以首选直接用 `@huggingface/transformers` 跑 `Xenova/bge-m3`，不踩 `fastembed` 枚举不符的坑 |

**已核对官方模型卡片的真实调用方式（写进代码就是这个结构）：**

```ts
// 只在 units/embedding-bge 包内引入；Worker 线程内运行
import { pipeline, env } from '@huggingface/transformers';

// 模型缓存目录指向 PIG 管理的垂类模型缓存（放在 init 时设置一次）
env.cacheDir = process.env.PIG_EMBED_CACHE_DIR; // 或传绝对路径给 ModelStore 解析后的目录

let extractorPromise: Promise<any> | null = null;
function getExtractor() {
  if (!extractorPromise) {
    extractorPromise = pipeline('feature-extraction', 'Xenova/bge-m3', { dtype: 'q8' });
  }
  return extractorPromise;
}

export async function embed(texts: string[]): Promise<Float32Array[]> {
  const extractor = await getExtractor();
  // bge-m3 官方不需要 query:/passage: 指令前缀（这点与 E5 系列不同，换模型时注意）
  const out = await extractor(texts, { pooling: 'cls', normalize: true });
  // out 为 Tensor: dims=[N, 1024]，已 L2 归一化（normalize: true），余弦相似度=直接点积
  const data = out.data as Float32Array;
  const dim = out.dims[1];
  return texts.map((_, i) => data.slice(i * dim, (i + 1) * dim));
}
```

**注意事项：**
- `env.allowRemoteModels` 默认允许在线下载；模型下载完成后可在内网环境设 `env.allowRemoteModels = false` 强制只用本地缓存（`env.localModelPath` 指向本地目录）保证离线可用。
- 包内 `@huggingface/transformers@4.3.2` 依赖含 `sharp`（图像库）与 `onnxruntime-node` 原生二进制：在 Windows/Linux 有官方预编译包；**只装在运行该 Unit 的 Node 上**（见 3.3 原生依赖隔离原则）。若个别平台安装 `sharp` 失败而只跑文本向量，POC 时核实 v4 对 `sharp` 是否为可裁剪可选依赖。
- 换模型（如换成轻量 `bge-small-zh`）后 `embeddingModelId` 改变，向量库按 `embeddingModelId` 隔离存放，旧索引不混搜（ADR-0033），后台触发 Blue-Green 重建。

### 2.2 语音转写（ASR）——首选中文 Paraformer，备选流式中英与 Whisper

**运行方式**：在 PC 上直接通过 npm 包 `sherpa-onnx-node`（Node 原生 Addon 调用 C++ ONNX Runtime）跑，**不需要装 Python 环境、不需要起常驻 Python 进程**。推理放在 Worker 线程执行。

| 档位 | 模型仓库与文件 | 体积 | 许可证（已核实） | 适用与特点 |
|---|---|---|---|---|
| **首选：中文会议/讲座标准档** | 模型 `csukuangfj/sherpa-onnx-paraformer-zh-2023-09-14` 的 `model.int8.onnx` + `tokens.txt`；运行库 `sherpa-onnx-node@2.0.4` | `model.int8.onnx` **243.4 MB** + `tokens.txt` 0.1 MB（极轻） | 模型 HF 标 **Apache-2.0**；`sherpa-onnx` 代码与 npm 包 **Apache-2.0** | 专为中文优化的非流式 Paraformer int8；CPU 转写快、内存占用小（约 400~600MB），适合 PC 长时间会议转写与手机本地小模型转写。官方 npm `optionalDependencies` 已核实含 `sherpa-onnx-win-x64`、`sherpa-onnx-linux-x64`、`sherpa-onnx-linux-arm64` 等预编译二进制 |
| **备选 A：边说边出字 / 中英混说流式档** | `csukuangfj/sherpa-onnx-streaming-paraformer-bilingual-zh-en`：`encoder.int8.onnx` + `decoder.int8.onnx` + `tokens.txt` | encoder 165.5MB + decoder 71.7MB ≈ **237 MB** | HF 标 **Apache-2.0** | 流式 `OnlineRecognizer`，适合语音输入、边讲边转字幕，中英混合识别更稳 |
| **备选 B：多语种/复杂口音档（Whisper）** | `whisper.cpp`（代码 MIT）外部二进制子进程 + 模型 `ggerganov/whisper.cpp` 的 `ggml-large-v3-turbo-q5_0.bin`（或 `ggml-small.bin`） | turbo q5_0 **0.574 GB**（small 为 0.49GB） | `whisper.cpp` MIT；`whisper` HF 模型卡已核实 `license` 为 Apache/MIT 宽松许可（`ggml` 转换仓库标 MIT） | 多语种、口音混杂时鲁棒性更好；以外部子进程调 `whisper-cli`/`whisper-server` 封装在 `AsrBackend` 后，首版可不默认安装 |

**`sherpa-onnx-node` 非流式真实接口写法**（类与方法名已从 2.0.4 包源码核实：`new OfflineRecognizer(config)`、`recognizer.createStream()`、`stream.acceptWaveform({samples, sampleRate})`、`recognizer.decode(stream)`、`recognizer.getResult(stream)`、配置顶层键为 `featConfig` 与 `modelConfig`）：

```ts
import * as sherpa from 'sherpa-onnx-node';

// 建议在 Worker 线程中执行，避免阻塞主线程
export function createParaformerRecognizer(modelDir: string, numThreads = 2) {
  const config = {
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      paraformer: { model: `${modelDir}/model.int8.onnx` },
      tokens: `${modelDir}/tokens.txt`,
      numThreads,
      debug: false,
      provider: 'cpu',
    },
  };
  return new (sherpa as any).OfflineRecognizer(config);
}

export function transcribeSamples(recognizer: any, samples: Float32Array, sampleRate: number): string {
  const stream = recognizer.createStream();
  stream.acceptWaveform({ samples, sampleRate });
  recognizer.decode(stream);
  const result = recognizer.getResult(stream); // 返回 { text: string, ... }
  return (result?.text ?? '').trim();
}
```

**录音与切分配合的工程细节（减少依赖与丢字）：**
- 录音采集 Unit **直接录 16kHz 单声道 16-bit PCM 并分块写 WAV 段**（例如每 5 分钟或按能量静音点切段，段间重叠 0.5 秒），ASR 用 `sherpa_onnx.readWave(wavPath)` 直接解码读取——**首版不必为解码 m4a/mp3 安装 ffmpeg**（原始归档音频可后台再压）。
- 长音频不一次整段塞给非流式模型（显存/内存与注意力长度限制）：在 **Worker 内用能量静音检测做 15~30 秒分段（重叠 0.8 秒去重拼接）**，或者接 sherpa-onnx 自带的 Silero VAD（后续增强项）；跨段接缝重复句用尾部/头部最长公共子串去重。
- **专业热词（如“冷原子”“玻色爱因斯坦凝聚”）**：首选的 2023-09-14 Paraformer 非热词模型原生不接收热词列表，**首版不做虚假的“原生热词参数”**，而是实现确定性的**术语后处理纠错表**（用户/学科词表 → 同音/近音错词规则映射，在文本输出后统一替换并保留原文版本）；若后续实测热词需求强烈，再增配 SeACo-Paraformer ONNX 模型包（`funasr/SeACo-Paraformer-large` 已核实 Apache-2.0，但需确认 ONNX 转换与解码器支持后单独立项）。

### 2.3 移动端跑垂类模型的具体落地（符合 ADR-0041“不写死”）

- **统一能力名**：不管是 PC 上 Node Addon 跑 Paraformer，还是 Android 原生壳里 JNI 跑 Paraformer，对外注册的能力名都叫 **`ai.pig.asr.transcribe`**（同理向量嵌入为 `ai.pig.embedding.embed`）。调用方（Agent、Workflow）和 Calc Core **完全不关心底层是 C++ Node Addon 还是 Android Kotlin 桥**。
- **Android 原生壳内嵌 ASR（手机上跑 ASR 的正路）**：sherpa-onnx 官方本身就发布 Android 支持库（AAR/NDK 构建）。在原生 Android 壳中通过 JNI/Kotlin 接口加载同一个 `model.int8.onnx`（243MB）执行转写，把结果经 L1 IPC 返回 PIG Runtime。
  - 为什么不把 `sherpa-onnx-linux-arm64` 的 `.node` 直接丢进 Termux？因为 Termux 是 Android **bionic libc**，而 Linux arm64 预编译包按 **glibc** 链接，动态链接器与 libc 不兼容无法直接加载。所以手机端走原生壳桥最干净可靠；Termux 纯环境内若用户自己编译了 bionic 版 ASR Unit 也可手动安装并注册同名能力（Calc 照常调度）。
- **Calc 怎么决定手机跑还是电脑跑**：假设手机本地已装 ASR 能力，且局域网 PC 也有 ASR 能力——Calc 结合 Energy Core 约束与策略决定：
  - 在线且 PC 空闲/插电：长会议音频传局域网 PC 转（省手机电、PC 更快）；
  - 断外网但局域网通 PC：照样发 PC（局域网内数据流转，隐私也在自有设备内）；
  - 完全单机离线或 PC 正忙：手机本机 ASR 直接转（`Offline-required` 垂类任务本地闭环！）；
  - 用户在设置里指定“语音转写优先本机/优先电脑”时用户偏好优先（但不能破电量/过热红线）。

### 2.4 OCR 与通用 LLM 边界

- **OCR（待定）**：只定义接口 `OcrUnit`：`input: { imageRef: ObjectRef, language?: string }` → `output: { fullText: string, lines: Array<{ text: string; bbox: [number,number,number,number]; confidence: number }> }`。首版**不安装任何 OCR 包或模型**。候选 RapidOCR（已核实 LICENSE 为 Apache-2.0，`rapidocr-onnxruntime` PyPI 1.4.4）留作后续选型参考。
- **通用 LLM（Provider Core 的外部服务）**：Provider Core 只通过 HTTP 调模型端点：
  - OpenAI 兼容 API（`/v1/chat/completions`，支持流式 SSE 与 `response_format`）与 Anthropic Messages API（若用户配对应 Key）；
  - 用户自己在某台电脑/服务器上已部署的 OpenAI 兼容端点（如用户自己运行的 Ollama/vLLM）：只需在 Provider Core 添加一个 `baseUrl` + Vault `credentialRef` 作为普通 Provider 配置——**PIG 不负责安装这些软件、不下载 GGUF、不管 LLM 推理进程启停**。
  - 网页会话模型（如 ChatGPT 网页版）走 Browser Connector（按任务三 ADR-0013）。

---

## 3. 框架与依赖精确版本锁定表

所有版本与许可证均已在本轮通过 npm registry 查询核实（2026-12-23）。

### 3.1 语言、构建与基础库

| 用途 | 包 / 工具 | 锁定版本 | 许可证 | 选型理由与注意点 |
|---|---|---|---|---|
| JS 运行时 | Node.js | **`>=24.0.0`**（本机实测 `v24.22.1`） | MIT | 内置 `node:sqlite`、原生 `fetch`、Ed25519 `crypto`、HTTP/2、`worker_threads`。Termux 官方仓库 Node 已是 `26.15.1`（构建参数核实 `--shared-sqlite` + `--enable-fts5`） |
| TypeScript | `typescript` | **`5.9.3`**（精确锁，不用 `^`） | Apache-2.0 | 当前 npm latest 已是 `7.1.2`，但 `tsdown` 等声明兼容 `^5 \|\| ^6 \|\| ^7`；首版锁 5.9.3 避开 TS 7 工具链新变动，稳定后再升 |
| 包管理 | `pnpm` | **`12.30.1`** | MIT | `pnpm workspaces` 管 monorepo；用 `pnpm --filter` 做增量构建/测试，**不引 Turborepo/Nx**（少一层黑盒缓存工具） |
| 编译打包 | `tsdown` / `esbuild` | `tsdown@0.23.11` / `esbuild@0.28.2` | MIT | 包开发期用 `tsdown` 产 ESM + `.d.ts`；发布绿色运行包时用 `esbuild` 打 bundle（配置 `external` 排除原生与 wasm 文件，防止路径被打包器弄坏） |
| 测试 | `vitest` | `5.1.2` | MIT | Node 环境直接跑 TS 测试与故障注入测试；不用 `MemorySaver` 内存库冒充持久测试 |
| Schema 校验 | `zod` | **`4.6.7`** | MIT | 用 Zod v4 内置 **`z.toJSONSchema(schema)`**（已从官方文档核实函数名）导出 JSON Schema 2020-12；全项目只准用 `zod`（`import { z } from 'zod'`），禁止混用 TypeBox |
| SQLite | **`node:sqlite`**（内置模块） | 随 Node `>=24` | MIT（Node 内置） | **零 npm 原生编译**（不装 `better-sqlite3`，省掉 Termux 上 `node-gyp`/python/clang 编译链）。`DatabaseSync` 本机实测支持 FTS5、`?` 与 `:name` 参数、`isTransaction` |
| 权限策略内核 | `@cedar-policy/cedar-wasm` | `4.16.0` | Apache-2.0 | 子路径导入 `@cedar-policy/cedar-wasm/nodejs`（package.json `exports` 已核实有 `./nodejs`），函数为 **`isAuthorized`**（非 `evaluate`） |
| FFI（仅 Windows DPAPI 用） | `koffi` | `3.5.1` | MIT | 纯 FFI 动态加载 `crypt32.dll` 调 `CryptProtectData`/`CryptUnprotectData`，带预编译二进制，免自己写 C++ N-API |
| Linux 密钥环 | `dbus-next` | `0.10.2` | MIT | 纯 JS 实现 D-Bus，调 `org.freedesktop.secrets`（Secret Service），免 libsecret 原生编译 |
| 口令派生密钥 | `hash-wasm` | `4.13.0` | MIT | WASM 版 Argon2id（供无系统密钥环的 Termux 环境加密 Vault DEK），纯 WASM 无原生编译 |
| 日志 | `pino` | `10.4.0` | MIT | 高速结构化 JSON 日志（写文件滚动由 Runtime 自写简单按大小切分，不引重型 transport worker 线程） |
| HTTP/2 与 SSE 服务 | Node 内置 `node:http2` + 自研薄路由 | 内置 | MIT | **不引入 Express / Fastify**。自研约 150 行路由表统一做：路径分发、JSON body 大小上限、调 `CapabilityGateway`、错误码转 HTTP 状态、SSE 写入与 15s `: ping` 心跳。这样所有请求天然收口进 PIG 权限链 |
| 浏览器自动化 | `playwright-core` | `1.66.1` | Apache-2.0 | 用 `playwright-core`（不自动下载浏览器），连系统已装 Edge/Chrome 或独立 `userDataDir`；支持官方文档核实的 `extension://` 连接方式 |

### 3.2 外部协议与垂类模型依赖（全部做成可选/独立包依赖）

| 用途 | 包 | 版本 | 许可证 | 放在哪个包 |
|---|---|---|---|---|
| MCP 客户端/服务端适配 | `@modelcontextprotocol/sdk` | `1.32.3` | MIT | `packages/adapter-mcp`（不进核心 Runtime） |
| A2A 外部 Agent 适配 | `@a2a-js/sdk` | `1.3.0` | Apache-2.0 | `packages/adapter-a2a`（按需安装） |
| AG-UI 前端事件适配 | `@ag-ui/core` | `1.0.7` | MIT | `packages/adapter-ag-ui`（按需安装） |
| RAG 向量模型推理 | `@huggingface/transformers` | `4.3.2` | Apache-2.0 | `units/embedding-bge`（垂类 Unit 私有依赖） |
| ASR 语音转写推理 | `sherpa-onnx-node` | `2.0.4` | Apache-2.0 | `units/asr-paraformer`（垂类 Unit 私有依赖） |
| 轻量中文向量备选 | `fastembed` | `3.0.0` | MIT | 备选 Unit 私有依赖（不默认装） |
| OCR | **待定** | — | — | 首版只建 `units/ocr-contract` 类型接口，不装包 |

### 3.3 原生依赖隔离铁律（对跨平台部署极其重要）

**核心 Runtime（`apps/cli` + `packages/*` 核心包）的 `package.json` 依赖里不允许出现任何含 `.node` 原生二进制的 npm 包。**
- 所有原生依赖（`onnxruntime-node` / `sharp` / `sherpa-onnx-*` / `koffi` 等）只能出现在**具体垂类 Unit 或平台专用包**的 `package.json` 里。
- Runtime 启动核心不 import 这些包；只有当用户在某台 Node 上安装并启用对应 Unit 时，Package Manager 才把该 Unit 安装到数据目录 `data/units/<unitId>/<version>/`（自带独立的 `node_modules`），由 Runtime 在 Worker 线程或子进程中按需加载。
- 好处：核心 PIG 在 Windows、Linux、Termux、乃至后续鸿蒙环境都能“纯 JS 直接跑起来”（数据库用内置 `node:sqlite`、加密签名用内置 `crypto`），只有用户明确要装 ASR/向量计算时才在目标机器装对应的预编译二进制包。

---

## 4. Monorepo 目录与包边界（怎么组织代码）

### 4.1 目录结构

仓库根目录定为 `D:\Work\PIG`（当前已有 `docs/` 不动，代码放以下结构）：

```
PIG/
├── package.json                  # private: true, type: module, scripts 统一入口
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── tsdown.config.ts
├── vitest.config.ts
├── docs/                         # 已有全部设计文档
├── apps/
│   └── cli/                      # @pig/cli：可执行入口 pig（bin），负责启动/引导命令
├── packages/
│   ├── contract/                 # @pig/contract：Zod Schema、类型、PigError、ObjectRef、常量（零业务依赖，只依赖 zod）
│   ├── storage/                  # @pig/storage：node:sqlite 封装、迁移 runner、事务助手（只依赖 node:sqlite 与 contract）
│   ├── policy/                   # @pig/policy：Cedar 求值封装、Grant、令牌链、ExecutionPermit、审计哈希链
│   ├── vault/                    # @pig/vault：Credential Vault（Windows koffi DPAPI / Linux dbus / hash-wasm 降级）
│   ├── events/                   # @pig/events：Event System（CloudEvents 信封 + Outbox/Inbox）
│   ├── protocol/                 # @pig/protocol：PigEnvelope RPC、L0/L1/L2 传输（http2+SSE、UDS）、握手与版本协商
│   ├── runtime/                  # @pig/runtime：Node Runtime 装配器、Unit Loader、CapabilityGateway、ModelStore、Package Manager
│   ├── data-core/                # @pig/data-core：Object/blob、Manifest、Placement、合并、Search Index
│   ├── memory-core/              # @pig/memory-core：记忆条目/图谱、provisional 规则、检索（BM25+向量 RRF）、MemoryDiff
│   ├── context/                  # @pig/context：Context Manager（Broker、Source Adapters、DataFlow Gate、Assembler）
│   ├── provider-core/            # @pig/provider-core：外部模型 Provider 适配（OpenAI 兼容等）、路由、额度统计
│   ├── calc-core/                # @pig/calc-core：计算能力匹配、选址评分、任务派发
│   ├── energy-core/              # @pig/energy-core：PowerSnapshot、账本、能源自治策略
│   ├── workflow-core/            # @pig/workflow-core：DAG 执行器与持久步骤状态
│   ├── routine-core/             # @pig/routine-core：日程模型（Life 主动策略子模块预留）
│   ├── agent-core/               # @pig/agent-core：Agent 任务循环、工具调用与检查点
│   └── display-core/             # @pig/display-core：通知、UI 事件契约（AG-UI 映射接口预留）
├── adapters/
│   ├── mcp/                      # @pig/adapter-mcp
│   ├── ag-ui/                    # @pig/adapter-ag-ui
│   └── a2a/                      # @pig/adapter-a2a（后期）
└── units/
    ├── asr-paraformer/           # @pig/unit-asr-paraformer（私有依赖 sherpa-onnx-node）
    ├── embedding-bge/            # @pig/unit-embedding-bge（私有依赖 @huggingface/transformers）
    ├── code-exec/                # @pig/unit-code-exec（Python/Node 子进程沙箱）
    └── power-pc/                 # @pig/unit-power-pc（Windows GetSystemPowerStatus via koffi / Linux UPower D-Bus）
```

### 4.2 边界强制规则（写进配置，不靠自觉）

1. 包名一律 `@pig/*`，全部 `"type": "module"`。TypeScript 配置继承 `tsconfig.base.json`：
   - `target: "ES2023"`, `module: "NodeNext"`, `moduleResolution: "NodeNext"`, `strict: true`, `verbatimModuleSyntax: true`（强制类型导入写 `import type`），`declaration: true`。
   - **导入本地文件必须带 `.js` 扩展名**（NodeNext ESM 硬性要求，例如 `import { foo } from './bar.js'`，不写 `.js` 运行时会报错——这是 TS ESM 新手最常踩的坑，写进开发规范第一条）。
2. **跨包只允许 import 包名根入口**（如 `@pig/contract`），**禁止深路径 import** 别的包内部文件（如禁止 `@pig/memory-core/src/db.js`）。在根 `eslint.config.js` 用 `no-restricted-imports` 规则拦截 `@pig/*/src/*` 和相对跨包 `../../packages/*` 导入。
3. **依赖方向单向无环**：
   - `contract` 不依赖任何内部包；
   - `storage` / `policy` / `vault` / `events` / `protocol` 只依赖 `contract`（和各自的底层库）；
   - `runtime` 负责把各服务实例化并通过构造函数显式注入给各 Core；
   - 各 Core 包之间**不互相 import 对方的实现类**：跨 Core 协作通过 `@pig/contract` 里定义的接口类型 + `CapabilityGateway.invoke` 完成（保证 L0 本地调用与 L2 远程调用代码路径完全一致！）。

---

## 5. 核心代码“怎么写”（关键模块技术细节与代码骨架）

### 5.1 生命周期装配：显式构造函数注入，不用装饰器容器

不引入 Inversify/tsyringe（依赖装饰器元数据与 reflect-metadata，打包和排错麻烦）。用纯 TypeScript 构造函数显式传依赖，Runtime 按拓扑顺序装配：

```ts
// packages/runtime/src/lifecycle.ts
export interface ServiceModule {
  readonly id: string;
  readonly dependsOn: readonly string[]; // 模块 id 列表，启动拓扑排序依据
  init?(ctx: ModuleContext): Promise<void> | void;
  start?(): Promise<void> | void;
  stop(timeoutMs?: number): Promise<void> | void;
}
```

启动顺序：`init` 按拓扑正序 → `start` 按拓扑正序；停机 `stop` 按**逆序**（先停调用方再停被调用方），每个 `stop` 设 5 秒超时后强制关闭底层句柄/Worker。

### 5.2 错误处理与结果序列化

- 内部代码直接 `throw new PigException(code, message, { retryable, detailsRef, cause })`（继承 `Error`，携带 `code` 等字段），不用到处包 `{ ok: false }` 的 Result 嵌套（TS 里 try/catch 更直观且与第三方 SDK 一致）。
- 在 `CapabilityGateway` 与 RPC 边界统一 `catch (e)`：若 `e instanceof PigException` 转为对应 `PigError`；若是 Zod `ZodError` 转 `PIG_INVALID_ARGUMENT`（填 `fieldViolations`）；未知异常转 `PIG_INTERNAL`（message 只给安全摘要，堆栈写本地日志）。

### 5.3 `node:sqlite` 事务封装（含防异步锁死铁律）

实测 `node:sqlite` 的 `DatabaseSync` 没有 `better-sqlite3` 那种 `.transaction(fn)` 辅助函数，自己写 20 行标准封装：

```ts
import { DatabaseSync } from 'node:sqlite';

export class SqliteDb {
  readonly raw: DatabaseSync;
  private txDepth = 0;
  constructor(path: string) {
    this.raw = new DatabaseSync(path);
    this.raw.exec('PRAGMA journal_mode = WAL;');      // 读写并发更好（单进程写者）
    this.raw.exec('PRAGMA foreign_keys = ON;');
    this.raw.exec('PRAGMA busy_timeout = 5000;');     // 锁等待最多 5s，不立刻报错
  }
  // 铁律：fn 必须完全同步，里面绝不写 await！网络/LLM/ONNX 推理一律在事务外做完再进事务写结果。
  tx<T>(fn: () => T): T {
    const depth = this.txDepth++;
    const sp = `sp_${depth}`;
    this.raw.exec(depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${sp}`);
    try {
      const out = fn(); // 同步执行
      this.raw.exec(depth === 0 ? 'COMMIT' : `RELEASE SAVEPOINT ${sp}`);
      this.txDepth--;
      return out;
    } catch (e) {
      this.raw.exec(depth === 0 ? 'ROLLBACK' : `ROLLBACK TO SAVEPOINT ${sp}`);
      this.txDepth--;
      throw e;
    }
  }
}
```

Schema 迁移表 `schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT)`，启动时按编号顺序在事务内执行 `migrations/001_init.sql` 等 SQL 文件。各库物理文件分开（`data/runtime.db` 存任务/事件/权限票/审计，`data/memory.db` 存记忆与 FTS，`data/manifest.db` 存 Data Core 元数据）——注意跨文件不在同一事务里，需要一致性的地方用操作日志（如 `memory_ops`）补偿。

**核心建表 SQL 示例（可直接放进迁移文件）：**

```sql
-- memory.db
CREATE TABLE memory_items (
  memory_id TEXT PRIMARY KEY,
  namespace TEXT NOT NULL,
  kind TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  body TEXT NOT NULL,
  summary TEXT,
  maturity TEXT NOT NULL,          -- confirmed / provisional / contested
  status TEXT NOT NULL,            -- active / superseded / tombstoned
  source_kind TEXT NOT NULL,       -- user_stated / tool_derived / observed / inferred
  confidence REAL NOT NULL,
  valid_from TEXT NOT NULL,
  valid_to TEXT,
  recorded_at TEXT NOT NULL,
  last_reinforced_at TEXT NOT NULL,
  supersedes_json TEXT NOT NULL DEFAULT '[]',
  conflict_group_id TEXT,
  sensitivity TEXT NOT NULL DEFAULT 'normal',
  scope_namespace TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1,
  hlc TEXT NOT NULL
);
CREATE INDEX idx_memory_subject ON memory_items(subject_type, subject_id, status);
CREATE INDEX idx_memory_ns_valid ON memory_items(scope_namespace, status, valid_to);

CREATE TABLE memory_edges (
  memory_id TEXT PRIMARY KEY REFERENCES memory_items(memory_id),
  subject_entity_id TEXT NOT NULL,
  predicate TEXT NOT NULL,
  object_entity_id TEXT,
  object_literal TEXT,
  polarity TEXT NOT NULL DEFAULT 'positive',
  qualifiers_json TEXT
);
CREATE INDEX idx_edges_subj ON memory_edges(subject_entity_id, predicate);
CREATE INDEX idx_edges_obj ON memory_edges(object_entity_id, predicate);

CREATE VIRTUAL TABLE memory_fts USING fts5(
  memory_id UNINDEXED, tokenized, tokenize = 'unicode61'
);
CREATE TABLE memory_vectors (
  memory_id TEXT PRIMARY KEY REFERENCES memory_items(memory_id),
  model_id TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vec BLOB NOT NULL               -- Float32Array 的 4*dim 字节
);

-- runtime.db（任务、Outbox/Inbox、执行票核销、审计链）
CREATE TABLE tasks (
  task_id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  goal TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  fencing_token INTEGER NOT NULL,
  priority INTEGER NOT NULL DEFAULT 50,
  lease_expires_at TEXT,
  checkpoint_ref TEXT,
  input_refs_json TEXT NOT NULL DEFAULT '[]',
  budgets_json TEXT NOT NULL DEFAULT '{}',
  permissions_ticket TEXT,
  deadline TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE task_ops (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  op_id TEXT NOT NULL UNIQUE,      -- 幂等去重键
  task_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  hlc TEXT NOT NULL
);
CREATE TABLE outbox_events (
  event_id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  source TEXT NOT NULL,
  seq INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  next_attempt_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  delivered INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE inbox_events (
  consumer_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  received_at TEXT NOT NULL,
  PRIMARY KEY (consumer_id, event_id)
);
CREATE TABLE exec_permits (
  permit_id TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL,
  action TEXT NOT NULL,
  params_hash TEXT NOT NULL,
  max_uses INTEGER NOT NULL,
  used_count INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  signature TEXT NOT NULL
);
CREATE TABLE audit_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  actor_json TEXT NOT NULL,
  action TEXT NOT NULL,
  params_hash TEXT,
  permit_id TEXT,
  decision TEXT NOT NULL,
  detail_json TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  row_hash TEXT NOT NULL
);
```

### 5.4 中文全文检索：纯 TS bigram 分词 + FTS5 + 向量 RRF（实战避坑核心）

**必须避开的坑**：SQLite FTS5 自带的 `unicode61` 分词器**不会把中文按词切开**（会把一整句没有空格的中文当成一个超长 token），直接把中文原文塞进 FTS5 会导致搜“物理”搜不到“大学物理”！而 `node:sqlite` 不能纯 JS 注册自定义 C tokenizer。因此用**纯 TS 在写入/查询前预分词**，零原生依赖：

```ts
// packages/storage/src/tokenize.ts
// 中文二字滑窗（bigram）+ 英文/数字整词小写；纯 TS 全平台可跑（含未来鸿蒙/WASM）
export function tokenizeForFts(text: string): string {
  const tokens: string[] = [];
  // 先拆出连续的拉丁字母/数字词
  const parts = text.normalize('NFKC').split(/([A-Za-z0-9_+#.-]+)/);
  for (const part of parts) {
    if (!part) continue;
    if (/^[A-Za-z0-9_+#.-]+$/.test(part)) {
      tokens.push(part.toLowerCase());
      continue;
    }
    const han = part.replace(/[^㐀-鿿]/g, '');
    if (han.length === 1) tokens.push(han);
    for (let i = 0; i + 1 < han.length; i++) tokens.push(han.slice(i, i + 2));
  }
  return tokens.join(' ');
}

export function buildFtsQuery(query: string): string {
  const toks = tokenizeForFts(query).split(' ').filter(Boolean).slice(0, 32);
  // 每个 token 加双引号防 FTS5 语法特殊字符（如 -, :）注入查询语法
  return toks.map(t => `"${t.replace(/"/g, '')}"`).join(' OR ');
}
```

- 写入记忆/文档时同事务执行：插入/更新 `memory_fts(memory_id, tokenized)`（`tokenized` 列用 `tokenizeForFts(body)` 的结果，查询时用 `WHERE memory_fts MATCH ?` 传 `buildFtsQuery(q)`）。
- BM25 分数：`bm25(memory_fts)` 返回**负数，越负越相关**，代码里取 `rawScore = -bm25(memory_fts)`（正值越大越好）。
- 混合检索融合用 **RRF（倒数排名融合）** 而不是强行把 BM25 分与余弦分归一硬加（两种分数量纲不同，RRF 对尺度不敏感、稳定好调）：

```ts
// 融合伪代码（memory-core 内实现）：
// rrfScore(doc) = sum_w [ w_channel / (60 + rankInChannel(doc)) ]
// 1. 分别拿 BM25 候选 Top 50 与向量候选 Top 50（向量候选先用 subject/namespace/ACL 粗过滤后算余弦）
// 2. 两路排名做 RRF 合并（权重默认 bm25: 1.0, vector: 1.0 可配）
// 3. 对合并候选应用 ADR-0005 规则（全部在代码里做，不靠 SQL 复杂公式）：
//    - status !== 'active' 或过期/未到 validFrom -> 丢弃
//    - Policy Engine 实时 ACL 过滤 -> 拒绝丢弃
//    - maturity === 'provisional' -> finalScore *= 0.75
//    - contested 冲突条目 -> 剔除或单独标冲突提示
//    - 偏好类半衰期衰减：ageDays = (now - lastReinforcedAt)/86400e3
//      decay = Math.pow(0.5, ageDays / halfLifeDays)  （provisional preference 默认 21 天）
//    - effectiveWeight = decay * maturityDiscount；低于 0.2 休眠不默认召回
// 4. 按 finalScore 排序取 Top-K 返回
```

向量余弦相似度（bge-m3 已 `normalize:true`，但函数内兜底归一化防换模型）：

```ts
export function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i]*b[i]; na += a[i]*a[i]; nb += b[i]*b[i]; }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}
```
向量在内存缓存 `Map<memoryId, Float32Array>`（按 `memory_id + rev` 校验失效）：1 万条 1024 维向量约 40MB 内存，纯 JS 点积全扫约 20~40ms；**先用 FTS/namespace/时间窗 SQL 过滤出几百到几千候选再算余弦，单次 <5ms**。初期不需要任何向量数据库服务或 C 向量扩展。

### 5.5 Policy Engine 与 Cedar 的真实调用写法（已按 `.d.ts` 核对）

Cedar 4.16.0 WASM 的真实接口是 `isAuthorized(call)`（不是 `evaluate`），返回 `{ type: 'success', response: { decision: 'allow' | 'deny' } }`；`AuthorizationCall` 字段名为 `policies`（其内 `staticPolicies` 接受 Cedar 文本字符串）、`principal / action / resource / context / entities`：

```ts
import { isAuthorized } from '@cedar-policy/cedar-wasm/nodejs';

const policiesText = `
forbid (
  principal, action, resource
) when { context.riskScore >= 800 || context.paramsContainUntrusted == true };

permit (
  principal == PigAgent::"study-assistant",
  action == Action::"memory.query",
  resource
);
`;

const result = isAuthorized({
  principal: { type: 'PigAgent', id: 'study-assistant' },
  action: { type: 'Action', id: 'memory.query' },
  resource: { type: 'PigResource', id: 'item-123' },
  context: {
    riskScore: 100,                     // 整数 Long，禁传浮点给 context 整数位
    paramsContainUntrusted: false,
    targetDeployment: 'cloud',
  },
  policies: { staticPolicies: policiesText },
  entities: [
    { uid: { type: 'PigResource', id: 'item-123' }, attrs: {}, parents: [] },
  ],
});

if (result.type === 'failure') {
  // 策略语法错或 context 类型不匹配：fail-closed 当 deny 处理并记录 errors
  throw new PigException('PIG_FORBIDDEN', 'Policy evaluation failed');
}
const allowed = result.response.decision === 'allow';
```

**`ExecutionPermit` 签发与核销写法要点：**
- 参数哈希：`sha256(canonicalJsonStringify(normalizeParams(params)))`；`canonicalJsonStringify` 用约 25 行递归函数实现：对象 key 排序、不带空格、字符串转义走 `JSON.stringify(str)`、数字须有限（拒绝 `NaN/Infinity`）、数组保序（这就是 RFC 8785 JCS 的核心子集）。
- 执行票存储表 `exec_permits` 存 `params_hash`；真正执行器在执行前开一个 `tx` 同步事务：
  ```ts
  db.tx(() => {
    const row = db.raw.prepare('SELECT * FROM exec_permits WHERE permit_id=?').get(permitId);
    // 校验签名（crypto.verify ed25519）、expires_at > now、params_hash === actualHash
    const changed = db.raw.prepare(
      'UPDATE exec_permits SET used_count = used_count + 1 WHERE permit_id=? AND used_count < max_uses AND expires_at > ?'
    ).run(permitId, Date.now());
    if (changed.changes !== 1) throw new PigException('PIG_FORBIDDEN', 'Permit exhausted or expired');
  });
  ```
  只有上述事务提交成功后才发起真实外部调用（且外部调用绝不再放进该 SQLite 事务内！）。Once 票（`max_uses=1`）并发重放时 SQL 的 `WHERE used_count < max_uses` 原子保证只有一个 `changes=1`。

### 5.6 垂类 Compute Unit 代码结构与 Calc 调用的衔接

所有垂类计算 Unit 实现同一接口（在 `@pig/contract` 定义）：

```ts
export interface ComputeUnitSpec<TIn, TOut> {
  readonly unitId: string;               // 如 '@pig/unit-asr-paraformer'
  readonly capabilityId: string;         // 如 'ai.pig.asr.transcribe'（跨平台统一！）
  readonly modelKey?: string;            // 需要预下载的模型 key，如 'asr-paraformer-zh-int8'
  computeProfile: { cpuThreadsDefault: number; estimatedRamMb: number; loadWattsHint?: number };
  validateInput(input: unknown): TIn;    // Zod parse
  run(input: TIn, ctx: { signal: AbortSignal; modelDir?: string }): Promise<TOut>;
}
```

**加载与隔离方式（首版落地选择）**：
- PC 端的 `units/asr-paraformer` 和 `units/embedding-bge` 内部都用 **Node `worker_threads` Worker** 加载原生库跑推理——主线程只收发 `postMessage`（传 `Float32Array` 时直接 **transfer 底层 ArrayBuffer** 零拷贝转移：`worker.postMessage(msg, [samples.buffer])`），推理慢也不卡 Runtime 的网络与任务循环。设 Worker 超时（如 120 秒无响应直接 `worker.terminate()` 重启新 Worker，原生崩溃也不拖死主进程——**ONNX C++ 原生库段错误若跑在主进程会把整个 PIG Runtime 搞崩，放 Worker 线程若原生崩溃进程也会崩？注意：`worker_threads` 与主线程同属一个 OS 进程！原生 C++ addon 段错误（SIGSEGV）会杀死整个进程！**）。
  - **重要修正与诚实工程结论**：`worker_threads` 能隔离 JS CPU 阻塞，但**不能隔离原生 C++ 崩溃（segfault 会杀死整个进程）**。因此对加载原生 C++ Addon 的 `asr-paraformer` 与 `embedding-bge`，**默认跑在独立子进程（`child_process.fork` 起专用 Unit Host 进程）** 而不是线程 Worker！子进程崩了 Runtime 只收到 `exit` 事件，自动重启子进程并重试当前批任务（幂等），主 Runtime 毫发无损。这才是生产级正确做法，写进方案避免开工埋雷：
    - 纯 JS/TS 逻辑 Unit → 可直接进程内跑（经 Gateway）或 Worker 线程跑 CPU 计算；
    - 含原生 C++ 推理库（ONNX Runtime）的垂类 Unit → **独立子进程 Unit Host**（stdio 传 JSON 控制消息 + 临时文件路径或长度前缀二进制帧传音频/向量数据），模型常驻子进程内存、空闲 10 分钟退出子进程释放内存。

### 5.7 插件沙箱分期（不做超前过度工程）

- **Phase 1~4（先跑通系统）**：
  - 官方内置能力：TS 模块直接加载（经 CapabilityGateway）或上述子进程 Unit Host。
  - 外部插件：仅支持 `Tier-P` 子进程插件（Node/Python 子进程，stdio JSON-RPC，数组参数 `spawn(cmd, args, { shell: false })`，`cwd` 限定在插件目录，env 白名单）。先不开放给不可信公众随便装，因此足够用。
- **Phase 5（开放社区/AI 生成不可信代码前必须完成）**：
  - 实现 `Tier-W` WASM 沙箱：Node 原生 `WebAssembly.instantiate` + 只注入声明过的 Host Function imports + 外层 `worker_threads` 看门狗 `terminate()` 强杀超时实例（WASM 沙箱内存访问受线性内存边界硬件保护，原生崩溃风险远低于直接跑 C++ Addon；注意若 WASM 由 C 编译含 SIMD 或跨边界纯 wasm 执行相对安全）。
  - 对动态 JS 脚本插件可用 `quickjs-emscripten@0.32.0`（MIT）在沙箱里解释执行 JS（解释器本身就是纯 WASM，无 syscall 能力）。

### 5.8 构建、打包、模型下载与运行配置

- **包管理根命令（写进根 `package.json` scripts）**：
  - `pnpm build` → `pnpm -r build`（各包跑 `tsdown` 或 `tsc`；核心包 `tsc -p tsconfig.json` 直出 ESM 最简单可靠，首版核心包甚至可以直接用 `tsc` 编译，只有 CLI 发布包用 `esbuild` 打包成单文件 CJS/ESM 方便分发）。
  - `pnpm typecheck` → `tsc --noEmit`（所有包引用用 TS Project References 或路径映射）。
  - `pnpm test` → `vitest run`。
- **绿色运行包**：用 `esbuild` 把 `apps/cli/src/index.ts` bundle 成 `dist/cli.mjs`，并在 `build` 选项 `external: ['node:sqlite', 'sherpa-onnx-node', 'onnxruntime-node', 'sharp', 'koffi', '@cedar-policy/cedar-wasm/nodejs']`（注意 `node:` 内置模块 esbuild 自动外部化）。随包附 `node_modules` 中纯 JS 运行依赖或让用户在部署目录 `npm install --omit=dev`（推荐首版直接 `pnpm deploy --prod` 生成可运行目录，最稳不折腾打包内联）。
- **CLI 命令首版范围（`apps/cli`）**：
  - `pig init [--dir <path>]`：创建数据目录（`data/`、`units/`、`models/`），生成 Node Ed25519 密钥对（私钥交 Vault），初始化 SQLite 表迁移。
  - `pig start`：启动本地 Node Runtime（HTTP/2 服务绑 `127.0.0.1` 默认端口，跨 Node 监听地址须显式配置并检查 TLS 证书）。
  - `pig model pull <modelKey> [--file <localPath>]`：**显式**拉取垂类模型文件（或从本地路径导入），下载后校验 SHA-256 清单（SHA-256 值在首次核实后写入仓库 `packages/runtime/model-catalog.json` 锁死，不用“下载时的哈希自证清白”）。
    - 国内镜像支持：`model-catalog.json` 里每个文件配多个下载 URL 候选（HF 原站 + `https://hf-mirror.com/<repo>/resolve/main/<file>` 镜像前缀替换 + 本地文件导入），用户可用 `PIG_HF_ENDPOINT` 环境变量覆盖。模型下载断点续传（HTTP `Range` 头 + `.part` 临时文件）。
  - `pig provider add`：交互或参数添加外部模型服务（`--type openai-compatible --base-url ... --api-key-env ...`），API Key 直接存 Vault，配置文件里只写生成的 `credentialRef`。

### 5.9 配置与数据目录布局

`pig.config.json`（纯 JSON，附 JSON Schema 校验，用户可改）：含 `nodeId`、`listen`（host/port）、`peers`（已配对 Node 端点列表）、`providers`（模型服务配置，只放 `baseUrl`、模型名、`credentialRef`、`dataFlowClass`）、`deployment`（默认垂类 Unit 安装偏好、能源策略模式、`reservePercent`）、`life`（主动服务开关与静默时段）。**任何密码/Token/Cookie 禁止写入该配置文件**。

---

## 6. 待议 / 待定事项（不阻塞 Phase 0 开工）

1. **OCR 模型与库选型**：按用户决定标 `待定`，首版不实现，等需要摄像头/图片文字识别时再开专项小选型（候选 RapidOCR Apache-2.0）。
2. **语音转写热词原生支持是否升级**：首选 Paraformer int8 用“后处理术语纠错表”覆盖常见专业错词（零额外模型成本）；是否引入 SeACo-Paraformer 原生热词模型，在真实物理录音测试后看纠错表够不够用再定。
3. **向量索引规模阈值切换点**：当前锁定“SQL 元数据粗筛 + 内存/表 Float32Array 余弦”，预计支撑到单用户数万条记忆条目（毫秒级）；若未来单库 Object 分块超过 20~50 万级，再评估在 PC 引入 `sqlite-vec` 扩展（已核实 npm 包名为 `sqlite-vec-windows-x64` / `sqlite-vec-linux-x64` 存在，但安卓无对应预编译，故不作统一底座）或外部向量库。
4. **Cedar WASM 与 TypeScript 7 升级**：首版锁 TS `5.9.3`；Node 24/26 均可跑，Phase 1 跑通后再评估 TS 7 原生编译器对构建速度的收益。
5. **Audio 采集原生长度与格式细节**：Windows 回环内录 `WASAPI Loopback` 通过什么桥接给 Node（可用纯 Node FFI 较复杂——建议首版用极小的 Rust 或 C# 辅助录音二进制输出 PCM WAV 流，或 Python `soundcard` 小脚本作临时采集器，在 Phase 1 场景 6 前单独定一个最小采集器实现，不阻塞核心 Runtime 编码）。这一点留为音频采集 Unit 内部实现选择，不影响整体接口。

---

## 7. 不能确认的技术限制（工程落地视角）

1. **包版本变动与 prebuild 可用性**：上述版本号是 2026-12-23 当日 npm 真实 latest/指定版；未来安装时必须用 `pnpm-lock.yaml` 锁定精确版本与完整性哈希（提交 lockfile 进 Git）。`sherpa-onnx-node` 预编译包只覆盖 `win-x64/arm64`、`linux-x64/arm64` 等列表内平台；Termux（bionic）直接装 `sherpa-onnx-node` 很可能找不到匹配二进制，因此 Android 上走原生壳内嵌 ASR 库或源码编译，不能指望在 Termux 里直接 `npm i sherpa-onnx-node` 必成。
2. **Transformers.js v4 依赖体积与首次下载时间**：`@huggingface/transformers@4.3.2` 拉入 `onnxruntime-node` 与 `sharp`（native 二进制合计百 MB 级），且在拉 `Xenova/bge-m3` 权重时需从 HuggingFace（或配置的镜像）下载约半 GB 模型文件；首次安装时间受网络影响很大，必须做进度显示与失败重试，不能在 UI 同步请求里死等。
3. **ONNX 模型转换格式兼容性**：`Xenova/bge-m3` 的导出配置与 Transformers.js v4（其 onnxruntime-node 锁在 1.30.0）需在 POC 里实际跑一次 `embed` 确认输出维度 `[N, 1024]` 且与 `BAAI/bge-m3` 原版余弦相似度在量化误差范围内（q8 对 q8 自洽即可，换量化档必须重建向量索引）。
4. **中文 bigram 检索精度**：bigram 对短查询召回好，但会有一定误匹配噪声（例如搜“上海”可能召回含“海上”的文本）——靠 BM25 词频与向量 RRF 二次排序压住噪声；对特别长的中文查询限制最多取前 32 个 token 防 FTS5 查询过慢。
5. **SQLite 单写者与多进程访问**：`node:sqlite` 同步 API 在同一进程内天然串行，但若用子进程 Unit 共享同一个 SQLite 文件会造成跨进程写锁竞争——规定**只有 Runtime 主进程直接打开权威 SQLite 文件**，子进程 Unit 通过 stdio RPC 请求主进程读写数据（Worker 子进程不直连权威 DB），从架构上杜绝多进程写冲突。

---

## 8. 实现依赖（开工前置环境与条件）

- 开发机（本机 Windows）已实测装有 Node `v24.22.1`（可直接开发），还需安装 `pnpm`（`corepack enable` 或 `npm i -g pnpm@12.30.1`）与 Git。
- Windows 编译工具**原则上不需要**（核心无原生 npm 编译；koffi/sherpa/transformers 在 win-x64 都有预编译）。Linux 服务器有 Node 24+ 与 sqlite FTS5（`node:sqlite` 内置自带）即可。
- 模型文件下载渠道可通（直连 HuggingFace 或配置镜像 `PIG_HF_ENDPOINT=https://hf-mirror.com`），用户自行决定下载时间。
- 外部模型服务账号/API Key 由用户在使用时录入 Credential Vault（设计开发阶段测试用本地 Mock OpenAI 兼容服务器即可，不阻塞编码，不需要先给真 Key）。

---

## 9. 验收方法（选型与实现方案的检验方式）

1. **POC-1：纯 TS 底座离线可启动**：在干净目录只 `pnpm install` 核心包（不装任何垂类 Unit），执行 `node apps/cli/dist/cli.mjs init` 与 `start`，验证 `node:sqlite` 建表迁移成功、FTS5 bigram 建表成功、Cedar `isAuthorized` 对测试 forbid 规则返回 `deny`、对 permit 规则返回 `allow`。
2. **POC-2：Embedding 向量产出与检索闭环**：在 PC 安装 `units/embedding-bge`（或独立 POC 脚本调用 `@huggingface/transformers` 加载 `Xenova/bge-m3`），输入中英文各 3 句相关/无关文本，输出 `dims = [N, 1024]`，验证语义相近句的余弦相似度显著高于无关句（如 >0.65 vs <0.35，实测记录数值），向量写入 `memory_vectors` 后可被余弦+RRF 正确召回。重复初始化两次确认第二次走本地缓存不重新下载。
3. **POC-3：Paraformer ASR 转写**：安装 `units/asr-paraformer`（拉取 243.4MB `model.int8.onnx` + `tokens.txt` 并校验 SHA-256），喂一段 30 秒标准中文语音测试 WAV（16kHz），输出非空 `text` 且人工核对大意正确、关键名词错字记录到基线；单次转写期间主 Runtime 的 HTTP 心跳接口延迟仍 <50ms（证明子进程隔离生效）。再人为 `kill` ASR 子进程，验证 Runtime 自动拉起子进程且主进程不死。
4. **POC-4：执行票防篡改与原子核销**：跑 Vitest 用例——批准参数 A 的 Once 票在并发 10 个请求下只有 1 个执行成功，篡改为参数 B 的请求 100% 因 `params_hash` 不符被拒。
5. **POC-5：Termux `node:sqlite` 与 FTS5（在 Termux 环境就绪时）**：在 Termux 里 `pkg install nodejs`（已知为 26.15.1 带 `--shared-sqlite --enable-fts5`），直接运行核心包 `init` 与 FTS5 中文检索冒烟脚本，确认内置 SQLite 带 FTS5 且零额外编译。
