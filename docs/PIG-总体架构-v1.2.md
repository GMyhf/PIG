> **历史存档说明（2026-12-27）**：本文件为原始 v1.2 计划书存档。总体计划已与 v1.3 修订及全部 ADR 决策合并为根目录唯一权威计划书 **[`PLAN.md`](../PLAN.md)**，后续执行与验收请以根目录 `PLAN.md` 和 `README.md` 为准。本文保留作历史追溯，不再作为独立执行基线。

# PIG — Personal Intelligence Grid
# 完整总体计划书与后续设计交接文档

**版本：** v1.2  
**更新日期：** 2026 年 12 月 23 日  
**文档性质：** 项目总体愿景、架构规划、技术路线、需求约束与后续智能体交接文档  
**项目阶段：** 总体架构规划与关键子系统深化设计阶段  
**适用对象：** PIG 项目设计者、后续参与设计的 AI 智能体及开发者

> 本文件为用户提供的 v1.2 交接基线本地存档：完整保留全部章节结构、决策编号与关键参数，部分表格和重复表述做了紧凑化排版整理；逐字原文以用户 2026-12-23 首次发送消息为准。本文件作为后续 ADR 与 v1.3 修订的对照基准。

---

# 目录

1. 项目愿景与设计目标
2. 总体架构与核心概念
3. Node、Core、Unit 与 Plugin
4. Core 体系与职责
5. Evolution Core 与开放插件生态
6. Connector 与外部应用接入
7. Context、Memory、Knowledge 与 Skill
8. 统一协议与横向基础设施
9. 权限与智能门控
10. Data Core 数据体系
11. Agent 与任务调度
12. Calc Core 与 Energy Core
13. 离线计算与能源保障
14. 跨平台 Runtime 与移动端
15. 用户交互与设备感知
16. 应用场景与能力覆盖
17. 可靠性、安全与系统演进
18. 实施路线
19. 已确认决策与建议设计
20. 未解决问题与待议事项
21. 后续智能体设计任务书

---

# 第一部分：项目愿景与设计目标

## 1.1 PIG 是什么

PIG（Personal Intelligence Grid）是一个跨设备、模块化、开放式、可持续演进的个人智能环境。

它不是一个普通聊天机器人，也不是单独的 Agent 框架。

PIG 由多个独立设备节点、领域能力模块、可组合组件、数据资源、外部应用连接器和智能体组成。

不同设备可以拥有不同的操作系统、计算能力、能源状态和运行环境，通过统一的能力接口形成一个完整的个人智能网络。

PIG 希望成为用户长期使用的个人智能基础设施，逐步统一：

- 不同设备上的计算资源。
- 各种 AI 服务商、模型、账号与订阅。
- 个人文件、知识、记忆和技能。
- 各类智能体及其任务。
- 外部应用、网站、CLI 和自动化流程。
- 跨设备的信息展示与交互。
- 个人日程、信息获取和日常事务。
- 插件生态与系统自我演进。
- 多设备的电力、续航和计算资源分配。

最终目标是让 PIG 不仅能响应用户指令，还能在授权范围内理解环境、记住重要信息、选择合适的设备和工具、主动完成任务，并持续扩展自身能力。

## 1.2 核心设计原则

### 原子化与模块化

Core、Unit、Plugin 应当拥有明确的责任边界。

不允许为了追求抽象而无限拆分模块，也不允许出现一个模块承担所有工作的情况。

### 跨设备协作

设备是独立 Node，可以加入或离开 Grid。

设备之间通过统一接口协作，不要求所有能力集中在一台设备上。

### 高度可定制

用户能够选择安装哪些 Core、Unit 和插件，并配置资源、设备、权限和运行策略。

### 开放生态

允许官方、社区开发者、用户和 Evolution Core 创建、发布、维护插件。

### 自我演进

Evolution Core 能够发现功能缺口、研究接口、生成插件、改进组件和工作流，并在授权范围内维护 PIG。

### 离线优先

本地部署的能力不应依赖云端持续在线。

网络中断时，Node 应尽可能独立运行，重要任务应具备离线继续执行的准备和恢复机制。

### 能源感知

计算调度不能只考虑 CPU、GPU、内存和网络，还必须考虑供电状态、电池电量、功耗、设备温度和任务完成期限。

### 用户控制

尽可能开放能力，避免不必要的权限限制，但保留用户对敏感数据、外部操作、资源消耗和不可逆行为的最终控制权。

### 场景驱动

不能只从架构向下设计。

所有重要应用场景都需要能够反向追溯到能力、模块、协议、平台、权限和验收标准。

