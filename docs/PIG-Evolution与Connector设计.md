# PIG Evolution Core 与 Connector 设计

**版本：** v1.0（任务三交付物，交付物 4）
**日期：** 2026-12-23
**基线：** PIG 总体架构 v1.2 + ADR-0001 ~ ADR-0016（本文件新确立的自动代定项均标为“推荐（自动代定，可推翻）”）
**覆盖范围：** 20.B 全部 10 个未决问题、6.3 Connector Contract、5.3/5.4 插件生态生命周期，并交付一个完整接入示例（PKUKnow 讲座源 Connector）

---

## 1. 已确认决策

以下为用户已确认或 v1.2 已明确的决策（含任务一、二确认项对本模块的约束）：

- EVO-001~006（已确定/已确定方向）：Evolution Core 可以生成和修改插件、维护 Connector；支持社区开发者发布；来源分 Official / Community / AI Generated / Private 四类；Evolution 自动发现、评估、推荐；分级自主安装（低风险自动、敏感权限与核心扩展需批准、权限变化重新授权、更新可回滚）；Connector 主要由 Evolution Core 生成和维护，不为所有外部接入单独建 Integration Core。
- ARCH-005 / 3.4：Plugin（分发安装包）与 Unit（运行组件）不同；一个 Plugin 可含多个 Unit、Skill、Workflow、Connector 描述与资源文件。
- PERM-001/002/004（已确定方向+推荐）：权限开放优先但受用户授权范围约束；AI 只负责分析建议，Policy Engine 做最终授权决定；AI 不能自行授予权限。
- 沙箱与权限分离（PERM-005）：权限决定能做什么，沙箱决定出错/作恶能波及多大范围，二者独立配置。
- 离线优先与任务二结论：Connector 必须在 Manifest 声明网络依赖（`online_only | optional | offline_capable`）以支持离线预检（9 项预检第 5 项）；移动端安装必须考虑后台保活与签名一致性（Termux 签名约束见平台核查底稿）。

---

## 2. 推荐设计

### 2.1 模块划分与协作（不新建 Integration Core）

- **Plugin Registry（逻辑注册中心，可有官方公共实例 + 本地缓存索引）**：包元数据、版本历史、下载与分发、作者公钥/签名信息、SBOM 依赖、平台兼容性标签、社区评分/安全标记。本地 Node 缓存已安装插件索引与信任公钥表，**断网时已安装插件照常运行**。
- **Package Manager（Runtime 内置组件，不是 Core）**：负责下载校验、解压原子切换、依赖解析、版本回滚、Plugin Loader。Core 不管 zip 解压细节。
- **Evolution Core（领域 Core）**：负责“研究外部接口 → 设计 Connector 方案 → 生成代码与测试 → 组织评估 → 提交安装/发布建议 → 运行期监控诊断 → 生成修复补丁”。它是**生产者与维护者**，不是运行时执行容器——生产上的 Connector 运行在 Runtime 的 Connector Host 中，Evolution 挂了不影响已安装 Connector 运行。
- **Connector Framework / Host（Runtime 横向框架）**：加载 Connector 插件、提供受限 Host API（HTTP/浏览器/CLI/存储/时钟/日志代理）、执行超时与限流、向 Capability Registry 注册 Connector 能力、把调用请求路由到 Policy Engine 验证权限。
- **Credential Vault（Runtime 横向凭据服务，ADR-0012）**：保管 Cookie 之外的账号密码、API Key、OAuth Refresh Token、签名私钥；Connector 代码通过 `credentialRef` 申请“在受控请求里注入 Header”，而不是把明文 Key 读进自己的字符串变量（Tier-W 沙箱甚至根本拿不到 Header 明文，Host API 直接代发请求）。

### 2.2 Connector 类型与适配优先级

保留 v1.2 六类 Connector（API、Browser、CLI、OS、File、Notification/Device）。具体落地时遵循**接口选择决策树（解决 20.B.1 与 20.B.2）**：

1. **查官方接口与稳定订阅源**：开放 REST/GraphQL API、OAuth API、RSS/Atom、ICS 日历订阅、官方导出格式（如课程表 ICS、邮件 IMAP/EML）。优先度最高——有则直接写 API Connector，不做网页抓取。
2. **查官方 CLI / 本地工具接口**：CLI 工具要求支持非交互参数与机器可读输出（`--json`、退出码明确），包装为 CLI Connector（输入参数数组化，禁止字符串拼接 shell 防命令注入！所有子进程调用走 `spawn(cmd, argsArray, {shell:false})`）。
3. **页面内公开结构化数据**：无开放 API 但有服务端渲染 HTML 内嵌 JSON（Next/Nuxt `__NEXT_DATA__`、Schema.org JSON-LD）、公开 RSS/嵌入 iframe 数据接口 → HTTP + 结构化解析（DOM 解析器/JSONPath 提取），不启浏览器，速度快、能耗低、易离线测试。
4. **浏览器会话与自动化**：前三种都不可用时，按 ADR-0013 三级策略用浏览器扩展共享标签（首选交互态）或 PIG 专用 Profile（后台任务）。优先拦截/读取页面自身正常业务请求返回的 JSON 响应（在授权会话内），而非只靠像素点击；DOM 操作要选用稳定语义属性（`role`、label、稳定 `data-*` 属性）而非脆性第 N 层 `div:nth-child`。
5. **通知/OS 原生事件入口**：微信等封闭 IM 无官方开放个人消息 API，现实路径分平台：
   - Windows 桌面：系统通知监听（Windows 通知/通知历史，需用户开启）或桌面通知浮窗读取（依赖 UIAutomation，受版本影响，只读摘要）。
   - Android：系统通知监听服务（`NotificationListenerService`，需用户在系统设置显式授权，原生壳桥接给 PIG）——**这是 Android 上获取微信消息摘要最现实合规的路径**，只读通知栏文本，不破解微信数据库、不 Hook 微信进程（避免封号与安全风险）。
   - 邮件：优先标准 IMAP IDLE / JMAP / Gmail/Graph 官方 API，不用模拟网页登录邮箱。

