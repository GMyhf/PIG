> **历史存档说明（2026-12-27）**：本文件为 v1.3 架构修订存档。v1.3 的有效修订内容已与 v1.2 及 `ADR-0001~0044` 合并为根目录唯一权威计划书 **[`PLAN.md`](../PLAN.md)**，后续执行与验收请以根目录 `PLAN.md` 和 `README.md` 为准。

# PIG — Personal Intelligence Grid 总体架构（v1.3 修订稿）

**版本：** v1.3
**更新日期：** 2026 年 12 月 23 日
**基线：** 《PIG 完整总体计划书与后续设计交接文档 v1.2》
**修订性质：** 继承全部已确认架构决策，整合任务一~七专项设计、38 项 ADR 与 15 个原始场景验证后的完整总体架构版本
**配套交付物：** 本目录下 7 份专项设计文档、《PIG 架构决策记录 ADR》（ADR-0001~0039）及平台核查底稿

---

# 阅读与决策状态说明

本版严格区分三种状态（修订 v1.2 中的“推荐/待议”用语，使后续实现者一目了然）：

- **已确认**：用户明确确认（包括 v1.2 已确定/设计目标，以及本轮对话中用户直接拍板的 Q/C 选择与自定义原则）。不得由实现智能体擅自更改。
- **推荐基线（自动代定，可推翻）**：在用户授权“自动决策推进”后，由设计智能体按开放优先、离线优先、不随意增 Core 等原则代定的方案。已写入 ADR-0012~0038 并给出理由，用户推翻任意一条只需指出编号，通过新 ADR 修订，不影响其他未冲突设计。
- **待议 / 外部待填**：仍需真机 POC 数据、平台 SDK 验证或用户提供现实参数的事项（集中见第 20 部分与 `U-01~U-06`）。

---

# 第一部分：项目愿景与设计目标

## 1.1 PIG 是什么（继承不变）

PIG 是一个跨设备、模块化、开放式、可持续演进的个人智能环境。由多个独立设备节点（Node）、领域能力模块（Core）、可组合执行组件（Unit）、数据资源、外部应用连接器（Connector）与智能体组成，通过统一能力接口形成个人智能网络。

PIG 长期统一：多设备算力、AI 模型/订阅、个人文件/记忆/技能、智能体与任务、外部应用/CLI 自动化、跨设备交互展示、日程与主动服务、开放插件生态与自我演进、多设备电力与续航分配。

最终让 PIG 在授权范围内理解环境、记住重要信息、选择合适设备与工具、主动完成任务并持续扩展能力。

## 1.2 核心设计原则（继承 9 条并落实工程含义）

原子化与模块化、跨设备协作、高度可定制、开放生态、自我演进、离线优先、能源感知、用户控制、场景驱动——全部保留。工程补充三条已验证的落地纪律：

1. **权威与索引分离**：任何可派生数据（向量、全文索引、摘要 sidecar）损坏后都必须能从权威数据重建（Memory、Data Core 统一遵守）。
2. **读写开销对称性设计（读快写稳）**：面向用户交互的读路径（检索上下文、组装 Snapshot、调度常规任务）默认零额外 LLM 同步调用（保证毫秒~百毫秒级响应、低能耗、离线可用）；LLM 重活放在异步后台整理、预下载或仅冲突例外权衡时做。
3. **冲突不静默覆盖、推测不冒充事实、权限不靠 AI 放行**：这三条分别由 Memory/Data 状态机、provisional 机制、Policy Engine + 参数哈希执行票在代码层硬保证。

## 1.3 非目标（继承并补充一条）

保留 v1.2 全部非目标。补充：**不承诺活进程跨 OS/跨架构热迁移（L3），不承诺破解封闭应用沙箱与绕过网站验证码/风控**。

---

# 第二部分：总体架构与核心概念

## 2.1 核心概念（在 v1.2 表基础上扩充）

| 名称 | 定义 | 状态 |
|---|---|---|
| Grid / Node / Runtime / Core / Core Instance / Unit / Plugin | 同 v1.2：Grid 网络；Node 独立运行实体；Runtime 执行环境；Core Grid 级逻辑领域子系统；Core Instance 某 Node 上的实例；Unit 具体能力组件；Plugin 分发安装包 | 已确认（继承） |
| Namespace | 数据管理、权限继承与权威元数据边界；由特定 Node（带任期 `epoch`）托管权威索引 | 已确认 |
| Object | 统一数据对象逻辑外壳（稳定 `objectId` 身份），物理载体为不可变字节 `blob` 或领域 SQLite `record_set` | 已确认（DATA-005）+ 推荐细化 |
| ObjectRef | 数据引用：`pig://<ns>/<objectId>`（Floating）或 `pig://<ns>/<objectId>@<versionId>`（Pinned）；Floating 使用时返回 `resolvedVersion` | 推荐基线（ADR-0029） |
| Capability | 可发现、描述、调用的能力，注册进 Capability Registry（含 JSON Schema 输入输出、网络依赖、权限声明） | 推荐基线（ADR-0017/0020 关联） |
| Connector | 接入外部服务的标准化插件组件，遵循 `ConnectorContract`，由 Runtime Connector Host 执行 | 推荐基线 |
| Credential Vault | Runtime 横向凭据保险库（非 Core），用 OS 密钥保护凭据，按 `credentialRef` 代理注入秘密 | 推荐基线（ADR-0012/0026） |
| ContextAnchor | 跨设备环境关联锚点（同一文档 Object/课程/项目 ID 生成稳定锚 ID），把多台设备上发生的情境串起来 | 已确认（任务一 C3） |
| ContextSnapshot | 面向特定任务与目标模型冻结的上下文包（含各条目引用版本、哈希、权限票号、预算实耗与缺失来源说明） | 已确认方向 |
| MemoryItem | 长期记忆权威原子条目（结构化元数据 + 完整陈述 `body` + 可选 1:1 `memory_edges` 三元组） | 已确认（ADR-0002/0003） |
| PowerSnapshot | 统一电源状态快照（含逐字段精度标记 `measured/estimated/unknown` 与过期时间） | 推荐基线（ADR-0007） |
| ExecutionPermit | Policy Engine 签发的参数哈希绑定执行票（绑定规范化参数 SHA-256、次数、有效期与受众） | 推荐基线（ADR-0024） |
| Lease / fencingToken | 任务执行租约与单调递增围栏令牌（防分区双跑、迁移双跑与旧权威写入） | 已确认方向（ADR-0009）+ 推荐细化 |

## 2.2 多层逻辑结构与四层通信视图

场景层 / 能力层 / 领域架构层（Core、Agent、Plugin、Data）/ 运行平台层（Grid、Node、Runtime、OS）/ 资源能源层 / 验证层——沿用 v1.2 2.2。

通信按四层组织（ADR-0017）：
- **L0 Node 内部**：内存/Worker 消息桥，仍过统一 `CapabilityGateway`（权限、Schema、超时、审计）。
- **L1 本机跨进程 IPC**：Named Pipe（Windows）/ Unix Domain Socket（Linux、Termux），长度前缀帧。
- **L2 Grid 跨 Node**：HTTPS（HTTP/2）`POST /v1/rpc/{method}` + SSE `/v1/stream/{method}`，节点 Ed25519 身份 TLS 与挑战认证，每跳本地验票。单消息内联上限默认 256KB，大对象走 Data Core `ObjectRef` 分块拉取。
- **L3 外部协议边界**：MCP、A2A、AG-UI 通过 Protocol Adapter 转 PIG Contract。

## 2.3 Grid、Node、Core 与三种部署模式

Node 独立（Runtime、配置、实例、任务环境、存储、权限、能源、日志、离线能力独立）；Core 跨 Node 逻辑领域，可有多个实例；Node 离线不拖垮其他 Node，唯一实例所在 Node 离线时该能力允许暂不可用并如实报告（不伪装在线）。

部署模式保留 Local、Federated、Replicated（初期 Local 与 Federated 重点，Replicated 数据层按 Namespace 副本策略先支持，Core 实例自动故障转移按 Deployment Policy 逐步增强）。Deployment Policy 八字段（Placement、Instance Count、Preferred Node、Failover、Replication、Resource Limit、Energy Policy、Offline Policy）保留，Agent 只提建议，越权改资源/权限必须经 Policy 审批。

---

# 第三部分：Node、Core、Unit 与 Plugin

## 3.1 职责分界（继承 + Package Manager 定位）

Core 负责领域模型、公共接口、策略、协调 Unit、领域权威状态；Unit 负责具体实现、接口、依赖与 Runtime/权限声明、必要内部运行状态。Node 级 **Package Manager**（Runtime 内置组件，非 Core）负责 `.pigpkg` 下载验签、解压原子目录切换、版本 `lock.json` 依赖解析与回滚目录管理——Core 和 Evolution 不直接操作压缩包文件。

## 3.2 Unit 共享与约束

Core Private / Node Shared / Grid Shared 混合归属保留。约束沿用 v1.2 3.3 七条（Unit 不直接访问其他 Core 内部实现、Core 走公开接口与事件契约、依赖显式声明防循环、领域权威数据归 Core 等）。执行隔离分三档（ADR-0014）：Tier-W WASM 能力沙箱（默认不可信代码，只开放声明的 Host Function）、Tier-P 子进程隔离（高权限 CLI/浏览器驱动）、Tier-N 官方审计原生 Unit。Node `vm` 不作安全沙箱。

## 3.3 Plugin 与 Unit 关系

Plugin 为分发单元，可含多个 Unit、Connector 契约、Skill（`SKILL.md`+资源）、Workflow、配置模板与测试夹具；分发与版本管理归 Plugin Registry / Package Manager；Skill 安装后也走 Plugin 包分发（ADR-0001）。

---

# 第四部分：Core 体系与职责（闭合 20.G 边界问题，含职责表与依赖图）

## 4.1 Core 总表与部署形态（v1.3 定稿）

| Core | 领域职责 | 不管的事 | 初期部署建议 | 状态 |
|---|---|---|---|---|
| **Setup Core** | 安装、初始化、引导、自启动、环境检查（Termux/Termux:API 签名一致性引导、ADB 保活配置引导） | 运行期权限审批（Policy） | 每 Node 按需安装（Runtime 自带基础引导） | 继承 |
| **Remote Core** | 网络组网、节点发现、配对（SAS 码）、可达端点管理、Tailscale 检测引导、连接地址簿 | 业务数据语义 | 各 Node Runtime 内置/轻量实例 | 继承 |
| **Provider Core** | AI 服务商、模型目录、订阅/额度/费用统计、Provider 健康、模型选择与 Fallback 路由策略（内置路由模块） | 凭据明文保管（在 Vault）、外部应用账号 | 联网主力 Node 或每 Node 本地缓存配置；初期不拆 Router Core（ADR-0035） | 继承 + ADR-0035 |
| **Calc Core** | 计算能力发现、任务算力匹配、执行位置选择、计算任务启停/迁移协调 | 决定电量能不能用（Energy 给约束） | 参与调度的 Node 本地实例协作；Grid 级协调可跑常开节点 | 继承 |
| **Energy Core** | 汇总 PowerSnapshot、维护能源预算账本与红线、能源模式与软/硬约束输出 | 直接决定把任务放哪（Calc 决定） | **每 Node 本地必须有实例/自治模块**（离线保护必需），Grid 级协调为其上的汇总角色 | 已确认（ENERGY-001） |
| **Agent Core** | Agent 角色与生命周期、任务分派、委派与多 Agent 协作 | 自己改写权限规则、直接执行高风险工具绕过网关 | 用户交互主力 Node 或任务执行 Node | 继承 |
| **Analysis Core** | 需求理解、上下文分析、任务与资源拆解（输出 `TaskComputeProfile` 等结构化需求） | 具体工具执行 | 随 Agent 逻辑运行（初期可与 Agent Core 同进程内部模块） | 继承 |
| **Chat Core** | 纯聊天、人格配置、情绪交流、会话线程模型（Session History 消息索引） | 长期记忆权威表（在 Memory） | 交互 Node | 继承 |
| **Memory Core** | 长期记忆（提取、冲突、晋升、检索）+ Skill 子模块（经验提炼草稿、效果统计、匹配推荐） | Skill 包分发（Plugin Registry）、Knowledge 原文存储（Data Core） | 权威在指定托管 Node；轻量读缓存可分布各 Node；支持离线本地写入合并 | **已确认命名（ADR-0001）** |
| **Evolution Core** | 发现能力缺口、搜插件、研究外部接口、生成/修复 Connector/Unit/Skill/Workflow、测试评估、发布建议、监控维护回滚 | 生产运行容器（Runtime）、自行签发权限、自行新建 Core | 部署在算力与存储充裕的常开/主力 Node（离线分区没有它不影响已装插件运行） | 继承 |
| **Data Core** | Namespace、Manifest 权威元数据、Object 存取与版本 DAG、Placement、Pin、离线合并、Search Index 协调 | 记忆陈述语义（Memory）、对话线程（Chat） | 各 Namespace 指定权威托管 Node + 各 Node 本地客户端/副本实例 | 已确认（DATA-001） |
| **Search Core** | 跨源检索策略与编排、Connector 与本地索引联邦查询、结果去重归并、相关性排序与来源引用 | 写特定网站爬虫（Connector 做）、长期兴趣存储（Memory 做） | 按需与调用方同 Node 或共享 Search 实例 | 继承 + ADR-0036 |
| **Workflow Core** | 通用确定性任务管线/DAG/状态机、步骤重试超时、定时/事件触发执行、审批挂起节点执行 | 用户日程语义（Routine 做）、主动打扰判断（Life 做） | 各 Node 可跑本地执行器；权威定义存 Data Core | 继承 + ADR-0036 |
| **Routine Core** | 个人日程、日历、课程作息表、周期事务与提醒规则、免打扰时段 | 自己实现通用 DAG 执行器（调 Workflow） | 本地优先（离线日程可查），同步多设备 | 继承 + ADR-0036 |
| **Life Core**（可选合并部署） | 用户活动状态感知、主动服务时机判断（`ProactiveTrigger` 触发建议与频率抑制） | 直接执行外部副作用、绕过静默时段 | **初期作为 Routine Core 内的独立子模块部署**（保留独立 Core 接口，未来规模上来再拆进程/实例） | 继承 + ADR-0036 |
| **Display Core** | 跨设备内容投送、阅读/展示视图、通知与浮窗、UI 自适应、Agent 状态可视化、权限与记忆管理界面承载 | 模型推理、消息源认证 | 每个有交互界面的 Node 本地实例 | 继承 |
| **Pet Core**（可选） | 宠物交互编排（语音、悬浮输入、动作语义映射、唤起软件）通过 `PetAdapter` 驱动软硬件 | 电机底层裸指令直发（须安全门控） | 软件悬浮 Pet 先行；硬件走 Device Connector 适配 | 继承 + ADR-0037 |
| **Camera Core**（可选） | 摄像头会话、采集开关、帧获取、隐私生命周期与可见指示 | 长期视觉特征画像决策（Analysis/Agent） | 摄像头所在 Node 安装（无摄像头或不授权则不部署；也可仅以 Camera Unit 组运行） | 继承 |

