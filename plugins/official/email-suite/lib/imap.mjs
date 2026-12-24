import net from 'node:net';
import tls from 'node:tls';
import { parseEml } from './eml.mjs';
import { decodeMimeHeader } from './mime.mjs';

export { decodeMimeHeader } from './mime.mjs';

/**
 * 计算一段 IMAP 字节流中“下一个完整顶层响应”的字节长度。
 * 按行扫描，若某行以 {n} 结尾（IMAP literal 前缀），必须精确跳过随后的 n 个字节再继续找行尾，
 * 因此 literal 内部出现 \r\n 或伪造的 "* 99 EXISTS" 也不会被错误切分。数据不完整返回 0。
 */
export function nextImapResponseLength(buf) {
  let pos = 0;
  for (;;) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl < 0) return 0;
    let end = nl;
    if (end > pos && buf[end - 1] === 0x0d) end -= 1;
    const lineStr = buf.subarray(pos, end).toString('latin1');
    const m = /\{(\d+)\}$/.exec(lineStr);
    if (m) {
      const nextPos = nl + 1 + Number(m[1]);
      if (buf.length < nextPos) return 0;
      pos = nextPos;
      continue;
    }
    return nl + 1;
  }
}

/** 把单个完整顶层响应 Buffer 解析成结构（literal 字节精确切出并单独保留，同时提供内联文本 text） */
export function decodeImapResponse(respBuf) {
  let pos = 0;
  const parts = [];
  const literals = [];
  while (pos < respBuf.length) {
    const nl = respBuf.indexOf(0x0a, pos);
    if (nl < 0) {
      parts.push(respBuf.subarray(pos).toString('utf8'));
      break;
    }
    const lineEnd = nl + 1;
    let end = nl;
    if (end > pos && respBuf[end - 1] === 0x0d) end -= 1;
    const lineStr = respBuf.subarray(pos, end).toString('latin1');
    const m = /\{(\d+)\}$/.exec(lineStr);
    if (m) {
      const litStart = lineEnd;
      const litEnd = Math.min(respBuf.length, litStart + Number(m[1]));
      parts.push(respBuf.subarray(pos, lineEnd).toString('utf8'));
      const litBuf = respBuf.subarray(litStart, litEnd);
      literals.push(litBuf);
      parts.push(litBuf.toString('utf8'));
      pos = litStart + Number(m[1]);
    } else {
      parts.push(respBuf.subarray(pos, lineEnd).toString('utf8'));
      pos = lineEnd;
    }
  }
  const text = parts.join('');
  const firstNl = text.indexOf('\n');
  const line = (firstNl >= 0 ? text.slice(0, firstNl) : text).replace(/\r$/, '');
  const tag = line.startsWith('*') ? '*' : line.startsWith('+') ? '+' : line.split(/\s+/)[0] || '';
  return { tag, line, text, literals, raw: respBuf.toString('utf8') };
}

/**
 * 纯函数：解析一段包含多条 IMAP 响应的 Buffer，返回解析后的响应数组（按字节精确切分 literal）。
 */
export function parseImapResponses(input) {
  const buf = Buffer.isBuffer(input)
    ? input
    : input instanceof Uint8Array
      ? Buffer.from(input)
      : Buffer.from(String(input ?? ''), 'utf8');
  const out = [];
  let offset = 0;
  while (offset < buf.length) {
    const len = nextImapResponseLength(buf.subarray(offset));
    if (!len) break;
    out.push(decodeImapResponse(buf.subarray(offset, offset + len)));
    offset += len;
  }
  return out;
}

export function escapeImapQuoted(value) {
  return `"${String(value ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function formatImapDate(input) {
  if (/^\d{1,2}-[A-Za-z]{3}-\d{4}$/.test(String(input || ''))) return String(input);
  const d = input ? new Date(input) : new Date();
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${String(d.getUTCDate()).padStart(2, '0')}-${months[d.getUTCMonth()]}-${d.getUTCFullYear()}`;
}

