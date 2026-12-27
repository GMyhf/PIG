/**
 * @pig/context local types.
 *
 * Kept self-contained (no runtime dependency on other @pig/* packages) so Context
 * Manager can run as a horizontal in-process service regardless of sibling Core
 * implementation status. Shapes mirror docs/impl/05 and docs/impl/01.
 */

export type DataFlowClass =
  | 'owned_nodes_only'
  | 'trusted_lan'
  | { kind: 'approved_cloud_providers'; providers: string[] }
  | { kind: 'explicit_urls'; urls: string[] }
  | { kind: string; providers?: string[]; urls?: string[]; [key: string]: unknown };

export type Deployment = 'local' | 'lan' | 'cloud' | 'external_web';

export type Slot =
  | 'pinned'
  | 'env_live'
  | 'task_state'
  | 'memory_core'
  | 'memory_recall'
  | 'knowledge'
  | 'skills';

export const SLOTS: readonly Slot[] = [
  'pinned',
  'env_live',
  'task_state',
  'memory_core',
  'memory_recall',
  'knowledge',
  'skills',
];

/** Priority order: pinned > env_live > task_state > memory_core > recall/knowledge/skills */
export const SLOT_PRIORITY_ORDER: readonly Slot[] = [
  'pinned',
  'env_live',
  'task_state',
  'memory_core',
  'memory_recall',
  'knowledge',
  'skills',
];

export type Maturity = 'confirmed' | 'provisional' | 'contested';
export type RenderedTier = 'full' | 'summary' | 'ref_only';
export type GateAction = 'allow' | 'redact' | 'summary_only' | 'deny';
export type BudgetProfileName = 'chat' | 'study' | 'coding' | 'meeting' | (string & {});

export interface TargetModel {
  modelId: string;
  providerId: string;
  deployment: Deployment;
  origin?: string;
  contextWindowTokens: number;
  isOwnedNode?: boolean;
  /** Optional extra trust markers accepted by PolicyDataFlowGate. */
  isTrustedLan?: boolean;
  trustedLan?: boolean;
  isTrustedNode?: boolean;
  nodeId?: string;
}

export type TargetModelInput = Omit<TargetModel, 'contextWindowTokens'> & {
  contextWindowTokens?: number;
};

export interface CallerContext {
  principalType?: string;
  principalId?: string;
  nodeId?: string;
  taskId?: string;
  allowedPurposes?: string[];
}

export interface CallerInfo extends CallerContext {
  principalType: string;
  principalId: string;
  nodeId: string;
}

export interface CandidateItem {
  slot: Slot;
  ref: string;
  fullText: string;
  summaryText?: string;
  priorityScore?: number;
  pinned?: boolean;
  maturity?: Maturity;
  sourceKind?: string;
  confidence?: number;
  validFrom?: string;
  validTo?: string;
  collectedAt?: string;
  sensitivity?: string;
  dataFlow?: DataFlowClass | string;
  allowedPurposes?: string[];
  isUntrustedExternal?: boolean;
  rev?: number | string;
  version?: string | number;
  resolvedVersion?: string;
  attrs?: Record<string, unknown>;
  /** Memory/profile/preference/fact classification (used by memoryCore guard). */
  kind?: string;
  anchorIds?: string[];
  stale?: boolean;
  [key: string]: unknown;
}

export interface ContextAnchor {
  anchorId: string;
  kind: 'document' | 'project' | 'topic' | 'event' | 'course';
  ref: string;
  label?: string;
}

export type AnchorInput = Omit<ContextAnchor, 'anchorId'> & { anchorId?: string };

export interface LiveSurface {
  kind: 'window' | 'document' | 'page' | 'selection' | 'conversation' | 'app_state';
  appId?: string;
  title?: string;
}

export interface LiveSituationItem {
  itemId: string;
  nodeId: string;
  surface: LiveSurface;
  anchorIds: string[];
  dataRef?: string;
  excerpt?: string;
  collectedAt: string;
  expiresAt: string;
  permissionScope?: string;
  hlc?: string;
  stale?: boolean;
  sensitivity?: string;
  dataFlow?: DataFlowClass | string;
  isUntrustedExternal?: boolean;
}

/** Redacted placeholder returned for the credential vault window. */
export interface VaultSituationSummary {
  itemId: string;
  excerpt: '凭据输入窗口打开中';
  [key: string]: unknown;
}

export interface SituationQueryOptions {
  anchorIds?: string[];
  maxAgeMs?: number;
  includeStale?: boolean;
}

export type EnvironmentEventInput =
  | Partial<LiveSituationItem> & { surface: LiveSurface; itemId?: string }
  | { items: Array<Partial<LiveSituationItem> & { surface: LiveSurface }> }
  | { data: Partial<LiveSituationItem> | Array<Partial<LiveSituationItem>> }
  | Array<Partial<LiveSituationItem> & { surface: LiveSurface }>;

export interface GateResult {
  action: GateAction;
  text: string;
  policyDecisionId: string;
  redactionProfileId?: string;
  reason?: string;
  /** Gate-filtered summary text available for summary tier / summary_only. */
  summaryText?: string;
  /** Gate-filtered full text (redacted when action=redact, never wrapped twice) for tier fallbacks. */
  fullText?: string;
  /** Whether untrusted external wrapper was applied to `text`. */
  untrustedWrapped?: boolean;
}

export interface PolicyGateDecisionObject {
  action?: GateAction;
  decision?: GateAction;
  allow?: boolean;
  reason?: string;
  policyDecisionId?: string;
  redactionProfileId?: string;
  [key: string]: unknown;
}

