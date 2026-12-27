import crypto from 'node:crypto';
import { safeFetchText, redactUrl } from './url-safety.mjs';

export function notConfiguredError(message, missing = []) {
  const err = new Error(message);
  err.code = 'PIG_PLUGIN_NOT_CONFIGURED';
  err.details = { configured: false, missing: Array.isArray(missing) ? missing : [missing] };
  return err;
}

export function decodeHtmlEntities(s) {
  return String(s ?? '').replace(/&(#x[0-9a-fA-F]+|#\d+|nbsp|amp|lt|gt|quot|apos|#39);/g, (m, ent) => {
    if (ent.startsWith('#x') || ent.startsWith('#X')) return String.fromCodePoint(parseInt(ent.slice(2), 16));
    if (ent.startsWith('#')) return String.fromCodePoint(parseInt(ent.slice(1), 10));
    const map = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'" };
    return map[ent] ?? m;
  });
}

export function parseAttrs(tagRaw) {
  const attrs = {};
  for (const m of String(tagRaw || '').matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
    attrs[m[1].toLowerCase()] = decodeHtmlEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return attrs;
}

function cleanInlineText(htmlFrag) {
  return decodeHtmlEntities(
    String(htmlFrag || '')
      .replace(/<(br|\/div)\b[^>]*>/gi, ' ')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 正文提取：剔除 script/style/noscript/svg/nav/footer 噪音块，抽 title、meta description 与 p/h1-3/li 段落。
 */
export function extractReadable(htmlInput, url = '') {
  const cleanedHtml = String(htmlInput || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript\s*>/gi, ' ')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg\s*>/gi, ' ')
    .replace(/<nav\b[^>]*>[\s\S]*?<\/nav\s*>/gi, ' ')
    .replace(/<footer\b[^>]*>[\s\S]*?<\/footer\s*>/gi, ' ');

  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(cleanedHtml);
  let title = titleMatch ? cleanInlineText(titleMatch[1]) : '';
  if (!title) {
    const h1Match = /<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/i.exec(cleanedHtml);
    if (h1Match) title = cleanInlineText(h1Match[1]);
  }

  let description = '';
  for (const m of cleanedHtml.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = parseAttrs(m[0]);
    const name = String(attrs.name || attrs.property || '').toLowerCase();
    if (name === 'description' && attrs.content) description = attrs.content.trim();
    if (!description && name === 'og:description' && attrs.content) description = attrs.content;
  }

  const blocks = [];
  const mdBlocks = [];
  const seenAdjacent = new Set();
  const blockRe = /<(p|h1|h2|h3|li)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi;
  let m;
  while ((m = blockRe.exec(cleanedHtml)) !== null) {
    const tag = m[1].toLowerCase();
    const text = cleanInlineText(m[2]);
    const compact = text.replace(/\s+/g, '');
    if (!compact) continue;
    const hanCount = (compact.match(/[\u4e00-\u9fa5]/g) || []).length;
    const isHeading = tag.startsWith('h');
    if (tag === 'p' && compact.length < 8 && hanCount < 4) continue;
    if (tag === 'li' && compact.length < 6 && hanCount < 4) continue;
    if (isHeading && compact.length < 2) continue;
    const key = `${tag}:${text}`;
    if (seenAdjacent.has(key)) continue;
    seenAdjacent.add(key);
    if (seenAdjacent.size > 500) seenAdjacent.clear();
    blocks.push(text);
    const prefix = tag === 'li' ? '- ' : tag === 'h1' ? '## ' : tag === 'h2' ? '### ' : tag === 'h3' ? '#### ' : '';
    mdBlocks.push(prefix + text);
  }

  const text = blocks.join('\n\n');
  const fetchedAt = new Date().toISOString();
  const headerLines = [
    `# ${title || '未命名网页'}`,
    '',
    `> 来源 URL：${url ? redactUrl(url) : '(本地 HTML)'}`,
    `> 抓取时间：${fetchedAt}`,
  ];
  if (description) headerLines.push(`> 摘要描述：${description}`);
  const markdown = headerLines.join('\n') + '\n\n' + mdBlocks.join('\n\n') + '\n';
  return { title, description, text, markdown, fetchedAt };
}

function buildLogicalPath(url, title) {
  let slug = 'page';
  try {
    const u = new URL(url);
    slug = (u.hostname + u.pathname).replace(/[^a-zA-Z0-9\u4e00-\u9fa5]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'page';
  } catch {
    slug = (title || 'clip').replace(/[^a-zA-Z0-9\u4e00-\u9fa5]+/g, '-').slice(0, 40) || 'clip';
  }
  const suffix = crypto.createHash('sha1').update(`${url}|${Date.now()}`).digest('hex').slice(0, 8);
  return `/web-clipper/${slug}-${suffix}.md`;
}

export async function extractWeb(input = {}, ctx = {}, internalOpts = {}) {
  const cfg = (await ctx.getConfig?.()) || {};
  const shouldArchive = internalOpts.archive !== undefined
    ? Boolean(internalOpts.archive)
    : input.archive !== undefined
      ? Boolean(input.archive)
      : true;
  const htmlProvided = typeof input.html === 'string' && input.html.length > 0;
  let html = '';
  let rawUrl = String(input.url || '');
  let url = rawUrl ? redactUrl(rawUrl) : '';
  let sourceMode = 'live_url';
  let isMock = false;

  if (htmlProvided) {
    html = input.html;
    rawUrl = rawUrl || String(input.baseUrl || '');
    url = rawUrl ? redactUrl(rawUrl) : '';
    sourceMode = 'html_fixture';
    isMock = true;
  } else {
    if (!rawUrl) {
      throw notConfiguredError('网页剪藏需要提供目标 URL（input.url）', ['url']);
    }
    const res = await safeFetchText(rawUrl, {
      timeoutMs: Number(input.timeoutMs || 10000),
      maxBytes: Number(input.maxBytes || 5 * 1024 * 1024),
      allowLoopback: input.allowLoopback === true || cfg.allowLoopback === true,
      label: '网页抓取',
      headers: { 'User-Agent': 'PIG-WebClipper/1.0', Accept: 'text/html,application/xhtml+xml,*/*' },
    });
    html = res.text;
    url = res.url || redactUrl(rawUrl);
    sourceMode = 'live_url';
  }

  const parsed = extractReadable(html, url);
  const namespace = input.namespace || cfg.namespace || 'knowledge';
  let objectRef;
  let archiveError;
  const dc = ctx.services?.dataCore;

  const baseOut = {
    sourceMode,
    url,
    namespace,
    title: parsed.title,
    description: parsed.description,
    text: parsed.text,
    markdown: parsed.markdown,
    charCount: parsed.text.length,
    archived: false,
  };
  if (isMock) baseOut.mock = true;

  if (!shouldArchive) {
    return { ok: true, ...baseOut };
  }

  if (!dc || typeof dc.createObject !== 'function') {
    archiveError = 'DataCore 服务不可用（ctx.services.dataCore.createObject 未接入），剪藏未入库';
  } else {
    try {
      const meta = await dc.createObject({
        namespace,
        logicalPath: buildLogicalPath(url, parsed.title),
        kind: 'document',
        title: parsed.title || '未命名网页剪藏',
        data: Buffer.from(parsed.markdown, 'utf8'),
        mimeType: 'text/markdown',
      });
      if (typeof meta === 'string' && meta) objectRef = meta;
      else if (typeof meta?.ref === 'string' && meta.ref) objectRef = meta.ref;
      else if (typeof meta?.objectRef === 'string' && meta.objectRef) objectRef = meta.objectRef;
      else if (meta?.objectId) objectRef = `pig://${meta?.namespace || namespace}/${meta.objectId}`;
      if (!objectRef) archiveError = 'DataCore 归档返回缺少 objectId/ref，未获得有效对象引用';
    } catch (err) {
      archiveError = String(err?.message || err);
    }
  }

  if (archiveError || !objectRef) {
    return {
      ok: false,
      ...baseOut,
      archived: false,
      error: archiveError || '归档失败',
      archiveError: archiveError || '归档失败',
      extracted: {
        title: parsed.title,
        text: parsed.text,
        markdown: parsed.markdown,
        charCount: parsed.text.length,
        url,
      },
    };
  }

  return { ok: true, ...baseOut, archived: true, objectRef };
}
