import { sha256Hex, tokenizeForFts } from '@pig/storage';
import type {
  MemoryEdge,
  MemoryItem,
  MemoryKind,
  Maturity,
  MemoryProvenance,
  Sensitivity,
  SourceKind,
  ProposeEdgeInput,
} from './types.js';

export const MEMORY_KINDS: readonly string[] = [
  'profile',
  'preference',
  'fact',
  'episode_summary',
  'relationship',
  'project_state',
  'experience',
];

export const SOURCE_KINDS: readonly string[] = ['user_stated', 'tool_derived', 'observed', 'inferred'];

export const SOURCE_PRIORITY: Record<string, number> = {
  user_stated: 4,
  tool_derived: 3,
  observed: 2,
  inferred: 1,
};

export const FUNCTIONAL_PREDICATES = new Set(['LIVES_AT', 'LOCATED_AT']);

export const BLACKLIST_RE =
  /health|diagnosis|mental|心理|诊断|健康|财务账户|bank|account|password|token|密钥|密码|credential|宗教|政治立场|permission_grant|权限授权|对外承诺|promise/i;

export const SENSITIVE_NAMESPACE_RE = /^(restricted|secrets?|vault|credentials?)([.:_/]|$)/i;

export const HALF_LIFE_DAYS = {
  provisionalPreference: 21,
  experience: 90,
  confirmedPreference: 365,
} as const;

export const PROVISIONAL_DISCOUNT = 0.75;
export const DORMANT_THRESHOLD = 0.2;
export const DAY_MS = 86_400_000;

export function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (raw == null) return fallback;
  if (typeof raw !== 'string') return (raw as T) ?? fallback;
  try {
    const v = JSON.parse(raw);
    return (v ?? fallback) as T;
  } catch {
    return fallback;
  }
}

export function hashHex(input: string): string {
  const raw = String(sha256Hex(input)).replace(/^sha256:/i, '');
  return raw.replace(/[^a-fA-F0-9]/g, '').slice(0, 32) || fallbackHash(input);
}

function fallbackHash(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    h1 = Math.imul(h1 ^ input.charCodeAt(i), 16777619) >>> 0;
    h2 = Math.imul(h2 ^ input.charCodeAt(i), 2246822519) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

export function rowToItem(row: any): MemoryItem {
  const provenance = safeJsonParse<MemoryProvenance>(row.provenance_json, {});
  const attrs = safeJsonParse<Record<string, unknown>>(row.attrs_json, {});
  const supersedes = safeJsonParse<string[]>(row.supersedes_json, []);
  const allowedPurposes = safeJsonParse<string[]>(row.allowed_purposes_json, []);
  const sourceKind = row.source_kind as SourceKind;
  const confidence = Number(row.confidence);
  const sensitivity = (row.sensitivity ?? 'normal') as Sensitivity;
  const scopeNamespace = String(row.scope_namespace);
  return {
    memoryId: String(row.memory_id),
    namespace: String(row.namespace),
    kind: row.kind as MemoryKind,
    subjectType: String(row.subject_type),
    subjectId: String(row.subject_id),
    subject: { type: String(row.subject_type), id: String(row.subject_id) },
    body: String(row.body),
    summary: row.summary ?? undefined,
    maturity: row.maturity as Maturity,
    status: row.status as MemoryItem['status'],
    sourceKind,
    confidence,
    validFrom: String(row.valid_from),
    validTo: row.valid_to ?? null,
    recordedAt: String(row.recorded_at),
    lastReinforcedAt: String(row.last_reinforced_at),
    supersedes: Array.isArray(supersedes) ? supersedes : [],
    conflictGroupId: row.conflict_group_id ?? undefined,
    sensitivity,
    scopeNamespace,
    rev: Number(row.rev),
    hlc: String(row.hlc),
    attrs,
    provenance,
    allowedPurposes: Array.isArray(allowedPurposes) ? allowedPurposes : [],
    epistemic: { sourceKind, confidence },
    scope: { aclNamespace: scopeNamespace, sensitivity, allowedPurposes: Array.isArray(allowedPurposes) ? allowedPurposes : [] },
  };
}

export function itemToRowParams(item: MemoryItem): any[] {
  return [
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
}

export const ITEM_COLUMNS = [
  'memory_id',
  'namespace',
  'kind',
  'subject_type',
  'subject_id',
  'body',
  'summary',
  'maturity',
  'status',
  'source_kind',
  'confidence',
  'valid_from',
  'valid_to',
  'recorded_at',
  'last_reinforced_at',
  'supersedes_json',
  'conflict_group_id',
  'sensitivity',
  'scope_namespace',
  'rev',
  'hlc',
  'attrs_json',
  'provenance_json',
  'allowed_purposes_json',
];

export function rowToEdge(row: any): MemoryEdge {
  let qualifiers: Record<string, unknown> | undefined;
  if (row.qualifiers_json) qualifiers = safeJsonParse<Record<string, unknown>>(row.qualifiers_json, {});
  return {
    memoryId: String(row.memory_id),
    subjectEntityId: String(row.subject_entity_id),
    predicate: String(row.predicate),
    objectEntityId: row.object_entity_id ?? null,
    objectLiteral: row.object_literal ?? null,
    polarity: row.polarity ?? 'positive',
    strength: row.strength ?? null,
    qualifiersJson: row.qualifiers_json ?? null,
    ...(qualifiers ? { qualifiers } : {}),
  };
}

export function normalizeText(text: string): string {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{Script=Han}a-z0-9]/gu, '');
}

