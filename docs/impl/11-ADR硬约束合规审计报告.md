# PIG ADR 硬约束合规审计报告

> 审计时间：2026-12-24 02:47–02:48（Asia/Shanghai，UTC+8；结果 JSON 时间戳 `2026-12-23T18:48:11.803Z`）
> 审计执行者：`impl-adr-auditor`（由主代理 `lead` 委派；计划树 `tree-e13284797d3c3d50`）
> 运行环境：Node.js `v24.22.1`（内置 `node:sqlite`），pnpm `12.30.1`（仅用于版本探测，未改动 lockfile）
> 工作区：`D:\Work\PIG`
> 只读承诺：**本次审计未修改任何 `.ts`/`.mjs` 业务源码、`package.json`、`pnpm-lock.yaml` 或其他代理正在编写的文件**。仅新增以下 3 个授权文件：
> - `scripts/audit-adr.mjs`（可重复运行的静态审计脚本）
> - `docs/impl/audit-adr-result.json`（脚本输出的机器可读 JSON 汇总）
> - `docs/impl/11-ADR硬约束合规审计报告.md`（本报告）
>
> 并发提示：审计期间其他子代理仍在并行编写源码与测试（扫描源文件数在三次运行间从 156 → 157 → 158 → 161 变化）。所有规则的核心结论（0 FAIL、2 WARN）在多次重跑中保持稳定；主代理收口修复后可随时重跑 `node scripts/audit-adr.mjs` 获取最新快照。

---

## 0. 给主代理（lead）的收口速览

### 0.1 总体结论

- **FAIL 项：0 个。** 没有任何必须立即阻断合并的 ADR 硬约束违规：代码与 Schema 中 `local_models_only` 为 **0**、原生依赖进核心/Unit `dependencies` 为 **0**、`node:vm` / `new Function` 执行代码为 **0**、手机/Android 禁跑垂类能力硬编码为 **0**、事务 `tx` 内非测试 `await` 为 **0**、子进程 Unit Host 隔离与 OCR 纯契约均合规。
- **总体状态：WARN（6 PASS / 2 WARN / 0 FAIL）** —— 有 2 个值得主代理在收尾阶段修复的具体工程缺陷（均不属于不可接受的架构违规，但属于真实可复现的实现/脚本 bug）：

| # | 严重级别 | 文件与行号 | 问题（已动态复现） | 建议主代理动作 |
|---|---|---|---|---|
| 1 | **中（WARN）** | `packages/runtime/src/setup-core.ts:61-63`（关联 `:48-59`） | 注释写 `// 防御：拒绝明文秘密写入配置`，但代码只是 `JSON.stringify(JSON.parse(rawCfg))` 原样写盘，**没有任何脱敏/strip 逻辑**，且非原子写（直接覆盖 `pig.config.json`）。若磁盘已有手改配置含明文 `apiKey`，`runInit` 会原样保留重写（实测明文存活 = `true`）。 | 在 `setup-core.ts` 内实现或复用公共 `stripPlaintextSecrets`（建议覆盖 `apiKey/api_key/secret/password/token/privateKeyPem` 及敏感 `headers`），写盘前调用；改为 `tmp + fs.renameSync` 原子写入。 |
| 2 | **中（WARN，仅影响 Windows 一键验证脚本）** | `scripts/verify-all.mjs:14` 与 `:22` | `run()` 固定 `shell: false` 调用 `spawnSync('pnpm', ['-r', '--sort', 'build'])`。在 Windows 实测 `spawnSync('pnpm', ['-v'], { shell: false })` 返回 `error.code = 'ENOENT'`、`status = null`，导致 `pnpm -r --sort build` 必失败，最终 `verification-report.json` 的 `ok=false`（假阴性）。 | 改 `run()`：调用 `pnpm` 时传 `shell: true`（或 `process.platform === 'win32'` 用 `'pnpm.cmd'`），更稳妥的是 `spawnSync(process.execPath, [pnpmCliJsPath, ...])`。 |
| 3 | 低–中（部署隐患，附报） | `packages/runtime/src/unit-host.ts:38-44`、`packages/runtime/package.json`（build 脚本）、`scripts/bundle-cli.mjs:8-23` | 子进程脚本采用 `.mjs`，但 `build` 只有 `tsc`，**不会复制 `src/unit-host-child.mjs` 到 `dist/`**（实测 `dist/unit-host-child.mjs` 不存在，monorepo 靠回退 `../src/unit-host-child.mjs` 才能跑）。单文件打包 `dist-bundle/cli.mjs` 后，`./unit-host-child.mjs` 和 `../src/unit-host-child.mjs` 两个候选路径都不存在，`SubprocessUnitHost` 会抛 `PIG_INTERNAL_ERROR: unit-host-child.mjs not found`。 | 最小修复：`bundle-cli.mjs` 额外把 `packages/runtime/src/unit-host-child.mjs` 复制到 `dist-bundle/unit-host-child.mjs`（同时在 `resolveChildScript` 增加相对 cwd / `PIG_RUNTIME_DIR` 候选，或改为 `fork` 内联临时脚本/`--input-type=module`）。若仅 monorepo `pnpm` 运行，则当前回退路径可正常工作。 |
| 4 | 低（纵深防御建议，附报） | `apps/cli/src/cli.ts:132`、`packages/data-core/src/core.ts:200,217` | ① CLI `stripPlaintextSecrets` 只剔除 `apiKey/api_key/secret/password`，未剔除 `token`、`privateKeyPem` 或自定义 `headers.Authorization`；② DataCore 本地签名私钥明文落盘 `authority-ed25519.json` 且未指定 `mode: 0o600`（非 `pig.config.json`，不违反本规则字面约束）。 | 顺手扩充 strip 字段白名单/黑名单，给 `authority-ed25519.json` 写入加 `{ mode: 0o600 }`（或迁入 Vault `credentialRef`）。 |

