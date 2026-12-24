export function encodeHeaderUtf8(input) {
  const s = String(input ?? '');
  if (/^[\x20-\x7e]*$/.test(s) && s.length <= 76) return s;
  if (/^[\x20-\x7e]*$/.test(s)) {
    const words = s.split(' ');
    const lines = [];
    let cur = '';
    for (const w of words) {
      if (!cur) cur = w;
      else if (cur.length + 1 + w.length <= 72) cur += ' ' + w;
      else {
        lines.push(cur);
        cur = w;
      }
    }
    if (cur) lines.push(cur);
    return lines.join('\r\n ');
  }
  const chunks = [];
  let cur = '';
  let curBytes = 0;
  for (const ch of s) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (cur && curBytes + b > 42) {
      chunks.push(cur);
      cur = ch;
      curBytes = b;
    } else {
      cur += ch;
      curBytes += b;
    }
  }
  if (cur) chunks.push(cur);
  return chunks
    .map((c) => `=?UTF-8?B?${Buffer.from(c, 'utf8').toString('base64')}?=`)
    .join('\r\n ');
}

function decodeBytesWithCharset(buf, charsetRaw) {
  const cs = String(charsetRaw || 'utf-8').toLowerCase().replace(/['"]/g, '').trim();
  try {
    return new TextDecoder(cs === 'utf8' ? 'utf-8' : cs).decode(buf);
  } catch {
    return buf.toString('utf8');
  }
}

export function decodeQuotedPrintableBytes(str) {
  const clean = String(str ?? '').replace(/=\r\n/g, '').replace(/=\n/g, '');
  const bytes = [];
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === '=' && /^[0-9A-Fa-f]{2}$/.test(clean.slice(i + 1, i + 3))) {
      bytes.push(parseInt(clean.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(clean.charCodeAt(i) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

export function decodeMimeHeader(raw) {
  const unfolded = String(raw ?? '').replace(/\r?\n[ \t]+/g, ' ').trim();
  const joined = unfolded.replace(/(\?=)\s+(?==\?)/g, '$1');
  return joined.replace(/=\?([^?\s]+)\?([bBqQ])\?([^?]*)\?=/g, (_m, charset, enc, payload) => {
    try {
      if (enc.toUpperCase() === 'B') {
        return decodeBytesWithCharset(Buffer.from(payload.replace(/\s+/g, ''), 'base64'), charset);
      }
      const qp = payload.replace(/_/g, ' ');
      return decodeBytesWithCharset(decodeQuotedPrintableBytes(qp), charset);
    } catch {
      return _m;
    }
  });
}

export function encodeQuotedPrintable(buf) {
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8');
  let out = '';
  let lineLen = 0;
  const pushToken = (tok) => {
    if (lineLen + tok.length > 75) {
      out += '=\r\n';
      lineLen = 0;
    }
    out += tok;
    lineLen += tok.length;
  };
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 13 && bytes[i + 1] === 10) {
      out += '\r\n';
      lineLen = 0;
      i++;
      continue;
    }
    if (b === 10) {
      out += '\r\n';
      lineLen = 0;
      continue;
    }
    if (b === 32 || b === 9) {
      const next = bytes[i + 1];
      if (next === 13 || next === 10 || next === undefined) pushToken(b === 32 ? '=20' : '=09');
      else pushToken(String.fromCharCode(b));
      continue;
    }
    if (b >= 33 && b <= 126 && b !== 61) pushToken(String.fromCharCode(b));
    else pushToken('=' + b.toString(16).toUpperCase().padStart(2, '0'));
  }
  return out;
}

export function decodeEntities(s) {
  return String(s ?? '').replace(/&(#x[0-9a-fA-F]+|#\d+|nbsp|amp|lt|gt|quot|apos|#39);/g, (m, ent) => {
    if (ent.startsWith('#x') || ent.startsWith('#X')) return String.fromCodePoint(parseInt(ent.slice(2), 16));
    if (ent.startsWith('#')) return String.fromCodePoint(parseInt(ent.slice(1), 10));
    const map = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'" };
    return map[ent] ?? m;
  });
}

export function stripHtml(html) {
  return decodeEntities(
    String(html ?? '')
      .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, ' ')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, ' ')
      .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)\b[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
