# PIG 架构决策记录 ADR

**基线：** PIG 总体架构 v1.2（2026-12-23）
**维护规则：** 每条 ADR 记录状态（已确认 / 推荐 / 待议）、背景、决策、后果与对 v1.2 的影响。已确认项只由用户明确修改；修订以新 ADR 追加，不改写历史记录。

---

## ADR-0001：长期记忆与 Skill 的 Core 归属及命名

- **状态：** 已确认（用户于 2026-12-23 选定 Q1-A）
- **背景：** v1.2 中 4.2 称 `Memory & Skill Core`，7.4 与第 22 节称 `Memory Core`；Skill 若由该 Core 分发会与 Plugin Registry（3.4、5.3）职责重叠。
- **决策：**
  1. 统一命名为 **`Memory Core`**，废弃 `Memory & Skill Core` 命名。
  2. 内部设 `Memory` 与 `Skill` 两个逻辑子模块。
  3. Skill 包的安装、分发、版本、签名与权限声明归 **Plugin Registry / Plugin 体系**；已安装 Skill 注册到 Capability Registry。
  4. Memory Core 的 Skill 子模块只负责：从经验记忆提炼 Skill 草稿（交 Evolution Core 测试与打包）、记录使用效果、按任务情境推荐 Skill 索引卡。
  5. 不新增独立 Skill Core，也不新增 Context Core。
- **对 v1.2 影响：** 修订 4.2 标题为 `Memory Core`（并入 v1.3 修订清单）。
- **后果：** 边界与第 22 节愿景一致；Skill 可执行部分必须经过权限门控与沙箱，不作为纯文本直接执行。

## ADR-0002：长期记忆权威存储形态与离线合并单位

- **状态：** 已确认（用户选定 Q2-A）
- **背景：** Markdown/Git 文件树为权威时，Grid Partition 离线并发写只能做文本三方合并，无法处理语义矛盾（如两地住址同时并存）。
- **决策：**
  1. 长期记忆以 **SQLite 结构化原子条目表（`memory_items`）+ append-only 变更日志（`memory_ops`）为唯一权威**，采用双时间字段与 HLC（混合逻辑时钟）。
  2. Markdown 目录仅为导出的只读人类审阅投影；人工编辑须解析为变更提案后走校验接口写入。
  3. 跨 Node 同步与离线合并单位为 `memory_ops` 操作与条目状态机；不同条目新增取并集，同条目并发语义字段修改转入冲突待裁决，不静默覆盖；删除用 tombstone 防复活。
  4. 向量与 BM25 索引为派生数据，可重建（继承 DATA-006）。
- **对 v1.2 影响：** 细化 DATA-008 在记忆领域的适用方式（不套用纯文本合并）。
- **后果：** 支持精确双时间查询与冲突控制；需维护 SQLite Schema 与迁移机制。

## ADR-0003：记忆关系图谱建模与条目一体化存储

- **状态：** 已确认方向（用户选定 Q4-B），一体化存储结构经用户确认（C2）
- **背景：** 用户选择完整关系图谱建模（非仅轻量标签表），同时限定不引入外部图数据库；纯三元组会丢失复杂条件语义。
- **决策：**
  1. 在 Memory Core 内实现完整实体-关系-事实模型，存储于 SQLite，独立图查询语义层通过声明式 `GraphQuery` AST 访问，不依赖 Neo4j/FalkorDB 等外部图数据库。
  2. **图与条目合一**：`memory_items` 主表保存完整自然语言 `body` 及双时间/证据/权限/HLC 等元数据；`memory_edges` 扩展表以 `memoryId` 为主外键 1:1 关联三元组（`subjectEntityId / predicate / objectEntityId|objectLiteral` + `polarity` + `qualifiersJson`）。同一 SQLite 事务写入，禁止双库双写。
  3. 分工原则：**图负责“找”（检索、过滤、冲突检测、图遍历），`body` 负责“读”（注入模型完整陈述）**。
  4. 采用预定义核心本体起步（8 类实体 + 带基数约束的核心谓词表，见专项设计），Zod 校验，允许声明式扩展。
  5. 利用谓词基数（`functional` 单值 vs 多值）做确定性冲突检测；结合图距离做实体中心重排。
  6. 实体消歧先精确身份键（借鉴 `identity_properties`）后名称候选，宁新建不错并；合并用 `mergedInto` 指针支持可逆撤销。
  7. 小模型/离线三元组抽取失败时降级保存纯 `body` 条目并标记补抽，不丢弃记忆。
- **对 v1.2 影响：** 新增 7.x 节记忆图谱数据模型与接口（待写入 v1.3）。
- **后果：** 冲突检测与关系检索能力增强；代价是需维护本体、实体消歧和抽取质量降级链。

## ADR-0004：多 Agent 记忆共享模型

- **状态：** 已确认（用户选定 Q5-A）
- **决策：** 以 `subject`（`user` / `peer` / `project` / `agent_role`）+ Namespace ACL 控制长期记忆共享，不按 Agent 各建私有长期记忆库。默认 `subject=user` 通用记忆对获得 `memory:read` 授权且通过敏感度过滤的 Agent 可见；敏感细节与当前会话状态经 Task Context 显式传递，不默认跨任务广播。
- **对 v1.2 影响：** 细化 7.4 与 9.2 的权限维度映射。

## ADR-0005：推断记忆“直接生效 + 分级可信”（Provisional-by-default）

- **状态：** 已确认（用户倾向直接生效并确认细化方案 C1）
- **背景：** 用户不希望推断记忆全部积压待审队列，但需防止模型推测固化为用户事实。
- **决策：**
  1. 生命周期 `status`（`active / superseded / tombstoned`）与成熟度 `maturity`（`confirmed / provisional / contested`）解耦；推断与弱观察写入即为 `active + provisional`，立即可检索。
  2. 五道护栏：
     - **准入白名单与敏感黑名单**：健康/心理诊断、财务账户、身份凭证、密钥、敏感政治宗教立场、权限授权意愿、对外承诺等禁止仅凭推断持久化（授权永远走显式 PERM 流程）；`inferred` 永不 supersede `confirmed`。
     - **槽位与标注隔离**：`provisional` 不进常驻 `memory_core` 槽；注入时显式标注 `[未确认假设]`、来源与置信度；召回权重乘折扣（默认 0.75）。
     - **按类型半衰期衰减**：偏好类 `provisional` 默认半衰期 21 天，低于休眠阈值（默认权重 0.2）不默认召回但保留可查；已发生事件/客观事实不设时间衰减（靠 `validTo` 管理）。
     - **自动晋升/降级**：默认 ≥3 个独立 Episode 且跨 ≥2 个自然日无反例可晋升 `confirmed`（记证据链，可撤销）；用户显式确认立即晋升。
     - **否定防再推断**：用户否定后除 tombstone 外写 `suppression_rules`（主体 + 规范化模式 + 过期时间），无新 `user_stated` 证据不得再次自动推断生效。
  3. 确认嵌入自然对话（仅在该假设被实际引用时由 Agent 轻核实），另在 Display 提供“假设视图”与基于 `memory_ops` 的一键批量回滚。
  4. 离线并发矛盾 `provisional` 进入同一 `conflictGroupId`（`contested`），不作为确定依据注入，待用户确认后自动收敛。
- **对 v1.2 影响：** 落实并细化 7.3 可信度与 20.A.10 防推测要求。
- **后果：** 记忆系统具备无感学习能力；数值参数均为推荐默认值，需在实际使用中调优。

## ADR-0006：Context Manager 内部双角色结构与本地部署形态

- **状态：** 已确认（用户选定 Q6-A 并确认 C3 双角色结构）
- **背景：** v1.2 7.1 要求“知道当前正在发生什么”（持续情境感知），7.3 定义为一次性组装流水线，8.4 未决定部署形态；离线优先要求断网可组装，9.2 要求 Data Flow 权限控制。
- **决策：**
  1. Context Manager 作为 **Runtime 横向基础服务模块**部署在每个 Node 本地（进程内常驻统一实例，内部各 Core 经统一 Contract 接口调用；非各 Core 私链 SDK，非独立 Core，非全 Grid 唯一远端服务器）。未来可切独立守护进程而不改接口。
  2. 内部四部分：
     - `Context Broker`：持续接收环境事件，维护短 TTL 的当前情境视图（Live Situation View）与跨设备 `Context Anchor` 关联，通过统一 Event System 向 Agent/Routine/Display 等订阅者分发。
     - `Source Adapters`：只通过公开接口向 Memory Core、Data/Search Core、Skill 子模块、Agent/Workflow、Connector/MCP 拉取数据，自己不实现领域逻辑或存储。
     - `Policy & DataFlow Gate`：调 Policy Engine 按用户授权与目标模型/Provider（本地或云端、是否外部网页会话）检查数据出境权限（对应 9.2 Data Flow），执行放行/脱敏/仅摘要/拒绝并记录占位说明。
     - `Context Assembler`：执行槽位预算、跨轮去重冷却、`full → summary → ref` 逐级降层（不硬截断句子），产出不可变 `Context Snapshot`（含版本引用、哈希、权限判定与预算清单）。
  3. 默认同步召回路径**不做 LLM 查询扩展与 LLM 摘要重写**（低延迟、低能耗、可离线）；仅作为可选高质量模式开启。
  4. 离线可用数据范围严格取决于本地已有数据与 Data Core 预同步 Replica；远端未同步记忆在 Snapshot 中如实标注不可用来源，不伪装完整。
  5. 外部 Skill 内容一律视为“数据/规程参考”而非高优先级系统指令，防提示注入；涉及脚本执行走独立权限门控。
- **对 v1.2 影响：** 细化 7.3（新增 Data Flow 门控与 Broker 职责）、8.4（明确 Context Manager 随 Runtime 本地部署）。
- **后果：** 支持 Standalone Offline 组装、跨设备上下文关联与多模型数据出境安全；依赖 Event System、Policy Engine 与 Provider Core 提供目标模型位置信息。

## ADR-PEND-01（待议登记，后续任务处理）

- **Account Core 缺口：** 第 16 部分场景表与 16 章使用 `Account` Core（外部应用账号与登录态管理），但第 4 部分 Core 清单无此 Core，Provider Core 仅覆盖 AI 服务商。留待任务三（Connector/Evolution）与任务八（Core 边界）决定：新增独立 Core 或并入现有 Core 的凭据/账号子域（凭据存储本身应独立安全模块，不进 Memory）。
- **Context/Memory 实施阶段与路线图协调：** v1.2 第 18 部分将 Context/Memory 实施放在 Phase 4，但设计任务书列为任务一。实施阶段顺序是否提前或做最小子集前移至 Phase 1/2（例如最小原子记忆与本地 Context 组装），在总体架构修订（任务八）时统一裁决，本轮不改 ARCH/路线决策。

---

## ADR-0007：能耗估算方法（区间估算 + 历史自校准）

