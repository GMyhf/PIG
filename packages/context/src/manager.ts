import fs from 'node:fs';
import path from 'node:path';
import type {
  AnchorInput,
  ArchiveRenderer,
  AssembledContextSnapshot,
  BudgetOverride,
  CallerContext,
  CandidateItem,
  ContextAnchor,
  ContextSnapshot,
  EnvironmentEventInput,
  GateResult,
  LiveSituationItem,
  PolicyGateCallback,
  ProfileConfig,
  RenderedContextView,
  RenderedMessage,
  SituationQueryOptions,
  SourceAdapterFns,
  TargetModel,
  TargetModelInput,
  UnavailableSource,
} from './types.js';
import { ContextBroker, type ContextBrokerOptions, type ReportEnvironmentMeta } from './broker.js';
import { SourceAdapters } from './adapters.js';
import { PolicyDataFlowGate, type PolicyDataFlowGateOptions } from './gate.js';
import { ContextAssembler } from './assembler.js';
import { estimateTokens, randomId, sha256HexLocal } from './utils.js';

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Object.isFrozen(value)) return value;
  for (const key of Object.keys(value as Record<string, unknown>)) {
    deepFreeze((value as Record<string, unknown>)[key]);
  }
  return Object.freeze(value);
}

export interface ContextManagerOptions {
  nodeId: string;
  memoryCoreSource?: SourceAdapterFns['memoryCore'];
  memoryRecallSource?: SourceAdapterFns['memoryRecall'];
  knowledgeSource?: SourceAdapterFns['knowledge'];
  skillSource?: SourceAdapterFns['skills'];
  taskSource?: SourceAdapterFns['task'];
  liveSource?: SourceAdapterFns['live'];
  sources?: SourceAdapterFns;
  adapters?: SourceAdapters | SourceAdapterFns;
  sourceAdapters?: SourceAdapters;
  broker?: ContextBroker;
  brokerOptions?: ContextBrokerOptions;
  /** Default TTL (ms) for LiveSituationView items (default 60_000). */
  defaultTtlMs?: number;
  ttlMs?: number;
  onSituationChange?: (items: LiveSituationItem[]) => void;
  gate?: PolicyDataFlowGate;
  policyGate?: PolicyGateCallback;
  policyGateOptions?: Partial<PolicyDataFlowGateOptions>;
  assembler?: ContextAssembler;
  archiveRenderer?: ArchiveRenderer;
  sourceTimeoutMs?: number;
  profiles?: Record<string, Partial<ProfileConfig>>;
  inputRatio?: number;
  cooldownRounds?: number;
  snapshotsDir?: string;
  enableLiveSource?: boolean;
  trustedLanNodes?: string[];
  trustedNodeIds?: string[];
  recallLog?: Map<string, import('./types.js').RecallLogEntry[]>;
  /** Default pinned items merged with per-call input.pinnedItems. */
  pinnedItems?: CandidateItem[];
}

export interface AssembleSnapshotInput {
  taskId?: string;
  sessionId?: string;
  taskSummary: string;
  recentTurnRefs?: string[];
  targetModel: TargetModelInput;
  budgetProfile?: 'chat' | 'study' | 'coding' | 'meeting' | string;
  budgetOverride?: BudgetOverride;
  pinnedItems?: CandidateItem[];
  anchorIds?: string[];
  anchors?: AnchorInput[];
  includeLive?: boolean;
}

export type AssembleSnapshotResult = ContextSnapshot & AssembledContextSnapshot;

/**
 * ContextManager — horizontal facade combining ContextBroker, SourceAdapters,
 * PolicyDataFlowGate and ContextAssembler. Default path performs ZERO LLM calls.
 */
export class ContextManager {
  readonly nodeId: string;
  readonly broker: ContextBroker;
  readonly adapters: SourceAdapters;
  readonly gate: PolicyDataFlowGate;
  readonly assembler: ContextAssembler;
  readonly sourceTimeoutMs: number;
  readonly snapshotsDir?: string;

  /** Friendly aliases for the four subcomponents. */
  get sourceAdapters(): SourceAdapters {
    return this.adapters;
  }
  get policyDataFlowGate(): PolicyDataFlowGate {
    return this.gate;
  }
  get contextBroker(): ContextBroker {
    return this.broker;
  }
  get contextAssembler(): ContextAssembler {
    return this.assembler;
  }

