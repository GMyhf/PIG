# PIG 离线计算与能源保障设计

**版本：** v1.0（任务二交付物，交付物 3）
**日期：** 2026-12-23
**基线：** 《PIG 总体架构 v1.2》+《PIG 架构决策记录 ADR》ADR-0007 ~ ADR-0011（含 ADR-0009 分区防重）
**配套文档：** 《PIG Calc 与 Energy 联合调度设计》

---

## 1. 已确认决策

- **三种离线状态（ENERGY-009，已确定）**：必须支持 Internet Offline、Grid Partition、Standalone Offline；三种状态网络特征不同，调度与保障逻辑必须区分，不能笼统当一个“离线模式”。
- **离线预检与继续执行（ENERGY-008，已明确要求）**：`Offline-required` 任务启动前必须通过 9 项预检；不满足须在开始前报告问题，不做无条件完成承诺（12.2 / 13.4）。
- **双层能源自治（ENERGY-010 推荐 + 13.7）**：Grid 级协调不可用时，Node 本地能源自治必须能独立保护电量、保存任务状态、继续适合本地执行的计算。
- **分区防重复执行（ADR-0009，已确认）**：只读与纯本地计算可在各分区继续；外部副作用操作持有效租约执行，租约丢失即暂停；外部接口不支持幂等键时在租约不确定下宁可延迟不重发。

---

## 2. 推荐设计

### 2.1 连接拓扑状态模型（与三种离线状态一一对应 + 明确转换判据）

Node Runtime 维护 `ConnectivityState`（基于远端探针、局域网发现和 Grid 节点心跳综合判断，带 `detectedAt` 和 `staleAfterMs`）：

| 状态枚举 | 判据 | 对应 v1.2 状态 | 可用资源边界 |
|---|---|---|---|
| `online` | 外网探针可达 + 目标 Grid 节点可达 | 正常态 | 本地 + 可达 Grid + 已授权云端 API |
| `internet_offline` | 外网探针失败（区分 DNS/网关失败），但本地网关/局域网内其他 Grid Node 心跳可达 | 状态一：Internet Offline | 局域网内各 Node 可用的模型服务 Provider 端点、已装垂类小模型与本地数据/工具；公网 SaaS API 不可用 |
| `grid_partition` | 原属于同一 Grid 的部分节点心跳不可达（无论本机是否还能上外网）；每个可达子图是一个连通分区（Partition） | 状态二：Grid Partition | 当前连通分区内的能力；若本机仍通外网，云端 API 仍可用（须按权限与数据出境检查） |
| `standalone` | 无任何其他 Grid Node 可达；同时若外网也不通则外网能力也不可用（Standalone Offline 严格形态为完全断网） | 状态三：Standalone Offline（完全独立运行） | 仅本机 Runtime、已安装 Unit/Plugin（含已装的垂类小模型）、本地数据；通用 LLM 步骤在无外部模型服务时标不可用 |

注意：`internet_offline` 与 `grid_partition` 可能同时成立（既断外网又分成多个局域网段）。实现上用两个正交维度记录：`wanReachable: bool` 与 `partitionView`（当前可达 Node 集合哈希 + 各节点最后心跳时间），向策略层呈现为组合状态，避免“连不上外网但局域网通”和“局域网也断了”混为一谈。状态切换通过事件 `ConnectivityChanged` 通知 Calc/Energy/Agent/Workflow。

**转换与抖动处理**：心跳失联需连续 N 次（默认 3 次，超时窗口默认 15~30 秒）才判节点不可达，防 Wi-Fi 瞬时抖动导致频繁重调度；恢复可达后进入 `reconciling`（对账）子状态，完成对账后再允许参与新调度。

### 2.2 离线任务预检（9 项强制检查的具体实现）

任务标记 `offlineRequirement`：`must_offline`（Offline-required，必须离线可跑）/ `offline_preferred` / `online_required`（Online-required，必须连接特定外部服务）。对 `must_offline` 或即将进入离线执行的任务，执行预检器 `OfflinePreflight`：

