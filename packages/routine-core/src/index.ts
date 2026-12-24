import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { PigException } from '@pig/contract';
import { SqliteDb } from '@pig/storage';

export type RoutineKind = 'daily' | 'interval' | 'cron_like' | 'once';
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
  private readonly ownsDb: boolean;
  private timer: NodeJS.Timeout | null = null;

  constructor(opts: RoutineCoreOptions = {}) {
    this.quietHours = opts.quietHours ? { ...opts.quietHours } : { ...DEFAULT_QUIET_HOURS };
    this.maxProactivePerHour = opts.maxProactivePerHour ?? DEFAULT_MAX_PROACTIVE_PER_HOUR;
    this.cooldownMs = opts.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.events = opts.events;
    this.workflow = opts.workflow;
    this.gateway = opts.gateway;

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
    const validKinds: RoutineKind[] = ['daily', 'interval', 'cron_like', 'once'];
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
    if (input.kind === 'daily' && !rrule.timeOfDay && rrule.hour === undefined) rrule.timeOfDay = '09:00';
    if (input.kind === 'cron_like' && !rrule.timeOfDay && rrule.hour === undefined) rrule.timeOfDay = '09:00';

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

        lastRunIso = new Date(nowMs).toISOString();
        this.logProactive({
          kind: 'routine_trigger',
          category: `routine:${rule.ruleId}`,
          delivered: true,
          createdAt: nowMs,
          channel: 'routine',
          title: rule.name,
        });
        this.publishEvent('ai.pig.routine.triggered', { ruleId: rule.ruleId, name: rule.name, taskId });
        triggered.push({ ruleId: rule.ruleId, name: rule.name, ok: true, taskId });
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
            }, nowMs);

      this.db.raw
        .prepare('UPDATE routine_rules SET enabled = ?, next_run_at = ?, last_run_at = ?, updated_at = ? WHERE rule_id = ?')
        .run(nextEnabled, nextRunAt, lastRunIso, new Date().toISOString(), rule.ruleId);
    }

    return { triggered, deferred, count: triggered.length };
  }

  startTimer(intervalMs = 30_000): void {
    this.stopTimer();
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