### 0.2 已通过的 Vitest 单测与动态验证证据

- **定向 Vitest（共 10 个测试文件，81 个用例全部通过，0 失败）**，全部只读运行、未改动源码：
  - 第一批（6 文件 / 53 用例，4.79s，`exit 0`）：
    - `packages/contract/test/contract.test.ts`（10 passed，含 `owned_nodes_only` 严格 DataFlow 用例）
    - `packages/storage/test/storage.test.ts`（10 passed，含 `:84` “rejects async callbacks inside tx so transactions stay synchronous”）
    - `packages/provider-core/test/provider-core.test.ts`（15 passed，含 `:467` “resolveTarget and complete enforce owned_nodes_only DataFlow (PIG_FORBIDDEN)”）
    - `packages/runtime/test/unit-host.test.ts`（4 passed，含子进程崩溃 `exit(99)` 自动重启、`SIGKILL` 外部强杀恢复、请求超时重启、空闲回收与 `stop` 无孤儿进程）
    - `units/ocr-contract/test/ocr-contract.test.ts`（4 passed）
    - `packages/calc-core/test/calc-core.test.ts`（10 passed，含 `:161` “enforces owned_nodes_only excluding non-owned nodes” 与移动端标签共存用例）
  - 第二批（4 文件 / 28 用例，9.32s，`exit 0`）：
    - `apps/cli/test/cli.test.ts`（6 passed，含 `:45` init 配置不含私钥明文、`:81` provider add 秘密存 Vault 且配置/stdout 不含明文 key、`:174` 附近 dist CLI 实跑）
    - `packages/runtime/test/platform-cores.test.ts`（6 passed，含 SetupCore `runInit` 生成配置断言）
    - `packages/connector-core/test/connector-core.test.ts`（7 passed，含 Tier-P 子进程 stdio JSON-RPC 隔离 env 白名单、超时强杀与崩溃重启）
    - `packages/evolution-core/test/evolution-core.test.ts`（9 passed，含无 `node:vm` 的 `node --check` 沙箱语法门与夹具回放测试门）
- **补充命令行动态验证（临时目录，已清理）**：用 Node 24 原生 TS 类型擦除直接导入 `packages/runtime/src/setup-core.ts`，向临时目录预置含 `apiKey: "sk-PREEXISTING-PLAINTEXT-LEAK"` 的旧 `pig.config.json` 后调用 `runInit`，实测写回文件中该明文仍在（`plaintextSurvivedRunInit: true`），证实上述问题 #1 不是误报。

---

## 1. 审计方法与启发式边界说明

### 1.1 脚本工作原理（`scripts/audit-adr.mjs`）

- **扫描范围**：`packages/`、`units/`、`adapters/`、`apps/` 下全部 `.ts/.mts/.cts/.js/.mjs/.cjs` 源码（排除 `node_modules`、`dist`、`coverage`），外加根 `tests/`；同时检查全部 28 个子包 + 根包共 **29 个 `package.json`**。`dist/` 中编译产物单独复核 `local_models_only`（0 处陈旧残留）。
- **注释 / 字符串 / 代码分离**：自研零依赖状态机词法器，生成两种保持行号与字符索引对齐的视图：
  1. `codeOnly`：将 `//` 与 `/* */` 注释逐字符替换为空格（保留 `\n`），**保留字符串字面量内容**，用于搜导入语句、调用、`local_models_only` 是否只出现在字符串字面量中等。
  2. `codeNoStrings`：在 `codeOnly` 基础上进一步清空字符串与模板文本内容（保留引号边界及模板 `${...}` 内的表达式），用于在纯可执行代码中查找 `new Function`、`.tx(...)` 括号配对、`await` 等，避免把测试字符串里的示例代码误判为真实代码。
  - 用“匹配起点在 `codeOnly` 存活”判定**非注释**，用“匹配起点在 `codeNoStrings` 被抹掉”判定**位于字符串字面量内**，二者结合精确分类。
- **自排除**：`scripts/` 目录本身不在扫描组内，避免 `audit-adr.mjs` 脚本里的正则字面量（如 `local_models_only`）自匹配造成误报。
- **退出码与输出**：默认写入 `docs/impl/audit-adr-result.json` 并打印控制台摘要；有 `FAIL` 时退出码为 1（本次为 0）。支持 `--json`（纯 JSON 到 stdout）与 `--strict`（WARN 也返回退出码 1）。

### 1.2 哪些是确定性结论，哪些是启发式扫描

| 检查项 | 方法性质 | 可靠度与已知局限 |
|---|---|---|
| `package.json` 原生依赖、`ocr-contract` 依赖与 `contractOnly` 标记、`docs/impl/00~10` 存在性、`pnpm-lock.yaml` 存在性 | **确定性（逐字段 JSON 解析 / 文件系统检查）** | 高；无启发式误差。 |
| `local_models_only` 注释 vs 字符串 vs 裸代码区分、`node:vm` 导入、`better-sqlite3` 引用 | **词法级高置信判定**（正则字面量起始靠上文 token 粗判） | 高；已用 ripgrep 独立 grep 交叉核对结果一致（全仓代码 0 命中）。局限：极复杂的正则字面量若含未转义 `//` 可能干扰注释边界（本仓未触发）。 |
| GGUF 下载与本地 LLM 子进程 | **启发式静态规则**（`.gguf` 字符串、同行/同文件 `ollama/vllm` 与 `spawn/exec/fork` 共现） | 非混淆代码可靠；若刻意拼接字符串或跨多层函数间接调用子进程，纯静态正则可能漏检。已人工复查模型目录 `model-catalog-data.ts`，确认只含 ASR/Embedding 模型条目。 |
| ADR-0041 设备类型硬编码禁跑模型 | **启发式共现规则**（同行或 ±3 行窗口内同时出现设备词与能力/拒绝词） | 可能漏掉跨函数传递 `platform` 标志再间接过滤的逻辑；已通过人工 grep 全部 `process.platform`/`android`/`mobile` 共 11 处生产引用逐一核实无模型禁跑。 |
| `.tx(...)` 内 `await` / async 回调 | **平衡括号切分参数的启发式扫描**（在 `codeNoStrings` 上找 `.tx(` 配对右括号，再在参数串内搜 `\bawait\b` 与 `async ... =>`；额外扫 `runTx`/`runKvTx` 内联 async 回调） | 对内联回调覆盖完整；对 `db.tx(fn)` 变量引用不做调用点展开（已在结果 JSON 单列 2 处人工核实为同步包装器）。运行时还有 `SqliteDb.tx` 对 Promise 返回值的强制拒绝兜底。 |
| 日志明文密钥 | **启发式扫描 `console.(log/info/warn/error/debug)(...)` 参数含敏感标识符** | 本仓生产代码中 `console.*` 与 `logger.*` 调用均为 **0**（仅 `unit-host-child.mjs` 重定向 `console.log` 及测试字符串里有 `console.log`），故日志面很干净；未做跨函数数据流污点追踪。 |

