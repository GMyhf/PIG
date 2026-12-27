import { describe, it, expect } from 'vitest';
import {
  AG_UI_EVENT_TYPES,
  AG_UI_EVENT,
  AgUiStreamMapper,
  streamChunkToAgUi,
  agUiEventToDisplayHint,
  INTERRUPT_DOWNGRADE_WARNING,
} from '../src/index.js';

const ctx = { threadId: 'thread-1', runId: 'run-1' };

describe('@pig/adapter-ag-ui streamChunkToAgUi', () => {
  it('exports AG-UI event type constants', () => {
    expect(AG_UI_EVENT_TYPES).toContain('RUN_STARTED');
    expect(AG_UI_EVENT_TYPES).toContain('TEXT_MESSAGE_CONTENT');
    expect(AG_UI_EVENT.RUN_FINISHED).toBe('RUN_FINISHED');
    expect(AG_UI_EVENT.CUSTOM).toBe('CUSTOM');
  });

  it('maps text_delta to TEXT_MESSAGE_CONTENT', () => {
    const ev = streamChunkToAgUi({ chunkSeq: 1, type: 'text_delta', payload: { delta: '你好', messageId: 'm1' } }, ctx);
    expect(ev).toEqual({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm1', delta: '你好' });
  });

  it('maps tool_call_delta to START / ARGS / END forms', () => {
    const start = streamChunkToAgUi(
      { chunkSeq: 1, type: 'tool_call_delta', payload: { toolCallId: 't1', toolCallName: 'calc', phase: 'start' } },
      ctx,
    );
    expect(start).toMatchObject({ type: 'TOOL_CALL_START', toolCallId: 't1', toolCallName: 'calc' });

    const args = streamChunkToAgUi(
      { chunkSeq: 2, type: 'tool_call_delta', payload: { toolCallId: 't1', argsDelta: '{"x":' } },
      ctx,
    );
    expect(args).toEqual({ type: 'TOOL_CALL_ARGS', toolCallId: 't1', delta: '{"x":' });

    const end = streamChunkToAgUi(
      { chunkSeq: 3, type: 'tool_call_delta', payload: { toolCallId: 't1', phase: 'end' } },
      ctx,
    );
    expect(end).toEqual({ type: 'TOOL_CALL_END', toolCallId: 't1' });
  });

  it('maps progress, checkpoint_notice, interrupt, end, error and artifact_ref', () => {
    expect(streamChunkToAgUi({ chunkSeq: 1, type: 'progress', payload: { phase: 'start', stepId: 's1' } }, ctx)).toMatchObject({
      type: 'STEP_STARTED',
      stepName: 's1',
    });
    expect(streamChunkToAgUi({ chunkSeq: 2, type: 'progress', payload: { phase: 'done', stepId: 's1' } }, ctx)).toMatchObject({
      type: 'STEP_FINISHED',
      stepName: 's1',
    });
    expect(streamChunkToAgUi({ chunkSeq: 3, type: 'progress', payload: { percent: 50 } }, ctx)).toEqual({
      type: 'CUSTOM',
      name: 'pig.progress',
      value: { percent: 50 },
    });

    expect(streamChunkToAgUi({ chunkSeq: 4, type: 'checkpoint_notice', payload: { snapshot: { step: 2 } } }, ctx)).toEqual({
      type: 'STATE_SNAPSHOT',
      snapshot: { step: 2 },
    });

    const interrupt = streamChunkToAgUi({ chunkSeq: 5, type: 'interrupt', payload: { reason: 'need_approval' } }, ctx) as any;
    expect(interrupt.type).toBe('CUSTOM');
    expect(interrupt.name).toBe('pig.interrupt');
    expect(interrupt.value).toEqual({ reason: 'need_approval' });
    expect(Array.isArray(interrupt.downgradeWarnings)).toBe(true);
    expect(interrupt.downgradeWarnings.length).toBeGreaterThan(0);
    expect(interrupt.downgradeWarnings[0]).toBe(INTERRUPT_DOWNGRADE_WARNING);

    expect(streamChunkToAgUi({ chunkSeq: 6, type: 'end', payload: {} }, ctx)).toEqual({
      type: 'RUN_FINISHED',
      threadId: 'thread-1',
      runId: 'run-1',
    });

    expect(streamChunkToAgUi({ chunkSeq: 7, type: 'error', payload: { message: 'boom', code: 'PIG_UPSTREAM_ERROR' } }, ctx)).toMatchObject({
      type: 'RUN_ERROR',
      message: 'boom',
      code: 'PIG_UPSTREAM_ERROR',
    });

    expect(streamChunkToAgUi({ chunkSeq: 8, type: 'artifact_ref', payload: { objectId: 'obj-1' } }, ctx)).toEqual({
      type: 'CUSTOM',
      name: 'pig.artifact',
      value: { objectId: 'obj-1' },
    });
  });
});

describe('@pig/adapter-ag-ui AgUiStreamMapper lifecycle', () => {
  it('tracks message open state across text_delta chunks and closes before RUN_FINISHED', () => {
    const mapper = new AgUiStreamMapper(ctx);
    expect(mapper.start()).toEqual([{ type: 'RUN_STARTED', threadId: 'thread-1', runId: 'run-1' }]);
    expect(mapper.start()).toEqual([]);

    const c1 = mapper.mapChunk({ streamId: 's', chunkSeq: 1, type: 'text_delta', payload: { delta: 'Hello ' } });
    expect(c1.map((e) => e.type)).toEqual(['TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT']);
    const messageId = c1[0]!.messageId;

    const c2 = mapper.mapChunk({ streamId: 's', chunkSeq: 2, type: 'text_delta', payload: { delta: 'world' } });
    expect(c2).toHaveLength(1);
    expect(c2[0]).toEqual({ type: 'TEXT_MESSAGE_CONTENT', messageId, delta: 'world' });

    // Tool call with start + args + explicit end phase
    const toolEvents = [
      ...mapper.mapChunk({ chunkSeq: 3, type: 'tool_call_delta', payload: { toolCallId: 'tc-1', toolCallName: 'search', phase: 'start' } }),
      ...mapper.mapChunk({ chunkSeq: 4, type: 'tool_call_delta', payload: { toolCallId: 'tc-1', argsDelta: '{"q":"pig"}' } }),
      ...mapper.mapChunk({ chunkSeq: 5, type: 'tool_call_delta', payload: { toolCallId: 'tc-1', phase: 'end' } }),
    ];
    expect(toolEvents.map((e) => e.type)).toEqual(['TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END']);

    const endEvents = mapper.mapChunk({ chunkSeq: 6, type: 'end', payload: {} });
    expect(endEvents).toEqual([
      { type: 'TEXT_MESSAGE_END', messageId },
      { type: 'RUN_FINISHED', threadId: 'thread-1', runId: 'run-1' },
    ]);
    // finish() after end emits nothing extra
    expect(mapper.finish()).toEqual([]);
    expect(mapper.mapChunk({ chunkSeq: 7, type: 'end', payload: {} })).toEqual([]);
  });

  it('finish() emits TEXT_MESSAGE_END for dangling open message', () => {
    const mapper = new AgUiStreamMapper(ctx);
    const first = mapper.mapChunk({ chunkSeq: 0, type: 'text_delta', payload: 'partial' });
    expect(first.map((e) => e.type)).toEqual(['TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT']);
    const messageId = first[0]!.messageId;

    const tail = mapper.finish();
    expect(tail).toEqual([{ type: 'TEXT_MESSAGE_END', messageId }]);
    expect(mapper.finish()).toEqual([]);
  });

  it('maps error chunk to RUN_ERROR (closing open message) and interrupt consistently', () => {
    const errMapper = new AgUiStreamMapper(ctx);
    errMapper.mapChunk({ chunkSeq: 1, type: 'text_delta', payload: { delta: 'abc', messageId: 'm-err' } });
    const errEvents = errMapper.mapChunk({ chunkSeq: 2, type: 'error', payload: { message: 'provider failed', code: 'PIG_TIMEOUT' } });
    expect(errEvents.map((e) => e.type)).toEqual(['TEXT_MESSAGE_END', 'RUN_ERROR']);
    expect(errEvents[1]).toMatchObject({ message: 'provider failed', code: 'PIG_TIMEOUT' });

    const intMapper = new AgUiStreamMapper(ctx);
    intMapper.mapChunk({ chunkSeq: 1, type: 'text_delta', payload: { delta: 'work', messageId: 'm-int' } });
    const intEvents = intMapper.mapChunk({ chunkSeq: 2, type: 'interrupt', payload: { reason: 'auth' } });
    expect(intEvents).toHaveLength(2);
    expect(intEvents[0]).toEqual({ type: 'TEXT_MESSAGE_END', messageId: 'm-int' });
    expect(intEvents[1]).toEqual(streamChunkToAgUi({ chunkSeq: 2, type: 'interrupt', payload: { reason: 'auth' } }, ctx));
    expect((intEvents[1] as any).downgradeWarnings.length).toBeGreaterThan(0);
  });

  it('maps STATE_SNAPSHOT, STEP events and CUSTOM in mapper', () => {
    const mapper = new AgUiStreamMapper(ctx);
    expect(mapper.mapChunk({ chunkSeq: 1, type: 'checkpoint_notice', payload: { checkpointId: 'c1' } })).toEqual([
      { type: 'STATE_SNAPSHOT', snapshot: { checkpointId: 'c1' } },
    ]);
    expect(mapper.mapChunk({ chunkSeq: 2, type: 'progress', payload: { phase: 'start', stepId: 'plan' } })[0]!.type).toBe('STEP_STARTED');
    expect(mapper.mapChunk({ chunkSeq: 3, type: 'progress', payload: { phase: 'complete', stepId: 'plan' } })[0]!.type).toBe('STEP_FINISHED');
  });
});

describe('@pig/adapter-ag-ui agUiEventToDisplayHint', () => {
  it('maps AG-UI events to simple display hints', () => {
    expect(agUiEventToDisplayHint({ type: 'RUN_STARTED' }).status).toBe('running');
    expect(agUiEventToDisplayHint({ type: 'RUN_FINISHED' }).status).toBe('completed');
    expect(agUiEventToDisplayHint({ type: 'RUN_ERROR', message: 'oops' }).severity).toBe('error');
    expect(agUiEventToDisplayHint({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm1', delta: 'hi' }).text).toBe('hi');
    const custom = agUiEventToDisplayHint({ type: 'CUSTOM', name: 'pig.interrupt', value: {}, downgradeWarnings: ['w'] });
    expect(custom.kind).toBe('interrupt');
    expect(custom.downgradeWarnings).toEqual(['w']);
  });

  it('preserves cancelled/failed/rejected terminal status instead of fake RUN_FINISHED success', () => {
    const cancelled = streamChunkToAgUi({ chunkSeq: 1, type: 'end', payload: { status: 'cancelled' }, status: 'cancelled' }, ctx);
    expect(cancelled).toMatchObject({ type: 'RUN_ERROR', code: 'PIG_CANCELLED', status: 'cancelled', threadId: 'thread-1', runId: 'run-1' });
    expect(agUiEventToDisplayHint(cancelled as any).status).toBe('cancelled');

    const failed = streamChunkToAgUi({ chunkSeq: 2, type: 'end', payload: { status: 'failed', error: { code: 'PIG_TIMEOUT', message: 'step timed out' } } }, ctx);
    expect(failed).toMatchObject({ type: 'RUN_ERROR', code: 'PIG_TIMEOUT', status: 'failed', message: 'step timed out' });

    const rejected = streamChunkToAgUi({ chunkSeq: 3, type: 'end', payload: { status: 'rejected', reason: 'user_denied' } }, ctx);
    expect(rejected).toMatchObject({ type: 'RUN_ERROR', code: 'PIG_FORBIDDEN', status: 'rejected' });

    const m = new AgUiStreamMapper(ctx);
    m.mapChunk({ chunkSeq: 1, type: 'text_delta', payload: { delta: 'partial' } });
    const out = m.mapChunk({ chunkSeq: 2, type: 'end', status: 'cancelled', payload: { status: 'cancelled' } } as any);
    expect(out.map((e) => e.type)).toEqual(['TEXT_MESSAGE_END', 'RUN_ERROR']);
    expect(out[1]).toMatchObject({ code: 'PIG_CANCELLED', status: 'cancelled' });
    expect(m.isFinished).toBe(true);
    expect(m.mapChunk({ chunkSeq: 3, type: 'end', payload: {} })).toEqual([]);
  });

  it('maps paused_input_required / paused_auth_required / uncertain / state_delta with structured status and hints', () => {
    const m = new AgUiStreamMapper(ctx);
    m.mapChunk({ chunkSeq: 1, type: 'text_delta', payload: { delta: 'x', messageId: 'm-p' } });
    const paused = m.mapChunk({
      chunkSeq: 2,
      type: 'interrupt',
      status: 'paused_auth_required',
      payload: { interruptId: 'int-auth-1', reason: 'need_auth' },
    } as any);
    expect(paused[0]).toMatchObject({ type: 'TEXT_MESSAGE_END', messageId: 'm-p' });
    expect(paused[1]).toMatchObject({
      type: 'CUSTOM',
      name: 'pig.interrupt',
      status: 'paused_auth_required',
      interruptId: 'int-auth-1',
    });
    expect(m.isFinished).toBe(false); // 持久中断可恢复，不伪造终态
    expect(m.currentStatus).toBe('paused_auth_required');
    const hint = agUiEventToDisplayHint(paused[1]!);
    expect(hint).toMatchObject({ kind: 'interrupt', status: 'paused_auth_required', interruptId: 'int-auth-1' });

    const unc = streamChunkToAgUi({ chunkSeq: 3, type: 'uncertain', payload: { stepIndex: 2, reason: 'uncertain_side_effect' } }, ctx);
    expect(unc).toMatchObject({ name: 'pig.interrupt', status: 'uncertain', category: 'uncertain' });

    const inputRequired = streamChunkToAgUi({ chunkSeq: 4, type: 'paused_input_required', payload: { interruptId: 'int-in' } }, ctx);
    expect(inputRequired).toMatchObject({ status: 'paused_input_required', interruptId: 'int-in' });

    expect(streamChunkToAgUi({ chunkSeq: 5, type: 'state_delta', payload: { delta: [{ op: 'replace', path: '/progress', value: 50 }] } }, ctx)).toEqual({
      type: 'STATE_DELTA',
      delta: [{ op: 'replace', path: '/progress', value: 50 }],
    });

    const progPaused = m.mapChunk({ chunkSeq: 6, type: 'progress', status: 'paused_input_required', payload: { status: 'paused_input_required', stepIndex: 1 } } as any);
    expect(progPaused[progPaused.length - 1]).toMatchObject({ type: 'CUSTOM', name: 'pig.task.status', status: 'paused_input_required' });
    expect(agUiEventToDisplayHint(progPaused[progPaused.length - 1]!).status).toBe('paused_input_required');
  });
});