**明确不设立的 Core（架构评审结论，ADR-0012/0035/0036）：**
- `Account Core` 不设：外部应用账号元数据走 Connector `AccountBinding`，秘密走横向 Credential Vault；AI 订阅账号在 Provider Core。
- `Router Core` 暂不设：路由策略为 Provider Core 内置模块，协议转换为 Provider Adapter Unit。
- `Context Core` 不设：Context Manager 为 Runtime 横向基础服务。
- `Integration Core` 不设：Connector 框架在 Runtime，业务归各领域 Core。
- 新建 Core 必须论证独立领域模型、权威状态与公共接口，作为架构变更记 ADR 并经用户批准（17.4）。

## 4.2 横向基础服务清单（Runtime 内置，非 Core）

Context Manager、Event System（Outbox/Inbox 投递）、Protocol Adapter（MCP/A2A/AG-UI）、Policy Engine（Cedar 求值 + Grant 管理）、Capability Registry、Observability（本地调用链/指标）、Connector Framework（Connector Host）、Task State Management（本地 SQLite 任务队列与日志）、Package Manager、Credential Vault。全部可跨 Node 通过 Contract 协作，但**每个 Node 本地都有最低限度实例以保证 Standalone Offline 可用**（如本地 Policy 求值、本地 Event 队列、本地 Context 组装、本地凭据使用）。

## 4.3 Core 与横向服务依赖关系图（20.G 强制交付依赖关系图）

箭头方向 `A --> B` 表示 **A 通过公开接口/事件依赖 B 提供的服务**（无反向私有依赖，无循环权威依赖）：

```
                       ┌────────────────────────────┐
                       │  Display / Pet / Chat 交互入口 │
                       └───────┬────────────────────┘
                               │ 用户请求 / 展示投送 / 审批结果
                               ▼
   ┌───────────────────┐   ┌──────────────────────┐   ┌──────────────────┐
   │ Setup / Remote    │   │ Analysis / Agent Core│   │ Evolution Core   │
   │ (节点引导/组网配对) │   │ (需求拆解/分派/协作)  │   │ (接口研究/生成/修)│
   └────────┬──────────┘   └───────┬──────┬───────┘   └────────┬─────────┘
            │                      │      │                    │ 提交安装提案
            │ 提供节点地址簿/链路    │      │ 调用领域能力       ▼
            ▼                      │      │              ┌──────────────┐
   ┌────────────────────────┐     │      │              │ Package Mgr  │
   │ Routine / Life(主动策略)│────┼──────┤              │ (验签/依赖/回滚)│
   │ Workflow (管线编排)     │◀───┘      │              └──────┬───────┘
   └───────────┬────────────┘           │                     │ 安装 Unit/Connector
               │ 读日程/触发流程         │                     ▼
               │                        │              ┌──────────────────────┐
               │                        ▼              │ Runtime Unit/Connector│
   ┌───────────▼──────────────────────────────────┐   │ Host (Tier-W/P/N 沙箱) │
   │          Context Manager（横向）               │   └──────────┬───────────┘
   │  Broker(态势/Anchor) + Source Adapters         │              │ 运行调用(经网关)
   │  + Policy&DataFlow Gate + Assembler           │              ▼
   └───┬─────────┬──────────────┬─────────────────┘   ┌──────────────────────┐
       │         │              │ 只调公开查询接口     │ Capability Registry  │
       ▼         ▼              ▼                     │ (能力目录/实例位置)    │
┌───────────┐ ┌──────────────┐ ┌──────────────────┐  └──────────────────────┘
│ Memory Core│ │ Data Core    │ │ Provider Core    │
│ (记忆+图谱 │ │ (Namespace/  │ │ (模型目录/额度/   │
│ +Skill推荐)│ │ Object/Manifest│ │  内置模型路由)  │
└─────┬─────┘ └──────┬───────┘ └─────────┬────────┘
      │              │                   │
      ▼              ▼                   ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│ Runtime 横向基础层（每个 Node 本地可用）：                                        │
│   Policy Engine (Cedar + 能力令牌 + ExecutionPermit) ◀── 所有跨模块调用强制经过    │
│   Event System (Outbox/Inbox) · Credential Vault · Protocol Adapters (MCP/A2A/AG-UI)│
└──────────────────────────────────────┬──────────────────────────────────────┘
                                       │
                    ┌──────────────────▼───────────────────┐
                    │ Calc Core ◀── Energy Core (双向协作)   │
                    │  • Energy 向 Calc 提供约束/代价账本     │
                    │  • Calc 向 Energy 报告任务能耗/时长实测 │
                    └──────────────────┬───────────────────┘
                                       ▼
                        Power Monitor Unit（各 Node OS 电源采集）
```

依赖规则说明：Data Core 是持久对象与元数据底座，但不反向调用 Memory 或 Agent 内部逻辑（只发标准 Manifest 变更事件）；Memory 引用 Data Core 对象通过 `ObjectRef` 与只读接口；Energy 与 Calc 通过接口契约交换约束与反馈（不互读内部数据库）；Policy Engine 被各层调用，但它自身**不回调上层业务逻辑**（保证权限层在依赖图最底层、绝无循环依赖）。

## 4.4 20.G 七问闭合速查

1. Provider vs Router → ADR-0035（Provider 内置路由策略模块，初期不拆 Router Core）。
2. Memory 与 Skill 是否合并 → ADR-0001（用户已确认：统一 Memory Core，内分 Memory 与 Skill 两子模块，Skill 分发归 Plugin）。
3. Context Manager 是否独立部署 → ADR-0006（用户已确认：各 Node Runtime 内置横向模块，不要求远端中心服务，未来可换进程宿主）。
4. Event System 与 Policy Engine 部署在哪 → ADR-0036（均随各 Node Runtime 本地部署，通过 PIG RPC 互联与同步策略/吊销表，不独立成 Core）。
5. Routine/Workflow/Life 划分 → ADR-0036（Workflow 管流程怎么执行；Routine 管日程与周期规则；Life 管主动时机判断与免打扰抑制，初期作为 Routine 子模块部署）。
6. Search 与 Connector 协作 → ADR-0036（Connector 管单源获取与标准化，Search 管跨源编排、去重与排序，通过 Capability 接口调用）。
7. 是否需要其他新 Core → 不需要；Account 缺口用 Credential Vault + AccountBinding 解决，Camera/Pet 保留为可选 Core（ADR-0012/0036）。

---

# 第五部分：Evolution Core 与开放插件生态

## 5.1 定位与不可逾越的边界（继承 + ADR-0016）

Evolution Core 负责发现缺口、检索已有插件、研究接口、生成/修改 Connector/Unit/Skill/Workflow、测试评估、发布建议、监控修复回滚。它是生产者和维护者，**不是生产运行时**——Evolution 不在线时，已安装插件照常独立运行。

硬约束：不能自行签发权限（只能向 Policy Engine 提交申请）；不能改安全策略库；不能未授权访问生产凭据；新建 Core 必须作为架构变更交用户批准并写 ADR；普通能力扩展默认优先做 Plugin/Unit/Skill/Workflow，不自动生成新 Core。

## 5.2 来源与信任锚（ADR-0015）

四类来源保留：Official（官方公钥内置钉扎）、Community（作者 Ed25519 公钥 TOFU + keyid 连续性，换公钥强制重新审批）、AI Generated（本机私有密钥自签，来源标 `local_ai_generated`）、Private（用户私有密钥/指定信任密钥）。

包格式 `.pigpkg`：`manifest.json`（含权限声明、`permissionsDigest` 权限哈希、SBOM 依赖、平台与沙箱层级）、`checksums.json`（全文件 SHA-256）、Ed25519 签名、测试与夹具。签名只证明来源未被篡改，不等于代码无恶意——必须叠加静态检查、隔离测试、最小权限沙箱与恶意包撤销列表（命中立即禁用加载并告警）。

## 5.3 插件生命周期门禁（对应 v1.2 5.4）

发现/生成 → G1 Manifest/签名/哈希完整性 → G2 依赖 DAG 解析（防环、版本区间求解、多版本隔离）→ G3 静态分析与权限一致性扫描 → G4 沙箱隔离测试（契约+脱敏录制回放+异常模糊测试）→ G5 权限差分审查（对比已授权 `permissionsDigest`）→ G6 策略判断（差集 ⊆ 用户自动安装白名单则静默装，否则展示人类可读权限变化说明请用户批准）→ G7 原子目录安装与注册能力 → G8 灰度自检 → G9 运行监控 → 更新/回滚/卸载。

分级自主（EVO-005 已确认方向）：普通低风险、无新增权限的补丁更新可按白名单自动装；敏感权限、Tier-P 子进程执行、Core Extension、权限新增/放宽一律用户批准；保留最近 3 个版本，原子指针切换 + `previousStableVersion` 自动回滚 + `autoUpdateHold` 防坏版本反复自动重装震荡。卸载检查反向引用，不破坏共享其他插件的 Unit。

## 5.4 Skill 与插件生态关系

Skill 包（`SKILL.md` + 可选脚本/参考资料）作为 Plugin 的内容物随插件分发。纯提示型 Skill 经 Context Manager 按需注入（先索引卡后正文）；含脚本/工具执行要求的 Skill 其可执行部分必须作为 Unit/工具能力注册并受 Policy 权限与沙箱约束。Memory Core 的 Skill 子模块负责从成功经验（`experience` 记忆）提炼 Skill 草稿并统计使用效果，交 Evolution Core 测试打包。

---

# 第六部分：Connector 与外部应用接入

## 6.1 接入原则与接口优先级

Connector 由 Evolution Core 主责生成与维护，Runtime 负责安装、权限、沙箱加载和运行。每个 Connector 遵循统一 `ConnectorContract`（交付物 4 2.3 节）：声明 `kind`、`sandboxTier`、平台列表、Unit 依赖、`AuthSpec`（凭据槽与注入方式）、`operations[]`（输入输出 JSON Schema、`riskClass` 静态风险基线、`idempotent`、`networkDependency`、超时与限流）、`events[]`（投递方式、游标续传、权限）、错误分类（`messageSafe` 与存 Data Core 的 `detailRef` 分离）。

外部接口选择顺序：① 官方 API / RSS / ICS / 数据导出 → ② 官方 CLI（数组参数 `--json`，禁 shell 拼接）→ ③ 页面公开内嵌 JSON / JSON-LD / SSR DOM → ④ 授权浏览器会话（页面正常业务请求响应优先，语义 DOM 兜底）→ ⑤ 系统通知/OS 原生入口（如 Android `NotificationListenerService` 只读通知栏，不 Hook 封闭 App）。对非公开接口必须向用户标注服务条款与封号风控风险等级。

## 6.2 浏览器登录态安全（ADR-0013）