---

## 2. 逐条 ADR 硬约束审计详情

### 规则 1 — ADR-0040 模型边界与废弃标签 `local_models_only`：PASS

**结论**：PASS（零 FAIL、零 WARN）。

- **审计方法与脚本证据**：
  - **GGUF 通用 LLM 下载**：全仓源码（去注释后）`.gguf` 字符串字面量命中 **0** 处；代码行含 `gguf` token 命中 **0** 处。人工复查 `packages/runtime/src/model-catalog-data.ts:20-40`，模型目录仅包含 `asr-paraformer-zh-int8`（Paraformer `model.int8.onnx` + `tokens.txt`）与 `embedding-bge-m3` 等垂类模型，无任何 GGUF 通用大模型权重。下载与哈希锁定逻辑位于 `packages/runtime/src/model-store.ts`（支持 `--file` 本地离线导入 + SHA-256 预锁校验，CLI 测试已验证）。
  - **内置启动本地通用 LLM 子进程**：`ollama` / `vllm` / `llama-server` / `llama.cpp` 与 `spawn/exec/fork` 共现命中 **0** 处。
  - **本地模型 Unit 清单核查**（`units/` 下共 5 个 Unit，其中 3 个为本地模型相关，2 个为非模型通用能力 Unit）：
    | Unit 目录 | 包名 | 能力定位 | `dependencies` | 原生推理加载方式 | 判定 |
    |---|---|---|---|---|---|
    | `units/asr-paraformer` | `@pig/unit-asr-paraformer` | ASR（`ai.pig.asr.transcribe`） | `@pig/contract`, `zod` | 运行时动态 `import('sherpa-onnx-node')`（`src/index.ts:433` `pkgName` 拼接动态加载，`:475` 精确 `featConfig`/`modelConfig.paraformer` 配置）；未装包/模型抛 `PIG_CAPABILITY_UNAVAILABLE` | 合规 |
    | `units/embedding-bge` | `@pig/unit-embedding-bge` | Embedding（`ai.pig.embedding.embed`） | `@pig/contract`, `zod` | 动态加载 `@huggingface/transformers`（`src/index.ts:198` `pkgName`）；另有显式标注 `modelId` 的 `hash-fallback` 离线开发后端（不冒充 bge-m3） | 合规 |
    | `units/ocr-contract` | `@pig/unit-ocr-contract` | OCR 纯契约/Schema | `@pig/contract`, `zod`（无任何 OCR 引擎依赖） | `src/index.ts:39-43` `OCR_UNIT_CONTRACT_INFO = { contractOnly: true, engineImplemented: false, ... }`；只导出 `OcrInputSchema`/`OcrOutputSchema` 与 `OcrUnit` 接口 | 合规（确认无 OCR 引擎依赖） |
    | `units/code-exec` | `@pig/unit-code-exec` | 代码执行工具能力（`compute.code.exec`），非 LLM/VLM 模型 | `@pig/contract`, `zod` | 子进程运行用户脚本 | 不属于通用 LLM 底座，合规 |
    | `units/power-pc` | `@pig/unit-power-pc` | 电源遥测采集 Unit，非模型 | `@pig/contract`, `zod` | 电源状态查询 | 合规 |
  - **废弃标签 `local_models_only` vs 规范值 `owned_nodes_only`**：
    - TS/JS/MJS 源码中：`local_models_only` 在**字符串字面量中 0 处、注释中 0 处、裸代码标识符中 0 处**；`staleDist`（已编译 `dist/*.js`）中也 **0 处**。`owned_nodes_only` 在源码中出现 **48** 处（Schema 枚举 `packages/contract/src/common.ts:56`、策略判定 `common.ts:79`、`context/src/utils.ts:63,81`、`provider-core/src/types.ts:179`、`analysis-core.ts:15`、Calc 数据流过滤 `calc-core/src/calc-core.ts:494,801` 及各测试）。
    - Markdown 文档中仅 4 处且全部属于合规的更名说明/检查规则原文：
      1. `docs/PIG-架构决策记录-ADR.md:480`（ADR-0040 第 4 条更名说明原文，PLAN.md:243 明确允许保留的唯一设计文档命中点）；
      2. `PLAN.md:81`、`:243`、`:304`（均为“旧词已清零”验收规则描述自身）。
- **可疑点清单**：无。
- **给主代理的建议**：无需修复；继续保持 `model-store.ts` 对模型哈希预锁/用户显式确认的门槛，不要为省事在 catalog 里填未核实的虚假哈希（当前对未锁哈希条目要求 `expectedSha256` 或显式确认，符合文档诚实原则）。

---

### 规则 2 — 原生依赖隔离铁律（技术选型 §3.3）：PASS

