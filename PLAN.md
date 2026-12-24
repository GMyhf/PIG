# PIG 总体计划执行与深化实施计划（PLAN.md）

**版本：** v1.0
**日期：** 2026-12-23
**制定者：** Swarm Architect（任务 `plan`，run `run-mxzt1bgu-tr95`）
**基线输入：** PIG 完整总体计划书 v1.2（见 `docs/PIG-总体架构-v1.2.md`）+ 工作区现有 v1.3 全套设计成果 + ADR-0001~0044 + 《PIG 技术选型与代码实现方案》
**本轮实际 Swarm DAG：** `plan`（Architect，本任务）→ `execute`（唯一 builder 任务）。`execute` 无并行兄弟任务，因此本文第 2 节的 WP0→WP4 是 `execute` **内部严格串行执行**的工作包顺序；WP5（Phase 0~8 代码实现路线）属于后续用户授权后的工程阶段交接，不在本轮 `execute` 自动开工范围内。

---

## 0. 下一任务（`execute`）交接摘要（先读这一节）

### 0.1 一句话现状

PIG v1.2 第 21.4 节要求的 **10 份交付物已经全部存在于 `docs/` 目录**，并且后续对话已追加确认了 ADR-0040（模型边界）、ADR-0041（算力位置不写死）以及 ADR-0042~0044（垂类模型与代码工程基线），另有工程基线文档 `docs/PIG-技术选型与代码实现方案.md`。**当前缺的不是从零再写 10 份文档，而是：六要素显式补全、ADR-0040 旧表述残留清理、跨文档一致性终检与可追溯验收报告。**

### 0.2 `execute` 要做什么（范围内）

按 **WP0 → WP1 → WP2 → WP3 → WP4** 严格顺序串行执行（因为 WP1 与 WP2 修改同一批 Markdown 文件，绝不能并行改同一文件）：

1. **WP0 基线确认与环境保护**：确认 10 份交付物与辅助文档在位；确认 `docs/PIG-总体架构-v1.2.md` 作为基线存档**全程只读不改**；确认 ADR-0001~0044 历史条目**不改写、不删除**；创建验收报告骨架 `docs/PIG-交付验收报告.md`。
2. **WP1 §21.4“六要素”显式补全**：让 10 份交付物每一份都明确包含①已确认决策、②推荐设计、③待议事项、④不能确认的技术限制、⑤实现依赖、⑥验收方法，且**不改变原有章节编号**（采用不改编号的标题修饰、引导说明块或文末追加附录/新末节方式，防止 v1.3/ADR 中“第 X 节”交叉引用失效）。详见 §2.3。
3. **WP2 ADR-0040 / 0041 / 0042 / 0044 跨文档一致性对齐**：清理仍暗示“PIG 内置/预下载本地通用 LLM、本地 VLM、本地文本模型兜底、把 llama.cpp/Ollama 当 PIG 依赖、已关闭的 ADR-PEND-01 仍挂起、ADR 计数停留在 0039”的旧表述。所有修改都是**落实用户已确认的 ADR-0040/0041/0012**，不是推翻决策，因此用修订说明记录即可，不需要伪造新决策。逐处位置与改法见 §2.4。
4. **WP3 八项设计任务硬交付物与 15 场景追溯复核**：对照 v1.2 §21.3 任务一~八及 §20 未决问题 A~I，逐项核查专项交付硬要求（Connector Contract+完整示例、协议分层图+映射表+端到端示例、权限模型+风险分类+决策流程、能源模型+联合调度流程+三种离线测试方案、数据模型+读写同步流程、Core 职责表+依赖图、平台能力矩阵、场景矩阵+执行链+验收标准）。已满足的不重写；只有查到**真实缺漏**时才定点最小修补对应文件。核查清单见 §2.5。
5. **WP4 集成终检与验收报告落盘**：运行本文 §3 给出的 `grep`/`read` 验收（不依赖当前故障中的 `pwsh`），完成 `docs/PIG-交付验收报告.md`（含逐份六要素表、grep 前后证据、15×12 场景计数、未改动基线声明、遗留待议与 `U-01~U-06` 清单、进入代码实现的用户授权门禁说明）。最后向 lead 汇报完成。
6. **WP5（仅交接说明，不执行代码实现）**：在验收报告末尾附上本文 §4 的 Phase 0→8 工程集成顺序与入口门禁，明确写出：**大规模代码实现须用户明确下达指令后才开始**（依据 v1.2 §21.2 第 11 条与 v1.3 第 21 部分第 2 条）。

### 0.3 `execute` 严禁做什么（红线）

- **禁止**修改 `docs/PIG-总体架构-v1.2.md`（历史基线存档）。
- **禁止**改写或删除 `docs/PIG-架构决策记录-ADR.md` 中 `ADR-0001`~`ADR-0044` 的正文与 `ADR-PEND-01` 历史记录（维护规则：修订只追加；对 ADR-PEND-01 已关闭的事实只在引用它的**其他文档**或 ADR 文件**文末非编号附录**中说明）。
- **禁止**擅自替用户决定待议事项（包括但不限于：OCR 具体模型包选型、`U-01~U-06` 现实参数、Life 主动提醒默认开启范围、微信原文保留小时数、SeACo-Paraformer 是否升级等）。用户希望逐项讨论，不能为“收尾好看”把待议写成已确认。
- **禁止**推翻或弱化任何已确认决策（尤其 ADR-0040：PIG 不内置/不预下载/不打包/不托管本地通用 LLM 或本地 VLM；本地只跑垂类小模型 ASR 与 Embedding，OCR 仅接口契约待定；无可用模型服务端点时 LLM 步骤如实报告并挂起/延期）。若你认为某条已确认决策本身有问题，**只在报告中列为“建议用户复核”**，不要直接改。
- **禁止**大规模编写生产代码、初始化 Monorepo、下载模型权重或安装 npm 依赖（本轮目标是 v1.2 设计任务书闭环，未获代码实现授权）。
- **禁止**把 `设计闭环（待真实接口验证）` / `受限可达` 的场景改标为“已实现”（ADR-0037 硬纪律）。

### 0.4 文件所有权白名单（`execute` 只允许写这些文件）

| 允许操作 | 文件路径 | 修改方式约束 |
|---|---|---|
| 新建/覆盖（`execute` 独占） | `docs/PIG-交付验收报告.md` | WP0 建骨架，WP4 填最终结果 |
| 定点编辑 | `docs/PIG-Context与Memory架构专项设计.md` | 不重编号；补推荐设计说明块、文末加 `## 12. 待议事项`、改第 350 行失效引用与第 362 行向量索引基线对齐说明、更新版本修订注记 |
| 定点编辑 | `docs/PIG-总体架构-v1.3.md` | 保留全部 22 部分编号；改 ADR 计数（第 6、7、781 行）、第 598 行场景 12、在阅读说明加六要素索引表、必要时给 Phase 0 POC② 加一句 ADR-0043 沙箱分期交叉说明、更新修订日期/小版本注记 |
| 定点编辑 | `docs/PIG-应用场景能力覆盖矩阵.md` | 保留 15 场景与 12 项编号；改 §0/§2.4 列出的 ADR-0040 残留（第 109、110、128、131、166、207、208、210、212、213、275 行附近，以内容匹配为准）及 §2 推荐设计显式标注 |
| 定点编辑 | `docs/PIG-离线计算与能源保障设计.md` | 仅将 `## 6. 三种离线状态测试方案（任务书强制交付要求）` 标题改为 `## 6. 验收方法：三种离线状态测试方案（任务书强制交付要求）`（保留 `## 6` 编号）及版本修订注记；WP3 若发现真实缺漏再最小补 |
| 定点编辑 | `docs/PIG-Calc与Energy联合调度设计.md` | 第 85 行 `llm_local` 歧义示例澄清（见 §2.4）及版本修订注记；WP3 若发现真实缺漏再最小补 |
| 文末追加 | `docs/PIG-架构决策记录-ADR.md` | **只在文件末尾追加**非编号附录 `## 附录：任务书 §21.4 六要素索引与验收方法（文档级说明）`；绝不动前面 44 条 ADR 与 ADR-PEND-01 正文 |
| 按需最小补 | `docs/PIG-Evolution与Connector设计.md`、`docs/PIG-协议体系与统一Contract设计.md`、`docs/PIG-智能权限与风险门控设计.md`、`docs/PIG-DataCore深度设计.md`、`docs/PIG-技术选型与代码实现方案.md` | 这 5 份当前六要素主体已齐或属辅助文档；默认只读核查，仅 WP3 查出真实缺漏时才最小补，不重排章节号 |
| **只读禁改** | `docs/PIG-总体架构-v1.2.md`、`docs/research/能源平台能力核查.md`、根目录 `PLAN.md`（本计划由 Architect 维护） | 不得编辑 |

### 0.5 当前环境关键约束（已实测，务必遵守）

- **`pwsh` 当前在命令执行前就会失败**：报错为 `sandbox-local: windows-acl workspace grant failed: Win32Error: SetNamedSecurityInfoW failed (Win32 5): grantWrite(D:\Work\PIG)`。
  - 按 `diagnose-windows-sandbox-acl` 技能规则，修复脚本必须在非受限模式运行；而本会话**审批已禁用、禁止申请沙箱提权**（`do not set sandbox_permissions`）。因此 Architect 未做 ACL 修复，该路径记录为**未诊断修复（undiagnosed/unrepaired）**。
  - **`execute` 不要反复重试 `pwsh` 或换花样绕过沙箱**，也不要尝试手工改 ACL。文件编辑和核查**全部使用工具 `read`、`grep`、`glob`、`edit`、`apply_patch`、`write`**——Architect 已实测这些工具在 `D:\Work\PIG` 上完全正常。
  - 若用户/lead 后续修复了系统权限或切换会话权限使 `pwsh` 能跑通 `Get-Location`，则可选用本文 §3.3 的 Node 复核脚本加速；跑不通也不影响用 `grep`/`read` 完成全部验收。

---

## 1. 目标理解与现状核查（Architect 已验证事实）

### 1.1 基线与优先级裁决顺序

当不同文档表述不一致时，严格按以下优先级取舍（高优先级覆盖低优先级，低优先级文档做对齐而不反向污染高优先级决策）：

1. **用户明确拍板的已确认决策**：v1.2 第十九部分标 `已确定 / 设计目标 / 已明确要求` 的项；ADR-0001~0011 中用户选定项；**ADR-0040**（模型边界：`owned_nodes_only`、无本地通用 LLM 底座）；**ADR-0041**（设备计算能力不写死，由 Calc 决定）。
2. **已确认的结构性关闭决议**：ADR-0006（Context Manager 横向本地部署）、ADR-0012（不设 Account Core，用 Credential Vault + `AccountBinding`）、ADR-0039（正式关闭 ADR-PEND-01 两个子项）、ADR-0042（垂类模型锁定 bge-m3 / Paraformer、OCR 待定契约、原生推理 Unit 跑独立子进程 Unit Host）。
3. **推荐基线（自动代定，可推翻）**：ADR-0012~0038 中标记 `推荐（自动代定，可推翻）` 的项、ADR-0042~0044 标推荐的工程参数、《技术选型与代码实现方案》的锁定版本。保留其“可推翻”标识，不得升级伪装成用户已拍板。
4. **待议事项与外部待填参数**：v1.3 §20.1 `U-01~U-06`、各专项 `待议事项` 节、ADR 中 `待研究` 项（如 ENERGY-012 长期能源成本报表）。**一律保留待议状态**。
5. **基线存档与纯机制研究表述**：`docs/PIG-总体架构-v1.2.md` 保留原貌（允许出现当时的 `Memory & Skill Core`、`Account`、本地模型假设等旧词，因为它是历史基线）；ADR 正文里的“背景”段落引用旧名称（如 ADR-0001 背景写 `Memory & Skill Core`）属于历史事实，不改。

### 1.2 10 份必交交付物现状核对表（Architect 已逐一读取/检索）