export type PolicyGateCallback = (
  item: CandidateItem,
  caller?: CallerInfo,
  targetModel?: TargetModel,
) => Promise<Partial<GateResult> | PolicyGateDecisionObject | GateAction | string | null | undefined> | Partial<GateResult> | PolicyGateDecisionObject | GateAction | string | null | undefined;

export interface ProfileConfig {
  inputRatio?: number;
  ratios?: Partial<Record<Slot, number>>;
  pinned?: number;
  env_live?: number;
  task_state?: number;
  memory_core?: number;
  memory_recall?: number;
  knowledge?: number;
  skills?: number;
  /** Cooldown window in rounds (default 5). */
  cooldownRounds?: number;
}

export interface BudgetOverride {
  totalBudget?: number;
  slots?: Record<string, number>;
}

export interface SlotBudgetStat {
  budget: number;
  used: number;
  droppedCount: number;
  downgradedCount: number;
  cooldownSkipped?: number;
}

export interface BudgetPlan {
  totalBudget: number;
  slots: Record<Slot, SlotBudgetStat>;
}

export interface ContextSnapshotItem {
  slot: string;
  ref: string;
  contentHash: string;
  renderedTier: RenderedTier;
  renderTextRef?: string;
  sourceKind?: string;
  maturity?: Maturity;
  confidence?: number;
  validFrom?: string;
  validTo?: string;
  collectedAt?: string;
  stale?: boolean;
  policyDecisionId: string;
  rev?: number | string;
  version?: string | number;
  resolvedVersion?: string;
}

export interface UnavailableSource {
  sourceType: string;
  reason: string;
}

export interface RenderedMessage {
  role: 'system' | 'user';
  content: string;
}

export interface ContextSnapshot {
  snapshotId: string;
  taskId?: string;
  sessionId?: string;
  createdAt: string;
  target: {
    modelId: string;
    providerId: string;
    deployment: Deployment;
    contextWindowTokens: number;
  };
  budgetPlan: BudgetPlan;
  anchorIds: string[];
  items: ContextSnapshotItem[];
  unavailableSources: UnavailableSource[];
}

export interface AssembledContextSnapshot extends ContextSnapshot {
  renderedMessages: RenderedMessage[];
  contentBundleText: string;
  /** Exact rendered item bodies hashed into items[i].contentHash (for replay/audit). */
  renderedTexts: string[];
  warnings?: string[];
  cooldownSkipped?: number;
}

export interface RecallLogEntry {
  round: number;
  refToRev: Map<string, string>;
}

export type ArchiveRenderer = (text: string, meta?: Record<string, unknown>) => Promise<string> | string;

export type MemoryCoreSourceFn = () => Promise<unknown> | unknown;
export type MemoryRecallSourceFn = (input: { query: string; anchorIds?: string[]; limit?: number }) => Promise<unknown> | unknown;
export type KnowledgeSourceFn = (input: { query: string; anchorIds?: string[]; limit?: number }) => Promise<unknown> | unknown;
export type SkillSourceFn = (input: { query: string; anchorIds?: string[] }) => Promise<unknown> | unknown;
export type TaskSourceFn = (input: { taskId?: string }) => Promise<unknown> | unknown;
export type LiveSourceFn = (input: { query: string; anchorIds?: string[]; taskId?: string }) => Promise<unknown> | unknown;

export interface SourceAdapterFns {
  memoryCore?: MemoryCoreSourceFn;
  memoryRecall?: MemoryRecallSourceFn;
  knowledge?: KnowledgeSourceFn;
  skills?: SkillSourceFn;
  task?: TaskSourceFn;
  live?: LiveSourceFn;
}

export interface SourceAdaptersOptions {
  sources?: SourceAdapterFns;
  /** ContextManager-style constructor aliases also accepted. */
  memoryCoreSource?: MemoryCoreSourceFn;
  memoryRecallSource?: MemoryRecallSourceFn;
  knowledgeSource?: KnowledgeSourceFn;
  skillSource?: SkillSourceFn;
  taskSource?: TaskSourceFn;
  liveSource?: LiveSourceFn;
  sourceTimeoutMs?: number;
  enableLiveSource?: boolean;
  recallLimit?: number;
  knowledgeLimit?: number;
  /** Extra default reasons for known offline/unreachable sources. */
  sourceUnavailableReasons?: Record<string, string>;
}

export interface FetchSourcesInput {
  query: string;
  anchorIds?: string[];
  taskId?: string;
  sourceTimeoutMs?: number;
  includeLive?: boolean;
  recallLimit?: number;
  knowledgeLimit?: number;
}

export interface FetchSourcesResult {
  candidates: CandidateItem[];
  unavailableSources: UnavailableSource[];
  bySlot: Partial<Record<Slot, CandidateItem[]>>;
}

export interface AssembleInput {
  candidates?: CandidateItem[];
  bySlot?: Partial<Record<Slot, CandidateItem[]>>;
  gated?: Array<{ candidate: CandidateItem; gateResult: GateResult }>;
  targetModel: TargetModel;
  budgetProfile?: string;
  budgetOverride?: BudgetOverride;
  sessionId?: string;
  taskId?: string;
  anchorIds?: string[];
  caller?: CallerInfo;
}

export interface AssembleResult {
  budgetPlan: BudgetPlan;
  items: Array<ContextSnapshotItem & { renderedText: string }>;
  renderedMessages: RenderedMessage[];
  contentBundleText: string;
  renderedTexts: string[];
  warnings: string[];
  cooldownSkipped: number;
  slotOfItem?: Array<Slot>;
}

export interface RenderedContextView {
  snapshotId: string;
  messages: RenderedMessage[];
  renderedMessages: RenderedMessage[];
  contentBundleText: string;
  text: string;
}
