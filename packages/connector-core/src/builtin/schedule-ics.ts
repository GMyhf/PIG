import { createHash } from 'node:crypto';
import type { ConnectorModule, ConnectorResult, CourseEvent } from '../types.js';
import { buildCapabilityDescriptors } from '../utils.js';

export type { CourseEvent };

export interface IcsParseOptions {
  timezoneOffsetHours?: number;
}

interface IcsProp {
  name: string;
  params: Record<string, string>;
  value: string;
}

function unfoldLines(text: string): string[] {
  const rawLines = text.replace(/^﻿/, '').split(/\r\n|\r|\n/);
  const out: string[] = [];
  for (const line of rawLines) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && out.length > 0) {
      out[out.length - 1] += line.slice(1);
    } else if (line.length > 0) {
      out.push(line);
    }
  }
  return out;
}

function splitOutsideQuotes(s: string, sep: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuote = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"') inQuote = !inQuote;
    if (ch === sep && !inQuote) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

function parsePropLine(line: string): IcsProp | null {
  let inQuote = false;
  let colonIdx = -1;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '"') inQuote = !inQuote;
    if (line[i] === ':' && !inQuote) {
      colonIdx = i;
      break;
    }
  }
  if (colonIdx === -1) return null;
  const left = line.slice(0, colonIdx);
  const rawValue = line.slice(colonIdx + 1);
  const parts = splitOutsideQuotes(left, ';');
  const name = (parts[0] ?? '').trim().toUpperCase();
  const params: Record<string, string> = {};
  for (const p of parts.slice(1)) {
    const eq = p.indexOf('=');
    if (eq > 0) {
      const k = p.slice(0, eq).trim().toUpperCase();
      let v = p.slice(eq + 1).trim();
      if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
      params[k] = v;
    }
  }
  const value = rawValue
    .replace(/\\n/gi, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\');
  return { name, params, value };
}

interface DateParts {
  y: number;
  m: number;
  d: number;
  hh: number;
  mm: number;
  ss: number;
  isDateOnly: boolean;
}

function parseDateParts(raw: string): DateParts | null {
  const m = raw.trim().match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?)?(Z)?$/i);
  if (!m) return null;
  return {
    y: Number(m[1]),
    m: Number(m[2]),
    d: Number(m[3]),
    hh: m[4] ? Number(m[4]) : 0,
    mm: m[5] ? Number(m[5]) : 0,
    ss: m[6] ? Number(m[6]) : 0,
    isDateOnly: !m[4],
  };
}

function formatWithTz(p: DateParts, isUtc: boolean, tzOffsetHours?: number): string {
  if (isUtc) {
    return new Date(Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm, p.ss)).toISOString();
  }
  if (typeof tzOffsetHours === 'number' && Number.isFinite(tzOffsetHours)) {
    return new Date(Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm, p.ss) - tzOffsetHours * 3_600_000).toISOString();
  }
  // Local time without Z: construct using local Date per contract.
  return new Date(p.y, p.m - 1, p.d, p.hh, p.mm, p.ss).toISOString();
}

const BYDAY_TO_MONFIRST: Record<string, number> = {
  MO: 1,
  TU: 2,
  WE: 3,
  TH: 4,
  FR: 5,
  SA: 6,
  SU: 7,
};