**结论**：PASS（`dependencies` / `optionalDependencies` 违规 0 处，`peerDependencies` / `devDependencies` 提及也是 0 处）。

- **审计方法**：解析全部 29 个 `package.json` 的 `dependencies`、`optionalDependencies`、`peerDependencies`、`devDependencies` 四个字段，精确匹配禁用名单：`koffi`、`sherpa-onnx-node`、`@huggingface/transformers`、`onnxruntime-node`、`sharp`、`better-sqlite3`、`quickjs-emscripten`（另加 `quickjs`）。同时正则扫描 `pnpm-lock.yaml` 检查 lockfile 中是否混入了这些原生包。
- **脚本证据**：
  - 核心 `packages/*/package.json`（19 个包）与 `apps/cli/package.json`：四个依赖字段中禁用原生包命中 **0**。
  - 所有 `units/*/package.json`（5 个）与 `adapters/*/package.json`（3 个）：命中 **0**。连 ASR/Embedding 两个 Unit 也遵守了更严格的“Unit 包自身 `package.json` 不放原生依赖、运行时动态 `import` + 缺失时报 `PIG_CAPABILITY_UNAVAILABLE`”约定（见 `docs/impl/00-工程实现总纲.md:23` 与 `08-...:52,65`）。
  - `packages/vault/package.json` 只声明 `hash-wasm`（纯 WASM）与 `zod`；`koffi` 在 `packages/vault/src/vault.ts:107-110` 通过 `const mod = 'koffi'` + `createRequire` 运行时可选加载，未安装或跨架构结构体不可靠时透明降级到 `file_key`（有单测 `vault.test.ts:83` 覆盖）。
  - 根 `package.json` 直接依赖仅 `@cedar-policy/cedar-wasm`、`hash-wasm`、`pino`、`zod`；`pnpm-lock.yaml` 中上述 8 个原生包命中 **0** 个。
  - 辅助说明：`scripts/bundle-cli.mjs:17-23` 的 esbuild `external` 列表出现 `koffi`/`sherpa-onnx-node`/`@huggingface/transformers` 属于**外部化声明**（防止打包内联原生包），不是依赖声明，完全合规。
- **启发式/单测验证说明**：依赖字段检查为确定性检查；Vault 无 `koffi` 降级与 ASR/Embedding 未装包报 `PIG_CAPABILITY_UNAVAILABLE` 的行为有对应单测覆盖（本次定向跑了 calc/contract/provider/runtime 等 81 用例均绿，Vault 单测文件未在本轮定向重跑，但依赖与动态加载代码已静态核实）。
- **给主代理的建议**：无需修复。后续若其他代理向 `peerDependencies` 加可选原生包，脚本目前对 `peerDependencies` 命中不判 FAIL 而列入 `peerOrDevNotes` 供人工检查 `peerDependenciesMeta.optional: true`。

---

### 规则 3 — 沙箱安全（ADR-0014 / ADR-0043 禁 `node:vm` 执行插件）：PASS

**结论**：PASS（生产源码中 `node:vm` 导入 0、`vm` 执行 API 0、`new Function(` 0；测试源码中也为 0）。

- **审计方法与脚本证据**（去注释后代码扫描）：
  - 非测试源码：`from 'node:vm'/'vm'`、`require('node:vm')`、`import('node:vm')` 共 **0** 处；`runInNewContext` / `runInThisContext` / `SourceTextModule` / `compileFunction` 共 **0** 处；`new Function(` 共 **0** 处。
  - 测试文件：同样 **0** 处（测试文件里也没有靠字符串拼 `node:vm` 代码再执行的情况；`node:vm` 字样只出现在注释/文档说明，例如 `tier-p-host.ts:28`、`wasm-sandbox.ts:2` 与 `evolution-core.ts:489` 的“不使用 node:vm”注释，以及 `evolution-core.test.ts:36` 的用例描述字符串）。
  - **合规替代机制落地证据**：
    - **演进/回放测试门**：`packages/evolution-core/src/evolution-core.ts:489-501` 使用 `spawnSync(process.execPath, ['--check', codeFile], { shell: false, timeout: 15_000 })` 只做语法检查，**绝不执行**草稿连接器代码；`evolution-core.test.ts` 实测 9 用例全过。
    - **Tier-W WASM 沙箱**：`packages/connector-core/src/wasm-sandbox.ts` 基于内置 `WebAssembly.Module` / `Instance` 与受限 Host imports（不是 `node:vm`）。
    - **Tier-P 子进程宿主**：`packages/connector-core/src/tier-p-host.ts:92` 使用 `spawn` 独立子进程 + stdio NDJSON JSON-RPC 2.0，白名单过滤 `process.env`（`tier-p-host.ts:28` 注释与实现一致）；本轮 Vitest `connector-core.test.ts` 7 用例全过（含 env 白名单隔离、非 JSON 输出忽略、超时强杀、崩溃自重启）。
    - **`units/code-exec` 边界说明**（需知悉，非违规）：`units/code-exec/src/index.ts:112` 确实会 `spawn(exe, args, ...)` 执行外部传入的 JS/Python 代码，但这是产品显式提供的 `compute.code.exec` 计算能力 Unit，而不是插件/连接器沙箱，故不受“禁 `node:vm` 执行插件代码”约束。人工复核其源码 `:66-81`（`buildCleanEnv` 环境变量白名单 + `allowedEnvKeys` 显式授权，不默认泄露宿主全部环境变量）与 `:112-118`（`shell: false`、`stdio: ['ignore','pipe','pipe']`、输出字节上限与超时/取消控制），且 `code-exec.test.ts:76` 专门测试了未授权 `PIG_TEST_HOST_SECRET` 不泄露给子进程。
- **可疑点清单**：无 `node:vm` 违规。附注一条架构层提醒（低优先级）：`code-exec` 子进程本质上仍是本机 OS 权限执行代码（非 OS 级 seccomp/Job Object 隔离），依赖上层 Policy Engine 审批授权调用，符合当前设计定位。
- **给主代理的建议**：保持现状，无需改动。