| # | 要求交付物（§21.4） | 实际文件（均在 `docs/`） | 当前状态 | 已定位的具体缺口（供 WP1/WP2 使用） |
|---|---|---|---|---|
| 1 | PIG Context 与 Memory 架构专项设计 | `PIG-Context与Memory架构专项设计.md` | 存在（412 行） | ① 全文无 `推荐设计` 与 `待议` 字样（缺显式推荐设计范围标注与待议事项节）；② 第 350 行仍写“与 ADR-PEND-01 Account Core 缺口一并处理”（实际已被 ADR-0012/0039 关闭）；③ 第 362 行把 `sqlite-vec` 向量扩展写成常规实现路径，与后出的 ADR-0044/技术选型 §5.4（首版 SQL 粗筛+Float32Array 余弦、不装向量扩展）不一致 |
| 2 | PIG Calc 与 Energy 联合调度设计 | `PIG-Calc与Energy联合调度设计.md` | 存在（212 行），六要素节标题齐全（§1~§6） | 第 85 行 `taskType` 示例含 `` `llm_local` ``，易误读为 PIG 本地托管 LLM，需按 ADR-0040 澄清 |
| 3 | PIG 离线计算与能源保障设计 | `PIG-离线计算与能源保障设计.md` | 存在（192 行），§6 即测试验收方案 | §6 标题为 `## 6. 三种离线状态测试方案（任务书强制交付要求）`，正文含验收标准；建议标题加 `验收方法：` 前缀使六要素字面可检（已验证 §2.2 第 1 项预检已正确按 ADR-0040 区分模型服务端点与垂类小模型，**不要回退这段**） |
| 4 | PIG Evolution Core 与 Connector 设计 | `PIG-Evolution与Connector设计.md` | 存在（>428 行），六要素节标题齐全（§1、§2、§5、§6、§7、§8） | 含 Connector Contract 与 PKUKnow 完整示例（§3）；WP3 做完整性抽查即可，默认不改 |
| 5 | PIG 协议体系与统一 Contract 设计 | `PIG-协议体系与统一Contract设计.md` | 存在（>365 行），六要素节标题齐全（§1、§2、§5、§6、§7、§8） | 含分层图、映射表、端到端示例（§2.1/2.2/§3）；WP3 抽查即可，默认不改 |
| 6 | PIG 智能权限与风险门控设计 | `PIG-智能权限与风险门控设计.md` | 存在（>253 行），六要素节标题齐全（§1、§2、§4、§5、§6、§7） | `local_models_only` 已全局替换为 `owned_nodes_only`（grep 确认本文档 0 处旧词）；WP3 抽查即可，默认不改 |
| 7 | PIG Data Core 深度设计 | `PIG-DataCore深度设计.md` | 存在（>238 行），六要素节标题齐全（§1、§2、§4、§5、§6、§7） | §3 为 20.F 十问闭合对照；WP3 抽查即可，默认不改 |
| 8 | PIG 应用场景能力覆盖矩阵 | `PIG-应用场景能力覆盖矩阵.md` | 存在（326 行），15 场景齐全且每个均有 `1.`~`12.` 共 12 项（grep 实测 `^### 场景 \d+：` = 15，`^12\. \*\*可验证的验收标准\*\*` = 15） | ADR-0040 残留多处：第 109、110、128、131、166、207、208、210、212、213、275 行（详见 §2.4）；`推荐设计` 无显式标签（可在 §2 标题或说明块标出） |
| 9 | PIG 架构决策记录 ADR | `PIG-架构决策记录-ADR.md` | 存在（519 行），实测 `^## ADR-\d{4}` = **44 条**（ADR-0001~0044） | 按 ADR 格式记录状态/背景/决策/后果，但没有按“六要素”字面集中呈现 `待议事项/实现依赖/验收方法` 的索引与文档级验收方法；只能在**文末追加非编号附录**解决，不动历史条目 |
| 10 | PIG 总体架构 v1.3 修订稿 | `PIG-总体架构-v1.3.md` | 存在（788 行，22 部分完整） | ① 第 6、7、781 行写“38 项 ADR / ADR-0001~0039”，与实际 44 条不符；② 第 598 行场景 12 写 `本地 VLM`、`OCR+本地文本模型`，违反 ADR-0040；③ 六要素分散在标准 22 部分结构中，缺一张显式的六要素位置索引表 |

辅助文档（非 §21.4 十项之一，但已存在并作为工程基线）：`docs/PIG-技术选型与代码实现方案.md`（621 行，有 §1 已确认决策、§6 待议、§7 限制、§8 依赖、§9 验收，推荐设计内容在 §2~§5）。

---

## 2. 阶段划分、任务边界、依赖 DAG 与验收标准

### 2.1 逻辑工作包 DAG 与并行拆分原则

本轮 Swarm 实际只有两个任务：`plan`（已完成本文件）和 `execute`（builder）。因此 `execute` 内部按以下**严格串行链**推进：

```
WP0 (基线/环境/报告骨架)
  └─→ WP1 (10 份交付物六要素显式补全 + 结构检查)
        └─→ WP2 (ADR-0040/0041/0042/0044 一致性对齐)
              └─→ WP3 (八项任务硬交付物 & 20.A~I & 15 场景追溯复核与最小补缺)
                    └─→ WP4 (全量 grep/read 终检 + 填写 docs/PIG-交付验收报告.md + 汇报 lead)
                          └─→ [交接门] 等待用户明确授权 + U 参数/推荐基线确认后，才进入 WP5 (Phase 0→8 代码实现)
```

**若 lead 未来把执行拆成多个并行 agent（当前不需要）**，必须遵守文件互斥切分，禁止两个 agent 同时写同一文件：

- 轨道 A（独占写 `PIG-Context与Memory架构专项设计.md` + `PIG-Calc与Energy联合调度设计.md` + `PIG-离线计算与能源保障设计.md`）：Context/Energy/Offline 三文档的 WP1+WP2+WP3。
- 轨道 B（独占写 `PIG-总体架构-v1.3.md` + `PIG-应用场景能力覆盖矩阵.md`）：总纲与场景矩阵的 WP1+WP2+WP3（先读轨道 A 已完成内容再做交叉核对，或约定只引用不改对方文件）。
- 轨道 C（独占写 `PIG-架构决策记录-ADR.md` 文末附录 + 只读核查其余 4 份专项）：六要素索引附录与 Evolution/协议/权限/Data 四份专项核查。
- 集成者（最后单独运行，独占写 `docs/PIG-交付验收报告.md`）：收齐 A/B/C 后统一做 WP4 交叉终检。
- **在当前只有 `execute` 一个 builder 的情况下，不拆并行，直接由 `execute` 一人按 WP0→WP4 顺序完成，最稳且无合并冲突。**

---

### 2.2 WP0：基线确认、环境保护与报告骨架（无前置依赖）

**范围：**
1. 用 `glob`（pattern `docs/**/*.md`）确认 §1.2 列出的 12 份文档 + `docs/research/能源平台能力核查.md` 全部存在。
2. 用 `read` 抽查 `docs/PIG-总体架构-v1.2.md` 开头与结尾，记录它是 v1.2 基线存档（2026-12-23），后续不写入它。
3. 用 `read` 试读 §0.5 提到的工具链：确认 `read`/`grep` 正常；**不再测试 `pwsh`**（已知预执行 ACL 失败，避免无意义重试）。
4. 用 `write` 创建 `docs/PIG-交付验收报告.md` 初始骨架，章节包含：`1. 范围与基线声明`、`2. 十份交付物六要素核对表`、`3. ADR-0040/0041 一致性 grep 证据`、`4. 八项设计任务与 15 场景追溯核对`、`5. 未改动历史文件确认`、`6. 遗留待议事项与 U-01~U-06 外部参数清单`、`7. 进入代码实现阶段的门禁与 Phase 0 交接`。

**验收标准：** `docs/PIG-交付验收报告.md` 存在且含上述 7 个标题；未改动 `v1.2` 存档或任何设计文件。

---

### 2.3 WP1：十份交付物“六要素”显式补全（前置：WP0）

**总原则：** §21.4 原文要求“每份交付物都必须明确：已确认决策、推荐设计、待议事项、不能确认的技术限制、实现依赖、验收方法”。补全时必须让**人工读者和机械检索都能一眼找到**，同时**绝不改变已有章节编号**（因为 v1.3 §20.3、§20.1 与各 ADR 引用了“交付物 1 第 6 节”“交付物 3 第 6 节”“交付物 8 第 5 节/第 9 节”等固定编号）。

具体逐文件操作：

1. **`docs/PIG-Context与Memory架构专项设计.md`**（改动最多的一份，但全是增补与措辞对齐，不删已有设计）：
   - 顶部版本块：将 `**版本：** v1.0（任务一交付物）` 改为 `**版本：** v1.0.1（任务一交付物，2026-12-23 一致性对齐修订：补六要素显式标注、同步 ADR-0012/0039/0044）`，保留原日期与基线行。
   - 在 `## 2. 开源机制借鉴边界（研究核查结论摘要）` **紧上方**插入一段说明（不新增 `##` 编号标题）：
     `> **推荐设计范围说明（对应任务书 §21.4）：** 本文第 2~8 节（开源机制借鉴边界、组件边界与职责、核心数据模型、关键流程设计、20.A 闭合对照、接口契约草案、权限与安全约束映射）共同构成交付物 1 的“推荐设计”主体；其中已被用户确认并写入 ADR-0001~0006 的决策以第 1 节“已确认决策”为准，其余机制参数（如默认半衰期、折扣权重、预算槽位配比）属于推荐默认值，可按待议与实测调优。`
   - 第 350 行原文：
     `- **凭据与秘密**：记忆条目只存 Object/凭据引用 ID，不存秘密明文；Provider/API Key 等凭据管理归属后续凭据安全模块（与 ADR-PEND-01 Account Core 缺口一并处理）。`
     改为：
     `- **凭据与秘密**：记忆条目只存 Object/凭据引用 ID（credentialRef），不存秘密明文；Provider/API Key 与外部应用凭据统一归横向安全服务 Credential Vault 保管并按需代理注入，外部应用账号元数据走 Connector AccountBinding（ADR-PEND-01 的 Account Core 缺口已由 ADR-0012 关闭、ADR-0039 登记，不设独立 Account Core）。`
   - 第 362 行（§9 第 4 条）中“Windows/Linux 桌面与 Termux Android 上可用 SQLite FTS5（BM25）与向量扩展（如 sqlite-vec，或独立索引文件）实现”调整为与 ADR-0044/《技术选型与代码实现方案》§5.4 一致：首版默认采用 **FTS5（CJK bigram 预分词）+ SQL 元数据粗筛后应用层 `Float32Array` 余弦**（零向量原生扩展，跨平台一致），`sqlite-vec` 等扩展仅作为单库分块规模超过 20~50 万后的后续可选优化（见技术选型方案 §6.3）。保留该条后半关于 HarmonyOS FTS5 未核实、大规模 ANN 需实测的诚实限制。
   - **在文件末尾（第 11 节之后）追加新末节 `## 12. 待议事项`**（编号 12 不冲突任何现有引用），内容必须真实来自本文与后续基线已标注的待验证/待调优项，不得编造用户已确认结论，建议 6~8 条：
     1. 半衰期 21 天、provisional 折扣 0.75、休眠阈值 0.2、自动晋升“≥3 独立 Episode 且跨 ≥2 自然日”等默认数值需在真实使用数据上调参（当前为推荐起点，用户可改）。
     2. 后台三元组抽取/实体消歧选用哪一档 Provider Core 模型服务（成本 vs 抽取召回率权衡）需基准测试后由用户选定策略；抽取失败已确定降级存纯 `body`（后者不改）。
     3. 跨设备 `ContextAnchor` 在网页无固定 URL/多标签同一文档、线下会议无日程元数据等场景的消歧规则细节待实测调优。
     4. 多设备情境 `Live Situation View` 各来源 TTL 默认值与隐私敏感度映射表需按平台采集实测细化。
     5. HarmonyOS 原生关系型数据库 FTS5 与向量能力支持程度待 Phase 6 真机核实（继承 §9.4）。
     6. 会议录音、微信摘要、电子书内容是否允许发往指定云端模型（`U-06`），默认严格 `owned_nodes_only`，须用户决定后方可放开。
     7. 记忆管理界面（Display）中“假设视图”与批量回滚的交互细节与默认折叠策略待原型试用确认。
   - 核查 `## 1`（已确认决策）、推荐设计说明块（第 2~8 节）、`## 12`（待议事项）、`## 9`（不能确认的技术限制）、`## 10`（实现依赖）、`## 11`（验收方法）六要素全部显式可检。

