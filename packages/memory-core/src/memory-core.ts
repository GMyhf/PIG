import { PigException } from '@pig/contract';
import {
  HlcClock,
  buildFtsQuery,
  canonicalJsonStringify,
  tokenizeForFts,
} from '@pig/storage';
import type { SqliteDb } from '@pig/storage';
import { genId } from './id.js';
import { MEMORY_MIGRATIONS } from './migrations.js';
import type {
  EntityRecord,
  FeedbackInput,
  GraphQuery,
  GraphQueryResult,
  Maturity,
  MemoryDiff,
  MemoryEdge,
  MemoryItem,
  MemoryKind,
  MemoryOpRecord,
  MemoryProvenance,
  MemoryStatus,
  Polarity,
  ProposeCandidate,
  ProposeContext,
  ProposeResult,
  QueryInput,
  ScoredMemoryItem,
  Sensitivity,
  SkillIndexCard,
  SourceKind,
  SuppressionRule,
} from './types.js';
import {
  DORMANT_THRESHOLD,
  HALF_LIFE_DAYS,
  FUNCTIONAL_PREDICATES,
  ITEM_COLUMNS,
  MEMORY_KINDS,
  PROVISIONAL_DISCOUNT,
  SENSITIVE_NAMESPACE_RE,
  SOURCE_PRIORITY,
  SOURCE_KINDS,
  compareHlc,
  computeDecay,
  cosine,
  decodeVector,
  hashHex,
  isBlacklistedCandidate,
  jaccard,
  normalizeEdge,
  normalizeText,
  patternKeyFor,
  rowToEdge,
  rowToItem,
  safeJsonParse,
  sameObjectValue,
  textTokens,
  utcDay,
  valueKeyOfEdge,
} from './util.js';
import type { NormalizedEdge } from './util.js';

type MinimalHlc = { now(): string; observe?: (remote: string) => string };

export function renderMemoryBlock(item: MemoryItem): string {
  if (item.maturity === 'provisional') {
    const time = item.recordedAt || item.validFrom;
    return `[未确认假设] ${item.body}（来源：${item.sourceKind}，置信度：${item.confidence}，时间：${time}）`;
  }
  if (item.maturity === 'contested') {
    return `[冲突待裁决] ${item.body}`;
  }
  return item.body;
}

function clamp01(n: unknown, fallback: number): number {
  const v = Number(n);
  if (!Number.isFinite(v)) return fallback;
  return Math.min(1, Math.max(0, v));
}

function uniq<T>(arr: T[]): T[] {
  return [...new Set(arr.filter((x) => x !== undefined && x !== null))];
}

export class MemoryCore {
  readonly db: SqliteDb;
  private readonly raw: any;
  readonly nodeId: string;
  private readonly hlc: MinimalHlc;
  private readonly embedder?: (texts: string[]) => Promise<Float32Array[]>;
  private readonly embeddingModelIdOpt?: string;
  private readonly aclCheck?: (caller: any, item: any) => boolean | Promise<boolean>;
  private readonly logger?: any;
  provisionalDiscount: number = PROVISIONAL_DISCOUNT;
  preferenceHalfLifeDays: number = HALF_LIFE_DAYS.provisionalPreference;
  experienceHalfLifeDays: number = HALF_LIFE_DAYS.experience;
  defaultQueryLimit = 20;

  readonly skill: {
    listCandidates: (q?: { keywords?: string[]; contextSummary?: string; tags?: string[]; limit?: number } | string) => Array<SkillIndexCard & { score?: number }>;
    recordIndexCard: (card: SkillIndexCard) => SkillIndexCard;
    recordOutcome: (skillId: string, ok: boolean) => SkillIndexCard | null;
  };

  constructor(opts: {
    db: SqliteDb;
    nodeId?: string;
    hlc?: HlcClock;
    embedder?: (texts: string[]) => Promise<Float32Array[]>;
    embeddingModelId?: string;
    aclCheck?: (caller: any, item: any) => boolean | Promise<boolean>;
    logger?: any;
  }) {
    this.db = opts.db;
    this.raw = (opts.db as any).raw;
    this.nodeId = opts.nodeId ?? 'node_local';
    this.hlc = (opts.hlc as MinimalHlc) ?? new HlcClock(this.nodeId);
    this.embedder = opts.embedder;
    this.embeddingModelIdOpt = opts.embeddingModelId;
    this.aclCheck = opts.aclCheck;
    this.logger = opts.logger;
    this.db.migrate(MEMORY_MIGRATIONS);
    this.db.tx(() => {
      if (this.embeddingModelIdOpt) {
        this.kvSet('embeddingModelId', this.embeddingModelIdOpt);
      } else if (!this.kvGet('embeddingModelId')) {
        this.kvSet('embeddingModelId', 'default');
      }
    });
    this.skill = {
      listCandidates: (q) => this.skillListCandidates(q),
      recordIndexCard: (c) => this.recordSkillIndexCard(c),
      recordOutcome: (id, ok) => this.recordSkillOutcome(id, ok),
    };
  }

  get embeddingModelId(): string {
    return this.embeddingModelIdOpt ?? this.kvGet('embeddingModelId') ?? 'default';
  }

  /** Incremental runtime tuning; defaults match the historical hardcoded constants. */
  configure(opts: {
    provisionalDiscount?: number;
    preferenceHalfLifeDays?: number;
    experienceHalfLifeDays?: number;
    defaultQueryLimit?: number;
  } = {}): void {
    if (typeof opts.provisionalDiscount === 'number' && Number.isFinite(opts.provisionalDiscount)) {
      this.provisionalDiscount = opts.provisionalDiscount;
    }
    if (typeof opts.preferenceHalfLifeDays === 'number' && Number.isFinite(opts.preferenceHalfLifeDays) && opts.preferenceHalfLifeDays > 0) {
      this.preferenceHalfLifeDays = opts.preferenceHalfLifeDays;
    }
    if (typeof opts.experienceHalfLifeDays === 'number' && Number.isFinite(opts.experienceHalfLifeDays) && opts.experienceHalfLifeDays > 0) {
      this.experienceHalfLifeDays = opts.experienceHalfLifeDays;
    }
    if (typeof opts.defaultQueryLimit === 'number' && Number.isFinite(opts.defaultQueryLimit) && opts.defaultQueryLimit > 0) {
      this.defaultQueryLimit = Math.floor(opts.defaultQueryLimit);
    }
  }

  private discountForMaturity(maturity: string): number {
    return maturity === 'provisional' ? this.provisionalDiscount : 1;
  }

  private decayForItem(kind: string, maturity: string, lastReinforcedAt: string, nowMs: number): number {
    if (kind !== 'preference' && kind !== 'experience') return computeDecay(kind, maturity, lastReinforcedAt, nowMs);
    const halfLife = kind === 'preference'
      ? (maturity === 'provisional' ? this.preferenceHalfLifeDays : HALF_LIFE_DAYS.confirmedPreference)
      : this.experienceHalfLifeDays;
    if (!Number.isFinite(halfLife) || halfLife <= 0) return 1;
    const ts = Date.parse(lastReinforcedAt);
    if (!Number.isFinite(ts)) return 1;
    const ageDays = Math.max(0, (nowMs - ts) / 86_400_000);
    return Math.pow(0.5, ageDays / halfLife);
  }

  private kvGet(key: string): string | null {
    const row = this.raw.prepare('SELECT value FROM kv_meta WHERE key=?').get(key) as any;
    return row ? String(row.value) : null;
  }

