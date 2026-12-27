# Wave 2 / Wave 3 接线与交接清单（主代理汇总，来自各已完成分支报告）

## W1-1 `fix/w1-auth`（commit e5853e4，已合入 integration）
- 非回环鉴权：有 `X-Pig-*` 头先验节点签名并缓存 verdict（nonce 只消费一次），caller 强制 nodeId；无签名头走手机 Bearer + scope，`/v1/capabilities/invoke` 对手机 Bearer 不再要求节点签名，caller 为 device 主体；`/v1/data/sync/*` 非回环必须节点签名。
- 非回环 `/mcp`、`/a2a` 默认拒绝（除非已验节点签名，或显式 `config.allowRemoteExternalAdapters===true` + admin Bearer）。Wave 2 在 core-config 挂接 `allowRemoteExternalAdapters`。
- `/v1/remote/pair/*` 未放开非回环公开（仍需签名或 admin）：Wave 2/3 需设计首次跨机配对引导（SAS/challenge 证明 + 限流）并与 remote `autoTrust:false` 配套，避免两台未配对机器永远无法 HTTP 配对。
- `data-core` `syncWithPeer` 出站签名需 Wave 2 NodeRuntime 传 `getAuthHeaders`/`signRequestHeaders`（path 用无尾斜杠 pathname）。
- `ui-api.ts` 内部 `readBody` 未改（CSRF Origin 与 sec-fetch-site 已在 http-server 前置拦截）。
- `requiredScopeForRequest(method, pathname, body?)` 新增可选第 3 参；`/v1/pet/chat` “记住:”需 `memory:write`，`mode:'agent'` 或 `plan+run:true` 需 `admin`。
- SSE `/v1/stream/:taskId` 已改为 subscribeStream 成功后再写 200 头（缓冲回放随后补发）；但 `resumeTask` 换 attempt 后旧 SSE 订阅仍挂旧 attempt 监听器集合——Wave 2/W1-8 若在 workflow 层支持按 task 监听新 attempt 则一并解决。
- 旧测试调整：`p4-mobile-auth.test.ts`（DoS 断言反转）、`protocol-adapters-http.test.ts`（test.mcp.add 默认被过滤）、`runtime-core.test.ts`（CORS 不裸 `*`）。

## W1-6 `fix/w1-memctx`（commit 1af6701，已合入 integration）
- MemoryCore 新构造/configure 选项：`requireVerifiedUserSource?: boolean`（严格模式 user_stated 须 ctx 传 `verifiedUserStated:true`）、`enforcePermission?: boolean`、`authorizeMemoryOp?: (req) => boolean|{allowed,reason}|Promise`（注意 `rollbackBatch` 同步方法，回调必须同步返回，Promise 会 fail-closed 拒绝）、`allowedPredicates`/`allowedEntityTypes`。
- Wave 2 网关/HTTP `memory.propose` 传真实 ctx 给 `memory.propose(candidate, ctx, permissionToken?)`：`ctx = { caller: 真实主体, permissionToken, verifiedUserStated?: boolean, sessionId?, batchId?, episodeId? }`。`verifiedUserStated` 只能由 Host 在确认用户通道后设置，**绝不能透传请求体里的该字段**。对远端/网关入口开 `requireVerifiedUserSource:true`。HTTP `/v1/memory/propose` 不要再默认 `sourceKind:'user_stated'`。
- `memory.feedback(input, actorContext?, permissionToken?)`；`memory.rollbackBatch(batchId, permissionToken?, actorContext?)`（第 2 参也可传 actorContext）；`graphQuery(q)` 新增 `includeContested/caller/subject/aclCheck`（`aclCheck` 必须同步函数，异步 Promise 会 fail-closed 过滤）。
- `memory.listPendingEdges(...)`；Skill：`memory.createSkillDraftCard` / `buildSkillDraft` / `recordSkillDraft` / `recordSkillOutcome(skillId, ok, meta?)`，`this.skill` 暴露 `buildDraft/recordDraft/createDraftCard/recordOutcome/...`。Evolution 侧 Wave 2 注入 `memory` 并调用这些接口。
- ContextManager 构造传 `policyGate(item, callerInfo, targetModel)`：返回 `{ decision:'allow'|'redact'|'summary_only'|'deny'（兼容 'forbid'）, reason?, policyDecisionId, redactionProfileId? }` 或 `{ allow, policyDecisionId }`。Wave 2 接 `policy.authorize`（注意是异步回调）。`toMemoryCandidate` 补映射 `sensitivity`、`allowedPurposes`、`dataFlow`、`provenance`、`resolvedVersion`（Gate 已有 attrs 兜底，provenance/resolvedVersion 仍需映射）。
- 新行为：缺省 `dataFlow` 对非 owned/local 目标现在 `deny`；`sourceKind` 为 `tool_derived`/`imported`/web/email 等或 ref 为 http(s) 自动判 `isUntrustedExternal` 并加 `<untrusted_external_data>` 包裹。Wave 2 若发现 Chat/Agent 普通召回被 deny，应显式给 owned/local 目标设合适 dataFlow 或 owned_nodes_only，而不是关闭 Gate。

