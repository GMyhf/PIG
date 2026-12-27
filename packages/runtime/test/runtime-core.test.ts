/**
 * R2 NodeRuntime 总装配集成测试（文档 10 §5 四组 + 离线 LLM 挂起 / Permit 重放拒绝）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PigException } from '@pig/contract';
import { NodeRuntime } from '../src/node-runtime.js';
import { startMockOpenAiServer } from '../src/mock-openai.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      // best-effort test cleanup
    }
  }
});

async function makeRuntime(opts: ConstructorParameters<typeof NodeRuntime>[0] = {}): Promise<{ rt: NodeRuntime; dir: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-r2-test-'));
  const rt = new NodeRuntime({ ...opts, dataDir: dir });
  cleanups.push(async () => {
    await rt.stop();
    // Idempotent stop + Windows handle release check (rmSync throws EBUSY if SQLite/child leaked).
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { rt, dir };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

describe('R2 NodeRuntime 总装配集成', () => {
  it('1. 核心属性齐全；Memory/Data/Context 经 Gateway 写入、中文检索与 7 槽召回；嵌入降级 BM25 与干净停机', async () => {
    const { rt, dir } = await makeRuntime({ nodeId: 'node-r2-core-1' });
    await rt.start();

    // All required properties present.
    for (const key of [
      'db', 'memoryDb', 'hlc', 'policy', 'vault', 'events', 'lifecycle',
      'capabilities', 'gateway', 'memory', 'data', 'context', 'provider',
      'energy', 'calc', 'workflow', 'agent', 'routine', 'display', 'connector',
      'evolution', 'modelStore', 'packageManager', 'connectivity', 'preflight',
      'setup', 'remote', 'search', 'chat', 'analysis', 'pet', 'camera',
    ]) {
      expect((rt as any)[key], `missing runtime property ${key}`).toBeTruthy();
    }
    expect(rt.registry).toBe(rt.capabilities);

    // Built-in capabilities listed and synced to Calc.
    const capIds = rt.capabilities.list().map((c) => c.capabilityId);
    for (const expected of [
      'memory.propose', 'memory.query', 'memory.graph', 'memory.feedback',
      'data.put_object', 'data.read_object', 'data.search', 'context.assemble',
      'ai.pig.llm.complete', 'model.complete', 'compute.code.exec', 'ai.pig.embedding.embed',
    ]) {
      expect(capIds).toContain(expected);
    }
    expect(rt.calc.listCapabilities().length).toBeGreaterThan(0);

    // Memory propose via Gateway (user_stated -> confirmed) + Chinese recall via BM25+vector (subprocess hash embedding).
    const proposed: any = await rt.gateway.invoke('memory.propose', {
      body: '用户最喜欢喝茉莉花茶，尤其是福州茉莉银针，喜欢清香口感',
      kind: 'preference',
      sourceKind: 'user_stated',
      subject: { type: 'user', id: 'user_local' },
      namespace: 'default',
    });
    expect(proposed.status).toBe('committed');
    expect(proposed.memoryId).toBeTruthy();

    await rt.gateway.invoke('memory.propose', {
      body: '用户是一名物理竞赛教练，住在杭州',
      kind: 'profile',
      sourceKind: 'user_stated',
      subject: { type: 'user', id: 'user_local' },
      namespace: 'default',
    });
    await rt.gateway.invoke('memory.propose', {
      body: '用户偏好紫罗兰与柔紫色系的柔和排版风格',
      kind: 'preference',
      sourceKind: 'user_stated',
      subject: { type: 'user', id: 'user_local' },
      namespace: 'default',
    });

    const recalled: any[] = await rt.gateway.invoke('memory.query', { text: '茉莉花茶 银针', limit: 10 });
    expect(Array.isArray(recalled)).toBe(true);
    expect(recalled.some((m) => String(m.body).includes('茉莉花茶'))).toBe(true);

    // DataCore write -> search -> read roundtrip.
    const meta = rt.data.createObject(
      {
        namespace: 'physics-notes',
        logicalPath: '/bell-test.md',
        kind: 'note',
        data: 'Bell 不等式量子纠缠实验讲义 PIGBELL7749 紫罗兰标注',
        mimeType: 'text/markdown',
      },
      'user:local',
    );
    expect(meta.objectId).toBeTruthy();
    const hits = rt.data.search({ query: 'PIGBELL7749' });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.some((h) => h.objectId === meta.objectId)).toBe(true);
    const readBack = rt.data.readObject(meta.objectId);
    expect(readBack.data?.toString('utf8')).toContain('PIGBELL7749');

    // Context 7-slot snapshot includes memory items from real MemoryCore source adapters.
    const snapshot = await rt.context.assembleSnapshot({
      taskSummary: '根据用户对茉莉花茶和紫罗兰配色的偏好安排阅读计划',
      targetModel: {
        modelId: 'mock-external-llm',
        providerId: 'local-context',
        deployment: 'local',
        contextWindowTokens: 32768,
      },
    });
    expect(snapshot.items.some((i: any) => i.slot === 'memory_recall' || i.slot === 'memory_core')).toBe(true);
    const memoryTexts = snapshot.items
      .map((item: any, idx: number) =>
        item.slot === 'memory_recall' || item.slot === 'memory_core'
          ? String(snapshot.renderedTexts?.[idx] ?? item.ref ?? '')
          : '',
      )
      .join('\n');
    expect(memoryTexts.length).toBeGreaterThan(0);
    expect(snapshot.contentBundleText).toContain('茉莉');
    expect(rt.context.getRenderedContext(snapshot.snapshotId)?.text).toContain('茉莉');

    // Embedder failure resilience: stop embedding subprocess permanently -> propose/query still succeed via BM25.
    await rt.embeddingHost.stop();
    const afterEmbedDown: any = await rt.gateway.invoke('memory.propose', {
      body: '嵌入服务离线时仍要记住：用户最近在学习黎曼几何',
      kind: 'fact',
      sourceKind: 'user_stated',
      subject: { type: 'user', id: 'user_local' },
    });
    expect(afterEmbedDown.status).toBe('committed');
    const bm25Recall: any[] = await rt.memory.query({ text: '黎曼几何' });
    expect(bm25Recall.some((m) => m.body.includes('黎曼几何'))).toBe(true);

    // Explicit clean stop and Windows lock-free removal (also exercised by afterEach).
    await rt.stop();
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  it('2. HTTP 与 SSE 端到端、Mock OpenAI Provider 调用与审计链', async () => {
    const mock = await startMockOpenAiServer({
      replyText: '这是 Mock 模型的回答：42。',
      replyFn: (body) => {
        const last = body?.messages?.[body.messages.length - 1]?.content ?? '';
        return String(last).includes('流式测试') ? '流式回答ABC' : '这是 Mock 模型的回答：42。';
      },
    });
    cleanups.push(() => mock.close());

    const { rt, dir } = await makeRuntime({
      nodeId: 'node-r2-http',
      providerConfigs: [
        {
          providerId: 'mock-local',
          type: 'openai-compatible',
          baseUrl: `${mock.url}/v1`,
          models: ['mock-external-llm'],
          defaultModel: 'mock-external-llm',
          deployment: 'lan',
        },
      ],
    });
    rt.registerCapability({
      capabilityId: 'test.local.add',
      riskClass: 'read_only',
      handler: (input: any) => ({ sum: Number(input?.a ?? 0) + Number(input?.b ?? 0) }),
    });
    await rt.start({ port: 0 });
    expect(rt.httpUrl).toBeTruthy();
    const base = rt.httpUrl!;

    // /health
    const health = await (await fetch(`${base}/health`)).json() as any;
    expect(health).toMatchObject({ ok: true, nodeId: 'node-r2-http', status: 'ok' });

    // CORS preflight (P0-9: never wildcard '*'; echo only allowlisted Origin)
    const preflightRes = await fetch(`${base}/v1/capabilities`, { method: 'OPTIONS' });
    expect(preflightRes.status).toBe(204);
    expect(preflightRes.headers.get('access-control-allow-origin')).not.toBe('*');
    const preflightLoopback = await fetch(`${base}/v1/capabilities`, {
      method: 'OPTIONS', headers: { Origin: base },
    });
    expect(preflightLoopback.headers.get('access-control-allow-origin')).toBe(base);

    // /v1/capabilities
    const caps = await (await fetch(`${base}/v1/capabilities`)).json() as any;
    expect(caps.capabilities.some((c: any) => c.capabilityId === 'compute.code.exec')).toBe(true);

    // HTTP memory propose + query
    const proposeRes = await fetch(`${base}/v1/memory/propose`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        body: 'HTTP 写入的记忆：卧室空调喜欢调到二十四度微风',
        kind: 'preference',
        sourceKind: 'user_stated',
        subject: { type: 'user', id: 'user_local' },
      }),
    });
    expect(proposeRes.status).toBe(200);
    const memoryQuery = await (
      await fetch(`${base}/v1/memory/query`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '空调 二十四度' }),
      })
    ).json() as any[];
    expect(memoryQuery.some((m) => String(m.body).includes('空调'))).toBe(true);

    // HTTP data objects + GET ref + search
    const textContent = '通过 HTTP 保存的数据正文 DataHTTP5566';
    const objRes = await (
      await fetch(`${base}/v1/data/objects`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          namespace: 'http-data',
          logicalPath: '/a.txt',
          kind: 'document',
          dataBase64: Buffer.from(textContent).toString('base64'),
        }),
      })
    ).json() as any;
    expect(objRes.objectId).toBeTruthy();
    const objGet = await (
      await fetch(`${base}/v1/data/object?ref=${encodeURIComponent(objRes.ref)}`)
    ).json() as any;
    expect(Buffer.from(objGet.dataBase64, 'base64').toString('utf8')).toBe(textContent);

    const objSearch = await (
      await fetch(`${base}/v1/data/search`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'DataHTTP5566' }),
      })
    ).json() as any;
    expect(objSearch.results.length).toBeGreaterThan(0);

    // Error mapping: PIG_NOT_FOUND -> 404 { ok: false, error }
    const missingTask = await fetch(`${base}/v1/tasks/task_nonexistent`);
    expect(missingTask.status).toBe(404);
    expect((await missingTask.json() as any).error.code).toBe('PIG_NOT_FOUND');

    // Capability invoke HTTP -> LLM complete through ProviderCore -> Mock OpenAI
    const llmHttp = await (
      await fetch(`${base}/v1/capabilities/invoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          capabilityId: 'ai.pig.llm.complete',
          input: { messages: [{ role: 'user', content: '请给出答案' }] },
        }),
      })
    ).json() as any;
    expect(llmHttp.ok).toBe(true);
    expect(llmHttp.result.content).toBe('这是 Mock 模型的回答：42。');

    // Task with transform + capability DAG; connect SSE first, then execute via HTTP.
    const staticTaskRes = await (
      await fetch(`${base}/v1/tasks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          goal: '变换与加法计算任务',
          run: false,
          dag: {
            steps: [
              { stepId: 't1', kind: 'transform', transform: 'identity', input: { prepared: true } },
              { stepId: 'c1', kind: 'capability', capabilityId: 'test.local.add', dependsOn: [0], input: { a: 20, b: 22 } },
            ],
          },
        }),
      })
    ).json() as any;
    expect(staticTaskRes.taskId).toBeTruthy();

    const taskId2 = staticTaskRes.taskId as string;
    const sseController = new AbortController();
    const ssePromise = (async () => {
      const sseRes = await fetch(`${base}/v1/stream/${taskId2}?lastSeq=0`, {
        headers: { accept: 'text/event-stream' },
        signal: sseController.signal,
      });
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      let text = '';
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
        if (text.includes('event: pig.chunk') && (text.includes('status")') || text.includes('succeeded') || text.includes('chunk'))) {
          if (text.includes('"succeeded"') || text.includes('"end"') || text.includes('sum')) break;
        }
      }
      await reader.cancel().catch(() => {});
      return text;
    })();

    // Give SSE subscription time to connect, then trigger execution via HTTP execute route.
    await new Promise((r) => setTimeout(r, 150));
    const execRes = await (
      await fetch(`${base}/v1/tasks/${taskId2}/execute`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
    ).json() as any;
    expect(execRes.status).toBe('succeeded');
    const taskView = await (await fetch(`${base}/v1/tasks/${taskId2}`)).json() as any;
    expect(taskView.status).toBe('succeeded');

    const sseText = await ssePromise.finally(() => sseController.abort());
    expect(sseText).toContain('event: pig.chunk');

    // Policy audit chain integrity after gateway invocations.
    const audit = await (await fetch(`${base}/v1/policy/audit`)).json() as any;
    expect(audit.verification.ok).toBe(true);
    expect(audit.entries.length).toBeGreaterThanOrEqual(0);

    // Energy route and panic route smoke.
    const energy = await (await fetch(`${base}/v1/energy`)).json() as any;
    expect(energy.snapshot).toBeTruthy();
    const panicOn = await (
      await fetch(`${base}/v1/policy/panic`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ active: true }),
      })
    ).json() as any;
    expect(panicOn.active).toBe(true);
    const panicOff = await (
      await fetch(`${base}/v1/policy/panic`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ active: false }),
      })
    ).json() as any;
    expect(panicOff.active).toBe(false);

    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  it('3. 子进程 Unit Host 经 Gateway 运行；killChild 期间 /health 低延迟且子进程自动恢复', async () => {
    const { rt } = await makeRuntime({ nodeId: 'node-r2-unit' });
    await rt.start({ port: 0 });
    const base = rt.httpUrl!;

    // Cross-process echo check (separate OS PID).
    const echo: any = await rt.gateway.invoke('unit.echo', { hello: 'pig' });
    expect(echo.ok).toBe(true);
    expect(echo.echo.hello).toBe('pig');
    expect(echo.pid).not.toBe(process.pid);

    // code-exec via SubprocessUnitHost -> spawn node child.
    const execRes: any = await rt.gateway.invoke('compute.code.exec', {
      code: 'const a = 6, b = 7; console.log(JSON.stringify({ answer: a * b }));',
      timeoutMs: 15_000,
    });
    expect(execRes.exitCode).toBe(0);
    expect(JSON.parse(execRes.stdout.trim()).answer).toBe(42);

    // Subprocess embedding Unit via Gateway.
    const emb: any = await rt.gateway.invoke('ai.pig.embedding.embed', { texts: ['紫罗兰', '物理'] });
    expect(emb.dim).toBe(1024);
    expect(emb.vectors).toHaveLength(2);
    expect(emb.vectors[0]).toHaveLength(1024);

    // Kill echo subprocess mid-request -> auto redispatch + health heartbeat stays fast.
    const inflight = rt.gateway.invoke('unit.echo', { sleepMs: 500 });
    await new Promise((r) => setTimeout(r, 80));
    const restartsBefore = rt.echoHost.restartCount;

    const latencies: number[] = [];
    const heartbeatWork = (async () => {
      for (let i = 0; i < 35; i++) {
        const t0 = performance.now();
        const res = await fetch(`${base}/health`);
        const body = (await res.json()) as any;
        const dt = performance.now() - t0;
        if (body.ok !== true) throw new Error('health heartbeat failed');
        latencies.push(dt);
      }
    })();

    rt.echoHost.killChild('SIGKILL');
    const restartedEcho: any = await inflight;
    await heartbeatWork;

    expect(restartedEcho.ok).toBe(true);
    expect(restartedEcho.echo.sleepMs).toBe(500);
    expect(rt.echoHost.restartCount).toBeGreaterThan(restartsBefore);
    expect(rt.echoHost.isRunning()).toBe(true);

    const avg = latencies.reduce((a, b) => a + b, 0) / latencies.length;
    const med = median(latencies);
    expect(med, `health median=${med.toFixed(2)}ms avg=${avg.toFixed(2)}ms`).toBeLessThan(50);
    expect(avg, `health avg=${avg.toFixed(2)}ms med=${med.toFixed(2)}ms`).toBeLessThan(50);

    // Also kill codeExecHost while idle and verify subsequent Gateway invoke restarts it cleanly.
    const codeRestartsBefore = rt.codeExecHost.restartCount;
    rt.codeExecHost.killChild('SIGKILL');
    await new Promise((r) => setTimeout(r, 120));
    const afterKillExec: any = await rt.gateway.invoke('compute.code.exec', {
      code: 'console.log("recovered-ok")',
    });
    expect(afterKillExec.exitCode).toBe(0);
    expect(afterKillExec.stdout.trim()).toBe('recovered-ok');
    expect(rt.codeExecHost.restartCount).toBeGreaterThanOrEqual(codeRestartsBefore);
  }, 60_000);

  it('4. 权限审批挂起 -> Once Permit 核销恢复闭环（重放拒绝）与离线 LLM paused_checkpoint', async () => {
    const { rt, dir } = await makeRuntime({ nodeId: 'node-r2-perm' });
    await rt.start();

    let sideEffectCount = 0;
    rt.registerCapability({
      capabilityId: 'test.external.write',
      riskClass: 'irreversible',
      handler: async (input: any) => {
        sideEffectCount += 1;
        return { written: true, value: input?.value, count: sideEffectCount };
      },
    });

    // Direct Gateway invoke without permit -> PIG_FORBIDDEN with decision=require_approval.
    let directErr: any;
    try {
      await rt.gateway.invoke('test.external.write', { value: 'direct-blocked' });
    } catch (err) {
      directErr = err;
    }
    expect(directErr).toBeInstanceOf(PigException);
    expect(directErr.code).toBe('PIG_FORBIDDEN');
    expect(directErr.details?.decision).toBe('require_approval');
    expect(directErr.details?.permissionRequest).toBeTruthy();
    expect(sideEffectCount).toBe(0);

    // Workflow capability step -> Gateway throws require_approval -> Workflow paused_input_required.
    const stepInput = { value: 'sensitive-payload-42' };
    const taskId: string = rt.workflow.createTask({
      goal: '执行高风险外部写入',
      dag: {
        steps: [
          { stepId: 'write-step', kind: 'capability', capabilityId: 'test.external.write', input: stepInput },
        ],
      },
    });
    const r1 = await rt.workflow.executeTask(taskId);
    expect(r1.status).toBe('paused_input_required');
    expect(sideEffectCount).toBe(0);
    const pausedTask = rt.workflow.getTask(taskId);
    const interruptId = r1.interruptId ?? pausedTask.context?.interruptId;
    expect(interruptId).toBeTruthy();

    // User approves once: issue Once permit bound to exact action & params, then resume.
    const permit = rt.policy.issuePermit({
      principal: { type: 'user', id: 'user_local' },
      action: 'test.external.write',
      params: stepInput,
      maxUses: 1,
      ttlMs: 60_000,
    });
    const r2 = await rt.workflow.resumeTask(taskId, {
      interruptId,
      userDecision: 'approve_once',
      permitTicket: permit.permitId,
    });
    expect(r2.status).toBe('succeeded');
    expect(sideEffectCount).toBe(1);
    expect(rt.workflow.getTask(taskId).status).toBe('succeeded');

    // Replay the consumed Once ticket directly at Gateway -> PIG_FORBIDDEN, side effect NOT re-run.
    let replayErr: any;
    try {
      await rt.gateway.invoke('test.external.write', stepInput, { permitTicket: permit.permitId });
    } catch (err) {
      replayErr = err;
    }
    expect(replayErr).toBeTruthy();
    expect(replayErr.code).toBe('PIG_FORBIDDEN');
    expect(sideEffectCount).toBe(1);

    // Fresh direct Gateway Once ticket works once.
    const permit2 = rt.policy.issuePermit({
      principal: { type: 'user', id: 'user_local' },
      action: 'test.external.write',
      params: { value: 'direct-allowed' },
      maxUses: 1,
    });
    const directOk: any = await rt.gateway.invoke(
      'test.external.write',
      { value: 'direct-allowed' },
      { permitTicket: permit2.permitId },
    );
    expect(directOk.written).toBe(true);
    expect(sideEffectCount).toBe(2);

    // Deny path on workflow approval: pauses again, user denies -> rejected, handler not run.
    const taskDeny = rt.workflow.createTask({
      goal: '拒绝高风险写入',
      dag: { steps: [{ stepId: 'w', kind: 'capability', capabilityId: 'test.external.write', input: { value: 'deny-me' } }] },
    });
    const denyPause = await rt.workflow.executeTask(taskDeny);
    expect(denyPause.status).toBe('paused_input_required');
    const denied = await rt.workflow.resumeTask(taskDeny, { userDecision: 'deny' });
    expect(denied.status).toBe('rejected');
    expect(sideEffectCount).toBe(2);

    // Offline LLM suspension: default providers=[] -> PIG_CAPABILITY_UNAVAILABLE -> paused_checkpoint.
    let llmErr: any;
    try {
      await rt.gateway.invoke('ai.pig.llm.complete', { messages: [{ role: 'user', content: '离线测试' }] });
    } catch (err) {
      llmErr = err;
    }
    expect(llmErr?.code).toBe('PIG_CAPABILITY_UNAVAILABLE');

    const llmTaskId = rt.workflow.createTask({
      goal: '离线时调用 LLM',
      dag: { steps: [{ stepId: 'llm1', kind: 'llm', input: { prompt: '请总结本章内容' } }] },
    });
    const llmRun = await rt.workflow.executeTask(llmTaskId);
    expect(llmRun.status).toBe('paused_checkpoint');
    expect(llmRun.deferredReason ?? rt.workflow.getTask(llmTaskId).deferredReason).toBe('no_available_model_provider');

    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }, 60_000);
});