2. **`docs/PIG-离线计算与能源保障设计.md`**：
   - 将 `## 6. 三种离线状态测试方案（任务书强制交付要求）` 改为 `## 6. 验收方法：三种离线状态测试方案（任务书强制交付要求）`（保留 `6` 编号，外部引用 `§6`/`第 6 节` 不受影响）。
   - 版本行加 `v1.0.1` 修订注记（同步 ADR-0040 预检第 1 项已落实说明、§6 标题显式标验收方法）。其余不动。

3. **`docs/PIG-应用场景能力覆盖矩阵.md`**（WP1 先做标签，WP2 再改 ADR-0040 残留）：
   - 将 `## 2. 总体覆盖矩阵（速览）` 改为 `## 2. 推荐设计：总体覆盖矩阵与 15 场景执行链（速览及详表）`（保留 `## 2` 编号；`## 3` 不变）。
   - 在 §1 末尾加一行六要素索引引用块：说明本文六要素分别位于 §1（已确认决策与约束）、§2~§3（推荐设计：矩阵与 15×12 执行链）、§6（待议事项）、§7（不能确认的技术限制）、§8（实现依赖）、§9（验收方法）。

4. **`docs/PIG-总体架构-v1.3.md`**：
   - 保持 `第一部分`~`第二十二部分` 及所有 `x.y` 小节编号完全不变。
   - 在开头 `# 阅读与决策状态说明` 小节末尾追加一张小表 `**任务书 §21.4 六要素在本文中的位置索引：**`，映射：已确认决策 → 阅读说明 + 第 19 部分（含 19.4）及各章“已确认”标注；推荐设计 → 第 2~15、17 部分中标注“推荐基线”的方案与 ADR-0012~0038 引用；待议事项 → 第 20.1 节（`U-01~U-06` 与 POC 待验证项）及各专项第 3/4/5/6 节待议清单；不能确认的技术限制 → 第 20.2 节（跨专项诚实技术限制汇总）与 1.3 非目标；实现依赖 → 第 14 部分平台 Runtime、第 18 部分实施路线及各阶段前置依赖；验收方法 → 第 16.1 场景验收硬纪律、第 18 部分各 Phase 目标、交付物 8 第 9 节矩阵级验收流程与本文第 20.3 追溯表。
   - 版本行可标注 `v1.3.1`（或在基线行下加一行 `修订注记：2026-12-23 v1.3.1 编辑性一致性修订（同步 ADR-0040~0044，不改变架构决策与章节结构）`）。若标 `v1.3.1`，标题 `# PIG — Personal Intelligence Grid 总体架构（v1.3 修订稿）` 可保留不动，避免外部按文件名/标题检索失败。

5. **`docs/PIG-架构决策记录-ADR.md`**：
   - **只在文件最后一行之后追加**以下非编号附录（不改 `ADR-PEND-01` 或任何 `ADR-00xx` 条目）：
     `## 附录：任务书 §21.4 六要素索引与验收方法（文档级说明，非新 ADR）`
     附录正文明确写出：
     - **已确认决策**：状态字段标 `已确认` / `已确定` / `已确认方向` 的条目（如 ADR-0001~0006、0007~0011 用户确认方向、0040、0041 等），只由用户明确修改。
     - **推荐设计**：状态字段标 `推荐（自动代定，可推翻）` / `推荐基线（自动代定，可推翻）` 的条目（如 ADR-0012~0038、0042~0044）的“决策”部分，用户可通过新 ADR 推翻。
     - **待议事项**：文档内历史 `ADR-PEND-01` 的两个子项已分别由 ADR-0012 与 v1.3 §18/第 18 部分关闭（见 ADR-0039）；当前仍开放的用户待决/待实测事项统一登记于 v1.3 第 20.1 节（`U-01~U-06` 与实现前 POC）及各专项交付物的“待议事项”节，ADR 文件本身不替用户拍板这些开放项；后续新产生的架构级待议以状态 `待议` 的新 ADR 或新 `ADR-PEND` 条目追加。
     - **不能确认的技术限制**：各 ADR “背景/后果”中记录的单项代价与边界，跨条目汇总见 v1.3 §20.2（外部封闭平台、副作用精确一次、能源测量、移动保活、图抽取质量、沙箱绕过与语义污点近似、离线撤销延迟、跨机 GC 保守滞后等）。
     - **实现依赖**：遵循 ADR-0043/0044 技术栈与 Monorepo 边界，具体依赖关系见 v1.3 §4（Core 职责与依赖图）、§14（Runtime Contract）与 §18（Phase 0→8 依赖顺序），以及《PIG 技术选型与代码实现方案》§3、§4。
     - **验收方法**：① 维护规则验收——新增/修订决策只能追加新编号 ADR 并标 `supersedes` 关系，历史 ADR 不改写；② 一致性验收——v1.3 与各专项文档引用 ADR 编号存在（当前有效范围 ADR-0001~0044）且不与高优先级已确认项冲突；③ 实现期验收——每条 ADR 的“决策”与“后果”转化为对应 Phase 的确定性测试与 POC（POC-1~5 见技术选型方案 §9，专项验收分别见 7 份专项的验收章、v1.3 §16.1 与交付物 8 §9），未实测通过前不得宣称落地。

6. **其余 5 份专项（交付物 2、4、5、6、7）**：
   - 交付物 2 已有 `## 1. 已确认决策`、`## 2. 推荐设计…`、`## 3. 待议事项`、`## 4. 不能确认的技术限制`、`## 5. 实现依赖`、`## 6. 验收方法`——六要素字面齐全，WP1 不改结构（仅 WP2 改第 85 行示例词并加修订注记）。
   - 交付物 4、5、6、7 均已有六要素对应标题（见 §1.2 表）——WP1 不改，留待 WP3 内容核查。

**WP1 验收标准：**
- 用 `grep` 对上述每份文件检索 `已确认决策|推荐设计|待议|不能确认的技术限制|实现依赖|验收`（ADR 文件在附录中全部命中），10 份文件每一份 6 类关键词均至少命中 1 处标题或显式索引说明。
- 交叉引用完整性抽查：v1.3 第 20.3 表中引用的“交付物 1 第 6 节”“交付物 3 第 6 节”“交付物 4 第 4 节/第 3 节”“交付物 5 2.1/2.2/第 3 节/第 4 节”“交付物 6 第 3 节/第 7 节”“交付物 7 第 3 节/第 2 节”“交付物 8 第 5 节/第 9 节”对应的标题编号仍然存在（用 `grep` 核对 `^## ` 标题列表）。

---

### 2.4 WP2：ADR-0040 / 0041 / 0042 / 0044 跨文档一致性对齐（前置：WP1）

> 背景：ADR-0040 是用户在 2026-12-23 **最后阶段直接拍板**的模型边界（“从来没说离线模型”“只跑垂化领域小模型”），比早期专项文档与 v1.3 部分表格更新。虽然《离线计算与能源保障设计》§2.2、Context 文档 §10/§11、场景矩阵部分行已同步，但以下位置仍残留旧假设。全部是**向已确认决策对齐的编辑性修订**，不需要新 ADR，也不改变任何章节编号。

逐处修改清单（行号为 Architect 核查时的参考行号，**实际用 `read` 按上下文匹配 `old_string` 后 `edit`**）：

1. **`docs/PIG-总体架构-v1.3.md`**：
   - 第 6 行 `整合任务一~七专项设计、38 项 ADR 与 15 个原始场景验证后的完整总体架构版本` → `整合任务一~七专项设计、44 项 ADR（ADR-0001~0044，含用户确认的模型边界 ADR-0040/0041）与 15 个原始场景验证后的完整总体架构版本`。
   - 第 7 行 `（ADR-0001~0039）` → `（ADR-0001~0044）`。
   - 第 781 行 `已完成（ADR-0001~0039，区分用户确认与自动代定）` → `已完成（ADR-0001~0044，区分用户确认与自动代定，含模型与算力边界 ADR-0040/0041）`。
   - 第 598 行（场景 12 行）原文：
     `| 12 | 摄像头辅助学习 | Camera（可选）、Analysis、Agent | CameraCapture Unit + 本地 VLM 或 OCR 降级 | 设计闭环；离线本地 VLM 或 OCR+本地文本模型 |`
     改为（核心：视觉模型一律经 Provider Core 调自有/局域网可达模型服务端点或经 DataFlow 授权的云端端点；不预置本地 VLM；OCR 仅接口契约待定、首版不装模型；无可用视觉端点时只保留本地非 LLM 处理并如实提示）：
     `| 12 | 摄像头辅助学习 | Camera（可选）、Analysis、Agent | CameraCapture Unit + Provider Core 视觉模型服务（自有 Node/局域网端点或经授权的云端视觉模型） | 设计闭环；断外网但局域网自有视觉端点可达时可用；完全单机离线无视觉端点时仅保留取景/用户手动保存等非 LLM 本地步骤并如实提示模型服务不可用（ADR-0040） |`
   - （可选但推荐，消除路线图与 ADR-0043 的小张力）在 §18 Phase 0 `必须通过的 5 项技术 POC` 中第②项 `WASM 插件沙箱（Host Function 白名单、Worker 超时强杀与 HTTP 网关 SSRF 拦截）` 后补一句括号说明：`（此处为 Phase 0 技术可行性 spike；按 ADR-0043 分期，Phase 1~4 生产隔离先用 Tier-P 子进程 + Policy 网关，Tier-W WASM 沙箱在 Phase 5 开放不可信社区/AI 生成插件前正式落地为默认强制隔离）`。