所有接入目标在落地前都须经过**平台权限与服务条款核验**：理论可抓 ≠ 平台允许或账号无风险。Evolution 在研究报告中必须写明接口性质（官方开放 / 公开网页 / 私有逆向接口）与账号风控风险等级（低风险官方接口 / 中风险非公开网页接口可能触发验证码或限流 / 高风险可能违反 ToS 导致封号）。对高风险途径，默认只给建议并要求用户显式知情批准。

### 2.3 Connector Contract（强制交付，TypeScript 类型定义）

每个 Connector 实现以下契约（TypeScript 接口，输入输出在运行时同时用 JSON Schema / TypeBox 强校验——跨 WASM/进程边界只走 JSON 可序列化数据，不共享内存引用）：

```ts
// ---------- Connector 描述（manifest.connector 字段 + 运行时 describe() 返回） ----------
type ConnectorKind = 'api' | 'browser' | 'cli' | 'os' | 'file' | 'notification' | 'device';
type NetworkDep = 'offline_capable' | 'online_optional' | 'online_only';
type RiskClass = 'read_only' | 'local_write' | 'external_side_effect' | 'irreversible';
type SandboxTier = 'W' | 'P' | 'N'; // ADR-0014

interface ConnectorOperationSpec {
  opId: string;                     // 如 'lectures.search'
  description: string;
  inputSchema: JsonSchema;          // 入参 JSON Schema（draft 2020-12 子集）
  outputSchema: JsonSchema;         // 出参 JSON Schema，结果未知字段允许但须声明
  riskClass: RiskClass;             // 静态基线风险（实际风险由 Policy Engine 叠加动态上下文判定）
  requiredPermissions: string[];    // 如 ['net.fetch:pkuknow.example.edu', 'auth.inject:pku_portal']
  idempotent: boolean;              // 是否幂等（决定重试与分区策略，ADR-0009）
  networkDependency: NetworkDep;
  timeoutMsDefault: number;
  rateLimit?: { maxCalls: number; windowMs: number; burst?: number };
  supportsStreaming?: boolean;
}

interface EventSourceSpec {
  eventSourceId: string;            // 如 'lectures.new'
  eventType: string;                // CloudEvents type，如 'ai.pig.connector.pkuknow.lecture.new'
  payloadSchema: JsonSchema;
  delivery: 'poll' | 'push_callback' | 'subscription'; // poll 给间隔上下限；push_callback 仅本机回环网关
  pollIntervalMs?: { min: number; max: number; default: number };
  resumeSupport: 'cursor' | 'since_time' | 'none';      // 断线后从游标/时间续拉，防漏拉与重拉
  requiredPermissions: string[];
  networkDependency: NetworkDep;
}

interface AuthSpec {
  authType: 'none' | 'api_key' | 'oauth2' | 'password_form' | 'browser_session' | 'cookie_ref';
  credentialSlots: Array<{
    slot: string;                   // 如 'session_cookie'，代码里只用 slot 名
    purpose: string;
    injectMode: 'header' | 'cookie' | 'env' | 'browser_profile'; // 由 Runtime 网关注入，Tier-W 禁直接读明文
  }>;
  oauthConfigRef?: string;          // OAuth2 走标准授权码+PKCE流程，回调绑 127.0.0.1 随机端口
  loginUrlHint?: string;
}

interface ConnectorContractSpec {
  contractVersion: '1.0';
  connectorId: string;              // 反域名风格，如 'ai.pig.community.pkuknow'
  kind: ConnectorKind;
  sandboxTier: SandboxTier;
  platforms: Array<'windows' | 'linux' | 'android-termux' | 'android-native' | 'harmonyos'>;
  unitDependencies: Array<{ unitId: string; versionRange: string }>; // 多 Unit 依赖声明（20.B.8）
  capabilities: string[];           // 注册进 Capability Registry 的能力 ID
  auth: AuthSpec;
  operations: ConnectorOperationSpec[];
  events: EventSourceSpec[];
  errorTaxonomy: Record<string, { retryable: boolean; userActionHint?: string }>; // 统一错误映射
}

// ---------- 运行时调用接口（Runtime Connector Host 执行，模型不直接拿到实例） ----------
interface ConnectorRuntime {
  execute(ctx: CallContext, opId: string, input: unknown): Promise<ConnectorResult>;
  subscribe?(ctx: CallContext, sourceId: string, cursor?: string, emit?: (ev: PigEventEnvelope) => void): Promise<SubscriptionHandle>;
}

interface CallContext {
  callId: string; taskId?: string; sessionId?: string;
  principalToken: string;           // Ed25519 能力令牌（权限衰减链），Runtime 网关验签
  permitTicket: string;             // Policy Engine 签发的 ExecutionPermit（绑定参数哈希，见任务五）
  signal: AbortSignal;              // 取消信号（跨进程转为取消帧）
}

type ConnectorResult =
  | { ok: true; output: unknown; meta?: { fetchedAt: string; sourceUrl?: string; cacheTtlMs?: number; cursor?: string } }
  | { ok: false; error: ConnectorError };

interface ConnectorError {
  code: string;                     // 契约内定义，如 'AUTH_EXPIRED' | 'RATE_LIMITED' | 'SCHEMA_MISMATCH' | 'UPSTREAM_CHANGED' | 'NETWORK_OFFLINE'
  retryable: boolean;
  retryAfterMs?: number;
  messageSafe: string;              // 可安全给模型看的脱敏描述，不含 Cookie/Token
  detailRef?: string;               // 详细原始报文存 Data Core 受控 Object 的引用（排障授权后查看）
}
```

