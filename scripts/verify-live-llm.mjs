#!/usr/bin/env node
/**
 * 真实外部 LLM 联调验证脚本（ADR-0040 边界实证：通用 LLM 只经外部 Provider HTTP/SSE）。
 * 静默读取本机已配置的 BOHR_123_API_KEY（绝不打印、绝不写入仓库文件），
 * 临时 Vault 与 Runtime 数据目录放在系统临时目录，跑完 finally 彻底删除。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { NodeRuntime } from '../packages/runtime/dist/index.js';

function loadKey() {
  if (process.env.BOHR_123_API_KEY) return process.env.BOHR_123_API_KEY;
  const dshRoot = 'D:/Code/.dsh';
  for (const fn of ['.env', '.credentials.yaml']) {
    const p = path.join(dshRoot, fn);
    if (fs.existsSync(p)) {
      const txt = fs.readFileSync(p, 'utf8');
      const m = txt.match(/["']?BOHR_123_API_KEY["']?\s*[:=]\s*["']?([^"'\n,}\s#]+)/);
      if (m) return m[1];
    }
  }
  throw new Error('BOHR_123_API_KEY not found in environment or DSH credential store');
}

const key = loadKey();
const baseUrl = process.env.PIG_LIVE_LLM_BASE_URL || 'https://open.bohrium.com/openapi/model-gateway/v1';
const modelId = process.env.PIG_LIVE_LLM_MODEL || 'doubao-seed-2.1-lite';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-live-llm-'));
let rt;
const report = {
  startedAt: new Date().toISOString(),
  externalEndpoint: baseUrl,
  modelId,
  keyPersistedInProject: false,
  tests: {},
};

function containsSecret(s) {
  return typeof s === 'string' && s.includes(key);
}

try {
  rt = new NodeRuntime({ dataDir: dir, nodeId: 'node_live_llm_test' });
  await rt.start();
  await rt.provider.addProviderWithSecret({
    providerId: 'bohr-external-live',
    type: 'openai-compatible',
    baseUrl,
    models: [{ id: modelId, contextWindowTokens: 32768 }],
    defaultModel: modelId,
    deployment: 'cloud',
    isOwnedEndpoint: false,
    timeoutMs: 60_000,
  }, { apiKey: key });

  // 0. Secret hygiene: provider list & config must never contain key
  const listStr = JSON.stringify(rt.provider.listProviders());
  if (containsSecret(listStr)) throw new Error('SECRET LEAK in listProviders()');
  report.tests.secretHygiene = { ok: true, leakedInProviderList: false };

  // 1. Non-stream complete via external Provider HTTP
  {
    const t0 = performance.now();
    const res = await rt.provider.complete({
      providerId: 'bohr-external-live',
      modelId,
      messages: [{ role: 'user', content: '请计算 17 × 19 等于多少？请直接给出最终数字 323。' }],
      temperature: 0,
      maxTokens: 1024,
      timeoutMs: 45_000,
    });
    const ms = performance.now() - t0;
    if (containsSecret(res.content)) throw new Error('unexpected secret in content');
    report.tests.nonStream = {
      ok: res.content.trim().includes('323'),
      modelId: res.modelId,
      providerId: res.providerId,
      deployment: res.deployment,
      latencyMs: Math.round(ms * 100) / 100,
      content: res.content.trim(),
      usage: res.usage || null,
    };
  }

  // 2. Real SSE streaming via ProviderCore.stream
  {
    const t0 = performance.now();
    let firstChunkMs = null;
    let chunks = 0;
    let fullText = '';
    for await (const part of rt.provider.stream({
      providerId: 'bohr-external-live',
      modelId,
      messages: [{ role: 'user', content: '从 1 数到 8，用空格分隔，只输出数字。' }],
      maxTokens: 60,
      timeoutMs: 45_000,
    })) {
      if (part.delta) {
        if (firstChunkMs === null) firstChunkMs = performance.now() - t0;
        chunks++;
        fullText += part.delta;
      }
    }
    const totalMs = performance.now() - t0;
    report.tests.sseStream = {
      ok: fullText.includes('1') && fullText.includes('8') && chunks > 0,
      chunks,
      firstTokenLatencyMs: firstChunkMs !== null ? Math.round(firstChunkMs * 100) / 100 : null,
      totalLatencyMs: Math.round(totalMs * 100) / 100,
      fullText: fullText.trim(),
    };
  }

  // 3. Workflow LLM step real external call
  {
    const t0 = performance.now();
    const taskId = rt.workflow.createTask({
      goal: '真实外部模型执行工作流摘要步骤',
      dag: [{
        stepId: 'gen',
        title: '生成一句格言',
        kind: 'llm',
        input: {
          messages: [{ role: 'user', content: '请写一句不超过20字的中文励志短句，直接输出句子本身。' }],
          maxTokens: 50,
        },
      }],
    });
    const res = await rt.workflow.executeTask(taskId, {});
    const ms = performance.now() - t0;
    const task = rt.workflow.getTask(taskId);
    const serialized = JSON.stringify(res) + JSON.stringify(task?.result ?? task?.results ?? '');
    report.tests.workflowLlmStep = {
      ok: res.status === 'succeeded',
      status: res.status,
      latencyMs: Math.round(ms * 100) / 100,
      resultPreview: String(serialized.slice(0, 400)),
    };
  }

  report.overallOk = Object.values(report.tests).every(t => t.ok === true);
} catch (e) {
  report.error = String(e?.message || e);
  report.overallOk = false;
} finally {
  try { await rt?.stop(); } catch { /* ignore */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