function expandRRule(
  dtstartRaw: string,
  rrule: string,
  opts: IcsParseOptions,
): string[] {
  const base = parseDateParts(dtstartRaw);
  if (!base) return [];
  const isUtc = /Z$/i.test(dtstartRaw.trim());
  const ruleParams: Record<string, string> = {};
  for (const seg of rrule.split(';')) {
    const eq = seg.indexOf('=');
    if (eq > 0) ruleParams[seg.slice(0, eq).trim().toUpperCase()] = seg.slice(eq + 1).trim();
  }
  const freq = (ruleParams.FREQ ?? '').toUpperCase();
  if (freq && freq !== 'WEEKLY') {
    return [formatWithTz(base, isUtc, opts.timezoneOffsetHours)];
  }
  const count = ruleParams.COUNT ? Math.max(1, Math.min(1000, Number(ruleParams.COUNT) || 0)) : undefined;
  const interval = ruleParams.INTERVAL ? Math.max(1, Number(ruleParams.INTERVAL) || 1) : 1;
  let untilMs: number | undefined;
  if (ruleParams.UNTIL) {
    const u = parseDateParts(ruleParams.UNTIL);
    if (u) untilMs = new Date(Date.UTC(u.y, u.m - 1, u.d, u.hh, u.mm, u.ss)).getTime();
  }
  const byday = ruleParams.BYDAY
    ? ruleParams.BYDAY.split(',')
        .map((d) => BYDAY_TO_MONFIRST[d.trim().slice(-2).toUpperCase()])
        .filter((n): n is number => typeof n === 'number' && n >= 1 && n <= 7)
    : [];

  const maxOccurrences = count ?? (byday.length > 0 ? 16 : 16);
  const results: string[] = [];

  // Monday=1 ... Sunday=7 for the DTSTART calendar date.
  const startDayMs = Date.UTC(base.y, base.m - 1, base.d);
  const jsDay = new Date(startDayMs).getUTCDay();
  const startMonFirst = jsDay === 0 ? 7 : jsDay;

  const targetWeekdays = (byday.length > 0 ? Array.from(new Set(byday)) : [startMonFirst]).sort((a, b) => a - b);

  for (let week = 0; results.length < maxOccurrences && week < 520; week++) {
    for (const wd of targetWeekdays) {
      const dayOffset = (wd - 1) + week * 7 * interval - (startMonFirst - 1);
      const occ: DateParts = {
        ...base,
        d: base.d + dayOffset,
      };
      // Normalize via UTC date arithmetic on year/month/day.
      const norm = new Date(Date.UTC(base.y, base.m - 1, base.d + dayOffset));
      occ.y = norm.getUTCFullYear();
      occ.m = norm.getUTCMonth() + 1;
      occ.d = norm.getUTCDate();
      const occMs = Date.UTC(occ.y, occ.m - 1, occ.d);
      if (occMs < startDayMs) continue;
      if (untilMs !== undefined) {
        const isoMs = new Date(formatWithTz(occ, isUtc, opts.timezoneOffsetHours)).getTime();
        if (isoMs > untilMs && ruleParams.UNTIL?.endsWith('Z')) continue;
        if (occMs > untilMs) break;
      }
      results.push(formatWithTz(occ, isUtc, opts.timezoneOffsetHours));
      if (results.length >= maxOccurrences) break;
    }
  }
  return results;
}

export function parseIcsCalendar(icsText: string, opts: IcsParseOptions = {}): CourseEvent[] {
  const lines = unfoldLines(icsText);
  const events: CourseEvent[] = [];
  let current: Record<string, IcsProp> | null = null;
  let courseSeq = 0;

  for (const line of lines) {
    const prop = parsePropLine(line);
    if (!prop) continue;
    if (prop.name === 'BEGIN' && prop.value.toUpperCase() === 'VEVENT') {
      current = {};
      continue;
    }
    if (prop.name === 'END' && prop.value.toUpperCase() === 'VEVENT') {
      if (current && current.DTSTART) {
        const dtProp = current.DTSTART;
        const startParts = parseDateParts(dtProp.value);
        const startAt = startParts
          ? formatWithTz(startParts, /Z$/i.test(dtProp.value), opts.timezoneOffsetHours)
          : new Date(dtProp.value).toISOString();

        let endAt: string;
        if (current.DTEND) {
          const ep = parseDateParts(current.DTEND.value);
          endAt = ep
            ? formatWithTz(ep, /Z$/i.test(current.DTEND.value), opts.timezoneOffsetHours)
            : new Date(current.DTEND.value).toISOString();
        } else if (current.DURATION) {
          const durMin = parseDurationMinutes(current.DURATION.value);
          endAt = new Date(new Date(startAt).getTime() + durMin * 60_000).toISOString();
        } else {
          endAt = new Date(new Date(startAt).getTime() + 90 * 60_000).toISOString();
        }

        const title = current.SUMMARY?.value?.trim() || '未命名课程';
        const rrule = current.RRULE?.value;
        const occurrences = rrule ? expandRRule(dtProp.value, rrule, opts) : [startAt];
        const startDate = startParts
          ? new Date(Date.UTC(startParts.y, startParts.m - 1, startParts.d))
          : new Date(startAt);
        const jsDow = startDate.getUTCDay();
        const weekday = jsDow === 0 ? 7 : jsDow;
        courseSeq++;
        const uid = current.UID?.value;
        const courseId =
          current.COURSE_ID?.value?.trim() ||
          (uid ? uid.split('@')[0].replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || `course-${courseSeq}` : '') ||
          `course-${createHash('sha256').update(`${title}|${startAt}`).digest('hex').slice(0, 10)}`;

        const ev: CourseEvent = {
          courseId,
          title,
          startAt,
          endAt,
          ...(current.LOCATION?.value ? { location: current.LOCATION.value } : {}),
          ...(current.DESCRIPTION?.value ? { description: current.DESCRIPTION.value } : {}),
          weekday,
          ...(rrule ? { rrule } : {}),
          occurrences,
        };
        if (current.DTSTART.params.TZID) ev.timezone = current.DTSTART.params.TZID;
        if (uid) ev.uid = uid;
        events.push(ev);
      }
      current = null;
      continue;
    }
    if (current) {
      current[prop.name] = prop;
    }
  }
  return events;
}

