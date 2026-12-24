import type {
  CallerInfo,
  CandidateItem,
  DataFlowClass,
  GateAction,
  GateResult,
  PolicyGateCallback,
  TargetModel,
} from './types.js';
import {
  REDACTION_PROFILE_ID,
  buildBoundedSummary,
  containsSensitiveData,
  estimateTokens,
  evaluateDataFlowLocal,
  randomId,
  redactSensitiveText,
  wrapUntrustedExternal,
} from './utils.js';

export { evaluateDataFlowLocal, evaluateDataFlowLocal as evaluateDataFlow } from './utils.js';
export { redactSensitiveText, REDACTION_PROFILE_ID } from './utils.js';

export interface PolicyDataFlowGateOptions {
  policyGate?: PolicyGateCallback;
  redactionProfileId?: string;
  trustedLanNodes?: string[];
  trustedNodeIds?: string[];
  isTrustedLan?: (target: TargetModel) => boolean;
  allowSummaryFallback?: boolean;
  denyPlaceholder?: (item: CandidateItem) => string;
}

const ACTION_RANK: Record<GateAction, number> = {
  allow: 0,
  redact: 1,
  summary_only: 2,
  deny: 3,
};

function normalizeGateAction(raw: unknown): GateAction | undefined {
  if (typeof raw !== 'string') return undefined;
  const s = raw.toLowerCase().trim();
  if (s === 'allow' || s === 'redact' || s === 'summary_only' || s === 'deny') return s;
  return undefined;
}

export function defaultDenyPlaceholder(item: Pick<CandidateItem, 'ref'>): string {
  return `[已按策略省略的非公开上下文条目 ${item.ref}，请勿推测其具体内容]`;
}

/**
 * PolicyDataFlowGate — four-state gate (allow | redact | summary_only | deny)
 * combining DataFlow rules, Policy callback, PII redaction and untrusted external wrapping.
 */
export class PolicyDataFlowGate {
  readonly redactionProfileId: string;
  readonly allowSummaryFallback: boolean;
  private readonly policyGate?: PolicyGateCallback;
  private readonly trustedLanNodes: string[];
  private readonly trustedNodeIds: string[];
  private readonly isTrustedLanFn?: (target: TargetModel) => boolean;
  private readonly denyPlaceholderFn: (item: CandidateItem) => string;

  constructor(opts?: PolicyDataFlowGateOptions | PolicyGateCallback) {
    const options: PolicyDataFlowGateOptions = typeof opts === 'function' ? { policyGate: opts } : (opts ?? {});
    this.policyGate = options.policyGate;
    this.redactionProfileId = options.redactionProfileId ?? REDACTION_PROFILE_ID;
    this.trustedLanNodes = options.trustedLanNodes ?? [];
    this.trustedNodeIds = options.trustedNodeIds ?? [];
    this.isTrustedLanFn = options.isTrustedLan;
    this.allowSummaryFallback = options.allowSummaryFallback ?? true;
    this.denyPlaceholderFn = options.denyPlaceholder ?? defaultDenyPlaceholder;
  }

  private computeIsOwned(target: TargetModel): boolean {
    if (target.deployment === 'local') return true;
    if (target.isOwnedNode === true || target.isTrustedNode === true) return true;
    if (target.nodeId && this.trustedNodeIds.includes(target.nodeId)) return true;
    return false;
  }

  private computeTrustedLan(target: TargetModel): boolean {
    if (target.isTrustedLan === true || target.trustedLan === true) return true;
    if (this.isTrustedLanFn?.(target)) return true;
    if (target.nodeId && this.trustedLanNodes.includes(target.nodeId)) return true;
    if (target.origin && this.trustedLanNodes.includes(target.origin)) return true;
    return false;
  }

