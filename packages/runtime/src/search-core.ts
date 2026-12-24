/**
 * SearchCore — v1.3 §4.1 Search Core：跨源检索编排、去重与 RRF 排序、实时过滤。不写爬虫。
 *
 * 排序与打分说明（deliveryClass: official_core）：
 * - 内部使用标准 Reciprocal Rank Fusion：rrf = Σ 1 / (60 + rank)，rank 从 1 开始，跨源重复条目累加。
 * - 原始 RRF 值保留在 `metadata.rrfScore`（同时镜像到 `meta.rrfScore`）。
 * - 对外 `score` 为单调递增的归一化分：`1 - exp(-rrf * 61)`（单源第 1 名约 0.632，多源命中更接近 1，范围 (0, 1)）。
 */
import crypto from 'node:crypto';

export interface UnifiedSearchResult {
  id: string;
  source: 'knowledge' | 'memory' | 'connector';
  ref: string;
  title: string;
  snippet: string;
  score: number;
  versionId?: string;
  alsoFrom?: string[];
  metadata?: Record<string, unknown>;
  meta?: Record<string, unknown>;
}

export interface SearchConnectorChannel {
  sourceId: string;
  search: (q: string, opts?: any) => Promise<any>;
}

/** 轻量启发式同义词/中英映射小表（非模型语义扩展，标注 heuristic）。 */
const QUERY_SYNONYMS: Record<string, string[]> = {
  'cold atom': ['冷原子', 'cold atoms'],
  '冷原子': ['cold atom', 'cold atoms'],
  physics: ['物理'],
  物理: ['physics'],
  math: ['数学', 'mathematics'],
  数学: ['math', 'mathematics'],
  schedule: ['课表', '课程表', '课程'],
  课表: ['schedule', '课程表', '课程'],
  课程: ['course', '课表'],
  homework: ['作业', 'assignment'],
  作业: ['homework', 'assignment'],
  assignment: ['作业', '作业布置'],
  exam: ['考试'],
  考试: ['exam'],
  library: ['图书馆'],
  图书馆: ['library'],
  note: ['笔记', 'notes'],
  笔记: ['note', 'notes'],
  deadline: ['截止', 'ddl'],
  ddl: ['deadline', '截止'],
  lecture: ['讲座'],
  讲座: ['lecture'],
  cs: ['计算机', 'computer science'],
};

export function expandQueryHeuristic(query: string): { expandedQuery: string; addedTerms: string[] } {
  const q = query.trim();
  const lower = q.toLowerCase();
  const added = new Set<string>();
  for (const [key, values] of Object.entries(QUERY_SYNONYMS)) {
    if (lower.includes(key.toLowerCase())) {
      for (const v of values) {
        if (!lower.includes(v.toLowerCase())) added.add(v);
      }
    }
  }
  const addedTerms = Array.from(added);
  return {
    expandedQuery: addedTerms.length > 0 ? `${q} ${addedTerms.join(' ')}` : q,
    addedTerms,
  };
}

