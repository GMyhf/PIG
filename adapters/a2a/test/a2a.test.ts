import { describe, it, expect } from 'vitest';
import { PigException } from '@pig/contract';
import type { TaskStatus } from '@pig/contract';
import {
  A2A_TASK_STATES,
  A2A_TASK_STATE,
  pigStatusToA2A,
  a2aStatusToPig,
  taskToA2A,
  a2aToPigTask,
  A2AJsonRpcAdapter,
} from '../src/index.js';

describe('@pig/adapter-a2a status mapping', () => {
  it('maps all 9 PIG states with consistent return object and lossy warning for paused_checkpoint', () => {
    const cases: Array<[TaskStatus, string]> = [
      ['queued', 'submitted'],
      ['running', 'working'],
      ['paused_input_required', 'input-required'],
      ['paused_auth_required', 'auth-required'],
      ['succeeded', 'completed'],
      ['failed', 'failed'],
      ['cancelled', 'canceled'],
      ['rejected', 'rejected'],
    ];
    for (const [pig, a2a] of cases) {
      const mapped = pigStatusToA2A(pig);
      expect(mapped.state).toBe(a2a);
      expect(typeof mapped).toBe('object');
    }

    const cp = pigStatusToA2A('paused_checkpoint');
    expect(cp.state).toBe('working');
    expect(cp.metadata).toEqual({ pigStatus: 'paused_checkpoint', checkpointNotice: true });
    expect(Array.isArray(cp.downgradeWarnings)).toBe(true);
    expect(cp.downgradeWarnings!.length).toBeGreaterThan(0);

    expect(pigStatusToA2A('succeeded').state).toBe('completed');
    expect(A2A_TASK_STATES).toContain('input-required');
    expect(A2A_TASK_STATE.INPUT_REQUIRED).toBe('input-required');
  });

  it('a2aStatusToPig accepts uppercase, lowercase and hyphen forms and metadata pigStatus round-trip', () => {
    expect(a2aStatusToPig('SUBMITTED')).toBe('queued');
    expect(a2aStatusToPig('Submitted')).toBe('queued');
    expect(a2aStatusToPig('working')).toBe('running');
    expect(a2aStatusToPig('WORKING')).toBe('running');
    expect(a2aStatusToPig('input-required')).toBe('paused_input_required');
    expect(a2aStatusToPig('INPUT_REQUIRED')).toBe('paused_input_required');
    expect(a2aStatusToPig('auth-required')).toBe('paused_auth_required');
    expect(a2aStatusToPig('Auth-Required')).toBe('paused_auth_required');
    expect(a2aStatusToPig('COMPLETED')).toBe('succeeded');
    expect(a2aStatusToPig('FAILED')).toBe('failed');
    expect(a2aStatusToPig('CANCELED')).toBe('cancelled');
    expect(a2aStatusToPig('CANCELLED')).toBe('cancelled');
    expect(a2aStatusToPig('Rejected')).toBe('rejected');
    expect(
      a2aStatusToPig({ state: 'working', metadata: { pigStatus: 'paused_checkpoint' } }),
    ).toBe('paused_checkpoint');
  });
});

describe('@pig/adapter-a2a task conversion', () => {
  it('converts taskToA2A and a2aToPigTask with taskId <-> id and contextId <-> sessionId', () => {
    const a2a = taskToA2A({ taskId: 'task-1', sessionId: 'sess-1', status: 'succeeded', metadata: { tag: 'demo' } });
    expect(a2a.id).toBe('task-1');
    expect(a2a.contextId).toBe('sess-1');
    expect(a2a.status.state).toBe('completed');
    expect(a2a.metadata?.tag).toBe('demo');

    const pig = a2aToPigTask(a2a);
    expect(pig.taskId).toBe('task-1');
    expect(pig.sessionId).toBe('sess-1');
    expect(pig.status).toBe('succeeded');

    // paused_checkpoint round-trips via pigStatus metadata
    const cpA2a = taskToA2A({ taskId: 'task-cp', status: 'paused_checkpoint' });
    expect(cpA2a.status.state).toBe('working');
    expect(a2aToPigTask(cpA2a).status).toBe('paused_checkpoint');

    // Matching values in both fields are allowed
    expect(taskToA2A({ id: 'x', taskId: 'x', contextId: 's', sessionId: 's', status: 'queued' }).id).toBe('x');
  });

  it('throws PIG_INVALID_ARGUMENT when id/taskId or contextId/sessionId disagree', () => {
    expect(() => taskToA2A({ id: 'a', taskId: 'b', status: 'running' })).toThrowError(PigException);
    try {
      taskToA2A({ taskId: 't1', sessionId: 's1', contextId: 's2', status: 'queued' });
      expect.unreachable();
    } catch (err) {
      expect((err as PigException).code).toBe('PIG_INVALID_ARGUMENT');
    }

    try {
      a2aToPigTask({ id: 't1', contextId: 'c1', sessionId: 'c2', status: { state: 'working' } });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(PigException);
      expect((err as PigException).code).toBe('PIG_INVALID_ARGUMENT');
    }
  });
});