2. **`docs/PIG-应用场景能力覆盖矩阵.md`**（逐项核对上下文后替换）：
   - **第 109 行（场景 5 第 4 项）**：`Provider Core（选本地或云端推理模型）` → `Provider Core（选择自有/局域网可达模型服务端点或经授权的云端模型服务；PIG 不内置本地通用 LLM）`。
   - **第 110 行（场景 5 第 5 项）**原文：
     `5. **Connector**：无需外部应用 Connector（除非题目需查外部论文）；依赖本地 Python/Node 代码执行 Unit、本地推理引擎 Unit（llama.cpp/Ollama 等）。`
     改为：
     `5. **Connector**：无需外部应用 Connector（除非题目需查外部论文）；依赖本地 Python/Node 代码执行沙箱 Unit；LLM 推理由 Provider Core 调用外部模型服务或用户自行部署并已配置的 OpenAI 兼容端点（如用户自己在服务器运行的 Ollama/vLLM，仅作为普通 baseUrl Provider 配置；PIG 本身不安装、不打包、不托管 llama.cpp/Ollama 等本地 LLM 推理进程）。`
   - **第 128 行（场景 6 第 9 项离线降级）**原文：
     `9. **离线降级**：**本地 ASR 路线全流程离线可用**（这正是设计本地 ASR 的主要价值之一）；若用户配置云端 ASR 则离线自动切本地 ASR（若本地 ASR 模型文件已就绪）或先安全存好录音待联网后转写并明确告知延后原因。`
     改为（区分“转写”与“LLM 语义摘要”，落实 ADR-0040 第 3 条）：
     `9. **离线降级**：**“本地录音 + 本地 ASR 转写”链路全流程离线可用**（这正是本地垂类 ASR 的主要价值之一）；若用户配置云端 ASR 则离线自动切已就绪的本地 ASR 模型文件，否则先安全存好录音待联网后转写并明确告知延后原因。**会议要点/待办的 LLM 语义摘要**在断外网时可走局域网内可达的模型服务 Provider 端点；在单机彻底离线且无任何可用模型服务端点时，LLM 摘要步骤如实报告“当前无可用模型服务”并挂起/延期，离线期间先提供带时间戳的完整转写文本与确定性规则/关键词候选句提取（明确标注为未语义精修草稿），模型服务恢复后自动或经确认补生成正式摘要。`
   - **第 131 行（场景 6 第 12 项验收标准）**：将 `→ 离线环境下转写文本关键词召回正确、生成的会议笔记包含正确要点与待办，` 细化为：
     `→ 在“局域网自有模型服务端点可达的 Internet Offline”与“已配置可达模型服务”两种环境下，转写文本关键词召回正确、会议笔记包含正确要点与待办；另在“单机彻底离线且无模型服务端点”环境下验证转写照常完成、LLM 摘要步骤如实挂起并仅给规则草稿标注、全程零外网连接，`
     （保留该句后半 `原文音频与转写均可回听/定位时间戳；电池低电量下录音不中断，转写按策略延后完成。` 不变）。
   - **第 166 行（场景 9 第 4 项）**：`Agent Core / 本地摘要模型` → `Agent Core / 本地规则摘要模块（如需 LLM 摘要则经 Provider Core 调用符合 DataFlow 的模型服务端点）`。（该项后半及第 7、8、9、12 项已正确写本地规则摘要降级，保持不变。）
   - **第 207 行（场景 12 第 3 项）**：`本地/云端视觉理解（VLM）` → `经 Provider Core 的视觉理解（自有 Node/局域网视觉模型服务端点或授权云端视觉 API）`。
   - **第 208 行（场景 12 第 4 项）**：`Provider Core（选择支持视觉输入的本地或云端模型）` → `Provider Core（选择支持视觉输入的自有/局域网模型服务端点或经授权的云端模型）`。
   - **第 210 行（场景 12 第 6 项）**原文：
     `6. **平台与 Node 要求**：摄像头物理连接的 Node 执行采集（本地性）；视觉推理可在本机（若有本地 VLM）或把抽帧图片发给局域网 PC/云端视觉模型（发云端必须过 DataFlow 确认！）。`
     改为：
     `6. **平台与 Node 要求**：摄像头物理连接的 Node 执行采集（本地性）；视觉理解通过 Provider Core 调用已配置的自有 Node/局域网视觉模型服务端点或云端视觉 API（发外部云端必须过 DataFlow 确认，默认 owned_nodes_only 时只允许自有受信 Node 端点；用户自行在自有设备部署的视觉服务也只作为普通 Provider 端点接入，PIG 不内置、不预下载、不托管本地 VLM 权重）。`
   - **第 212 行（场景 12 第 8 项）**：`选视觉模型（用户预设本地 VLM 优先或确认后的云端视觉 API）` → `由 Provider Core 按 DataFlow 与能源/可达性约束选视觉模型服务端点（优先自有 Node/局域网已配置且可达的视觉模型服务，其次用户确认后的云端视觉 API）`。
   - **第 213 行（场景 12 第 9 项）**原文：
     `9. **离线降级**：外网断开时只用本地已安装视觉模型（需预下载且模型能力事先实测）→ 无本地视觉模型时提供离线替代：“可用 OCR 把题目文字识别出来后用本地文本模型解答”（OCR 模型通常比 VLM 小得多，离线 CPU 可跑——这是极实用的离线降级链！），若 OCR 也未装则明确告知离线无法看图。`
     改为（严格符合 ADR-0040 无本地通用文本/VLM 兜底 + OCR 待定契约 + 无模型服务不编造解答）：
     `9. **离线降级**：外网断开时，优先检查局域网/自有 Grid 内是否有已配置且可达的视觉模型服务 Provider 端点，有则路由至该端点（属自有 Node 内数据流）；完全单机离线（Standalone Offline）且无任何可用视觉模型服务端点时，LLM/VLM 看图讲解步骤如实报告“当前无可用视觉模型服务”并挂起或延期，**不启用 PIG 本地开源 VLM 或本地通用文本模型兜底**。若用户未来已自行启用经单独选型验收的 OCR 垂类 Unit（首版 OCR 仅定 OcrUnit 接口契约、不预装模型与包，见 ADR-0042），离线可额外提供本地 OCR 文字提取结果供用户直接阅读，但语义解答仍需可达的模型服务端点；OCR 未启用时则如实说明离线无法自动读题讲解，仅支持取景预览与用户手动记录。`
   - **第 216 行（场景 12 第 12 项验收标准，顺带对齐第 9 项改动）**：原文前半 `对准印有已知题目的测试页点击“看这道题”→ 能识别题目关键文字并给出解释；` 补充分条件 `在配置可达视觉模型服务端点时 → 能识别题目关键文字并给出解释；在单机彻底离线且无视觉模型服务端点时 → 如实提示无可用视觉模型服务、不伪造讲解，`；后半（释放摄像头句柄、`owned_nodes_only` 抓包验证）保持不动。
   - **第 275 行（§4 第 5 条）**原文：
     `5. **音频转写与摄像头模型选型与许可证待实测**：本地 ASR（whisper.cpp / sherpa-onnx）与本地 VLM/OCR 的具体模型包大小、速度、准确率及许可证需在实现阶段选定并测试（本设计不捆绑特定模型文件），接口通过 ASR Unit / Vision Model 能力抽象解耦。`
     （注：第 275 行原文含反引号 `` `ASR Unit` `` 和 `` `Vision Model` ``，编辑时以 `read` 出的精确字符串为准。）
     改为：
     `5. **垂类小模型已选型锁定、视觉与 OCR 边界明确（同步 ADR-0040/0042）**：本地垂类小模型首选已锁定为 ASR Paraformer（sherpa-onnx 中文 int8，Apache-2.0；流式/whisper.cpp 为备选）与 RAG Embedding bge-m3（Xenova ONNX，MIT），其真实包体积、端侧速度与准确率仍需实现期 POC-2/POC-3 实测验证；OCR 按用户决定标“待定”（首版只定 OcrUnit 接口、不装包不装模型，RapidOCR 仅为后续候选参考）；视觉大模型（VLM）不作为 PIG 内置本地模型，统一经 Provider Core 接自有 Node 或外部视觉模型服务端点。算力执行位置（本机还是局域网其他 Node）不写死，统一由 Calc Core 结合 Energy 约束与 Capability Registry 动态决定（ADR-0041）。`

3. **`docs/PIG-Calc与Energy联合调度设计.md`**：
   - 第 85 行 `` `taskType`（如 `llm_local` / `asr_transcribe` / `compile` / `web_scrape` / `python_sim`） `` 中的 `` `llm_local` `` 改为 `` `llm_provider` ``，并在该段末尾补一句说明：`其中 llm_provider 表示经 Provider Core 调用外部或自有/局域网模型服务端的 LLM 推理步骤（其模型服务端可达性纳入预检与选址约束，PIG 不管理本地 LLM 权重，见 ADR-0040）；asr_transcribe 等垂类小模型步骤才对应本地已装 Compute Unit 的模型文件就绪检查（位置是否跨机由 Calc 按 ADR-0041 决定）。`
   - 版本行加 `v1.0.1` 修订注记。

4. **`docs/PIG-技术选型与代码实现方案.md`**（可选轻标注，不动任何锁定版本与代码骨架）：
   - 在第 2 节标题 `## 2. 垂类开源模型选型（精确到仓库、文件、体积、许可证与跑法）` 下方加一句引用块：`> 本节及第 3~5 节为本方案的推荐设计基线（对应推荐基线 ADR-0042~0044，可推翻性见各 ADR 状态）。`（满足如果审查者顺手检查辅助文档六要素时也一目了然；不改标题编号。）

**WP2 验收标准（全部用 `grep` 工具验证）：**
- `pattern: local_models_only`，path `docs`：命中只允许出现在 `PIG-架构决策记录-ADR.md` 的 ADR-0040 第 4 条更名说明原文中（1 处）；其余所有文件（含 `PIG-技术选型与代码实现方案.md`）必须 0 命中。
- `pattern: llm_local|本地文本模型|本地推理引擎 Unit|本地 VLM|本地视觉模型（需预下载`, path `docs`（注意 `PIG-总体架构-v1.2.md` 若含旧表述属存档允许——经 Architect 实测上述具体词在 v1.2 中也不存在，所以改完后**全 docs 范围应 0 命中**；若 WP3 新增说明里引用旧词作反例，请在反例旁注明“（已废止表述）”，验收时逐条人工核对命中行仅为否定性说明）。
- `pattern: ADR-PEND-01`，path `docs`：剩余命中只允许在 `PIG-架构决策记录-ADR.md`（历史登记与关闭说明）、`PIG-总体架构-v1.3.md`（第 18、20、19 部分中的“关闭 ADR-PEND-01”说明）以及新写的说明性“已关闭”语句中；不得再有“待处理/一并处理该缺口”等把 Account 缺口当未关闭的现行表述（Context 文档第 350 行已改）。
- `pattern: 38 项 ADR|ADR-0001~0039`，path `docs`：**0 命中**（v1.3 三处已全部更新为 44 / ADR-0001~0044；注意 ADR 文件内若有 `0001~0039` 字样——经 grep 实测 ADR 文件内只有标题 `## ADR-0039` 和正文 `ADR-0039`，没有 `ADR-0001~0039` 范围写法）。

---

### 2.5 WP3：八项设计任务硬交付与追溯复核（前置：WP2；默认只读核查，真实缺漏才最小补）

对照 v1.2 §21.3 的八个任务顺序与 §21.4 专项硬交付要求逐项打勾，将结果写入 `docs/PIG-交付验收报告.md` 第 4 节。**不要因为有清单就把已合格文档重写一遍。** 只有确认某项“必须交付”的内容**确实缺失**时才定点补进对应专项的推荐设计节内（不重排 `##` 编号，用 `###` 子节或表格补充）。