---

### 规则 4 — ADR-0041 算力位置不写死（无“手机禁跑模型”硬编码）：PASS

**结论**：PASS（启发式可疑“设备类型 + 禁跑垂类能力”行 **0** 处）。

- **审计方法与脚本证据**：
  - 在非测试源码中扫描 `process.platform` / `isMobile` / `android` / `Termux` 共 **11** 处引用，并做“设备词 + 能力词（`asr`/`transcribe`/`embedding`/`embed`/`ocr`/`llm`/`ai.pig.`）或拒绝词”的 ±3 行上下文窗口匹配，结果可疑行为 **0**。
  - 人工对全部 11 处 `process.platform` 生产代码逐一核实（另用 ripgrep 独立 grep 全仓 `android`/`手机`/`mobile` 交叉验证），全部为**操作系统原生接口差异分支**，没有一处按设备类型禁跑模型：
    | 文件:行号 | 用途 | 是否涉及禁跑模型 |
    |---|---|---|
    | `units/power-pc/src/index.ts:304,307,310` | Linux/Win32 电源状态命令分支与不支持平台回退快照 | 否（电源 API 本身） |
    | `packages/vault/src/vault.ts:104` | `process.platform !== 'win32'` 跳过 DPAPI（非 Windows 走其他 Vault 方案） | 否（凭据加密后端） |
    | `packages/policy/src/params.ts:44` | Windows 参数/路径默认值 | 否 |
    | `units/code-exec/src/index.ts:57` | Windows 下可执行文件扩展名/shell 参数差异 | 否 |
    | `packages/runtime/src/setup-core.ts:76,80,82,84` | 开机自启：Win32 注册表 Run 项 / Linux systemd user unit | 否 |
  - 全仓 `platform === 'android'` 或 `手机禁止` / `手机禁跑` 在代码中 **0** 命中。`calc-core` 中的 `mobile` 仅作为节点标签元数据（如 `calc-core.test.ts:64` 设置 `labels: { kind: 'mobile' }`）供 L1/L2 偏好与调度打分参考，绝不硬编码拒绝能力。
  - 正面证据：`packages/calc-core/src/calc-core.ts` 按 `requiredCapabilities` 能力 ID 匹配各 Node 注册的能力描述符（手机与 PC 只要注册了同一 `ai.pig.asr.transcribe` 即可同池候选），L1.5 按 DataFlow（`owned_nodes_only` 只检查 `isOwnedNode === true`，见 `:494-495`）、L1.6 按 Energy 红线动态过滤。`calc-core.test.ts` 本轮实测 10/10 通过。
- **启发式局限说明**：脚本基于行级/窗口正则共现，未做跨模块 AST 数据流追踪；但叠加了人工对全部 11 处 `process.platform` 引用的逐一核查，可信度充分。
- **给主代理的建议**：无需修复；后续 Phase 6 移动端原生壳接入 JNI ASR 时，只需把能力注册进 Capability Registry 即可，不要在 Calc 或 Provider 里加 `platform !== 'android'` 过滤。

---

### 规则 5 — 密钥零明文写入配置与日志：WARN（1 个中等级别实现缺陷 + 2 条低级别建议）

**结论**：主数据流（Provider 配置、CLI `provider add`、Vault 注入与日志脱敏）合规且单测通过；但 `SetupCore.runInit` 写 `pig.config.json` 的防御代码是**空壳**（注释声称拒绝明文秘密，实际未做任何过滤且非原子写入），给 WARN。