1. **首选**：Playwright 官方支持的浏览器扩展模式（`extension://...` 或自建 MV3 扩展 + 原生消息桥），用户在现有浏览器弹窗中**显式勾选允许 PIG 操作的标签页**（绑定 tabId + origin + TTL + 本地 token），不导出 Cookie、不开默认 Profile 调试端口。
2. **次选（无人值守后台）**：PIG 专用隔离浏览器 Profile（`launchPersistentContext` 独立 `userDataDir`），首次用户手动登录完成 2FA，后续在该容器内复用会话，目录按敏感数据保护。
3. **禁止**：直接拷贝默认浏览器 Cookie 数据库（受 App-Bound/DPAPI 保护且风险高）、在 `0.0.0.0` 或无鉴权下暴露 CDP 调试端口。
4. 遇验证码/滑块/二次认证立即暂停自动化转 `AUTH_REQUIRED` 请用户手动完成，不承诺绕过。

## 6.3 Connector 自维护与自修复

被动监控（成功率、`AUTH_EXPIRED`/`RATE_LIMITED`/Schema 失败/空结果率）+ 定时金标准只读合成探针（受能源预算约束）。三级响应：
- L1 确定性自愈：OAuth token 单飞刷新、429 `Retry-After` 退避熔断、网络离线快速失败不风暴重试；
- L2 Evolution 低风险只读解析补丁：改解析器且 `permissionsDigest` 不变 → 原录制夹具 + 新页面样本双测试集通过 + 影子双跑验证 → 自动小版本（patch）热替换；
- L3 失败回滚：观察期错误率超基线阈值或连续崩溃 → 自动原子切回上一稳定版并锁 `autoUpdateHold`，通知用户。新增权限或改域名白名单的修复一律转用户审批。

---

# 第七部分：Context、Memory、Knowledge 与 Skill

**本部分为用户已确认的 ADR-0001~0006 的直接展开，完整接口与表结构见交付物 1。**

## 7.1 六类数据权威边界（已确认）

| 数据类型 | 权威归属 | 存储与一致性 | 说明 |
|---|---|---|---|
| Environment Context | Context Manager（Context Broker） | 本机短 TTL 缓存（过期标 `stale`），默认不长期存正文 | 当前窗口、页码、选区引用，来自原生扩展/OS/授权降级采集 |
| Task Context / 检查点 | Agent Core / Workflow Core | 本地任务 SQLite 持久化（类比 Checkpointer） | 当前目标、进度、检查点，不写入长期记忆库 |
| Session History | Chat Core（线程）+ Data Core（不可变消息批次 Object） | Append-only Object | 所有记忆提取的 Episode 源头，可精确回指消息区间 |
| Long-term Memory | Memory Core | SQLite `memory_items` + `memory_ops` 唯一权威 | 结构化原子条目，Markdown 只作导出只读视图 |
| Knowledge Resources | Data Core | 原始/解析 Object + 派生索引 | 论文/书籍/网页原文；Memory 只存引用和结论 |
| Skill | 包分发归 Plugin Registry；提炼与推荐归 Memory Core 的 Skill 子模块 | 包目录 + Capability Registry 注册 | Memory 回答“知道什么/偏好什么”，Skill 回答“按什么规程做”（含触发条件、输入契约、步骤与可选脚本） |

## 7.2 Memory 数据模型：主表 + 1:1 关系扩展（ADR-0002 / 0003）

- **主表 `memory_items`**：`memoryId`、`namespace`、`kind`（`profile / preference / fact / episode_summary / relationship / project_state / experience` 7 类）、`subject`（`user | peer | project | agent_role` + id，决定多 Agent 共享域，ADR-0004）、`body`（完整原子陈述）、`summary`（预生成精简摘要）、`attrs`、`epistemic`（`sourceKind: user_stated | tool_derived | observed | inferred` + `confidence`）、`provenance`（Session ObjectRef + 消息区间 + 来源 Pinned ObjectRefs + 提取器/模型版本）、`maturity`（`confirmed | provisional | contested`）、`validFrom/validTo`（现实双时间有效窗口，失效不物理删）+ `recordedAt`（记录时间）、`supersedes`、`conflictGroupId`、`scope`（ACL 命名空间、`sensitivity`、可选 `allowedPurposes`）、`status`（`active | superseded | tombstoned`）、`rev`、`hlc`。
- **关系表 `memory_edges` 与实体表 `entities`**：`memory_edges` 以 `memoryId` 为主外键 1:1 关联三元组（`subjectEntityId, predicate, objectEntityId|objectLiteral, polarity, strength, qualifiersJson`），与主表同一 SQLite 事务写入——**图负责“找”（精确冲突检测、图遍历、实体中心重排），`body` 负责“读”（模型阅读完整语义）**。SQLite 上通过声明式 `GraphQuery` AST（支持 `asOf` 历史时间切片、方向、多跳 `maxHops` 默认 1 上限 3）查询，不外挂图数据库。
- **核心本体起步**：8 类实体（`Person / Organization / Course / Project / Topic / Place / Event / WorkResource`）+ 带基数约束的核心谓词（`LIVES_AT` 等单值 functional 谓词可用 SQL 精确查 active 冲突，不靠向量猜；`PREFERS / DISLIKES / INTERESTED_IN / TAKES_COURSE / AFFILIATED_WITH / WORKS_ON / USES / DECIDED / RELATED_TO` 等多值谓词），用 Zod schema 校验，支持声明扩展。
- **实体消歧与可逆合并**：先精确身份键（借鉴 `identity_properties`，如邮箱/学号/课程号）后名称候选，宁新建不错并；合并用 `mergedInto` 指针记录批次支持撤销。小模型三元组抽取失败降级保存纯 `body` 条目标 `pending_edges` 后续补抽，不丢记忆。

## 7.3 推断记忆直接生效与防污染五护栏（ADR-0005，已确认）

1. **准入白名单与敏感黑名单**：低风险偏好/兴趣/上下文假设允许直接以 `active + provisional` 写入生效；健康心理诊断、财务账户、身份密钥、敏感政治宗教立场、**权限授权意愿与对外承诺**禁止仅凭推断持久化（只留当次 Task Context）；`inferred` 永不 supersede `confirmed`/`user_stated`。
2. **槽位与标注隔离**：`provisional` 不进常驻 `memory_core` 槽（常驻槽只放 `confirmed`）；召回权重乘默认 0.75 折扣；注入文本显式包裹 `[未确认假设] ...（来源、置信度、时间）`。
3. **半衰期衰减**：`preference(provisional)` 默认半衰期 21 天，低于休眠阈值（默认有效权重 0.2）不默认召回但保留可查；`episode_summary/fact` 不衰减（靠 `validTo` 管理）；`experience` 默认 90 天且受后续执行成败反馈修正。
4. **自动晋升/确认**：≥3 个独立 Episode（不同会话且跨 ≥2 个自然日）一致印证且无反例 → 自动晋升 `confirmed` 并记录证据链（可撤销）；用户在对话中确认立即晋升。
5. **否定防再推断**：用户否定后除 tombstone 外写 `suppression_rules`（规范化模式指纹 + 来源 + 过期时间），无新 `user_stated` 证据不得再次自动推断同模式；提供按批次号 `rollbackBatch` 一键回滚近期自动记忆变更与“只看假设”管理视图。

写入时机：显式同步通道（`user_stated` 直接 `confirmed`）、后台异步整理（先归档原始消息 Object，再投低优先级任务队列并受 Energy 约束，产 `MemoryDiff` 审计）、工具结构化派生三通道。冲突按证据优先级 `user_stated > tool_derived > observed > inferred` 与单值谓词 SQL 规则裁决；跨分区无因果并发冲突进同一 `conflictGroupId`（`contested`），不自动选边。

## 7.4 多 Agent 共享与权限

按 `subject`（记忆关于谁）+ Namespace ACL + `sensitivity` 过滤共享，不按 Agent 各建私有长期记忆库（ADR-0004）。`subject=user` 的通用已授权记忆对通过 `memory:read` 的 Agent 可见；`peer`（某外部联系人）与 `agent_role` 域按 ACL 隔离；当前任务私密细节走 Task Context 显式传递。密码/Token 等秘密永不写入记忆 `body`，只允许凭据引用 ID。检索文本在 prompt 中以边界标记为数据（防提示注入），执行脚本型 Skill 走权限门控。

## 7.5 Context Manager（ADR-0006，已确认）

四组件横向结构，随各 Node Runtime 内置运行（进程内统一常驻实例，对外统一 Contract，未来可切独立守护进程而不改接口）：

1. **Context Broker**：持续接收各设备环境事件，维护短 TTL `LiveSituationView` 与 `ContextAnchor` 关联，通过 Event System 向 Agent/Life/Display 分发当前情境（“正在发生什么”）。
2. **Source Adapters**：只通过公开接口拉取 Memory（混合向量+BM25+图重排）、Knowledge（Data/Search）、Skill 索引卡、Task Context 与 Live Context（MCP/Connector 实时按需拉取），自己不存权威库或建向量库。
3. **Policy & DataFlow Gate**：调 Policy Engine 按目标模型部署属性（本地推理 / 局域网 / 云端 API / 外部网页会话）检查 `DataFlow` 权限，执行放行/脱敏/仅摘要/拒绝（拒绝时放无内容占位说明防模型瞎编）。
4. **Context Assembler**：7 槽预算分配（`pinned` > `env_live` > `task_state` > `memory_core` > `memory_recall` / `knowledge` / `skills` 按 Profile 弹性分配剩余额度）、跨轮去重冷却（默认 5 轮，`pinned` 与新选区不冷却）、逐级降层（`full → summary → ref_only` 不硬截断句子），生成不可变 `ContextSnapshot`（含每项 `ref@version/rev`、`contentHash`、渲染层级、来源可信度、有效期与 `policyDecisionId`、`unavailableSources` 清单）。

默认同步召回路径**不做 LLM 查询扩展与 LLM 摘要重写**（省电低延迟可离线）；这些仅作可选高质量模式。多设备关联靠稳定 `ContextAnchor` 与 `LiveSituationItem`，权限取各来源授权交集。环境采集四级优先（原生扩展/编辑器 LSP/浏览器扩展 → OS 窗口 API → 用户显式发送分享 → 授权剪贴板/OCR 降级），封闭平板阅读器拿不到内部选区时如实走 PIG 阅读视图或手动分享降级。

离线边界：**本地可组装不等于离线拥有全量数据**——Standalone Offline 只能检索本机已有或预同步 Replica 的记忆与数据；远端未同步部分在 Snapshot 如实标 `unavailableSources`。瘦 Node 未装 Memory Core 时通过远程 Provider 查询，断网降级本地缓存。

---

# 第八部分：统一协议与横向基础设施

**完整设计见交付物 5；此处定核心边界（ADR-0017~0022）。**

## 8.1 协议选型边界（基于实测 SDK 与规范版本）

- **PIG 内部唯一语义权威：PIG Contract**（TypeScript + Zod 定义，导出 JSON Schema 2020-12；统一 `PigEnvelope` 携带 `contractVersion`、因果 `correlationId/causationId`、`caller`、Ed25519 `principalToken` 与可选 `permitTicket`、W3C `trace`、截止时间与 `payload`；统一 `PigError` 开放字符串错误码）。
- **MCP**（核实 SDK `@modelcontextprotocol/sdk@1.32.3`，MIT）：适配工具与资源层（入向调外部 MCP Server 用官方客户端；出向导出 PIG 能力默认关闭、开启强制鉴权）。HTTP 传输遵循官方 OAuth 2.1 子集（PKCE、RFC 9728 保护资源元数据、RFC 8707 `resource` 受众绑定、RFC 9207 `iss` 校验、step-up 增量 scope 并集），token 存 Vault；stdio 从环境注入凭据。不用 MCP 当全部节点内部总线。
- **A2A**（规范 1.0.0，SDK `@a2a-js/sdk@1.3.0` Apache-2.0）：仅用于外部独立黑盒 Agent 对等协作适配（PIG 自有 Node 间走保留能源/租约/检查点语义的 PIG Native RPC）。`AgentCard.skills` 映射为外部 Agent 能力简介而非 PIG 内部可执行 Skill 包；严格维护 `contextId ↔ taskId` 一致性；完整映射 8 种 `TaskState`（含 `INPUT_REQUIRED / AUTH_REQUIRED` → PIG 持久中断状态）。
- **AG-UI**（规范 1.0，SDK `@ag-ui/core@1.0.7` MIT）：作为 Display Core 的兼容 UI Adapter（8 族事件、`STATE_SNAPSHOT/STATE_DELTA` JSON Patch、Interrupt/Resume），PIG 内部保留含跨设备投送、浮窗与 Pet 语义的 Display 事件契约。遵循其 1.0 兼容规则（关键结果在稳定字段、降级不发明含义、有损降级必告警）。
- **CloudEvents 1.0**：直接采用为内部事件信封字段（`id/source/specversion/type/subject/time/datacontenttype`）+ 受控扩展（`traceparent`、`sequence`、`correlationid`、`namespace`）；投递与重试由 Event System 自研。
- **OpenTelemetry / W3C Trace Context**：采用 `traceparent` 传播与 Span 语义，默认仅存本地调用链视图，外发 OTLP 默认关闭需用户开启。

