import type { StreamChunk } from '@pig/contract';
import type { AgUiEvent, AgUiMapperContext, DisplayHint } from './events.js';

export type StreamChunkLike =
  | StreamChunk
  | { streamId?: string; chunkSeq?: number; type: string; payload: any; taskId?: string };

export const INTERRUPT_DOWNGRADE_WARNING =
  'interrupt mapped to CUSTOM pig.interrupt (AG-UI native interrupt outcome not assumed; lossy)';

function asRecord(payload: unknown): Record<string, any> {
  return payload && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, any>)
    : {};
}

function extractDelta(payload: unknown): string {
  if (typeof payload === 'string') return payload;
  const p = asRecord(payload);
  if (typeof p.delta === 'string') return p.delta;
  if (typeof p.text === 'string') return p.text;
  if (typeof p.content === 'string') return p.content;
  return '';
}

function extractToolDelta(payload: Record<string, any>): string {
  if (typeof payload.argsDelta === 'string') return payload.argsDelta;
  if (typeof payload.delta === 'string') return payload.delta;
  if (payload.arguments !== undefined) {
    return typeof payload.arguments === 'string' ? payload.arguments : JSON.stringify(payload.arguments);
  }
  if (payload.args !== undefined) {
    return typeof payload.args === 'string' ? payload.args : JSON.stringify(payload.args);
  }
  return '';
}

function extractErrorInfo(payload: unknown): { message: string; code: string } {
  if (typeof payload === 'string') return { message: payload, code: 'PIG_INTERNAL' };
  const p = asRecord(payload);
  const message =
    typeof p.message === 'string'
      ? p.message
      : typeof p.error === 'string'
        ? p.error
        : p.error && typeof p.error.message === 'string'
          ? p.error.message
          : 'Stream error';
  const code =
    typeof p.code === 'string'
      ? p.code
      : p.error && typeof p.error.code === 'string'
        ? p.error.code
        : 'PIG_INTERNAL';
  return { message, code };
}

function mapProgress(chunk: StreamChunkLike): AgUiEvent {
  const p = asRecord(chunk.payload);
  const phase = typeof p.phase === 'string' ? p.phase.toLowerCase() : '';
  const stepName = String(p.stepName ?? p.stepId ?? p.name ?? 'step');
  if (['start', 'started', 'begin', 'running'].includes(phase)) {
    return { type: 'STEP_STARTED', stepName, phase: p.phase, progress: p.progress, value: p };
  }
  if (['end', 'ended', 'finish', 'finished', 'done', 'complete', 'completed', 'succeeded'].includes(phase)) {
    return { type: 'STEP_FINISHED', stepName, phase: p.phase, progress: p.progress, value: p };
  }
  return { type: 'CUSTOM', name: 'pig.progress', value: chunk.payload };
}

function mapInterrupt(chunk: StreamChunkLike): AgUiEvent {
  return {
    type: 'CUSTOM',
    name: 'pig.interrupt',
    value: chunk.payload ?? null,
    downgradeWarnings: [INTERRUPT_DOWNGRADE_WARNING],
  };
}

/**
 * Stateless single-chunk mapper.
 * - text_delta -> single TEXT_MESSAGE_CONTENT event (stateful START/END handled by AgUiStreamMapper)
 * - interrupt  -> CUSTOM { name: 'pig.interrupt', downgradeWarnings } (documented lossy form)
 */