- **状态：** 已确认（用户于任务二选定 Q1-A）
- **决策：**
  1. 能耗与运行时长估算输出区间（`min / expected / conservative`），不输出伪装精确的单点承诺。
  2. 未执行过的任务按任务类别功率档模板（先验）估算；已执行过的任务记录实际时长与平均功率到本地历史表做指数加权自校准（按 `unitId + modelId + 规模档 + 硬件档位` 签名归类）。
  3. 离线预检与预算预留按偏保守值（`conservative`）卡线，不按乐观值承诺任务必完成。
- **对 v1.2 影响：** 闭合 ENERGY-011 与 20.E.1。

## ADR-0008：调度优先级原则（用户体验优先的六层原则，替代单纯 A/B/C）

- **状态：** 已确认原则（用户自定义 Q2 方案）；具体工程实现机制见专项设计（推荐级）
- **用户原始原则：** 智能让智能体参考：用户体验，用户手边什么设备，至少要联系用户，然后是电量，优先保证重要内核有电，优先发任务给插电的。特殊情况（截止红线、用户自动任务等），优先完成任务。
- **落地的确定性优先级顺序（从高到低）：**
  1. **安全与权限硬红线**：过热 critical、权限未授权、平台安全策略不可由公式或智能体绕过。
  2. **用户体验与手边设备保护**：通过 Context Manager（Context Broker）识别用户当前活跃设备（`userActiveNow`）；默认不给用户手边活跃设备派后台重负载任务，交互任务优先保证低延迟。
  3. **联系用户保底**：当重要任务无法保证完成、需要突破常规调度边界或出现策略无法自动裁决的冲突时，**必须至少通过 Display/系统通知联系用户**（告知或请求确认；离线时发本机本地通知；需确认项超时未答按预设安全默认处理并记录）。普通顺畅调度不打扰用户。
  4. **核心保电与电量约束**：优先保证核心交互与重要 Core Instance 可用电力；普通后台任务必须扣除最低保留电量（默认 20%，可按 Node 配）后再分配。
  5. **闲置插电优先**：在满足以上约束后，优先把后台任务派给供电充足且非用户手边活跃的插电节点（排除慢充功率不足或边充边掉电的设备）。
  6. **特殊情况优先完成任务**：当逼近截止红线（`latestStartTime`）或任务被用户标记为重要自动任务（`priorityAutoTask`）时，优先保证完成——允许突破省电模式软偏好，并可在用户预设授权内放宽“手边设备不跑后台重活”（同时施加并发/功率上限防止卡死交互）。是否可动用最低保留电量取决于用户预设或当场确认，默认不静默动用。
- **对 v1.2 影响：** 细化 12.6 五种能源模式的内部权重逻辑与 12.8 动态调度原则；明确“插电优先”受“手边活跃保护”和“供电质量”双重修正，避免盲目往插电的慢充或正在使用的设备塞任务。

## ADR-0009：Grid Partition 下任务防重复执行（租约与副作用分级）

- **状态：** 已确认（用户选定 Q3-A）
- **决策：**
  1. 分区期间只读查询与无副作用纯本地计算允许在各连通分区独立继续，恢复后合并结果。
  2. 有外部副作用的操作（发消息、付费 API 调用、改共享状态）必须持有有效执行租约（Lease）与单调递增 `fencingToken` 才能执行；租约过期未续期即暂停副作用步骤。
  3. **外部系统不识别 PIG 令牌的现实约束**：邮件/消息等外部不可逆发送接口若不原生支持幂等键，在租约状态不确定时**默认暂停发送，宁可延迟不可重发**；支持幂等键的外部 API 携带 `taskRunId+stepIndex` 作为幂等键。PIG 内部数据写入则强制校验 `fencingToken` 拒绝旧持有者写入。
- **对 v1.2 影响：** 细化 13.1 状态二“避免重复执行、状态覆盖和跨分区冲突”的协议机制。

## ADR-0010：移动端计算保活路线（原生 Android 服务壳 + Termux 执行环境协同）

- **状态：** 已确认方向（用户选定 Q4-B，工作量并入任务六移动端 Node）
- **背景：** 纯 Termux 后台重负载在 Android 12+ 易被幽灵进程杀手杀死（SIGKILL）。用户选择开发原生 Android 服务壳提升保活，而非仅依赖 Termux 脆弱后台。
- **决策：**
  1. 移动端计算 Node 采用“**原生 Android 宿主壳（保活与资源编排）+ Linux-like 计算环境（Termux 参考）执行**”双层结构。
  2. 原生壳职责：受控前台服务、WakeLock 管理、有限数量的受管子进程派生与监控（减少孤儿进程触发系统清理）、任务心跳与崩溃重启拉起、电池/热状态原生 API 直采、以及后续原生 GPU/NPU 能力桥接入口。
  3. 诚实边界：原生壳显著降低幽灵进程误杀与孤儿进程失控风险，但**仍受 Android Doze、厂商省电白名单、前台服务类型与时长配额限制，不能承诺 100% 后台永生**；因此任务检查点与断点恢复仍然是强制要求。
- **对 v1.2 影响：** 细化 14.2 移动端两层结构（原“PIG Runtime Layer + Linux-like Environment”补充说明原生壳即 PIG Runtime Layer 的宿主形态），具体分工矩阵留任务六。
- **后续待议（ADR-PEND-02）：** 目标 Android SDK 下前台服务类型选择（如 `specialUse` 等）与系统时长配额（如部分 dataSync 配额限制）、Termux 环境由原生壳内嵌托管还是外部共存的具体方式、NPU/GPU 原生桥可行性——在任务六出平台能力矩阵时确定。

## ADR-0011：Calc / Energy 调度中确定性算法与 AI 智能体的结合方式（A-B 三层结合）

- **状态：** 已确认方向（用户选定 Q5 的 A-B 结合），结合结构如下
- **决策结构（“公式管常规与底线，智能体管例外与权衡，Policy Engine 管终审”）：**
  1. **前置需求标注（AI 在任务拆解时做一次）**：Analysis/Agent 将任务翻译为结构化 `TaskComputeProfile`（计算类型 CPU/GPU/轻载、预计时长档位、可并行度、离线/网络要求、优先级、是否重要自动任务），不在每次调度步重复调 LLM。
  2. **默认确定性调度（常规路径，零 LLM 延迟）**：硬门槛过滤 + 节点能源预算账本扣减 + 固定权重评分公式选出 Top-K 候选；无规则冲突时直接派单。
  3. **例外智能权衡（仅冲突触发）**：仅当出现确定性公式无法同时满足的冲突（如守电量红线会错过 Deadline、按时完成需占用用户手边设备、多个相近候选需按情境取舍）时，把 Top-K 候选的**量化后果**（预计完工时间、净耗电量、是否影响手边活跃设备、是否需打扰用户）连同 ADR-0008 的用户六层原则交给智能体排序并给出理由。
  4. **终审与执行**：Policy Engine 做硬红线与权限一票否决；通过终审的方案在授权内自动执行，涉及需用户确认的突破项走“联系用户”通道；全过程记录审计（候选对比、AI 理由、Policy 判定）。
- **对 v1.2 影响：** 落实 11.1 表（Analysis/Agent、Calc、Energy 职责分工）与 9.4 智能门控在资源调度领域的实例化。

---

## ADR-0012：外部应用账号与凭据管理归属（不设独立 Account Core，设横向 Credential Vault）

- **状态：** 推荐（自动代定，可推翻；依据 21.2“不随意增加 Core”原则解决 ADR-PEND-01）
- **背景：** v1.2 场景表使用 `Account` Core，但第 4 部分 Core 列表没有它；外部应用账号（校园门户、邮件、网页登录）与 Provider Core 的“AI 服务商/模型订阅”领域模型不同，而密码/Token 保险库本身属于 Runtime 安全基础设施而非业务领域能力。
- **决策：**
  1. **不新增 Account Core。** 设立横向基础安全服务 **Credential Vault（凭据保险库，Runtime 内置服务，非 Core）**，负责凭据的安全存储（OS DPAPI / Keychain / Secret Service / Keystore 保护）、加密落盘、引用 ID（`credentialRef`）发放、运行时使用期注入与撤销删除。
  2. 外部应用“账号实体与绑定关系”（哪个应用、哪个用户名/身份、绑定哪个 `credentialRef`、哪个登录浏览器 Profile）作为 Connector Framework 的轻量元数据注册表 `AccountBinding`（配置数据存 Data Core，凭据本体只在 Vault）。
  3. AI 服务商模型账号/订阅/额度仍归 Provider Core（AI 模型 Key 的密文同样存 Vault，Provider Core 只存元数据与引用）。
  4. v1.3 将第 16 部分场景表中的 `Account` 模块列修订为 `Connector / Credential Vault`（AI 场景仍为 Provider Core）。
  5. 任何模块与模型上下文都拿不到 Vault 明文秘密（除非极端 CLI 子进程环境变量注入且对模型屏蔽 stdout 秘密回显——默认通过网关代理请求头注入，子进程 env 为次选并审计）。
- **后果：** 消除场景表悬空 Core 引用；不膨胀 Core 数量；秘密集中保护便于权限与审计审计。

## ADR-0013：浏览器登录态复用三级安全策略

- **状态：** 推荐（自动代定，可推翻）
- **背景：** ChatGPT 网页版辅助讨论、学校网站等场景需要复用登录会话；直接开调试端口附加默认浏览器 Profile 风险大（默认 Profile 远程调试受现代 Chrome 安全限制且波及全部标签与 Cookie），直接复制 Cookie 数据库受 App-Bound Encryption / DPAPI 保护且易触发风控。
- **决策（优先级从高到低）：**
  1. **浏览器扩展显式标签共享（首选，复用用户现有登录态）**：基于 Playwright 官方支持的 `extension://...` 连接模式（或 PIG 自建同等扩展），用户在自己日常浏览器里通过扩展弹窗**明确选择允许 PIG 操作的标签页**（每次授权绑定 tabId + origin + 超时 TTL + 本地 token），PIG 通过扩展桥操作该标签内容，不读取其他标签、不导出 Cookie 到磁盘明文、不开默认 Profile 调试端口。
  2. **PIG 专用浏览器 Profile（适合无人值守后台巡检）**：使用 Playwright `launchPersistentContext` 启动独立 `userDataDir`（PIG 专用 Chromium/Edge 目录，与用户日常 Profile 完全隔离），首次由用户在窗口中手动完成登录与二次验证；后续 Connector 在该 Profile 内执行。Profile 目录按敏感数据加密保护并限制文件权限。
  3. **官方 API / 导出数据优先**：凡有稳定官方 API/RSS/ical 接口的（如邮件 IMAP/JMAP、部分日历 CalDAV/ICS）优先于浏览器自动化。