## W1-5 `fix/w1-data`（commit 1e6ca5c，已合入 integration）
- DataCoreOptions 新钩子：
  - `getAuthHeaders?: (method, urlPath, bodyObj?) => Record<string,string>`（`urlPath` 是**不含 query 的 pathname**，与 `signRequestHeaders(remote, pathname, bodyObj, {method})` 或 `gateway.signRemoteRequest(m,p,b)` 完全一致）——Wave 2 在 NodeRuntime 构造 DataCore 时传入，否则非回环出站同步会被 401/403。
  - `authorizeSync?: (caller, action, namespace, objectId?) => boolean|Promise<boolean>`、`requireSyncAuth?: boolean`。
  - `embedFn` / `embeddingModelId`（异步 Promise 向量会落库；提供 `await data.flushPendingEmbeddings()` / `flushIndexWrites()`）、`recordResolver?: (p: RecordPayloadRef)=>unknown`（Wave 2 接 MemoryCore 按 `memories` 命名空间解析领域记录，配合 Memory `record_set` 登记）、`fetchReplicaBlob`、`pinRetain`（默认 true）、`verifyAclByDefault`（默认 true）、`requireCallerForWrites`。
- **Wave 2 / 主线在 `http-server.ts` 必须做的安全收口（跨 W1-1 与 W1-5 接缝）**：
  1. `GET /v1/data/object` 不能直接信 URL `?caller=`：`readObject` 传 caller 时用已认证的 `_pigDeviceAuth.deviceId`（或 `vSig.nodeId` / 本地回环 `local-user`）映射 principal，并传 `verifyAcl:true`（或 `requireCallerForReads:true` 配合非 loopback 映射）；普通手机 `memory:read` 不应伪装成 `local-user`/owner。
  2. `POST /v1/data/objects` 不能把 body `actor` 直接当权限主体（或仅在 loopback 本地管理允许），非回环映射为认证 device/node principal 传给 `createObject`；同时注意 D1 包内对未传 actor 默认按 defaultPrincipal 检查 write ACL，HTTP 非回环应强制传认证 caller 并设置 `requireCallerForWrites:true`（需评估对默认 principal 兼容）。
  3. `/v1/data/sync/*` 调 `createSyncHttpHandler(runtime.data)` 返回的 `syncHandler({method,url,body})` 时，传 `headers:req.headers, remoteAddress` 且**把服务端鉴权 principal 强制设为验签出的 `vSig.nodeId`**（不要采信 query/body 里的 `principal` 参数冒充 owner）。DataCore 同步接口自身已支持 caller ACL 过滤（`aclFiltered:true`）。