## 1.3 非目标

PIG 不追求：

- 把所有功能塞入一个万能 Agent。
- 所有设备都安装完整系统。
- 所有设备使用同一个 Runtime。
- 所有功能强行使用一种通信协议。
- 每个小功能都成为一个 Core。
- 为了分布式而引入不必要的复杂集群系统。
- 让 Agent 无限制修改底层架构。
- 通过严格权限限制牺牲系统的实际可用性。
- 在无法保证能源、计算资源和数据可用的情况下承诺任务必然完成。

---

# 第二部分：总体架构与核心概念

## 2.1 核心概念

| 名称 | 定义 |
|---|---|
| Grid | 整个 PIG 网络 |
| Node | 独立设备或运行环境 |
| Runtime | Node 上实际执行代码的环境 |
| Core | Grid 级逻辑领域子系统 |
| Core Instance | Core 在特定 Node 上运行的实例 |
| Unit | 实现具体能力的可组合组件 |
| Plugin | 携带扩展组件的安装和分发包 |
| Namespace | 数据管理和权威元数据边界 |
| Object | PIG 统一的数据对象 |
| Capability | 可以被发现、描述和调用的能力 |
| Connector | 接入外部服务、应用或工具的标准化组件 |
| Context Snapshot | 为特定任务和 Agent 组装的上下文集合 |

## 2.2 整体逻辑结构

PIG 采用多层架构：

**应用场景层**：包括个人学习、信息查询、会议总结、跨设备工作、日程管理和主动提醒等具体应用。
**能力层**：包括搜索、浏览器操作、计算、记忆、上下文获取、语音、文件处理、事件订阅和外部应用接入。
**领域架构层**：由 Core、Unit、Agent、Plugin 和 Data 等模块组成。
**运行与平台层**：由 Grid、Node、Runtime、操作系统、硬件和网络组成。
**资源与能源层**：负责数据存储、CPU/GPU/NPU、网络、能源预算与设备电力管理。
**验证层**：负责场景测试、平台测试、权限测试、离线测试、性能测试和故障恢复验证。

## 2.3 Grid、Node 和 Core 的关系

基本原则：**Node 独立，Core 跨 Node，Unit 在 Node 上运行。**

Node 是实际运行实体，拥有独立的 Runtime、配置、Core Instance 和 Unit、本地任务执行环境、存储、权限、资源状态、能源状态、日志与健康监测、离线运行能力。

Core 是逻辑上的领域能力，可以跨 Node 部署。一个 Core 可以在多个 Node 上拥有实例；一个 Node 可以同时运行多个 Core Instance。

Node 离线不应导致其他 Node 崩溃。但如果某项能力只有唯一一个实例，并且所在 Node 离线，那么这项能力可以暂时不可用。PIG 不强制用户为所有能力部署冗余节点。

## 2.4 部署模式

- **Local**：Core 和 Unit 在单一 Node 上运行。
- **Federated**：多个 Node 通过网络组成 PIG Grid，各自独立运行并提供能力。
- **Replicated**：同一能力在多个 Node 上运行实例，支持冗余和故障转移。

初期重点实现 Local 和 Federated，Replicated 作为后续扩展。

## 2.5 Deployment Policy

建议建立统一部署策略：Placement、Instance Count、Preferred Node、Failover、Replication、Resource Limit、Energy Policy、Offline Policy。

Agent 可以提出部署建议，但不能越过用户授权修改设备权限、能源预算或资源约束。

---

# 第三部分：Node、Core、Unit 与 Plugin

## 3.1 Core 与 Unit 的定义

**Core 定义领域能力，负责做什么、为什么做、按照什么策略做。** Core 负责：领域模型、公共服务接口、领域策略、多个 Unit 的协调、领域权威状态、对其他 Core 和 Agent 提供服务。

**Unit 实现具体能力，负责实际怎么做。** Unit 负责：明确的功能实现、输入输出接口、依赖声明、Runtime 要求、权限声明、必要的内部运行状态。

例如 Search Core 可以组织 Web Search Unit、Academic Search Unit、Crawler Unit 和 Ranker Unit。即使其中某个搜索 Unit 被移除，Search Core 仍然具有完整的领域管理和协调职责。

## 3.2 Unit 的共享模式

支持 Core Private、Node Shared、Grid Shared。Unit 可以被不同 Core 引用，但领域策略仍然由对应 Core 管理。共享能力不意味着共享所有权限和数据。

## 3.3 架构约束