  /** Primary entry: evaluate one candidate against caller & target model. */
  async evaluate(
    item: CandidateItem,
    caller?: Partial<CallerInfo> | TargetModel,
    targetModel?: TargetModel,
  ): Promise<GateResult> {
    // Convenience overload: allow evaluate(item, targetModel) with caller omitted.
    let resolvedCaller: Partial<CallerInfo> | undefined = caller as Partial<CallerInfo> | undefined;
    let resolvedTarget = targetModel;
    if (
      caller &&
      'deployment' in caller &&
      'modelId' in caller &&
      targetModel === undefined
    ) {
      resolvedTarget = caller as TargetModel;
      resolvedCaller = undefined;
    }
    const target: TargetModel = resolvedTarget ?? {
      modelId: 'unknown',
      providerId: 'unknown',
      deployment: 'local',
      contextWindowTokens: 32768,
    };
    const callerInfo: CallerInfo = {
      principalType: resolvedCaller?.principalType ?? 'user',
      principalId: resolvedCaller?.principalId ?? 'local-user',
      nodeId: resolvedCaller?.nodeId ?? target.nodeId ?? 'local-node',
      ...(resolvedCaller?.taskId !== undefined ? { taskId: resolvedCaller.taskId } : {}),
      ...(resolvedCaller?.allowedPurposes !== undefined ? { allowedPurposes: resolvedCaller.allowedPurposes } : {}),
    };
    const policyDecisionId = randomId('pd');
    const isOwned = this.computeIsOwned(target);
    const trustedLan = this.computeTrustedLan(target);
    const isRemotePublic = target.deployment === 'cloud' || target.deployment === 'external_web';

    // Caller allowedPurposes intersection check (only when both sides specify purposes).
    if (
      Array.isArray(item.allowedPurposes) &&
      item.allowedPurposes.length > 0 &&
      Array.isArray(callerInfo.allowedPurposes) &&
      callerInfo.allowedPurposes.length > 0 &&
      !item.allowedPurposes.some((p) => callerInfo.allowedPurposes!.includes(p))
    ) {
      return {
        action: 'deny',
        text: this.denyPlaceholderFn(item),
        policyDecisionId,
        reason: 'purpose_not_allowed',
      };
    }

    // Step 1: DataFlow rule.
    const flowVerdict = evaluateDataFlowLocal(item.dataFlow as DataFlowClass | string | undefined, {
      deployment: target.deployment,
      origin: target.origin ?? '',
      isOwnedNode: isOwned,
      providerId: target.providerId,
      isTrustedLan: trustedLan,
    });

    let action: GateAction = 'allow';
    let reason: string | undefined;
    let redactionProfileId: string | undefined;

    if (item.sensitivity === 'restricted' && !isOwned) {
      action = 'deny';
      reason = 'restricted_non_owned';
    } else if (flowVerdict === 'deny') {
      const summary = item.summaryText?.trim();
      if (this.allowSummaryFallback && summary) {
        const summaryUnsafe = containsSensitiveData(summary);
        if (!summaryUnsafe) {
          action = 'summary_only';
          reason = 'dataflow_deny_summary_fallback';
        } else {
          action = 'deny';
          reason = 'dataflow_deny_summary_unsafe';
        }
      } else {
        action = 'deny';
        reason = 'dataflow_deny';
      }
    } else if (item.sensitivity === 'sensitive' && isRemotePublic) {
      action = 'redact';
      redactionProfileId = this.redactionProfileId;
      reason = 'sensitive_to_external_target';
    }

    // Step 2: injected policyGate callback (strictest action wins; hard floors preserved).
    if (this.policyGate) {
      try {
        const cbRaw = await this.policyGate(item, callerInfo, target);
        let cbAction: GateAction | undefined;
        let cbReason: string | undefined;
        let cbProfile: string | undefined;
        if (typeof cbRaw === 'string') {
          cbAction = normalizeGateAction(cbRaw);
        } else if (cbRaw && typeof cbRaw === 'object') {
          const rec = cbRaw as Record<string, unknown>;
          cbAction = normalizeGateAction(rec.action ?? rec.decision);
          if (!cbAction && rec.allow === false) cbAction = 'deny';
          if (!cbAction && rec.allow === true) cbAction = 'allow';
          if (typeof rec.reason === 'string') cbReason = rec.reason;
          if (typeof rec.redactionProfileId === 'string') cbProfile = rec.redactionProfileId;
        }
        if (cbAction) {
          // Never let a permissive callback override hard restricted non-owned / dataflow deny.
          if (!(cbAction === 'allow' && action === 'deny')) {
            if (ACTION_RANK[cbAction] >= ACTION_RANK[action] || cbAction === 'allow') {
              if (!(cbAction === 'allow' && (item.sensitivity === 'restricted' && !isOwned || flowVerdict === 'deny'))) {
                action = cbAction;
                reason = cbReason ?? reason;
              }
            }
            if (cbProfile) redactionProfileId = cbProfile;
          }
        }
      } catch (err) {
        action = 'deny';
        reason = `policy_gate_error: ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    // Step 3: materialize output text & summary (never leak raw on deny).
    if (action === 'deny') {
      return {
        action: 'deny',
        text: this.denyPlaceholderFn(item),
        policyDecisionId,
        reason,
      };
    }

    let summaryText = item.summaryText !== undefined ? String(item.summaryText) : undefined;

    if (action === 'summary_only') {
      const rawSummary = item.summaryText?.trim()
        ? item.summaryText.trim()
        : (buildBoundedSummary(undefined, item.fullText, 512, estimateTokens) ?? '');
      const shouldRedactSummary = isRemotePublic && (item.sensitivity === 'sensitive' || containsSensitiveData(rawSummary));
      const safeSummary = shouldRedactSummary ? redactSensitiveText(rawSummary) : rawSummary;
      if (shouldRedactSummary) redactionProfileId = this.redactionProfileId;
      const text = item.isUntrustedExternal
        ? wrapUntrustedExternal(safeSummary, item.sourceKind ?? item.ref)
        : safeSummary;
      return {
        action: 'summary_only',
        text,
        summaryText: safeSummary,
        policyDecisionId,
        redactionProfileId,
        reason,
        untrustedWrapped: Boolean(item.isUntrustedExternal),
      };
    }

    let text = item.fullText;
    if (action === 'redact' || (item.sensitivity === 'sensitive' && isRemotePublic)) {
      text = redactSensitiveText(item.fullText);
      if (summaryText !== undefined) summaryText = redactSensitiveText(summaryText);
      action = 'redact';
      redactionProfileId = redactionProfileId ?? this.redactionProfileId;
    }

    const untrustedWrapped = Boolean(item.isUntrustedExternal);
    if (untrustedWrapped) {
      text = wrapUntrustedExternal(text, item.sourceKind ?? item.ref);
    }

    return {
      action,
      text,
      ...(summaryText !== undefined ? { summaryText } : {}),
      policyDecisionId,
      ...(redactionProfileId ? { redactionProfileId } : {}),
      ...(reason ? { reason } : {}),
      untrustedWrapped,
    };
  }

  /** Alias methods for ergonomic integration. */
  check(item: CandidateItem, caller?: Partial<CallerInfo>, targetModel?: TargetModel): Promise<GateResult> {
    return this.evaluate(item, caller, targetModel);
  }

  apply(item: CandidateItem, caller?: Partial<CallerInfo>, targetModel?: TargetModel): Promise<GateResult> {
    return this.evaluate(item, caller, targetModel);
  }

  redactText(text: string): string {
    return redactSensitiveText(text);
  }
}