| 对应 v1.2 任务 | 必须交付的硬性内容（核查锚点） | 主核查文件与预期位置（Architect 预检结论） | 还需重点防回归的点 |
|---|---|---|---|
| 任务一 Context/Memory | ① 5 个开源项目实际架构/数据模型/API/许可机制比较（OpenViking、Letta、LangGraph、Mem0、Graphiti），不直接拼成运行时依赖；② Context/Memory/Knowledge/Skill 边界与数据模型；③ ContextSnapshot 字段与预算；④ 20.A 15 问闭合 | `PIG-Context与Memory架构专项设计.md` §1~§7（§2 已含 5 项目与许可证 AGPLv3/Apache-2.0/MIT 边界，§4 数据模型、§5 流程、§6 15 问对照表） | 别引入“每次召回同步 LLM 改写”（§2 明确拒绝）；Context Manager 不升级为 Context Core；provisional 不 supersede confirmed |
| 任务二 Energy/Calc（含离线联合设计） | ① `PowerSnapshot` 统一模型（逐字段 `measured/estimated/unknown`、采集时间、`expiresAt`、缺失不伪造）；② `EnergyBudgetLedger` 防超卖（`E_allocatable = max(0, E_now - E_reserve - E_committed)`）；③ 能耗/工期区间估算+EWMA 自校准；④ 六层用户原则+硬门槛/打分/升级阶梯/A-B 三层（ADR-0008/0011）；⑤ 跨机迁移与温度/健康；⑥ 三种离线状态判据（含正交 `wanReachable` + `partitionView`）、9 项预检、本地队列与检查点、能源保障阶梯、租约/fencingToken/uncertain 对账防重、双层能源自治；⑦ **三种离线状态测试方案**（Internet Offline、Grid Partition、Standalone Offline 各自故障注入与量化验收） | `PIG-Calc与Energy联合调度设计.md` §2.1~2.7、§6；`PIG-离线计算与能源保障设计.md` §2.1~2.6、§6.1~6.5 | 三种离线状态名称与内涵不可混为一个“离线模式”；不能把插电设备一律当最优（考虑性能/散热/数据位置）；能源不足不无限拖延也不透支 `E_reserve`；预检第 1 项保持 ADR-0040 语义 |
| 任务三 Evolution/Connector | ① Connector Contract 覆盖 v1.2 §6.3 全部 11 要素（能力、输入输出、如何执行、如何读取、如何订阅事件、认证、权限、平台、依赖 Unit、错误处理、限流超时）及 `networkDependency` 等字段；② **一个完整接入示例（PKUKnow）**含抓取/解析/认证/权限/测试/自修复回滚；③ 插件全生命周期（发现→Manifest→依赖→静态分析→隔离测试→权限审查→评估→用户策略→安装→加载→监控→更新/回滚/卸载）与四级来源（Official/Community/AI Generated/Private）；④ 分级自主安装、签名/TOFU、权限变化重授权、不绕验证码与平台 ToS | `PIG-Evolution与Connector设计.md` §2、§3（含 3.5 失效自修复与回滚验收剧本）、§4~§8；`PIG-架构决策记录-ADR.md` ADR-0012~0016 | 不新增 Integration Core；Connector 主要由 Evolution 生成维护但运行在 Runtime/Connector Host；Skill 包分发归 Plugin Registry 而非 Memory Core |
| 任务四 协议与统一 Contract | ① **协议分层图**（L0 Node 内/L1 本机 IPC/L2 跨 Node HTTPS HTTP2+SSE/L3 外部协议边界）；② **映射表**（PIG 内部 Contract 与 MCP、A2A、AG-UI、CloudEvents、OpenTelemetry 的采用/适配边界，明确 MCP 不管所有 Agent 协调、A2A 不替代内部 RPC、AG-UI 不取代 PIG UI、CloudEvents 只管事件信封不管投递调度）；③ **端到端 JSON 流示例**；④ 身份/权限跨协议映射、版本协商、流式中断恢复、事件 Outbox/Inbox 去重重试持久化 | `PIG-协议体系与统一Contract设计.md` §2.1（分层图）、§2.2（映射表）、§3（端到端 JSON 流示例）、§4~§8；ADR-0017~0022 | 保留 PIG 内部 Contract 为唯一内部语义，外部协议走 Adapter（PROTO-006） |
| 任务五 智能权限 | ① **权限模型**（Capability/Resource/Operation/Node/Duration/DataFlow/ResourceLimit × Once/Task/Session/Persistent）；② **风险分类**（低/中/高三档 + 四态决策映射）与开放优先默认范围；③ **决策流程**（AI Risk Assessor 只建议 → Policy Engine Cedar 求值最终决定 → Runtime 凭 ExecutionPermit 执行 → 哈希链 Audit）；④ 防间接扩权（参数哈希票、令牌单调衰减、Confused Deputy 防护）、跨 Node 传递与短 TTL+离线 Task 票（ADR-0038）、Credential Vault 凭据边界、用户查看/撤销授权、沙箱与权限分离 | `PIG-智能权限与风险门控设计.md` §2（流水线与 Cedar 模型）、§3（十问对照）、§7（对抗验收）；ADR-0023~0028、0038 | AI 永远不能自行授予权限；Policy 求值失败 fail-closed；沙箱与权限分离；默认开放不等于免审计/免红线 |
| 任务六 Data Core | ① Object 模型（`objectId` 身份 vs `versionId` 内容哈希、blob/record_set、Pinned/Floating `ObjectRef`）；② Namespace Manifest/权威索引与 epoch 迁移；③ Placement/Replica/Cache/Pin/GC；④ 多 Node 复制与离线分类型合并（文本三方、JSON 字段级、二进制保留冲突版本、DB 专用同步），**冲突不静默覆盖**；⑤ ACL 继承只收紧不放宽、跨 Namespace 引用不放大权限（backlinks 过滤）；⑥ Manifest 与 Search Index 分离可重建；⑦ Memory 以 Pinned ObjectRef 溯源；⑧ 10 问对照与读写/同步流程 | `PIG-DataCore深度设计.md` §2（模型/清单/迁移/合并/索引流程）、§3（20.F 十问对照）、§4~§8；ADR-0029~0034 | Data Core 不吞并记忆陈述语义（归 Memory Core）；权威 SQLite/元数据与派生索引分离 |
| 任务七 应用场景覆盖 | ① 原 15 个场景**一个不少**，每个 **12 项**（触发、上下文、能力需求、Core/Unit 依赖、Connector、平台/Node 要求、权限、正常执行链、离线降级、能源预算、恢复机制、可验证验收标准）齐全；② 应用场景覆盖矩阵、跨场景缺口追溯（§4）、`U-01~U-06`（§5）、验收方法（§9）；③ 场景状态如实标 `设计闭环（待真实接口验证）` / `受限可达` / `待外部参数`，不冒充已实现 | `PIG-应用场景能力覆盖矩阵.md` §2~§9；`PIG-总体架构-v1.3.md` §16 | 15×12 结构已验证齐全，WP2 改文字时**严禁误删某一项的编号行**（改完重新跑 `^### 场景` 和 `^12\.` 计数检查必须仍各为 15） |
| 任务八 总体架构修订（v1.3） | ① 继承全部已确认决策并保留 v1.2 决策编号（ARCH/PLATFORM/DATA/EVO/CTX/PROTO/PERM/ENERGY 系列）；② 闭合 20.A~20.I 并有可追溯表；③ Core 边界定论：不设 Account Core、不拆 Router Core（初期）、不设 Context Core / Skill Core、Life 初期作 Routine 子模块；④ 实施路线协调（最小地基前置，ADR-PEND-01 关闭）；⑤ 每项交付物明确六要素 | `PIG-总体架构-v1.3.md` 第 4、16、18、19、20、21 部分 | v1.2 原编号不得丢；`已确认` 与 `推荐（自动代定，可推翻）` 严格区分；用户可单条推翻自动代定项的机制保留 |

**WP3 验收标准：**
- 报告第 4 节对上述 8 行逐行给出 `已满足（证据：文件+节号）` 或 `已修补（说明修补点）`，不得留空白。
- 若修改了交付物 4/5/6/7 中任何一份，必须保持其原六要素 `##` 标题编号不变，并在修改文件头部版本行注明 `v1.0.1` 修订原因。

---

### 2.6 WP4：集成终检、交叉引用校验与验收报告交付（前置：WP3）

**范围：**
1. 运行 §3.1 与 §3.2 的全部 `glob`/`grep`/`read` 检查，把**实际命中数与关键行号**如实抄入 `docs/PIG-交付验收报告.md`（禁止编造未运行的命令结果）。
2. 交叉引用完整性终检：
   - `grep` `^## ` 检查 Context 文档、离线文档、场景矩阵、Data 文档、协议文档、权限文档、Evolution 文档的二级标题编号与 WP1/WP2 修改前一致（除 Context 文末新增 `## 12. 待议事项`）。
   - `grep` `^## ADR-\d{4}` 于 ADR 文件：必须仍为 **44 条**（ADR-0001~0044，连续无跳号、无重复）；文末附录标题以 `## 附录：` 开头，不计入 ADR 编号。
   - 术语一致性抽查：
     - `Memory & Skill Core`：只允许出现在 `PIG-总体架构-v1.2.md`（基线存档）与 ADR-0001 背景引述等历史说明中；现行 v1.3 职责表与 Context 正文统一用 `Memory Core`。
     - 不设 `Account Core` / `Integration Core` / `Context Core` / `Skill Core`（允许“不设 Account Core”等否定句与 v1.2 存档出现）。抽查 `Account Core` 命中行确认都是否定或历史缺口说明。
3. 完整填写 `docs/PIG-交付验收报告.md` 全部 7 节：
   - 第 5 节明确写出：本轮仅做设计文档编辑性一致性对齐与结构补全，未修改 `PIG-总体架构-v1.2.md`、未改写 `ADR-0001~0044` 历史条目、未编写生产代码、未下载模型。
   - 第 6 节原样保留 `U-01~U-06` 六项用户待补参数及各专项核心待议事项（含 OCR 待定、推荐基线可推翻声明），**不得**替用户填答案。
   - 第 7 节写明：进入代码实现须用户明确指令；建议先确认是否推翻 ADR-0012~0038 / 0042~0044 中自动代定推荐项；代码开工从 Phase 0 契约与 POC 开始（见本文 §4 路线摘要）。
4. 用 `send_message` 向 `lead` 汇报：修改文件清单、验证命令与结果、遗留待议项、`pwsh` 环境 ACL 限制说明（提醒用户如需运行命令行可将会话临时切为完全权限或修复目录写权限 ACL，且 ACL 修复脚本需在非受限审批下运行）。

**WP4 验收标准：** 报告 7 节全部填写完整，所有 §3 检查通过，无未闭合的临时占位符（如 `TODO`、`待填写` 残留——注意报告第 6 节“待议事项”是合法内容，占位符指模板空位）。

---

## 3. 验收方法（命令与工具级检查）

### 3.1 主用检查：直接调用 DSH 工具（当前环境已验证可用，无需 `pwsh`）

以下检查全部通过工具参数完成，`execute` 照做并把命中数写进报告：

| 检查目的 | 工具与参数 | 通过判据 |
|---|---|---|
| 10+ 文件齐全 | `glob` `{ pattern: "docs/*.md", path: "D:\\Work\\PIG" }` | 至少包含 §1.2 表列出的 11 个 `docs/*.md` 文件 + 新建的 `PIG-交付验收报告.md` |
| ADR 编号数量与连续性 | `grep` `{ pattern: "^## ADR-\\d{4}", path: "D:\\Work\\PIG\\docs\\PIG-架构决策记录-ADR.md" }` | 44 matches（`ADR-0001` 至 `ADR-0044` 连续） |
| 15 场景数量 | `grep` `{ pattern: "^### 场景 \\d+：", path: "D:\\Work\\PIG\\docs\\PIG-应用场景能力覆盖矩阵.md" }` | 15 matches（场景 1~15） |
| 15 个第 12 项验收标准 | `grep` `{ pattern: "^12\\. \\*\\*可验证的验收标准\\*\\*", path: "D:\\Work\\PIG\\docs\\PIG-应用场景能力覆盖矩阵.md" }` | 15 matches |
| 15 个第 1~11 项抽查 | 分别对 `^1\\. \\*\\*触发方式\\*\\*`、`^7\\. \\*\\*权限\\*\\*`、`^8\\. \\*\\*正常执行链\\*\\*`、`^9\\. \\*\\*离线降级\\*\\*`、`^10\\. \\*\\*能源预算\\*\\*` 执行 `grep` | 每一项均 15 matches |
| 旧 DataFlow 标签清零 | `grep` `{ pattern: "local_models_only", path: "D:\\Work\\PIG\\docs" }` | 仅 ADR-0040 更名说明处 1 match（或 0 match 若后续 ADR 不再复述原词），任何其他文件 0 match |
| ADR-0040 冲突残留清零 | `grep` `{ pattern: "本地文本模型\\|本地推理引擎 Unit\\|本地 VLM\\|llm_local", path: "D:\\Work\\PIG\\docs" }` | 0 matches（若 WP3 报告/附录主动引用这些旧词作反面记录，需用 `read` 逐行确认是否定性历史说明并在报告注明；**正文现行设计必须为 0**） |
| ADR 计数陈旧引用清零 | `grep` `{ pattern: "38 项 ADR\\|ADR-0001~0039", path: "D:\\Work\\PIG\\docs" }` | 0 matches |
| Context 文档六要素 | 对 `PIG-Context与Memory架构专项设计.md` `grep` `已确认决策`、`推荐设计`、`待议事项`、`不能确认的技术限制`、`实现依赖`、`验收方法` | 6 个词各至少 1 match |
| 离线文档验收方法标题 | 对 `PIG-离线计算与能源保障设计.md` `grep` `^## 6\\. 验收方法` | 1 match，且 `^## [1-6]\\. ` 共 6 个二级标题 |
| 冲突标记 / 合并残留 | `grep` `{ pattern: "^(<<<<<<<|=======|>>>>>>>)", path: "D:\\Work\\PIG" }` | 0 matches |

**15×12 完整性增强核对（推荐 `execute` 用 `read` 抽查 + 正则全查结合）：**
对每个场景区间（相邻 `### 场景 N：` 行之间）用 `read` 确认有 `1.`~`12.` 共 12 个顶层编号项（行距规律：每个场景 14 行左右，场景 1 在第 48~60 行、场景 15 在第 247~260 行；修改后行号可能平移，以 `### 场景` 标题位置为准，允许场景 6/12 因多写半句换行但**不得删项或合并编号**）。上表 7 个关键编号正则各 15 matches 已能强力防止漏项，再抽查场景 6 与场景 12 的 `1.`~`12.` 连续完整即可。

### 3.2 基线保护核对（防止误改历史文件）

