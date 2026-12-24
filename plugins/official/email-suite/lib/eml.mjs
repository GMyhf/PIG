import { decodeMimeHeader, decodeQuotedPrintableBytes, stripHtml } from './mime.mjs';

export { decodeMimeHeader } from './mime.mjs';

function findHeaderBodySplit(latin) {
  const candidates = [
    { sep: '\r\n\r\n', idx: latin.indexOf('\r\n\r\n') },
    { sep: '\n\n', idx: latin.indexOf('\n\n') },
    { sep: '\r\r', idx: latin.indexOf('\r\r') },
  ].filter((c) => c.idx >= 0).sort((a, b) => a.idx - b.idx);
  if (!candidates.length) return { head: latin, body: '' };
  const best = candidates[0];
  return { head: latin.slice(0, best.idx), body: latin.slice(best.idx + best.sep.length) };
}

export function parseHeaderBlock(latinHead) {
  const unfolded = String(latinHead || '').replace(/\r?\n[ \t]+/g, ' ');
  const lines = unfolded.split(/\r\n|\n|\r/);
  const headers = {};
  for (const line of lines) {
    const m = /^([^:\s][^:]*)\s*:\s*([\s\S]*)$/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    if (headers[key] === undefined) headers[key] = m[2].trim();
  }
  return headers;
}

export function parseContentType(value) {
  const raw = String(value || 'text/plain');
  const parts = raw.split(';');
  const type = (parts.shift() || 'text/plain').trim().toLowerCase();
  const params = {};
  for (const p of parts) {
    const eq = p.indexOf('=');
    if (eq < 0) continue;
    const k = p.slice(0, eq).trim().toLowerCase();
    let v = p.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    params[k] = v;
  }
  return { type, params };
}

function extractFilename(cdRaw, ctParams) {
  let filename = '';
  for (const part of String(cdRaw || '').split(';').slice(1)) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim().toLowerCase();
    let v = part.slice(eq + 1).trim();
    if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
    if (k === 'filename' || k === 'filename*') filename = v.replace(/^utf-8''/i, '');
  }
  if (!filename && ctParams.name) filename = ctParams.name;
  try {
    return decodeURIComponent(filename);
  } catch {
    return decodeMimeHeader(filename);
  }
}

function decodeBytes(latinBody, encoding) {
  const enc = String(encoding || '').toLowerCase().trim();
  if (enc.includes('base64')) {
    return Buffer.from(latinBody.replace(/\s+/g, ''), 'base64');
  }
  if (enc.includes('quoted-printable')) {
    return decodeQuotedPrintableBytes(latinBody);
  }
  return Buffer.from(latinBody, 'latin1');
}

function decodeCharset(buf, charset) {
  const cs = String(charset || 'utf-8').toLowerCase().trim();
  try {
    return new TextDecoder(cs === 'utf8' ? 'utf-8' : cs).decode(buf);
  } catch {
    return buf.toString('utf8');
  }
}

function splitMultipartBody(latinBody, boundary) {
  const marker = '--' + boundary;
  const rawParts = latinBody.split(marker).slice(1);
  const out = [];
  for (const seg0 of rawParts) {
    if (seg0.startsWith('--')) break; // 结束分隔符 --boundary--
    let seg = seg0.replace(/^\r\n/, '').replace(/^\n/, '');
    seg = seg.replace(/\r\n$/, '').replace(/\n$/, '');
    if (seg.trim()) out.push(seg);
  }
  return out;
}

function parseEntity(latinRaw, out) {
  const { head, body } = findHeaderBodySplit(latinRaw);
  const headers = parseHeaderBlock(head);
  const ct = parseContentType(headers['content-type']);
  const cd = String(headers['content-disposition'] || '').toLowerCase();
  const filename = extractFilename(headers['content-disposition'], ct.params);

  if (ct.type.startsWith('multipart/') && ct.params.boundary) {
    for (const seg of splitMultipartBody(body, ct.params.boundary)) {
      parseEntity(seg, out);
    }
    return;
  }

  if (cd.startsWith('attachment') || (filename && !ct.type.startsWith('text/'))) {
    out.attachments.push(filename || 'attachment');
    return;
  }

  const bytes = decodeBytes(body, headers['content-transfer-encoding']);
  const decoded = decodeCharset(bytes, ct.params.charset || 'utf-8');
  if (ct.type === 'text/html') {
    out.htmlParts.push(decoded);
    if (filename) out.attachments.push(filename);
  } else if (ct.type.startsWith('text/') || !ct.type) {
    out.textParts.push(decoded);
    if (filename) out.attachments.push(filename);
  } else if (filename) {
    out.attachments.push(filename);
  }
}

/**
 * 解析 RFC 5322 / MIME .eml 邮件（Buffer 或字符串）。
 * 内部按 latin1 保持字节偏移不变，确保多字节正文与 multipart 边界切分精确。
 */
export function parseEml(textOrBuffer) {
  const buf = Buffer.isBuffer(textOrBuffer)
    ? textOrBuffer
    : textOrBuffer instanceof Uint8Array
      ? Buffer.from(textOrBuffer)
      : Buffer.from(String(textOrBuffer ?? ''), 'utf8');
  const latin = buf.toString('latin1');
  const { head, body } = findHeaderBodySplit(latin);
  const headers = parseHeaderBlock(head);
  const out = { textParts: [], htmlParts: [], attachments: [] };
  parseEntity(`${head}\r\n\r\n${body}`, out);
  let text = out.textParts.join('\n\n').trim();
  if (!text && out.htmlParts.length) text = stripHtml(out.htmlParts.join('\n\n'));
  return {
    subject: decodeMimeHeader(headers.subject || ''),
    from: decodeMimeHeader(headers.from || ''),
    to: decodeMimeHeader(headers.to || ''),
    date: headers.date || '',
    messageId: headers['message-id'] || '',
    text,
    attachments: out.attachments,
  };
}
