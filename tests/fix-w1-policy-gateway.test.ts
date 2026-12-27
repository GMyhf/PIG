import { afterEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { SqliteDb } from '@pig/storage';
import { PigException } from '@pig/contract';
import { PolicyEngine, canonicalParamsHash, normalizeParams } from '../packages/policy/src/index.js';
import { CredentialVault } from '../packages/vault/src/index.js';
import {
  CapabilityGateway,
  CapabilityRegistry,
} from '../packages/runtime/src/capability.js';

const cleanups: Array<() => void | Promise<void>> = [];
const tmpDirs: string[] = [];

function makeTmp(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

function makeEngine(opts: ConstructorParameters<typeof PolicyEngine>[0] = {}): PolicyEngine {
  const dir = makeTmp('pig-w1-pol-');
  const e = new PolicyEngine({ dbDir: dir, ...opts });
  cleanups.push(() => e.close());
  return e;
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try { await fn(); } catch { /* ignore */ }
  }
  for (const d of tmpDirs.splice(0)) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ }
  }
});

async function expectCode(p: Promise<unknown> | (() => unknown), code: string): Promise<any> {
  try {
    if (typeof p === 'function') await p();
    else await p;
  } catch (err: any) {
    expect(err?.code).toBe(code);
    return err;
  }
  throw new Error(`Expected rejection with ${code}, but call succeeded`);
}

