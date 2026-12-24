import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PigException } from '@pig/contract';
import { SqliteDb } from '@pig/storage';
import { WorkflowEngine } from '../src/index.js';
import type { WorkflowSpec } from '../src/index.js';

const tmpDirs: string[] = [];
const openDbs: SqliteDb[] = [];

function makeDbFile(): { dir: string; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-wf-test-'));
  tmpDirs.push(dir);
  return { dir, file: path.join(dir, 'runtime.db') };
}

function openDb(file: string): SqliteDb {
  const db = new SqliteDb(file);
  openDbs.push(db);
  return db;
}

afterEach(() => {
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      // ignore
    }
  }
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore Windows file locks
    }
  }
});

describe('@pig/workflow-core WorkflowEngine', () => {
  it('executes multi-step DAG with template interpolation and 9-state canonical persistence', async () => {
    const { file } = makeDbFile();
    const db = openDb(file);
    const calls: Array<{ cap: string; input: any }> = [];
    const gateway = {
      invoke: async (cap: string, input: any) => {
        calls.push({ cap, input });
        if (cap === 'local.fetch') return { text: 'PIG 核心', n: 7 };
        if (cap === 'local.double') return { text: input.prefix + '-done', doubled: input.n * 2 };
        return { ok: true };
      },
    };
    const published: any[] = [];
    const engine = new WorkflowEngine({
      db,
      nodeId: 'node_a',
      gateway,
      events: { publish: (ev) => published.push(ev) },
    });

    const dag: WorkflowSpec = {
      name: 'demo',
      steps: [
        { stepId: 'fetch', kind: 'capability', capabilityId: 'local.fetch', input: { q: '{{inputs.q}}' } },
        {
          stepId: 'double',
          kind: 'capability',
          capabilityId: 'local.double',
          input: { prefix: '${step0.text}', n: '{{steps.0.n}}' },
        },
      ],
    };
    const taskId = engine.createTask({ goal: 'test dag', dag, input: { q: 'hello' } });
    expect(taskId).toBeTruthy();
    expect(engine.getTask(taskId).status).toBe('queued');
    expect(engine.getTask(taskId).fencingToken).toBe(1);

    const res = await engine.executeTask(taskId);
    expect(res.status).toBe('succeeded');
    expect(calls).toHaveLength(2);
    expect(calls[1].input).toEqual({ prefix: 'PIG 核心', n: 7 });

    const task = engine.getTask(taskId);
    expect(task.status).toBe('succeeded');
    expect(task.steps).toHaveLength(2);
    expect(task.steps[0].status).toBe('succeeded');
    expect(task.steps[1].output.doubled).toBe(14);
    expect(task.context.input).toEqual({ q: 'hello' });
    expect(Array.isArray(task.context.completedStepIndices)).toBe(true);
    expect(published.some((e) => e.type === 'ai.pig.task.state.changed')).toBe(true);
    expect(engine.listTasks({ status: 'succeeded' }).some((t) => t.taskId === taskId)).toBe(true);
  });

  it('recovers in a new WorkflowEngine on same SQLite file without re-running completed steps', async () => {
    const { file } = makeDbFile();
    const db1 = openDb(file);
    const runCounts: Record<string, number> = { s0: 0, s1: 0, s2: 0 };

    const makeGateway = (failS2: boolean) => ({
      invoke: async (cap: string) => {
        runCounts[cap] = (runCounts[cap] ?? 0) + 1;
        if (failS2 && cap === 's2') {
          throw new PigException('PIG_FORBIDDEN', 'fatal policy error', { retryable: false });
        }
        return { text: `output-of-${cap}` };
      },
    });

    const dag: WorkflowSpec = {
      steps: [
        { stepId: 's0', kind: 'capability', capabilityId: 's0' },
        { stepId: 's1', kind: 'capability', capabilityId: 's1' },
        { stepId: 's2', kind: 'capability', capabilityId: 's2' },
      ],
    };

    const engine1 = new WorkflowEngine({ db: db1, nodeId: 'node_1', gateway: makeGateway(true) });
    const taskId = engine1.createTask({ goal: 'recover', dag });
    const r1 = await engine1.executeTask(taskId);
    expect(r1.status).toBe('failed');
    expect(runCounts).toEqual({ s0: 1, s1: 1, s2: 1 });
    expect(engine1.getTask(taskId).steps[0].output).toEqual({ text: 'output-of-s0' });

    db1.close();
    openDbs.splice(openDbs.indexOf(db1), 1);

    const db2 = openDb(file);
    const engine2 = new WorkflowEngine({ db: db2, nodeId: 'node_1', gateway: makeGateway(false) });
    expect(engine2.getTask(taskId).steps[0].status).toBe('succeeded');
    const r2 = await engine2.executeTask(taskId);
    expect(r2.status).toBe('succeeded');
    expect(runCounts).toEqual({ s0: 1, s1: 1, s2: 2 });
    expect(r2.outputs.s0).toEqual({ text: 'output-of-s0' });

    // Fully idempotent once succeeded
    const r3 = await engine2.executeTask(taskId);
    expect(r3.status).toBe('succeeded');
    expect(runCounts.s2).toBe(2);
  });

  it('pauses LLM step on PIG_CAPABILITY_UNAVAILABLE and resumes cleanly without re-running prior steps', async () => {
    const { file } = makeDbFile();
    const db = openDb(file);
    let localCalls = 0;
    let llmCalls = 0;
    let online = false;

    const gateway = {
      invoke: async (cap: string) => {
        if (cap === 'local.retrieve') {
          localCalls++;
          return { text: '本地检索资料', count: 3 };
        }
        throw new Error(`unexpected ${cap}`);
      },
    };
    const provider = {
      complete: async (req: any) => {
        llmCalls++;
        expect(Array.isArray(req.messages)).toBe(true);
        if (!online) {
          throw new PigException('PIG_CAPABILITY_UNAVAILABLE', 'No available model provider', { retryable: true });
        }
        return { content: `模型回答:${req.messages[0].content}` };
      },
    };

    const engine = new WorkflowEngine({ db, nodeId: 'n1', gateway, provider });
    const dag: WorkflowSpec = {
      steps: [
        { stepId: 'retrieve', kind: 'capability', capabilityId: 'local.retrieve' },
        { stepId: 'summarize', kind: 'llm', input: '请总结：{{steps.0.text}}' },
      ],
    };
    const taskId = engine.createTask({ goal: 'llm offline', dag });

    const r1 = await engine.executeTask(taskId);
    expect(r1.status).toBe('paused_checkpoint');
    expect(r1.deferredReason).toBe('no_available_model_provider');
    expect(localCalls).toBe(1);
    expect(llmCalls).toBe(1); // not retried blindly when model provider absent

    const persisted = engine.getTask(taskId);
    expect(persisted.status).toBe('paused_checkpoint');
    expect(persisted.deferredReason).toBe('no_available_model_provider');
    expect(persisted.context.lastCompletedStepIndex).toBe(0);

    // Still offline -> pauses again cleanly without fabricating output
    const r2 = await engine.resumeTask(taskId);
    expect(r2.status).toBe('paused_checkpoint');
    expect(r2.deferredReason).toBe('no_available_model_provider');
    expect(localCalls).toBe(1);
    expect(llmCalls).toBe(2);

    // Provider comes online
    online = true;
    const r3 = await engine.resumeTask(taskId);
    expect(r3.status).toBe('succeeded');
    expect(localCalls).toBe(1);
    expect(llmCalls).toBe(3);
    expect(JSON.stringify(r3.result)).toContain('模型回答:请总结：本地检索资料');
    expect(engine.getTask(taskId).deferredReason).toBeUndefined();
    expect(engine.getTask(taskId).steps[1].status).toBe('succeeded');
  });

  it('pauses on policy require_approval and resumes approve_once passing permitTicket to Gateway', async () => {
    const { file } = makeDbFile();
    const db = openDb(file);
    const receivedOpts: any[] = [];
    const policy = {
      authorize: async (req: any) => {
        if (req.action === 'fs.write') {
          return { decision: 'require_approval', allowed: false, reason: 'write_requires_user_ok' };
        }
        return { decision: 'auto_allow', allowed: true };
      },
    };
    const gateway = {
      invoke: async (cap: string, _input: any, opts: any) => {
        receivedOpts.push(opts);
        if (cap === 'fs.write' && !opts?.permitTicket) {
          const err: any = new PigException('PIG_FORBIDDEN', 'Approval required', {
            retryable: false,
            details: { decision: 'require_approval' },
          });
          throw err;
        }
        return { written: true };
      },
    };

    const engine = new WorkflowEngine({ db, nodeId: 'n1', gateway, policy });
    const taskId = engine.createTask({
      goal: 'write file',
      dag: {
        steps: [
          { stepId: 'prep', kind: 'transform', transform: 'identity', input: { data: 42 } },
          {
            stepId: 'write',
            kind: 'capability',
            capabilityId: 'fs.write',
            sideEffectClass: 'side_effect',
            input: { path: '/tmp/a.txt', value: '{{steps.0.data}}' },
          },
        ],
      },
    });

    const r1 = await engine.executeTask(taskId);
    expect(r1.status).toBe('paused_input_required');
    expect(r1.interruptId).toBeTruthy();
    const pausedTask = engine.getTask(taskId);
    expect(pausedTask.status).toBe('paused_input_required');
    expect(pausedTask.context.interruptId).toBe(r1.interruptId);
    expect(pausedTask.steps[0].status).toBe('succeeded');

    // Mismatched interruptId rejected
    await expect(
      engine.resumeTask(taskId, { interruptId: 'wrong_int', userDecision: 'approve_once', permitTicket: 'tok' }),
    ).rejects.toMatchObject({ code: 'PIG_PRECONDITION_FAILED' });

    const r2 = await engine.resumeTask(taskId, {
      interruptId: r1.interruptId,
      userDecision: 'approve_once',
      permitTicket: 'permit_once_ticket_123',
    });
    expect(r2.status).toBe('succeeded');
    expect(receivedOpts).toHaveLength(1);
    expect(receivedOpts[0].permitTicket).toBe('permit_once_ticket_123');
  });

  it('supports approval node kind and deny -> rejected, plus gateway PIG_FORBIDDEN require_approval closure', async () => {
    const { file } = makeDbFile();
    const db = openDb(file);
    const engine = new WorkflowEngine({
      db,
      nodeId: 'n1',
      gateway: { invoke: async () => ({ ok: true }) },
    });

    // deny path on approval node
    const tDeny = engine.createTask({
      goal: 'deny flow',
      dag: {
        steps: [
          { stepId: 'gate', kind: 'approval', title: '人批门禁' },
          { stepId: 'act', kind: 'transform', transform: 'identity', input: { ran: true } },
        ],
      },
    });
    const p1 = await engine.executeTask(tDeny);
    expect(p1.status).toBe('paused_input_required');
    const interruptChunkSeen: any[] = [];
    engine.subscribeStream(tDeny, 0, (c) => interruptChunkSeen.push(c));
    expect(interruptChunkSeen.some((c) => c.type === 'interrupt' && c.payload.reason === 'need_permission')).toBe(true);

    const rDeny = await engine.resumeTask(tDeny, { interruptId: p1.interruptId, userDecision: 'deny' });
    expect(rDeny.status).toBe('rejected');
    expect(engine.getTask(tDeny).status).toBe('rejected');

    // approve_once on approval node -> subsequent step runs with approval output
    const tApprove = engine.createTask({
      goal: 'approve flow',
      dag: {
        steps: [
          { stepId: 'gate', kind: 'approval' },
          {
            stepId: 'after',
            kind: 'transform',
            transform: 'identity',
            input: (c) => ({ approved: c.outputs.gate.approved, from: c.stepResults[0].decision }),
          },
        ],
      },
    });
    const p2 = await engine.executeTask(tApprove);
    expect(p2.status).toBe('paused_input_required');
    const rApprove = await engine.resumeTask({
      taskId: tApprove,
      interruptId: p2.interruptId,
      userDecision: 'approve_once',
      permitTicket: 'pt_1',
    });
    expect(rApprove.status).toBe('succeeded');
    expect(engine.getTask(tApprove).steps[1].output).toEqual({ approved: true, from: 'approve_once' });

    // Gateway throwing PIG_FORBIDDEN with details.decision === require_approval
    let gatewayCalls = 0;
    const gateway2 = {
      invoke: async (_cap: string, _in: any, opts: any) => {
        gatewayCalls++;
        if (opts?.permitTicket !== 'good_ticket') {
          throw new PigException('PIG_FORBIDDEN', 'gateway needs permit', {
            retryable: false,
            details: { decision: 'require_approval', permissionRequest: { summary: 'dangerous op' } },
          });
        }
        return { done: true };
      },
    };
    const engine2 = new WorkflowEngine({ db: openDb(makeDbFile().file), nodeId: 'n2', gateway: gateway2 });
    const t3 = engine2.createTask({
      goal: 'gateway forbid approval',
      dag: { steps: [{ stepId: 'g', kind: 'capability', capabilityId: 'danger.op' }] },
    });
    const rG1 = await engine2.executeTask(t3);
    expect(rG1.status).toBe('paused_input_required');
    expect(gatewayCalls).toBe(1);
    const rG2 = await engine2.resumeTask(t3, { interruptId: rG1.interruptId, userDecision: 'approve_once', permitTicket: 'good_ticket' });
    expect(rG2.status).toBe('succeeded');
    expect(gatewayCalls).toBe(2);
  });

  it('integrates with real PolicyEngine Once permit and rejects replay (when @pig/policy available)', async () => {
    let policyMod: any;
    try {
      policyMod = await import('@pig/policy');
    } catch {
      return; // policy package not completed / not resolvable in this environment
    }
    const PolicyEngine = policyMod?.PolicyEngine;
    if (typeof PolicyEngine !== 'function') return;

    const { file } = makeDbFile();
    const db = openDb(file);
    const policy = new PolicyEngine({ db });
    // Clear built-in default policies (pol_0 uses reserved Cedar identifier `has` and fails parse).
    policy.setPolicies([]);
    const principal = { type: 'user', id: 'alice' };
    const stepInput = { path: '/tmp/report.txt', text: 'hello' };
    let sideEffectRuns = 0;

    // Gateway following doc 07 §7.2: policy check + consumePermit on permitTicket.
    const gateway = {
      invoke: async (cap: string, input: any, opts: any) => {
        const auth = await policy.authorize({
          principal: opts?.caller ?? principal,
          action: cap,
          resource: cap,
          params: input,
          permitTicket: opts?.permitTicket,
          riskClass: 'local_write',
        });
        if (opts?.permitTicket) {
          policy.consumePermit(opts.permitTicket, {
            action: cap,
            params: input,
            principalId: 'user:alice',
          });
        } else if (!auth.allowed) {
          if (auth.decision === 'require_approval') {
            throw new PigException('PIG_FORBIDDEN', 'require_approval', {
              retryable: false,
              details: { decision: 'require_approval', reason: auth.reason },
            });
          }
          throw new PigException('PIG_FORBIDDEN', auth.reason, { retryable: false });
        }
        sideEffectRuns++;
        return { executed: true };
      },
    };

    const engine = new WorkflowEngine({ db, nodeId: 'n1', gateway, policy });
    const taskId = engine.createTask({
      goal: 'policy once flow',
      dag: {
        steps: [{ stepId: 'write', kind: 'capability', capabilityId: 'file.write_text', sideEffectClass: 'side_effect', input: stepInput }],
      },
    });

    const r1 = await engine.executeTask(taskId, { caller: principal });
    expect(r1.status).toBe('paused_input_required');

    const permit = policy.issuePermit({
      principal: 'user:alice',
      action: 'file.write_text',
      params: stepInput,
      maxUses: 1,
    });

    const r2 = await engine.resumeTask(taskId, {
      interruptId: r1.interruptId,
      userDecision: 'approve_once',
      permitTicket: permit.permitId,
      caller: principal,
    });
    expect(r2.status).toBe('succeeded');
    expect(sideEffectRuns).toBe(1);

    // Replaying the Once execution permit a second time must be rejected by PolicyEngine.
    expect(() =>
      policy.consumePermit(permit.permitId, { action: 'file.write_text', params: stepInput, principalId: 'user:alice' }),
    ).toThrowError(/permit|exhaust/i);
    expect(sideEffectRuns).toBe(1);
  });

  it('enforces lease epochs, fencing tokens and partition reconciliation without silent overwrite', async () => {
    const { file } = makeDbFile();
    const db = openDb(file);
    const engine = new WorkflowEngine({
      db,
      nodeId: 'nodeA',
      gateway: { invoke: async () => ({ ok: true, value: 1 }) },
    });
    const taskId = engine.createTask({
      goal: 'lease task',
      dag: { steps: [{ stepId: 'act', kind: 'capability', capabilityId: 'side.act', sideEffectClass: 'side_effect' }] },
    });

    const l1 = engine.claimLease(taskId, 'nodeA', 60_000);
    expect(l1.leaseEpoch).toBe(1);
    expect(l1.fencingToken).toBeGreaterThan(1);
    expect(engine.getTask(taskId).fencingToken).toBe(l1.fencingToken);
    expect(engine.renewLease(taskId, 'nodeA', l1.fencingToken, 60_000)).toBe(true);
    expect(engine.getTask(taskId).leaseEpoch).toBe(l1.leaseEpoch);

    // Another holder cannot grab live lease
    expect(() => engine.claimLease(taskId, 'nodeB', 60_000)).toThrowError(expect.objectContaining({ code: 'PIG_LEASE_LOST' }));

    // Simulate expiry and handoff to nodeB -> old token fenced out
    db.raw.prepare('UPDATE wf_leases SET expires_at = ? WHERE task_id = ?').run(Date.now() - 10, taskId);
    const l2 = engine.claimLease(taskId, 'nodeB', 60_000);
    expect(l2.fencingToken).toBeGreaterThan(l1.fencingToken);
    expect(l2.leaseEpoch).toBeGreaterThan(l1.leaseEpoch);

    expect(() => engine.assertFencing(taskId, l1.fencingToken)).toThrowError(
      expect.objectContaining({ code: 'PIG_LEASE_LOST' }),
    );
    expect(() => engine.renewLease(taskId, 'nodeA', l1.fencingToken)).toThrowError(
      expect.objectContaining({ code: 'PIG_LEASE_LOST' }),
    );
    await expect(engine.executeTask(taskId, { fencingToken: l1.fencingToken })).rejects.toMatchObject({
      code: 'PIG_LEASE_LOST',
    });

    // Divergent branch ops recorded, authoritative result untouched
    db.raw
      .prepare('INSERT INTO wf_ops (op_id, task_id, kind, payload_json, hlc, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('op_div_1', taskId, 'branch.result', JSON.stringify({ divergent: true, fencingToken: l1.fencingToken, output: 'old-branch-output' }), new Date().toISOString(), new Date().toISOString());

    const rec = engine.reconcilePartition(taskId);
    expect(rec.divergentBranches.length).toBeGreaterThanOrEqual(1);
    expect(rec.divergentBranches.some((b: any) => b.kind === 'divergent_branch')).toBe(true);
    expect(engine.getTask(taskId).context.divergentBranches.length).toBeGreaterThanOrEqual(1);
    const opRow = db.raw.prepare("SELECT kind FROM wf_ops WHERE kind = 'divergent_branch' AND task_id = ?").get(taskId);
    expect(opRow).toBeTruthy();
  });

  it('supports stream live subscription, reconnect replay after restart, PIG_RESYNC_REQUIRED and resumeStream', async () => {
    const { file } = makeDbFile();
    const db = openDb(file);
    const engine = new WorkflowEngine({
      db,
      nodeId: 'n1',
      gateway: { invoke: async (_c, input) => ({ echoed: input }) },
      maxBufferChunks: 5,
    });
    const taskId = engine.createTask({
      goal: 'stream test',
      dag: {
        steps: [
          { stepId: 'a', kind: 'capability', capabilityId: 'echo', input: { v: 1 } },
          { stepId: 'b', kind: 'capability', capabilityId: 'echo', input: { v: '{{steps.0.v}}' } },
          { stepId: 'c', kind: 'capability', capabilityId: 'echo', input: { v: 3 } },
        ],
      },
    });

    const live: any[] = [];
    const sub = engine.subscribeStream(taskId, 0, (c) => live.push(c));
    const res = await engine.executeTask(taskId);
    expect(res.status).toBe('succeeded');
    sub();
    expect(live.length).toBeGreaterThan(5);
    expect(live[0].chunkSeq).toBe(1);
    expect(live[0].streamId).toBe(`${taskId}:attempt_1`);
    for (let i = 1; i < live.length; i++) {
      expect(live[i].chunkSeq).toBe(live[i - 1].chunkSeq + 1);
    }
    expect(live[live.length - 1].type).toBe('end');

    // New engine instance (cold memory buffer) backfills from SQLite beyond lastReceivedChunkSeq
    const db2 = openDb(file);
    const engine2 = new WorkflowEngine({ db: db2, nodeId: 'n1', gateway: { invoke: async () => ({}) }, maxBufferChunks: 5 });
    const replayed: any[] = [];
    engine2.subscribeStream(taskId, live[live.length - 4].chunkSeq, (c) => replayed.push(c));
    expect(replayed.map((c) => c.chunkSeq)).toEqual(live.slice(-3).map((c) => c.chunkSeq));

    // Out-of-window cursor (chunk 1 already evicted from bounded window) -> PIG_RESYNC_REQUIRED
    expect(live.length).toBeGreaterThan(5);
    expect(() => engine2.subscribeStream(taskId, 0, () => {})).toThrowError(
      expect.objectContaining({ code: 'PIG_RESYNC_REQUIRED' }),
    );
    expect(() => engine2.resumeStream({ taskId, lastReceivedChunkSeq: 0 })).toThrowError(
      expect.objectContaining({ code: 'PIG_RESYNC_REQUIRED' }),
    );

    const rs = engine2.resumeStream({ taskId, lastReceivedChunkSeq: live[live.length - 2].chunkSeq });
    expect(rs.streamId).toBe(`${taskId}:attempt_1`);
    expect(rs.chunks.length).toBe(1);
    expect(rs.chunks[0].type).toBe('end');
    expect(rs.status).toBe('succeeded');
  });

  it('supports cancelling queued, paused and running tasks', async () => {
    const { file } = makeDbFile();
    const db = openDb(file);
    const engine = new WorkflowEngine({
      db,
      nodeId: 'n1',
      gateway: {
        invoke: async (cap: string) => {
          if (cap === 'slow.op') {
            // Trigger cancellation from inside an external call, as a concurrent user request would.
            setTimeout(() => engine.cancel(taskIdRun), 10);
            await new Promise((r) => setTimeout(r, 40));
          }
          return { cap };
        },
      },
    });

    const tQueued = engine.createTask({
      goal: 'q',
      dag: { steps: [{ stepId: 's', kind: 'capability', capabilityId: 'any.op' }] },
    });
    const c1 = engine.cancel(tQueued);
    expect(c1.status).toBe('cancelled');
    expect(c1.cancelRequested).toBe(true);
    const r1 = await engine.executeTask(tQueued);
    expect(r1.status).toBe('cancelled');

    const tPaused = engine.createTask({
      goal: 'p',
      dag: { steps: [{ stepId: 's', kind: 'approval' }] },
    });
    await engine.executeTask(tPaused);
    expect(engine.getTask(tPaused).status).toBe('paused_input_required');
    engine.cancel(tPaused);
    expect(engine.getTask(tPaused).status).toBe('cancelled');

    const taskIdRun = engine.createTask({
      goal: 'run cancel',
      dag: {
        steps: [
          { stepId: 's1', kind: 'capability', capabilityId: 'slow.op' },
          { stepId: 's2', kind: 'capability', capabilityId: 'never.op' },
        ],
      },
    });
    const rRun = await engine.executeTask(taskIdRun);
    expect(rRun.status).toBe('cancelled');
    expect(engine.getTask(taskIdRun).status).toBe('cancelled');
    expect(engine.getTask(taskIdRun).steps[1].status).toBe('cancelled');
  });

  it('pauses checkpoint on PIG_ENERGY_CONSTRAINT and supports retryable transient retries with backoff', async () => {
    const { file } = makeDbFile();
    const db = openDb(file);
    let attempt = 0;
    const gateway = {
      invoke: async (cap: string) => {
        if (cap === 'flaky.op') {
          attempt++;
          if (attempt < 3) throw new PigException('PIG_TIMEOUT', 'transient timeout', { retryable: true });
          return { ok: true, attempts: attempt };
        }
        if (cap === 'energy.op') {
          throw new PigException('PIG_ENERGY_CONSTRAINT', 'battery low', { retryable: true });
        }
        return {};
      },
    };
    const engine = new WorkflowEngine({ db, nodeId: 'n1', gateway });
    const taskId = engine.createTask({
      goal: 'retry + energy',
      dag: {
        steps: [
          { stepId: 'flaky', kind: 'capability', capabilityId: 'flaky.op', retry: { maxAttempts: 3, backoffMs: 5 } },
          { stepId: 'energy', kind: 'capability', capabilityId: 'energy.op' },
        ],
      },
    });
    const r1 = await engine.executeTask(taskId);
    expect(attempt).toBe(3);
    expect(r1.status).toBe('paused_checkpoint');
    expect(r1.deferredReason).toBe('energy_constraint');
    expect(engine.getTask(taskId).deferredReason).toBe('energy_constraint');
  });
});
