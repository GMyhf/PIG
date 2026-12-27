import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PigException } from '@pig/contract';
import { SqliteDb } from '@pig/storage';
import { PolicyEngine } from '@pig/policy';
import { CredentialVault } from '@pig/vault';
import { ProviderCore } from '@pig/provider-core';
import type { ProviderConfig } from '@pig/provider-core';
import { EnergyCore } from '@pig/energy-core';
import { CalcCore } from '@pig/calc-core';
import { WorkflowEngine } from '@pig/workflow-core';
import type { WorkflowSpec } from '@pig/workflow-core';

const cleanups: Array<() => void | Promise<void>> = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    try {
      await fn();
    } catch {
      // best-effort teardown
    }
  }
  while (tmpDirs.length) {
    const d = tmpDirs.pop()!;
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore Windows file lock lag
    }
  }
});

function makeTmpDir(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pig-wx-${label}-`));
  tmpDirs.push(dir);
  return dir;
}

function trackDb(filePath: string): SqliteDb {
  const db = new SqliteDb(filePath);
  cleanups.push(() => db.close());
  return db;
}

async function captureError(run: () => unknown | Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (err) {
    return err;
  }
  throw new Error('Expected operation to throw, but it succeeded');
}

interface MockOpenAIHandle {
  port: number;
  baseUrl: string;
  requests: Array<{ url?: string; authorization?: string; body: Record<string, any> }>;
  close: () => Promise<void>;
}

async function startMockOpenAI(port = 0, tag = 'MOCK'): Promise<MockOpenAIHandle> {
  const requests: MockOpenAIHandle['requests'] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (req.method === 'GET' && req.url?.endsWith('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-model', object: 'model' }] }));
        return;
      }
      if (req.method === 'POST' && req.url?.endsWith('/chat/completions')) {
        const body = raw ? (JSON.parse(raw) as Record<string, any>) : {};
        requests.push({ url: req.url, authorization: req.headers.authorization as string | undefined, body });
        const content = `${tag}_REPLY_${requests.length}`;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: `chatcmpl-${tag}-${requests.length}`,
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: typeof body.model === 'string' ? body.model : 'mock-model',
            choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 },
          }),
        );
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  const actualPort = (server.address() as AddressInfo).port;

  return {
    port: actualPort,
    baseUrl: `http://127.0.0.1:${actualPort}/v1`,
    requests,
    close: async () => {
      if (!server.listening) return;
      const done = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await done;
    },
  };
}