export function streamChunkToAgUi(
  chunk: StreamChunkLike,
  ctx: AgUiMapperContext,
): AgUiEvent | AgUiEvent[] {
  const p = asRecord(chunk.payload);
  const defaultMessageId = `msg_${ctx.runId}_${chunk.chunkSeq ?? 0}`;
  const messageId = typeof p.messageId === 'string' && p.messageId ? p.messageId : defaultMessageId;

  switch (chunk.type) {
    case 'text_delta':
    case 'text_message_content':
      return { type: 'TEXT_MESSAGE_CONTENT', messageId, delta: extractDelta(chunk.payload) };

    case 'tool_call_delta': {
      const toolCallId = String(p.toolCallId ?? p.id ?? `tool_${ctx.runId}_${chunk.chunkSeq ?? 0}`);
      const toolCallName = String(p.toolCallName ?? p.toolName ?? p.name ?? toolCallId);
      const phase = typeof p.phase === 'string' ? p.phase.toLowerCase() : '';
      const delta = extractToolDelta(p);

      if (phase === 'end' || p.done === true) {
        const events: AgUiEvent[] = [];
        if (delta) events.push({ type: 'TOOL_CALL_ARGS', toolCallId, delta });
        events.push({ type: 'TOOL_CALL_END', toolCallId });
        return events.length === 1 ? events[0]! : events;
      }
      if (phase === 'start' || (p.toolCallName || p.toolName || p.name) !== undefined) {
        const events: AgUiEvent[] = [
          { type: 'TOOL_CALL_START', toolCallId, toolCallName, parentMessageId: p.messageId },
        ];
        if (delta) events.push({ type: 'TOOL_CALL_ARGS', toolCallId, delta });
        return events.length === 1 ? events[0]! : events;
      }
      return { type: 'TOOL_CALL_ARGS', toolCallId, delta };
    }

    case 'progress':
      return mapProgress(chunk);

    case 'checkpoint_notice':
    case 'state_snapshot':
      return { type: 'STATE_SNAPSHOT', snapshot: p.snapshot !== undefined ? p.snapshot : chunk.payload };

    case 'interrupt':
      return mapInterrupt(chunk);

    case 'end':
    case 'run_finished':
      return { type: 'RUN_FINISHED', threadId: ctx.threadId, runId: ctx.runId };

    case 'error':
    case 'run_error': {
      const { message, code } = extractErrorInfo(chunk.payload);
      return { type: 'RUN_ERROR', message, code, threadId: ctx.threadId, runId: ctx.runId };
    }

    case 'artifact_ref':
      return { type: 'CUSTOM', name: 'pig.artifact', value: chunk.payload };

    case 'usage':
      return { type: 'CUSTOM', name: 'pig.usage', value: chunk.payload };

    default:
      return { type: 'CUSTOM', name: `pig.${chunk.type}`, value: chunk.payload ?? null };
  }
}

export class AgUiStreamMapper {
  readonly threadId: string;
  readonly runId: string;

  private started = false;
  private finished = false;
  private messageCounter = 0;
  private activeMessageId: string | null = null;
  private readonly openMessages = new Set<string>();
  private readonly openToolCalls = new Set<string>();

  constructor(opts: AgUiMapperContext) {
    if (!opts || typeof opts.threadId !== 'string' || !opts.threadId) {
      throw new Error('AgUiStreamMapper requires threadId');
    }
    if (typeof opts.runId !== 'string' || !opts.runId) {
      throw new Error('AgUiStreamMapper requires runId');
    }
    this.threadId = opts.threadId;
    this.runId = opts.runId;
  }

  get isFinished(): boolean {
    return this.finished;
  }

  /** Emit RUN_STARTED (once). Optional convenience for consumers that do not feed an explicit start chunk. */
  start(): AgUiEvent[] {
    if (this.started) return [];
    this.started = true;
    return [{ type: 'RUN_STARTED', threadId: this.threadId, runId: this.runId }];
  }

  private allocateMessageId(): string {
    this.messageCounter += 1;
    return `msg_${this.runId}_${this.messageCounter}`;
  }

  private closeMessage(messageId: string): AgUiEvent[] {
    if (!this.openMessages.has(messageId)) return [];
    this.openMessages.delete(messageId);
    if (this.activeMessageId === messageId) {
      this.activeMessageId = this.openMessages.values().next().value ?? null;
    }
    return [{ type: 'TEXT_MESSAGE_END', messageId }];
  }

  private closeAllMessages(): AgUiEvent[] {
    const out: AgUiEvent[] = [];
    for (const messageId of Array.from(this.openMessages)) {
      out.push({ type: 'TEXT_MESSAGE_END', messageId });
    }
    this.openMessages.clear();
    this.activeMessageId = null;
    return out;
  }