1. Unit 不直接访问其他 Core 的内部实现。
2. Core 之间通过公开接口和事件契约交互。
3. Unit 可以依赖其他 Unit，但必须声明依赖。
4. 尽量避免循环依赖。
5. Unit 可以拥有内部缓存、配置和必要的运行数据。
6. 领域级权威数据由对应 Core 管理。
7. 是否需要创建新 Core，应依据其领域模型、策略和公共接口，而非代码规模。

## 3.4 Plugin 不等于 Unit

Plugin 是插件分发和安装概念，Unit 是运行组件。一个插件包可以包含一个或多个 Unit、Skill、Workflow、Core Extension、模型、模板、配置及其他资源。

---

# 第四部分：Core 体系与职责

## 4.1 资源和基础设施

- **Setup Core**：安装、启动、初始化、引导、自启动和系统配置。
- **Remote Core**：网络组网、节点发现、设备连接和远程访问配置，能够检测和引导 Tailscale 等网络工具。
- **Provider Core**：AI 服务商、模型服务、账号、订阅、额度、费用和使用情况管理；向其他 Core 提供模型上下文调用所需的信息。
- **Router Core（候选）**：模型选择、请求路由、协议调度、Fallback、缓存和并发策略。需进一步区分 Provider Core 与 Router Core 的职责。简单协议转换适合由 Unit 实现；形成完整路由策略后再独立为 Core。
- **Calc Core**：计算资源管理和调度（CPU、GPU、NPU、移动端、远程节点、专用计算服务），根据任务需求选择执行位置和计算资源。
- **Energy Core**：整个 Grid 的能源状态管理、能源预算、设备供电情况和能源策略，并为 Calc Core 提供调度约束。

## 4.2 智能体与智能能力

- **Agent Core**：Agent 的创建、角色、生命周期、任务分派、委派和协作。根据任务难度、模型能力、算力、能源、成本和权限选择执行方案。
- **Analysis Core**：理解用户需求、分析上下文、拆解任务和确定执行方向。
- **Chat Core**：纯聊天、日常交流、人格配置和情绪交流。
- **Memory & Skill Core**：长期个人记忆、知识积累、Skill 总结、管理和分发。（是否合并待研究）
- **Evolution Core**：能力演进：发现功能缺口、搜索现有插件、研究接口和技术方案、生成 Connector、创建和修改 Unit、生成 Skill、创建 Workflow、测试与评估、发布维护和回滚插件。

## 4.3 数据与信息获取

- **Data Core**：统一的数据对象、Namespace、权威元数据、存储位置、版本、复制和缓存。
- **Search Core**：搜索策略、信息检索、搜索结果整合、排序和推荐信息。

## 4.4 自动化与日常管理

- **Workflow Core**：标准化任务管线、事件触发、流程编排、定时任务及自动化组合。
- **Routine Core**：个人日程、日常事务、提醒和周期任务。
- **Life Core**：用户活动状态感知、生命周期和主动服务策略（需细化）。

## 4.5 交互与设备感知

- **Display Core**：跨设备内容展示、UI 适配、浮窗、通知、文稿投送和系统状态可视化。
- **Pet Core**：机械猪球宠物及相关交互，包括语音、动作、软件唤起和设备操作。
- **Camera Core（可选）**：摄像头及视觉感知。必须支持用户明确授权、实时控制和隐私管理。

---

# 第五部分：Evolution Core 与开放插件生态

Evolution Core 是 PIG 的自我演进系统，职责：发现能力缺口、检索社区和官方插件、分析是否已有合适能力、研究外部应用接口、生成或改进 Connector、生成 Unit/Skill/Workflow、兼容性质量安全检查、发布插件、监控运行状况、更新修复和回滚。新建 Core 应当是经过论证的架构变化。

插件来源：Official、Community、AI Generated、Private。

Plugin Registry 负责搜索、发布下载、版本管理、作者信息、依赖关系、平台兼容性、运行环境要求、签名与来源信息、社区反馈。

生命周期：发现或创建 → Manifest 解析 → 依赖检查 → 静态分析 → 隔离测试 → 权限审查 → Evolution Core 评估 → 用户策略判断 → 安装 → Runtime 加载 → 运行监控 → 更新、回滚或卸载。

分级自主策略：普通低风险插件可自动安装；敏感权限、系统级功能和重要 Core 扩展需用户批准；权限变化重新授权；更新支持版本管理和恢复。插件安全不能只依赖 AI 评估。

---

# 第六部分：Connector 与外部应用接入

外部应用接入主要由 Evolution Core 研究、生成和维护 Connector Plugin。不需要专门创建 Integration Core。PIG Runtime 负责插件安装、权限和运行，相关 Core 负责业务逻辑。

