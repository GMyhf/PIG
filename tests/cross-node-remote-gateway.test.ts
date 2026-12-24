import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeRuntime } from '@pig/runtime';

const dirs: string[] = [];
let rtA: NodeRuntime | undefined;
let rtB: NodeRuntime | undefined;

afterEach(async () => {
  try { await rtA?.stop(); } catch { /* ignore */ }
  try { await rtB?.stop(); } catch { /* ignore */ }
  rtA = undefined; rtB = undefined;
  while (dirs.length) {
    try { fs.rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('Cross-Node remote Gateway invocation over real HTTP (two NodeRuntime instances)', () => {
  it('routes remote capability via endpointUrl, executes on B, propagates policy approval & Once permit across nodes', async () => {
    const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-xnode-a-'));
    const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-xnode-b-'));
    dirs.push(dirA, dirB);

    rtA = new NodeRuntime({ dataDir: dirA, nodeId: 'node_A_x' });
    rtB = new NodeRuntime({ dataDir: dirB, nodeId: 'node_B_x' });
    await rtA.start();
    await rtB.start();
    const srvB = await rtB.startHttpServer(0, '127.0.0.1');
    const urlB = srvB.url;

    // B registers a pure local capability on B only (A has NO local handler)
    rtB.capabilities.register({
      capabilityId: 'remote.calc.square',
      nodeId: 'node_B_x',
      riskClass: 'read_only',
      handler: async (input: any) => ({ squared: Number(input.n) * Number(input.n), executedOnNode: 'node_B_x' }),
    });

    // A holds remote capability descriptor with endpointUrl -> B
    rtA.capabilities.register({
      capabilityId: 'remote.calc.square',
      nodeId: 'node_B_x',
      endpointUrl: urlB,
      riskClass: 'read_only',
    });

    // A calls via Gateway -> should execute remotely on B and return B's marker
    const remoteRes = await rtA.gateway.invoke('remote.calc.square', { n: 9 }, { targetNodeId: 'node_B_x' });
    expect(remoteRes.squared).toBe(81);
    expect(remoteRes.executedOnNode).toBe('node_B_x');

    // B registers a high-risk irreversible side-effect capability; A references it remotely
    const sideEffectLog = path.join(dirB, 'side-effects.log');
    rtB.capabilities.register({
      capabilityId: 'remote.payout',
      nodeId: 'node_B_x',
      riskClass: 'irreversible',
      handler: async (input: any) => {
        fs.appendFileSync(sideEffectLog, JSON.stringify(input) + '\n', 'utf8');
        return { paid: input.amount, on: 'node_B_x' };
      },
    });
    rtA.capabilities.register({
      capabilityId: 'remote.payout',
      nodeId: 'node_B_x',
      endpointUrl: urlB,
      riskClass: 'irreversible',
    });

    // Step 1: Workflow on A calls remote capability without permit -> paused_input_required (propagated require_approval)
    const taskId = rtA.workflow.createTask({
      goal: '跨机付款审批演示',
      dag: [{ stepId: 'pay', kind: 'capability', capabilityId: 'remote.payout', input: { amount: 66 } }] as any,
    });
    const r1 = await rtA.workflow.executeTask(taskId, { inputs: { targetNodeId: 'node_B_x' } });
    expect(r1.status).toBe('paused_input_required');
    expect(fs.existsSync(sideEffectLog)).toBe(false); // no side effect before approval

    // Step 2: Issue Once permit ON EXECUTING NODE B (B's Gateway consumes permit on B's DB)
    const taskAfterPause = rtA.workflow.getTask(taskId) as any;
    const exactInput = taskAfterPause.steps?.[0]?.input ?? { amount: 66 };
    const permit = await rtB.policy.issuePermit({
      principal: { type: 'agent', id: 'runtime' },
      action: 'remote.payout',
      params: exactInput,
      maxUses: 1,
      ttlMs: 120_000,
    });

    // Step 3: Resume A's task with permitTicket -> A forwards permitTicket over HTTP to B -> B consumes once and executes
    const r2 = await rtA.workflow.resumeTask(taskId, {
      interruptId: taskAfterPause.context?.interruptId ?? taskAfterPause.interruptId,
      userDecision: 'approve_once',
      permitTicket: permit.permitId,
    });
    expect(r2.status).toBe('succeeded');
    expect(fs.readFileSync(sideEffectLog, 'utf8').trim().split('\n').length).toBe(1);

    // Step 4: Replay same permit ID directly against remote capability -> rejected, side effect count stays 1
    await expect(
      rtA.gateway.invoke('remote.payout', exactInput, { permitTicket: permit.permitId, targetNodeId: 'node_B_x' }),
    ).rejects.toThrow();
    expect(fs.readFileSync(sideEffectLog, 'utf8').trim().split('\n').length).toBe(1);
  }, 60000);
});