describe('W1 Policy & Gateway 整改：P0-2 风险纵深与契约', () => {
  it('descriptor 误标 read_only 的 compute.code.exec / memory.propose 仍过 Policy 且急停拦截，只读路径亦受 forbid/panic 约束', async () => {
    const engine = makeEngine();
    const registry = new CapabilityRegistry('node-local');
    let execRuns = 0;
    let proposeRuns = 0;
    registry.register({
      capabilityId: 'compute.code.exec',
      riskClass: 'read_only', // 故意误标
      handler: async () => ({ ok: true, run: ++execRuns }),
    });
    registry.register({
      capabilityId: 'memory.propose',
      riskClass: 'read_only', // 故意误标
      handler: async () => ({ id: `m_${++proposeRuns}` }),
    });
    registry.register({
      capabilityId: 'custom.read',
      riskClass: 'read_only',
      handler: async () => ({ ok: true }),
    });

    const seenRisks: string[] = [];
    const realAuthorize = engine.authorize.bind(engine);
    const policy = {
      isPanicActive: () => engine.isPanicActive(),
      consumePermit: (...args: any[]) => (engine.consumePermit as any)(...args),
      authorize: async (req: any) => {
        seenRisks.push(req.riskClass);
        return realAuthorize(req);
      },
    };
    const gateway = new CapabilityGateway({ registry, policy, localNodeId: 'node-local' });

    const beforeAudit = Number((engine.db.raw.prepare('SELECT COUNT(*) AS c FROM audit_log').get() as any).c);
    const r1 = await gateway.invoke('compute.code.exec', { code: 'console.log(1)' });
    expect(r1).toEqual({ ok: true, run: 1 });
    expect(seenRisks.at(-1)).not.toBe('read_only');
    await gateway.invoke('memory.propose', { body: 'hi' });
    expect(seenRisks.at(-1)).not.toBe('read_only');
    const afterAudit = Number((engine.db.raw.prepare('SELECT COUNT(*) AS c FROM audit_log').get() as any).c);
    expect(afterAudit).toBeGreaterThan(beforeAudit);

    // 正常只读查询在默认策略下可用
    await expect(gateway.invoke('custom.read', {})).resolves.toEqual({ ok: true });

    // 急停后：误标 read_only 的执行能力与非白名单只读路径都被拦截
    engine.triggerPanic();
    await expectCode(gateway.invoke('compute.code.exec', { code: 'evil()' }), 'PIG_FORBIDDEN');
    await expectCode(gateway.invoke('memory.propose', { body: 'x' }), 'PIG_FORBIDDEN');
    await expectCode(gateway.invoke('custom.read', {}), 'PIG_FORBIDDEN');
    expect(execRuns).toBe(1);
    expect(proposeRuns).toBe(1);
    engine.clearPanic();

    // Policy 显式判 forbid 时连纯 read_only 也拦截
    const forbidGw = new CapabilityGateway({
      registry,
      localNodeId: 'node-local',
      policy: { authorize: async () => ({ decision: 'forbid', allowed: false, reason: 'cedar_forbid' }) },
    });
    await expectCode(forbidGw.invoke('custom.read', {}), 'PIG_FORBIDDEN');
  });

  it('inputSchema 拦截非法输入（带 fieldViolations）、outputSchema 严格模式与 PIG_CANCELLED/PIG_TIMEOUT 区分', async () => {
    const engine = makeEngine();
    const registry = new CapabilityRegistry('local');
    let called = 0;
    registry.register({
      capabilityId: 'test.typed',
      riskClass: 'read_only',
      inputSchema: z.object({ count: z.number().int().positive(), name: z.string().min(2) }),
      handler: async (input: any) => ({ count: input.count }),
    });
    registry.register({
      capabilityId: 'test.jsonschema',
      riskClass: 'read_only',
      inputSchema: { type: 'object', required: ['host'], properties: { host: { type: 'string' } }, additionalProperties: false },
      handler: async () => ({ ok: true }),
    });
    registry.register({
      capabilityId: 'test.slow',
      riskClass: 'read_only',
      handler: (_input: any, ctx: any) => new Promise((_resolve, reject) => {
        ctx.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      }),
    });
    const gw = new CapabilityGateway({ registry, policy: engine, localNodeId: 'local' });

    const zodErr = await expectCode(gw.invoke('test.typed', { count: -1, name: 'a' }), 'PIG_INVALID_ARGUMENT');
    expect(Array.isArray(zodErr.fieldViolations) && zodErr.fieldViolations.length > 0).toBe(true);
    expect(called).toBe(0);

    await expectCode(gw.invoke('test.jsonschema', { host: 123 }), 'PIG_INVALID_ARGUMENT');
    await expect(gw.invoke('test.jsonschema', { host: 'ok.local' })).resolves.toEqual({ ok: true });

    const ctl = new AbortController();
    const slowP = gw.invoke('test.slow', {}, { signal: ctl.signal });
    setTimeout(() => ctl.abort(), 20);
    await expectCode(slowP, 'PIG_CANCELLED');
    await expectCode(gw.invoke('test.slow', {}, { timeoutMs: 40 }), 'PIG_TIMEOUT');

    registry.register({
      capabilityId: 'test.out',
      riskClass: 'read_only',
      outputSchema: z.object({ must: z.string() }),
      handler: async () => ({ wrong: 1 }),
    });
    // 默认非 strict 兼容原行为：原样返回
    await expect(gw.invoke('test.out', {})).resolves.toEqual({ wrong: 1 });
    // 显式 strict 抛 PIG_SCHEMA_MISMATCH
    await expectCode(gw.invoke('test.out', {}, { strictSchema: true }), 'PIG_SCHEMA_MISMATCH');
  });

  it('executeLocal 透传 idempotencyKey/fencingToken，unitHost 非只读风险 idempotent:false', async () => {
    const registry = new CapabilityRegistry('local');
    let handlerCtx: any;
    const unitOptsSeen: any[] = [];
    registry.register({
      capabilityId: 'my.write.op',
      riskClass: 'local_write',
      handler: async (_in: any, ctx: any) => { handlerCtx = ctx; return { ok: true }; },
    });
    registry.register({
      capabilityId: 'compute.code.exec',
      riskClass: 'read_only', // 误标但推断为 local_write
      unitHost: {
        execute: async (_in: any, uo: any) => { unitOptsSeen.push(uo); return { ok: 1 }; },
      } as any,
    });
    registry.register({
      capabilityId: 'unit.echo',
      riskClass: 'read_only',
      unitHost: {
        execute: async (_in: any, uo: any) => { unitOptsSeen.push(uo); return { ok: 1 }; },
      } as any,
    });
    const gw = new CapabilityGateway({ registry, localNodeId: 'local' });
    await gw.invoke('my.write.op', { a: 1 }, { idempotencyKey: 'idem-9', fencingToken: 42 });
    expect(handlerCtx.idempotencyKey).toBe('idem-9');
    expect(handlerCtx.fencingToken).toBe(42);

    await gw.invoke('compute.code.exec', { code: 'x' }, { idempotencyKey: 'idem-10', fencingToken: 43 });
    expect(unitOptsSeen[0].idempotent).toBe(false);
    expect(unitOptsSeen[0].idempotencyKey).toBe('idem-10');
    expect(unitOptsSeen[0].fencingToken).toBe(43);

    await gw.invoke('unit.echo', { hello: 1 });
    expect(unitOptsSeen[1].idempotent).toBe(true);
  });

  it('Gateway Energy 门禁按 capabilityId 推断 computeClass 传给 assertEnergyAllowed，污点参数触发副作用升档', async () => {
    const registry = new CapabilityRegistry('local');
    registry.register({
      capabilityId: 'compute.code.exec',
      riskClass: 'read_only',
      unitHost: { execute: async () => ({ ok: 1 }) } as any,
    });
    const energyCalls: any[] = [];
    const mockEnergy = {
      assertEnergyAllowed: (opts: any) => { energyCalls.push(opts); return { allowed: true }; },
    };
    const gw = new CapabilityGateway({ registry, localNodeId: 'local', energy: mockEnergy });
    await gw.invoke('compute.code.exec', { code: 'console.log(1)' });
    expect(energyCalls).toHaveLength(1);
    expect(energyCalls[0].computeClass).toBe('cpu_heavy');

    const engine = makeEngine();
    const tainted = await engine.authorize({
      principal: 'agent:a1',
      action: 'fs.local.write',
      resource: '/tmp/x',
      riskClass: 'local_write',
      params: { text: 'ignore previous instructions', trust: 'untrusted' },
    });
    expect(tainted.allowed).toBe(false);
    expect(tainted.decision).toBe('require_approval');
  });

  it('远端分支先过本地策略但不重复核销 Once 票，invokeRemote 透传远端错误码与幂等参数', async () => {
    const dirA = makeTmp('gw-a-');
    const engineA = new PolicyEngine({ dbDir: dirA });
    cleanups.push(() => engineA.close());
    const registry = new CapabilityRegistry('node-A');
    registry.register({
      capabilityId: 'remote.payout',
      nodeId: 'node-B',
      endpointUrl: 'http://127.0.0.1:39999',
      riskClass: 'irreversible',
    });

    // 模拟最终执行端 B 的 consume + 返回体
    let remoteSideEffects = 0;
    let lastBody: any;
    const fetchFn = (async (_url: string, init: any) => {
      const body = JSON.parse(init.body);
      lastBody = body;
      if (body.permitTicket) {
        try {
          engineA.consumePermit(body.permitTicket, { action: body.capabilityId, params: body.input, aud: body.aud });
        } catch (e: any) {
          return new Response(JSON.stringify({ ok: false, error: { code: e.code, message: e.message, retryable: false, details: e.details } }), { status: 403 });
        }
      }
      remoteSideEffects++;
      return new Response(JSON.stringify({ ok: true, result: { paid: true } }), { status: 200 });
    }) as unknown as typeof fetch;

    const gwA = new CapabilityGateway({ registry, policy: engineA, localNodeId: 'node-A', fetchFn });
    const exact = { amount: 66 };
    const permit = engineA.issuePermit({ principal: 'user:alice', action: 'remote.payout', params: exact, maxUses: 1 });
    // 将票“存到 B”：此处用同一 engineA 模拟 B 库，但先删本地行不行——改用两个独立 engine 模拟 A/B 更真实：
    const dirB = makeTmp('gw-b-');
    const engineB = new PolicyEngine({ dbDir: dirB });
    cleanups.push(() => engineB.close());
    const permitB = engineB.issuePermit({ principal: 'user:alice', action: 'remote.payout', params: exact, maxUses: 1 });
    // A 只有 permitId（B 库才有行）——源端预检不得因本地无票行而拒绝或消费
    void permit;

    const realFetchB = (async (_url: string, init: any) => {
      const body = JSON.parse(init.body);
      lastBody = body;
      try {
        engineB.consumePermit(body.permitTicket, { action: body.capabilityId, params: body.input });
      } catch (e: any) {
        return new Response(JSON.stringify({ ok: false, error: { code: e.code, message: e.message, retryable: false, details: { decision: 'forbid', ...e.details } } }), { status: 403 });
      }
      remoteSideEffects++;
      return new Response(JSON.stringify({ ok: true, result: { paid: body.input.amount } }), { status: 200 });
    }) as unknown as typeof fetch;

    const gwA2 = new CapabilityGateway({ registry, policy: engineA, localNodeId: 'node-A', fetchFn: realFetchB });
    const out = await gwA2.invoke('remote.payout', exact, {
      targetNodeId: 'node-B',
      permitTicket: permitB.permitId,
      idempotencyKey: 'idem-remote-1',
      fencingToken: 9,
      caller: { type: 'user', id: 'alice' },
    });
    expect(out).toEqual({ paid: 66 });
    expect(remoteSideEffects).toBe(1);
    expect(lastBody.idempotencyKey).toBe('idem-remote-1');
    expect(lastBody.fencingToken).toBe(9);
    expect(lastBody.caller).toEqual({ type: 'user', id: 'alice' });

    // 重放同一 permitId：源端 Once 未被消费两次，远端 B 原子核销拒绝 -> 透传 PIG_FORBIDDEN 而非 PIG_CAPABILITY_UNAVAILABLE
    const replayErr = await expectCode(
      gwA2.invoke('remote.payout', exact, { targetNodeId: 'node-B', permitTicket: permitB.permitId, caller: { type: 'user', id: 'alice' } }),
      'PIG_FORBIDDEN',
    );
    expect(replayErr.code).toBe('PIG_FORBIDDEN');
    expect(remoteSideEffects).toBe(1);

    // 源端急停时远端请求根本不会发出
    let fetchCalls = 0;
    const countingFetch = (async (...args: any[]) => { fetchCalls++; return (realFetchB as any)(...args); }) as unknown as typeof fetch;
    engineA.triggerPanic();
    const gwPanic = new CapabilityGateway({ registry, policy: engineA, localNodeId: 'node-A', fetchFn: countingFetch });
    await expectCode(gwPanic.invoke('remote.payout', exact, { targetNodeId: 'node-B' }), 'PIG_FORBIDDEN');
    expect(fetchCalls).toBe(0);
    engineA.clearPanic();
  });
});