- `read` `docs/PIG-总体架构-v1.2.md` 第 1~10 行与最后 20 行：确认仍是 v1.2 基线内容（含第二十二部分与“交接建议”结尾）。
- `read` `docs/PIG-架构决策记录-ADR.md` 第 88~92 行：`## ADR-PEND-01（待议登记，后续任务处理）` 历史块原文保持原样（它的关闭记录由 ADR-0039 承载，符合“不改写历史”规则；我们在报告和附录中说明其已关闭）。

### 3.3 可选 Node 自动核查脚本（仅当用户/lead 恢复 `pwsh` 后由用户或 builder 运行）

> **当前不要运行**（`pwsh` 会在执行前因 ACL `grantWrite` 失败）。若权限恢复，可将以下脚本保存为临时 `.mjs`（例如 `%TEMP%/pig-verify.mjs`，不要留在仓库里造成杂物）并用 `node <path>` 运行；也可由用户在本地 PowerShell 执行 `node -e` 版本。脚本只读检查，不修改任何文件。

```js
import fs from 'node:fs';
import path from 'node:path';

const docsDir = path.resolve('docs');
const required = [
  ['PIG-Context与Memory架构专项设计.md', ['已确认决策', '推荐设计', '待议', '不能确认的技术限制', '实现依赖', '验收']],
  ['PIG-Calc与Energy联合调度设计.md', ['已确认决策', '推荐设计', '待议', '不能确认的技术限制', '实现依赖', '验收']],
  ['PIG-离线计算与能源保障设计.md', ['已确认决策', '推荐设计', '待议', '不能确认的技术限制', '实现依赖', '验收']],
  ['PIG-Evolution与Connector设计.md', ['已确认决策', '推荐设计', '待议', '不能确认的技术限制', '实现依赖', '验收']],
  ['PIG-协议体系与统一Contract设计.md', ['已确认决策', '推荐设计', '待议', '不能确认的技术限制', '实现依赖', '验收']],
  ['PIG-智能权限与风险门控设计.md', ['已确认决策', '推荐设计', '待议', '不能确认的技术限制', '实现依赖', '验收']],
  ['PIG-DataCore深度设计.md', ['已确认决策', '推荐设计', '待议', '不能确认的技术限制', '实现依赖', '验收']],
  ['PIG-应用场景能力覆盖矩阵.md', ['已确认决策', '推荐设计', '待议', '不能确认的技术限制', '实现依赖', '验收']],
  ['PIG-架构决策记录-ADR.md', ['已确认决策', '推荐设计', '待议', '不能确认的技术限制', '实现依赖', '验收']],
  ['PIG-总体架构-v1.3.md', ['已确认', '推荐', '待议', '不能确认的技术限制', '实现依赖', '验收']],
];

let fail = 0;
const bad = (msg) => { console.error('FAIL:', msg); fail++; };
const ok = (msg) => console.log('OK:', msg);

for (const [file, keys] of required) {
  const p = path.join(docsDir, file);
  if (!fs.existsSync(p)) { bad(`missing ${file}`); continue; }
  const text = fs.readFileSync(p, 'utf8');
  for (const k of keys) if (!text.includes(k)) bad(`${file} missing keyword ${k}`);
  if (/^(<<<<<<<|=======|>>>>>>>)/m.test(text)) bad(`${file} has merge conflict markers`);
}
ok('10 required deliverables existence & 6-element keywords scanned');

const adr = fs.readFileSync(path.join(docsDir, 'PIG-架构决策记录-ADR.md'), 'utf8');
const adrIds = [...adr.matchAll(/^## ADR-(\d{4})：/gm)].map(m => Number(m[1]));
if (adrIds.length !== 44 || adrIds.some((v, i) => v !== i + 1)) bad(`ADR ids not 1..44: ${adrIds.join(',')}`);
else ok('ADR-0001..0044 contiguous (44 entries)');

const mx = fs.readFileSync(path.join(docsDir, 'PIG-应用场景能力覆盖矩阵.md'), 'utf8');
const sec3 = mx.split(/^## 3\./m)[1]?.split(/^## 4\./m)[0] ?? '';
const blocks = sec3.split(/^### 场景 \d+：/m).slice(1);
if (blocks.length !== 15) bad(`expected 15 scene blocks, got ${blocks.length}`);
blocks.forEach((b, idx) => {
  for (let n = 1; n <= 12; n++) {
    if (!new RegExp(`^${n}\\. `, 'm').test(b)) bad(`scene ${idx + 1} missing item ${n}`);
  }
});
ok('15 scenes x 12 numbered items scanned');

for (const f of fs.readdirSync(docsDir).filter(f => f.endsWith('.md'))) {
  const t = fs.readFileSync(path.join(docsDir, f), 'utf8');
  for (const pat of [/本地文本模型/g, /本地推理引擎 Unit/g, /llm_local/g]) {
    if (pat.test(t)) bad(`${f} contains residual ${pat}`);
  }
}

process.exit(fail ? 1 : 0);
```

---

## 4. 后续工程实施阶段、集成顺序与阶段门禁（WP5：交接参考，须用户授权后启动）

本节是**下一阶段进入代码实现时的总体路线与集成顺序**，供 `execute` 摘入《交付验收报告》第 7 节、并供用户审阅。**它不改变 v1.3 第 18 部分的阶段划分与“最小地基前置、完整能力按阶段推进”原则**，只是把《技术选型与代码实现方案》的 Monorepo 包边界、POC-1~5 与各阶段出口门禁对齐成可执行的集成链。

### 4.1 启动前置门禁（Gate G0，全部满足才写大规模代码）

1. **用户明确下达代码实现指令**（v1.2 §21.2-11、v1.3 §21.2），明确从哪个范围开始（推荐：**先 Phase 0 契约与 POC，再 Phase 1 单 Node 最小系统**，不做跨阶段大爆炸式齐头并进）。
2. **用户对推荐基线的处置确认**：用户知悉 ADR-0012~0038（自动代定推荐）与 ADR-0042~0044（技术栈/垂类选型推荐基线）可单条或批量推翻；未被推翻者作为实现基线。**ADR-0040/0041 为用户已确认项，实现不得违背。**
3. **开发环境前置**：
   - Node.js `>=24.0.0`（设计期本机已实测 `v24.22.1`）、Git、`pnpm@12.30.1`（`corepack enable` 或全局安装）；`pnpm-lock.yaml` 提交锁定。
   - **当前 Windows 工作区 `pwsh` 沙箱 ACL 问题已排除**（用户将会话切到「完全权限」临时运行，或在有权限的非受限环境按 `diagnose-windows-sandbox-acl` 流程修复 `D:\Work\PIG` 的目录写权限；不要让 builder 在 `pwsh` 全挂的状态下盲写几千行代码却无法编译测试）。
   - 外部模型测试**不需要用户先给真实 API Key**：用本地 Mock OpenAI 兼容服务器（含 SSE 流式与错误注入）跑自动化测试；真实 Key 由用户使用时录入 Credential Vault。
   - 外部现实参数 `U-01~U-04` 未提供前，只做接口契约、本地夹具（Fixture）与 Mock/录制回放验收，对应场景状态保持 `待外部参数` / `设计闭环`，不得宣称真实平台已打通。

### 4.2 代码工程横切铁律（所有 Phase 集成时统一强制，源自 ADR-0043/0044 与技术方案）

1. **Monorepo 与包边界**：`apps/cli`（`@pig/cli`）+ `packages/{contract,storage,policy,vault,events,protocol,runtime,data-core,memory-core,context,provider-core,calc-core,energy-core,workflow-core,routine-core,agent-core,display-core}` + `adapters/{mcp,ag-ui,a2a}` + `units/{asr-paraformer,embedding-bge,code-exec,power-pc,ocr-contract,...}`（`ocr-contract` 只放类型接口，不装 OCR 依赖）。
2. **依赖方向单向无环**：`contract` 零内部依赖（只依赖 `zod@4.6.7`）；`storage/policy/vault/events/protocol` 只依赖 `contract`；`runtime` 负责拓扑装配与构造函数注入（不用装饰器 DI）；各 Core 包之间**禁止 import 对方实现类或深路径文件**，跨 Core 调用走 `@pig/contract` 接口 + `CapabilityGateway.invoke`（保证 L0 本地与 L2 远程同一代码路径）；ESLint `no-restricted-imports` + CI 强制。
3. **ESM 与版本纪律**：`"type":"module"`、`moduleResolution:"NodeNext"`，相对导入一律带 `.js` 后缀，`verbatimModuleSyntax:true`，TS 精确锁 `5.9.3`。核心包可直接 `tsc` 编译，CLI 绿色包用 `esbuild`（`external` 排除原生模块），测试用 `vitest@5.1.2`。
4. **原生依赖隔离铁律**：`apps/cli` 与核心 `packages/*` 的 `package.json` **不得出现任何含 `.node` 原生二进制的依赖**。`koffi` 只放平台/Vault 桥接专用包，`@huggingface/transformers` 只放 `units/embedding-bge`，`sherpa-onnx-node` 只放 `units/asr-paraformer`，且由 Package Manager 安装到数据目录 `data/units/<unitId>/<version>/` 独立目录。
5. **进程与数据隔离铁律**：
   - 含原生 C++ ONNX 推理库的垂类 Unit **默认跑独立子进程 Unit Host**（`child_process.fork` + stdio RPC；**不能只靠 `worker_threads` 防 C++ segfault**，技术方案 §5.6 已明确修正这一点），空闲 10 分钟退出释放内存，崩溃自动重启且主 Runtime 不死。
   - 权威 SQLite 文件（`runtime.db`、`memory.db`、`manifest.db` 分库）**只由 Runtime 主进程打开**；子进程 Unit 通过 RPC 请主进程读写，杜绝跨进程写锁竞争。
   - `node:sqlite` 封装 `tx(fn)`（WAL、`foreign_keys=ON`、`busy_timeout=5000`、嵌套 `SAVEPOINT`），**`fn` 内严禁 `await`**（网络/LLM/推理在事务外完成后再进事务落结果）。
6. **检索与模型铁律**：中文 FTS5 一律走纯 TS CJK bigram 预分词写 `tokenized` 列 + 带引号 `OR` 查询，BM25 分数取负为正，向量 `Float32Array` 余弦 + RRF 融合（不装 C 分词插件、首版不装向量扩展）；向量按 `modelId` 隔离，换模型 Blue-Green 重建。模型文件由 `ModelStore` 管理（`data/models/<modelKey>/`），**显式命令或用户确认后才下载**，SHA-256 对照仓库内预锁清单（`model-catalog.json`，不自证哈希），支持 `PIG_HF_ENDPOINT` / `hf-mirror.com` 镜像与 `--file` 本地导入；OCR 首版只做接口契约。
7. **权限、事件与审计贯穿**：所有能力调用（含进程内 L0）过 `CapabilityGateway`（Zod 校验 + Policy Engine Cedar `isAuthorized` fail-closed + `ExecutionPermit` 参数哈希原子核销 + 超时/预算 + 审计哈希链）；事件统一 CloudEvents 信封 + 本地 SQLite Outbox/Inbox 至少一次投递 + 消费端幂等去重；秘密只写 `credentialRef` 进 Vault，绝不写 `pig.config.json` 或日志。

### 4.3 Phase 0 → Phase 8 集成顺序与出口门禁表

