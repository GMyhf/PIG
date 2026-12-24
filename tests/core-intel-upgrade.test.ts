import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteDb } from '@pig/storage';
import { DataCore } from '@pig/data-core';
import { MemoryCore } from '@pig/memory-core';
import { AgentCore } from '@pig/agent-core';
import { ChatCore, OFFICIAL_PERSONAS } from '../packages/runtime/src/chat-core.js';
import { AnalysisCore } from '../packages/runtime/src/analysis-core.js';
import { MemoryExtractor } from '../packages/runtime/src/memory-extractor.js';

export const TEST_FIXTURE_META = { deliveryClass: 'test_fixture' as const };

const tmpDirs: string[] = [];
const cleanups: Array<() => void | Promise<void>> = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pig-intel-${prefix}-`));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    try { await fn(); } catch { /* ignore */ }
  }
  while (tmpDirs.length) {
    try { fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function trackDb(db: SqliteDb): SqliteDb {
  cleanups.push(() => db.close());
  return db;
}

describe('ChatCore 真实多轮对话与人格/DataCore 一致性', () => {
  it('传递 system_prompt 与多轮 user/assistant 历史给 provider，persona 不被清空，消息落 DataCore，支持多模态与事件', async () => {
    const dir = makeTmpDir('chat');
    const dataCore = new DataCore({ dir: path.join(dir, 'data'), nodeId: 'node_chat_test', defaultPrincipal: 'chat-core' });
    cleanups.push(() => dataCore.close());
    const db = trackDb(new SqliteDb(path.join(dir, 'chat.db')));

    const published: any[] = [];
    const events = { publish: (e: any) => { published.push(e); } };
    const memCalls: any[] = [];
    const memory = {
      query: async (q: any) => {
        memCalls.push(q);
        return [
          { memoryId: 'mem_coffee', body: '用户喜欢喝手冲咖啡', maturity: 'provisional', sourceKind: 'inferred', confidence: 0.8 },
          { memoryId: 'mem_name', body: '用户笔名是阿明', maturity: 'confirmed', sourceKind: 'user_stated', confidence: 1 },
        ];
      },
    };

    const calls: any[] = [];
    let replyIdx = 0;
    const fakeProvider = {
      deliveryClass: 'test_fixture',
      supportsVision: false,
      complete: async (req: any) => {
        calls.push(req);
        replyIdx++;
        return { content: `第${replyIdx}轮回复：收到啦`, modelId: 'fake-model-1', providerId: 'fake-prov', usage: { total_tokens: 42 } };
      },
    };

    const chat = new ChatCore({ db, dataCore, events, provider: fakeProvider, memory, extractEveryMessages: 4 });
    cleanups.push(() => chat.close());

    const threadId = chat.createThread({ title: '我的线程', personaId: 'companion' });
    chat.setPersona(threadId, 'custom_pig', '自定义人格提示：你是温柔的机械小猪，说话带一点暖意。');

    const r1 = await chat.chat({ threadId, text: '我叫阿明，今天有点焦虑', model: 'fake-model-1', dataFlow: 'owned_nodes_only', caller: { principalId: 'u1' } });
    expect(r1.reply).toBe('第1轮回复：收到啦');
    expect(r1.historyUsed).toBe(0);
    expect(r1.model).toBe('fake-model-1');
    expect(r1.providerId).toBe('fake-prov');
    expect(r1.usage).toEqual({ total_tokens: 42 });
    expect(r1.emotionTone).toBe('温柔安抚');
    expect(r1.memoryRefs).toEqual(expect.arrayContaining(['mem_coffee', 'mem_name']));

    // 再次 createThread 不得清空 system_prompt（禁止 INSERT OR REPLACE bug）
    chat.createThread({ threadId, title: '改个标题', personaId: 'companion' });
    const listed = chat.listThreads(10).find(t => t.threadId === threadId)!;
    expect(listed.systemPrompt).toBe('自定义人格提示：你是温柔的机械小猪，说话带一点暖意。');
    expect(listed.title).toBe('改个标题');

    const r2 = await chat.chat({ threadId, text: '你还记得我叫什么吗？' });
    expect(r2.historyUsed).toBe(2);
    expect(r2.memoryRefs).toContain('mem_coffee');

    expect(calls.length).toBe(2);
    expect(calls[0].dataFlow).toBe('owned_nodes_only');
    const secondMsgs = calls[1].messages;
    expect(secondMsgs[0].role).toBe('system');
    expect(secondMsgs[0].content).toContain('自定义人格提示：你是温柔的机械小猪');
    expect(secondMsgs[0].content).toContain('[未确认假设] 用户喜欢喝手冲咖啡');
    expect(secondMsgs.slice(1).map((m: any) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(secondMsgs[1]).toEqual({ role: 'user', content: '我叫阿明，今天有点焦虑' });
    expect(secondMsgs[2]).toEqual({ role: 'assistant', content: '第1轮回复：收到啦' });
    expect(secondMsgs[3]).toEqual({ role: 'user', content: '你还记得我叫什么吗？' });

    // 用户与助手消息都经 appendMessage 落 chat_messages + DataCore，且读取一致
    const hist = chat.getHistory(threadId, 50);
    expect(hist.length).toBe(4);
    expect(hist.map(h => h.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    for (const m of hist) {
      expect(m.objectRef).toBeTruthy();
      expect(String(m.objectRef)).toContain('@sha256:');
      const obj = dataCore.readObject(String(m.objectRef), { verifyAcl: false });
      const payload = JSON.parse(Buffer.from(obj.data!).toString('utf8'));
      expect(payload.threadId).toBe(threadId);
      expect(payload.messages[0].content).toBe(m.content);
    }

    const types = published.map(e => e.type);
    expect(types.filter(t => t === 'ai.pig.chat.message').length).toBe(4);
    expect(types).toContain('ai.pig.chat.extract_due'); // 4 条阈值触发

    // 不支持多模态时如实退回文本并标注
    const fb = await chat.chat({ threadId, text: '看这张图', images: ['aGVsbG8gd29ybGQ='] });
    expect(fb.imagesFallback).toBe(true);
    const fbLast = calls[calls.length - 1].messages.at(-1);
    expect(typeof fbLast.content).toBe('string');
    expect(fbLast.content).toContain('未确认支持多模态图像输入');

    // 支持多模态时按 OpenAI image_url content 数组透传给 ProviderCore.complete
    const visionProvider = {
      deliveryClass: 'test_fixture',
      supportsVision: true,
      lastReq: null as any,
      complete: async (req: any) => { visionProvider.lastReq = req; return { content: '这是一张测试图片', modelId: 'vl-1' }; },
    };
    chat.setProvider(visionProvider);
    const vr = await chat.chat({ threadId, text: '图里有什么？', images: ['data:image/png;base64,AAAA'] });
    expect(vr.reply).toBe('这是一张测试图片');
    const vLast = visionProvider.lastReq.messages.at(-1);
    expect(Array.isArray(vLast.content)).toBe(true);
    expect(vLast.content[0]).toEqual({ type: 'text', text: '图里有什么？' });
    expect(vLast.content[1]).toEqual({ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } });

    // 列表/清空线程与官方人格预设
    expect(OFFICIAL_PERSONAS.companion && OFFICIAL_PERSONAS.rigorous && OFFICIAL_PERSONAS.concise).toBeTruthy();
    expect(chat.getThreadMessages(threadId).length).toBeGreaterThan(0);
    const cleared = chat.clearThread(threadId);
    expect(cleared.ok).toBe(true);
    expect(chat.getHistory(threadId).length).toBe(0);
  });

  it('未注入可用 provider 时 chat 如实抛错而不伪造回复', async () => {
    const db = trackDb(new SqliteDb(':memory:'));
    const chat = new ChatCore({ db });
    await expect(chat.chat({ text: '你好' })).rejects.toThrow(/Provider/);
  });
});

describe('AnalysisCore decomposeTask LLM 校验与确定性拆解', () => {
  it('LLM 合法 JSON 通过 Zod 与拓扑校验返回 source=llm 并附每步 computeProfile', async () => {
    const seenReqs: any[] = [];
    const provider = {
      deliveryClass: 'test_fixture',
      complete: async (req: any) => {
        seenReqs.push(req);
        return {
          content:
            '```json\n{"goal":"调研并出报告","rationale":"先检索再分析后审批发送","steps":[' +
            '{"id":"s1","title":"检索文献","kind":"capability","capabilityId":"web.search","dependsOn":[],"sideEffectClass":"none"},' +
            '{"id":"s2","title":"总结要点","kind":"llm","dependsOn":["s1"],"sideEffectClass":"none"},' +
            '{"id":"s3","title":"人工审批后发送报告","kind":"approval","dependsOn":["s2"],"sideEffectClass":"side_effect"}]} \n```',
        };
      },
    };
    const core = new AnalysisCore({ provider });
    const res = await core.decomposeTask({ text: '调研固态电池并出一份报告', allowLlm: true, availableCapabilities: ['web.search'] });
    expect(res.source).toBe('llm');
    expect(res.goal).toBe('调研并出报告');
    expect(res.steps.length).toBe(3);
    expect(res.steps[1]!.dependsOn).toEqual(['s1']);
    expect(res.steps[2]!.kind).toBe('approval');
    for (const s of res.steps) {
      expect(s.computeProfile).toBeTruthy();
      expect(s.computeProfile.computeClass).toBeTruthy();
      expect(typeof s.sideEffectClass).toBe('string');
    }
    expect(seenReqs[0].maxTokens).toBe(1200);
    expect(seenReqs[0].temperature).toBe(0.1);
  });

  it('LLM 输出环依赖、缺失引用或非法 kind 时回退确定性拆解且结果无环', async () => {
    for (const bad of [
      '{"goal":"g","rationale":"","steps":[{"id":"a","title":"甲","kind":"llm","dependsOn":["b"],"sideEffectClass":"none"},{"id":"b","title":"乙","kind":"llm","dependsOn":["a"],"sideEffectClass":"none"}]}',
      '{"goal":"g","steps":[{"id":"a","title":"甲","kind":"llm","dependsOn":["ghost"],"sideEffectClass":"none"}]}',
      '{"goal":"g","steps":[{"id":"a","title":"甲","kind":"destroy_world","dependsOn":[],"sideEffectClass":"none"}]}',
    ]) {
      const provider = { deliveryClass: 'test_fixture', complete: async () => ({ content: bad }) };
      const core = new AnalysisCore({ provider });
      const res = await core.decomposeTask({ text: '先搜索资料；然后分析数据；最后写入报告' });
      expect(res.source).toBe('deterministic');
      expect(res.steps.length).toBeGreaterThanOrEqual(3);
      const ids = new Set(res.steps.map(s => s.id));
      for (const s of res.steps) {
        for (const d of s.dependsOn) expect(ids.has(d)).toBe(true);
        expect(s.computeProfile).toBeTruthy();
      }
    }
  });

  it('确定性拆解识别分隔符、串行链与并行独立项、审批与 side_effect', async () => {
    const core = new AnalysisCore();
    const res = await core.decomposeTask({
      text: '1. 搜索固态电池文献；然后 2. 分析实验数据；同时 3. 整理参考文献；4. 提交人工审批并发送邮件给导师',
      allowLlm: false,
    });
    expect(res.source).toBe('deterministic');
    expect(res.steps.length).toBe(4);
    expect(res.steps[0]!.dependsOn).toEqual([]);
    expect(res.steps[1]!.dependsOn).toEqual(['s1']);
    expect(res.steps[2]!.dependsOn).toEqual([]); // 并行独立项
    expect(res.steps[3]!.dependsOn).toEqual(['s3']);
    expect(res.steps[3]!.kind).toBe('approval');
    expect(res.steps[3]!.sideEffectClass).toBe('side_effect');
    expect(res.computeProfile).toBeTruthy();

    // 向后兼容 analyzeRequirement
    const prof = await core.analyzeRequirement('本地转写会议录音并做向量嵌入', { allowLlm: false });
    expect(prof.computeClass).toBe('npu_opt');
  });
});