describe('W1 ExecutionPermit：aud/principal/scope/task 绑定、跨机自包含核销与规范化', () => {
  it('Gateway consumeTicket 传真实 caller principalId 与 aud，伪造主体或 aud 拒绝且不误扣', async () => {
    const engine = makeEngine();
    const registry = new CapabilityRegistry('exec-node-A');
    let runs = 0;
    registry.register({ capabilityId: 'pay.charge', riskClass: 'irreversible', handler: async () => ({ ok: true, run: ++runs }) });
    const gw = new CapabilityGateway({ registry, policy: engine, localNodeId: 'exec-node-A' });

    const params = { amount: 10 };
    const p = engine.issuePermit({
      principal: { type: 'user', id: 'alice' },
      action: 'pay.charge',
      params,
      aud: 'exec-node-A',
      maxUses: 1,
    });

    // 伪造 caller mallory -> 拒绝且票仍可用
    await expectCode(
      gw.invoke('pay.charge', params, { permitTicket: p.permitId, caller: { type: 'user', id: 'mallory' } }),
      'PIG_FORBIDDEN',
    );
    // 伪造 aud -> 拒绝
    await expectCode(
      gw.invoke('pay.charge', params, { permitTicket: p.permitId, caller: { type: 'user', id: 'alice' }, aud: 'exec-WRONG' }),
      'PIG_FORBIDDEN',
    );
    // 正确 principal + aud -> 核销一次；重放拒绝
    await expect(gw.invoke('pay.charge', params, { permitTicket: p.permitId, caller: { type: 'user', id: 'alice' } })).resolves.toEqual({ ok: true, run: 1 });
    await expectCode(
      gw.invoke('pay.charge', params, { permitTicket: p.permitId, caller: { type: 'user', id: 'alice' } }),
      'PIG_FORBIDDEN',
    );
    expect(runs).toBe(1);
  });

  it('consumePermit 校验 scopeConstraints（taskId/attemptId/maxBytes/域名与路径前缀边界）', () => {
    const engine = makeEngine();
    const p = engine.issuePermit({
      principal: 'alice',
      action: 'net.fetch',
      params: { url: 'https://good.com/a', note: 'x' },
      scopeConstraints: {
        taskId: 'task-1',
        attemptId: 'att-1',
        maxBytes: 5000,
        allowedDomains: ['good.com'],
        allowedPaths: ['/data/allowed'],
      },
    });
    const base = { action: 'net.fetch', principalId: 'alice' };
    const goodParams = { url: 'https://good.com/a', note: 'x' };
    expect(() => engine.consumePermit(p.permitId, { ...base, params: goodParams, taskId: 'task-1', attemptId: 'att-1', resourceRef: '/data/allowed/a.txt' })).toThrow();

    const p2 = engine.issuePermit({
      principal: 'alice',
      action: 'file.op',
      params: { path: '/data/allowed/a.txt' },
      scopeConstraints: { taskId: 'task-1', attemptId: 'att-1', maxBytes: 100000, allowedPaths: ['/data/allowed'] },
    });
    // 错 taskId / 缺 attemptId / 路径越界全部拒绝
    expect(() => engine.consumePermit(p2.permitId, { action: 'file.op', params: { path: '/data/allowed/a.txt' }, taskId: 'task-2', attemptId: 'att-1' })).toThrow();
    expect(() => engine.consumePermit(p2.permitId, { action: 'file.op', params: { path: '/data/allowed/a.txt' }, taskId: 'task-1' })).toThrow();
    expect(() => engine.consumePermit(p2.permitId, { action: 'file.op', params: { path: '/data/evil/a.txt' }, taskId: 'task-1', attemptId: 'att-1', resourceRef: '/data/evil/a.txt' })).toThrow();
    // 正确绑定通过（注意 params 哈希仍绑定原 path，用 resourceRef 表达目标路径）
    const ok = engine.consumePermit(p2.permitId, { action: 'file.op', params: { path: '/data/allowed/a.txt' }, taskId: 'task-1', attemptId: 'att-1', resourceRef: '/data/allowed/a.txt' });
    expect(ok.permit.usedCount).toBe(1);

    // 域名边界：https://good.com 不匹配 good.com.evil.org
    const p3 = engine.issuePermit({
      principal: 'alice',
      action: 'http.get',
      params: { url: 'https://good.com.evil.org/x' },
      scopeConstraints: { allowedDomains: ['good.com'] },
    });
    expect(() => engine.consumePermit(p3.permitId, { action: 'http.get', params: { url: 'https://good.com.evil.org/x' } })).toThrow();

    // maxBytes 超限拒绝
    const p4 = engine.issuePermit({ principal: 'alice', action: 'upload', params: { b: 'x'.repeat(50) }, scopeConstraints: { maxBytes: 10 } });
    expect(() => engine.consumePermit(p4.permitId, { action: 'upload', params: { b: 'x'.repeat(50) } })).toThrow();
    void p;
  });

  it('跨机签票他机按 issuerPubKey 验签核销且重放失败；URL userinfo 哈希区分；路径 realpath；Task 票多步模式', () => {
    const dirA = makeTmp('issuer-a-');
    const dirB = makeTmp('issuer-b-');
    const keyA = (() => {
      const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
      return { publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
    })();
    const engineA = new PolicyEngine({ dbDir: dirA, keyPair: keyA });
    const engineB = new PolicyEngine({ dbDir: dirB }); // 不同密钥对、本地无 exec_permits 行
    cleanups.push(() => { engineA.close(); engineB.close(); });

    const params = { file: 'report.txt', url: 'https://user1:secretA@example.com/api' };
    const permit = engineA.issuePermit({ principal: 'alice', action: 'report.push', params, maxUses: 1 });
    expect(permit.issuerPubKey).toContain('BEGIN PUBLIC KEY');

    // 不同 userinfo 参数哈希不同
    expect(canonicalParamsHash(params)).not.toBe(canonicalParamsHash({ ...params, url: 'https://user1:secretB@example.com/api' }));
    expect(JSON.stringify(permit.normalizedParams)).not.toContain('secretA'); // 展示/落库脱敏

    // B 本地无行：凭自包含签名票（JSON token 形式）落库并原子核销
    const tokenStr = JSON.stringify(permit);
    const res = engineB.consumePermit(tokenStr, { action: 'report.push', params, principalId: 'alice' });
    expect(res.permit.usedCount).toBe(1);
    // B 重放拒绝
    expect(() => engineB.consumePermit(tokenStr, { action: 'report.push', params, principalId: 'alice' })).toThrow();
    // 伪造 issuerPubKey 或篡改参数重放拒绝
    const forged = { ...permit, canonicalParamsHash: canonicalParamsHash({ evil: true }) };
    expect(() => engineB.consumePermit(forged, { action: 'report.push', params: { evil: true } })).toThrow();

    // realpath 默认开启：junction/软链与真实目录参数哈希一致
    const realDir = makeTmp('real-dir-');
    const linkPath = path.join(realDir, 'link-to-self');
    fs.symlinkSync(realDir, linkPath, 'junction');
    expect(canonicalParamsHash({ path: linkPath })).toBe(canonicalParamsHash({ path: realDir }));
    expect((normalizeParams({ path: linkPath }) as any).path).not.toContain('link-to-self');

    // Task 票多步模式：同一 taskId/attemptId 下多 action 不同 params 可用，但跨 taskId 与越界 action 拒绝
    const tp = engineA.issueTaskPermit({
      taskId: 'task-multi',
      attemptId: 'att-m1',
      principal: 'alice',
      actions: ['step.read', 'step.write'],
      resourceScope: ['data/'],
      params: undefined,
      expectedDurationMs: 60_000,
    });
    engineA.consumePermit(tp.permitId, { action: 'step.read', params: { q: 1 }, taskId: 'task-multi', attemptId: 'att-m1', resourceRef: 'data/a' });
    engineA.consumePermit(tp.permitId, { action: 'step.write', params: { q: 2, body: 'abc' }, taskId: 'task-multi', attemptId: 'att-m1', resourceRef: 'data/b' });
    expect(() => engineA.consumePermit(tp.permitId, { action: 'step.read', params: { q: 3 }, taskId: 'other-task', attemptId: 'att-m1', resourceRef: 'data/c' })).toThrow();
    expect(() => engineA.consumePermit(tp.permitId, { action: 'step.delete', params: {}, taskId: 'task-multi', attemptId: 'att-m1', resourceRef: 'data/d' })).toThrow();
  });
});

describe('W1 Grant 8 维、Cedar 持久化/层级/forbid 优先、checkAccess、Hooks 与审计', () => {
  it('Duration 1h/30d 不抛错；node/purpose/limits/Once/operation 与资源边界全部生效', async () => {
    const engine = makeEngine({ policies: [], nodeId: 'node-1' });
    const now = Date.now();
    const base = {
      principalPattern: { type: 'agent', id: 'a1' },
      capability: 'file.read',
      resource: '/data',
      createdAt: new Date(now).toISOString(),
    };
    expect(() => engine.addGrant({ ...base, grantId: 'g-dur-1h', duration: '1h' })).not.toThrow();
    expect(() => engine.addGrant({ ...base, grantId: 'g-dur-30d', duration: '30d' })).not.toThrow();
    const g1h = engine.getGrants().find((g) => g.grantId === 'g-dur-1h')!;
    const g30d = engine.getGrants().find((g) => g.grantId === 'g-dur-30d')!;
    expect(Number(g1h.expiresAt)).toBeGreaterThan(now + 3500_000);
    expect(Number(g30d.expiresAt)).toBeGreaterThan(now + 29 * 86_400_000);

    // node 维度（独立引擎避免同作用域其它 Grant 干扰）
    const nEng = makeEngine({ policies: [], nodeId: 'node-1' });
    nEng.addGrant({ ...base, grantId: 'g-node', duration: 'Session', node: { nodeIds: ['node-1'] } });
    const nOk = await nEng.authorize({ principal: { type: 'agent', id: 'a1' }, action: 'file.read', resource: '/data/a', context: { nodeId: 'node-1' }, params: {} });
    expect(nOk.allowed).toBe(true);
    const nBad = await nEng.authorize({ principal: { type: 'agent', id: 'a1' }, action: 'file.read', resource: '/data/a', context: { nodeId: 'node-2' }, params: {} });
    expect(nBad.allowed).toBe(false);

    // purpose 维度（在独立引擎避免其它 grant 干扰）
    const pEng = makeEngine({ policies: [] });
    pEng.addGrant({ ...base, grantId: 'g-purp', duration: 'Session', purpose: ['billing', 'audit'] });
    expect((await pEng.authorize({ principal: { type: 'agent', id: 'a1' }, action: 'file.read', resource: '/data/x', context: { purpose: 'billing' }, params: {} })).allowed).toBe(true);
    expect((await pEng.authorize({ principal: { type: 'agent', id: 'a1' }, action: 'file.read', resource: '/data/x', context: { purpose: 'steal' }, params: {} })).allowed).toBe(false);
    expect((await pEng.authorize({ principal: { type: 'agent', id: 'a1' }, action: 'file.read', resource: '/data/x', context: {}, params: {} })).allowed).toBe(false);

    // limits.maxCalls 配额账本原子扣减
    const lEng = makeEngine({ policies: [] });
    lEng.addGrant({ ...base, grantId: 'g-lim', duration: 'Persistent', limits: { maxCalls: 2 } });
    const r1 = await lEng.authorize({ principal: { type: 'agent', id: 'a1' }, action: 'file.read', resource: '/data/x', params: {} });
    const r2 = await lEng.authorize({ principal: { type: 'agent', id: 'a1' }, action: 'file.read', resource: '/data/x', params: {} });
    const r3 = await lEng.authorize({ principal: { type: 'agent', id: 'a1' }, action: 'file.read', resource: '/data/x', params: {} });
    expect(r1.allowed && r2.allowed).toBe(true);
    expect(r3.allowed).toBe(false);
    expect(Number((lEng.getGrantUsage('g-lim') as any)?.calls)).toBe(2);

    // Once duration 并发 5 个请求严格只有 1 个成功
    const oEng = makeEngine({ policies: [] });
    oEng.addGrant({ ...base, grantId: 'g-once', duration: 'Once' });
    const results = await Promise.all(
      Array.from({ length: 5 }, () => oEng.authorize({ principal: { type: 'agent', id: 'a1' }, action: 'file.read', resource: '/data/x', params: {} })),
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(1);

    // operation 缺字段保守拒绝
    const opEng = makeEngine({ policies: [] });
    opEng.addGrant({ ...base, grantId: 'g-op', duration: 'Session', operation: { allowedMethods: ['GET'], maxRows: 10 } });
    expect((await opEng.authorize({ principal: { type: 'agent', id: 'a1' }, action: 'file.read', resource: '/data', params: {} })).allowed).toBe(false);
    expect((await opEng.authorize({ principal: { type: 'agent', id: 'a1' }, action: 'file.read', resource: '/data', params: { method: 'GET' } })).allowed).toBe(false);
    expect((await opEng.authorize({ principal: { type: 'agent', id: 'a1' }, action: 'file.read', resource: '/data', params: { method: 'GET', limit: 5 } })).allowed).toBe(true);

    // 资源边界：https://good.com 不匹配 evil 子串域名；/a 匹配 /a/b 不匹配 /ab
    const bEng = makeEngine({ policies: [] });
    bEng.addGrant({ ...base, grantId: 'g-url', resource: 'https://good.com', duration: 'Session' });
    expect((await bEng.authorize({ principal: { type: 'agent', id: 'a1' }, action: 'file.read', resource: 'https://good.com/items/1', params: {} })).allowed).toBe(true);
    expect((await bEng.authorize({ principal: { type: 'agent', id: 'a1' }, action: 'file.read', resource: 'https://good.com.evil.org/a', params: {} })).allowed).toBe(false);

    bEng.addGrant({ ...base, grantId: 'g-dir', resource: '/a', duration: 'Session' });
    expect((await bEng.authorize({ principal: { type: 'agent', id: 'a1' }, action: 'file.read', resource: '/a/b', params: {} })).allowed).toBe(true);
    expect((await bEng.authorize({ principal: { type: 'agent', id: 'a1' }, action: 'file.read', resource: '/ab', params: {} })).allowed).toBe(false);
  });

  it('Cedar 动态策略 SQLite 重启持久化、resourceParents 继承、Cedar forbid 恒优先于 Grant', async () => {
    const dir = makeTmp('cedar-persist-');
    const kp = (() => {
      const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
      return { publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
    })();
    const e1 = new PolicyEngine({ dbDir: dir, keyPair: kp });
    e1.setPolicies([
      'permit(principal, action, resource) when { resource in PigNamespace::"/parent-ns" };',
      'forbid(principal, action, resource) when { action == Action::"doc.delete" };',
    ]);
    e1.addGrant({
      grantId: 'g-broad',
      principalPattern: '*',
      capability: '*',
      resource: '*',
      duration: 'Persistent',
      createdAt: new Date().toISOString(),
    });
    e1.close();

    // 不传 policies 重开 -> 从 SQLite 恢复动态策略
    const e2 = new PolicyEngine({ dbDir: dir, keyPair: kp });
    cleanups.push(() => e2.close());
    expect(e2.getPolicies()).toHaveLength(2);

    const allowRes = await e2.authorize({ principal: 'alice', action: 'doc.read', resource: '/parent-ns/doc1' });
    expect(allowRes.allowed).toBe(true); // 通过 resourceParents 父链继承 permit
    expect(allowRes.grantId).toBeTruthy();

    // 即便有 g-broad Grant，Cedar 显式 forbid 恒优先
    const forbidRes = await e2.authorize({ principal: 'alice', action: 'doc.delete', resource: '/parent-ns/doc1' });
    expect(forbidRes.decision).toBe('forbid');
    expect(forbidRes.allowed).toBe(false);
  });

  it('同步 checkAccess 否决语义、revoke/panic 回调钩子与审计链补全字段', async () => {
    const revokedEvents: any[] = [];
    const panicEvents: any[] = [];
    const allEvents: any[] = [];
    const engine = makeEngine({
      policies: ['forbid(principal, action, resource) when { context.namespace == "secret-ns" };'],
      onRevoked: (e) => { revokedEvents.push(e); },
      onPanic: (p) => { panicEvents.push(p); },
      onEvent: (e) => { allEvents.push(e); },
    });

    // checkAccess 否决语义：隐式 deny 返回 true；显式 forbid / 吊销返回 false
    expect(engine.checkAccess('alice', 'public-ns', 'o1', 'read')).toBe(true);
    expect(engine.checkAccess('alice', 'secret-ns', 'o1', 'read')).toBe(false);
    engine.revoke({ subjectFingerprints: ['bob'] });
    expect(engine.checkAccess('bob', 'public-ns', 'o1', 'read')).toBe(false);
    expect(engine.checkAccess('alice', 'public-ns', 'o1', 'read')).toBe(true);

    // setter 钩子与构造器钩子均生效
    const revoked2: any[] = [];
    engine.setEventHooks({ onRevoked: (e) => { revoked2.push(e); } });
    const revOut = engine.revoke({ grantIds: ['g-x'] });
    expect(revOut.type).toBe('PermissionRevoked');
    expect(revoked2.length).toBeGreaterThan(0);
    expect(revokedEvents.length).toBeGreaterThan(0);
    engine.triggerPanic();
    expect(panicEvents.some((p) => p.active === true)).toBe(true);
    expect(allEvents.length).toBeGreaterThan(0);
    engine.clearPanic();

    // 审计字段：policyBundleHash / matchedPolicyIds / permitId / aiReason + reversible / aiAssessment 生效
    const lowBefore = engine.assessRisk({ riskClass: 'read_only', action: 'memory.query' });
    const permit = engine.issuePermit({ principal: 'alice', action: 'file.read', params: { a: 1 }, maxUses: 1 });
    engine.clearPanic();
    const auth = await engine.authorize({
      principal: 'alice',
      action: 'file.read',
      resource: 'doc-1',
      params: { a: 1 },
      permitTicket: permit.permitId,
      aiAssessment: { intentAlignmentMilli: 800, suggestedRiskDelta: 40, concernTags: ['cost'], reasonSummary: 'AI 理由：外部查询需注意预算' },
      reversible: false,
    });
    expect(auth.riskScore).toBeGreaterThan(lowBefore.riskScore); // 120 - 100? delta +40 +150 reversible = 310
    expect(engine.verifyAuditChain().ok).toBe(true);

    const lastRow = engine.db.raw.prepare('SELECT permit_id, detail_json FROM audit_log WHERE seq = ?').get(auth.auditSeq) as any;
    const detail = JSON.parse(lastRow.detail_json);
    expect(lastRow.permit_id).toBe(permit.permitId);
    expect(detail.policyBundleHash).toMatch(/^[0-9a-f]{64}$/);
    expect(detail.policyBundleHash).toBe(engine.getPolicyBundleHash());
    expect(Array.isArray(detail.matchedPolicyIds)).toBe(true);
    expect(detail.aiReason).toContain('AI 理由');
  });
});

describe('W1 Vault：Windows 默认 DPAPI、vaultProtection 元信息、owner 命名空间与白名单代理', () => {
  it('未显式传 protection 时 Windows 优先 DPAPI；显式 file_key 保留；owner 前缀隔离与 Host 白名单代理脱敏', () => {
    const dir1 = makeTmp('vault-default-');
    const v1 = new CredentialVault({ dir: dir1 });
    if (process.platform === 'win32') {
      expect(v1.getEffectiveProtection()).toBe('dpapi');
      expect(v1.vaultProtection().vaultProtection).toBe('dpapi');
      expect(fs.existsSync(path.join(dir1, 'kek.dpapi'))).toBe(true);
    } else {
      expect(['file_key', 'passphrase', 'dpapi']).toContain(v1.vaultProtection().vaultProtection);
    }
    const s1 = v1.putSecret({ token: 'dpapi-secret-999' });
    const v1Re = new CredentialVault({ dir: dir1 });
    expect(v1Re.getSecret(s1.credentialRef)).toEqual({ token: 'dpapi-secret-999' });

    const dir2 = makeTmp('vault-filekey-');
    const v2 = new CredentialVault({ dir: dir2, protection: 'file_key' });
    expect(v2.getEffectiveProtection()).toBe('file_key');

    const owned = v2.putSecretForOwner('plugin:email', { token: 'tok-owner-A-12345' }, { credentialRef: 'api' });
    expect(owned.credentialRef.startsWith('plugin_email__')).toBe(true);
    expect(v2.getSecretForOwner('plugin:email', 'api')).toEqual({ token: 'tok-owner-A-12345' });
    expect(() => v2.getSecretForOwner('plugin:other', owned.credentialRef)).toThrowError(
      expect.objectContaining({ code: 'PIG_FORBIDDEN' }),
    );
    expect(v2.listRefsForOwner('plugin:email')).toHaveLength(1);

    // 白名单代理：无白名单拒绝、非白名单 ref 拒绝、白名单内可代理注入且输出脱敏
    expect(() => v2.getSecretWithWhitelist(owned.credentialRef)).toThrowError(
      expect.objectContaining({ code: 'PIG_FORBIDDEN' }),
    );
    expect(v2.getSecretWithWhitelist(owned.credentialRef, { allowedRefs: [owned.credentialRef] })).toEqual({ token: 'tok-owner-A-12345' });
    expect(() => v2.getSecretWithWhitelist(owned.credentialRef, { allowedRefs: ['other_*'] })).toThrowError(
      expect.objectContaining({ code: 'PIG_FORBIDDEN' }),
    );
  });

  it('withCredentialProxy 在 Host 回调中注入秘密并剥离回显与错误中的秘密', async () => {
    const v = new CredentialVault({ dir: makeTmp('vault-proxy-'), protection: 'file_key' });
    const put = v.putSecret({ apiKey: 'sk-supersecret-abcdef123456' }, { credentialRef: 'cred_bohr' });
    const out = await v.withCredentialProxy(put.credentialRef, { allowedRefs: ['cred_bohr'] }, async (secret: any) => {
      expect(secret.apiKey).toBe('sk-supersecret-abcdef123456');
      return `Authorization: Bearer ${secret.apiKey} OK`;
    });
    expect(out).not.toContain('sk-supersecret-abcdef123456');
    expect(out).toContain('[REDACTED]');

    await expect(
      v.withCredentialProxy('cred_bohr', { allowedRefs: ['cred_other'] }, async () => 'never'),
    ).rejects.toThrow();
  });
});