**关键安全点：**
- `messageSafe` 与 `detailRef` 分离：错误详情原文可能含敏感 Cookie/个人信息，统一脱敏后存 Data Core 受限 Object，模型默认只看 `messageSafe` 和脱敏摘要。
- 所有 Connector 返回数据在外部检索包装层标记 `untrustedContent: true`（与任务一 Snapshot 一致），防网页提示注入直接驱动后续工具调用。

### 2.4 Plugin Manifest 与多 Unit 依赖管理（解决 20.B.3 与 20.B.8）

一个插件包可同时携带多个 Unit、Connector、Skill、Workflow 与配置模板（ARCH-005）：

```json
{
  "manifestVersion": "1.0",
  "id": "ai.pig.connector.pkuknow",
  "version": "1.2.3",
  "source": "community",
  "author": { "name": "example", "keyId": "ed25519:9f8e..." },
  "signature": { "alg": "Ed25519", "value": "..." },
  "requires": {
    "runtimeContract": ">=1.0 <2.0",
    "platforms": ["windows", "linux"],
    "units": [{ "id": "pig.unit.html-parser", "range": "^1.4.0", "optional": false }]
  },
  "sandboxTier": "W",
  "permissions": {
    "network": [{ "host": "pkuknow.pku.edu.cn", "ports": [443], "methods": ["GET"] }],
    "data": [{ "namespace": "research/events", "ops": ["object:write"] }],
    "credentials": [],
    "os": []
  },
  "units": [
    { "id": "pkuknow-fetch-unit", "entry": "dist/fetch.wasm", "type": "platform" }
  ],
  "connectors": ["connectors/pkuknow.connector.json"],
  "skills": ["skills/lecture-digest/SKILL.md"],
  "permissionsDigest": "sha256:..." // 规范化权限声明哈希：升级时比对它是否变化，决定是否需要重新授权
}
```

**多 Unit 依赖管理规则（20.B.8）：**
1. 依赖解析器在 Package Manager 中实现：构建插件安装 DAG（插件依赖 Unit 包或声明版本范围的 Unit，Unit 可依赖 Unit——遵守 ARCH-004/3.3 声明依赖与避免循环；若出现循环依赖，拒绝安装并报环路径）。
2. 版本冲突策略：同一 Node 可并存多个兼容版本的**私有 Unit**（装在插件私有目录 `plugins/<pkg>/units/`），Node Shared Unit 要求版本区间满足交集；交集为空时允许隔离双版本并存（进程/沙箱隔离天然支持多版本），只有共享原生全局资源（如单一本地端口、独占设备句柄）的 Unit 强制单版本并由 System 仲裁。
3. 依赖提升（Dedup）与 SBOM：每次安装生成精确锁定清单 `lock.json`（记录每个传递依赖的精确版本 + 文件 SHA-256），保证离线重装与回滚可 100% 重现；生成 SBOM（CycloneDX 或精简 JSON 列表）供安全扫描与已知漏洞匹配。
4. 卸载保护：卸载某 Unit 前检查被哪些已安装插件/Core 引用（反向依赖表），有共享引用时只移除归属关系不删共享文件，防止卸 A 插件搞坏 B 插件。

### 2.5 沙箱与 Host API 能力设计（对应 Tier-W / Tier-P）

**Tier-W（WASM 能力沙箱）具体边界：**
- WASM 实例默认内存上限（如 64~256MB 由 Manifest 声明并经评估，超出即 trap）、CPU 指令执行超时（通过宿主 Fuel/Epoch interruption 机制——原生 Wasmtime 支持 fuel/epoch；在 Node 内若用 JS/WASM 引擎，改为外层 Worker 线程看门狗超时 `terminate()` 强杀线程，**不依赖不可信代码自己让出**）。
- 只暴露白名单 Host Functions（用纯函数式签名传 JSON 字符串/Buffer，宿主做权限和大小校验）：
  - `host_http_request({ url, method, headersNonSecret, bodyRef, credentialSlot? })`：宿主网关检查目标域名/端口是否在 Manifest `permissions.network` 白名单内（防 SSRF 访问内网其他机器或 169.254.169.254 元数据地址！非白名单域名一律拒绝）、检查凭证槽权限，代发请求并做超时/响应大小上限（如默认 10MB）。
  - `host_kv_get/set(key, val)`：仅限该插件私有 KV 命名空间（存内部游标、缓存配置，不放权威业务数据——业务对象写 Data Core）。
  - `host_data_object_write/read`：调 Data Core 接口并过 ACL。
  - `host_log(level, msg)`：脱敏过滤器后写审计/运行日志。
- Tier-W **不授予**直接 TCP socket、原始文件系统任意路径读写、子进程 spawn 权限。需要这三样的连接器必须升 Tier-P 并接受更严格审批。

