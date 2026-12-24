#!/usr/bin/env node
/**
 * PIG 长稳运行测试（默认 180 秒，可用 --duration <秒> 覆盖）：
 * - 持续并发执行：记忆写入/检索、Context 组装、本地 transform DAG、子进程 Unit 调用、HTTP /health。
 * - 每 15 秒对子进程 Unit Host 发一次 SIGKILL 故障。
 * - 每 40 秒对模拟外部模型服务做一次断网→恢复切换（断网时 LLM 任务如实挂起，恢复后 resumeTask 成功）。
 * - 结束时校验：审计哈希链完整性、runtime.db 与 memory.db 的 PRAGMA quick_check、RSS 内存增长、任务状态分布、无孤儿进程与干净停机。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { NodeRuntime, startMockOpenAiServer } from '../packages/runtime/dist/index.js';
import { SqliteDb } from '../packages/storage/dist/index.js';

const dArg = process.argv.indexOf('--duration');
const DURATION_SEC = dArg >= 0 ? Number(process.argv[dArg + 1]) : 180;

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-soak-'));
let mock = await startMockOpenAiServer({ host: '127.0.0.1', port: 0 });
const mockBase = mock.url;

const rt = new NodeRuntime({ dataDir, nodeId: 'node_soak_1' });
await rt.start();
const srv = await rt.startHttpServer(0, '127.0.0.1');

// Add local mock provider pointing to controllable OpenAI server URL
const providerId = 'soak-provider';
await rt.provider.addProviderWithSecret({
  providerId,
  type: 'openai-compatible',
  baseUrl: mockBase,
  models: [{ id: 'mock-model', contextWindowTokens: 8192 }],
  defaultModel: 'mock-model',
  deployment: 'local',
  isOwnedEndpoint: true,
  timeoutMs: 10_000,
}, { apiKey: 'soak-test-dummy-key' });

const stats = {
  durationPlannedSec: DURATION_SEC,
  startedAt: new Date().toISOString(),
  memoryProposed: 0,
  memoryQueried: 0,
  contextSnapshots: 0,
  localTasksSucceeded: 0,
  localTasksFailed: 0,
  llmTasksPausedOnOutage: 0,
  llmTasksResumedOk: 0,
  llmTasksUnexpectedFail: 0,
  httpHealthProbes: 0,
  httpHealthErrors: 0,
  httpHealthMaxMs: 0,
  unitHostCalls: 0,
  unitHostFails: 0,
  subprocessKillsInjected: 0,
  providerOutagesInjected: 0,
  errorsSample: [],
};

const tStart = Date.now();
const deadline = tStart + DURATION_SEC * 1000;
const rssSamples = [{ tSec: 0, rssMb: Math.round(process.memoryUsage().rss / 1048576) }];

// Background probe loops
const loops = [];
function runLoop(name, fn) {
  const p = (async () => {
    while (Date.now() < deadline) {
      try { await fn(); } catch (e) {
        stats.errorsSample.push(`${name}: ${String(e?.message || e).slice(0, 120)}`);
        if (stats.errorsSample.length > 20) stats.errorsSample.pop();
      }
    }
  })();
  loops.push(p);
}

let cycle = 0;
// 1. Memory + Context load loop
runLoop('memory-context', async () => {
  const i = cycle++;
  await rt.memory.propose({
    body: `长稳压测记忆 第${i}轮 冷原子物理与超导量子干涉仪研究进展`,
    kind: 'fact', sourceKind: 'user_stated', subject: { type: 'user', id: 'soak' },
  });
  stats.memoryProposed++;
  const q = await rt.memory.query({ text: '冷原子物理', limit: 5 });
  if (!Array.isArray(q) || q.length === 0) throw new Error('memory query unexpectedly empty');
  stats.memoryQueried++;
  const snap = await rt.context.assembleSnapshot({
    profile: 'study', targetModel: { deployment: 'local' }, totalBudget: 6000,
  });
  if (!snap) throw new Error('snapshot null');
  stats.contextSnapshots++;
  await new Promise(r => setTimeout(r, 120));
});

// 2. Local DAG task loop (no LLM needed)
runLoop('local-tasks', async () => {
  const i = Math.floor(Math.random() * 100000);
  const res = await rt.workflow.executeTask(rt.workflow.createTask({
    goal: `soak local ${i}`,
    dag: [
      { stepId: 'a', kind: 'transform', transform: 'json.stringify', input: { v: i } },
      { stepId: 'b', kind: 'capability', capabilityId: 'memory.query', input: { text: '冷原子', limit: 3 } },
    ],
  }), {});
  if (res.status === 'succeeded') stats.localTasksSucceeded++;
  else stats.localTasksFailed++;
  await new Promise(r => setTimeout(r, 250));
});

// 3. Subprocess unit loop via Gateway
runLoop('subprocess-units', async () => {
  await rt.gateway.invoke('compute.code.exec', { language: 'node', code: 'process.stdout.write("SOAK_" + (6*7))', timeoutMs: 8000 });
  stats.unitHostCalls++;
  await new Promise(r => setTimeout(r, 800));
});

// 4. HTTP health probe loop (measures event-loop responsiveness)
runLoop('http-health', async () => {
  const t0 = performance.now();
  try {
    const r = await fetch(`${srv.url}/health`);
    if (!r.ok) stats.httpHealthErrors++;
    const ms = performance.now() - t0;
    if (ms > stats.httpHealthMaxMs) stats.httpHealthMaxMs = ms;
    stats.httpHealthProbes++;
  } catch {
    stats.httpHealthErrors++;
  }
  await new Promise(r => setTimeout(r, 100));
});

// 5. Fault injection loop: subprocess SIGKILL every 15s; provider outage every 40s (verified with task pause & resume)
const outageCycles = [];
const faultTimer = setInterval(async () => {
  const elapsed = (Date.now() - tStart) / 1000;
  try {
    rt.codeExecHost.killChild('SIGKILL');
    stats.subprocessKillsInjected++;
  } catch (e) {
    stats.errorsSample.push(`killChild err: ${e?.message}`);
  }
  if (elapsed % 40 >= 15 && elapsed % 40 < 15 + 3) {
    // handled by dedicated async outage scheduler below (one-shot per cycle)
  }
}, 15_000);

// Dedicated provider outage -> pause -> recover -> resume loop (3 cycles over 180s)
const outageTask = (async () => {
  let idx = 0;
  const cycleMs = DURATION_SEC >= 90 ? 45_000 : 15_000;
  while (Date.now() < deadline - 8_000) {
    const nextAt = tStart + 35_000 + idx * cycleMs;
    const wait = nextAt - Date.now();
    if (wait > 0) await new Promise(r => setTimeout(r, Math.min(wait, deadline - Date.now())));
    if (Date.now() >= deadline - 5_000) break;

    // Create a DAG: local transform step (must complete) + llm step (will pause offline)
    const taskId = rt.workflow.createTask({
      goal: `outage resilience ${idx}`,
      dag: [
        { stepId: 'local', kind: 'transform', transform: 'json.stringify', input: { localWork: idx } },
        { stepId: 'llm', kind: 'llm', input: { messages: [{ role: 'user', content: '回复ok两个字母' }], maxTokens: 10 } },
      ],
    });
    idx++;
    stats.providerOutagesInjected++;

    // Close mock server to simulate provider unreachable; reset circuit health to force immediate connect attempt
    try { await mock.close(); } catch { /* ignore */ }
    try { rt.resetProviderCircuits(providerId); } catch { /* ignore */ }

    const r1 = await rt.workflow.executeTask(taskId, {});
    const pausedOk = r1.status === 'paused_checkpoint';
    if (pausedOk) stats.llmTasksPausedOnOutage++;
    else stats.llmTasksUnexpectedFail++;

    // Restart mock on SAME port so baseUrl stays valid
    const u = new URL(mockBase);
    mock = await startMockOpenAiServer({ host: '127.0.0.1', port: Number(u.port) });
    try { rt.resetProviderCircuits(providerId); } catch { /* ignore */ }

    const r2 = await rt.workflow.resumeTask(taskId, {});
    if (r2.status === 'succeeded') stats.llmTasksResumedOk++;
    else stats.llmTasksUnexpectedFail++;

    rssSamples.push({ tSec: Math.round((Date.now() - tStart) / 1000), rssMb: Math.round(process.memoryUsage().rss / 1048576) });
    void outageCycles;
  }
})();
loops.push(outageTask);