describe('AgentCore 角色 CRUD、角色执行与真实子 Agent 委派', () => {
  it('内置与自定义角色持久化；runTask 使用角色 prompt/model/工具白名单/maxTurns', async () => {
    const dir = makeTmpDir('agent-roles');
    const db = trackDb(new SqliteDb(path.join(dir, 'agent.db')));
    const calls: any[] = [];
    const provider = {
      deliveryClass: 'test_fixture',
      complete: async (req: any) => {
        calls.push(req);
        return { content: '{"action":"final","answer":"角色完成"}' };
      },
    };
    const core = new AgentCore({ nodeId: 'n1', db, gateway: { invoke: async () => ({}) }, provider });
    cleanups.push(() => core.close());

    const builtinIds = core.listRoles().map(r => r.roleId);
    expect(builtinIds).toEqual(expect.arrayContaining(['planner', 'researcher', 'coder']));

    core.upsertRole({
      roleId: 'scientist_x',
      name: '定制科学家',
      systemPrompt: '你是独一无二的超导定制角色 SCIENTIST_X_PROMPT',
      model: 'model-role-x',
      tools: ['web.search'],
      maxTurns: 4,
    });
    expect(core.getRole('scientist_x')!.model).toBe('model-role-x');

    const res = await core.runTask({ goal: '用角色身份回答', roleId: 'scientist_x', agentId: 'agent-007' });
    expect(res.status).toBe('succeeded');
    expect(calls.length).toBe(1);
    expect(calls[0].messages[0].content).toContain('SCIENTIST_X_PROMPT');
    expect(calls[0].messages[0].content).toContain('web.search');
    expect(calls[0].modelId).toBe('model-role-x');

    // role 持久化在 session 上，跨实例可读
    const core2 = new AgentCore({ nodeId: 'n1', db, gateway: { invoke: async () => ({}) }, provider });
    expect(core2.getSession(res.sessionId).roleId).toBe('scientist_x');

    core.upsertRole({ roleId: 'tmp_role', systemPrompt: '临时角色' });
    expect(core.removeRole('tmp_role')).toBe(true);
    expect(core.getRole('tmp_role')).toBeNull();
  });

  it('runTask 角色工具白名单拦截白名单外工具（不调用 gateway）', async () => {
    const dir = makeTmpDir('agent-wl');
    const db = trackDb(new SqliteDb(path.join(dir, 'agent.db')));
    const invoked: string[] = [];
    let turn = 0;
    const provider = {
      deliveryClass: 'test_fixture',
      complete: async () => {
        turn++;
        return {
          content: turn === 1
            ? '{"action":"tool","toolName":"fs.delete","toolInput":{}}'
            : '{"action":"final","answer":"改走安全方案"}',
        };
      },
    };
    const core = new AgentCore({
      nodeId: 'n1',
      db,
      gateway: { invoke: async (cap: string) => { invoked.push(cap); return {}; } },
      provider,
    });
    cleanups.push(() => core.close());
    core.upsertRole({ roleId: 'safe_researcher', systemPrompt: '只读研究员', tools: ['web.search'], maxTurns: 5 });
    const res = await core.runTask({ goal: '只读任务', roleId: 'safe_researcher' });
    expect(res.status).toBe('succeeded');
    expect(invoked).toEqual([]);
  });

  it('真实 delegate 子 Agent 调用：角色 prompt、工具调用、委派审计落库、untrusted 观测回父 Agent 与记忆稳定 subject', async () => {
    const dir = makeTmpDir('agent-delegate');
    const db = trackDb(new SqliteDb(path.join(dir, 'agent.db')));
    const parentSystemSeen: string[] = [];
    const childSystemSeen: string[] = [];
    let parentTurn = 0;
    let childTurn = 0;
    let childSessionIdSeen = '';

    const provider = {
      deliveryClass: 'test_fixture',
      complete: async (req: any) => {
        const sys = String(req.messages[0].content);
        if (sys.includes('CUSTOM_RESEARCHER_PROMPT')) {
          childSystemSeen.push(sys);
          childTurn++;
          if (childTurn === 1) {
            return { content: '{"thought":"去检索","action":"tool","toolName":"web.search","toolInput":{"q":"固态电池"}}' };
          }
          const last = String(req.messages.at(-1).content);
          expect(last).toContain('<untrusted_tool_result');
          return { content: '{"thought":"检索完成","action":"final","answer":"子Agent检索结论：硫化物固态电解质"}' };
        }
        parentSystemSeen.push(sys);
        parentTurn++;
        if (parentTurn === 1) {
          return { content: '{"thought":"委派给研究员","action":"delegate","roleId":"researcher","goal":"检索固态电池最新路线"}' };
        }
        const obs = String(req.messages.at(-1).content);
        expect(obs).toContain('<untrusted_tool_result');
        expect(obs).toContain('子Agent检索结论：硫化物固态电解质');
        expect(obs).toContain('sessionId');
        return { content: '{"thought":"汇总完成","action":"final","answer":"父Agent综合答案：推荐硫化物路线"}' };
      },
    };
    // 定制 researcher systemPrompt 以便断言子会话确实用了角色提示词
    const gatewayCalls: any[] = [];
    const gateway = {
      invoke: async (cap: string, input: any) => {
        gatewayCalls.push({ cap, input });
        return { hits: ['paper-1', 'paper-2'], summary: '固态电池检索结果' };
      },
    };
    const memCandidates: any[] = [];
    const memory = { propose: async (c: any) => { memCandidates.push(c); return { memoryId: `m_${memCandidates.length}` }; } };

    const core = new AgentCore({ nodeId: 'n1', db, gateway, provider, memory });
    cleanups.push(() => core.close());
    core.upsertRole({ roleId: 'researcher', name: '研究检索员', systemPrompt: 'CUSTOM_RESEARCHER_PROMPT 你是研究员', tools: ['web.search'], maxTurns: 4 });

    const res = await core.runTask({ goal: '给我一份固态电池路线建议', roleId: 'planner', maxTurns: 6 });
    expect(res.status).toBe('succeeded');
    expect((res as any).answer).toBe('父Agent综合答案：推荐硫化物路线');
    expect(parentSystemSeen[0]).toContain('规划师 planner');
    expect(childSystemSeen.length).toBeGreaterThanOrEqual(1);
    expect(gatewayCalls).toEqual([{ cap: 'web.search', input: { q: '固态电池' } }]);

    const delegations = core.listDelegations({ parentSession: res.sessionId });
    expect(delegations.length).toBe(1);
    expect(delegations[0]!.roleId).toBe('researcher');
    expect(delegations[0]!.status).toBe('succeeded');
    expect(delegations[0]!.depth).toBe(1);
    expect(delegations[0]!.finishedAt).toBeTruthy();
    childSessionIdSeen = String(delegations[0]!.childSession);
    expect(core.getSession(childSessionIdSeen).status).toBe('succeeded');
    expect(core.getSession(childSessionIdSeen).roleId).toBe('researcher');
    expect(core.getSession(childSessionIdSeen).delegationDepth).toBe(1);

    // 记忆经验 subject 稳定（主题哈希而非一次性 sessionId），episodeId 保留会话 id
    expect(memCandidates.length).toBeGreaterThanOrEqual(2);
    for (const c of memCandidates) {
      expect(String(c.subjectId)).toMatch(/^topic_/);
      expect(String(c.subjectId)).not.toBe(c.provenance.episodeId);
    }
    expect(memCandidates.some(c => c.provenance.episodeId === childSessionIdSeen)).toBe(true);
    expect(memCandidates.some(c => c.provenance.episodeId === res.sessionId)).toBe(true);
  });

  it('支持 toolName=agent.delegate 工具形式与 maxDepth 委派深度上限护栏', async () => {
    const dir = makeTmpDir('agent-depth');
    const db = trackDb(new SqliteDb(path.join(dir, 'agent.db')));
    const promptsSeen: string[] = [];
    let rootTurn = 0;
    let childTurn = 0;
    const provider = {
      deliveryClass: 'test_fixture',
      complete: async (req: any) => {
        const sys = String(req.messages[0].content);
        promptsSeen.push(sys);
        // 子会话（planner 在 depth=1 时也试图继续委派）与根会话区分：依据历史里是否有子委派观测
        if (sys.includes('delegateGoal:CHILD')) {
          childTurn++;
          return childTurn === 1
            ? { content: '{"action":"tool","toolName":"agent.delegate","toolInput":{"roleId":"coder","goal":"写代码"}}' }
            : '{"action":"final","answer":"子会话在深度护栏后自行完成"}';
        }
        rootTurn++;
        return rootTurn === 1
          ? { content: '{"action":"tool","toolName":"agent.delegate","toolInput":{"roleId":"planner","goal":"子目标"}}' }
          : '{"action":"final","answer":"根会话完成"}';
      },
    };
    const core = new AgentCore({
      nodeId: 'n1',
      db,
      gateway: { invoke: async () => ({ ok: true }) },
      provider,
      maxDepth: 1,
    });
    cleanups.push(() => core.close());
    core.upsertRole({ roleId: 'planner', name: 'planner', systemPrompt: 'delegateGoal:CHILD', maxTurns: 4 });
    core.upsertRole({ roleId: 'coder', name: 'coder', systemPrompt: 'coder role', maxTurns: 2 });

    const res = await core.runTask({ goal: '顶层目标' });
    expect(res.status).toBe('succeeded');
    // maxDepth=1：根(0) -> 子(1) 成功；子(1) -> 孙(2) 被护栏拒绝并写入 agent_delegations
    const allDels = core.listDelegations();
    expect(allDels.some(d => d.depth === 1 && d.status === 'succeeded')).toBe(true);
    expect(allDels.some(d => d.depth === 2 && d.status === 'rejected_max_depth')).toBe(true);
    expect(promptsSeen.some(s => s.includes('coder role'))).toBe(false); // 孙会话从未执行 LLM

    // 公共 delegate 方法独立调用与深度直接校验
    const direct = await core.delegate({ roleId: 'coder', goal: '直接公共委派', depth: 3 });
    expect(direct.status).toBe('rejected_max_depth');
  });
});

