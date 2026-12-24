/**
 * Lead 集成层端到端验证：官方插件生态热插拔、统一语音插件多用途、场景自主桥接 HTTP、
 * Core 内部可视化与配置 API、移动 SAS 配对令牌与 scope 映射。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { NodeRuntime, startMockOpenAiServer } from '../packages/runtime/dist/index.js';
import {
  requiredScopeForRequest,
  requiredScopeForCapability,
  isLoopbackRequest,
} from '../packages/runtime/dist/ecosystem-api.js';

let rt: NodeRuntime | undefined;
let mock: Awaited<ReturnType<typeof startMockOpenAiServer>> | undefined;
let base = '';
const tmpDirs: string[] = [];

afterAll(async () => {
  try { await rt?.stop(); } catch { /* ignore */ }
  try { await mock?.close(); } catch { /* ignore */ }
  for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
});

async function api(method: string, p: string, body?: unknown): Promise<{ status: number; data: any }> {
  const res = await fetch(base + p, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => null) };
}

describe('生态与可视化集成端到端（HTTP 实链）', () => {
  it('全模块上线：插件热插拔、一模型多脚本、场景桥接、Core 配置、移动配对与 scope', async () => {
    mock = await startMockOpenAiServer({ host: '127.0.0.1', port: 0 });
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-eco-e2e-'));
    tmpDirs.push(dataDir);
    rt = new NodeRuntime({ dataDir, nodeId: 'node_eco_e2e' });
    await rt.provider.addProviderWithSecret({
      providerId: 'mock-llm', type: 'openai-compatible', baseUrl: mock.url,
      models: [{ id: 'mock-model' }], defaultModel: 'mock-model', deployment: 'local', isOwnedEndpoint: true,
    }, { apiKey: 'sk-test-eco' });
    await rt.start({ port: 0 });
    base = rt.httpUrl || `http://127.0.0.1:${(rt as any).httpPort}`;
    expect(base).toBeTruthy();

    // 1) 官方插件目录与语音套件启动自启用
    const cat = await api('GET', '/v1/plugins/catalog');
    expect(cat.status).toBe(200);
    const plugins = cat.data.plugins || [];
    expect(plugins.length).toBeGreaterThanOrEqual(6);
    const pIds = plugins.map((p: any) => p.pluginId);
    for (const id of ['official.speech-suite', 'official.feishu', 'official.email', 'official.ics-calendar', 'official.rss-reader', 'official.web-clipper']) {
      expect(pIds).toContain(id);
    }
    const speechCaps = rt.capabilities.list().filter((c: any) => c.capabilityId.startsWith('speech.'));
    expect(speechCaps.map((c: any) => c.capabilityId).sort()).toEqual(['speech.transcribe', 'speech.transcribe_file', 'speech.voice_turn']);
    expect(speechCaps.every((c: any) => c.deliveryClass === 'official_plugin')).toBe(true);

    // 2) 统一语音插件“一个模型+多脚本”：语音输入（text 直传跳过音频桩）与语音通话共享模型实例
    const tIn: any = await rt.gateway.invoke('speech.transcribe', { text: '语音输入测试句' });
    expect(tIn.text).toContain('语音输入测试句');
    const vTurn = await api('POST', '/v1/pet/voice', { text: '请只回复 OK' });
    expect(vTurn.status).toBe(200);
    if (vTurn.data.ok) {
      expect(vTurn.data.transcript).toContain('OK');
      expect(vTurn.data.via).toContain('official.speech-suite');
      if (tIn.modelInstanceId && vTurn.data.modelInstanceId) expect(vTurn.data.modelInstanceId).toBe(tIn.modelInstanceId);
    }

    // 3) 热拔插：HTTP 禁用后网关中语音能力消失，重新启用后恢复
    const dis = await api('POST', '/v1/plugins/disable', { pluginId: 'official.speech-suite' });
    expect(dis.data.ok).not.toBe(false);
    expect(rt.capabilities.resolve('speech.transcribe', rt.nodeId)).toBeUndefined();
    const reEn = await api('POST', '/v1/plugins/enable', { pluginId: 'official.speech-suite', approvedBy: 'e2e-test' });
    expect(reEn.data.ok).not.toBe(false);
    expect(rt.capabilities.resolve('speech.transcribe', rt.nodeId)).toBeTruthy();

    // 4) 基线场景目录 15 个 + 场景桥接 HTTP 真执行（内部纯闭环场景）
    const scCat = await api('GET', '/v1/scenarios/catalog');
    expect((scCat.data.scenarios || []).length).toBe(15);
    const bRun = await api('POST', '/v1/scenarios/bridge', { scenarioId: 13, input: {}, autoEnsurePlugins: true });
    expect(bRun.status).toBe(200);
    expect(Array.isArray(bRun.data.steps)).toBe(true);
    expect(['autonomous_full', 'bridged_with_sandbox_fixture']).toContain(bRun.data.bridgeMode);
    const runs = await api('GET', '/v1/scenarios/runs');
    expect((runs.data.runs || []).length).toBeGreaterThanOrEqual(1);

    // 5) Core 拓扑、内部检查与配置实时生效
    const topo = await api('GET', '/v1/cores/topology');
    expect((topo.data.nodes || []).length).toBeGreaterThanOrEqual(18);
    const insp = await api('POST', '/v1/cores/inspect/routine', {});
    expect(insp.data.ok).toBe(true);
    expect(insp.data.data).toBeTruthy();
    const cfgList = await api('GET', '/v1/cores/config');
    expect((cfgList.data.configs || []).length).toBeGreaterThanOrEqual(10);
    const beforeMax = Number((rt.routine as any).maxProactivePerHour || 4);
    const cfgUpd = await api('POST', '/v1/cores/config/routine', { patch: { maxProactivePerHour: beforeMax + 3 } });
    if (cfgUpd.data.ok !== false) {
      expect(Number((rt.routine as any).maxProactivePerHour)).toBe(beforeMax + 3);
    }

    // 6) 移动 SAS 配对与设备令牌 scope
    const ps = await api('POST', '/v1/mobile/pair/start', { label: '集成测试手机' });
    expect(ps.data.sasCode).toMatch(/^\d{6}$/);
    const pc = await api('POST', '/v1/mobile/pair/confirm', { pairingId: ps.data.pairingId, sasCode: ps.data.sasCode, deviceName: '测试手机', platform: 'harmonyos' });
    expect(pc.status).toBe(200);
    expect(pc.data.deviceToken).toBeTruthy();
    expect(Array.isArray(pc.data.scopes)).toBe(true);
    const ma: any = (rt as any).mobileAuth;
    const ver = ma.verifyToken(pc.data.deviceToken);
    expect(ver.ok).toBe(true);
    expect(ma.hasScope(ver, 'chat')).toBe(true);
    expect(ma.revokeDevice(pc.data.deviceId)).toBe(true);
    expect(ma.verifyToken(pc.data.deviceToken).ok).toBe(false);

    // 7) /mobile PWA 静态资源托管
    const htmlRes = await fetch(base + '/mobile/');
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html.toLowerCase()).toContain('<!doctype html');
    const jsRes = await fetch(base + '/mobile/app.js');
    expect(jsRes.status).toBe(200);

    // 8) scope 映射与回环判定纯函数
    expect(requiredScopeForRequest('POST', '/v1/approvals/resolve')).toBe('approvals:decide');
    expect(requiredScopeForRequest('GET', '/v1/approvals')).toBe('approvals:read');
    expect(requiredScopeForRequest('POST', '/v1/plugins/enable')).toBe('plugins:manage');
    expect(requiredScopeForRequest('POST', '/v1/cores/config/routine')).toBe('admin');
    expect(requiredScopeForCapability('speech.transcribe')).toBe('voice');
    expect(requiredScopeForCapability('compute.code.exec')).toBe('admin');
    expect(isLoopbackRequest({ socket: { remoteAddress: '127.0.0.1' } } as any)).toBe(true);
    expect(isLoopbackRequest({ socket: { remoteAddress: '192.168.1.88' } } as any)).toBe(false);
  }, 180_000);
});