**Tier-P（子进程沙箱）强化：**
- 用 JSON-RPC 通过 stdio/本地命名管道与宿主通信（对齐 MCP stdio 传输习惯，但外层再包 PIG 权限与配额网关——Connector 子进程不直接对模型暴露工具列表，统一经 PIG Connector Host 转发并记录审计）。
- 环境变量白名单注入（只给 PATH、临时目录和必要的受控 `credentialRef` 句柄；**绝不把整个宿主环境变量 `process.env` 原样继承给第三方插件子进程**，防泄露其他插件或系统 Key）。OAuth Token 若必须给 CLI 工具，用短期访问令牌且作用域最小化。
- 工作目录限定在插件私有沙箱目录，敏感目录访问由网关文件 API 代理。

### 2.6 插件生命周期完整状态机（对齐 v1.2 5.4 并落实门禁条件）

```
发现/生成
  → [G1 包完整性校验] Manifest 解析 + 签名验签 + checksums 哈希核对 + SBOM 生成
  → [G2 依赖解析] Unit/Runtime 版本范围求解、循环依赖检测、平台兼容性检查
  → [G3 静态分析] 源码/依赖已知漏洞扫描、危险 API 模式检查（eval/动态 Function/child_process 裸调/混淆代码比例）、
                  权限声明与实际代码调用面一致性核对（声明无网络但代码含 socket 直连 → 拒绝或要求人工审查）
  → [G4 隔离测试] 在临时沙箱跑契约测试 + 录制回放测试 + 模糊测试（异常输入/超大响应/超时）+ 资源泄漏检查
  → [G5 权限审查] 计算 permissionsDigest 与用户已授权白名单的差集，定风险档
  → [G6 评估与策略判断]
        • 差集 ⊆ 用户自动安装白名单 且 通过 G1~G4 → 自动批准安装
        • 否则 → 向用户展示人类可读权限差异说明（不只给权限代码名：“新增：读取你的校园统一认证登录态”）→ 用户批准/拒绝
  → [G7 安装] 写入 versions/<version>/ 目录，lock.json 固化，Capability Registry 注册能力（但置 unverified_active 前的灰度状态）
  → [G8 运行时加载与灰度] 首次加载自检 → 健康观察窗口（默认前 10 次调用或 30 分钟）
  → [G9 监控与闭环] 成功率/错误码分布/延迟/Schema 失败率监控 → 正常：转正；
                   劣化：Evolution 诊断（2.7）→ 修复版走 G3~G6 增量审查 / 自动回滚上一版本
```

**插件权限变化重审实现**：`permissionsDigest` 由规范化后的权限列表计算哈希。任何升级若 `permissionsDigest` 与当前已授权版本不同，或所需凭据槽新增，一律重走 G6 审批（即使用户之前勾选了“自动更新此插件”也暂停自动更新，等待确认）。

### 2.7 接口失效检测、自动回归测试与自修复（20.B.5 / 20.B.6 / 20.B.9 / 20.B.10）

**失效与异常信号采集（运行期被动 + 定时主动探针）：**
- 被动指标（按滚动窗口统计，默认窗口 20 次调用或 1 小时）：成功率、错误码分布（`AUTH_EXPIRED` vs `SCHEMA_MISMATCH` vs `UPSTREAM_CHANGED`）、Schema 校验失败率、空结果率（原本有数据的列表解析出 0 条——网页改版最常见的特征！）、P50/P95 延迟。
- 主动合成探针（Synthetic Canary）：对只读 Connector 定时（如每天一次，或用户打开相关功能前）跑一次“金标准查询”（预期能返回 ≥1 条已知特征数据），与真实用户调用隔离。主动探针计入能源预算，仅在设备在线且非低电状态时跑。

**三级响应：**
1. **L1 确定性运维自愈（不调 LLM）**：
   - `401/403` 或跳登录页 → 标记凭据/会话失效，暂停连续重试（防触发账号风控锁定），通知用户“需要重新登录一次”（带一键打开 PIG Profile 登录窗口的链接）；OAuth 则先尝试用 Refresh Token 刷新（带并发去重单飞锁，防 10 个并发请求同时刷爆 refresh token）。
   - `429` 或限流 → 严格按 `Retry-After` 或指数退避+抖动退避，触发全局对该域名请求速率限制（熔断器半开试探）。
   - `NETWORK_OFFLINE` → 直接返回离线错误码交给上层离线降级，不进入重试风暴。
2. **L2 影子测试 + 自动小修（Evolution 主导，限低风险只读）**：
   - 当 Schema 失败率/空结果率超阈值（如窗口内 ≥30% 且样本 ≥10 次）且 Connector 为只读 → 触发 Evolution 诊断任务（受能源/成本预算限制）。
   - 拉取最新页面（只读 GET），与录制夹具对比 DOM 结构变化 → 模型生成新的解析规则/选择器补丁（**只改解析配置或纯解析函数，不改权限声明与网络白名单**——若修复需要新增权限或域名，直接跳到用户审批）。
   - **回归验证**：补丁必须在原脱敏录制集 + 新抓取的真实样本集上同时通过 Schema 校验与“关键字段非空率 ≥ 基线”断言；再跑 **shadow mode（影子双跑）** 3~10 次只读调用（新旧逻辑并行跑，只返回旧逻辑结果给用户，记录差异率）→ 新逻辑输出稳定后与旧逻辑差异符合预期（如目标字段恢复非空），才允许替换。
   - 自动安装边界：因只改解析逻辑且 `permissionsDigest` 不变、属于同一 minor 内的 patch 版本（如 `1.2.3 → 1.2.4`），在 ADR-0015 白名单内可自动热替换；解析器有状态配置则更新包配置版本号。