function sha(s: string): string {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

function normalizeUrl(u: string): string {
  try {
    const url = new URL(u);
    url.protocol = url.protocol.toLowerCase();
    url.hostname = url.hostname.toLowerCase();
    url.hash = '';
    for (const key of Array.from(url.searchParams.keys())) {
      if (/^utm_/i.test(key) || /^(fbclid|gclid)$/i.test(key)) url.searchParams.delete(key);
    }
    url.pathname = url.pathname.replace(/\/+$/, '');
    return url.toString().replace(/\/$/, '');
  } catch {
    return u.trim().toLowerCase().replace(/\/$/, '');
  }
}

function asArrayPayload(list: any): any[] {
  if (Array.isArray(list)) return list;
  if (list && typeof list === 'object') {
    if ('ok' in list && list.ok === false) {
      const err: any = new Error(list.error?.code || 'connector search failed');
      throw err;
    }
    const out = list.output !== undefined ? list.output : list;
    if (Array.isArray(out)) return out;
    if (out && typeof out === 'object') {
      for (const k of ['items', 'results', 'courses', 'events', 'records']) {
        if (Array.isArray(out[k])) return out[k];
      }
    }
  }
  return [];
}

export class SearchCore {
  private dataCore?: any;
  private memory?: any;
  private connectorSearch: SearchConnectorChannel[];
  private timeoutMs: number;
  private queryExpand: boolean;
  private defaultLimit: number;
  readonly deliveryClass = 'official_core';

  constructor(opts: {
    dataCore?: any;
    memory?: any;
    connectorSearch?: SearchConnectorChannel[];
    connectorManager?: any;
    timeoutMs?: number;
    queryExpand?: boolean;
    defaultLimit?: number;
  } = {}) {
    this.dataCore = opts.dataCore;
    this.memory = opts.memory;
    this.timeoutMs = opts.timeoutMs ?? 2000;
    this.queryExpand = Boolean(opts.queryExpand);
    this.defaultLimit = opts.defaultLimit ?? 20;

    const explicit = Array.isArray(opts.connectorSearch) ? opts.connectorSearch : [];
    const channels = [...explicit];
    const knownIds = new Set(channels.map((c) => c.sourceId));
    const cm = opts.connectorManager;
    if (cm && typeof cm.listConnectors === 'function' && typeof cm.executeOp === 'function') {
      let specs: any[] = [];
      try {
        specs = cm.listConnectors() || [];
      } catch {
        specs = [];
      }
      for (const spec of specs) {
        const cid = spec?.connectorId;
        if (!cid || knownIds.has(cid)) continue;
        const ops = Array.isArray(spec.operations) ? spec.operations : [];
        if (!ops.some((o: any) => o?.opId === 'search')) continue;
        knownIds.add(cid);
        channels.push({
          sourceId: cid,
          search: async (q: string, sOpts?: any) => {
            const r = await cm.executeOp(
              cid,
              'search',
              { query: q, limit: sOpts?.limit ?? 20 },
              sOpts?.signal ? { signal: sOpts.signal } : undefined,
            );
            return asArrayPayload(r);
          },
        });
      }
    }
    this.connectorSearch = channels;
  }

  private async withTimeout<T>(p: Promise<T>, label: string, onTimeout?: () => void): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    // Ensure losing promise never becomes an unhandled rejection.
    void p.catch(() => {});
    const timeoutP = new Promise<never>((_, rej) => {
      timer = setTimeout(() => {
        try { onTimeout?.(); } catch { /* ignore abort errors */ }
        rej(new Error(`${label} timed out`));
      }, this.timeoutMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([p, timeoutP]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Incremental runtime configuration; defaults match original values. */
  configure(opts: { sourceTimeoutMs?: number; defaultLimit?: number; queryExpandDefault?: boolean } = {}): void {
    if (typeof opts.sourceTimeoutMs === 'number' && Number.isFinite(opts.sourceTimeoutMs) && opts.sourceTimeoutMs > 0) {
      this.timeoutMs = opts.sourceTimeoutMs;
    }
    if (typeof opts.defaultLimit === 'number' && Number.isFinite(opts.defaultLimit) && opts.defaultLimit > 0) {
      this.defaultLimit = Math.floor(opts.defaultLimit);
    }
    if (typeof opts.queryExpandDefault === 'boolean') {
      this.queryExpand = opts.queryExpandDefault;
    }
  }

  getSettings(): { sourceTimeoutMs: number; defaultLimit: number; queryExpandDefault: boolean } {
    return { sourceTimeoutMs: this.timeoutMs, defaultLimit: this.defaultLimit, queryExpandDefault: this.queryExpand };
  }

  async search(opts: {
    query: string;
    sources?: Array<'knowledge' | 'memory' | 'connector'>;
    limit?: number;
    caller?: unknown;
    allowedPurposes?: string[];
    queryExpand?: boolean;
  }): Promise<{
    results: UnifiedSearchResult[];
    sourcesQueried: string[];
    failedSources: Array<{ source: string; reason: string }>;
    tookMs: number;
    expandedQuery?: string;
    deliveryClass?: string;
  }> {
    const t0 = Date.now();
    const doExpand = opts.queryExpand ?? this.queryExpand;
    const expansion = doExpand ? expandQueryHeuristic(opts.query) : { expandedQuery: opts.query, addedTerms: [] };
    const effectiveQuery = expansion.expandedQuery;

    const sources = opts.sources || (['knowledge', 'memory', ...(this.connectorSearch.length ? ['connector'] : [])] as Array<'knowledge' | 'memory' | 'connector'>);
    const channels: Array<{ source: UnifiedSearchResult['source']; list: UnifiedSearchResult[] }> = [];
    const failedSources: Array<{ source: string; reason: string }> = [];

    const tasks: Array<Promise<void>> = [];
    if (sources.includes('knowledge') && this.dataCore?.search) {
      const ac = new AbortController();
      tasks.push(this.withTimeout(
        Promise.resolve(this.dataCore.search({ query: effectiveQuery, caller: opts.caller, limit: 50, signal: ac.signal })),
        'knowledge',
        () => ac.abort(),
      )
        .then(res => {
          const arr = Array.isArray(res) ? res : (res?.results || res?.items || []);
          channels.push({
            source: 'knowledge',
            list: arr.map((r: any, i: number) => ({
              id: `k:${r.objectId || r.ref || i}:${r.versionId || ''}`,
              source: 'knowledge',
              ref: r.ref || r.objectRef || (r.objectId ? `pig://${r.namespace || 'knowledge'}/${r.objectId}` : String(r.id || i)),
              title: String(r.title || r.logicalPath || r.objectId || 'knowledge item'),
              snippet: String(r.snippet || r.text || r.body || ''),
              score: typeof r.score === 'number' ? r.score : 1,
              versionId: r.versionId || r.headVersionId,
              metadata: { objectId: r.objectId, namespace: r.namespace },
            })),
          });
        })
        .catch(e => { failedSources.push({ source: 'knowledge', reason: String(e?.message || e) }); }));
    }
    if (sources.includes('memory') && this.memory?.query) {
      const ac = new AbortController();
      tasks.push(this.withTimeout(
        this.memory.query({
          text: effectiveQuery,
          limit: 50,
          caller: opts.caller,
          allowedPurpose: opts.allowedPurposes?.[0],
          signal: ac.signal,
        }),
        'memory',
        () => ac.abort(),
      )
        .then(res => {
          const anyRes: any = res;
          const arr = Array.isArray(anyRes) ? anyRes : (anyRes?.items || anyRes?.results || []);
          channels.push({
            source: 'memory',
            list: arr.map((m: any) => {
              const body = String(m.body ?? m.summary ?? '');
              return {
                id: `m:${m.memoryId}`,
                source: 'memory' as const,
                ref: m.objectRef || `pig://memories/memory/${m.memoryId}@v${m.rev ?? 1}`,
                title: String(m.summary || body.slice(0, 40) || 'memory'),
                snippet: body,
                score: typeof m.score === 'number' ? m.score : 1,
                metadata: { memoryId: m.memoryId, maturity: m.maturity, label: m.maturity === 'provisional' ? '[未确认假设]' : undefined },
              };
            }),
          });
        })
        .catch(e => { failedSources.push({ source: 'memory', reason: String(e?.message || e) }); }));
    }
    if (sources.includes('connector')) {
      for (const cs of this.connectorSearch) {
        const ac = new AbortController();
        tasks.push(this.withTimeout(
          Promise.resolve(cs.search(effectiveQuery, { limit: 20, signal: ac.signal, timeoutMs: this.timeoutMs })),
          cs.sourceId,
          () => ac.abort(),
        )
          .then(listRaw => {
            const list = asArrayPayload(listRaw);
            channels.push({
              source: 'connector',
              list: list.map((r: any, i: number) => ({
                id: `c:${cs.sourceId}:${r.id || r.path || r.url || r.ref || i}`,
                source: 'connector',
                ref: r.url || r.ref || r.path || String(r.id || i),
                title: String(r.title || r.name || 'connector result'),
                snippet: String(r.snippet || r.summary || r.text || ''),
                score: typeof r.score === 'number' ? r.score : 1,
                metadata: { connectorId: cs.sourceId, untrustedContent: true, ...(r.path ? { path: r.path } : {}) },
              })),
            });
          })
          .catch(e => { failedSources.push({ source: cs.sourceId, reason: String(e?.message || e) }); }));
      }
    }

    await Promise.all(tasks);

    // 跨源去重合并（objectId / 规范化 URL / 标题+内容规范化指纹多别名映射到同一条目），RRF 累加合并来源
    const merged = new Map<string, UnifiedSearchResult & { _rrf: number }>();
    const aliasMap = new Map<string, UnifiedSearchResult & { _rrf: number }>();
    for (const ch of channels) {
      ch.list.forEach((item, idx) => {
        const keys = [`txt:${sha((item.title + '|' + item.snippet.slice(0, 80)).replace(/\s+/g, '').toLowerCase())}`];
        if (item.metadata?.objectId) keys.push(`obj:${item.metadata.objectId}`);
        if (/^https?:\/\//i.test(item.ref)) keys.push(`url:${normalizeUrl(item.ref)}`);
        const existing = keys.map(k => aliasMap.get(k)).find(Boolean);
        const rrf = 1 / (60 + idx + 1);
        if (existing) {
          existing._rrf += rrf;
          existing.score = existing._rrf;
          const from = existing.source as string;
          const others = new Set([...(existing.alsoFrom || [])]);
          if (from !== ch.source) others.add(ch.source);
          for (const a of (existing.alsoFrom || [])) others.add(a);
          existing.alsoFrom = Array.from(others);
          for (const k of keys) aliasMap.set(k, existing);
        } else {
          const entry = { ...item, score: rrf, _rrf: rrf };
          merged.set(keys[0], entry);
          for (const k of keys) aliasMap.set(k, entry);
        }
      });
    }
    const results = Array.from(merged.values())
      .sort((a, b) => b._rrf - a._rrf)
      .slice(0, opts.limit ?? this.defaultLimit)
      .map(({ _rrf, ...rest }) => {
        const normalizedScore = 1 - Math.exp(-_rrf * 61);
        return {
          ...rest,
          score: Number(normalizedScore.toFixed(6)),
          metadata: { ...(rest.metadata ?? {}), rrfScore: Number(_rrf.toFixed(8)) },
          meta: { ...(rest.meta ?? {}), rrfScore: Number(_rrf.toFixed(8)) },
        };
      });

    return {
      results,
      sourcesQueried: channels.map(c => c.source),
      failedSources,
      tookMs: Date.now() - t0,
      ...(doExpand ? { expandedQuery: expansion.expandedQuery } : {}),
      deliveryClass: 'official_core',
    };
  }
}
