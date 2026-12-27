import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PigException } from '@pig/contract';
import { AgentCore } from '@pig/agent-core';

const tmpDirs: string[] = [];
const instances: AgentCore[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-agent-test-'));
  tmpDirs.push(dir);
  return dir;
}

function track(core: AgentCore): AgentCore {
  instances.push(core);
  return core;
}

afterEach(() => {
  while (instances.length) {
    try {
      instances.pop()!.close();
    } catch {
      // ignore
    }
  }
  while (tmpDirs.length) {
    try {
      fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe('AgentCore', () => {
  it('pauses with checkpoint when LLM is unavailable and resumes across instances to real completion', async () => {
    const dataDir = makeTmpDir();
    const providerState = { available: false, calls: 0, onlineStep: 0, lastMessages: [] as any[] };
    const provider = {
      complete: async (req: any) => {
        providerState.calls++;
        providerState.lastMessages = req.messages;
        if (!providerState.available) {
          throw new PigException('PIG_CAPABILITY_UNAVAILABLE', 'no external model endpoint configured');
        }
        providerState.onlineStep++;
        if (providerState.onlineStep === 1) {
          return {
            content: '```json\n{"thought":"需要计算","action":"tool","toolName":"calc.echo","toolInput":{"x":2}}\n```',
          };
        }
        const obs = req.messages[req.messages.length - 1].content as string;
        expect(obs).toContain('<untrusted_tool_result');
        return { content: '{"thought":"已得到工具结果","action":"final","answer":"答案是42","memoryNote":"echo 工具返回 42"}' };
      },
    };
    const gatewayCalls: any[] = [];
    const gateway = {
      invoke: async (capabilityId: string, input: any) => {
        gatewayCalls.push({ capabilityId, input });
        return { value: input.x, result: 42 };
      },
    };
    const memoryNotes: any[] = [];
    const memory = {
      propose: async (c: any) => {
        memoryNotes.push(c);
        expect(c.sourceKind).toBe('inferred');
        expect(c.maturity).toBe('provisional');
        expect(c.kind).toBe('experience');
        return { memoryId: 'mem_exp_1' };
      },
    };

    const core1 = track(new AgentCore({ nodeId: 'node_test', dataDir, gateway, provider, memory }));
    const runRes = await core1.runTask({
      goal: '计算 6*7 并告诉我答案',
      tools: ['calc.echo'],
      maxTurns: 6,
    });
    expect(runRes.status).toBe('paused_checkpoint');
    expect(runRes.deferredReason).toBe('no_available_model_provider');
    expect((runRes as any).answer).toBeUndefined();
    expect(gatewayCalls.length).toBe(0);
    const sessionId = runRes.sessionId;
    expect(core1.getSession(sessionId).status).toBe('paused_checkpoint');
    core1.close();

    // Model service comes back online; resume from a fresh instance reading agent.db on disk.
    providerState.available = true;
    const core2 = track(new AgentCore({ nodeId: 'node_test', dataDir, gateway, provider, memory }));
    const persistedBefore = core2.getSession(sessionId);
    expect(persistedBefore.status).toBe('paused_checkpoint');

    const resumed = await core2.resumeAgentTask(sessionId);
    expect(resumed.status).toBe('succeeded');
    expect((resumed as any).answer).toBe('答案是42');
    expect((resumed as any).memoryIds).toContain('mem_exp_1');
    expect(gatewayCalls.length).toBe(1);
    expect(gatewayCalls[0]).toEqual({ capabilityId: 'calc.echo', input: { x: 2 } });
    expect(memoryNotes.length).toBeGreaterThanOrEqual(1);
    core2.close();

    const core3 = track(new AgentCore({ nodeId: 'node_test', dataDir, gateway, provider }));
    const finalSession = core3.getSession(sessionId);
    expect(finalSession.status).toBe('succeeded');
    expect(finalSession.answer).toBe('答案是42');
    expect(finalSession.history.length).toBeGreaterThanOrEqual(4);
  });

  it('pauses immediately when no provider is configured (never fabricates an answer)', async () => {
    const dataDir = makeTmpDir();
    const core = track(new AgentCore({ nodeId: 'n1', dataDir, gateway: { invoke: async () => ({}) } }));
    const res = await core.runTask({ goal: '无模型时的问题' });
    expect(res.status).toBe('paused_checkpoint');
    expect(res.deferredReason).toBe('no_available_model_provider');
    expect(core.getSession(res.sessionId).answer).toBeUndefined();
  });

  it('suspends on require_approval PIG_FORBIDDEN and resumes with permitTicket', async () => {
    const dataDir = makeTmpDir();
    let gatewayAttempts = 0;
    const gatewayOpts: any[] = [];
    const gateway = {
      invoke: async (_cap: string, _input: any, opts: any) => {
        gatewayAttempts++;
        gatewayOpts.push(opts);
        if (gatewayAttempts === 1) {
          throw new PigException('PIG_FORBIDDEN', 'requires user approval', {
            details: {
              decision: 'require_approval',
              permissionRequest: { capability: 'fs.write', target: '/tmp/a.txt', summary: '写入文件' },
            },
          });
        }
        return { written: true, path: '/tmp/a.txt' };
      },
    };
    let llmTurn = 0;
    const provider = {
      complete: async () => {
        llmTurn++;
        if (llmTurn === 1) {
          return { content: '{"action":"tool","toolName":"fs.write","toolInput":{"text":"hi"}}' };
        }
        return { content: '{"action":"final","answer":"文件已写入完成"}' };
      },
    };

    const core1 = track(new AgentCore({ nodeId: 'n1', dataDir, gateway, provider }));
    // Explicit write tool whitelist: unspecified tools now default to a read-only safe set.
    const paused = await core1.runTask({ goal: '写入文件', tools: ['fs.write'] });
    expect(paused.status).toBe('paused_input_required');
    expect(paused.interruptId).toBeTruthy();
    expect(paused.permissionRequest).toBeTruthy();
    expect(core1.getSession(paused.sessionId).status).toBe('paused_input_required');
    core1.close();

    const core2 = track(new AgentCore({ nodeId: 'n1', dataDir, gateway, provider }));
    const resumed = await core2.resumeAgentTask(paused.sessionId, {
      userDecision: 'approve_once',
      permitTicket: 'permit_test',
    });
    expect(resumed.status).toBe('succeeded');
    expect((resumed as any).answer).toBe('文件已写入完成');
    expect(gatewayAttempts).toBe(2);
    expect(gatewayOpts[1].permitTicket).toBe('permit_test');
  });

  it('enforces tool whitelist without calling gateway and saves memory on remember action', async () => {
    const dataDir = makeTmpDir();
    const invoked: string[] = [];
    const gateway = {
      invoke: async (cap: string) => {
        invoked.push(cap);
        return { ok: true };
      },
    };
    const steps = [
      '{"action":"tool","toolName":"unlisted.tool","toolInput":{}}',
      '{"action":"remember","memoryNote":"白名单外工具被拒绝，改用允许工具"}',
      '{"action":"tool","toolName":"allowed.tool","toolInput":{"a":1}}',
      '{"action":"final","answer":"完成"}',
    ];
    let i = 0;
    const provider = {
      complete: async () => ({ content: steps[Math.min(i++, steps.length - 1)]! }),
    };
    const proposed: any[] = [];
    const memory = {
      propose: async (c: any) => {
        proposed.push(c);
        return { memoryId: `m_${proposed.length}` };
      },
    };
    const core = track(new AgentCore({ nodeId: 'n1', dataDir, gateway, provider, memory }));
    const res = await core.runTask({ goal: '测试白名单', tools: ['allowed.tool'] });
    expect(res.status).toBe('succeeded');
    expect(invoked).toEqual(['allowed.tool']);
    expect(proposed[0].body).toContain('白名单外工具');
  });

  it('returns max_turns_reached checkpoint preserving history for continuation', async () => {
    const dataDir = makeTmpDir();
    const provider = {
      complete: async () => ({ content: '{"action":"tool","toolName":"loop.tool","toolInput":{}}' }),
    };
    const gateway = { invoke: async () => ({ tick: true }) };
    const core = track(new AgentCore({ nodeId: 'n1', dataDir, gateway, provider }));
    const res = await core.runTask({ goal: '一直调用工具', maxTurns: 2 });
    expect(res.status).toBe('paused_checkpoint');
    expect(res.reason).toBe('max_turns_reached');
    expect(res.turns).toBe(2);
    expect(core.getSession(res.sessionId).status).toBe('paused_checkpoint');
  });
});
