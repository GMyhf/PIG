import { z } from 'zod';

export const MemoryKindSchema = z.enum([
  'profile',
  'preference',
  'fact',
  'episode_summary',
  'relationship',
  'project_state',
  'experience',
]);
export type MemoryKind = z.infer<typeof MemoryKindSchema>;

export const SourceKindSchema = z.enum(['user_stated', 'tool_derived', 'observed', 'inferred']);
export type SourceKind = z.infer<typeof SourceKindSchema>;

export const MaturitySchema = z.enum(['confirmed', 'provisional', 'contested']);
export type Maturity = z.infer<typeof MaturitySchema>;

export const MemoryStatusSchema = z.enum(['active', 'superseded', 'tombstoned']);
export type MemoryStatus = z.infer<typeof MemoryStatusSchema>;

export const SensitivitySchema = z.enum(['normal', 'sensitive', 'restricted']);
export type Sensitivity = z.infer<typeof SensitivitySchema>;

export const SubjectTypeSchema = z.enum(['user', 'peer', 'project', 'agent_role']).or(z.string());
export type SubjectType = string;

export const ProvenanceSchema = z.object({
  episodeId: z.string().optional(),
  sourceEpisodeIds: z.array(z.string()).optional(),
  episodeIds: z.array(z.string()).optional(),
  objectRefs: z.array(z.string()).optional(),
  supportingMemoryIds: z.array(z.string()).optional(),
  promotedBy: z.string().optional(),
  source_missing: z.boolean().optional(),
}).passthrough();

export const MemoryItemSchema = z.object({
  memoryId: z.string(),
  namespace: z.string(),
  scopeNamespace: z.string(),
  kind: z.string(),
  subjectType: z.string(),
  subjectId: z.string(),
  body: z.string(),
  summary: z.string().optional(),
  maturity: MaturitySchema,
  status: MemoryStatusSchema,
  sourceKind: SourceKindSchema,
  confidence: z.number().min(0).max(1),
  validFrom: z.string(),
  validTo: z.string().nullable().optional(),
  recordedAt: z.string(),
  lastReinforcedAt: z.string(),
  supersedes: z.array(z.string()).default([]),
  conflictGroupId: z.string().nullable().optional(),
  sensitivity: SensitivitySchema.default('normal'),
  rev: z.number().int().default(1),
  hlc: z.string(),
  attrs: z.record(z.string(), z.unknown()).optional(),
  provenance: ProvenanceSchema.optional(),
  allowedPurposes: z.array(z.string()).optional(),
}).passthrough();
export type MemoryItem = z.infer<typeof MemoryItemSchema> & {
  validTo?: string | null;
  conflictGroupId?: string | null;
  score?: number;
};

export const MemoryEdgeSchema = z.object({
  memoryId: z.string(),
  subjectEntityId: z.string(),
  predicate: z.string(),
  objectEntityId: z.string().nullable().optional(),
  objectLiteral: z.string().nullable().optional(),
  polarity: z.enum(['positive', 'negative']).or(z.string()).default('positive'),
  qualifiers: z.record(z.string(), z.unknown()).nullable().optional(),
  strength: z.number().nullable().optional(),
}).passthrough();
export type MemoryEdge = z.infer<typeof MemoryEdgeSchema>;

export const ProposeCandidateSchema = z.object({
  kind: z.string(),
  subjectType: z.string(),
  subjectId: z.string(),
  body: z.string(),
  namespace: z.string().optional(),
  scopeNamespace: z.string().optional(),
  summary: z.string().optional(),
  sourceKind: SourceKindSchema,
  confidence: z.number().min(0).max(1).optional(),
  maturity: MaturitySchema.optional(),
  sensitivity: SensitivitySchema.optional(),
  validFrom: z.string().optional(),
  validTo: z.string().nullable().optional(),
  supersedes: z.array(z.string()).optional(),
  attrs: z.record(z.string(), z.unknown()).optional(),
  provenance: ProvenanceSchema.optional(),
  allowedPurposes: z.array(z.string()).optional(),
  edge: MemoryEdgeSchema.omit({ memoryId: true }).partial({ polarity: true }).optional(),
}).passthrough();
export type ProposeCandidate = z.infer<typeof ProposeCandidateSchema>;

export const MemoryQuerySchema = z.object({
  text: z.string().optional(),
  kinds: z.array(z.string()).optional(),
  subjectType: z.string().optional(),
  subjectId: z.string().optional(),
  namespace: z.string().optional(),
  scopeNamespace: z.string().optional(),
  asOf: z.string().optional(),
  includeSuperseded: z.boolean().optional(),
  includeContested: z.boolean().optional(),
  includeDormant: z.boolean().optional(),
  limit: z.number().int().optional(),
  slot: z.enum(['memory_core', 'memory_recall']).optional(),
  caller: z.unknown().optional(),
  allowedPurpose: z.string().optional(),
  anchorEntityIds: z.array(z.string()).optional(),
}).passthrough();
export type MemoryQuery = z.infer<typeof MemoryQuerySchema>;

export const GraphQuerySchema = z.object({
  start: z.object({
    entityIds: z.array(z.string()).optional(),
    entityType: z.string().optional(),
    whereName: z.string().optional(),
    anchorRef: z.string().optional(),
  }).passthrough(),
  pattern: z.object({
    predicate: z.union([z.string(), z.array(z.string())]).optional(),
    direction: z.enum(['out', 'in', 'both']).default('both'),
    maxHops: z.number().int().min(1).max(3).optional(),
  }).passthrough().optional(),
  asOf: z.string().optional(),
  filter: z.object({
    polarity: z.string().optional(),
    maturity: z.string().optional(),
    namespace: z.string().optional(),
  }).passthrough().optional(),
  limit: z.number().int().optional(),
}).passthrough();
export type GraphQuery = z.infer<typeof GraphQuerySchema>;

export interface MemoryDiff {
  adds: string[];
  reinforces: string[];
  supersedes: Array<{ from: string; to: string } | string>;
  skipped: Array<{ reason: string; memoryId?: string } | string>;
  [key: string]: unknown;
}

export interface MemoryOpRecord {
  opId: string;
  batchId?: string | null;
  memoryId: string;
  opType: string;
  payload: Record<string, unknown>;
  causalDeps?: string[];
  hlc: string;
  createdAt?: string;
  seq?: number;
  [key: string]: unknown;
}

export const FeedbackActionSchema = z.object({
  memoryId: z.string(),
  action: z.enum(['confirm', 'reject', 'tombstone', 'edit']),
  newBody: z.string().optional(),
  suppressSimilar: z.boolean().optional(),
  caller: z.unknown().optional(),
}).passthrough();
export type FeedbackInput = z.infer<typeof FeedbackActionSchema>;
