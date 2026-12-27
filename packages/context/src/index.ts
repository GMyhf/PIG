export { ContextBroker } from './broker.js';
export type { ContextBrokerOptions, ReportEnvironmentMeta } from './broker.js';

export { SourceAdapters } from './adapters.js';

export { PolicyDataFlowGate, evaluateDataFlowLocal, evaluateDataFlow, redactSensitiveText, REDACTION_PROFILE_ID, defaultDenyPlaceholder } from './gate.js';
export type { PolicyDataFlowGateOptions } from './gate.js';

export { ContextAssembler, BUILTIN_PROFILE_RATIOS } from './assembler.js';
export type { ContextAssemblerOptions, SlotRatios } from './assembler.js';

export { ContextManager } from './manager.js';
export type { ContextManagerOptions, AssembleSnapshotInput, AssembleSnapshotResult } from './manager.js';

export {
  estimateTokens,
  sha256HexLocal,
  computeAnchorId,
  canonicalizeRef,
  splitSentences,
  buildBoundedSummary,
  wrapProvisional,
  wrapUntrustedExternal,
  containsSensitiveData,
  isUntrustedExternalCandidate,
  pinnedSnapshotRef,
} from './utils.js';

export { SLOTS, SLOT_PRIORITY_ORDER } from './types.js';
export type {
  AnchorInput,
  ArchiveRenderer,
  AssembledContextSnapshot,
  AssembleInput,
  AssembleResult,
  BudgetOverride,
  BudgetPlan,
  BudgetProfileName,
  CallerContext,
  CallerInfo,
  CandidateItem,
  ContextAnchor,
  ContextSnapshot,
  ContextSnapshotItem,
  DataFlowClass,
  Deployment,
  EnvironmentEventInput,
  GateAction,
  GateResult,
  LiveSituationItem,
  LiveSurface,
  Maturity,
  PolicyGateCallback,
  PolicyGateDecisionObject,
  ProfileConfig,
  RecallLogEntry,
  RenderedContextView,
  RenderedMessage,
  RenderedTier,
  Slot,
  SlotBudgetStat,
  SourceAdapterFns,
  SourceAdaptersOptions,
  FetchSourcesInput,
  FetchSourcesResult,
  TargetModel,
  TargetModelInput,
  UnavailableSource,
  VaultSituationSummary,
  SituationQueryOptions,
} from './types.js';