describe('跨 Core 集成：Policy + Permit + Workflow + Provider + Vault + Calc + Energy', () => {
  it('场景 A：Once ExecutionPermit 端到端防重放（require_approval 挂起 → 签票恢复 → 重放拒绝）', async () => {
    const dir = makeTmpDir('permit-once');
    const runtimeDb = trackDb(path.join(dir, 'runtime.db'));
    const policy = new PolicyEngine({ db: runtimeDb }); // default Cedar policies
    cleanups.push(() => policy.close());

    const capabilityId = 'external.payment.charge';
    const stepInput = { orderId: 'ord-20261224-001', amountCents: 4200 };
    let sideEffectRuns = 0;
    const receiptFile = path.join(dir, 'side-effects.log');

    // CapabilityGateway seam: enforces permit via real PolicyEngine atomic consume before real side effect.
    const gateway = {
      invoke: async (cap: string, input: any, opts?: { permitTicket?: string; caller?: any }) => {
        if (cap !== capabilityId) throw new Error(`unexpected capability ${cap}`);
        if (opts?.permitTicket) {
          policy.consumePermit(opts.permitTicket, {
            action: capabilityId,
            params: input,
            principalId: 'alice',
          });
        } else {
          const auth = await policy.authorize({
            principal: { type: 'user', id: 'alice' },
            action: capabilityId,
            resource: capabilityId,
            params: input,
            riskClass: 'external_side_effect',
          });
          if (!auth.allowed) {
            throw new PigException('PIG_FORBIDDEN', auth.reason, {
              retryable: false,
              details: { decision: auth.decision, reason: auth.reason },
            });
          }
        }
        sideEffectRuns += 1;
        fs.appendFileSync(receiptFile, JSON.stringify({ run: sideEffectRuns, input, at: Date.now() }) + '\n');
        return { ok: true, receiptId: `rcpt_${sideEffectRuns}`, orderId: input.orderId };
      },
    };

    const engine = new WorkflowEngine({
      db: runtimeDb,
      nodeId: 'node_wf_policy',
      policy,
      gateway,
    });
    cleanups.push(() => engine.close());

    const dag: WorkflowSpec = {
      name: 'once-payment-dag',
      steps: [
        {
          stepId: 'charge',
          kind: 'capability',
          capabilityId,
          input: stepInput,
          sideEffectClass: 'side_effect',
          retry: { maxAttempts: 1 },
        },
      ],
    };

    const taskId = engine.createTask({
      goal: '扣款一次并出具回执',
      dag,
      originPrincipal: 'alice',
    });

    // 1. Default PolicyEngine has no permit/grant -> require_approval -> paused_input_required.
    const firstRun = await engine.executeTask(taskId, { caller: { type: 'user', id: 'alice' } });
    expect(firstRun.status).toBe('paused_input_required');
    expect(firstRun.interruptId).toBeTruthy();
    expect(sideEffectRuns).toBe(0);
    const pausedTask = engine.getTask(taskId);
    expect(pausedTask.status).toBe('paused_input_required');

    // 2. Issue Once permit (maxUses = 1) and resume with approve_once + permitTicket.
    const permit = policy.issuePermit({
      principal: { type: 'user', id: 'alice' },
      action: capabilityId,
      resourceRef: capabilityId,
      params: stepInput,
      maxUses: 1,
    });
    expect(permit.maxUses).toBe(1);

    const resumeRes = await engine.resumeTask(taskId, {
      interruptId: firstRun.interruptId,
      userDecision: 'approve_once',
      permitTicket: permit.permitId,
    });
    expect(resumeRes.status).toBe('succeeded');
    expect(sideEffectRuns).toBe(1);
    expect(fs.readFileSync(receiptFile, 'utf8').trim().split('\n')).toHaveLength(1);

    const permitRow = runtimeDb.raw
      .prepare('SELECT used_count, max_uses FROM exec_permits WHERE permit_id = ?')
      .get(permit.permitId) as { used_count: number; max_uses: number };
    expect(Number(permitRow.used_count)).toBe(1);
    expect(Number(permitRow.max_uses)).toBe(1);

    // 3a. Direct replay via policy.consumePermit -> PIG_FORBIDDEN.
    const directReplayErr = await captureError(() =>
      policy.consumePermit(permit.permitId, {
        action: capabilityId,
        params: stepInput,
        principalId: 'alice',
      }),
    );
    expect((directReplayErr as PigException).code).toBe('PIG_FORBIDDEN');
    expect(sideEffectRuns).toBe(1);

    // 3b. End-to-end replay through a fresh Workflow task using the SAME Once ticket -> gateway consume blocks, 0 extra side effects.
    const task2 = engine.createTask({ goal: '重放同一扣款票', dag, originPrincipal: 'alice' });
    const r2Paused = await engine.executeTask(task2, { caller: { type: 'user', id: 'alice' } });
    expect(r2Paused.status).toBe('paused_input_required');
    const r2Resume = await engine.resumeTask(task2, {
      interruptId: r2Paused.interruptId,
      userDecision: 'approve_once',
      permitTicket: permit.permitId,
    });
    expect(r2Resume.status).toBe('failed');
    expect(sideEffectRuns).toBe(1);
    expect(fs.readFileSync(receiptFile, 'utf8').trim().split('\n')).toHaveLength(1);
    const task2After = engine.getTask(task2);
    expect(task2After.status).toBe('failed');
    const errCode = task2After.error?.code ?? task2After.steps?.[0]?.error?.code;
    expect(errCode).toBe('PIG_FORBIDDEN');
  });

  it('场景 B：Internet Offline（公网 Provider 不可达熔断）自动切换可达 LAN Owned 模型，真实 Vault 密钥注入 Header', async () => {
    const dir = makeTmpDir('lan-failover');
    const vault = new CredentialVault({ dir: path.join(dir, 'vault'), protection: 'file_key' });
    const cloudKey = 'sk-cloud-secret-must-not-leak-999888';
    const lanKey = 'lan-local-key-777666';

    const { credentialRef: cloudCredRef } = vault.putSecret({ apiKey: cloudKey }, { label: 'cloud-dead' });
    const { credentialRef: lanCredRef } = vault.putSecret({ apiKey: lanKey }, { label: 'lan-owned' });
    expect(vault.getSecret<{ apiKey: string }>(lanCredRef).apiKey).toBe(lanKey);

    // Running LAN OpenAI-compatible server bound first so its port stays reserved.
    const lanServer = await startMockOpenAI(0, 'LAN_OK');
    cleanups.push(() => lanServer.close());

    // Allocate then close a port to simulate unreachable WAN/cloud endpoint.
    const deadProbe = await startMockOpenAI(0, 'DEAD');
    const closedPort = deadProbe.port;
    await deadProbe.close();

    const provider = new ProviderCore({ vault, circuitCooldownMs: 10_000 });
    const cloudCfg: ProviderConfig = {
      providerId: 'cloud-public-dead',
      type: 'openai-compatible',
      baseUrl: `http://127.0.0.1:${closedPort}/v1`,
      models: ['mock-model'],
      defaultModel: 'mock-model',
      credentialRef: cloudCredRef,
      deployment: 'cloud',
      isOwnedEndpoint: false,
      timeoutMs: 2000,
    };
    const lanCfg: ProviderConfig = {
      providerId: 'lan-local-owned',
      type: 'openai-compatible',
      baseUrl: lanServer.baseUrl,
      models: ['mock-model'],
      defaultModel: 'mock-model',
      credentialRef: lanCredRef,
      deployment: 'lan',
      isOwnedEndpoint: true,
      timeoutMs: 3000,
    };
    provider.addProvider(cloudCfg);
    provider.addProvider(lanCfg);

    // No plaintext keys retained in provider config / listProviders().
    const listedJson = JSON.stringify(provider.listProviders());
    expect(listedJson).not.toContain(cloudKey);
    expect(listedJson).not.toContain(lanKey);

    // preferOwned: false -> keep configured priority order so cloud-dead is candidate #1, then failover to LAN candidate #2.
    const res = await provider.complete({
      modelId: 'mock-model',
      messages: [{ role: 'user', content: 'Internet 断开后请回答局域网模型状态' }],
      preferOwned: false,
      timeoutMs: 3000,
    });
    expect(res.providerId).toBe('lan-local-owned');
    expect(res.deployment).toBe('lan');
    expect(res.content).toBe('LAN_OK_REPLY_1');

    expect(lanServer.requests).toHaveLength(1);
    expect(lanServer.requests[0].authorization).toBe(`Bearer ${lanKey}`);
    expect(JSON.stringify(lanServer.requests[0].body)).toContain('Internet 断开后');

    // Cloud provider circuit breaker opened -> unavailable in target listing and skipped on subsequent call.
    const targets = await provider.listTargets();
    const cloudTarget = targets.find((t) => t.providerId === 'cloud-public-dead')!;
    expect(cloudTarget.available).toBe(false);
    expect(cloudTarget.reason).toContain('circuit_open');

    const res2 = await provider.complete({
      modelId: 'mock-model',
      messages: [{ role: 'user', content: '第二次直接走健康 LAN' }],
      preferOwned: false,
    });
    expect(res2.providerId).toBe('lan-local-owned');
    expect(lanServer.requests).toHaveLength(2);
  });

  it('场景 C：单机彻底离线 LLM 挂起 paused_checkpoint、本地 transform 持久落盘，重启引擎与模型后恢复成功', async () => {
    const dir = makeTmpDir('wf-offline');
    const dbFile = path.join(dir, 'runtime.db');
    const vault = new CredentialVault({ dir: path.join(dir, 'vault'), protection: 'file_key' });
    const apiKey = 'offline-recovery-secret-key-123456';
    const { credentialRef } = vault.putSecret({ apiKey }, { label: 'local-llm-recovery' });

    // Reserve a local port via real HTTP server, then close it to simulate completely offline LLM.
    const initialSrv = await startMockOpenAI(0, 'BOOT');
    const reservedPort = initialSrv.port;
    await initialSrv.close();

    const providerCfg: ProviderConfig = {
      providerId: 'local-only-llm',
      type: 'openai-compatible',
      baseUrl: `http://127.0.0.1:${reservedPort}/v1`,
      models: ['mock-model'],
      defaultModel: 'mock-model',
      credentialRef,
      deployment: 'local',
      isOwnedEndpoint: true,
      timeoutMs: 1500,
    };

    const provider1 = new ProviderCore({ vault, circuitCooldownMs: 10_000 });
    provider1.addProvider(providerCfg);

    // Direct provider.complete fails closed with retryable PIG_CAPABILITY_UNAVAILABLE.
    const offlineErr = await captureError(() =>
      provider1.complete({ modelId: 'mock-model', messages: [{ role: 'user', content: 'ping offline' }] }),
    );
    expect(offlineErr).toBeInstanceOf(PigException);
    expect((offlineErr as PigException).code).toBe('PIG_CAPABILITY_UNAVAILABLE');
    expect((offlineErr as PigException).retryable).toBe(true);
    expect((offlineErr as PigException).details?.reason).toBe('no_available_model_provider');
    expect(String((offlineErr as PigException).message)).not.toContain(apiKey);

    let localTransformRuns = 0;
    const transforms = {
      'local.sumSquares': (input: { values: number[] }) => {
        localTransformRuns += 1;
        return { sumSquares: input.values.reduce((acc, n) => acc + n * n, 0) };
      },
    };
    const gateway = {
      invoke: async (cap: string) => {
        throw new Error(`unexpected gateway capability call while offline: ${cap}`);
      },
    };

    const dag: WorkflowSpec = {
      name: 'offline-transform-then-llm',
      steps: [
        {
          stepId: 'local-math',
          kind: 'transform',
          transform: 'local.sumSquares',
          input: { values: [3, 4, 5] },
        },
        {
          stepId: 'llm-writeup',
          kind: 'llm',
          dependsOn: [0],
          input: '请基于本地计算出的平方和结果写一段总结',
        },
      ],
    };

    // Engine #1 executes against offline provider -> local step succeeds, LLM step pauses checkpoint.
    const db1 = trackDb(dbFile);
    const engine1 = new WorkflowEngine({ db: db1, nodeId: 'node_offline_wf', gateway, provider: provider1, transforms });
    const taskId = engine1.createTask({ goal: '离线计算并总结', dag, input: {} });

    const run1 = await engine1.executeTask(taskId);
    expect(run1.status).toBe('paused_checkpoint');
    expect(run1.deferredReason).toBe('no_available_model_provider');
    expect(localTransformRuns).toBe(1);

    const persisted1 = engine1.getTask(taskId);
    expect(persisted1.status).toBe('paused_checkpoint');
    expect(persisted1.deferredReason).toBe('no_available_model_provider');
    expect(persisted1.steps[0].status).toBe('succeeded');
    expect(persisted1.steps[0].output).toEqual({ sumSquares: 50 });
    expect(persisted1.steps[1].status).not.toBe('succeeded');

    // Close DB handle & open a brand-new WorkflowEngine instance on the same SQLite file.
    db1.close();
    const db2 = trackDb(dbFile);
    const provider2Offline = new ProviderCore({ vault, circuitCooldownMs: 10_000 });
    provider2Offline.addProvider(providerCfg);
    const engine2 = new WorkflowEngine({ db: db2, nodeId: 'node_offline_wf', gateway, provider: provider2Offline, transforms });
    cleanups.push(() => engine2.close());

    const persistedAfterReopen = engine2.getTask(taskId);
    expect(persistedAfterReopen.status).toBe('paused_checkpoint');
    expect(persistedAfterReopen.deferredReason).toBe('no_available_model_provider');
    expect(persistedAfterReopen.steps[0].status).toBe('succeeded');
    expect(persistedAfterReopen.steps[0].output).toEqual({ sumSquares: 50 });

    // Resume while model server still offline -> cleanly pauses again, local step NOT re-executed.
    const stillOfflineRes = await engine2.resumeTask(taskId);
    expect(stillOfflineRes.status).toBe('paused_checkpoint');
    expect(stillOfflineRes.deferredReason).toBe('no_available_model_provider');
    expect(localTransformRuns).toBe(1);

    // Restart local Mock OpenAI server on the exact same port -> recovered ProviderCore -> resumeTask succeeds.
    const recoveredSrv = await startMockOpenAI(reservedPort, 'RECOVERED');
    cleanups.push(() => recoveredSrv.close());
    const providerRecovered = new ProviderCore({ vault, circuitCooldownMs: 10_000 });
    providerRecovered.addProvider(providerCfg);

    const db3 = trackDb(dbFile);
    const engine3 = new WorkflowEngine({ db: db3, nodeId: 'node_offline_wf', gateway, provider: providerRecovered, transforms });
    cleanups.push(() => engine3.close());

    const resumed = await engine3.resumeTask(taskId);
    expect(resumed.status).toBe('succeeded');
    expect(localTransformRuns).toBe(1); // persisted local step never re-run
    expect(recoveredSrv.requests).toHaveLength(1);
    expect(recoveredSrv.requests[0].authorization).toBe(`Bearer ${apiKey}`);

    const finalTask = engine3.getTask(taskId);
    expect(finalTask.status).toBe('succeeded');
    expect(finalTask.steps[0].status).toBe('succeeded');
    expect(finalTask.steps[0].output).toEqual({ sumSquares: 50 });
    expect(finalTask.steps[1].status).toBe('succeeded');
    expect(finalTask.steps[1].output.content).toBe('RECOVERED_REPLY_1');

    db3.close();
    db2.close();
  });

  it('场景 D：Calc + Energy 选址联动（低电量放电本机 vs AC 空闲远端、owned_nodes_only 拒绝非自有 Node）', async () => {
    const dir = makeTmpDir('calc-energy');
    const energyDb = trackDb(path.join(dir, 'energy.db'));
    const calcDb = trackDb(path.join(dir, 'calc.db'));

    const localNodeId = 'node-local-battery';
    const remoteNodeId = 'node-remote-ac-idle';
    const capabilityId = 'ai.pig.asr.transcribe';

    const energy = new EnergyCore({ nodeId: localNodeId, db: energyDb });
    cleanups.push(() => energy.close());
    energy.setSnapshot({
      nodeId: localNodeId,
      powerSource: 'battery',
      chargingState: 'discharging',
      netDischarging: true,
      // 24% SOC: low enough to prefer remote AC, while still leaving positive E_allocatable (12 - 10 = 2Wh) for a light task.
      batteryPercent: { value: 24, meta: { quality: 'measured', source: 'test-sensor' } },
      availableEnergyWh: { value: 12, meta: { quality: 'estimated', source: 'test-sensor' } },
      usableFullCapacityWh: { value: 50, meta: { quality: 'measured', source: 'test-sensor' } },
      dischargeWatts: { value: 32, meta: { quality: 'measured', source: 'test-sensor' } },
      capacityLevel: 'low',
      adapterOrInputQuality: 'adequate',
      batterySaverOn: false,
      thermal: { status: 'nominal', tempC: 39, quality: 'measured' },
      source: 'test-battery',
    });
    const localSnap = await energy.getPowerSnapshot();
    expect(localSnap.powerSource).toBe('battery');
    expect(localSnap.netDischarging).toBe(true);
    expect(localSnap.thermal.status).toBe('nominal');
    // Low battery on battery power still passes hard Energy gate (thermal nominal, not critical).
    expect(energy.getEnergyConstraint({})).toMatchObject({ allowed: true, thermalStatus: 'nominal' });

    const calc = new CalcCore({ nodeId: localNodeId, energy, db: calcDb });
    const descriptor = (nodeId: string) => ({
      capabilityId,
      nodeId,
      networkDependency: 'offline_capable' as const,
      modelReady: true,
      estimatedRamMb: 4096,
      computeProfile: { computeClass: 'light', estimatedRamMb: 4096 },
    });
    calc.registerCapability(localNodeId, descriptor(localNodeId));
    calc.registerCapability(remoteNodeId, descriptor(remoteNodeId));
    calc.setNodeMeta(localNodeId, { online: true, reachable: true, isOwnedNode: true, userActiveNow: false });
    calc.setNodeMeta(remoteNodeId, {
      online: true,
      reachable: true,
      isOwnedNode: false,
      userActiveNow: false,
      powerSource: 'ac',
      powerSnapshot: {
        powerSource: 'ac',
        chargingState: 'full',
        netDischarging: false,
        capacityLevel: 'full',
        adapterOrInputQuality: 'adequate',
        thermal: { status: 'nominal', tempC: 28, quality: 'measured' },
      },
    });

    // Unconstrained dataFlow: remote idle AC candidate wins over local low-battery discharging node.
    const placement1 = await calc.scorePlacement({
      capabilityId,
      computeProfile: { expectedDurationSec: 60, computeClass: 'light' },
    });
    expect(placement1.ok).toBe(true);
    expect(placement1.selectedNodeId).toBe(remoteNodeId);
    const localCand = placement1.candidates.find((c) => c.nodeId === localNodeId);
    const remoteCand = placement1.candidates.find((c) => c.nodeId === remoteNodeId);
    expect(localCand).toBeTruthy();
    expect(remoteCand).toBeTruthy();
    expect(remoteCand!.priorityTier).toBeLessThan(localCand!.priorityTier);

    // With owned_nodes_only dataFlow constraint: remote non-owned candidate rejected by L1 DataFlow, local owned selected.
    const placement2 = await calc.scorePlacement({
      capabilityId,
      dataFlow: 'owned_nodes_only',
      computeProfile: { expectedDurationSec: 60, computeClass: 'light' },
    });
    expect(placement2.rejected.some((r) => r.nodeId === remoteNodeId && r.reason === 'dataflow_owned_nodes_only')).toBe(true);
    expect(placement2.candidates.some((c) => c.nodeId === remoteNodeId)).toBe(false);
    expect(placement2.selectedNodeId).toBe(localNodeId);
    expect(placement2.ok).toBe(true);
  });
});