class ImapSession {
  constructor(socket, timeoutMs, secrets = []) {
    this.socket = socket;
    this.timeoutMs = timeoutMs;
    this.secrets = secrets;
    this.buf = Buffer.alloc(0);
    this.responses = [];
    this.waiters = new Set();
    this.error = null;
    this.onData = (chunk) => {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      this.buf = this.buf.length ? Buffer.concat([this.buf, b]) : b;
      for (;;) {
        const len = nextImapResponseLength(this.buf);
        if (!len) break;
        const resp = decodeImapResponse(this.buf.subarray(0, len));
        this.buf = this.buf.subarray(len);
        this.responses.push(resp);
      }
      this.notify();
    };
    this.onError = (err) => this.fail(err);
    this.onClose = () => this.fail(new Error('IMAP 连接已关闭'));
    socket.on('data', this.onData);
    socket.on('error', this.onError);
    socket.on('close', this.onClose);
  }

  notify() {
    for (const w of this.waiters) {
      if (w.check()) {
        this.waiters.delete(w);
        clearTimeout(w.timer);
        w.resolve();
      }
    }
  }

  fail(err) {
    if (this.error) return;
    this.error = err;
    for (const w of this.waiters) {
      this.waiters.delete(w);
      clearTimeout(w.timer);
      w.reject(err);
    }
  }

  waitFor(checkFn) {
    if (this.error) return Promise.reject(this.error);
    if (checkFn()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const w = {
        check: checkFn,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiters.delete(w);
          reject(new Error(`IMAP 响应超时（${this.timeoutMs}ms）`));
        }, this.timeoutMs),
      };
      this.waiters.add(w);
      if (checkFn()) {
        this.waiters.delete(w);
        clearTimeout(w.timer);
        resolve();
      }
    });
  }

  sanitize(text) {
    let out = String(text ?? '');
    for (const s of this.secrets) {
      if (s && String(s).length >= 1) out = out.split(String(s)).join('***');
    }
    return out;
  }

  async runCommand(tag, label, cmdText) {
    if (this.error) throw this.error;
    this.socket.write(`${tag} ${cmdText}\r\n`, 'utf8');
    const baseIdx = this.consumedIndex || 0;
    await this.waitFor(() => this.responses.slice(baseIdx).some((r) => r.tag.toLowerCase() === tag.toLowerCase()));
    const slice = this.responses.slice(baseIdx);
    const tagIdx = slice.findIndex((r) => r.tag.toLowerCase() === tag.toLowerCase());
    const used = slice.slice(0, tagIdx + 1);
    this.consumedIndex = baseIdx + used.length;
    const tagged = used[used.length - 1];
    const statusMatch = new RegExp(`^${tag}\\s+(OK|NO|BAD)\\b`, 'i').exec(tagged.line);
    const status = statusMatch ? statusMatch[1].toUpperCase() : 'NO';
    if (status !== 'OK') {
      const err = new Error(`IMAP ${label} 失败：${this.sanitize(tagged.line)}`);
      err.code = 'PIG_IMAP_COMMAND_ERROR';
      err.imapStatus = status;
      throw err;
    }
    return { tagged, untagged: used.filter((r) => r.tag === '*'), all: used };
  }

  compactResponses() {
    if (this.consumedIndex > 0) {
      this.responses = this.responses.slice(this.consumedIndex);
      this.consumedIndex = 0;
    }
  }

  destroy() {
    try { this.socket.destroy(); } catch { /* noop */ }
  }
}

function extractFetchItems(cmdResult) {
  const items = [];
  for (const r of cmdResult.untagged) {
    if (!/\bFETCH\b/i.test(r.line) && !/\bFETCH\b/i.test(r.text.slice(0, 200))) continue;
    const uidM = /\bUID\s+(\d+)/i.exec(r.text);
    const flagsM = /\bFLAGS\s*\(([^)]*)\)/i.exec(r.line);
    const sizeM = /\bRFC822\.SIZE\s+(\d+)/i.exec(r.text);
    let eml = null;
    if (r.literals.length) {
      const largest = r.literals.reduce((a, b) => (b.length > a.length ? b : a), r.literals[0]);
      try {
        eml = parseEml(largest);
      } catch {
        eml = null;
      }
    }
    if (!eml) {
      // 兼容无 literal 的服务端内联头返回
      const inlineIdx = r.text.indexOf('\r\n');
      eml = inlineIdx >= 0 ? parseEml(r.text.slice(inlineIdx + 2)) : { subject: '', from: '', date: '', text: '' };
    }
    const snippet = String(eml.text || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    items.push({
      uid: uidM ? Number(uidM[1]) : undefined,
      flags: flagsM ? flagsM[1].trim().split(/\s+/).filter(Boolean) : [],
      size: sizeM ? Number(sizeM[1]) : undefined,
      subject: eml.subject || '',
      from: eml.from || '',
      to: eml.to || '',
      date: eml.date || '',
      textSnippet: snippet,
    });
  }
  return items;
}