## 8.2 事件投递与任务状态同步

- **Transactional Outbox + Inbox 去重**：业务状态与待发事件同 SQLite 事务提交；后台投递至少一次送达 + 指数退避抖动重试 + DLQ；消费方去重表与业务处理同事务提交（逻辑效果一次，不承诺跨网络物理 exactly-once）。`source + sequence` 单调序列支持恢复后按 `lastAckedSeq` 补拉缺失区间与空洞检测；长期证据落 Data Core，本地热事件默认保留 7 天可配。
- **任务与流同步**：流分块带 `streamId` 与单调 `chunkSeq`，断线重连带 `lastReceivedChunkSeq` 续传，超出缓冲窗口返回 `PIG_RESYNC_REQUIRED` 拉 `GetTask` 快照对齐；外部 AI 断流或返回错误时按状态事件核对。取消为协作式（`cancel` + `fencingToken` + `AbortSignal` + 尽力存检查点）。权限/输入中断持久化在 SQLite（`paused_input_required` / `paused_auth_required`），靠 `{taskId, interruptId}` 恢复请求续跑，进程重启不丢现场。

## 8.3 身份认证与版本兼容

Node 长期 Ed25519 密钥对作为身份，首次入网通过用户双端确认 SAS 配对码交换公钥进 Trust Store；跨 Node TLS 证书绑定节点身份并做应用层 Ed25519 挑战验签（Tailscale 只是可选加密通道之一，局域网直连同样加密认证）。

版本遵循 SemVer + 握手协商主/次版本、编码与 `maxInlineBytes`；主版本不同默认拒绝直连（专用桥接适配器除外）；未知可选字段安全忽略，枚举用开放字符串防旧端校验崩溃；降级分无损（可静默记 debug）与有损（必须输出 `downgradeWarnings` 并记审计，禁止编造默认值填坑；涉及权限/租约 fencing 等安全语义缺失时拒绝降级执行）。

---

# 第九部分：权限与智能门控

**完整设计见交付物 6（ADR-0012、0023~0028、0038）。**

## 9.1 总体策略与默认开放范围

开放优先 + 用户授权范围 + 风险分级智能门控（PERM-001/002 已确认方向，AI 分析 + Policy Engine 最终决策 PERM-004 推荐基线，权限与沙箱分离 PERM-005）。

默认开放基线：用户在初始向导一次性选定的目录/Namespace/账号只读范围与插件安装时批准的权限范围内，只读检索、本地分析与计算**默认自动执行零弹窗**（插件运行时不重复询问安装时已批准的同一权限）。新增未授权范围或参数越界才触发 step-up。

## 9.2 授权模型与三档四态

8 个授权维度（Capability、Resource、Operation 参数级约束、Node、Duration、Data Flow 数据流向、Resource Limit 配额账本 + Purpose 用途标签）× 4 时效（Once、Task 绑定 taskId、Session、Persistent 建议定期复核）。

三档风险映射为四态决策：`auto_allow`（低风险授权内直放）、`policy_allow`（命中用户预设自动规则放行并记审计）、`require_approval`（挂起持久任务发确认卡片）、`forbid`（硬红线拒绝）。风险由“静态基线 + 确定性加成（爆炸半径、可逆性、DataFlow 目标、外部污点、陌生目标、预算余量）+ AI 有界修正（`intentAlignmentMilli` 与截断在 `[-100,+300]` 的风险增量）”合成。AI Risk Assessor 超时或故障时低风险照常放行、中高风险/带污点动作保守不自动放行（绝不全局 fail-open）。

## 9.3 防绕过与防扩权结构（Policy 不被 AI 绕过）

1. **Cedar 内核与 forbid 优先**（ADR-0023，`@cedar-policy/cedar-wasm` Apache-2.0）：Cedar 隐式默认拒绝、`forbid` 高于一切 `permit`；用户 Grant 用 Policy Templates 槽位实例化，防字符串拼接注入策略代码；实体父链 `in` 支持 Namespace/目录权限继承。
2. **参数哈希执行票 ExecutionPermit**（ADR-0024）：放行后签发带 Ed25519 签名的票（`canonicalParamsHash`、受众 `aud`、次数上限、过期时间）；真正执行器执行前重算实际参数哈希并核对票据，不一致拒绝执行。Once 票在 SQLite 事务中原子核销防并发重放。
3. **先规范化再评估/执行**：路径 realpath 解软链、URL 标准解析（防 userinfo/相似域名欺骗）、Unicode NFC、JSON 按 RFC 8785 JCS 排序后哈希；执行器直接使用同一份规范化参数对象执行，消除 TOCTOU。
4. **执行路径物理收口**：WASM 沙箱无原始 syscall，只暴露白名单 Host Function（HTTP 网关检查域名白名单防 SSRF）；Tier-P 子进程以干净白名单 env 启动、敏感文件/网络经宿主代理（其 OS 级强隔离强度依赖具体平台沙箱配置，见第 20 部分诚实限制）。
5. **能力令牌单调衰减与跨插件交集**（ADR-0025）：Ed25519 签名令牌链（Node 原生 `crypto` 验签，零第三方密码学依赖）强制子权限 ⊆ 父权限；插件 A 调插件 B 时有效权限取各主体权限交集 `effectiveScope`（A 不能借有联网权的 B 偷联网）。
6. **污点跟踪防提示注入**（ADR-0025）：外部网页/邮件/他人消息带 `untrusted` 标签并做会话/步骤级污点继承（防模型改写后丢标签）；带外部污点的上下文触发对外发消息/执行代码/改权限等副作用时强制升高风险（默认需用户预览真实目标与全文参数）。
7. **配额账本防超支**：Token/费用/电量配额每次放行在账本事务中预扣，超支自动拒绝或转审批；跨 Node 总预算由父任务划拨子额度，子任务不能各自透支同一总额度。
8. **离线任务专用权限票**（ADR-0038）：Offline-required 长任务预检通过后签发绑定 `taskId`、限定最小输入资源、有效期覆盖保守工期+余量的 `Task` 时效权限票（本机根公钥离线可验），避免长任务中途令牌过期；联网可达的多跳子调用在有效期内续签前重查吊销状态，兼顾长任务与快速撤销。

## 9.4 Credential Vault（凭据保险库，ADR-0012/0026）

Runtime 横向安全服务（非 Core）：AES-256-GCM 加密凭据库，DEK 由 KEK 保护（Windows DPAPI、macOS/Linux Keychain 或 Secret Service D-Bus、Android Keystore 可选生物识别；无系统密钥环的 Termux/纯 CLI 降级为 Argon2id 口令派生 KEK 并在 Platform Profile 标 `vaultProtection` 等级）。

秘密以 `credentialRef` 引用，Host 网络网关代注入 Header/Cookie，返回沙箱前剥离凭据回显并做秘密字符串扫描脱敏；模型与 Tier-W 沙箱拿不到明文。签名私钥不导出（Vault 内部代签）。登录授权窗口加入 Context Broker 采集黑名单，防选区抓取把密码框抓进上下文。卸载插件清理其私有凭据绑定（共享凭据不盲删）。

## 9.5 用户控制、撤销与审计

Display 权限中心支持按主体/资源查看授权、撤销单个/批量/本会话临时授权、一键急停（暂停全部非交互后台写与外部副作用，仅保留本机保存现场与通知）。撤销本机同步毫秒级失效进程缓存与未核销票 → 高优先级广播 `PermissionRevoked` → 重连节点先拉增量吊销表再执行新副作用 → 对关联任务发协作式 `cancel`。诚实告知：物理断网分区中的短期令牌权限不能瞬间全球撤回，靠短 TTL 封顶。

审计采用 append-only + `prevHash` 哈希链（防篡改抹除中间记录），记录发起人、Agent/插件身份、模型建议与 AI 风险理由、规范化参数哈希、命中策略哈希 `policyBundleHash`、批准凭证/执行票号、执行结果、是否超限与能耗计量（满足 17.3 全部要求）。防弹窗疲劳：被拒权限冷却期（默认 10 分钟）内不重复弹窗，每分钟打断上限与批量合并审批列表。

---

# 第十部分：Data Core 数据体系

**完整设计见交付物 7（ADR-0029~0034）。**

## 10.1 Object 与身份模型

统一 Object 是逻辑引用与元数据外壳：物理载体分不可变 `blob`（文件/文档/快照/检查点）与领域 SQLite `record_set`（记忆、任务等，避免与 SQLite 权威双写冲突）。

- `objectId`（稳定 ULID）终身标识对象身份；`versionId`（内容哈希 `sha256:...`）标识不可变版本内容——修改内容改版本不改身份，重命名只改路径映射表 `logicalPath → objectId` 不断引用，不同对象相同内容在底层物理去重。
- `ObjectRef`：Pinned `pig://ns/objectId@versionId` 与 Floating `pig://ns/objectId`；Floating 被消费时返回实际 `resolvedVersion`，审计与记忆 provenance 存 Pinned 形式。
- 粒度以用户语义上一个独立引用/版本单位为准（不碎拆段落成对象，检索 chunk 与偏移映射存派生 Search Index）。

## 10.2 Namespace、Manifest 与权威迁移

- Namespace 是元数据、权限与一致性边界（DATA-003），由指定 `authoritativeNodeId` 在任期 `epoch` 内担任单写者发布递增 `manifestCommitSeq`；其他 Node 离线本地写入进 `pending_changes` 分支队列（用户本地立即可见修改）恢复后合并。
- **分片 Merkle 桶清单**：按 `objectId` 首字节分 256 个桶文件，每桶算 SHA-256；顶层 `ManifestRoot`（含 `manifestCommitSeq`、`epoch`、前向哈希 `prevCommitHash`、256 桶哈希、ACL/存储策略哈希与权威签名）算 `rootHash`。增量同步只对比桶哈希拉差异桶；**Meta-first 同步**先同步元数据再按策略拉正文，断网恢复立刻可见新文件列表。
- **权威迁移防脑裂**：用户批准（或预设 failover）→ 新权威追平 `manifestCommitSeq` → 签发更高 `newEpoch` 的 `AuthorityTransferCert` → 旧权威恢复发现 epoch 落后自动降级并把未发修改重走提案合并（旧 epoch 提交一律被 fencing 拒绝）。

## 10.3 Placement、存储策略与 Pin/GC

Placement Registry 记录每个版本在各 Node 的角色（`primary / replica / cache`）与完整状态（离线标 `unverified` 不直接当丢失）。存储策略六级（Primary、Replica、Cache、On-demand、External、Archive）三级继承覆盖：**Object 级 > 目录级 > Namespace 默认级**。跨 Node 副本复制优先挑选插电、大容量节点（听 Energy 状态），定期哈希巡检损坏自动隔离并从健康副本修复。

任务输入/检查点必须持 `ObjectPin` 租约防止运行中被当 Cache 清理。GC 用**可达性标记清除**（不用跨机不准的引用计数），仅清理：不可达于保留窗口内版本、无有效 Pin、无未决冲突分支引用、过墓碑期，且**已确认他机有持久完整副本或本仅为 Cache 副本**（绝不删唯一原件）。

## 10.4 跨 Namespace 引用与权限

Pinned 默认自动带保留标记（Retention Pin）防 GC 清掉被引用老版本；Floating 解析最新 active head（目标 tombstone 标失效提示）。`backlinks` 异步维护反向引用与定期失效巡检。权限两条铁律：
1. 子对象继承 Namespace ACL（Cedar 实体父链），`aclOverride` **只允许收紧不允许放宽**；`namespace:admin` 与 `object:write` 权限分离。
2. 跨 Namespace 引用不放大权限（能读引用方 A 不代表能读被引用方 B），反向引用查询也按目标权限过滤防侧信道泄露。

## 10.5 离线修改合并与索引重建

版本 DAG 找 LCA 三方合并（新合并版本父指针 `[ours, theirs]`）：文本 diff3（冲突保留原始两版纯净引用并标 `conflicted`，模型检索遇冲突显式提示不拿矛盾文本当事实）、JSON 按 JSON Pointer 操作集字段级合并（同路径冲突记录三值）、记忆/任务表走领域 `ops` 日志重放（禁合并 SQLite 文件字节）、PDF/图片等二进制保留双版本交用户裁决、普通删除遇并发修改默认恢复防误删（标冲突来源），路径撞名自动加后缀保留双方。诚实说明：文本行不冲突不代表语义不矛盾。

Search Index 与 Manifest 存于独立数据库目录；增量按 `indexedVersionId` 追更新；全量重建用 Blue-Green 新目录 + 游标断点续建 + 追平提交序号 + 诚实报告因远端离线未拉到正文的待补项后原子切换；**查询返回前实时核对当前 ACL**（防撤权后从旧索引搜出秘密）；不同 `embeddingModelId` 向量隔离不混搜。

