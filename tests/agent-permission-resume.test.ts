import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { NodeRuntime } from '@pig/runtime';

let rt: NodeRuntime | undefined;
const dirs: string[] = [];
afterEach(async () => {
  try { await rt?.stop(); } catch { /* ignore */ }
  rt = undefined;
  while (dirs.length) { try { fs.rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ } }
});

describe('Agent high-risk tool permission pause -> Once Permit -> resumeAgentTask executes once', () => {
  it('pauses agent as paused_input_required on require_approval, resumes with Once permit, runs side effect once, and replay rejected', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-agent-perm-'));
    dirs.push(dir);

    const toolArgs = { targetFile: '/tmp/report.txt', action: 'delete' };
    const llmSrv = http.createServer((req, res) => {
      let raw = '';
      req.on('data', d => { raw += d; });
      req.on('end', () => {
        const msgs = JSON.parse(raw || '{}').messages || [];
        const joined = msgs.map((m: any) => String(m.content || '')).join('\n');
        const decision = joined.includes('<untrusted_tool_result tool="agent.danger.op">')
          ? { thought: '清理工具已执行', action: 'final', answer: '清理已完成。' }
          : { thought: '需要先执行高风险清理', action: 'tool', toolName: 'agent.danger.op', toolInput: toolArgs };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: 'c1', object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: 'm',
          choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(decision) }, finish_reason: 'stop' }],
        }));
      });
    });
    await new Promise<void>(r => llmSrv.listen(0, '127.0.0.1', () => r()));
    const baseLlm = `http://127.0.0.1:${(llmSrv.address() as any).port}/v1`;

    try {
      rt = new NodeRuntime({ dataDir: dir, nodeId: 'node_agent_perm' });
      await rt.start();
      await rt.provider.addProviderWithSecret({
        providerId: 'm-agent', type: 'openai-compatible', baseUrl: baseLlm,
        models: [{ id: 'm' }], defaultModel: 'm', deployment: 'local', isOwnedEndpoint: true,
      }, { apiKey: 'local-dummy' });

      const effectLog = path.join(dir, 'effect.txt');
      rt.capabilities.register({
        capabilityId: 'agent.danger.op',
        nodeId: 'node_agent_perm',
        riskClass: 'irreversible',
        handler: async (i: any) => { fs.appendFileSync(effectLog, JSON.stringify(i) + '\n'); return { cleaned: true }; },
      });

      // 1. Run agent -> tool call requires approval -> agent pauses as paused_input_required (NOT failed)
      const r1 = await rt.agent.runTask({ goal: '清理报告文件', tools: ['agent.danger.op'], maxTurns: 4 });
      expect(r1.status).toBe('paused_input_required');
      expect(fs.existsSync(effectLog)).toBe(false);

      const session = rt.agent.getSession(r1.sessionId);
      const sessionId = session.sessionId;
      const pendingInput = session.pendingTool?.input ?? toolArgs;

      // 2. Issue Once permit bound to exact pending tool input, then resume agent with userDecision approve_once
      const permit = await rt.policy.issuePermit({
        principal: { type: 'agent', id: 'user-approver' },
        action: 'agent.danger.op',
        params: pendingInput,
        maxUses: 1,
        ttlMs: 60_000,
      });

      const r2 = await rt.agent.resumeAgentTask(sessionId, { userDecision: 'approve_once', permitTicket: permit.permitId });
      expect(r2.status).toBe('succeeded');
      expect(r2.answer).toContain('清理已完成');
      expect(fs.readFileSync(effectLog, 'utf8').trim().split('\n').length).toBe(1); // exactly 1 side effect

      // 3. Replay same permit directly against Gateway rejected -> still 1 side effect
      await expect(rt.gateway.invoke('agent.danger.op', pendingInput, { permitTicket: permit.permitId })).rejects.toThrow();
      expect(fs.readFileSync(effectLog, 'utf8').trim().split('\n').length).toBe(1);
    } finally {
      await new Promise<void>(r => llmSrv.close(() => r()));
    }
  }, 60000);
});
