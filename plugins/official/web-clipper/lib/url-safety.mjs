/**
 * 统一 URL 脱敏与 SSRF 防护工具（纯 Node 内置模块，可在插件子进程沙箱内独立运行）。
 * 规则：
 * - 仅允许 http: / https:；
 * - 默认拒绝内网/保留地址（RFC1918、链路本地 169.254/16、CGNAT、IPv6 ULA/link-local、metadata 域名等）及 DNS 解析到上述网段的主机；
 * - allowLoopback:true 仅放行回环地址（127.0.0.0/8、::1、localhost），绝不放开 RFC1918 / 169.254 等私网或链路本地地址；
 * - redirect 手动跟随最多 maxRedirects 跳，每跳重新做协议 + IP + DNS 校验；
 * - 所有错误与返回 URL 均剥离 userinfo 并对 token/key/sig/secret/password/auth 等 query 参数脱敏为 ***。
 */
import dns from 'node:dns/promises';
import net from 'node:net';

const SENSITIVE_QUERY_RE = /(^|[_\-.])(token|key|sig|signature|secret|password|passwd|pwd|auth|apikey|api_key|credential|session|sign|access_key|private_key)($|[_\-.])/i;
const SENSITIVE_QUERY_EXACT = new Set([
  'token', 'access_token', 'refresh_token', 'id_token', 'auth_token', 'api_key', 'apikey', 'key',
  'sig', 'signature', 'sign', 'secret', 'app_secret', 'client_secret', 'password', 'passwd', 'pwd',
  'auth', 'authorization', 'credential', 'credentials', 'session', 'sessionid', 'session_id', 'ticket',
]);

function isSensitiveQueryKey(key) {
  const k = String(key || '').toLowerCase();
  return SENSITIVE_QUERY_EXACT.has(k) || SENSITIVE_QUERY_RE.test(k) || k.includes('token') || k.includes('secret') || k.includes('password');
}

export function classifyIp(ip) {
  const raw = String(ip || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!raw) return 'blocked';
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(raw);
  if (mapped) return classifyIp(mapped[1]);
  const family = net.isIP(raw);
  if (family === 4) {
    const parts = raw.split('.').map((n) => Number(n));
    const [a, b, c] = parts;
    if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return 'blocked';
    if (a === 127) return 'loopback';
    if (
      a === 0 || a === 10 || a >= 224 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 192 && b === 0 && c === 0) ||
      (a === 198 && (b === 18 || b === 19))
    ) return 'blocked';
    return 'public';
  }
  if (family === 6) {
    if (raw === '::1' || raw === '0:0:0:0:0:0:0:1') return 'loopback';
    if (
      raw === '::' || raw === '0:0:0:0:0:0:0:0' ||
      raw.startsWith('fc') || raw.startsWith('fd') ||
      /^fe[89ab][0-9a-f]*:/.test(raw) || raw.startsWith('fe80:') ||
      raw.startsWith('ff') ||
      raw.startsWith('2001:db8:') || raw.startsWith('2001:0000:') ||
      raw.startsWith('64:ff9b:1:')
    ) return 'blocked';
    return 'public';
  }
  return 'blocked';
}

export function isLoopbackHost(host) {
  const h = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return false;
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  return classifyIp(h) === 'loopback';
}

export function isBlockedHostLiteral(host) {
  const h = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'metadata.google.internal' || h.endsWith('.metadata.google.internal') || h === 'metadata') return true;
  const c = classifyIp(h);
  return c === 'blocked';
}

