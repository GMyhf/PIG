import crypto from 'node:crypto';

const tokenCache = new Map();

export function notConfiguredError(message, missing = []) {
  const err = new Error(message);
  err.code = 'PIG_PLUGIN_NOT_CONFIGURED';
  err.details = { configured: false, missing: Array.isArray(missing) ? missing : [missing] };
  return err;
}

export function getFetch(ctx) {
  // 直连 global fetch 并禁止自动跟随 3xx，避免 app_secret / Bearer token 被重定向转发到第三方主机；
  // 同时支持本地回环模拟服务器（不依赖 ctx.services.fetch 的回环白名单策略）。
  return (url, init = {}) => globalThis.fetch(url, { ...init, redirect: 'manual' });
}

export function isLoopbackUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h.startsWith('127.');
  } catch {
    return false;
  }
}

export function getBaseUrl(cfg = {}, input = {}) {
  const configured = String(cfg.baseUrl || 'https://open.feishu.cn/open-apis').replace(/\/+$/, '');
  const rawOverride = input?.baseUrl !== undefined && input?.baseUrl !== null ? String(input.baseUrl).trim() : '';
  if (!rawOverride) return configured;
  const candidate = rawOverride.replace(/\/+$/, '');
  if (candidate === configured) return configured;
  if (cfg.allowEndpointOverride === true) return candidate;
  if (isLoopbackUrl(candidate)) return candidate;
  const err = new Error('拒绝通过 input.baseUrl 覆盖非回环飞书接口地址（防止 app_secret / tenant token 泄露到未授权主机）');
  err.code = 'PIG_FORBIDDEN';
  throw err;
}

export function redact(text, secrets = []) {
  let out = String(text ?? '');
  for (const s of secrets) {
    if (s && String(s).length >= 3) {
      out = out.split(String(s)).join('***');
    }
  }
  return out;
}

export function requireAppCredentials(cfg = {}, input = {}) {
  const appId = String(input.appId || cfg.appId || '').trim();
  const appSecret = String(input.appSecret ?? cfg.appSecret ?? '').trim();
  const missing = [];
  if (!appId) missing.push('appId');
  if (!appSecret) missing.push('appSecret');
  if (missing.length) {
    throw notConfiguredError(
      `飞书应用凭据未配置：请在插件市场配置 ${missing.join('、')}（若仅用群机器人推送请改用 feishu.webhook_send 并配置 webhookUrl）`,
      missing,
    );
  }
  return { appId, appSecret };
}

async function parseJsonResponse(res, secrets = []) {
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    const err = new Error(`飞书接口返回非 JSON 响应（HTTP ${res.status}）：${redact(text.slice(0, 200), secrets)}`);
    err.code = 'PIG_FEISHU_BAD_RESPONSE';
    throw err;
  }
  if (!res.ok) {
    const err = new Error(`飞书 HTTP 请求失败（HTTP ${res.status}）：${redact(body?.msg || body?.message || text.slice(0, 200), secrets)}`);
    err.code = 'PIG_FEISHU_HTTP_ERROR';
    err.status = res.status;
    throw err;
  }
  return body;
}

export function assertFeishuCodeOk(body, secrets = [], label = '飞书接口') {
  const code = body?.code;
  const statusCode = body?.StatusCode;
  const badCode = code !== undefined && code !== null && code !== 0;
  const badStatus = statusCode !== undefined && statusCode !== null && statusCode !== 0;
  if (badCode || badStatus) {
    const msg = body?.msg || body?.StatusMessage || body?.message || 'unknown error';
    const err = new Error(`${label}失败：code=${code ?? statusCode} msg=${redact(msg, secrets)}`);
    err.code = 'PIG_FEISHU_UPSTREAM_ERROR';
    err.feishuCode = code ?? statusCode;
    err.details = { feishuCode: code ?? statusCode, msg: redact(msg, secrets) };
    throw err;
  }
}

export async function getTenantAccessToken(cfg, ctx, input = {}) {
  const { appId, appSecret } = requireAppCredentials(cfg, input);
  const baseUrl = getBaseUrl(cfg, input);
  const secretFingerprint = crypto.createHash('sha256').update(String(appSecret)).digest('hex').slice(0, 16);
  const cacheKey = crypto
    .createHash('sha256')
    .update(`${baseUrl}|${appId}|${secretFingerprint}`)
    .digest('hex')
    .slice(0, 24);
  const now = Date.now();
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expireAtMs - 120_000 > now) {
    return { token: cached.token, baseUrl, appSecret };
  }
  const f = getFetch(ctx);
  const timeoutMs = Number(input.timeoutMs || cfg.timeoutMs || 15000);
  const res = await f(`${baseUrl}/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await parseJsonResponse(res, [appSecret]);
  assertFeishuCodeOk(body, [appSecret], '获取 tenant_access_token');
  if (!body?.tenant_access_token) {
    const err = new Error('获取 tenant_access_token 响应缺少 tenant_access_token 字段');
    err.code = 'PIG_FEISHU_BAD_RESPONSE';
    throw err;
  }
  const expireSec = Number(body.expire) > 0 ? Number(body.expire) : 7200;
  tokenCache.set(cacheKey, {
    token: body.tenant_access_token,
    expireAtMs: now + expireSec * 1000,
  });
  return { token: body.tenant_access_token, baseUrl, appSecret };
}

export async function feishuApiRequest(cfg, ctx, { method = 'GET', path = '', query = {}, body, input = {}, token }) {
  const baseUrl = getBaseUrl(cfg, input);
  const u = new URL(`${baseUrl}${path}`);
  for (const [k, v] of Object.entries(query || {})) {
    if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
  }
  const f = getFetch(ctx);
  const timeoutMs = Number(input.timeoutMs || cfg.timeoutMs || 15000);
  const headers = { 'Content-Type': 'application/json; charset=utf-8' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await f(u.toString(), {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const secrets = [token, cfg?.appSecret, input?.appSecret].filter(Boolean);
  const parsed = await parseJsonResponse(res, secrets);
  assertFeishuCodeOk(parsed, secrets, `飞书接口 ${path}`);
  return parsed;
}