| # | 预检项 | 代码级检查方法 | 失败时的处理动作（不自动开跑） |
|---|---|---|---|
| 1 | 模型服务可达 / 垂类模型就绪（ADR-0040） | 区分两类：① 含通用 LLM 步骤 → 检查任务所需模型服务端点（Provider Core 中的外部 API 或局域网内已配置的模型服务）在当前目标离线状态下是否可达（Standalone 完全离线且无外部模型服务时直接判 fail，不用本地开源 LLM 替代）；② 纯本地垂类小模型任务（ASR/Embedding 等）→ 查对应模型文件在目标 Node 本地存在且 SHA-256 校验通过 | LLM 端点不可达时报告“LLM 步骤依赖外部模型服务，当前离线不可用”，建议剥离纯本地计算子任务或挂起待恢复；垂类模型文件缺失时报告体积并提供“趁在线先预下载”动作 |
| 2 | 数据已本地化 | 输入数据集 `ObjectRef` 在目标 Node 有本地原件或持久副本（`Primary/Replica`，不是 `On-demand` 远端链接） | 报告未本地化对象列表与体积；提供 LAN 预同步动作 |
| 3 | Skill 和 Plugin 已安装 | 比对任务声明依赖清单与本地 Plugin Registry / Skill 包版本（含校验签名兼容） | 列出缺失包名与版本；有本地离线安装包时可一键安装，否则提示联网安装 |
| 4 | Runtime 和依赖就绪 | 检查目标 Unit 在目标 Platform Profile 上支持（如 Python 包、原生库、Termux 环境）且本地自检命令通过 | 报告缺依赖项；给离线安装或换兼容 Node 建议 |
| 5 | 无必须在线外部接口 | 按任务调用链/Workflow DAG 静态分析每个步骤 Connector 的 `networkDependency` 声明：`online_only` 步骤存在则失败；`unknown` 且含外部工具调用的步骤默认标风险 | 列出必须联网的具体步骤，给出不依赖 LLM 的本地方案（如改用纯脚本计算/规则步骤替代 LLM 步骤）或建议改 `online_required` 到恢复后再跑 |
| 6 | 计算资源充足 | 目标 Node `minComputeCapability`（内存余量、磁盘剩余空间需容纳临时文件与检查点、CPU/GPU 能力）满足 | 报告缺口（如磁盘需 12GB 剩 4GB）；建议清理缓存或换节点 |
| 7 | 能源预算满足 | 用 `TaskEnergyEstimate.conservative` 对比 `E_allocatable`（已扣 `E_reserve` 和 `E_committed`），且预计 `t_conservative` 在可预期供电时长内 | 报告量化缺口 Wh；触发能源预留阶梯（2.4 节） |
| 8 | 支持检查点（满足条件时强制） | 若 `t_conservative` 超过用户设定阈值（如 15 分钟）或属于关键保障任务，则要求 Unit `checkpointSupport != 'none'`；短任务允许豁免但明确标注“中断需重跑” | 报告该 Unit 不支持检查点；请求用户接受“失败重跑”风险或改派支持检查点的实现 |
| 9 | 预计完成时间满足期限 | `now + T_queue + t_conservative <= deadline`（有 `deadline` 时） | 报告预计超时时间与保守工期；建议换更快节点/缩小规模/放宽期限 |

预检输出结构化 `PreflightReport`：`{ overall: 'pass' | 'warn' | 'fail', checks: [{ id, status: 'pass'|'warn'|'fail', detail, missingItems[], suggestedFixes[] }], estimate, checkedAt, validUntil }`。`validUntil` 建议短期有效（如 5 分钟），因为电量与网络状态会随时间变化；从预检通过到真正开跑之间状态恶化时，本地执行器在启动前做快速复核。

**在线预检 vs 离线预检**：即便在 `online` 状态提交 `must_offline` 任务，也按上述标准检查（目的是让用户提前下载好模型数据再出门，或确认断网后真能跑）。

### 2.3 本地持久化任务队列、状态与恢复

每个 Node Runtime 内置本地持久化任务存储（SQLite，单写者队列避免并发写损坏）：