3. **L3 回滚与熔断（20.B.10 保证可恢复）**：
   - 每次自动更新前记录 `previousStableVersion`；更新后进入观察期。
   - 若新版本错误率比基线高出阈值（如基线 <2%，新版 >20%）或连续崩溃 3 次 → Package Manager **原子切回 `previousStableVersion` 目录**，写入 `autoUpdateHold` 标记（该版本不再自动安装，直到人工或新版解决），发事件通知用户与 Evolution Core。
   - 卸载/损坏兜底：插件文件损坏时可按本地缓存的签名包或离线导出包（`.pigpkg` + lock.json）离线重装；支持“导出已安装插件与脱敏配置”为备份包（不含 Vault 明文秘密，凭据只导出引用占位，换机后需用户重新授权绑定凭据——安全设计）。

**来源验证（20.B.7）补充说明**：Ed25519 签名 + Registry 公钥连续性只能证明“包确实来自持有某私钥的作者、未被篡改”，**不能证明作者身份本身可信或代码无恶意**。所以还要叠加：作者声誉元数据（注册时长、历史包、下载量仅作参考不做硬门槛）、社区报告与人工举报下架通道、恶意包撤销列表（本地安全更新时拉取 `revokedPackages` 哈希列表，命中已安装包立即禁用加载并告警用户，**不等用户手动卸载**）。代码隔离沙箱（Tier-W）是最后一道防线，不能信任签名就完全放行权限。

---

## 3. 完整接入示例：PKUKnow 讲座源 Connector（从研究生成到运维回滚）

场景映射：原始场景“PKUKnow 讲座推荐”“推荐冷原子讲座”依赖讲座信息源。以下展示 Evolution Core 如何交付并长期维护 `pkuknow` Connector（具体目标网址与页面结构在部署时以真实站点核验为准，下文域名与字段为示例占位，接口契约与流程为可执行设计）。

### 3.1 第一步：研究与方案报告（Evolution Core）

1. **输入**：用户说“我想自动关注 PKUKnow 上冷原子和物理相关的讲座并推荐给我”。
2. **检索与接口研究**：Evolution 先在 Plugin Registry 搜是否已有 `pkuknow` Connector（有且健康则直接推荐安装，不重复造轮子）。若无，启动接口研究任务（只读探测，遵守 robots 与频率限制）：
   - 探测目标站点是否有 RSS/Atom、公开 JSON 列表接口或页面内嵌结构化 JSON。
   - 输出 `ResearchReport`：选定方案 `http_structured`（HTTP GET 列表页 + JSON-LD/内嵌 JSON 提取，DOM 选择器兜底；无需登录或仅需公开访问；`networkDependency: 'online_only'`；单次拉取 < 1MB，能耗极低）。
   - 若某部分详情页必须登录校园账号 → 拆分权限：`lectures.list` / `lectures.getPublicDetail` 无需凭据；`lectures.getFullDetail` 需 `browser_session`（或统一认证 Cookie 注入）→ **标为中风险权限，必须用户批准**。
3. **与 Search Core / Data Core 边界**：Connector 只负责“把 PKUKnow 原始讲座抓下来并转成标准结构 + 存 Data Core 原始 HTML/JSON Object + 产出新讲座事件”；排序、推荐和匹配用户兴趣由 **Search Core + Analysis + Memory Core** 做（Connector 不内嵌用户画像逻辑，符合 v1.2 6.1）。

### 3.2 第二步：生成的包内容

```
pkuknow-connector-1.0.0.pigpkg
├── manifest.json
├── checksums.json                  # 所有文件 SHA-256，签名覆盖
├── connectors/pkuknow.connector.json
├── dist/index.wasm                 # Tier-W 沙箱模块（含 HTML/JSON 解析器，纯计算）
├── skills/lecture-interest-match/SKILL.md   # 附带 Skill：如何根据 Memory 兴趣标签解读讲座（纯提示型）
├── tests/
│   ├── contract.spec.json          # 契约测试用例（输入/输出 Schema）
│   └── fixtures/                   # 脱敏录制的列表页 HTML 与期望解析结果（至少 3 个样本：正常/含空摘要/分页）
└── sbom.json
```

`pkuknow.connector.json` 关键内容：

