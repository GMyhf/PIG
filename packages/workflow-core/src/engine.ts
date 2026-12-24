import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PigException, newId, toPigException } from '@pig/contract';
import { SqliteDb } from '@pig/storage';
import { WORKFLOW_MIGRATIONS } from './migrations.js';
import { interpolateInput, interpolateString, interpolateTemplate, topoSortSteps } from './template.js';
import type { InterpolationScope } from './template.js';
import type {
  CancelTaskOptions,
  CanonicalTaskStatus,
  CreateTaskInput,
  ExecuteTaskOptions,
  LeaseInfo,
  ResumeTaskOptions,
  StreamChunkLike,
  WorkflowEngineOptions,
  WorkflowRunResult,
  WorkflowSpec,
  WorkflowStepSpec,
} from './types.js';

const PAUSED_INPUT_STATES = new Set<string>(['paused_input_required', 'paused_auth_required']);

function safeJsonParse<T>(text: unknown, fallback: T): T {
  if (typeof text !== 'string' || !text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

function safeJsonStringify(value: unknown): string {
  try {
    const out = JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
    return out === undefined ? 'null' : out;
  } catch {
    return JSON.stringify(String(value));
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, Math.max(0, ms));
    const onAbort = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function withTimeout<T>(promise: Promise<T>, timeoutMs?: number, signal?: AbortSignal): Promise<T> {
  if (!timeoutMs || timeoutMs <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new PigException('PIG_TIMEOUT', `Step timed out after ${timeoutMs}ms`, { retryable: true }));
    }, timeoutMs);
    const onAbort = () => {
      cleanup();
      reject(new PigException('PIG_CANCELLED', 'Operation aborted', { retryable: false }));
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        cleanup();
        resolve(v);
      },
      (e) => {
        cleanup();
        reject(e);
      },
    );
  });
}

