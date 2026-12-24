import { parseIcsToEventList, notConfiguredError } from '../lib/ics.mjs';

export async function fetchIcsText(url, ctx, timeoutMs = 10000) {
  const f = ctx?.services?.fetch ? (u, init) => ctx.services.fetch(u, init) : (u, init) => globalThis.fetch(u, init);
  const res = await f(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) {
    throw new Error(`拉取 ICS URL 失败（HTTP ${res.status}）：${url}`);
  }
  return res.text();
}

export async function run(input = {}, ctx = {}) {
  const cfg = (await ctx.getConfig?.()) || {};
  const url = input.url || cfg.defaultFeedUrl || cfg.url || '';
  if (!url) {
    throw notConfiguredError('请提供日历订阅 URL（input.url）或在插件市场配置 defaultFeedUrl', ['defaultFeedUrl']);
  }
  const text = await fetchIcsText(url, ctx, Number(input.timeoutMs || 10000));
  const { events, sourceEvents } = parseIcsToEventList(text, {
    nowMs: Number(input.nowMs) || Date.now(),
    daysAhead: Number(input.daysAhead || 90),
    maxInstances: Math.min(100, Number(input.maxInstances || 100)),
  });
  return {
    ok: true,
    sourceMode: 'live_url',
    url,
    events,
    count: events.length,
    sourceEventCount: sourceEvents.length,
  };
}