- **表结构核心**：`tasks`（任务定义、目标 `goal` 引用、输入 `ObjectRef[]`、当前状态 `status`、优先级、能源/时间预算、截止时间、权限凭证引用、`attemptId`、`fencingToken`、当前检查点引用 `checkpointRef`、重试计数 `retryCount`、创建节点 `originNodeId`、最后执行节点 `lastNodeId`）、`task_steps`（步骤序号、类型 `readonly | pure_local | side_effect`、状态、幂等键 `idempotencyKey`、结果 `ObjectRef`）、`task_ops`（append-only 状态变更与进度事件日志，用于跨分区同步对账）。
- **任务状态机**：`created → preflight → queued → scheduled → running → (paused_checkpoint | recovering | retrying) → succeeded / failed / cancelled`；跨分区恢复时允许 `running`（原持有者失联但租约未确认终止）进入 `reconciling` 而不是直接重跑。
- **幂等执行保护（进程内/本地崩溃恢复）**：
  - 每次任务尝试有唯一 `attemptId`；每个步骤有稳定 `idempotencyKey = hash(taskId, stepIndex, attemptEpoch)`（跨重试时若外部支持幂等键则用逻辑键 `hash(taskId, stepIndex)`，使同一步重复提交被外部或内部去重）。
  - 步骤完成先落结果 `ObjectRef` 与 `task_steps` 状态，再推进下一步指针；进程崩溃重启后从最后一个已提交步骤恢复，不从头重做已完成的纯本地步骤。
- **本地重试与退避**：区分错误类型——`transient`（临时资源不足、网络闪断、工具超时）按指数退避 + 随机抖动本地重试（上限可配，默认如 3 次）；`fatal`（权限不足、模型不存在、参数错误）不重试直接报告；`resource_energy`（电量不足/过热）不盲重试，转 `paused_checkpoint` 等待能源事件（如 `ChargingStarted`）唤醒。

### 2.4 离线任务能源预留与保障阶梯（13.4 落地）

- **预留动作**：通过预检第 7 项后，在目标 Node 的 `EnergyBudgetLedger` 登记一笔 `EnergyReservation { reservationId, taskId, energyWh: estimate.conservative, validUntilTaskStart, state: 'active' }`，计入 `E_committed`。预留不是锁死真实化学电量，而是**记账保留额度**，防止后续调度把这份电派给别的后台任务。
- **运行中持续监控**：Power Monitor Unit 对比实际消耗速率与预估值：
  - 若实际耗电速率显著高于估算（连续窗口超出阈值，如 `actualRate > 1.5 × estimatedRate` 持续 2 个采样周期），本地 Energy 自治模块**立即重算预计完成剩余能耗 `E_remaining_est`**。
  - 若 `E_now - E_remaining_est < E_reserve`（即继续跑会吃穿最低保留电量），触发以下**离线/低电保障阶梯**（按顺序尝试，不静默跳步）：
    1. **转移节点**：通过当前仍可达的局域网/Grid 找到有预算且模型数据可得的 Node 执行 L1/L2 迁移（离线状态下仅限当前可达分区内的节点）。
    2. **联系用户接外部电源**（最低限度必须做的通知动作）：本地弹出高优先级通知“任务还需约 X Wh / 预计 Y 分钟，当前电量将在 Z 分钟后触及保留线，请接通电源”，同时给出倒计时与当前已保存检查点位置。
    3. **降低计算规模/档位**：若 Unit 声明支持弹性降级（如减小 batch、降低推理并行线程、调整垂类计算精度或批次参数——须不影响任务输出语义契约），自动或询问后降档。
    4. **调整任务期限**：非硬截止任务自动顺延 deadline 并记录事件；硬截止任务把“预计无法按期”如实报给用户，不虚报正常。
    5. **暂停并保存检查点**：用户指定超时未回复且继续运行将跌破 `E_reserve` 时（按 ADR-0008 默认安全策略，除非用户预设允许动用保留电量的比例）→ 主动 `pause_and_checkpoint` 保存现场，任务进入 `paused_checkpoint`，挂起等待 `PowerSourceChanged` / `ChargingStarted` / `BatteryLevelChanged` 恢复事件后自动续跑（无需用户重新发起任务）。
- **Stand-Alone 离线恢复事件源**：单机离线时不能靠云端推送“恢复”信号，所有唤醒源必须来自本机 Power Monitor 事件或定时自检定时器（ wakeup timer，需考虑平台休眠限制）。

### 2.5 Grid Partition 防重复执行与网络恢复同步（细化 ADR-0009）