export function redactUrl(rawUrl) {
  const input = String(rawUrl ?? '');
  try {
    const u = new URL(input);
    u.username = '';
    u.password = '';
    const keys = [...new Set(u.searchParams.keys())];
    if (keys.length) {
      const sp = new URLSearchParams();
      for (const k of keys) {
        const vals = u.searchParams.getAll(k);
        for (const v of vals) sp.append(k, isSensitiveQueryKey(k) ? '***' : v);
      }
      u.search = sp.toString() ? `?${sp.toString()}` : '';
    }
    return u.toString();
  } catch {
    return input
      .replace(/\/\/[^/@\s]*@/g, '//***@')
      .replace(/([?&](?:token|key|sig|signature|secret|password|auth)[^=&\s]*=)[^&\s#]+/gi, '$1***');
  }
}

export function redactTextSecrets(text, rawUrl) {
  let out = String(text ?? '');
  try {
    const u = new URL(String(rawUrl || ''));
    for (const s of [u.username, u.password]) {
      if (s && s.length >= 2) {
        out = out.split(s).join('***');
        try { out = out.split(decodeURIComponent(s)).join('***'); } catch { /* ignore */ }
      }
    }
    for (const [k, v] of u.searchParams.entries()) {
      if (isSensitiveQueryKey(k) && v && v.length >= 2) out = out.split(v).join('***');
    }
  } catch { /* ignore */ }
  return out;
}

function ssrfError(message) {
  const err = new Error(message);
  err.code = 'PIG_SSRF_BLOCKED';
  return err;
}

export async function assertSafeUrl(rawUrl, { allowLoopback = false } = {}) {
  let u;
  try {
    u = new URL(String(rawUrl || ''));
  } catch {
    throw ssrfError('非法 URL 格式');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw ssrfError(`SSRF 防护：仅允许 http/https 协议（收到 ${u.protocol}）`);
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) throw ssrfError('SSRF 防护：URL 缺少主机名');
  if (host === 'metadata.google.internal' || host.endsWith('.metadata.google.internal') || host === 'metadata') {
    throw ssrfError('SSRF 防护：拒绝访问云元数据地址');
  }
  u.username = '';
  u.password = '';
  u.hash = '';

  const family = net.isIP(host);
  if (family !== 0) {
    const cls = classifyIp(host);
    if (cls === 'blocked') throw ssrfError(`SSRF 防护：拒绝内网/保留 IP 地址（${host}）`);
    if (cls === 'loopback' && !allowLoopback) {
      throw ssrfError(`SSRF 防护：默认拒绝回环地址（${host}），如需本地测试请显式传 allowLoopback:true`);
    }
    return u;
  }
  if (host === 'localhost' || host.endsWith('.localhost')) {
    if (!allowLoopback) {
      throw ssrfError(`SSRF 防护：默认拒绝回环主机名（${host}），如需本地测试请显式传 allowLoopback:true`);
    }
    return u;
  }

  // 域名：做 DNS 解析并检查全部返回 IP，防 DNS 重绑定 / 指向内网。
  let records;
  try {
    records = await dns.lookup(host, { all: true, verbatim: true });
  } catch (err) {
    const e = new Error(`域名解析失败：${host}（${redactTextSecrets(String(err?.code || err?.message || 'DNS error'), u.toString())}）`);
    e.code = 'PIG_DNS_LOOKUP_FAILED';
    throw e;
  }
  if (!Array.isArray(records) || !records.length) {
    throw new Error(`域名解析无结果：${host}`);
  }
  for (const r of records) {
    const cls = classifyIp(r.address);
    if (cls === 'blocked') {
      throw ssrfError(`SSRF 防护：主机 ${host} 解析到内网/保留地址 ${r.address}`);
    }
    if (cls === 'loopback' && !allowLoopback) {
      throw ssrfError(`SSRF 防护：主机 ${host} 解析到回环地址 ${r.address}`);
    }
  }
  return u;
}

/**
 * 带 SSRF 防护与 URL 脱敏的文本抓取。
 * 返回 { text, status, url, contentType }；所有错误消息中的 URL 均已脱敏。
 */
export async function safeFetchText(rawUrl, options = {}) {
  const allowLoopback = options.allowLoopback === true;
  const maxRedirects = Number.isInteger(Number(options.maxRedirects)) ? Math.max(0, Math.min(10, Number(options.maxRedirects))) : 4;
  const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : 5 * 1024 * 1024;
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 10_000;
  const label = String(options.label || 'HTTP');
  const method = String(options.method || 'GET').toUpperCase();
  const headers = options.headers || {};

  let current = await assertSafeUrl(rawUrl, { allowLoopback });
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const safeUrl = redactUrl(current.toString());
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await globalThis.fetch(current.toString(), {
        method,
        headers,
        redirect: 'manual',
        signal: controller.signal,
        ...(options.body !== undefined && method !== 'GET' && method !== 'HEAD' ? { body: options.body } : {}),
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        try { await res.body?.cancel(); } catch { /* ignore */ }
        if (!loc) {
          throw new Error(`${label} 返回重定向但缺少 Location（HTTP ${res.status}）：${safeUrl}`);
        }
        if (hop === maxRedirects) {
          throw new Error(`${label} 重定向次数超过上限（${maxRedirects}）：${safeUrl}`);
        }
        const nextRaw = new URL(loc, current).toString();
        current = await assertSafeUrl(nextRaw, { allowLoopback });
        continue;
      }
      if (!res.ok) {
        try { await res.body?.cancel(); } catch { /* ignore */ }
        throw new Error(`${label} 拉取失败（HTTP ${res.status}）：${safeUrl}`);
      }
      const lenHeader = Number(res.headers.get('content-length') || 0);
      if (lenHeader && lenHeader > maxBytes) {
        try { await res.body?.cancel(); } catch { /* ignore */ }
        throw new Error(`${label} 响应超过大小上限（${maxBytes} 字节）：${safeUrl}`);
      }
      const chunks = [];
      let total = 0;
      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBytes) {
            try { await reader.cancel(); } catch { /* ignore */ }
            throw new Error(`${label} 响应超过大小上限（${maxBytes} 字节）：${safeUrl}`);
          }
          chunks.push(Buffer.from(value));
        }
      } else {
        const ab = Buffer.from(await res.arrayBuffer());
        total = ab.byteLength;
        if (total > maxBytes) throw new Error(`${label} 响应超过大小上限（${maxBytes} 字节）：${safeUrl}`);
        chunks.push(ab);
      }
      return {
        text: Buffer.concat(chunks).toString('utf8'),
        status: res.status,
        url: safeUrl,
        contentType: res.headers.get('content-type') || '',
      };
    } catch (err) {
      if (err?.code === 'PIG_SSRF_BLOCKED') throw err;
      const msg = String(err?.message || err || 'request failed');
      const redactedMsg = redactTextSecrets(msg, current.toString());
      if (redactedMsg.startsWith(`${label} `)) {
        const e = new Error(redactedMsg);
        e.code = err?.code || 'PIG_UPSTREAM_ERROR';
        throw e;
      }
      const wrapped = new Error(`${label} 请求异常（${redactedMsg.slice(0, 200)}）：${safeUrl}`);
      wrapped.code = err?.code && String(err.code).startsWith('PIG_') ? err.code : 'PIG_UPSTREAM_ERROR';
      throw wrapped;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(`${label} 重定向次数过多`);
}
