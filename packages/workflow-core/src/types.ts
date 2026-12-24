import type { TaskStatus } from '@pig/contract';
import type { SqliteDb } from '@pig/storage';

export type WorkflowStepKind =
  | 'capability'
  | 'llm'
  | 'transform'
  | 'approval'
  | 'parallel'
  | 'condition'
  | 'subgraph'
  | (string & {});

export interface StepInputContext {
  outputs: Record<string, unknown>;
  input: any;
  stepResults: Record<number, any>;
  params: any;
}

export interface WorkflowStepSpec {
  stepId: string;
  title?: string;
  kind?: WorkflowStepKind;
  capabilityId?: string;
  input?: unknown | ((ctx: StepInputContext) => any);
  dependsOn?: Array<number | string>;
  sideEffectClass?: 'readonly' | 'pure_local' | 'side_effect' | (string & {});
  retry?: { maxAttempts?: number; backoffMs?: number };
  timeoutMs?: number;
  requiresModel?: boolean;
  optionalOfflineSkip?: boolean;
  params?: Record<string, unknown>;
  transform?: string;
  [key: string]: unknown;
}

export interface WorkflowSpec {
  workflowId?: string;
  name?: string;
  version?: string;
  steps: WorkflowStepSpec[];
  description?: string;
  requiresLease?: boolean;
  edges?: Array<{ from: number | string; to: number | string; condition?: string }>;
  [key: string]: unknown;
}

export type CanonicalTaskStatus = TaskStatus;

export interface CapabilityGatewayLike {
  invoke<T = any>(capabilityId: string, input?: any, opts?: any): Promise<T>;
  [key: string]: any;
}

export interface WorkflowEngineOptions {
  db?: SqliteDb;
  dbPath?: string;
  gateway?: CapabilityGatewayLike;
  policy?: {
    authorize(req: any): Promise<any> | any;
    consumePermit?(id: any, req?: any): any;
  };
  events?: { publish(ev: any, opts?: any): any };
  provider?: {
    complete(req: any): Promise<any>;
    stream?(req: any): any;
  };
  nodeId?: string;
  dataCore?: { putBlob(...args: any[]): any };
  maxBufferChunks?: number;
  bufferWindowMs?: number;
  transforms?: Record<string, (input: any, ctx: any) => any>;
}

export interface CreateTaskInput {
  goal: string;
  dag: WorkflowSpec | WorkflowStepSpec[];
  taskId?: string;
  input?: any;
  priority?: number;
  deadline?: string;
  offlineRequirement?: string;
  budgets?: any;
  checkpointSupport?: string;
  originPrincipal?: string;
  inputRefs?: string[];
}

export interface ExecuteTaskOptions {
  fencingToken?: number;
  signal?: AbortSignal;
  caller?: any;
  inputs?: any;
}

export interface ResumeTaskOptions {
  taskId?: string;
  interruptId?: string;
  userDecision?: string;
  permitTicket?: any;
  params?: Record<string, unknown>;
  caller?: any;
}

export interface CancelTaskOptions {
  attemptId?: string;
  fencingToken?: number;
}

export interface WorkflowRunResult {
  taskId: string;
  attemptId: string;
  status: CanonicalTaskStatus | string;
  result?: any;
  outputs: Record<string, any>;
  resultRef?: string | null;
  deferredReason?: string;
  interruptId?: string;
  error?: any;
  [key: string]: any;
}

export interface StreamChunkLike {
  streamId: string;
  chunkSeq: number;
  type: string;
  payload: unknown;
  taskId?: string;
  status?: string;
  [key: string]: any;
}

export interface LeaseInfo {
  fencingToken: number;
  leaseEpoch: number;
  expiresAt: number;
}
