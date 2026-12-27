/**
 * CoreConfigService — 分 Core 有效配置项服务（Core 可视化配套）。
 * - 只暴露真实生效的参数：原生 configure()、公开/实例字段，或一次性幂等安装的运行时包装层。
 * - 所有默认值与历史硬编码常量完全一致，确保既有单测零回归。
 * - 持久化到 <dataDir>/core-configs.json（.tmp + rename 原子写），构造时自动读取并 apply。
 */
import fs from 'node:fs';
import path from 'node:path';

export type CoreConfigFieldType = 'number' | 'boolean' | 'string' | 'select' | 'object';

export interface CoreConfigField {
  key: string;
  label: string;
  type: CoreConfigFieldType;
  default: any;
  min?: number;
  max?: number;
  options?: Array<{ value: string; label: string }>;
  help: string;
  restartRequired?: boolean;
  pattern?: string;
}

export interface CoreConfigGroup {
  coreId: string;
  label: string;
  description: string;
  fields: CoreConfigField[];
  values: Record<string, any>;
}

interface CoreSpec {
  coreId: string;
  label: string;
  description: string;
  fields: CoreConfigField[];
  apply: (values: Record<string, any>, runtime: any, explicitKeys: Set<string>) => void;
}

interface WrapperState {
  values: Map<string, Record<string, any>>;
  originals: Record<string, any>;
}

const STATE_SYMBOL = Symbol.for('pig.coreConfig.wrapperState');
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const ENERGY_MODES = ['Balanced', 'Performance', 'Battery Saver', 'Emergency Reserve', 'Offline Completion'];

function boolField(key: string, label: string, def: boolean, help: string): CoreConfigField {
  return { key, label, type: 'boolean', default: def, help };
}

function numField(key: string, label: string, def: number, min: number, max: number, help: string): CoreConfigField {
  return { key, label, type: 'number', default: def, min, max, help };
}

function strField(key: string, label: string, def: string, help: string, pattern?: string): CoreConfigField {
  return { key, label, type: 'string', default: def, help, ...(pattern ? { pattern } : {}) };
}

function selectField(key: string, label: string, def: string, options: Array<{ value: string; label: string }>, help: string): CoreConfigField {
  return { key, label, type: 'select', default: def, options, help };
}

function asRecord(v: unknown): Record<string, any> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, any>) : {};
}

