import { parseVevents, BYDAY_TO_DOW, getZonedParts } from '../lib/ics.mjs';
import { fetchIcsText } from './import-url.mjs';

function pad2(n) {
  return String(n).padStart(2, '0');
}

function eventWallParts(ev) {
  if (ev.tzid) {
    try {
      return getZonedParts(ev.startMs, ev.tzid);
    } catch { /* fallback local */ }
  }
  const d = new Date(ev.startMs);
  return { y: d.getFullYear(), mo: d.getMonth() + 1, day: d.getDate(), h: d.getHours(), mi: d.getMinutes(), s: d.getSeconds(), dow: d.getDay() };
}

function buildStableRuleId(uid) {
  const clean = String(uid || 'unknown').replace(/[^A-Za-z0-9_.@-]+/g, '_').slice(0, 80);
  return `ics_${clean}`;
}

function buildRoutineRule(ev) {
  const p = eventWallParts(ev);
  const timeOfDay = `${pad2(p.h)}:${pad2(p.mi)}`;
  const durationMs = Math.max(60_000, ev.endMs - ev.startMs);
  const stableId = buildStableRuleId(ev.uid);
  const r = ev.rruleObj || null;
  const byDay = r?.byDay || [];
  const hasOrdinalByDay = Boolean(r?.byDaySpec?.some((s) => s.ordinal !== null && s.ordinal !== undefined));

  const base = {
    name: ev.summary || '未命名日程',
    timeOfDay,
    location: ev.location || '',
    durationMs,
    action: {
      body: (ev.summary || '') + (ev.location ? ' @ ' + ev.location : ''),
      kind: 'course',
    },
    // 稳定 ruleId：RoutineCore.addRoutine 内部按 ruleId UPSERT，重复同步幂等更新而非新增
    ruleId: stableId,
    id: stableId,
    externalId: stableId,
    rrule: ev.rrule || undefined,
    metadata: {
      source: 'ics',
      externalId: stableId,
      uid: ev.uid,
      rrule: ev.rrule || null,
      freq: r?.freq || null,
      interval: r?.interval || 1,
      count: r?.count ?? null,
      until: r?.until ?? null,
      tzid: ev.tzid || null,
    },
  };

  // 无 RRULE 的一次性事件：绝不变成永久 daily 循环
  if (!r || !r.freq) {
    return {
      ...base,
      kind: 'once',
      runAt: new Date(ev.startMs).toISOString(),
      daysOfWeek: undefined,
    };
  }

  if (r.freq === 'DAILY') {
    const daysOfWeek = byDay.length
      ? [...new Set(byDay.map((d) => BYDAY_TO_DOW[d]).filter((n) => Number.isInteger(n)))]
      : undefined;
    return { ...base, kind: 'daily', daysOfWeek };
  }

  if (r.freq === 'WEEKLY') {
    const daysOfWeek = byDay.length
      ? [...new Set(byDay.map((d) => BYDAY_TO_DOW[d]).filter((n) => Number.isInteger(n)))]
      : [p.dow];
    return {
      ...base,
      kind: 'daily', // RoutineCore 以 daily + daysOfWeek 表达按周几提醒
      daysOfWeek,
      interval: r.interval,
      metadata: { ...base.metadata, interval: r.interval, intervalMs: null, note: r.interval > 1 ? `每 ${r.interval} 周（原始 RRULE 已保留）` : undefined },
    };
  }

  if (r.freq === 'MONTHLY' && !hasOrdinalByDay) {
    const days = r.byMonthDay.length ? r.byMonthDay : [p.day];
    if (days.length === 1 && days[0] > 0) {
      return {
        ...base,
        kind: 'cron',
        cronExpr: `${p.mi} ${p.h} ${days[0]} * *`,
        cron: `${p.mi} ${p.h} ${days[0]} * *`,
        metadata: { ...base.metadata, byMonthDay: days },
      };
    }
  }

  if (r.freq === 'YEARLY' && !hasOrdinalByDay && !r.byDay.length) {
    const mo = r.byMonth.length ? r.byMonth[0] : p.mo;
    return {
      ...base,
      kind: 'cron',
      cronExpr: `${p.mi} ${p.h} ${p.day} ${mo} *`,
      cron: `${p.mi} ${p.h} ${p.day} ${mo} *`,
    };
  }

  // 其余复杂重复（如序数 BYDAY 月度规则）：保留 daysOfWeek 锚点与原始 RRULE 供高级调度扩展，避免误写成无约束 daily。
  const daysOfWeek = byDay.length
    ? [...new Set(byDay.map((d) => BYDAY_TO_DOW[d]).filter((n) => Number.isInteger(n)))]
    : [p.dow];
  return {
    ...base,
    kind: 'daily',
    daysOfWeek,
    metadata: { ...base.metadata, approximate: true },
  };
}

export async function run(input = {}, ctx = {}) {
  const cfg = (await ctx.getConfig?.()) || {};
  const routine = ctx.services?.routine;
  if (!routine || typeof routine.addRoutine !== 'function') {
    const err = new Error('Routine 服务未接入（ctx.services.routine.addRoutine 不可用），无法同步日历规则');
    err.code = 'PIG_SERVICE_UNAVAILABLE';
    throw err;
  }

  let text = input.text || input.ics || input.icsText || '';
  let sourceMode = 'local_ics';
  if (!text && (input.url || cfg.defaultFeedUrl)) {
    text = await fetchIcsText(input.url || cfg.defaultFeedUrl, ctx, {
      timeoutMs: Number(input.timeoutMs || 10000),
      allowLoopback: input.allowLoopback === true || cfg.allowLoopback === true,
    });
    sourceMode = 'live_url';
  }
  const vevents = parseVevents(text);
  const ruleIds = [];
  const kinds = [];
  for (const ev of vevents) {
    const rule = buildRoutineRule(ev);
    const returned = await routine.addRoutine(rule);
    ruleIds.push(returned ?? rule.ruleId);
    kinds.push(rule.kind);
  }
  return {
    ok: true,
    sourceMode,
    ruleIds,
    kinds,
    eventCount: vevents.length,
    ruleCount: ruleIds.length,
  };
}