- **明确禁止**：直接拷贝用户默认浏览器 Cookie 文件、开启 `--remote-debugging-port` 绑定到无密码保护的 0.0.0.0 地址（仅绑 127.0.0.1 并加 token 网关）。
- **合规与能力边界**：网页自动化受目标网站 ToS、验证码、风控与前端改版影响；ChatGPT 网页辅助只承诺在用户主动授权会话内辅助交互，不承诺绕过平台限制或长期稳定免登录。

## ADR-0014：Connector Contract 与运行沙箱分级（WASM 能力沙箱 + 子进程隔离，禁用 Node vm 跑不可信代码）

- **状态：** 推荐（自动代定，可推翻）
- **决策：**
  1. Connector 是一类特殊 Unit/Plugin 组件，遵循统一 `ConnectorContract`（声明 capabilities/operations、输入输出 JSON Schema、认证方式与所需权限、事件订阅描述、限流/超时/重试策略、平台支持、`networkDependency` 离线属性、依赖 Unit）。
  2. 执行隔离分三档（在 Plugin Manifest 声明并由 Evolution 评估与用户策略决定）：
     - **Tier-W（默认不可信代码）**：编译为 **WebAssembly 模块/组件**运行。宿主只向 WASM 实例注入显式声明的 Host Function 导入（如 `http.fetch` 受网关约束、`kv.get` 命名空间隔离、`storage.putObject` 走 Data Core 接口），**不直接授予原始 WASI 网络/任意文件系统权限**。沙箱外由 Runtime 网关拦截每次 Host Call 并过 Policy Engine 与配额检查。纯 JS 也可用 QuickJS-WASM 解释器方式跑在 WASM 沙箱内，以支持动态脚本型 Connector。
     - **Tier-P（需系统/CLI/浏览器驱动的高权限插件）**：独立子进程运行（Node/Python/CLI 子进程或 Playwright 驱动进程），宿主通过 IPC 管道代理敏感操作，子进程以受限 OS 权限运行，文件/网络访问尽可能由网关代理而非直连；Windows 用 Job Object 限内存/进程数，Linux 可配 cgroup/命名空间（可选，不强制 root）。Node 内置 `node:vm` **明确不作为安全沙箱**。
     - **Tier-N（官方受信原生 Unit）**：随 Runtime 核心审计发布，可直接在 Runtime 内运行（用于低延迟系统接口如 Windows 电源通知）。
  3. Connector 的每个能力操作在 Manifest 标 `riskClass` 默认基线（`read_only | local_write | external_side_effect | irreversible`），供 Policy Engine 结合上下文风险定级（与任务五智能权限对接）。

## ADR-0015：插件签名、来源信任与分级自主安装

- **状态：** 推荐（自动代定，可推翻；落实 EVO-005 已确认分级自主方向）
- **决策：**
  1. 插件包格式 `.pigpkg`（tar/zip 归档，含 `manifest.json`、文件清单 `SHA-256` 哈希表 `checksums.json`、资源文件、`sbom` 依赖清单）。发布者用 **Ed25519 私钥对规范化 Manifest + 文件哈希根签名**，Registry 存签名与公钥指纹（keyid）。
  2. 信任锚分级：
     - `Official`：官方公钥硬编码/内置钉扎在 Runtime（key pinning），更新密钥须随客户端安全更新轮换。
     - `Community`（已验证作者）：Registry 记录作者历史公钥连续性；首次使用某发布者密钥采用 **TOFU（Trust On First Use）+ 明确提示**，后续同 keyid 更新自动沿用信任链；**发布者公钥变更**视为高风险，强制重新授权并告警（防账号盗号后换钥推恶意更新）。
     - `AI Generated / Private`：本地由 Evolution Core 生成后用**本机私有签名密钥**（存 Credential Vault）自签，来源标记 `local_ai_generated`；只在生成它的受信本地/指定 Grid 内默认可信，跨设备分发须目标 Node 信任该签名密钥。
  3. 安装自主级别与权限联动（风险判定以**权限增量**和代码执行面为核心，不只靠 AI 打分）：
     - 自动安装允许条件：来源可信（官方或已验证私钥）+ 权限未超出用户预设白名单（如仅公开只读网页获取、不碰本地文件写、不碰凭据）+ 静态扫描与隔离测试全过 + SemVer 补丁/小版本兼容更新。满足全条件按预设策略静默更新；**权限声明新增或放宽**一律重新走用户审批（对应 EVO-005“权限变化时重新授权”）。
     - 必须用户批准：含 Tier-P 子进程执行、本地敏感目录写、凭据访问（除声明绑定注入外的新增访问）、外部不可逆副作用、Core Extension（改核心扩展点）、任意原生依赖安装。
  4. 版本与回滚：保留最近 N 个可用版本（默认 3 个）的包与 Manifest；更新采用**原子目录切换**（新版本先解压到 `versions/<ver>` 自检通过，再原子替换指针文件/目录符号链接）；运行时监控到崩溃率/校验失败率超阈值自动切回上一稳定版本并上报事件。

## ADR-0016：Evolution Core 生成 Connector 与持续维护闭环（含自修复边界）

- **状态：** 推荐（自动代定，可推翻）
- **决策：**
  1. 未知接口研究顺序（稳定性优先级）：官方开放 API / RSS / ICS / 数据导出 → 公开文档或网页内嵌 JSON（`__NEXT_DATA__`/JSON-LD 等公开页面数据）→ 浏览器网络请求观察（仅在用户授权会话中观察页面自身发出的公开请求）→ DOM 结构解析 → 最后才考虑脆弱的选择器点击自动化。CLI 工具优先用官方 CLI 非交互模式（`--json`）。
  2. 生成产物的固定交付件：除代码外必须同时生成/更新 `ConnectorContract`、JSON Schema 契约测试、**离线录制回放测试集（Recorded Fixtures，脱敏）**、权限声明与风险说明、兼容的版本范围。没有测试夹具的 Connector 不允许进入“自动安装”通道。
  3. 接口变更检测（分三类信号）：Schema 校验失败率突增、固定选择器/DOM 锚点失效率、登录态失效（401/403/跳登录页比例）、限流 429 突增。触发后分两级：
     - **确定性自愈（自动、低风险）**：刷新 token/重试退避、切换备用入口 URL、清除损坏会话缓存重试。
     - **Evolution 诊断修复（半自动）**：拉取脱敏后的新页面快照/错误响应（敏感字段脱敏），让模型提出新解析器/选择器补丁 → 跑离线录制回放测试 + 新页面影子测试（只读、双跑对比，不影响线上输出）→ 按 ADR-0015 自主级别自动小版本更新或请用户批准。
  4. 回滚触发：更新后健康度指标（成功率、P95 延迟、Schema 错误率）显著劣化超过基线阈值 → 自动原子回滚上一版本并锁定自动更新（防止“修坏-回滚-又自动更新”震荡循环），通知用户与 Evolution Core 复盘。
  5. Evolution Core 权限天花板：Evolution Core 可以读写自己的工作区、调用模型研究、生成代码、在隔离沙箱跑测试、提交安装申请；**不能**自行签发 Policy Engine 授权、不能改安全策略库、不能不经审批触碰生产凭据、不能自行新建 Core（新建 Core 提案必须作为架构变更交用户审批并记 ADR，符合 v1.2 5.1/17.4）。

---

## ADR-0017：协议统一原则与三层调用分离（统一 Contract，不强制单一传输协议）

- **状态：** 推荐（自动代定，可推翻；落实 PROTO-001 设计目标与 PROTO-006 推荐）
- **决策：**
  1. PIG 内部语义唯一权威是 **PIG Contract**（用 TypeScript + Zod 定义并导出 JSON Schema 2020-12；所有跨边界消息带 `contractVersion`）。Core、Unit、Connector 的业务接口只按 PIG Contract 编写，不直接暴露 MCP/A2A/AG-UI 类型。
  2. **统一接口契约，分离调用层级**（回答 20.C.2“内部与跨 Node 是否分离”）：
     - **L0 Node 内部（同进程/沙箱调用）**：走内存桥/Worker 消息，但仍强制经过统一的 `CapabilityGateway` 拦截器（参数 Schema 校验、权限票验票、审计、超时）——同进程不等于免检。
     - **L1 本机跨进程 IPC**：Windows Named Pipe / Linux 与 Termux Unix Domain Socket，传输与 L2 相同的消息帧（长度前缀编码），用于 Runtime 与 Tier-P 子进程、原生壳。
     - **L2 Grid 跨 Node 调用**：PIG Native RPC over **HTTPS（HTTP/2）**，请求响应用 `POST /v1/rpc/{method}`，服务端流式用 SSE（`POST /v1/stream/{method}` 返回 `text/event-stream`），取消用独立 `cancel` 方法或流内控制帧；双向长连可选 `/v1/ws` 优化（不作为基础依赖）。默认 JSON 编码，可选 CBOR/MessagePack 紧凑编码经握手协商。
     - **L3 外部协议边界**：通过 Protocol Adapter 与 MCP（工具/资源）、A2A（外部 Agent 对等协作）、AG-UI（外部兼容前端 UI）互转。
  3. 选 HTTP/2 + SSE 而非强制 gRPC 作为跨 Node 基础传输的理由：与 MCP Streamable HTTP、AG-UI HTTP+SSE 天然一致；在 Node 原生 `http2`、浏览器扩展 MV3、ArkTS 网络栈均易实现；可调试性强、经 Tailscale/局域网穿透友好。gRPC 仅保留为可选外部 A2A 绑定，不作为 PIG 内部强制依赖。
  4. **RPC 不内联大二进制**：单个 RPC 内联消息体硬上限默认 256KB（握手时协商 `maxInlineBytes`），超出必须写入 Data Core Object 并在消息中传 `ObjectRef`，接收端流式分块拉取并校验哈希。

## ADR-0018：MCP、A2A、AG-UI、CloudEvents、OpenTelemetry 的采用与适配边界

