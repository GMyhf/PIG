import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { PigException } from '@pig/contract';
import { SqliteDb } from '@pig/storage';

export const ROUTINE_DELIVERY_CLASS = 'official_core' as const;
export type RoutineKind = 'daily' | 'interval' | 'cron_like' | 'cron' | 'once';
export type ProactiveUrgency = 'low' | 'normal' | 'high' | 'emergency';
export type ProactiveChannel = 'popup' | 'inbox_badge' | 'deferred';

export interface QuietHours {
  start: string;
  end: string;
}

export interface RoutineAction {
  capabilityId?: string;
  goal?: string;
  workflowSpec?: any;
  payload?: unknown;
  urgency?: ProactiveUrgency;
  emergency?: boolean;
  urgent?: boolean;
  [key: string]: unknown;
}

export interface AddRoutineInput {
  name: string;
  kind: RoutineKind;
  timeOfDay?: string;
  intervalMs?: number;
  runAt?: string | number;
  hour?: number;
  minute?: number;
  cron?: string;
  cronExpr?: string;
  durationMs?: number;
  endTime?: string;
  location?: string;
  daysOfWeek?: number[];
  action: RoutineAction;
  enabled?: boolean;
  ruleId?: string;
  id?: string;
  urgent?: boolean;
}

export interface ProactiveTrigger {
  triggerId: string;
  category: string;
  title: string;
  body: string;
  urgency: ProactiveUrgency;
  channel: ProactiveChannel;
  createdAt: string;
  reason?: string;
}

export interface EvaluateProactiveInput {
  category: string;
  title: string;
  body: string;
  urgency?: ProactiveUrgency;
  deadlineAt?: string | number;
  now?: number | Date;
}

export interface RoutineCoreOptions {
  db?: SqliteDb | any;
  dataDir?: string;
  events?: any;
  workflow?: any;
  gateway?: any;
  quietHours?: { start: string; end: string };
  maxProactivePerHour?: number;
  cooldownMs?: number;
  /** 纯提醒（未配 workflow/capability）触发时投递通知的真实出口（接 DisplayCore.sendNotification）。 */
  onReminder?: (info: { ruleId: string; title: string; body: string; urgency: ProactiveUrgency; nowMs: number }) => unknown | Promise<unknown>;
}


// 标准 5 字段 cron（分 时 日 月 周，支持 星号、星号/n 步长、单值、逗号列表、a-b 区间）。
function matchCronField(field: string, value: number, min: number, max: number): boolean {
  for (const partRaw of String(field || '*').split(',')) {
    const part = partRaw.trim();
    if (!part) continue;
    if (part === '*') return true;
    if (part.startsWith('*/')) {
      const step = Number(part.slice(2));
      if (step > 0 && (value - min) % step === 0) return true;
      continue;
    }
    const m = part.match(/^(\d+)-(\d+)(?:\/(\d+))?$/);
    if (m) {
      const lo = Number(m[1]), hi = Number(m[2]), st = m[3] ? Number(m[3]) : 1;
      if (value >= lo && value <= hi && (value - lo) % st === 0) return true;
      continue;
    }
    if (/^\d+$/.test(part) && Number(part) === value) return true;
  }
  return false;
}

export function nextCronOccurrenceMs(expr: string, fromMs: number): number {
  const parts = String(expr || '').trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new PigException('PIG_INVALID_ARGUMENT', `无效 cron 表达式（需 5 段：分 时 日 月 周）：${expr}`);
  }
  const [fMin, fHour, fDom, fMon, fDow] = parts;
  const cur = new Date(fromMs);
  cur.setSeconds(0, 0);
  let t = cur.getTime() + 60_000;
  for (let i = 0; i < 60 * 24 * 366; i++) {
    const d = new Date(t);
    const dow = d.getDay();
    const dowOk = fDow === '*' ? true : (matchCronField(fDow, dow, 0, 6) || (dow === 0 && matchCronField(fDow, 7, 0, 7)));
    if (
      matchCronField(fMin, d.getMinutes(), 0, 59) &&
      matchCronField(fHour, d.getHours(), 0, 23) &&
      (fDom === '*' ? true : matchCronField(fDom, d.getDate(), 1, 31)) &&
      matchCronField(fMon, d.getMonth() + 1, 1, 12) &&
      dowOk
    ) {
      return t;
    }
    t += 60_000;
  }
  throw new PigException('PIG_INVALID_ARGUMENT', `cron 表达式一年内无有效触发时间：${expr}`);
}

