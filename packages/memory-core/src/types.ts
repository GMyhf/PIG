export type MemoryKind =
  | 'profile'
  | 'preference'
  | 'fact'
  | 'episode_summary'
  | 'relationship'
  | 'project_state'
  | 'experience';

export type SourceKind = 'user_stated' | 'tool_derived' | 'observed' | 'inferred';
export type Maturity = 'confirmed' | 'provisional' | 'contested';
export type MemoryStatus = 'active' | 'superseded' | 'tombstoned';
export type Sensitivity = 'normal' | 'sensitive' | 'restricted';
export type Polarity = 'positive' | 'negative' | 'neutral';

export interface MemoryEdge {
  memoryId: string;
  subjectEntityId: string;
  predicate: string;
  objectEntityId?: string | null;
  objectLiteral?: string | null;
  polarity: Polarity;
  strength?: number | null;
  qualifiersJson?: string | null;
  qualifiers?: Record<string, unknown>;
}

export interface MemoryProvenance {
  sessionObjectRef?: string;
  sessionId?: string;
  sourceSessionIds?: string[];
  evidenceBySource?: Record<string, string>;
  messageRange?: [number, number];
  sourceObjectRefs?: string[];
  sourceObjectRef?: string;
  supportingMemoryIds?: string[];
  episodeId?: string;
  episodeIds?: string[];
  sourceEpisodeIds?: string[];
  episodeDays?: Record<string, string>;
  extractorId?: string;
  modelId?: string;
  occurredAt?: string;
  promotedBy?: 'user' | 'auto_reinforcement';
  source_missing?: boolean;
  [key: string]: unknown;
}

export interface MemoryItem {
  memoryId: string;
  namespace: string;
  kind: MemoryKind;
  subjectType: string;
  subjectId: string;
  subject: { type: string; id: string };
  body: string;
  summary?: string | null;
  maturity: Maturity;
  status: MemoryStatus;
  sourceKind: SourceKind;
  confidence: number;
  validFrom: string;
  validTo: string | null;
  recordedAt: string;
  lastReinforcedAt: string;
  supersedes: string[];
  conflictGroupId?: string;
  sensitivity: Sensitivity;
  scopeNamespace: string;
  rev: number;
  hlc: string;
  attrs: Record<string, unknown>;
  provenance: MemoryProvenance;
  allowedPurposes: string[];
  pendingEdges?: boolean;
  epistemic: { sourceKind: SourceKind; confidence: number };
  scope: { aclNamespace: string; sensitivity: Sensitivity; allowedPurposes: string[] };
}

export interface ProposeEdgeInput {
  subjectEntityId?: string;
  predicate?: string;
  objectEntityId?: string | null;
  objectLiteral?: string | null;
  polarity?: Polarity;
  strength?: number;
  qualifiers?: Record<string, unknown>;
  qualifiersJson?: string;
  subjectEntityType?: string;
  objectEntityType?: string;
  subjectName?: string;
  objectName?: string;
}

export interface ProposeCandidate {
  body: string;
  kind?: MemoryKind | string;
  sourceKind?: SourceKind | string;
  subject?: { type?: string; id?: string };
  subjectType?: string;
  subjectId?: string;
  namespace?: string;
  scopeNamespace?: string;
  confidence?: number;
  sensitivity?: Sensitivity;
  maturity?: Maturity;
  status?: MemoryStatus;
  validFrom?: string;
  validTo?: string | null;
  recordedAt?: string;
  lastReinforcedAt?: string;
  summary?: string;
  attrs?: Record<string, unknown>;
  provenance?: MemoryProvenance;
  allowedPurposes?: string[];
  supersedes?: string[];
  conflictGroupId?: string;
  episodeId?: string;
  sessionId?: string;
  occurredAt?: string;
  category?: string;
  tags?: string[];
  slotKey?: string;
  predicate?: string;
  objectEntityId?: string;
  objectLiteral?: string;
  edge?: ProposeEdgeInput | null;
  epistemic?: { sourceKind?: SourceKind; confidence?: number };
  scope?: { aclNamespace?: string; sensitivity?: Sensitivity; allowedPurposes?: string[] };
  memoryId?: string;
  batchId?: string;
  [key: string]: unknown;
}

export interface ProposeContext {
  caller?: unknown;
  actorContext?: unknown;
  permissionToken?: string;
  actor?: unknown;
  batchId?: string;
  episodeId?: string;
  sessionId?: string;
  verifiedUserStated?: boolean;
  isAgentCaller?: boolean;
  [key: string]: unknown;
}

export interface MemoryDiff {
  adds: string[];
  reinforces: string[];
  supersedes: Array<{ from: string; to: string; memoryId: string; supersededMemoryId: string }>;
  skipped: Array<{ reason_code: string; reason: string; memoryId?: string }>;
}

export interface ProposeResult {
  status: 'committed' | 'queued' | 'skipped';
  memoryId?: string;
  diffBatchId: string;
  reason_code?: string;
  item?: MemoryItem;
  action?: 'add' | 'reinforce' | 'supersede';
}