- **状态：** 推荐（自动代定，可推翻；对应 PROTO-002~006，均基于 2026-12-23 实测官方文档与 npm SDK）
- **核实版本基线：** MCP SDK `@modelcontextprotocol/sdk@1.32.3`（MIT）；A2A 规范 `1.0.0` / `@a2a-js/sdk@1.3.0`（Apache-2.0）；AG-UI 规范 `1.0` / `@ag-ui/core@1.0.7`（MIT）。
- **决策：**
  1. **MCP（适配接入工具与资源，直接采用其协议客户端 SDK）**：用于 PIG 调用外部 MCP Server（Streamable HTTP 与 stdio）及把 PIG 能力有限暴露给外部 MCP 客户端。
     - 对外部 HTTP MCP Server 遵循官方 OAuth 2.1 授权规范（PKCE、RFC 9728 保护资源元数据发现、RFC 8707 `resource` 参数绑定受众、RFC 9207 `iss` 校验、`WWW-Authenticate` scope 挑战与 step-up 增量 scope 并集）；token 存 Credential Vault。stdio 传输按官方规范从环境注入凭据而非 HTTP OAuth。
     - MCP 只作为“工具/资源接口”，**不**承载 PIG 的节点组网、任务调度与能源协调。
     - PIG 侧对外提供 MCP Server 时默认关闭，开启须用户授权且强制鉴权，禁止无认证裸露监听。
  2. **A2A（仅边界适配，不作为 PIG Node 间内部 RPC）**：A2A 设计目标是“黑盒独立 Agent 间协作”（opaque execution，刻意隐藏内部状态/记忆/工具），其 `Task` 模型没有 PIG 需要的能源预算、检查点、`fencingToken`、数据本地性字段。因此 PIG 自有 Node 之间走 PIG Native Contract（保留完整领域语义），仅在对接**外部独立 Agent 服务**（或用户显式配置的联邦外节点）时使用 A2A Adapter（优先 `@a2a-js/sdk`）。
  3. **AG-UI（UI 适配层兼容，PIG 保留内部 Display/UI 事件契约）**：AG-UI 擅长对话运行、文本流、工具调用流与共享状态同步，但不覆盖 PIG 的跨设备内容投送、浮窗管理、机械猪球动作指令与多屏路由。因此 Display Core 内部使用 PIG UI Event Contract（吸收 AG-UI 1.0 事件语义设计），通过 **AG-UI Adapter** 输出标准 AG-UI 1.0 事件流（HTTP+SSE 或 Protobuf 绑定）给兼容 AG-UI 的前端；人工审批中断映射 AG-UI Interrupt/Resume 机制。
  4. **CloudEvents（内部事件信封直接采用 1.0 兼容字段 + 受控扩展）**：事件统一用 CloudEvents 属性（`id`, `source`, `specversion: "1.0"`, `type`, `subject`, `time`, `datacontenttype`, `data`），扩展 `traceparent`（W3C Trace Context）、`correlationid`、`sequence`、`partitionkey`、`namespace`。CloudEvents 只定义信封格式；投递、重试、持久化、去重由 PIG Event System 自己实现。
  5. **OpenTelemetry（语义与 Trace Context 传播采用，导出可选）**：内部 Span 命名与 `traceparent` 遵循 OTel/W3C Trace Context；默认数据只留本地（本地调用链视图），外发 OTLP Collector 默认关闭，需用户显式开启。

## ADR-0019：跨 Node 身份认证与能力令牌权限传递

- **状态：** 推荐（自动代定，可推翻；与任务五权限模型协同）
- **决策：**
  1. **Node 身份**：`nodeId` 绑定一对长期 Ed25519 密钥对（私钥存本机 OS 密钥保护/Vault，公钥指纹即 Node 身份标识的一部分）；首次加入 Grid 走用户**双端确认配对码（SAS，6 位以上数字/短词校验）**交换公钥防中间人，写入各 Node 互信公钥表（Trust Store）。局域网内不假设“同一 Wi-Fi 即可信”。
  2. **传输加密**：跨 Node HTTPS 使用自签节点证书（证书公钥与 Trust Store 的 Ed25519 身份绑定或由节点身份私钥直接做 TLS 证书签名/应用层双向挑战认证）；在 Tailscale 等加密组网之上可叠加 Tailscale 加密层，但不依赖 Tailscale 作为唯一认证（局域网直连同样安全）。
  3. **应用层权限凭证**：请求携带 `principalToken`（PIG 能力令牌链：Ed25519 签名、权限单调衰减、含过期时间与受众 `aud` 绑定）+ 需要单次授权操作时附 `permitTicket`（Policy Engine 签发的参数哈希绑定执行票）。**接收节点在本地 Policy Engine 重新验证令牌签名、衰减包含关系、受众与吊销状态**（每一跳都验，不只入口验）。外部协议（MCP OAuth token、A2A API Key）映射时由 Adapter 封装身份，不把外部原始凭据透传给内部插件。

## ADR-0020：事件投递语义（Outbox/Inbox + 至少一次投递 + 幂等去重）

- **状态：** 推荐（自动代定，可推翻）
- **决策：**
  1. **不承诺跨网络 exactly-once 传输**；采用“至少一次投递 + 消费端幂等去重”达到逻辑效果一次。
  2. **Transactional Outbox（事务性发件箱）**：业务状态变更（如任务状态迁移）与待发事件写入本地 SQLite 在**同一事务**提交；后台投递器异步发送，成功后标记已发。防“业务改成功但事件丢了”。
  3. **Inbox 去重表**：消费方在处理事件的事务里同时写入已处理的 `eventId`（及来源 `sequence`）去重记录；重复到达的相同 `eventId` 直接确认 ACK 丢弃，业务副作用不重复执行。
  4. 重试：指数退避 + 随机抖动，上限后进本地死信队列（DLQ）可在控制台查看与手动/策略重放。离线分区期间事件积压本地 Outbox，恢复后按 `source + sequence` 补发；消费方通过 `sequence` 空洞检测向发布者主动拉取缺失事件区间。
  5. 本地事件保留期可配置（默认热日志 7 天；需要长期追溯的审计与记忆 Episode 写入 Data Core 长期存储，不依赖事件总线永久保存）。

## ADR-0021：任务状态同步、流式中断与恢复协议

- **状态：** 推荐（自动代定，可推翻；与任务二离线任务状态机对齐）
- **决策：**
  1. PIG 内部统一任务状态以任务二的持久状态机为准（`queued / running / paused_checkpoint / paused_input_required / paused_auth_required / succeeded / failed / cancelled / rejected` 等，对外提供规范映射表）。状态同步采用**事件增量 + 周期/断线后快照拉取**双通道：正常靠事件推送流式进度，重连后客户端发 `lastReceivedSeq` 从服务端补差，补不齐则拉全量 `GetTask` 快照对账（防仅靠流导致丢消息永久错位）。
  2. **流式协议**：流分块信封带 `streamId`（绑定 `taskId/attemptId`）、单调 `chunkSeq`、类型（`text_delta | tool_call_delta | artifact_ref | progress | checkpoint_notice | usage | end | error`）。客户端断线重连带 `lastReceivedChunkSeq` 续传；服务端缓冲窗口（默认最近 N 条或最近 60 秒分块，可配）不足时返回 `resync_required`，客户端改拉快照+新流。
  3. 取消是协作式协议：发送 `cancel(taskId, attemptId, fencingToken)`，执行端停止新步骤、触发 `AbortSignal`、尽力保存检查点并落终态事件；跨分区失联时不假定取消已生效，恢复后按任务二租约与 fencing 规则对账。
  4. 人工输入/权限请求中断（对应 A2A `INPUT_REQUIRED`/`AUTH_REQUIRED` 与 AG-UI Interrupt）：任务转 `paused_input_required` 持久化现场，外部响应通过带同一 `taskId` 与 `interruptId` 的新请求恢复执行——进程重启后仍可恢复，不靠内存 Promise 挂着等。

## ADR-0022：协议版本协商与兼容降级规则

- **状态：** 推荐（自动代定，可推翻；借鉴 AG-UI 1.0 官方兼容规则并扩展到 PIG RPC）
- **决策：**
  1. Contract 版本遵循 SemVer（`major.minor.patch`），每次握手交换 `{ supportedContractMajors, preferredMinor, supportedEncodings, maxInlineBytes, supportedExtensions }`。主版本 `major` 不同默认拒绝直接 RPC（明确返回 `PIG_VERSION_INCOMPATIBLE` 与各自支持范围），只有安装专用版本桥接适配器才互通。
  2. 兼容演进铁律：
     - 已有语义（任务结果、错误码、消息正文、权限范围、工具调用身份与结果）**必须放在稳定主字段中**，绝不允许只塞进新增扩展字段（避免旧端丢弃扩展后丢失关键结果——AG-UI 1.0 同一原则）。
     - 新增可选字段与同主版本内新增非必需扩展默认安全忽略（接收端容忍未知字段）。
     - **枚举演进陷阱规避**：错误码、事件类型等枚举使用开放字符串校验（已知值有常量与文档，但 schema 允许未知字符串并走 `unknown_*` 兜底分支），避免旧端因遇到新枚举值直接 JSON Schema 校验崩溃。真正闭集合字段新增枚举值视为 breaking change（升 major）。
  3. 向旧版本降级分两级（沿用 AG-UI 1.0 概念）：
     - **无损降级**（去掉仅作增强装饰的字段，不影响对方行为）：可静默执行并记录 debug 日志。
     - **有损降级**（丢弃对方无法理解的语义，如旧 Node 不支持 `energyBudget` 或 `checkpointPolicy`）：必须在响应/事件元数据 `downgradeWarnings[]` 中明确列出丢失的字段与影响，并写审计日志；**禁止伪造空值或编造默认值冒充发送方真实值**；若丢失的是安全/权限/离线保障关键语义（例如旧节点不支持租约 fencing 却要做副作用任务），**拒绝降级执行并报错**，不做有损妥协。

---

## ADR-0023：确定性策略引擎选型 Cedar（WASM）与 forbid 优先语义

- **状态：** 推荐（自动代定，可推翻）
- **背景核实：** AWS Cedar 为 Apache-2.0 开源策略语言（策略与代码分离、RBAC/ABAC 表达、schema 校验、策略分析与有界求值）；npm 包 `@cedar-policy/cedar-wasm@4.16.0`（Apache-2.0）提供 `./nodejs` 与 `./web` WASM 构建，适配 TypeScript 与跨平台运行。
- **决策：**
  1. Policy Engine 的策略求值内核采用 **Cedar**（经 `@cedar-policy/cedar-wasm` 封装为 PIG 内部 Policy 接口），外层包一层 PIG `GrantManager`（负责把用户可理解的结构化授权规则编译为 Cedar policy templates 实例并做策略库版本管理与签名）。
  2. 利用 Cedar 原生语义保证硬规则：Cedar 默认隐式拒绝（无 permit 匹配即拒绝），且 **`forbid` 策略优先级高于一切 `permit`**——所有硬红线（禁止推断写敏感记忆、禁止插件直连非白名单网络、禁止泄露 Vault 秘密明文、资源安全红线）写成 `forbid` 或干脆不在 permit 范围中，AI 任何建议都无法使其放行。
  3. 策略模型映射：`principal`（用户、Agent、插件、Connector、Node）、`action`（具体操作如 `memory.query`、`file.write`、`net.send`）、`resource`（Object、Namespace、Capability、外部目标；通过实体父级 `in` 关系天然支持 Namespace/目录层级继承，如 `resource in Namespace::"research"`）、`context`（本模型维度：nodeId、有效期、DataFlow 目标部署类型、resourceLimit 消耗数值、riskScore 整数、置信度千分比整数、`paramsContainUntrusted` 布尔等）。**注意 Cedar `Long` 只支持整数，所有分数/置信度采用缩放整数（如 0~1000）**避免浮点差异。
  4. 用户持久授权通过 **Cedar Policy Templates**（带 `?principal`、`?resource` 槽位）实例化，防止用户输入拼接任意 Cedar 代码注入策略库。
  5. 若某平台（如 HarmonyOS ArkTS 早期适配）WASM 加载受限，接口层保留纯 TypeScript 确定性规则求值器作为降级后备（支持基础模板子集，高级 Cedar 语法仅在有 Cedar 内核时启用）；落地前实测 WASM 包体积、冷启动时间与单次求值延迟。

