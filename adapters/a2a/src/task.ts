import { PigException } from '@pig/contract';
import type { TaskStatus } from '@pig/contract';
import { a2aStatusToPig, pigStatusToA2A } from './status.js';
import type { A2AStatusMapping } from './status.js';

export interface A2ATask {
  id: string;
  contextId?: string;
  status: {
    state: string;
    message?: Record<string, unknown>;
    timestamp?: string;
    [key: string]: unknown;
  };
  metadata?: Record<string, unknown>;
  artifacts?: Array<Record<string, unknown>>;
  history?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export interface PigTaskLike {
  taskId?: string;
  id?: string;
  sessionId?: string;
  contextId?: string;
  status?: unknown;
  goal?: string;
  inputRefs?: string[];
  artifacts?: Array<Record<string, unknown>>;
  metadata?: Record<string, unknown>;
  result?: unknown;
  [key: string]: unknown;
}

function checkConsistency(
  aName: string,
  aVal: unknown,
  bName: string,
  bVal: unknown,
): void {
  if (aVal !== undefined && aVal !== null && bVal !== undefined && bVal !== null) {
    if (String(aVal) !== String(bVal)) {
      throw new PigException(
        'PIG_INVALID_ARGUMENT',
        `${aName} (${String(aVal)}) and ${bName} (${String(bVal)}) do not match`,
        { retryable: false, details: { [aName]: aVal, [bName]: bVal } },
      );
    }
  }
}

function requireNonEmptyId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new PigException('PIG_INVALID_ARGUMENT', `Task requires a non-empty ${field}`, {
      retryable: false,
      fieldViolations: [{ path: field, reason: 'required non-empty string' }],
    });
  }
  return value;
}

function extractMessageText(message: unknown): string | undefined {
  if (typeof message === 'string') return message;
  if (message && typeof message === 'object') {
    const parts = (message as { parts?: unknown }).parts;
    if (Array.isArray(parts)) {
      const texts = parts
        .map((p: any) => (p && typeof p.text === 'string' ? p.text : typeof p?.value === 'string' ? p.value : ''))
        .filter(Boolean);
      if (texts.length) return texts.join('\n');
    }
  }
  return undefined;
}

export function taskToA2A(task: PigTaskLike): A2ATask {
  if (!task || typeof task !== 'object') {
    throw new PigException('PIG_INVALID_ARGUMENT', 'taskToA2A requires a task object', { retryable: false });
  }
  checkConsistency('id', task.id, 'taskId', task.taskId);
  checkConsistency('contextId', task.contextId, 'sessionId', task.sessionId);

  const id = requireNonEmptyId(task.taskId ?? task.id, 'taskId');
  const contextId = task.sessionId ?? task.contextId;

  let mapped: A2AStatusMapping;
  let statusMessage: unknown;
  const rawStatus = task.status;

  if (typeof rawStatus === 'string') {
    mapped = pigStatusToA2A(rawStatus);
  } else if (rawStatus && typeof rawStatus === 'object' && 'state' in (rawStatus as Record<string, unknown>)) {
    const statusObj = rawStatus as { state: string; message?: unknown; metadata?: Record<string, unknown> };
    // Support both PIG status strings and A2A status objects on input
    try {
      mapped = pigStatusToA2A(statusObj.state);
    } catch (err) {
      if (err instanceof PigException && err.code === 'PIG_INVALID_ARGUMENT') {
        mapped = pigStatusToA2A(a2aStatusToPig(statusObj));
      } else {
        throw err;
      }
    }
    statusMessage = statusObj.message;
  } else if (typeof task['state'] === 'string') {
    mapped = pigStatusToA2A(task['state']);
  } else {
    throw new PigException('PIG_INVALID_ARGUMENT', 'taskToA2A requires task.status', { retryable: false });
  }

  const messageText = extractMessageText(statusMessage) ?? (typeof task['statusMessage'] === 'string' ? task['statusMessage'] : undefined);

  const metadata: Record<string, unknown> = {
    ...(task.metadata && typeof task.metadata === 'object' ? task.metadata : {}),
    ...(mapped.metadata ?? {}),
  };
  if (mapped.downgradeWarnings) {
    metadata.downgradeWarnings = mapped.downgradeWarnings;
  }

  const status: A2ATask['status'] = { state: mapped.state };
  if (messageText !== undefined) {
    status.message = {
      role: 'agent',
      messageId: `msg_${id}_status`,
      parts: [{ kind: 'text', text: messageText }],
    };
  }

  const out: A2ATask = { id, status };
  if (contextId !== undefined && contextId !== null) out.contextId = String(contextId);
  if (Object.keys(metadata).length > 0) out.metadata = metadata;
  if (Array.isArray(task.artifacts)) out.artifacts = task.artifacts;
  return out;
}

export function a2aToPigTask(a2aTask: Record<string, any>): PigTaskLike & { taskId: string; status: TaskStatus } {
  if (!a2aTask || typeof a2aTask !== 'object') {
    throw new PigException('PIG_INVALID_ARGUMENT', 'a2aToPigTask requires an A2A task object', { retryable: false });
  }
  checkConsistency('id', a2aTask.id, 'taskId', a2aTask.taskId);
  checkConsistency('contextId', a2aTask.contextId, 'sessionId', a2aTask.sessionId);

  const taskId = requireNonEmptyId(a2aTask.id ?? a2aTask.taskId, 'id');
  const sessionId = a2aTask.contextId ?? a2aTask.sessionId;

  const statusObj = a2aTask.status;
  let pigStatus: TaskStatus;
  if (typeof statusObj === 'string') {
    pigStatus = a2aStatusToPig(statusObj);
  } else if (statusObj && typeof statusObj === 'object') {
    pigStatus = a2aStatusToPig({
      state: typeof statusObj.state === 'string' ? statusObj.state : undefined,
      metadata: {
        ...(a2aTask.metadata && typeof a2aTask.metadata === 'object' ? a2aTask.metadata : {}),
        ...(statusObj.metadata && typeof statusObj.metadata === 'object' ? statusObj.metadata : {}),
      },
    });
  } else {
    throw new PigException('PIG_INVALID_ARGUMENT', 'A2A task is missing status', { retryable: false });
  }

  const goal = extractMessageText(statusObj?.message) ?? (typeof a2aTask.goal === 'string' ? a2aTask.goal : undefined);
  const out: PigTaskLike & { taskId: string; status: TaskStatus } = {
    taskId,
    status: pigStatus,
    inputRefs: Array.isArray(a2aTask.inputRefs) ? a2aTask.inputRefs : [],
    metadata: {
      ...(a2aTask.metadata && typeof a2aTask.metadata === 'object' ? a2aTask.metadata : {}),
      a2aState: typeof statusObj === 'string' ? statusObj : statusObj?.state,
      ...(sessionId !== undefined && sessionId !== null ? { contextId: sessionId } : {}),
    },
  };
  if (sessionId !== undefined && sessionId !== null) out.sessionId = String(sessionId);
  if (goal !== undefined) out.goal = goal;
  if (Array.isArray(a2aTask.artifacts)) out.artifacts = a2aTask.artifacts;
  return out;
}