function getWrapperState(runtime: any): WrapperState {
  if (runtime[STATE_SYMBOL]) return runtime[STATE_SYMBOL] as WrapperState;
  const state: WrapperState = { values: new Map(), originals: {} };
  runtime[STATE_SYMBOL] = state;
  const orig = state.originals;

  // ---- Calc: scorePlacement 默认偏好 / L2 开关（默认参数与旧行为等价） ----
  const calc = runtime?.calc;
  if (calc) {
    orig.calcLlmRanker = calc.llmRanker;
    if (typeof calc.scorePlacement === 'function') {
      orig.scorePlacement = calc.scorePlacement;
      calc.scorePlacement = async function (this: any, req: any, ...rest: any[]) {
        const cfg = state.values.get('calc') || {};
        const next: Record<string, any> = { ...(req || {}) };
        if (next.userPreference === undefined && cfg.defaultUserPreference && cfg.defaultUserPreference !== 'auto') {
          next.userPreference = cfg.defaultUserPreference;
        }
        if (next.enableAiTieBreak === undefined && cfg.defaultEnableAiTieBreak === true) {
          next.enableAiTieBreak = true;
        }
        return orig.scorePlacement.call(this, next, ...rest);
      };
    }
  }

  // ---- Analysis: 默认 allowLlm / preferLocalOnly / 最大拆解步数 ----
  const analysis = runtime?.analysis;
  if (analysis) {
    if (typeof analysis.decomposeTask === 'function') {
      orig.decomposeTask = analysis.decomposeTask;
      analysis.decomposeTask = async function (this: any, input: any) {
        const cfg = state.values.get('analysis') || {};
        const next = { ...(input || {}) };
        if (next.allowLlm === undefined && cfg.defaultAllowLlm !== undefined) next.allowLlm = cfg.defaultAllowLlm;
        const res = await orig.decomposeTask.call(this, next);
        try { (analysis as any).lastComputeProfile = res?.computeProfile ?? null; (analysis as any).__lastDecomposeResult = res ?? null; } catch { /* ignore */ }
        const maxSteps = Number(cfg.maxDecomposeSteps);
        if (res && Array.isArray(res.steps) && Number.isFinite(maxSteps) && maxSteps >= 1 && res.steps.length > maxSteps) {
          const sliced = res.steps.slice(0, Math.floor(maxSteps));
          const kept = new Set(sliced.map((s: any) => s?.id));
          return {
            ...res,
            steps: sliced.map((s: any) => ({ ...s, dependsOn: (Array.isArray(s?.dependsOn) ? s.dependsOn : []).filter((d: any) => kept.has(d)) })),
          };
        }
        return res;
      };
    }
    if (typeof analysis.analyzeRequirement === 'function') {
      orig.analyzeRequirement = analysis.analyzeRequirement;
      analysis.analyzeRequirement = async function (this: any, text: string, opts?: any) {
        const cfg = state.values.get('analysis') || {};
        const nextOpts = { ...(opts || {}) };
        if (nextOpts.preferLocalOnly === undefined && cfg.preferLocalOnlyDefault !== undefined) {
          nextOpts.preferLocalOnly = cfg.preferLocalOnlyDefault;
        }
        const res = await orig.analyzeRequirement.call(this, text, nextOpts);
        try { (analysis as any).lastComputeProfile = res ?? null; } catch { /* ignore */ }
        return res;
      };
    }
  }

  // ---- Connector: 外部副作用保护 / 默认注入 limit / 默认信号超时（0=关闭，默认关闭保持旧行为） ----
  const connector = runtime?.connector;
  if (connector && typeof connector.executeOp === 'function') {
    orig.connectorExecuteOp = connector.executeOp;
    connector.executeOp = async function (this: any, connectorId: string, opId: string, input: any, ctx?: any) {
      const cfg = state.values.get('connector') || {};
      if (cfg.denyExternalSideEffect === true) {
        let op: any;
        try {
          op = (this.listConnectors?.() || []).find((s: any) => s?.connectorId === connectorId)
            ?.operations?.find((o: any) => o?.opId === opId);
        } catch { /* ignore */ }
        const rc = String(op?.riskClass ?? '').toLowerCase();
        if (rc === 'external_side_effect' || rc === 'irreversible' || rc === 'external') {
          return {
            ok: false,
            error: { code: 'FORBIDDEN', retryable: false, messageSafe: `Connector 配置已禁止外部副作用操作 (${rc})` },
          };
        }
      }
      let nextInput = input;
      const defLimit = Number(cfg.defaultInputLimit || 0);
      if (defLimit > 0 && input && typeof input === 'object' && !Array.isArray(input) && input.limit === undefined) {
        nextInput = { ...input, limit: Math.floor(defLimit) };
      }
      const defTimeout = Number(cfg.defaultOpTimeoutMs || 0);
      if (defTimeout > 0) {
        const timeoutSig = AbortSignal.timeout(defTimeout);
        const signal = ctx?.signal && typeof AbortSignal.any === 'function'
          ? AbortSignal.any([ctx.signal, timeoutSig])
          : (ctx?.signal ?? timeoutSig);
        return orig.connectorExecuteOp.call(this, connectorId, opId, nextInput, { ...(ctx || {}), signal });
      }
      return orig.connectorExecuteOp.call(this, connectorId, opId, nextInput, ctx);
    };
  }

  // ---- Data: 检索默认 limit/includeStale 与 GC 默认保留天数 ----
  const data = runtime?.data;
  if (data) {
    if (typeof data.search === 'function') {
      orig.dataSearch = data.search;
      data.search = function (this: any, opts: any) {
        const cfg = state.values.get('data') || {};
        const next = { ...(opts || {}) };
        if (next.limit === undefined && cfg.defaultSearchLimit !== undefined) next.limit = cfg.defaultSearchLimit;
        if (next.includeStale === undefined && cfg.includeStaleByDefault !== undefined) next.includeStale = cfg.includeStaleByDefault;
        return orig.dataSearch.call(this, next);
      };
    }
    if (typeof data.runSafeGC === 'function') {
      orig.runSafeGC = data.runSafeGC;
      data.runSafeGC = function (this: any, opts?: any) {
        const cfg = state.values.get('data') || {};
        const next = { ...(opts || {}) };
        if (next.retentionDaysDefault === undefined && cfg.gcRetentionDaysDefault !== undefined) {
          next.retentionDaysDefault = cfg.gcRetentionDaysDefault;
        }
        return orig.runSafeGC.call(this, next);
      };
    }
  }

  // 主链 SearchCore.search 未显式传 limit 时也应用 data.defaultSearchLimit（不被下游显式默认 limit 短路）
  const search = runtime?.search;
  if (search && typeof search.search === 'function') {
    orig.searchSearch = search.search;
    search.search = function (this: any, queryOrOpts: any, opts?: any) {
      const cfg = state.values.get('data') || {};
      const defLimit = cfg.defaultSearchLimit;
      if (typeof queryOrOpts === 'object' && queryOrOpts !== null && !Array.isArray(queryOrOpts)) {
        const next = { ...queryOrOpts };
        if (next.limit === undefined && defLimit !== undefined) next.limit = defLimit;
        return orig.searchSearch.call(this, next, opts);
      }
      const nextOpts = { ...(opts || {}) };
      if (nextOpts.limit === undefined && defLimit !== undefined) nextOpts.limit = defLimit;
      return orig.searchSearch.call(this, queryOrOpts, nextOpts);
    };
  }

  // ---- Pet: 气泡默认时长与动作默认速度 ----
  const pet = runtime?.pet;
  if (pet) {
    if (typeof pet.bubble === 'function') {
      orig.petBubble = pet.bubble;
      pet.bubble = function (this: any, text: string, durationMs?: number) {
        const cfg = state.values.get('pet') || {};
        const dur = durationMs ?? (typeof cfg.defaultBubbleDurationMs === 'number' ? cfg.defaultBubbleDurationMs : 4000);
        return orig.petBubble.call(this, text, dur);
      };
    }
    if (typeof pet.playMotion === 'function') {
      orig.petPlayMotion = pet.playMotion;
      pet.playMotion = function (this: any, cmd: any) {
        const cfg = state.values.get('pet') || {};
        const next = { ...(cmd || {}) };
        if (next.speed === undefined && typeof cfg.defaultMotionSpeed === 'number') next.speed = cfg.defaultMotionSpeed;
        return orig.petPlayMotion.call(this, next);
      };
    }
  }

  // ---- Setup: runInit 默认自启动开关 ----
  const setup = runtime?.setup;
  if (setup && typeof setup.runInit === 'function') {
    orig.setupRunInit = setup.runInit;
    setup.runInit = function (this: any, opts: any) {
      const cfg = state.values.get('setup') || {};
      const next = { ...(opts || {}) };
      if (next.applyAutostart === undefined && cfg.defaultApplyAutostart !== undefined) {
        next.applyAutostart = cfg.defaultApplyAutostart;
      }
      return orig.setupRunInit.call(this, next);
    };
  }

  // ---- Policy: 执行票默认 TTL ----
  const policy = runtime?.policy;
  if (policy && typeof policy.issuePermit === 'function') {
    orig.issuePermit = policy.issuePermit;
    policy.issuePermit = function (this: any, input: any) {
      const cfg = state.values.get('policy') || {};
      const next = { ...(input || {}) };
      if (next.ttlMs === undefined && typeof cfg.permitDefaultTtlMinutes === 'number') {
        next.ttlMs = cfg.permitDefaultTtlMinutes * 60_000;
      }
      return orig.issuePermit.call(this, next);
    };
  }

  // ---- Remote: 配对会话有效期（包装私有记录创建器，同步落库 expires_at） ----
  const remote = runtime?.remote;
  if (remote && typeof (remote as any).createSessionRecord === 'function') {
    orig.createSessionRecord = (remote as any).createSessionRecord;
    (remote as any).createSessionRecord = function (this: any, sasCode = '') {
      const rec = orig.createSessionRecord.call(this, sasCode);
      const cfg = state.values.get('remote') || {};
      const ttlMinutes = Number(cfg.pairingSessionTtlMinutes);
      if (Number.isFinite(ttlMinutes) && ttlMinutes > 0) {
        const expiresAtMs = Number(rec.now) + ttlMinutes * 60_000;
        if (expiresAtMs !== rec.expiresAtMs) {
          try {
            this.db?.raw?.prepare?.('UPDATE pairing_sessions SET expires_at = ? WHERE session_id = ?').run(expiresAtMs, rec.sessionId);
          } catch { /* non-fatal */ }
          rec.expiresAtMs = expiresAtMs;
        }
      }
      return rec;
    };
  }

  return state;
}

