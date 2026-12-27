import fs from 'node:fs';
import type { ConnectorModule, ConnectorResult } from '../types.js';
import { buildCapabilityDescriptors } from '../utils.js';

export type CampusPlatform = 'treehole' | 'pkuknow' | 'homework_email';

export interface CampusConnectorOptions {
  connectorId?: string;
  platform: CampusPlatform;
  baseUrl?: string;
  fixtureFile?: string;
  defaultData?: unknown;
  allowedHosts?: string[];
  vault?: any;
  credentialRef?: string;
  headerName?: string;
  timeoutMs?: number;
  endpoints?: Partial<Record<'list_items' | 'fetch_latest' | 'search', string>>;
}

const EXTERNAL_PARAM: Record<CampusPlatform, string> = {
  treehole: 'U-01',
  pkuknow: 'U-03',
  homework_email: 'U-04',
};

const DEFAULT_IDS: Record<CampusPlatform, string> = {
  treehole: 'treehole',
  pkuknow: 'pkuknow',
  homework_email: 'homework-email',
};

function builtinDemoData(platform: CampusPlatform): Array<Record<string, unknown>> {
  if (platform === 'treehole') {
    return [
      {
        id: 'mock-treehole-001',
        postId: 'demo-001',
        title: '【脱敏演示】校园树洞测试帖 1',
        content: '这是一条本地演示数据，非真实线上树洞内容。课程讨论区示例。',
        replies: 3,
        createdAt: '2026-09-01T12:00:00.000Z',
      },
      {
        id: 'mock-treehole-002',
        postId: 'demo-002',
        title: '【脱敏演示】图书馆占座与自习讨论',
        content: '本地 mock fixture 演示条目，用于离线联调 U-01 数据契约。',
        replies: 0,
        createdAt: '2026-09-01T13:00:00.000Z',
      },
    ];
  }
  if (platform === 'pkuknow') {
    return [
      {
        id: 'mock-pkuknow-001',
        courseId: 'DEMO101',
        courseName: '演示课程（非真实数据）',
        title: '【脱敏演示】第一周课件与作业布置',
        summary: 'U-03 PKUKnow 离线演示公告条目。',
        publishedAt: '2026-09-01T08:00:00.000Z',
      },
    ];
  }
  return [
    {
      id: 'mock-email-001',
      from: 'teacher-demo@example.invalid',
      subject: '【脱敏演示】作业 1 提交通知',
      course: '演示课程',
      dueAt: '2026-09-08T15:59:00.000Z',
      summary: 'U-04 作业邮箱本地 fixture 演示数据，非真实邮件。',
    },
  ];
}

function extractToken(secret: unknown): string | null {
  if (secret === null || secret === undefined) return null;
  if (typeof secret === 'string') return secret;
  if (typeof secret === 'object') {
    const o = secret as Record<string, unknown>;
    for (const k of ['token', 'accessToken', 'access_token', 'apiKey', 'api_key', 'password', 'value', 'secret', 'cookie']) {
      if (typeof o[k] === 'string' && o[k]) return o[k] as string;
    }
  }
  return null;
}

/** 收集秘密对象内所有字符串叶子（用于响应回显扫描脱敏）。 */
function collectSecretStringsLocal(secret: unknown): string[] {
  const out = new Set<string>();
  const visit = (v: unknown, depth: number): void => {
    if (depth > 8 || v === null || v === undefined) return;
    if (typeof v === 'string') {
      if (v.length >= 4) out.add(v);
    } else if (Array.isArray(v)) {
      for (const x of v) visit(x, depth + 1);
    } else if (typeof v === 'object') {
      for (const val of Object.values(v as Record<string, unknown>)) visit(val, depth + 1);
    }
  };
  visit(secret, 0);
  return Array.from(out);
}

/** 扩展秘密形态：原值、token、base64 / base64url 编码及注入后的完整 Header 值。 */
function buildSecretRedactionSet(secret: unknown, token: string | null, headers: Record<string, string>): string[] {
  const set = new Set<string>(collectSecretStringsLocal(secret));
  if (token) set.add(token);
  for (const s of Array.from(set)) {
    if (s.length > 4096) continue;
    try {
      const b64 = Buffer.from(s, 'utf8').toString('base64');
      if (b64) set.add(b64);
      const b64url = Buffer.from(s, 'utf8').toString('base64url');
      if (b64url) set.add(b64url);
    } catch {
      // ignore encoding failure
    }
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== 'accept' && v) set.add(v);
  }
  return Array.from(set).filter((s) => s && s.length >= 4);
}