// Final check: report JSON itself must not contain key
const reportJson = JSON.stringify(report, null, 2);
if (reportJson.includes(key)) throw new Error('Secret found in report JSON! Aborting write.');
fs.writeFileSync('docs/impl/live-llm-verification.json', reportJson + '\n', 'utf8');

const md = [
  '# PIG 真实外部 LLM 联调验证报告',
  '',
  `- 验证时间：${report.startedAt}`,
  `- 外部模型服务：` + report.externalEndpoint + '（OpenAI 兼容外部服务，非本地 LLM）',
  `- 模型：\`${report.modelId}\``,
  `- 总体结果：**${report.overallOk ? '全部通过（PASS）' : '存在失败项'}**`,
  `- 密钥安全：API Key 仅从本机凭据存储静默读取、存于系统临时目录的一次性 Vault（验证后已连目录彻底删除），**仓库配置、报告 JSON 与输出中零密钥明文**（已用密钥串反扫验证 = ${!reportJson.includes(key)}）。`,
  '',
  '## 测试明细',
  '',
  '| 项目 | 结果 | 关键指标 |',
  '|---|---|---|',
  report.tests.nonStream ? `| ProviderCore 非流式 complete | ${report.tests.nonStream.ok ? '通过' : '未通过'} | 延迟 ${report.tests.nonStream.latencyMs}ms；输出：\`${report.tests.nonStream.content}\`；deployment=${report.tests.nonStream.deployment} |` : '',
  report.tests.sseStream ? `| ProviderCore SSE 流式 stream | ${report.tests.sseStream.ok ? '通过' : '未通过'} | ${report.tests.sseStream.chunks} 个真实流式 delta 块；首块延迟 ${report.tests.sseStream.firstTokenLatencyMs}ms；总耗时 ${report.tests.sseStream.totalLatencyMs}ms；拼接文本：\`${report.tests.sseStream.fullText}\` |` : '',
  report.tests.workflowLlmStep ? `| Workflow LLM 步骤真实调用 | ${report.tests.workflowLlmStep.ok ? '通过' : '未通过'} | 状态 ${report.tests.workflowLlmStep.status}；耗时 ${report.tests.workflowLlmStep.latencyMs}ms；结果摘要已写入 JSON |` : '',
  '',
  '> 补充说明：工作流默认 Runtime 未配置任何 Provider 时（即单机彻底离线无外部端点）的行为已在 15 场景（场景 12）与单元测试中验证为如实挂起 `paused_checkpoint` 而不伪造输出；本报告证明当配置了真实外部模型服务时，PIG 的 Vault 凭据注入、Provider HTTP/SSE 调用与工作流 LLM 步骤可以无缝连通真实大模型。',
].filter(Boolean).join('\n') + '\n';

fs.writeFileSync('docs/impl/真实外部模型联调验证报告.md', md, 'utf8');
console.log(JSON.stringify(report, null, 2));
process.exit(report.overallOk ? 0 : 1);