  private readonly archiveRenderer?: ArchiveRenderer;
  private readonly defaultPinnedItems: CandidateItem[];
  private readonly snapshots = new Map<string, AssembledContextSnapshot>();

  constructor(opts: ContextManagerOptions) {
    if (!opts || typeof opts.nodeId !== 'string' || !opts.nodeId) {
      throw new Error('ContextManager requires options.nodeId');
    }
    this.nodeId = opts.nodeId;
    this.sourceTimeoutMs = opts.sourceTimeoutMs ?? 1500;
    this.archiveRenderer = opts.archiveRenderer;
    this.snapshotsDir = opts.snapshotsDir;
    this.defaultPinnedItems = opts.pinnedItems ?? [];

    this.broker =
      opts.broker ??
      new ContextBroker({
        nodeId: this.nodeId,
        defaultTtlMs: opts.defaultTtlMs ?? opts.ttlMs ?? opts.brokerOptions?.defaultTtlMs ?? 60_000,
        onChange: opts.onSituationChange ?? opts.brokerOptions?.onChange,
        ...opts.brokerOptions,
      });

    const injectedAdapter = opts.adapters;
    const adapterInstance =
      opts.sourceAdapters ??
      (injectedAdapter && typeof (injectedAdapter as SourceAdapters).fetchSources === 'function'
        ? (injectedAdapter as SourceAdapters)
        : undefined);
    const extraFns =
      injectedAdapter && typeof (injectedAdapter as SourceAdapters).fetchSources !== 'function'
        ? (injectedAdapter as SourceAdapterFns)
        : undefined;

    this.adapters =
      adapterInstance ??
      new SourceAdapters({
        ...extraFns,
        sources: { ...extraFns, ...(opts.sources ?? {}) },
        memoryCoreSource: opts.memoryCoreSource,
        memoryRecallSource: opts.memoryRecallSource,
        knowledgeSource: opts.knowledgeSource,
        skillSource: opts.skillSource,
        taskSource: opts.taskSource,
        liveSource: opts.liveSource,
        sourceTimeoutMs: this.sourceTimeoutMs,
        enableLiveSource: opts.enableLiveSource,
      });

    this.gate =
      opts.gate ??
      new PolicyDataFlowGate({
        ...opts.policyGateOptions,
        policyGate: opts.policyGate ?? opts.policyGateOptions?.policyGate,
        trustedLanNodes: opts.trustedLanNodes ?? opts.policyGateOptions?.trustedLanNodes,
        trustedNodeIds: opts.trustedNodeIds ?? opts.policyGateOptions?.trustedNodeIds,
      });

    this.assembler =
      opts.assembler ??
      new ContextAssembler({
        profiles: opts.profiles,
        inputRatio: opts.inputRatio,
        cooldownRounds: opts.cooldownRounds,
        gate: this.gate,
        recallLog: opts.recallLog,
      });
  }

  reportEnvironment(event: EnvironmentEventInput | Record<string, unknown>, nodeAuth?: ReportEnvironmentMeta | string): LiveSituationItem[] {
    return this.broker.reportEnvironment(event, nodeAuth);
  }

  querySituation(opts?: SituationQueryOptions): LiveSituationItem[];
  querySituation(anchorIds?: string[], maxAgeMs?: number): LiveSituationItem[];
  querySituation(optsOrAnchorIds?: SituationQueryOptions | string[], maxAgeMs?: number): LiveSituationItem[] {
    if (Array.isArray(optsOrAnchorIds) || maxAgeMs !== undefined) {
      return this.broker.querySituation(Array.isArray(optsOrAnchorIds) ? optsOrAnchorIds : undefined, maxAgeMs);
    }
    return this.broker.querySituation(optsOrAnchorIds);
  }

  registerAnchor(input: AnchorInput): ContextAnchor {
    return this.broker.registerAnchor(input);
  }

  getAnchor(anchorId: string): ContextAnchor | undefined {
    return this.broker.getAnchor(anchorId);
  }