- `syncWithPeer(peerUrl, { principal, includeHistoryBlobs=false, blobTimeoutMs })`：Wave 2 可调 `replayPendingChanges()` 做重连补提交。
- `setObjectAcl`/`updateObjectAcl` 第三参 `{ actor, caller, internal, namespace }`（内部管理显式传 `internal:true`）。
- 冲突检索：`search` 默认排除 conflicted，`includeConflicted:true` 带 `conflictWarning`；`newVersion` 传 `resolveConflict:true` 或正常写新内容默认清 conflictStatus。`knowledgeSource` 若显式 includeConflicted 要透传 conflictWarning。
- 保留边界：同步 blob 仍 JSON base64（未改流式 `.part`）；`offline.ts` pig:// 解析由 W1-7 修。

## W1-7 `fix/w1-calc`（commit b6bae7e，已合入 integration）
- Provider：`provider.setConnectivityProvider(() => connectivity.getState())` 或监听 connectivity 变化调 `noteInternetOffline(bool)` / 恢复自动清熔断；注入 `isTrustedPeer: (baseUrl)=>bool` 或 `ownedEndpoints`（受信判定覆盖手填 isOwnedEndpoint）。构造建议传 `{ db }` 让 `provider_usage` 落主库而非默认内存库。Anthropic image 块已支持。
- Energy：Gateway `capability.ts` 在 Wave 2 可切 `assertEnergyAllowedAsync`（自动重采过期快照+computeClass 估算），传 `interactive`/`userInteractive`。Workflow 租约续约循环同时调 `energy.renewTaskReservation(taskId, ttlMs)`；Energy `onRecalibrate` 信息单位已是 Wh。
- Calc 装配（Wave 2 `node-runtime.ts`）：`new CalcCore({ ..., db, llmRanker: provider ? createProviderLlmRanker(provider) : undefined, onContactUser: (reason, payload)=>display.sendNotification(...), allowUserDeviceDuringActive: ()=>config.allowSpecialUseActiveDevice, userActivityProvider: ()=>最近输入时间戳 })`（传初始 llmRanker 使 core-config `placementL2Enabled` 恢复原值非 undefined）。键鼠/Context 最近输入时间写 `calc.setNodeMeta(localNodeId, { lastUserInputAt })`。
- OfflinePreflight 装配（Wave 2 NodeRuntime）：构造 `OfflinePreflight` 补传 `providerResolver: this.provider`、`pluginChecker`/`pluginRegistry`、`packageManager`、`capabilityRegistry`/`gateway`。Workflow 启动前调 `await preflight.assertTaskStart({ taskId, offlineRequirement, steps, inputRefs, modelKeys, ... }, { offlineMode, wanReachable, reserve:true })`（W1-8 若提供了 preflightRunner 端口，由 Wave 2 R1 把这两个对接）。`onPreflightPassed` 回调接 ADR-0038 `policy.issueTaskPermit(report.ticketInput)`（注意 W1-2 也在改 `issueTaskPermit` 结构，集成时核对字段匹配）。`model-store.ts` 已改完（`checkModelComplete` 等）。
- 保留：`ConnectivityMonitor` 连续失败防抖/reconciling（P1-CEN-8）未改，Wave 2 R1 在 `offline.ts` 的 ConnectivityMonitor 或 Runtime 层补；五步暂停/充电自动续跑需 NodeRuntime/Workflow 运行期接线。

## W1-4 `fix/w1-conn`（commit 603e3a0，待合入 integration）
- **ConnectorManager**：外部/非白名单代码（即使标 Tier-N 或传 approvedBy）强制走 `TierPConnectorHost` 独立子进程（子进程脚本内嵌写入 `<baseDir>/.runtime/tier-p-child.mjs`，打包单文件 cli.mjs 无需额外复制 connector child 文件）；仅 5 个白名单官方 ID 允许主进程 Tier-N。Tier-W 声明明确抛 `TIER_W_UNSUPPORTED` 不伪装。Evolution 生成代码 `sandboxTier` 默认强制 `'P'`。
- Tier-P `ctx` 提供 `httpRequest` Host 代理（Manifest baseUrl/allowedHosts 白名单、redirect manual 逐跳 SSRF 校验、按 credentialSlot 代注入 Vault header）；不直传 vault 实例；支持 signal cancel；错误保留 `TIER_P_TIMEOUT`/`TIER_P_CRASHED`、`crashed`、`uncertainOutcome`。
- 新钩子供 Wave 2 NodeRuntime 接：
  - `await connector.loadPersisted()`（重启恢复热装连接器；也有 executeOp 懒加载兜底）。
  - 构造 `ConnectorManager` 可选传 `packageVerifier`（建议共享配置 `officialPublicKeys`、`tofuStorePath: <dataDir>/trust/tofu-keys.json`、`revokedPackages`）或 `verifyPackage` ——注意一旦注入，外部无签名包也会被强制验签（可能破坏演示/测试里手工临时目录无签名包安装！若要保留测试临时包安装，使用默认规则“官方放行、带签名/checksums 必须验过、无签名仅人工批准可装”或不强制给默认 ConnectorManager 加 verifyPackage，只在生产设置配公钥后开启）。可选 `onErrorDetail` 写 DataCore 返回 pig:// ref。
  - 事件源：`await connector.startEvents(...)` / `stopEvents(...)`（停机 close 自动清理）。