**执行租约模型：**
- 对有副作用的任务，调度中心/任务发起方作为 **Lease Authority（租约签发者，逻辑角色，可设在任务指定主节点）** 签发租约：
  `Lease { taskId, holderNodeId, leaseEpoch, expiresAt, fencingToken }`。
- 持有者须每 `leaseTtl/3` 周期向 Lease Authority 续约（建议 `leaseTtl` 默认 60~120s，可配）。
- **分区发生时**：
  - 持有者所在分区若无法联系 Lease Authority（Authority 在另一分区），持有者手里的租约在 `expiresAt` 到期后即失效——**不能自己给自己续命**（防止时钟/信任分裂）。
  - 其他分区即使有任务排队副本，也必须先向 Authority 申请租约（且确认原租约已过期/终止）才能执行副作用步骤。
  - 纯本地计算/只读步骤无需跨分区租约，可在各分区继续推进，结果写入各分区本地暂存对象（带分区来源标签）。

**外部世界不受 `fencingToken` 约束的诚实处理（关键工程正确性）：**
- PIG 内部存储（Data Core、任务状态库）写接口强制校验 `fencingToken`：小于当前已提交 token 的写入一律拒绝（防旧持有者迟到写入覆盖新状态）。
- 外部不可逆副作用（如发微信/邮件、提交表单）外部服务器**不认识** PIG 的 `fencingToken`：
  - 若 Connector 原生支持业务幂等键（如部分支付/表单 API 的 `Idempotency-Key`）→ 传稳定 `hash(taskId, stepIndex)`。
  - 若不支持幂等键（多数网页表单/邮件）→ 执行策略默认 **`at_most_once_pause`**：只有在持有有效租约且与 Authority 心跳正常时才提交发送；若发送前心跳断，暂停该步骤标记 `blocked_uncertain`（而不是离线照发），恢复连通并核对状态（如查已发件箱是否已有该消息）后再决定补发还是跳过。把“可能已发出但未收到回执”的状态如实标为 `uncertain`，交用户确认，不自动重发！

**恢复后同步（对账协议 `reconcilePartition`）：**
1. 各分区先交换 `task_ops` 摘要区间（按任务 `taskId` + 单调序号区间拉取缺失操作日志）。
2. **状态合并**：以因果/序号推进任务步骤状态；若同一 `taskId` 在两个分区产生了不同执行分支（如双方都在纯本地模式下跑了同一后台任务）→ **不静默覆盖**：主分支按权威任务 `attemptId` 与 `fencingToken` 选取，另一分支结果保留为备选 `ObjectRef`（标记 `divergent_branch`），无副作用冲突且内容相同则合并去重。
3. **副作用对账**：逐项核对跨分区合并后的 `task_steps` 副作用记录，只有确认 `succeeded`（有回执或幂等查询确认）的步骤标记完成；`uncertain` 的集中生成一份用户待确认清单（“以下 2 条消息因断网无法确认是否已发出，请查看”）。
4. **记忆与数据同步**：记忆冲突走任务一 `memory_ops` / `conflictGroupId` 机制；普通文件冲突走 DATA-008 规则（冲突不静默覆盖）。

### 2.6 三种离线状态下的典型执行链

- **状态一 Internet Offline（如外出断外网但家里笔记本与服务器在同一局域网，或热点局域网）**：
  - Agent 收到请求 → Context Manager 本地组装（本地记忆/数据直接可用）→ 任务含外部搜索 API 步骤被标 `online_only` → Workflow/Agent 自动替换为局域网内 Search 节点已有索引或跳过外部步骤并说明 → 本地/局域网内模型推理（Calc 选局域网内算力空闲节点）→ 结果本地持久化。外部云端 AI Provider 全部标不可用，不卡死等待超时（Provider 可用性缓存按 `internet_offline` 状态快速失败）。
- **状态二 Grid Partition（如宿舍网与校园网隔离，或 VPN 中断）**：
  - 各分区用各自已同步的任务队列副本与 `Capability Registry` 本地视图调度；不可达节点能力标 `temporarily_unavailable`（不全局阻塞，不因此重试风暴）。
  - 依赖远端分区独有数据的任务标记 `waiting_partition`（本地挂起，不占 CPU），不反复报错刷屏；用户可查看“该任务在等待 X 节点重新可达”。
  - 各分区本地事件与状态正常记录；恢复连通后先 `reconciling` 对账（2.5 节）再恢复跨分区调度。
