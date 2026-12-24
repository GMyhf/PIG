import { parseVevents, BYDAY_TO_DOW } from '../lib/ics.mjs';
import { fetchIcsText } from './import-url.mjs';

function pad2(n) {
  return String(n).padStart(2, '0');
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
    text = await fetchIcsText(input.url || cfg.defaultFeedUrl, ctx, Number(input.timeoutMs || 10000));
    sourceMode = 'live_url';
  }
  const vevents = parseVevents(text);
  const ruleIds = [];
  for (const ev of vevents) {
    const startDate = new Date(ev.startMs);
    const timeOfDay = `${pad2(startDate.getHours())}:${pad2(startDate.getMinutes())}`;
    const byDay = ev.rruleObj?.byDay || [];
    const daysOfWeek = byDay.length
      ? [...new Set(byDay.map((d) => BYDAY_TO_DOW[d]).filter((n) => Number.isInteger(n)))]
      : [startDate.getDay()];
    const durationMs = Math.max(60_000, ev.endMs - ev.startMs);
    const rule = {
      name: ev.summary || '未命名日程',
      kind: 'daily',
      timeOfDay,
      location: ev.location || '',
      daysOfWeek,
      durationMs,
      action: {
        body: (ev.summary || '') + (ev.location ? ' @ ' + ev.location : ''),
        kind: 'course',
      },
    };
    const ruleId = await routine.addRoutine(rule);
    ruleIds.push(ruleId);
  }
  return {
    ok: true,
    sourceMode,
    ruleIds,
    eventCount: vevents.length,
    ruleCount: ruleIds.length,
  };
}