| 阶段 | 范围与核心交付（代码与契约） | 前置依赖 | 验证步骤与阶段出口门禁（Exit Gate） |
|---|---|---|---|
| **Phase 0：总体契约与关键 POC 验证** | 初始化 pnpm Monorepo 骨架与 ESLint/TS/Vitest 配置；冻结首批 `@pig/contract`（Zod v4 Schema → `z.toJSONSchema()`、`PigError`/错误码、`ObjectRef`、`PigEnvelope`、CloudEvents 信封、Core/Unit/Plugin/Connector Manifest、`ComputeUnitSpec`、`PowerSnapshot`、`EnergyConstraint`、`PreflightReport` 类型）；Node Ed25519 身份与 `crypto` 签名封装；按 ADR-0043 验证 Tier-P 子进程 stdio RPC 骨架与 WASM 沙箱可行性 spike | Gate G0（用户授权代码实现 + `pwsh`/Node 命令链可用） | **POC-1 核心部分**：干净环境 `pnpm install`（核心包零 `.node` 依赖）→ `node:sqlite` 迁移与 FTS5 CJK bigram 建表成功 → Cedar `isAuthorized` 对 forbid 返回 deny、permit 返回 allow，记录冷启动/求值延迟；**Vault 密钥桥 spike**：Windows DPAPI（koffi 封装在 vault 平台包内）加解密往返、Linux D-Bus Secret Service 接口检测与无密钥环 Argon2id 降级路径；**WASM/沙箱与 SSRF spike**：Host Function 白名单、超时强杀、网关私网地址拦截策略单测；**Playwright 专用 Profile/显式标签共享 spike**（不碰用户主 Profile 默认配置）。全部产出基准记录，POC 未过的契约项先修契约再进 Phase 1 |
| **Phase 1：单 Node 最小可运行系统（Local）** | `apps/cli`（`pig init` / `pig start` / `pig provider add` / `pig model pull` 显式命令）；`@pig/storage`（SqliteDb `tx`、迁移 runner、bigram 分词）、`@pig/policy`（Cedar 封装、Grant、`ExecutionPermit` 参数哈希核销、审计哈希链）、`@pig/vault`（凭据存取与注入）、`@pig/events`（本地 Outbox/Inbox + CloudEvents）、`@pig/runtime`（ServiceModule 拓扑 init/start/stop、Unit Loader Tier-P 子进程 Host、CapabilityGateway、Capability Registry、ModelStore、Package Manager `.pigpkg` 基础）、`@pig/protocol`（L0/L1 与 `node:http2` 自研薄路由 `POST /v1/rpc/{method}` + SSE `/v1/stream/{method}` 绑 `127.0.0.1`）、最小 `data-core`（内容寻址 `blob` + 单 Namespace Manifest + `ObjectRef` + 基本 ACL）、最小 `memory-core`（仅 `user_stated` 显式写入 `memory_items` + BM25/RRF 接口预留）、简化 `context`（静态槽位预算组装）、`provider-core`（OpenAI 兼容 HTTP/SSE Adapter + 本地 Mock Server + 额度/错误记录）、最小 `agent-core`/`workflow-core`（持久任务队列 `tasks`/`task_steps`/`task_ops`、步骤幂等、崩溃恢复） | Phase 0 Exit Gate 通过 | **POC-1 完整**（干净目录 init/start 跑通）、**POC-4**（Once 票批准参数 A 并发 10 请求仅 1 个核销成功，改参数 B 100% 因 `params_hash` 不符被拒）；Vitest 集成测试覆盖：① 对话→调工具（Mock Provider 流式）→显式记住偏好→**杀掉进程重启后任务状态、已落盘步骤与显式记忆完整恢复且不重复执行已完成纯本地步骤**；② 权限拒绝 fail-closed 与审计哈希链校验通过；③ `pig.config.json` 与日志全文检索无明文 API Key；④ `stop` 逆序超时关闭无句柄泄漏。出口：一台 Windows PC 真实跑通“对话→调工具→显式记住偏好→重启不丢任务状态” |
| **Phase 2：跨设备 Grid（Federated）** | Remote Core/配对互信（Ed25519 身份、SAS 码人工核对、L2 HTTPS/HTTP2 双向认证与挑战响应、TLS 证书绑定）；心跳与 Platform Profile 上报（含 `libc`/`backgroundExecution`/`testedAccelerators`）；跨 Node Capability Registry 同步与本地缓存视图；`@pig/protocol` L2 客户端与 SSE 流式断线重连/续传；跨 Node Data Core `ObjectRef` 分块拉取与 Placement 记录；跨 Node 事件 Outbox/Inbox 对账与基础断线恢复；Display Core 基础投送/状态视图接口 | Phase 1 单机最小系统稳定（同机多进程模拟多 Node 先行，再两台真机） | 两台真实设备（或一台物理机 + 一台 VM/局域网 Linux 机）测试：① 配对后跨 Node 调用 `CapabilityGateway.invoke` 与本地 L0 走同一 Schema/权限检查，越权调用被拒并审计；② 杀掉对端进程，本端不崩溃、能力标 `temporarily_unavailable`、无重试风暴；③ 大 `ObjectRef` 分块拉取断点续传字节哈希一致；④ **场景 11（电脑写作、平板/第二终端展示）**在局域网内端到端跑通（对应矩阵场景 11 的 12 项证据链留档，标真实验收通过范围）；⑤ 未配对陌生 Node 连接被 TLS/挑战认证拒绝 |
| **Phase 3：能源感知计算基础** | `units/power-pc`（Windows `GetSystemPowerStatus` FFI 桥 / Linux UPower D-Bus 或 sysfs 降级，产出带逐字段 `FieldMeta` 与 `expiresAt` 的 `PowerSnapshot`；无瞬时瓦数如实标 `estimated/unknown`，台式机无电池 `batteryPercent.value=null`）；`@pig/energy-core` 每 Node 本地实例（`EnergyBudgetLedger`、`E_reserve` 默认 20% 可配、`EnergyReservation` 记账防超卖、五种能源模式、Energy 事件接入 Event System、本地自治低电/过热暂停）；`@pig/calc-core`（`TaskComputeProfile` 匹配、能耗/工期区间估算与 `TaskEnergyHistory` EWMA 表、Step 1 硬门槛 + Step 2 六层分流与确定性评分公式先行，接入 Provider 端点可达性约束） | Phase 2（跨 Node 能力与算力信息上报；单机公式部分可在 Phase 1 任务队列上并行做单元测试，但系统联调排在 Phase 2 后） | 用 `SimulatedPowerSource` 注入 `80%→40%→20%→15%`、AC↔Battery、`netDischarging=true`（边充边掉电按放电计）、`thermal: serious/critical`、电量 `unknown` 等脚本做确定性 Vitest（对齐交付物 2 §6.1）：① `E_allocatable` 永不为负、预留不超卖、任务取消/完成释放预留；② `unknown` 电量设备不接需保障任务；③ 手边活跃设备默认不派非紧急后台重载，优先闲置插电 Node；④ 真实拔插笔记本电源线触发 `PowerSourceChanged` 并触发重评估；⑤ **场景 5（本地脚本计算部分）与场景 15 初步算力调配**确定性验证通过（LLM 步骤经 Mock/自有 Provider 端点，无本地 LLM） |
| **Phase 4：完整 Context 与 Memory** | `units/embedding-bge`（私有依赖 `@huggingface/transformers@4.3.2`，独立子进程 Unit Host 懒加载 `Xenova/bge-m3` q8，`pooling:'cls', normalize:true`，输出 1024 维）；完整 `memory-core`（两阶段 Session 归档与后台异步抽取、经 Provider Core LLM 抽取/离线无 LLM 降级规则、`memory_items`+`memory_edges` 1:1 同事务、GraphQuery AST、provisional 五护栏与 `suppression_rules`、`memory_ops` + HLC 同步与 `conflictGroupId` 冲突合并、向量+BM25 RRF 重排与 ACL 实时过滤）；完整 `context`（Context Broker 短 TTL Live Situation View + `ContextAnchor`、Source Adapters、Policy & DataFlow Gate 按 `owned_nodes_only` 等标签脱敏/占位、7 槽预算 `full→summary→ref` 不硬截断、不可变 ContextSnapshot 与审计哈希）；Skill 子模块索引卡推荐（包分发仍走 Plugin Registry）；Display 记忆/假设管理视图 | Phase 1 最小记忆/任务底座 + Phase 2 跨机同步通道 + Phase 3 能源账本（用于后台整理能耗约束）；Embedding Unit 可在 Phase 3 后提前做单包 POC | **POC-2**（bge-m3 中英各 3 句输出 `dims=[N,1024]`，相近句余弦显著高于无关句并记录实测数值，二次初始化走本地缓存不重下）；交付物 1 §11.1 **8 项确定性逻辑验收全过**（推断永不 supersede confirmed、敏感黑名单拦截、否定防再推断 suppression、单值谓词唯一 active、主边表事务一致与索引重建、DataFlow 门控占位、预算不溢出且无半句截断/provisional 不进常驻槽且带标注、离线 `memory_ops` 合并幂等与 tombstone 防复活）+ §11.2 端到端（场景 3/7 用本地夹具讲座数据先验图谱与去重 `externalDedupKey`，场景 8 用 PIG 阅读视图 PDF 选区验；无 LLM 离线环境检索与显式记忆写入正常、Snapshot 如实标缺失来源） |
| **Phase 5：Connector 与插件生态（Evolution 闭环）** | Connector Host 与完整 `ConnectorContract` 校验；Package Manager 完整 `.pigpkg` 签名/TOFU 验签、原子目录切换、`lock.json` 依赖解析与回滚目录；Plugin Registry 静态索引与来源元数据；**Tier-W WASM 沙箱正式落地为不可信插件默认隔离**（WebAssembly Host Function 白名单 + Worker 看门狗超时强杀 + HTTP 网关 SSRF 拦截，需要时 `quickjs-emscripten`），在开放社区/AI 生成插件前必须通过逃逸与绕过测试；Playwright 浏览器 Connector（专用 Profile / 扩展显式共享标签，Credential Vault 注入登录态，三级登录态复用安全策略）；标准 IMAP/OAuth 邮件 Connector、RSS/ICS 导入；Search Core 跨源联邦查询/去重/排序；Evolution Core 生成链 MVP（研究接口→生成 Connector/Skill/Workflow 草稿→契约与录制回放测试→静态与权限差分审查→Policy 审批安装→运行监控→L1/L2 自修复与 L3 自动回滚锁，**新建 Core 不在自动行为内**） | Phase 2（跨机能力发现）、Phase 4（Skill 推荐与用户画像接口，基础插件安装 Phase 1 已起步） | ① Connector Contract 全字段 Zod 校验与限流/超时/熔断测试；② 交付物 4 **PKUKnow 完整示例与 §3.5 失效自修复/回滚演示剧本**跑通（页面结构变化注入→检测失效→隔离环境重生成/回放测试→权限差分无扩大自动/确认更新→失败自动回滚到上一可用版本，全程权限不自动放大）；③ Tier-W 沙箱恶意插件测试（尝试读未声明 Host 函数、死循环超时强杀、访问 `169.254.169.254`/内网未授权地址被网关拦截、Node `vm` 不被用于不可信代码）；④ **场景 2（ICS/CSV 课表导入离线查地点）**真实跑通；场景 3/7 在用户补 `U-03` 后实测 PKUKnow 真站，未补前标 `待外部参数`；场景 1/4/10 只有在用户补齐 `U-01/U-04` 且通过真实平台人工核验后才标对应范围已实现，遇验证码必须中断交人 |
| **Phase 6：移动端完整 Node** | Android 原生服务壳（前台服务保活、Keystore 密钥保护桥接 Vault、热状态回调与 `BatteryManager` 电流/能量/温度精确映射 `PowerSnapshot` 未知哨兵值、NotificationListenerService 通知桥、`@ohos` 之外的 Android 原生相机/传感器按需桥）+ Termux/Linux-like 用户空间协同（Termux:API 同签名检查、包管理/Shell 与 PIG Runtime 边界、受控子进程托管、`TERMUX__` 杀进程恢复与崩溃重启对账）；移动端 `Platform Profile` 真实能力注册（Termux bionic 不直接装 glibc 版 `sherpa-onnx-node`——手机 ASR 走原生壳 JNI 内嵌 sherpa-onnx AAR 或用户自编译 bionic Unit，统一暴露 `ai.pig.asr.transcribe` 能力名）；**HarmonyOS 单独适配**（ArkTS 桥、Runtime 复用边界实测、`@ohos.batteryInfo` 字段逐项核实，未核实字段一律 `unknown`） | Phase 3（能源模型与保活接口）+ Phase 5（通知/设备 Connector 宿主框架）；核心包在 Termux 的 Node + `node:sqlite` 兼容性可在 Phase 1 后提前做 POC-5 去风险 | **POC-5**（Termux `pkg install nodejs` 环境直接跑核心包 `init` 与 FTS5 bigram 中文检索冒烟，确认内置 `node:sqlite` 带 FTS5 零编译）；真机测试：① Android 原生壳熄屏后台跑本地任务与 Termux 子进程协同，人为 `am force-stop` 后按已落盘检查点恢复并如实记录丢失区间；② 原生壳 JNI ASR（**PC 端 Paraformer `sherpa-onnx-node` 的 POC-3 可早在 Phase 1 子进程 Host 就绪后提前做**，不等 Phase 6——243.4MB `model.int8.onnx`+`tokens.txt` SHA-256 校验、30 秒 16kHz 中文 WAV 转写非空且大意正确、转写期间主 Runtime 心跳延迟 <50ms、`kill` ASR 子进程后主 Runtime 不死并自动拉起）与手机本机 ASR 在 Calc 下按用户偏好/电量/在线状态动态选手机或 PC（验证 ADR-0041 不写死）；③ **场景 9 通知采集**按通知栏可见文本边界验收（原通知不出自有设备，`owned_nodes_only` 抓包零外发）；④ 移动端平台能力矩阵“待实测”项回填实测值，HarmonyOS 未真机项继续诚实标 `unknown` |
| **Phase 7：三种离线与多设备智能调度深化** | 完整 `ConnectivityState`（正交 `wanReachable` + `partitionView`，含 AP 隔离场景、连续 N 次心跳失联阈值、`ConnectivityChanged` 与 `reconciling` 子状态）；完整 `OfflinePreflight` **9 项检查**与结构化 `PreflightReport`（5 分钟有效期+开跑前复核）与预下载/预同步编排（垂类模型文件+数据 Replica+插件包，**不含通用 LLM 权重**）；ADR-0038 `Duration=Task` 离线专用权限票（绑定 `taskId/attemptId`、最小资源集、保守工期+余量 TTL、本地根公钥离线验签、撤销立即失效）；Lease Authority + `leaseEpoch`/`fencingToken` + 外部副作用 `at_most_once_pause` / `uncertain`/`blocked_uncertain` 对账协议 `reconcilePartition`（`task_ops` 区间交换、`divergent_branch` 并存不静默覆盖）；L1 同架构配置迁移与 L2 可移植检查点跨机迁移（原生/CUDA 绑定检查点不跨架构强迁）；确定性六层调度 + 特殊情况升级阶梯 + 例外 Top-K 智能体建议（经 Policy 终审，失败回退确定性最优）完整联动 | Phase 3（能源账本与基础选址）、Phase 4（`memory_ops` 合并冲突机制）、Phase 5（Connector 网络依赖声明与幂等键契约） | 严格按交付物 3 §6.1~6.5 与交付物 8 §9 跑故障注入套件（≥3 个独立 Node 进程、真实本地 SQLite 队列、`SimulatedPowerSource`、逻辑 Drop Filter 只断指定边、带请求计数器的本地 Mock 外部副作用服务）：① **Internet Offline**：10~30s 内检出断外网，局域网 Node 与局域网模型服务端点照常可用，公网 SaaS 快速失败不卡 60s，外网断+局域网也不通时正确落 `standalone`；② **Grid Partition**：两侧独立推进本地/只读任务、跨区依赖挂 `waiting_partition` 无空转；租约到期后不再发新副作用请求；并发旧副本无有效租约不执行；支持幂等键的外部接口只生效 1 次、不支持幂等键且回执丢失进 `uncertain` 不盲目重发（Mock 计数器验证）；恢复后先 `reconciling` 对账，旧 `fencingToken` 写入被状态服务拒绝，`divergent_branch` 与记忆冲突如实保留；③ **Standalone Offline**：9 项预检任一不满足在 `running` 前返回精确失败编号与建议；耗电超预期（`actualRate > 1.5×estimatedRate`）触发保障阶梯→通知接电源→降档/顺延→保存检查点 `paused_checkpoint`（不破 `E_reserve`），模拟 `ChargingStarted` 后**无需人工重发**自动续跑完成；运行中强杀进程重启从最近检查点续跑且已完成纯本地步骤不重做；全程抓包零外网阻塞连接；④ **ADR-0038 长任务票** 2 小时模拟任务不因 15 分钟通用会话令牌过期而中途权限失败，且用户中途撤销立即生效；⑤ **场景 14** 与全场景 A（在线插电）/B（Internet Offline）/C（Grid Partition）/D（Standalone 或低电叠加，按交付物 8 §9 四组合定义）环境矩阵回归留证 |
| **Phase 8：主动服务、Pet 与受控自我演进** | 多 Agent 协作深化（委派深度/Token/成本/能源/步数预算硬上限）；Life 主动策略子模块（订阅 Context Broker/Routine/能源信号输出 `ProactiveTrigger` 事件给 Routine/Workflow/Agent，自身不直接执行外部副作用；出厂默认只开日程/截止提醒与任务完成通知，其余行为猜测类主动关怀默认关闭；频率上限与静默时段硬约束、同主题多设备只在当前活跃设备展示）；`PetAdapter` 软件悬浮 Pet 与桌面适配器先行 + 语音优先链路（本地 ASR→Agent/Chat→流式 TTS，权限管线不变）；实体机械猪球经 Device Connector 适配（BLE/串口/WebSocket，**待 `U-05` 协议文档**，硬件运动指令走独立 `pet.hardware.motion` 权限与速度/行程安全限制）；可选 Camera 场景 12 按 WP2 修订后链路接入（默认不落盘原图、5 分钟无交互自动休眠、持续可见指示、视觉走 Provider Core 端点）；Evolution 在用户授权范围内做能力优化建议与自动推荐 | Phase 4（Context/Memory 画像与情境）、Phase 5（Connector/Evolution 安全闭环）、Phase 7（离线/能源硬约束），硬件 Pet 另需 `U-05` | ① **场景 13** 验收（会议日程中 0 打扰、过时提醒不补发、多设备只在活跃机提醒、静默时段仅白名单紧急项放行）；② 预算防失控故障注入（构造死循环 Agent/工具连环调用 → 最大步数/委派深度/Token/能源预算或超时准确触发熔断取消并写审计，无无限循环）；③ 软件 Pet 语音链端到端（ASR 离线可转写，LLM 走可达 Provider，无模型服务时如实提示并支持本地命令类非 LLM 操作或挂起说明）；④ Camera 隐私生命周期验收（未授权不开启、激活指示可见、超时释放 OS 相机句柄、默认零原图落盘、`owned_nodes_only` 抓包零外部 IP）；⑤ 场景 12 若缺自有/云端视觉端点或 `U-06` 未授权云端，如实标对应降级状态，不虚报“已实现” |

