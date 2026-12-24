# PIG Calc 与 Energy 联合调度设计

**版本：** v1.0（任务二交付物，交付物 2）
**日期：** 2026-12-23
**基线：** 《PIG 总体架构 v1.2》+《PIG 架构决策记录 ADR》ADR-0007 ~ ADR-0011
**配套文档：** 《PIG 离线计算与能源保障设计》（交付物 3）、《能源平台能力核查》（`docs/research/能源平台能力核查.md`）

---

## 1. 已确认决策

| 决策 | 内容 | 依据 |
|---|---|---|
| Calc / Energy 分离 | Calc Core 决定“在哪里、用什么计算资源跑”；Energy Core 决定“当前能源条件允许怎样用”。Energy 不替代 Calc 做全部调度决策 | v1.2 12.2 推荐 + ENERGY-003 |
| 能源数据真实性 | 每个 Node 采集电源状态；缺失或硬件不支持的字段显式标 `unknown`，过期数据标 `stale`，绝不把未知当 0 或把无电池当 100% 电量 | ENERGY-004 + 12.2 |
| 能耗估算方式（ADR-0007） | 区间估算（`min / expected / conservative`）+ 历史执行自校准；预检与预算预留按 `conservative` 卡线 | 确认 Q1-A |
| 调度优先级原则（ADR-0008） | 用户自定义六层原则：安全硬红线 → 用户体验/手边设备保护 → 联系用户保底 → 核心保电与电量约束 → 闲置插电优先 → 特殊情况（截止红线/用户重要自动任务）优先完成 | 确认自定义方案 |
| 移动端保活方向（ADR-0010） | 采用原生 Android 服务壳 + Linux-like 计算环境协同，提升后台保活并保留原生算力桥入口；仍强制要求检查点恢复 | 确认 Q4-B，并入任务六 |
| 调度 A-B 结合（ADR-0011） | “公式管常规与底线，智能体管例外权衡，Policy Engine 管终审”三层结构 | 确认 Q5 结合方向 |

---

## 2. 推荐设计（模块、数据模型、算法与流程）

### 2.1 组件职责与边界

- **Power Monitor Unit（Platform Unit / Hybrid Unit）**：每个 Node 安装的平台采集单元，直接调 OS 电源/热 API，产出统一 `PowerSnapshot` 与电源事件。只采集，不做调度决策。
- **Energy Core（Grid 级逻辑 + 每 Node 本地实例）**：
  - 汇总各 Node `PowerSnapshot`（本地实例管本机自治，Grid 协调角色汇总全网快照）。
  - 维护每 Node **能源预算账本 `EnergyBudgetLedger`**（可用能量、最低保留红线、已被运行中/已承诺任务预留的能量）。
  - 输出给 Calc Core 的 **`EnergyConstraint`**（硬约束 + 软代价 + 有效期）。
  - 执行用户能源模式（Balanced / Performance / Battery Saver / Emergency Reserve / Offline Completion）对应的参数预设与状态切换。
- **Calc Core**：维护计算资源目录（Node CPU/GPU/NPU 能力与实时负载、队列深度、模型装载状态），接收任务 `TaskComputeProfile`，通过硬门槛过滤和评分选择执行节点与资源档位（线程数/功率档），执行任务派发、监控和迁移。
- **智能体在调度中的位置（ADR-0011）**：负责任务拆解时的 `TaskComputeProfile` 标注，以及例外冲突时的 Top-K 方案权衡排序；无直接改写硬约束的权限，最终放行由 Policy Engine 和确定性代码完成。

### 2.2 能源数据模型 `PowerSnapshot`

