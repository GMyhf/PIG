import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { NodeRuntime } from '@pig/runtime';

const dirs: string[] = [];
let rt: NodeRuntime | undefined;
afterEach(async () => {
  try { await rt?.stop(); } catch { /* ignore */ }
  rt = undefined;
  while (dirs.length) { try { fs.rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ } }
});

describe('Agent loop + Experience memory five-guardrails + Skill index cards over real Runtime', () => {
  it('AgentCore drives real subprocess tool via Gateway using LLM JSON over HTTP, then stores provisional experience memory', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-agent-e2e-'));
    dirs.push(dir);

    const receivedPrompts: string[] = [];
    let llmHttpCalls = 0;
    // Local OpenAI-compatible LLM server returning JSON decisions (markdown fenced to test JSON extractor)
    const llmSrv = http.createServer((req, res) => {
      let raw = '';
      req.on('data', d => { raw += d; });
      req.on('end', () => {
        llmHttpCalls++;
        const parsed = JSON.parse(raw || '{}');
        const msgs = Array.isArray(parsed.messages) ? parsed.messages : [];
        const joined = msgs.map((m: any) => String(m.content ?? '')).join('\n');
        receivedPrompts.push(joined);

        let decision: Record<string, unknown>;
        if (joined.includes('<untrusted_tool_result tool="compute.code.exec">')) {
          decision = {
            thought: '子进程计算已返回42，可以给出最终结论',
            action: 'final',
            answer: '通过独立子进程真实计算确认，6×7 等于 42。',
            memoryNote: '数值乘法题可优先调用 compute.code.exec 做精确验证，避免心算偏差',
          };
        } else {
          decision = {
            thought: '先调用本地代码执行能力计算 6×7',
            action: 'tool',
            toolName: 'compute.code.exec',
            toolInput: { language: 'node', code: 'console.log(String(6 * 7))', timeoutMs: 8000 },
          };
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: 'chatcmpl-agent', object: 'chat.completion', created: Math.floor(Date.now() / 1000),
          model: 'agent-mock-model',
          choices: [{ index: 0, message: { role: 'assistant', content: '```json\n' + JSON.stringify(decision) + '\n```' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 20, completion_tokens: 20, total_tokens: 40 },
        }));
      });
    });
    await new Promise<void>(r => llmSrv.listen(0, '127.0.0.1', () => r()));
    const llmBase = `http://127.0.0.1:${(llmSrv.address() as any).port}/v1`;

    try {
      rt = new NodeRuntime({ dataDir: dir, nodeId: 'node_agent_e2e' });
      await rt.start();
      await rt.provider.addProviderWithSecret({
        providerId: 'local-agent-model',
        type: 'openai-compatible',
        baseUrl: llmBase,
        models: [{ id: 'agent-mock-model', contextWindowTokens: 8192 }],
        defaultModel: 'agent-mock-model',
        deployment: 'local',
        isOwnedEndpoint: true,
        timeoutMs: 30_000,
      }, { apiKey: 'local-agent-dummy' });

      const res = await rt.agent.runTask({
        goal: '请用工具精确计算 6×7 并回答',
        tools: ['compute.code.exec'],
        maxTurns: 5,
      });
      expect(res.status).toBe('succeeded');
      expect(res.toolCalls).toBe(1);
      expect(res.answer).toContain('42');
      expect(llmHttpCalls).toBeGreaterThanOrEqual(2);

      // Verify second LLM call received the untrusted-wrapped subprocess observation
      const obsPrompt = receivedPrompts.find(p => p.includes('<untrusted_tool_result tool="compute.code.exec">'));
      expect(obsPrompt).toBeTruthy();
      expect(obsPrompt).toContain('42');

      // Verify experience memory stored as inferred/provisional experience (five-guardrail), NOT in memory_core slot
      expect(res.memoryIds.length).toBeGreaterThanOrEqual(1);
      const expId = res.memoryIds[0];
      const items = await rt.memory.query({ text: '数值乘法 验证', limit: 10, includeDormant: true });
      const found = items.find((m: any) => m.memoryId === expId) ?? (await Promise.resolve((rt.memory as any).getMemory?.(expId)));
      expect(found).toBeTruthy();
      expect(found.maturity).toBe('provisional');
      expect(found.kind).toBe('experience');
      expect(found.sourceKind).toBe('inferred');

      const coreSlot = await rt.memory.query({ slot: 'memory_core', limit: 50 });
      expect(coreSlot.some((m: any) => m.memoryId === expId)).toBe(false);
    } finally {
      await new Promise<void>(r => llmSrv.close(() => r()));
    }
  }, 90000);

  it('Skill index cards persist, retrieve by keyword and record outcome stats without mixing general memory RRF', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-skill-e2e-'));
    dirs.push(dir);
    rt = new NodeRuntime({ dataDir: dir, nodeId: 'node_skill_e2e' });
    await rt.start();

    const card = await Promise.resolve(rt.memory.recordSkillIndexCard({
      skillId: 'skill.physics.bose_gas',
      name: '玻色气体临界温度估算',
      description: '给定原子数密度与散射长度，估算理想玻色气体 BEC 转变温度',
      whenToUse: '冷原子 BEC 相变温度估算、统计物理课堂练习',
      tags: ['冷原子', 'BEC', '统计物理'],
      inputSummary: '原子数密度 n、质量 m',
      outputSummary: '临界温度 T_c',
      version: '1.0.0',
      draft: true,
    } as any));
    expect(card.skillId).toBe('skill.physics.bose_gas');

    const cands = await Promise.resolve(rt.memory.skillListCandidates({ keywords: ['BEC', '冷原子'], limit: 5 }));
    const list = Array.isArray(cands) ? cands : [];
    expect(list.some((c: any) => c.skillId === 'skill.physics.bose_gas')).toBe(true);

    const updated = await Promise.resolve(rt.memory.recordSkillOutcome(card.skillId, true));
    expect(updated).toBeTruthy();
    const got = rt.memory.getSkillCard(card.skillId);
    expect(got?.skillId).toBe(card.skillId);
  });
});