- **状态三 Standalone Offline（单机完全独立）**：
  - 所有能力查找限定本机 `localhost` Runtime 注册表；启动前跑 2.2 节 9 项预检。
  - 本地 Energy 自治模块 + Power Monitor Unit 闭环工作（采集→账本→限速/暂停/检查点→充电事件唤醒）；任务状态写本地 SQLite，断网期间不尝试远程同步重试消耗电量（网络任务进入指数退避长周期等待或直接标记待同步）。

---

## 3. 待议事项

1. **租约 Authority 的部署位置**：任务发起节点 vs 固定 Grid 核心节点。默认建议“任务创建节点作为初始 Lease Authority，支持租约 Authority 显式迁移（需租约签名转移，防双 Authority）”，迁移协议细节可在协议任务（任务四）一并定稿。
2. **默认 `leaseTtl` 与失联判定窗口**：建议值（租约 60~120s、心跳失联 15~30s）需按局域网 Wi-Fi 实际延迟实测调整；太短易抖动误杀正常任务，太长则分区后要等较久才能安全接管副作用。
3. **“用户重要自动任务”清单**：用户提到“用户自动任务等，优先完成任务”——哪些 Workflow/Routine（如每天抓 PKUKnow 讲座、定时整理邮件）默认算重要自动任务，建议让用户在 Routine/Workflow 配置里勾选 `priorityAutoTask: true`，默认仅用户显式标记或高优先级日程类为 true。
4. **弹性降档范围（ADR-0040 收敛）**：降并发、减 batch、调整本地垂类小模型计算线程等不影响输出语义契约的降载可直接自动做；通用 LLM 任务不做“换本地离线 LLM 降档”（本架构不内置本地 LLM），LLM 算力或模型服务不可用时改派其他可达模型服务端点或报告延期。

---

## 4. 不能确认的技术限制

1. **外部不可逆副作用无法做到 100% 精确一次（Exactly-once）**：在不支持幂等键的外部邮件/网页提交上，若请求已发出但回执丢失且网络随即断开，PIG 无法单方面知道对方是否收到。本设计通过“暂停+对账/查已发记录+标 uncertain 问用户”把重复风险压到最低，但**不能保证所有外部场景零重复**，这是分布式系统客观定理限制，必须如实告知。
2. **进程突然 SIGKILL / 掉电时的检查点新鲜度**：Android 幽灵进程杀手或用户直接关机时来不及执行 `on_demand` 检查点，只能恢复到**最近一次已落盘的周期检查点**，自上次检查点以来的进度必然丢失（重跑该区间），不能承诺无损恢复到断电前一秒。
3. **跨平台检查点二进制兼容性**：若检查点包含原生内存对象、特定 GPU 显存布局或某架构专属序列化（如 PyTorch pickle 绑定特定 CUDA/设备结构），跨 x86 电脑与 ARM 平板恢复可能失败。只有 Unit 显式声明“跨平台可移植检查点格式”（如纯 JSON/安全张量/文本状态）并通过测试才允许跨架构迁移，否则只允许同架构恢复。
4. **休眠/睡眠状态下的定时唤醒不可靠**：笔记本合盖进入 S3 睡眠或手机深度 Doze 时，普通用户态定时器不会准点唤醒；`Standalone Offline` 下的暂停后恢复可能延迟到用户下次唤醒/解锁设备，不能承诺夜间无人值守合盖时准点自启。
5. **局域网互访受 AP 隔离与防火墙限制**：状态一假设“外网断但局域网 Node 能互通”，但校园网/公共 Wi-Fi 常开启客户端隔离（AP Isolation），设备在同一 Wi-Fi 下也互相访问不到。Remote Core / Power Monitor 预检须实测内网连通性，不能只看“连着同一个 SSID”就假设 `internet_offline` 下局域网能力可用。
6. **离线时通用 LLM 不可硬替代**：单机离线且无外部模型服务时，LLM 步骤在预检第 1 项判不通过或挂起待恢复，不用本地开源 LLM 替代。本地垂类小模型（如 ASR）离线可用，但不同档位模型识别精度有差异；预检报告只承诺端点可达性、资源与时间维度可行性。

---

## 5. 实现依赖