function parseDurationMinutes(dur: string): number {
  const m = dur.match(/P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?/);
  if (!m) return 90;
  const days = Number(m[1] ?? 0);
  const hours = Number(m[2] ?? 0);
  const mins = Number(m[3] ?? 0);
  const secs = Number(m[4] ?? 0);
  const total = days * 24 * 60 + hours * 60 + mins + secs / 60;
  return total > 0 ? total : 90;
}

function parseCsvRows(csvText: string): string[][] {
  const text = csvText.replace(/^﻿/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      cell = '';
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
    } else {
      cell += ch;
    }
  }
  row.push(cell);
  if (row.some((c) => c.trim() !== '')) rows.push(row);
  return rows;
}

function normalizeHeader(h: string): string {
  return h.trim().toLowerCase().replace(/\s+/g, '_');
}

const CSV_COL_ALIASES: Record<string, string[]> = {
  name: ['name', 'course', 'course_name', 'title', '课程名', '课程名称', '课程', '名称'],
  weekday: ['weekday', 'day', 'day_of_week', '星期', '周几', '星期几', '星期几上课'],
  start: ['start', 'start_time', 'starttime', 'begins', '开始', '开始时间', '上课时间', '上课时段开始'],
  end: ['end', 'end_time', 'endtime', '结束', '结束时间', '下课时间', '上课时段结束'],
  location: ['location', 'place', 'room', '地点', '教室', '上课地点', '教学地点'],
  weeks: ['weeks', 'week_range', 'weekrange', '周次', '周数', '上课周次'],
  teacher: ['teacher', 'instructor', '教师', '老师', '授课教师'],
  description: ['description', 'desc', 'note', 'notes', '备注', '说明'],
};

function findColumnIndex(headers: string[], key: string): number {
  const aliases = CSV_COL_ALIASES[key] ?? [key];
  return headers.findIndex((h) => aliases.includes(normalizeHeader(h)));
}

export function parseWeekdayNumber(raw: string | number | undefined): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  const s = String(raw).trim();
  if (!s) return undefined;
  const num = Number(s);
  if (Number.isFinite(num) && num >= 0 && num <= 7) {
    if (num === 0) return 7; // 0/7 both represent Sunday
    return Math.trunc(num);
  }
  const cleaned = s.replace(/星期|周|礼拜/g, '').trim().toLowerCase();
  const map: Record<string, number> = {
    一: 1,
    二: 2,
    三: 3,
    四: 4,
    五: 5,
    六: 6,
    日: 7,
    天: 7,
    mo: 1,
    mon: 1,
    monday: 1,
    tu: 2,
    tue: 2,
    tues: 2,
    tuesday: 2,
    we: 3,
    wed: 3,
    wednesday: 3,
    th: 4,
    thu: 4,
    thur: 4,
    thurs: 4,
    thursday: 4,
    fr: 5,
    fri: 5,
    friday: 5,
    sa: 6,
    sat: 6,
    saturday: 6,
    su: 7,
    sun: 7,
    sunday: 7,
  };
  return map[cleaned];
}