export async function fetchImapMessages({
  host,
  port = 993,
  secure = true,
  user,
  pass,
  limit = 15,
  query = '',
  since = '',
  searchAll = false,
  timeoutMs = 20000,
  rejectUnauthorized = true,
} = {}) {
  const timeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : 20000;
  const socket = secure
    ? tls.connect({ host, port: Number(port) || 993, servername: host, rejectUnauthorized })
    : net.connect({ host, port: Number(port) || 143 });
  const session = new ImapSession(socket, timeout, [pass, user].filter(Boolean));
  session.consumedIndex = 0;
  const hardTimer = setTimeout(() => session.fail(new Error('IMAP 会话总超时')), timeout + 10000);
  hardTimer.unref?.();

  try {
    await session.waitFor(() => session.responses.length > session.consumedIndex);
    const greetingSlice = session.responses.slice(session.consumedIndex);
    session.consumedIndex = greetingSlice.length;
    const greetingLine = greetingSlice[0]?.line || '';
    if (greetingLine.startsWith('*') && !/\b(OK|PREAUTH)\b/i.test(greetingLine)) {
      throw new Error(`IMAP 服务器拒绝连接：${session.sanitize(greetingLine)}`);
    }

    try {
      await session.runCommand('a1', 'CAPABILITY', 'CAPABILITY');
    } catch (capErr) {
      if (capErr?.imapStatus !== 'NO' && capErr?.imapStatus !== 'BAD') throw capErr;
    }
    await session.runCommand('a2', 'LOGIN', `LOGIN ${escapeImapQuoted(user)} ${escapeImapQuoted(pass)}`);
    const sel = await session.runCommand('a3', 'SELECT INBOX', 'SELECT INBOX');
    const existsM = /\*\s+(\d+)\s+EXISTS\b/i.exec(sel.tagged.text) || /\*\s+(\d+)\s+EXISTS\b/i.exec(sel.all.map((r) => r.text).join('\n'));
    const total = existsM ? Number(existsM[1]) : 0;

    let searchCmd = 'UID SEARCH UNSEEN';
    const q = String(query || '').trim();
    if (q || searchAll) searchCmd = 'UID SEARCH ALL';
    else if (since) searchCmd = `UID SEARCH SINCE ${formatImapDate(since)}`;

    const searchRes = await session.runCommand('a4', 'UID SEARCH', searchCmd);
    let uids = [];
    const searchText = searchRes.all.map((r) => r.text).join('\n');
    for (const line of searchText.split(/\r?\n/)) {
      const m = /^\s*\*\s+SEARCH\s*(.*)$/i.exec(line);
      if (m) uids.push(...m[1].trim().split(/\s+/).filter((x) => /^\d+$/.test(x)).map(Number));
    }

    const lim = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : 15;
    const selectedUids = uids.slice(0, lim);
    let items = [];
    if (selectedUids.length) {
      const fetchRes = await session.runCommand(
        'a5',
        'UID FETCH',
        `UID FETCH ${selectedUids.join(',')} (FLAGS RFC822.SIZE BODY.PEEK[]<0.16384>)`,
      );
      items = extractFetchItems(fetchRes);
      const byUid = new Map();
      for (const it of items) if (it.uid !== undefined) byUid.set(it.uid, it);
      const ordered = selectedUids.map((u) => byUid.get(u)).filter(Boolean);
      const seen = new Set(ordered.map((it) => it.uid));
      for (const it of items) if (it.uid === undefined || !seen.has(it.uid)) ordered.push(it);
      items = ordered;
    }

    if (q) {
      const ql = q.toLowerCase();
      items = items.filter((it) =>
        `${it.subject}\n${it.from}\n${it.to}\n${it.textSnippet}`.toLowerCase().includes(ql),
      );
    }

    try { await session.runCommand('a6', 'LOGOUT', 'LOGOUT'); } catch { /* 忽略登出阶段异常 */ }

    return {
      items,
      total,
      unseenCount: q || searchAll || since ? total : (uids.length || (items.length ? items.length : 0)),
      uidsFound: uids.length,
    };
  } finally {
    clearTimeout(hardTimer);
    session.destroy();
  }
}
