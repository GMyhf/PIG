import type {
  AnchorInput,
  CandidateItem,
  ContextAnchor,
  EnvironmentEventInput,
  LiveSituationItem,
  SituationQueryOptions,
} from './types.js';
import { computeAnchorId, randomId } from './utils.js';

export interface ContextBrokerOptions {
  nodeId?: string;
  /** Default TTL in ms for LiveSituation items (default 60_000 = 60s). */
  defaultTtlMs?: number;
  ttlMs?: number;
  /** Sweep interval in ms for lightweight expiry marking (unref'd). */
  sweepIntervalMs?: number;
  onChange?: (items: LiveSituationItem[]) => void;
  now?: () => number;
}

export interface ReportEnvironmentMeta {
  nodeId?: string;
  permissionScope?: string;
  hlc?: string;
  ttlMs?: number;
}

const VAULT_APP_ID = 'pig-vault-window';
const VAULT_EXCERPT = '凭据输入窗口打开中' as const;

/**
 * ContextBroker — maintains short-TTL LiveSituationView and ContextAnchor index.
 * Pure in-memory; never calls any LLM.
 */
export class ContextBroker {
  readonly nodeId: string;
  readonly defaultTtlMs: number;
  private readonly onChange?: (items: LiveSituationItem[]) => void;
  private readonly nowFn: () => number;
  private readonly items = new Map<string, LiveSituationItem>();
  private readonly itemOrder: string[] = [];
  private readonly anchors = new Map<string, ContextAnchor>();
  private readonly timer: NodeJS.Timeout | null = null;
  private disposed = false;

  constructor(opts?: ContextBrokerOptions | ((items: LiveSituationItem[]) => void)) {
    const options: ContextBrokerOptions = typeof opts === 'function' ? { onChange: opts } : (opts ?? {});
    this.nodeId = options.nodeId ?? 'local-node';
    this.defaultTtlMs = options.defaultTtlMs ?? options.ttlMs ?? 60_000;
    this.onChange = options.onChange;
    this.nowFn = options.now ?? (() => Date.now());
    const sweepMs = Math.max(1000, options.sweepIntervalMs ?? Math.min(this.defaultTtlMs, 15_000));
    this.timer = setInterval(() => this.sweep(), sweepMs);
    this.timer.unref?.();
  }

  registerAnchor(input: AnchorInput | string, ref?: string, label?: string): ContextAnchor {
    const normalized: Omit<ContextAnchor, 'anchorId'> =
      typeof input === 'string'
        ? { kind: input as ContextAnchor['kind'], ref: String(ref ?? ''), label }
        : { kind: input.kind, ref: input.ref, label: input.label };
    const anchorId = computeAnchorId(normalized.kind, normalized.ref);
    const anchor: ContextAnchor = { anchorId, kind: normalized.kind, ref: normalized.ref };
    if (normalized.label !== undefined) anchor.label = normalized.label;
    this.anchors.set(anchorId, anchor);
    return { ...anchor };
  }

  /** Alias for registerAnchor. */
  upsertAnchor(input: AnchorInput): ContextAnchor {
    return this.registerAnchor(input);
  }

  getAnchor(anchorId: string): ContextAnchor | undefined {
    const a = this.anchors.get(anchorId);
    return a ? { ...a } : undefined;
  }

  getAnchors(anchorIds?: string[]): ContextAnchor[] {
    const all = Array.from(this.anchors.values());
    const filtered = anchorIds ? all.filter((a) => anchorIds.includes(a.anchorId)) : all;
    return filtered.map((a) => ({ ...a }));
  }

  listAnchors(): ContextAnchor[] {
    return this.getAnchors();
  }

