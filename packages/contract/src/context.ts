import { z } from 'zod';
import { DataFlowClassSchema, DeploymentTargetSchema } from './common.js';

export const ContextAnchorSchema = z.object({
  anchorId: z.string(),
  kind: z.enum(['document', 'project', 'topic', 'event', 'course']),
  ref: z.string(),
  label: z.string().optional(),
}).passthrough();
export type ContextAnchor = z.infer<typeof ContextAnchorSchema>;

export const LiveSituationItemSchema = z.object({
  itemId: z.string(),
  nodeId: z.string(),
  surface: z.object({
    kind: z.enum(['window', 'document', 'page', 'selection', 'conversation', 'app_state']),
    appId: z.string().optional(),
    title: z.string().optional(),
  }).passthrough(),
  anchorIds: z.array(z.string()).default([]),
  dataRef: z.string().optional(),
  excerpt: z.string().optional(),
  collectedAt: z.string(),
  expiresAt: z.string(),
  permissionScope: z.string().optional(),
  hlc: z.string().optional(),
  stale: z.boolean().optional(),
}).passthrough();
export type LiveSituationItem = z.infer<typeof LiveSituationItemSchema>;

export const ContextSlotSchema = z.enum([
  'pinned',
  'env_live',
  'task_state',
  'memory_core',
  'memory_recall',
  'knowledge',
  'skills',
]);
export type ContextSlot = z.infer<typeof ContextSlotSchema>;

export const ContextSnapshotItemSchema = z.object({
  slot: ContextSlotSchema,
  ref: z.string(),
  contentHash: z.string(),
  renderedTier: z.enum(['full', 'summary', 'ref_only']),
  policyDecisionId: z.string().optional(),
  renderTextRef: z.string().optional(),
  maturity: z.string().optional(),
  sourceKind: z.string().optional(),
  confidence: z.number().optional(),
  redactionProfileId: z.string().optional(),
  tokens: z.number().optional(),
  text: z.string().optional(),
}).passthrough();

export const ContextSnapshotSchema = z.object({
  snapshotId: z.string(),
  taskId: z.string().optional(),
  sessionId: z.string().optional(),
  createdAt: z.string(),
  target: z.object({
    modelId: z.string(),
    providerId: z.string(),
    deployment: DeploymentTargetSchema,
    contextWindowTokens: z.number(),
    origin: z.string().optional(),
  }).passthrough(),
  budgetPlan: z.object({
    totalBudget: z.number(),
    slots: z.record(z.string(), z.object({
      budget: z.number(),
      used: z.number(),
      droppedCount: z.number(),
      downgradedCount: z.number(),
    }).passthrough()),
  }).passthrough(),
  anchorIds: z.array(z.string()).default([]),
  items: z.array(ContextSnapshotItemSchema).default([]),
  unavailableSources: z.array(z.object({
    sourceType: z.string(),
    reason: z.string(),
  }).passthrough()).default([]),
}).passthrough();
export type ContextSnapshot = z.infer<typeof ContextSnapshotSchema> & {
  renderedMessages?: Array<{ role: 'system' | 'user'; content: string }>;
  contentBundleText?: string;
};

export const BudgetProfileSchema = z.enum(['chat', 'study', 'coding', 'meeting']).or(z.string());
export type BudgetProfile = string;

export const ProfileConfigSchema = z.object({
  name: z.string().optional(),
  inputRatio: z.number().optional(),
  slots: z.record(z.string(), z.number()).optional(),
}).passthrough();
export type ProfileConfig = z.infer<typeof ProfileConfigSchema>;

export const CandidateItemSchema = z.object({
  slot: ContextSlotSchema,
  ref: z.string(),
  fullText: z.string(),
  summaryText: z.string().optional(),
  priorityScore: z.number().optional(),
  pinned: z.boolean().optional(),
  maturity: z.enum(['confirmed', 'provisional', 'contested']).optional(),
  sourceKind: z.string().optional(),
  confidence: z.number().optional(),
  validFrom: z.string().optional(),
  validTo: z.string().optional(),
  collectedAt: z.string().optional(),
  sensitivity: z.string().optional(),
  dataFlow: DataFlowClassSchema.optional(),
  allowedPurposes: z.array(z.string()).optional(),
  isUntrustedExternal: z.boolean().optional(),
  rev: z.union([z.number(), z.string()]).optional(),
}).passthrough();
export type CandidateItem = z.infer<typeof CandidateItemSchema>;
