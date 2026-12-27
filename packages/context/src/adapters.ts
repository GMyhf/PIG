import type {
  CandidateItem,
  FetchSourcesInput,
  FetchSourcesResult,
  Slot,
  SourceAdapterFns,
  SourceAdaptersOptions,
  UnavailableSource,
} from './types.js';
import { isUntrustedExternalCandidate, sha256HexLocal } from './utils.js';

class SourceTimeoutError extends Error {
  constructor(public readonly sourceType: string, timeoutMs: number) {
    super(`Source ${sourceType} timed out after ${timeoutMs}ms`);
    this.name = 'SourceTimeoutError';
  }
}

const ALLOWED_CORE_KINDS = new Set(['profile', 'preference', 'fact']);
const KNOWN_SOURCE_SLOTS: Record<string, Slot> = {
  memoryCore: 'memory_core',
  memoryRecall: 'memory_recall',
  knowledge: 'knowledge',
  skills: 'skills',
  task: 'task_state',
  live: 'env_live',
};

function withTimeout<T>(work: Promise<T>, sourceType: string, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new SourceTimeoutError(sourceType, timeoutMs)), timeoutMs);
  });
  return Promise.race([work, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  }) as Promise<T>;
}

/** Unwrap common adapter return envelopes into a flat list (plus optional unavailability signal). */
function unwrapResult(raw: unknown): { list: unknown[]; unavailableReason?: string } {
  if (raw === null || raw === undefined) return { list: [] };
  if (Array.isArray(raw)) return { list: raw };
  if (typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    const list = Array.isArray(obj.items)
      ? obj.items
      : Array.isArray(obj.candidates)
        ? obj.candidates
        : Array.isArray(obj.results)
          ? obj.results
          : obj.fullText || obj.text || obj.body || obj.content
            ? [obj]
            : [];
    if (obj.unavailable === true || obj.reachable === false) {
      return { list, unavailableReason: String(obj.reason ?? 'remote_memory_unreachable') };
    }
    return { list };
  }
  if (typeof raw === 'string') return { list: [{ fullText: raw }] };
  return { list: [] };
}

function normalizeCandidate(raw: unknown, slot: Slot, index: number, defaultSourceKind: string): CandidateItem | null {
  if (raw === null || raw === undefined) return null;
  const obj: Record<string, unknown> = typeof raw === 'string' ? { fullText: raw } : { ...(raw as Record<string, unknown>) };
  const fullTextRaw = obj.fullText ?? obj.text ?? obj.body ?? obj.content ?? obj.summaryText ?? obj.summary;
  const fullText = typeof fullTextRaw === 'string' ? fullTextRaw : fullTextRaw != null ? JSON.stringify(fullTextRaw) : '';
  if (!fullText) return null;

  const refVal = obj.ref ?? obj.memoryId ?? obj.id ?? obj.uri ?? obj.objectRef;
  const ref = refVal !== undefined && refVal !== null && String(refVal) !== ''
    ? String(refVal)
    : `${slot}:${sha256HexLocal(fullText).slice(0, 16)}:${index}`;

  const maturityRaw = obj.maturity;
  const maturity = maturityRaw === 'confirmed' || maturityRaw === 'provisional' || maturityRaw === 'contested'
    ? maturityRaw
    : undefined;

  const item: CandidateItem = {
    ...obj,
    slot,
    ref,
    fullText,
    sourceKind: typeof obj.sourceKind === 'string' ? obj.sourceKind : defaultSourceKind,
  };
  if (maturity !== undefined) item.maturity = maturity;
  if (obj.summaryText !== undefined) item.summaryText = String(obj.summaryText);
  else if (obj.summary !== undefined) item.summaryText = String(obj.summary);
  if (obj.kind !== undefined) item.kind = String(obj.kind);
  else if (obj.memoryKind !== undefined) item.kind = String(obj.memoryKind);
  else if (obj.category !== undefined) item.kind = String(obj.category);
  else if (obj.type !== undefined && typeof obj.type === 'string') item.kind = obj.type;
  if (obj.rev !== undefined) item.rev = obj.rev as number | string;
  else if (obj.version !== undefined) item.rev = obj.version as number | string;
  if (obj.version !== undefined) item.version = obj.version as number | string;
  if (obj.resolvedVersion !== undefined) item.resolvedVersion = String(obj.resolvedVersion);
  const attrs = (obj.attrs && typeof obj.attrs === 'object' ? obj.attrs : undefined) as Record<string, unknown> | undefined;
  if (item.sensitivity === undefined && typeof attrs?.sensitivity === 'string') item.sensitivity = attrs.sensitivity;
  if (item.dataFlow === undefined && attrs?.dataFlow !== undefined) item.dataFlow = attrs.dataFlow as CandidateItem['dataFlow'];
  if (item.allowedPurposes === undefined && Array.isArray(attrs?.allowedPurposes)) item.allowedPurposes = attrs.allowedPurposes as string[];
  if (item.isUntrustedExternal === undefined) {
    if (isUntrustedExternalCandidate(item)) item.isUntrustedExternal = true;
  }
  if (obj.anchorIds === undefined && Array.isArray(obj.anchorIds) === false && typeof obj.anchorId === 'string') {
    item.anchorIds = [obj.anchorId];
  } else if (Array.isArray(obj.anchorIds)) {
    item.anchorIds = obj.anchorIds.map(String);
  }
  return item;
}

