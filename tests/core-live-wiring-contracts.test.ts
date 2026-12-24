/**
 * Core 主链路接线真实性回归测试（防“类写了/单测过了但 Runtime 没启动或绕过”）：
 * - Routine 定时器由 NodeRuntime 自动启动并真触发纯提醒到 Display 收件箱（绝不手动调 tick）
 * - CapabilityGateway.getActivity 记录运行中的能力及 coreTag
 * - capability 列表与 /v1/cores/status 区分 official_core / official_plugin / test_fixture
 * - /v1/pet/chat 走 ChatCore 多轮持久化，“记住”无冒号不误判，“记住：”走本地意图且记录线程
 * - /v1/display/mark-read 真实标记已读
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { afterAll, describe, expect, it } from 'vitest';
import { NodeRuntime, startMockOpenAiServer } from '../packages/runtime/dist/index.js';

let mock: Awaited<ReturnType<typeof startMockOpenAiServer>> | undefined;
let rt: NodeRuntime | undefined;
let baseUrl = '';
const tmpDirs: string[] = [];

afterAll(async () => {
  try { await rt?.stop(); } catch { /* ignore */ }
  try { await mock?.close(); } catch { /* ignore */ }
  for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
});

async function httpJson(method: string, p: string, body?: unknown): Promise<any> {
  const res = await fetch(baseUrl + p, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return res.json();
}

describe('Core 主链路接线契约（official vs test_fixture）', () => {
  it('装配：NodeRuntime 启动日程定时器并自动触发纯提醒、网关追踪活跃能力、官方/测试标记齐全', async () => {
    mock = await startMockOpenAiServer({ host: '127.0.0.1', port: 0 });
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-wiring-contract-'));
    tmpDirs.push(dataDir);
    rt = new NodeRuntime({
      dataDir,
      nodeId: 'node_wiring_contract',
      providerConfigs: [{
        providerId: 'mock-prov', type: 'openai-compatible', baseUrl: mock.url,
        models: [{ id: 'mock-model' }], defaultModel: 'mock-model', deployment: 'local', isOwnedEndpoint: true,
      }],
    });
    await rt.provider.addProviderWithSecret({
      providerId: 'mock-prov-2', type: 'openai-compatible', baseUrl: mock.url,
      models: [{ id: 'mock-model' }], defaultModel: 'mock-model', deployment: 'local', isOwnedEndpoint: true,
    }, { apiKey: 'test-key' });
    await rt.start({ port: 0 });
    const port = (rt.httpServer as any)?.port ?? (rt as any).httpPort;
    baseUrl = (rt as any).httpUrl || `http://127.0.0.1:${port}`;

    // 1) 日程定时器黑盒验证：绝不手动调用 tick()，创建一个 1.5 秒后触发的紧急纯提醒
    const runAt = new Date(Date.now() + 1500).toISOString();
    rt.routine.addRoutine({
      name: '黑盒定时器自动触发测试', kind: 'once', runAt, urgent: true,
      action: { body: '由 NodeRuntime 后台定时器自动投递', urgency: 'emergency' },
    } as any);
    let found = false;
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 350));
      const inbox = rt.display.getInbox({ unreadOnly: false, limit: 50 });
      if (inbox.some((m: any) => m.title === '黑盒定时器自动触发测试')) { found = true; break; }
    }
    expect(found).toBe(true);

    // 2) 网关活跃能力追踪 + coreTag 分类
    (rt.capabilities as any).register({
      capabilityId: 'memory.test_slow_probe', nodeId: rt.nodeId, riskClass: 'read_only', deliveryClass: 'official_core',
      handler: async () => { await new Promise((r) => setTimeout(r, 180)); return { ok: 1 }; },
    });
    const pSlow = rt.gateway.invoke('memory.test_slow_probe', {}, { silent: true });
    await new Promise((r) => setTimeout(r, 40));
    const act = (rt.gateway as any).getActivity();
    expect(act.busy).toBe(true);
    expect(act.active.some((a: any) => a.capabilityId === 'memory.test_slow_probe' && a.coreTag === 'memory')).toBe(true);
    await pSlow;
    expect((rt.gateway as any).getActivity().busy).toBe(false);

    // 3) 官方与测试自定义 deliveryClass 区分
    const capList = rt.capabilities.list();
    const capOf = (id: string) => capList.find((c: any) => c.capabilityId === id);
    expect(capOf('ai.pig.asr.transcribe.local-mock')?.deliveryClass).toBe('test_fixture');
    expect(capOf('unit.echo')?.deliveryClass).toBe('test_fixture');
    expect(capOf('memory.query')?.deliveryClass).toBe('official_core');
    const connCaps = capList.filter((c: any) => c.capabilityId.startsWith('connector.'));
    expect(connCaps.length).toBeGreaterThan(0);
    expect(connCaps.every((c: any) => c.deliveryClass === 'official_plugin')).toBe(true);

    const cs = await httpJson('GET', '/v1/cores/status');
    expect(cs.ok).toBe(true);
    expect(cs.cores.length).toBe(18);
    expect(cs.cores.every((c: any) => c.instantiated)).toBe(true);

    // 4) /v1/pet/chat 走 ChatCore 且多轮持久化；“记住”无冒号不触发 memory_add；“记住：”触发且落线程
    const chat1 = await httpJson('POST', '/v1/pet/chat', { message: '记住一个小暗号 123（不是指令）' });
    expect(chat1.mode).not.toBe('local_intent');
    expect(chat1.threadId).toBeTruthy();
    const chat2 = await httpJson('POST', '/v1/pet/chat', { message: '记住：我喜欢冷原子物理', threadId: chat1.threadId });
    expect(chat2.mode).toBe('local_intent');
    expect(chat2.threadId).toBeTruthy();
    const msgs = await httpJson('GET', `/v1/chat/messages?threadId=${chat2.threadId}`);
    expect((msgs.messages || []).length).toBeGreaterThanOrEqual(2);

    // 5) /v1/pet/activity 与 /v1/display/mark-read
    const actHttp = await httpJson('GET', '/v1/pet/activity');
    expect(actHttp.ok).toBe(true);
    await httpJson('POST', '/v1/display/notify', { title: '测试未读通知X', body: '内容' });
    const inboxUnread = await httpJson('GET', '/v1/display/inbox?unread=1');
    const target = (inboxUnread.inbox || []).find((m: any) => m.title === '测试未读通知X');
    expect(target).toBeTruthy();
    const mr = await httpJson('POST', '/v1/display/mark-read', { notificationId: target.notificationId || target.id });
    expect(mr.ok).toBe(true);
    const inboxAfter = await httpJson('GET', '/v1/display/inbox?unread=1');
    expect((inboxAfter.inbox || []).some((m: any) => m.title === '测试未读通知X')).toBe(false);
  }, 120_000);
});