### 4.4 跨阶段集成顺序纪律（为什么按这个顺序合）

1. **先契约后实现、先纵切后铺开**：`@pig/contract` 与各 Manifest/Envelope 在 Phase 0 冻结基线后只做 SemVer 兼容演进（字段新增向后兼容，破坏性变更走版本协商与新 ADR）。每个 Phase 都交付一条**用户可感知、可测试的纵向闭环**（Phase 1 单机对话与持久任务 → Phase 2 双机投送 → Phase 3 真实拔电改派 → Phase 4 记住并检索 → Phase 5 接真实应用与自修复 → Phase 6 手机节点 → Phase 7 三种离线压力测试 → Phase 8 主动与 Pet），避免先把 15 个 Core 空壳铺满地却没有一条链能跑。
2. **L0 与 L2 同路径是跨设备不返工的关键**：从 Phase 1 第一天起，本机调用也走 `CapabilityGateway` 与 `PigEnvelope` 接口，绝不图省事在 Core 之间直接 `import { xxxCore }` 调内部方法。这样 Phase 2 加 L2 HTTP/2+SSE 传输时业务 Core 代码零重写。
3. **地基能力“最小前置、完整后置”而不跳阶段**：
   - 任务持久化队列与 `task_ops`、显式 `user_stated` 记忆、简化 Context 组装在 Phase 1 就内建（否则 Phase 1 验收“重启不丢任务”和 Phase 3“低电暂停恢复”无从谈起），完整图谱/provisional/后台抽取留到 Phase 4。
   - `PowerSnapshot` 类型与任务 `budgets_json` 字段在 Phase 0/1 契约里就预留，完整 Power Monitor Unit 与 Calc/Energy 联动在 Phase 3 实现。
   - 离线本地队列、本地 Energy 自治、本地检查点分别在 Phase 1/3 就位，Phase 7 专攻**跨分区一致性、租约防重、9 项预检完整编排与四环境组合故障矩阵**，而不是到 Phase 7 才第一次让单机离线能跑。
   - ASR Paraformer（PC 端 POC-3）不依赖移动端，子进程 Unit Host 在 Phase 1 就绪后即可提前做 POC-3；Embedding（POC-2）虽在 Phase 4 正式接入 Memory 检索，但单包下载与推理 POC 也可在 Phase 3 提前排雷。把这些**可提前的独立 POC 前移去风险**，把**依赖前序契约的系统集成严格按序后置**，是本集成顺序的核心逻辑。
4. **安全能力先于开放面扩张**：Phase 1~4 只跑官方内置 Unit + `spawn(shell:false)` 的 Tier-P 子进程插件，且插件宿主只装受信来源；**Tier-W WASM 强制沙箱、签名 Registry 完整审查链必须在 Phase 5 对不可信社区/AI 生成代码开放之前验收通过**（落实 ADR-0043 分期与 ADR-0014/0015）。权限引擎（Cedar+Permit）、审计哈希链与 Credential Vault 从 Phase 1 起就在环路上，不允许“先裸奔跑通再补权限”。
5. **真实可用性诚实标签贯穿全程**：每个 Phase 出口报告对照《应用场景能力覆盖矩阵》更新场景状态（`待外部参数` / `设计闭环（待真实接口验证）` / `受限可达` / `已在<明确环境与平台范围>验收通过`）。Mock 通过只能证明内部逻辑闭环，不能替代真实平台验收（ADR-0037）。

---

## 5. 风险登记与诚实边界（供 `execute` 与用户知悉）

| 风险 / 约束 | 影响 | 本计划处置方式 |
|---|---|---|
| `pwsh` 沙箱 ACL `grantWrite(D:\Work\PIG)` Win32 5 失败，且审批禁用无法非受限修复 | `execute` 无法通过 shell 跑 Node/git/pnpm | 本轮文档修补与验收**完全不依赖 `pwsh`**，全部用 `read/grep/glob/edit/write`；在报告中如实告知用户该环境问题及恢复选项；进入 Phase 0 代码阶段前必须恢复 shell 执行能力（Gate G0） |
| 用户对推荐基线（ADR-0012~0038、0042~0044）可能单条推翻 | 自动代定的技术选型/参数可能调整 | 文档严格保留“推荐（自动代定，可推翻）”标签，不升级为已确认；实现前 Gate G0 设确认步骤，推翻时追加新 ADR `supersedes` 旧编号 |
| `U-01~U-06` 外部现实参数未提供 | 场景 1、2、3/7、4、10、Pet 硬件、敏感数据出境范围无法做真实端到端验收 | 保留接口/Mock/夹具闭环，状态如实标 `待外部参数` 或默认 `owned_nodes_only`；不催逼式替用户编造网址/账号/协议 |
| 外部封闭平台硬边界（微信仅通知栏文本、电子书封闭沙箱、验证码/ToS、回执丢失 `uncertain`） | 部分场景天然只能“受限可达” | 保持 v1.3 §20.2 与矩阵 §7 的诚实声明，验收按可达边界写标准，绝不承诺破解或 100% 精确一次外部副作用 |
| 编辑性补全引入章节重编号导致交叉引用断裂 | v1.3 §20.3、ADR 中“第 X 节”引用失效 | WP1 明令不改旧编号（用说明块、改名不改号、文末新增 `## 12` 或非编号附录），WP4 用 `grep` 复查引用目标节号仍在 |

---

**交接确认（Architect → `execute`）：** 请从 **WP0** 开始，严格按 §0.2 与 §2.2~2.6 执行到 WP4 完成，产出 `docs/PIG-交付验收报告.md` 并向 `lead` 汇报。WP5 只写入报告作为下一阶段交接说明，不要擅自启动代码实现。