- **EvolutionCore 变化（Wave 2 必接）**：
  - `proposeSelfHeal` 无 `shadowRun` 时返回 `requires_human_approval` / `needs_shadow` 不自动热换。NodeRuntime 应注入真实 `shadowRun`（新旧只读沙箱执行对比）；注入后 `scenarios.ts` 场景 14 L2 路径才可走通（注意验证 `tests/scenarios.test.ts` 场景 14 与 `tests/core-evolution-ext-upgrade.test.ts` 兼容）。
  - **`evolution.rollback(...)` 已改为 async**（等待真实回滚完成才返回 `ok:true, action:'rolled_back'`，失败 `rollback_failed`）——**Wave 2 必须检查并 `await` `ui-api.ts`、`scenarios.ts`、`scenario-bridge.ts`、Runtime 中所有 `evolution.rollback` 调用点**（否则拿到 Promise 误判回滚成功/失败）。
  - L3 若 `recordConnectorOutcome` 返回 `rollback_started`，可 `await evo.lastRollbackPromise` 取最终结果。新增 `resetMetrics(cid)`。
  - Evolution 构造补传 `memory`（并接 Memory 新 Skill 卡接口）、`shadowRun`；`researchInterface` 默认拒回环/内网，本地测试需显式 `allowPrivateResearchHosts:true`。
- PackageManager：新增 `getActiveEntryPath`、`createUnitHostForActive`（构造传 `createUnitHost` 工厂）、`onActivate`、`whenActivated()`；Wave 2 NodeRuntime 可接 UnitHost 加载激活目录。`allowAutoInstall:true` 不再绕过非白名单权限，HTTP/UI 安装 Unit 需显式传 `approvedPermissions`。

## W1-2 `fix/w1-policy`（commit 6add62b，合入 integration）
- Gateway 行为变化：
  - `mergeEffectiveRiskClass` 合并 descriptor/opts/内建已知风险表，误标 read_only 的写/执行能力也会过 Policy；read_only 默认也过 Policy（PolicyEngine 在 Gateway 调用时带 `allowLocalBaseline` 允许本地低风险只读/中风险 local_write 无 forbid/无约束 Grant 时放行并写审计；直调 `policy.authorize` 仍保持隐式拒绝 require_approval）。
  - `require_approval` 的 `permissionRequest.options` 已扩为 `['approve_once','approve_task','approve_persistent','deny']`；`ui-api.ts:175` `'1h'/'30d'` 现在可直接 `policy.addGrant` 成功（DurationSchema 支持 s/m/h/d/w 自动算 expiresAt；绑 task 可传 `taskId`/`sessionId`）。
  - `inputSchema` 支持 Zod/JSON Schema 校验；取消抛 `PIG_CANCELLED`；远端分支在发请求前先过源端策略（不 consume Once），远端 PigException 原码透传；`Idempotency-Key` 头和 `idempotencyKey/fencingToken/caller/permitTicket` 已在 invokeRemote body 透传。
  - **Wave 2/主线小接缝**：`http-server.ts` `/v1/capabilities/invoke` 调 `gateway.invoke` opts 需补传 `idempotencyKey: body.idempotencyKey ?? req.headers['idempotency-key']`、`fencingToken`、`riskClass`、`taskId`、`attemptId`；`node-runtime.ts` `startL2RpcServer` `capability.invoke` handler 同样补传。Workflow `engine.ts` `gateway.invoke` opts 建议补 `taskId`/`attemptId`（W1-8 分支合并后检查是否已加）。
