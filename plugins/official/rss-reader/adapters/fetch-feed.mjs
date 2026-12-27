import { parseFeed, fetchXmlText } from '../lib/rss.mjs';

export function notConfiguredError(message, missing = []) {
  const err = new Error(message);
  err.code = 'PIG_PLUGIN_NOT_CONFIGURED';
  err.details = { configured: false, missing: Array.isArray(missing) ? missing : [missing] };
  return err;
}

export async function run(input = {}, ctx = {}) {
  const cfg = (await ctx.getConfig?.()) || {};
  const defaultFeeds = Array.isArray(cfg.feeds)
    ? cfg.feeds
    : String(cfg.feeds || '').split(',').map((s) => s.trim()).filter(Boolean);
  const url = String(input.url || defaultFeeds[0] || '').trim();
  if (!url) {
    throw notConfiguredError('RSS 订阅地址未配置：请传入 input.url 或在插件市场配置 feeds 默认订阅源', ['feeds']);
  }
  const maxItems = Number(input.maxItems || 50);
  const xml = await fetchXmlText(url, ctx, {
    timeoutMs: Number(input.timeoutMs || cfg.timeoutMs || 10000),
    maxBytes: 2 * 1024 * 1024,
    allowLoopback: input.allowLoopback === true || cfg.allowLoopback === true,
  });
  const parsed = parseFeed(xml, maxItems);
  return {
    ok: true,
    sourceMode: 'live_rss',
    title: parsed.title,
    format: parsed.format,
    items: parsed.items,
  };
}