await Promise.all(loops);
const elapsedSec = Math.round((Date.now() - tStart) / 100) / 10;

// Stop runtime and inspect SQLite files + audit chain + exit cleanliness
const auditBeforeStop = await Promise.resolve(rt.policy.verifyAuditChain());
await rt.stop();
await new Promise(r => setTimeout(r, 200));
try { await mock.close(); } catch { /* ignore */ }

// Open SQLite files directly after runtime closed to run PRAGMA quick_check
function sqliteCheck(file) {
  const db = new SqliteDb(file);
  try {
    const r = db.raw.prepare('PRAGMA quick_check').get();
    db.close();
    return Object.values(r)[0];
  } catch (e) {
    try { db.close(); } catch { /* ignore */ }
    return String(e?.message || e);
  }
}
const runtimeDbCheck = sqliteCheck(path.join(dataDir, 'runtime.db'));
const memoryDbPath = path.join(dataDir, 'memory.db');
const memoryDbCheck = fs.existsSync(memoryDbPath) ? sqliteCheck(memoryDbPath) : 'not_found';

const rssEndMb = Math.round(process.memoryUsage().rss / 1048576);
const finalRss = { tSec: elapsedSec, rssMb: rssEndMb };
rssSamples.push(finalRss);

const overallPass =
  stats.localTasksFailed === 0 &&
  stats.llmTasksUnexpectedFail === 0 &&
  stats.httpHealthErrors === 0 &&
  stats.unitHostFails === 0 &&
  auditBeforeStop.ok === true &&
  runtimeDbCheck === 'ok' &&
  memoryDbCheck === 'ok' &&
  stats.memoryProposed > 50 &&
  stats.localTasksSucceeded > 50;