- PolicyEngine 装配：
  - 新表 `cedar_policies` 自动持久化策略，重启自动加载；审计带 `policyBundleHash/matchedPolicyIds/permitId`。
  - 新增同步 `checkAccess(principal, ns, objectId?, action?): boolean`（否决语义）——DataCore 已检测 `opts.policy.checkAccess`，NodeRuntime 原本传的 `policy` 会自动生效，无需额外参数。
  - 新事件钩子 `policy.setEventHooks({ onRevoked, onPanic, onEvent })`（或构造参数）：Wave 2 接 `events.publish({type:'ai.pig.permission.revoked',...})` 广播与受影响 Workflow 任务 cancel；`onPanic` 接在跑 Workflow 任务 cancel。
  - 跨机 Permit 安全：NodeRuntime 构造 PolicyEngine 传 `trustStore` 或 `trustedIssuerKeys`（已配对互信节点公钥 PEM 集合），否则 `issuerPubKey` 自包含模式需配 `trustedIssuerKeys` 限制签发者（B 代码：配置 trustedIssuerKeys/trustStore 时强制白名单）。
  - `issueTaskPermit` 现支持 `actions` / `resourceScope` 多步模式（不锁单 params 哈希）。Wave 2 把 `OfflinePreflight` 的 `onPreflightPassed` 接 `issueTaskPermit` 时核对 `ticketInput` 字段映射。
- Vault：NodeRuntime 把 `protection:'file_key'` 改为**不传 `protection`**（新目录 Windows 默认真实 DPAPI，失败如实回退并记 `vault.vaultProtection()`）；`vault.vaultProtection()` 填 Platform Profile；可用 `getSecretWithWhitelist` / `withCredentialProxy` 与 `intersectPermissionScopes`。

## W1-8 `fix/w1-wf`（commit ce016dd，合入 integration）
- Workflow 新构造端口（`node-runtime.ts` Wave 2 R1 接线）：
  - `preflightRunner`：传 `(spec) => preflight.run(spec, { offlineMode, wanReachable })` 或 `preflight`（W1-7 预检对象有 run/assertTaskStart）；预检 fail 时 `executeTask` 返回 `{status:'rejected', preflightReport}` 不执行步骤（不抛异常）。`offlineRequirement` 默认已改 `'offline_preferred'`。
  - `eventBus`（或在 start 后 `workflow.attachEventBus(this.events)`）、`leaseAuthority`（可选跨机租约回调，不传用本地带续约定时器）。
  - `start()` 后调 `await workflow.recoverIncompleteTasks({ resume: true })`（遗留 running 恢复、未确认外部副作用标步骤 `uncertain` 转 `paused_input_required`）；订阅充电/网络恢复时调 `workflow.resumeDeferredTasks(...)`。
  - 新 HTTP/接口可暴露：`reconcileUncertainStep(taskId, stepIndex, resolution)` 人工核对不确定副作用（`paused_input_required` phase `awaiting_reconcile`）；`scheduleTrigger`/`startTriggerTimer`/`stopTriggerTimer` 定时触发；`saveWorkflowDefinition`/`getWorkflowDefinition`（已支持传 `dataCore` 时写 DataCore Object 与 Pin 检查点——NodeRuntime 已传 `data` 所以立即生效）。停机 `stopTriggerTimer()`、`workflow.close()`。
  - `defaultStepTimeoutMs` 默认改 60s（core-config 默认若原为 0 会覆盖成 0，Wave 2 R1 同步 core-config 默认值为 60000 或合理值）。
  - 新步骤状态 `'uncertain'` 持久存在 `wf_steps.status`（任务状态仍为 `paused_input_required`）；SSE/inspector 展示需认识 `uncertain`。