- 交付物 2（Calc/Energy 联合调度）中的 `EnergyBudgetLedger`、`PowerSnapshot`、检查点迁移协议（L1/L2、`fencingToken`）。
- Node Runtime 本地持久化任务队列与 `task_ops` 日志（Phase 1 单机最小任务系统即应内建 append-only 任务日志，为后续 Phase 7 离线分区对账打基础，避免后期重构）。
- Data Core 的本地 Object 可用性标识（区分 `Primary/Replica` 与 `On-demand` 远端链接，预检第 2 项依赖此区分）与离线版本/分支合并接口（DATA-008）。
- Remote Core 的内网节点发现与可达性探测（区分公网 WAN 探针、局域网 LAN 探针、Grid 点对点心跳三种通道）。
- Event System（能源事件、连接状态事件）与 Display Core 本地通知通道（离线弹窗必须走本机 OS 通知接口，不依赖云端推送服务）。
- 各 Unit Manifest 扩展字段（供预检读取）：`networkDependency`（`none | optional | online_only` 及作用步骤）、`checkpointSupport`、`resumable`、`portableCheckpoints`、`minComputeCapability`、弹性降档参数支持声明。

---

## 6. 三种离线状态测试方案（任务书强制交付要求）

### 6.1 故障注入测试环境搭建

- **拓扑**：至少 3 个独立 Node 进程/机器（Node-A 主力笔记本、Node-B 辅助桌面/服务器、Node-C 平板/另一终端），运行真实 PIG Runtime、本地任务 SQLite、Power Monitor（接模拟电源适配器或用 OS 电源接口+测试覆盖文件注入）和至少一个可本地运行的测试 Unit（如本地 Paraformer ASR 垂类 Unit 或确定性计算 Unit，外加一个模拟外部 API 的本地 HTTP Mock Server 充当“外部副作用服务”并带请求计数器）。
- **断网注入手段（分层）**：
  - 进程级网络命名空间/防火墙规则（Linux `iptables`/`nftables` 或 `unshare -n`、Windows 防火墙规则阻断特定端口/IP）：精准模拟“只断外网保留 LAN”、“A-B 断但 A-C/B-C 通的分区”、“完全断网”。
  - 逻辑代理层断链开关（PIG Remote Core 传输适配器增加测试用 Drop Filter，丢弃指定目标心跳与 RPC）：跨平台（含不便改防火墙的系统）可重复执行，且能精确指定断哪条边。
- **电源注入手段**：Power Monitor 数据源抽象为接口，测试时用 `SimulatedPowerSource` 替换真实硬件读取，按脚本推进 `电量 80% → 40% → 20% → 15%`、`AC → Battery`、`thermal: nominal → serious → critical`，无需真的耗光电量即可反复回归测试；最后再做一轮真实拔电源线的人工验证。

### 6.2 状态一：Internet Offline 测试用例

1. **断外网留局域网连通**：用防火墙只放行 RFC1918 内网与局域网节点互访，封外网出口。
   - 验收：10~30s 内检测到 `wanReachable=false`、`internet_offline` 事件发出；局域网 Node 心跳保持在线；外部云端 Provider/搜索 API 快速标记不可用（单次失败即熔断或按预设重试上限快速失败，不每次请求卡 60s 超时）。
2. **局域网模型服务互调**：在局域网内的 Node-B 配置一个可达的模型服务 Provider 端点（用户自备模型服务），Node-A 无本地 LLM 但局域网可达 B 的模型服务。
   - 验收：A 上提交的模型推理请求通过 Provider Core 路由到局域网 B 可达的模型服务端点执行并返回正确结果；任务中附带一个“在线网页搜索”步骤时，预检/执行链明确标该步骤不可用或走局域网替代源，整体不因外部步骤无限挂起。
3. **假局域网（AP 隔离）验证**：开启 AP 隔离或阻断点对点内网端口，仅保留外网断开状态。
   - 验收：系统实测内网不可达，正确落入 `standalone`（本机独立）而不是误信 `internet_offline` 去调不可达的 B 节点。

### 6.3 状态二：Grid Partition 测试用例