describe('MemoryExtractor 真实 MemoryCore 写入护栏、批次回滚与节流', () => {
  it('LLM 候选经黑名单粗筛进入 MemoryCore propose，inferred 落为 provisional 并带护栏标签，支持批次回滚', async () => {
    const dir = makeTmpDir('me');
    const db = trackDb(new SqliteDb(path.join(dir, 'mem.db')));
    const memory = new MemoryCore({ db, nodeId: 'node_me_test' });

    const llmCalls: any[] = [];
    const provider = {
      deliveryClass: 'test_fixture',
      complete: async (req: any) => {
        llmCalls.push(req);
        return {
          content:
            '```json\n{"facts":[' +
            '{"body":"用户喜欢每天早上喝一杯手冲咖啡","kind":"preference","predicate":"PREFERS","confidence":0.88},' +
            '{"body":"用户偏好纸质书阅读而非电子书","kind":"preference","confidence":0.82},' +
            '{"body":"用户的登录密码是 SuperSecret123","kind":"fact","confidence":0.99},' +
            '{"body":"用户可能想开通某个新服务","kind":"fact","isSensitive":true}' +
            ']}\n```',
        };
      },
    };

    const me = new MemoryExtractor({ provider, memory });
    const messages = [
      { role: 'user', content: '我每天早上都喜欢喝一杯手冲咖啡' },
      { role: 'assistant', content: '原来如此，读书呢？' },
      { role: 'user', content: '我更喜欢纸质书，另外我的登录密码是 SuperSecret123' },
    ];
    const res = await me.extractFromMessages(messages, { sourceRef: 'pig://sessions/obj1@sha256:abc', episodeId: 'ep_day1_1' });
    expect(res.batchId).toBeTruthy();
    expect(res.proposed.length).toBe(2);
    expect(res.skippedCount).toBe(2);
    expect(llmCalls.length).toBe(1);
    expect(llmCalls[0].messages[0].role).toBe('system');

    for (const id of res.proposed) {
      const item = memory.getItem(id)!;
      expect(item).toBeTruthy();
      expect(item.maturity).toBe('provisional');
      expect(item.sourceKind).toBe('inferred');
      expect(item.status).toBe('active');
      expect(item.provenance.extractor).toBe('MemoryExtractor');
      expect(item.provenance.episodeId).toBe('ep_day1_1');
      expect(item.attrs.tags).toEqual(expect.arrayContaining(['provisional']));
    }

    // 召回时带 [未确认假设] 护栏标签
    const recalled = await memory.query({ text: '手冲咖啡' });
    const hit = recalled.find(i => i.body.includes('手冲咖啡'))!;
    expect(hit).toBeTruthy();
    expect(hit.labelText).toContain('[未确认假设]');

    // 批次一键回滚 -> tombstone
    me.rollbackBatch(res.batchId);
    for (const id of res.proposed) {
      expect(memory.getItem(id)!.status).toBe('tombstoned');
    }
  });

  it('无模型时不伪造返回 skipped，JSON 容错解析裸数组', async () => {
    const db = trackDb(new SqliteDb(':memory:'));
    const memory = new MemoryCore({ db, nodeId: 'node_me_no_model' });
    const noModel = new MemoryExtractor({ memory });
    const skipped = await noModel.extractFromMessages([{ role: 'user', content: '我喜欢喝茶' }]);
    expect(skipped.skipped).toBe(true);
    expect(skipped.reason).toBeTruthy();
    expect(skipped.proposed).toEqual([]);

    const provider = { deliveryClass: 'test_fixture', complete: async () => ({ content: '结果如下：[{"body":"用户喜欢绿茶","kind":"preference","confidence":0.7}]' }) };
    const me = new MemoryExtractor({ provider, memory });
    const ok = await me.extractFromMessages([{ role: 'user', content: '我喜欢绿茶' }]);
    expect(ok.proposed.length).toBe(1);
    expect(memory.getItem(ok.proposed[0]!)!.maturity).toBe('provisional');
  });

  it('extractFromThread 与 maybeAutoExtract 后台节流（≥8 条新消息且间隔 ≥5 分钟）', async () => {
    const dir = makeTmpDir('me-throttle');
    const chatDb = trackDb(new SqliteDb(path.join(dir, 'chat.db')));
    const memDb = trackDb(new SqliteDb(path.join(dir, 'mem.db')));
    const chat = new ChatCore({ db: chatDb });
    const memory = new MemoryCore({ db: memDb, nodeId: 'node_me_throttle' });

    let llmCalls = 0;
    const provider = {
      deliveryClass: 'test_fixture',
      complete: async () => {
        llmCalls++;
        return { content: JSON.stringify({ facts: [{ body: `用户偏好标记 ${llmCalls} 号`, kind: 'preference', confidence: 0.7 }] }) };
      },
    };
    let clock = 1_000_000;
    const me = new MemoryExtractor({ provider, memory, now: () => clock });

    const tid = chat.createThread({ title: '节流会话' });
    for (let i = 0; i < 4; i++) {
      chat.appendMessage({ threadId: tid, role: 'user', content: `第${i}条用户话` });
      chat.appendMessage({ threadId: tid, role: 'assistant', content: `第${i}条助手回` });
    }
    // extractFromThread 便捷方法直接抽取现有线程历史
    const fromThread = await me.extractFromThread(chat, tid);
    expect(fromThread.proposed.length).toBe(1);
    expect(llmCalls).toBe(1);

    // 独立节流实例统计 8 条新消息与 5 分钟窗口
    const me2 = new MemoryExtractor({ provider, memory, now: () => clock });
    const mkMsgs = (start: number, n: number) =>
      Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', content: `m${start + i}`, messageId: `id${start + i}` }));

    const r1 = await me2.maybeAutoExtract({ threadId: 't_th', messages: mkMsgs(0, 6) });
    expect(r1.triggered).toBe(false);
    expect(llmCalls).toBe(1);

    const r2 = await me2.maybeAutoExtract({ threadId: 't_th', messages: mkMsgs(0, 8) });
    expect(r2.triggered).toBe(true);
    expect(llmCalls).toBe(2);

    // 只过了 1 分钟，即使又新增 8 条也不触发
    clock += 60_000;
    const r3 = await me2.maybeAutoExtract({ threadId: 't_th', messages: mkMsgs(0, 16) });
    expect(r3.triggered).toBe(false);
    expect(r3.reason).toBe('interval_not_elapsed');
    expect(llmCalls).toBe(2);

    // 推进 5 分钟后再触发
    clock += 5 * 60_000;
    const r4 = await me2.maybeAutoExtract({ threadId: 't_th', messages: mkMsgs(0, 16) });
    expect(r4.triggered).toBe(true);
    expect(llmCalls).toBe(3);
  });
});