/**
 * SourceAdapters — 5+1 concurrent source fetchers with per-source timeout & degradation.
 * Zero LLM calls; injected pure functions/ports only.
 */
export class SourceAdapters {
  readonly sourceTimeoutMs: number;
  readonly enableLiveSource: boolean;
  readonly recallLimit: number;
  readonly knowledgeLimit: number;
  readonly sources: SourceAdapterFns;
  private readonly sourceUnavailableReasons: Record<string, string>;

  constructor(opts?: SourceAdaptersOptions | SourceAdapterFns, extraOpts?: Partial<SourceAdaptersOptions>) {
    const looksLikeOptions =
      opts &&
      ('sources' in opts ||
        'sourceTimeoutMs' in opts ||
        'memoryCoreSource' in opts ||
        'skillSource' in opts ||
        'memoryRecallSource' in opts ||
        'enableLiveSource' in opts);

    const merged: SourceAdaptersOptions = looksLikeOptions
      ? { ...(opts as SourceAdaptersOptions), ...extraOpts }
      : { ...(extraOpts ?? {}), sources: { ...(opts as SourceAdapterFns | undefined), ...(extraOpts?.sources ?? {}) } };

    this.sources = {
      ...(merged.sources ?? {}),
      ...(merged.memoryCoreSource ? { memoryCore: merged.memoryCoreSource } : {}),
      ...(merged.memoryRecallSource ? { memoryRecall: merged.memoryRecallSource } : {}),
      ...(merged.knowledgeSource ? { knowledge: merged.knowledgeSource } : {}),
      ...(merged.skillSource ? { skills: merged.skillSource } : {}),
      ...(merged.taskSource ? { task: merged.taskSource } : {}),
      ...(merged.liveSource ? { live: merged.liveSource } : {}),
    };
    this.sourceTimeoutMs = merged.sourceTimeoutMs ?? 1500;
    this.enableLiveSource = merged.enableLiveSource ?? false;
    this.recallLimit = merged.recallLimit ?? 12;
    this.knowledgeLimit = merged.knowledgeLimit ?? 12;
    this.sourceUnavailableReasons = { ...(merged.sourceUnavailableReasons ?? {}) };
  }

  /**
   * Fetch all configured sources concurrently with Promise.allSettled + per-source timeout.
   */
  async fetchSources(input: FetchSourcesInput): Promise<FetchSourcesResult> {
    const timeoutMs = input.sourceTimeoutMs ?? this.sourceTimeoutMs;
    const query = input.query ?? '';
    const anchorIds = input.anchorIds ?? [];
    const unavailableSources: UnavailableSource[] = [];
    const candidates: CandidateItem[] = [];
    const bySlot: Partial<Record<Slot, CandidateItem[]>> = {};

    const includeLive = input.includeLive ?? this.enableLiveSource;
    const coreTypes = ['memoryCore', 'memoryRecall', 'knowledge', 'skills', 'task'] as const;
    const activeTypes: string[] = includeLive ? [...coreTypes, 'live'] : [...coreTypes];

    type TaskDef = { sourceType: string; run: () => Promise<unknown> };
    const tasks: TaskDef[] = [];
    for (const sourceType of activeTypes) {
      const fn = (this.sources as Record<string, ((...args: unknown[]) => unknown) | undefined>)[sourceType];
      if (!fn) {
        unavailableSources.push({
          sourceType,
          reason: this.sourceUnavailableReasons[sourceType] ?? 'not_configured',
        });
        continue;
      }
      const run = async (): Promise<unknown> => {
        switch (sourceType) {
          case 'memoryCore':
            return fn();
          case 'memoryRecall':
            return fn({ query, anchorIds, limit: input.recallLimit ?? this.recallLimit });
          case 'knowledge':
            return fn({ query, anchorIds, limit: input.knowledgeLimit ?? this.knowledgeLimit });
          case 'skills':
            return fn({ query, anchorIds });
          case 'task':
            return fn({ taskId: input.taskId });
          case 'live':
            return fn({ query, anchorIds, taskId: input.taskId });
          default:
            return [];
        }
      };
      tasks.push({
        sourceType,
        run: () => withTimeout(Promise.resolve().then(run), sourceType, timeoutMs),
      });
    }

    const settled = await Promise.allSettled(tasks.map((t) => t.run()));

    settled.forEach((res, idx) => {
      const sourceType = tasks[idx].sourceType;
      if (res.status === 'rejected') {
        const reason = res.reason instanceof SourceTimeoutError
          ? 'timeout'
          : res.reason instanceof Error
            ? res.reason.message || 'source_error'
            : String(res.reason ?? 'source_error');
        unavailableSources.push({ sourceType, reason });
        return;
      }
      const { list, unavailableReason } = unwrapResult(res.value);
      if (unavailableReason) {
        unavailableSources.push({ sourceType, reason: unavailableReason });
      }
      this.ingestNormalized(sourceType, list, anchorIds, candidates, bySlot);
    });

    return { candidates, unavailableSources, bySlot };
  }