Connector 类型：API、Browser、CLI、OS、File、Notification、Device。优先官方稳定接口，不能假设所有应用都有稳定公开允许自动化的接口。

Connector Contract 必须描述：能力、输入输出、执行方式、读取数据、订阅事件、认证、权限、平台、依赖 Unit、错误处理、限流和超时。

接入目标：学校网站和校园信息系统、PKUKnow 等活动信息源、ChatGPT 等网页应用、邮件、微信通知及系统通知入口、作业网站和教育平台、浏览器、命令行工具、办公软件、本地文件、外部 AI 服务商。

---

# 第七部分：Context、Memory、Knowledge 与 Skill

## 7.1 基本问题
PIG 需要长期理解用户，不能只保存聊天记录。系统必须能够知道当前正在发生什么，调用以前积累的知识，并在必要时更新长期记忆。但这些数据不能全部混成一个向量数据库。

## 7.2 数据类型区分

| 类型 | 典型内容 | 管理方向 |
|---|---|---|
| Environment Context | 当前设备、应用、文档、页面、选区 | Context Manager |
| Task Context | 当前目标、进度、子任务、临时状态 | Agent / Workflow |
| Session History | 对话、交互、工具调用 | Chat / Data |
| Long-term Memory | 偏好、事实、经历、关系、知识 | Memory Core |
| Knowledge Resources | 论文、书籍、文件和网页 | Data Core |
| Skill | 可复用的方法、规则和执行流程 | Memory & Skill Core |

Context 与 Memory 不等价。Context 是针对当前场景和任务选择的信息集合。Memory 是长期保存并可持续更新的信息。Knowledge Resources 是原始或结构化知识资源。Skill 是完成任务时可以复用的方法和能力。

## 7.3 Context Manager / Context Assembler

暂时将 Context Manager 定义为跨领域基础服务，不立即增加 Context Core。主要职责：
1. 接收设备、应用和当前任务信息。
2. 获取授权范围内的文档和选区。
3. 查询相关 Memory。
4. 查询 Knowledge Resources。
5. 选择适用 Skill。
6. 根据任务目标筛选内容。
7. 检查来源、时间、权限和有效期。
8. 控制上下文预算。
9. 生成 Context Snapshot。

Context Snapshot 应包含：来源、采集时间、适用设备和任务、数据引用、有效期、权限范围、来源可信度、关联关系、上下文预算信息。

## 7.4 不同模块的数据边界

- Data Core：原始文件、文档、对象、存储和权威元数据。
- Memory Core：长期记忆的提取、更新、组织和检索。
- Agent / Workflow：当前任务状态、执行进度和检查点。
- Context Manager：将当前环境、历史记忆、知识资源和任务状态组合成模型可使用的上下文。
- Skill 管理：可复用的任务知识和执行方法。

## 7.5 开源项目研究对象

- **OpenViking**：https://docs.openviking.ai/en/getting-started/overview —— 上下文、记忆和技能的统一资源组织，虚拟文件系统与渐进式加载。
- **Letta**：https://docs.letta.com/v1-sdk/concepts/stateful-agents —— 持久化 Agent 状态、Memory Blocks、长期记忆更新和检索。
- **LangGraph**：https://docs.langchain.com/oss/python/langgraph/persistence —— Checkpointer、长期 Store、任务中断和恢复。
- **Mem0**：https://docs.mem0.ai/core-concepts/how-it-works —— 事实提取、去重、更新和记忆检索。
- **Graphiti**：时间知识图谱、实体关系、事实变化和来源追踪。

后续智能体需要实际阅读它们的架构、数据模型、API 和许可协议，再判断哪些机制值得借鉴。

---

# 第八部分：统一协议与横向基础设施

原则：统一 Contract，通过 Adapter 兼容外部协议。统一能力描述、身份、事件语义、数据引用、权限、错误和版本兼容，但不强制所有功能使用一种协议。

候选协议：MCP（工具和资源接入）、A2A（Agent 间协作）、AG-UI（Agent 与用户界面）、CloudEvents（事件结构）、OpenTelemetry（可观测性）。PIG 需要保留内部 Contract。

统一 Event Contract 字段：事件 ID、来源、时间、事件类型、数据引用、关联任务、权限范围。支持订阅、投递、重试、去重和必要的持久化。

横向基础服务（暂不需各自成为 Core）：Context Manager、Event System、Protocol Adapter、Policy Engine、Capability Registry、Observability、Connector Framework、Task State Management。

---

# 第九部分：权限与智能门控

开放优先 + 用户授权范围 + 风险分级智能门控。