  private kvSet(key: string, value: string): void {
    this.raw
      .prepare('INSERT INTO kv_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(key, value);
  }

  private nextHlc(remoteHlc?: string): string {
    if (remoteHlc) {
      try {
        this.hlc.observe?.(remoteHlc);
      } catch {
        // ignore observe failure
      }
    }
    return this.hlc.now();
  }

  // ---------------------------------------------------------------------------
  // Row helpers
  // ---------------------------------------------------------------------------

  getItem(memoryId: string): MemoryItem | null {
    const row = this.raw.prepare('SELECT * FROM memory_items WHERE memory_id=?').get(memoryId);
    return row ? rowToItem(row) : null;
  }

  getEdge(memoryId: string): MemoryEdge | null {
    const row = this.raw.prepare('SELECT * FROM memory_edges WHERE memory_id=?').get(memoryId);
    return row ? rowToEdge(row) : null;
  }

  private insertItemRow(item: MemoryItem): void {
    const placeholders = ITEM_COLUMNS.map(() => '?').join(', ');
    const values = [
      item.memoryId,
      item.namespace,
      item.kind,
      item.subjectType,
      item.subjectId,
      item.body,
      item.summary ?? null,
      item.maturity,
      item.status,
      item.sourceKind,
      item.confidence,
      item.validFrom,
      item.validTo ?? null,
      item.recordedAt,
      item.lastReinforcedAt,
      JSON.stringify(item.supersedes ?? []),
      item.conflictGroupId ?? null,
      item.sensitivity,
      item.scopeNamespace,
      item.rev,
      item.hlc,
      JSON.stringify(item.attrs ?? {}),
      JSON.stringify(item.provenance ?? {}),
      JSON.stringify(item.allowedPurposes ?? []),
    ];
    this.raw
      .prepare(`INSERT INTO memory_items (${ITEM_COLUMNS.join(', ')}) VALUES (${placeholders})`)
      .run(...values);
  }

  private updateItemRow(item: MemoryItem): void {
    this.raw
      .prepare(
        `UPDATE memory_items SET
          namespace=?, kind=?, subject_type=?, subject_id=?, body=?, summary=?, maturity=?, status=?, source_kind=?,
          confidence=?, valid_from=?, valid_to=?, recorded_at=?, last_reinforced_at=?, supersedes_json=?,
          conflict_group_id=?, sensitivity=?, scope_namespace=?, rev=?, hlc=?, attrs_json=?, provenance_json=?, allowed_purposes_json=?
        WHERE memory_id=?`,
      )
      .run(
        item.namespace,
        item.kind,
        item.subjectType,
        item.subjectId,
        item.body,
        item.summary ?? null,
        item.maturity,
        item.status,
        item.sourceKind,
        item.confidence,
        item.validFrom,
        item.validTo ?? null,
        item.recordedAt,
        item.lastReinforcedAt,
        JSON.stringify(item.supersedes ?? []),
        item.conflictGroupId ?? null,
        item.sensitivity,
        item.scopeNamespace,
        item.rev,
        item.hlc,
        JSON.stringify(item.attrs ?? {}),
        JSON.stringify(item.provenance ?? {}),
        JSON.stringify(item.allowedPurposes ?? []),
        item.memoryId,
      );
  }

  private upsertEdge(edge: MemoryEdge): void {
    this.raw
      .prepare(
        `INSERT INTO memory_edges (memory_id, subject_entity_id, predicate, object_entity_id, object_literal, polarity, qualifiers_json, strength)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(memory_id) DO UPDATE SET
           subject_entity_id=excluded.subject_entity_id,
           predicate=excluded.predicate,
           object_entity_id=excluded.object_entity_id,
           object_literal=excluded.object_literal,
           polarity=excluded.polarity,
           qualifiers_json=excluded.qualifiers_json,
           strength=excluded.strength`,
      )
      .run(
        edge.memoryId,
        edge.subjectEntityId,
        edge.predicate,
        edge.objectEntityId ?? null,
        edge.objectLiteral ?? null,
        edge.polarity ?? 'positive',
        edge.qualifiersJson ?? (edge.qualifiers ? JSON.stringify(edge.qualifiers) : null),
        edge.strength ?? null,
      );
  }

  private syncFts(memoryId: string, body: string, tombstoned = false): void {
    this.raw.prepare('DELETE FROM memory_fts WHERE memory_id=?').run(memoryId);
    if (!tombstoned) {
      this.raw.prepare('INSERT INTO memory_fts (memory_id, tokenized) VALUES (?, ?)').run(memoryId, tokenizeForFts(body));
    }
  }

  private upsertVector(memoryId: string, vec: Float32Array, rev: number): void {
    const buf = Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
    this.raw
      .prepare(
        `INSERT INTO memory_vectors (memory_id, model_id, dim, vec, rev) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(memory_id) DO UPDATE SET model_id=excluded.model_id, dim=excluded.dim, vec=excluded.vec, rev=excluded.rev`,
      )
      .run(memoryId, this.embeddingModelId, vec.length, buf, rev);
  }

  private latestOpIdForMemory(memoryId: string): string | null {
    const row = this.raw.prepare('SELECT op_id FROM memory_ops WHERE memory_id=? ORDER BY seq DESC LIMIT 1').get(memoryId) as any;
    return row ? String(row.op_id) : null;
  }

  private writeOp(args: {
    batchId: string | null;
    memoryId: string;
    opType: string;
    payload: Record<string, unknown>;
    causalDeps?: string[];
    opId?: string;
    hlc?: string;
    createdAt?: string;
  }): MemoryOpRecord {
    const opId = args.opId ?? genId('op');
    const hlc = args.hlc ?? this.nextHlc();
    const createdAt = args.createdAt ?? new Date().toISOString();
    const deps = args.causalDeps ?? (() => {
      const prev = this.latestOpIdForMemory(args.memoryId);
      return prev ? [prev] : [];
    })();
    const payloadJson = canonicalJsonStringify(args.payload ?? {});
    this.raw
      .prepare(
        `INSERT INTO memory_ops (op_id, batch_id, memory_id, op_type, payload_json, causal_deps_json, hlc, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(opId, args.batchId ?? null, args.memoryId, args.opType, payloadJson, JSON.stringify(deps), hlc, createdAt);
    const seqRow = this.raw.prepare('SELECT seq FROM memory_ops WHERE op_id=?').get(opId) as any;
    return {
      seq: seqRow ? Number(seqRow.seq) : undefined,
      opId,
      batchId: args.batchId ?? null,
      memoryId: args.memoryId,
      opType: args.opType,
      payload: args.payload,
      payloadJson,
      causalDeps: deps,
      hlc,
      createdAt,
    };
  }

  private mergeDiff(batchId: string, patch: Partial<MemoryDiff>): void {
    const row = this.raw.prepare('SELECT diff_json FROM memory_diffs WHERE batch_id=?').get(batchId) as any;
    const cur: MemoryDiff = row
      ? safeJsonParse<MemoryDiff>(row.diff_json, { adds: [], reinforces: [], supersedes: [], skipped: [] })
      : { adds: [], reinforces: [], supersedes: [], skipped: [] };
    cur.adds = [...(cur.adds ?? [])];
    cur.reinforces = [...(cur.reinforces ?? [])];
    cur.supersedes = [...(cur.supersedes ?? [])];
    cur.skipped = [...(cur.skipped ?? [])];
    if (patch.adds?.length) cur.adds = uniq([...cur.adds, ...patch.adds]);
    if (patch.reinforces?.length) cur.reinforces = uniq([...cur.reinforces, ...patch.reinforces]);
    if (patch.supersedes?.length) {
      for (const s of patch.supersedes) {
        if (!cur.supersedes.some((x: any) => x?.from === s.from && x?.to === s.to)) cur.supersedes.push(s);
      }
    }
    if (patch.skipped?.length) cur.skipped.push(...patch.skipped);
    this.raw
      .prepare(
        `INSERT INTO memory_diffs (batch_id, created_at, diff_json) VALUES (?, ?, ?)
         ON CONFLICT(batch_id) DO UPDATE SET diff_json=excluded.diff_json`,
      )
      .run(batchId, new Date().toISOString(), JSON.stringify(cur));
  }

  getDiff(batchId: string): MemoryDiff | null {
    const row = this.raw.prepare('SELECT diff_json FROM memory_diffs WHERE batch_id=?').get(batchId) as any;
    return row ? safeJsonParse<MemoryDiff>(row.diff_json, { adds: [], reinforces: [], supersedes: [], skipped: [] }) : null;
  }

  // ---------------------------------------------------------------------------
  // Propose
  // ---------------------------------------------------------------------------

  private recordSkip(diffBatchId: string, reasonCode: string, auditNoContent = false): ProposeResult {
    if (auditNoContent) {
      this.db.tx(() => {
        const count = Number(this.kvGet('blacklist_blocked_count') ?? '0') + 1;
        this.kvSet('blacklist_blocked_count', String(count));
        this.mergeDiff(diffBatchId, { skipped: [{ reason_code: reasonCode, reason: reasonCode }] });
      });
      this.logger?.warn?.({ event: reasonCode, reason_code: reasonCode, countOnly: true }, 'provisional proposal blocked');
    } else {
      this.db.tx(() => {
        this.mergeDiff(diffBatchId, { skipped: [{ reason_code: reasonCode, reason: reasonCode }] });
      });
    }
    return { status: 'skipped', reason_code: reasonCode, diffBatchId };
  }

  private computePatternAndKeys(subjectId: string, edge: NormalizedEdge, body: string, attrs: Record<string, unknown>, slotKey?: string) {
    const patternKey = patternKeyFor(subjectId, edge, body, attrs, slotKey);
    const valueKey = valueKeyOfEdge(edge);
    const edgePrefix = `${edge.subjectEntityId}|${edge.predicate}|`;
    const normBody = normalizeText(body);
    return { patternKey, valueKey, edgePrefix, normBody };
  }

  private findMatchingSuppressionRules(input: {
    subjectType: string;
    subjectId: string;
    edge: NormalizedEdge;
    body: string;
    patternKey: string;
    valueKey: string;
    edgePrefix: string;
    normBody: string;
  }): SuppressionRule[] {
    const rows = this.raw
      .prepare('SELECT * FROM suppression_rules WHERE subject_id=?')
      .all(input.subjectId) as any[];
    const nowMs = Date.now();
    const candTokens = textTokens(input.body);
    const isMeaningfulPredicate = input.edge.predicate !== 'RELATED_TO';
    const valNorm = normalizeText(input.edge.objectLiteral ?? '') || (input.edge.objectEntityId ? normalizeText(input.edge.objectEntityId) : '');
    const matches: SuppressionRule[] = [];
    for (const r of rows) {
      if (r.expires_at != null && Number(r.expires_at) <= nowMs) continue;
      if (r.subject_type && r.subject_type !== input.subjectType && r.subject_type !== '*') continue;
      const pk = String(r.pattern_key);
      let hit = pk === input.patternKey;
      if (!hit && isMeaningfulPredicate && pk.startsWith(input.edgePrefix)) {
        const ruleVal = pk.slice(input.edgePrefix.length);
        if (ruleVal && ruleVal === input.valueKey) hit = true;
        else if (valNorm && ruleVal.includes(valNorm)) hit = true;
        else if (valNorm && input.valueKey === `e:${valNorm}` && ruleVal.includes(valNorm)) hit = true;
      }
      // Fallback cross-representation check: suppressed literal value appears in candidate body for same subject
      if (!hit && valNorm && valNorm.length >= 2 && input.normBody.includes(valNorm) && (pk.startsWith(input.edgePrefix) || pk.startsWith('text:') || pk.includes('|'))) {
        hit = true;
      }
      if (!hit && pk.startsWith('text:')) {
        const parts = pk.split('|');
        const storedNorm = parts[1] ?? '';
        if (storedNorm && input.normBody && (input.normBody.includes(storedNorm) || storedNorm.includes(input.normBody))) {
          hit = true;
        } else if (storedNorm) {
          const ruleTokens = textTokens(storedNorm);
          if (jaccard(ruleTokens, candTokens) >= 0.6) hit = true;
        }
      }
      if (hit) {
        matches.push({
          ruleId: String(r.rule_id),
          subjectType: String(r.subject_type),
          subjectId: String(r.subject_id),
          patternKey: pk,
          sourceEpisodeRef: r.source_episode_ref ?? null,
          expiresAt: r.expires_at ?? null,
        });
      }
    }
    return matches;
  }

  listSuppressionRules(opts?: { subjectId?: string; activeOnly?: boolean }): SuppressionRule[] {
    const rows = opts?.subjectId
      ? (this.raw.prepare('SELECT * FROM suppression_rules WHERE subject_id=? ORDER BY rowid').all(opts.subjectId) as any[])
      : (this.raw.prepare('SELECT * FROM suppression_rules ORDER BY rowid').all() as any[]);
    const nowMs = Date.now();
    return rows
      .filter((r) => (opts?.activeOnly ? r.expires_at == null || Number(r.expires_at) > nowMs : true))
      .map((r) => ({
        ruleId: String(r.rule_id),
        subjectType: String(r.subject_type),
        subjectId: String(r.subject_id),
        patternKey: String(r.pattern_key),
        sourceEpisodeRef: r.source_episode_ref ?? null,
        expiresAt: r.expires_at ?? null,
      }));
  }

  async propose(
    candidate: ProposeCandidate,
    ctx?: ProposeContext | any,
    permissionTokenArg?: string,
  ): Promise<ProposeResult> {
    const diffBatchId = candidate?.batchId ?? (ctx && typeof ctx === 'object' ? (ctx.batchId as string | undefined) : undefined) ?? genId('batch');
    if (!candidate || typeof candidate.body !== 'string' || candidate.body.trim().length === 0) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'propose requires non-empty body');
    }
    void permissionTokenArg;
    const context: ProposeContext =
      ctx && typeof ctx === 'object' && ('principalType' in ctx) && !('caller' in ctx)
        ? { caller: ctx }
        : (ctx ?? {});

    const body = candidate.body.trim();
    const rawKind = candidate.kind ?? 'fact';
    const kind: MemoryKind = MEMORY_KINDS.includes(String(rawKind)) ? (rawKind as MemoryKind) : 'fact';
    const sourceKind: SourceKind = SOURCE_KINDS.includes(String(candidate.sourceKind ?? candidate.epistemic?.sourceKind))
      ? ((candidate.sourceKind ?? candidate.epistemic?.sourceKind) as SourceKind)
      : 'user_stated';
    const confidence = sourceKind === 'user_stated' ? 1 : clamp01(candidate.confidence ?? candidate.epistemic?.confidence, 0.6);

    let maturity: Maturity = candidate.maturity
      ?? (sourceKind === 'user_stated' || sourceKind === 'tool_derived' ? 'confirmed' : 'provisional');
    // Guardrail 4: Agent/inferred cannot self-assign confirmed
    const isAgentCaller = Boolean(
      (context.caller as any)?.principalType === 'agent'
      || (context.actor as any)?.principalType === 'agent'
      || (context.caller as any)?.type === 'agent',
    );
    if (sourceKind === 'inferred' && maturity === 'confirmed') maturity = 'provisional';
    if (isAgentCaller && sourceKind === 'inferred' && maturity !== 'contested') maturity = 'provisional';

    const subjectType = String(candidate.subject?.type ?? candidate.subjectType ?? 'user');
    const subjectId = String(candidate.subject?.id ?? candidate.subjectId ?? 'user');
    const namespace = String(candidate.namespace ?? 'personal');
    const scopeNamespace = String(candidate.scopeNamespace ?? candidate.scope?.aclNamespace ?? namespace);
    const sensitivity: Sensitivity = (candidate.sensitivity ?? candidate.scope?.sensitivity ?? 'normal') as Sensitivity;
    const allowedPurposes = Array.isArray(candidate.allowedPurposes)
      ? candidate.allowedPurposes
      : Array.isArray(candidate.scope?.allowedPurposes)
        ? candidate.scope!.allowedPurposes!
        : [];

    // Guardrail 1a: sensitive blacklist hard reject (no raw text persisted/logged)
    const predicateHint = String(candidate.edge?.predicate ?? candidate.predicate ?? '');
    if (sourceKind === 'inferred' && isBlacklistedCandidate({
      kindRaw: rawKind,
      body,
      category: candidate.category ?? candidate.attrs?.category,
      tags: candidate.tags ?? candidate.attrs?.tags,
      attrs: candidate.attrs,
      predicate: predicateHint,
    })) {
      return this.recordSkip(diffBatchId, 'provisional_blacklist_blocked', true);
    }

    // Guardrail 1b: provisional cannot be restricted or in sensitive namespace
    if (maturity === 'provisional' && (
      sensitivity === 'restricted'
      || SENSITIVE_NAMESPACE_RE.test(namespace)
      || SENSITIVE_NAMESPACE_RE.test(scopeNamespace)
    )) {
      return this.recordSkip(diffBatchId, 'provisional_restricted_blocked');
    }

    const now = new Date().toISOString();
    const recordedAt = candidate.recordedAt ?? now;
    const lastReinforcedAt = candidate.lastReinforcedAt ?? candidate.recordedAt ?? now;
    const validFrom = candidate.validFrom ?? recordedAt;
    const validTo = candidate.validTo ?? null;
    const attrs: Record<string, unknown> = { ...(candidate.attrs ?? {}) };
    if (candidate.slotKey && attrs.slot === undefined) attrs.slot = candidate.slotKey;
    if (candidate.tags && attrs.tags === undefined) attrs.tags = candidate.tags;

    const provenance: MemoryProvenance = { ...(candidate.provenance ?? {}) };
    if (candidate.occurredAt) provenance.occurredAt = candidate.occurredAt;
    const episodeId = candidate.episodeId ?? context.episodeId ?? provenance.episodeId;
    if (episodeId) {
      provenance.episodeId = episodeId;
      provenance.episodeIds = uniq([...(provenance.episodeIds ?? []), String(episodeId)]);
      provenance.episodeDays = {
        ...(provenance.episodeDays ?? {}),
        [String(episodeId)]: utcDay(provenance.occurredAt ?? recordedAt),
      };
    }

    const edge = normalizeEdge(candidate.edge, subjectId, body, candidate.predicate, candidate.objectEntityId, candidate.objectLiteral);
    const slotKey = candidate.slotKey;
    const keys = this.computePatternAndKeys(subjectId, edge, body, attrs, slotKey);

    // Guardrail 5: suppression rules (user_stated bypasses and clears matching rules)
    const matchedRules = this.findMatchingSuppressionRules({
      subjectType,
      subjectId,
      edge,
      body,
      ...keys,
    });
    if (matchedRules.length > 0 && sourceKind !== 'user_stated') {
      return this.recordSkip(diffBatchId, 'suppressed_by_user');
    }

    // Embedding outside tx (fallback to BM25 on failure)
    let vec: Float32Array | null = null;
    let embeddingError: string | undefined;
    if (this.embedder) {
      try {
        const res = await this.embedder([body]);
        const v = res?.[0] as any;
        if (v instanceof Float32Array) vec = v;
        else if (Array.isArray(v)) vec = new Float32Array(v);
      } catch (err) {
        embeddingError = String((err as Error)?.message ?? err);
        this.logger?.warn?.({ event: 'embedding_failed', error: embeddingError }, 'embedding degraded to BM25');
      }
    }

    // Find functional edge conflicts from SQL (subject_entity + predicate + active)
    const candidatesById = new Map<string, { item: MemoryItem; edge: MemoryEdge }>();
    const loadPair = (row: any) => {
      const item = rowToItem(row);
      const erow = this.raw.prepare('SELECT * FROM memory_edges WHERE memory_id=?').get(item.memoryId);
      const er: MemoryEdge = erow ? rowToEdge(erow) : {
        memoryId: item.memoryId,
        subjectEntityId: item.subjectId,
        predicate: 'RELATED_TO',
        objectEntityId: null,
        objectLiteral: item.body.slice(0, 120),
        polarity: 'positive',
      };
      candidatesById.set(item.memoryId, { item, edge: er });
      return { item, edge: er };
    };

    const sameSubjRows = this.raw
      .prepare("SELECT * FROM memory_items WHERE subject_type=? AND subject_id=? AND status='active'")
      .all(subjectType, subjectId) as any[];
    const sameSubjPairs = sameSubjRows.map(loadPair);

    if (edge.predicate !== 'RELATED_TO') {
      const frows = this.raw
        .prepare(
          "SELECT m.* FROM memory_edges e JOIN memory_items m ON e.memory_id=m.memory_id WHERE e.subject_entity_id=? AND e.predicate=? AND m.status='active'",
        )
        .all(edge.subjectEntityId, edge.predicate) as any[];
      for (const r of frows) if (!candidatesById.has(String(r.memory_id))) loadPair(r);
    }

    const explicitSupersedes = Array.isArray(candidate.supersedes) ? candidate.supersedes : [];
    for (const sid of explicitSupersedes) {
      if (candidatesById.has(sid)) continue;
      const row = this.raw.prepare("SELECT * FROM memory_items WHERE memory_id=? AND status='active'").get(sid);
      if (row) loadPair(row);
    }

    // Conflict vs near-neighbor classification
    const conflicts: Array<{ item: MemoryItem; edge: MemoryEdge }> = [];
    const nearNeighbors: Array<{ item: MemoryItem; edge: MemoryEdge; sim: number }> = [];
    const slotField = slotKey ?? (attrs.slot as string | undefined) ?? (attrs.key as string | undefined);

    for (const pair of candidatesById.values()) {
      const { item: old, edge: oe } = pair;
      if (explicitSupersedes.includes(old.memoryId)) {
        conflicts.push(pair);
        continue;
      }
      let isConflict = false;
      let isSameProposition = false;

      if (FUNCTIONAL_PREDICATES.has(edge.predicate) && oe.predicate === edge.predicate && oe.subjectEntityId === edge.subjectEntityId) {
        if (!sameObjectValue(edge, oe)) isConflict = true;
        else isSameProposition = true;
      } else if (slotField && (oe.memoryId && old.attrs)) {
        const oldSlot = (old.attrs.slot ?? old.attrs.key) as string | undefined;
        if (oldSlot === slotField) {
          const oldVal = JSON.stringify(old.attrs.value ?? oe.objectLiteral ?? old.body);
          const newVal = JSON.stringify(attrs.value ?? edge.objectLiteral ?? body);
          if (oldVal !== newVal) isConflict = true;
          else isSameProposition = true;
        }
      }

      // Same subject+predicate+value but flipped polarity = contradiction
      if (!isConflict && edge.predicate === oe.predicate && edge.predicate !== 'RELATED_TO' && sameObjectValue(edge, oe)) {
        const polA = edge.polarity === 'positive' ? 'positive' : edge.polarity === 'negative' ? 'negative' : null;
        const polB = oe.polarity === 'positive' ? 'positive' : oe.polarity === 'negative' ? 'negative' : null;
        if (polA && polB && polA !== polB) isConflict = true;
        else if (polA === polB || (!polA && !polB)) isSameProposition = true;
      }

      // Explicitly contradicted slot on non-functional same predicate handled above.
      if (isConflict) {
        conflicts.push(pair);
        continue;
      }

      // Near-neighbor detection (only among active, non-contested items of same subject)
      if (old.status === 'active' && old.maturity !== 'contested' && old.subjectType === subjectType && old.subjectId === subjectId) {
        const normNew = normalizeText(body);
        const normOld = normalizeText(old.body);
        let sim = 0;
        if (normNew && normOld && normNew === normOld) sim = 1;
        else {
          const jac = jaccard(textTokens(body), textTokens(old.body));
          sim = jac;
          if (this.embedder && vec) {
            const vrow = this.raw
              .prepare('SELECT vec FROM memory_vectors WHERE memory_id=? AND model_id=?')
              .get(old.memoryId, this.embeddingModelId) as any;
            const ovec = vrow ? decodeVector(vrow.vec) : null;
            if (ovec) {
              const c = cosine(vec, ovec);
              // 向量余弦 ≥0.9 且关键词也有重叠（语义一致）才合并；不同命题不强行合并
              if (c >= 0.9 && jac >= 0.4) sim = Math.max(sim, 0.86);
            }
          }
        }
        const isNearDuplicate =
          sim >= 0.88
          || (isSameProposition && edge.predicate !== 'RELATED_TO');
        if (isNearDuplicate) {
          nearNeighbors.push({ item: old, edge: oe, sim });
        }
      }
    }

    // Reinforce near-neighbor (no new row)
    if (nearNeighbors.length > 0) {
      nearNeighbors.sort((a, b) => b.sim - a.sim);
      const targetId = nearNeighbors[0]!.item.memoryId;
      const resultItem = this.db.tx(() => {
        const freshRow = this.raw.prepare('SELECT * FROM memory_items WHERE memory_id=?').get(targetId);
        const before = rowToItem(freshRow);
        const newProv: MemoryProvenance = { ...(before.provenance ?? {}) };
        const sup = uniq([
          ...(newProv.supportingMemoryIds ?? []),
          ...(provenance.supportingMemoryIds ?? []),
          ...(candidate.provenance?.supportingMemoryIds ?? []),
        ]);
        if (sup.length) newProv.supportingMemoryIds = sup;
        const epIds = uniq([
          ...(newProv.episodeIds ?? []),
          ...(newProv.episodeId ? [newProv.episodeId] : []),
          ...(newProv.sourceEpisodeIds ?? []),
          ...(provenance.episodeIds ?? []),
          ...(provenance.episodeId ? [provenance.episodeId] : []),
          ...(provenance.sourceEpisodeIds ?? []),
        ]);
        if (epIds.length) newProv.episodeIds = epIds;
        const days: Record<string, string> = { ...(newProv.episodeDays ?? {}), ...(provenance.episodeDays ?? {}) };
        if (episodeId) days[String(episodeId)] = utcDay(provenance.occurredAt ?? recordedAt);
        newProv.episodeDays = days;

        const next: MemoryItem = {
          ...before,
          lastReinforcedAt: candidate.lastReinforcedAt ? lastReinforcedAt : now,
          provenance: newProv,
          rev: before.rev + 1,
          hlc: this.nextHlc(),
        };

        this.writeOp({
          batchId: diffBatchId,
          memoryId: next.memoryId,
          opType: 'reinforce',
          payload: {
            before,
            after: {
              lastReinforcedAt: next.lastReinforcedAt,
              provenance: next.provenance,
              rev: next.rev,
            },
          },
        });

        // Evaluate auto promotion inside same tx (sync checks)
        this.applyAutoPromotionIfEligible(next, diffBatchId);
        this.updateItemRow(next);
        this.raw.prepare('UPDATE memory_vectors SET rev=? WHERE memory_id=?').run(next.rev, next.memoryId);
        if (vec) this.upsertVector(next.memoryId, vec, next.rev);
        this.syncFts(next.memoryId, next.body, next.status === 'tombstoned');
        this.mergeDiff(diffBatchId, { reinforces: [next.memoryId] });
        return next;
      });
      const out = resultItem;
      void embeddingError;
      return {
        status: 'committed',
        memoryId: targetId,
        diffBatchId,
        item: out,
        action: 'reinforce',
      };
    }

    // Conflict priority resolution
    const newPrio = SOURCE_PRIORITY[sourceKind] ?? 1;
    const toSupersede: Array<{ item: MemoryItem; edge: MemoryEdge }> = [];
    let sharedConflictGroupId: string | undefined = candidate.conflictGroupId;
    let markContested = maturity === 'contested';

    for (const oldPair of conflicts) {
      const old = oldPair.item;
      const oldPrio = SOURCE_PRIORITY[old.sourceKind] ?? 1;
      const oldProtected = old.maturity === 'confirmed' || old.sourceKind === 'user_stated';
      const canSupersede =
        sourceKind !== 'inferred'
        && !(maturity === 'provisional' && oldProtected)
        && (
          newPrio > oldPrio
          || (newPrio === oldPrio && (sourceKind === 'user_stated' || (maturity === 'confirmed' && old.maturity !== 'confirmed')))
          || (newPrio === oldPrio && sourceKind === 'tool_derived' && maturity === 'confirmed')
        );

      if (canSupersede) {
        toSupersede.push(oldPair);
      } else {
        markContested = true;
        if (!sharedConflictGroupId) sharedConflictGroupId = old.conflictGroupId ?? genId('cg');
        this.db.tx(() => {
          if (!old.conflictGroupId) {
            this.raw.prepare('UPDATE memory_items SET conflict_group_id=? WHERE memory_id=?').run(sharedConflictGroupId!, old.memoryId);
          }
        });
      }
    }
    if (markContested) maturity = 'contested';
    if (markContested && !sharedConflictGroupId) sharedConflictGroupId = genId('cg');

    const supersedesList = uniq([...explicitSupersedes.filter((id) => {
      const found = conflicts.find((c) => c.item.memoryId === id);
      return found ? toSupersede.some((t) => t.item.memoryId === id) : true;
    }), ...toSupersede.map((t) => t.item.memoryId)]);

    const memoryId = candidate.memoryId ?? genId('mem');
    const newItem: MemoryItem = {
      memoryId,
      namespace,
      kind,
      subjectType,
      subjectId,
      subject: { type: subjectType, id: subjectId },
      body,
      summary: candidate.summary,
      maturity,
      status: 'active',
      sourceKind,
      confidence,
      validFrom,
      validTo,
      recordedAt,
      lastReinforcedAt,
      supersedes: supersedesList,
      conflictGroupId: sharedConflictGroupId,
      sensitivity,
      scopeNamespace,
      rev: 1,
      hlc: this.nextHlc(),
      attrs,
      provenance,
      allowedPurposes: [...allowedPurposes],
      epistemic: { sourceKind, confidence },
      scope: { aclNamespace: scopeNamespace, sensitivity, allowedPurposes: [...allowedPurposes] },
    };

    this.db.tx(() => {
      this.insertItemRow(newItem);
      const edgeRow: MemoryEdge = {
        memoryId: newItem.memoryId,
        subjectEntityId: edge.subjectEntityId,
        predicate: edge.predicate,
        objectEntityId: edge.objectEntityId,
        objectLiteral: edge.objectLiteral,
        polarity: edge.polarity,
        strength: edge.strength,
        qualifiersJson: edge.qualifiersJson,
      };
      this.upsertEdge(edgeRow);
      this.upsertEntityIfMissing(edge.subjectEntityId, edge.subjectEntityType ?? 'Entity', edge.subjectName ?? edge.subjectEntityId, namespace);
      if (edge.objectEntityId) {
        this.upsertEntityIfMissing(edge.objectEntityId, edge.objectEntityType ?? 'Entity', edge.objectName ?? edge.objectEntityId, namespace);
      }
      this.syncFts(newItem.memoryId, newItem.body, false);
      if (vec) this.upsertVector(newItem.memoryId, vec, newItem.rev);

      this.writeOp({
        batchId: diffBatchId,
        memoryId: newItem.memoryId,
        opType: 'add',
        payload: { item: newItem, edge: edgeRow },
      });

      for (const oldPair of toSupersede) {
        const old = oldPair.item;
        const updatedOld: MemoryItem = {
          ...old,
          status: 'superseded',
          validTo: now,
          rev: old.rev + 1,
          hlc: this.nextHlc(),
        };
        this.updateItemRow(updatedOld);
        this.writeOp({
          batchId: diffBatchId,
          memoryId: old.memoryId,
          opType: 'supersede',
          payload: {
            memoryId: old.memoryId,
            supersededBy: newItem.memoryId,
            before: old,
            after: { status: 'superseded', validTo: now, rev: updatedOld.rev },
          },
        });
      }

      if (sourceKind === 'user_stated' && matchedRules.length > 0) {
        const del = this.raw.prepare('DELETE FROM suppression_rules WHERE rule_id=?');
        for (const r of matchedRules) del.run(r.ruleId);
      }

      this.mergeDiff(diffBatchId, {
        adds: [newItem.memoryId],
        supersedes: toSupersede.map((t) => ({
          from: t.item.memoryId,
          to: newItem.memoryId,
          memoryId: newItem.memoryId,
          supersededMemoryId: t.item.memoryId,
        })),
      });
    });

    void embeddingError;
    return {
      status: 'committed',
      memoryId: newItem.memoryId,
      diffBatchId,
      item: newItem,
      action: toSupersede.length > 0 ? 'supersede' : 'add',
    };
  }

  private upsertEntityIfMissing(entityId: string, entityType: string, canonicalName: string, namespace: string): void {
    this.raw
      .prepare(
        `INSERT INTO entities (entity_id, entity_type, canonical_name, namespace, identity_json)
         VALUES (?, ?, ?, ?, '{}') ON CONFLICT(entity_id) DO NOTHING`,
      )
      .run(entityId, entityType, canonicalName, namespace);
  }

  upsertEntity(entity: Partial<EntityRecord> & { entityId: string; canonicalName?: string }): EntityRecord {
    const entityType = entity.entityType ?? 'Entity';
    const canonicalName = entity.canonicalName ?? entity.entityId;
    const namespace = entity.namespace ?? 'personal';
    this.db.tx(() => {
      this.raw
        .prepare(
          `INSERT INTO entities (entity_id, entity_type, canonical_name, summary, merged_into, namespace, identity_json)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(entity_id) DO UPDATE SET
             entity_type=excluded.entity_type,
             canonical_name=excluded.canonical_name,
             summary=COALESCE(excluded.summary, entities.summary),
             merged_into=excluded.merged_into,
             identity_json=excluded.identity_json`,
        )
        .run(
          entity.entityId,
          entityType,
          canonicalName,
          entity.summary ?? null,
          entity.mergedInto ?? null,
          namespace,
          JSON.stringify(entity.identity ?? {}),
        );
    });
    return { ...entity, entityId: entity.entityId, entityType, canonicalName, namespace };
  }

  mergeEntities(sourceEntityId: string, targetEntityId: string): void {
    this.db.tx(() => {
      this.raw.prepare('UPDATE entities SET merged_into=? WHERE entity_id=?').run(targetEntityId, sourceEntityId);
    });
  }

  // ---------------------------------------------------------------------------
  // Auto-promotion (Guardrail 4)
  // ---------------------------------------------------------------------------

  private collectPromotionEvidence(item: MemoryItem): {
    eligible: boolean;
    episodeIds: string[];
    supportingMemoryIds: string[];
    distinctDays: number;
  } {
    if (item.maturity !== 'provisional' || item.status !== 'active') {
      return { eligible: false, episodeIds: [], supportingMemoryIds: [], distinctDays: 0 };
    }
    if (isBlacklistedCandidate({ kindRaw: item.kind, body: item.body, attrs: item.attrs })) {
      return { eligible: false, episodeIds: [], supportingMemoryIds: [], distinctDays: 0 };
    }

    const relatedRows = this.raw
      .prepare("SELECT * FROM memory_items WHERE subject_type=? AND subject_id=? AND status='active'")
      .all(item.subjectType, item.subjectId) as any[];
    const itemTokens = textTokens(item.body);
    const myEdgeRow = this.raw.prepare('SELECT * FROM memory_edges WHERE memory_id=?').get(item.memoryId) as any;
    const myEdge = myEdgeRow ? rowToEdge(myEdgeRow) : null;

    const supportingIds = new Set<string>();
    const episodeSet = new Set<string>();
    const dayMap: Record<string, string> = {};

    const ingestItem = (it: MemoryItem, strong: boolean) => {
      if (!strong) return;
      supportingIds.add(it.memoryId);
      for (const s of it.provenance?.supportingMemoryIds ?? []) supportingIds.add(s);
      const prov = it.provenance ?? {};
      const eps = uniq([
        ...(prov.episodeIds ?? []),
        ...(prov.episodeId ? [prov.episodeId] : []),
        ...(prov.sourceEpisodeIds ?? []),
      ]);
      for (const ep of eps) {
        episodeSet.add(String(ep));
        if (!dayMap[String(ep)]) {
          const mapped = prov.episodeDays?.[String(ep)];
          dayMap[String(ep)] = mapped ?? utcDay(prov.occurredAt ?? it.recordedAt);
        }
      }
      for (const [ep, d] of Object.entries(prov.episodeDays ?? {})) {
        if (d && !dayMap[ep]) dayMap[ep] = d;
      }
    };

    ingestItem(item, true);
    for (const r of relatedRows) {
      const other = rowToItem(r);
      if (other.memoryId === item.memoryId || other.maturity === 'contested') continue;
      const eRow = this.raw.prepare('SELECT * FROM memory_edges WHERE memory_id=?').get(other.memoryId) as any;
      const oEdge = eRow ? rowToEdge(eRow) : null;
      let strong = false;
      if (myEdge && oEdge && myEdge.predicate !== 'RELATED_TO' && myEdge.predicate === oEdge.predicate) {
        if (myEdge.subjectEntityId === oEdge.subjectEntityId && sameObjectValue(myEdge, oEdge)) strong = true;
      }
      if (!strong && item.conflictGroupId && other.conflictGroupId === item.conflictGroupId) strong = true;
      if (!strong) {
        const jac = jaccard(itemTokens, textTokens(other.body));
        if (jac >= 0.55 || normalizeText(other.body) === normalizeText(item.body)) strong = true;
      }
      ingestItem(other, strong);
    }

    const episodeIds = [...episodeSet].sort();
    const days = new Set(episodeIds.map((ep) => dayMap[ep]).filter(Boolean));

    // Counterexample check: active opposite polarity edge on same predicate/subject
    let counterexample = false;
    if (myEdge && myEdge.predicate !== 'RELATED_TO') {
      const opp = this.raw
        .prepare(
          "SELECT m.* FROM memory_edges e JOIN memory_items m ON e.memory_id=m.memory_id WHERE e.subject_entity_id=? AND e.predicate=? AND m.status='active' AND m.maturity!='contested' AND m.memory_id!=?",
        )
        .all(myEdge.subjectEntityId, myEdge.predicate, item.memoryId) as any[];
      for (const r of opp) {
        const eRow = this.raw.prepare('SELECT * FROM memory_edges WHERE memory_id=?').get(r.memory_id) as any;
        const oEdge = rowToEdge(eRow);
        if (
          (myEdge.polarity === 'positive' && oEdge.polarity === 'negative' && sameObjectValue(myEdge, oEdge))
          || (FUNCTIONAL_PREDICATES.has(myEdge.predicate) && !sameObjectValue(myEdge, oEdge))
        ) {
          // A higher-priority explicit user statement counterexample blocks auto-promotion
          if (r.source_kind === 'user_stated' || r.maturity === 'confirmed') counterexample = true;
        }
      }
    }

    const eligible = episodeIds.length >= 3 && days.size >= 2 && !counterexample;
    return { eligible, episodeIds, supportingMemoryIds: [...supportingIds].filter((id) => id !== item.memoryId).sort(), distinctDays: days.size };
  }

  private applyAutoPromotionIfEligible(item: MemoryItem, batchId?: string | null): boolean {
    const ev = this.collectPromotionEvidence(item);
    if (!ev.eligible) return false;
    const prov: MemoryProvenance = {
      ...item.provenance,
      supportingMemoryIds: uniq([...(item.provenance.supportingMemoryIds ?? []), ...ev.supportingMemoryIds]),
      episodeIds: uniq([...(item.provenance.episodeIds ?? []), ...ev.episodeIds]),
      promotedBy: 'auto_reinforcement',
    };
    item.maturity = 'confirmed';
    item.provenance = prov;
    item.rev += 1;
    item.hlc = this.nextHlc();
    this.writeOp({
      batchId: batchId ?? null,
      memoryId: item.memoryId,
      opType: 'promote',
      payload: {
        promotedBy: 'auto_reinforcement',
        after: { maturity: 'confirmed', provenance: prov, rev: item.rev },
      },
    });
    return true;
  }

  evaluatePromotion(memoryId: string): MemoryItem | null {
    const item = this.getItem(memoryId);
    if (!item) return null;
    return this.db.tx(() => {
      const promoted = this.applyAutoPromotionIfEligible(item);
      if (promoted) {
        this.updateItemRow(item);
        this.raw.prepare('UPDATE memory_vectors SET rev=? WHERE memory_id=?').run(item.rev, item.memoryId);
      }
      return item;
    });
  }

  // ---------------------------------------------------------------------------
  // Query & Core Slot
  // ---------------------------------------------------------------------------

  queryCoreSlot(opts?: {
    namespace?: string;
    scopeNamespace?: string;
    subjectType?: string;
    subjectId?: string;
    kinds?: string[];
    caller?: unknown;
    allowedPurpose?: string;
    limit?: number;
  }): MemoryItem[] {
    const where = [
      "maturity = 'confirmed'",
      "status = 'active'",
      "kind IN ('profile', 'preference', 'fact')",
    ];
    const params: any[] = [];
    if (opts?.namespace) { where.push('namespace=?'); params.push(opts.namespace); }
    if (opts?.scopeNamespace) { where.push('scope_namespace=?'); params.push(opts.scopeNamespace); }
    if (opts?.subjectType) { where.push('subject_type=?'); params.push(opts.subjectType); }
    if (opts?.subjectId) { where.push('subject_id=?'); params.push(opts.subjectId); }
    if (opts?.kinds?.length) {
      where.push(`kind IN (${opts.kinds.map(() => '?').join(',')})`);
      params.push(...opts.kinds);
    }
    const limit = opts?.limit && opts.limit > 0 ? opts.limit : 1000;
    const rows = this.raw
      .prepare(`SELECT * FROM memory_items WHERE ${where.join(' AND ')} ORDER BY recorded_at DESC LIMIT ?`)
      .all(...params, limit) as any[];
    let items = rows.map(rowToItem);
    const nowMs = Date.now();
    items = items.filter((it) => {
      if (Date.parse(it.validFrom) > nowMs) return false;
      if (it.validTo && Date.parse(it.validTo) <= nowMs) return false;
      if (opts?.allowedPurpose && it.allowedPurposes.length > 0 && !it.allowedPurposes.includes(opts.allowedPurpose)) return false;
      return true;
    });
    if (this.aclCheck) {
      items = items.filter((it) => {
        const r = this.aclCheck!(opts?.caller, it);
        return typeof r === 'boolean' ? r : true;
      });
    }
    return items;
  }

  private anchorMatchedMemoryIds(anchorEntityIds: string[]): Set<string> {
    const set = new Set<string>();
    if (!anchorEntityIds.length) return set;
    let frontier = new Set<string>(anchorEntityIds);
    const visited = new Set<string>(anchorEntityIds);
    for (let hop = 1; hop <= 2; hop++) {
      if (frontier.size === 0) break;
      const ids = [...frontier];
      const ph = ids.map(() => '?').join(',');
      const rows = this.raw
        .prepare(
          `SELECT e.memory_id, e.subject_entity_id, e.object_entity_id FROM memory_edges e
           JOIN memory_items m ON e.memory_id=m.memory_id
           WHERE m.status='active' AND (e.subject_entity_id IN (${ph}) OR e.object_entity_id IN (${ph}))`,
        )
        .all(...ids, ...ids) as any[];
      const next = new Set<string>();
      for (const r of rows) {
        set.add(String(r.memory_id));
        for (const nid of [r.subject_entity_id, r.object_entity_id]) {
          if (nid && !visited.has(String(nid))) {
            visited.add(String(nid));
            next.add(String(nid));
          }
        }
      }
      frontier = next;
    }
    return set;
  }

  async query(q: QueryInput = {}): Promise<ScoredMemoryItem[]> {
    if (q.slot === 'memory_core') {
      const base = this.queryCoreSlot({
        namespace: q.namespace,
        scopeNamespace: q.scopeNamespace,
        subjectType: q.subjectType ?? q.subject?.type,
        subjectId: q.subjectId ?? q.subject?.id,
        kinds: q.kinds,
        caller: q.caller,
        allowedPurpose: q.allowedPurpose,
        limit: q.limit ?? 1000,
      });
      const out: ScoredMemoryItem[] = [];
      const aclFn = q.aclCheck ?? this.aclCheck;
      for (const item of base) {
        if (aclFn) {
          const ok = await aclFn(q.caller, item);
          if (!ok) continue;
        }
        out.push({
          ...item,
          score: 1,
          scoreBreakdown: { rrf: 1, maturityDiscount: 1, decay: 1 },
          labelText: renderMemoryBlock(item),
        });
      }
      return out.slice(0, q.limit ?? base.length);
    }

    const text = String(q.text ?? q.query ?? '').trim();
    const nowMs = Date.now();
    const asOfMs = q.asOf ? Date.parse(q.asOf) : nowMs;
    const asOfIso = Number.isFinite(asOfMs) ? new Date(asOfMs).toISOString() : new Date(nowMs).toISOString();

    const where: string[] = [];
    const params: any[] = [];
    if (q.includeSuperseded) where.push("status IN ('active', 'superseded')");
    else where.push("status = 'active'");

    if (q.maturity) {
      const ms = Array.isArray(q.maturity) ? q.maturity : [q.maturity];
      where.push(`maturity IN (${ms.map(() => '?').join(',')})`);
      params.push(...ms);
    } else if (q.includeContested) {
      where.push("maturity IN ('confirmed', 'provisional', 'contested')");
    } else {
      where.push("maturity IN ('confirmed', 'provisional')");
    }
    if (q.kinds?.length) {
      where.push(`kind IN (${q.kinds.map(() => '?').join(',')})`);
      params.push(...q.kinds);
    }
    const st = q.subjectType ?? q.subject?.type;
    const sid = q.subjectId ?? q.subject?.id;
    if (st) { where.push('subject_type=?'); params.push(st); }
    if (sid) { where.push('subject_id=?'); params.push(sid); }
    if (q.namespace) { where.push('namespace=?'); params.push(q.namespace); }
    if (q.scopeNamespace) { where.push('scope_namespace=?'); params.push(q.scopeNamespace); }
    where.push('valid_from <= ?');
    params.push(asOfIso);
    where.push('(valid_to IS NULL OR valid_to > ?)');
    params.push(asOfIso);

    // 候选预筛（技术方案 §5.4：先 SQL/FTS 过滤出几百候选再算余弦，避免全表物化与全量向量 BLOB 扫描）
    const channelMode: 'hybrid' | 'bm25' | 'vector' = q.channels ?? 'hybrid';
    const useBm25 = channelMode !== 'vector';
    const useVector = channelMode !== 'bm25';
    const whereSql = where.join(' AND ');
    const bmIds: string[] = [];
    if (useBm25 && text) {
      const fq = buildFtsQuery(text);
      if (fq) {
        const brows = this.raw
          .prepare('SELECT memory_id, bm25(memory_fts) AS bm FROM memory_fts WHERE memory_fts MATCH ? ORDER BY bm LIMIT 50')
          .all(fq) as any[];
        for (const br of brows) bmIds.push(String(br.memory_id));
      }
    }

    const candidateIdSet = new Set<string>(bmIds);
    if (!text || (!useVector && channelMode === 'bm25')) {
      const recentLimit = Math.max(Number(q.limit ?? 50) * 4, 200);
      const recRows = this.raw
        .prepare(`SELECT memory_id FROM memory_items WHERE ${whereSql} ORDER BY recorded_at DESC LIMIT ?`)
        .all(...params, recentLimit) as any[];
      for (const r of recRows) candidateIdSet.add(String(r.memory_id));
    } else if (useVector && this.embedder) {
      const vecCandRows = this.raw
        .prepare(`SELECT m.memory_id FROM memory_items m INNER JOIN memory_vectors v ON v.memory_id = m.memory_id WHERE v.model_id = ? AND ${whereSql} ORDER BY m.recorded_at DESC LIMIT 600`)
        .all(this.embeddingModelId, ...params) as any[];
      for (const r of vecCandRows) candidateIdSet.add(String(r.memory_id));
    }

    const pool = new Map<string, MemoryItem>();
    const candIds = Array.from(candidateIdSet);
    if (candIds.length > 0) {
      const ph = candIds.map(() => '?').join(',');
      const rows = this.raw
        .prepare(`SELECT * FROM memory_items WHERE memory_id IN (${ph}) AND ${whereSql}`)
        .all(...candIds, ...params) as any[];
      for (const r of rows) pool.set(String(r.memory_id), rowToItem(r));
    }

    // Channel 1: BM25 Top50 (ranking order preserved from bmIds)
    const bmRank = new Map<string, number>();
    for (const id of bmIds) {
      if (!pool.has(id)) continue;
      bmRank.set(id, bmRank.size + 1);
    }

    // Channel 2: Vector Top50 over pre-filtered candidate pool (only current model_id, never mix models)
    const vecRank = new Map<string, number>();
    if (useVector && text && this.embedder && pool.size > 0) {
      try {
        const vres = await this.embedder([text]);
        const qvecRaw = vres?.[0] as any;
        const qvec: Float32Array | null = qvecRaw instanceof Float32Array
          ? qvecRaw
          : Array.isArray(qvecRaw) ? new Float32Array(qvecRaw) : null;
        if (qvec) {
          const poolIds = Array.from(pool.keys());
          const ph = poolIds.map(() => '?').join(',');
          const vrows = this.raw
            .prepare(`SELECT memory_id, vec FROM memory_vectors WHERE model_id=? AND memory_id IN (${ph})`)
            .all(this.embeddingModelId, ...poolIds) as any[];
          const sims: Array<{ id: string; sim: number }> = [];
          for (const vr of vrows) {
            const vec = decodeVector(vr.vec);
            if (!vec) continue;
            sims.push({ id: String(vr.memory_id), sim: cosine(qvec, vec) });
          }
          sims.sort((a, b) => b.sim - a.sim || (a.id < b.id ? -1 : 1));
          sims.slice(0, 50).forEach((s, i) => vecRank.set(s.id, i + 1));
        }
      } catch (err) {
        this.logger?.warn?.({ event: 'query_embedding_failed', error: String((err as Error)?.message ?? err) }, 'query vector channel degraded');
      }
    }

    const anchorSet = this.anchorMatchedMemoryIds(q.anchorEntityIds ?? []);
    const rrfMap = new Map<string, number>();
    if (bmRank.size > 0 || vecRank.size > 0) {
      for (const id of new Set([...bmRank.keys(), ...vecRank.keys()])) {
        const b = bmRank.get(id);
        const v = vecRank.get(id);
        rrfMap.set(id, (b ? 1 / (60 + b) : 0) + (v ? 1 / (60 + v) : 0));
      }
    } else {
      if (!text) {
        for (const id of pool.keys()) rrfMap.set(id, 1 / 61);
      } else if (anchorSet.size > 0) {
        for (const id of anchorSet) if (pool.has(id)) rrfMap.set(id, 1 / 61);
      }
    }

    const aclFn = q.aclCheck ?? this.aclCheck;
    const callerAllowed: string[] | undefined = Array.isArray((q.caller as any)?.allowedPurposes)
      ? (q.caller as any).allowedPurposes
      : undefined;

    const results: ScoredMemoryItem[] = [];
    for (const [id, rrf] of rrfMap.entries()) {
      const item = pool.get(id);
      if (!item) continue;
      if (!q.includeSuperseded && item.status !== 'active') continue;
      if (item.status === 'tombstoned') continue;
      if (!q.includeContested && item.maturity === 'contested') continue;

      const maturityDiscount = this.discountForMaturity(item.maturity);
      const decay = this.decayForItem(item.kind, item.maturity, item.lastReinforcedAt, nowMs);
      const effectiveWeight = maturityDiscount * decay;
      const dormant = effectiveWeight < DORMANT_THRESHOLD;
      if (dormant && !q.includeDormant) continue;

      if (q.allowedPurpose && item.allowedPurposes.length > 0 && !item.allowedPurposes.includes(q.allowedPurpose)) continue;
      if (callerAllowed && callerAllowed.length > 0 && item.allowedPurposes.length > 0) {
        if (!item.allowedPurposes.some((p) => callerAllowed.includes(p))) continue;
      }

      if (aclFn) {
        const ok = await aclFn(q.caller, item);
        if (!ok) continue;
      }

      const anchorBoost = anchorSet.has(item.memoryId) ? 1.15 : 1;
      const finalScore = rrf * maturityDiscount * decay * anchorBoost;
      let labelText = renderMemoryBlock(item);
      if (item.provenance?.source_missing) labelText += '（提示：来源对象已缺失）';

      const entry: ScoredMemoryItem = {
        ...item,
        score: finalScore,
        scoreBreakdown: { rrf, maturityDiscount, decay },
        labelText,
        dormant,
      };
      if (item.maturity === 'provisional') entry.unconfirmedLabel = labelText;
      if (item.maturity === 'contested') entry.contestedNote = '该条目存在未裁决冲突，不得作为确定事实注入';
      results.push(entry);
    }

    results.sort((a, b) => (b.score - a.score) || (a.recordedAt < b.recordedAt ? 1 : a.recordedAt > b.recordedAt ? -1 : 0));
    const limit = q.limit && q.limit > 0 ? q.limit : this.defaultQueryLimit;
    return results.slice(0, limit);
  }

  // ---------------------------------------------------------------------------
  // Graph Query
  // ---------------------------------------------------------------------------

  graphQuery(q: GraphQuery): GraphQueryResult {
    const limit = Math.min(500, q.limit && q.limit > 0 ? q.limit : 500);
    const maxHops = Math.min(3, Math.max(1, q.pattern?.maxHops ?? 1));
    const direction = q.pattern?.direction ?? 'both';
    const predList = q.pattern?.predicate
      ? (Array.isArray(q.pattern.predicate) ? q.pattern.predicate : [q.pattern.predicate])
      : null;
    const asOfMs = q.asOf ? Date.parse(q.asOf) : Date.now();

    // Resolve start entities
    const startSet = new Set<string>();
    for (const id of q.start?.entityIds ?? []) if (id) startSet.add(String(id));
    if (q.start?.entityType || q.start?.whereName || q.start?.anchorRef) {
      const conds: string[] = [];
      const params: any[] = [];
      if (q.start.entityType) { conds.push('entity_type=?'); params.push(q.start.entityType); }
      if (q.start.whereName) { conds.push('(canonical_name=? OR canonical_name LIKE ?)'); params.push(q.start.whereName, `%${q.start.whereName}%`); }
      const rows = conds.length
        ? (this.raw.prepare(`SELECT * FROM entities WHERE ${conds.join(' AND ')} LIMIT 100`).all(...params) as any[])
        : (this.raw.prepare('SELECT * FROM entities LIMIT 200').all() as any[]);
      for (const r of rows) {
        if (q.start.anchorRef) {
          const idJson = String(r.identity_json ?? '{}');
          if (!idJson.includes(String(q.start.anchorRef)) && r.entity_id !== q.start.anchorRef) continue;
        }
        startSet.add(String(r.entity_id));
      }
    }

    // Follow merged_into pointers
    for (const id of [...startSet]) {
      let cur: string | null = id;
      for (let depth = 0; depth < 5 && cur; depth++) {
        const erow = this.raw.prepare('SELECT merged_into FROM entities WHERE entity_id=?').get(cur) as any;
        const next: string | null = erow?.merged_into ? String(erow.merged_into) : null;
        if (next && next !== cur) {
          startSet.add(next);
          cur = next;
        } else break;
      }
    }

    if (startSet.size === 0) return { edges: [] };

    const maturityFilter: string[] | null = q.filter?.maturity
      ? (Array.isArray(q.filter.maturity) ? q.filter.maturity.map(String) : [String(q.filter.maturity)])
      : null;
    const polarityFilter = q.filter?.polarity && q.filter.polarity !== 'all' ? q.filter.polarity : null;

    const results: Array<{ edge: MemoryEdge; memory: MemoryItem; hop: number }> = [];
    const seenMemory = new Set<string>();
    const visitedEntities = new Set<string>(startSet);
    let frontier = new Set<string>(startSet);

    for (let hop = 1; hop <= maxHops && frontier.size > 0 && results.length < limit; hop++) {
      const ids = [...frontier].slice(0, 400);
      const ph = ids.map(() => '?').join(',');
      const dirCond = direction === 'out'
        ? `e.subject_entity_id IN (${ph})`
        : direction === 'in'
          ? `e.object_entity_id IN (${ph})`
          : `(e.subject_entity_id IN (${ph}) OR e.object_entity_id IN (${ph}))`;
      const dirParams = direction === 'both' ? [...ids, ...ids] : [...ids];

      const where = [
        dirCond,
        q.includeSuperseded ? "m.status IN ('active','superseded')" : "m.status = 'active'",
      ];
      const params: any[] = [...dirParams];
      if (predList && predList.length > 0) {
        where.push(`e.predicate IN (${predList.map(() => '?').join(',')})`);
        params.push(...predList);
      }
      if (polarityFilter) { where.push('e.polarity=?'); params.push(polarityFilter); }
      if (q.filter?.namespace) {
        where.push('(m.namespace=? OR m.scope_namespace=?)');
        params.push(q.filter.namespace, q.filter.namespace);
      }

      const rows = this.raw
        .prepare(
          `SELECT m.*, e.subject_entity_id AS e_sid, e.predicate AS e_pred, e.object_entity_id AS e_oid, e.object_literal AS e_olit,
                  e.polarity AS e_pol, e.qualifiers_json AS e_qj, e.strength AS e_str, e.memory_id AS e_mid
           FROM memory_edges e JOIN memory_items m ON e.memory_id = m.memory_id
           WHERE ${where.join(' AND ')} LIMIT 2000`,
        )
        .all(...params) as any[];

      const nextFrontier = new Set<string>();
      for (const r of rows) {
        const item = rowToItem(r);
        if (!q.includeSuperseded && item.status !== 'active') continue;
        if (item.status === 'tombstoned') continue;
        const vf = Date.parse(item.validFrom);
        if (Number.isFinite(vf) && vf > asOfMs) continue;
        if (item.validTo) {
          const vt = Date.parse(item.validTo);
          if (Number.isFinite(vt) && vt <= asOfMs) continue;
        }
        if (maturityFilter && !maturityFilter.includes(item.maturity)) continue;

        const edge: MemoryEdge = {
          memoryId: item.memoryId,
          subjectEntityId: String(r.e_sid),
          predicate: String(r.e_pred),
          objectEntityId: r.e_oid ?? null,
          objectLiteral: r.e_olit ?? null,
          polarity: String(r.e_pol) as Polarity,
          strength: r.e_str ?? null,
          qualifiersJson: r.e_qj ?? null,
        };

        if (!seenMemory.has(item.memoryId) && results.length < limit) {
          seenMemory.add(item.memoryId);
          results.push({ edge, memory: item, hop });
        }

        if (direction === 'out' || direction === 'both') {
          if (edge.objectEntityId && !visitedEntities.has(edge.objectEntityId)) {
            visitedEntities.add(edge.objectEntityId);
            nextFrontier.add(edge.objectEntityId);
          }
        }
        if (direction === 'in' || direction === 'both') {
          if (edge.subjectEntityId && !visitedEntities.has(edge.subjectEntityId)) {
            visitedEntities.add(edge.subjectEntityId);
            nextFrontier.add(edge.subjectEntityId);
          }
        }
      }
      frontier = nextFrontier;
    }

    return { edges: results };
  }

  async checkProvenanceSources(objectExistsFn: (ref: string) => boolean | Promise<boolean>): Promise<MemoryItem[]> {
    const rows = this.raw
      .prepare("SELECT * FROM memory_items WHERE status != 'tombstoned'")
      .all() as any[];
    const marked: MemoryItem[] = [];
    for (const r of rows) {
      const item = rowToItem(r);
      const prov = item.provenance ?? {};
      const refs = uniq([
        ...(prov.sessionObjectRef ? [prov.sessionObjectRef] : []),
        ...(prov.sourceObjectRef ? [prov.sourceObjectRef] : []),
        ...(prov.sourceObjectRefs ?? []),
        ...((prov as any).objectRefs ?? []),
      ].map(String));
      if (refs.length === 0) {
        if (prov.source_missing) marked.push(item);
        continue;
      }
      let missing = false;
      for (const ref of refs) {
        let exists = true;
        try {
          exists = await objectExistsFn(ref);
        } catch {
          exists = true;
        }
        if (exists === false) { missing = true; break; }
      }
      if (missing && prov.source_missing !== true) {
        this.db.tx(() => {
          const nextProv = { ...(item.provenance ?? {}), source_missing: true };
          this.raw.prepare('UPDATE memory_items SET provenance_json=? WHERE memory_id=?').run(JSON.stringify(nextProv), item.memoryId);
        });
        item.provenance = { ...item.provenance, source_missing: true };
        marked.push(item);
      } else if (prov.source_missing) {
        marked.push(item);
      }
    }
    return marked;
  }

  // ---------------------------------------------------------------------------
  // Feedback, History, Ops, Rollback
  // ---------------------------------------------------------------------------

  async feedback(input: FeedbackInput, actorContext?: unknown, permissionToken?: string): Promise<MemoryItem> {
    void actorContext;
    void permissionToken;
    if (!input || !input.memoryId) throw new PigException('PIG_INVALID_ARGUMENT', 'feedback requires memoryId');
    const item = this.getItem(input.memoryId);
    if (!item) throw new PigException('PIG_NOT_FOUND', `memory not found: ${input.memoryId}`);

    if (input.action === 'edit' && (!input.newBody || !input.newBody.trim())) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'feedback edit requires non-empty newBody');
    }

    let vec: Float32Array | null = null;
    if (input.action === 'edit' && this.embedder) {
      try {
        const res = await this.embedder([input.newBody!]);
        const v = res?.[0] as any;
        if (v instanceof Float32Array) vec = v;
        else if (Array.isArray(v)) vec = new Float32Array(v);
      } catch {
        vec = null;
      }
    }

    return this.db.tx(() => {
      const fresh = this.getItem(input.memoryId)!;
      const before = fresh;
      const batchId = genId('batch');

      if (input.action === 'confirm') {
        const next: MemoryItem = {
          ...fresh,
          maturity: 'confirmed',
          status: fresh.status === 'superseded' ? fresh.status : 'active',
          provenance: { ...fresh.provenance, promotedBy: 'user' },
          rev: fresh.rev + 1,
          hlc: this.nextHlc(),
        };
        this.updateItemRow(next);
        this.raw.prepare('UPDATE memory_vectors SET rev=? WHERE memory_id=?').run(next.rev, next.memoryId);
        this.writeOp({
          batchId,
          memoryId: next.memoryId,
          opType: 'promote',
          payload: { before, promotedBy: 'user', after: { maturity: 'confirmed', provenance: next.provenance, rev: next.rev } },
        });
        return next;
      }

      if (input.action === 'reject' || input.action === 'tombstone') {
        const next: MemoryItem = {
          ...fresh,
          status: 'tombstoned',
          rev: fresh.rev + 1,
          hlc: this.nextHlc(),
        };
        this.updateItemRow(next);
        this.syncFts(next.memoryId, next.body, true);
        const op = this.writeOp({
          batchId,
          memoryId: next.memoryId,
          opType: 'tombstone',
          payload: { before, reason: input.action, rev: next.rev },
        });
        this.raw
          .prepare('INSERT INTO memory_tombstones (memory_id, hlc, deleted_at, op_id) VALUES (?, ?, ?, ?) ON CONFLICT(memory_id) DO NOTHING')
          .run(next.memoryId, next.hlc, nowIso(), op.opId);

        if (input.action === 'reject' && input.suppressSimilar === true) {
          const erow = this.raw.prepare('SELECT * FROM memory_edges WHERE memory_id=?').get(next.memoryId) as any;
          const er = erow ? rowToEdge(erow) : null;
          const edgeNorm: NormalizedEdge = {
            subjectEntityId: er?.subjectEntityId ?? next.subjectId,
            predicate: er?.predicate ?? 'RELATED_TO',
            objectEntityId: er?.objectEntityId ?? null,
            objectLiteral: er?.objectLiteral ?? null,
            polarity: (er?.polarity as any) ?? 'positive',
            strength: er?.strength ?? null,
            qualifiersJson: er?.qualifiersJson ?? null,
          };
          const pk = patternKeyFor(next.subjectId, edgeNorm, next.body, next.attrs);
          let expiresAt: number | null = null;
          if (input.ttlMs != null && Number.isFinite(Number(input.ttlMs))) expiresAt = Date.now() + Number(input.ttlMs);
          else if (input.expiresAt != null) {
            const t = typeof input.expiresAt === 'string' ? Date.parse(input.expiresAt) : Number(input.expiresAt);
            if (Number.isFinite(t)) expiresAt = t;
          }
          const sourceEpisodeRef = String(next.provenance?.episodeId ?? next.provenance?.sessionObjectRef ?? next.memoryId);
          this.raw
            .prepare(
              'INSERT INTO suppression_rules (rule_id, subject_type, subject_id, pattern_key, source_episode_ref, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
            )
            .run(genId('sup'), next.subjectType, next.subjectId, pk, sourceEpisodeRef, expiresAt);
        }
        return next;
      }

      // edit
      const next: MemoryItem = {
        ...fresh,
        body: input.newBody!.trim(),
        rev: fresh.rev + 1,
        hlc: this.nextHlc(),
      };
      this.updateItemRow(next);
      this.syncFts(next.memoryId, next.body, false);
      if (vec) this.upsertVector(next.memoryId, vec, next.rev);
      else this.raw.prepare('DELETE FROM memory_vectors WHERE memory_id=?').run(next.memoryId);
      this.writeOp({
        batchId,
        memoryId: next.memoryId,
        opType: 'edit',
        payload: { before, after: { body: next.body, rev: next.rev } },
      });
      return next;
    });
  }

  history(memoryId: string): MemoryItem[] {
    const allRows = this.raw.prepare('SELECT * FROM memory_items').all() as any[];
    const all = allRows.map(rowToItem);
    const byId = new Map<string, MemoryItem>();
    for (const it of all) byId.set(it.memoryId, it);
    const target = byId.get(memoryId);
    if (!target) return [];

    // Walk supersedes chain in both directions
    const visited = new Set<string>([memoryId]);
    const queue: string[] = [memoryId];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      const item = byId.get(cur);
      if (item) {
        for (const sid of item.supersedes) {
          if (!visited.has(sid) && byId.has(sid)) { visited.add(sid); queue.push(sid); }
        }
      }
      for (const candidate of all) {
        if (candidate.supersedes.includes(cur) && !visited.has(candidate.memoryId)) {
          visited.add(candidate.memoryId);
          queue.push(candidate.memoryId);
        }
      }
    }
    const out = [...visited].map((id) => byId.get(id)!).filter(Boolean);
    out.sort((a, b) => {
      const ta = Date.parse(a.recordedAt);
      const tb = Date.parse(b.recordedAt);
      if (ta !== tb && Number.isFinite(ta) && Number.isFinite(tb)) return ta - tb;
      return a.recordedAt < b.recordedAt ? -1 : a.recordedAt > b.recordedAt ? 1 : a.memoryId < b.memoryId ? -1 : 1;
    });
    return out;
  }

  private rowToOp(r: any): MemoryOpRecord {
    const payload = safeJsonParse<Record<string, any>>(r.payload_json, {});
    return {
      seq: Number(r.seq),
      opId: String(r.op_id),
      batchId: r.batch_id ?? null,
      memoryId: String(r.memory_id),
      opType: String(r.op_type),
      payload,
      payloadJson: String(r.payload_json),
      causalDeps: safeJsonParse<string[]>(r.causal_deps_json, []),
      hlc: String(r.hlc),
      createdAt: String(r.created_at),
    };
  }

  batchOps(batchId: string): MemoryOpRecord[] {
    const rows = this.raw.prepare('SELECT * FROM memory_ops WHERE batch_id=? ORDER BY seq ASC').all(batchId) as any[];
    return rows.map((r) => this.rowToOp(r));
  }

  rollbackBatch(batchId: string, permissionToken?: string): MemoryOpRecord[] {
    void permissionToken;
    const rows = this.raw
      .prepare("SELECT * FROM memory_ops WHERE batch_id=? AND op_type != 'rollback' ORDER BY seq DESC")
      .all(batchId) as any[];
    const allRollbackRows = this.raw.prepare("SELECT payload_json FROM memory_ops WHERE op_type='rollback'").all() as any[];
    const alreadyRolled = new Set<string>();
    for (const rr of allRollbackRows) {
      const p = safeJsonParse<Record<string, any>>(rr.payload_json, {});
      if (p.rollbackOfOpId) alreadyRolled.add(String(p.rollbackOfOpId));
    }

    const originals = rows.map((r) => this.rowToOp(r)).filter((op) => !alreadyRolled.has(op.opId));
    if (originals.length === 0) return [];

    return this.db.tx(() => {
      const compensations: MemoryOpRecord[] = [];
      for (const op of originals) {
        const cur = this.getItem(op.memoryId);
        if (op.opType === 'add') {
          if (cur && cur.status !== 'tombstoned') {
            const next: MemoryItem = {
              ...cur,
              status: 'tombstoned',
              validTo: nowIso(),
              rev: cur.rev + 1,
              hlc: this.nextHlc(),
            };
            this.updateItemRow(next);
            this.syncFts(next.memoryId, next.body, true);
            compensations.push(this.writeOp({
              batchId,
              memoryId: next.memoryId,
              opType: 'rollback',
              payload: { rollbackOfOpId: op.opId, rollbackBatchId: batchId, action: 'tombstone', before: cur, after: { status: 'tombstoned' } },
              causalDeps: [op.opId],
            }));
          }
        } else if (op.opType === 'supersede') {
          const beforeItem = (op.payload.before as MemoryItem) ?? null;
          if (cur && beforeItem) {
            const next: MemoryItem = {
              ...cur,
              status: (beforeItem.status ?? 'active') as MemoryStatus,
              validTo: beforeItem.validTo ?? null,
              maturity: beforeItem.maturity ?? cur.maturity,
              rev: cur.rev + 1,
              hlc: this.nextHlc(),
            };
            this.updateItemRow(next);
            this.syncFts(next.memoryId, next.body, next.status === 'tombstoned');
            compensations.push(this.writeOp({
              batchId,
              memoryId: next.memoryId,
              opType: 'rollback',
              payload: { rollbackOfOpId: op.opId, rollbackBatchId: batchId, action: 'restore', item: next, before: cur },
              causalDeps: [op.opId],
            }));
          }
        } else if (op.opType === 'reinforce' || op.opType === 'promote' || op.opType === 'edit' || op.opType === 'tombstone') {
          const beforeItem = (op.payload.before as MemoryItem) ?? null;
          if (cur && beforeItem) {
            const bodyChanged = beforeItem.body !== cur.body;
            const next: MemoryItem = {
              ...beforeItem,
              memoryId: cur.memoryId,
              rev: cur.rev + 1,
              hlc: this.nextHlc(),
            };
            this.updateItemRow(next);
            this.syncFts(next.memoryId, next.body, next.status === 'tombstoned');
            if (bodyChanged) this.raw.prepare('DELETE FROM memory_vectors WHERE memory_id=?').run(next.memoryId);
            compensations.push(this.writeOp({
              batchId,
              memoryId: next.memoryId,
              opType: 'rollback',
              payload: { rollbackOfOpId: op.opId, rollbackBatchId: batchId, action: 'restore', item: next, before: cur },
              causalDeps: [op.opId],
            }));
          }
        }
      }
      // Merge rollback summary into batch diff for audit
      this.mergeDiff(batchId, {});
      return compensations;
    });
  }

  // ---------------------------------------------------------------------------
  // Deterministic memory_ops 5-step merge
  // ---------------------------------------------------------------------------

  private normalizeRemoteOp(raw: any): MemoryOpRecord {
    const payloadJsonRaw = raw.payload_json ?? raw.payloadJson;
    let payload: Record<string, any> = raw.payload && typeof raw.payload === 'object'
      ? (raw.payload as Record<string, any>)
      : (typeof payloadJsonRaw === 'string' ? safeJsonParse<Record<string, any>>(payloadJsonRaw, {}) : {});
    const causalRaw = raw.causal_deps_json ?? raw.causalDeps ?? raw.causal_deps;
    const causalDeps = Array.isArray(causalRaw)
      ? causalRaw.map(String)
      : typeof causalRaw === 'string' ? safeJsonParse<string[]>(causalRaw, []) : [];
    return {
      seq: raw.seq != null ? Number(raw.seq) : undefined,
      opId: String(raw.opId ?? raw.op_id),
      batchId: raw.batchId ?? raw.batch_id ?? null,
      memoryId: String(raw.memoryId ?? raw.memory_id),
      opType: String(raw.opType ?? raw.op_type),
      payload,
      payloadJson: typeof payloadJsonRaw === 'string' ? payloadJsonRaw : JSON.stringify(payload),
      causalDeps,
      hlc: String(raw.hlc ?? ''),
      createdAt: String(raw.createdAt ?? raw.created_at ?? new Date().toISOString()),
    };
  }

  private topoSortOps(ops: MemoryOpRecord[]): MemoryOpRecord[] {
    const byId = new Map<string, MemoryOpRecord>();
    for (const op of ops) byId.set(op.opId, op);
    const indeg = new Map<string, number>();
    const children = new Map<string, string[]>();
    for (const op of ops) { indeg.set(op.opId, 0); children.set(op.opId, []); }
    for (const op of ops) {
      for (const dep of op.causalDeps) {
        if (dep !== op.opId && byId.has(dep)) {
          children.get(dep)!.push(op.opId);
          indeg.set(op.opId, (indeg.get(op.opId) ?? 0) + 1);
        }
      }
    }
    const cmp = (a: string, b: string) => {
      const oa = byId.get(a)!;
      const ob = byId.get(b)!;
      const c = compareHlc(oa.hlc, ob.hlc);
      return c !== 0 ? c : (a < b ? -1 : a > b ? 1 : 0);
    };
    const ready = ops.filter((o) => indeg.get(o.opId) === 0).map((o) => o.opId).sort(cmp);
    const out: MemoryOpRecord[] = [];
    const emitted = new Set<string>();
    while (ready.length > 0) {
      ready.sort(cmp);
      const cur = ready.shift()!;
      if (emitted.has(cur)) continue;
      emitted.add(cur);
      out.push(byId.get(cur)!);
      for (const ch of children.get(cur) ?? []) {
        indeg.set(ch, (indeg.get(ch) ?? 0) - 1);
        if (indeg.get(ch) === 0) ready.push(ch);
      }
    }
    const remaining = ops.filter((o) => !emitted.has(o.opId)).map((o) => o.opId).sort(cmp);
    for (const id of remaining) out.push(byId.get(id)!);
    return out;
  }

  private isCausalAncestor(ancestorOpId: string, descendantOpId: string, cache: Map<string, Set<string>>): boolean {
    const cached = cache.get(descendantOpId);
    if (cached) return cached.has(ancestorOpId);
    const visited = new Set<string>();
    const queue: string[] = [descendantOpId];
    while (queue.length > 0 && visited.size < 5000) {
      const cur = queue.shift()!;
      if (visited.has(cur)) continue;
      visited.add(cur);
      const row = this.raw.prepare('SELECT causal_deps_json FROM memory_ops WHERE op_id=?').get(cur) as any;
      const deps = row ? safeJsonParse<string[]>(row.causal_deps_json, []) : [];
      for (const d of deps) {
        if (d === ancestorOpId) return true;
        if (!visited.has(d)) queue.push(d);
      }
    }
    cache.set(descendantOpId, visited);
    return visited.has(ancestorOpId);
  }

  mergeRemoteOps(ops: MemoryOpRecord[] | any[]): { applied: number; skippedDuplicate: number; conflicts: string[] } {
    // Step 1: dedupe by op_id (within payload and against local log)
    const norm = (ops ?? []).map((o) => this.normalizeRemoteOp(o)).filter((o) => o.opId && o.opId !== 'undefined' && o.memoryId);
    const uniqueInBatch = new Map<string, MemoryOpRecord>();
    for (const op of norm) if (!uniqueInBatch.has(op.opId)) uniqueInBatch.set(op.opId, op);
    const existingRows = this.raw.prepare('SELECT op_id FROM memory_ops').all() as any[];
    const existingIds = new Set<string>(existingRows.map((r) => String(r.op_id)));
    const toInsert = [...uniqueInBatch.values()].filter((o) => !existingIds.has(o.opId));
    const skippedDuplicate = (ops?.length ?? 0) - toInsert.length;

    if (toInsert.length === 0) {
      return { applied: 0, skippedDuplicate, conflicts: [] };
    }

    const ordered = this.topoSortOps(toInsert);
    const conflicts = new Set<string>();
    const touchedIds = new Set<string>();

    this.db.tx(() => {
      // Persist append-only log entries verbatim (never overwrite existing op rows)
      for (const op of ordered) {
        touchedIds.add(op.memoryId);
        if (op.opType === 'supersede' && op.payload.supersededBy) touchedIds.add(String(op.payload.supersededBy));
        this.raw
          .prepare(
            `INSERT INTO memory_ops (op_id, batch_id, memory_id, op_type, payload_json, causal_deps_json, hlc, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            op.opId,
            op.batchId ?? null,
            op.memoryId,
            op.opType,
            canonicalJsonStringify(op.payload ?? {}),
            JSON.stringify(op.causalDeps ?? []),
            op.hlc || this.nextHlc(),
            op.createdAt,
          );
      }

      // Steps 2~5: fold deterministic state per memoryId, tombstone anti-resurrection, conflict contested, rebuild derived indexes
      const ancestorCache = new Map<string, Set<string>>();
      for (const mid of touchedIds) {
        const allOpRows = this.raw.prepare('SELECT * FROM memory_ops WHERE memory_id=?').all(mid) as any[];
        const memOps = this.topoSortOps(allOpRows.map((r) => this.rowToOp(r)));
        const prevTomb = this.raw.prepare('SELECT * FROM memory_tombstones WHERE memory_id=?').get(mid) as any;

        let state: { item: MemoryItem; edge: MemoryEdge | null } | null = null;
        let tombstoneSeen = Boolean(prevTomb);
        let tombHlc = prevTomb ? String(prevTomb.hlc) : '';
        const bodyEdits: MemoryOpRecord[] = [];

        for (const op of memOps) {
          const p = op.payload ?? {};
          if (op.opType === 'add') {
            const rawItem: any = p.item ?? (p.memoryId ? p : null);
            if (!rawItem) continue;
            const item = this.coerceItem(rawItem);
            const edge = p.edge ? this.coerceEdge(p.edge, item.memoryId) : this.defaultEdgeFor(item);
            if (state === null) {
              state = { item, edge };
            } else {
              // Duplicate/concurrent add of same id
              if (!sameObjectValue(state.edge ?? {}, edge) && (edge.objectEntityId || edge.objectLiteral)) {
                // Only mark contested if bodies actually differ in meaning and concurrent
                if (normalizeText(state.item.body) !== normalizeText(item.body)) {
                  const cg = state.item.conflictGroupId ?? `cg_${hashHex([...memOps].map((o) => o.opId).sort().slice(0, 4).join('|')).slice(0, 20)}`;
                  state.item.maturity = 'contested';
                  state.item.conflictGroupId = cg;
                }
              }
              // Keep latest HLC content deterministically
              if (compareHlc(item.hlc || op.hlc, state.item.hlc) > 0) {
                state.item = { ...item, memoryId: mid, status: state.item.status };
              }
            }
          } else if (op.opType === 'edit') {
            if (!state) continue;
            const newBody = String(p.after?.body ?? p.newBody ?? p.body ?? '');
            if (!newBody) continue;
            const prevBody = state.item.body;
            const prevEdit = bodyEdits.length > 0 ? bodyEdits[bodyEdits.length - 1]! : null;
            if (prevEdit && newBody !== prevBody) {
              // Concurrent if remote edit did not causally descend from previous edit
              const descends = this.isCausalAncestor(prevEdit.opId, op.opId, ancestorCache)
                || (op.causalDeps ?? []).includes(prevEdit.opId);
              const beforeBody = String((p.before as any)?.body ?? prevBody);
              if (!descends && beforeBody !== newBody && newBody !== prevBody) {
                // True concurrent conflicting edit: mark contested with deterministic groupId
                const groupOps = [prevEdit.opId, op.opId].sort();
                const cg = state.item.conflictGroupId ?? `cg_${hashHex(groupOps.join('|')).slice(0, 20)}`;
                state.item.conflictGroupId = cg;
                state.item.maturity = 'contested';
                conflicts.add(mid);
                // Deterministic winner by HLC for stored body while contested label stays
                if (compareHlc(op.hlc, prevEdit.hlc) > 0) state.item.body = newBody;
                bodyEdits.push(op);
                continue;
              }
            }
            state.item.body = newBody;
            if (p.after?.rev != null) state.item.rev = Math.max(state.item.rev, Number(p.after.rev));
            bodyEdits.push(op);
          } else if (op.opType === 'reinforce') {
            if (!state || tombstoneSeen) continue;
            const after = p.after ?? {};
            if (after.lastReinforcedAt) state.item.lastReinforcedAt = String(after.lastReinforcedAt);
            if (after.provenance) state.item.provenance = { ...state.item.provenance, ...after.provenance };
          } else if (op.opType === 'promote') {
            if (!state || tombstoneSeen) continue;
            const after = p.after ?? {};
            state.item.maturity = 'confirmed';
            if (after.provenance) state.item.provenance = { ...state.item.provenance, ...after.provenance };
            if (after.lastReinforcedAt) state.item.lastReinforcedAt = String(after.lastReinforcedAt);
          } else if (op.opType === 'supersede') {
            if (!state || tombstoneSeen) continue;
            state.item.status = 'superseded';
            if (p.validTo || p.after?.validTo) state.item.validTo = String(p.validTo ?? p.after?.validTo);
          } else if (op.opType === 'tombstone') {
            tombstoneSeen = true;
            tombHlc = tombHlc || op.hlc;
            if (state) {
              state.item.status = 'tombstoned';
              state.item.rev += 1;
            }
          } else if (op.opType === 'rollback') {
            if (!tombstoneSeen && p.action === 'restore' && p.item) {
              const restored = this.coerceItem(p.item);
              if (state) {
                state.item = { ...restored, memoryId: mid, rev: Math.max(state.item.rev, restored.rev) + 1, hlc: op.hlc };
              } else {
                state = { item: restored, edge: this.defaultEdgeFor(restored) };
              }
            }
          }
        }

        // Ensure materialized row exists for tombstones that arrived before add or for ops on existing local rows
        if (!state) {
          const localRow = this.raw.prepare('SELECT * FROM memory_items WHERE memory_id=?').get(mid) as any;
          if (localRow) {
            state = { item: rowToItem(localRow), edge: null };
            const erow = this.raw.prepare('SELECT * FROM memory_edges WHERE memory_id=?').get(mid) as any;
            state.edge = erow ? rowToEdge(erow) : this.defaultEdgeFor(state.item);
          } else if (tombstoneSeen) {
            state = {
              item: {
                memoryId: mid,
                namespace: 'personal',
                kind: 'fact',
                subjectType: 'user',
                subjectId: 'user',
                subject: { type: 'user', id: 'user' },
                body: '',
                maturity: 'confirmed',
                status: 'tombstoned',
                sourceKind: 'user_stated',
                confidence: 1,
                validFrom: tombHlc ? (tombHlc.slice(0, 24)) : nowIso(),
                validTo: null,
                recordedAt: nowIso(),
                lastReinforcedAt: nowIso(),
                supersedes: [],
                sensitivity: 'normal',
                scopeNamespace: 'personal',
                rev: 1,
                hlc: tombHlc || nowIso(),
                attrs: {},
                provenance: {},
                allowedPurposes: [],
                epistemic: { sourceKind: 'user_stated', confidence: 1 },
                scope: { aclNamespace: 'personal', sensitivity: 'normal', allowedPurposes: [] },
              },
              edge: null,
            };
          }
        }

        if (state) {
          // Permanent tombstone wins (anti-resurrection across partitions)
          const tombNow = this.raw.prepare('SELECT * FROM memory_tombstones WHERE memory_id=?').get(mid) as any;
          if (tombstoneSeen || tombNow) {
            state.item.status = 'tombstoned';
          }
          const edge = state.edge ?? this.defaultEdgeFor(state.item);
          const existingLocal = this.raw.prepare('SELECT * FROM memory_items WHERE memory_id=?').get(mid) as any;
          state.item.epistemic = { sourceKind: state.item.sourceKind, confidence: state.item.confidence };
          state.item.scope = { aclNamespace: state.item.scopeNamespace, sensitivity: state.item.sensitivity, allowedPurposes: state.item.allowedPurposes };
          state.item.subject = { type: state.item.subjectType, id: state.item.subjectId };
          if (existingLocal) this.updateItemRow(state.item);
          else this.insertItemRow(state.item);
          this.upsertEdge({ ...edge, memoryId: mid });
          this.syncFts(mid, state.item.body, state.item.status === 'tombstoned');
          this.raw.prepare('UPDATE memory_vectors SET rev=? WHERE memory_id=?').run(state.item.rev, mid);
          if (state.item.status === 'tombstoned') {
            this.raw
              .prepare('INSERT INTO memory_tombstones (memory_id, hlc, deleted_at, op_id) VALUES (?, ?, ?, ?) ON CONFLICT(memory_id) DO NOTHING')
              .run(mid, state.item.hlc || tombHlc || nowIso(), nowIso(), null);
          }
        }
      }

      this.kvSet('indexes_dirty_at', nowIso());
    });