  /** Aliases for ergonomic direct use. */
  collect(input: FetchSourcesInput): Promise<FetchSourcesResult> {
    return this.fetchSources(input);
  }

  fetch(input: FetchSourcesInput): Promise<FetchSourcesResult> {
    return this.fetchSources(input);
  }

  private ingestNormalized(
    sourceType: string,
    list: unknown[],
    anchorIds: string[],
    out: CandidateItem[],
    bySlot: Partial<Record<Slot, CandidateItem[]>>,
  ): void {
    const slot = KNOWN_SOURCE_SLOTS[sourceType] ?? 'knowledge';
    const items: CandidateItem[] = [];
    list.forEach((raw, index) => {
      const norm = normalizeCandidate(raw, slot, index, sourceType === 'skills' ? 'skill' : sourceType);
      if (!norm) return;

      if (sourceType === 'memoryCore') {
        // Hard defense: only confirmed + profile/preference/fact enter memory_core.
        const kind = norm.kind ?? (typeof (raw as Record<string, unknown>)?.type === 'string' ? String((raw as Record<string, unknown>).type) : undefined);
        if (norm.maturity !== 'confirmed' || !kind || !ALLOWED_CORE_KINDS.has(kind)) return;
        norm.kind = kind;
        norm.slot = 'memory_core';
      }
      if (sourceType === 'memoryRecall' && norm.maturity === 'contested') {
        // Conflicted contested entries are not used as factual basis by default.
        return;
      }
      if (sourceType === 'knowledge') {
        const matchesAnchor = Boolean(
          anchorIds.length > 0 &&
          norm.anchorIds &&
          norm.anchorIds.some((a) => anchorIds.includes(a)),
        );
        if (matchesAnchor) {
          norm.priorityScore = (norm.priorityScore ?? 0) + 50;
        }
      }
      if (sourceType === 'skills') {
        const rawObj = (raw ?? {}) as Record<string, unknown>;
        // Skills only inject index cards (name/description/whenToUse/permission hint/ref), never SKILL.md body.
        if (rawObj.name !== undefined || rawObj.description !== undefined || rawObj.whenToUse !== undefined) {
          const name = String(rawObj.name ?? norm.ref);
          const desc = String(rawObj.description ?? norm.summaryText ?? '');
          const when = String(rawObj.whenToUse ?? '');
          const perm = String(rawObj.permissionHint ?? rawObj.permissions ?? rawObj.permission ?? '按需读取前须经策略授权');
          norm.summaryText = `技能索引卡：${name}${desc ? ` — ${desc}` : ''}`;
          norm.fullText = [
            `技能索引卡｜名称：${name}`,
            desc ? `说明：${desc}` : '',
            when ? `适用场景：${when}` : '',
            `权限提示：${perm}`,
            `引用：${norm.ref}`,
          ].filter(Boolean).join('｜');
        }
        if (norm.fullText.length > 800 && norm.summaryText) {
          // Never inject long raw skill bodies; prefer the index summary card.
          norm.fullText = norm.summaryText;
        }
        norm.slot = 'skills';
      }
      if (sourceType === 'task') {
        norm.slot = 'task_state';
      }
      items.push(norm);
    });

    if (sourceType === 'knowledge' && anchorIds.length > 0) {
      items.sort((a, b) => {
        const am = a.anchorIds?.some((id) => anchorIds.includes(id)) ? 1 : 0;
        const bm = b.anchorIds?.some((id) => anchorIds.includes(id)) ? 1 : 0;
        if (am !== bm) return bm - am;
        return (b.priorityScore ?? 0) - (a.priorityScore ?? 0);
      });
    }

    bySlot[slot] = [...(bySlot[slot] ?? []), ...items];
    out.push(...items);
  }
}