```json
{
  "contractVersion": "1.0",
  "connectorId": "ai.pig.connector.pkuknow",
  "kind": "api",
  "sandboxTier": "W",
  "platforms": ["windows", "linux", "android-termux"],
  "unitDependencies": [],
  "capabilities": ["campus.lectures.search", "campus.lectures.subscribe_new"],
  "auth": {
    "authType": "none",
    "credentialSlots": []
  },
  "operations": [
    {
      "opId": "lectures.list",
      "description": "拉取近期讲座列表，支持关键词过滤与页码游标",
      "inputSchema": {
        "type": "object",
        "properties": {
          "keyword": { "type": "string", "maxLength": 100 },
          "pageCursor": { "type": "string", "maxLength": 200 },
          "limit": { "type": "integer", "minimum": 1, "maximum": 50, "default": 20 }
        },
        "additionalProperties": false
      },
      "outputSchema": {
        "type": "object",
        "required": ["items"],
        "properties": {
          "items": {
            "type": "array",
            "items": {
              "type": "object",
              "required": ["externalId", "title", "sourceUrl", "rawObjectRef"],
              "properties": {
                "externalId": { "type": "string" },
                "title": { "type": "string" },
                "speaker": { "type": "string" },
                "startTime": { "type": "string", "format": "date-time" },
                "venue": { "type": "string" },
                "abstract": { "type": "string" },
                "sourceUrl": { "type": "string", "format": "uri" },
                "rawObjectRef": { "type": "string" }
              }
            }
          },
          "nextCursor": { "type": "string" }
        }
      },
      "riskClass": "read_only",
      "requiredPermissions": ["net.fetch:pkuknow.pku.edu.cn"],
      "idempotent": true,
      "networkDependency": "online_only",
      "timeoutMsDefault": 15000,
      "rateLimit": { "maxCalls": 6, "windowMs": 60000, "burst": 2 }
    }
  ],
  "events": [
    {
      "eventSourceId": "lectures.new",
      "eventType": "ai.pig.connector.pkuknow.lecture.new",
      "payloadSchema": { "type": "object", "required": ["externalId", "title", "sourceUrl"] },
      "delivery": "poll",
      "pollIntervalMs": { "min": 1800000, "max": 21600000, "default": 7200000 },
      "resumeSupport": "cursor",
      "requiredPermissions": ["net.fetch:pkuknow.pku.edu.cn"],
      "networkDependency": "online_only"
    }
  ],
  "errorTaxonomy": {
    "NETWORK_OFFLINE": { "retryable": false, "userActionHint": "当前网络不可用，讲座更新将在联网后恢复" },
    "RATE_LIMITED": { "retryable": true },
    "AUTH_EXPIRED": { "retryable": false },
    "UPSTREAM_CHANGED": { "retryable": false }
  }
}
```

包权限最小化展示：因为只读公开讲座列表，`sandboxTier: "W"`，权限只有单个域名 443 端口 GET 与往 `research/events` Namespace 写抓取快照的 Data Core Object 权限（`manifest.json` 里 `data` 声明），**不申请本地文件系统权限、不申请凭据、不申请 Cookie**。

### 3.3 第三步：契约测试与隔离测试（离线可跑）

`tests/contract.spec.json` 示例断言：
- 用 `fixtures/list_page_1.html` 喂给沙箱解析器（测试模式拦截 HTTP Host 调用，直接返回录制字节）→ 输出必须通过 `outputSchema` 校验。
- 每个返回 `item` 的 `externalId`、`title`、`sourceUrl` 非空；`startTime` 若存在须能解析为合法 ISO 时间（解析失败保留原始字符串到 `attrs.rawTimeText` 而不伪造日期）。
- 重复运行相同输入产生完全相同的 `externalId` 集合（`externalId` 用站点活动唯一 ID 或 `sha256(canonicalUrl)` 稳定生成，不能用每次随机 UUID——否则每次轮询都把旧讲座当新讲座推送！）。
- 分页游标 `nextCursor` 连续翻页无死循环（游标去重集检查）。
- 异常测试：返回 404/500、HTML 为空页/登录跳转页、10MB 超大响应、非预期 Content-Type → 返回结构化 `ConnectorError`（如 `UPSTREAM_CHANGED` 或 `RATE_LIMITED`），**不允许解析器崩溃导致宿主 Wasm 异常未捕获**。
- 静态扫描确认 WASM 导入表只包含声明的 `host_http_request`、`host_data_object_write`、`host_log` 和私有 `kv`，无其他未声明 Host 能力。

### 3.4 第四步：安装、运行与推荐闭环

1. **权限审查结果**：权限完全落在用户预设的“校园公开只读信息源”自动安装白名单内 → **自动安装**（若用户白名单未含此域名，则弹一次简洁确认：“安装 PKUKnow 讲座读取插件：只访问 pkuknow 域名公开讲座列表，保存公开讲座条目到 Data Core，不读取账号密码。允许？”）。
2. **入库与事件去重**：
   - 每次拉取列表，原始 HTML 作为 Data Core Object 存入 `research/events`（内容哈希寻址，未变化则复用已有 Object 不重复存盘）。
   - 结构化讲座作为 Data Core 的结构化知识对象（`kind='event'`）按 `externalId` 更新元数据与版本，同时建立 FTS/向量派生索引（Search Core 可直接检索）。
   - 对比上次游标（`kv` 存的 `lastSeenExternalIds`），仅对新出现的 `externalId` 发出 `ai.pig.connector.pkuknow.lecture.new` CloudEvents 事件到 Event System。事件 `id` 设为 `lecture-{externalId}-firstseen`（确定性事件 ID，恢复重拉也幂等去重！）。
3. **推荐执行链**：Routine Core 每 2 小时触发或订阅新讲座事件 → Agent Core 建任务 → Context Manager 从 Memory Core 拉取 `subject=user` 的 `INTERESTED_IN`（冷原子物理、量子光学等 `confirmed` + 带标注的 `provisional`）+ 从 Routine 拉用户空闲日程 → Search Core 在最新讲座 Object 中做语义/关键词检索 → Analysis/Agent 筛选生成推荐理由（引用每条讲座 Data Core Object 链接，保证来源可溯）→ Display Core 投送到当前设备/浮窗。全程权限链用任务五的衰减能力令牌传递。

### 3.5 第五步：失效自修复与回滚演示（验收剧本）

