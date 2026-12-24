import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';
import { encodeHeaderUtf8, encodeQuotedPrintable } from './mime.mjs';

export { encodeHeaderUtf8 } from './mime.mjs';

export function normalizeAddressList(input) {
  if (Array.isArray(input)) return input.map((s) => String(s).trim()).filter(Boolean);
  return String(input ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function extractBareAddress(addr) {
  const s = String(addr || '').trim();
  const m = /<([^<>]+)>/.exec(s);
  return (m ? m[1] : s).trim();
}

function wrapBase64(buf) {
  const b64 = buf.toString('base64');
  const lines = [];
  for (let i = 0; i < b64.length; i += 76) lines.push(b64.slice(i, i + 76));
  return lines.join('\r\n');
}

function encodeBodyPart(text) {
  const buf = Buffer.from(String(text ?? ''), 'utf8');
  const hasNonAscii = buf.some((b) => b > 126 || (b < 32 && b !== 9 && b !== 10 && b !== 13));
  if (hasNonAscii) {
    return { encoding: 'base64', content: wrapBase64(buf) };
  }
  return { encoding: 'quoted-printable', content: encodeQuotedPrintable(buf) };
}

/** SMTP DATA 透明性处理：行首为 . 的行需双写为 .. */
export function dotStuff(mimeText) {
  return String(mimeText).replace(/(^|\r\n)\./g, '$1..');
}

export function buildMimeMessage({ from, to, cc, subject, text, html } = {}) {
  const toList = normalizeAddressList(to);
  const ccList = normalizeAddressList(cc);
  const headers = [
    `From: ${String(from || '').trim()}`,
    `To: ${toList.join(', ')}`,
  ];
  if (ccList.length) headers.push(`Cc: ${ccList.join(', ')}`);
  headers.push(`Subject: ${encodeHeaderUtf8(subject || '')}`);
  headers.push(`Date: ${new Date().toUTCString()}`);
  const messageId = `<${crypto.randomUUID()}@pig.local>`;
  headers.push(`Message-ID: ${messageId}`);
  headers.push('MIME-Version: 1.0');

  const plainPart = encodeBodyPart(text ?? '');
  const normalizedText = plainPart.content.replace(/\r?\n/g, '\r\n');

  let body;
  if (html !== undefined && html !== null && html !== '') {
    const boundary = `----=_PIGPart_${crypto.randomBytes(12).toString('hex')}`;
    headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
    const htmlPart = encodeBodyPart(html);
    body = [
      `--${boundary}`,
      'Content-Type: text/plain; charset=utf-8',
      `Content-Transfer-Encoding: ${plainPart.encoding}`,
      '',
      normalizedText,
      `--${boundary}`,
      'Content-Type: text/html; charset=utf-8',
      `Content-Transfer-Encoding: ${htmlPart.encoding}`,
      '',
      htmlPart.content.replace(/\r?\n/g, '\r\n'),
      `--${boundary}--`,
      '',
    ].join('\r\n');
  } else {
    headers.push('Content-Type: text/plain; charset=utf-8');
    headers.push(`Content-Transfer-Encoding: ${plainPart.encoding}`);
    body = normalizedText + '\r\n';
  }

  const raw = headers.join('\r\n') + '\r\n\r\n' + body;
  const sepIdx = raw.indexOf('\r\n\r\n');
  return raw.slice(0, sepIdx + 4) + dotStuff(raw.slice(sepIdx + 4));
}

class SmtpSession {
  constructor(socket, timeoutMs) {
    this.socket = socket;
    this.timeoutMs = timeoutMs;
    this.buf = '';
    this.lines = [];
    this.waiters = [];
    this.closedError = null;
    this.onData = (chunk) => {
      this.buf += chunk.toString('latin1');
      for (;;) {
        const idx = this.buf.indexOf('\n');
        if (idx < 0) break;
        const line = this.buf.slice(0, idx).replace(/\r$/, '');
        this.buf = this.buf.slice(idx + 1);
        this.pushLine(line);
      }
    };
    this.onError = (err) => this.fail(err);
    this.onClose = () => this.fail(new Error('SMTP 连接被对端关闭'));
    this.onTimeout = () => this.fail(new Error(`SMTP 操作超时（${this.timeoutMs}ms）`));
    socket.setEncoding('latin1');
    socket.on('data', this.onData);
    socket.on('error', this.onError);
    socket.on('close', this.onClose);
    socket.setTimeout(timeoutMs, this.onTimeout);
  }

  pushLine(line) {
    if (this.waiters.length) {
      const w = this.waiters.shift();
      clearTimeout(w.timer);
      w.resolve(line);
    } else {
      this.lines.push(line);
    }
  }

  fail(err) {
    if (this.closedError) return;
    this.closedError = err;
    while (this.waiters.length) {
      const w = this.waiters.shift();
      clearTimeout(w.timer);
      w.reject(err);
    }
  }

  readLine() {
    if (this.lines.length) return Promise.resolve(this.lines.shift());
    if (this.closedError) return Promise.reject(this.closedError);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`SMTP 读取响应超时（${this.timeoutMs}ms）`)), this.timeoutMs);
      this.waiters.push({ resolve, reject, timer });
    });
  }

  async readReply() {
    const lines = [];
    const first = await this.readLine();
    lines.push(first);
    const m = /^(\d{3})([- ])/.exec(first);
    const code = m ? Number(m[1]) : 0;
    const sep = m ? m[2] : ' ';
    if (sep === '-') {
      for (;;) {
        const line = await this.readLine();
        lines.push(line);
        if (line.startsWith(`${code} `)) break;
        if (lines.length > 200) break;
      }
    }
    return { code, message: lines.join('\n'), lines };
  }

  sendLine(line) {
    this.socket.write(line + '\r\n', 'utf8');
  }

  sendRaw(text) {
    this.socket.write(text, 'utf8');
  }

  detach() {
    this.socket.removeListener('data', this.onData);
    this.socket.removeListener('error', this.onError);
    this.socket.removeListener('close', this.onClose);
    this.socket.setTimeout(0);
  }
}