- AgentCore：新选项 `maxToolCalls`、`defaultTools`、`listAvailableTools`、`filterToolsByPolicy`（Wave 2 可接 Policy 过滤可见工具）；`delegate(input, internalOpts)` 内部指定 caller 走第 2 参（`input.caller` 与外部 `input.depth` 不再采信，外部传不一致 depth 直接拒绝）；`closeSession(sessionId)`；`resumeAgentTask` 必须显式 `userDecision`（`ui-api.ts` 审批 resume 调用处确保传 `userDecision`）。
- RoutineCore：新选项 `dataCore`（Wave 2 传 `this.data`）、`proactiveEnabled`（属性可直接赋值——Wave 2 `/v1/settings` 改 `routine.proactiveEnabled` **不要 `stopTimer()`**！）、`environmentContext`/`environmentProvider`、`onProactiveTrigger`；新方法 `updateEnvironmentContext`、`exportRulesForSync`/`importRulesFromSync`。已修 `proactive_cooldown` 未来时间戳负差压制 bug。

## W1-3 `fix/w1-plugin`（commit b983ae4，已合入 integration）
- 插件 `entry`、能力脚本、模型均只在**每个插件独立的子进程** `plugin-host-child.mjs` 中 `import()` 运行；`plugin-sandbox-host.ts` 管理子进程生命周期、超时 SIGKILL、disable 终止在途 AbortController 与 model.dispose；管理器实现 `disposeModels()`（NodeRuntime.performStop 已调用它，停机即可清理）。
- 子进程 `ctx` 清单（全 RPC 代理，不透出 vault/policy 活对象）：
  - `pluginId/pluginDir/nodeId/capabilityId/signal`；`ctx.getConfig()` 同步快照；`ctx.setConfig(patch)`；`ctx.putSecret(value,label?)` → `plugin:<pluginId>:<safeLabel>`；`ctx.getSecret(ref)` 仅允许本插件逻辑 ref / 本插件 secret 配置 credentialRef / label 属本插件前缀的底层 ref，其余抛 `PIG_FORBIDDEN`。
  - `ctx.services` 白名单方法：`provider.complete`、`memory.query`、`dataCore.{createObject,newVersion,search,getMeta,getObjectMeta,readObject,resolveRef,listVersions,getVersion}`、`chat.chat`、`routine.{listRules,getRules,addRoutine}`、`gateway.invoke`、`workflow.{createTask,executeTask,getTask}`，以及顶层 `fetch`（SSRF 防护）和注入的 `transcribeWav/asrTranscribe/ttsSynthesize/chatComplete`。
  - **权限要求**：`provider.complete` 需 manifest 有 network/llm 权限；`dataCore` 写需 manifest `data:write`（Wave 2 P2 核对 6 个官方插件 manifest 权限声明齐全，尤其 web-clipper）；`memory.query` 需 memory 权限。`dataCore.createObject` 在脚本侧**务必 `await`**（脚本 async，走 IPC 快路径；只有不 await 的老同步脚本用法会走 loopback HTTP syncBridge + spawnSync 兼容桥）。
  - 能力注册冲突保护：非本插件已有同名能力拒绝（`PIG_CAPABILITY_CONFLICT`），disable/teardown 只注销 `pluginId` 匹配记录。`version` 严格校验、未批安装写 `.pending/<version>` 不改现役目录、批准后 `approvePendingInstall` 或 `enable({approvePending:true})`、版本 ≤3。
- **打包注意**：`plugin-host-child.mjs` 需同时复制到 `packages/runtime/dist/` 与绿色包/`dist-bundle` 的 `cli.mjs` 同级目录；若 `plugin-ecosystem` 的 `resolvePluginHostChildScript` 未查 `dist-bundle` 同级路径，S2 打包时补上同级回退。
- **HTTP `/v1/plugins/install` 安全收口**（非 P2 范围，主代理在 integration 直接处理）：客户端 body 自报 `approvedBy` 不应直接等价于人批权限差集；非回环 approvePending 需 admin/本机确认。