Memory 与 Data 关系：记忆以 `record_set` 在 `memories` Namespace 登记获得统一寻址与 ACL，正文仍在 Memory SQLite；记忆 `provenance` 存 Pinned `ObjectRef` 锚定原始消息/版本；原始 Knowledge 对象删除不级联硬删记忆，但把来源标 `source_missing` 提示复核并如实展示出处缺失。

---

# 第十一部分：Agent 与任务调度

## 11.1 职责关系（v1.3 修订）

| 模块 | 职责 |
|---|---|
| Analysis Core | 理解需求与约束、拆解任务步骤、标注 `TaskComputeProfile` 资源需求与离线属性（前置一次，不在每步调 LLM） |
| Agent Core | 选 Agent 角色、任务分派委派、多 Agent 协作与预算总控 |
| Workflow Core | 执行确定性标准工作流管线与重试/超时/审批挂起节点 |
| Provider Core（含内置路由模块） | 模型/Provider 选择、Fallback 顺序、协议适配 Unit 协调、额度费用与健康信息（ADR-0035） |
| Calc Core | 计算资源选择、执行位置与资源档位分配、计算任务启停与迁移协调 |
| Energy Core | 电源快照汇总、能源约束与预算账本、能源模式参数（不直接替 Calc 选全部） |
| Data Core | 任务输入/输出/检查点 Object、版本与 Pin 租约管理 |
| Context Manager | 按任务与目标模型组装 Context Snapshot（DataFlow 门控与预算） |
| Policy Engine / Runtime | 每跳权限判定与执行票核销；Node Runtime 负责任务本地持久队列、检查点落盘与生命周期执行 |

## 11.2 任务定义模型（合并 v1.2 与任务二/四字段）

