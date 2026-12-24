/**
 * SearchCore — v1.3 §4.1 Search Core：跨源检索编排、去重与 RRF 排序、实时过滤。不写爬虫。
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
}

function sha(s: string): string {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

function normalizeUrl(u: string): string {
  try { const url = new URL(u); return url.toString().toLowerCase().replace(/\/$/, ''); } catch { return u.trim().toLowerCase(); }
}

export class SearchCore {
  private dataCore?: any;
  private memory?: any;
  private connectorSearch: Array<{ sourceId: string; search: (q: string, opts?: any) => Promise<any[]> }>;
  private timeoutMs: number;

  constructor(opts: { dataCore?: any; memory?: any; connectorSearch?: Array<{ sourceId: string; search: (q: string, opts?: any) => Promise<any[]> }>; timeoutMs?: number } = {}) {
    this.dataCore = opts.dataCore;
    this.memory = opts.memory;
    this.connectorSearch = opts.connectorSearch || [];
    this.timeoutMs = opts.timeoutMs ?? 2000;
  }

  private async withTimeout<T>(p: Promise<T>, label: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeoutP = new Promise<never>((_, rej) => {
      timer = setTimeout(() => rej(new Error(`${label} timed out`)), this.timeoutMs);
      timer.unref?.();
    });
    try { return await Promise.race([p, timeoutP]); } finally { if (timer) clearTimeout(timer); }
  }

  async search(opts: {
    query: string;
    sources?: Array<'knowledge' | 'memory' | 'connector'>;
    limit?: number;
    caller?: unknown;
    allowedPurposes?: string[];
  }): Promise<{ results: UnifiedSearchResult[]; sourcesQueried: string[]; failedSources: Array<{ source: string; reason: string }>; tookMs: number }> {
    const t0 = Date.now();
    const sources = opts.sources || (['knowledge', 'memory', ...(this.connectorSearch.length ? ['connector'] : [])] as Array<'knowledge' | 'memory' | 'connector'>);
    const channels: Array<{ source: UnifiedSearchResult['source']; list: UnifiedSearchResult[] }> = [];
    const failedSources: Array<{ source: string; reason: string }> = [];

    const tasks: Array<Promise<void>> = [];
    if (sources.includes('knowledge') && this.dataCore?.search) {
      tasks.push(this.withTimeout(Promise.resolve(this.dataCore.search({ query: opts.query, caller: opts.caller, limit: 50 })), 'knowledge')
        .then(res => {
          const arr = Array.isArray(res) ? res : (res?.results || res?.items || []);
          channels.push({
            source: 'knowledge',
            list: arr.map((r: any, i: number) => ({
              id: `k:${r.objectId || r.ref || i}:${r.versionId || ''}`,
              source: 'knowledge',
              ref: r.ref || r.objectRef || (r.objectId ? `pig://${r.namespace || 'knowledge'}/${r.objectId}` : String(r.id || i)),
              title: r.title || r.logicalPath || r.objectId || 'knowledge item',
              snippet: r.snippet || r.text || r.body || '',
              score: r.score ?? 1,
              versionId: r.versionId || r.headVersionId,
              metadata: { objectId: r.objectId, namespace: r.namespace },
            })),
          });
        })
        .catch(e => { failedSources.push({ source: 'knowledge', reason: String(e?.message || e) }); }));
    }
    if (sources.includes('memory') && this.memory?.query) {
      tasks.push(this.withTimeout(this.memory.query({ text: opts.query, limit: 50, caller: opts.caller, allowedPurpose: opts.allowedPurposes?.[0] }), 'memory')
        .then(arr => {
          channels.push({
            source: 'memory',
            list: (Array.isArray(arr) ? arr : []).map((m: any) => ({
              id: `m:${m.memoryId}`,
              source: 'memory',
              ref: m.objectRef || `pig://memories/memory/${m.memoryId}@v${m.rev ?? 1}`,
              title: m.summary || m.body.slice(0, 40),
              snippet: m.body,
              score: m.score ?? 1,
              metadata: { memoryId: m.memoryId, maturity: m.maturity, label: m.maturity === 'provisional' ? '[未确认假设]' : undefined },
            })),
          });
        })
        .catch(e => { failedSources.push({ source: 'memory', reason: String(e?.message || e) }); }));
    }
    if (sources.includes('connector')) {
      for (const cs of this.connectorSearch) {
        tasks.push(this.withTimeout(cs.search(opts.query, { limit: 20 }), cs.sourceId)
          .then(list => {
            channels.push({
              source: 'connector',
              list: (Array.isArray(list) ? list : []).map((r: any, i: number) => ({
                id: `c:${cs.sourceId}:${r.id || r.url || i}`,
                source: 'connector',
                ref: r.url || r.ref || String(r.id || i),
                title: r.title || r.name || 'connector result',
                snippet: r.snippet || r.summary || '',
                score: r.score ?? 1,
                metadata: { connectorId: cs.sourceId, untrustedContent: true },
              })),
            });
          })
          .catch(e => { failedSources.push({ source: cs.sourceId, reason: String(e?.message || e) }); }));
      }
    }

    await Promise.all(tasks);

    // 跨源去重合并（按 objectId / URL / 规范化内容指纹多别名键映射到同一条目），RRF 累加合并来源
    const merged = new Map<string, UnifiedSearchResult & { _rrf: number }>();
    const aliasMap = new Map<string, UnifiedSearchResult & { _rrf: number }>();
    for (const ch of channels) {
      ch.list.forEach((item, idx) => {
        const keys = [`txt:${sha((item.title + '|' + item.snippet.slice(0, 80)).replace(/\s+/g, '').toLowerCase())}`];
        if (item.metadata?.objectId) keys.push(`obj:${item.metadata.objectId}`);
        if (/^https?:\/\//.test(item.ref)) keys.push(`url:${normalizeUrl(item.ref)}`);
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
      .slice(0, opts.limit ?? 20)
      .map(({ _rrf, ...rest }) => ({ ...rest, score: Number(_rrf.toFixed(6)) }));

    return { results, sourcesQueried: channels.map(c => c.source), failedSources, tookMs: Date.now() - t0 };
  }
}