  /**
   * Report environment event(s). Payload can be a LiveSituationItem (or partial with surface),
   * an array of items, `{ items: [...] }`, or CloudEvent-like `{ data: item | item[] }`.
   */
  reportEnvironment(event: EnvironmentEventInput | Record<string, unknown>, nodeAuth?: ReportEnvironmentMeta | string): LiveSituationItem[] {
    const meta: ReportEnvironmentMeta = typeof nodeAuth === 'string' ? { permissionScope: nodeAuth } : (nodeAuth ?? {});
    const rawList = this.extractRawItems(event);
    const now = this.nowFn();
    const touched: LiveSituationItem[] = [];

    for (const raw of rawList) {
      if (!raw || typeof raw !== 'object' || !raw.surface) continue;
      const isVault = raw.surface.appId === VAULT_APP_ID;
      const itemId = raw.itemId && String(raw.itemId).length > 0 ? String(raw.itemId) : randomId('sit');
      const collectedAt = raw.collectedAt ?? new Date(now).toISOString();
      const rawTtlMs = (raw as Record<string, unknown>).ttlMs;
      const ttlMs = meta.ttlMs ?? (typeof rawTtlMs === 'number' ? rawTtlMs : undefined) ?? this.defaultTtlMs;
      const expiresAt = raw.expiresAt && !Number.isNaN(Date.parse(raw.expiresAt))
        ? new Date(Date.parse(raw.expiresAt)).toISOString()
        : new Date(now + ttlMs).toISOString();

      const stored: LiveSituationItem = {
        itemId,
        nodeId: raw.nodeId ?? meta.nodeId ?? this.nodeId,
        surface: isVault
          ? { kind: raw.surface.kind, appId: VAULT_APP_ID }
          : { ...raw.surface },
        anchorIds: isVault ? [...(raw.anchorIds ?? [])] : [...(raw.anchorIds ?? [])],
        collectedAt,
        expiresAt,
        stale: Date.parse(expiresAt) <= now,
      };
      if (!isVault && raw.dataRef !== undefined) stored.dataRef = raw.dataRef;
      if (!isVault && raw.excerpt !== undefined) stored.excerpt = raw.excerpt;
      if (raw.permissionScope ?? meta.permissionScope) stored.permissionScope = raw.permissionScope ?? meta.permissionScope;
      if (raw.hlc ?? meta.hlc) stored.hlc = raw.hlc ?? meta.hlc;
      if (raw.sensitivity !== undefined) stored.sensitivity = raw.sensitivity;
      if (raw.dataFlow !== undefined) stored.dataFlow = raw.dataFlow;
      if (raw.isUntrustedExternal !== undefined) stored.isUntrustedExternal = raw.isUntrustedExternal;

      // Find merge target: by itemId, or same surface appId+title on same node.
      let targetKey: string | undefined = this.items.has(itemId) ? itemId : undefined;
      if (!targetKey && !isVault && (stored.surface.appId || stored.surface.title)) {
        for (const existing of this.items.values()) {
          if (
            existing.nodeId === stored.nodeId &&
            existing.surface.appId === stored.surface.appId &&
            existing.surface.title === stored.surface.title
          ) {
            targetKey = existing.itemId;
            break;
          }
        }
      }

      if (targetKey && targetKey !== itemId) {
        // Keep existing identity so downstream dedup remains stable.
        stored.itemId = targetKey;
        this.items.set(targetKey, stored);
      } else {
        if (!this.items.has(stored.itemId)) this.itemOrder.push(stored.itemId);
        this.items.set(stored.itemId, stored);
      }
      touched.push(this.sanitizeOut(this.items.get(stored.itemId)!));
    }

    if (touched.length > 0) {
      this.onChange?.(this.querySituation());
    }
    return touched;
  }

  private extractRawItems(event: unknown): Array<Partial<LiveSituationItem> & { surface: LiveSituationItem['surface'] }> {
    if (!event) return [];
    if (Array.isArray(event)) return event as Array<Partial<LiveSituationItem> & { surface: LiveSituationItem['surface'] }>;
    if (typeof event !== 'object') return [];
    const obj = event as Record<string, unknown>;
    if (Array.isArray(obj.items)) {
      return obj.items as Array<Partial<LiveSituationItem> & { surface: LiveSituationItem['surface'] }>;
    }
    if (obj.data !== undefined && (Array.isArray(obj.data) || (typeof obj.data === 'object' && obj.data !== null && 'surface' in (obj.data as object)))) {
      return this.extractRawItems(obj.data);
    }
    if (obj.surface && typeof obj.surface === 'object') {
      return [obj as unknown as Partial<LiveSituationItem> & { surface: LiveSituationItem['surface'] }];
    }
    return [];
  }

  /** Mark expired items stale (lightweight timer body). */
  sweep(): number {
    const now = this.nowFn();
    let marked = 0;
    for (const item of this.items.values()) {
      const expired = Date.parse(item.expiresAt) <= now;
      if (expired && !item.stale) {
        item.stale = true;
        marked++;
      }
    }
    return marked;
  }

