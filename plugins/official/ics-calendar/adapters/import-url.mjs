import { parseIcsToEventList, notConfiguredError } from '../lib/ics.mjs';
import { safeFetchText, redactUrl } from '../lib/url-safety.mjs';

export async function fetchIcsText(url, ctx, timeoutOrOpts = 10000) {
  const opts = typeof timeoutOrOpts === 'number' ? { timeoutMs: timeoutOrOpts } : (timeoutOrOpts || {});
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 10000;
  const allowLoopback = opts.allowLoopback === true;
  const res = await safeFetchText(url, {
    timeoutMs,
    allowLoopback,
    maxBytes: Number(opts.maxBytes || 4 * 1024 * 1024),
    label: '拉取 ICS URL',
    headers: { 'User-Agent': 'PIG-ICS-Calendar/1.0', Accept: 'text/calendar,text/plain,*/*' },
  });
  return res.text;
}

export async function run(input = {}, ctx = {}) {
  const cfg = (await ctx.getConfig?.()) || {};
  const url = input.url || cfg.defaultFeedUrl || cfg.url || '';
  if (!url) {
    throw notConfiguredError('请提供日历订阅 URL（input.url）或在插件市场配置 defaultFeedUrl', ['defaultFeedUrl']);
  }
  const text = await fetchIcsText(url, ctx, {
    timeoutMs: Number(input.timeoutMs || 10000),
    allowLoopback: input.allowLoopback === true || cfg.allowLoopback === true,
  });
  const { events, sourceEvents } = parseIcsToEventList(text, {
    nowMs: Number(input.nowMs) || Date.now(),
    daysAhead: Number(input.daysAhead || 90),
    maxInstances: Math.min(100, Number(input.maxInstances || 100)),
  });
  return {
    ok: true,
    sourceMode: 'live_url',
    url: redactUrl(url),
    events,
    count: events.length,
    sourceEventCount: sourceEvents.length,
  };
}