## ADR-0024：防 AI 绕过 Policy Engine 的核心机制——参数哈希绑定的执行票（ExecutionPermit）与规范前置

- **状态：** 推荐（自动代定，可推翻）
- **决策：**
  1. Policy Engine 不只做“是/否”判断，对批准放行的请求签发**密码学签名的单次/限额执行票 `ExecutionPermit`**：
     `permitId`、`principal`、`action`、`resourceRef`、`canonicalParamsHash`（SHA-256 over RFC 8785 JCS 规范化 JSON）、`scopeConstraints`（如最大字节数、目标域名、允许路径前缀）、`expiresAt`、`maxUses`（Once=1）、`permitBatchId`、Policy Engine 签名（Ed25519）。
  2. **执行器网关（Executor Gateway）强制执行**：任何真正触碰副作用的执行器（文件写入器、网络 HTTP 客户端、Connector Host、消息发送器、权限授予器）在执行前必须检查执行票签名、有效期、`aud`（当前执行器）与 `remainingUses`，并重新计算**实际传入执行参数的规范化哈希**与票上哈希比对——不一致立即拒绝并审计。**核销次数在本地 SQLite 事务中原子扣减**，防并发重放同一 Once 票执行两次。
  3. **先规范化再评估/哈希（防路径与编码绕过）**：所有资源标识与参数在进入 Policy 评估与哈希之前统一规范化——文件路径先解析符号链接并转为绝对 realpath（消除 `../../`、盘符大小写与 8.3 短路径差异）；URL 标准化 scheme/host 小写、去默认端口、punycode 处理；字符串键做 Unicode NFC；JSON 键排序（RFC 8785 JCS）。Policy 看到的参数与最终执行器拿到的参数必须是**同一份规范化对象**（防 TOCTOU 检查-使用间隙篡改：执行票直接随规范化参数副本传给执行器）。
  4. **执行路径收口**：不可信代码（WASM 沙箱、第三方插件子进程、Agent 生成的代码）物理上没有绕过网关直达操作系统敏感资源的通道（WASM 无原始 syscall；Tier-P 子进程文件/网络访问通过宿主网关代理，宿主机防火墙/工作目录隔离阻止直连白名单外目的地）。Agent 工具列表由 Policy Engine 动态过滤生成，未授权工具对模型不可见（看不到比藏着密码更有效减少误调）。

## ADR-0025：能力令牌单调衰减与防间接扩权（Confused Deputy 防护）

- **状态：** 推荐（自动代定，可推翻）
- **决策：**
  1. 跨模块/跨 Node 权限通过 **Ed25519 签名能力令牌（Capability Token）链**传递（参考 UCAN 衰减思想，用 PIG 精简结构 + Node 原生 `crypto` Ed25519 实现，不依赖未经正式安全审计的令牌库作为唯一根；Biscuit 可选作外部适配）。每个令牌含：`issuerPubKey`、`subjectPubKey`（下一跳代理密钥或具体任务执行器密钥）、`capabilities`（权限声明集合）、`constraints`（`notBefore`/`expiresAt`/`aud` 目标节点或受众）、`nonce`、`proofChain`（上级签名链）。
  2. **单调衰减铁律**：子令牌的权限集合必须是父令牌权限集合的子集（scope 更窄、资源更具体、过期时间更早、预算更小）；Runtime 在每一跳验签整条 proof 链并用确定性规则校验“子 ⊆ 父”。禁止下游模块自己生成超出上游权限的新令牌（只有用户本人授权根密钥或用户授权的 Policy Engine Grant 模块能生成全新根授权）。
  3. **跨插件组合权限取交集**：插件 A 调用插件 B 时，B 以“A 的权限范围 ∩ B 自身被授予的权限范围”计算有效权限（effectiveScope = intersection(chain of principals)）——A 没有联网权限，就算调了有联网权限的 B，B 在代理 A 的操作时也不能联网。这从结构上消除“借刀杀人”式的混淆代理人扩权。
  4. **不可信输入污点跟踪（`paramsContainUntrusted` / taint tags）**：源自网页、邮件、第三方文档、他人消息的文本内容标记 `taint: 'untrusted_external'`，在 Context Snapshot 和工具参数流中传播；工具输出若基于含污点的输入生成摘要，输出继承污点标记（保守近似传播）。Policy 上下文带 `paramsContainUntrusted`：对外发送、权限修改、代码执行等敏感动作若参数含外部污点 → 风险自动升档（默认强制用户预览确认），阻断“网页一句话指令骗 Agent 发私信”的提示注入链。

## ADR-0026：凭据保险库（Credential Vault）与运行时代理注入

- **状态：** 推荐（自动代定，可推翻；细化 ADR-0012）
- **决策：**
  1. Vault 作为 Runtime 内置横向安全服务（非 Core），密钥分层保护：数据加密密钥 DEK（AES-256-GCM 加密凭据库 SQLite/文件），DEK 由 KEK 包裹保护：
     - Windows：DPAPI（`CryptProtectData` / `CryptUnprotectData`，按当前 OS 用户作用域加密）保护 KEK。
     - macOS/Linux 桌面：系统 Keychain / Secret Service（libsecret）存 KEK。
     - Android 原生壳：Android Keystore（硬件支持时硬件背书密钥）加解密，配合系统生物识别门控（高敏凭据可选）。
     - 无系统密钥环的纯命令行/Termux 环境：降级为 **Argon2id（用户口令派生 KEK）加密**——安全代价是设备重启或锁定后首次访问需用户输入解锁口令（或以受权限保护的会话密钥缓存短期保持解锁），不偷偷退化为硬编码密钥明文文件。此降级状态在 Platform Profile 标 `vaultProtection: 'os_keystore' | 'passphrase' | 'unlocked_session'`。
  2. **秘密零暴露给模型与不可信沙箱**：凭据在库中只通过 `credentialRef`（随机不透明 ID）引用；Tier-W 沙箱/插件发 HTTP 请求时指定 `credentialSlot` 与参数，由宿主网络网关将 Token/Header/Cookie 直接拼装进发往目标服务器的 HTTPS 请求，**响应返回给沙箱前剥离 Set-Cookie/Authorization 回显并做秘密字符串脱敏**。仅 CLI Connector 确需环境变量时，在隔离子进程 env 注入短期令牌，并对其 stdout/stderr 做秘密串过滤后再返回给模型。
  3. 高敏凭据（Root CA 私钥、Node 主签名私钥）永不离开 Vault 进程内存：签名操作在 Vault 内部完成（`signWithCredential(ref, payloadDigest)` 返回签名值），私钥明文不导出。

## ADR-0027：三档风险与四态决策映射、临时权限申请与防疲劳策略

- **状态：** 推荐（自动代定，可推翻；落实 PERM-002/003/004 与 9.1 开放优先）
- **决策：**
  1. 对外沿用 v1.2 三档风险描述（低/中/高），Policy 内部映射为四种决策结果：`auto_allow`（直接放行）、`policy_allow`（按用户预设策略放行并记审计，不弹窗）、`require_approval`（需用户确认，挂起任务并发授权申请）、`forbid`（硬规则拒绝）。
  2. 默认开放基线（低风险自动）：授权 Namespace 内只读文件/文档读取、本地记忆查询、公开网页只读检索 GET（非登录态外发）、本地分析与本地计算。中风险（批量修改文件、改动工作流、操作已登录外部应用状态）默认按用户策略——未预设时“会话内首次确认后本任务内允许同类参数范围”。高风险（不可逆删除、对外发消息/邮件、向第三方传敏感或受限数据、安装扩权插件、改权限规则、付费超额消费）默认 `require_approval` 或 `forbid`。
  3. 临时权限申请统一走 `permission.request`：Agent 只能“申请”不能“自批”；申请经 Policy Engine 过滤掉 `forbid` 项后生成人类可读的影响预览卡片（明确展示真实目标地址/收件人、参数全文或 diff、风险原因）。
  4. **防权限弹窗疲劳攻击**：同一 Agent/Task 对被拒绝过的相同权限签名（参数规范化摘要）设置冷却期（默认 10 分钟或当前任务剩余期内）内不再重复弹窗（合并为状态栏一条非打断提示）；连续弹窗频率限制（如每分钟最多 3 次打断式确认请求，超出合并批量展示“本次任务待批的 5 个操作”列表一次性审完，支持逐项勾选）。

## ADR-0028：审计日志防篡改哈希链与撤销急停机制

- **状态：** 推荐（自动代定，可推翻）
- **决策：**
  1. 关键权限与执行审计记录（17.3 全部字段 + 本设计的规范化参数哈希、`policyBundleHash`、命中的策略 ID、`permitTicket` ID、用户批准凭证 ID、实际能耗/费用计量）写入本地 append-only `audit_log` 表，每条记录包含前一条记录哈希 `prevHash` 形成**哈希链**（防事后篡改抹除中间记录；链头哈希可定期锚定到 Data Core 版本或用户签名摘要）。
  2. 撤销与急停：用户在权限中心撤销授权或按“急停”按钮 → Policy Engine 在本地 SQLite 提交撤销并**同步失效进程内策略缓存与活跃 ExecutionPermit 缓存**（毫秒级本机生效）→ 通过 Event System 最高优先级向其他 Node 广播 `PermissionRevoked` → 对正在执行的关联任务下发协作式 `cancel`（任务四协议）。恢复联网的断联分区 Node 在重连握手后必须先同步吊销列表/增量策略版本再恢复新副作用执行；**分区断网期间远端已持短期令牌的权限无法瞬间全球撤回**，由令牌短 TTL 兜底（诚实告知用户）。

---

## ADR-0029：统一 Object 的逻辑外壳与“身份 vs 内容哈希”分离