任务 `Task` 核心属性：身份（`taskId`、当前尝试 `attemptId`、单调 `fencingToken`）、目标 `goal`、输入 `inputRefs`（Pinned `ObjectRef`）、当前状态（含持久中断态 `paused_input_required / paused_auth_required` 与能源暂停 `paused_checkpoint`）、发起者 `originPrincipal`、执行 Agent 与 `assignedNodeId`、依赖的 Core/Unit/模型引用、资源/Token/成本/**能源**预算与已耗计量、`priority`（含 `priorityAutoTask` 用户重要自动任务标记）、`deadline`、`priorityAutoTask` 最晚启动时间计算依据、权限范围（任务专用权限票引用）、网络与离线要求（`offlineRequirement`、`networkDependency` 预检结论）、重试策略（区分 transient/fatal/resource_energy）、取消标记、检查点策略（`checkpointSupport` 与最新 `checkpointRef`）、结果 `ObjectRef`、租约信息（`leaseEpoch` / `leaseExpiresAt`）。

## 11.3 调度约束与持久中断

支持可配置：最大步骤数、最大委派深度（防无限递归派活）、最大工具调用次数、Token/计算/成本/能源预算（账本原子预扣防超支）、并发限制（本机同时跑的重计算任务数受 CPU/内存/温度约束）、超时（步骤与整体 deadline 双级）、重试次数（仅 transient 错误退避重试）、检查点（周期与按需）、恢复和取消。

任务状态与检查点持久化在本地 SQLite + Data Core（与 OS 进程生命周期解耦）：进程崩溃重启后从最近提交步骤与检查点恢复；不承诺所有任务无损恢复到最后一毫秒（未存检查点区间需重跑，诚实告知）。

---

# 第十二部分：Calc Core 与 Energy Core

**完整设计见交付物 2（ADR-0007、0008、0010、0011）。**

## 12.1 分工与 Energy Core 定位

Calc 决定在哪里计算、用什么计算资源；Energy 决定当前能源条件允许怎样使用计算资源（ENERGY-003 边界）。Energy Core 由**每 Node 本地实例**（负责本地能源自治与采集对接）和 **Grid 协调角色**（汇总全网快照、给全局调度建议）构成双层体系。

## 12.2 能源状态数据模型与平台采集

`PowerSnapshot` 字段：供电类型、充电状态、`netDischarging`（插电但负载大于充电功率/慢充倒扣电 → 仍按耗电计）、电量 %、可用能量 Wh、可用满充容量 Wh（计入电池健康比）、放电功率 W、预计剩余秒数、适配器供电充足度 `adapterOrInputQuality`（识别 USB 慢充带不动后台）、系统节电开关、`capacityLevel`（Android 原生容量等级映射）、热状态与温度、电池循环/健康、CPU/GPU/内存负载；每个数值字段带精度标记 `measured / estimated / unknown` 和来源，整体带 `collectedAt` 与 `expiresAt`（默认 60s）。**缺失标 unknown、台式机无电池不伪造成 100%、过期快照触发重采**。

平台落地要点（均已核实）：
- Windows `GetSystemPowerStatus` 有 AC/电量/充电/节电/`BatteryLifeTime`（可能 -1 不准），无直接瓦数输出（靠剩余时间趋势或功率档估算并标 estimated），通知用 `RegisterPowerSettingNotification`。
- Linux 用 UPower（`EnergyRate`、`Percentage`、`TimeToEmpty`、`EnergyFullDesign`、`Temperature`）或 sysfs `power_supply` 兜底。
- Android 用 `BatteryManager`（注意电流放电为负 µA、`MIN_VALUE` 无效哨兵过滤）与 `PowerManager` 热回调；`CAPACITY_LEVEL` 直接辅助判断供电是否够跑后台。
- HarmonyOS 字段与权限待目标 SDK 真机核实，未核实前为 unknown。

## 12.3 能耗估算与能源预算账本

- **区间估算 + 自校准（ADR-0007 已确认）**：输出 `min / expected / conservative` 区间（能耗 Wh 与工期秒数）；新任务按 `computeClass` 功率档模板先验估算；跑过的按 `unit/model/规模档/硬件档` 签名记录实际时长与功率做 EWMA 自校准（样本 <5 标低置信）；预检和预留按 `conservative` 卡线。
- **每 Node 能源预算账本 `EnergyBudgetLedger`**：可分配能量 `E_allocatable = max(0, E_now - E_reserve - E_committed)`。`E_reserve = usableFullCapacityWh × reservePercent`（默认 `reservePercent=0.20` 可配）；`E_committed` 为已承诺任务的保守预留能量总和。新保障任务预留必须 ≤ `E_allocatable`（防超卖）；任务完成释放预留并结算差值；电量 `unknown` 的电池设备不接保障型限时/离线任务。

## 12.4 用户确认的六层调度优先级与 A-B 三层机制

优先级从高到低（ADR-0008，已确认用户原则落地）：
1. **安全与权限硬红线**（过热 critical、权限、平台保护，不可由公式/AI 绕过）。
2. **用户体验与手边设备保护**：凭 Context Broker 判断 `userActiveNow`（最近有键鼠/触控交互，默认窗口 2 分钟可配）；默认不往用户手边活跃设备派后台重活（即使它插着电）；交互任务优先低延迟本机/手边路径。
3. **联系用户保底**：重要任务预计无法保证完成、需突破常规策略或遇到无法自动裁决的冲突时，**至少发一次通知联系用户**（本机离线也能弹系统通知；需确认项超时不回复按预设安全默认处理并告知）。日常顺畅调度零打扰。
4. **核心保电与电量约束**：优先保证核心交互与重要 Core Instance 有电运行；普通任务必须扣最低保留电量后分配。
5. **闲置插电优先**：优先把后台重任务派给非手边活跃且供电充足（非慢充/倒扣电）的插电节点。
6. **特殊情况优先完成**：逼近截止红线（`latestStartTime = deadline - t_conservative - margin`）或 `priorityAutoTask=true` 时，优先完成任务——阶梯式放宽省电软权重、扩大 Grid 搜索范围，并可在用户预设授权内限功率/限并发临时占用本机（防卡死交互）；是否动用最低保留电量默认须用户预设或当场确认，不静默透支。

**调度算法 A-B 结合（ADR-0011）**：
- L0 AI 前置一次产出 `TaskComputeProfile`；
- L1 默认确定性硬门槛过滤 + 账本扣减 + 评分公式 `Cost = w_t(T_queue+T_run) + w_e*E_from_battery + w_d*T_data_transfer + w_r*RiskScore - w_u*UserBonus` 选最优（常规任务零 LLM 调用，离线可算，全量审计）；五种模式（Balanced/Performance/Battery Saver/Emergency Reserve/Offline Completion）只调权重与软约束预设，支持按时间段/场景（Routine 时段或场景 Profile）自动切换模式（闭合 20.E.14）；
- L2 仅规则摆不平的冲突时交智能体参考六层原则权衡量化候选方案，Policy Engine 终审硬红线。

## 12.5 任务迁移与能源自治

迁移三级（20.E.8/9）：L1 排队改派（默认零成本）、L2 检查点重启（主打的跨机迁移：拉 Data Core 检查点 Object 在目标机重启进程，跨 x86/ARM 须检查点格式可移植且 Unit 平台构建可用）、L3 活进程热迁移（不支持承诺）。迁移用递增 `fencingToken` 先停旧再启新、拒绝旧 token 迟到写入防双跑。检查点体量大时预评估传输时间，不盲目迁移。

温度联动：本地 `Power Monitor` 捕获过热/极危低电事件直接驱动本机自治立即暂停非核心重载并存检查点（不等 Grid 往返），设温度回差防频繁启停。电池健康计入可用 Wh 收缩，老化或高温时段降低电池设备调度优先级（闭合 20.E.13）。按 Core/Unit/Plugin 统计能耗可通过任务归属与 `TaskEnergyHistory` 计量汇总实现（长期账单式报表作为可选增强，ENERGY-012）。

---

# 第十三部分：离线计算与能源保障

**完整设计与测试见交付物 3。**

## 13.1 三种离线状态与正交网络模型（ENERGY-009 已确定）

工程上用两个正交量表达：`wanReachable`（互联网是否可达）与 `partitionView`（当前心跳可达 Grid 节点集合及最后心跳时间），映射三种状态：
1. **Internet Offline**：外网断、局域网内部分节点心跳可达 → 优先用局域网可达的模型服务 Provider 端点、已装垂类小模型与本地数据；公网外部 API 快速熔断标不可用；区分“模型服务在局域网可达”与“工具仍需公网”（后者仍不可用）。注意 AP 隔离下同一 Wi-Fi 也可能互访不通，必须实测内网连通。
2. **Grid Partition**：部分 Grid 节点互不可达（本机可能仍能上外网）→ 每个连通分区独立运行本地任务与策略；不可达能力标 `temporarily_unavailable`、依赖远端独有数据的任务挂起 `waiting_partition` 不占 CPU 空转；恢复后先 `reconciling` 对账再恢复跨区调度。
3. **Standalone Offline**：无任何其他 Grid 节点可达且仅本机独立（严格形态外网也断）→ 仅用本机 Runtime/Unit/模型/数据/插件，本地任务队列与状态落盘，本地 Energy 自治保护电量与暂停恢复。

状态抖动防护：连续多次心跳丢失（默认 3 次 / 15~30s 窗口）才判不可达；恢复进入 `reconciling` 对账后才重新参与跨区调度。

## 13.2 离线任务预检（ENERGY-008 已明确，9 项全部代码化）

`OfflinePreflight` 逐项检查（交付物 3 2.2 节完整表）：① 模型文件本地存在且哈希过 → ② 输入数据在本地为 `Primary/Replica` 或持有效 Pin（不是 `On-demand` 远端链接）→ ③ 依赖 Skill/Plugin 已安装版本匹配 → ④ 平台 Runtime/依赖自检通过（含磁盘剩余空间）→ ⑤ 静态调用链分析无 `online_only` 外部步骤 → ⑥ 计算资源满足最低门槛 → ⑦ 保守能耗 ≤ 可分配电量且供电时长预估够 → ⑧ 超阈值长任务（默认如 15 分钟）必须具备检查点（不支持须用户知情接受重跑风险）→ ⑨ `now + 排队 + t_conservative <= deadline`。

输出结构化 `PreflightReport`（每项 pass/warn/fail + 缺失清单 + 可执行补救建议如“趁在线预下载”），带短有效期（默认 5 分钟），开跑前快速复核。任何失败在启动前明确报告，不“先跑跑看”。预检通过后签发 ADR-0038 的离线专用任务权限票。

## 13.3 本地任务保障与分区防重（ADR-0009 已确认）

每 Node 内置本地 SQLite 持久任务队列、`task_steps`（步骤分 `readonly | pure_local | side_effect`，记录稳定幂等键 `hash(taskId, stepIndex)` 与结果引用）与 `task_ops` append-only 日志；步骤完成先落结果与状态再推进；区分 transient/fatal/resource_energy 错误重试或转检查点暂停。

**分区防重规则**：
- 只读查询与无副作用纯本地计算：允许各分区独立继续，结果恢复后合并。
- 外部副作用（发消息、付费 API、改共享状态）：必须持有有效租约（`leaseTtl` 默认 60~120s，持有者向 Lease Authority 定期续约，不能自续过期租约）+ 递增 `fencingToken`；租约过期立即停做新副作用。
- **外部系统不认 PIG 令牌**：PIG 内部存储写强制校验 `fencingToken`；外部 API 若原生支持幂等键则传 `hash(taskId, stepIndex)`；不支持幂等键的邮件/网页提交在租约失联或“已发出但回执丢失”时**暂停并标 `uncertain`**，恢复后核对状态（如查已发件箱）或交用户确认，绝不盲目重发。

## 13.4 离线能源预留与恢复唤醒

预算账本预留 `E_committed`；运行中监测实际放电速率连续超预估 1.5 倍立即重算剩余所需能量，若继续跑会触及 `E_reserve` 依次走保障阶梯：① 迁移到当前可达的有预算节点 → ② 本机通知请求用户接外部电源（倒计时提醒）→ ③ 弹性降载（减 batch/并发，调整垂类计算档位不影响语义契约）→ ④ 顺延非硬期限并如实报告硬期限风险 → ⑤ 超时按安全默认主动 `pause_and_checkpoint` 暂停，等待本机 `PowerSourceChanged / ChargingStarted` 或定时器唤醒后**自动续跑无需用户重发**。

---

# 第十四部分：跨平台 Runtime 与移动端（含平台能力矩阵，闭合 20.H）

## 14.1 总体路线（继承已确认）

TypeScript First, Native When Necessary（PLATFORM-001）。Windows/Linux 以 Node.js 为主；Android 采用 Linux-like 环境（Termux 参考）+ **原生 Android 宿主壳**双层结构（ADR-0010，用户已选 B 方向）；HarmonyOS 采用 ArkTS/ArkUI 与原生桥单独适配（不假设移植 Termux）。Rust 用于高性能系统模块（如必要时原生密钥桥、WASM 宿主），Python 用于计算与数据处理 Unit。

## 14.2 移动端两层结构与边界（20.H.1 / 20.H.2 / 20.H.4）

```
Android Node：
┌──────────────────────────────────────────────────────────────┐
│ 原生 Android 宿主壳（PIG Runtime Layer 的宿主，Kotlin/Java）     │
│  • 前台服务与 WakeLock 管理、受控子进程派生/监控（限进程数）      │
│  • 原生电源/热/电池优化白名单采集、通知监听服务桥、Keystore 桥   │
│  • PIG Runtime 启动器与崩溃拉起、UI/系统交互桥（后续 GPU/NPU 桥）│
└───────────────────────┬──────────────────────────────────────┘
                        │ 本地 IPC（UDS/stdio JSON-RPC，PIG Envelope）
                        ▼
┌──────────────────────────────────────────────────────────────┐
│ Linux-like Environment（Termux 用户空间为参考，bionic libc）     │
│  • Node.js / Python / Shell / 编译工具链 / 本地包管理            │
│  • 跑 PIG 的 Node 领域服务、Unit 计算、脚本与本地任务执行        │
└──────────────────────────────────────────────────────────────┘
```
- **Shell 与 PIG Runtime 的边界（20.H.4）**：Shell（bash/sh）是 Linux-like 环境内的通用命令解释器，供用户终端操作或 CLI Unit 调用具体命令；**Shell 本身不充当 PIG Runtime，也不直接拥有 Core 权威状态**。PIG Runtime 通过受控子进程 API（数组参数、非 shell 拼接、超时、输出与配额限制）调用 Shell 命令或脚本；用户在 Shell 里手动起的进程若未纳入任务注册与监控，属于外部进程（Platform Profile 只按资源占用统计，不保证受任务租约保护）。Termux 与 Termux:API 必须同源签名（都用 F-Droid 版，不可混装 Play 版）。
- **HarmonyOS 体验路径（20.H.2）**：以 ArkTS 实现或桥接 PIG 的协议/权限/任务核心接口（核心纯逻辑 TS 模块若能在 ArkTS 运行时兼容运行则复用核心 TS 库，原生系统能力通过 ArkTS 插件桥调用；否则用原生 C++/TS 桥重实现 Runtime Contract 适配层）；Linux-like 工具链通过鸿蒙原生编译环境/沙箱内 CLI 运行时（可行性需目标设备与 SDK 验证）提供；提供与 Android 一致的“本地任务、能源、记忆查询”用户体验目标，但**底层接口与后台保活独立实现、独立验收**。

## 14.3 平台能力矩阵（20.H 强制交付）

下表区分“已核实 API 能力”与“需真机/构建实测项”（`待实测` 项在通过测试前不纳入调度能力承诺）：

| 能力维度 | Windows (Node.js) | Linux (Node.js) | Android Termux 参考环境 | Android 原生壳 + Linux-like | HarmonyOS (ArkTS + 原生适配) |
|---|---|---|---|---|---|
| **Runtime（语言环境）** | Node.js（LTS） | Node.js（LTS） | Termux 仓库 Node.js（bionic libc） | 原生壳 Kotlin/Java + Termux 内 Node.js | ArkTS 运行时 + 原生模块（具体 TS 兼容层待 SDK 实测） |
| **Shell 与包管理** | PowerShell/cmd；winget/npm/pip（可选装） | bash；apt/dnf/pacman、npm、pip | bash/zsh 完善，`pkg`(apt) 生态成熟 | 继承 Linux-like 环境 pkg/bash | 非桌面 Linux 包管理，应用沙箱包与受控工具包为主（待验证） |
| **后台任务保活机制** | 服务/任务计划程序/后台进程（用户态稳定） | systemd --user 或守护进程（稳定） | Termux 唤醒锁+电池白名单，**受 Android 12+ 幽灵进程杀手威胁（脆弱）** | 原生前台服务（受类型与系统配额限制）+ 受控子进程管理 + 白名单引导；**显著改善但不保证永生** | 鸿蒙后台任务管理机制（长时任务类型/配额需对照目标 SDK 核实） |
| **Shell / Runtime 权限** | 用户权限（默认非管理员） | 用户权限（root 须显式） | 应用沙箱 UID 内 Linux 用户权限（无 root 时非系统 root） | 原生壳与 Termux 同应用 UID 沙箱，跨进程 IPC 授权 | 应用沙箱权限，系统能力严格按鸿蒙权限列表申请 |
| **GPU / NPU 调用** | DirectML/CUDA/Vulkan（视 GPU 与 Unit 支持） | CUDA/ROCm/Vulkan/OpenCL（视驱动） | GPU 仅部分机型 OpenCL/Vulkan **待实测**；**NPU 基本不可直接访问** | 原生壳提供 JNI/NNAPI/GPU 桥入口；实际可用性**逐机实测后注册** | NPU/GPU 通过鸿蒙原生 AI/图形能力开放接口调用（可用性与权限**待实测**） |
| **原生依赖处理** | npm prebuild / MSVC 编译 | 源码/prebuild 一般顺畅 | bionic 无 glibc，很多 npm prebuild 不可用需 clang/make 源码编译或 Termux 仓库包 | 同 Termux，原生壳部分可用标准 Android NDK 预编译库 | 鸿蒙 NDK（C/C++）或 ArkTS 原生依赖，不能直接用安卓 APK so（ABI/系统接口差异需验证） |
| **设备能力注册** | Platform Profile 静态硬件 + 实测基准标签 + 电源 API 支持度 | 同左 | 标 `bionic`、`backgroundFragile: true`（若未启用原生壳保活）、未实测加速器标 unavailable | Platform Profile 附原生壳保活等级与实测加速器能力 | 按鸿蒙 API 版本与真机探测结果注册，未验证项一律不声明可用 |
| **进程被系统终止后恢复** | 进程监督重启 + 本地 SQLite 任务与检查点恢复 | 同左（systemd 可配 Restart） | Termux 会话恢复脚本 + 本地队列重放；无法保证系统不杀 | 原生壳监听进程退出 → 重启执行环境 → 从检查点恢复；数据已落盘不丢 | 系统拉起/下次启动后扫描本地持久任务队列与检查点恢复（机制待真机验证） |
| **本地离线计算可达程度** | 高（垂类小模型如 ASR/Embedding、编译与脚本计算均可） | 高（同左） | 中~高（本地垂类小模型与 CPU 计算可跑，通用 LLM 不本地内置；后台重载受保活与散热限制） | 中~高（原生壳跑本地垂类小模型更稳，仍受散热与电量约束；通用 LLM 走可达模型服务） | 待实测（本地垂类计算与脚本计算为目标，重载持续性能未知） |
| **能源接口** | `GetSystemPowerStatus`（无直接瓦数） | UPower / sysfs（`EnergyRate` 视电量计） | Termux:API 子进程 JSON（需同签名）或 `/sys`（权限受限） | 原生 `BatteryManager` + `PowerManager` 热回调（最全） | `@ohos.batteryInfo` 参考（字段/权限待 SDK 核实） |

## 14.4 Runtime Contract 与 Platform Profile

Runtime Contract 统一 9 域（v1.2 14.5）：Lifecycle（Node 逻辑生命周期与 OS 进程分离，进程重启恢复逻辑状态）、Unit Loader（按 Portable/Platform/Hybrid 选择与沙箱加载，Hybrid 为重点——共享 TS 业务逻辑 + 平台适配接口注入）、Permission（Policy 网关收口）、Storage（本地 KV/SQLite 与 Data Core 接口）、Network（代理 Host HTTP 与连接管理）、Event（Outbox/Inbox 总线）、Task（本地持久队列与检查点钩子）、Resource（内存/CPU/并发配额）、IPC（L1 管道与内部消息桥）。

Platform Profile 包含 v1.2 14.3 全部项并新增：`libc`（`glibc | bionic | unknown`）、`backgroundExecution`（`reliable | foreground_service_bounded | fragile | unknown`）、`vaultProtection`（ADR-0026）、`termuxSignatureMatch`（Termux 环境必填布尔）、`testedAccelerators`（仅列实测通过项）。Unit 启动前 Runtime 按 Platform Profile 做匹配，不满足 `Platform Unit` 运行要求拒绝加载并给明确原因。

---

# 第十五部分：用户交互与设备感知

交互入口保留 Chat、Display、Pet、语音、键盘、系统通知、浮窗、Terminal、可视化控制台。Agent 不感知 UI 最终落在电脑、平板还是 Pet 上——通过统一 PIG UI 事件契约（兼容 AG-UI 1.0 Adapter）交互。

- **Display Core**：文档投送（局域网直传 `ObjectRef` + 自适应渲染，电脑写作平板实时展示走快照+增量 patch）、任务结果与 Agent 状态展示、通知与浮窗、权限中心与记忆管理界面、自定义界面。
- **Pet Core 与 `PetAdapter`**（ADR-0037）：定义 `voice.in/out`、`ui.floatingInput`、`motion.play`（语义动作 ID 到硬件/动画映射）、`app.launch`、`state.report` 接口；软件悬浮 Pet 先实现，实体机械猪球通过 Device Connector（BLE/串口/WebSocket，协议待 `U-05`）接入；硬件运动指令必须过独立权限门控和速度/行程安全限制。语音优先交互链路：唤醒/按键 → 本地语音转写（ASR）→ Chat/Agent（正常 Context 与权限管线）→ 流式文本转语音（TTS）播报；语音只是输入输出模态，不改变后端权限与任务模型。
- **Camera 数据生命周期**（ADR-0037）：用户显式开启 + 持续可见指示 + 超时自动休眠；默认内存帧流式处理不存原图/视频，用户主动保存才落 Data Core；图像内容按外部不可信输入做污点与权限管理。
- **音频采集与转写**（ADR-0037）：线上会议优先系统回环内录（WASAPI Loopback / PipeWire monitor）+ 麦克风；默认本地 ASR 保护隐私与离线可用；说话人标签标估算可人工修正；原始音频设默认清理周期。

---

# 第十六部分：应用场景与能力覆盖

15 个原始场景全部保留并完成 12 项执行链与验收定义（见交付物 8《PIG 应用场景能力覆盖矩阵》）。下表为 v1.3 修订后的模块映射与真实可行性分级：

| # | 场景 | v1.3 模块映射 | Connector / 关键 Unit | 状态分级与离线能力 |
|---|---|---|---|---|
| 1 | 查询校内树洞 | Search、Agent、Data、Context | 树洞 API/Browser Connector（入口待 `U-01`） | 待外部参数；离线仅查本地缓存快照并标时间 |
| 2 | 查询体育课地点 | Search、Routine、Data | 课表 ICS/CSV 或教务 Connector | 受限可达（导入途径）；已同步课表离线 100% 可查 |
| 3 | PKUKnow 讲座推荐 | Search、Memory、Analysis、Routine | `pkuknow` Connector（交付物 4 示例） | 设计闭环（页面实测）；离线用已缓存讲座推荐 |
| 4 | ChatGPT 网页版辅助物理讨论 | Agent、Chat、Display、Context、Vault | Browser Connector（扩展 tab/专用 Profile） | 受限可达（验证码/ToS/改版）；离线提示模型不可用或切局域网可达模型服务 |
| 5 | 解题和调配计算资源 | Analysis、Agent、Calc、Energy、Data | CodeExec 沙箱 Unit、Provider Core 模型端点 | 设计闭环；纯本地脚本计算离线可跑，LLM 步骤需可达模型服务端点 |
| 6 | 会议录音转写总结 | Data、Analysis、Memory、Workflow | AudioCapture（含回环内录）、LocalASR Unit | 设计闭环；本地录音+本地 ASR 可全离线 |
| 7 | 推荐冷原子讲座 | Search、Memory、Routine、Analysis | PKUKnow/院系 RSS 等多源 Connector | 设计闭环（靠图谱主题关联）；离线缓存可推 |
| 8 | 平板电子书辅助学习 | Display、Data、Context、Agent | PIG Reader Unit（第三方靠分享降级） | 受限可达（封闭阅读器限制）；本地书与笔记离线可检索，LLM 讲解需可达模型端点 |
| 9 | 微信消息摘要和浮窗 | 通知 Connector、Agent、Display、Memory | Android NotificationListener 桥（或 Windows 通知） | 受限可达（仅通知栏文本）；采集与本地摘要可离线 |
| 10 | 作业网站和邮件接入 | Connector、Vault、Workflow、Routine | Email（IMAP/OAuth）+ 作业平台 Connector | 受限可达；已同步本地可查，离线提交需联网后用户确认 |
| 11 | 电脑写作、平板展示 | Data、Display、Remote | 内部 Data Sync + Display（无外部 Connector） | 设计闭环；局域网内断外网不受影响 |
| 12 | 摄像头辅助学习 | Camera（可选）、Analysis、Agent | CameraCapture Unit + 本地 VLM 或 OCR 降级 | 设计闭环；离线本地 VLM 或 OCR+本地文本模型 |
| 13 | 活动感知与主动提醒 | Life（模块）、Routine、Event System、Display | OS 活动状态 Unit（无外部 Connector） | 设计闭环（默认克制开启）；本地离线独立运行 |
| 14 | 离线计算任务 | Calc、Energy、Data、Agent、Workflow | 本地计算 Unit（带检查点） | 设计闭环；核心离线场景（专用任务权限票保障） |
| 15 | 多设备算力分配 | Calc、Energy、Capability Registry、Data | Power Monitor Unit、原生壳、计算 Unit | 设计闭环（加速器实测前按 CPU）；局域网离线可分配 |

场景验收硬纪律（继承 16.1）：每个场景必须实际跑通 12 项证据链并在四种网络/电源故障组合下回归（交付物 8 第 9 节），未通过真实平台验证前状态只能写 `设计闭环` 或 `受限可达`，不得因对应 Core 存在就宣称已实现。

---

# 第十七部分：可靠性、安全与系统演进

1. **任务与预算防失控**：最大步骤、委派深度、工具调用数、Token/成本/计算/能源预算（账本原子扣减）、并发、超时、重试、检查点、取消全部在 Runtime 与 Policy 执行（11.3）。
2. **故障隔离与结构化故障码**：WASM 沙箱隔离 + 超时强杀、子进程隔离、单 Connector 熔断不影响 Search 其他源、Node 离线不拖垮他机。统一 `PigError` 覆盖权限不足、配额/能源不足、节点离线/租约丢失、版本不兼容、数据冲突与外部服务异常（映射 v1.2 17.2 九类故障）。外部副作用靠租约与幂等键/`uncertain` 挂起防重。
3. **审计防篡改**：哈希链审计日志（9.5）+ Context Snapshot 版本与内容哈希留存（7.5）+ 记忆 `memory_ops` 与 `MemoryDiff` + Manifest 提交链哈希，完整回答“谁、用什么 Agent/插件/模型、动了什么数据、用了什么权限、结果与消耗、谁批准”。
4. **自我演进约束**：接口 SemVer 与 CI Schema diff 兼容检查；插件权限变化重审；重要更新原子切换与自动回滚锁；新 Core 必须架构评审与用户批准并记 ADR；Evolution Core 无法改写 Policy 红线与自身权限边界（第 5、6 部分）。

---

# 第十八部分：实施路线（v1.3 修订版）

**修订说明（关闭 ADR-PEND-01 实施阶段子项）**：v1.2 把 Context/Memory 全部放到 Phase 4，但任务执行从 Phase 1 就需要“基础会话/任务状态与显式记忆不丢”；同时 Phase 3 做能源调度又依赖任务账本与移动端电源保活。因此 v1.3 采用**“最小地基前置、完整能力按阶段推进”**，不改变任务书的设计研究顺序（设计顺序本就按依赖逻辑而非日历先后）。

- **Phase 0：总体契约与关键 POC 验证（深化）**
  - PIG SDK（Zod Contract → JSON Schema）、Node Ed25519 身份与 SAS 配对、Runtime Contract、Core/Unit/Plugin/Connector Manifest、Capability Registry、统一 Event/Error 信封。
  - Context/Memory 与 Energy 数据模型定稿（已完成本阶段设计任务一/二，落地为 Schema）。
  - **必须通过的 5 项技术 POC（不写大规模业务代码，先验证底座可行性）**：① Cedar WASM 在 Node 冷启动与求值延迟/包体积基准（及纯 TS 后备接口验证）；② WASM 插件沙箱（Host Function 白名单、Worker 超时强杀与 HTTP 网关 SSRF 拦截）；③ Credential Vault 密钥桥（Windows DPAPI + Linux Secret Service D-Bus）；④ Playwright 扩展显式共享标签或专用 Profile 方案验证；⑤ SQLite 在 Termux bionic 的编译/集成验证与简单向量/BM25 检索方案。
- **Phase 1：单 Node 最小可运行系统**
  - Node Runtime、Unit Loader、基础插件管理与 `.pigpkg` 签名验签。
  - Provider Core（基础模型调用 + Vault 凭据注入）与最小 Agent 任务执行。
  - **本地持久任务队列与 `task_ops` 日志（内建步骤幂等与崩溃恢复地基）**、最小 Data Core（`blob` 内容寻址 Object + 单 Namespace Manifest 版本 + 基本 ACL）。
  - **最小 Policy 网关（白名单规则版接口与 Cedar 切换点）与审计日志起步**；最小 `memory_items` 显式记忆表（仅支持 `user_stated` 显式写入与 BM25/简单检索，不含自动抽取）+ 本地 Context Assembler 简化版（纯静态槽位预算）。
  - 目标：一台电脑上真实跑通“对话→调工具→显式记住偏好→重启不丢任务状态”。
- **Phase 2：跨设备 Grid（Federated）**
  - 节点配对互信与 mTLS/挑战认证、心跳与 Platform Profile 上报、跨 Node 能力发现与 PIG Native RPC（HTTP/2+SSE）、流式与断线续传、远程任务执行、Data Core 跨 Node Object 拉取与 Placement、断线与 Outbox/Inbox 事件对账基础。实现场景 11（电脑写作平板展示）等内部跨设备链。
- **Phase 3：能源感知计算基础**
  - 各桌面平台 Power Monitor Unit、Energy Core 本地实例与预算账本 `EnergyBudgetLedger`、能耗区间估算与历史自校准表、本地能源自治（过热/低电暂停）。
  - Calc 与 Energy 联动选址（先跑确定性公式）；为原生 Android 壳做前期电源/前台服务桥（若移动硬件已就位，原生壳主体在 Phase 6 完整化）。
  - 实现场景 5、15 的单机到局域网初步算力调配。
- **Phase 4：完整 Context 与 Memory**
  - 完整 Context Manager（Context Broker 跨设备 Anchor + 7 槽预算 + DataFlow Gate + Snapshot 审计）。
  - Memory Core 完整版：Session 两阶段归档与后台抽取、图谱三元组 1:1 模型与 GraphQuery、provisional 五护栏、冲突合并与 `memory_ops` 跨副本同步、Memory 管理界面（Display）。
  - Knowledge 检索与 Skill 索引卡匹配接入；实现场景 3、7、8 完整体验。
- **Phase 5：Connector 与插件生态（Evolution 闭环）**
  - Connector Host 与完整 Connector Contract、官方 Registry 静态索引起步、Playwright 浏览器登录态方案落地、邮件/日历等标准 Connector。
  - Evolution Core 生成链：研究→生成→契约与录制回放测试→权限审查→安装→监控→L2 自修复与 L3 自动回滚。
  - 逐个实测攻坚场景 1、4、10（按用户提供的 `U-01/U-03/U-04` 参数）与场景 9 的通知桥。
- **Phase 6：移动端完整 Node**
  - Android 原生壳完整实现（保活、Keystore、通知监听、热回调、受控子进程托管）+ Termux/Linux-like 环境协同；GPU/NPU 原生桥实测后注册。
  - HarmonyOS 单独适配（ArkTS 桥、平台能力矩阵实测补全、电源字段核实）。
  - 完成移动端平台能力矩阵从“待实测”到“真机实测值”的转化，验证场景 9 与移动端本地离线任务。
- **Phase 7：三种离线与多设备智能调度深化**
  - 完整三种离线状态网络判定（含 AP 隔离实测）、9 项离线预检与预下载编排、离线任务专用权限票、租约与外部副作用 `uncertain` 对账防重、分区恢复合并、检查点 L2 跨机迁移、完整六层优先级与 A-B 例外权衡、离线任务全套故障注入测试（交付物 3 第 6 节）。
  - 实现场景 14 与全场景四环境矩阵验收。
- **Phase 8：主动服务、Pet 与受控自我演进**
  - 多 Agent 协作深化、Life 主动策略（默认克制开启、频率与静默硬约束）、软件 Pet 与语音链（本地 ASR/TTS）→ 硬件 Pet 适配（待 `U-05`）、可选 Camera 场景（场景 12）、Evolution 自动推荐与在授权范围内的能力优化。

---

# 第十九部分：决策状态总表（v1.3 更新）

状态沿用用户定义：`已确定`（含已明确选择）、`设计目标`、`推荐`（此处细分为“用户已确认”与“推荐基线（自动代定可推翻）”）、`待议`。v1.2 原编号全部保留。

## 19.1 总体架构与平台

| 编号 | 内容 | v1.3 状态 |
|---|---|---|
| ARCH-001~005、007 | Node 独立、Core 逻辑领域、跨 Node 实例、Unit 混合共享、Plugin≠Unit、清晰边界 | 已确定（不变） |
| ARCH-006 | Local、Federated、Replicated | 设计方向（初期 Local+Federated 不变） |
| PLATFORM-001~005 | TypeScript First、不同平台不同 Runtime、移动端可装 Core、Linux-like、Termux 参考 | 已确定方向 / 已确定（不变） |
| PLATFORM-006 | 统一 Runtime Contract | 已确定基线（随任务设计收敛为必需） |
| PLATFORM-007 | Capability Registry | 已确定基线（Runtime 横向服务） |
| PLATFORM-008 | Portable / Platform / Hybrid Unit | 推荐（重点 Hybrid） |

## 19.2 Data、Evolution、Context 与协议

| 编号 | 内容 | v1.3 状态 |
|---|---|---|
| DATA-001~004 | Data Core Grid 级逻辑服务、混合分布、Namespace 独立权威索引、跨 Namespace 引用 | 已确定（权威迁移、权限不放大与 Merkle 桶为推荐基线 ADR-0030/0034） |
| DATA-005 | 统一 Object 概念 | 已确认（明确为逻辑外壳 + `blob/record_set` 载体，ADR-0029） |
| DATA-006 | Manifest 与派生 Search Index 分离 | 已确认（含独立库文件与实时 ACL 过滤，ADR-0033） |
| DATA-007 | 内容寻址与版本化 Object | 已确认（`objectId` 身份与 `versionId` 内容哈希分离，ADR-0029） |
| DATA-008 | 离线修改与恢复合并 | 已确认原则（分类型合并与冲突不静默覆盖细则为推荐基线 ADR-0031） |
| EVO-001~006 | Evolution 生成改插件/Connector、社区发布、四类来源、自动发现评估推荐、分级自主安装 | 已确定 / 已确定方向 / 已确认推荐方向（签名 TOFU、权限差分、回滚锁与三级自修复为推荐基线 ADR-0014~0016） |
| CTX-001 | Context 与长期 Memory 分离 | **已确认**（用户确认任务一模型） |
| CTX-002 | Context 支持设备/应用/文档/任务/会话信息 | 设计目标（通过 Context Broker + Source Adapters 实现） |
| CTX-003 | Context Manager 作为横向基础服务 | **已确认**（ADR-0006：双角色四组件，各 Node Runtime 本地运行） |
| PROTO-001 | PIG 内部统一 Contract | **已确认基线**（PIG Contract 为唯一内部语义，ADR-0017） |
| PROTO-002~005 | 研究/采用 MCP、A2A、AG-UI、CloudEvents | 边界已明确（MCP 工具适配 + SDK 对接；A2A 外部 Agent 边界适配；AG-UI 兼容 UI Adapter；CloudEvents 直接作内部事件信封，ADR-0018） |
| PROTO-006 | 协议 Adapter 而非单一协议 | 已确认基线（ADR-0017） |

## 19.3 权限与能源

| 编号 | 内容 | v1.3 状态 |
|---|---|---|
| PERM-001 / 002 | 权限尽量开放、智能门控 | 已确定方向（默认开放基线见 9.1） |
| PERM-003 | 风险分级 | 推荐基线（用户认可 PERM-003 原推荐，细化为三档四态） |
| PERM-004 | AI 分析 + Policy Engine 最终授权 | 推荐基线（落实为 Cedar + ExecutionPermit 参数哈希票硬保证） |
| PERM-005 | 沙箱与权限分离 | 推荐基线（Tier-W/P/N 分级沙箱） |
| ENERGY-001 | 增加能源管理模块 | 已确定 |
| ENERGY-002 / 003 | 命名 Energy Core、与 Calc Core 分离 | 已确认（合并入能源架构） |
| ENERGY-004 / 005 / 007 | 每 Node 采集电源、调度考虑电量供电预算、动态能源分配 | 设计目标（由 PowerSnapshot 与账本落地） |
| ENERGY-006 | 最低电量预留 | 已确认（默认 20% 可配，账本红线） |
| ENERGY-008 | 离线任务预检与继续执行 | 已明确要求（9 项代码化） |
| ENERGY-009 | 支持三种离线状态 | 已确定 |
| ENERGY-010 | Grid 与 Node 双层能源自治 | **已确认基线**（每 Node 本地实例自治必需） |
| ENERGY-011 | 任务能源消耗估算 | **已确认方案**（ADR-0007 区间估算+自校准，替代原“待研究”） |
| ENERGY-012 | 长期能源成本统计 | 待研究/可选增强（基础按任务计量已实现，长期账单报表后续） |

## 19.4 新增本轮已确认决策（用户直接拍板，原 v1.2 未编号）

| 决策 | 内容 | 状态 |
|---|---|---|
| MEM-AUTH | 记忆 SQLite 原子条目权威，Markdown 只读投影 | 已确定（ADR-0002） |
| MEM-GRAPH | 完整实体关系图谱 + SQLite 独立图语义层；`body` 与 `memory_edges` 1:1 一体存储 | 已确定（ADR-0003） |
| MEM-SHARE | 按 `subject` + Namespace ACL 多 Agent 共享 | 已确定（ADR-0004） |
| MEM-PROV | `provisional` 推断直接生效 + 五道防污染护栏 | 已确定（ADR-0005） |
| CAL-SCHED-USER | 调度六层原则（用户体验/手边保护、联系用户保底、核心保电、闲置插电优先、特殊情况优先完成，智能体参考） | 已确定原则（ADR-0008） |
| MOB-SHELL | 移动端原生 Android 服务壳 + Linux-like 协同提升保活 | 已确定方向（ADR-0010，细化待任务六实施验证） |

其余 ADR-0012~0038 均为**推荐基线（自动代定，可推翻）**，用户可随时单条或批量推翻。

---

# 第二十部分：剩余待议、技术限制与问题闭合追溯

## 20.1 仍需真机 POC 或外部参数的事项（不阻塞架构定稿）

1. **需要用户补充的现实参数（共 6 项，详见交付物 8 第 5 节）**：
   - `U-01` “校内树洞”具体平台/网址与登录方式；
   - `U-02` 课表来源（教务网址或 ICS/Excel 导出方式）；
   - `U-03` PKUKnow 实际访问地址及公开详情可见性；
   - `U-04` 作业平台网址/类型与邮箱服务商（IMAP/OAuth 支持情况）；
   - `U-05` 机械猪球是纯软件宠物还是实体硬件（及通信协议文档）；
   - `U-06` 会议录音、微信摘要、电子书内容是否允许发往指定云端模型（默认严格 `owned_nodes_only`）。
2. **实现前必做 POC（已列入 Phase 0）**：Cedar WASM 体积/延迟、WASM 运行时抢占超时方式、Playwright MV3 扩展长连接、Termux 原生依赖编译、HarmonyOS 的 `batteryInfo` 字段与 ArkTS 下 TS 核心复用/网络流式能力（这些在文档中均如实标为未实测，未伪造性能数据）。

## 20.2 诚实登记的核心技术限制（跨专项汇总，非架构缺陷）

- **外部封闭平台**：验证码不可也不应自动绕过；微信只能拿系统通知栏可见文本（无完整历史/图片，不破解不 Hook）；第三方阅读器选区沙箱受限；非公开网页接口有 ToS 与改版风险。
- **外部副作用精确一次**：不支持幂等键的外部邮件/表单在“发出后断网丢回执”时无法单方面确认，只能暂停对账标 `uncertain` 交人确认，不承诺绝对零重复。
- **能源数据与估算**：Windows 无原生瞬时瓦数接口；Android 电流/能量依赖电量计硬件；慢充非 Android 侧难直接识别初始功率；能耗估算永远是带误差区间，预检只能提高成功率不能绝对保证完成。
- **移动端保活与进程恢复**：原生壳改善但不能对抗所有厂商 ROM 杀后台与系统前台服务配额；SIGKILL/掉电只能恢复到最近一次已落盘检查点；休眠/合盖时定时唤醒不准。
- **图与合并**：小模型三元组抽取质量有限（已有纯 `body` 降级）；文本行级三方合并不保证语义一致；Pinned 引用在不做保留时可能被清理（本设计默认加 Retention Pin 保护）。
- **权限与污点**：Tier-P 子进程若直连文件/网络绕过网关，需 OS 级沙箱配置才物理封死（所以默认压 Tier-W）；模型改写后的语义级污点跟踪是保守近似非完备信息流证明；离线分区中刚撤销的权限无法瞬间全球撤回（靠短 TTL 与联网续签）。
- **数据同步**：跨机 GC 宁可保守滞后也不删唯一原件；联网前本地未拉取的新正文暂不参与本地全文索引（提供在线向权威联合查询缓解）。

## 20.3 v1.2 第二十部分全部未决问题闭合追溯表

| 领域（原编号） | 问题数 | 闭合状态 | 对应文档与章节 |
|---|---|---|---|
| 20.A Context 与 Memory | 15 | 全部有明确方案（15 项决策均由用户确认或细化确认） | 交付物 1《Context 与 Memory 专项设计》第 6 节逐项对照表 + 第 4/5 节模型流程；ADR-0001~0006 |
| 20.B Evolution 与 Connector | 10 | 全部闭合（推荐基线） | 交付物 4《Evolution 与 Connector 设计》第 4 节十问对照 + 2.2~2.7 机制 + 第 3 节 PKUKnow 完整示例；ADR-0012~0016 |
| 20.C 协议体系 | 6 | 全部闭合（推荐基线），已交付分层图、映射表与端到端示例 | 交付物 5《协议体系与统一 Contract 设计》2.1 分层图、2.2 映射表、第 3 节端到端 JSON 流示例、第 4 节六问对照；ADR-0017~0022 |
| 20.D 智能权限门控 | 10 | 全部闭合（推荐基线） | 交付物 6《智能权限与风险门控设计》第 3 节十问对照 + 第 2 节流水线与 Cedar 模型 + 第 7 节对抗验收；ADR-0023~0028、0038 |
| 20.E Calc 与 Energy 联合调度 | 14 | 全部闭合（能源模型、联合调度流程与三种离线测试方案已交付） | 能耗估算/工期（交付物 2 §2.4）；权衡（§2.5）；温度（§2.2/2.7）；最低电量与预算账本（§2.3）；设备优先级（ADR-0008）；迁移与状态数据（§2.6）；断联独立调度（交付物 3 §2.6）；完成预测（交付物 3 §2.2）；按模块能耗统计（交付物 2 §2.7 归属统计，长期报表列 ENERGY-012 可选）；电池健康（交付物 2 §2.7）；分时段/场景策略（本文件 §12.4）；三种离线测试方案（交付物 3 §6） |
| 20.F Data Core | 10 | 全部闭合，已交付数据模型与读写/同步流程 | 交付物 7《Data Core 深度设计》第 3 节十问对照 + 第 2 节模型/清单/迁移/合并/索引流程；ADR-0029~0034 |
| 20.G Core 边界 | 7 | 全部闭合，已交付职责表与依赖关系图 | 本文件第 4 部分（4.1 职责表、4.3 依赖图、4.4 七问对照）；ADR-0001、0012、0035、0036 |
| 20.H 移动端与 Runtime | 9 | 全部给出设计与平台能力矩阵；未实测项诚实标注待真机验证 | 本文件第 14 部分（14.2 Android/HarmonyOS 与 Shell 边界、14.3 十维平台能力矩阵回答全部 9 问、14.4 注册与恢复 Contract）；ADR-0010 与《能源平台能力核查》 |
| 20.I 应用场景与交互 | 10 | 全部场景给出完整执行链与验收标准；平台受限项如实标降级，外部参数列清单 | 交付物 8《应用场景能力覆盖矩阵》（15 场景×12 项 + 缺失追溯 + U-01~U-06）；本文件第 15、16 部分；ADR-0036、0037 |

---

# 第二十一部分：后续执行边界与交接约定

1. **当前阶段定位**：本轮已完成 v1.2 任务书 21.3 规定的**全部八项设计任务**和 21.4 规定的**全部十份交付物**。本阶段产出均为架构与接口设计文档、数据模型、状态机、ADR 与验收测试方案，**未编写大规模生产代码**（遵守 v1.2 21.2 原则 11“未经授权，不直接开始大规模代码实现”）。
2. **进入代码实现的条件**：须由用户明确下达实现指令（例如指定从 Phase 0 POC 或 Phase 1 单 Node 最小系统开始），并先确认本文第 19.4 与 ADR-0012~0038 中自动代定的推荐基线是否被推翻或调整。实现时优先通过 Phase 0 的 5 项 POC 验证底座，再进入 Phase 1 编码。
3. **文档维护规则**：后续修订在 v1.3 基础上推进 v1.3.x 或 v1.4；任何推翻用户已确认决策的改动禁止直接覆盖，必须先与用户确认并新增 ADR；自动代定推荐项被推翻时同样追加新 ADR 标 `supersedes` 旧编号，保留完整演进轨迹。
4. **最终愿景（不变）**：一个由用户掌控、跨设备运行、具备长期记忆、统一外部接入、能源感知、离线自治和自我演进能力的 Personal Intelligence Grid。

---

# 附录：交付物与文件索引（核对 21.4 十项要求）

| 21.4 序号 | 要求交付文件 | 本地文件路径 | 状态 |
|---|---|---|---|
| 1 | 《PIG Context 与 Memory 架构专项设计》 | `docs/PIG-Context与Memory架构专项设计.md` | 已完成 v1.0 |
| 2 | 《PIG Calc 与 Energy 联合调度设计》 | `docs/PIG-Calc与Energy联合调度设计.md` | 已完成 v1.0 |
| 3 | 《PIG 离线计算与能源保障设计》 | `docs/PIG-离线计算与能源保障设计.md` | 已完成 v1.0 |
| 4 | 《PIG Evolution Core 与 Connector 设计》 | `docs/PIG-Evolution与Connector设计.md` | 已完成 v1.0（含 Contract 与 PKUKnow 完整示例） |
| 5 | 《PIG 协议体系与统一 Contract 设计》 | `docs/PIG-协议体系与统一Contract设计.md` | 已完成 v1.0（含分层图、映射表与端到端示例） |
| 6 | 《PIG 智能权限与风险门控设计》 | `docs/PIG-智能权限与风险门控设计.md` | 已完成 v1.0 |
| 7 | 《PIG Data Core 深度设计》 | `docs/PIG-DataCore深度设计.md` | 已完成 v1.0 |
| 8 | 《PIG 应用场景能力覆盖矩阵》 | `docs/PIG-应用场景能力覆盖矩阵.md` | 已完成 v1.0（15 场景×12 项） |
| 9 | 《PIG 架构决策记录 ADR》 | `docs/PIG-架构决策记录-ADR.md` | 已完成（ADR-0001~0039，区分用户确认与自动代定） |
| 10 | 《PIG 总体架构 v1.3 修订稿》 | `docs/PIG-总体架构-v1.3.md` | 本文件 |

辅助对照文件：`docs/PIG-总体架构-v1.2.md`（v1.2 基线存档）、`docs/research/能源平台能力核查.md`（各平台电源接口与 Termux 限制核实底稿）。

每份专项交付物均包含任务书要求的六项内容：已确认决策、推荐设计、待议事项、不能确认的技术限制、实现依赖、验收方法。

补充工程基线文件：`docs/PIG-技术选型与代码实现方案.md`（2026-12-23 按 ADR-0040/0041 确定垂类模型选型、npm 框架锁定版本、Monorepo 与核心代码写法，并据此同步了本版及各专项中的离线模型表述）。