- **审计方法与证据**：
  1. **ProviderCore 与 HTTP/CLI 配置路径（PASS，单测验证）**：
     - `packages/provider-core/src/core.ts:80-87`：`addProvider` 若收到非空 `apiKey`/`secret` 且没有 `credentialRef`，直接抛 `PIG_INVALID_ARGUMENT`；`:89-91` 显式 `delete cleanInput.apiKey; delete cleanInput.secret;`。
     - `packages/provider-core/src/core.ts:107-138`：`addProviderWithSecret` 强制要求已注入 Vault（否则抛 `PIG_CAPABILITY_UNAVAILABLE`），调 `vault.putSecret` 换取 `credentialRef`，再删 `apiKey`/`secret` 后落配置。
     - `packages/provider-core/src/core.ts:148-162`：`listProviders()` 对敏感请求头打 `[REDACTED]` 并只返回 `hasCredential` 布尔位；请求时才在内存 `buildHeaders`（`:714-723`）拼 `Authorization: Bearer <key>` 或 `x-api-key`。
     - `packages/runtime/src/http-server.ts:313-315`：HTTP 新增 Provider 接口把 `body.apiKey`/`body.secret` 解构剥离出 `cfg`，转调 `addProviderWithSecret`，不会把 key 留在配置对象里。
     - `apps/cli/src/cli.ts:117-125`：`writeConfigFile` 写入前递归调用 `stripPlaintextSecrets`（`:127-138`），并用 `.tmp` + `fs.renameSync` 原子替换；`cli.test.ts:81-109` 本轮实测 `sk-test-supersecret-12345` 在 `pig.config.json` 与 stdout 中均 0 出现，`cfg.providers[0].credentialRef` 存在。
  2. **缺陷（WARN，已动态复现）—— `packages/runtime/src/setup-core.ts:61-63`**：
     - 上下文：`:46-50` 若 `pig.config.json` 已存在会先 `JSON.parse` 读入 `cfg`，`:58` 原样合并 `providers: Array.isArray(cfg.providers) ? cfg.providers : []`；`:61` 写注释 `// 防御：拒绝明文秘密写入配置`，但 `:62-63` 只是：
       ```ts
       const rawCfg = JSON.stringify(merged);
       fs.writeFileSync(cfgPath, JSON.stringify(JSON.parse(rawCfg), null, 2) + '\n', 'utf8');
       ```
       `JSON.stringify` 再 `JSON.parse` 没有任何脱敏作用，且直接覆盖写目标文件（非原子，进程中断可能留下半截 JSON）。
     - 正常 `pig init` 干净目录首次初始化不会自己生成 `apiKey`（只写 `nodeIdentityCredentialRef: 'node-identity'`，`:39` 把 Ed25519 私钥放进了 Vault），所以 CLI 测试 `:45` 能通过；风险在于**用户对已有 `pig.config.json` 手工写了明文 key 后再次执行 `pig init`**，或脚本调用 `setup.runInit` 重写已有目录配置时，明文凭据被原样保留并扩散到磁盘文件。
     - 动态验证：预置 `apiKey: "sk-PREEXISTING-PLAINTEXT-LEAK"` 的旧配置执行 `runInit`，写回 JSON 中 `providers[0].apiKey` 原样存在。
  3. **日志打印扫描（PASS）**：扫描非注释代码中 `console.log/info/warn/error/debug(...)` 参数含 `apiKey` / `Authorization` / `secret` / `password` / `token` / `privateKey` 的语句共 **0** 处；`logger.info/warn/...` 调用在 `packages` 中也是 **0** 处（`unit-host-child.mjs:7-9` 将子进程 `console.log` 重定向到 stderr 且做了错误消息路径剥离与 500 字截断 `:23-26`，未发现打印密钥）。
  4. **附加低优先级观察（不判违规）**：
     - `apps/cli/src/cli.ts:132` `stripPlaintextSecrets` 只过滤 `apiKey/api_key/secret/password`，未过滤 `token`、`privateKeyPem`，也未清洗 `headers` 中的 `Authorization` 字段；建议一并纳入，或改为对 Provider 配置只白名单拷贝已知安全字段。
     - `packages/data-core/src/core.ts:200,217`：DataCore 权威签名密钥对写入 `authority-ed25519.json`（JSON 明文包含 `privateKeyPem`），`fs.writeFileSync(keyFile, ...)` 未传 `{ mode: 0o600 }`。它属于本机数据签名密钥文件而非 `pig.config.json` 配置，不违反规则字面要求；但建议加 `mode: 0o600` 或纳入 Vault 管理，与 Vault `vault-key.enc` 的权限保护对齐。