  private closeAllToolCalls(): AgUiEvent[] {
    const out: AgUiEvent[] = [];
    for (const toolCallId of Array.from(this.openToolCalls)) {
      out.push({ type: 'TOOL_CALL_END', toolCallId });
    }
    this.openToolCalls.clear();
    return out;
  }

  mapChunk(chunk: StreamChunkLike): AgUiEvent[] {
    if (!chunk || typeof chunk.type !== 'string') return [];
    const p = asRecord(chunk.payload);

    switch (chunk.type) {
      case 'text_delta':
      case 'text_message_content': {
        const requestedId = typeof p.messageId === 'string' && p.messageId ? p.messageId : undefined;
        const messageId = requestedId ?? this.activeMessageId ?? this.allocateMessageId();
        const out: AgUiEvent[] = [];
        if (!this.openMessages.has(messageId)) {
          out.push({
            type: 'TEXT_MESSAGE_START',
            messageId,
            role: 'assistant',
            threadId: this.threadId,
            runId: this.runId,
          });
          this.openMessages.add(messageId);
        }
        this.activeMessageId = messageId;
        out.push({ type: 'TEXT_MESSAGE_CONTENT', messageId, delta: extractDelta(chunk.payload) });
        if (p.done === true || p.end === true) {
          out.push(...this.closeMessage(messageId));
        }
        return out;
      }

      case 'text_message_start': {
        const messageId = typeof p.messageId === 'string' && p.messageId ? p.messageId : this.allocateMessageId();
        if (this.openMessages.has(messageId)) return [];
        this.openMessages.add(messageId);
        this.activeMessageId = messageId;
        return [
          { type: 'TEXT_MESSAGE_START', messageId, role: p.role ?? 'assistant', threadId: this.threadId, runId: this.runId },
        ];
      }

      case 'text_message_end': {
        const messageId = typeof p.messageId === 'string' ? p.messageId : this.activeMessageId;
        return messageId ? this.closeMessage(messageId) : [];
      }

      case 'tool_call_delta':
      case 'tool_call_start':
      case 'tool_call_end': {
        const toolCallId = String(p.toolCallId ?? p.id ?? `tool_${this.runId}_${this.openToolCalls.size + 1}`);
        const toolCallName = String(p.toolCallName ?? p.toolName ?? p.name ?? toolCallId);
        const phase = typeof p.phase === 'string' ? p.phase.toLowerCase() : '';
        const delta = extractToolDelta(p);
        const out: AgUiEvent[] = [];

        const isEnd = chunk.type === 'tool_call_end' || phase === 'end' || p.done === true;
        const forceStart = chunk.type === 'tool_call_start';

        if (forceStart && !this.openToolCalls.has(toolCallId)) {
          out.push({
            type: 'TOOL_CALL_START',
            toolCallId,
            toolCallName,
            ...(this.activeMessageId ? { parentMessageId: this.activeMessageId } : {}),
          });
          this.openToolCalls.add(toolCallId);
          if (delta) out.push({ type: 'TOOL_CALL_ARGS', toolCallId, delta });
          return out;
        }

        if (isEnd) {
          if (!this.openToolCalls.has(toolCallId) && (p.toolCallName || p.toolName || p.name || delta)) {
            out.push({
              type: 'TOOL_CALL_START',
              toolCallId,
              toolCallName,
              ...(this.activeMessageId ? { parentMessageId: this.activeMessageId } : {}),
            });
          }
          if (delta) out.push({ type: 'TOOL_CALL_ARGS', toolCallId, delta });
          if (this.openToolCalls.has(toolCallId) || out.length > 0) {
            this.openToolCalls.delete(toolCallId);
            out.push({ type: 'TOOL_CALL_END', toolCallId });
          }
          return out;
        }

        const shouldStart =
          phase === 'start' ||
          (!this.openToolCalls.has(toolCallId) && Boolean(p.toolCallName || p.toolName || p.name || !delta));

        if (shouldStart && !this.openToolCalls.has(toolCallId)) {
          out.push({
            type: 'TOOL_CALL_START',
            toolCallId,
            toolCallName,
            ...(this.activeMessageId ? { parentMessageId: this.activeMessageId } : {}),
          });
          this.openToolCalls.add(toolCallId);
        }
        if (delta || out.length === 0) {
          out.push({ type: 'TOOL_CALL_ARGS', toolCallId, delta });
        }
        return out;
      }

      case 'progress':
        return [mapProgress(chunk)];

      case 'checkpoint_notice':
      case 'state_snapshot':
        return [{ type: 'STATE_SNAPSHOT', snapshot: p.snapshot !== undefined ? p.snapshot : chunk.payload }];

      case 'interrupt':
        return [...this.closeAllMessages(), mapInterrupt(chunk)];

      case 'end':
      case 'run_finished': {
        if (this.finished) return [];
        this.finished = true;
        return [
          ...this.closeAllToolCalls(),
          ...this.closeAllMessages(),
          { type: 'RUN_FINISHED', threadId: this.threadId, runId: this.runId },
        ];
      }

      case 'error':
      case 'run_error': {
        if (this.finished) return [];
        this.finished = true;
        const { message, code } = extractErrorInfo(chunk.payload);
        return [
          ...this.closeAllToolCalls(),
          ...this.closeAllMessages(),
          { type: 'RUN_ERROR', message, code, threadId: this.threadId, runId: this.runId },
        ];
      }

      case 'artifact_ref':
        return [{ type: 'CUSTOM', name: 'pig.artifact', value: chunk.payload }];

      case 'usage':
        return [{ type: 'CUSTOM', name: 'pig.usage', value: chunk.payload }];

      default:
        return [{ type: 'CUSTOM', name: `pig.${chunk.type}`, value: chunk.payload ?? null }];
    }
  }

