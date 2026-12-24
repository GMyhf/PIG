import { parseIcsToEventList } from '../lib/ics.mjs';

export async function run(input = {}, ctx = {}) {
  const cfg = (await ctx.getConfig?.()) || {};
  const text = input.text || input.ics || input.icsText || input.content || cfg.defaultIcsText || '';
  const { events, sourceEvents } = parseIcsToEventList(text, {
    nowMs: Number(input.nowMs) || Date.now(),
    daysAhead: Number(input.daysAhead || 90),
    maxInstances: Math.min(100, Number(input.maxInstances || 100)),
  });
  return {
    ok: true,
    sourceMode: 'local_ics',
    events,
    count: events.length,
    sourceEventCount: sourceEvents.length,
  };
}
