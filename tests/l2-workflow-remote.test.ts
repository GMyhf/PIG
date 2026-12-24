import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeRuntime } from '@pig/runtime';

let rtA: NodeRuntime | undefined;
let rtB: NodeRuntime | undefined;
const dirs: string[] = [];
afterEach(async () => {
  try { await rtA?.stop(); } catch { /* ignore */ }
  try { await rtB?.stop(); } catch { /* ignore */ }
  rtA = rtB = undefined;
  while (dirs.length) { try { fs.rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ } }
});

describe('Workflow remote step over L2 HTTP/2 (endpointUrl: h2://) with cross-node Once permit approval', () => {
  it('pauses A task via require_approval over HTTP/2, resumes with B-issued Once permit over HTTP/2 and executes once on B', async () => {
    const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-l2w-a-'));
    const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-l2w-b-'));
    dirs.push(dirA, dirB);
    rtA = new NodeRuntime({ dataDir: dirA, nodeId: 'node_L2W_A' });
    rtB = new NodeRuntime({ dataDir: dirB, nodeId: 'node_L2W_B' });
    await rtA.start();
    await rtB.start();

    const sideLog = path.join(dirB, 'h2-side-effect.log');
    rtB.capabilities.register({
      capabilityId: 'l2w.deploy', nodeId: rtB.nodeId, riskClass: 'irreversible',
      handler: async (i: any) => { fs.appendFileSync(sideLog, JSON.stringify(i) + '\n'); return { deployed: i.artifact, on: 'B' }; },
    });
    const l2 = await rtB.startL2RpcServer(0, '127.0.0.1');
    const u = new URL(l2.url);
    const h2Endpoint = `h2://${u.host}`; // h2://127.0.0.1:port -> Gateway translates to H2RpcClient http://

    rtA.capabilities.register({
      capabilityId: 'l2w.deploy', nodeId: rtB.nodeId, endpointUrl: h2Endpoint, riskClass: 'irreversible',
    });

    // 1. Execute DAG on A -> remote step over HTTP/2 gets PIG_FORBIDDEN require_approval with details preserved -> A pauses
    const taskId = rtA.workflow.createTask({
      goal: '跨机 HTTP/2 部署任务',
      dag: [{ stepId: 'deploy', kind: 'capability', capabilityId: 'l2w.deploy', input: { artifact: 'pkg-v1' } }] as any,
    });
    const r1 = await rtA.workflow.executeTask(taskId, {});
    expect(r1.status).toBe('paused_input_required');
    expect(fs.existsSync(sideLog)).toBe(false);

    // 2. Issue Once permit on B for the exact step input ({ artifact: 'pkg-v1' })
    const permit = await rtB.policy.issuePermit({
      principal: { type: 'agent', id: 'runtime' }, action: 'l2w.deploy', params: { artifact: 'pkg-v1' }, maxUses: 1, ttlMs: 60_000,
    });

    // 3. Resume A task -> A workflow forwards permitTicket to gateway -> HTTP/2 to B -> B consumes Once ticket & executes
    const r2 = await rtA.workflow.resumeTask(taskId, {
      interruptId: rtA.workflow.getTask(taskId)?.interruptId,
      userDecision: 'approve_once',
      permitTicket: permit.permitId,
    });
    expect(r2.status).toBe('succeeded');
    expect(fs.readFileSync(sideLog, 'utf8').trim().split('\n').length).toBe(1);

    // 4. Direct A gateway invoke replaying same permit over HTTP/2 rejected, side effect remains 1
    await expect(
      rtA.gateway.invoke('l2w.deploy', { artifact: 'pkg-v1' }, { permitTicket: permit.permitId, targetNodeId: 'node_L2W_B' }),
    ).rejects.toThrow();
    expect(fs.readFileSync(sideLog, 'utf8').trim().split('\n').length).toBe(1);
  }, 60000);
});