  /** Close any dangling text messages (and unclosed tool calls) at end of input. */
  finish(): AgUiEvent[] {
    return [...this.closeAllToolCalls(), ...this.closeAllMessages()];
  }
}

/** Simple AG-UI -> DisplayCore display hint mapping for downstream UI consumption. */
export function agUiEventToDisplayHint(event: AgUiEvent): DisplayHint {
  switch (event.type) {
    case 'RUN_STARTED':
      return { kind: 'status', status: 'running', label: 'Run started', threadId: event.threadId, runId: event.runId };
    case 'RUN_FINISHED':
      return { kind: 'status', status: 'completed', label: 'Run finished', threadId: event.threadId, runId: event.runId };
    case 'RUN_ERROR':
      return { kind: 'error', severity: 'error', message: String(event.message ?? 'Run error'), code: event.code };
    case 'TEXT_MESSAGE_START':
      return { kind: 'text_message', phase: 'start', messageId: event.messageId, data: { role: event.role } };
    case 'TEXT_MESSAGE_CONTENT':
      return {
        kind: 'text_message',
        phase: 'delta',
        messageId: event.messageId,
        text: String(event.delta ?? ''),
        data: { delta: event.delta },
      };
    case 'TEXT_MESSAGE_END':
      return { kind: 'text_message', phase: 'end', messageId: event.messageId };
    case 'TOOL_CALL_START':
      return { kind: 'tool_call', phase: 'start', label: event.toolCallName, toolCallId: event.toolCallId, toolName: event.toolCallName };
    case 'TOOL_CALL_ARGS':
      return { kind: 'tool_call', phase: 'args', toolCallId: event.toolCallId, data: { delta: event.delta } };
    case 'TOOL_CALL_END':
      return { kind: 'tool_call', phase: 'end', toolCallId: event.toolCallId };
    case 'STEP_STARTED':
      return { kind: 'step', status: 'running', label: event.stepName, stepName: event.stepName };
    case 'STEP_FINISHED':
      return { kind: 'step', status: 'completed', label: event.stepName, stepName: event.stepName };
    case 'STATE_SNAPSHOT':
      return { kind: 'state_snapshot', data: { snapshot: event.snapshot } };
    case 'CUSTOM': {
      const hint: DisplayHint = {
        kind: event.name === 'pig.interrupt' ? 'interrupt' : 'custom',
        name: event.name,
        value: event.value,
      };
      if (Array.isArray(event.downgradeWarnings)) {
        hint.downgradeWarnings = event.downgradeWarnings;
      }
      return hint;
    }
    default:
      return { kind: 'custom', name: event.type, value: event };
  }
}