授权维度：Capability、Resource、Operation、Node、Duration、Data Flow、Resource Limit。时效：Once、Task、Session、Persistent。

三档风险：低风险自动执行；中风险按用户策略自动执行或要求确认；高风险明确授权（不可逆删除、对外发送消息、扩大系统权限、向第三方传输敏感数据）。

智能门控结构：AI Risk Assessor（分析意图、影响、敏感度、风险）→ Policy Engine（根据用户授权和明确规则作最终放行决策）→ Runtime（执行）→ Audit（记录关键操作及授权依据）。AI 可以建议放行，但不能自行授予权限。

权限控制与沙箱隔离是两个不同层次：权限决定组件可以做什么，沙箱决定组件出错后能够影响的范围。

---

# 第十部分：Data Core 数据体系

Data Core 是 Grid 级统一逻辑服务。混合分布：部分集中、部分分布、支持复制和缓存、优先本地访问、按需远程拉取、用户可配置存储策略。

Namespace 是数据管理和一致性边界，拥有独立权威元数据和索引管理体系（如 personal、research、projects、memories、media、archive），可由不同 Node 托管权威索引。支持用户创建及 Agent 提议创建；重要新建、合并和迁移需用户批准。

内部组成：Namespace Manifest（对象身份、版本、目录、标签、权限、引用关系的权威元数据）、Object Storage、Placement Registry（原件/副本/缓存位置）、Search Index（全文、向量、标签派生索引）。Manifest 与 Search Index 必须分离，Search Index 可重建。

Object 模型：稳定身份、类型、版本及内容哈希。借鉴内容寻址、版本化 Manifest 和 Merkle DAG，但不把所有大二进制和高频数据交给 Git。

存储策略：Primary、Replica、Cache、On-demand、External、Archive。

跨 Namespace 引用：Pinned、Floating；支持反向引用、权限检查和失效引用检测。

离线修改：基于最近版本产生本地分支或暂存版本，恢复后合并，冲突不能静默覆盖（文本三方合并、JSON 字段级合并、PDF/图片保留冲突版本、数据库专用同步）。

---

# 第十一部分：Agent 与任务调度

| 模块 | 职责 |
|---|---|
| Analysis Core | 理解需求、分析约束、拆解任务 |
| Agent Core | 选择 Agent、分配任务和协调执行 |
| Workflow Core | 执行标准化工作流 |
| Router Core | 模型与服务选择 |
| Provider Core | 模型服务、额度和使用信息 |
| Calc Core | 选择计算资源与执行位置 |
| Energy Core | 提供能源状态、预算和能源约束 |
| Data Core | 管理任务数据和对象引用 |
| Context Manager | 为任务提供适当上下文 |

任务属性：目标、输入、当前状态、发起者、执行 Agent、使用的 Core 和 Unit、资源预算、成本预算、能源预算、截止时间、权限范围、网络需求、离线要求、重试策略、取消状态、检查点、结果对象引用。

调度约束：最大任务步骤、最大委派深度、最大工具调用次数、Token/计算/成本/能源预算、并发限制、超时、重试次数、检查点、恢复和取消。默认值可配置。

---

# 第十二部分：Calc Core 与 Energy Core

Calc Core 管理计算资源（CPU、GPU、NPU、本地、远程、计算服务）：发现计算能力、评估任务需求、选择执行位置、分配计算资源、启停监控、与 Agent/Data/Energy 协作。

Energy Core 负责整个 Grid 的电力与能源管理：**Calc Core 决定在哪里计算，Energy Core 决定当前能源条件允许怎样使用计算资源。** 管理电池电量、外接电源、充放电状态、可用能源、实际功耗、预计续航、设备温度、用户能源预算、最低保留电量、任务预计能源消耗、设备能源优先级。缺失数据必须明确标记为未知，不能伪装成精确测量结果。

能源状态采集：电池百分比、外接电源、充电状态、电池健康、可用能量、充放电功率、预计剩余使用时间、温度、节电模式；含采集时间、来源和精度标记。

能源策略模式：Balanced、Performance、Battery Saver、Emergency Reserve、Offline Completion（允许用户修改）。

任务能源属性：Priority、Deadline、Estimated Runtime、Estimated Energy、Energy Budget、Offline Requirement、Checkpoint Support、Interruptibility、Resumability、Data Locality、Network Dependency、Minimum Compute Capability。
任务类型：Interactive、Deadline-bound、Background、Opportunistic、Offline-required、Online-required。

---

# 第十三部分：离线计算与能源保障