function expectCode(reply, expected, step, secrets) {
  const ok = Array.isArray(expected) ? expected.includes(reply.code) : reply.code === expected;
  if (!ok) {
    let safeMsg = reply.message;
    for (const s of secrets) {
      if (s) safeMsg = safeMsg.split(String(s)).join('***');
      if (s) safeMsg = safeMsg.split(Buffer.from(String(s)).toString('base64')).join('***');
    }
    const err = new Error(`SMTP ${step} 失败：期望 ${[].concat(expected).join('/')}，实际 ${reply.code} ${safeMsg}`);
    err.code = 'PIG_SMTP_ERROR';
    err.smtpCode = reply.code;
    throw err;
  }
}

function wrapStartTlsSocket(session, host, timeoutMs, rejectUnauthorized) {
  return new Promise((resolve, reject) => {
    session.detach();
    const secureSocket = tls.connect({
      socket: session.socket,
      servername: host,
      rejectUnauthorized,
    });
    const timer = setTimeout(() => {
      secureSocket.destroy();
      reject(new Error('SMTP STARTTLS 握手超时'));
    }, timeoutMs);
    secureSocket.once('secureConnect', () => {
      clearTimeout(timer);
      resolve(new SmtpSession(secureSocket, timeoutMs));
    });
    secureSocket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

/**
 * 使用 node:tls / node:net 完成完整 SMTP 会话（EHLO -> STARTTLS(可选) -> AUTH LOGIN -> MAIL/RCPT/DATA/QUIT）。
 * 不在任何错误消息中输出密码、授权码或其 base64。
 */
export async function sendSmtp({
  host,
  port = 465,
  secure = true,
  user,
  pass,
  from,
  to,
  cc,
  subject,
  text,
  html,
  timeoutMs = 20000,
  rejectUnauthorized = true,
} = {}) {
  if (!host) throw new Error('SMTP host 不能为空');
  const recipients = [...normalizeAddressList(to), ...normalizeAddressList(cc)];
  if (!recipients.length) throw new Error('SMTP 至少需要一个收件人（to）');
  const sender = extractBareAddress(from || user);
  const timeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : 20000;
  const secrets = [pass, user].filter(Boolean);

  const socket = secure
    ? tls.connect({ host, port: Number(port), servername: host, rejectUnauthorized })
    : net.connect({ host, port: Number(port) });

  let session = new SmtpSession(socket, timeout);
  const overallTimer = setTimeout(() => {
    try { session.socket.destroy(new Error('SMTP 会话总超时')); } catch { /* noop */ }
  }, timeout + 5000);
  overallTimer.unref?.();

  try {
    const greeting = await session.readReply();
    expectCode(greeting, [220], '连接问候', secrets);

    session.sendLine('EHLO pig.local');
    let ehlo = await session.readReply();
    expectCode(ehlo, [250], 'EHLO', secrets);
    let ehloText = ehlo.message.toUpperCase();

    if (!secure && /STARTTLS/.test(ehloText)) {
      session.sendLine('STARTTLS');
      const stReply = await session.readReply();
      expectCode(stReply, [220], 'STARTTLS', secrets);
      session = await wrapStartTlsSocket(session, host, timeout, rejectUnauthorized);
      session.sendLine('EHLO pig.local');
      ehlo = await session.readReply();
      expectCode(ehlo, [250], 'STARTTLS 后 EHLO', secrets);
      ehloText = ehlo.message.toUpperCase();
    }

    if (user || /AUTH/.test(ehloText)) {
      if (!user || !pass) {
        throw new Error('SMTP 认证缺少用户名或授权码（user/pass）');
      }
      session.sendLine('AUTH LOGIN');
      const a1 = await session.readReply();
      expectCode(a1, [334], 'AUTH LOGIN 用户名提示', secrets);
      session.sendLine(Buffer.from(String(user), 'utf8').toString('base64'));
      const a2 = await session.readReply();
      expectCode(a2, [334], 'AUTH LOGIN 密码提示', secrets);
      session.sendLine(Buffer.from(String(pass), 'utf8').toString('base64'));
      const a3 = await session.readReply();
      expectCode(a3, [235, 503], 'AUTH LOGIN 验证', secrets);
    }

    session.sendLine(`MAIL FROM:<${sender}>`);
    const mf = await session.readReply();
    expectCode(mf, [250], 'MAIL FROM', secrets);

    for (const rcpt of recipients) {
      session.sendLine(`RCPT TO:<${extractBareAddress(rcpt)}>`);
      const rc = await session.readReply();
      expectCode(rc, [250, 251], `RCPT TO <${extractBareAddress(rcpt)}>`, secrets);
    }

    session.sendLine('DATA');
    const dataStart = await session.readReply();
    expectCode(dataStart, [354], 'DATA 指令', secrets);

    let wireMime = buildMimeMessage({ from: from || sender, to, cc, subject, text, html });
    wireMime = wireMime.replace(/\r?\n/g, '\r\n');
    const payload = (wireMime.endsWith('\r\n') ? wireMime : wireMime + '\r\n') + '.\r\n';
    session.sendRaw(payload);
    const dataDone = await session.readReply();
    expectCode(dataDone, [250], '邮件正文投递', secrets);

    const messageIdMatch = /Message-ID:\s*(<[^>]+>|[^\r\n]+)/i.exec(wireMime);
    try {
      session.sendLine('QUIT');
      await session.readReply();
    } catch {
      // 对端已发送 250 后主动断开属于正常情况
    }

    return {
      ok: true,
      messageId: messageIdMatch ? messageIdMatch[1] : undefined,
      response: dataDone.message,
      code: dataDone.code,
    };
  } finally {
    clearTimeout(overallTimer);
    try { session.detach(); } catch { /* noop */ }
    try { socket.destroy(); } catch { /* noop */ }
    if (session.socket !== socket) {
      try { session.socket.destroy(); } catch { /* noop */ }
    }
  }
}