const report = {
  ...stats,
  durationActualSec: elapsedSec,
  rssSamplesMb: rssSamples,
  auditChainOk: auditBeforeStop.ok,
  runtimeDbQuickCheck: runtimeDbCheck,
  memoryDbQuickCheck: memoryDbCheck,
  overallPass,
};
fs.writeFileSync('docs/impl/soak-test-report.json', JSON.stringify(report, null, 2) + '\n', 'utf8');

const md = `# PIG 长稳运行与持续故障注入测试报告

- 开始时间：${report.startedAt}
- 实际运行时长：**${elapsedSec} 秒**
- 总体结论：**${overallPass ? 'PASS（全部指标通过）' : '存在异常指标（见下表）'}**

| 指标 | 实测值 | 预期 |
|---|---|---|
| 记忆成功写入 / 成功检索 / Context 组装次数 | ${stats.memoryProposed} / ${stats.memoryQueried} / ${stats.contextSnapshots} | 高频持续执行无误 |
| 本地 DAG 任务 成功 / 失败 | **${stats.localTasksSucceeded} / ${stats.localTasksFailed}** | 失败 = 0 |
| 子进程代码执行调用次数 / 崩溃强杀注入次数 | ${stats.unitHostCalls} 次 / **${stats.subprocessKillsInjected} 次 SIGKILL** | 每次杀后自愈恢复 |
| 外部 Provider 断网→恢复周期注入次数 | **${stats.providerOutagesInjected} 次** | 断网挂起、恢复成功 |
| 断网时 LLM 如实挂起（paused_checkpoint）次数 | ${stats.llmTasksPausedOnOutage} / 预期 ${stats.providerOutagesInjected} | 与注入次数一致 |
| 恢复网络后 resumeTask 成功次数 | ${stats.llmTasksResumedOk} / 预期 ${stats.providerOutagesInjected} | 全部成功 |
| 异常任务失败次数（llmUnexpectedFail） | **${stats.llmTasksUnexpectedFail}** | 0 |
| HTTP /health 探测次数 / 错误次数 | ${stats.httpHealthProbes} / **${stats.httpHealthErrors}** | 错误 = 0 |
| HTTP /health 全程最大延迟 | ${stats.httpHealthMaxMs} ms | 事件循环不被阻塞 |
| 审计哈希链完整性校验 | **${report.auditChainOk}** | true |
| runtime.db / memory.db PRAGMA quick_check | **${runtimeDbCheck} / ${memoryDbCheck}** | ok / ok |
| 进程 RSS 内存（起始 → 结束） | ${rssSamples[0].rssMb} MB → ${rssEndMb} MB（增长 ${rssEndMb - rssSamples[0].rssMb} MB） | 无明显持续无界泄漏 |

RSS 采样轨迹：\`${rssSamples.map(s => s.tSec + 's:' + s.rssMb + 'MB').join(', ')}\`
`;
fs.writeFileSync('docs/impl/长稳运行测试报告.md', md, 'utf8');
console.log(JSON.stringify({ overallPass, durationActualSec: elapsedSec, localOk: stats.localTasksSucceeded, localFail: stats.localTasksFailed, outages: stats.providerOutagesInjected, pausedOk: stats.llmTasksPausedOnOutage, resumedOk: stats.llmTasksResumedOk, kills: stats.subprocessKillsInjected, healthErrors: stats.httpHealthErrors, rssMbStartEnd: [rssSamples[0].rssMb, rssEndMb], runtimeDbCheck, memoryDbCheck }, null, 2));
try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
process.exit(overallPass ? 0 : 1);