- **给主代理的修复建议（可直接照做的最小改动）**：
  - 在 `packages/runtime/src/setup-core.ts` 中新增本地 `stripPlaintextSecrets` 函数（或抽到 `@pig/contract` / `@pig/storage` 等公共底层包供 CLI 与 Runtime 共用，消除重复实现），递归删除 `apiKey`、`api_key`、`secret`、`password`、`token`、`privateKeyPem` 字段（`headers` 下把 `authorization`/`x-api-key` 替换为 `'[REDACTED]'` 或直接拒绝带值落盘）。
  - `setup-core.ts:62-63` 改为：
    ```ts
    const clean = stripPlaintextSecrets(merged);
    const tmpCfg = `${cfgPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpCfg, JSON.stringify(clean, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpCfg, cfgPath);
    ```
  - 补一个单测：预置带 `apiKey` 的旧 `pig.config.json`，调用 `runInit` 后断言文件不含该 key 且 `credentialRef` 字段仍在。

---

### 规则 6 — 数据库权威与事务铁律（`node:sqlite`、`tx` 内禁外部 `await`）：PASS

**结论**：PASS（`better-sqlite3` 源码引用 0、依赖 0；非测试内联 `tx` 块含 `await` 或 `async` 回调 **0** 处）。

- **审计方法与脚本证据**：
  - `better-sqlite3`：源码字符串引用 **0** 处（注释中也只有 `sqlite.ts` 等处的方案说明未点名或仅在文档中提及，代码 0 处）、`package.json` 与 lockfile **0** 处。统一数据库入口为 `node:sqlite` 的 `DatabaseSync`（封装在 `packages/storage/src/sqlite.ts:1,25`；另 `setup-core.ts:10,104` 环境自检用内存 `DatabaseSync` 测 FTS5、`events/src/event-bus.ts:1` 与 `policy/src/engine.ts:5` 仅为 `import type` 类型引用）。
  - `SqliteDb.tx` 运行时铁律（`packages/storage/src/sqlite.ts:37-73`）：
    - `:37` 签名 `tx<T>(fn: () => T): T` 强制同步返回类型；
    - `:41-45` 外层 `BEGIN IMMEDIATE`、嵌套 `SAVEPOINT sp_<depth>`；
    - `:48-51` 执行 `fn()` 后检查返回值是否带 `.then`（Promise/thenable），若有立即抛错 `SqliteDb.tx callback must be synchronous (no Promise / await inside tx)`；
    - `:59-72` 捕获异常回滚（外层 `ROLLBACK`、内层 `ROLLBACK TO SAVEPOINT` + `RELEASE`）。
  - 启发式 `tx` 扫描结果：在剥离注释与字符串后的代码上按平衡括号解析 `.tx(...)`，共识别 **50** 处内联函数回调 `db.tx(...)`：
    - 非测试源码含 `await` 或 `async` 回调：**0** 处；
    - 测试文件命中 **1** 处，且是**故意测试拒绝异步回调的负向用例**：`packages/storage/test/storage.test.ts:88` `db.tx((async () => { ... }) as unknown as () => void)`，断言 `.toThrow(/synchronous/i)` 且回滚后表内行数为 0——本轮 Vitest 实测该测试通过（storage 10/10 通过）。
    - `this.runTx` / `runKvTx` 包装器的内联 `async` 回调：**0** 处。
    - 变量引用形式 `db.tx(fn)`：共 **2** 处，均位于 `packages/data-core/src/core.ts`（`:177` `this.db.tx(fn)` 和 `:228` `const res = this.db.tx(fn)`），其外层函数 `runTx<T>(fn: () => T)`（`:224`）与 `runKvTx` 参数类型都限定同步回调，且底层有 `sqlite.ts:49-51` 的 Promise 运行时拦截兜底。主代理无需修改。
- **启发式局限说明**：未对所有 `db.tx(fn)` 做全调用图展开证明每个调用点同步（工作量超出正则审计边界）；但运行时 `thenable` 检查意味着任何漏网的异步回调也会在提交前抛错并完整回滚（不会提交半截事务后把未完成的 Promise 留在外部），铁律有双保险。
- **给主代理的建议**：无需修改；保持 `sqlite.ts` 的 Promise 拒绝兜底测试常开。

---

### 规则 7 — 子进程 Unit Host 隔离：PASS（附单文件打包部署路径注意项）

**结论**：规则要求项全部 PASS；单文件绿色打包场景下 `.mjs` 子进程脚本找不到属于部署打包隐患，附报给主代理知悉（不影响 monorepo 运行与规则判定）。

- **审计方法与脚本证据**：
  - `packages/runtime/src/unit-host.ts`：
    - `:5-6` `import { fork } from 'node:child_process'`，`:104-115` `fork(script, [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], serialization: 'advanced', env: { ... } })` —— 独立 OS 子进程 + Node IPC 通道 + `advanced` 序列化（支持 `Float32Array`/`Buffer` 结构化克隆），全文件非注释代码 **不含 `worker_threads`**（`usesWorkerThreads = false`）。
    - 消息协议齐全：父子间以带 `requestId` 的类型化消息交互（`ready`、`execute`、`result`、`cancel`、`shutdown`、`bye` 等，脚本从 `unit-host-child.mjs` 提取到完整消息类型列表）。具备 15s ready 超时、请求超时、空闲回收、重启窗口限频与 `SIGKILL` 兜底。
    - 子进程环境变量注入 `PIG_UNIT_ENTRY` / `PIG_UNIT_ID` / `PIG_MODEL_DIR` / `PIG_UNIT_DIR`（`:110-113`）。
  - `packages/runtime/src/unit-host-child.mjs`：非注释代码不含 `node:sqlite`、`better-sqlite3`，也不打开权威 `.db` 文件；只动态 `import(pathToFileURL(entry).href)` 加载目标 Unit 模块并分发 `execute`/`cancel` 消息，子进程不直连权威数据库。
  - 文档细节差异（信息项）：`docs/impl/07-执行编排UnitHost与扩展规格.md:143` 写“宿主脚本 `unit-host-child.ts`，编译后为 `.js`”，实现改成了纯 ESM `.mjs` 源文件——这对免构建分发反而更简单，但与 07 文档字面不同，可顺手在文档里对齐说明。
- **Vitest 单测验证（本轮已跑通过）**：`packages/runtime/test/unit-host.test.ts` 4/4 通过，覆盖：正常执行返回、子进程主动 `process.exit(99)` 崩溃后自动拉起恢复、外部 `killChild(SIGKILL)` 强杀后恢复、请求超时后重启、空闲超时回收与下次请求自动再拉起、`stop` 后无孤儿进程。
- **附报部署隐患（低–中，仅影响非 monorepo 部署或 bundle）**：
  - `packages/runtime/package.json` 的 `build` 只有 `tsc -p tsconfig.json`，`tsc` 不会复制非 TS 资源，因此当前 `packages/runtime/dist/` 下只有 `unit-host.js` / `unit-host.d.ts`，**没有 `unit-host-child.mjs`**。
  - `resolveChildScript()`（`unit-host.ts:38-44`）第一候选是同目录 `./unit-host-child.mjs`（在 `dist/` 下不存在），第二候选回退 `../src/unit-host-child.mjs`——在 monorepo 源码树里存在，所以 `dist` 编译产物测试与 Vitest 都能跑通；但如果把 `@pig/runtime` 单独打包成不含 `src/` 的生产包（如 `pnpm deploy --prod` 视配置而定）或用 `scripts/bundle-cli.mjs` 打成单文件 `dist-bundle/cli.mjs`（`bundle-cli.mjs` 只产出这一个文件，不复制 `.mjs`），则两个候选路径都会落空并抛 `PIG_INTERNAL_ERROR: unit-host-child.mjs not found`。
- **给主代理的建议**：规则本身无需改代码；若要走绿色单文件分发或独立生产部署，在 `scripts/bundle-cli.mjs` 末尾加一行 `fs.copyFileSync('packages/runtime/src/unit-host-child.mjs', 'dist-bundle/unit-host-child.mjs')` 并在 `packages/runtime/package.json` 的 build 脚本加上复制（如 `"build": "tsc -p tsconfig.json && node -e \"fs.copyFileSync('src/unit-host-child.mjs','dist/unit-host-child.mjs')\""`），即可彻底消除回退依赖。

---

### 规则 8 — 测试与构建基线文件齐全性：WARN（基线文件全部齐全；`verify-all.mjs` 在 Windows 调用 pnpm 必 ENOENT）

**结论**：`docs/impl/00`~`10`、workspace 配置、`vitest.config.ts`、lockfile、各包脚本全部齐全合理；唯一 WARN 是 `scripts/verify-all.mjs` 在 Windows 下以 `shell: false` 调用 `pnpm` 必然报 `ENOENT`，导致一键验证脚本报假失败（已实测确认）。

- **审计方法与脚本证据**：
  - **`docs/impl/00`~`10` 齐全（11/11）**：
    | 编号 | 文件 | 状态 |
    |---|---|---|
    | 00 | `00-工程实现总纲.md` | 存在 |
    | 01 | `01-契约与协议存储基础层.md` | 存在 |
    | 02 | `02-权限保险库与审计规格.md` | 存在 |
    | 03 | `03-DataCore实现规格.md` | 存在 |
    | 04 | `04-MemoryCore实现规格.md` | 存在 |
    | 05 | `05-ContextManager实现规格.md` | 存在 |
    | 06 | `06-Provider与Calc与Energy与离线规格.md` | 存在 |
    | 07 | `07-执行编排UnitHost与扩展规格.md` | 存在 |
    | 08 | `08-适配器Units与CLI端到端实例规格.md` | 存在 |
    | 09 | `09-Setup与Remote与Search与Chat与Analysis与平台接口补充.md` | 存在 |
    | 10 | `10-NodeRuntime总装配与HTTP接口契约.md` | 存在 |
    - 目录中另有其他代理刚产出的 `12-用户使用与部署手册.md`，与本报告 `11-ADR硬约束合规审计报告.md` 编号无冲突；11 个基准编号前缀各恰好匹配 1 个文件（无重号）。
  - **根 `package.json`**：
    - `packageManager: "pnpm@12.30.1"`（与本机 `pnpm -v` 一致），`engines.node: ">=24.0.0"`（本机 `v24.22.1` 满足，`node:sqlite` 可用）。
    - `scripts`：`build: pnpm -r --sort build`、`typecheck: pnpm -r --sort typecheck`、`test: vitest run --reporter=default`、`test:watch`、`demo`、`pig` —— 合理；经 `pnpm build` / `pnpm test` 调用时由 pnpm 自身 shell 提供 PATH，不存在 ENOENT。
  - **`pnpm-workspace.yaml`**：包含全部 4 组 `apps/*`、`packages/*`、`adapters/*`、`units/*`；`allowBuilds` / `onlyBuiltDependencies` 仅放行 `esbuild`，`strictDepBuilds: false` —— 与零原生编译安装策略一致（不会产生原生 `.node` postinstall 构建）。
  - **`vitest.config.ts`**：`include` 覆盖 `packages/*/test/**`、`adapters/*/test/**`、`units/*/test/**`、`apps/*/test/**` 与根 `tests/**`（含 `tests/network-pairing-l2.test.ts`）；自动为所有 `@pig/*` 包生成源码入口别名（`src/index.ts`），`pool: 'forks'`、`fileParallelism: true`。小提示（非缺陷）：`vitest.config.ts:5` 用了 `__dirname`，Vitest 5 在提示未来 `configLoader: 'native'` 默认值变更时打印了一条 Vite 警告（当前功能完全正常，可顺手改 `import.meta.dirname`）。
  - **`pnpm-lock.yaml`**：存在于根目录（约 50.8 KB，02:31 更新），与 `package.json` 同步。
  - **子包脚本检查**：28 个 workspace 子包全部具备 `build`（`tsc -p tsconfig.json`）、`typecheck`（`tsc --noEmit`）、`test`（`vitest run`）脚本，缺失数为 **0**。`scripts/verify-all.mjs`、`scripts/bundle-cli.mjs`、`scripts/sync-deps.mjs` 三个辅助脚本均存在。
  - **WARN 证据（已动态确认）**：`scripts/verify-all.mjs:14` 的 `run(cmd, args)` 硬编码 `{ shell: false, ...opts }`，`:22` 调用 `run('pnpm', ['-r', '--sort', 'build'])`（且未把根 `package.json` 的 `typecheck` 脚本纳入 `verify-all.mjs` 检查，仅 build + vitest + CLI smoke）。在本机 Windows 实测：
    ```json
    {"status": null, "error": {"code": "ENOENT", "message": "spawnSync pnpm ENOENT"}}
    ```
    直接执行 `node scripts/verify-all.mjs` 会让 build 步骤失败并写出 `ok: false` 的 `verification-report.json`。另外 `:31` 和 `:56` 会写 `docs/impl/last-vitest-output.txt` 和 `docs/impl/verification-report.json`（本次审计未直接运行 `verify-all.mjs` 以免覆盖这两个文件或干扰并行子代理，只做了一次无副作用的 `spawnSync('pnpm', ['-v'])` 复现）。
- **给主代理的修复建议**：
  - 把 `scripts/verify-all.mjs:14` 改为对 pnpm 命令使用 `shell: process.platform === 'win32'`（Windows 上 `shell: true` 走 `cmd.exe` 解析 `pnpm.CMD`），或写成跨平台最稳的形式：解析 `process.env.npm_execpath`（在 pnpm 脚本内运行时指向 `pnpm.cjs`）并用 `process.execPath` 执行；若希望独立 `node scripts/verify-all.mjs` 也可靠，可在 Windows 直接用 `'pnpm.cmd'` 配合 `shell: false`（Node 18.20+/20.12+ 对 `.cmd` 会安全转义参数，而这里参数全是固定字符串无注入风险）。同时建议在 `verify-all.mjs` 中加一步 `pnpm -r --sort typecheck` 让类型检查进入一键验收。

---

## 3. 附：如何复跑与持续守护

```bash
# 控制台报告 + 写 docs/impl/audit-adr-result.json（有 FAIL 时退出码为 1）
node scripts/audit-adr.mjs

# 仅输出 JSON 到 stdout
node scripts/audit-adr.mjs --json

# 严格模式（连 WARN 也返回退出码 1，适合主代理修完上述 2 个 WARN 后挂 CI）
node scripts/audit-adr.mjs --strict
```

**建议接入 CI / 收尾验收的位置**：在 `scripts/verify-all.mjs` 修好 pnpm 调用后，把 `node scripts/audit-adr.mjs` 加为第 0 步（或并入根 `package.json` 的 `"audit:adr": "node scripts/audit-adr.mjs"` 脚本）——它能以秒级速度在每次提交前守住：废弃 DataFlow 标签零回潮、核心包零原生 `.node` 依赖回潮、`node:vm` 零回潮、手机算力禁跑零回潮、非测试事务 `await` 零回潮、子进程 Unit Host 不直连权威库零回潮。