  querySituation(opts?: SituationQueryOptions): LiveSituationItem[];
  querySituation(anchorIds?: string[], maxAgeMs?: number): LiveSituationItem[];
  querySituation(optsOrAnchors?: SituationQueryOptions | string[], maxAgeMs?: number): LiveSituationItem[] {
    const opts: SituationQueryOptions = Array.isArray(optsOrAnchors)
      ? { anchorIds: optsOrAnchors, maxAgeMs }
      : (optsOrAnchors ?? {});
    const now = this.nowFn();
    const out: LiveSituationItem[] = [];
    for (const id of this.itemOrder) {
      const item = this.items.get(id);
      if (!item) continue;
      const expired = Date.parse(item.expiresAt) <= now;
      const tooOld =
        opts.maxAgeMs !== undefined &&
        (Number.isNaN(Date.parse(item.collectedAt)) || now - Date.parse(item.collectedAt) > opts.maxAgeMs);
      if ((expired || tooOld) && !opts.includeStale) continue;
      if (opts.anchorIds && opts.anchorIds.length > 0) {
        if (!item.anchorIds.some((a) => opts.anchorIds!.includes(a))) continue;
      }
      const snapshot = this.sanitizeOut(item);
      if (expired || tooOld) snapshot.stale = true;
      out.push(snapshot);
    }
    return out;
  }

  /** Convert current live situation into env_live candidates (vault window strictly redacted). */
  toEnvCandidates(opts?: SituationQueryOptions): CandidateItem[] {
    const items = this.querySituation(opts);
    return items.map((item) => {
      const isVault =
        (item.surface && item.surface.appId === VAULT_APP_ID) ||
        (item.excerpt === VAULT_EXCERPT && item.dataRef === undefined && item.surface === undefined);
      if (isVault) {
        return {
          slot: 'env_live',
          ref: `live://${item.itemId}`,
          fullText: VAULT_EXCERPT,
          summaryText: VAULT_EXCERPT,
          sourceKind: 'env_live',
          priorityScore: 70,
          collectedAt: item.collectedAt,
        };
      }
      const titlePart = item.surface?.title ? `：${item.surface.title}` : '';
      const body = item.excerpt ?? (item.dataRef ? `引用 ${item.dataRef}` : '');
      const fullText = `当前环境[${item.surface?.kind ?? 'window'}${titlePart}] ${body}`.trim();
      const isSelection = item.surface?.kind === 'selection';
      return {
        slot: 'env_live',
        ref: item.dataRef ? `${item.dataRef}#${item.itemId}` : `live://${item.itemId}`,
        fullText,
        summaryText: body || fullText,
        sourceKind: item.surface?.appId ? `env:${item.surface.appId}` : 'env_live',
        priorityScore: isSelection ? 95 : 60,
        collectedAt: item.collectedAt,
        stale: item.stale ?? false,
        ...(item.sensitivity !== undefined ? { sensitivity: item.sensitivity } : {}),
        ...(item.dataFlow !== undefined ? { dataFlow: item.dataFlow } : {}),
        ...(item.isUntrustedExternal !== undefined ? { isUntrustedExternal: item.isUntrustedExternal } : {}),
        anchorIds: item.anchorIds,
      };
    });
  }

  /** Whether an item is the credential vault summary. */
  isVaultItem(item: Partial<LiveSituationItem>): boolean {
    return item.surface?.appId === VAULT_APP_ID || item.excerpt === VAULT_EXCERPT;
  }

  private sanitizeOut(item: LiveSituationItem): LiveSituationItem {
    if (item.surface.appId === VAULT_APP_ID) {
      // Strictly only { itemId, excerpt: '凭据输入窗口打开中' } — no title/dataRef/scope leaks.
      return { itemId: item.itemId, excerpt: VAULT_EXCERPT } as unknown as LiveSituationItem;
    }
    return {
      ...item,
      surface: { ...item.surface },
      anchorIds: [...item.anchorIds],
      stale: item.stale ?? Date.parse(item.expiresAt) <= this.nowFn(),
    };
  }

  clearSituation(): void {
    this.items.clear();
    this.itemOrder.length = 0;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer) clearInterval(this.timer);
  }

  close(): void {
    this.dispose();
  }
}