    return { applied: toInsert.length, skippedDuplicate, conflicts: [...conflicts].sort() };
  }

  private defaultEdgeFor(item: MemoryItem): MemoryEdge {
    return {
      memoryId: item.memoryId,
      subjectEntityId: item.subjectId,
      predicate: 'RELATED_TO',
      objectEntityId: null,
      objectLiteral: item.body.slice(0, 120) || ' ',
      polarity: 'positive',
    };
  }

  private coerceEdge(rawEdge: any, memoryId: string): MemoryEdge {
    return {
      memoryId,
      subjectEntityId: String(rawEdge.subjectEntityId ?? rawEdge.subject_entity_id ?? ''),
      predicate: String(rawEdge.predicate ?? 'RELATED_TO'),
      objectEntityId: rawEdge.objectEntityId ?? rawEdge.object_entity_id ?? null,
      objectLiteral: rawEdge.objectEntityId || rawEdge.object_entity_id
        ? null
        : String(rawEdge.objectLiteral ?? rawEdge.object_literal ?? 'value'),
      polarity: rawEdge.polarity ?? 'positive',
      strength: rawEdge.strength ?? null,
      qualifiersJson: rawEdge.qualifiersJson ?? rawEdge.qualifiers_json ?? (rawEdge.qualifiers ? JSON.stringify(rawEdge.qualifiers) : null),
    };
  }

  private coerceItem(raw: any): MemoryItem {
    const item = { ...raw } as MemoryItem;
    if (!item.subject && item.subjectType && item.subjectId) item.subject = { type: item.subjectType, id: item.subjectId };
    if (!item.subjectType && item.subject) item.subjectType = item.subject.type;
    if (!item.subjectId && item.subject) item.subjectId = item.subject.id;
    item.attrs = item.attrs ?? {};
    item.provenance = item.provenance ?? {};
    item.supersedes = Array.isArray(item.supersedes) ? item.supersedes : [];
    item.allowedPurposes = Array.isArray(item.allowedPurposes) ? item.allowedPurposes : [];
    item.epistemic = item.epistemic ?? { sourceKind: item.sourceKind, confidence: item.confidence };
    item.scope = item.scope ?? { aclNamespace: item.scopeNamespace, sensitivity: item.sensitivity, allowedPurposes: item.allowedPurposes };
    return item;
  }

  // ---------------------------------------------------------------------------
  // Provisional view, export, render, Skill cards
  // ---------------------------------------------------------------------------

  renderMemoryBlock(item: MemoryItem): string {
    return renderMemoryBlock(item);
  }

  listProvisional(opts?: { namespace?: string; subjectId?: string; limit?: number; includeDormant?: boolean }): MemoryItem[] {
    const where = ["maturity = 'provisional'", "status = 'active'"];
    const params: any[] = [];
    if (opts?.namespace) { where.push('namespace=?'); params.push(opts.namespace); }
    if (opts?.subjectId) { where.push('subject_id=?'); params.push(opts.subjectId); }
    const limit = opts?.limit && opts.limit > 0 ? opts.limit : 1000;
    const rows = this.raw
      .prepare(`SELECT * FROM memory_items WHERE ${where.join(' AND ')} ORDER BY last_reinforced_at DESC LIMIT ?`)
      .all(...params, limit) as any[];
    const nowMs = Date.now();
    return rows
      .map(rowToItem)
      .filter((it) => {
        if (opts?.includeDormant !== false) return true;
        const eff = this.discountForMaturity(it.maturity) * this.decayForItem(it.kind, it.maturity, it.lastReinforcedAt, nowMs);
        return eff >= DORMANT_THRESHOLD;
      });
  }

  exportMarkdown(memoryId?: string): string {
    const renderOne = (item: MemoryItem): string => {
      const edge = this.getEdge(item.memoryId);
      const lines: string[] = [];
      lines.push(`# 记忆 ${item.memoryId}`);
      lines.push('');
      lines.push(`- memoryId: ${item.memoryId}`);
      lines.push(`- kind: ${item.kind}`);
      lines.push(`- maturity: ${item.maturity}`);
      lines.push(`- status: ${item.status}`);
      lines.push(`- sourceKind: ${item.sourceKind}`);
      lines.push(`- confidence: ${item.confidence}`);
      lines.push(`- subject: ${item.subjectType}:${item.subjectId}`);
      lines.push(`- namespace: ${item.namespace} (scope: ${item.scopeNamespace})`);
      lines.push(`- sensitivity: ${item.sensitivity}`);
      lines.push(`- validFrom: ${item.validFrom}`);
      lines.push(`- validTo: ${item.validTo ?? 'null'}`);
      lines.push(`- recordedAt: ${item.recordedAt}`);
      lines.push(`- lastReinforcedAt: ${item.lastReinforcedAt}`);
      lines.push(`- rev: ${item.rev}`);
      lines.push(`- hlc: ${item.hlc}`);
      if (item.supersedes.length) lines.push(`- supersedes: ${item.supersedes.join(', ')}`);
      lines.push('');
      lines.push('## 内容');
      lines.push('');
      if (item.maturity !== 'confirmed') lines.push(renderMemoryBlock(item));
      else lines.push(item.body);
      lines.push('');
      if (edge) {
        const obj = edge.objectEntityId ? `entity:${edge.objectEntityId}` : JSON.stringify(edge.objectLiteral);
        lines.push(`## 关系边`);
        lines.push('');
        lines.push(`(${edge.subjectEntityId}) -[${edge.predicate}, ${edge.polarity}]-> ${obj}`);
        lines.push('');
      }
      lines.push('## Provenance');
      lines.push('');
      lines.push('```json');
      lines.push(JSON.stringify(item.provenance ?? {}, null, 2));
      lines.push('```');
      return lines.join('\n');
    };

    if (memoryId) {
      const item = this.getItem(memoryId);
      if (!item) throw new PigException('PIG_NOT_FOUND', `memory not found: ${memoryId}`);
      return renderOne(item);
    }
    const rows = this.raw.prepare("SELECT * FROM memory_items WHERE status != 'tombstoned' ORDER BY recorded_at ASC").all() as any[];
    return rows.map((r) => renderOne(rowToItem(r))).join('\n\n---\n\n');
  }

  recordSkillIndexCard(card: SkillIndexCard): SkillIndexCard {
    if (!card || !card.skillId) throw new PigException('PIG_INVALID_ARGUMENT', 'skill index card requires skillId');
    const norm: SkillIndexCard = {
      skillId: card.skillId,
      name: card.name ?? card.skillId,
      description: card.description ?? '',
      whenToUse: card.whenToUse ?? '',
      version: card.version ?? '0.0.0',
      entryObjectRef: card.entryObjectRef ?? '',
      requiredPermissions: Array.isArray(card.requiredPermissions) ? card.requiredPermissions : [],
      successCount: Number(card.successCount ?? 0),
      failCount: Number(card.failCount ?? 0),
      tags: Array.isArray(card.tags) ? card.tags : [],
    };
    const now = nowIso();
    this.db.tx(() => {
      const existing = this.raw.prepare('SELECT success_count, fail_count FROM skill_index_cards WHERE skill_id=?').get(norm.skillId) as any;
      const sc = existing ? Number(existing.success_count) : norm.successCount!;
      const fc = existing ? Number(existing.fail_count) : norm.failCount!;
      this.raw
        .prepare(
          `INSERT INTO skill_index_cards
            (skill_id, name, description, when_to_use, version, entry_object_ref, required_permissions_json, success_count, fail_count, tags_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(skill_id) DO UPDATE SET
             name=excluded.name, description=excluded.description, when_to_use=excluded.when_to_use, version=excluded.version,
             entry_object_ref=excluded.entry_object_ref, required_permissions_json=excluded.required_permissions_json,
             tags_json=excluded.tags_json, updated_at=excluded.updated_at`,
        )
        .run(
          norm.skillId,
          norm.name,
          norm.description,
          norm.whenToUse,
          norm.version,
          norm.entryObjectRef,
          JSON.stringify(norm.requiredPermissions),
          sc,
          fc,
          JSON.stringify(norm.tags ?? []),
          now,
          now,
        );
    });
    return this.getSkillCard(norm.skillId)!;
  }

  private rowToSkillCard(r: any): SkillIndexCard {
    return {
      skillId: String(r.skill_id),
      name: String(r.name),
      description: String(r.description ?? ''),
      whenToUse: String(r.when_to_use ?? ''),
      version: String(r.version ?? ''),
      entryObjectRef: String(r.entry_object_ref ?? ''),
      requiredPermissions: safeJsonParse<string[]>(r.required_permissions_json, []),
      successCount: Number(r.success_count ?? 0),
      failCount: Number(r.fail_count ?? 0),
      tags: safeJsonParse<string[]>(r.tags_json, []),
    };
  }

  getSkillCard(skillId: string): SkillIndexCard | null {
    const row = this.raw.prepare('SELECT * FROM skill_index_cards WHERE skill_id=?').get(skillId) as any;
    return row ? this.rowToSkillCard(row) : null;
  }

  skillListCandidates(q?: { keywords?: string[]; contextSummary?: string; tags?: string[]; limit?: number } | string): Array<SkillIndexCard & { score?: number }> {
    const opts = typeof q === 'string' ? { contextSummary: q } : (q ?? {});
    const keywordTerms = [
      ...(Array.isArray(opts.keywords) ? opts.keywords : []),
      ...(opts.contextSummary ? tokenizeForFts(opts.contextSummary).split(' ').filter(Boolean) : []),
    ].map((s) => String(s).toLowerCase().trim()).filter(Boolean);
    const tagFilter = (opts.tags ?? []).map((t) => t.toLowerCase());

    const rows = this.raw.prepare('SELECT * FROM skill_index_cards').all() as any[];
    const scored: Array<SkillIndexCard & { score?: number }> = [];
    for (const r of rows) {
      const card = this.rowToSkillCard(r);
      const hay = `${card.name} ${card.description} ${card.whenToUse} ${card.skillId} ${(card.tags ?? []).join(' ')}`.toLowerCase();
      const hayTokens = new Set(tokenizeForFts(hay).split(' ').filter(Boolean));
      let score = 0;
      if (keywordTerms.length > 0) {
        for (const kw of uniq(keywordTerms)) {
          if (kw.length < 2 && !/^[a-z0-9]$/i.test(kw)) continue;
          if (hay.includes(kw) || hayTokens.has(kw)) score += 2;
        }
      } else score = 1;
      for (const tag of tagFilter) {
        if ((card.tags ?? []).some((t) => t.toLowerCase() === tag)) score += 4;
      }
      if (score <= 0) continue;
      scored.push({ ...card, score });
    }
    scored.sort((a, b) => {
      if ((b.score ?? 0) !== (a.score ?? 0)) return (b.score ?? 0) - (a.score ?? 0);
      const sa = (a.successCount ?? 0) - (a.failCount ?? 0);
      const sb = (b.successCount ?? 0) - (b.failCount ?? 0);
      return sb - sa || (a.skillId < b.skillId ? -1 : 1);
    });
    return scored.slice(0, opts.limit && opts.limit > 0 ? opts.limit : 10);
  }

  recordSkillOutcome(skillId: string, ok: boolean): SkillIndexCard | null {
    this.db.tx(() => {
      if (ok) {
        this.raw.prepare('UPDATE skill_index_cards SET success_count=success_count+1, updated_at=? WHERE skill_id=?').run(nowIso(), skillId);
      } else {
        this.raw.prepare('UPDATE skill_index_cards SET fail_count=fail_count+1, updated_at=? WHERE skill_id=?').run(nowIso(), skillId);
      }
    });
    return this.getSkillCard(skillId);
  }

  rebuildIndexes(): void {
    this.db.tx(() => {
      this.raw.prepare('DELETE FROM memory_fts').run();
      const rows = this.raw.prepare('SELECT memory_id, body, status FROM memory_items').all() as any[];
      const ins = this.raw.prepare('INSERT INTO memory_fts (memory_id, tokenized) VALUES (?, ?)');
      for (const r of rows) {
        if (String(r.status) !== 'tombstoned') ins.run(String(r.memory_id), tokenizeForFts(String(r.body)));
      }
      this.kvSet('indexes_rebuilt_at', nowIso());
    });
  }
}

function nowIso(): string {
  return new Date().toISOString();
}
