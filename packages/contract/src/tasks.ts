import { z } from 'zod';
import { DataFlowClassSchema } from './common.js';

export const TASK_STATES = [
  'queued',
  'running',
  'paused_checkpoint',
  'paused_input_required',
  'paused_auth_required',
  'succeeded',
  'failed',
  'cancelled',
  'rejected',
] as const;

export const TaskStatusSchema = z.enum(TASK_STATES);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const LeaseSchema = z.object({
  taskId: z.string(),
  holderNodeId: z.string(),
  leaseEpoch: z.number().int().default(1),
  expiresAt: z.number(),
  fencingToken: z.number().int().default(1),
}).passthrough();
export type Lease = z.infer<typeof LeaseSchema>;

export const StepStateSchema = z.enum([
  'pending',
  'queued',
  'running',
  'succeeded',
  'failed',
  'skipped',
  'cancelled',
  'paused_checkpoint',
  'uncertain',
  'blocked_uncertain',
]).or(z.string());
export type StepState = string;

export const CheckpointSchema = z.object({
  checkpointId: z.string(),
  taskId: z.string(),
  stepId: z.string().optional(),
  state: z.unknown().optional(),
  stateRef: z.string().optional(),
  createdAt: z.string().default(() => new Date().toISOString()),
  hlc: z.string().optional(),
}).passthrough();
export type Checkpoint = z.infer<typeof CheckpointSchema>;

export const WorkflowStepSchema = z.object({
  stepId: z.string(),
  capabilityId: z.string().optional(),
  kind: z.string().optional(),
  input: z.unknown().optional(),
  dependsOn: z.array(z.string()).default([]),
  condition: z.string().optional(),
  timeoutMs: z.number().optional(),
  retryPolicy: z.unknown().optional(),
  onError: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
}).passthrough();
export type WorkflowStep = z.infer<typeof WorkflowStepSchema>;

export const WorkflowDagSchema = z.object({
  dagId: z.string().optional(),
  version: z.string().optional(),
  steps: z.array(WorkflowStepSchema),
  edges: z.array(z.object({
    from: z.string(),
    to: z.string(),
    condition: z.string().optional(),
  }).passthrough()).optional(),
}).passthrough();
export type WorkflowDag = z.infer<typeof WorkflowDagSchema>;

export const TaskDefinitionSchema = z.object({
  taskId: z.string().optional(),
  goal: z.string().optional(),
  kind: z.string().optional(),
  workflow: WorkflowDagSchema.optional(),
  dag: WorkflowDagSchema.optional(),
  steps: z.array(WorkflowStepSchema).optional(),
  input: z.unknown().optional(),
  inputRefs: z.array(z.string()).optional(),
  priority: z.number().optional(),
  deadline: z.string().optional(),
  offlineRequirement: z.string().optional(),
  dataFlow: DataFlowClassSchema.optional(),
  budget: z.record(z.string(), z.unknown()).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
}).passthrough();
export type TaskDefinition = z.infer<typeof TaskDefinitionSchema>;

export const TaskRecordSchema = z.object({
  taskId: z.string(),
  attemptId: z.string().optional(),
  fencingToken: z.number().int().default(1),
  goal: z.string().optional(),
  status: TaskStatusSchema,
  originPrincipal: z.unknown().optional(),
  assignedNodeId: z.string().optional(),
  inputRefs: z.array(z.string()).default([]),
  leaseEpoch: z.number().int().optional(),
  leaseExpiresAt: z.number().optional(),
  createdAt: z.string().default(() => new Date().toISOString()),
  updatedAt: z.string().default(() => new Date().toISOString()),
}).passthrough();
export type TaskRecord = z.infer<typeof TaskRecordSchema>;
