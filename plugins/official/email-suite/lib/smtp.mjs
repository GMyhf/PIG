import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';
import { encodeHeaderUtf8, encodeQuotedPrintable } from './mime.mjs';
import { isLoopbackHost } from './cfg.mjs';

export { encodeHeaderUtf8 } from './mime.mjs';

const BARE_EMAIL_RE = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

function assertValidBareAddress(addr, label = 'address') {
  if (!BARE_EMAIL_RE.test(String(addr || ''))) {
    const err = new Error(`非法邮件地址（${label}）：不符合邮箱格式或包含注入字符`);
    err.code = 'PIG_INVALID_ADDRESS';
    throw err;
  }
  return addr;
}

function sanitizeHeaderText(v) {
  return String(v ?? '').replace(/[\r\n]+/g, ' ').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

export function normalizeAddressList(input) {
  const rawList = Array.isArray(input)
    ? input.map((s) => String(s ?? ''))
    : String(input ?? '').split(',');
  const out = [];
  for (const raw of rawList) {
    if (/[\r\n]/.test(raw)) {
      throw Object.assign(new Error('非法邮件地址：包含禁止的 CR/LF 换行符（疑似头部或 SMTP 命令注入）'), { code: 'PIG_INVALID_ADDRESS' });
    }
    const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, '').trim();
    if (!cleaned) continue;
    if (cleaned.includes('<') || cleaned.includes('>')) {
      // 显示名部分不允许冒号/尖括号/邮箱符号，防 "MAIL FROM:<...>" 等伪指令混入
      const m = /^([^:@<>]*)<([^<>]+)>$/.exec(cleaned);
      if (!m) throw Object.assign(new Error('非法邮件地址格式（显示名或尖括号不合法）'), { code: 'PIG_INVALID_ADDRESS' });
      assertValidBareAddress(m[2].trim(), 'to/cc');
      out.push(cleaned);
    } else {
      assertValidBareAddress(cleaned, 'to/cc');
      out.push(cleaned);
    }
  }
  return out;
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
  const cleanFrom = sanitizeHeaderText(from || '').trim();
  if (cleanFrom) assertValidBareAddress(extractBareAddress(cleanFrom), 'from');
  const headers = [
    `From: ${cleanFrom}`,
    `To: ${toList.map(sanitizeHeaderText).join(', ')}`,
  ];
  if (ccList.length) headers.push(`Cc: ${ccList.map(sanitizeHeaderText).join(', ')}`);
  headers.push(`Subject: ${encodeHeaderUtf8(sanitizeHeaderText(subject || ''))}`);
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
  allowPlaintextAuth = false,
  requireStarttls,
  timeoutMs = 20000,
  rejectUnauthorized = true,
} = {}) {
  if (!host) throw new Error('SMTP host 不能为空');
  const recipients = [...normalizeAddressList(to), ...normalizeAddressList(cc)];
  if (!recipients.length) throw new Error('SMTP 至少需要一个收件人（to）');
  const sender = extractBareAddress(from || user);
  assertValidBareAddress(sender, 'from');
  const timeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : 20000;
  const secrets = [pass, user].filter(Boolean);
  const verifyCert = rejectUnauthorized === false && isLoopbackHost(host) ? false : true;
  const loopback = isLoopbackHost(host);
  let tlsActive = Boolean(secure);

  const socket = tlsActive
    ? tls.connect({ host, port: Number(port), servername: net.isIP(host) ? undefined : host, rejectUnauthorized: verifyCert })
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

    if (!tlsActive && /STARTTLS/.test(ehloText)) {
      session.sendLine('STARTTLS');
      const stReply = await session.readReply();
      expectCode(stReply, [220], 'STARTTLS', secrets);
      session = await wrapStartTlsSocket(session, host, timeout, verifyCert);
      tlsActive = true;
      session.sendLine('EHLO pig.local');
      ehlo = await session.readReply();
      expectCode(ehlo, [250], 'STARTTLS 后 EHLO', secrets);
      ehloText = ehlo.message.toUpperCase();
    }

    // 非回环且未升级 TLS：默认拒绝降级明文 AUTH（防中间人剥离 EHLO STARTTLS），回环测试服务器除外。
    if (!tlsActive) {
      const mustTls = requireStarttls === true || (!loopback && requireStarttls !== false && allowPlaintextAuth !== true);
      if (mustTls) {
        const err = new Error('SMTP 服务器未提供 STARTTLS（可能被中间人剥离或明文端口），拒绝在明文连接上发送 AUTH 凭据；本地回环测试服务器不受此限');
        err.code = 'PIG_SMTP_TLS_REQUIRED';
        throw err;
      }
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