- **剧本 A（页面小改版自动修复）**：某天上游把讲座标题 CSS 类名从 `.talk-title` 改成 `.lecture-title`，导致 10 次拉取解析出 `title` 为空的比例超 30%。
  - 监控系统触发 `ConnectorDegraded` 事件 → Evolution 拉起诊断（先确认电量与模型额度预算允许）。
  - 生成仅修改解析映射的新版本 `1.0.1`，`permissionsDigest` 不变。
  - 自动在旧录制夹具 + 新页面样本上跑测试通过，再做 3 次影子只读请求双跑对比成功 → 按白名单自动原子安装 `1.0.1` 并切换。
  - 观察 10 次真实拉取成功率恢复 100%，健康状态恢复 `healthy`。
- **剧本 B（修复反而弄坏自动回滚）**：假设自动更新的 `1.0.2` 把日期时区解析错了或引发了大量 Schema 错误（错误率 >20%）→ 观察期内触发 `RollbackTriggered` → Package Manager 在 1 秒内把软链接/入口指针切回 `1.0.1` 目录 → 能力恢复可用 → 写 `autoUpdateHold` 阻止再次自动装上坏版本 → 推送一条简洁通知告知用户“PKUKnow 插件自动更新出现异常，已自动退回稳定版 1.0.1，功能正常”。

---

## 4. 20.B 十问闭合对照

1. **插件生成如何研究未知接口？** 2.2 决策树（官方 API/RSS/ICS → 官方 CLI `--json` → 页面公开内嵌 JSON/DOM → 授权浏览器会话网络观察与语义定位），外加风险与 ToS 标注。
2. **官方 API 不可用时如何选择适配方式？** 按稳定性与能耗优先级降档；同时受用户权限与平台合规约束（移动端通知用 `NotificationListenerService` 而非破解 App）。
3. **Connector Manifest 如何定义？** 2.3 `ConnectorContractSpec` + 2.4 `manifest.json`（分离连接契约与包分发描述，`permissionsDigest` 支持升级权限差分）。
4. **如何安全地使用浏览器登录状态？** ADR-0013 三级策略：扩展显式选 tab 共享（不导 Cookie）> PIG 专用隔离 Profile persistent context > 禁拷 Cookie/禁裸露调试端口。
5. **外部服务变更如何发现？** 滚动窗口被动指标（Schema 失败、空结果率、401/429）+ 定时金标准合成探针（2.7 节）。
6. **如何自动进行回归测试？** 脱敏录制回放夹具 + 输出 Schema 与业务不变量断言 + 新旧版本 shadow 双跑对比（3.3 与 2.7 节）。
7. **社区插件如何验证来源？** 包 Ed25519 签名 + 文件哈希清单 + 发布者 keyid 连续性 TOFU（换钥强制重审）+ 官方公钥钉扎 + 恶意包撤销列表快速禁用；并明确签名≠代码无恶意（ADR-0015、2.7 节）。
8. **多 Unit 插件怎样管理依赖？** 声明版本范围、DAG 解析防环、私有 Unit 多版本隔离并存、共享 Unit 区间求交、`lock.json` 精确锁定与 SBOM、卸载反向引用检查（2.4 节）。
9. **如何自动修复失效 Connector？** L1 确定性自愈（token 单飞刷新、退避限流）→ L2 只读低风险解析补丁自动生成 + 双集测试 + shadow 验证自动小版本更新（`permissionsDigest` 不变）→ L3 失败回滚；需新权限或凭据时强制转人工（2.7 节）。
10. **如何确保更新失败可以恢复？** 版本独立目录原子指针切换、保留最近 3 个版本与 `lock.json`、崩溃/错误率超阈自动切回 `previousStableVersion` + `autoUpdateHold` 防震荡、离线 `.pigpkg` 备份重装（2.6、2.7 节）。

---

## 5. 待议事项

1. **外部公共 Plugin Registry 的运维主体与托管形态**：首期可用“中心化静态索引仓库（如 Git 仓库或对象存储托管 JSON 索引 + `.pigpkg` 下载）+ 签名验证”起步，不必一上来建带账号体系的后端服务；长期社区化后再评估服务端动态检索与举报流程。
2. **WASM 运行时引擎选型**：Node 内置 WebAssembly 支持标准模块，但 Fuel/epoch 抢占式 CPU 限制在纯 Node WebAssembly API 下不可用（需外层 Worker 线程超时强杀）；若使用 Wasmtime 原生绑定或 Extism（需注意各平台原生二进制分发与移动端兼容性），须实测 Windows/Linux/Android 安装包体积与启动开销。Task 8/实现前做一次 POC 基准。
3. **Playwright Extension 方案的产品化细节**：自建轻量浏览器扩展（Manifest V3）用于显式共享 tab 的调试协议桥接与原生消息通信（native messaging host），需验证 MV3 下保持长连接与原生宿主进程保活机制。
4. **微信公众号/群消息等更多封闭源的边界**：Android 通知监听可拿到通知栏文本，但长消息折叠、图片消息、历史消息回溯拿不到；Windows 微信新版本桌面通知可读性需实测。在场景覆盖矩阵中按“部分可达”标注。
5. **用户自动安装白名单的具体默认项**：哪些域名/权限默认允许静默安装（建议默认白名单为空或仅含官方签名的只读公开数据源插件，首次需用户点一次“允许此类自动安装”）。

---

## 6. 不能确认的技术限制