const DEFAULT_QUIET_HOURS: QuietHours = { start: '23:00', end: '08:00' };
const DEFAULT_COOLDOWN_MS = 2 * 60 * 60 * 1000;
const DEFAULT_MAX_PROACTIVE_PER_HOUR = 4;
const EXPIRED_GRACE_MS = 10 * 60 * 1000;

function parseHHmm(value: string | undefined, fallbackHour = 0, fallbackMinute = 0): { hour: number; minute: number } {
  if (!value || typeof value !== 'string') return { hour: fallbackHour, minute: fallbackMinute };
  const m = value.trim().match(/^(\d{1,2}):(\d{2})/);
  if (!m) return { hour: fallbackHour, minute: fallbackMinute };
  const hour = Math.min(23, Math.max(0, Number(m[1])));
  const minute = Math.min(59, Math.max(0, Number(m[2])));
  return { hour, minute };
}

function toMinutes(value: string | undefined, fallback: string): number {
  const fb = parseHHmm(fallback, 0, 0);
  const p = parseHHmm(value, fb.hour, fb.minute);
  return p.hour * 60 + p.minute;
}

export function isWithinQuietHours(date: Date, quietHours: QuietHours = DEFAULT_QUIET_HOURS): boolean {
  const start = toMinutes(quietHours.start, DEFAULT_QUIET_HOURS.start);
  const end = toMinutes(quietHours.end, DEFAULT_QUIET_HOURS.end);
  if (start === end) return false;
  const cur = date.getHours() * 60 + date.getMinutes();
  if (start > end) {
    // Cross-midnight window, e.g. 23:00 ~ 08:00
    return cur >= start || cur < end;
  }
  return cur >= start && cur < end;
}

function nextQuietEndMs(date: Date, endHHmm: string): number {
  const { hour, minute } = parseHHmm(endHHmm, 8, 0);
  const candidate = new Date(date.getTime());
  candidate.setHours(hour, minute, 0, 0);
  if (candidate.getTime() <= date.getTime()) {
    candidate.setDate(candidate.getDate() + 1);
  }
  return candidate.getTime();
}

function nextDailyOccurrenceMs(fromMs: number, hour: number, minute: number): number {
  const candidate = new Date(fromMs);
  candidate.setHours(hour, minute, 0, 0);
  while (candidate.getTime() <= fromMs) {
    candidate.setDate(candidate.getDate() + 1);
  }
  return candidate.getTime();
}

export class RoutineCore {
  readonly id = 'routine-core';
  readonly dependsOn: readonly string[] = [];
  readonly db: SqliteDb;
  quietHours: QuietHours;
  maxProactivePerHour: number;
  cooldownMs: number;

  private readonly events?: any;
  private readonly workflow?: any;
  private readonly gateway?: any;
  private readonly onReminder?: RoutineCoreOptions['onReminder'];
  private readonly ownsDb: boolean;
  private timer: NodeJS.Timeout | null = null;

  constructor(opts: RoutineCoreOptions = {}) {
    this.quietHours = opts.quietHours ? { ...opts.quietHours } : { ...DEFAULT_QUIET_HOURS };
    this.maxProactivePerHour = opts.maxProactivePerHour ?? DEFAULT_MAX_PROACTIVE_PER_HOUR;
    this.cooldownMs = opts.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.events = opts.events;
    this.workflow = opts.workflow;
    this.gateway = opts.gateway;
    this.onReminder = opts.onReminder;

    if (opts.db) {
      this.db = opts.db;
      this.ownsDb = false;
    } else {
      const dir = opts.dataDir ?? path.join(os.tmpdir(), `pig-routine-${randomUUID()}`);
      this.db = new SqliteDb(path.join(dir, 'routine.db'));
      this.ownsDb = true;
    }

    this.db.migrate([
      {
        version: 7000,
        name: 'routine_core_tables',
        sql: `
CREATE TABLE IF NOT EXISTS routine_rules (
  rule_id TEXT PRIMARY KEY,
  name TEXT,
  kind TEXT NOT NULL,
  rrule_json TEXT NOT NULL DEFAULT '{}',
  schedule_time TEXT,
  action_json TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  urgent INTEGER NOT NULL DEFAULT 0,
  next_run_at TEXT,
  last_run_at TEXT,
  created_at TEXT,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS proactive_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT,
  category TEXT,
  delivered INTEGER,
  created_at INTEGER,
  channel TEXT,
  urgency TEXT,
  title TEXT
);
CREATE INDEX IF NOT EXISTS idx_proactive_log_time ON proactive_log(created_at, kind, channel);
CREATE TABLE IF NOT EXISTS proactive_cooldown (
  category TEXT PRIMARY KEY,
  last_at INTEGER
);
CREATE TABLE IF NOT EXISTS routine_kv (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL
);
`,
      },
    ]);
  }

