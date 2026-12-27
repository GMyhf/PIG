import { parseFeed, fetchXmlText } from '../lib/rss.mjs';
import { redactUrl } from '../lib/url-safety.mjs';
import { notConfiguredError } from './fetch-feed.mjs';

function normalizeTerms(v) {
  if (Array.isArray(v)) return v.map((s) => String(s || '').trim()).filter(Boolean);
  if (typeof v === 'string') return v.split(/[,，;；\s]+/).map((s) => s.trim()).filter(Boolean);
  return [];
}

async function inferInterestsFromMemory(ctx) {
  const mem = ctx.services?.memory;
  if (!mem || typeof mem.query !== 'function') return [];
  try {
    const res = await mem.query({ text: '兴趣 关注 研究方向 主题', limit: 5 });
    const arr = Array.isArray(res) ? res : Array.isArray(res?.items) ? res.items : [];
    const terms = [];
    for (const it of arr) {
      const raw = typeof it === 'string' ? it : it?.title || it?.text || it?.content || it?.summary || '';
      const clean = String(raw).replace(/\s+/g, ' ').trim();
      if (clean) terms.push(clean.slice(0, 16));
    }
    return terms.slice(0, 6);
  } catch {
    return [];
  }
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    count += 1;
    idx = haystack.indexOf(needle, idx + needle.length);
  }
  return count;
}

export async function run(input = {}, ctx = {}) {
  const cfg = (await ctx.getConfig?.()) || {};
  const limit = Number.isFinite(Number(input.limit)) && Number(input.limit) > 0 ? Number(input.limit) : 10;

  let allItems = [];
  let sourceMode = 'live_rss';
  let feedTitles = [];
  let feedErrors = [];

  if (typeof input.feedText === 'string' && input.feedText.trim()) {
    const parsed = parseFeed(input.feedText, Number(input.maxPerFeed || 100));
    allItems = parsed.items.map((it) => ({ ...it, feedTitle: parsed.title }));
    feedTitles = parsed.title ? [parsed.title] : [];
    sourceMode = 'xml_fixture';
  } else {
    const urls = input.urls
      ? (Array.isArray(input.urls) ? input.urls : String(input.urls).split(',')).map((s) => String(s).trim()).filter(Boolean)
      : input.url
        ? [String(input.url).trim()]
        : (Array.isArray(cfg.feeds) ? cfg.feeds : String(cfg.feeds || '').split(',')).map((s) => String(s).trim()).filter(Boolean);
    if (!urls.length) {
      throw notConfiguredError(
        'RSS 主题摘要需要至少一个订阅 URL：请传入 input.urls / input.url，或提供离线演示用的 input.feedText',
        ['urls'],
      );
    }
    const maxPerFeed = Number(input.maxPerFeed || 30);
    const allowLoopback = input.allowLoopback === true || cfg.allowLoopback === true;
    for (const u of urls) {
      try {
        const xml = await fetchXmlText(u, ctx, {
          timeoutMs: Number(input.timeoutMs || cfg.timeoutMs || 10000),
          maxBytes: 2 * 1024 * 1024,
          allowLoopback,
        });
        const parsed = parseFeed(xml, maxPerFeed);
        if (parsed.title) feedTitles.push(parsed.title);
        allItems.push(...parsed.items.map((it) => ({ ...it, feedTitle: parsed.title, feedUrl: redactUrl(u) })));
      } catch (err) {
        feedErrors.push({ url: redactUrl(u), error: String(err?.message || err) });
      }
    }
    if (!allItems.length && feedErrors.length && feedErrors.length === urls.length) {
      const err = new Error(`全部 RSS 源拉取失败：${feedErrors.map((e) => e.error).join('；')}`);
      err.code = 'PIG_RSS_FETCH_FAILED';
      throw err;
    }
  }

  let interests = normalizeTerms(input.interests);
  if (!interests.length && !input.query) {
    interests = await inferInterestsFromMemory(ctx);
  }
  const queryTerms = input.query ? normalizeTerms(input.query).concat(String(input.query).trim()) : [];
  const now = Date.now();

  const scored = allItems.map((it) => {
    const titleL = String(it.title || '').toLowerCase();
    const bodyL = `${it.title || ''}\n${it.summary || ''}`.toLowerCase();
    let score = 0;
    const matchedInterests = [];
    for (const term of interests) {
      const t = term.toLowerCase();
      const titleHits = countOccurrences(titleL, t);
      const bodyHits = countOccurrences(bodyL, t);
      if (titleHits || bodyHits) matchedInterests.push(term);
      score += Math.min(titleHits, 3) * 10 + Math.min(bodyHits, 5) * 3;
    }
    for (const qt of queryTerms) {
      const q = qt.toLowerCase();
      if (!q) continue;
      score += Math.min(countOccurrences(titleL, q), 3) * 6 + Math.min(countOccurrences(bodyL, q), 5) * 2;
    }
    if (it.publishedAt) {
      const ageDays = (now - it.publishedAt) / 86_400_000;
      if (ageDays >= -1 && ageDays <= 3) score += 2;
      else if (ageDays > 3 && ageDays <= 14) score += 1;
    }
    return {
      title: it.title,
      link: it.link,
      summary: it.summary,
      publishedAt: it.publishedAt,
      guid: it.guid,
      feedTitle: it.feedTitle,
      score,
      matchedInterests,
    };
  });

  scored.sort((a, b) => (b.score - a.score) || ((b.publishedAt || 0) - (a.publishedAt || 0)));
  const result = {
    ok: true,
    sourceMode,
    title: feedTitles.join(' / '),
    topItems: scored.slice(0, limit),
    totalScanned: allItems.length,
    interests,
  };
  if (sourceMode === 'xml_fixture') result.mock = true;
  if (feedErrors.length) result.feedErrors = feedErrors;
  return result;
}