const REDACTED_SECRET_PLACEHOLDER = '[REDACTED_SECRET]';

function redactStringValue(text: string, secretStrings: string[], vault?: any): string {
  if (!text) return text;
  // 剥离 URL userinfo 凭据信息（user:pass@）
  let out = text.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s@]+)@/g, '$1[REDACTED]@');
  const sorted = [...secretStrings].sort((a, b) => b.length - a.length);
  if (vault && typeof vault.redactSecrets === 'function') {
    try {
      out = vault.redactSecrets(out, sorted);
    } catch {
      // fall through to local redaction
    }
  }
  for (const s of sorted) {
    if (s && out.includes(s)) out = out.split(s).join(REDACTED_SECRET_PLACEHOLDER);
  }
  return out;
}

function redactValueDeep<T>(value: T, secretStrings: string[], vault?: any): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return redactStringValue(v, secretStrings, vault);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        out[redactStringValue(k, secretStrings, vault)] = walk(val);
      }
      return out;
    }
    return v;
  };
  return walk(value) as T;
}

const SENSITIVE_RESPONSE_HEADERS = new Set([
  'set-cookie',
  'cookie',
  'authorization',
  'proxy-authorization',
  'www-authenticate',
  'proxy-authenticate',
]);

function sanitizeResponseHeaders(headers: Headers, secretStrings: string[], vault?: any): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((val, key) => {
    if (SENSITIVE_RESPONSE_HEADERS.has(key.toLowerCase())) return;
    out[key] = redactStringValue(val, secretStrings, vault);
  });
  return out;
}

function hostMatchesRule(hostname: string, rawRule: unknown): boolean {
  if (typeof rawRule !== 'string') return false;
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  let r = rawRule.trim().toLowerCase();
  if (!r) return false;
  r = r.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').split('/')[0].split('?')[0].split('#')[0];
  r = r.replace(/^\*\./, '').replace(/^\.+/, '').replace(/\.$/, '').replace(/^\[|\]$/g, '');
  if (r.includes(':') && !r.includes(']')) r = r.split(':')[0]!;
  if (!r) return false;
  return h === r || h.endsWith(`.${r}`);
}

/** 非回环私网 / 链路本地 / 云元数据 IP（带凭据时禁止访问；元数据端点始终禁止）。 */
function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '::1') return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^::ffff:127\./.test(h)) return true;
  return false;
}

function isMetadataHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return (
    h === '169.254.169.254' ||
    h === '169.254.170.2' ||
    h === '100.100.100.200' ||
    h === 'metadata.google.internal' ||
    h === 'metadata' ||
    h.endsWith('.metadata.google.internal')
  );
}

function isNonLoopbackPrivateOrMetadataIp(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (isMetadataHost(h)) return true;
  if (isLoopbackHost(h)) return false;
  if (h.includes(':')) {
    // IPv6: unspecified, ULA fc00::/7 (fc/fd), link-local fe80::/10, IPv4-mapped private
    if (h === '::' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe8') || h.startsWith('fe9') || h.startsWith('fea') || h.startsWith('feb')) return true;
    const mapped = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isNonLoopbackPrivateOrMetadataIp(mapped[1]!);
    return false;
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) {
    const [a, b] = h.split('.').map(Number);
    if (a === 0 || a === 10) return true;
    if (a === 100 && b !== undefined && b >= 64 && b <= 127) return true; // CGNAT
    if (a === 169 && b === 254) return true; // link-local
    if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0) return true;
    if (a === 198 && b !== undefined && (b === 18 || b === 19)) return true;
  }
  return false;
}

function safeSourceUrl(targetUrl: string, secretStrings: string[], vault?: any): string {
  try {
    const u = new URL(targetUrl);
    u.username = '';
    u.password = '';
    return redactStringValue(u.toString(), secretStrings, vault);
  } catch {
    return redactStringValue(String(targetUrl ?? '').replace(/\/\/[^/\s@]+@/g, '//[REDACTED]@'), secretStrings, vault);
  }
}

function extractItems(parsed: unknown): any[] {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === 'object') {
    const o = parsed as Record<string, unknown>;
    for (const k of ['items', 'data', 'list', 'results', 'posts', 'records', 'rows', 'messages', 'assignments']) {
      if (Array.isArray(o[k])) return o[k] as any[];
    }
    return [parsed];
  }
  return [parsed];
}