1. **网站反爬、验证码与风控不可绕过的硬约束**：学校统一认证、ChatGPT 网页版等常有 Cloudflare/滑块验证码/设备指纹校验。PIG 不承诺自动绕过验证码——遇到验证码必须中断并请求用户手动完成（`AUTH_REQUIRED` / `USER_INTERACTION_REQUIRED` 状态），继续自动重试反而会导致 IP 封禁或账号封禁。
2. **浏览器 DOM 与前端框架随时可能变化**：即使语义选择器 + 自动修复闭环，也无法保证上游大幅改版（如整站换成纯 Canvas 渲染或强混淆 Shadow DOM）时自动生成器 100% 修好。此时必须诚实降级为“Connector 失效，等待人工或新方案”，保留上次已入库的历史数据可读。
3. **非公开接口的法律与服务条款风险**：调用网站前端私有 JSON 接口（即使不破解登录）在某些服务条款下不被允许；Evolution 只能提示风险并交用户决定，不能替用户判断法律后果。
4. **WASM 沙箱不能防御宿主 API 滥用**：沙箱只能挡住“直接访问文件系统和内存”，挡不住插件通过你允许的 `host_http_request` 域名把已授权读取的数据发出去（如果白名单域名本身有公开提交接口）。因此数据流权限（Data Flow）与目标域名白名单必须收紧，不能只靠 WASM 隔离。
5. **第三方依赖原生二进制在 Termux 的编译问题**：很多 npm 包带 prebuild 二进制只发 glibc Android/Linux 版或根本不发 Android ARM64 版，Termux 用 bionic libc——`Tier-P` 依赖原生模块的插件在 Termux 上可能需要源码编译甚至无法编译。因此 `Platform Profile` 必须标清 `libc: bionic` 环境，`requires.platforms` 声明 `android-termux` 必须经过真机或 CI 容器实测。

---

## 7. 实现依赖

- Runtime Unit Loader 与 Worker/子进程隔离执行器、Host Function 桥（任务三实现的前置核心）。
- Credential Vault（依赖 Windows DPAPI / Linux Secret Service（libsecret）/ Android Keystore 的轻量原生桥或 CLI 调用；Linux 无桌面密钥环环境（如纯服务器/Termux）需降级方案：本地口令派生密钥（Argon2id）加密保险库文件并提示安全性差异）。
- Data Core 最小 Object 存取与哈希寻址（存抓取原文与备份包）。
- Capability Registry 注册与查询接口（与任务四统一 Contract 对齐）。
- Policy Engine 接口与 ExecutionPermit 验签（任务五；在其完成前用本地白名单 stub，但接口签名保持兼容）。
- Playwright（`playwright-core` npm 包，避免自动下载所有浏览器而用系统已装 Edge/Chrome channel）与自建 MV3 扩展（用于方案 1 浏览器扩展标签共享）。
- Ed25519 签名验签：Node 原生 `crypto.sign`/`crypto.verify`（全平台内置支持，无需额外依赖）。

---

## 8. 验收方法

1. **契约测试（CI 自动）**：所有内置/生成 Connector 必须通过通用测试套件：Manifest JSON Schema 校验、每个 operation 的 input/output Schema 校验、权限声明最小性检查（静态导入表与实际 Host 调用均在 `requiredPermissions` 内）、错误码枚举完整性、脱敏夹具回放 100% 通过。
2. **沙箱逃逸与越权拦截测试**：
   - 编写一个故意作恶的测试 Connector（请求 `http://169.254.169.254/latest/meta-data` 云元数据、请求未声明域名 `evil.example.com`、尝试读宿主 `process.env`、尝试无限循环计算）→ 前两者被 Host HTTP 网关按域名白名单拒绝；`process.env` 在 WASM 沙箱中根本不存在；无限循环在超时阈值（如 5s）内被 Worker `terminate()` 终止，主 Runtime 与其他 Connector 不受影响。
   - 子进程插件测试：继承环境变量中不含宿主密钥变量（检查白名单外 env 为空）。
3. **权限变化重审测试**：构造插件从 `1.0.0`（只读公开数据）升到 `1.1.0`（新增写本地目录权限）→ 尽管用户已开启“自动更新”，更新仍停在待批准状态，`permissionsDigest` 差分报告准确列出新增权限。
4. **原子更新与自动回滚测试**：连续安装 v1.0.0 → 模拟升级到注入错误的 v1.0.1（或让 v1.0.1 触发崩溃 3 次/Schema 错误率超标）→ 验证系统自动切回 v1.0.1 前的稳定版、读取能力不中断（旧版本目录在切换前不删）、`autoUpdateHold` 生效不再次自动装回坏版本。
5. **浏览器登录态安全测试**：扩展共享模式下，确认 PIG 只能访问用户勾选授权的标签（未授权标签的 `document.title`/DOM 不可达）；授权 TTL 到期后连接自动断开；本地磁盘无明文 Cookie 导出文件。
6. **完整示例端到端验收（PKUKnow）**：用本地 Mock 服务器模拟 PKUKnow 列表页（可动态切换正常版/改版/故障版）：
   - 安装 Connector → 首轮 `lectures.list` 返回标准结构并存 Data Core 原文 Object → 首轮只对新讲座发事件，重拉不重复发事件（确定性事件 ID + cursor 生效）。
   - 切换 Mock 页面类名模拟改版 → 系统在阈值时间内识别 `UPSTREAM_CHANGED`、跑夹具回归、生成补丁并在 Mock 上恢复正确解析（或在保守模式下提交用户确认后修复）。
   - 断开 Mock 网络模拟离线 → 返回 `NETWORK_OFFLINE` 且上层离线预检识别该 Connector 为 `online_only` 不派离线保障任务，已入库讲座在 Data Core 仍可本地查询（离线降级有效）。