  close(): void {
    this.stopTimer();
    if (this.ownsDb) this.db.close();
  }

  start(): void {
    this.startTimer();
  }

  stop(): void {
    this.stopTimer();
  }

  private publishEvent(type: string, data: unknown): void {
    if (!this.events || typeof this.events.publish !== 'function') return;
    try {
      const r = this.events.publish({ type, source: 'pig/routine-core', data });
      if (r && typeof r.catch === 'function') r.catch(() => {});
    } catch {
      // ignore optional event bus failures
    }
  }

  private computeNextRunIso(kind: RoutineKind, rrule: Record<string, any>, fromMs: number): string {
    if (kind === 'once') {
      const raw = rrule.runAt;
      const ms = typeof raw === 'number' ? raw : raw ? Date.parse(String(raw)) : NaN;
      if (!Number.isFinite(ms)) {
        throw new PigException('PIG_INVALID_ARGUMENT', 'once routine requires a valid runAt (ISO string or epoch ms)');
      }
      return new Date(ms).toISOString();
    }
    if (kind === 'interval') {
      const intervalMs = Number(rrule.intervalMs) > 0 ? Number(rrule.intervalMs) : 60_000;
      return new Date(fromMs + intervalMs).toISOString();
    }
    const cronExpr = rrule.cronExpr || rrule.cron;
    if (kind === 'cron' || (typeof cronExpr === 'string' && cronExpr.trim().split(/\s+/).length === 5)) {
      return new Date(nextCronOccurrenceMs(String(cronExpr || rrule.timeOfDay || ''), fromMs)).toISOString();
    }
    if (Array.isArray(rrule.daysOfWeek) && rrule.daysOfWeek.length > 0) {
      const parsed0 = rrule.timeOfDay ? parseHHmm(String(rrule.timeOfDay), 9, 0) : { hour: Number(rrule.hour ?? 9), minute: Number(rrule.minute ?? 0) };
      const c = new Date(nextDailyOccurrenceMs(fromMs, parsed0.hour, parsed0.minute));
      for (let k = 0; k < 8; k++) {
        if (rrule.daysOfWeek.includes(c.getDay())) return c.toISOString();
        c.setDate(c.getDate() + 1);
      }
    }
    // daily / cron_like
    const parsed = rrule.timeOfDay
      ? parseHHmm(String(rrule.timeOfDay), 9, 0)
      : { hour: Number(rrule.hour ?? 9), minute: Number(rrule.minute ?? 0) };
    return new Date(nextDailyOccurrenceMs(fromMs, parsed.hour, parsed.minute)).toISOString();
  }