export class CoreConfigService {
  readonly dataDir: string;
  readonly runtime: any;
  readonly filePath: string;
  private readonly specs: Map<string, CoreSpec>;
  private readonly valuesByCore = new Map<string, Record<string, any>>();
  private readonly explicitKeys = new Map<string, Set<string>>();
  private persisted: Record<string, Record<string, any>> = {};

  constructor(opts: { dataDir: string; runtime: any }) {
    this.dataDir = path.resolve(opts.dataDir || opts.runtime?.dataDir || process.cwd());
    this.runtime = opts.runtime;
    this.filePath = path.join(this.dataDir, 'core-configs.json');
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.specs = new Map(this.buildSpecs().map((s) => [s.coreId, s]));

    this.loadFromDisk();
    // 把持久化值应用到运行中的 Core 实例（重启后自动恢复生效）。
    for (const coreId of this.specs.keys()) {
      const vals = this.valuesByCore.get(coreId) || this.defaultsFor(coreId);
      this.valuesByCore.set(coreId, vals);
      try {
        this.applyCore(coreId, vals);
      } catch {
        // 单个 Core apply 失败不阻塞其它 Core 配置加载。
      }
    }
  }

  private defaultsFor(coreId: string): Record<string, any> {
    const spec = this.specs.get(coreId);
    const out: Record<string, any> = {};
    for (const f of spec?.fields || []) out[f.key] = f.default;
    return out;
  }

  private loadFromDisk(): void {
    let parsed: any = null;
    try {
      if (fs.existsSync(this.filePath)) parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
    } catch {
      parsed = null;
    }
    const root = asRecord(parsed);
    // 兼容可能的 { cores: {...} } 包裹格式，但自身写入顶层扁平结构。
    const container = root.cores && typeof root.cores === 'object' && !this.specs.has('cores') ? asRecord(root.cores) : root;
    for (const [coreId, rawVals] of Object.entries(container)) {
      const spec = this.specs.get(coreId);
      if (!spec || !rawVals || typeof rawVals !== 'object' || Array.isArray(rawVals)) continue;
      const explicit = new Set<string>();
      const merged = this.defaultsFor(coreId);
      for (const [k, v] of Object.entries(rawVals as Record<string, unknown>)) {
        const field = spec.fields.find((f) => f.key === k);
        if (!field) continue;
        const check = this.validateField(field, v);
        if (check.ok) {
          merged[k] = check.value;
          explicit.add(k);
        }
      }
      const crossErrs = this.validateCrossField(coreId, merged);
      if (crossErrs.length === 0) {
        this.valuesByCore.set(coreId, merged);
        this.explicitKeys.set(coreId, explicit);
        this.persisted[coreId] = { ...merged };
      }
    }
  }

