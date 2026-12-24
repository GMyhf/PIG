export const BYDAY_TO_DOW = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
export const DOW_TO_BYDAY = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

export function notConfiguredError(message, missing = []) {
  const err = new Error(message);
  err.code = 'PIG_PLUGIN_NOT_CONFIGURED';
  err.details = { configured: false, missing: Array.isArray(missing) ? missing : [missing] };
  return err;
}

export function unfoldIcsLines(text) {
  const raw = String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const out = [];
  for (const line of raw) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && out.length) {
      out[out.length - 1] += line.slice(1);
    } else if (line.trim()) {
      out.push(line);
    }
  }
  return out;
}

function splitOutsideQuotes(str, sep) {
  const parts = [];
  let cur = '';
  let inQ = false;
  for (const ch of str) {
    if (ch === '"') inQ = !inQ;
    if (ch === sep && !inQ) {
      parts.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  parts.push(cur);
  return parts;
}

export function parsePropLine(line) {
  let colonIdx = -1;
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') inQ = !inQ;
    else if (ch === ':' && !inQ) {
      colonIdx = i;
      break;
    }
  }
  if (colonIdx < 0) return null;
  const head = line.slice(0, colonIdx);
  const value = line.slice(colonIdx + 1);
  const segs = splitOutsideQuotes(head, ';');
  const name = (segs.shift() || '').trim().toUpperCase();
  const params = {};
  for (const s of segs) {
    const eq = s.indexOf('=');
    if (eq <= 0) continue;
    const k = s.slice(0, eq).trim().toUpperCase();
    let v = s.slice(eq + 1).trim();
    if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
    params[k] = v;
  }
  return { name, params, value };
}

export function unescapeIcsText(v) {
  return String(v ?? '')
    .replace(/\\n/gi, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\')
    .trim();
}

/**
 * ICS 时间解析规则（重要约定）：
 * 1. `20260401T100000Z`：末尾 Z 表示 UTC 时刻，直接用 Date.UTC 解析。
 * 2. `DTSTART;TZID=Asia/Shanghai:20260401T100000`：按指定 IANA 时区的墙上时间（10:00）解释，
 *    通过 Intl.DateTimeFormat 迭代求出该时区对应的精确 UTC 毫秒（Asia/Shanghai 恒为 UTC+8 无夏令时），
 *    不受运行机器本机时区影响；若时区名无效则回退本机本地时区。
 * 3. `20260401T100000`（无 Z 且无 TZID）：浮点本地时间，按本机系统时区的墙上时间构造 Date。
 * 4. `VALUE=DATE:20260401` 或 8 位 `20260401`：全天事件，按本机当天 00:00:00 处理。
 */
function zonedWallToUtcMs(y, mo, d, h, mi, s, timeZone) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const target = Date.UTC(y, mo - 1, d, h, mi, s);
  let utc = target;
  for (let i = 0; i < 3; i++) {
    const map = {};
    for (const p of dtf.formatToParts(new Date(utc))) {
      if (p.type !== 'literal') map[p.type] = Number(p.value);
    }
    const renderedAsUtc = Date.UTC(map.year, map.month - 1, map.day, map.hour % 24, map.minute, map.second);
    const diff = target - renderedAsUtc;
    utc += diff;
    if (diff === 0) break;
  }
  return utc;
}

export function parseIcsDateProp(prop) {
  const v = String(prop?.value || '').trim();
  const isDateOnly = String(prop?.params?.VALUE || '').toUpperCase() === 'DATE' || /^\d{8}$/.test(v);
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(v);
  if (!m) {
    const parsed = Date.parse(v);
    return { ms: Number.isFinite(parsed) ? parsed : Date.now(), allDay: isDateOnly };
  }
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const h = Number(m[4] || 0), mi = Number(m[5] || 0), s = Number(m[6] || 0);
  const isZ = Boolean(m[7]);
  const tzid = prop?.params?.TZID;
  let ms;
  if (isDateOnly) {
    ms = new Date(y, mo - 1, d, 0, 0, 0, 0).getTime();
  } else if (isZ) {
    ms = Date.UTC(y, mo - 1, d, h, mi, s);
  } else if (tzid) {
    try {
      ms = zonedWallToUtcMs(y, mo, d, h, mi, s, tzid);
    } catch {
      ms = new Date(y, mo - 1, d, h, mi, s).getTime();
    }
  } else {
    ms = new Date(y, mo - 1, d, h, mi, s).getTime();
  }
  return { ms, allDay: isDateOnly };
}

export function parseRrule(str) {
  if (!str) return null;
  const obj = { raw: String(str).trim(), freq: '', interval: 1, byDay: [], count: undefined, until: undefined, byMonthDay: [] };
  for (const part of String(str).split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim().toUpperCase();
    const v = part.slice(eq + 1).trim();
    if (k === 'FREQ') obj.freq = v.toUpperCase();
    else if (k === 'INTERVAL') obj.interval = Math.max(1, parseInt(v, 10) || 1);
    else if (k === 'BYDAY') obj.byDay = v.split(',').map((x) => x.trim().toUpperCase().replace(/^[-+]?\d+/, '')).filter((x) => x in BYDAY_TO_DOW);
    else if (k === 'COUNT') obj.count = Math.max(1, parseInt(v, 10) || 1);
    else if (k === 'UNTIL') {
      const p = parseIcsDateProp({ value: v, params: v.endsWith('Z') ? {} : { VALUE: /^\d{8}$/.test(v) ? 'DATE' : '' } });
      obj.until = p.ms;
    } else if (k === 'BYMONTHDAY') obj.byMonthDay = v.split(',').map((n) => parseInt(n, 10)).filter((n) => Number.isFinite(n));
  }
  return obj;
}

export function parseVevents(icsText) {
  const lines = unfoldIcsLines(icsText);
  const events = [];
  let cur = null;
  for (const line of lines) {
    const upper = line.toUpperCase();
    if (upper === 'BEGIN:VEVENT') {
      cur = {};
      continue;
    }
    if (upper === 'END:VEVENT') {
      if (cur) events.push(cur);
      cur = null;
      continue;
    }
    if (!cur) continue;
    const prop = parsePropLine(line);
    if (!prop) continue;
    if (prop.name === 'UID') cur.uid = prop.value.trim();
    else if (prop.name === 'SUMMARY') cur.summary = unescapeIcsText(prop.value);
    else if (prop.name === 'LOCATION') cur.location = unescapeIcsText(prop.value);
    else if (prop.name === 'DESCRIPTION') cur.description = unescapeIcsText(prop.value);
    else if (prop.name === 'DTSTART') {
      const d = parseIcsDateProp(prop);
      cur.startMs = d.ms;
      cur.allDay = d.allDay;
    } else if (prop.name === 'DTEND') {
      const d = parseIcsDateProp(prop);
      cur.endMs = d.ms;
    } else if (prop.name === 'RRULE') {
      cur.rrule = prop.value.trim();
    }
  }
  return events.map((ev, i) => {
    const startMs = Number.isFinite(ev.startMs) ? ev.startMs : Date.now();
    const endMs = Number.isFinite(ev.endMs) && ev.endMs > startMs
      ? ev.endMs
      : startMs + (ev.allDay ? 86_400_000 : 3_600_000);
    return {
      uid: ev.uid || `pig-ics-${i}-${startMs}@local`,
      summary: ev.summary || '(无标题日程)',
      location: ev.location || '',
      description: ev.description || '',
      startMs,
      endMs,
      allDay: Boolean(ev.allDay),
      rrule: ev.rrule || undefined,
      rruleObj: parseRrule(ev.rrule),
    };
  });
}

function localParts(ms) {
  const d = new Date(ms);
  return {
    y: d.getFullYear(),
    mo: d.getMonth(),
    day: d.getDate(),
    h: d.getHours(),
    mi: d.getMinutes(),
    s: d.getSeconds(),
    dow: d.getDay(),
  };
}

function makeLocalMs(y, mo, day, h, mi, s) {
  return new Date(y, mo, day, h, mi, s, 0).getTime();
}

function daysInMonth(y, moZeroBased) {
  return new Date(y, moZeroBased + 1, 0).getDate();
}

export function expandEvent(ev, { nowMs = Date.now(), fromMs, daysAhead = 90, maxInstances = 100 } = {}) {
  if (!ev.rruleObj || !ev.rruleObj.freq) {
    return [{ summary: ev.summary, location: ev.location, startMs: ev.startMs, endMs: ev.endMs, uid: ev.uid }];
  }
  const r = ev.rruleObj;
  const dur = ev.endMs - ev.startMs;
  const winStart = Number.isFinite(Number(fromMs)) ? Number(fromMs) : nowMs;
  const winEnd = winStart + daysAhead * 86_400_000;
  const windowItems = [];
  const firstItems = [];
  const maxSeriesCount = Number.isFinite(r.count) && r.count > 0 ? r.count : 2000;
  const maxScanSteps = 50000;
  let emittedInSeries = 0;

  const pushCandidate = (candMs) => {
    if (emittedInSeries >= maxSeriesCount) return false;
    if (r.until !== undefined && candMs > r.until) return false;
    if (candMs < ev.startMs) return true;
    emittedInSeries += 1;
    const item = {
      summary: ev.summary,
      location: ev.location,
      startMs: candMs,
      endMs: candMs + dur,
      uid: ev.uid,
      rrule: ev.rrule,
    };
    if (firstItems.length < maxInstances) firstItems.push(item);
    if (candMs >= winStart && candMs <= winEnd && windowItems.length < maxInstances) windowItems.push(item);
    return true;
  };

  const interval = Math.max(1, r.interval || 1);
  if (r.freq === 'DAILY') {
    const p0 = localParts(ev.startMs);
    const startOffsetDays = !r.count ? Math.max(0, Math.floor((winStart - ev.startMs) / (interval * 86_400_000)) - interval) : 0;
    for (let step = 0, k = startOffsetDays; step < maxScanSteps; k++, step++) {
      const cand = makeLocalMs(p0.y, p0.mo, p0.day + k * interval, p0.h, p0.mi, p0.s);
      if (cand > winEnd) break;
      if (!pushCandidate(cand)) break;
    }
  } else if (r.freq === 'WEEKLY') {
    const p0 = localParts(ev.startMs);
    const dowTargets = (r.byDay.length ? r.byDay.map((d) => BYDAY_TO_DOW[d]) : [p0.dow]).sort((a, b) => a - b);
    const mondayOffset0 = (p0.dow + 6) % 7;
    const startWeek = !r.count ? Math.max(0, Math.floor((winStart - ev.startMs) / (7 * interval * 86_400_000)) - 1) : 0;
    for (let w = startWeek, guard = 0; guard < maxScanSteps / 7; w++, guard++) {
      const baseDayOffset = w * 7 * interval - mondayOffset0;
      let weekBroken = false;
      for (const dow of dowTargets) {
        const dayIndexInMonWeek = (dow + 6) % 7;
        const cand = makeLocalMs(p0.y, p0.mo, p0.day + baseDayOffset + dayIndexInMonWeek, p0.h, p0.mi, p0.s);
        if (cand > winEnd) { weekBroken = true; break; }
        if (cand < ev.startMs) continue;
        if (!pushCandidate(cand)) { weekBroken = true; break; }
      }
      if (weekBroken) break;
    }
  } else if (r.freq === 'MONTHLY') {
    const p0 = localParts(ev.startMs);
    const startMonth = !r.count
      ? Math.max(0, (Math.floor((winStart - ev.startMs) / (30 * interval * 86_400_000)) - 1) * interval)
      : 0;
    for (let mIdx = startMonth, guard = 0; guard < 5000; mIdx += interval, guard++) {
      const targetMonthTotal = p0.mo + mIdx;
      const y = p0.y + Math.floor(targetMonthTotal / 12);
      const mo = targetMonthTotal % 12;
      const rawDay = r.byMonthDay.length ? r.byMonthDay[0] : p0.day;
      const day = Math.min(Math.max(1, rawDay), daysInMonth(y, mo));
      const cand = makeLocalMs(y, mo, day, p0.h, p0.mi, p0.s);
      if (cand > winEnd) break;
      if (mIdx > 0 && cand < ev.startMs) continue;
      if (!pushCandidate(cand)) break;
    }
  } else {
    return [{ summary: ev.summary, location: ev.location, startMs: ev.startMs, endMs: ev.endMs, uid: ev.uid, rrule: ev.rrule }];
  }

  return windowItems.length ? windowItems : firstItems;
}

export function parseIcsToEventList(icsText, opts = {}) {
  const vevents = parseVevents(icsText);
  const out = [];
  for (const ev of vevents) {
    const expanded = expandEvent(ev, opts);
    for (const item of expanded) {
      if (ev.description) item.description = ev.description;
      out.push(item);
    }
  }
  out.sort((a, b) => a.startMs - b.startMs);
  return { events: out, sourceEvents: vevents };
}

export function escapeIcsText(s) {
  return String(s ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\n/g, '\\n')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;');
}

function formatIcsLocal(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}T${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function formatIcsUtc(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
}

export function buildIcsFromRules(rules = []) {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//PIG Grid//official.ics-calendar 1.0//ZH-CN',
    'CALSCALE:GREGORIAN',
  ];
  const now = Date.now();
  for (const r of rules) {
    const id = String(r.ruleId || r.id || `rule-${now}-${Math.random().toString(36).slice(2, 8)}`);
    let startMs;
    if (r.runAt && Number.isFinite(Date.parse(r.runAt))) startMs = Date.parse(r.runAt);
    else if (r.nextRunAt && Number.isFinite(Date.parse(r.nextRunAt))) startMs = Date.parse(r.nextRunAt);
    else {
      const t = String(r.timeOfDay || '09:00').split(':');
      const d = new Date();
      d.setHours(Number(t[0]) || 9, Number(t[1]) || 0, 0, 0);
      startMs = d.getTime();
    }
    const dur = Number(r.durationMs) > 0 ? Number(r.durationMs) : 3_600_000;
    lines.push('BEGIN:VEVENT');
    lines.push(`UID:${escapeIcsText(id)}@pig.routine`);
    lines.push(`DTSTAMP:${formatIcsUtc(now)}`);
    lines.push(`DTSTART:${r.kind === 'once' ? formatIcsUtc(startMs) : formatIcsLocal(startMs)}`);
    lines.push(`DTEND:${r.kind === 'once' ? formatIcsUtc(startMs + dur) : formatIcsLocal(startMs + dur)}`);
    lines.push(`SUMMARY:${escapeIcsText(r.name || '日程')}`);
    if (r.location) lines.push(`LOCATION:${escapeIcsText(r.location)}`);
    if (r.action && typeof r.action.body === 'string' && r.action.body) {
      lines.push(`DESCRIPTION:${escapeIcsText(r.action.body)}`);
    }
    if (Array.isArray(r.daysOfWeek) && r.daysOfWeek.length) {
      const byday = [...new Set(r.daysOfWeek)].map((d) => DOW_TO_BYDAY[Number(d)]).filter(Boolean).join(',');
      if (byday) lines.push(`RRULE:FREQ=WEEKLY;BYDAY=${byday}`);
    }
    lines.push('END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.join('\r\n') + '\r\n';
}