三种离线状态：
1. **Internet Offline**：无法连互联网，局域网内 Node 仍可能互通；可用本地模型、本地文件和缓存；外部 API 不可用；优先局域网资源。
2. **Grid Partition**：部分 Node 断开形成多个设备群；各群独立运行，不互相阻塞；不可访问远程能力标记暂不可用；恢复后同步任务状态和数据变更，避免重复执行、状态覆盖和跨分区冲突。
3. **Standalone Offline**：单机完全独立，仅用本地 Runtime/Unit/模型/数据/工具；任务状态本地保存，Energy Core 本地实例负责能源策略，Node Runtime 负责持续执行、检查点和恢复。

离线任务预检（Offline-required 开始前 9 项）：模型已下载、数据已本地化、Skill/Plugin 已安装、Runtime 依赖就绪、无必须在线外部接口、计算资源充足、能源预算满足、支持检查点、预计完成时间满足期限；不满足须开始前报告。

本地任务保障：本地持久化队列、本地状态、检查点、断网继续、本地重试、恢复同步、幂等或防重、本地资源预算、本地能源策略。

离线能源预留：估算能耗；不足时转移节点、请求接电源、降低计算规模、调整期限、暂停存检查点、启动前说明无法保证完成。

能源事件：PowerSourceChanged、ChargingStarted、ChargingStopped、BatteryLevelChanged、BatteryLow、BatteryCritical、EnergyBudgetChanged、ThermalLimitReached、NodePowerUnavailable、OfflineExecutionRequired。

Power Monitor Unit 平台参考：Windows GetSystemPowerStatus、Linux UPower、Android BatteryManager、HarmonyOS @ohos.batteryInfo。Energy Core 只处理统一能源描述。

Grid 与 Node 双层能源管理：Grid 级协调建议与约束；Node 级本地自治（保护电量、保存状态、继续适合的本地计算）。

---

# 第十四部分：跨平台 Runtime 与移动端

TypeScript First, Native When Necessary。Windows/Linux Node.js 为主；Android Linux-like 用户空间和原生适配；HarmonyOS ArkTS/ArkUI 与原生适配。Rust 用于高性能系统模块，Python 用于专用计算/数据 Unit。

移动端确定 B 类方案：Linux-like 环境，以 Termux 为参考，是可运行本地 Core 和计算任务的完整 Node。两层结构：PIG Runtime Layer + Linux-like Environment。Android 参考 Termux 用户空间模式（不等于完整 Linux 内核权限）；HarmonyOS 单独适配。

Platform Profile：OS、Runtime、CPU/GPU/NPU、内存存储、后台运行能力、系统 API、网络、电源、已安装 Core/Unit、已授权权限。

Unit 分类：Portable、Platform、Hybrid（重点支持 Hybrid）。

Runtime Contract：Lifecycle、Unit Loader、Permission、Storage、Network、Event、Task、Resource、IPC。Node 逻辑生命周期与 OS 进程生命周期分离；任务状态持久化，但不承诺所有任务无损恢复。

---

# 第十五部分：用户交互与设备感知

交互入口：Chat、Display、Pet、语音、键盘、系统通知、浮窗、Terminal、可视化控制台。

Display Core：文档投送、任务结果展示、Agent 状态展示、通知、浮窗、自定义界面、Core 状态与权限管理。

Pet Core 长期目标：语音聊天、悬浮输入、动作控制、移动和收缩、唤起软件、执行授权的设备操作。

Camera Core：可选，严格控制采集、识别、保存和上传。

交互协议：Agent 与 UI 通过统一事件和状态协议交互，Agent 不需要知道界面运行在电脑、平板还是 Pet 上。

---

# 第十六部分：应用场景与能力覆盖

| 场景 | 相关模块 | 关键能力 |
|---|---|---|
| 查询校内树洞 | Search、Agent、Data | 校园数据源接入、检索 |
| 查询体育课地点 | Search、Routine | 校园信息和日程接入 |
| PKUKnow 讲座推荐 | Search、Memory、Analysis | 兴趣画像、活动信息和推荐 |
| ChatGPT 网页版辅助物理讨论 | Account、Agent、Chat | 浏览器会话、上下文传递 |
| 解题和调配计算资源 | Analysis、Agent、Calc、Energy | 任务拆解、计算、能源调度 |
| 会议录音转写总结 | Data、Analysis、Memory | 音频采集、转写和归档 |
| 推荐冷原子讲座 | Search、Memory、Routine | 长期兴趣、学术信息源 |
| 平板电子书辅助学习 | Display、Data、Context | 当前文档、章节和选区获取 |
| 微信消息摘要和浮窗 | Connector、Agent、Display | 消息接入、总结、通知 |
| 作业网站和邮件接入 | Connector、Account、Workflow | 外部应用和账号管理 |
| 电脑写作、平板展示 | Data、Display、Remote | 跨设备投送与同步 |
| 摄像头辅助学习 | Camera、Analysis、Agent | 视觉输入和环境理解 |
| 活动感知与主动提醒 | Life、Routine、Event | 状态判断与通知 |
| 离线计算任务 | Calc、Energy、Data、Agent | 本地任务、能源预留和恢复 |
| 多设备算力分配 | Calc、Energy、Capability Registry | 性能、电量和数据位置联合调度 |