function getRawCode(err: any): string | undefined {
  if (!err) return undefined;
  if (typeof err.code === 'string') return err.code;
  if (typeof err.toPigError === 'function') {
    try {
      return err.toPigError()?.code;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function isPlainObject(v: any): v is Record<string, any> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

export class WorkflowEngine {
  readonly db: SqliteDb;
  readonly nodeId: string;
  readonly gateway: any;
  readonly policy?: any;
  readonly events?: any;
  readonly provider?: any;
  readonly dataCore?: any;
  defaultLeaseTtlMs = 90_000;
  defaultStepTimeoutMs = 0;
  defaultMaxStepAttempts = 2;

  private readonly ownsDb: boolean;
  private readonly maxBufferChunks: number;
  private readonly bufferWindowMs: number;
  private readonly dagCache = new Map<string, WorkflowStepSpec[]>();
  private readonly dagMetaCache = new Map<string, Record<string, any>>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly transforms = new Map<string, (input: any, ctx: any) => any>();
  private readonly streamWindows = new Map<string, Array<{ chunk: StreamChunkLike; ts: number }>>();
  private readonly loadedWindows = new Set<string>();
  private readonly streamListeners = new Map<string, Set<(chunk: StreamChunkLike) => void>>();

  constructor(opts: WorkflowEngineOptions) {
    if (opts?.db) {
      this.db = opts.db;
      this.ownsDb = false;
    } else if (opts?.dbPath) {
      this.db = new SqliteDb(opts.dbPath);
      this.ownsDb = true;
    } else {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-workflow-'));
      this.db = new SqliteDb(path.join(dir, 'workflow.db'));
      this.ownsDb = true;
    }
    this.db.migrate(WORKFLOW_MIGRATIONS);
    this.nodeId = opts?.nodeId ?? 'node_local';
    this.gateway = opts?.gateway ?? {
      invoke: async (capabilityId: string) => {
        throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `No gateway configured for ${capabilityId}`);
      },
    };
    this.policy = opts?.policy;
    this.events = opts?.events;
    this.provider = opts?.provider;
    this.dataCore = opts?.dataCore;
    this.maxBufferChunks = Math.max(1, opts?.maxBufferChunks ?? 200);
    this.bufferWindowMs = Math.max(1, opts?.bufferWindowMs ?? 60_000);
    if (opts?.transforms) {
      for (const [k, fn] of Object.entries(opts.transforms)) this.transforms.set(k, fn);
    }
  }

  registerTransform(name: string, fn: (input: any, ctx: any) => any): void {
    this.transforms.set(name, fn);
  }

  /** Incremental runtime defaults; default values preserve historical behavior. */
  configure(opts: {
    defaultLeaseTtlMs?: number;
    defaultStepTimeoutMs?: number;
    maxStepAttempts?: number;
  } = {}): void {
    if (typeof opts.defaultLeaseTtlMs === 'number' && Number.isFinite(opts.defaultLeaseTtlMs) && opts.defaultLeaseTtlMs > 0) {
      this.defaultLeaseTtlMs = opts.defaultLeaseTtlMs;
    }
    if (typeof opts.defaultStepTimeoutMs === 'number' && Number.isFinite(opts.defaultStepTimeoutMs) && opts.defaultStepTimeoutMs >= 0) {
      this.defaultStepTimeoutMs = opts.defaultStepTimeoutMs;
    }
    if (typeof opts.maxStepAttempts === 'number' && Number.isFinite(opts.maxStepAttempts) && opts.maxStepAttempts >= 1) {
      this.defaultMaxStepAttempts = Math.floor(opts.maxStepAttempts);
    }
  }

  close(): void {
    if (this.ownsDb) {
      this.db.close();
    }
  }

  // ---------------------------------------------------------------------------
  // Persistence helpers (all synchronous; never call external async code inside tx)
  // ---------------------------------------------------------------------------

  private rawTaskRow(taskId: string): any | undefined {
    return this.db.raw.prepare('SELECT * FROM wf_tasks WHERE task_id = ?').get(taskId) as any;
  }

  private mustTaskRow(taskId: string): any {
    const row = this.rawTaskRow(taskId);
    if (!row) throw new PigException('PIG_NOT_FOUND', `Task not found: ${taskId}`);
    return row;
  }

  private insertOp(taskId: string, kind: string, payload: Record<string, unknown>): void {
    const now = new Date().toISOString();
    this.db.raw
      .prepare(
        'INSERT INTO wf_ops (op_id, task_id, kind, payload_json, hlc, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(newId('op'), taskId, kind, safeJsonStringify(payload), now, now);
  }

  private emitEvent(type: string, taskId: string, data: Record<string, unknown>): void {
    if (!this.events || typeof this.events.publish !== 'function') return;
    try {
      const res = this.events.publish(
        { type, source: `node:${this.nodeId}`, subject: taskId, data: { taskId, ...data } },
        { topic: type },
      );
      if (res && typeof res.then === 'function') {
        Promise.resolve(res).catch(() => {});
      }
    } catch {
      // Event publication is best-effort relative to persisted state.
    }
  }

  private notifyStatusChange(taskId: string, fromStatus: string | null, toStatus: string, extra?: Record<string, unknown>): void {
    this.emitEvent('ai.pig.task.state.changed', taskId, {
      previousStatus: fromStatus,
      status: toStatus,
      ...extra,
    });
  }

  // ---------------------------------------------------------------------------
  // Stream chunks & in-memory bounded window
  // ---------------------------------------------------------------------------

  private pruneWindow(streamId: string, now = Date.now()): Array<{ chunk: StreamChunkLike; ts: number }> {
    const arr = this.streamWindows.get(streamId) ?? [];
    const filtered = arr.filter((e) => now - e.ts <= this.bufferWindowMs);
    const trimmed = filtered.length > this.maxBufferChunks ? filtered.slice(filtered.length - this.maxBufferChunks) : filtered;
    this.streamWindows.set(streamId, trimmed);
    return trimmed;
  }

  private getWindow(streamId: string): Array<{ chunk: StreamChunkLike; ts: number }> {
    if (!this.loadedWindows.has(streamId)) {
      const cutoff = Date.now() - this.bufferWindowMs;
      const rows = this.db.raw
        .prepare(
          'SELECT chunk_json, created_at FROM wf_stream_chunks WHERE stream_id = ? AND created_at >= ? ORDER BY chunk_seq DESC LIMIT ?',
        )
        .all(streamId, cutoff, this.maxBufferChunks) as Array<{ chunk_json: string; created_at: number }>;
      const seen = new Set<number>();
      const entries = rows
        .map((r) => ({ chunk: safeJsonParse<StreamChunkLike | null>(r.chunk_json, null), ts: Number(r.created_at) }))
        .filter((e): e is { chunk: StreamChunkLike; ts: number } => {
          if (!e.chunk) return false;
          if (seen.has(e.chunk.chunkSeq)) return false;
          seen.add(e.chunk.chunkSeq);
          return true;
        })
        .reverse();
      this.streamWindows.set(streamId, entries);
      this.loadedWindows.add(streamId);
    }
    return this.pruneWindow(streamId);
  }

  pushChunk(
    taskId: string,
    type: string,
    payload: unknown,
    extra?: Record<string, unknown>,
  ): StreamChunkLike {
    const row = this.mustTaskRow(taskId);
    const streamId = `${row.task_id}:${row.attempt_id}`;
    const now = Date.now();
    const chunk = this.db.tx(() => {
      const maxRow = this.db.raw
        .prepare('SELECT COALESCE(MAX(chunk_seq), 0) AS m FROM wf_stream_chunks WHERE stream_id = ?')
        .get(streamId) as { m: number };
      const chunkSeq = Number(maxRow.m) + 1;
      const ch: StreamChunkLike = {
        streamId,
        chunkSeq,
        type,
        payload,
        taskId,
        ...(extra ?? {}),
      };
      this.db.raw
        .prepare(
          'INSERT INTO wf_stream_chunks (stream_id, chunk_seq, chunk_json, created_at) VALUES (?, ?, ?, ?)',
        )
        .run(streamId, chunkSeq, safeJsonStringify(ch), now);
      return ch;
    });

    const win = this.getWindow(streamId);
    if (!win.some((e) => e.chunk.chunkSeq === chunk.chunkSeq)) {
      win.push({ chunk, ts: now });
    }
    this.pruneWindow(streamId, now);

    const listeners = this.streamListeners.get(streamId);
    if (listeners && listeners.size > 0) {
      for (const fn of [...listeners]) {
        try {
          fn(chunk);
        } catch {
          // Ignore faulty subscribers; they can resync from chunkSeq later.
        }
      }
    }
    return chunk;
  }

  private checkResyncWindow(streamId: string, lastSeq: number): StreamChunkLike[] {
    const safeLastSeq = Number.isFinite(lastSeq) ? lastSeq : 0;
    const window = this.getWindow(streamId);
    const maxDbRow = this.db.raw
      .prepare('SELECT COALESCE(MAX(chunk_seq), 0) AS m FROM wf_stream_chunks WHERE stream_id = ?')
      .get(streamId) as { m: number };
    const maxDbSeq = Number(maxDbRow.m);

    if (window.length > 0) {
      const minSeq = window[0].chunk.chunkSeq;
      if (safeLastSeq < minSeq - 1) {
        throw new PigException(
          'PIG_RESYNC_REQUIRED',
          `lastReceivedChunkSeq=${safeLastSeq} is outside buffer window [${minSeq}, ${window[window.length - 1].chunk.chunkSeq}] for stream ${streamId}`,
          { retryable: true, details: { earliestChunkSeq: minSeq, streamId } },
        );
      }
    } else if (maxDbSeq > safeLastSeq) {
      throw new PigException('PIG_RESYNC_REQUIRED', `Stream ${streamId} buffer window expired; resync required`, {
        retryable: true,
      });
    }
    return window.map((e) => e.chunk).filter((c) => c.chunkSeq > safeLastSeq);
  }

  subscribeStream(
    taskId: string,
    lastReceivedChunkSeq: number,
    emit: (chunk: StreamChunkLike) => void,
  ): (() => void) & { unsubscribe: () => void; streamId: string; status: string } {
    const row = this.mustTaskRow(taskId);
    const streamId = `${row.task_id}:${row.attempt_id}`;
    const replay = this.checkResyncWindow(streamId, lastReceivedChunkSeq ?? 0);
    for (const chunk of replay) {
      emit(chunk);
    }

    let set = this.streamListeners.get(streamId);
    if (!set) {
      set = new Set();
      this.streamListeners.set(streamId, set);
    }
    const listener = (chunk: StreamChunkLike) => emit(chunk);
    set.add(listener);

    let active = true;
    const unsubscribe = () => {
      if (!active) return;
      active = false;
      set!.delete(listener);
      if (set!.size === 0) this.streamListeners.delete(streamId);
    };
    const handle = unsubscribe as (() => void) & { unsubscribe: () => void; streamId: string; status: string };
    handle.unsubscribe = unsubscribe;
    handle.streamId = streamId;
    handle.status = String(row.status);
    return handle;
  }

  resumeStream(
    input: { taskId: string; streamId?: string; lastReceivedChunkSeq?: number; emit?: (chunk: StreamChunkLike) => void },
    emitArg?: (chunk: StreamChunkLike) => void,
  ): {
    streamId: string;
    taskId: string;
    status: string;
    chunks: StreamChunkLike[];
    unsubscribe: () => void;
  } {
    const row = this.mustTaskRow(input.taskId);
    const streamId = `${row.task_id}:${row.attempt_id}`;
    const lastSeq = input.lastReceivedChunkSeq ?? 0;
    const emitFn = emitArg ?? input.emit;

    if (emitFn) {
      const sub = this.subscribeStream(input.taskId, lastSeq, emitFn);
      const all = this.checkResyncWindow(streamId, lastSeq);
      return {
        streamId: sub.streamId,
        taskId: input.taskId,
        status: String(row.status),
        chunks: all,
        unsubscribe: sub,
      };
    }

    // No live emitter requested: return persisted/buffered backlog for RPC callers.
    const backlog = this.checkResyncWindow(streamId, lastSeq);
    const outChunks = [...backlog];
    if (row.status === 'succeeded' && !outChunks.some((c) => c.type === 'end')) {
      outChunks.push({
        streamId,
        chunkSeq: outChunks.length > 0 ? outChunks[outChunks.length - 1].chunkSeq : Number(lastSeq) + 1,
        type: 'end',
        taskId: input.taskId,
        status: 'succeeded',
        payload: { taskId: input.taskId, status: 'succeeded' },
      });
    }
    return {
      streamId,
      taskId: input.taskId,
      status: String(row.status),
      chunks: outChunks,
      unsubscribe: () => {},
    };
  }

  // ---------------------------------------------------------------------------
  // Task CRUD & status projection
  // ---------------------------------------------------------------------------

  private normalizeDag(dag: WorkflowSpec | WorkflowStepSpec[]): {
    steps: WorkflowStepSpec[];
    meta: Record<string, any>;
  } {
    const isArr = Array.isArray(dag);
    const rawSteps: WorkflowStepSpec[] = isArr ? dag : (dag?.steps ?? []);
    const meta: Record<string, any> = isArr
      ? {}
      : {
          workflowId: dag?.workflowId,
          name: dag?.name,
          version: dag?.version,
          description: dag?.description,
          requiresLease: Boolean(dag?.requiresLease || (dag as any)?.lease),
        };

    const idToIdx = new Map<string, number>();
    rawSteps.forEach((s, i) => {
      if (s?.stepId) idToIdx.set(String(s.stepId), i);
    });
    const toIdx = (v: number | string): number => {
      if (typeof v === 'number') return v;
      if (idToIdx.has(String(v))) return idToIdx.get(String(v))!;
      return Number(v);
    };

    const steps: WorkflowStepSpec[] = rawSteps.map((s, i) => {
      const copy: WorkflowStepSpec = { ...s };
      if (!copy.stepId) copy.stepId = `step_${i}`;
      copy.kind = copy.kind ?? (copy.requiresModel ? 'llm' : 'capability');
      copy.sideEffectClass = copy.sideEffectClass ?? 'readonly';
      copy.dependsOn = Array.isArray(copy.dependsOn)
        ? copy.dependsOn.map(toIdx)
        : i > 0
          ? [i - 1]
          : [];
      return copy;
    });

    if (!isArr && Array.isArray(dag.edges)) {
      for (const edge of dag.edges) {
        const from = toIdx(edge.from);
        const to = toIdx(edge.to);
        if (Number.isInteger(from) && Number.isInteger(to) && steps[to] && from >= 0 && from < steps.length) {
          if (!steps[to].dependsOn!.includes(from)) steps[to].dependsOn!.push(from);
        }
      }
    }
    return { steps, meta };
  }

  createTask(input: CreateTaskInput): string {
    if (!input || typeof input.goal !== 'string') {
      throw new PigException('PIG_INVALID_ARGUMENT', 'createTask requires goal string');
    }
    const dagInput: WorkflowSpec | WorkflowStepSpec[] =
      input.dag ?? ((input as unknown as { steps?: WorkflowStepSpec[] }).steps || []);
    const { steps, meta } = this.normalizeDag(dagInput);
    topoSortSteps(steps); // validate acyclic before persisting

    const taskId = input.taskId ?? newId('task');
    const attemptId = 'attempt_1';
    const now = new Date().toISOString();
    const context: Record<string, any> = {
      input: input.input ?? null,
      lastCompletedStepIndex: -1,
      completedStepIndices: [],
      approvedInterrupts: {},
      divergentBranches: [],
      dagMeta: meta,
    };
    const originPrincipal =
      input.originPrincipal === undefined
        ? null
        : typeof input.originPrincipal === 'string'
          ? input.originPrincipal
          : safeJsonStringify(input.originPrincipal);

    this.db.tx(() => {
      this.db.raw
        .prepare(
          `INSERT INTO wf_tasks (
            task_id, attempt_id, fencing_token, goal, status, phase, origin_principal,
            priority, deadline, offline_requirement, checkpoint_support, input_refs_json,
            budgets_json, lease_epoch, cancel_requested, dag_json, context_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          taskId,
          attemptId,
          1,
          input.goal,
          'queued',
          'created',
          originPrincipal,
          input.priority ?? 50,
          input.deadline ?? null,
          input.offlineRequirement ?? 'online_required',
          input.checkpointSupport ?? 'step',
          safeJsonStringify(input.inputRefs ?? []),
          safeJsonStringify(input.budgets ?? {}),
          1,
          0,
          safeJsonStringify(steps),
          safeJsonStringify(context),
          now,
          now,
        );

      const insertStep = this.db.raw.prepare(
        `INSERT INTO wf_steps (
          task_id, step_index, step_id, title, kind, capability_id, status,
          side_effect_class, idempotency_key, attempt_count
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      );
      steps.forEach((s, idx) => {
        insertStep.run(
          taskId,
          idx,
          s.stepId,
          s.title ?? s.stepId,
          s.kind ?? 'capability',
          s.capabilityId ?? null,
          'queued',
          s.sideEffectClass ?? 'readonly',
          `${taskId}:${idx}:${s.stepId}`,
        );
      });
      this.insertOp(taskId, 'task.created', {
        taskId,
        goal: input.goal,
        fencingToken: 1,
        stepCount: steps.length,
      });
    });

    this.dagCache.set(taskId, steps);
    this.dagMetaCache.set(taskId, meta);
    this.notifyStatusChange(taskId, null, 'queued', { goal: input.goal });
    this.pushChunk(taskId, 'progress', { status: 'queued', phase: 'created', goal: input.goal }, { status: 'queued' });
    return taskId;
  }

  private specForTask(taskId: string, dagJson: string): { steps: WorkflowStepSpec[]; meta: Record<string, any> } {
    const cached = this.dagCache.get(taskId);
    if (cached) {
      return { steps: cached, meta: this.dagMetaCache.get(taskId) ?? {} };
    }
    const parsed = safeJsonParse<WorkflowStepSpec[]>(dagJson, []);
    const meta = this.dagMetaCache.get(taskId) ?? {};
    this.dagCache.set(taskId, parsed);
    return { steps: parsed, meta };
  }

  private rowToStep(row: any): Record<string, any> {
    return {
      stepIndex: Number(row.step_index),
      stepId: row.step_id,
      title: row.title ?? undefined,
      kind: row.kind ?? undefined,
      capabilityId: row.capability_id ?? undefined,
      status: row.status,
      input: row.input_json !== null && row.input_json !== undefined ? safeJsonParse(row.input_json, undefined) : undefined,
      output: row.output_json !== null && row.output_json !== undefined ? safeJsonParse(row.output_json, undefined) : undefined,
      outputRef: row.output_ref ?? undefined,
      error: row.error_json ? safeJsonParse(row.error_json, undefined) : undefined,
      attemptCount: Number(row.attempt_count ?? 0),
      sideEffectClass: row.side_effect_class ?? 'readonly',
      idempotencyKey: row.idempotency_key ?? undefined,
      fencingToken: row.fencing_token === null || row.fencing_token === undefined ? undefined : Number(row.fencing_token),
      startedAt: row.started_at ?? undefined,
      finishedAt: row.finished_at ?? undefined,
    };
  }

  getTask(taskId: string): Record<string, any> {
    const row = this.mustTaskRow(taskId);
    const steps = (this.db.raw.prepare('SELECT * FROM wf_steps WHERE task_id = ? ORDER BY step_index ASC').all(taskId) as any[]).map(
      (r) => this.rowToStep(r),
    );
    const leaseRow = this.db.raw.prepare('SELECT * FROM wf_leases WHERE task_id = ?').get(taskId) as any;
    const context = safeJsonParse<Record<string, any>>(row.context_json, {});
    const result = row.result_json !== null && row.result_json !== undefined ? safeJsonParse(row.result_json, undefined) : undefined;
    const error = row.error_json ? safeJsonParse(row.error_json, undefined) : undefined;
    let originPrincipal: any = row.origin_principal ?? undefined;
    if (typeof originPrincipal === 'string' && originPrincipal.startsWith('{')) {
      originPrincipal = safeJsonParse(originPrincipal, originPrincipal);
    }
    const leaseEpoch = leaseRow ? Number(leaseRow.lease_epoch) : Number(row.lease_epoch ?? 1);

    return {
      taskId: row.task_id,
      attemptId: row.attempt_id,
      fencingToken: Number(row.fencing_token),
      goal: row.goal,
      status: row.status as CanonicalTaskStatus,
      phase: row.phase ?? undefined,
      originPrincipal,
      assignedAgentId: row.assigned_agent_id ?? undefined,
      assignedNodeId: row.assigned_node_id ?? undefined,
      priority: row.priority === null ? undefined : Number(row.priority),
      deadline: row.deadline ?? undefined,
      latestStartTime: row.latest_start_time ?? undefined,
      offlineRequirement: row.offline_requirement ?? undefined,
      networkDependency: row.network_dependency ?? undefined,
      permitTicketRef: row.permit_ticket_ref ?? undefined,
      checkpointSupport: row.checkpoint_support ?? undefined,
      checkpointRef: row.checkpoint_ref ?? undefined,
      inputRefs: safeJsonParse<string[]>(row.input_refs_json, []),
      budgets: safeJsonParse<Record<string, any>>(row.budgets_json, {}),
      resultRef: row.result_ref ?? undefined,
      result,
      error,
      leaseHolder: row.lease_holder ?? (leaseRow ? leaseRow.holder_node_id : undefined),
      leaseEpoch,
      leaseExpiresAt: row.lease_expires_at === null || row.lease_expires_at === undefined ? undefined : Number(row.lease_expires_at),
      cancelRequested: Number(row.cancel_requested) === 1,
      deferredReason: row.deferred_reason ?? undefined,
      dag: safeJsonParse(row.dag_json, []),
      context,
      input: context.input,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      steps,
    };
  }

  listTasks(filter?: { status?: string }): Array<Record<string, any>> {
    const rows = filter?.status
      ? (this.db.raw.prepare('SELECT task_id FROM wf_tasks WHERE status = ? ORDER BY created_at ASC, rowid ASC').all(filter.status) as any[])
      : (this.db.raw.prepare('SELECT task_id FROM wf_tasks ORDER BY created_at ASC, rowid ASC').all() as any[]);
    return rows.map((r) => this.getTask(String(r.task_id)));
  }

  // ---------------------------------------------------------------------------
  // Leases & fencing
  // ---------------------------------------------------------------------------

  claimLease(taskId: string, holderNodeId: string, ttlMs?: number): LeaseInfo {
    const result = this.db.tx(() => {
      const task = this.mustTaskRow(taskId);
      const lease = this.db.raw.prepare('SELECT * FROM wf_leases WHERE task_id = ?').get(taskId) as any;
      const now = Date.now();
      if (lease && Number(lease.expires_at) > now && String(lease.holder_node_id) !== String(holderNodeId)) {
        throw new PigException(
          'PIG_LEASE_LOST',
          `Lease for ${taskId} is held by ${lease.holder_node_id} until ${lease.expires_at}`,
          { details: { holderNodeId: lease.holder_node_id, expiresAt: Number(lease.expires_at) } },
        );
      }
      const leaseEpoch = lease ? Number(lease.lease_epoch) + 1 : Math.max(1, Number(task.lease_epoch ?? 1));
      const baseToken = Math.max(Number(task.fencing_token), lease ? Number(lease.fencing_token) : 0);
      const fencingToken = baseToken + 1;
      const expiresAt = now + (ttlMs ?? this.defaultLeaseTtlMs);

      if (lease) {
        this.db.raw
          .prepare(
            'UPDATE wf_leases SET holder_node_id = ?, lease_epoch = ?, fencing_token = ?, expires_at = ?, updated_at = ? WHERE task_id = ?',
          )
          .run(holderNodeId, leaseEpoch, fencingToken, expiresAt, now, taskId);
      } else {
        this.db.raw
          .prepare(
            'INSERT INTO wf_leases (task_id, holder_node_id, lease_epoch, fencing_token, expires_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .run(taskId, holderNodeId, leaseEpoch, fencingToken, expiresAt, now);
      }

      this.db.raw
        .prepare(
          'UPDATE wf_tasks SET fencing_token = ?, lease_holder = ?, lease_expires_at = ?, lease_epoch = ?, updated_at = ? WHERE task_id = ?',
        )
        .run(fencingToken, holderNodeId, expiresAt, leaseEpoch, new Date().toISOString(), taskId);

      this.insertOp(taskId, 'lease.claimed', { holderNodeId, leaseEpoch, fencingToken, expiresAt });
      return { fencingToken, leaseEpoch, expiresAt };
    });
    return result;
  }

  renewLease(taskId: string, holderNodeId: string, fencingToken: number, ttlMs?: number): boolean {
    return this.db.tx(() => {
      const task = this.mustTaskRow(taskId);
      const lease = this.db.raw.prepare('SELECT * FROM wf_leases WHERE task_id = ?').get(taskId) as any;
      const now = Date.now();
      if (Number(task.fencing_token) !== Number(fencingToken)) {
        throw new PigException('PIG_LEASE_LOST', `Stale fencingToken ${fencingToken} (current ${task.fencing_token})`);
      }
      if (!lease) return false;
      if (Number(lease.fencing_token) !== Number(fencingToken) || String(lease.holder_node_id) !== String(holderNodeId)) {
        throw new PigException('PIG_LEASE_LOST', `Lease fencing mismatch for ${taskId}`);
      }
      if (Number(lease.expires_at) <= now) return false;

      const expiresAt = now + (ttlMs ?? this.defaultLeaseTtlMs);
      this.db.raw
        .prepare('UPDATE wf_leases SET expires_at = ?, updated_at = ? WHERE task_id = ?')
        .run(expiresAt, now, taskId);
      this.db.raw
        .prepare('UPDATE wf_tasks SET lease_expires_at = ?, updated_at = ? WHERE task_id = ?')
        .run(expiresAt, new Date().toISOString(), taskId);
      return true;
    });
  }

  assertFencing(taskId: string, fencingToken: number): void {
    const task = this.mustTaskRow(taskId);
    if (Number(task.fencing_token) !== Number(fencingToken)) {
      throw new PigException(
        'PIG_LEASE_LOST',
        `Fencing token mismatch for task ${taskId}: got ${fencingToken}, current ${task.fencing_token}`,
      );
    }
  }

  // ---------------------------------------------------------------------------
  // Cancellation
  // ---------------------------------------------------------------------------

  cancel(
    taskIdOrOpts: string | ({ taskId: string } & CancelTaskOptions),
    opts?: CancelTaskOptions,
  ): Record<string, any> {
    const taskId = typeof taskIdOrOpts === 'string' ? taskIdOrOpts : taskIdOrOpts.taskId;
    const options: CancelTaskOptions =
      typeof taskIdOrOpts === 'string' ? (opts ?? {}) : { ...taskIdOrOpts, ...opts };
    const prevStatus = String(this.mustTaskRow(taskId).status);

    const outcome = this.db.tx(() => {
      const row = this.mustTaskRow(taskId);
      if (options.fencingToken !== undefined && Number(options.fencingToken) !== Number(row.fencing_token)) {
        throw new PigException('PIG_LEASE_LOST', `Cancel rejected: stale fencingToken for ${taskId}`);
      }
      if (options.attemptId !== undefined && options.attemptId !== String(row.attempt_id)) {
        throw new PigException('PIG_PRECONDITION_FAILED', `Cancel attemptId mismatch for ${taskId}`);
      }
      const now = new Date().toISOString();
      const currentStatus = String(row.status);
      if (currentStatus === 'succeeded' || currentStatus === 'failed' || currentStatus === 'cancelled' || currentStatus === 'rejected') {
        return { transitioned: false, status: currentStatus };
      }

      const directCancel = currentStatus === 'queued' || currentStatus.startsWith('paused');
      if (directCancel) {
        this.db.raw
          .prepare(
            "UPDATE wf_tasks SET cancel_requested = 1, status = 'cancelled', phase = 'cancelled', updated_at = ? WHERE task_id = ?",
          )
          .run(now, taskId);
        this.db.raw
          .prepare("UPDATE wf_steps SET status = 'cancelled', finished_at = ? WHERE task_id = ? AND status NOT IN ('succeeded', 'skipped', 'failed')")
          .run(now, taskId);
        this.insertOp(taskId, 'task.cancelled', { taskId, from: currentStatus, to: 'cancelled' });
        return { transitioned: true, status: 'cancelled' };
      }

      this.db.raw
        .prepare('UPDATE wf_tasks SET cancel_requested = 1, updated_at = ? WHERE task_id = ?')
        .run(now, taskId);
      this.insertOp(taskId, 'task.cancel.requested', { taskId, from: currentStatus });
      return { transitioned: false, status: currentStatus };
    });

    if (outcome.status === 'cancelled') {
      this.controllers.get(taskId)?.abort();
    } else {
      this.controllers.get(taskId)?.abort();
    }

    if (outcome.transitioned) {
      this.notifyStatusChange(taskId, prevStatus, 'cancelled', { reason: 'cancelled' });
      this.pushChunk(taskId, 'end', { taskId, status: 'cancelled', reason: 'cancelled' }, { status: 'cancelled' });
    }
    return this.getTask(taskId);
  }

  // ---------------------------------------------------------------------------
  // Execution & resume
  // ---------------------------------------------------------------------------

  private updateContextAndStatus(
    taskId: string,
    patch: {
      status?: CanonicalTaskStatus;
      phase?: string;
      deferredReason?: string | null;
      result?: any;
      resultRef?: string | null;
      error?: any;
      checkpointRef?: string;
      cancelRequested?: boolean;
      permitTicketRef?: string | null;
      contextMerge?: Record<string, any>;
      contextDeleteKeys?: string[];
      expectedFencingToken?: number;
      opKind?: string;
      opPayload?: Record<string, any>;
    },
  ): { previousStatus: string; status: string; context: Record<string, any> } {
    const out = this.db.tx(() => {
      const row = this.mustTaskRow(taskId);
      if (patch.expectedFencingToken !== undefined && Number(row.fencing_token) !== patch.expectedFencingToken) {
        throw new PigException('PIG_LEASE_LOST', `Fencing token lost during update on task ${taskId}`);
      }
      const previousStatus = String(row.status);
      const nextStatus = patch.status ?? previousStatus;
      const context = safeJsonParse<Record<string, any>>(row.context_json, {});
      if (patch.contextMerge) Object.assign(context, patch.contextMerge);
      for (const k of patch.contextDeleteKeys ?? []) delete context[k];

      const now = new Date().toISOString();
      const deferred =
        patch.deferredReason !== undefined ? patch.deferredReason : row.deferred_reason;
      const resultJson = patch.result !== undefined ? safeJsonStringify(patch.result) : row.result_json;
      const resultRef = patch.resultRef !== undefined ? patch.resultRef : row.result_ref;
      const errorJson = patch.error !== undefined ? (patch.error === null ? null : safeJsonStringify(patch.error)) : row.error_json;
      const checkpointRef = patch.checkpointRef !== undefined ? patch.checkpointRef : row.checkpoint_ref;
      const permitRef = patch.permitTicketRef !== undefined ? patch.permitTicketRef : row.permit_ticket_ref;

      this.db.raw
        .prepare(
          `UPDATE wf_tasks SET status = ?, phase = ?, deferred_reason = ?, result_json = ?, result_ref = ?,
            error_json = ?, checkpoint_ref = ?, permit_ticket_ref = ?, context_json = ?, updated_at = ?,
            cancel_requested = COALESCE(?, cancel_requested) WHERE task_id = ?`,
        )
        .run(
          nextStatus,
          patch.phase !== undefined ? patch.phase : row.phase,
          deferred,
          resultJson,
          resultRef,
          errorJson,
          checkpointRef,
          permitRef,
          safeJsonStringify(context),
          now,
          patch.cancelRequested === undefined ? null : patch.cancelRequested ? 1 : 0,
          taskId,
        );
      this.insertOp(taskId, patch.opKind ?? 'task.state.changed', {
        taskId,
        from: previousStatus,
        to: nextStatus,
        phase: patch.phase,
        fencingToken: Number(row.fencing_token),
        ...(patch.opPayload ?? {}),
      });
      return { previousStatus, status: nextStatus, context };
    });
    if (patch.status && patch.status !== out.previousStatus) {
      this.notifyStatusChange(taskId, out.previousStatus, patch.status, { deferredReason: patch.deferredReason ?? undefined });
    }
    return out;
  }

  private computePersistedState(taskId: string): {
    outputs: Record<string, any>;
    stepResults: Record<number, any>;
    completedStepIndices: number[];
    lastCompletedStepIndex: number;
    lastOutput: any;
  } {
    const { steps } = this.specForTask(taskId, String(this.mustTaskRow(taskId).dag_json));
    const rows = this.db.raw.prepare('SELECT * FROM wf_steps WHERE task_id = ?').all(taskId) as any[];
    const byIndex = new Map<number, any>();
    for (const r of rows) byIndex.set(Number(r.step_index), r);

    const outputs: Record<string, any> = {};
    const stepResults: Record<number, any> = {};
    const completed: number[] = [];
    let lastCompletedStepIndex = -1;
    for (let i = 0; i < steps.length; i++) {
      const r = byIndex.get(i);
      if (r && r.status === 'succeeded') {
        const out = r.output_json !== null && r.output_json !== undefined ? safeJsonParse(r.output_json, undefined) : undefined;
        stepResults[i] = out;
        outputs[steps[i].stepId] = out;
        outputs[String(i)] = out;
        completed.push(i);
        if (i > lastCompletedStepIndex) lastCompletedStepIndex = i;
      }
    }
    const lastOutput = lastCompletedStepIndex >= 0 ? stepResults[lastCompletedStepIndex] : undefined;
    return { outputs, stepResults, completedStepIndices: completed, lastCompletedStepIndex, lastOutput };
  }

  private buildResult(
    taskId: string,
    status: string,
    extras: Record<string, any> = {},
  ): WorkflowRunResult {
    const row = this.mustTaskRow(taskId);
    const state = this.computePersistedState(taskId);
    const persistedResult = row.result_json !== null && row.result_json !== undefined ? safeJsonParse(row.result_json, undefined) : undefined;
    const result =
      extras.result !== undefined
        ? extras.result
        : status === 'succeeded' && persistedResult !== undefined
          ? persistedResult
          : { outputs: state.outputs, last: state.lastOutput };
    return {
      taskId,
      attemptId: String(row.attempt_id),
      status,
      result,
      outputs: state.outputs,
      resultRef: row.result_ref ?? undefined,
      deferredReason: row.deferred_reason ?? undefined,
      ...(row.error_json ? { error: safeJsonParse(row.error_json, undefined) } : {}),
      ...extras,
    };
  }

  private getPersistedContext(taskId: string): Record<string, any> {
    const row = this.mustTaskRow(taskId);
    return safeJsonParse<Record<string, any>>(row.context_json, {});
  }

  private readonly inflightExecutions = new Map<string, Promise<WorkflowRunResult>>();

  async executeTask(taskId: string, opts?: ExecuteTaskOptions): Promise<WorkflowRunResult> {
    // Coalesce concurrent executeTask calls for the same task on this engine instance
    const existing = this.inflightExecutions.get(taskId);
    if (existing) return existing;
    const p = this.executeTaskInner(taskId, opts).finally(() => {
      if (this.inflightExecutions.get(taskId) === p) this.inflightExecutions.delete(taskId);
    });
    this.inflightExecutions.set(taskId, p);
    return p;
  }

  private async executeTaskInner(taskId: string, opts?: ExecuteTaskOptions): Promise<WorkflowRunResult> {
    let row = this.mustTaskRow(taskId);
    const attemptId = String(row.attempt_id);

    if (row.status === 'cancelled' || Number(row.cancel_requested) === 1) {
      if (row.status !== 'cancelled') {
        this.updateContextAndStatus(taskId, { status: 'cancelled', phase: 'cancelled' });
        this.pushChunk(taskId, 'end', { taskId, status: 'cancelled' }, { status: 'cancelled' });
      }
      return this.buildResult(taskId, 'cancelled');
    }
    if (row.status === 'succeeded') {
      return this.buildResult(taskId, 'succeeded');
    }
    if (row.status === 'rejected') {
      return this.buildResult(taskId, 'rejected');
    }

    const { steps, meta } = this.specForTask(taskId, String(row.dag_json));
    const topo = topoSortSteps(steps);
    const requiresLease =
      meta?.requiresLease === true ||
      Boolean((this.getPersistedContext(taskId).dagMeta as any)?.requiresLease) ||
      steps.some((s) => s.sideEffectClass === 'side_effect');

    let fencingToken: number;
    if (opts?.fencingToken !== undefined) {
      this.assertFencing(taskId, opts.fencingToken);
      fencingToken = opts.fencingToken;
    } else {
      // ADR-0009: always hold task lease (or explicit fencingToken) so concurrent executors cannot duplicate side effects.
      // If lease is held by another active node, claimLease throws PIG_LEASE_LOST (or bumps fencing token to fence off zombies).
      void requiresLease;
      const now = Date.now();
      const lease = this.db.raw.prepare('SELECT * FROM wf_leases WHERE task_id = ?').get(taskId) as any;
      if (
        lease &&
        String(lease.holder_node_id) === this.nodeId &&
        Number(lease.expires_at) > now &&
        Number(lease.fencing_token) === Number(row.fencing_token) &&
        Number(row.lease_expires_at ?? 0) > now
      ) {
        fencingToken = Number(row.fencing_token);
      } else {
        fencingToken = this.claimLease(taskId, this.nodeId).fencingToken;
      }
    }

    // Per-run cancellation controller; linked to external signal.
    const runAc = new AbortController();
    this.controllers.set(taskId, runAc);
    const externalSignal = opts?.signal;
    const forwardAbort = () => runAc.abort();
    if (externalSignal) {
      if (externalSignal.aborted) runAc.abort();
      else externalSignal.addEventListener('abort', forwardAbort, { once: true });
    }

    try {
      const prevStatus = String(row.status);
      this.db.raw
        .prepare('UPDATE wf_tasks SET assigned_node_id = ?, updated_at = ? WHERE task_id = ?')
        .run(this.nodeId, new Date().toISOString(), taskId);
      this.updateContextAndStatus(taskId, {
        status: 'running',
        phase: 'running',
        deferredReason: null,
        error: null,
        expectedFencingToken: fencingToken,
        opKind: prevStatus === 'queued' ? 'task.started' : 'task.resumed',
      });
      this.pushChunk(taskId, 'progress', { status: 'running', phase: 'running' }, { status: 'running' });

      const persistedInit = this.computePersistedState(taskId);
      const stepResults: Record<number, any> = { ...persistedInit.stepResults };
      const runInput = opts?.inputs !== undefined ? opts.inputs : this.getPersistedContext(taskId).input;
      const goal = String(row.goal ?? '');
      const resumeParams = this.getPersistedContext(taskId).resumeParams ?? {};
      let lastOutput: any = persistedInit.lastOutput;

      for (const stepIndex of topo) {
        const step = steps[stepIndex];
        const freshTask = this.mustTaskRow(taskId);
        if (Number(freshTask.cancel_requested) === 1 || runAc.signal.aborted) {
          return this.finalizeCancelled(taskId, fencingToken, stepResults);
        }

        this.assertFencing(taskId, fencingToken);
        const stepRow = this.db.raw
          .prepare('SELECT * FROM wf_steps WHERE task_id = ? AND step_index = ?')
          .get(taskId, stepIndex) as any;
        if (stepRow.status === 'succeeded') {
          const out = safeJsonParse(stepRow.output_json, undefined);
          stepResults[stepIndex] = out;
          lastOutput = out;
          continue;
        }
        if (stepRow.status === 'skipped') {
          continue;
        }

        // Execute step with retries, pauses, and gateway interactions outside SQLite transactions.
        const outcome = await this.runStepWithRetries(taskId, step, stepIndex, {
          fencingToken,
          signal: runAc.signal,
          caller: opts?.caller,
          runInput,
          goal,
          stepResults,
          resumeParams,
          getLastOutput: () => lastOutput,
          onStepOutput: (out) => {
            lastOutput = out;
          },
        });

        if (outcome.outcome === 'cancelled') {
          return this.finalizeCancelled(taskId, fencingToken, stepResults);
        }
        if (outcome.outcome === 'paused_input_required') {
          return this.persistInputRequiredPause(taskId, step, stepIndex, outcome, fencingToken);
        }
        if (outcome.outcome === 'paused_checkpoint') {
          return this.persistCheckpointPause(taskId, step, stepIndex, outcome.deferredReason, outcome.errorCode, fencingToken);
        }
        if (outcome.outcome === 'failed') {
          return this.persistFailure(taskId, step, stepIndex, outcome.error, fencingToken, stepResults);
        }
        stepResults[stepIndex] = outcome.output;
        lastOutput = outcome.output;
      }

      const finalPersisted = this.computePersistedState(taskId);
      const lastOut = finalPersisted.lastOutput;
      const resultObj = {
        ...(isPlainObject(lastOut) ? lastOut : lastOut !== undefined ? { value: lastOut } : {}),
        outputs: finalPersisted.outputs,
        last: lastOut ?? null,
      };
      this.updateContextAndStatus(taskId, {
        status: 'succeeded',
        phase: 'done',
        result: resultObj,
        deferredReason: null,
        error: null,
        expectedFencingToken: fencingToken,
        contextDeleteKeys: ['interruptId', 'pendingInterrupt'],
        contextMerge: {
          lastCompletedStepIndex: finalPersisted.lastCompletedStepIndex,
          completedStepIndices: finalPersisted.completedStepIndices,
        },
        opKind: 'task.succeeded',
      });
      this.pushChunk(taskId, 'end', { taskId, status: 'succeeded', result: resultObj }, { status: 'succeeded' });
      return this.buildResult(taskId, 'succeeded', { result: resultObj });
    } finally {
      externalSignal?.removeEventListener('abort', forwardAbort);
      if (this.controllers.get(taskId) === runAc) this.controllers.delete(taskId);
    }
  }

  private finalizeCancelled(taskId: string, fencingToken: number, _stepResults: Record<number, any>): WorkflowRunResult {
    this.updateContextAndStatus(taskId, {
      status: 'cancelled',
      phase: 'cancelled',
      expectedFencingToken: fencingToken,
      opKind: 'task.cancelled',
    });
    const now = new Date().toISOString();
    this.db.tx(() => {
      this.db.raw
        .prepare("UPDATE wf_steps SET status = 'cancelled', finished_at = ? WHERE task_id = ? AND status IN ('queued', 'pending', 'running')")
        .run(now, taskId);
    });
    this.pushChunk(taskId, 'end', { taskId, status: 'cancelled' }, { status: 'cancelled' });
    return this.buildResult(taskId, 'cancelled');
  }

  private persistInputRequiredPause(
    taskId: string,
    step: WorkflowStepSpec,
    stepIndex: number,
    outcome: { interruptId: string; permissionRequest: Record<string, any> },
    fencingToken: number,
  ): WorkflowRunResult {
    const state = this.computePersistedState(taskId);
    this.updateContextAndStatus(taskId, {
      status: 'paused_input_required',
      phase: 'awaiting_approval',
      expectedFencingToken: fencingToken,
      contextDeleteKeys: ['resumeParams'],
      contextMerge: {
        interruptId: outcome.interruptId,
        lastCompletedStepIndex: state.lastCompletedStepIndex,
        completedStepIndices: state.completedStepIndices,
        pendingInterrupt: {
          interruptId: outcome.interruptId,
          stepIndex,
          stepId: step.stepId,
          reason: 'need_permission',
          permissionRequest: outcome.permissionRequest,
          createdAt: new Date().toISOString(),
        },
      },
      opPayload: { interruptId: outcome.interruptId, stepIndex },
    });
    this.db.tx(() => {
      this.db.raw
        .prepare("UPDATE wf_steps SET status = 'queued' WHERE task_id = ? AND step_index = ?")
        .run(taskId, stepIndex);
    });
    const payload = {
      interruptId: outcome.interruptId,
      reason: 'need_permission',
      permissionRequest: outcome.permissionRequest,
      stepIndex,
      status: 'paused_input_required',
    };
    this.pushChunk(taskId, 'interrupt', payload, { status: 'paused_input_required' });
    this.emitEvent('ai.pig.task.interrupt', taskId, payload);
    return this.buildResult(taskId, 'paused_input_required', { interruptId: outcome.interruptId });
  }

  private persistCheckpointPause(
    taskId: string,
    step: WorkflowStepSpec,
    stepIndex: number,
    deferredReason: string,
    errorCode: string,
    fencingToken: number,
  ): WorkflowRunResult {
    const state = this.computePersistedState(taskId);
    const checkpointRef = `ckpt:${taskId}:${stepIndex}:${Date.now()}`;
    this.updateContextAndStatus(taskId, {
      status: 'paused_checkpoint',
      phase: deferredReason === 'energy_constraint' ? 'waiting_energy' : 'waiting_model',
      deferredReason,
      checkpointRef,
      expectedFencingToken: fencingToken,
      contextMerge: {
        lastCompletedStepIndex: state.lastCompletedStepIndex,
        completedStepIndices: state.completedStepIndices,
      },
      opKind: 'checkpoint.saved',
      opPayload: { deferredReason, stepIndex, checkpointRef },
    });
    this.db.tx(() => {
      this.db.raw
        .prepare(
          "UPDATE wf_steps SET status = 'queued', error_json = ? WHERE task_id = ? AND step_index = ?",
        )
        .run(safeJsonStringify({ code: errorCode, deferred: true, deferredReason }), taskId, stepIndex);
    });
    this.pushChunk(
      taskId,
      'checkpoint_notice',
      { status: 'paused_checkpoint', deferredReason, checkpointRef, stepIndex },
      { status: 'paused_checkpoint' },
    );
    return this.buildResult(taskId, 'paused_checkpoint', { deferredReason });
  }

  private persistFailure(
    taskId: string,
    step: WorkflowStepSpec,
    stepIndex: number,
    pig: PigException,
    fencingToken: number,
    stepResults: Record<number, any>,
  ): WorkflowRunResult {
    const pigError = { ...pig.toPigError(), ...(pig.details ? { details: pig.details } : {}) };
    const now = new Date().toISOString();
    this.updateContextAndStatus(taskId, {
      status: 'failed',
      phase: 'failed',
      error: pigError,
      expectedFencingToken: fencingToken,
      opKind: 'step.failed',
      opPayload: { stepIndex, stepId: step.stepId, errorCode: pig.code },
    });
    this.db.tx(() => {
      this.db.raw
        .prepare(
          "UPDATE wf_steps SET status = 'failed', error_json = ?, finished_at = ?, fencing_token = ? WHERE task_id = ? AND step_index = ?",
        )
        .run(safeJsonStringify(pigError), now, fencingToken, taskId, stepIndex);
    });
    this.pushChunk(taskId, 'error', { code: pig.code, message: pig.message, stepIndex, stepId: step.stepId }, { status: 'failed' });
    this.pushChunk(taskId, 'end', { taskId, status: 'failed', error: pigError }, { status: 'failed' });
    void stepResults;
    return this.buildResult(taskId, 'failed', { error: pigError });
  }

  private findApprovedInterruptForStep(
    context: Record<string, any>,
    stepIndex: number,
  ): { interruptId: string; record: Record<string, any> } | undefined {
    const approved = context.approvedInterrupts;
    if (!approved || typeof approved !== 'object') return undefined;
    for (const [interruptId, recRaw] of Object.entries(approved)) {
      const rec = recRaw as Record<string, any>;
      if (rec && Number(rec.stepIndex) === stepIndex && typeof rec.decision === 'string' && rec.decision.startsWith('approve')) {
        return { interruptId, record: rec };
      }
    }
    return undefined;
  }

  private computeStepInput(step: WorkflowStepSpec, scope: InterpolationScope, runInput: any): Promise<any> | any {
    if (typeof step.input === 'function') {
      return (step.input as (ctx: any) => any)({
        outputs: scope.outputs,
        input: scope.input,
        stepResults: scope.stepResults,
        params: scope.params ?? {},
      });
    }
    if (step.input !== undefined) {
      return interpolateInput(step.input, scope);
    }
    return runInput;
  }

  private buildLlmRequest(step: WorkflowStepSpec, input: any, runInput: any): Record<string, any> {
    const { transform: _t, ...params } = (step.params ?? {}) as Record<string, unknown>;
    let body: Record<string, any>;
    if (typeof input === 'string') {
      body = { messages: [{ role: 'user', content: input }] };
    } else if (isPlainObject(input) && Array.isArray(input.messages)) {
      body = { ...input };
    } else if (isPlainObject(input) && typeof input.prompt === 'string') {
      body = { ...input, messages: [{ role: 'user', content: input.prompt }] };
    } else if (input !== undefined && input !== null) {
      body = { messages: [{ role: 'user', content: typeof input === 'string' ? input : JSON.stringify(input) }], input };
    } else {
      body = { messages: [{ role: 'user', content: String(runInput ?? '') }] };
    }
    return { ...params, ...body };
  }

  private normalizeLlmOutput(raw: any): { output: any; text?: string } {
    if (typeof raw === 'string') {
      return { output: { content: raw, text: raw }, text: raw };
    }
    if (raw && typeof raw === 'object') {
      const textCandidate =
        (typeof (raw as any).content === 'string' && (raw as any).content) ||
        (typeof (raw as any).text === 'string' && (raw as any).text) ||
        undefined;
      const out = { ...(raw as Record<string, any>) };
      if (textCandidate !== undefined) {
        if (out.content === undefined) out.content = textCandidate;
        if (out.text === undefined) out.text = textCandidate;
      }
      return { output: out, text: textCandidate };
    }
    return { output: raw };
  }

  private async storeOutputBlob(taskId: string, stepIndex: number, output: any): Promise<string | null> {
    if (!this.dataCore || typeof this.dataCore.putBlob !== 'function') return null;
    const json = safeJsonStringify(output);
    if (json.length < 4096) return null;
    try {
      const res = await this.dataCore.putBlob(Buffer.from(json, 'utf8'), {
        contentType: 'application/json',
        namespace: 'workflow',
        taskId,
        stepIndex,
      });
      if (typeof res === 'string') return res;
      if (res && typeof res === 'object') {
        const r = res as Record<string, any>;
        if (typeof r.ref === 'string') return r.ref;
        if (typeof r.objectRef === 'string') return r.objectRef;
        if (typeof r.cid === 'string') return r.cid;
      }
      return null;
    } catch {
      return null;
    }
  }

  private async runStepWithRetries(
    taskId: string,
    step: WorkflowStepSpec,
    stepIndex: number,
    ctx: {
      fencingToken: number;
      signal: AbortSignal;
      caller?: any;
      runInput: any;
      goal: string;
      stepResults: Record<number, any>;
      resumeParams: Record<string, any>;
      getLastOutput: () => any;
      onStepOutput: (out: any) => void;
    },
  ): Promise<
    | { outcome: 'succeeded'; output: any }
    | { outcome: 'paused_input_required'; interruptId: string; permissionRequest: Record<string, any> }
    | { outcome: 'paused_checkpoint'; deferredReason: string; errorCode: string }
    | { outcome: 'failed'; error: PigException }
    | { outcome: 'cancelled' }
  > {
    const maxAttempts = Math.max(1, Number(step.retry?.maxAttempts ?? this.defaultMaxStepAttempts));
    const baseBackoffMs = Math.max(1, Number(step.retry?.backoffMs ?? 50));
    const isLlm = step.kind === 'llm' || Boolean(step.requiresModel);

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (ctx.signal.aborted) return { outcome: 'cancelled' };
      this.assertFencing(taskId, ctx.fencingToken);

      // Record attempt start and resolved input.
      const context = this.getPersistedContext(taskId);
      const approvedEntry = this.findApprovedInterruptForStep(context, stepIndex);
      const baseScope: InterpolationScope = {
        outputs: {
          ...ctx.stepResults,
        },
        input: ctx.runInput,
        stepResults: ctx.stepResults,
        params: { ...(step.params ?? {}), ...(ctx.resumeParams ?? {}) },
        last: ctx.getLastOutput(),
        prev: ctx.getLastOutput(),
        goal: ctx.goal,
        stepOutputsByIndex: ctx.stepResults,
      };
      // Build outputs keyed by stepId and index for ergonomic access.
      const { steps } = this.specForTask(taskId, String(this.mustTaskRow(taskId).dag_json));
      const outByKey: Record<string, any> = {};
      for (let i = 0; i < steps.length; i++) {
        if (ctx.stepResults[i] !== undefined) {
          outByKey[steps[i].stepId] = ctx.stepResults[i];
          outByKey[String(i)] = ctx.stepResults[i];
        }
      }
      baseScope.outputs = outByKey;

      let input: any;
      try {
        input = await this.computeStepInput(step, baseScope, ctx.runInput);
      } catch (err) {
        const pig = toPigException(err);
        if (attempt < maxAttempts && pig.retryable) {
          await sleep(this.backoffDelay(baseBackoffMs, attempt, pig.retryAfterMs), ctx.signal);
          continue;
        }
        return { outcome: 'failed', error: pig };
      }

      const now = new Date().toISOString();
      this.db.tx(() => {
        const taskRow = this.mustTaskRow(taskId);
        if (Number(taskRow.fencing_token) !== ctx.fencingToken) {
          throw new PigException('PIG_LEASE_LOST', `Fencing lost before executing step ${stepIndex}`);
        }
        this.db.raw
          .prepare(
            `UPDATE wf_steps SET status = 'running', input_json = ?, started_at = ?, attempt_count = COALESCE(attempt_count, 0) + 1,
              fencing_token = ?, idempotency_key = COALESCE(idempotency_key, ?) WHERE task_id = ? AND step_index = ?`,
          )
          .run(safeJsonStringify(input), now, ctx.fencingToken, `${taskId}:${stepIndex}:${step.stepId}`, taskId, stepIndex);
        this.db.raw
          .prepare('UPDATE wf_tasks SET phase = ?, updated_at = ? WHERE task_id = ?')
          .run(`step_${stepIndex}`, now, taskId);
      });

      try {
        const stepOut = await this.executeSingleAttempt(
          taskId,
          step,
          stepIndex,
          input,
          { ...ctx, outputsMap: outByKey },
          approvedEntry,
        );
        if (stepOut.kind === 'paused_input_required') {
          return {
            outcome: 'paused_input_required',
            interruptId: stepOut.interruptId,
            permissionRequest: stepOut.permissionRequest,
          };
        }
        if (stepOut.kind === 'paused_checkpoint') {
          return {
            outcome: 'paused_checkpoint',
            deferredReason: stepOut.deferredReason,
            errorCode: stepOut.errorCode,
          };
        }

        const nextStepStatus = stepOut.kind === 'skipped' ? 'skipped' : 'succeeded';
        const output = stepOut.output;
        const outputRef = await this.storeOutputBlob(taskId, stepIndex, output);
        const finished = new Date().toISOString();
        const nextContext = this.getPersistedContext(taskId);
        const nextApproved = { ...(nextContext.approvedInterrupts ?? {}) };
        if (approvedEntry) delete nextApproved[approvedEntry.interruptId];
        const completedSet = new Set<number>(Array.isArray(nextContext.completedStepIndices) ? nextContext.completedStepIndices : []);
        completedSet.add(stepIndex);
        const nextLastCompleted = Math.max(Number(nextContext.lastCompletedStepIndex ?? -1), stepIndex);
        const checkpointRef = `ckpt:${taskId}:${stepIndex}:${Date.now()}`;

        this.db.tx(() => {
          const taskRow = this.mustTaskRow(taskId);
          if (Number(taskRow.fencing_token) !== ctx.fencingToken) {
            throw new PigException('PIG_LEASE_LOST', `Fencing lost while committing step ${stepIndex} success`);
          }
          this.db.raw
            .prepare(
              `UPDATE wf_steps SET status = ?, output_json = ?, output_ref = COALESCE(?, output_ref), error_json = NULL,
                finished_at = ?, fencing_token = ? WHERE task_id = ? AND step_index = ?`,
            )
            .run(nextStepStatus, safeJsonStringify(output), outputRef, finished, ctx.fencingToken, taskId, stepIndex);
          this.insertOp(taskId, 'step.succeeded', {
            stepIndex,
            stepId: step.stepId,
            fencingToken: ctx.fencingToken,
            status: nextStepStatus,
            output,
          });
        });

        this.updateContextAndStatus(taskId, {
          checkpointRef,
          phase: `step_${stepIndex}_done`,
          expectedFencingToken: ctx.fencingToken,
          contextMerge: {
            approvedInterrupts: nextApproved,
            completedStepIndices: [...completedSet].sort((a, b) => a - b),
            lastCompletedStepIndex: nextLastCompleted,
          },
          opKind: 'checkpoint.saved',
          opPayload: { stepIndex, checkpointRef },
        });
        this.pushChunk(
          taskId,
          'progress',
          { stepIndex, stepId: step.stepId, stepStatus: 'succeeded', outputPreview: previewOf(output) },
          { status: 'running' },
        );
        ctx.onStepOutput(output);
        return { outcome: 'succeeded', output };
      } catch (err) {
        if (ctx.signal.aborted) {
          return { outcome: 'cancelled' };
        }
        const rawCode = getRawCode(err);
        if (rawCode === 'PIG_LEASE_LOST') {
          throw toPigException(err);
        }
        const pig = toPigException(err);
        if (pig.code === 'PIG_LEASE_LOST') throw pig;
        if (pig.code === 'PIG_CANCELLED') return { outcome: 'cancelled' };
        if (pig.code === 'PIG_ENERGY_CONSTRAINT') {
          return { outcome: 'paused_checkpoint', deferredReason: 'energy_constraint', errorCode: pig.code };
        }
        if (pig.code === 'PIG_CAPABILITY_UNAVAILABLE' && isLlm) {
          return {
            outcome: 'paused_checkpoint',
            deferredReason: 'no_available_model_provider',
            errorCode: pig.code,
          };
        }

        if (pig.retryable && attempt < maxAttempts) {
          this.db.tx(() => {
            const taskRow = this.mustTaskRow(taskId);
            if (Number(taskRow.fencing_token) !== ctx.fencingToken) {
              throw new PigException('PIG_LEASE_LOST', `Fencing lost during retry scheduling of step ${stepIndex}`);
            }
            this.db.raw
              .prepare("UPDATE wf_steps SET status = 'queued' WHERE task_id = ? AND step_index = ?")
              .run(taskId, stepIndex);
            this.db.raw
              .prepare('UPDATE wf_tasks SET phase = ?, updated_at = ? WHERE task_id = ?')
              .run('retrying', new Date().toISOString(), taskId);
          });
          await sleep(this.backoffDelay(baseBackoffMs, attempt, pig.retryAfterMs), ctx.signal);
          continue;
        }
        return { outcome: 'failed', error: pig };
      }
    }
    return {
      outcome: 'failed',
      error: new PigException('PIG_INTERNAL', `Step ${step.stepId} exhausted attempts`),
    };
  }

  private backoffDelay(baseBackoffMs: number, attempt: number, retryAfterMs?: number): number {
    const exp = baseBackoffMs * Math.pow(2, Math.max(0, attempt - 1));
    const jitter = Math.floor(Math.random() * Math.max(1, baseBackoffMs * 0.25));
    const computed = exp + jitter;
    if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
      return Math.min(Math.max(computed, retryAfterMs), 5_000);
    }
    return Math.min(computed, 10_000);
  }

  private async executeSingleAttempt(
    taskId: string,
    step: WorkflowStepSpec,
    stepIndex: number,
    input: any,
    ctx: {
      fencingToken: number;
      signal: AbortSignal;
      caller?: any;
      runInput: any;
      goal: string;
      stepResults: Record<number, any>;
      resumeParams: Record<string, any>;
      getLastOutput: () => any;
      outputsMap?: Record<string, any>;
    },
    approvedEntry?: { interruptId: string; record: Record<string, any> },
  ): Promise<
    | { kind: 'output'; output: any }
    | { kind: 'skipped'; output: any }
    | { kind: 'paused_input_required'; interruptId: string; permissionRequest: Record<string, any> }
    | { kind: 'paused_checkpoint'; deferredReason: string; errorCode: string }
  > {
    const row = this.mustTaskRow(taskId);
    const kind = step.kind ?? 'capability';
    const stepTimeoutMs = step.timeoutMs ?? (this.defaultStepTimeoutMs > 0 ? this.defaultStepTimeoutMs : undefined);

    if (kind === 'approval') {
      if (approvedEntry) {
        return {
          kind: 'output',
          output: {
            interruptId: approvedEntry.interruptId,
            approved: true,
            decision: approvedEntry.record.decision,
            permitTicket: approvedEntry.record.permitTicket ?? null,
            approvedAt: approvedEntry.record.approvedAt,
          },
        };
      }
      const interruptId = newId('int');
      return {
        kind: 'paused_input_required',
        interruptId,
        permissionRequest: {
          stepIndex,
          stepId: step.stepId,
          title: step.title ?? step.stepId,
          capabilityId: step.capabilityId ?? null,
          target: step.capabilityId ?? step.title ?? step.stepId,
          input,
          reason: 'approval_step',
          riskReason: String(step.params?.reason ?? 'workflow_approval_node'),
          options: ['approve_once', 'deny'],
        },
      };
    }

    if (kind === 'llm' || step.requiresModel) {
      const req = this.buildLlmRequest(step, input, ctx.runInput);
      try {
        let raw: any;
        if (this.provider && typeof this.provider.complete === 'function') {
          raw = await withTimeout(
            this.provider.complete({ ...req, signal: ctx.signal }),
            stepTimeoutMs,
            ctx.signal,
          );
        } else {
          raw = await withTimeout(
            this.gateway.invoke('ai.pig.llm.complete', req, {
              signal: ctx.signal,
              caller: ctx.caller,
              permitTicket: approvedEntry?.record.permitTicket,
            }),
            stepTimeoutMs,
            ctx.signal,
          );
        }
        const { output, text } = this.normalizeLlmOutput(raw);
        if (text) {
          this.pushChunk(taskId, 'text_delta', { text, delta: text, stepIndex, stepId: step.stepId }, { status: 'running' });
        }
        return { kind: 'output', output };
      } catch (err) {
        const code = getRawCode(err) ?? toPigException(err).code;
        if (code === 'PIG_CAPABILITY_UNAVAILABLE') {
          if (step.optionalOfflineSkip) {
            return { kind: 'skipped', output: { skipped: true, warning: 'no_available_model_provider' } };
          }
          return {
            kind: 'paused_checkpoint',
            deferredReason: 'no_available_model_provider',
            errorCode: 'PIG_CAPABILITY_UNAVAILABLE',
          };
        }
        throw err;
      }
    }

    if (kind === 'transform') {
      const params = { ...(step.params ?? {}), ...(ctx.resumeParams ?? {}) };
      const transformName = String(step.transform ?? params.transform ?? (params.template ? 'template' : ''));
      const tScope: InterpolationScope = {
        outputs: ctx.outputsMap ?? ctx.stepResults,
        input,
        inputs: input,
        stepResults: ctx.stepResults,
        params: { ...params, input, runInput: ctx.runInput },
        last: ctx.getLastOutput(),
        prev: ctx.getLastOutput(),
        goal: ctx.goal,
      };
      tScope.extra = { runInput: ctx.runInput };

      if (transformName && this.transforms.has(transformName)) {
        return { kind: 'output', output: await this.transforms.get(transformName)!(input, tScope) };
      }
      switch (transformName) {
        case 'json.stringify':
          return {
            kind: 'output',
            output: params.pretty ? JSON.stringify(input, null, 2) : JSON.stringify(input),
          };
        case 'json.parse':
          return { kind: 'output', output: typeof input === 'string' ? JSON.parse(input) : input };
        case 'template':
          return {
            kind: 'output',
            output: interpolateTemplate(String(params.template ?? ''), tScope),
          };
        case 'merge':
          return {
            kind: 'output',
            output: Object.assign({}, input, ...(Array.isArray(params.sources) ? params.sources : [])),
          };
        case 'pick': {
          const keys: string[] = Array.isArray(params.keys) ? (params.keys as string[]) : [];
          const picked: Record<string, any> = {};
          for (const k of keys) if (input && typeof input === 'object' && k in input) picked[k] = (input as any)[k];
          return { kind: 'output', output: picked };
        }
        case 'identity':
        case '':
          if (typeof step.input === 'string' && (step.input.includes('{{') || step.input.includes('${'))) {
            return { kind: 'output', output: input };
          }
          return { kind: 'output', output: input };
        default:
          if (params.template !== undefined) {
            return { kind: 'output', output: interpolateTemplate(String(params.template), tScope) };
          }
          return { kind: 'output', output: input };
      }
    }

    if (kind === 'condition') {
      const cond = step.condition ?? step.params?.condition;
      const scope: InterpolationScope = {
        outputs: ctx.stepResults,
        input,
        stepResults: ctx.stepResults,
        params: step.params,
      };
      const evaluated = typeof cond === 'string' ? interpolateString(cond, scope) : (cond ?? input);
      const truthy = typeof evaluated === 'string' ? evaluated !== '' && evaluated !== 'false' && evaluated !== '0' : Boolean(evaluated);
      return { kind: 'output', output: { condition: evaluated, truthy, input } };
    }

    // capability / parallel / subgraph / unknown capability-backed steps
    if (!step.capabilityId) {
      return { kind: 'output', output: input };
    }

    const permitTicket = approvedEntry?.record.permitTicket ?? undefined;
    const isApprovedResume = Boolean(approvedEntry);

    if (this.policy && typeof this.policy.authorize === 'function' && !isApprovedResume) {
      const principal =
        ctx.caller ??
        (row.origin_principal && String(row.origin_principal).startsWith('{')
          ? safeJsonParse(row.origin_principal, { type: 'core', id: this.nodeId })
          : { type: 'user', id: row.origin_principal ? String(row.origin_principal) : 'user_local' });
      const auth = await this.policy.authorize({
        principal,
        action: step.capabilityId,
        resource: step.capabilityId,
        params: input,
        riskClass: step.sideEffectClass === 'side_effect' ? 'external_side_effect' : 'read_only',
        permitTicket,
        context: { taskId, stepIndex, workflow: true },
      });
      const decision = auth?.decision;
      if (decision === 'require_approval') {
        return {
          kind: 'paused_input_required',
          interruptId: newId('int'),
          permissionRequest: {
            capabilityId: step.capabilityId,
            stepIndex,
            stepId: step.stepId,
            target: step.capabilityId,
            action: step.capabilityId,
            input,
            riskReason: auth?.reason ?? 'policy_require_approval',
            reason: auth?.reason ?? 'policy_require_approval',
            riskScore: auth?.riskScore,
            riskBand: auth?.riskBand,
            options: ['approve_once', 'deny'],
          },
        };
      }
      if (decision === 'forbid' || (auth && auth.allowed === false && decision !== 'require_approval')) {
        throw new PigException('PIG_FORBIDDEN', auth?.reason ?? 'Policy forbids capability', {
          retryable: false,
          details: { decision: decision ?? 'forbid', reason: auth?.reason },
        });
      }
    }

    try {
      const output = await withTimeout(
        this.gateway.invoke(step.capabilityId, input, {
          signal: ctx.signal,
          caller: ctx.caller,
          permitTicket,
          fencingToken: ctx.fencingToken,
          idempotencyKey: `${taskId}:${stepIndex}:${step.stepId}`,
          timeoutMs: stepTimeoutMs,
          riskClass: step.sideEffectClass,
        }),
        stepTimeoutMs,
        ctx.signal,
      );
      return { kind: 'output', output };
    } catch (err: any) {
      const code = getRawCode(err);
      const details = err?.details as Record<string, any> | undefined;
      if (code === 'PIG_FORBIDDEN' && details?.decision === 'require_approval') {
        return {
          kind: 'paused_input_required',
          interruptId: newId('int'),
          permissionRequest: {
            ...(details.permissionRequest && typeof details.permissionRequest === 'object' ? details.permissionRequest : {}),
            capabilityId: step.capabilityId,
            stepIndex,
            stepId: step.stepId,
            target: step.capabilityId,
            action: step.capabilityId,
            input,
            reason: err?.message ?? 'require_approval',
            riskReason: details.reason ?? details.permissionRequest?.reason ?? 'gateway_require_approval',
            options: ['approve_once', 'deny'],
          },
        };
      }
      throw err;
    }
  }

  async resumeTask(
    taskIdOrOpts: string | ({ taskId: string } & ResumeTaskOptions),
    opts?: ResumeTaskOptions,
  ): Promise<WorkflowRunResult> {
    const taskId = typeof taskIdOrOpts === 'string' ? taskIdOrOpts : taskIdOrOpts.taskId;
    const options: ResumeTaskOptions = typeof taskIdOrOpts === 'string' ? (opts ?? {}) : { ...taskIdOrOpts, ...opts };

    const row = this.mustTaskRow(taskId);
    const status = String(row.status);
    const context = this.getPersistedContext(taskId);

    if (status === 'succeeded' || status === 'cancelled' || status === 'rejected') {
      return this.buildResult(taskId, status);
    }

    if (PAUSED_INPUT_STATES.has(status)) {
      const pending = context.pendingInterrupt as Record<string, any> | undefined;
      const expectedInterruptId: string | undefined = context.interruptId ?? pending?.interruptId;
      if (options.interruptId !== undefined && options.interruptId !== expectedInterruptId) {
        throw new PigException(
          'PIG_PRECONDITION_FAILED',
          `InterruptId mismatch: expected ${expectedInterruptId}, got ${options.interruptId}`,
        );
      }

      const decision = options.userDecision ?? (options.permitTicket !== undefined ? 'approve_once' : undefined);
      if (decision === 'deny') {
        const now = new Date().toISOString();
        this.updateContextAndStatus(taskId, {
          status: 'rejected',
          phase: 'rejected',
          error: { code: 'PIG_FORBIDDEN', message: 'User denied permission request', retryable: false },
          contextDeleteKeys: ['interruptId', 'pendingInterrupt'],
          contextMerge: {
            lastUserDecision: 'deny',
            lastDecisionInterruptId: options.interruptId ?? expectedInterruptId,
          },
          opKind: 'task.rejected',
          opPayload: { interruptId: options.interruptId ?? expectedInterruptId, userDecision: 'deny' },
        });
        const stepIdx = Number(pending?.stepIndex ?? -1);
        if (stepIdx >= 0) {
          this.db.tx(() => {
            this.db.raw
              .prepare("UPDATE wf_steps SET status = 'cancelled', finished_at = ? WHERE task_id = ? AND step_index = ? AND status != 'succeeded'")
              .run(now, taskId, stepIdx);
          });
        }
        this.pushChunk(taskId, 'end', { taskId, status: 'rejected', reason: 'user_denied' }, { status: 'rejected' });
        return this.buildResult(taskId, 'rejected');
      }

      if (decision && decision.startsWith('approve')) {
        const interruptId = expectedInterruptId ?? options.interruptId ?? newId('int');
        const stepIndex = Number(pending?.stepIndex ?? -1);
        const approvedInterrupts = { ...(context.approvedInterrupts ?? {}) };
        approvedInterrupts[interruptId] = {
          stepIndex,
          decision,
          permitTicket: options.permitTicket ?? null,
          approvedAt: new Date().toISOString(),
        };
        const permitRef =
          typeof options.permitTicket === 'string'
            ? options.permitTicket
            : options.permitTicket && typeof options.permitTicket.permitId === 'string'
              ? options.permitTicket.permitId
              : null;
        this.updateContextAndStatus(taskId, {
          permitTicketRef: permitRef,
          contextDeleteKeys: ['interruptId', 'pendingInterrupt'],
          contextMerge: {
            approvedInterrupts,
            lastUserDecision: decision,
            resumeParams: { ...(context.resumeParams ?? {}), ...(options.params ?? {}) },
          },
          opKind: 'task.resume.approved',
          opPayload: { interruptId, stepIndex, userDecision: decision },
        });
        const resumeOpts: ExecuteTaskOptions = {};
        if (options.caller !== undefined) resumeOpts.caller = options.caller;
        if ((options as any).fencingToken !== undefined) resumeOpts.fencingToken = (options as any).fencingToken;
        return this.executeTask(taskId, resumeOpts);
      }

      // No decision supplied: remain paused and report current status.
      return this.buildResult(taskId, status, { interruptId: expectedInterruptId });
    }

    // paused_checkpoint / failed / queued / running -> continue incomplete steps.
    const resumeOpts: ExecuteTaskOptions = {};
    if (options.caller !== undefined) resumeOpts.caller = options.caller;
    if (options.params) {
      this.updateContextAndStatus(taskId, {
        contextMerge: { resumeParams: { ...(context.resumeParams ?? {}), ...options.params } },
      });
    }
    return this.executeTask(taskId, resumeOpts);
  }

  // ---------------------------------------------------------------------------
  // Partition reconciliation
  // ---------------------------------------------------------------------------

  reconcilePartition(
    taskId: string,
    input?:
      | Array<Record<string, any>>
      | {
          ops?: Array<Record<string, any>>;
          remoteOps?: Array<Record<string, any>>;
          branchId?: string;
          fencingToken?: number;
          result?: unknown;
        },
  ): Record<string, any> {
    const row = this.mustTaskRow(taskId);
    const authToken = Number(row.fencing_token);
    const leaseRow = this.db.raw.prepare('SELECT * FROM wf_leases WHERE task_id = ?').get(taskId) as any;
    const authEpoch = leaseRow ? Number(leaseRow.lease_epoch) : Number(row.lease_epoch ?? 1);

    const context = this.getPersistedContext(taskId);
    const existing: any[] = Array.isArray(context.divergentBranches) ? [...context.divergentBranches] : [];
    const knownKeys = new Set(existing.map((d) => String(d.branchKey ?? d.fencingToken)));

    type Group = { branchKey: string; fencingToken: number | null; entries: Array<Record<string, any>> };
    const groups = new Map<string, Group>();

    const addToGroup = (branchKey: string, fencingToken: number | null, entry: Record<string, any>) => {
      let g = groups.get(branchKey);
      if (!g) {
        g = { branchKey, fencingToken, entries: [] };
        groups.set(branchKey, g);
      }
      g.entries.push(entry);
    };

    // 1. Detect non-authoritative branch ops already present in wf_ops (explicit branch markers or divergent payloads).
    const ops = this.db.raw
      .prepare('SELECT * FROM wf_ops WHERE task_id = ? ORDER BY seq ASC')
      .all(taskId) as Array<{ seq: number; op_id: string; kind: string; payload_json: string; created_at: string }>;

    for (const op of ops) {
      if (op.kind === 'divergent_branch') continue;
      const payload = safeJsonParse<Record<string, any>>(op.payload_json, {});
      const isBranchMarker =
        payload.divergent === true ||
        payload.kind === 'divergent_branch' ||
        op.kind === 'partition.branch' ||
        op.kind === 'branch.result' ||
        op.kind === 'task.branch.result';
      const opToken = payload.fencingToken !== undefined ? Number(payload.fencingToken) : undefined;
      if (isBranchMarker) {
        const bKey = payload.branchId ? String(payload.branchId) : `token:${opToken ?? 'unknown'}`;
        addToGroup(bKey, opToken ?? null, { seq: Number(op.seq), opId: op.op_id, kind: op.kind, payload });
      } else if (opToken !== undefined && opToken !== authToken && op.kind === 'step.succeeded') {
        // Competing step success from an old/non-authoritative token (do not overwrite verified steps).
        const stepIdx = Number(payload.stepIndex);
        const persistedStep = this.db.raw
          .prepare('SELECT status, output_json FROM wf_steps WHERE task_id = ? AND step_index = ?')
          .get(taskId, stepIdx) as any;
        const differs = persistedStep && safeJsonStringify(persistedStep.output_json) !== safeJsonStringify(payload.output);
        if (differs || persistedStep?.status !== 'succeeded') {
          addToGroup(`token:${opToken}`, opToken, { seq: Number(op.seq), opId: op.op_id, kind: op.kind, payload });
        }
      }
    }

    // 2. Merge externally supplied partition ops / branch descriptors.
    const externalItems: Array<Record<string, any>> = Array.isArray(input)
      ? input
      : [...(input?.ops ?? []), ...(input?.remoteOps ?? [])];
    for (const item of externalItems) {
      const itemToken = item.fencingToken ?? item.fencing_token ?? (item.payload as any)?.fencingToken;
      const itemBranch = item.branchId ?? (item.payload as any)?.branchId;
      const nonAuth =
        (itemToken !== undefined && Number(itemToken) !== authToken) ||
        (itemBranch !== undefined && String(itemBranch) !== String(context.branchId ?? 'main')) ||
        item.divergent === true;
      if (nonAuth) {
        const bKey = itemBranch !== undefined ? String(itemBranch) : `token:${itemToken ?? 'external'}`;
        addToGroup(bKey, itemToken !== undefined ? Number(itemToken) : null, item);
      }
    }
    if (!Array.isArray(input) && input?.result !== undefined) {
      const tok = input.fencingToken ?? authToken - 1;
      addToGroup(`token:${tok}`, Number(tok), { kind: 'branch.result', result: input.result });
    }

    const newRecords: Array<Record<string, any>> = [];
    const nowIso = new Date().toISOString();
    for (const g of groups.values()) {
      if (knownKeys.has(g.branchKey)) continue;
      knownKeys.add(g.branchKey);
      const record = {
        kind: 'divergent_branch',
        branchKey: g.branchKey,
        fencingToken: g.fencingToken,
        authoritativeFencingToken: authToken,
        authoritativeLeaseEpoch: authEpoch,
        opCount: g.entries.length,
        ops: g.entries.slice(0, 50),
        recordedAt: nowIso,
      };
      newRecords.push(record);
      existing.push(record);
    }

    if (newRecords.length > 0) {
      this.db.tx(() => {
        for (const rec of newRecords) {
          this.insertOp(taskId, 'divergent_branch', rec);
        }
        const freshContext = this.getPersistedContext(taskId);
        freshContext.divergentBranches = existing;
        this.db.raw
          .prepare('UPDATE wf_tasks SET context_json = ?, updated_at = ? WHERE task_id = ?')
          .run(safeJsonStringify(freshContext), nowIso, taskId);
      });
    }

    // Side-effect steps: only verified 'succeeded' count as complete; report uncertain ones explicitly.
    const stepRows = this.db.raw
      .prepare("SELECT step_index, step_id, status FROM wf_steps WHERE task_id = ? AND side_effect_class = 'side_effect'")
      .all(taskId) as any[];
    const uncertainSteps = stepRows
      .filter((s) => s.status === 'uncertain' || s.status === 'blocked_uncertain' || (s.status !== 'succeeded' && s.status !== 'skipped'))
      .map((s) => ({ stepIndex: Number(s.step_index), stepId: s.step_id, status: s.status }));

    return {
      taskId,
      authoritativeFencingToken: authToken,
      authoritativeLeaseEpoch: authEpoch,
      divergentBranches: existing,
      divergent_branch: existing,
      divergentBranchCount: existing.length,
      newDivergentCount: newRecords.length,
      uncertainSteps,
      replayedOps: ops.length,
    };
  }
}

function previewOf(output: any): any {
  if (typeof output === 'string') return output.slice(0, 200);
  if (output && typeof output === 'object') {
    if (typeof (output as any).text === 'string') return (output as any).text.slice(0, 200);
    if (typeof (output as any).content === 'string') return (output as any).content.slice(0, 200);
  }
  return undefined;
}