  addRoutine(input: AddRoutineInput): string {
    if (!input || !input.name || !input.kind || !input.action) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'addRoutine requires name, kind and action');
    }
    const validKinds: RoutineKind[] = ['daily', 'interval', 'cron_like', 'cron', 'once'];
    if (!validKinds.includes(input.kind)) {
      throw new PigException('PIG_INVALID_ARGUMENT', `Unsupported routine kind: ${input.kind}`);
    }
    const ruleId = input.ruleId || input.id || `rt_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
    const rrule: Record<string, any> = {};
    if (input.timeOfDay) rrule.timeOfDay = input.timeOfDay;
    if (input.intervalMs !== undefined) rrule.intervalMs = input.intervalMs;
    if (input.runAt !== undefined) rrule.runAt = input.runAt;
    if (input.hour !== undefined) rrule.hour = input.hour;
    if (input.minute !== undefined) rrule.minute = input.minute;
    if (input.cron !== undefined) rrule.cron = input.cron;
    if (input.cronExpr !== undefined) rrule.cronExpr = input.cronExpr;
    if (input.durationMs !== undefined) rrule.durationMs = input.durationMs;
    if (input.endTime !== undefined) rrule.endTime = input.endTime;
    if (input.location !== undefined) rrule.location = input.location;
    if (input.daysOfWeek !== undefined) rrule.daysOfWeek = input.daysOfWeek;
    if (input.kind === 'daily' && !rrule.timeOfDay && rrule.hour === undefined) rrule.timeOfDay = '09:00';
    if (input.kind === 'cron_like' && !rrule.timeOfDay && rrule.hour === undefined && !rrule.cronExpr && !rrule.cron) rrule.timeOfDay = '09:00';

    const now = Date.now();
    const nextRunAt = this.computeNextRunIso(input.kind, rrule, now);
    const scheduleTime = rrule.timeOfDay ?? (rrule.hour !== undefined ? `${rrule.hour}:${rrule.minute ?? 0}` : null);
    const urgent = input.urgent || input.action.urgency === 'emergency' || input.action.emergency ? 1 : 0;
    const nowIso = new Date(now).toISOString();

    this.db.raw
      .prepare(
        `INSERT INTO routine_rules (rule_id, name, kind, rrule_json, schedule_time, action_json, enabled, urgent, next_run_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(rule_id) DO UPDATE SET
           name = excluded.name, kind = excluded.kind, rrule_json = excluded.rrule_json,
           schedule_time = excluded.schedule_time, action_json = excluded.action_json,
           enabled = excluded.enabled, urgent = excluded.urgent, next_run_at = excluded.next_run_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        ruleId,
        input.name,
        input.kind,
        JSON.stringify(rrule),
        scheduleTime,
        JSON.stringify(input.action),
        input.enabled === false ? 0 : 1,
        urgent,
        nextRunAt,
        nowIso,
        nowIso,
      );
    return ruleId;
  }

  updateRoutine(
    ruleId: string,
    patch: Partial<Pick<AddRoutineInput, 'name' | 'action' | 'timeOfDay' | 'intervalMs' | 'runAt' | 'enabled'>>,
  ): void {
    const row = this.db.raw.prepare('SELECT * FROM routine_rules WHERE rule_id = ?').get(ruleId) as any;
    if (!row) throw new PigException('PIG_NOT_FOUND', `Routine rule not found: ${ruleId}`);
    const rrule = JSON.parse(String(row.rrule_json || '{}'));
    if (patch.timeOfDay !== undefined) rrule.timeOfDay = patch.timeOfDay;
    if (patch.intervalMs !== undefined) rrule.intervalMs = patch.intervalMs;
    if (patch.runAt !== undefined) rrule.runAt = patch.runAt;
    const nextRunIso = this.computeNextRunIso(String(row.kind) as RoutineKind, rrule, Date.now());
    this.db.raw
      .prepare(
        `UPDATE routine_rules SET name = COALESCE(?, name), action_json = COALESCE(?, action_json),
         rrule_json = ?, next_run_at = ?, enabled = COALESCE(?, enabled), updated_at = ? WHERE rule_id = ?`,
      )
      .run(
        patch.name ?? null,
        patch.action ? JSON.stringify(patch.action) : null,
        JSON.stringify(rrule),
        nextRunIso,
        patch.enabled === undefined ? null : patch.enabled ? 1 : 0,
        new Date().toISOString(),
        ruleId,
      );
  }

  getRule(ruleId: string) {
    const row = this.db.raw.prepare('SELECT * FROM routine_rules WHERE rule_id = ?').get(ruleId) as any;
    if (!row) return undefined;
    return this.mapRuleRow(row);
  }

  private mapRuleRow(row: any) {
    const rrule = JSON.parse(String(row.rrule_json || '{}'));
    return {
      ruleId: String(row.rule_id),
      id: String(row.rule_id),
      name: String(row.name ?? ''),
      kind: String(row.kind) as RoutineKind,
      timeOfDay: rrule.timeOfDay ?? row.schedule_time ?? undefined,
      intervalMs: rrule.intervalMs,
      runAt: rrule.runAt,
      hour: rrule.hour,
      minute: rrule.minute,
      cron: rrule.cron,
      cronExpr: rrule.cronExpr || rrule.cron,
      durationMs: rrule.durationMs,
      endTime: rrule.endTime,
      location: rrule.location,
      daysOfWeek: rrule.daysOfWeek,
      action: JSON.parse(String(row.action_json || '{}')) as RoutineAction,
      enabled: Number(row.enabled) === 1,
      urgent: Number(row.urgent ?? 0) === 1,
      nextRunAt: row.next_run_at ? String(row.next_run_at) : null,
      next_run_at: row.next_run_at ? String(row.next_run_at) : null,
      lastRunAt: row.last_run_at ? String(row.last_run_at) : null,
      last_run_at: row.last_run_at ? String(row.last_run_at) : null,
    };
  }

  enableRule(ruleId: string, enabled: boolean): void {
    const row = this.getRule(ruleId);
    if (!row) throw new PigException('PIG_NOT_FOUND', `Routine rule not found: ${ruleId}`);
    let nextRunAt = row.nextRunAt;
    if (enabled && row.kind !== 'once') {
      nextRunAt = this.computeNextRunIso(row.kind, {
        timeOfDay: row.timeOfDay,
        intervalMs: row.intervalMs,
        hour: row.hour,
        minute: row.minute,
        runAt: row.runAt,
      }, Date.now());
    }
    this.db.raw
      .prepare('UPDATE routine_rules SET enabled = ?, next_run_at = ?, updated_at = ? WHERE rule_id = ?')
      .run(enabled ? 1 : 0, nextRunAt, new Date().toISOString(), ruleId);
  }

  removeRule(ruleId: string): boolean {
    const res = this.db.raw.prepare('DELETE FROM routine_rules WHERE rule_id = ?').run(ruleId) as any;
    return Number(res?.changes ?? 0) > 0;
  }

  listRules() {
    const rows = this.db.raw.prepare('SELECT * FROM routine_rules ORDER BY created_at ASC, rule_id ASC').all() as any[];
    return rows.map((r) => this.mapRuleRow(r));
  }

  private logProactive(entry: {
    kind: string;
    category: string;
    delivered: boolean;
    createdAt: number;
    channel?: string;
    urgency?: string;
    title?: string;
  }): void {
    this.db.raw
      .prepare(
        'INSERT INTO proactive_log (kind, category, delivered, created_at, channel, urgency, title) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        entry.kind,
        entry.category,
        entry.delivered ? 1 : 0,
        entry.createdAt,
        entry.channel ?? null,
        entry.urgency ?? null,
        entry.title ?? null,
      );
  }

  async tick(nowMs: number = Date.now()) {
    const nowDate = new Date(nowMs);
    const inQuiet = isWithinQuietHours(nowDate, this.quietHours);
    const rows = this.db.raw.prepare('SELECT * FROM routine_rules WHERE enabled = 1').all() as any[];
    const due = rows
      .map((r) => this.mapRuleRow(r))
      .filter((r) => r.nextRunAt && Number.isFinite(Date.parse(r.nextRunAt)) && Date.parse(r.nextRunAt) <= nowMs)
      .sort((a, b) => Date.parse(a.nextRunAt!) - Date.parse(b.nextRunAt!));

    const triggered: Array<Record<string, unknown>> = [];
    const deferred: string[] = [];

    for (const rule of due) {
      const action = rule.action || {};
      const emergency =
        Boolean(rule.urgent) ||
        action.emergency === true ||
        action.urgent === true ||
        action.urgency === 'emergency';

      if (inQuiet && !emergency) {
        const nextIso = new Date(nextQuietEndMs(nowDate, this.quietHours.end)).toISOString();
        this.db.raw
          .prepare('UPDATE routine_rules SET next_run_at = ?, updated_at = ? WHERE rule_id = ?')
          .run(nextIso, new Date().toISOString(), rule.ruleId);
        this.logProactive({
          kind: 'routine_deferred_quiet_hours',
          category: `routine:${rule.ruleId}`,
          delivered: false,
          createdAt: nowMs,
          channel: 'deferred',
          title: rule.name,
        });
        deferred.push(rule.ruleId);
        continue;
      }

      let lastRunIso = rule.lastRunAt;
      try {
        let taskId: string | undefined;
        const hasWorkflowAction = Boolean(action.workflowSpec || action.goal);
        if (this.workflow && hasWorkflowAction && typeof this.workflow.createTask === 'function') {
          const created = await this.workflow.createTask({
            goal: action.goal || rule.name,
            dag: action.workflowSpec ?? [{ stepId: 's1', title: rule.name, kind: 'llm' }],
            input: action.payload,
            originPrincipal: `routine:${rule.ruleId}`,
          });
          taskId = typeof created === 'string' ? created : String(created?.taskId ?? created);
          if (typeof this.workflow.executeTask === 'function') {
            await this.workflow.executeTask(taskId);
          }
        } else if (action.capabilityId && this.gateway && typeof this.gateway.invoke === 'function') {
          await this.gateway.invoke(action.capabilityId, action.payload ?? {}, {
            caller: { principalType: 'routine', principalId: rule.ruleId, type: 'core', id: 'routine-core' },
          });
        } else if (this.workflow && hasWorkflowAction && typeof this.workflow.run === 'function') {
          await this.workflow.run({ goal: action.goal || rule.name, spec: action.workflowSpec, input: action.payload });
        }

        let deliveredExternal = Boolean(hasWorkflowAction || action.capabilityId);
        let channelUsed = deliveredExternal ? 'workflow_or_capability' : 'none';
        if (!deliveredExternal) {
          // 纯提醒规则：必须真正投递到通知出口，绝不只记一条 delivered 日志就完事
          const bodyText = String(action.body ?? action.text ?? action.message ?? rule.name);
          const urgency: ProactiveUrgency = emergency ? 'emergency' : (action.urgency as ProactiveUrgency) || 'normal';
          if (this.onReminder) {
            await this.onReminder({ ruleId: rule.ruleId, title: rule.name, body: bodyText, urgency, nowMs });
            deliveredExternal = true;
            channelUsed = 'display_notification';
          }
        }

        lastRunIso = new Date(nowMs).toISOString();
        this.logProactive({
          kind: 'routine_trigger',
          category: `routine:${rule.ruleId}`,
          delivered: deliveredExternal,
          createdAt: nowMs,
          channel: channelUsed,
          title: rule.name,
        });
        this.publishEvent('ai.pig.routine.triggered', { ruleId: rule.ruleId, name: rule.name, taskId, channel: channelUsed, delivered: deliveredExternal });
        triggered.push({ ruleId: rule.ruleId, name: rule.name, ok: true, delivered: deliveredExternal, channel: channelUsed, taskId });
      } catch (err: any) {
        this.logProactive({
          kind: 'routine_error',
          category: `routine:${rule.ruleId}`,
          delivered: false,
          createdAt: nowMs,
          channel: 'routine',
          title: rule.name,
        });
        triggered.push({ ruleId: rule.ruleId, name: rule.name, ok: false, error: err?.message ?? String(err) });
      }

      const nextEnabled = rule.kind === 'once' ? 0 : 1;
      const nextRunAt =
        rule.kind === 'once'
          ? null
          : this.computeNextRunIso(rule.kind, {
              timeOfDay: rule.timeOfDay,
              intervalMs: rule.intervalMs,
              hour: rule.hour,
              minute: rule.minute,
              runAt: rule.runAt,
              cronExpr: (rule as any).cronExpr,
              cron: (rule as any).cron,
              daysOfWeek: (rule as any).daysOfWeek,
            }, nowMs);

      this.db.raw
        .prepare('UPDATE routine_rules SET enabled = ?, next_run_at = ?, last_run_at = ?, updated_at = ? WHERE rule_id = ?')
        .run(nextEnabled, nextRunAt, lastRunIso, new Date().toISOString(), rule.ruleId);
    }

    return { triggered, deferred, count: triggered.length };
  }

  /** 计算某规则在某天的起止毫秒区间（用于日程冲突与课程查询）。 */
  private occurrenceSpanOnDay(rule: any, dayMs: number): { startMs: number; endMs: number } | null {
    const d = new Date(dayMs);
    const { hour, minute } = rule.timeOfDay ? parseHHmm(rule.timeOfDay, 9, 0) : { hour: Number(rule.hour ?? 9), minute: Number(rule.minute ?? 0) };
    if (rule.kind === 'once' && rule.runAt) {
      const ms = typeof rule.runAt === 'number' ? rule.runAt : Date.parse(String(rule.runAt));
      if (!Number.isFinite(ms)) return null;
      const dur = Number(rule.durationMs) > 0 ? Number(rule.durationMs) : 60 * 60 * 1000;
      return { startMs: ms, endMs: ms + dur };
    }
    if (rule.kind === 'interval' || rule.kind === 'cron') return null;
    if (Array.isArray(rule.daysOfWeek) && rule.daysOfWeek.length > 0 && !rule.daysOfWeek.includes(d.getDay())) return null;
    const st = new Date(dayMs);
    st.setHours(hour, minute, 0, 0);
    const dur = Number(rule.durationMs) > 0 ? Number(rule.durationMs)
      : rule.endTime ? Math.max(15 * 60_000, toMinutes(String(rule.endTime), '10:00') * 60_000 - (hour * 60 + minute) * 60_000) : 60 * 60_000;
    return { startMs: st.getTime(), endMs: st.getTime() + dur };
  }

  /** 查询给定时间段的日程冲突（返回重叠的规则及重叠区间）。 */
  findConflicts(input: { start: string | number; end?: string | number; excludeRuleId?: string }): Array<{ ruleId: string; name: string; startMs: number; endMs: number }> {
    const s0 = typeof input.start === 'number' ? input.start : Date.parse(String(input.start));
    const s1 = input.end !== undefined ? (typeof input.end === 'number' ? input.end : Date.parse(String(input.end))) : s0 + 60 * 60_000;
    if (!Number.isFinite(s0) || !Number.isFinite(s1) || s1 <= s0) return [];
    const out: Array<{ ruleId: string; name: string; startMs: number; endMs: number }> = [];
    for (const r of this.listRules()) {
      if (!r.enabled || r.ruleId === input.excludeRuleId) continue;
      for (let day = new Date(new Date(s0).setHours(0, 0, 0, 0)).getTime(); day <= s1; day += 86_400_000) {
        const sp = this.occurrenceSpanOnDay(r, day);
        if (sp && sp.startMs < s1 && sp.endMs > s0) out.push({ ruleId: r.ruleId, name: r.name, startMs: sp.startMs, endMs: sp.endMs });
      }
    }
    return out;
  }

  /** 查询某时间点正在进行的课程/日程（供场景“现在有什么课、在哪上”使用）。 */
  scheduleAt(ts: string | number = Date.now()): Array<{ ruleId: string; name: string; location?: string; startMs: number; endMs: number; action: RoutineAction }> {
    const t = typeof ts === 'number' ? ts : Date.parse(String(ts));
    const day0 = new Date(new Date(t).setHours(0, 0, 0, 0)).getTime();
    const out: Array<{ ruleId: string; name: string; location?: string; startMs: number; endMs: number; action: RoutineAction }> = [];
    for (const r of this.listRules()) {
      if (!r.enabled) continue;
      const sp = this.occurrenceSpanOnDay(r, day0);
      if (sp && sp.startMs <= t && sp.endMs > t) out.push({ ruleId: r.ruleId, name: r.name, location: (r as any).location, startMs: sp.startMs, endMs: sp.endMs, action: r.action });
    }
    return out;
  }

  startTimer(intervalMs = 5_000): void {
    this.stopTimer();
    void this.tick().catch(() => {});   // 启动即检查一次，不等满首个周期
    this.timer = setInterval(() => {
      void this.tick().catch(() => {});
    }, Math.max(50, intervalMs));
    this.timer.unref?.();
  }

  stopTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  setInMeeting(inMeeting: boolean): void {
    this.db.raw
      .prepare('INSERT INTO routine_kv (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json')
      .run('in_meeting', JSON.stringify(Boolean(inMeeting)));
  }

  isInMeeting(): boolean {
    const row = this.db.raw.prepare('SELECT value_json FROM routine_kv WHERE key = ?').get('in_meeting') as any;
    return row ? JSON.parse(String(row.value_json)) === true : false;
  }

  setQuietHours(qh: QuietHours): void {
    this.quietHours = { ...qh };
  }

  evaluateProactive(input: EvaluateProactiveInput): {
    deliver: boolean;
    channel: ProactiveChannel;
    trigger?: ProactiveTrigger;
    reason?: string;
  } {
    const category = input.category || 'general';
    const urgency: ProactiveUrgency = input.urgency || 'normal';
    const nowMs = input.now !== undefined ? (typeof input.now === 'number' ? input.now : input.now.getTime()) : Date.now();
    const nowDate = new Date(nowMs);
    const makeTrigger = (channel: ProactiveChannel, reason?: string): ProactiveTrigger => ({
      triggerId: `pt_${randomUUID().replace(/-/g, '').slice(0, 18)}`,
      category,
      title: input.title,
      body: input.body,
      urgency,
      channel,
      createdAt: nowDate.toISOString(),
      ...(reason ? { reason } : {}),
    });

    // 1. Expired normal reminders beyond grace period are never re-sent.
    if (input.deadlineAt !== undefined && urgency !== 'emergency') {
      const deadlineMs = typeof input.deadlineAt === 'number' ? input.deadlineAt : Date.parse(String(input.deadlineAt));
      if (Number.isFinite(deadlineMs) && nowMs - deadlineMs > EXPIRED_GRACE_MS) {
        this.logProactive({
          kind: 'proactive_expired',
          category,
          delivered: false,
          createdAt: nowMs,
          channel: 'deferred',
          urgency,
          title: input.title,
        });
        return { deliver: false, channel: 'deferred', reason: 'expired_not_resent' };
      }
    }

    // 2. Emergency breaks through quiet hours / cooldown / rate limit / meeting DND.
    if (urgency === 'emergency') {
      this.logProactive({
        kind: 'proactive_emergency',
        category,
        delivered: true,
        createdAt: nowMs,
        channel: 'popup',
        urgency,
        title: input.title,
      });
      return { deliver: true, channel: 'popup', trigger: makeTrigger('popup', 'emergency') };
    }

    // 3. Quiet hours and meeting DND: never popup, only deliver to inbox badge.
    const inQuiet = isWithinQuietHours(nowDate, this.quietHours);
    const inMeeting = this.isInMeeting();
    if (inQuiet || inMeeting) {
      const reason = inQuiet ? 'quiet_hours' : 'in_meeting';
      this.logProactive({
        kind: 'proactive_inbox_badge',
        category,
        delivered: true,
        createdAt: nowMs,
        channel: 'inbox_badge',
        urgency,
        title: input.title,
      });
      return { deliver: true, channel: 'inbox_badge', reason, trigger: makeTrigger('inbox_badge', reason) };
    }

    // 4. Category cooldown for low/normal urgency.
    if (urgency === 'low' || urgency === 'normal') {
      const row = this.db.raw.prepare('SELECT last_at FROM proactive_cooldown WHERE category = ?').get(category) as any;
      if (row && nowMs - Number(row.last_at) < this.cooldownMs) {
        this.logProactive({
          kind: 'proactive_cooldown',
          category,
          delivered: false,
          createdAt: nowMs,
          channel: 'deferred',
          urgency,
          title: input.title,
        });
        return { deliver: false, channel: 'deferred', reason: 'category_cooldown' };
      }
    }

    // 5. Hourly popup frequency cap -> inbox badge only (no popup).
    const countRow = this.db.raw
      .prepare(
        "SELECT COUNT(*) AS c FROM proactive_log WHERE kind = 'proactive' AND channel = 'popup' AND created_at >= ?",
      )
      .get(nowMs - 3600_000) as any;
    if (Number(countRow?.c ?? 0) >= this.maxProactivePerHour) {
      this.logProactive({
        kind: 'proactive_rate_limited',
        category,
        delivered: true,
        createdAt: nowMs,
        channel: 'inbox_badge',
        urgency,
        title: input.title,
      });
      return { deliver: true, channel: 'inbox_badge', reason: 'max_proactive_per_hour', trigger: makeTrigger('inbox_badge', 'max_proactive_per_hour') };
    }

    // 6. Deliver popup.
    this.db.raw
      .prepare(
        'INSERT INTO proactive_cooldown (category, last_at) VALUES (?, ?) ON CONFLICT(category) DO UPDATE SET last_at = excluded.last_at',
      )
      .run(category, nowMs);
    this.logProactive({
      kind: 'proactive',
      category,
      delivered: true,
      createdAt: nowMs,
      channel: 'popup',
      urgency,
      title: input.title,
    });
    return { deliver: true, channel: 'popup', trigger: makeTrigger('popup') };
  }
}

export default RoutineCore;