export function createCampusConnector(options: CampusConnectorOptions): ConnectorModule {
  const platform = options.platform;
  const externalParam = EXTERNAL_PARAM[platform] ?? 'U-01';
  const connectorId = options.connectorId ?? DEFAULT_IDS[platform] ?? 'campus-adapter';
  const baseUrl = options.baseUrl;
  const timeoutMs = options.timeoutMs ?? 10_000;

  const spec = {
    contractVersion: '1.0' as const,
    connectorId,
    kind: 'api' as const,
    sandboxTier: 'N' as const,
    platforms: ['win32', 'linux', 'darwin'],
    capabilities: [
      `connector.${connectorId}.list_items`,
      `connector.${connectorId}.fetch_latest`,
      `connector.${connectorId}.search`,
    ],
    auth: {
      authType: options.credentialRef ? ('api_key' as const) : ('none' as const),
      credentialSlots: options.credentialRef
        ? [{ slot: 'default', purpose: `${platform} token`, injectMode: 'header' as const }]
        : [],
    },
    operations: [
      {
        opId: 'list_items',
        description: `获取 ${platform} 列表（未配置真实 baseUrl 时返回 mock_fixture）`,
        riskClass: 'read_only' as const,
        requiredPermissions: [`network:${platform}`],
        idempotent: true,
        networkDependency: 'online_optional' as const,
        timeoutMsDefault: timeoutMs,
      },
      {
        opId: 'fetch_latest',
        description: `拉取 ${platform} 最新条目`,
        riskClass: 'read_only' as const,
        requiredPermissions: [`network:${platform}`],
        idempotent: true,
        networkDependency: 'online_optional' as const,
        timeoutMsDefault: timeoutMs,
      },
      {
        opId: 'search',
        description: `在已拉取（或新拉取）的 ${platform} 条目中按关键词检索`,
        riskClass: 'read_only' as const,
        requiredPermissions: [`network:${platform}`],
        idempotent: true,
        networkDependency: 'online_optional' as const,
        timeoutMsDefault: timeoutMs,
      },
    ],
    events: [],
    errorTaxonomy: {
      UPSTREAM_CHANGED: { retryable: false, userActionHint: '上游返回结构变化，等待适配器更新' },
      AUTH_EXPIRED: { retryable: false, userActionHint: '请重新登录或刷新凭据' },
      RATE_LIMITED: { retryable: true, userActionHint: '稍后按退避时间重试' },
      NETWORK_OFFLINE: { retryable: true },
      FORBIDDEN: { retryable: false },
    },
    riskClass: 'read_only' as const,
    networkDependency: 'online_optional' as const,
    deliveryClass: 'official_plugin',
  };

  let lastPulledItems: any[] = [];

  const matchByKeyword = (items: any[], query: string, limit?: number): any[] => {
    const q = query.trim().toLowerCase();
    const filtered = q
      ? items.filter((it) => JSON.stringify(it ?? '').toLowerCase().includes(q))
      : items;
    return filtered.slice(0, Math.max(1, Math.min(100, limit ?? 20)));
  };

  function checkTargetAllowed(
    targetUrl: string,
    needsCredential: boolean,
  ): { ok: true } | { ok: false; code: string; message: string } {
    let u: URL;
    try {
      u = new URL(targetUrl);
    } catch {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'baseUrl 或请求 URL 格式无效' };
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return { ok: false, code: 'INVALID_ARGUMENT', message: '仅允许 http/https 协议的请求目标' };
    }
    if (isMetadataHost(u.hostname)) {
      return { ok: false, code: 'FORBIDDEN', message: '禁止访问云元数据地址' };
    }

    const list = Array.isArray(options.allowedHosts) ? options.allowedHosts.filter((h) => typeof h === 'string' && h.trim()) : [];
    const inAllowedHosts = list.some((h) => hostMatchesRule(u.hostname, h));
    let baseUrlObj: URL | undefined;
    try {
      if (baseUrl) baseUrlObj = new URL(baseUrl);
    } catch {
      baseUrlObj = undefined;
    }
    const sameOriginAsBase = Boolean(baseUrlObj && (baseUrlObj!.protocol === 'http:' || baseUrlObj!.protocol === 'https:') && u.origin === baseUrlObj!.origin);

    if (needsCredential) {
      if (!baseUrlObj && list.length === 0) {
        return {
          ok: false,
          code: 'FORBIDDEN',
          message: '连接器需要注入凭据但未配置 baseUrl 或 allowedHosts 白名单，拒绝携带凭据请求',
        };
      }
      if (!sameOriginAsBase && !inAllowedHosts) {
        return {
          ok: false,
          code: 'FORBIDDEN',
          message: '目标主机不在连接器 baseUrl 同源或 allowedHosts 白名单内，拒绝携带凭据访问',
        };
      }
      if (isNonLoopbackPrivateOrMetadataIp(u.hostname)) {
        return {
          ok: false,
          code: 'FORBIDDEN',
          message: '凭据注入模式下禁止访问非回环私网或链路本地 IP 目标（SSRF 防护）',
        };
      }
      return { ok: true };
    }

    if (list.length > 0 && !inAllowedHosts) {
      return { ok: false, code: 'FORBIDDEN', message: '目标主机不在连接器 allowedHosts 白名单内' };
    }
    return { ok: true };
  }

  function getFixtureItems(): any[] {
    if (options.defaultData !== undefined) {
      return extractItems(options.defaultData);
    }
    if (options.fixtureFile) {
      try {
        const raw = fs.readFileSync(options.fixtureFile, 'utf8');
        return extractItems(JSON.parse(raw));
      } catch {
        // fall through to built-in demo fixtures
      }
    }
    return builtinDemoData(platform);
  }

  const moduleImpl: ConnectorModule = {
    spec,
    listCapabilityDescriptors: () => buildCapabilityDescriptors(spec as any),
    async execute(ctx, opId, input: any): Promise<ConnectorResult> {
      const configuredCredRef =
        typeof options.credentialRef === 'string' && options.credentialRef.trim()
          ? options.credentialRef.trim()
          : undefined;
      if (input && typeof input === 'object' && input.credentialRef !== undefined && input.credentialRef !== null && input.credentialRef !== '') {
        if (typeof input.credentialRef !== 'string' || input.credentialRef !== configuredCredRef) {
          return {
            ok: false,
            error: {
              code: 'PIG_FORBIDDEN',
              retryable: false,
              messageSafe: '未授权 input.credentialRef：只能使用连接器已配置的凭据槽 credentialRef',
            },
          };
        }
      }

      if (opId === 'search') {
        const query = String(input?.query ?? input?.q ?? (typeof input === 'string' ? input : '')).trim();
        const limit = typeof input?.limit === 'number' ? input.limit : 20;
        const canUseCache = lastPulledItems.length > 0 && input?.refresh !== true;
        if (canUseCache) {
          const matched = matchByKeyword(lastPulledItems, query, limit);
          return {
            ok: true,
            output: { items: matched, results: matched, count: matched.length, query, platform, cached: true },
            meta: { sourceMode: 'cache_filter', externalParam, fetchedAt: new Date().toISOString(), untrustedContent: true },
          };
        }
        const sub = await moduleImpl.execute(ctx, 'list_items', { ...(input ?? {}), limit: Math.max(limit, 50) });
        if (!sub.ok) return sub;
        const pool = Array.isArray((sub.output as any)?.items) ? (sub.output as any).items : [];
        lastPulledItems = pool;
        const matched = matchByKeyword(pool, query, limit);
        return {
          ok: true,
          output: { items: matched, results: matched, count: matched.length, query, platform, cached: false },
          meta: { ...(sub.meta ?? {}), externalParam, untrustedContent: true },
        };
      }
      if (opId !== 'list_items' && opId !== 'fetch_latest') {
        return {
          ok: false,
          error: { code: 'OP_NOT_FOUND', retryable: false, messageSafe: `未知校园适配器操作: ${opId}` },
        };
      }

      const credRef = configuredCredRef;
      const vault = options.vault ?? ctx?.vault;
      const credentialWanted = Boolean(credRef);

      if (!baseUrl) {
        if (credentialWanted) {
          return {
            ok: false,
            error: {
              code: 'FORBIDDEN',
              retryable: false,
              messageSafe: '连接器配置了 credentialRef 但未配置 baseUrl 或 allowedHosts 白名单，拒绝注入凭据请求',
            },
          };
        }
        let items = getFixtureItems();
        lastPulledItems = items;
        if (opId === 'fetch_latest') {
          const limit = typeof input?.limit === 'number' ? input.limit : 5;
          items = items.slice(0, limit);
        } else if (typeof input?.limit === 'number') {
          items = items.slice(0, input.limit);
        }
        return {
          ok: true,
          output: {
            items,
            platform,
            mock: true,
            sourceMode: 'mock_fixture',
            note: '本地脱敏演示/fixture 数据，非真实线上数据',
          },
          meta: {
            sourceMode: 'mock_fixture',
            mode: 'mock_fixture',
            externalParam,
            fetchedAt: new Date().toISOString(),
            untrustedContent: true,
          },
        };
      }

      let targetUrl: string;
      try {
        if (typeof input?.url === 'string' && input.url) {
          targetUrl = input.url;
        } else if (typeof input?.path === 'string' && input.path) {
          targetUrl = new URL(input.path, baseUrl).toString();
        } else if (options.endpoints?.[opId]) {
          targetUrl = new URL(options.endpoints[opId]!, baseUrl).toString();
        } else {
          targetUrl = baseUrl;
        }
        void new URL(targetUrl);
      } catch {
        return {
          ok: false,
          error: { code: 'INVALID_ARGUMENT', retryable: false, messageSafe: 'baseUrl 或请求 URL 格式无效' },
        };
      }

      const hostCheck = checkTargetAllowed(targetUrl, credentialWanted);
      if (hostCheck.ok === false) {
        return {
          ok: false,
          error: { code: hostCheck.code, retryable: false, messageSafe: hostCheck.message },
        };
      }

      const headers: Record<string, string> = { Accept: 'application/json' };
      const secretStrings: string[] = [];
      if (credRef && vault && typeof vault.getSecret === 'function') {
        try {
          const secret = await vault.getSecret(credRef);
          const token = extractToken(secret);
          for (const s of buildSecretRedactionSet(secret, token, {})) secretStrings.push(s);
          if (token) {
            if (options.headerName) {
              headers[options.headerName] = token;
            } else if (/^(bearer\s|cookie)/i.test(token)) {
              headers[/^cookie/i.test(token) ? 'Cookie' : 'Authorization'] = token;
            } else {
              headers.Authorization = `Bearer ${token}`;
            }
          }
          for (const s of buildSecretRedactionSet(secret, token, headers)) {
            if (!secretStrings.includes(s)) secretStrings.push(s);
          }
        } catch {
          return {
            ok: false,
            error: { code: 'AUTH_EXPIRED', retryable: false, messageSafe: '凭据引用无法从 Vault 解析' },
          };
        }
      }

      const controller = new AbortController();
      const timeoutTimer = setTimeout(() => controller.abort(), timeoutMs);
      if (ctx?.signal) {
        if (ctx.signal.aborted) controller.abort();
        else ctx.signal.addEventListener('abort', () => controller.abort(), { once: true });
      }

      try {
        const res = await fetch(targetUrl, {
          method: 'GET',
          headers,
          signal: controller.signal,
          redirect: 'error',
        });
        clearTimeout(timeoutTimer);

        if (res.status !== 200) {
          const retryAfterRaw = res.headers.get('retry-after');
          const retryAfterSec = retryAfterRaw ? Number(retryAfterRaw) : undefined;
          const code =
            res.status === 401
              ? 'AUTH_EXPIRED'
              : res.status === 429
                ? 'RATE_LIMITED'
                : 'UPSTREAM_CHANGED';
          return {
            ok: false,
            error: {
              code,
              retryable: res.status === 429 || res.status >= 500,
              ...(Number.isFinite(retryAfterSec) && retryAfterSec !== undefined
                ? { retryAfterMs: retryAfterSec * 1000 }
                : {}),
              messageSafe: redactStringValue(
                code === 'AUTH_EXPIRED'
                  ? '上游认证已失效（401）'
                  : code === 'RATE_LIMITED'
                    ? '上游限流（429）'
                    : `上游接口返回非预期状态码（${res.status}）`,
                secretStrings,
                vault,
              ),
            },
          };
        }

        const text = await res.text();
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          return {
            ok: false,
            error: {
              code: 'UPSTREAM_CHANGED',
              retryable: false,
              messageSafe: redactStringValue('上游响应不是合法 JSON，疑似页面结构变化', secretStrings, vault),
            },
          };
        }

        const redactedParsed = redactValueDeep(parsed, secretStrings, vault);
        const items = extractItems(redactedParsed);
        lastPulledItems = items;
        const safeHeaders = sanitizeResponseHeaders(res.headers, secretStrings, vault);
        return {
          ok: true,
          output: {
            items,
            count: items.length,
            raw: redactedParsed,
            platform,
            headers: safeHeaders,
          },
          meta: {
            sourceMode: 'live_api',
            mode: 'live_api',
            sourceUrl: safeSourceUrl(targetUrl, secretStrings, vault),
            externalParam,
            fetchedAt: new Date().toISOString(),
            untrustedContent: true,
          },
        };
      } catch (err: any) {
        clearTimeout(timeoutTimer);
        return {
          ok: false,
          error: {
            code: 'NETWORK_OFFLINE',
            retryable: true,
            messageSafe: '网络请求失败或超时（NETWORK_OFFLINE）',
          },
        };
      }
    },
  };
  return moduleImpl;
}