场景验收 12 项：触发方式、需要的上下文、能力需求、Core 和 Unit 依赖、Connector、平台与 Node 要求、权限、正常执行链、离线降级、能源预算、恢复机制、可验证的验收标准。

---

# 第十七部分：可靠性、安全与系统演进

任务约束：最大步骤/委派深度、工具/Token/计算/成本/能源预算、并发、超时、重试、检查点、取消。

故障隔离与可识别故障：Node 离线、网络不可达、插件故障、权限不足、资源不足、能源不足、外部服务异常、上下文不可用、数据同步冲突。

审计：谁发起、哪个 Agent、哪个插件、涉及哪些数据、哪些权限、什么结果、是否超限、是否经用户批准。

自我演进约束：接口兼容性检查、可回滚、权限变化重新评估、新 Core 架构审查。

---

# 第十八部分：实施路线

- Phase 0 总体架构深化：PIG SDK、Node 身份与注册、Runtime Contract、Manifest、Capability Registry、Connector Contract、Context/Memory 数据模型、统一身份权限、能源数据模型、任务与事件接口。
- Phase 1 单 Node 最小系统：Node Runtime、Core/Unit Loader、基础插件管理、Provider、Agent 执行、最小 Data Core、本地权限、日志审计。
- Phase 2 跨设备 Grid：Node 注册、心跳、能力发现、跨 Node 调用、远程任务、数据访问、断线恢复。
- Phase 3 能源感知计算：Power Monitor Unit、Energy Core 基础、预算、Calc 联动、能耗估算、设备调度、本地能源自治。
- Phase 4 Context 与 Memory：Context Manager、Session/Task Context、Long-term Memory、Knowledge Retrieval、Skill、Snapshot、记忆更新纠错。
- Phase 5 Connector 与插件生态。
- Phase 6 移动端 Node。
- Phase 7 离线和多设备智能调度。
- Phase 8 主动服务与自我演进。

注意：v1.2 路线将 Context/Memory 放在 Phase 4，但任务书将 Context/Memory 设计列为任务一（设计优先级与实施阶段不同，需在 v1.3 中协调说明）。

---

# 第十九部分：目前的决策状态

状态说明：已确定 / 设计目标 / 推荐 / 待议。

- ARCH-001~007：Node 独立（已确定）、Core Grid 级逻辑能力（已确定）、Core 跨 Node 实例（已确定）、Unit 混合归属共享（已确定）、Plugin≠Unit（已确定）、Local/Federated/Replicated（设计方向）、Core/Unit 清晰边界（已确定）。
- PLATFORM-001~008：TypeScript First（已确定方向）、不同平台不同 Runtime（已确定）、移动端可装 Core（已确定）、Linux-like（已确定）、Termux 参考（已确定）、Runtime Contract（推荐）、Capability Registry（推荐）、Portable/Platform/Hybrid（推荐）。
- DATA-001~008：Data Core Grid 级（已确定）、混合分布（已确定）、Namespace 独立权威索引（已确定）、跨 Namespace 引用（已确定）、统一 Object（推荐）、Manifest/Search Index 分离（推荐）、内容寻址版本化（推荐）、离线修改合并（推荐）。
- EVO-001~006：Evolution 生成修改插件（已确定）、社区发布（已确定）、四类来源（已确定方向）、自动发现评估推荐（已确定）、分级自主安装（已确认推荐方向）、Evolution 生成维护 Connector（已确定）。
- CTX-001~003：Context 与长期 Memory 分离（推荐）、支持设备/应用/文档/任务/会话信息（设计目标）、Context Manager 横向基础服务（推荐）。
- PROTO-001~006：内部统一 Contract（设计目标）、研究 MCP/A2A/AG-UI/CloudEvents（推荐）、协议 Adapter（推荐）。
- PERM-001~005：权限尽量开放（已确定方向）、智能门控（已确定方向）、风险分级（推荐）、AI 分析 + Policy Engine 最终授权（推荐）、沙箱与权限分离（推荐）。
- ENERGY-001~012：能源模块（已确定）、命名 Energy Core（推荐）、与 Calc 分离（推荐）、每 Node 采集（设计目标）、调度考虑电量预算（设计目标）、最低电量预留（推荐）、动态分配（设计目标）、离线预检与继续（已明确要求）、三种离线状态（已确定）、双层能源自治（推荐）、能耗估算（待研究）、长期能源统计（待研究）。