## W2-EV `fix/w2-ev`（commit 3a9a75c，已合入 integration）—— 合并 R1 后由主代理/R1 做最终接线
### EventBus（`packages/events`）
- Inbox 改为 pending → 成功才 delivered，失败退避重试（默认 3 次）进 `event_dlq`；提供 `recoverPendingDeliveries()`（启动后调用）、`retryInbox`、`withInboxTx(consumerId,eventId,fn)`（业务写与 delivered 同事务）。`onIngest` 失败返回 `{ok:false, deliveredEventIds:[], failedEventIds}`（HTTP `/v1/events:ingest` 若全失败可返 503，主代理查 http-server 当前实现决定是否补）。
- Outbox：`getRequestHeaders?: (url, bodyObj) => Record<string,string>|Promise<...>`（`url` 是完整 `<base>/v1/events:ingest`；接 `signRequestHeaders(this.remote, new URL(url).pathname, bodyObj, {method:'POST'})`），`defaultTargetUrls` / `topicTargets` / `targetResolver` / `enqueueRemote`。`listDlq(opts)` / `replayDlq(idOrFilter)`、`getMissingRanges` / `getPublishedRange(source,from,to)`（可用于服务端 `/v1/events:missing` 补洞路由）。`outboxTimeoutMs` 默认 10s 防卡单飞锁。
### L2 H2RpcServer（`startL2RpcServer` 中接线，`packages/protocol`）
- 非 loopback 明文 h2c 默认拒绝启动（除非显式 `allowPlaintextH2C:true`）；建议提供 `tls:{key,cert}` 或配置 `allowPlaintextH2C:true` + 强制签名验签。
- 推荐传入（精确签名）：
  - `verifyRequest: (req) => verifySignedHeaders(this.remote, req.headers, req.method, req.pathname, req.rawBody ?? '', { required: !req.isLoopback })`（`req` 含 `headers, method, pathname, rawBody, isLoopback`；注意 `pathname` 不含 query）。
  - `requireAuth` 默认非回环 true / loopback false（不要硬传 true 以免破坏 loopback 旧测试）。
  - `handler: (method, payload, ctx) => ...`：`ctx` 含 `{ signal, authenticatedNodeId, callerNodeId }`——用 `ctx.authenticatedNodeId` 覆盖 caller 防伪造，把 `ctx.signal` 传给 `gateway.invoke` opts.signal（支持取消），并透传 `idempotencyKey/fencingToken/taskId/attemptId`。旧 envelope 字段也在 ctx 上。
  - `streamSource: { subscribe: (streamId, lastSeq, emit, opts) => workflow.subscribeStream(...), getSnapshot }`：把 `streamId`（格式 `${taskId}:${attemptId}`）解析成 taskId 并映射 lastSeq 调 `workflow.subscribeStream`（读 `workflow.subscribeStream` 实际参数签名对接），使 H2 SSE 直连真实 Workflow 流；`PIG_RESYNC_REQUIRED` 会自动转 SSE 错误帧。
  - `onCancel: (taskId, info) => this.workflow.cancel(taskId, { reason: info?.reason || 'l2_remote_cancel' })`、`registerRpc('task.resumeStream', ...)` 或 `onResumeStream`。
  - `onIngestEvents: (events, opts) => this.events.ingestRemoteAsync(events, opts?.authenticatedNodeId ? 'node:'+opts.authenticatedNodeId : undefined)`（`ingestRemoteAsync` 明确返回 Promise）。
- 出站 `H2RpcClient`（`capability.ts` invokeRemote 的 h2 分支也可由主代理补）：`getAuthHeaders: (method, path, bodyObj) => signRequestHeaders(this.remote, path, bodyObj, { method })`（`path` 是不含 query 的 pathname），`tls:{ca}`，`rpc(method,payload,{ signal: opts.signal, idempotencyKey, fencingToken })`（`capability.ts` 归主代理后续小改透传 signal/签名给 H2RpcClient——EV 分支时 capability 是 W1-2 版，主代理合并后检查 capability.ts 的 H2RpcClient 构造处是否已带 `getAuthHeaders`/`tls`）。