function parseTimeOnDate(dateMs: number, timeStr: string): number {
  const s = timeStr.trim();
  // Full datetime or date present.
  if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(s)) {
    const d = new Date(s.replace(/\//g, '-').replace(' ', 'T'));
    if (!Number.isNaN(d.getTime())) return d.getTime();
  }
  const m = s.match(/(\d{1,2})[:：点](\d{1,2})?/);
  if (m) {
    const base = new Date(dateMs);
    return new Date(base.getFullYear(), base.getMonth(), base.getDate(), Number(m[1]), Number(m[2] ?? 0), 0).getTime();
  }
  return new Date(dateMs).setHours(8, 0, 0, 0);
}

function parseWeekList(weeks: string | undefined): number[] {
  if (!weeks) return [];
  const out = new Set<number>();
  for (const part of weeks.split(/[,，、;；\s]+/)) {
    if (!part) continue;
    const m = part.match(/^(\d+)\s*[-~—至]\s*(\d+)$/);
    if (m) {
      const a = Math.max(1, Number(m[1]));
      const b = Math.min(52, Number(m[2]));
      for (let w = a; w <= b; w++) out.add(w);
    } else {
      const n = Number(part);
      if (Number.isFinite(n) && n >= 1 && n <= 52) out.add(Math.trunc(n));
    }
  }
  return Array.from(out).sort((a, b) => a - b);
}

export function parseCsvSchedule(
  csvText: string,
  opts: { termStartDate?: string | Date; defaultDurationMinutes?: number } = {},
): CourseEvent[] {
  const rows = parseCsvRows(csvText);
  if (rows.length === 0) return [];
  const firstHeaderIdxName = findColumnIndex(rows[0], 'name');
  const hasHeader =
    firstHeaderIdxName !== -1 ||
    findColumnIndex(rows[0], 'weekday') !== -1 ||
    findColumnIndex(rows[0], 'start') !== -1;

  const headers = hasHeader ? rows[0] : ['name', 'weekday', 'start', 'end', 'location', 'weeks'];
  const dataRows = hasHeader ? rows.slice(1) : rows;

  const col = {
    name: findColumnIndex(headers, 'name'),
    weekday: findColumnIndex(headers, 'weekday'),
    start: findColumnIndex(headers, 'start'),
    end: findColumnIndex(headers, 'end'),
    location: findColumnIndex(headers, 'location'),
    weeks: findColumnIndex(headers, 'weeks'),
    teacher: findColumnIndex(headers, 'teacher'),
    description: findColumnIndex(headers, 'description'),
  };

  let baseDateMs: number;
  let hasExplicitTermStart = false;
  if (opts.termStartDate) {
    const d = new Date(opts.termStartDate);
    baseDateMs = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0).getTime();
    hasExplicitTermStart = true;
  } else {
    const now = new Date();
    baseDateMs = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0).getTime();
  }
  const baseDow = new Date(baseDateMs).getDay();
  const baseMonFirst = baseDow === 0 ? 7 : baseDow;

  const events: CourseEvent[] = [];
  for (let idx = 0; idx < dataRows.length; idx++) {
    const r = dataRows[idx];
    const get = (i: number) => (i >= 0 && i < r.length ? String(r[i]).trim() : '');
    const title = get(col.name);
    const wd = parseWeekdayNumber(get(col.weekday));
    if (!title || !wd) continue;
    const startStr = get(col.start);
    const endStr = get(col.end);
    if (!startStr) continue;

    const deltaDays = (wd - baseMonFirst + 7) % 7;
    const targetDateMs = baseDateMs + deltaDays * 86_400_000;
    const startMs = parseTimeOnDate(targetDateMs, startStr);
    const defaultDur = opts.defaultDurationMinutes ?? 90;
    let endMs = endStr ? parseTimeOnDate(targetDateMs, endStr) : startMs + defaultDur * 60_000;
    if (endMs < startMs) endMs += 24 * 3_600_000;

    const startAt = new Date(startMs).toISOString();
    const endAt = new Date(endMs).toISOString();
    const durationMs = endMs - startMs;
    const weeksRaw = col.weeks >= 0 ? get(col.weeks) : '';
    const weekNums = parseWeekList(weeksRaw);
    let occurrences: string[];
    if (weekNums.length > 0) {
      // Week 1 starts at the base week (termStartDate's Monday-aligned start).
      occurrences = weekNums.map((w) => new Date(startMs + (w - 1) * 7 * 86_400_000).toISOString());
    } else {
      occurrences = [startAt];
    }
    const ev: CourseEvent = {
      courseId: `csv-${createHash('sha256').update(`${title}|${wd}|${startAt}`).digest('hex').slice(0, 10)}`,
      title,
      startAt,
      endAt,
      weekday: wd,
      occurrences,
    };
    // Keep duration consistent for first occurrence vs occurrences beyond DST (not an issue in CN).
    void durationMs;
    if (col.location >= 0 && get(col.location)) ev.location = get(col.location);
    if (col.teacher >= 0 && get(col.teacher)) ev.teacher = get(col.teacher);
    if (col.description >= 0 && get(col.description)) ev.description = get(col.description);
    if (weeksRaw) ev.weekRange = weeksRaw;
    void hasExplicitTermStart;
    events.push(ev);
  }
  return events;
}