```ts
type DataQuality = 'measured' | 'estimated' | 'unknown';
interface FieldMeta { quality: DataQuality; source: string; }

interface PowerSnapshot {
  nodeId: string;
  collectedAt: string;
  expiresAt: string;                // 建议 60s；超时消费方视为 stale 并触发重采或降级保守策略
  powerSource: 'ac' | 'battery' | 'usb' | 'wireless' | 'dock' | 'unknown';
  chargingState: 'charging' | 'discharging' | 'full' | 'not_charging' | 'unknown';
  // 净供电修正：插着电但负载大于充电功率（边充边掉电）时 netDischarging=true，按电池消耗计
  netDischarging: boolean;
  batteryPercent: { value: number | null; meta: FieldMeta };        // 台式机无电池为 null（非 100）
  availableEnergyWh: { value: number | null; meta: FieldMeta };     // 直读能量或 电量%×可用满充容量估算
  usableFullCapacityWh: { value: number | null; meta: FieldMeta };  // 考虑电池健康后的可用满充 Wh
  dischargeWatts: { value: number | null; meta: FieldMeta };        // 当前平均放电功率（正数=耗电速率）
  estimatedRuntimeSec: { value: number | null; meta: FieldMeta };
  adapterOrInputQuality: 'adequate' | 'limited' | 'unknown';        // 由 Android CAPACITY_LEVEL 或充入功率/净放电推断
  batterySaverOn: boolean | null;
  capacityLevel: 'critical' | 'low' | 'normal' | 'high' | 'full' | 'unknown';
  thermal: { status: 'nominal' | 'fair' | 'serious' | 'critical' | 'unknown'; tempC: number | null; quality: DataQuality };
  health: { cycleCount: number | null; fullChargeDesignRatio: number | null };
  systemLoad: { cpuUtil: number | null; gpuUtil: number | null; memAvailableBytes: number | null }; // 供 Calc 判断空闲度
}
```

平台映射要点（已核实，详见底稿）：
- **Windows**：`GetSystemPowerStatus` 拿 AC/DC、电量、充电、节电、`BatteryLifeTime`；`BatteryLifeTime=-1` 或 `BatteryLifePercent=255` 映射 null/unknown。无电池台式机 `powerSource='ac'`、`batteryPercent.value=null`。瞬时瓦数默认无原生字段 → 用 `estimatedRuntimeSec` 反推或任务功率档估算并标 `estimated`。事件用 `RegisterPowerSettingNotification` / `WM_POWERBROADCAST`。
- **Linux**：优先 UPower D-Bus（`EnergyRate` 瓦、`Percentage`、`TimeToEmpty`、`EnergyFullDesign`、`Temperature`），无 UPower 环境降级读 `/sys/class/power_supply/*/uevent`。
- **Android**：`BatteryManager.getIntProperty(BATTERY_PROPERTY_CAPACITY)`、`BATTERY_PROPERTY_CURRENT_NOW`（负值放电）× `EXTRA_VOLTAGE` 换算 W；`BATTERY_PROPERTY_ENERGY_COUNTER` 为 `Long.MIN_VALUE` 或电流为 `Integer.MIN_VALUE` 时映射 `unknown`；`EXTRA_TEMPERATURE/10` 得摄氏度；`PowerManager` 热回调映射 `thermal.status`；`isPowerSaveMode()` 映射 `batterySaverOn`；`EXTRA_PLUGGED` 映射供电类型；`BATTERY_CAPACITY_LEVEL` 映射 `capacityLevel` 与 `adapterOrInputQuality`。
- **HarmonyOS**：接口适配器骨架预留，字段与权限待任务六真机核实，未核实前字段一律 `unknown` 而非伪造。

### 2.3 能源预算账本与预留（防超卖）

每台有电池 Node 维护 `EnergyBudgetLedger`：

- `E_now`：当前估算可用能量 Wh（带 `DataQuality`）。
- `E_reserve = usableFullCapacityWh × reservePercent`（`reservePercent` 默认 0.20，可按 Node 和用户场景配；插电且 `adapterOrInputQuality='adequate'` 时不以电池容量限制任务，但仍监控热与适配器负载）。
- `E_committed`：已在本机运行或已被调度承诺、但尚未完成的离线/限时保障任务预留能量总和（Σ 各任务 `energyReserveWh`）。
- **可分配能量**：`E_allocatable = max(0, E_now - E_reserve - E_committed)`。
  - 新任务若要求预留能量，必须满足其 `conservative` 能耗（或用户模式指定的系数，见 2.5）≤ `E_allocatable`；预留成功后立即加进 `E_committed`。
  - 任务结束/取消时释放预留并结算差值（实际消耗超出预留的部分记回账本，触发后续任务重估）。
