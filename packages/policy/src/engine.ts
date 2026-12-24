import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isAuthorized } from '@cedar-policy/cedar-wasm/nodejs';
import type { CedarValueJson } from '@cedar-policy/cedar-wasm/nodejs';
import { PigException, toPigException } from '@pig/contract';
import { canonicalJsonStringify, sha256Hex, SqliteDb } from '@pig/storage';
import {
  AiRiskAssessmentSchema,
  DecisionTypeSchema,
  DurationSchema,
  ExecutionPermitSchema,
  GrantSpecSchema,
  RiskBandSchema,
  RiskClassSchema,
} from './schemas.js';
import type {
  AiRiskAssessment,
  AuthorizeRequest,
  AuthorizeResult,
  CapabilityToken,
  CedarEvaluationInput,
  CedarEvaluationResult,
  DecisionType,
  ExecutionPermit,
  GrantSpec,
  RiskAssessmentInput,
  RiskAssessmentResult,
  RiskBand,
  RiskClass,
} from './schemas.js';
import { buildCedarContext, canonicalParamsHash, normalizeParams } from './params.js';
import type { NormalizeParamsOptions } from './params.js';

export { DecisionTypeSchema, DurationSchema, ExecutionPermitSchema, GrantSpecSchema, RiskBandSchema, RiskClassSchema };

export const PANIC_WHITELIST = new Set(['memory.checkpoint', 'task.pause', 'notification.send']);
const GENESIS_HASH = '0'.repeat(64);
const PERMISSION_COOLDOWN_MS = 10 * 60_000;
const PROMPT_WINDOW_MS = 60_000;
const PROMPT_LIMIT_PER_MIN = 3;

export const DEFAULT_CEDAR_POLICIES: string[] = [
  'forbid(principal, action, resource) when { context has targetDeployment && context.targetDeployment == "external_web" && context has sensitivityLevel && context.sensitivityLevel >= 2 };',
];

interface PolicyEntry {
  key: string;
  text: string;
  effect: 'permit' | 'forbid';
  label?: string;
}