export interface ParseScheduleInput {
  icsText?: string;
  csvText?: string;
  url?: string;
  timezoneOffsetHours?: number;
  termStartDate?: string | Date;
  allowedHosts?: string[];
}

async function fetchTextWithTimeout(url: string, timeoutMs = 10_000): Promise<string> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}`) as Error & { code?: string };
    err.code = 'UPSTREAM_CHANGED';
    throw err;
  }
  return res.text();
}

export function parseSchedule(
  input: ParseScheduleInput,
  opts?: { allowedHosts?: string[] },
): CourseEvent[] | Promise<CourseEvent[]> {
  const allowedHosts = input.allowedHosts ?? opts?.allowedHosts;
  const icsText = input.icsText;
  const csvText = input.csvText;

  if (icsText) {
    return parseIcsCalendar(icsText, { timezoneOffsetHours: input.timezoneOffsetHours });
  }
  if (csvText) {
    return parseCsvSchedule(csvText, { termStartDate: input.termStartDate });
  }
  if (input.url) {
    const u = new URL(input.url);
    if (Array.isArray(allowedHosts) && allowedHosts.length > 0) {
      const okHost = allowedHosts.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`));
      if (!okHost) {
        const err = new Error('URL host 不在白名单中') as Error & { code?: string };
        err.code = 'FORBIDDEN';
        throw err;
      }
    }
    return fetchTextWithTimeout(input.url).then((fetched) => {
      if (fetched.includes('BEGIN:VCALENDAR')) {
        return parseIcsCalendar(fetched, { timezoneOffsetHours: input.timezoneOffsetHours });
      }
      return parseCsvSchedule(fetched, { termStartDate: input.termStartDate });
    });
  }
  return [];
}