- 当 `E_now` 估算质量为 `unknown`（读不到能量也读不到标称容量）：**默认不给该电池设备派需要保障完成的限时/离线任务**（视为能量不可知高风险），只派可随时中断的轻量 Opportunistic 任务，或提示用户确认。

### 2.4 能耗与工期估算模型（ADR-0007）

- **任务资源画像 `TaskComputeProfile`**（由 Analysis/Agent 在拆解时标注一次，允许用户或规则修正）：
  `taskType`（如 `llm_local` / `asr_transcribe` / `compile` / `web_scrape` / `python_sim`）、`computeClass`（`light` / `cpu_heavy` / `gpu_req` / `npu_opt`）、`modelId?`、`sizeBucket`（如 small/medium/large）、`parallelizable`、`minComputeCapability`（如最低内存、特定指令集/架构）、`checkpointSupport`（`none | periodic | on_demand`）。
- **功率档先验**：按 `(Node 硬件档位, computeClass)` 配默认功率区间 Wh 速率（例如桌面独显满载档 150~250W、轻薄本 CPU 重载档 20~45W、手机重载档 5~12W——仅作初始模板，可由用户配置与标定覆盖，不作为测量值）。
- **工期先验**：按任务规模档与目标 Node 历史基准或设备算力档给 `t_expected` 与 `t_conservative`。
- **自校准历史表 `TaskEnergyHistory`**（本地 SQLite）：每次任务记录 `signature`（`unitId/modelId/sizeBucket`）+ `nodeHardwareClass` + 实际时长 + 实测或估算平均功率 + 估算能量，更新 EWMA（指数加权移动平均）与方差区间。同类样本 ≥5 次后标记 `confidence='medium'`，否则 `low`。
- **估算输出**：`{ runtimeSec: {expected, conservative}, energyWh: {min, expected, conservative}, confidence: 'low'|'medium'|'high' }`。默认 `conservative` 系数取 `expected` 的 1.4 倍（可配，随历史方差自适应放大或缩小，而非永远拍死 1.4）。

### 2.5 联合调度算法（硬门槛 → 评分 → 例外智能权衡）

**Step 1：硬门槛过滤（任一不满足即剔除该候选 Node）**
1. 节点在线/当前网络域可达，Runtime 与该 Unit 平台构建就绪。
2. 任务 `minComputeCapability` 满足（含内存、GPU 实测可用性——未实测通过的 GPU/NPU 不列入能力）。
3. 模型权重与依赖已就绪（远程拉取需联网且计入数据时间成本；Offline-required 必须本地已有）。
4. 任务所需数据可达（本机已有优先；远端数据需网络可达且非 Offline-required 禁止拉取的项）。
5. `PowerSnapshot` 未过期（过期时触发快速重采；重采失败且非市电充足则拒绝保障型任务）。
6. Energy 硬约束：未触发 `Emergency Reserve` 禁跑规则、`thermal.status` 非 `critical`（`serious` 时限制后台重载并发与功率）、扣除 `E_reserve` 与 `E_committed` 后预算满足当前任务要求。
7. 权限与 Data Flow：任务数据允许在目标 Node 处理（跨 Node 传输边界权限）；通用 LLM 调用所需模型服务端点（外部 API 或局域网模型服务）在当前网络状态下可达，本地垂类小模型（如 ASR）权重已在本机就绪。

**Step 2：用户六层原则过滤与打分（ADR-0008）**