describe('@pig/adapter-a2a A2AJsonRpcAdapter', () => {
  it('supports message/send (workflow), tasks/get and tasks/cancel over JSON-RPC', async () => {
    const store = new Map<string, any>();
    const workflow = {
      async submitTask(def: any) {
        const rec = {
          taskId: def.taskId ?? 'wf-task-1',
          sessionId: def.sessionId,
          status: 'running',
          goal: def.goal,
        };
        store.set(rec.taskId, rec);
        return { taskId: rec.taskId };
      },
      async getTask(taskId: string) {
        return store.get(taskId) ?? null;
      },
      async cancelTask(taskId: string) {
        const rec = store.get(taskId);
        if (!rec) return null;
        rec.status = 'cancelled';
        return { ...rec };
      },
    };

    const adapter = new A2AJsonRpcAdapter({ workflow, gateway: {} });

    const sendRes = await adapter.handleRequest({
      jsonrpc: '2.0',
      id: 'req-1',
      method: 'message/send',
      params: {
        message: {
          messageId: 'm1',
          role: 'user',
          contextId: 'ctx-9',
          parts: [{ kind: 'text', text: 'Summarize course notes' }],
        },
      },
    });
    expect(sendRes.jsonrpc).toBe('2.0');
    expect(sendRes.id).toBe('req-1');
    expect(sendRes.error).toBeUndefined();
    const task = sendRes.result as any;
    expect(task.id).toBeTruthy();
    expect(task.contextId).toBe('ctx-9');
    expect(task.status.state).toBe('working'); // running -> working

    const getRes = await adapter.handleRequest({
      jsonrpc: '2.0',
      id: 'req-2',
      method: 'tasks/get',
      params: { id: task.id },
    });
    expect(getRes.result).toMatchObject({ id: task.id, status: { state: 'working' } });

    const cancelRes = await adapter.handleRequest({
      jsonrpc: '2.0',
      id: 'req-3',
      method: 'tasks/cancel',
      params: { id: task.id },
    });
    expect((cancelRes.result as any).status.state).toBe('canceled');

    const missing = await adapter.handleRequest({
      jsonrpc: '2.0',
      id: 'req-4',
      method: 'tasks/get',
      params: { id: 'does-not-exist' },
    });
    expect(missing.error?.code).toBe(-32001);
  });

  it('supports message/send via gateway capabilityId and returns A2A task with artifacts', async () => {
    const calls: any[] = [];
    const gateway = {
      async invoke(capId: string, input: any) {
        calls.push([capId, input]);
        return { text: 'echo result text' };
      },
    };
    const adapter = new A2AJsonRpcAdapter({ workflow: undefined, gateway });
    const res = await adapter.handleRequest({
      jsonrpc: '2.0',
      id: 10,
      method: 'message/send',
      params: { capabilityId: 'mcp.echo.echo', message: { parts: [{ kind: 'text', text: 'ping' }] } },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toBe('mcp.echo.echo');
    const task = res.result as any;
    expect(task.status.state).toBe('completed');
    expect(task.artifacts[0].parts[0].text).toBe('echo result text');

    // cached-only cancel works without workflow
    const cancel = await adapter.handleRequest({ jsonrpc: '2.0', id: 11, method: 'tasks/cancel', params: { taskId: task.id } });
    // task already completed -> terminal guard or canceled; our completed task is terminal -> -32002
    expect(cancel.error?.code).toBe(-32002);
  });

  it('returns JSON-RPC errors for bad version, unknown method and PigException failures', async () => {
    const workflow = {
      async submitTask() {
        throw new PigException('PIG_INVALID_ARGUMENT', 'bad dag', { retryable: false });
      },
    };
    const adapter = new A2AJsonRpcAdapter({ workflow });

    const badVer = await adapter.handleRequest({ jsonrpc: '1.0', id: 1, method: 'tasks/get' });
    expect(badVer.error?.code).toBe(-32600);

    const unknown = await adapter.handleRequest({ jsonrpc: '2.0', id: 2, method: 'unknown/method' });
    expect(unknown.error?.code).toBe(-32601);

    const badParams = await adapter.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'message/send',
      params: { message: { parts: [{ kind: 'text', text: 'x' }] } },
    });
    expect(badParams.error?.code).toBe(-32602);
    expect((badParams.error?.data as any).code).toBe('PIG_INVALID_ARGUMENT');
  });
});