export function textTokens(text: string): Set<string> {
  const raw = tokenizeForFts(String(text ?? ''));
  return new Set(raw.split(' ').filter(Boolean));
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

export function cosine(a: Float32Array, b: Float32Array): number {
  if (!a || !b || a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

export function decodeVector(blob: unknown): Float32Array | null {
  if (!blob) return null;
  if (blob instanceof Float32Array) return blob;
  const u8 = blob as Uint8Array;
  if (u8.byteLength % 4 !== 0 || u8.byteLength === 0) return null;
  return new Float32Array(u8.buffer, u8.byteOffset, u8.byteLength / 4);
}

export function halfLifeDaysFor(kind: string, maturity: string): number {
  if (kind === 'preference') {
    return maturity === 'provisional' ? HALF_LIFE_DAYS.provisionalPreference : HALF_LIFE_DAYS.confirmedPreference;
  }
  if (kind === 'experience') return HALF_LIFE_DAYS.experience;
  return Infinity;
}

export function decayFor(kind: string, maturity: string, lastReinforcedAt: string, nowMs: number): number {
  return computeDecay(kind, maturity, lastReinforcedAt, nowMs);
}

export function computeDecay(kind: string, maturity: string, lastReinforcedAt: string, nowMs: number): number {
  const halfLife = halfLifeDaysFor(kind, maturity);
  if (!Number.isFinite(halfLife)) return 1;
  const ts = Date.parse(lastReinforcedAt);
  if (!Number.isFinite(ts)) return 1;
  const ageDays = Math.max(0, (nowMs - ts) / DAY_MS);
  return Math.pow(0.5, ageDays / halfLife);
}

export function maturityDiscountFor(maturity: string): number {
  return maturity === 'provisional' ? PROVISIONAL_DISCOUNT : 1;
}

export function compareHlc(a: string, b: string): number {
  // Format: <ISO-8601 UTC>-<4-digit counter>-<nodeId>
  const parse = (s: string) => {
    const m = /^(.*)-(\d{4,})-([^-]+)$/.exec(s);
    if (!m) return null;
    return { ms: Date.parse(m[1]!), counter: Number(m[2]), node: m[3]! };
  };
  const xa = parse(a);
  const xb = parse(b);
  if (!xa || !xb || !Number.isFinite(xa.ms) || !Number.isFinite(xb.ms)) {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (xa.ms !== xb.ms) return xa.ms < xb.ms ? -1 : 1;
  if (xa.counter !== xb.counter) return xa.counter < xb.counter ? -1 : 1;
  return xa.node < xb.node ? -1 : xa.node > xb.node ? 1 : 0;
}

export function utcDay(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return String(iso).slice(0, 10);
  return new Date(ms).toISOString().slice(0, 10);
}

export interface NormalizedEdge {
  subjectEntityId: string;
  predicate: string;
  objectEntityId: string | null;
  objectLiteral: string | null;
  polarity: 'positive' | 'negative' | 'neutral';
  strength: number | null;
  qualifiersJson: string | null;
  subjectEntityType?: string;
  objectEntityType?: string;
  subjectName?: string;
  objectName?: string;
}

export function normalizeEdge(edge: ProposeEdgeInput | null | undefined, fallbackSubjectEntityId: string, body: string, predicateHint?: string, objectEntityIdHint?: string, objectLiteralHint?: string): NormalizedEdge {
  const subjectEntityId = edge?.subjectEntityId ?? fallbackSubjectEntityId;
  const predicate = (edge?.predicate ?? predicateHint ?? 'RELATED_TO').toUpperCase();
  let objectEntityId = edge?.objectEntityId !== undefined ? edge.objectEntityId : (objectEntityIdHint ?? null);
  let objectLiteral = edge?.objectLiteral !== undefined ? edge.objectLiteral : (objectLiteralHint ?? null);
  if (objectEntityId && objectLiteral != null) objectLiteral = null;
  if (!objectEntityId && (objectLiteral == null || objectLiteral === '')) {
    objectLiteral = body.slice(0, 120);
  }
  let qualifiersJson: string | null = edge?.qualifiersJson ?? null;
  if (!qualifiersJson && edge?.qualifiers) qualifiersJson = JSON.stringify(edge.qualifiers);
  return {
    subjectEntityId: String(subjectEntityId),
    predicate: String(predicate),
    objectEntityId: objectEntityId ? String(objectEntityId) : null,
    objectLiteral: objectEntityId ? null : String(objectLiteral),
    polarity: edge?.polarity ?? 'positive',
    strength: edge?.strength ?? null,
    qualifiersJson,
    ...(edge?.subjectEntityType ? { subjectEntityType: edge.subjectEntityType } : {}),
    ...(edge?.objectEntityType ? { objectEntityType: edge.objectEntityType } : {}),
    ...(edge?.subjectName ? { subjectName: edge.subjectName } : {}),
    ...(edge?.objectName ? { objectName: edge.objectName } : {}),
  };
}

export function valueKeyOfEdge(e: { objectEntityId?: string | null; objectLiteral?: string | null }): string {
  if (e.objectLiteral != null && e.objectLiteral !== '') return `l:${normalizeText(e.objectLiteral)}`;
  if (e.objectEntityId) return `e:${e.objectEntityId}`;
  return '';
}

export function patternKeyFor(subjectId: string, edge: NormalizedEdge, body: string, attrs?: Record<string, unknown>, slotKey?: string): string {
  const slot = slotKey ?? (attrs?.slot as string | undefined) ?? (attrs?.key as string | undefined);
  if (edge.predicate !== 'RELATED_TO' && (edge.objectEntityId || edge.objectLiteral)) {
    return `${edge.subjectEntityId}|${edge.predicate}|${valueKeyOfEdge(edge)}`;
  }
  if (slot) {
    const val = attrs?.value ?? edge.objectLiteral ?? body;
    return `slot:${subjectId}|${String(slot)}|${normalizeText(String(val))}`;
  }
  const norm = normalizeText(body);
  return `text:${subjectId}|${norm.slice(0, 96)}|h:${hashHex(norm).slice(0, 12)}`;
}

export function sameObjectValue(a: { objectEntityId?: string | null; objectLiteral?: string | null }, b: { objectEntityId?: string | null; objectLiteral?: string | null }): boolean {
  if (a.objectEntityId && b.objectEntityId && a.objectEntityId === b.objectEntityId) return true;
  const la = a.objectLiteral != null ? normalizeText(a.objectLiteral) : '';
  const lb = b.objectLiteral != null ? normalizeText(b.objectLiteral) : '';
  if (la && lb && la === lb) return true;
  // Cross-representation: entity canonical id compared against literal only when equal strings
  if (a.objectEntityId && lb && normalizeText(a.objectEntityId) === lb) return true;
  if (b.objectEntityId && la && normalizeText(b.objectEntityId) === la) return true;
  return false;
}

export function isBlacklistedCandidate(input: {
  kindRaw?: unknown;
  body: string;
  category?: unknown;
  tags?: unknown;
  attrs?: Record<string, unknown>;
  predicate?: string;
}): boolean {
  const parts: string[] = [];
  if (input.kindRaw != null) parts.push(String(input.kindRaw));
  parts.push(input.body ?? '');
  if (input.predicate) parts.push(input.predicate);
  if (input.category != null) parts.push(String(input.category));
  if (Array.isArray(input.tags)) parts.push(input.tags.map(String).join(' '));
  if (input.attrs && typeof input.attrs === 'object') {
    for (const [k, v] of Object.entries(input.attrs)) {
      parts.push(k);
      if (typeof v === 'string') parts.push(v);
      else if (Array.isArray(v) && v.every((x) => typeof x === 'string')) parts.push(v.join(' '));
    }
  }
  return BLACKLIST_RE.test(parts.join('\n'));
}