候选按层级分流，高层级有合格候选时不因低层级便宜而越级（特殊情况模式除外）：
1. 安全与权限已由 Step 1 保证。
2. **用户体验/手边设备分流**：默认将候选分为两组——`userActiveNow=false` 的闲置组和 `userActiveNow=true` 的手边活跃组。后台非紧急任务**只从闲置组选**；交互任务（Interactive）优先从手边低延迟节点选。若闲置组为空且任务非紧急后台任务 → 按 Energy Policy 排队等待或走“联系用户”询问是否允许占用本机。
3. **常规打分（在选中组内取最低代价）**：
   `Cost = w_t*(T_queue + T_run_expected) + w_e*E_from_battery + w_d*T_data_transfer + w_r*RiskScore - w_u*UserBonus`
   - `E_from_battery`：仅当候选以电池供电（含 `netDischarging=true`）时计入；插电供电充足时该项为 0（只计温度代价）。
   - `T_data_transfer`：远端模型/输入数据传输秒数（模型很大时往往直接决定“传过去算”不如“在数据本地算”，即 Data Locality）。
   - `RiskScore`：该 Node 后台保活可靠性折算（例如纯 Termux 未开原生壳时高、开启原生壳并配置白名单后中低、插电桌面低）。
   - `UserBonus`：用户配置的设备偏好（`preferredNodes` / `avoidNodes`）加权；用户硬指定 `requiredNodeIds` 时直接限定候选集（仍须过安全硬门槛）。
4. **能源模式只调整权重与约束松紧，不改硬红线**：
   - `Balanced`：时间、电池消耗、数据位置均衡权重。
   - `Performance`：`w_t` 大幅提高，放宽后台并发限制（受温度约束）。
   - `Battery Saver`：`w_e` 大幅提高，电池设备仅跑交互或强制本地任务，后台任务优先派给 `adequate` 插电设备。
   - `Emergency Reserve`：非核心任务几乎全部暂停并保存检查点，只保交互与核心服务电量；新任务仅接受 `Interactive` 与用户显式强制项。
   - `Offline Completion`：优先本地/局域网已具备模型与数据的节点，避免依赖不稳定广域网。

**Step 3：特殊情况的升级阶梯（防止无限拖延 + 优先完成）**
- 对每个 Deadline-bound 或标记 `priorityAutoTask` 的任务，维护 `latestStartTime = deadline - runtime_conservative - margin`。
- 触发以下任一条件进入“特殊情况升级阶梯”：当前时刻 ≥ `latestStartTime - 预警余量`；或常规队列预计完工已超 `deadline`；或电池模式下 `Battery Saver` 导致任务连续延期超过用户阈值。
- 阶梯逐级放宽（每级记事件与审计）：
  1. 放宽能源模式软权重（Battery Saver 临时视同 Balanced）。
  2. 在已连接的 Grid 内扩大搜索范围（含其他局域网/联网 Node）。
  3. **手边设备有限放行**：若用户已在配置中允许“特殊任务可临时使用本机”（默认提供开关与功率上限，如限制 CPU 线程不超过 50%~70% 防卡死），可将任务以限资源方式派到手边活跃设备。
  4. 若仍无法满足保守完成条件（能量或算力或时间客观不够）：**执行 ADR-0008 第 3 层“联系用户保底”**——向用户发出明确通知，列出量化缺口（如“预计还需 40Wh，当前扣除保留电量仅剩 18Wh，预计差 20 分钟”）和可选动作（立即插电 / 允许动用部分保留电量 / 放宽截止时间 / 缩小任务规模），超时不回复则按预设安全默认（默认暂停存检查点，不透支电量）。

**Step 4：例外冲突的智能体权衡（ADR-0011 第 3 层）**
- 仅当上述确定性阶梯在“允许破例范围”内出现多个同样合规但代价取向不同的方案（如方案 1 快 5 分钟但需占用用户手边电脑且耗电多，方案 2 用闲置平板但慢 10 分钟）时，把候选对比表 + ADR-0008 原则文本发给智能体做排序建议。
- Policy Engine 检查智能体选择未突破 Step 1 硬门槛与授权上限后才执行；未通过则回退到 Step 2 确定性最优解。

### 2.6 任务跨设备迁移（20.E.8 / 20.E.9）