1. **分区不互相阻塞**：三节点全连通时提交分区 A（Node-A）和分区 B（Node-B、C 组成可达子群）各自的后台任务，然后切断 A 与 {B,C} 之间链路（保留各自内网）。
   - 验收：两侧各自识别当前连通集合，继续执行各自本地/纯计算任务；跨分区不可达任务标 `waiting_partition`，无 CPU 空转重试风暴；A 本地交互界面与 Agent 仍可正常使用。
2. **副作用防重（核心验收）**：向系统提交一个含“调用 Mock 外部计数服务发送 N 次写请求”的有副作用步骤的任务，设计两种断连时机：
   - (a) 执行前租约有效，执行中切断与 Lease Authority 的通信（Mock 服务本身若在可达侧需区分可达域——用逻辑 Drop Filter 只断租约续约通道，或断 Authority 所在方向但任务在另一侧）使租约到期：验收租约到期后**不再发起新的副作用写请求**；Mock 收到的请求数不超过已授权租约窗口内已发出的数量。
   - (b) 两个分区同时持有过期任务副本试图推进同一副作用步骤：验收无有效租约方绝不执行；支持幂等键的接口带相同幂等键只生效一次（Mock 计数=1）；不支持幂等键且回执丢失的场景，步骤状态进入 `uncertain/blocked_uncertain` 而非盲目重发（Mock 计数不翻倍）。
3. **分区并发纯本地分支合并**：断联期间 A 和 B 各自对同一任务的不同可并行子任务产出中间结果，并各自产生本地记忆更新。
   - 验收：网络恢复后进入 `reconciling`，`task_ops` 对账无重复步骤提交；结果 Object 正确汇总（或分歧分支并存标注），无静默覆盖；记忆合并走 `conflictGroupId` 规则。
4. **旧持有者迟到写入拦截（Fencing）**：A 持有旧 token 被判定失联，B 获新 token 接管并写入新检查点；随后恢复 A 网络，A 尝试提交旧进度/结果。
   - 验收：状态服务拒绝 A 的过期 `fencingToken` 写入，A 本地任务被标记为已被接管/终止并停止本地推进（或仅保留只读分支），不发生双主覆盖。

### 6.4 状态三：Standalone Offline 测试用例

1. **9 项预检逐项失败注入**：构造 9 个变体任务，分别只破坏其中 1 项条件（如配置当前离线不可达的模型服务端点或删掉本地垂类模型文件模拟未就绪、输入设为 `On-demand` 远端引用、把某步标 `online_only`、把 `E_now` 模拟到预留线以下、关检查点支持等）。
   - 验收：每种情况下预检均在任务开始前返回 `fail`，对应项编号准确，错误报告含具体缺失项与可执行建议；任务绝不进入 `running`。
2. **断网期间能源不足 → 自动暂停存检查点 → 插电自动续跑**：模拟单机电量从 60% 以超预估速度下降（验证超预估监测），跌到接近 `reservePercent` 红线。
   - 验收：系统按阶梯先尝试本机允许范围内降载（若支持），随后发出本机通知；继续触线时自动保存检查点并将状态置为 `paused_checkpoint`，电量未跌破安全底线；随后模拟接入外部电源（`ChargingStarted` 事件），任务**无需人工重新发起**自动从最近检查点续跑直至完成，最终结果正确。
3. **进程被强杀与重启恢复**：在任务运行到检查点之后（约 70% 进度）直接用 SIGKILL 杀 Runtime 进程（模拟手机杀进程/崩溃）。
   - 验收：重启 Runtime 后从本地 SQLite 读到持久任务状态，从最近检查点恢复执行，已完成且不依赖重跑的步骤不重复执行；因强杀丢失的最后一段区间被如实计入重跑日志。
4. **完全无外部依赖运行验证**：运行期间断开本机所有网络接口并观察出站网络连接（如 `netstat` 或系统监控）。
   - 验收：纯本地离线任务全过程无任何外网连接尝试阻塞执行；任务状态、日志与记忆写入全部落在本地磁盘。

### 6.5 与能源联合调度的联动回归

将以上三种断网脚本与交付物 2 的 `EnergyBudgetLedger` 测试组合：在 Internet Offline 的局域网内把重任务从电池电量 30% 的笔记本迁移到局域网内插电的桌面机，验证迁移后原笔记本的能源预留额度被释放、总账本不超卖、用户手边活跃设备未被误派后台重载。