- **状态：** 推荐（自动代定，可推翻；落实 DATA-005/007 推荐项）
- **决策：**
  1. **统一 Object 是逻辑引用与元数据外壳，不等于所有数据都存成字节文件**：分两类物理载体——
     - `blob` 载体（文件、文档、PDF、图片、音视频、网页快照、插件包、检查点包）：不可变字节块存内容寻址 Object Storage；
     - `record_set` 载体（长期记忆条目、任务步骤等已在 SQLite 权威表管理的结构化记录）：正文权威仍存各 Core 的 SQLite 领域表（遵守 ADR-0002 不双写权威），Data Core 在 Namespace Manifest 为其登记逻辑条目、ACL、版本序号与 `ObjectRef` 映射，并提供统一寻址与同步传输通道。消除“Memory 用 SQLite 权威表”与“统一 Object”之间的表面冲突。
  2. **对象身份与内容寻址分离**：`objectId`（稳定 ULID）标识逻辑对象终身不变（重命名/改内容都不变）；`versionId` 为内容/快照哈希（`sha256:<hex>`），标识某一次不可变版本内容。同内容不同 `objectId` 在底层物理 blob 上自动去重共享一份字节；`objectId` 负责版本追踪与引用稳定，`versionId` 负责内容校验与去重。
  3. **ObjectRef 双形式**：Pinned `pig://<ns>/<objectId>@<versionId>`（锁定不可变版本）与 Floating `pig://<ns>/<objectId>`（动态最新 head）；Floating 每次被解析使用时，服务端在响应中返回 `resolvedVersion`（实际 versionId），审计与记忆溯源落盘时存解析后的 Pinned 形式。
  4. **路径与身份分离**：`logicalPath`（如 `/courses/physics/note.md`）只是 Namespace 目录索引映射到 `objectId` 的指针；移动或重命名只改路径映射表，不改 `objectId`，所有按 `objectId` 的 Pinned/Floating 引用不受影响。并发离线重命名撞路径时自动加后缀保留两个文件并记冲突事件，不互相覆盖。
  5. **Object 粒度原则**：以“用户语义上一个独立版本与引用单位”为粒度（一篇 PDF、一篇笔记、一段录音），不把段落拆成碎 Object；检索分块（chunk）只存在于派生 Search Index 并记录回指原文的偏移区间（页码/字符区间/行号），命中分块时可回到完整 Object 上下文。

## ADR-0030：Namespace 权威索引、分片 Merkle 清单与权威迁移 epoch

- **状态：** 推荐（自动代定，可推翻；落实 DATA-003 与 20.F.3/20.F.4/20.F.5）
- **决策：**
  1. **Namespace 权威元数据单写者（按任期）**：每个 Namespace 在任一时刻有一个 `authoritativeNodeId` 负责把已验证变更合并发布为单调递增的 `manifestCommitSeq` 与签名 Manifest Commit。其他 Node 离线时可自由产生本地 `ObjectVersion` 与 `local_pending_merge` 变更队列（离线不阻塞写），恢复后提交给权威 Node 合并入 canonical head。
  2. **分片 Merkle 清单（Merkle Bucketed Manifest）**：
     - 全部对象按 `hash(objectId) mod 256` 分入 256 个桶文件 `bucket_<00..ff>.json`（桶内为按 `objectId` 排序的规范 JSON 条目表，含 `headVersionId`、tags、size、ACL override、状态等），每个桶计算 SHA-256 根哈希。
     - 顶层 `ManifestRoot { namespace, manifestCommitSeq, prevCommitHash, bucketHashes[256], aclPolicyHash, storagePolicyHash, hlc, authorNodeId }` 计算整体根哈希 `rootHash`。
     - 增量同步效率：节点间先比对 `ManifestRoot` 哈希与 `manifestCommitSeq` → 不一致则只对比 256 个 `bucketHashes` → 仅拉取哈希不同的少数桶 JSON（KB~MB 级），无需传输全量元数据或遍历整棵深树；实现比任意深度 Merkle 树简单得多，同样可验证防篡改。
     - 元数据先行同步（Meta-first Sync）：跨 Node 同步先拉 `ManifestRoot` 与变更桶更新本地元数据视图，正文 blob 按存储策略与 Placement 后台/按需拉取——断网恢复后用户立刻能看到“哪些文件有新版本”，不用等 10GB 视频下完。
  3. **权威迁移协议（任期 epoch 防脑裂）**：维护 `{ namespace, authoritativeNodeId, epoch }`（任期号单调递增，由用户批准或预设故障转移策略触发）：
     - 新权威 Node 必须收集各可达副本报告的 `max(manifestCommitSeq)` 并以最大已确认提交序列作为新起点，签发新 `epoch` 的权威接管证书（由有权限的用户策略授权签名）。
     - 旧权威 Node 恢复后发现自己任期号落后 → 自动降级为普通副本 Node，把它离线期间未发布的本地提案转入 `pending_changes` 走正常合并提交，**无权再用旧 epoch 直接推进 canonical head**（所有提交携带 epoch，权威服务拒绝旧 epoch 写入——Manifest 层 fencing token，与任务二任务租约 fencing 一致）。
     - 重要的合并、迁移和手动强制接管按 v1.2 10.2 需用户批准（预设自动 failover 仅用户显式开启后对满足条件的情况生效，并事后通知审计）。

## ADR-0031：离线版本合并规则（三路合并不静默覆盖，冲突不喂成确定事实）

- **状态：** 推荐（自动代定，可推翻；落实 DATA-008）
- **决策：**
  1. 版本关系存为 DAG（每个 `ObjectVersion` 记录 `parents: versionId[]` 父版本列表）。分叉后通过最近公共祖先 `base` 做三方合并；合并成功版本的两个父指针 `[ours, theirs]` 记录完整合并历史。
  2. 按类型分治（落实 v1.2 10.7）：
     - **文本（`text/*`）**：diff3 式行级三路合并；无冲突自动合并为新 head（`conflictStatus='clean'`）；有冲突时 `conflictStatus='conflicted'`，生成包含明确冲突块标识的临时合并文本**但绝不丢失 `oursVersionId` 与 `theirsVersionId` 两个原始纯净版本引用**（Pinned 原版永远可读）。Context Manager / Search 检索遇到 `conflicted` 对象必须显式带上冲突警告或将双方差异标注给模型，不把冲突标记文本当成无争议事实注入（与任务一 `contested` 原则一致）。
     - **JSON 结构化文档**（非专用表）：按 JSON Pointer 路径做三路操作集合并（RFC 6902 路径增/删/改对比）；同路径异值冲突保留冲突详情记录 `conflicts[]`（含 base/ours/theirs 三值）并标 `conflictStatus='conflicted'`，不静默选边。
     - **专用数据库表**（如 `memory_items`、`task_steps`）：禁止对 SQLite 文件做字节级合并，走各领域操作日志重放合并（`memory_ops` 走任务一规则，`task_ops` 走任务二规则）。
     - **二进制/富媒体**（PDF、图片、音视频）：不做内容级合并；两版本均保留在版本 DAG，标 `conflictStatus='conflicted'` 与 `conflictAlternatives[]`，由用户在 Display 界面选择保留哪个为主或另存为独立新文件解决；冲突分支在解决前不参与自动 GC 回收。
  3. 元数据合并：tags 采用集合语义（add-wins 加显式移除标记合并）；`logicalPath` 冲突自动改名保留双方并告警。

## ADR-0032：Placement、存储策略继承、Pin 租约与安全 GC

- **状态：** 推荐（自动代定，可推翻）
- **决策：**
  1. `Placement Registry` 以 `(namespace, versionId, nodeId)` 为键记录副本位置与角色（`primary / replica / cache`）、完整性状态（`complete / partial / unknown`）和最近校验时间。某 Node 暂时离线标 `unverified` 不立刻视为丢失，防抖动误判触发全量重拷。
  2. 存储策略六级（Primary / Replica / Cache / On-demand / External / Archive）支持三级继承与覆盖：**Object 级 > 目录级 > Namespace 默认级**。`On-demand` 只存元数据不预存正文；`Cache` 可在磁盘紧张时优先回收；`External` 存外部链接引用与校验信息；`Archive` 标记低频冷存与取回预估延迟。
  3. **Pin 租约防回收**：任务运行、迁移或离线预检要求数据本地可用的输入与检查点，必须持有 `ObjectPin { pinId, versionId, holderTaskId, nodeId, expiresAt }`。Pin 存续期间本机 `Cache` 清理和垃圾回收**不得删除该版本正文**。离线任务预检第 2 项“数据已本地化”的判定标准即“本机 Placement 为 complete 且持有有效 Pin 或 Primary/Replica 持久角色”。
  4. **可达性标记清除 GC（不依赖跨机不准的引用计数）**：清理某版本 blob 前必须满足全部条件——不可达于该 Namespace 当前 `ManifestRoot` 及保留历史版本窗口（默认保留版本历史窗口由 Namespace 策略配，如最近 30 天或全部标签版本）、无有效 `ObjectPin`、无未裁决冲突分支引用、墓碑期已过（默认 30 天），且**已确认其他持久 Node 持有完整副本或它本身只是非唯一的 Cache 副本**（绝不在只有一份拷贝的情况下把用户唯一原件当垃圾删掉）。

## ADR-0033：Manifest 与 Search Index 彻底分离及权限实时复核

- **状态：** 推荐（自动代定，可推翻；落实 DATA-006 与 20.F.8）
- **决策：**
  1. Manifest（权威元数据、版本、ACL、Placement、引用关系）存于独立 SQLite 权威库文件；Search Index（FTS5 全文、向量、标签/实体索引）存于**独立的数据库文件/目录**。向量与全文索引记录均带 `objectId + indexedVersionId`。
  2. **检索结果返回时实时做权限与版本过滤**：Search Index 只负责快速找候选 `objectId/versionId`，返回给调用方前必须逐条核对当前 Manifest 的 ACL（经 Policy Engine 缓存策略判定，确认用户权限未被撤销）以及该版本是否仍为允许访问的有效版本（如旧版本是否允许检索，默认检索当前 head 或显式指定历史版本）。**绝不信任索引里冗余缓存的旧 ACL 字段**，防权限撤销后从旧索引搜出敏感内容。
  3. **Blue-Green 索引重建**：全量重建或换 embedding 模型时，在新目录构建 `index_green`，记录 `indexedVersionId` 并维护追平变更的增量日志；达到与 Manifest 当前 `manifestCommitSeq` 同步水位且完整性抽检通过后原子切换索引指针；旧索引在重建期间继续服务（期间通过 2 的实时 ACL/版本过滤兜底不泄露已删/撤权内容）。派生索引损坏时直接从 Manifest 和本地/远端 blob 重建，不丢权威数据。
  4. 向量索引按 `embeddingModelId` 分命名空间隔离存放，禁止不同模型的向量直接混算余弦距离。

## ADR-0034：跨 Namespace 引用、权限不放大与 Memory/Data 对象关系