  async assembleSnapshot(input: AssembleSnapshotInput, callerContext?: CallerContext): Promise<AssembleSnapshotResult> {
    const contextWindowTokens = input.targetModel.contextWindowTokens ?? 32768;
    const targetModel: TargetModel = {
      ...input.targetModel,
      contextWindowTokens,
    };

    const caller: CallerContext & { nodeId: string } = {
      principalType: callerContext?.principalType ?? 'user',
      principalId: callerContext?.principalId ?? 'local-user',
      ...callerContext,
      nodeId: callerContext?.nodeId ?? this.nodeId,
    };
    if (input.taskId && !caller.taskId) caller.taskId = input.taskId;

    // Anchor IDs: explicit anchorIds + registered anchors inputs + anchors from active situation.
    const explicitAnchorIds = input.anchorIds ? [...new Set(input.anchorIds)] : undefined;
    const anchorIds = new Set<string>(explicitAnchorIds ?? []);
    for (const a of input.anchors ?? []) {
      anchorIds.add(this.broker.registerAnchor(a).anchorId);
    }
    const activeSituation = this.broker.querySituation({ includeStale: false });
    for (const sit of activeSituation) {
      for (const aid of sit.anchorIds ?? []) anchorIds.add(aid);
    }

    // 1. Live environment candidates from ContextBroker (already redacts pig-vault-window).
    const envCandidates = this.broker.toEnvCandidates();

    // 2. Concurrent 5(+1) source fetch with timeout degradation.
    const fetched = await this.adapters.fetchSources({
      query: input.taskSummary ?? '',
      anchorIds: explicitAnchorIds ?? Array.from(anchorIds),
      taskId: input.taskId,
      sourceTimeoutMs: this.sourceTimeoutMs,
      includeLive: input.includeLive,
    });
    const unavailableSources: UnavailableSource[] = [...fetched.unavailableSources];

    // 3. Baseline task_state from taskSummary (deterministic, always present when taskSummary non-empty).
    const taskCandidates: CandidateItem[] = [];
    const taskSummary = input.taskSummary ?? '';
    if (taskSummary.trim()) {
      taskCandidates.push({
        slot: 'task_state',
        ref: input.taskId ? `task:${input.taskId}#summary` : `task:summary:${sha256HexLocal(taskSummary).slice(0, 12)}`,
        fullText: `当前任务目标与摘要：${taskSummary}`,
        summaryText: taskSummary,
        priorityScore: 95,
        sourceKind: 'task',
        maturity: 'confirmed',
        rev: sha256HexLocal(taskSummary).slice(0, 16),
      });
    }

    // 4. Pinned items (per-call input plus optional constructor defaults).
    const pinnedCandidates: CandidateItem[] = [...this.defaultPinnedItems, ...(input.pinnedItems ?? [])].map((c) => ({
      ...c,
      slot: 'pinned',
      pinned: true,
      sourceKind: c.sourceKind ?? 'pinned',
    }));

    // Combine candidates (SourceAdapters already normalizes slot assignments).
    const allCandidates: CandidateItem[] = [
      ...pinnedCandidates,
      ...envCandidates,
      ...taskCandidates,
      ...fetched.candidates,
    ];

    // 5. Policy & DataFlow gate per candidate (parallel, zero LLM).
    const gated = await Promise.all(
      allCandidates.map(async (candidate) => {
        const gateResult: GateResult = await this.gate.evaluate(candidate, caller, targetModel);
        return { candidate, gateResult };
      }),
    );

    // 6. Budget / tier / cooldown assembly.
    const assembled = await this.assembler.assemble({
      gated,
      targetModel,
      budgetProfile: input.budgetProfile ?? 'chat',
      budgetOverride: input.budgetOverride,
      sessionId: input.sessionId,
      taskId: input.taskId,
      anchorIds: Array.from(anchorIds),
      caller: {
        principalType: caller.principalType ?? 'user',
        principalId: caller.principalId ?? 'local-user',
        nodeId: caller.nodeId,
        ...(caller.taskId ? { taskId: caller.taskId } : {}),
        ...(caller.allowedPurposes ? { allowedPurposes: caller.allowedPurposes } : {}),
      },
    });

    const snapshotId = randomId('snap');
    const createdAt = new Date().toISOString();
    const warnings = [...assembled.warnings];

    // 7. Archive rendered texts & build snapshot items (contentHash already = sha256(renderedText)).
    const items: ContextSnapshot['items'] = [];
    for (let i = 0; i < assembled.items.length; i++) {
      const src = assembled.items[i];
      const { renderedText, ...rest } = src;
      const item = { ...rest };
      if (!item.renderTextRef) {
        if (this.archiveRenderer) {
          try {
            item.renderTextRef = await this.archiveRenderer(renderedText, {
              snapshotId,
              index: i,
              slot: item.slot,
              ref: item.ref,
              renderedTier: item.renderedTier,
              contentHash: item.contentHash,
            });
          } catch {
            item.renderTextRef = `local://snapshot/${snapshotId}/${i}`;
          }
        } else {
          item.renderTextRef = `local://snapshot/${snapshotId}/${i}`;
        }
      }
      items.push(item);
    }

    // Prepend unavailable sources note into system preamble so model knows missing context honestly.
    const renderedMessages: RenderedMessage[] = assembled.renderedMessages.map((m, idx) =>
      idx === 0 && unavailableSources.length > 0
        ? {
            ...m,
            content:
              m.content +
              `\n当前以下来源暂不可用（unavailableSources），请勿假装已获取其内容：${unavailableSources
                .map((u) => `${u.sourceType}(${u.reason})`)
                .join('、')}`,
          }
        : m,
    );
    const contentBundleText = renderedMessages.map((m) => m.content).join('\n\n');
    // Recompute contentBundleText consistency with snapshot items (unchanged bodies).

    const full: AssembledContextSnapshot = {
      snapshotId,
      ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      createdAt,
      target: {
        modelId: targetModel.modelId,
        providerId: targetModel.providerId,
        deployment: targetModel.deployment,
        contextWindowTokens,
      },
      budgetPlan: assembled.budgetPlan,
      anchorIds: Array.from(anchorIds),
      items,
      unavailableSources,
      renderedMessages,
      contentBundleText,
      renderedTexts: assembled.renderedTexts,
      cooldownSkipped: assembled.cooldownSkipped,
      ...(warnings.length > 0 ? { warnings } : {}),
    };

    // Persist plain JSON first, then store a deep-frozen structuredClone in memory; return an independent unfrozen clone.
    if (this.snapshotsDir) {
      try {
        fs.mkdirSync(this.snapshotsDir, { recursive: true });
        const filePath = path.join(this.snapshotsDir, `${snapshotId.replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
        fs.writeFileSync(filePath, JSON.stringify(full, null, 2), 'utf8');
      } catch (err) {
        full.warnings = [...(full.warnings ?? []), `snapshot 落盘失败：${err instanceof Error ? err.message : String(err)}`];
      }
    }
    const stored = deepFreeze(structuredClone(full));
    this.snapshots.set(snapshotId, stored);

    return structuredClone(stored);
  }

  getSnapshot(snapshotId: string): AssembledContextSnapshot | undefined {
    const mem = this.snapshots.get(snapshotId);
    if (mem) return structuredClone(mem);
    if (this.snapshotsDir) {
      const filePath = path.join(this.snapshotsDir, `${snapshotId.replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
      try {
        if (fs.existsSync(filePath)) {
          const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as AssembledContextSnapshot;
          if (parsed && parsed.snapshotId) {
            this.snapshots.set(snapshotId, deepFreeze(structuredClone(parsed)));
            return structuredClone(parsed);
          }
        }
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  getRenderedContext(snapshotId: string): RenderedContextView | undefined {
    const snap = this.getSnapshot(snapshotId);
    if (!snap) return undefined;
    return {
      snapshotId: snap.snapshotId,
      messages: snap.renderedMessages,
      renderedMessages: snap.renderedMessages,
      contentBundleText: snap.contentBundleText,
      text: snap.contentBundleText,
    };
  }

  /** Utility re-export for callers verifying content hashes. */
  verifyItemContentHash(snapshotId: string, index: number): boolean {
    const snap = this.getSnapshot(snapshotId);
    if (!snap || !snap.renderedTexts || !snap.items[index]) return false;
    return sha256HexLocal(snap.renderedTexts[index]) === snap.items[index].contentHash;
  }

  estimateTokens(text: string): number {
    return estimateTokens(text);
  }

  dispose(): void {
    this.broker.dispose();
  }

  close(): void {
    this.dispose();
  }
}
