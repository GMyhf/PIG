import { PigException, TASK_STATES } from '@pig/contract';
import type { TaskStatus } from '@pig/contract';

/** A2A v0.3 task state values (lowercase wire form). */
export const A2A_TASK_STATES = [
  'submitted',
  'working',
  'input-required',
  'auth-required',
  'completed',
  'failed',
  'canceled',
  'rejected',
] as const;

export type A2aTaskState = (typeof A2A_TASK_STATES)[number];

/** Uppercase enum-name constants mapping to lowercase A2A v0.3 wire states. */
export const A2A_TASK_STATE = Object.freeze({
  SUBMITTED: 'submitted',
  WORKING: 'working',
  INPUT_REQUIRED: 'input-required',
  AUTH_REQUIRED: 'auth-required',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELED: 'canceled',
  REJECTED: 'rejected',
} as const);

export interface A2AStatusMapping {
  state: string;
  metadata?: Record<string, unknown>;
  downgradeWarnings?: string[];
}

export const PIG_TO_A2A_STATE: Record<TaskStatus, string> = {
  queued: 'submitted',
  running: 'working',
  paused_input_required: 'input-required',
  paused_auth_required: 'auth-required',
  succeeded: 'completed',
  failed: 'failed',
  cancelled: 'canceled',
  rejected: 'rejected',
  // paused_checkpoint handled specially with lossy metadata + downgradeWarnings
  paused_checkpoint: 'working',
};

const PIG_STATE_SET = new Set<string>(TASK_STATES);

function normalizeKey(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
}

/**
 * Map PIG 9-state TaskStatus -> A2A status mapping object.
 * Always returns `{ state, metadata?, downgradeWarnings? }` for caller uniformity.
 */
export function pigStatusToA2A(status: string | TaskStatus): A2AStatusMapping {
  if (typeof status !== 'string' || !status.trim()) {
    throw new PigException('PIG_INVALID_ARGUMENT', 'pigStatusToA2A requires a non-empty status string', {
      retryable: false,
    });
  }
  const raw = status.trim();
  const key = normalizeKey(raw);

  // Accept exact PIG 9-state names (and uppercase snake_case aliases) too
  const pigAlias: Record<string, TaskStatus> = {
    queued: 'queued',
    running: 'running',
    paused_checkpoint: 'paused_checkpoint',
    paused_input_required: 'paused_input_required',
    paused_auth_required: 'paused_auth_required',
    succeeded: 'succeeded',
    failed: 'failed',
    cancelled: 'cancelled',
    canceled: 'cancelled',
    rejected: 'rejected',
  };
  const pigStatus = pigAlias[key];
  if (!pigStatus) {
    throw new PigException('PIG_INVALID_ARGUMENT', `Unknown PIG task status for A2A mapping: ${raw}`, {
      retryable: false,
      details: { status: raw },
    });
  }

  if (pigStatus === 'paused_checkpoint') {
    return {
      state: 'working',
      metadata: { pigStatus: 'paused_checkpoint', checkpointNotice: true },
      downgradeWarnings: ['paused_checkpoint mapped to working with pigStatus metadata (lossy)'],
    };
  }
  return { state: PIG_TO_A2A_STATE[pigStatus] };
}

/**
 * Map A2A task state -> canonical PIG 9-state string.
 * Compatible with uppercase, lowercase, hyphen and underscore forms.
 */
export function a2aStatusToPig(
  status: string | { state?: string; metadata?: Record<string, unknown> },
): TaskStatus {
  if (status && typeof status === 'object') {
    const metaPig = status.metadata?.pigStatus;
    if (typeof metaPig === 'string' && PIG_STATE_SET.has(metaPig)) {
      return metaPig as TaskStatus;
    }
    if (typeof status.state === 'string') return a2aStatusToPig(status.state);
    throw new PigException('PIG_INVALID_ARGUMENT', 'A2A status object is missing state', { retryable: false });
  }

  if (typeof status !== 'string' || !status.trim()) {
    throw new PigException('PIG_INVALID_ARGUMENT', 'a2aStatusToPig requires a non-empty status', { retryable: false });
  }

  const key = normalizeKey(status);
  const table: Record<string, TaskStatus> = {
    // A2A wire states
    submitted: 'queued',
    working: 'running',
    input_required: 'paused_input_required',
    auth_required: 'paused_auth_required',
    completed: 'succeeded',
    failed: 'failed',
    canceled: 'cancelled',
    cancelled: 'cancelled',
    rejected: 'rejected',
    // Also accept direct PIG snake_case states
    queued: 'queued',
    running: 'running',
    paused_input_required: 'paused_input_required',
    paused_auth_required: 'paused_auth_required',
    paused_checkpoint: 'paused_checkpoint',
    succeeded: 'succeeded',
  };

  const mapped = table[key];
  if (!mapped) {
    throw new PigException('PIG_INVALID_ARGUMENT', `Unknown A2A task status: ${status}`, {
      retryable: false,
      details: { status },
    });
  }
  return mapped;
}