interface GrantRow {
  grant_id: string;
  spec_json: string;
  revoked: number;
  created_at: string;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS exec_permits (
  permit_id TEXT PRIMARY KEY,
  principal_id TEXT,
  action TEXT,
  params_hash TEXT,
  resource_ref TEXT,
  aud TEXT,
  permit_batch_id TEXT,
  max_uses INTEGER,
  used_count INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER,
  signature TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0,
  scope_constraints TEXT,
  normalized_params_json TEXT,
  permit_json TEXT
);
CREATE TABLE IF NOT EXISTS audit_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  actor_json TEXT NOT NULL,
  action TEXT NOT NULL,
  params_hash TEXT,
  permit_id TEXT,
  decision TEXT NOT NULL,
  detail_json TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  row_hash TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS grants (
  grant_id TEXT PRIMARY KEY,
  spec_json TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS revocations (
  revocation_id TEXT PRIMARY KEY,
  subject_fingerprint TEXT NOT NULL,
  revoked_at INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT 'token'
);
CREATE INDEX IF NOT EXISTS idx_revocations_fp ON revocations(subject_fingerprint);
CREATE TABLE IF NOT EXISTS perm_reject_cooldown (
  sig_hash TEXT PRIMARY KEY,
  rejected_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS perm_prompt_log (
  prompt_id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS kv_state (
  key TEXT PRIMARY KEY,
  value TEXT
);
`;

export interface PolicyEngineOptions {
  db?: SqliteDb;
  dbDir?: string;
  dbPath?: string;
  policies?: string | string[];
  keyPair?: { publicKeyPem: string; privateKeyPem: string };
  policyBundleName?: string;
  trustStore?: Record<string, string>;
  thresholds?: { lowMax?: number; highMax?: number };
}

export interface IssuePermitInput {
  principal: string | { type: string; id: string };
  action: string;
  resourceRef?: string;
  params: unknown;
  maxUses?: number;
  ttlMs?: number;
  scopeConstraints?: unknown;
  aud?: string | string[];
  permitBatchId?: string;
  taskId?: string;
}

export interface IssueTaskPermitInput extends IssuePermitInput {
  taskId: string;
  attemptId?: string;
  expectedDurationMs: number;
}

export interface ConsumePermitOptions {
  action?: string;
  params: unknown;
  principalId?: string;
  aud?: string;
}

export interface IssueCapabilityTokenInput {
  issuerKeyPair?: { publicKeyPem: string; privateKeyPem: string };
  subjectPubKey: string;
  capabilities: string[];
  resourcePrefixes?: string[];
  constraints: { notBefore?: number; expiresAt: number; aud: string | string[] };
  budgets?: Record<string, number>;
  proofChain?: CapabilityToken[];
  parentToken?: CapabilityToken;
  parentSigningPrivateKey?: string;
  keyId?: string;
}

export interface VerifyCapabilityTokenOptions {
  expectedAud: string;
  rootPublicKeys: string[];
  nowMs?: number;
  requiredCapabilities?: string[];
  budgetCheck?: Record<string, number>;
}

export interface PermissionRequestInput {
  principal: string | { type: string; id: string };
  action: string;
  params?: unknown;
  summary?: string;
  riskScore?: number;
  riskFactors?: string[];
}

export interface AuditEntryInput {
  actor: unknown;
  action: string;
  paramsHash?: string;
  permitId?: string;
  decision: string;
  detail?: unknown;
}

function principalToString(p: unknown): string {
  if (typeof p === 'string') return p;
  if (p && typeof p === 'object') {
    const o = p as { type?: string; id?: string; principalId?: string };
    if (o.id !== undefined) return o.type ? `${o.type}:${o.id}` : String(o.id);
    if (o.principalId !== undefined) return String(o.principalId);
  }
  return String(p);
}

function principalIdOnly(p: unknown): string {
  if (typeof p === 'string') return p;
  if (p && typeof p === 'object') {
    const o = p as { id?: string; principalId?: string };
    if (o.id !== undefined) return String(o.id);
    if (o.principalId !== undefined) return String(o.principalId);
  }
  return String(p);
}

function omitUndefined<T extends Record<string, unknown>>(obj: T): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

export function permitSigningPayload(permit: ExecutionPermit | Record<string, unknown>): string {
  const p = permit as Record<string, unknown>;
  return canonicalJsonStringify(
    omitUndefined({
      permitId: p.permitId,
      principal: p.principal,
      action: p.action,
      resourceRef: p.resourceRef,
      canonicalParamsHash: p.canonicalParamsHash,
      normalizedParams: p.normalizedParams,
      scopeConstraints: p.scopeConstraints,
      aud: p.aud,
      permitBatchId: p.permitBatchId,
      expiresAt: p.expiresAt,
      maxUses: p.maxUses,
    }),
  );
}

export function capabilityTokenSigningPayload(token: Omit<CapabilityToken, 'signature' | 'proofChain'> | CapabilityToken): string {
  const t = token as CapabilityToken;
  return canonicalJsonStringify(
    omitUndefined({
      issuerPubKey: t.issuerPubKey,
      subjectPubKey: t.subjectPubKey,
      capabilities: [...t.capabilities].sort(),
      resourcePrefixes: t.resourcePrefixes ? [...t.resourcePrefixes] : undefined,
      constraints: omitUndefined({
        notBefore: t.constraints.notBefore,
        expiresAt: t.constraints.expiresAt,
        aud: t.constraints.aud,
      }),
      budgets: t.budgets,
      nonce: t.nonce,
      keyId: t.keyId,
    }),
  );
}

export function capabilityTokenFingerprint(token: CapabilityToken): string {
  return sha256Hex(
    canonicalJsonStringify({
      issuerPubKey: token.issuerPubKey,
      subjectPubKey: token.subjectPubKey,
      capabilities: [...token.capabilities].sort(),
      resourcePrefixes: token.resourcePrefixes ?? null,
      constraints: token.constraints,
      budgets: token.budgets ?? null,
      nonce: token.nonce,
    }),
  );
}

function signPayload(payload: string, privateKeyPem: string): string {
  return crypto.sign(null, Buffer.from(payload, 'utf8'), crypto.createPrivateKey(privateKeyPem)).toString('base64');
}

function verifyPayload(payload: string, signature: string, publicKeyPem: string): boolean {
  try {
    return crypto.verify(
      null,
      Buffer.from(payload, 'utf8'),
      crypto.createPublicKey(publicKeyPem),
      Buffer.from(signature, 'base64'),
    );
  } catch {
    return false;
  }
}

export function splitCedarPolicies(text: string): string[] {
  const out: string[] = [];
  let buf = '';
  let inStr = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        buf += ch;
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inStr) {
      buf += ch;
      if (ch === '\\' && next !== undefined) {
        buf += next;
        i++;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      buf += ch;
      continue;
    }
    if (ch === ';') {
      const t = buf.trim();
      if (t) out.push(t.endsWith(';') ? t : `${t};`);
      buf = '';
      continue;
    }
    buf += ch;
  }
  const tail = buf.trim();
  if (tail && /(permit|forbid)\b/.test(tail)) out.push(tail.endsWith(';') ? tail : `${tail};`);
  return out;
}

function parsePolicyEntry(text: string, index: number): PolicyEntry {
  const stripped = text.replace(/@[a-zA-Z0-9_]+\s*\([^)]*\)\s*/g, ' ').trimStart();
  const effect: 'permit' | 'forbid' = /^forbid\b/.test(stripped) ? 'forbid' : 'permit';
  const idMatch = text.match(/@id\s*\(\s*"([^"]+)"\s*\)/);
  const label = idMatch ? idMatch[1] : undefined;
  return { key: `pol_${index}`, text, effect, label };
}

function parseEntityUid(value: string | { type: string; id: string }, defaultType: string): { type: string; id: string } {
  if (typeof value !== 'string') return value;
  const m = value.match(/^([A-Za-z_][A-Za-z0-9_]*)::"?([^"]+)"?$/);
  if (m) return { type: m[1], id: m[2] };
  return { type: defaultType, id: value };
}

function toEpochMs(v: number | string | undefined): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v === 'number') return v;
  const n = Number(v);
  if (Number.isFinite(n)) return n;
  const p = Date.parse(v);
  return Number.isFinite(p) ? p : undefined;
}

function asStringArray(aud: string | string[] | undefined): string[] | undefined {
  if (aud === undefined) return undefined;
  return Array.isArray(aud) ? aud : [aud];
}

function stringSetSubset(child: string[], parent: string[]): boolean {
  if (parent.includes('*')) return true;
  const ps = new Set(parent);
  return child.every((c) => ps.has(c));
}

function resourcePrefixSubset(child: string[] | undefined, parent: string[] | undefined): boolean {
  if (!parent || parent.length === 0) return true;
  if (!child || child.length === 0) return false;
  return child.every((cp) => parent.some((pp) => cp === pp || cp.startsWith(pp) || pp === '*'));
}

export class PolicyEngine {
  readonly db: SqliteDb;
  readonly publicKeyPem: string;
  readonly privateKeyPem: string;
  readonly trustStore: Record<string, string>;
  private readonly ownsDb: boolean;
  private readonly thresholds: { lowMax: number; highMax: number };
  private policyEntries: PolicyEntry[] = [];
  private grantCache: Map<string, GrantSpec> = new Map();
  private revokedFpCache: Set<string> | null = null;
  private policySeq = 0;

  constructor(opts: PolicyEngineOptions = {}) {
    if (opts.keyPair) {
      this.publicKeyPem = opts.keyPair.publicKeyPem;
      this.privateKeyPem = opts.keyPair.privateKeyPem;
    } else {
      const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
      this.publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
      this.privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    }
    this.trustStore = { ...(opts.trustStore ?? {}) };
    this.thresholds = {
      lowMax: opts.thresholds?.lowMax ?? 300,
      highMax: opts.thresholds?.highMax ?? 650,
    };

    if (opts.db) {
      this.db = opts.db;
      this.ownsDb = false;
    } else {
      const dir = opts.dbDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'pig-policy-'));
      fs.mkdirSync(dir, { recursive: true });
      const file = opts.dbPath ?? path.join(dir, 'policy.db');
      this.db = new SqliteDb(file);
      this.ownsDb = true;
    }

    this.db.migrate([{ version: 1000, name: 'pig_policy_core_v1', sql: SCHEMA_SQL }]);
    this.ensureSchema();

    if (opts.policies !== undefined) {
      this.setPolicies(typeof opts.policies === 'string' ? [opts.policies] : opts.policies);
    } else {
      this.setPolicies([...DEFAULT_CEDAR_POLICIES]);
    }
  }

  close(): void {
    if (this.ownsDb) {
      try {
        this.db.close();
      } catch {
        // ignore double close
      }
    }
  }

  private ensureSchema(): void {
    const raw = this.rawDb();
    raw.exec(SCHEMA_SQL);
    const cols = raw.prepare('PRAGMA table_info(exec_permits)').all() as Array<{ name: string }>;
    const names = new Set(cols.map((c) => c.name));
    const extra: Record<string, string> = {
      resource_ref: 'TEXT',
      aud: 'TEXT',
      permit_batch_id: 'TEXT',
      scope_constraints: 'TEXT',
      normalized_params_json: 'TEXT',
      permit_json: 'TEXT',
      revoked: 'INTEGER NOT NULL DEFAULT 0',
      used_count: 'INTEGER NOT NULL DEFAULT 0',
    };
    for (const [col, type] of Object.entries(extra)) {
      if (!names.has(col)) raw.exec(`ALTER TABLE exec_permits ADD COLUMN ${col} ${type}`);
    }
  }

  private rawDb(): DatabaseSync {
    const r = (this.db as unknown as { raw: unknown }).raw;
    return (typeof r === 'function' ? (r as () => DatabaseSync).call(this.db) : r) as DatabaseSync;
  }

  // ---------------- Policies & Cedar ----------------

  addPolicies(text: string): void {
    const blocks = splitCedarPolicies(text);
    for (const b of blocks) {
      const entry = parsePolicyEntry(b, this.policyEntries.length + this.policySeq);
      this.policyEntries.push(entry);
    }
    this.policySeq += blocks.length || 1;
  }

  setPolicies(texts: string[]): void {
    this.policyEntries = [];
    this.policySeq = 0;
    for (const t of texts) this.addPolicies(t);
  }

  getPolicies(): string[] {
    return this.policyEntries.map((e) => e.text);
  }

  getPoliciesHash(): string {
    return sha256Hex(canonicalJsonStringify(this.getPolicies()));
  }

  evaluateCedar(input: CedarEvaluationInput): CedarEvaluationResult {
    const principalUid =
      typeof input.principal === 'string'
        ? input.principal.includes('::')
          ? parseEntityUid(input.principal, 'User')
          : { type: 'User', id: input.principal }
        : { type: input.principal.type, id: input.principal.id };
    const actionUid = { type: 'Action', id: input.action };
    const resourceUid =
      typeof input.resource === 'string'
        ? parseEntityUid(input.resource, 'PigResource')
        : input.resource;
    if (typeof input.resource === 'string' && !input.resource.includes('::')) {
      resourceUid.type = 'PigResource';
      resourceUid.id = input.resource;
    }
    const parents = (input.resourceParents ?? []).map((p) => parseEntityUid(p, 'PigNamespace'));
    const entities = [{ uid: resourceUid, attrs: {}, parents }];

    const context = buildCedarContext(input.context);
    const staticPolicies: Record<string, string> = {};
    for (const e of this.policyEntries) staticPolicies[e.key] = e.text;

    try {
      if (this.policyEntries.length === 0) {
        return {
          decision: 'deny',
          allowed: false,
          failClosed: false,
          cedarDecision: 'deny',
          errors: [],
          matchedPolicyIds: [],
          reason: [],
        };
      }
      const result = isAuthorized({
        principal: principalUid,
        action: actionUid,
        resource: resourceUid,
        context: context as Record<string, CedarValueJson>,
        policies: { staticPolicies },
        entities,
      });
      if (result.type === 'failure') {
        const errs = (result.errors ?? []).map((e) => (typeof e === 'string' ? e : JSON.stringify(e)));
        return {
          decision: 'deny',
          allowed: false,
          failClosed: true,
          cedarDecision: 'deny',
          errors: errs.length > 0 ? errs : ['cedar_evaluation_failure'],
          matchedPolicyIds: [],
          reason: [],
        };
      }
      const resp = result.response;
      const reasonIds = Array.isArray(resp.diagnostics?.reason) ? resp.diagnostics.reason.map(String) : [];
      const diagErrors = Array.isArray(resp.diagnostics?.errors) ? resp.diagnostics.errors : [];
      const errors = diagErrors.map((er) => {
        if (typeof er === 'string') return er;
        const e = er as { policyId?: string; error?: { message?: string }; message?: string };
        const msg = e?.error?.message ?? e?.message ?? JSON.stringify(er);
        return e?.policyId ? `${e.policyId}: ${msg}` : String(msg);
      });
      const rawContext = input.context ?? {};
      const knownNumKeys = ['riskScore', 'confidenceMilli', 'blastRadiusCount', 'sensitivityLevel', 'nowEpochMs'];
      const knownTypeMismatch = knownNumKeys.some(
        (k) => rawContext[k] !== undefined && (typeof rawContext[k] !== 'number' || !Number.isFinite(rawContext[k] as number)),
      );
      const hasTypeErr = errors.some((e) => e.includes('type error'));
      const failClosed = knownTypeMismatch || hasTypeErr;
      const allowed = resp.decision === 'allow' && !knownTypeMismatch && !hasTypeErr;
      return {
        decision: allowed ? 'allow' : 'deny',
        allowed,
        failClosed,
        cedarDecision: allowed ? 'allow' : 'deny',
        errors,
        matchedPolicyIds: reasonIds,
        reason: reasonIds,
      };
    } catch (err) {
      return {
        decision: 'deny',
        allowed: false,
        failClosed: true,
        cedarDecision: 'deny',
        errors: [`${toPigException(err).code}: ${err instanceof Error ? err.message : String(err)}`],
        matchedPolicyIds: [],
        reason: [],
      };
    }
  }

  // ---------------- Risk ----------------

  assessRisk(input: RiskAssessmentInput): RiskAssessmentResult {
    const reasons: string[] = [];
    const baselineMap: Record<RiskClass, number> = {
      read_only: 120,
      local_write: 350,
      external_side_effect: 580,
      irreversible: 800,
    };
    const riskClass: RiskClass = RiskClassSchema.parse(input.riskClass);
    let score = baselineMap[riskClass];
    reasons.push(`baseline_${riskClass}=${score}`);

    const sensitivity = input.sensitivityLevel ?? this.numParam(input.params, 'sensitivityLevel') ?? 0;
    if (sensitivity >= 2) {
      score += 200;
      reasons.push('sensitivity_level_high_+200');
    }
    if (input.reversible === false) {
      score += 150;
      reasons.push('irreversible_penalty_+150');
    }

    const lowMax = input.thresholds?.lowMax ?? this.thresholds.lowMax;
    const highMax = input.thresholds?.highMax ?? this.thresholds.highMax;
    const bandOf = (s: number): RiskBand => (s < lowMax ? 'low' : s <= highMax ? 'medium' : 'high');
    const decisionForBand = (b: RiskBand): DecisionType =>
      b === 'low' ? 'auto_allow' : b === 'medium' ? 'policy_allow' : 'require_approval';

    let band = bandOf(score);
    let decision: DecisionType = decisionForBand(band);

    const hasExternalWebForbid =
      input.targetDeployment === 'external_web' &&
      sensitivity >= 2;
    const hasSideEffect =
      riskClass === 'external_side_effect' ||
      riskClass === 'irreversible' ||
      riskClass === 'local_write' ||
      /(write|send|exec|run|delete|remove|update|post|put|publish|grant|authorize|invoke|create|modify|upload|install)/i.test(
        input.action,
      );
    const taintedSideEffect = Boolean(input.paramsContainUntrusted) && hasSideEffect;

    const applyAiOrStatic = (): void => {
      if (input.aiAssessment !== undefined && input.aiAssessment !== null) {
        const obj = input.aiAssessment as Record<string, unknown>;
        if (obj.aiAvailable === false) {
          reasons.push('ai_unavailable');
          if (!(band === 'low' && !taintedSideEffect)) {
            if (decision === 'auto_allow' || decision === 'policy_allow') decision = 'require_approval';
            reasons.push('ai_unavailable_conservative_require_approval');
          }
          return;
        }
        const parsed = AiRiskAssessmentSchema.safeParse(input.aiAssessment);
        if (!parsed.success) {
          reasons.push('ai_assessment_invalid_conservative');
          if (decision === 'auto_allow' || decision === 'policy_allow') decision = 'require_approval';
          band = band === 'low' ? 'medium' : band;
          return;
        }
        const ai: AiRiskAssessment = parsed.data;
        const delta = Math.min(300, Math.max(-100, Math.round(ai.suggestedRiskDelta)));
        score = Math.min(1000, Math.max(0, Math.round(score + delta)));
        band = bandOf(score);
        decision = decisionForBand(band);
        reasons.push(`ai_delta_${delta >= 0 ? '+' : ''}${delta}`, `intent_alignment_${ai.intentAlignmentMilli}`);
      }
    };

    applyAiOrStatic();
    if (taintedSideEffect) {
      if (decision === 'auto_allow' || decision === 'policy_allow') decision = 'require_approval';
      reasons.push('untrusted_params_side_effect_require_approval');
    }
    if (hasExternalWebForbid) {
      decision = 'forbid';
      reasons.push('external_web_sensitive_forbid');
    }
    return { riskScore: Math.min(1000, Math.max(0, Math.round(score))), riskBand: band, decision, reasons };
  }

  evaluateRisk(input: RiskAssessmentInput): RiskAssessmentResult {
    return this.assessRisk(input);
  }

  private numParam(params: unknown, key: string): number | undefined {
    if (params && typeof params === 'object') {
      const v = (params as Record<string, unknown>)[key];
      if (typeof v === 'number' && Number.isFinite(v)) return v;
    }
    return undefined;
  }

  private inferRiskClass(action: string): RiskClass {
    if (/(irreversible|destroy|wipe|format|delete_permanently)/i.test(action)) return 'irreversible';
    if (/(external|publish|send|email|upload|webhook|transfer)/i.test(action)) return 'external_side_effect';
    if (/(write|update|create|delete|exec|run|install|modify|put|post)/i.test(action)) return 'local_write';
    return 'read_only';
  }

  // ---------------- Grants ----------------

  addGrant(specInput: GrantSpec): GrantSpec {
    const spec = GrantSpecSchema.parse(specInput);
    const createdAt = new Date(toEpochMs(spec.createdAt) ?? Date.now()).toISOString();
    this.rawDb()
      .prepare(
        'INSERT INTO grants(grant_id, spec_json, revoked, created_at) VALUES (?, ?, 0, ?) ON CONFLICT(grant_id) DO UPDATE SET spec_json=excluded.spec_json, revoked=0',
      )
      .run(spec.grantId, JSON.stringify(spec), createdAt);
    this.grantCache.set(spec.grantId, spec);
    this.revokedFpCache = null;
    return spec;
  }

  saveGrant(spec: GrantSpec): GrantSpec {
    return this.addGrant(spec);
  }

  putGrant(spec: GrantSpec): GrantSpec {
    return this.addGrant(spec);
  }

  getGrants(): GrantSpec[] {
    const rows = this.rawDb().prepare('SELECT * FROM grants').all() as unknown as GrantRow[];
    return rows.map((r) => JSON.parse(r.spec_json) as GrantSpec);
  }

  private grantMatches(
    spec: GrantSpec,
    principal: unknown,
    action: string,
    resource: string,
  ): { matches: boolean; operationOk: boolean; params?: unknown; context?: Record<string, unknown> } {
    if (spec.revokedAt !== undefined && toEpochMs(spec.revokedAt)! <= Date.now()) {
      return { matches: false, operationOk: false };
    }
    const exp = toEpochMs(spec.expiresAt);
    if (exp !== undefined && exp <= Date.now()) return { matches: false, operationOk: false };

    let principalOk = false;
    const pId = principalIdOnly(principal);
    const pFull = principalToString(principal);
    const pType =
      typeof principal === 'object' && principal !== null && 'type' in principal
        ? String((principal as { type: unknown }).type)
        : undefined;
    const matchOne = (pat: string): boolean =>
      pat === '*' ||
      pat === pId ||
      pat === pFull ||
      (pType !== undefined && pat === pType) ||
      (pat.endsWith('*') && (pId.startsWith(pat.slice(0, -1)) || pFull.startsWith(pat.slice(0, -1))));
    if (typeof spec.principalPattern === 'string') {
      principalOk = matchOne(spec.principalPattern);
    } else {
      const pat = spec.principalPattern as { type?: string; id?: string };
      principalOk =
        (!pat.type || !pType || pat.type === pType || pat.type === '*') &&
        (!pat.id || matchOne(pat.id));
    }
    if (!principalOk) return { matches: false, operationOk: false };

    const cap = spec.capability;
    const capOk =
      cap === '*' ||
      cap === action ||
      (cap.endsWith('.*') && action.startsWith(cap.slice(0, -1))) ||
      (cap.endsWith('*') && action.startsWith(cap.slice(0, -1)));
    if (!capOk) return { matches: false, operationOk: false };

    const resources = Array.isArray(spec.resource) ? spec.resource : [spec.resource];
    const resOk = resources.some(
      (r) => r === '*' || r === resource || resource.startsWith(r),
    );
    if (!resOk) return { matches: false, operationOk: false };

    return { matches: true, operationOk: true };
  }

  private checkOperationConstraints(
    spec: GrantSpec,
    params: unknown,
    context?: Record<string, unknown>,
  ): boolean {
    const op = spec.operation;
    if (!op) return true;
    const p = (params ?? {}) as Record<string, unknown>;
    const c = context ?? {};
    if (op.maxRows !== undefined) {
      let rows: number | undefined;
      for (const cand of [p.maxRows, p.limit, p.rowCount, c.maxRows, c.rowCount]) {
        if (typeof cand === 'number' && Number.isFinite(cand)) {
          rows = cand;
          break;
        }
      }
      if (rows === undefined && Array.isArray(p.rows)) rows = p.rows.length;
      if (rows !== undefined && rows > op.maxRows) return false;
    }
    if (op.allowedMethods && op.allowedMethods.length > 0) {
      const m = p.method ?? c.method ?? p.httpMethod;
      if (m !== undefined) {
        const ms = String(m).toUpperCase();
        if (!op.allowedMethods.some((am) => am.toUpperCase() === ms || am === '*')) return false;
      }
    }
    if (op.allowedCommands && op.allowedCommands.length > 0) {
      const cmd = p.command ?? c.command ?? (Array.isArray(p.argv) ? p.argv[0] : undefined);
      if (cmd !== undefined) {
        const cs = String(cmd);
        const base = cs.split(/[\\/]/).pop() ?? cs;
        const head = cs.split(/\s+/)[0] ?? cs;
        if (
          !op.allowedCommands.some(
            (ac) => ac === '*' || ac === cs || ac === base || ac === head,
          )
        ) {
          return false;
        }
      }
    }
    return true;
  }

  // ---------------- Authorize ----------------

  async authorize(req: AuthorizeRequest): Promise<AuthorizeResult> {
    const riskInput: RiskAssessmentInput = {
      riskClass: req.riskClass ?? this.inferRiskClass(req.action),
      action: req.action,
      params: req.params,
      targetDeployment: req.targetDeployment ?? (req.context?.targetDeployment as string | undefined),
      sensitivityLevel:
        req.sensitivityLevel ?? (typeof req.context?.sensitivityLevel === 'number' ? req.context.sensitivityLevel : undefined),
      paramsContainUntrusted:
        req.paramsContainUntrusted ?? Boolean(req.context?.paramsContainUntrusted),
    };
    const risk = this.assessRisk(riskInput);
    let decision: DecisionType = 'forbid';
    let reason = '';
    let grantId: string | undefined;

    const finish = (d: DecisionType, r: string, g?: string): AuthorizeResult => {
      decision = d;
      reason = r;
      grantId = g;
      const audit = this.appendAudit({
        actor: req.principal,
        action: req.action,
        paramsHash: req.params !== undefined ? canonicalParamsHash(req.params) : undefined,
        decision: d,
        detail: { reason: r, grantId: g, resource: req.resource, riskBand: risk.riskBand, riskScore: risk.riskScore },
      });
      return {
        decision: d,
        allowed: d === 'auto_allow' || d === 'policy_allow',
        riskBand: risk.riskBand,
        riskScore: risk.riskScore,
        reason: r,
        grantId: g,
        auditSeq: audit.seq,
      };
    };

    if (this.isPanicActive() && !PANIC_WHITELIST.has(req.action)) {
      return finish('forbid', 'panic_mode_active');
    }

    if (risk.decision === 'forbid') {
      return finish('forbid', `risk_forbid:${risk.reasons.join(',')}`);
    }

    // Validate permit ticket if supplied (non-consuming precheck; gateway consumes at execution).
    if (req.permitTicket) {
      const permit = this.resolvePermitObject(req.permitTicket);
      if (!permit) return finish('forbid', 'permit_ticket_not_found');
      const ticketCheck = this.validatePermitStatic(permit, req.action, req.params, req.expectedAud);
      if (!ticketCheck.ok) return finish('forbid', ticketCheck.reason ?? 'permit_invalid');
      if (ticketCheck.permit?.maxUses !== undefined) {
        const row = this.rawDb().prepare('SELECT used_count, max_uses FROM exec_permits WHERE permit_id=?').get(permit.permitId) as
          | { used_count: number; max_uses: number }
          | undefined;
        if (row && row.used_count >= row.max_uses) return finish('forbid', 'permit_exhausted');
      }
    }

    const cedarContext: Record<string, unknown> = {
      riskScore: risk.riskScore,
      ...(req.context ?? {}),
    };
    if (req.targetDeployment !== undefined) cedarContext.targetDeployment = req.targetDeployment;
    if (riskInput.sensitivityLevel !== undefined) cedarContext.sensitivityLevel = riskInput.sensitivityLevel;

    const cedar = this.evaluateCedar({
      principal: typeof req.principal === 'string' ? req.principal : { type: req.principal.type, id: req.principal.id },
      action: req.action,
      resource: req.resource,
      context: cedarContext,
    });

    const explicitForbid = cedar.reason.some((id) => {
      const entry = this.policyEntries.find((e) => e.key === id || e.label === id);
      return entry?.effect === 'forbid';
    });

    // Find active grants in DB.
    const rows = this.rawDb().prepare('SELECT * FROM grants WHERE revoked = 0').all() as unknown as GrantRow[];
    let matchedGrant: GrantSpec | undefined;
    let grantOpOk = true;
    for (const r of rows) {
      let spec: GrantSpec;
      try {
        spec = JSON.parse(r.spec_json) as GrantSpec;
      } catch {
        continue;
      }
      if (!this.grantMatches(spec, req.principal, req.action, req.resource).matches) continue;
      const opOk = this.checkOperationConstraints(spec, req.params, req.context);
      if (!matchedGrant || (opOk && !grantOpOk)) {
        matchedGrant = spec;
        grantOpOk = opOk;
      }
    }

    if (explicitForbid || cedar.failClosed) {
      return finish('forbid', explicitForbid ? 'cedar_forbid' : `cedar_error:${cedar.errors.join(';')}`);
    }

    if (cedar.decision === 'allow') {
      if (!grantOpOk) return finish('require_approval', 'grant_operation_constraint_exceeded', matchedGrant?.grantId);
      if (risk.decision === 'require_approval') return finish('require_approval', 'risk_requires_approval', matchedGrant?.grantId);
      const autoEntry = cedar.reason.some((id) => {
        const entry = this.policyEntries.find((e) => e.key === id || e.label === id);
        return entry?.label?.startsWith('auto_allow');
      });
      return finish(autoEntry ? 'auto_allow' : 'policy_allow', 'cedar_permit_allow', matchedGrant?.grantId);
    }

    // Implicit or non-forbid Cedar deny.
    if (matchedGrant) {
      if (!grantOpOk) return finish('require_approval', 'grant_operation_constraint_exceeded', matchedGrant.grantId);
      if (risk.decision === 'require_approval') return finish('require_approval', 'risk_requires_approval', matchedGrant.grantId);
      return finish('policy_allow', 'grant_allow', matchedGrant.grantId);
    }
    if (req.permitTicket) {
      return finish(risk.decision === 'require_approval' ? 'require_approval' : 'policy_allow', 'permit_ticket_allow');
    }
    return finish('require_approval', 'no_matching_policy_or_grant');
  }

  // ---------------- Params ----------------

  normalizeParams(params: unknown, opts?: NormalizeParamsOptions): unknown {
    return normalizeParams(params, opts);
  }

  canonicalParamsHash(params: unknown, opts?: NormalizeParamsOptions): string {
    return canonicalParamsHash(params, opts);
  }

  // ---------------- Permits ----------------

  issuePermit(input: IssuePermitInput): ExecutionPermit {
    const normalized = normalizeParams(input.params);
    const paramsHash = canonicalParamsHash(input.params);
    const permitId = `permit_${crypto.randomUUID().replace(/-/g, '')}`;
    const ttlMs = input.ttlMs ?? 5 * 60_000;
    const scopeConstraints: unknown =
      input.taskId !== undefined
        ? { ...(typeof input.scopeConstraints === 'object' && input.scopeConstraints !== null ? input.scopeConstraints : { value: input.scopeConstraints }), taskId: input.taskId }
        : input.scopeConstraints;
    const unsigned = omitUndefined({
      permitId,
      principal: input.principal,
      action: input.action,
      resourceRef: input.resourceRef,
      canonicalParamsHash: paramsHash,
      normalizedParams: normalized,
      scopeConstraints,
      aud: input.aud,
      permitBatchId: input.permitBatchId,
      expiresAt: Date.now() + ttlMs,
      maxUses: input.maxUses ?? 1,
    }) as unknown as ExecutionPermit;
    const signature = signPayload(permitSigningPayload(unsigned), this.privateKeyPem);
    const permit: ExecutionPermit = { ...unsigned, usedCount: 0, signature };
    this.persistPermit(permit);
    return permit;
  }

  issueTaskPermit(input: IssueTaskPermitInput): ExecutionPermit {
    const expiresIn = input.ttlMs !== undefined ? input.ttlMs : input.expectedDurationMs * 2 + 3_600_000;
    const permitBatchId = input.permitBatchId ?? `batch_${input.taskId}`;
    const scopeConstraints = {
      ...(typeof input.scopeConstraints === 'object' && input.scopeConstraints !== null
        ? (input.scopeConstraints as Record<string, unknown>)
        : {}),
      taskId: input.taskId,
      attemptId: input.attemptId,
    };
    return this.issuePermit({
      ...input,
      ttlMs: expiresIn,
      permitBatchId,
      scopeConstraints,
      maxUses: input.maxUses ?? 100,
    });
  }

  private persistPermit(permit: ExecutionPermit): void {
    const storedForJson = { ...permit, usedCount: 0 };
    this.rawDb()
      .prepare(
        `INSERT INTO exec_permits(
          permit_id, principal_id, action, params_hash, resource_ref, aud, permit_batch_id,
          max_uses, used_count, expires_at, signature, revoked, scope_constraints, normalized_params_json, permit_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, ?, ?, ?)
        ON CONFLICT(permit_id) DO UPDATE SET
          principal_id=excluded.principal_id, action=excluded.action, params_hash=excluded.params_hash,
          resource_ref=excluded.resource_ref, aud=excluded.aud, permit_batch_id=excluded.permit_batch_id,
          max_uses=excluded.max_uses, expires_at=excluded.expires_at, signature=excluded.signature,
          scope_constraints=excluded.scope_constraints, normalized_params_json=excluded.normalized_params_json,
          permit_json=excluded.permit_json, revoked=0`,
      )
      .run(
        permit.permitId,
        principalToString(permit.principal),
        permit.action,
        permit.canonicalParamsHash,
        permit.resourceRef ?? null,
        permit.aud !== undefined ? JSON.stringify(permit.aud) : null,
        permit.permitBatchId ?? null,
        permit.maxUses,
        permit.expiresAt,
        permit.signature,
        permit.scopeConstraints !== undefined ? JSON.stringify(permit.scopeConstraints) : null,
        JSON.stringify(permit.normalizedParams ?? null),
        JSON.stringify(storedForJson),
      );
  }

  private rowToPermit(row: Record<string, unknown>): ExecutionPermit | null {
    if (row.permit_json && typeof row.permit_json === 'string') {
      try {
        const parsed = ExecutionPermitSchema.parse(JSON.parse(row.permit_json));
        return { ...parsed, usedCount: Number(row.used_count ?? parsed.usedCount ?? 0) };
      } catch {
        // fall through to column reconstruction
      }
    }
    let scopeConstraints: unknown;
    if (typeof row.scope_constraints === 'string' && row.scope_constraints) {
      try {
        scopeConstraints = JSON.parse(row.scope_constraints);
      } catch {
        scopeConstraints = row.scope_constraints;
      }
    }
    let normalizedParams: unknown;
    if (typeof row.normalized_params_json === 'string') {
      try {
        normalizedParams = JSON.parse(row.normalized_params_json);
      } catch {
        normalizedParams = undefined;
      }
    }
    const p: Record<string, unknown> = omitUndefined({
      permitId: String(row.permit_id),
      principal: String(row.principal_id ?? ''),
      action: String(row.action ?? ''),
      resourceRef: row.resource_ref ? String(row.resource_ref) : undefined,
      canonicalParamsHash: String(row.params_hash ?? ''),
      normalizedParams,
      scopeConstraints,
      aud: typeof row.aud === 'string' && row.aud.startsWith('[') ? JSON.parse(row.aud) : row.aud ? String(row.aud) : undefined,
      permitBatchId: row.permit_batch_id ? String(row.permit_batch_id) : undefined,
      expiresAt: Number(row.expires_at),
      maxUses: Number(row.max_uses),
    });
    const signature = String(row.signature ?? '');
    if (signature.startsWith('sha256:')) {
      return { ...(p as unknown as ExecutionPermit), usedCount: Number(row.used_count ?? 0), signature };
    }
    return { ...(p as unknown as ExecutionPermit), usedCount: Number(row.used_count ?? 0), signature };
  }

  private resolvePermitObject(permitIdOrToken: string | ExecutionPermit): ExecutionPermit | null {
    const raw = this.rawDb();
    if (typeof permitIdOrToken === 'object' && permitIdOrToken !== null) {
      const row = raw.prepare('SELECT * FROM exec_permits WHERE permit_id = ?').get(permitIdOrToken.permitId) as
        | Record<string, unknown>
        | undefined;
      return row ? this.rowToPermit(row) : permitIdOrToken;
    }
    const str = String(permitIdOrToken);
    const row = raw.prepare('SELECT * FROM exec_permits WHERE permit_id = ?').get(str) as
      | Record<string, unknown>
      | undefined;
    if (row) return this.rowToPermit(row);
    // Try encoded JSON token (JSON or base64url).
    for (const candidate of [str, Buffer.from(str, 'base64url').toString('utf8')]) {
      try {
        const obj = JSON.parse(candidate) as ExecutionPermit;
        if (obj && typeof obj.permitId === 'string') {
          const r2 = raw.prepare('SELECT * FROM exec_permits WHERE permit_id = ?').get(obj.permitId) as
            | Record<string, unknown>
            | undefined;
          if (r2) return this.rowToPermit(r2);
          if (typeof obj.signature === 'string') return obj;
        }
      } catch {
        // not JSON
      }
    }
    return null;
  }

  private permitPublicKey(permit: ExecutionPermit): string {
    const issuer = (permit as unknown as Record<string, unknown>).issuerPubKey;
    if (typeof issuer === 'string' && issuer.includes('BEGIN PUBLIC KEY')) return issuer;
    return this.publicKeyPem;
  }

  private validatePermitStatic(
    permit: ExecutionPermit,
    action?: string,
    params?: unknown,
    expectedAud?: string,
  ): { ok: boolean; reason?: string; permit?: ExecutionPermit } {
    const sigOk = verifyPayload(permitSigningPayload(permit), permit.signature, this.permitPublicKey(permit));
    if (!sigOk) return { ok: false, reason: 'permit_signature_invalid', permit };
    if (Number(permit.expiresAt) <= Date.now()) return { ok: false, reason: 'permit_expired', permit };
    if (action !== undefined && permit.action !== action) return { ok: false, reason: 'permit_action_mismatch', permit };
    if (params !== undefined && permit.canonicalParamsHash !== canonicalParamsHash(params)) {
      return { ok: false, reason: 'PERMIT_PARAM_MISMATCH', permit };
    }
    if (expectedAud !== undefined) {
      const auds = asStringArray(permit.aud);
      if (auds && !auds.includes(expectedAud)) return { ok: false, reason: 'permit_aud_mismatch', permit };
    }
    return { ok: true, permit };
  }

  consumePermit(
    permitIdOrToken: string | ExecutionPermit,
    opts: ConsumePermitOptions,
  ): { permit: ExecutionPermit; normalizedParams: unknown } {
    const permit = this.resolvePermitObject(permitIdOrToken);
    if (!permit) {
      throw new PigException('PIG_NOT_FOUND', 'Permit not found');
    }

    const isParamMismatch = { flag: false };
    let updatedPermit: ExecutionPermit | undefined;
    try {
      this.db.tx(() => {
        const raw = this.rawDb();
        const row = raw.prepare('SELECT * FROM exec_permits WHERE permit_id = ?').get(permit.permitId) as
          | Record<string, unknown>
          | undefined;
        if (!row) throw new PigException('PIG_NOT_FOUND', 'Permit record missing');
        const stored = this.rowToPermit(row)!;
        // Use stored permit fields for authoritative verification, with current usedCount excluded from signature.
        const sigCheck = this.validatePermitStatic(stored, opts.action, undefined, opts.aud);
        if (!sigCheck.ok) {
          if (sigCheck.reason === 'PERMIT_PARAM_MISMATCH') isParamMismatch.flag = true;
          throw new PigException('PIG_FORBIDDEN', sigCheck.reason ?? 'permit_invalid');
        }
        if (Number(row.revoked) !== 0) throw new PigException('PIG_FORBIDDEN', 'Permit revoked');

        const candidates = this.permitFingerprints(stored);
        for (const fp of candidates) {
          const rev = raw
            .prepare('SELECT revocation_id FROM revocations WHERE subject_fingerprint = ? LIMIT 1')
            .get(fp);
          if (rev) throw new PigException('PIG_FORBIDDEN', 'Permit revoked');
        }

        const now = Date.now();
        if (Number(row.expires_at) <= now) throw new PigException('PIG_FORBIDDEN', 'Permit expired');

        const paramsHash = canonicalParamsHash(opts.params);
        if (String(row.params_hash) !== paramsHash || stored.canonicalParamsHash !== paramsHash) {
          isParamMismatch.flag = true;
          throw new PigException('PIG_FORBIDDEN', 'PERMIT_PARAM_MISMATCH');
        }
        if (opts.principalId !== undefined) {
          const rowPid = String(row.principal_id ?? '');
          const bareRow = rowPid.includes(':') ? rowPid.slice(rowPid.indexOf(':') + 1) : rowPid;
          if (rowPid !== opts.principalId && bareRow !== opts.principalId) {
            throw new PigException('PIG_FORBIDDEN', 'Permit principal mismatch');
          }
        }

        const info = raw
          .prepare(
            'UPDATE exec_permits SET used_count = used_count + 1 WHERE permit_id = ? AND used_count < max_uses AND expires_at > ? AND revoked = 0',
          )
          .run(stored.permitId, now);
        if (Number(info.changes) !== 1) {
          throw new PigException('PIG_FORBIDDEN', 'Permit exhausted or no longer usable');
        }
        updatedPermit = {
          ...stored,
          usedCount: Number(row.used_count ?? 0) + 1,
        };
      });
    } catch (err) {
      const pig = toPigException(err);
      if (isParamMismatch.flag) {
        try {
          this.appendAudit({
            actor: opts.principalId ?? principalToString(permit.principal),
            action: opts.action ?? permit.action,
            paramsHash: canonicalParamsHash(opts.params),
            permitId: permit.permitId,
            decision: 'forbid',
            detail: { event: 'PERMIT_PARAM_MISMATCH', reason: 'PERMIT_PARAM_MISMATCH', code: 'PERMIT_PARAM_MISMATCH', expectedParamsHash: permit.canonicalParamsHash },
          });
        } catch {
          // never mask original forbidden error
        }
        throw new PigException('PIG_FORBIDDEN', 'PERMIT_PARAM_MISMATCH', { cause: err });
      }
      throw pig;
    }

    try {
      this.appendAudit({
        actor: opts.principalId ?? principalToString(permit.principal),
        action: opts.action ?? permit.action,
        paramsHash: canonicalParamsHash(opts.params),
        permitId: permit.permitId,
        decision: 'permit_consumed',
        detail: { usedCount: updatedPermit!.usedCount },
      });
    } catch {
      // audit best-effort after committed atomic consumption
    }

    const norm = updatedPermit!.normalizedParams !== undefined ? updatedPermit!.normalizedParams : normalizeParams(opts.params);
    return { permit: updatedPermit!, normalizedParams: norm };
  }

  private permitFingerprints(permit: ExecutionPermit): string[] {
    return Array.from(
      new Set([
        permit.permitId,
        sha256Hex(permit.permitId),
        sha256Hex(permitSigningPayload(permit)),
        sha256Hex(permit.signature),
      ]),
    );
  }

  revokePermit(permitId: string): void {
    this.rawDb().prepare('UPDATE exec_permits SET revoked = 1 WHERE permit_id = ?').run(permitId);
  }

  // ---------------- Capability Tokens ----------------

  issueCapabilityToken(input: IssueCapabilityTokenInput): CapabilityToken {
    const issuerKeyPair = input.issuerKeyPair ?? {
      publicKeyPem: this.publicKeyPem,
      privateKeyPem: this.privateKeyPem,
    };
    let capabilities = Array.from(new Set(input.capabilities));
    let resourcePrefixes = input.resourcePrefixes;
    let constraints = { ...input.constraints };
    let budgets = input.budgets ? { ...input.budgets } : undefined;
    let proofChain: CapabilityToken[] = input.proofChain ? [...input.proofChain] : [];
    let signingPriv = issuerKeyPair.privateKeyPem;

    if (input.parentToken) {
      const parent = input.parentToken;
      if (!stringSetSubset(capabilities, parent.capabilities)) {
        throw new PigException('PIG_FORBIDDEN', 'Capability token attenuation violated: capabilities not subset');
      }
      if (constraints.expiresAt > parent.constraints.expiresAt) {
        throw new PigException('PIG_FORBIDDEN', 'Capability token attenuation violated: expiresAt exceeds parent');
      }
      if (
        constraints.notBefore !== undefined &&
        parent.constraints.notBefore !== undefined &&
        constraints.notBefore < parent.constraints.notBefore
      ) {
        throw new PigException('PIG_FORBIDDEN', 'Capability token attenuation violated: notBefore before parent');
      }
      if (constraints.notBefore === undefined && parent.constraints.notBefore !== undefined) {
        constraints = { ...constraints, notBefore: parent.constraints.notBefore };
      }
      const pAud = asStringArray(parent.constraints.aud) ?? [];
      const cAud = asStringArray(constraints.aud) ?? [];
      if (!stringSetSubset(cAud, pAud)) {
        throw new PigException('PIG_FORBIDDEN', 'Capability token attenuation violated: aud not subset');
      }
      const effRes = resourcePrefixes ?? parent.resourcePrefixes;
      if (effRes && parent.resourcePrefixes && !resourcePrefixSubset(effRes, parent.resourcePrefixes)) {
        throw new PigException('PIG_FORBIDDEN', 'Capability token attenuation violated: resourcePrefixes not subset');
      }
      if (effRes && effRes !== resourcePrefixes) resourcePrefixes = effRes;
      if (budgets === undefined && parent.budgets) {
        budgets = { ...parent.budgets };
      } else if (budgets && parent.budgets) {
        for (const [k, v] of Object.entries(budgets)) {
          if (parent.budgets[k] !== undefined && v > parent.budgets[k]) {
            throw new PigException('PIG_FORBIDDEN', `Capability token attenuation violated: budget ${k} exceeds parent`);
          }
        }
      }
      // Sign with parent's subject private key (holder delegation), fallback to issuerKeyPair if it matches.
      if (input.parentSigningPrivateKey) {
        signingPriv = input.parentSigningPrivateKey;
      }
      const derivedPub = crypto
        .createPublicKey(crypto.createPrivateKey(signingPriv))
        .export({ type: 'spki', format: 'pem' })
        .toString();
      if (derivedPub.trim() !== parent.subjectPubKey.trim() && !input.parentSigningPrivateKey) {
        throw new PigException(
          'PIG_FORBIDDEN',
          'Parent delegation requires parentSigningPrivateKey matching parentToken.subjectPubKey',
        );
      }
      const issuerPem = crypto
        .createPublicKey(crypto.createPrivateKey(signingPriv))
        .export({ type: 'spki', format: 'pem' })
        .toString();
      const parentChain = (parent.proofChain ?? []).filter(
        (p) => p.subjectPubKey !== parent.subjectPubKey || p.signature !== parent.signature,
      );
      proofChain = [...parentChain, parent];
      // issuerPubKey for delegated child is parent's subject public key (verified in chain linkage).
      const childUnsigned = omitUndefined({
        issuerPubKey: issuerPem,
        subjectPubKey: input.subjectPubKey,
        capabilities: capabilities.sort(),
        resourcePrefixes,
        constraints: omitUndefined({
          notBefore: constraints.notBefore,
          expiresAt: constraints.expiresAt,
          aud: constraints.aud,
        }),
        budgets,
        nonce: crypto.randomUUID(),
        ...(input.keyId !== undefined ? { keyId: input.keyId } : {}),
      }) as unknown as CapabilityToken;
      const signature = signPayload(capabilityTokenSigningPayload(childUnsigned), signingPriv);
      return { ...childUnsigned, proofChain, signature };
    }

    const childUnsigned = omitUndefined({
      issuerPubKey: issuerKeyPair.publicKeyPem,
      subjectPubKey: input.subjectPubKey,
      capabilities: capabilities.sort(),
      resourcePrefixes,
      constraints: omitUndefined({
        notBefore: constraints.notBefore,
        expiresAt: constraints.expiresAt,
        aud: constraints.aud,
      }),
      budgets,
      nonce: crypto.randomUUID(),
      ...(input.keyId !== undefined ? { keyId: input.keyId } : {}),
    }) as unknown as CapabilityToken;
    const signature = signPayload(capabilityTokenSigningPayload(childUnsigned), signingPriv);
    return { ...childUnsigned, proofChain, signature };
  }

  verifyCapabilityToken(
    token: CapabilityToken,
    opts: VerifyCapabilityTokenOptions,
  ): { valid: boolean; reason?: string } {
    try {
      if (!token || typeof token !== 'object' || !Array.isArray(token.capabilities)) {
        return { valid: false, reason: 'malformed_token' };
      }
      const now = opts.nowMs ?? Date.now();
      let ancestors = Array.isArray(token.proofChain) ? [...token.proofChain] : [];
      if (ancestors.length > 0) {
        const last = ancestors[ancestors.length - 1];
        if (last && last.signature === token.signature && last.nonce === token.nonce) {
          ancestors = ancestors.slice(0, -1);
        }
      }
      const chain: CapabilityToken[] = [...ancestors, token];
      if (!chain[0] || !opts.rootPublicKeys.includes(chain[0].issuerPubKey)) {
        return { valid: false, reason: 'root_issuer_not_trusted' };
      }

      for (let i = 0; i < chain.length; i++) {
        const node = chain[i];
        if (!verifyPayload(capabilityTokenSigningPayload(node), node.signature, node.issuerPubKey)) {
          return { valid: false, reason: `invalid_signature_at_${i}` };
        }
        if (node.constraints.notBefore !== undefined && now < node.constraints.notBefore) {
          return { valid: false, reason: `token_not_yet_valid_at_${i}` };
        }
        if (now >= node.constraints.expiresAt) {
          return { valid: false, reason: `token_expired_at_${i}` };
        }
        if (i > 0) {
          const parent = chain[i - 1];
          if (node.issuerPubKey !== parent.subjectPubKey) {
            return { valid: false, reason: `proof_chain_link_mismatch_at_${i}` };
          }
          if (!stringSetSubset(node.capabilities, parent.capabilities)) {
            return { valid: false, reason: `capability_attenuation_violation_at_${i}` };
          }
          if (node.constraints.expiresAt > parent.constraints.expiresAt) {
            return { valid: false, reason: `expiry_attenuation_violation_at_${i}` };
          }
          const pAud = asStringArray(parent.constraints.aud) ?? [];
          const nAud = asStringArray(node.constraints.aud) ?? [];
          if (!stringSetSubset(nAud, pAud)) {
            return { valid: false, reason: `aud_attenuation_violation_at_${i}` };
          }
          if (!resourcePrefixSubset(node.resourcePrefixes, parent.resourcePrefixes)) {
            return { valid: false, reason: `resource_attenuation_violation_at_${i}` };
          }
          if (parent.budgets) {
            for (const [k, pv] of Object.entries(parent.budgets)) {
              if (node.budgets === undefined || node.budgets[k] === undefined || node.budgets[k] > pv) {
                return { valid: false, reason: `budget_attenuation_violation_at_${i}` };
              }
            }
          }
        }
        if (
          this.isFingerprintRevoked(capabilityTokenFingerprint(node)) ||
          this.isFingerprintRevoked(sha256Hex(node.signature)) ||
          this.isFingerprintRevoked(node.subjectPubKey) ||
          this.isFingerprintRevoked(sha256Hex(node.subjectPubKey))
        ) {
          return { valid: false, reason: `token_revoked_at_${i}` };
        }
      }

      const leaf = token;
      const leafAud = asStringArray(leaf.constraints.aud) ?? [];
      if (opts.expectedAud !== undefined && !leafAud.includes(opts.expectedAud)) {
        return { valid: false, reason: 'aud_mismatch' };
      }
      if (opts.requiredCapabilities && opts.requiredCapabilities.length > 0) {
        if (!stringSetSubset(opts.requiredCapabilities, leaf.capabilities)) {
          return { valid: false, reason: 'required_capabilities_missing' };
        }
      }
      if (opts.budgetCheck) {
        for (const [k, required] of Object.entries(opts.budgetCheck)) {
          const have = leaf.budgets?.[k];
          if (have === undefined || have < required) return { valid: false, reason: `budget_insufficient:${k}` };
        }
      }
      return { valid: true };
    } catch (err) {
      return { valid: false, reason: `verify_error:${err instanceof Error ? err.message : String(err)}` };
    }
  }

  // ---------------- Revocation, Panic & Cache ----------------

  private isFingerprintRevoked(fp: string): boolean {
    const row = this.rawDb()
      .prepare('SELECT revocation_id FROM revocations WHERE subject_fingerprint = ? LIMIT 1')
      .get(fp);
    return Boolean(row);
  }

  revoke(input: {
    subjectFingerprints?: string[];
    tokenFingerprint?: string;
    token?: CapabilityToken;
    permitIds?: string[];
    grantIds?: string[];
    scope?: string | Record<string, unknown>;
  }): Record<string, unknown> {
    const now = Date.now();
    const raw = this.rawDb();
    const fps = new Set<string>(input.subjectFingerprints ?? []);
    if (input.tokenFingerprint) fps.add(input.tokenFingerprint);
    if (input.token) {
      fps.add(capabilityTokenFingerprint(input.token));
      fps.add(sha256Hex(input.token.signature));
    }
    for (const fp of fps) {
      raw
        .prepare('INSERT OR IGNORE INTO revocations(revocation_id, subject_fingerprint, revoked_at, kind) VALUES (?, ?, ?, ?)')
        .run(`rev_${crypto.randomUUID()}`, fp, now, 'token');
    }
    for (const pid of input.permitIds ?? []) {
      raw.prepare('UPDATE exec_permits SET revoked = 1 WHERE permit_id = ?').run(pid);
      const p = this.resolvePermitObject(pid);
      const fps = p ? this.permitFingerprints(p) : [pid, sha256Hex(pid)];
      for (const fp of fps) {
        raw
          .prepare('INSERT OR IGNORE INTO revocations(revocation_id, subject_fingerprint, revoked_at, kind) VALUES (?, ?, ?, ?)')
          .run(`rev_${crypto.randomUUID()}`, fp, now, 'permit');
      }
    }
    if (input.grantIds && input.grantIds.length > 0) {
      const stmt = raw.prepare('UPDATE grants SET revoked = 1 WHERE grant_id = ?');
      for (const gid of input.grantIds) {
        stmt.run(gid);
        this.grantCache.delete(gid);
      }
    }
    // Synchronously clear all in-process permission/revocation caches.
    this.grantCache.clear();
    this.revokedFpCache = null;

    return {
      type: 'PermissionRevoked',
      eventType: 'PermissionRevoked',
      revokedAt: now,
      subjectFingerprints: Array.from(fps),
      tokenFingerprint: input.tokenFingerprint,
      grantIds: input.grantIds ?? [],
      permitIds: input.permitIds ?? [],
      scope: input.scope,
    };
  }

  triggerPanic(): { active: boolean; triggeredAt: string } {
    const ts = new Date().toISOString();
    this.rawDb()
      .prepare("INSERT INTO kv_state(key, value) VALUES ('panic_active', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run(JSON.stringify({ active: true, triggeredAt: ts }));
    return { active: true, triggeredAt: ts };
  }

  isPanicActive(): boolean {
    const row = this.rawDb().prepare("SELECT value FROM kv_state WHERE key = 'panic_active'").get() as
      | { value: string }
      | undefined;
    if (!row) return false;
    try {
      return Boolean((JSON.parse(row.value) as { active?: boolean }).active);
    } catch {
      return row.value === '1' || row.value === 'true';
    }
  }

  clearPanic(): { active: boolean } {
    this.rawDb()
      .prepare("INSERT INTO kv_state(key, value) VALUES ('panic_active', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run(JSON.stringify({ active: false }));
    return { active: false };
  }

  // ---------------- Audit Chain ----------------

  appendAudit(entry: AuditEntryInput): { seq: number; rowHash: string; prevHash: string; ts: string } {
    return this.db.tx(() => {
      const raw = this.rawDb();
      const last = raw.prepare('SELECT seq, row_hash FROM audit_log ORDER BY seq DESC LIMIT 1').get() as
        | { seq: number; row_hash: string }
        | undefined;
      const seq = last ? Number(last.seq) + 1 : 1;
      const prevHash = last ? String(last.row_hash) : GENESIS_HASH;
      const ts = new Date().toISOString();
      const actor = entry.actor ?? null;
      const detail = entry.detail ?? null;
      const paramsHash = entry.paramsHash ?? null;
      const permitId = entry.permitId ?? null;
      const rowHash = sha256Hex(
        canonicalJsonStringify({
          seq,
          ts,
          actor,
          action: entry.action,
          paramsHash,
          permitId,
          decision: entry.decision,
          detail,
          prevHash,
        }),
      );
      raw
        .prepare(
          'INSERT INTO audit_log(seq, ts, actor_json, action, params_hash, permit_id, decision, detail_json, prev_hash, row_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          seq,
          ts,
          JSON.stringify(actor),
          entry.action,
          paramsHash,
          permitId,
          entry.decision,
          JSON.stringify(detail),
          prevHash,
          rowHash,
        );
      return { seq, rowHash, prevHash, ts };
    });
  }

  verifyAuditChain(): { ok: boolean; brokenSeq?: number; length: number } {
    const rows = this.rawDb().prepare('SELECT * FROM audit_log ORDER BY seq ASC').all() as Array<Record<string, unknown>>;
    let prevHash = GENESIS_HASH;
    let expectedSeq = 1;
    for (const r of rows) {
      const seq = Number(r.seq);
      const ts = String(r.ts);
      let actor: unknown = null;
      let detail: unknown = null;
      try {
        actor = JSON.parse(String(r.actor_json));
        detail = JSON.parse(String(r.detail_json));
      } catch {
        return { ok: false, brokenSeq: seq, length: rows.length };
      }
      if (seq !== expectedSeq || String(r.prev_hash) !== prevHash) {
        return { ok: false, brokenSeq: seq, length: rows.length };
      }
      const recomputed = sha256Hex(
        canonicalJsonStringify({
          seq,
          ts,
          actor,
          action: String(r.action),
          paramsHash: r.params_hash === null || r.params_hash === undefined ? null : String(r.params_hash),
          permitId: r.permit_id === null || r.permit_id === undefined ? null : String(r.permit_id),
          decision: String(r.decision),
          detail,
          prevHash,
        }),
      );
      if (recomputed !== String(r.row_hash)) {
        return { ok: false, brokenSeq: seq, length: rows.length };
      }
      prevHash = String(r.row_hash);
      expectedSeq++;
    }
    return { ok: true, length: rows.length };
  }

  // ---------------- Permission Anti-Fatigue ----------------

  private permissionSignatureHash(input: { principal: unknown; action: string; params?: unknown }): string {
    return sha256Hex(
      canonicalJsonStringify({
        principal: principalToString(input.principal),
        action: input.action,
        paramsHash: canonicalParamsHash(input.params ?? null),
      }),
    );
  }

  recordPermissionRejection(input: PermissionRequestInput | string): void {
    const sigHash = typeof input === 'string' ? input : this.permissionSignatureHash(input);
    this.rawDb()
      .prepare(
        'INSERT INTO perm_reject_cooldown(sig_hash, rejected_at) VALUES (?, ?) ON CONFLICT(sig_hash) DO UPDATE SET rejected_at=excluded.rejected_at',
      )
      .run(sigHash, Date.now());
  }

  requestPermission(input: PermissionRequestInput): Record<string, unknown> {
    const now = Date.now();
    const sigHash = this.permissionSignatureHash(input);
    const raw = this.rawDb();
    const row = raw.prepare('SELECT rejected_at FROM perm_reject_cooldown WHERE sig_hash = ?').get(sigHash) as
      | { rejected_at: number }
      | undefined;
    if (row && now - Number(row.rejected_at) < PERMISSION_COOLDOWN_MS) {
      return {
        decision: 'forbid',
        reason: 'cooldown_rejected_signature',
        cooldown: true,
        cooldownUntil: Number(row.rejected_at) + PERMISSION_COOLDOWN_MS,
        batch: false,
      };
    }

    raw.prepare('DELETE FROM perm_prompt_log WHERE created_at < ?').run(now - PROMPT_WINDOW_MS);
    const countRow = raw.prepare('SELECT COUNT(*) AS c FROM perm_prompt_log').get() as { c: number };
    if (Number(countRow.c) >= PROMPT_LIMIT_PER_MIN) {
      return {
        decision: 'require_approval',
        batch: true,
        merged: true,
        reason: 'interruption_rate_limit_batch',
        summary: input.summary,
        riskScore: input.riskScore,
        riskFactors: input.riskFactors,
        sigHash,
      };
    }

    const promptId = `prompt_${crypto.randomUUID()}`;
    raw.prepare('INSERT INTO perm_prompt_log(prompt_id, created_at) VALUES (?, ?)').run(promptId, now);
    return {
      decision: 'require_approval',
      batch: false,
      promptId,
      sigHash,
      summary: input.summary,
      riskScore: input.riskScore,
      riskFactors: input.riskFactors ?? [],
    };
  }
}