export interface QueryInput {
  channels?: 'hybrid' | 'bm25' | 'vector';
  text?: string;
  query?: string;
  kinds?: string[];
  subjectType?: string;
  subjectId?: string;
  subject?: { type?: string; id?: string };
  namespace?: string;
  scopeNamespace?: string;
  asOf?: string;
  maturity?: Maturity | Maturity[];
  includeSuperseded?: boolean;
  includeContested?: boolean;
  includeDormant?: boolean;
  limit?: number;
  slot?: 'memory_core' | 'memory_recall';
  caller?: unknown;
  allowedPurpose?: string;
  anchorEntityIds?: string[];
  aclCheck?: (caller: unknown, item: MemoryItem) => boolean | Promise<boolean>;
}

export type ScoredMemoryItem = MemoryItem & {
  score: number;
  scoreBreakdown: { rrf: number; maturityDiscount: number; decay: number };
  labelText?: string;
  unconfirmedLabel?: string;
  dormant?: boolean;
  contestedNote?: string;
};

export interface GraphQuery {
  start: {
    entityIds?: string[];
    entityType?: string;
    whereName?: string;
    anchorRef?: string;
  };
  pattern?: {
    predicate?: string | string[];
    direction?: 'out' | 'in' | 'both';
    maxHops?: number;
  };
  asOf?: string;
  includeSuperseded?: boolean;
  includeContested?: boolean;
  caller?: unknown;
  subject?: { type?: string; id?: string };
  aclCheck?: (caller: unknown, item: MemoryItem) => boolean | Promise<boolean>;
  filter?: {
    polarity?: 'positive' | 'negative' | 'neutral' | 'all' | string;
    maturity?: Maturity[] | string;
    namespace?: string;
  };
  limit?: number;
}

export interface GraphQueryResult {
  edges: Array<{
    edge: MemoryEdge;
    memory: MemoryItem;
    hop: number;
    labelText?: string;
    contestedNote?: string;
    provenance?: GraphEdgeProvenance;
  }>;
}

export interface GraphEdgeProvenance {
  sourceKind: SourceKind;
  confidence: number;
  maturity: Maturity;
  sensitivity: Sensitivity;
  label: string;
  contested: boolean;
  restricted: boolean;
  sessionId?: string;
  sourceObjectRefs?: string[];
}

export interface FeedbackInput {
  memoryId: string;
  action: 'confirm' | 'reject' | 'tombstone' | 'edit';
  newBody?: string;
  suppressSimilar?: boolean;
  ttlMs?: number;
  expiresAt?: string | number | null;
  caller?: unknown;
  actorContext?: unknown;
  permissionToken?: string;
}

export interface MemoryOpRecord {
  seq?: number;
  opId: string;
  batchId: string | null;
  memoryId: string;
  opType: string;
  payload: Record<string, any>;
  payloadJson?: string;
  causalDeps: string[];
  hlc: string;
  createdAt: string;
  [key: string]: unknown;
}

export interface SuppressionRule {
  ruleId: string;
  subjectType: string;
  subjectId: string;
  patternKey: string;
  sourceEpisodeRef?: string | null;
  expiresAt?: number | null;
}

export interface EntityRecord {
  entityId: string;
  entityType: string;
  canonicalName: string;
  summary?: string | null;
  mergedInto?: string | null;
  namespace: string;
  identity?: Record<string, unknown>;
}

export interface SkillIndexCard {
  skillId: string;
  name: string;
  description: string;
  whenToUse: string;
  version: string;
  entryObjectRef: string;
  requiredPermissions: string[];
  successCount?: number;
  failCount?: number;
  tags?: string[];
  inputContract?: Record<string, unknown> | string;
  stepsSummary?: string[] | string;
  metadata?: Record<string, unknown>;
}

export interface SkillDraft {
  skillId?: string;
  name: string;
  description: string;
  whenToUse: string;
  inputContract?: Record<string, unknown> | string;
  stepsSummary?: string[] | string;
  version?: string;
  entryObjectRef?: string;
  requiredPermissions?: string[];
  tags?: string[];
  sourceMemoryIds?: string[];
  metadata?: Record<string, unknown>;
}

export interface MemoryOpAuthRequest {
  operation: string;
  actorContext?: unknown;
  permissionToken?: string;
  item?: MemoryItem | null;
  input?: unknown;
}

export type AuthorizeMemoryOpFn = (
  req: MemoryOpAuthRequest,
) => boolean | { allowed: boolean; reason?: string } | Promise<boolean | { allowed: boolean; reason?: string }>;

export interface MemoryCoreOptions {
  db: any;
  nodeId?: string;
  hlc?: any;
  embedder?: (texts: string[]) => Promise<Float32Array[]>;
  embeddingModelId?: string;
  aclCheck?: (caller: any, item: any) => boolean | Promise<boolean>;
  logger?: any;
  requireVerifiedUserSource?: boolean;
  enforcePermission?: boolean;
  authorizeMemoryOp?: AuthorizeMemoryOpFn;
  allowedPredicates?: string[];
  allowedEntityTypes?: string[];
}