| 迁移级别 | 机制 | 适用条件 | 状态与数据迁移 |
|---|---|---|---|
| L1 排队改派（默认） | 任务尚未开始执行，直接从原候选改派新 Node | 任务处于 `queued` | 无需运行态迁移，仅需保证输入 Object 在目标 Node 可用 |
| L2 检查点重启（主打跨机迁移） | 旧 Node 暂停并写检查点 → 新 Node 拉取检查点与输入 Object → 启动新进程从检查点恢复 | Unit 声明 `checkpointSupport='periodic'|'on_demand'` 且 `portable`（目标平台有对应构建）；跨 x86/ARM 可迁移 | 检查点本体存为 Data Core Object（含版本与哈希），状态引用清单随迁移包传递；重放已完成的幂等步骤或跳过 |
| L3 活进程热迁移（不支持承诺） | CRIU 类内存态迁移 | **PIG 不纳入支持范围**（跨 OS/跨架构/GPU 上下文不可通用保证） | 不承诺 |

**防双跑（迁移安全协议）：**
1. Calc Core 发起迁移时生成新 `attemptId` 与递增 `fencingToken`（记录在任务权威状态中）。
2. 向旧 Node 发 `pause_and_checkpoint(attemptId, fence)`；旧 Node 停写共享输出并在确认退出（或心跳租约超时失联）后，迁移协调器才允许新 Node 启动。
3. 新 Node 每次提交检查点或结果都携带新 `fencingToken`；Data Core / 任务状态服务拒绝携带旧 token 的迟到写入。若旧 Node 处于断网分区状态，仅当任务无副作用输出冲突（如纯计算写新分支对象）时允许恢复后继续，外部副作用遵守 ADR-0009 租约规则。

### 2.7 能源事件与温度/电池健康联动

接入统一 Event System（继承 v1.2 13.5 事件清单）：
- `PowerSourceChanged`、`ChargingStarted`、`ChargingStopped`、`BatteryLevelChanged`、`BatteryLow`（默认阈值 20%，与 `reservePercent` 联动）、`BatteryCritical`（默认 10%）、`EnergyBudgetChanged`、`ThermalLimitReached`（`thermal.status='critical'` 或电池过热标志触发）、`NodePowerUnavailable`、`OfflineExecutionRequired`。
- 本地快速反应链（不经 Grid 往返）：Power Monitor Unit / 原生壳直接捕获 `ThermalLimitReached` 或 `BatteryCritical` → Node Runtime 本地能源自治立即暂停本机后台非核心计算（保交互）、保存检查点，再异步向 Grid 发事件与重调度请求。
- 电池健康（20.E.13）：`usableFullCapacityWh` 随 `fullChargeDesignRatio` 下降自动收缩（老化电池实际可用 Wh 变少，避免按标称容量高估续航）；健康度差或高温时段自动降低电池供电设备的调度优先级（减少高倍率放电加速损耗）。长期能源成本统计（ENERGY-012）归入可选增强（见待议事项）。

---

## 3. 待议事项

1. **Power Monitor 采样频率与常驻功耗平衡**：采样过频本身耗电，过疏则调度滞后。建议默认自适应：市电空闲 30~60s 一次，电池供电或有任务运行 10~15s 一次，事件触发即时刷新；具体默认值在实测后定。
2. **“重要 Core”保电名单的用户定义**：ADR-0008 第 4 层“优先保证重要内核/Core 有电”，哪些 Core 算用户心中的“重要 Core”（建议默认：Chat/交互、当前任务相关 Core、基础 Runtime 服务），需在任务七或配置向导中让用户确认默认名单。
3. **手边活跃判定阈值**：`userActiveNow` 建议以最近 2 分钟内有键鼠输入、触控交互或前台音视频活动为准；屏幕常亮但人不在的情况是否算活跃需实测调整。
4. **长期能源成本统计（ENERGY-012）**：是否按 Core/Unit/Plugin 维度统计累计估算能耗并展示账单式报表，建议作为后续增强（当前只在任务级记录 `energyWh` 用于自校准与审计）。
5. **安卓原生壳前台服务类型与配额**：ADR-PEND-02，交任务六对照目标 SDK 定。
6. **HarmonyOS 电源与热接口字段**：待任务六真机核实。