  private atomicWrite(): void {
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.persisted, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, this.filePath);
  }

  private validateField(field: CoreConfigField, raw: unknown): { ok: boolean; value?: any; error?: string } {
    switch (field.type) {
      case 'number': {
        if (typeof raw !== 'number' || !Number.isFinite(raw)) {
          return { ok: false, error: `${field.key} 必须是有限数字` };
        }
        if (field.min !== undefined && raw < field.min) return { ok: false, error: `${field.key} 不能小于 ${field.min}` };
        if (field.max !== undefined && raw > field.max) return { ok: false, error: `${field.key} 不能大于 ${field.max}` };
        return { ok: true, value: raw };
      }
      case 'boolean': {
        if (raw === true || raw === 'true') return { ok: true, value: true };
        if (raw === false || raw === 'false') return { ok: true, value: false };
        return { ok: false, error: `${field.key} 必须是布尔值 (true/false)` };
      }
      case 'select': {
        const allowed = (field.options || []).map((o) => o.value);
        if (typeof raw !== 'string' || !allowed.includes(raw)) {
          return { ok: false, error: `${field.key} 必须在可选值 [${allowed.join(', ')}] 内` };
        }
        return { ok: true, value: raw };
      }
      case 'string': {
        if (typeof raw !== 'string') return { ok: false, error: `${field.key} 必须是字符串` };
        const val = raw.slice(0, 500);
        if (field.pattern === 'HH:mm' && !HHMM_RE.test(val)) {
          return { ok: false, error: `${field.key} 必须是 HH:mm 格式（如 23:00）` };
        }
        return { ok: true, value: val };
      }
      case 'object': {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: `${field.key} 必须是对象` };
        return { ok: true, value: raw };
      }
      default:
        return { ok: false, error: `${field.key} 类型定义不受支持` };
    }
  }

  private validateCrossField(coreId: string, values: Record<string, any>): string[] {
    if (coreId === 'policy' && Number(values.riskLowMax) >= Number(values.riskHighMax)) {
      return ['riskLowMax 必须小于 riskHighMax'];
    }
    return [];
  }

  private applyCore(coreId: string, values: Record<string, any>, explicitOverride?: Set<string>): void {
    const spec = this.specs.get(coreId);
    if (!spec) throw new Error(`未知 coreId: ${coreId}`);
    const state = getWrapperState(this.runtime);
    state.values.set(coreId, { ...values });
    spec.apply(values, this.runtime, explicitOverride ?? (this.explicitKeys.get(coreId) || new Set()));
  }

  list(): CoreConfigGroup[] {
    return Array.from(this.specs.values()).map((spec) => ({
      coreId: spec.coreId,
      label: spec.label,
      description: spec.description,
      fields: spec.fields.map((f) => ({
        key: f.key,
        label: f.label,
        type: f.type,
        default: f.default,
        ...(f.min !== undefined ? { min: f.min } : {}),
        ...(f.max !== undefined ? { max: f.max } : {}),
        ...(f.options ? { options: f.options.map((o) => ({ ...o })) } : {}),
        help: f.help,
        ...(f.restartRequired ? { restartRequired: true } : {}),
      })),
      values: { ...(this.valuesByCore.get(spec.coreId) || this.defaultsFor(spec.coreId)) },
    }));
  }

  async update(
    coreId: string,
    patch: Record<string, unknown>,
  ): Promise<{ ok: boolean; values: Record<string, any>; applied: boolean; errors?: string[] }> {
    const current = { ...(this.valuesByCore.get(coreId) || this.defaultsFor(coreId)) };
    const spec = this.specs.get(coreId);
    if (!spec) return { ok: false, values: current, applied: false, errors: [`未知 coreId: ${coreId}`] };

    const errors: string[] = [];
    const merged = { ...current };
    const nextExplicit = new Set(this.explicitKeys.get(coreId) || []);
    for (const [k, raw] of Object.entries(patch || {})) {
      const field = spec.fields.find((f) => f.key === k);
      if (!field) {
        errors.push(`未知配置项: ${k}`);
        continue;
      }
      const res = this.validateField(field, raw);
      if (!res.ok) errors.push(res.error || `${k} 校验失败`);
      else {
        merged[k] = res.value;
        nextExplicit.add(k);
      }
    }
    errors.push(...this.validateCrossField(coreId, merged));
    if (errors.length > 0) return { ok: false, values: current, applied: false, errors };

    const prevPersisted = this.persisted[coreId];
    const prevExplicit = this.explicitKeys.get(coreId);
    const prevValues = this.valuesByCore.get(coreId);
    // 只持久化用户显式设置过的键，避免把硬编码默认 defaultMode/quietHours 写盘后下次启动覆盖实例真实状态
    const toPersist: Record<string, any> = {};
    for (const k of nextExplicit) toPersist[k] = merged[k];
    this.persisted[coreId] = toPersist;
    try {
      this.atomicWrite();
    } catch (err: any) {
      if (prevPersisted === undefined) delete this.persisted[coreId];
      else this.persisted[coreId] = prevPersisted;
      return { ok: false, values: current, applied: false, errors: [`配置写盘失败: ${String(err?.message || err)}`] };
    }

    try {
      this.explicitKeys.set(coreId, nextExplicit);
      this.valuesByCore.set(coreId, merged);
      this.applyCore(coreId, merged);
      return { ok: true, values: { ...merged }, applied: true };
    } catch (err: any) {
      // apply 抛错：回滚内存与磁盘持久化状态，返回 ok:false / applied:false
      if (prevValues !== undefined) this.valuesByCore.set(coreId, prevValues); else this.valuesByCore.delete(coreId);
      if (prevExplicit !== undefined) this.explicitKeys.set(coreId, prevExplicit); else this.explicitKeys.delete(coreId);
      if (prevPersisted === undefined) delete this.persisted[coreId]; else this.persisted[coreId] = prevPersisted;
      try { this.atomicWrite(); } catch { /* best effort */ }
      return { ok: false, values: { ...current }, applied: false, errors: [`配置应用异常: ${String(err?.message || err)}`] };
    }
  }

  async reset(coreId: string): Promise<{ ok: boolean; values: Record<string, any> }> {
    const spec = this.specs.get(coreId);
    if (!spec) return { ok: false, values: {} };
    const defaults = this.defaultsFor(coreId);
    delete this.persisted[coreId];
    try { this.atomicWrite(); } catch { /* keep applying in memory */ }
    this.valuesByCore.set(coreId, defaults);
    this.explicitKeys.set(coreId, new Set());
    try { this.applyCore(coreId, defaults, new Set(spec.fields.map((f) => f.key))); } catch { /* best effort */ }
    return { ok: true, values: { ...defaults } };
  }

  getRuntimeSetting(coreId: string, key: string): any {
    return this.valuesByCore.get(coreId)?.[key];
  }

  getValues(coreId: string): Record<string, any> {
    return { ...(this.valuesByCore.get(coreId) || this.defaultsFor(coreId)) };
  }

  /** 对所有横切/包装层配置重新执行一次 apply（幂等，可安全反复调用）。 */
  applyRuntimeLayerSettings(): void {
    for (const coreId of this.specs.keys()) {
      try {
        this.applyCore(coreId, this.valuesByCore.get(coreId) || this.defaultsFor(coreId));
      } catch { /* non-fatal */ }
    }
  }

  private buildSpecs(): CoreSpec[] {
    const rt = this.runtime;
    const rq = rt?.routine;
    return [
      {
        coreId: 'routine',
        label: 'Routine Core · 日程与免打扰',
        description: '免打扰时段、主动服务冷却与每小时频率上限，直接作用于 RoutineCore 运行实例。',
        fields: [
          strField('quietStart', '免打扰开始', rq?.quietHours?.start ?? '23:00', 'HH:mm 格式，写入 routine.quietHours.start', 'HH:mm'),
          strField('quietEnd', '免打扰结束', rq?.quietHours?.end ?? '08:00', 'HH:mm 格式，写入 routine.quietHours.end', 'HH:mm'),
          numField('cooldownMinutes', '同类提醒冷却(分钟)', rq ? Math.round(rq.cooldownMs / 60000) : 120, 0, 1440, '写入 routine.cooldownMs = 分钟 × 60000（默认 120 分钟）'),
          numField('maxProactivePerHour', '每小时主动服务上限', rq?.maxProactivePerHour ?? 4, 1, 60, '写入 routine.maxProactivePerHour，限制非紧急主动推送频率'),
        ],
        apply: (v, r) => {
          if (!r?.routine) return;
          r.routine.quietHours = { start: String(v.quietStart), end: String(v.quietEnd) };
          r.routine.cooldownMs = Math.round(Number(v.cooldownMinutes) * 60_000);
          r.routine.maxProactivePerHour = Number(v.maxProactivePerHour);
        },
      },
      {
        coreId: 'life',
        label: 'Life · 主动时机子模块',
        description: 'Routine 内置 Life 主动策略的默认裁决输入参数（共享免打扰/冷却参数由 Routine 组管理）。',
        fields: [
          selectField('lifeDefaultUrgency', '默认紧急度', 'normal', [
            { value: 'low', label: '低 (low)' },
            { value: 'normal', label: '普通 (normal)' },
            { value: 'high', label: '高 (high)' },
            { value: 'emergency', label: '紧急 (emergency)' },
          ], '当调用 evaluateProactive 未传 urgency 时使用的默认紧急度（原默认 normal）'),
          strField('lifeDefaultCategory', '默认主动类别', 'general', 'evaluateProactive 未传 category 时使用的类别键（原默认 general）'),
        ],
        apply: (v, r) => {
          const routine = r?.routine;
          if (!routine || (routine as any).__pigLifeDefaultWrapped) {
            if (routine) {
              (routine as any).__pigLifeDefaults = { urgency: v.lifeDefaultUrgency, category: v.lifeDefaultCategory };
            }
            return;
          }
          const orig = routine.evaluateProactive;
          (routine as any).__pigLifeOrigEval = orig;
          (routine as any).__pigLifeDefaultWrapped = true;
          (routine as any).__pigLifeDefaults = { urgency: v.lifeDefaultUrgency, category: v.lifeDefaultCategory };
          routine.evaluateProactive = function (this: any, input: any) {
            const d = (this as any).__pigLifeDefaults || {};
            const next = { ...(input || {}) };
            if (!next.urgency && d.urgency) next.urgency = d.urgency;
            if (!next.category && d.category) next.category = d.category;
            return orig.call(this, next);
          };
        },
      },
      {
        coreId: 'chat',
        label: 'Chat Core · 会话与人格',
        description: '多轮历史窗口、长期记忆召回条数与记忆提取周期，直接修改 ChatCore 运行参数。',
        fields: [
          numField('defaultHistoryLimit', '默认历史消息数', 12, 4, 40, '对话默认携带的最近历史消息条数（原默认 12）'),
          numField('memoryRecallLimit', '记忆召回条数', 3, 0, 20, '每轮对话召回长期记忆的最大条数（原默认 3）'),
          numField('extractEveryMessages', '记忆提取间隔', Number(rt?.chat?.extractEveryMessages ?? 16), 1, 200, '每积累多少条消息触发一次记忆提取（同步写入 ChatCore 与 MemoryExtractor.minNewMessages）'),
        ],
        apply: (v, r) => {
          if (!r?.chat) return;
          r.chat.defaultHistoryLimit = Number(v.defaultHistoryLimit);
          r.chat.memoryRecallLimit = Number(v.memoryRecallLimit);
          r.chat.extractEveryMessages = Number(v.extractEveryMessages);
          if (r.memoryExtractor) r.memoryExtractor.minNewMessages = Number(v.extractEveryMessages);
        },
      },
      {
        coreId: 'memory',
        label: 'Memory Core · 长期记忆',
        description: '未确认假设检索折扣、半衰期与默认查询条数，经 MemoryCore.configure 生效。',
        fields: [
          numField('provisionalDiscount', '未确认记忆折扣', 0.75, 0.3, 1.0, 'provisional 记忆在检索打分中的权重折扣（原默认 0.75）'),
          numField('preferenceHalfLifeDays', '未确认偏好半衰期(天)', 21, 1, 3650, 'preference + provisional 记忆的时间衰减半衰期（原默认 21 天）'),
          numField('experienceHalfLifeDays', '经验记忆半衰期(天)', 90, 1, 3650, 'experience 记忆的时间衰减半衰期（原默认 90 天）'),
          numField('defaultQueryLimit', '默认查询返回上限', 20, 1, 100, 'memory.query 未显式传 limit 时的返回上限（原默认 20）'),
        ],
        apply: (v, r) => {
          if (!r?.memory) return;
          if (typeof r.memory.configure === 'function') r.memory.configure(v);
          else Object.assign(r.memory, v);
        },
      },
      {
        coreId: 'energy',
        label: 'Energy Core · 能源账本',
        description: '电池保护储备比例、默认满充容量与能源模式，直接作用于 EnergyCore 预算账本。',
        fields: [
          numField('reservePercent', '电池保护储备比例', Number(rt?.energy?.reservePercent ?? 0.2), 0.05, 0.8, '预算账本中保留的电池容量比例 reservePercent'),
          numField('defaultFullCapacityWh', '默认满充容量(Wh)', Number(rt?.energy?.defaultFullCapacityWh ?? 60), 5, 500, '无实测容量快照时使用的默认满充容量 defaultFullCapacityWh'),
          selectField('defaultMode', '能源模式', String(rt?.energy?.getMode?.() ?? 'Balanced'), ENERGY_MODES.map((m) => ({ value: m, label: m })), '切换能源模式（仅用户显式设置 defaultMode 时经 energy.setMode 持久化；默认跟随当前实例模式）'),
        ],
        apply: (v, r, explicit) => {
          if (!r?.energy) return;
          if (typeof r.energy.configure === 'function') {
            r.energy.configure({ reservePercent: Number(v.reservePercent), defaultFullCapacityWh: Number(v.defaultFullCapacityWh) });
          } else {
            r.energy.reservePercent = Number(v.reservePercent);
            r.energy.defaultFullCapacityWh = Number(v.defaultFullCapacityWh);
          }
          if (explicit.has('defaultMode') && ENERGY_MODES.includes(String(v.defaultMode))) {
            try { r.energy.setMode(String(v.defaultMode)); } catch { /* invalid mode ignored */ }
          }
        },
      },
      {
        coreId: 'workflow',
        label: 'Workflow Core · 管线执行',
        description: '默认租约 TTL、步骤默认超时与默认重试次数，经 WorkflowEngine.configure 生效。',
        fields: [
          numField('defaultLeaseTtlMs', '默认租约 TTL(ms)', 90000, 10000, 3600000, 'claimLease / renewLease 未传 ttlMs 时的默认租约时长（原默认 90000ms）'),
          numField('defaultStepTimeoutMs', '默认步骤超时(ms)', 60000, 0, 600000, '步骤未声明 timeoutMs 时的默认超时（默认 60000ms=60s，与 WorkflowEngine 一致；0 表示不额外限时）'),
          numField('maxStepAttempts', '默认最大尝试次数', 2, 1, 10, '步骤未声明 retry.maxAttempts 时的最大尝试次数（原默认 2）'),
        ],
        apply: (v, r) => {
          if (!r?.workflow) return;
          if (typeof r.workflow.configure === 'function') r.workflow.configure(v);
          else {
            r.workflow.defaultLeaseTtlMs = v.defaultLeaseTtlMs;
            r.workflow.defaultStepTimeoutMs = v.defaultStepTimeoutMs;
            r.workflow.defaultMaxStepAttempts = v.maxStepAttempts;
          }
        },
      },
      {
        coreId: 'agent',
        label: 'Agent Core · 委派与预算',
        description: '子代理最大委派深度、默认子轮次与子 Token 预算，直接写入 AgentCore 委派参数。',
        fields: [
          numField('maxDepth', '最大委派深度', 2, 0, 5, 'Agent 委派树允许的最大深度（原默认 2）'),
          numField('maxChildTurns', '子代理默认最大轮次', 6, 1, 30, '委派子会话未指定轮次时的默认 maxTurns（原默认 6）'),
          numField('maxChildTokens', '子代理默认 Token 预算', 32000, 1000, 500000, '委派子会话未指定 tokenBudget 时的默认预算（原默认 32000）'),
        ],
        apply: (v, r) => {
          if (!r?.agent) return;
          r.agent.maxDepth = Number(v.maxDepth);
          r.agent.maxChildTurns = Number(v.maxChildTurns);
          r.agent.maxChildTokens = Number(v.maxChildTokens);
        },
      },
      {
        coreId: 'provider',
        label: 'Provider Core · 模型服务',
        description: '请求默认超时、熔断冷却与自有节点优先策略，经 ProviderCore.configure 生效。',
        fields: [
          numField('defaultTimeoutMs', '请求默认超时(ms)', 60000, 5000, 300000, '未显式指定 timeoutMs 时的请求超时默认值（原默认 60000ms）'),
          numField('circuitCooldownMs', '熔断冷却(ms)', 10000, 1000, 120000, '上游失败后熔断器打开的冷却时长 circuitCooldownMs（原默认 10000ms）'),
          boolField('preferOwnedDefault', '默认优先自有节点', true, '路由候选未显式传 preferOwned 时是否优先自有端点（原默认 true）'),
        ],
        apply: (v, r) => {
          if (!r?.provider) return;
          if (typeof r.provider.configure === 'function') r.provider.configure(v);
          else {
            r.provider.defaultTimeoutMs = v.defaultTimeoutMs;
            r.provider.circuitCooldownMs = v.circuitCooldownMs;
            r.provider.preferOwnedDefault = v.preferOwnedDefault;
          }
        },
      },
      {
        coreId: 'evolution',
        label: 'Evolution Core · 自演进',
        description: '自修复触发阈值、热替换开关、自动回滚错误率与版本保留数，经 EvolutionCore.configure 生效。',
        fields: [
          boolField('autoHotSwap', 'L2 自修复自动热替换', true, 'proposeSelfHeal 通过后是否自动热替换到 ConnectorManager（原默认 true）'),
          numField('failureRateThreshold', 'L2 故障率触发阈值', 0.3, 0.05, 0.95, 'proposeSelfHeal 自动修复触发所需最低 failureRate（原默认 0.30）'),
          numField('errorRateRollbackThreshold', 'L3 错误率回滚阈值', 0.2, 0.05, 0.95, 'recordConnectorOutcome 触发自动回滚的错误率阈值（原默认 0.20）'),
          numField('versionRetention', '版本保留数量', 20, 3, 200, '每个 Connector 保留的历史代码版本数 versionRetention（原默认 20）'),
        ],
        apply: (v, r) => {
          const evo = r?.evolution;
          if (!evo) return;
          if (typeof evo.configure === 'function') evo.configure(v);
          else {
            evo.autoHotSwap = Boolean(v.autoHotSwap);
            evo.failureRateThreshold = Number(v.failureRateThreshold);
            evo.errorRateRollbackThreshold = Number(v.errorRateRollbackThreshold);
            evo.versionRetention = Math.max(3, Math.floor(Number(v.versionRetention)));
          }
        },
      },
      {
        coreId: 'calc',
        label: 'Calc Core · 算力调度',
        description: 'L2 AI 仲裁开关与 scorePlacement 默认请求参数（默认不改写请求，行为与原生一致）。',
        fields: [
          boolField('placementL2Enabled', '允许 L2 AI 仲裁', true, '关闭时将 CalcCore.llmRanker 暂时置空以禁用 L2 仲裁，开启时恢复（原默认启用）'),
          boolField('defaultEnableAiTieBreak', '默认强制 AI 平局裁决', false, '调用 scorePlacement 未传 enableAiTieBreak 时是否默认开启（原默认 false）'),
          selectField('defaultUserPreference', '默认位置偏好', 'auto', [
            { value: 'auto', label: '不指定 (auto)' },
            { value: 'local_first', label: '本机优先 (local_first)' },
            { value: 'lan_prefer', label: '局域网优先 (lan_prefer)' },
            { value: 'remote_prefer', label: '远端优先 (remote_prefer)' },
          ], 'scorePlacement 未传 userPreference 时默认注入的位置偏好；auto 表示不注入（原行为）'),
        ],
        apply: (v, r) => {
          const calc = r?.calc;
          if (!calc) return;
          const state = getWrapperState(r);
          const origRanker = state.originals.calcLlmRanker;
          calc.placementL2Enabled = Boolean(v.placementL2Enabled);
          if (!v.placementL2Enabled) {
            calc.llmRanker = undefined;
          } else if (calc.llmRanker === undefined && origRanker !== undefined) {
            calc.llmRanker = origRanker;
          }
        },
      },
      {
        coreId: 'data',
        label: 'Data Core · 数据与对象',
        description: '跨命名空间检索默认 limit、includeStale 与安全 GC 默认保留天数（经运行时方法默认值生效）。',
        fields: [
          numField('defaultSearchLimit', '默认检索返回数', 20, 1, 200, 'data.search 未传 limit 时的默认返回条数（原默认 20）'),
          boolField('includeStaleByDefault', '检索包含未更新索引', false, 'data.search 未传 includeStale 时是否包含 stale 结果（原默认 false）'),
          numField('gcRetentionDaysDefault', 'GC 默认保留天数', 30, 1, 365, 'runSafeGC 未传 retentionDaysDefault 时的默认保留天数（原默认 30）'),
        ],
        apply: () => { /* 通过 getWrapperState 幂等包装层实时读取 values 生效 */ },
      },
      {
        coreId: 'search',
        label: 'Search Core · 联邦检索',
        description: '跨源检索超时、默认返回条数与同义词扩展开关，经 SearchCore.configure 生效。',
        fields: [
          numField('sourceTimeoutMs', '单源查询超时(ms)', 2000, 100, 30000, '每个检索源的最大等待毫秒数（原默认 2000ms）'),
          numField('defaultLimit', '默认返回条数', 20, 1, 100, 'search 未传 limit 时的默认结果条数（原默认 20）'),
          boolField('queryExpandDefault', '默认同义词扩展', false, '默认是否开启启发式同义词/中英查询扩展（原默认 false）'),
        ],
        apply: (v, r) => {
          if (!r?.search) return;
          if (typeof r.search.configure === 'function') r.search.configure(v);
          else {
            r.search.timeoutMs = v.sourceTimeoutMs;
            r.search.defaultLimit = v.defaultLimit;
            r.search.queryExpand = v.queryExpandDefault;
          }
        },
      },
      {
        coreId: 'analysis',
        label: 'Analysis Core · 需求拆解',
        description: '拆解默认 LLM 开关、默认本地优先与最大步骤数（默认与原生行为一致）。',
        fields: [
          boolField('defaultAllowLlm', '默认允许 LLM 拆解', true, 'decomposeTask 未传 allowLlm 时是否允许调用 LLM（原默认 true）'),
          numField('maxDecomposeSteps', '最大拆解步骤数', 100, 1, 100, '拆解返回步骤数上限保护，超出部分截断并清理依赖（默认 100 覆盖常规拆解）'),
          boolField('preferLocalOnlyDefault', '默认偏好纯本地', false, 'analyzeRequirement 未传 preferLocalOnly 时的默认偏好（原默认 false）'),
        ],
        apply: () => { /* 通过幂等包装层实时读取 values 生效 */ },
      },
      {
        coreId: 'connector',
        label: 'Connector 框架 · 外部连接',
        description: '外部副作用熔断保护、默认输入 limit 注入与默认操作信号超时（默认全部关闭，保持原行为）。',
        fields: [
          boolField('denyExternalSideEffect', '拦截外部副作用操作', false, '开启后拒绝 riskClass 为 external_side_effect / irreversible 的 Connector 操作（默认关闭）'),
          numField('defaultInputLimit', '默认注入输入 limit', 0, 0, 500, '输入未传 limit 时自动注入该值；0 表示不注入（原行为）'),
          numField('defaultOpTimeoutMs', '默认操作超时(ms)', 0, 0, 120000, 'ctx 无 signal 时附加的默认 AbortSignal 超时；0 表示不附加（原行为）'),
        ],
        apply: () => { /* 通过幂等包装层实时读取 values 生效 */ },
      },
      {
        coreId: 'remote',
        label: 'Remote Core · 组网与配对',
        description: '防重放严格模式与 SAS 配对会话有效期，直接作用于 RemoteCore。',
        fields: [
          boolField('strictReplay', '严格防重放校验', true, 'verifyHandshakeProof 是否强制执行 nonce 防重放消费（原默认 true）'),
          numField('pairingSessionTtlMinutes', '配对会话有效期(分钟)', 5, 1, 60, '新建配对会话的默认有效分钟数，同步更新 pairing_sessions.expires_at（原默认 5 分钟）'),
        ],
        apply: (v, r) => {
          if (!r?.remote) return;
          r.remote.strictReplay = Boolean(v.strictReplay);
        },
      },
      {
        coreId: 'setup',
        label: 'Setup Core · 安装引导',
        description: '初始化节点身份标识与默认自启动选项（默认保持原初始化逻辑不变）。',
        fields: [
          strField('defaultNodeId', '初始化默认节点标识', '', 'runInit 写 pig.config.json 时使用的默认 nodeId；留空使用 Runtime 当前 nodeId'),
          boolField('defaultApplyAutostart', '初始化默认启用自启动', false, 'runInit 未传 applyAutostart 时的默认值（原默认 false 不安装自启动）'),
        ],
        apply: (v, r) => {
          if (!r?.setup) return;
          r.setup.nodeId = v.defaultNodeId ? String(v.defaultNodeId) : r.nodeId;
        },
      },
      {
        coreId: 'display',
        label: 'Display Core · 投送与收件箱',
        description: '通知免打扰时段与活跃屏幕列表，直接写入 DisplayCore 公开属性。',
        fields: [
          strField('quietStart', '展示免打扰开始', String(rt?.display?.quietHours?.start ?? '23:00'), '写入 display.quietHours.start（HH:mm）', 'HH:mm'),
          strField('quietEnd', '展示免打扰结束', String(rt?.display?.quietHours?.end ?? '08:00'), '写入 display.quietHours.end（HH:mm）', 'HH:mm'),
          strField('activeScreensCsv', '活跃屏幕列表(逗号分隔)', '', '写入 display.activeScreens 的屏幕 ID 列表，逗号分隔，留空为 []'),
        ],
        apply: (v, r) => {
          const d = r?.display;
          if (!d) return;
          d.quietHours = { start: String(v.quietStart), end: String(v.quietEnd) };
          if (typeof d.setActiveScreens === 'function') {
            const screens = String(v.activeScreensCsv || '').split(',').map((s) => s.trim()).filter(Boolean);
            d.setActiveScreens(screens);
          }
        },
      },
      {
        coreId: 'pet',
        label: 'Pet Core · 桌宠交互',
        description: '硬件运动授权开关、气泡默认时长与动作默认速度，直接作用于 PetOrchestrator。',
        fields: [
          boolField('hardwareAuthorized', '硬件运动已授权', Boolean(rt?.pet?.hardwareAuthorized ?? false), '硬件运动授权开关 hardwareAuthorized（同步写入 PetOrchestrator 与 CameraManager 实例字段供联动读取）'),
          numField('defaultBubbleDurationMs', '气泡默认时长(ms)', 4000, 500, 60000, 'pet.bubble 未传 durationMs 时的默认显示毫秒数（原默认 4000）'),
          numField('defaultMotionSpeed', '动作默认速度', 0.4, 0.05, 0.6, 'playMotion 未传 speed 时的默认速度系数，硬上限 0.6（原默认 0.4）'),
        ],
        apply: (v, r) => {
          if (!r?.pet) return;
          r.pet.hardwareAuthorized = Boolean(v.hardwareAuthorized);
          if (r.camera) r.camera.hardwareAuthorized = Boolean(v.hardwareAuthorized);
        },
      },
      {
        coreId: 'camera',
        label: 'Camera Core · 摄像头会话',
        description: '空闲自动关闭超时与单会话帧缓冲上限，直接写入 CameraManager 运行字段。',
        fields: [
          numField('idleTimeoutMs', '空闲自动关闭(ms)', 120000, 10000, 600000, '会话无新帧多久后自动关闭的定时器间隔 idleTimeoutMs（原默认 120000ms）'),
          numField('maxBufferFrames', '单会话帧缓冲上限', 30, 1, 300, '每个摄像头会话最多保留的帧数 maxBufferFrames（原默认 30）'),
        ],
        apply: (v, r) => {
          if (!r?.camera) return;
          r.camera.idleTimeoutMs = Number(v.idleTimeoutMs);
          r.camera.maxBufferFrames = Number(v.maxBufferFrames);
        },
      },
      {
        coreId: 'policy',
        label: 'Policy Engine · 权限横向服务',
        description: '风险评估分数阈值与执行票默认有效期（横向服务配置）。',
        fields: [
          numField('riskLowMax', '低风险分数上限', 300, 50, 500, 'assessRisk 风险分 lowMax 阈值（原默认 300）'),
          numField('riskHighMax', '高风险分数上限', 650, 500, 1000, 'assessRisk 风险分 highMax 阈值（原默认 650，须大于 lowMax）'),
          numField('permitDefaultTtlMinutes', '执行票默认有效期(分钟)', 5, 1, 1440, 'issuePermit 未传 ttlMs 时的默认有效期分钟数（原默认 5 分钟）'),
          boolField('allowRemoteExternalAdapters', '允许非回环外部适配器', Boolean(rt?.config?.allowRemoteExternalAdapters ?? false), '写入 runtime.config.allowRemoteExternalAdapters；开启后非回环 /mcp、/a2a 等仍需 admin Bearer（默认关闭）'),
        ],
        apply: (v, r) => {
          const p = r?.policy;
          if (p) p.thresholds = { ...(p.thresholds || {}), lowMax: Number(v.riskLowMax), highMax: Number(v.riskHighMax) };
          if (r?.config) r.config.allowRemoteExternalAdapters = Boolean(v.allowRemoteExternalAdapters);
        },
      },
      {
        coreId: 'context',
        label: 'Context Manager · 上下文横向服务',
        description: '上下文源拉取超时、默认输入预算占比与回忆冷却轮数（横向服务配置）。',
        fields: [
          numField('sourceTimeoutMs', '上下文源超时(ms)', 2500, 100, 30000, 'ContextManager 与 SourceAdapters 的默认拉取超时（NodeRuntime 默认 2500ms）'),
          numField('inputRatio', '默认输入预算占比', 0.6, 0.2, 0.95, 'ContextAssembler.resolveProfile 默认 inputRatio（原默认 0.6）'),
          numField('cooldownRounds', '回忆冷却轮数', 5, 0, 50, 'ContextAssembler.resolveProfile 默认 cooldownRounds（原默认 5）'),
        ],
        apply: (v, r) => {
          const c = r?.context;
          if (!c) return;
          c.sourceTimeoutMs = Number(v.sourceTimeoutMs);
          if (c.adapters) c.adapters.sourceTimeoutMs = Number(v.sourceTimeoutMs);
          if (c.assembler) {
            c.assembler.inputRatio = Number(v.inputRatio);
            c.assembler.cooldownRounds = Number(v.cooldownRounds);
          }
        },
      },
    ];
  }
}