---

# 第二十部分：未解决、待议和必要需求

- A. Context 与 Memory（最高优先级，15 问：Context 领域模型、Context Manager 内部结构、环境/选区获取、多设备 Context 关联、记忆类型、事实/偏好/经历/关系/项目状态表示、生成更新删除时机、新旧冲突、来源时间可信度、避免推测存为事实、Memory/Skill 边界、多 Agent 共享、Snapshot 预算、知识图谱时间关系、用户查看纠正管理；研究五个开源项目）。
- B. Evolution 与 Connector（最高优先级，10 问 + Connector Contract 与完整接入示例）。
- C. 协议体系（高，6 问 + 协议分层图、映射表、端到端示例）。
- D. 智能权限门控（最高优先级，10 问 + 权限模型、风险分类、决策流程）。
- E. Calc 与 Energy 联合调度（最高优先级，14 问 + 能源数据模型、联合调度流程、三种离线测试方案）。
- F. Data Core（高，10 问 + 数据模型与读写同步流程）。
- G. Core 边界（中高，7 问 + 职责表与依赖图；含 Provider/Router、Memory/Skill 合并、Context Manager 部署、Event/Policy 部署、Routine/Workflow/Life、Search/Connector、新 Core）。
- H. 移动端与 Runtime（中高，9 问 + 平台能力矩阵）。
- I. 应用场景与交互（高，10 问 + 场景覆盖矩阵、执行链、验收标准）。

---

# 第二十一部分：后续智能体设计任务书

21.1 以 v1.2 为唯一总体架构交接基线，继承已确认决策，解决 Context/Memory、Connector、协议、智能权限、Calc/Energy 和应用场景可实现性。

21.2 设计原则：继承确认决策；区分已确认/推荐/待议；不随意增加 Core；研究开源实现与协议；区分理论可行/已有实现/平台实际能力；不把开源项目直接拼装成依赖；不只给概念描述；提供组件边界、数据模型、执行流程和接口设计；保留所有实际场景；优先跨设备/离线/能源/权限；未经授权不直接大规模代码实现；不重复询问已明确问题。

21.3 任务顺序：1 Context/Memory → 2 Energy/Calc → 3 Evolution/Connector → 4 协议与统一 Contract → 5 智能权限 → 6 Data Core 深化 → 7 应用场景覆盖 → 8 总体架构修订。

21.4 十份必须交付文件（均须明确：已确认决策、推荐设计、待议事项、不能确认的技术限制、实现依赖、验收方法）：
1. PIG Context 与 Memory 架构专项设计
2. PIG Calc 与 Energy 联合调度设计
3. PIG 离线计算与能源保障设计
4. PIG Evolution Core 与 Connector 设计
5. PIG 协议体系与统一 Contract 设计
6. PIG 智能权限与风险门控设计
7. PIG Data Core 深度设计
8. PIG 应用场景能力覆盖矩阵
9. PIG 架构决策记录 ADR
10. PIG 总体架构 v1.3 修订稿

---

# 第二十二部分：PIG 最终愿景

Grid 组织设备；Node 独立运行；Runtime 执行；Core 领域能力；Unit 具体实现；Plugin 扩展分发；Evolution Core 能力演进；Connector 外部应用接入；Data Core 数据资源；Memory Core 长期记忆；Context Manager 当前上下文；Agent 智能协作；Calc Core 计算资源；Energy Core 能源管理；Policy Engine 权限决策。它们通过统一契约协作。

最终愿景：一个由用户掌控、跨设备运行、具备长期记忆、统一外部接入、能源感知、离线自治和自我演进能力的 Personal Intelligence Grid。

---

# 附录：新对话交接说明

1. 确认理解本文架构和决策状态；2. 保留所有已确定决策；3. 不重问已解决问题；4. 从高优先级未解决事项深入；5. 研究开源项目实际架构和接口；6. 优先 Context/Memory、Calc/Energy、Connector、协议和智能权限；7. 按具体场景验证；8. 最终修订总体架构。

**重要：用户希望与智能体逐项深入讨论，可以提出技术方案、比较不同路线并指出设计缺陷。不要为了快速结束讨论而擅自替用户确定尚未确认的关键决策。**