---

## 4. 不能确认的技术限制

1. **Windows 瞬时功率不可得**：`GetSystemPowerStatus` 无瓦数输出，部分机型功率估算误差可达 ±30% 以上；`BatteryLifeTime` 官方文档亦声明依赖系统估算、可能返回 -1 或不准确。因此不能承诺 Windows 上精确的能耗预检，只能靠保守余量与历史校准兜底。
2. **Android 电流/能量字段依赖硬件电量计**：`CURRENT_NOW` 与 `ENERGY_COUNTER` 在不支持设备返回无效最小值或近似 0 的噪声值，必须做有效性过滤（区分真实 `MIN_VALUE` 与传感器静态零漂），部分厂商固件返回数值更新极慢。
3. **慢充识别不完整**：非 Android 设备（Windows 接小功率 USB-C 充电）若 API 只报 `ACLineStatus=Online` 且 `chargingState=charging`，不一定能直接知道适配器功率只有 5W；只能靠观察“插电后电量仍下降（`netDischarging`）”事后发现，初期可能误判为“插电可随便跑”。
4. **能耗自校准的泛化误差**：同一模型在不同 batch、上下文长度、散热状态下的功率与速度差异很大，`sizeBucket` 分得粗会估不准，分得细样本又不够；冷启动阶段（历史样本 <5）`confidence` 为 low，预检结论必须展示该不确定性。
5. **GPU/NPU 能力不可由静态硬件型号推断**：移动端驱动差异大，未在目标机跑通基准负载的 GPU/NPU 不能作为可调度能力承诺。
6. **跨设备迁移恢复时间不免费**：大检查点（如数 GB 模型状态/中间张量）在 Wi-Fi 下传输本身要几十秒到数分钟，且需要两端 Unit 版本兼容（模型/代码版本升级后旧检查点可能无法加载）——迁移前必须做检查点版本与大小评估，不满足时只能重跑而非迁移。
7. **厂商省电策略不可完全控制**：即使原生 Android 壳 + 电池白名单，部分国产 ROM 或激进后台清理仍可能杀进程或限制网络；保活只能提高概率不能绝对承诺。

---

## 5. 实现依赖

- **Runtime Contract / Node Platform Profile**：节点上报硬件静态信息（CPU/GPU/内存）、后台能力标记、原生壳或 Termux 标识；Power Monitor Unit 依赖 Runtime 的 Unit Loader 与权限（访问系统电源状态权限）。
- **Context Manager（任务一已设计）**：`Context Broker` 提供用户手边活跃设备信号（`userActiveNow` 依据）——跨 Core 公开接口或标准事件获取，不直接读 Context Manager 内部缓存。最小实现未就绪前可用“本机是否有前台交互任务/最近键鼠事件 Unit”降级判定。
- **Data Core**：模型文件、输入数据、检查点与结果 Object 的存储与 Placement Registry（判断数据在哪台 Node、本地有没有原件/缓存）；跨 Node 拉取速度估计依赖 Remote Core 网络链路信息。
- **Event System（协议任务待深化）**：能源事件与节点状态事件的投递、订阅；最小版可用本地事件总线 + Grid 点对点消息实现，Event System 就绪后切适配器。
- **Policy Engine（任务五）**：跨 Node 数据访问权限、特殊情况下动用保留电量/占用用户设备的授权校验与审计。Phase 3 最小实现可先用本地用户预设规则表。
- **原生 Android 壳（任务六）**：完整移动保活与原生电源/热 API 桥；在其完成前移动端 Power Monitor 可先用 Termux:API `termux-battery-status` 子进程读取基础 JSON（注意签名校验与 GPLv3 外部进程边界），GPU 功率等字段标 unknown。

---

## 6. 验收方法

### 6.1 确定性逻辑测试（模拟电源输入驱动，可 CI 自动化）

