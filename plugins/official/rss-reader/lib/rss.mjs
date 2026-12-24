export function decodeXmlEntities(s) {
  return String(s ?? '').replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos|nbsp|#39);/g, (m, ent) => {
    if (ent.startsWith('#x') || ent.startsWith('#X')) {
      const cp = parseInt(ent.slice(2), 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : m;
    }
    if (ent.startsWith('#')) {
      const cp = parseInt(ent.slice(1), 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : m;
    }
    const map = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
    return map[ent] ?? m;
  });
}

/** 提取 XML 内部文本：CDATA 原样保留（不二次解码实体），普通文本做实体解码 */
export function extractXmlText(innerXml) {
  const cdata = [];
  let s = String(innerXml ?? '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_m, body) => {
    cdata.push(body);
    return `\u0000CD${cdata.length - 1}\u0000`;
  });
  s = decodeXmlEntities(s).replace(/\u0000CD(\d+)\u0000/g, (_m, i) => cdata[Number(i)] ?? '');
  return s.trim();
}

function stripTagMarkupOnly(html) {
  return String(html || '')
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6])\b[^>]*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');
}

export function stripHtmlLite(s) {
  // 先对原始文本（非 CDATA 段）去真实 HTML 标签再解码实体；CDATA 段去标签但不二次实体解码。
  // 这样 `&lt;快讯&gt;` 解码后的字面 `<快讯>` 不会被误当作 HTML 标签删掉。
  const raw = String(s ?? '');
  let out = '';
  let last = 0;
  const re = /<!\[CDATA\[([\s\S]*?)\]\]>/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    out += decodeXmlEntities(stripTagMarkupOnly(raw.slice(last, m.index))) + ' ';
    out += stripTagMarkupOnly(m[1]) + ' ';
    last = m.index + m[0].length;
  }
  out += decodeXmlEntities(stripTagMarkupOnly(raw.slice(last)));
  return out.replace(/\s+/g, ' ').trim();
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function findTagInner(xml, tagNames) {
  const names = Array.isArray(tagNames) ? tagNames : [tagNames];
  for (const name of names) {
    const re = new RegExp(`<${escapeRegExp(name)}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escapeRegExp(name)}\\s*>`, 'i');
    const m = re.exec(xml);
    if (m) return m[1];
  }
  return '';
}

export function findAtomOrRssLink(xml) {
  // 同时匹配 <link href="..."/> 与 <link>...</link>
  const re = /<link\b([^>]*?)(?:\/>|>([\s\S]*?)<\/link\s*>)/gi;
  const candidates = [];
  let m;
  while ((m = re.exec(xml)) !== null) {
    const attrsRaw = m[1] || '';
    const inner = m[2] || '';
    const attrs = {};
    for (const am of attrsRaw.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
      attrs[am[1].toLowerCase()] = decodeXmlEntities(am[2] ?? am[3] ?? am[4] ?? '');
    }
    const textHref = stripHtmlLite(inner);
    const href = attrs.href || textHref || '';
    if (href) candidates.push({ href, rel: (attrs.rel || '').toLowerCase(), type: attrs.type || '' });
  }
  if (!candidates.length) return '';
  const preferred = candidates.find((c) => c.rel === 'alternate') || candidates.find((c) => !c.rel) || candidates[0];
  return preferred.href.trim();
}

export function parseFeed(xmlInput, maxItems = 50) {
  const xml = String(xmlInput ?? '').replace(/^\uFEFF/, '');
  const isAtom = /<feed\b/i.test(xml) && !/<rss\b/i.test(xml);
  const firstEntryIdx = xml.search(/<(item|entry)\b/i);
  const headerPart = firstEntryIdx >= 0 ? xml.slice(0, firstEntryIdx) : xml;
  const channelMatch = /<channel\b[^>]*>([\s\S]*?)<\/channel>/i.exec(headerPart);
  const titleScope = channelMatch ? channelMatch[1] : headerPart;
  const feedTitle = stripHtmlLite(findTagInner(titleScope, ['title'])) || '';

  const itemTag = isAtom ? 'entry' : 'item';
  const blockRe = new RegExp(`<${itemTag}\\b[^>]*>([\\s\\S]*?)<\\/${itemTag}\\s*>`, 'gi');
  const rawBlocks = [];
  let m;
  while ((m = blockRe.exec(xml)) !== null) rawBlocks.push(m[1]);

  const limit = Number.isFinite(Number(maxItems)) && Number(maxItems) > 0 ? Number(maxItems) : 50;
  const items = rawBlocks.slice(0, limit).map((b, idx) => {
    const title = stripHtmlLite(findTagInner(b, ['title']));
    const link = isAtom
      ? (findAtomOrRssLink(b) || stripHtmlLite(findTagInner(b, ['guid', 'id'])))
      : (stripHtmlLite(findTagInner(b, ['link'])) || findAtomOrRssLink(b));
    const summaryRaw = findTagInner(b, isAtom
      ? ['summary', 'content', 'content:encoded', 'description']
      : ['description', 'summary', 'content:encoded', 'content']);
    const summary = stripHtmlLite(summaryRaw);
    const dateRaw = stripHtmlLite(findTagInner(b, isAtom
      ? ['published', 'updated', 'dc:date', 'pubDate', 'date']
      : ['pubDate', 'published', 'dc:date', 'updated', 'date']));
    const ts = dateRaw ? Date.parse(dateRaw) : NaN;
    const publishedAt = Number.isFinite(ts) ? ts : null;
    const guid = stripHtmlLite(findTagInner(b, isAtom ? ['id', 'guid'] : ['guid', 'id'])) || link || `${title}-${idx}`;
    return { title, link, summary, publishedAt, guid };
  });

  return { title: feedTitle, format: isAtom ? 'atom' : 'rss2', items, rawItemCount: rawBlocks.length };
}

export async function fetchXmlText(url, ctx, { timeoutMs = 10000, maxBytes = 2 * 1024 * 1024, label = 'RSS' } = {}) {
  const f = ctx?.services?.fetch ? (u, init) => ctx.services.fetch(u, init) : (u, init) => globalThis.fetch(u, init);
  const res = await f(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'User-Agent': 'PIG-RSS-Reader/1.0', Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*' },
  });
  if (!res.ok) {
    throw new Error(`${label} 拉取失败（HTTP ${res.status}）：${url}`);
  }
  const lenHeader = Number(res.headers?.get?.('content-length') || 0);
  if (lenHeader && lenHeader > maxBytes) {
    throw new Error(`${label} 响应超过大小上限（${maxBytes} 字节）：${url}`);
  }
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* noop */ }
        throw new Error(`${label} 响应超过大小上限（${maxBytes} 字节）：${url}`);
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new Error(`${label} 响应超过大小上限（${maxBytes} 字节）：${url}`);
  }
  return text;
}