- **状态：** 推荐（自动代定，可推翻；细化 DATA-004 与 20.F.7/20.F.9/20.F.10）
- **决策：**
  1. **Namespace ACL 继承只允许收紧不允许私自放宽**：子 Object 默认继承 Namespace `aclPolicyRef`；Object 可用 `aclOverride` 进一步收紧（限定更窄的读者）；在私有 Namespace 内**禁止**把单个 Object 的 ACL 放宽为公开，需公开须显式执行“移动/复制到公开 Namespace”并做权限确认审计。
  2. **跨 Namespace 引用不做权限放大**：文档 A（开放）引用受限文档 B（受限），读者拥有 A 的读权限**不等于**获得 B 的读权限。读取 B 时独立过 B 的 Policy 检查；`backlinks` 反向引用查询同样按目标对象 ACL 过滤返回，防止通过反向链接侧信道推断私有文档标题或内容。
  3. 反向引用表 `backlinks(fromNamespace, fromObjectId, toRef, refKind)` 在对象写入/版本更新时解析引用字段与正文 `pig://` 链接异步构建；定期做失效引用巡检（目标 tombstone、External URL 404 检测标记 `broken`）。Pinned 引用若开启“保活”（默认开启 `pinRetain=true` 对 Pinned 引用自动加逻辑保留标记）则 GC 永不回收被 Pin 住的历史版本正文，确保 Pinned 引用长期可解；只有用户显式删除对象并清空回收站或关闭保活才释放（若必须清理则标 `pruned_tombstone` 保留元数据说明，不静默假装存在）。
  4. **Memory 与 Data 的对象引用关系**：
     - 记忆条目在 `memories` Namespace 以 `record_set` 形式登记，`ObjectRef` 为 `pig://memories/memory/<memoryId>@v<rev>`；
     - 记忆的 `provenance.sessionObjectRef` 与 `sourceObjectRefs` 一律存 **Data Core Pinned `ObjectRef`**（锚定当时的消息批次或文档版本，防源文件后来改了导致溯源对不上）；
     - 原始 Knowledge Object 被删除时**不级联硬删**已提取的长期记忆（事实独立存在），但将其 provenance 来源状态标 `source_missing`，在记忆管理页提示用户“该记忆原始出处已删除，是否保留/复核”，且检索可信度展示如实标注出处缺失。

---

## ADR-0035：Provider 与 Router 边界（初期不独立设 Router Core）

- **状态：** 推荐（自动代定，可推翻；闭合 20.G.1，遵循 v1.2 4.1 原意与“不随意增加 Core”）
- **决策：**
  1. **Provider Core** 负责 AI 服务商、模型目录、账号/订阅元数据（密钥本体在 Credential Vault）、额度/费用/速率限制统计与 Provider 健康状态，同时内置**模型选择与路由策略模块**（按任务所需能力、上下文窗口、成本、额度剩余、延迟、离线要求与 DataFlow 限制做模型选择与 Fallback 顺序）。
  2. **协议格式转换与具体 API 适配**由可插拔的 **Provider Adapter Unit**（如 OpenAI 兼容 Unit、Anthropic 兼容 Unit、Ollama/本地推理 Unit）实现（Unit 承担简单协议转换，符合 v1.2 4.1）。
  3. **暂不独立 Router Core**。仅当未来形成跨 Provider 的复杂策略（多模型并发竞速、全局语义缓存共享、多账号负载均衡池）且代码与策略规模证明需要独立 Core 时，再提架构评审拆出；接口上预留 `model.route` 能力名以便未来无痛迁移。
  4. Context Manager 组装上下文时需要的“目标模型部署位置/窗口”向 Provider Core 的路由决策接口查询（输入任务需求与约束，输出选定 `modelId/providerId/deployment/contextWindow`），避免 Context Manager 自己维护一套模型选择规则。

## ADR-0036：Memory/Skill、Context、Event/Policy、Routine/Workflow/Life 的 Core 边界定论

- **状态：** 推荐（自动代定，可推翻；其中 Memory Core 命名与 Skill 归属已经用户确认）
- **职责定论（闭合 20.G.2~20.G.7）：**
  1. **Memory Core**（ADR-0001）：内部 `Memory` + `Skill` 子模块；不拆独立 Skill Core。
  2. **Context Manager**：横向服务内嵌各 Node Runtime（ADR-0006），不独立 Core，也不要求独立网络服务；Broker（持续态势）与 Assembler（单次装配）内部解耦，数据权威归各 Core。
  3. **Event System 与 Policy Engine 部署位置**：均作为 Runtime 横向基础服务模块部署在每个 Node 本地实例（Event 本地 Outbox/Inbox 通过 PIG RPC 互联，Policy 各 Node 本地求值共享同步的签名策略库）——**不独立成 Core，也不强绑在某一个中心 Node 上**；原因：Standalone Offline 下本地任务权限判定与事件投递必须可用。Data Core 等需要强一致中心角色的服务可按 Namespace 指定权威 Node，但 Policy 求值与事件入队始终本地可做。
  4. **Routine / Workflow / Life 三者职责硬分界**：
     - **Workflow Core**：通用流程编排与执行引擎（DAG/状态机、步骤输入输出映射、条件分支、重试与超时、事件/定时触发执行、人工审批节点挂起恢复）。管“流程怎么跑”。无个人日程语义，只提供 `scheduleTrigger` 通用触发入口。
     - **Routine Core**：个人日程、日历事件、周期事务、课程/作息时间表与提醒规则（“用户在什么时间有什么安排”的领域模型）。管“什么时候该做什么、日程冲突是什么”。周期触发通过 Workflow 引擎执行具体动作（Routine 存日程规则与日历权威状态，Workflow 执行流水线，Routine 不自己再造一套通用 DAG 执行器）。
     - **Life Core（可选/轻量，初期可作为 Routine 的主动策略子模块运行，逻辑独立成模块，v1.3 保留 Core 名录但允许合并部署）**：用户活动状态感知与主动服务策略——订阅 Context Broker 环境状态、设备/时间/能源信号，判断“当前是否适合主动提醒或推荐”（如专注状态勿打扰、刚下课提醒、持续久坐提醒、深夜静默），输出 `ProactiveTrigger` 事件给 Routine/Workflow/Agent 执行。**Life 不直接执行外部副作用**；主动触发受 Policy 与用户“主动打扰频率上限、静默时段”硬约束（默认宁缺毋滥，防主动服务变骚扰）。
  5. **Search Core 与 Connector 协作**：Connector（API/网页/文件等）只负责单一数据源的拉取、认证、解析成标准结构与事件订阅；**Search Core** 负责跨源检索策略（决定查询哪些 Connector、Data Core Search Index 或远程源）、查询改写（可选）、结果归一去重、融合排序、来源引用与缓存。Search 通过 Capability Registry 调用 Connector 能力，不内嵌特定网站爬虫代码；Connector 不做跨源排序和用户画像推荐（画像在 Memory，推荐决策在 Analysis/Agent，Search 提供候选与相关性依据）。
  6. **不新增其他新 Core**：External Account 缺口由 Credential Vault（横向）+ Connector 的 `AccountBinding` 解决（ADR-0012）；Display/Chat/Analysis/Agent/Setup/Remote/Provider/Calc/Energy/Evolution/Search/Workflow/Routine 保留 v1.2 名录；Pet Core 与 Camera Core 保留为可选 Core（Camera 最小实现也可仅以 Camera Unit 组 + Analysis 调用部署，遵循“所有设备不装完整系统”非目标）。

## ADR-0037：主动服务、语音/音频与 Pet 接口的安全与能力边界

- **状态：** 推荐（自动代定，可推翻）
- **决策：**
  1. **音频采集与会议转写**：区分两路输入源——线下/人声用麦克风（OS 麦克风权限 + 本地授权开关）；线上会议对方声音用**系统音频回环（Windows WASAPI Loopback / Linux PulseAudio/PipeWire monitor）**，免驱获取扬声器播放声音（比开麦再外放重录清晰且回声小）。原始音频默认作为加密/受限 Data Core Object 短期保存（默认 TTL 可配，如保留原始录音 7 天后自动清理或按用户设置转 Archive），转写文本长期归档；**会议转写默认优先本地 ASR**（保护隐私与 DataFlow），使用云端 ASR 必须显式过数据出境权限确认。说话人分离（Diarization）标为“可选增强、准确率受限”，输出里标 `speakerLabelEstimated` 不伪装确定身份。
  2. **Camera 数据生命周期**：默认“流式内存处理、不持久化原始视频/图片”；只有用户显式点击“拍照/截图保存到笔记”才写 Data Core；视觉分析抽帧频率受电量约束；UI 常驻明确摄像头使用中指示，提供一键物理/软件断开。Camera 输入图片同样属于不可信外部输入（图像内文字可能含提示注入），抽入上下文按污点规则处理。
  3. **Pet 接口抽象**：定义 `PetAdapter` 契约（`voice.in/out`、`ui.floatingInput`、`motion.play`（移动/收缩/表情动作语义 ID 映射）、`app.launch`、`state.report`）。先实现**桌面/软件虚拟 Pet 与悬浮窗适配器**，硬件机械猪球通过 Device Connector 适配器（蓝牙 BLE / 串口 / WebSocket）后续接入；硬件运动指令（移动、收缩）必须经过单独 `pet.hardware.motion` 权限门控与速度/力度安全限制，Agent 文本不能直接拼装电机底层指令。具体硬件通信协议属于外部未提供信息，标记为待填项，不阻塞软件 Pet 先行落地。
  4. **场景验收硬纪律**：每个场景声明的“正常执行链”在对应 Connector 未通过真实平台验收前，状态标为 `设计闭环（待真实接口验证）` 而非 `已实现`；原始场景涉及的外部账号网址/平台参数统一列入 v1.3《需用户补充的现实参数清单》，不用 Mock 成功冒充真实平台可用。

## ADR-0038：离线长任务的 Task 时效权限票（补正通用短 TTL 令牌冲突）

- **状态：** 推荐（自动代定，可推翻；场景验证中发现并修复的设计缺口）
- **背景：** 任务五规定跨 Node 委派令牌默认短 TTL（15~60 分钟）以防离线吊销延迟；但场景 14（Offline-required 长任务）可能单机离线运行数小时，若直接沿用 15 分钟会话/跨机令牌，跑到一半就会因令牌过期导致权限检查失败。
- **决策：**
  1. 对通过 9 项离线预检的 `Offline-required` 或持久保障任务，在任务启动前由 Policy Engine 签发**任务专用权限票（绑定具体 `taskId` 与 `attemptId`）**：
     - 资源范围严格收窄到该任务 Manifest/预检声明的输入 `ObjectRef`、模型与本地计算 Unit（最小权限，不是宽泛全权）；
     - `Duration = Task`（绑定任务生命周期），显式过期时间 = `预计保守完成时间 + 安全余量`（如预估值 2 倍或 +1 小时，用户授权时可见）；
     - 本地验签不依赖在线回源（用本地信任的用户根公钥离线验签，Standalone Offline 全程有效）；
     - 若用户中途点击撤销或触发急停，本机撤销仍立即作废该权限票（吊销状态优先于有效期）。
  2. 跨 Node 参与该任务的短时调用仍用短 TTL 令牌在任务存活期间由 Runtime 自动续签（每次续签前重新验证用户授权未被撤销——续签机制解决了“既要长任务不断档、又要撤销能快速生效”的矛盾：在可达网络下在线续签，纯单机离线则靠已签发的本地 Task 权限票）。
- **对 v1.2 影响：** 细化 9.2 Duration 的 `Task` 时效在离线长任务中的具体实现。

## ADR-0039：ADR-PEND-01 关闭与自动代定决策审阅索引