export function createScheduleIcsConnector(
  opts: { allowedHosts?: string[]; defaultTimezoneOffsetHours?: number; memory?: any } = {},
): ConnectorModule {
  const spec = {
    contractVersion: '1.0' as const,
    connectorId: 'schedule-ics',
    kind: 'api' as const,
    sandboxTier: 'N' as const,
    platforms: ['win32', 'linux', 'darwin'],
    capabilities: ['connector.schedule-ics.parse_schedule', 'connector.schedule-ics.search'],
    auth: { authType: 'none' as const, credentialSlots: [] },
    operations: [
      {
        opId: 'parse_schedule',
        description: '解析本地 ICS/CSV 课表或白名单 URL 课表（U-02）',
        riskClass: 'read_only' as const,
        requiredPermissions: [],
        idempotent: true,
        networkDependency: 'offline_capable' as const,
        timeoutMsDefault: 15_000,
      },
      {
        opId: 'search',
        description: '在已解析的课表事件（或传入 icsText/csvText）中按关键词检索课程',
        riskClass: 'read_only' as const,
        requiredPermissions: [],
        idempotent: true,
        networkDependency: 'offline_capable' as const,
        timeoutMsDefault: 10_000,
      },
    ],
    events: [],
    errorTaxonomy: {
      FORBIDDEN: { retryable: false },
      UPSTREAM_CHANGED: { retryable: false },
      NETWORK_OFFLINE: { retryable: true },
    },
    riskClass: 'read_only' as const,
    networkDependency: 'online_optional' as const,
    deliveryClass: 'official_plugin',
  };

  let lastParsedEvents: CourseEvent[] = [];

  return {
    spec,
    listCapabilityDescriptors: () => buildCapabilityDescriptors(spec as any),
    async execute(ctx, opId, input: any): Promise<ConnectorResult> {
      if (opId === 'search') {
        const src = input ?? {};
        const query = String(src.query ?? src.q ?? (typeof input === 'string' ? input : '')).trim();
        const limit = Math.max(1, Math.min(100, Number(src.limit ?? 20) || 20));
        let pool: CourseEvent[] = lastParsedEvents;
        if (src.icsText || src.csvText) {
          try {
            pool = await parseSchedule(
              { icsText: src.icsText, csvText: src.csvText, timezoneOffsetHours: src.timezoneOffsetHours },
              { allowedHosts: opts.allowedHosts },
            );
          } catch {
            pool = lastParsedEvents;
          }
        }
        const qLower = query.toLowerCase();
        const matched = query
          ? pool.filter((ev) =>
              [ev.title, ev.location, ev.description, (ev as any).teacher, ev.courseId]
                .filter(Boolean)
                .some((s) => String(s).toLowerCase().includes(qLower)),
            )
          : pool;
        const items = matched.slice(0, limit).map((ev) => ({
          id: ev.courseId,
          title: ev.title,
          name: ev.title,
          snippet: [ev.startAt, ev.location, ev.description].filter(Boolean).join(' | '),
          startAt: ev.startAt,
          endAt: ev.endAt,
          location: ev.location,
          url: '',
        }));
        return {
          ok: true,
          output: { query, items, results: items, events: items, count: items.length },
          meta: { fetchedAt: new Date().toISOString(), untrustedContent: true, externalParam: 'U-02', sourceMode: 'local_parse' },
        };
      }

      if (opId !== 'parse_schedule') {
        return {
          ok: false,
          error: { code: 'OP_NOT_FOUND', retryable: false, messageSafe: `未知课表操作: ${opId}` },
        };
      }
      const src = input ?? {};
      try {
        const events = await parseSchedule(
          {
            icsText: src.icsText,
            csvText: src.csvText,
            url: src.url,
            timezoneOffsetHours: src.timezoneOffsetHours ?? opts.defaultTimezoneOffsetHours,
            termStartDate: src.termStartDate,
          },
          { allowedHosts: opts.allowedHosts ?? src.allowedHosts },
        );
        lastParsedEvents = events;

        const memory = opts.memory ?? ctx?.memory;
        if (src.proposeToMemory === true && memory && typeof memory.propose === 'function') {
          try {
            await memory.propose({
              sourceKind: 'tool_derived',
              items: events.map((e) => ({
                body: `课程 ${e.title} ${e.startAt}~${e.endAt}${e.location ? ' @ ' + e.location : ''}`,
                metadata: { courseId: e.courseId, source: 'schedule-ics' },
              })),
            });
          } catch {
            // Memory proposal is best-effort and never blocks schedule parsing.
          }
        }

        return {
          ok: true,
          output: { events, count: events.length, courses: events },
          meta: {
            fetchedAt: new Date().toISOString(),
            untrustedContent: true,
            externalParam: 'U-02',
            sourceMode: src.url ? 'remote_url' : 'local_parse',
            ...(src.url ? { sourceUrl: src.url } : {}),
          },
        };
      } catch (err: any) {
        if (err?.code === 'FORBIDDEN') {
          return { ok: false, error: { code: 'FORBIDDEN', retryable: false, messageSafe: '课表 URL 不在允许的 host 白名单内' } };
        }
        if (err?.name === 'TimeoutError' || err?.name === 'AbortError' || err?.code === 'ENOTFOUND' || err?.code === 'ECONNREFUSED' || err?.cause?.code === 'ECONNREFUSED') {
          return { ok: false, error: { code: 'NETWORK_OFFLINE', retryable: true, messageSafe: '课表网络拉取失败或超时' } };
        }
        return {
          ok: false,
          error: {
            code: err?.code === 'UPSTREAM_CHANGED' ? 'UPSTREAM_CHANGED' : 'UPSTREAM_ERROR',
            retryable: err?.code !== 'UPSTREAM_CHANGED',
            messageSafe: '课表拉取或解析失败',
          },
        };
      }
    },
  };
}
