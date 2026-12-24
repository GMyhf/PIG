import { randomUUID } from 'node:crypto';
import { PigException } from '@pig/contract';
import { a2aToPigTask, taskToA2A } from './task.js';
import type { A2ATask } from './task.js';

export interface A2AJsonRpcAdapterOptions {
  workflow?: any;
  gateway?: any;
}

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: any;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

function pigCodeToJsonRpcCode(code: string): number {
  switch (code) {
    case 'PIG_INVALID_ARGUMENT':
      return -32602;
    case 'PIG_NOT_FOUND':
      return -32001;
    case 'PIG_UNAUTHENTICATED':
      return -32002;
    case 'PIG_FORBIDDEN':
      return -32003;
    case 'PIG_TIMEOUT':
      return -32004;
    default:
      return -32000;
  }
}

function extractTextFromMessage(message: unknown): string {
  if (!message) return '';
  if (typeof message === 'string') return message;
  if (typeof message !== 'object') return String(message);
  const obj = message as Record<string, any>;
  if (typeof obj.text === 'string' && obj.text) return obj.text;
  if (Array.isArray(obj.parts)) {
    return obj.parts
      .map((p: any) => {
        if (typeof p === 'string') return p;
        if (p && typeof p.text === 'string') return p.text;
        if (p && typeof p.value === 'string') return p.value;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (typeof obj.content === 'string') return obj.content;
  return '';
}

function safeErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return 'Internal error';
}

export class A2AJsonRpcAdapter {
  readonly workflow?: any;
  readonly gateway?: any;
  private readonly taskCache = new Map<string, A2ATask>();

  constructor(opts: A2AJsonRpcAdapterOptions) {
    this.workflow = opts?.workflow;
    this.gateway = opts?.gateway;
  }

  private async fetchWorkflowTask(taskId: string): Promise<any | undefined> {
    if (!this.workflow || typeof this.workflow.getTask !== 'function') return undefined;
    try {
      return (await this.workflow.getTask(taskId)) ?? undefined;
    } catch {
      return undefined;
    }
  }

  async handleRequest(request: JsonRpcRequest): Promise<JsonRpcResponse> {
    const id = request && request.id !== undefined ? request.id : null;

    if (!request || typeof request !== 'object' || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid JSON-RPC 2.0 Request' } };
    }

    try {
      switch (request.method) {
        case 'message/send': {
          const result = await this.handleMessageSend(request.params ?? {});
          return { jsonrpc: '2.0', id, result };
        }
        case 'tasks/get': {
          const params = request.params ?? {};
          const taskId = params.id ?? params.taskId;
          if (typeof taskId !== 'string' || !taskId) {
            return { jsonrpc: '2.0', id, error: { code: -32602, message: 'tasks/get requires params.id (taskId)' } };
          }
          const fromWorkflow = await this.fetchWorkflowTask(taskId);
          if (fromWorkflow && typeof fromWorkflow === 'object') {
            const a2a = taskToA2A(fromWorkflow);
            this.taskCache.set(a2a.id, a2a);
            return { jsonrpc: '2.0', id, result: a2a };
          }
          const cached = this.taskCache.get(taskId);
          if (cached) return { jsonrpc: '2.0', id, result: cached };
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32001, message: `Task not found: ${taskId}`, data: { code: 'PIG_NOT_FOUND', taskId } },
          };
        }
        case 'tasks/cancel': {
          const params = request.params ?? {};
          const taskId = params.id ?? params.taskId;
          if (typeof taskId !== 'string' || !taskId) {
            return { jsonrpc: '2.0', id, error: { code: -32602, message: 'tasks/cancel requires params.id (taskId)' } };
          }

          let cancelledPig: any;
          if (this.workflow && typeof this.workflow.cancelTask === 'function') {
            try {
              cancelledPig = await this.workflow.cancelTask(taskId);
            } catch (err) {
              const cached = this.taskCache.get(taskId);
              if (!cached) throw err;
            }
          }
          if (cancelledPig && typeof cancelledPig === 'object') {
            const a2a = taskToA2A(cancelledPig);
            // A2A cancellation result should reflect canceled state when workflow only signals acceptance
            if (!['canceled', 'completed', 'failed', 'rejected'].includes(a2a.status.state)) {
              a2a.status = { ...a2a.status, state: 'canceled' };
            }
            this.taskCache.set(a2a.id, a2a);
            return { jsonrpc: '2.0', id, result: a2a };
          }

          const refreshed = await this.fetchWorkflowTask(taskId);
          if (refreshed && typeof refreshed === 'object') {
            const a2a = taskToA2A(refreshed);
            if (cancelledPig === true && a2a.status.state !== 'canceled') a2a.status = { ...a2a.status, state: 'canceled' };
            this.taskCache.set(a2a.id, a2a);
            return { jsonrpc: '2.0', id, result: a2a };
          }

          const cached = this.taskCache.get(taskId);
          if (cached) {
            if (['completed', 'failed', 'canceled', 'rejected'].includes(cached.status.state)) {
              return {
                jsonrpc: '2.0',
                id,
                error: { code: -32002, message: `Task is already in terminal state: ${cached.status.state}` },
              };
            }
            const updated: A2ATask = { ...cached, status: { ...cached.status, state: 'canceled' } };
            this.taskCache.set(taskId, updated);
            return { jsonrpc: '2.0', id, result: updated };
          }

          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32001, message: `Task not found: ${taskId}`, data: { code: 'PIG_NOT_FOUND', taskId } },
          };
        }
        default:
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${request.method}` },
          };
      }
    } catch (err) {
      if (err instanceof PigException) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: pigCodeToJsonRpcCode(err.code), message: err.message, data: err.toPigError() },
        };
      }
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: safeErrorMessage(err) },
      };
    }
  }

  private async handleMessageSend(params: Record<string, any>): Promise<A2ATask> {
    const message = params.message ?? params;
    const text = extractTextFromMessage(message) || (typeof params.goal === 'string' ? params.goal : '');
    const contextId: string | undefined =
      params.contextId ?? message?.contextId ?? params.sessionId ?? message?.sessionId;
    const requestedTaskId: string | undefined =
      params.taskId ?? message?.taskId ?? (typeof message?.id === 'string' ? message.id : undefined);
    const metadata: Record<string, unknown> = {
      ...(message?.metadata && typeof message.metadata === 'object' ? message.metadata : {}),
      ...(params.metadata && typeof params.metadata === 'object' ? params.metadata : {}),
    };
    const capabilityId: string | undefined =
      typeof params.capabilityId === 'string'
        ? params.capabilityId
        : typeof metadata.capabilityId === 'string'
          ? metadata.capabilityId
          : undefined;

    let pigTask: Record<string, any>;

    if (capabilityId && this.gateway && typeof this.gateway.invoke === 'function') {
      const input =
        params.input && typeof params.input === 'object' && !Array.isArray(params.input)
          ? { ...params.input, text: (params.input as Record<string, unknown>).text ?? text }
          : { text, parts: Array.isArray(message?.parts) ? message.parts : [{ kind: 'text', text }], input: params.input };
      const out = await this.gateway.invoke(capabilityId, input, {
        contextId,
        taskId: requestedTaskId,
      });
      const taskId = (out && typeof out === 'object' && out.taskId) || requestedTaskId || `task_${randomUUID()}`;
      const status =
        out && typeof out === 'object' && typeof out.status === 'string'
          ? out.status
          : out && typeof out === 'object' && out.ok === false
            ? 'failed'
            : 'succeeded';
      const resultText =
        typeof out === 'string'
          ? out
          : out && typeof out.text === 'string'
            ? out.text
            : out && typeof out.output === 'string'
              ? out.output
              : undefined;

      pigTask = {
        taskId: String(taskId),
        sessionId: contextId,
        status,
        goal: text,
        metadata: { ...metadata, capabilityId },
      };
      if (resultText !== undefined || out !== undefined) {
        pigTask.artifacts = [
          {
            artifactId: `art_${taskId}_result`,
            name: 'result',
            parts: [{ kind: 'text', text: resultText ?? JSON.stringify(out ?? null) }],
          },
        ];
      }
    } else if (this.workflow) {
      const def = {
        goal: text,
        ...(requestedTaskId ? { taskId: requestedTaskId } : {}),
        ...(contextId ? { sessionId: contextId } : {}),
        input: params.input !== undefined ? params.input : { text, message: params.message },
        metadata,
      };

      let created: any;
      if (typeof this.workflow.submitTask === 'function') {
        created = await this.workflow.submitTask(def);
      } else if (typeof this.workflow.createTask === 'function') {
        created = await this.workflow.createTask(def);
      } else if (typeof this.workflow.runWorkflow === 'function') {
        created = await this.workflow.runWorkflow(def);
      } else if (typeof this.workflow.run === 'function') {
        created = await this.workflow.run(def);
      } else if (typeof this.workflow.startTask === 'function') {
        created = await this.workflow.startTask(def);
      } else if (typeof this.workflow.start === 'function') {
        created = await this.workflow.start(def);
      } else {
        throw new PigException('PIG_CAPABILITY_UNAVAILABLE', 'Injected workflow has no task submission method', {
          retryable: false,
        });
      }

      let taskId: string;
      let record: any = created;
      if (typeof created === 'string') {
        taskId = created;
        record = null;
      } else if (created && typeof created === 'object') {
        taskId = String(created.taskId ?? created.id ?? requestedTaskId ?? `task_${randomUUID()}`);
      } else {
        taskId = requestedTaskId ?? `task_${randomUUID()}`;
        record = null;
      }

      const latest = (await this.fetchWorkflowTask(taskId)) ?? record;
      if (latest && typeof latest === 'object') {
        pigTask = { ...latest };
        if (!pigTask.taskId && !pigTask.id) pigTask.taskId = taskId;
        if (!pigTask.sessionId && !pigTask.contextId && contextId) pigTask.sessionId = contextId;
        if (!pigTask.status) pigTask.status = 'queued';
      } else {
        pigTask = {
          taskId,
          ...(contextId ? { sessionId: contextId } : {}),
          status: 'queued',
          goal: text,
          metadata,
        };
      }
      if (!pigTask.metadata || typeof pigTask.metadata !== 'object') pigTask.metadata = { ...metadata };
    } else if (this.gateway && typeof this.gateway.invoke === 'function' && text) {
      // Gateway-only fallback when a default capability was not supplied: explicit error is safer than guessing.
      throw new PigException(
        'PIG_INVALID_ARGUMENT',
        'message/send with gateway-only adapter requires params.capabilityId',
        { retryable: false },
      );
    } else {
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', 'A2A adapter has neither workflow nor gateway configured', {
        retryable: false,
      });
    }

    // Validate consistency through the canonical converter before caching.
    const a2a = taskToA2A(pigTask);
    this.taskCache.set(a2a.id, a2a);
    return a2a;
  }

  /** Expose cached A2A task or convert a stored PIG task for inspection. */
  getCachedTask(taskId: string): A2ATask | undefined {
    return this.taskCache.get(taskId);
  }

  static convertToPigTask(a2a: A2ATask) {
    return a2aToPigTask(a2a);
  }
}