1. **未知与过期数据不伪造**：输入 `batteryPercent=255`（Windows）与 `ENERGY_COUNTER=Long.MIN_VALUE`（Android）→ 输出 `batteryPercent.value=null`、`quality='unknown'`；输入无电池台式机标志 → `powerSource='ac'` 且 `batteryPercent` 为 null；`expiresAt` 过期后快照标 stale，触发重采逻辑，不继续用旧数据派限时保障任务。
2. **能源预算账本不超卖**：电池 80Wh、最低保留 20%（16Wh）、当前电量 50%（40Wh）→ `E_allocatable = 40 - 16 = 24Wh`（初始 `E_committed=0`）。任务 A 保守能耗 15Wh 预留后 `E_committed=15`，剩余可分配 9Wh；任务 B 保守能耗 12Wh 提交 → **被拒绝/改派**，不得因各自看电量都够而超卖。
3. **慢充/边充边掉电识别**：构造 `powerSource='usb'`、`chargingState='charging'` 但 `netDischarging=true`（或 Android `capacityLevel='low'`）→ 该节点不被当作“免费插电节点”，`E_from_battery` 照常计入且 `adapterOrInputQuality='limited'`。
4. **用户六层优先级顺序**：
   - 存在闲置插电节点和“手边活跃但插电”的高性能笔记本，后台非紧急任务 → **派给闲置节点**（即使手边笔记本性能分更高），验证“用户体验优先于插电优先”。
   - 所有非手边节点均不可用时，普通后台任务 → 不直接占用手边活跃设备，而是排队或触发用户询问。
   - 触发 Deadline 特殊情况升级且用户开启“特殊任务允许临时用本机” → 派到手边设备但资源上限被限制在设定百分比内。
5. **重要任务不无期拖延与联系用户**：Battery Saver 模式下构造一台电量持续下降的电池设备与一台持续排队超 `latestStartTime` 的限时任务 → 调度器在截止前按阶梯自动升档；若客观能量/时间不可满足，验证产生“联系用户”通知事件（含量化缺口数值），且超时未确认时不自动跌破 `reservePercent`（默认安全策略）。
6. **热与低电硬保护**：注入 `thermal.status='critical'` → 本机本地自治在毫秒~秒级暂停本机非核心重任务并发事件，Calc Core 后续不再向该节点派重载任务，直至温度恢复 `nominal`/`fair` 并满足回差（防抖，防温度临界点频繁启停）。
7. **A-B 三层调度分工**：常规无冲突任务断言全程 0 次 LLM 调用；构造“守电量 vs 守截止”两难冲突 → 智能体收到量化候选表，返回建议后若包含突破 Step 1 硬门槛选项被 Policy Engine 拦截并回退确定性方案。
8. **迁移防双跑**：模拟任务从 Node A 迁移到 Node B 时 Node A 失联但稍后恢复并尝试提交旧 `fencingToken` 的结果 → Data Core/状态服务拒绝迟到旧 token 写入；L2 迁移成功后新进程从最近检查点继续执行且结果完整。

### 6.2 真机场景验收（对照原始场景“解题和调配计算资源”“多设备算力分配”）

搭建三节点实测台：插电台式机/服务器（S ）、未插电笔记本（L，用户正在编辑文档，`userActiveNow=true`）、插电平板或另一台闲置设备（T）。
- 场景步骤：
  1. 提交一个后台大型批处理任务（如批量语音转写/批量向量计算等垂类本地计算）：系统应优先选 S（闲置且插电）。
  2. 拔掉 S 电源并降低 L 电量至 45%（保留 20%）：确认后台任务不压垮 L 的用户编辑体验（L 的交互延迟不显著劣化）。
  3. 提交带 10 分钟截止时间的紧急限时任务，且其他节点不可用：触发特殊情况阶梯与联系用户机制，验证通知内容与用户选择后的执行路径。
  4. 在 L 上对支持检查点的计算任务执行跨机迁移到 S：验证旧任务停写、检查点传输、新进程续跑结果与原连续运行结果一致（数值误差在算法允许范围内）。