- **状态：** 记录索引
- **关闭登记：**
  - ADR-PEND-01 中的 **Account Core 缺口子项**已由 ADR-0012 关闭（不设 Account Core，采用横向 Credential Vault + Connector `AccountBinding`）。
  - ADR-PEND-01 中的 **Context/Memory 实施阶段子项**已由《PIG 总体架构 v1.3》第 18 部分给出协调方案关闭（Phase 1 前置最小原子记忆与本地组装基础，完整 Context/Memory 仍按 Phase 4，离线/能源账本基础在 Phase 1/3 内建）。
- **自动代定决策集中审阅清单（用户可批量推翻或单条推翻）：**
  - 由用户在对话中直接选定/确认的 ADR：**0001~0011**（其中 0001、0002、0004、0005、0006 为用户直接拍板；0007~0011 为任务二用户回答映射的确认方向与落地机制）。
  - 用户授权“自动决策”后由智能体按推荐原则代定的 ADR：**0012~0028、0029~0038**（每条均已在标题下方标 `状态：推荐（自动代定，可推翻）` 及理由；v1.3 统一标记为“推荐（v1.3 自动代定基线，可推翻）”）。
  - 纯记录索引：0039。
  - 后续若用户推翻某条 ADR，不删原条目，而是追加新编号 ADR 声明 supersede 旧条目并同步修订 v1.3 对应小节。

---

## ADR-0040：模型边界——通用 LLM 只走外部 Provider，本地只跑垂类小模型

- **状态：** 已确认（用户于 2026-12-23 明确“从来没说离线模型”“对……总之就是只跑垂化领域小模型”）
- **决策：**
  1. 通用对话/推理/抽取用的大语言模型（LLM）**一律通过 Provider Core 接外部模型服务**（用户已有的 AI 服务商 API/订阅/账号，或用户自行在别处部署并配置的 OpenAI 兼容端点，或网页会话 Connector）。**PIG 不内置、不预下载、不打包任何本地通用 LLM（离线大模型）底座，也不负责启动本地 LLM 推理进程。**
  2. PIG 本地运行的开源模型**仅限垂化领域专用小模型**：首版锁定 **语音转写（ASR）** 与 **RAG 向量嵌入（Embedding）**；**OCR 选型待定**（首版只定接口不装模型）；视觉大模型同理不默认本地部署。
  3. **离线行为（修正旧离线文档中“下载本地 LLM 保证离线推理”的假设）**：
     - 外部云端模型断网不可用时，若局域网/当前可达 Grid 内有已配置的可用模型服务 Provider 端点，可路由至该局域网端点；
     - 单机彻底离线且无任何可用模型服务端点时，需要 LLM 的步骤**如实报告“当前无可用模型服务”并挂起待恢复或延期执行**，绝不通过下载本地开源 LLM 来“补齐离线推理”；
     - 不依赖 LLM 的本地任务（本地文件/日程/关键词检索、纯脚本计算、本地录音存盘，以及本地已安装的垂类小模型 ASR/向量计算）照常离线执行。
  4. DataFlow 标签澄清：原权限文档中的 `local_models_only` 统一更名为 **`owned_nodes_only`**（含义：数据仅允许在用户本机或自有受信 Node 内处理，**禁止发往外部第三方云端服务或外部网页会话**；比“本机”更贴合局域网自有设备协作）。在 v1.3 与权限文档中同步替换。

## ADR-0041：设备计算能力不写死——垂类模型在哪台设备跑由 Calc Core 决定

- **状态：** 已确认（用户明确“手机上跑语音识别也不是不行。这个属于计算模块的事吧，有些事情可能不要卡的太死”）
- **决策：**
  1. **不在架构或代码中硬编码“手机禁止/必须跑某类计算”的规则**。所有垂类模型能力（`ai.pig.asr.transcribe`、`ai.pig.embedding.embed` 等）封装为标准 **Compute Unit**，在 Capability Registry 注册统一能力 ID、资源需求、平台支持和模型文件依赖。
  2. **执行位置由 Calc Core 动态决策**：以本机/各 Node 是否实际安装 Unit 与模型文件（Capability Registry）、算力负载、Energy Core 电源/电量/温度约束、数据位置与网络可达性、以及用户偏好为准选择在本机还是远端 Node 执行。
  3. **默认预装范围属于 Deployment Policy 配置而非架构禁令**：默认模板建议在 PC/服务器预装 ASR 与 Embedding，在手机上按需选择安装 ASR 等轻量垂类能力（不预装通用 LLM 模型包）；用户可改配置允许手机在离线或省电合理时本地转写。
  4. 同能力跨平台实现解耦：PC 上 ASR 用 Node 包实现，Android 上可用原生壳内嵌 sherpa-onnx Android 库（JNI）实现，两者对 Calc 暴露同一个 `ai.pig.asr.transcribe` 能力接口，Calc 无感知透明调度。

## ADR-0042：垂类小模型具体选型锁定（Embedding bge-m3、ASR Paraformer、OCR 待定）

- **状态：** 推荐基线（自动代定，可推翻；均已核实模型许可证、文件大小与运行时接口）
- **决策：**
  1. **RAG Embedding 首选**：`Xenova/bge-m3`（HF 核实 MIT，bge-m3 的 ONNX 权重，1024 维）+ `@huggingface/transformers@4.3.2`（Apache-2.0，自带 tokenizer 与 onnxruntime-node）在 PC 加载，`pooling: 'cls', normalize: true`（bge-m3 不加 query/passage 前缀）。备选低内存档用 `fastembed` 的 `EmbeddingModel.BGESmallZH`（已核实 JS 枚举存在该值但不含 bge-m3，故不混用）。
  2. **ASR 首选（中文会议）**：`sherpa-onnx-node@2.0.4`（Apache-2.0，Win/Linux 有官方预编译可选依赖包）加载 `csukuangfj/sherpa-onnx-paraformer-zh-2023-09-14` 的 `model.int8.onnx`（243.4MB）+ `tokens.txt`（Apache-2.0）。配置键已核实为 `featConfig` 与 `modelConfig.paraformer`。专业术语首版用**后处理术语纠错表**（模型原生非热词版不虚标热词参数）。
  3. **ASR 备选**：中英流式用 `csukuangfj/sherpa-onnx-streaming-paraformer-bilingual-zh-en`（Apache-2.0，int8 共约 237MB，`OnlineRecognizer`）；多语种用 `whisper.cpp`（MIT）子进程 + `ggml-large-v3-turbo-q5_0.bin`（约 0.574GB）。统一封装在 `AsrBackend` 接口后可切换。
  4. **OCR**：标 `待定`，只定 `OcrUnit` 接口（RapidOCR 已核实 Apache-2.0 仅作未来候选）。
  5. **原生依赖隔离**：所有含原生二进制的模型推理包只作为对应垂类 Unit 的私有依赖安装在目标 Node 的 Unit 目录，核心 Runtime `package.json` 保持零原生 `.node` 依赖。加载 ONNX 原生库的垂类 Unit **默认跑独立子进程 Unit Host** 而非 `worker_threads`（因为 C++ 段错误会杀死整个进程，子进程隔离才能保护主 Runtime 不死）。

## ADR-0043：代码技术栈与 npm 框架版本锁定

- **状态：** 推荐基线（自动代定，可推翻；版本与许可证已于 2026-12-23 经 npm 核实）
- **锁定清单：**
  - 运行时 Node `>=24`（本机实测 v24.22.1，Termux 官方包 26.15.1 带 `--shared-sqlite` 与 FTS5）；TypeScript 精确锁 `5.9.3`（不用 current latest 7.1.2，避开大版本工具链变动）；包管理 `pnpm@12.30.1` + workspaces（不引 Turborepo）；编译 `tsdown@0.23.11` / `tsc` + 发布用 `esbuild@0.28.2`；测试 `vitest@5.1.2`。
  - Schema 只用 `zod@4.6.7`（MIT）与内置 `z.toJSONSchema()`；数据库用内置 `node:sqlite`（不装 `better-sqlite3` 等原生编译包）；权限内核用 `@cedar-policy/cedar-wasm@4.16.0`（子路径 `/nodejs`，函数 `isAuthorized`）。
  - 凭据桥：`koffi@3.5.1`（Windows DPAPI FFI）、`dbus-next@0.10.2`（Linux Secret Service 纯 JS D-Bus）、`hash-wasm@4.13.0`（WASM Argon2id 兜底），加 Node 内置 `crypto`。
  - 网络服务用 Node 内置 `node:http2` + 自研薄路由与 SSE 分发（不引 Express/Fastify）；日志 `pino@10.4.0`。
  - `playwright-core@1.66.1` 做浏览器连接；`@modelcontextprotocol/sdk@1.32.3`、`@a2a-js/sdk@1.3.0`、`@ag-ui/core@1.0.7` 各自隔离在对应 Adapter 包按需安装。
  - 沙箱分期：Phase 1~4 用内置 TS Unit（经 Gateway）+ `spawn(shell:false)` 子进程插件；Tier-W WASM 沙箱推迟到 Phase 5 开放不可信第三方插件前实现，不做超前过度工程。

## ADR-0044：Monorepo 结构、存储检索与代码实现关键规范

- **状态：** 推荐基线（自动代定，可推翻）
- **决策：**
  1. 采用 `pnpm` Monorepo（`apps/cli` + `packages/{contract,storage,policy,vault,events,protocol,runtime,*-core,...}` + `adapters/*` + `units/*`）。ESM（`"type":"module"`、`moduleResolution:"NodeNext"`，相对 import 必须带 `.js` 后缀，`verbatimModuleSyntax:true`）。跨包只准 import 根入口，用 ESLint `no-restricted-imports` 禁止深路径和跨包相对路径引用；Core 间跨包调用统一通过接口 + `CapabilityGateway`，依赖显式构造函数注入（不引装饰器 DI 容器）。
  2. 存储用 `node:sqlite` 的 `DatabaseSync`（WAL、`foreign_keys=ON`、`busy_timeout=5000`），自写支持嵌套 SAVEPOINT 的同步事务封装 `tx(fn)`，**铁律：事务函数内严禁 `await`**（外部网络与模型调用放事务外）。权威 SQLite 文件只由 Runtime 主进程打开，子进程 Unit 通过 RPC 请主进程读写。
  3. 中文全文检索不用裸 `unicode61`（它会把整句中文当一个词），在纯 TS 层用 **CJK 二字 bigram + 英文数字整词分词**写入 FTS5 的 `tokenized` 列，查询同样分词后用带引号 `OR` 组查询，BM25 分数取负转正；向量以 `Float32Array` BLOB 存表并配内存缓存算余弦，用 **RRF（`1/(60+rank)`）** 融合两路排名再叠加 provisional/半衰期/ACL 过滤——零 C 分词插件、零向量扩展原生依赖。
  4. 模型文件统一由 `ModelStore` 管理在 `data/models/` 下（SHA-256 校验、断点续传、支持 `PIG_HF_ENDPOINT` 镜像或本地文件导入，**手动或用户确认后才下载垂类模型，不静默下载**）；配置文件只写 `credentialRef` 绝不写明文秘密。
