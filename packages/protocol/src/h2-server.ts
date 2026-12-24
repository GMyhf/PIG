import { createServer } from 'node:http2';
import type {
  Http2Server,
  Http2ServerRequest,
  Http2ServerResponse,
  Http2Session,
} from 'node:http2';
import { PigException, toPigException } from '@pig/contract';
import { MAX_INLINE_BYTES, makeEnvelope } from './version.js';

export const HEARTBEAT_INTERVAL_MS = 15_000;
const MAX_BODY_BYTES = 16 * 1024 * 1024;

export interface H2RpcServerOptions {
  nodeId?: string;
  host?: string;
  port?: number;
  handler: (method: string, payload: unknown, envelope?: unknown) => Promise<unknown> | unknown;
  handshakeInfo?: Record<string, unknown>;
  onIngestEvents?: (
    events: unknown[],
  ) => { deliveredEventIds: string[] } | Promise<{ deliveredEventIds: string[] }>;
  /** 心跳间隔（默认 15000ms；测试可注入更短间隔验证真实心跳帧）。 */
  heartbeatMs?: number;
}

interface SseClient {
  streamId: string;
  res: { write: (s: string) => boolean; end: () => void; writeHead: (code: number, h: Record<string, string>) => unknown };
  lastSeq: number;
}

/**
 * HTTP 状态码映射（PigError.code → HTTP status）。
 */
export function httpStatusForPigCode(code: string): number {
  switch (code) {
    case 'PIG_INVALID_ARGUMENT':
    case 'PIG_SCHEMA_MISMATCH':
      return 400;
    case 'PIG_UNAUTHENTICATED':
      return 401;
    case 'PIG_FORBIDDEN':
      return 403;
    case 'PIG_NOT_FOUND':
      return 404;
    case 'PIG_PRECONDITION_FAILED':
    case 'PIG_CONFLICT':
    case 'PIG_LEASE_LOST':
    case 'PIG_VERSION_INCOMPATIBLE':
    case 'PIG_RESYNC_REQUIRED':
      return 409;
    case 'PIG_RESOURCE_EXHAUSTED':
      return 413;
    case 'PIG_RATE_LIMITED':
      return 429;
    case 'PIG_CANCELLED':
      return 499;
    case 'PIG_TIMEOUT':
      return 504;
    case 'PIG_CAPABILITY_UNAVAILABLE':
    case 'PIG_UPSTREAM_ERROR':
    case 'PIG_ENERGY_CONSTRAINT':
      return 503;
    default:
      return 500;
  }
}

/**
 * L2 RPC + 事件接收 + SSE 服务端（基于 node:http2 明文 h2c，兼容 allowHTTP1 便于 fetch/curl 调试）。
 *
 * 统一 RPC 约定：
 *  - POST /v1/rpc/<method> 请求体支持 PigEnvelope（取 .payload 为载荷并校验 256KB 内联上限）或直接 JSON body。
 *  - 成功：HTTP 200 `{ ok: true, result }`
 *  - 失败：对应 HTTP 状态码 `{ ok: false, error: PigError }`（H2RpcClient 据此还原 PigException）。
 */
export class H2RpcServer {
  readonly nodeId: string;
  readonly host: string;
  private readonly portOpt: number;
  private readonly handler: H2RpcServerOptions['handler'];
  private readonly handshakeInfo: Record<string, unknown>;
  private readonly onIngestEvents?: H2RpcServerOptions['onIngestEvents'];
  private readonly heartbeatMs: number;

  private server?: Http2Server;
  private heartbeatTimer?: NodeJS.Timeout;
  private readonly sessions = new Set<Http2Session>();
  private readonly sseClients = new Map<string, Set<SseClient>>();
  private readonly streamSeq = new Map<string, number>();
  private readonly streamHistory = new Map<string, Array<{ seq: number; frame: string }>>();
  private startPromise?: Promise<{ host: string; port: number; url: string }>;

  constructor(opts: H2RpcServerOptions) {
    this.nodeId = opts.nodeId ?? `node-${Math.random().toString(36).slice(2, 10)}`;
    this.host = opts.host ?? '127.0.0.1';
    this.portOpt = opts.port ?? 0;
    this.handler = opts.handler;
    this.handshakeInfo = opts.handshakeInfo ?? {};
    this.onIngestEvents = opts.onIngestEvents;
    this.heartbeatMs = opts.heartbeatMs ?? HEARTBEAT_INTERVAL_MS;
  }

  async start(): Promise<{ host: string; port: number; url: string }> {
    if (this.startPromise) return this.startPromise;
    this.startPromise = new Promise((resolve, reject) => {
      const server = createServer((req, res) => {
        void this.onRequest(req, res).catch((err) => {
          const pe = toPigException(err);
          if (!res.headersSent) {
            this.writeJson(res, httpStatusForPigCode(pe.code), {
              ok: false,
              error: this.toErrorJson(pe),
            });
          } else {
            try {
              res.end();
            } catch {
              /* ignore */
            }
          }
        });
      });
      this.server = server;
      server.on('session', (session) => {
        this.sessions.add(session);
        session.on('close', () => this.sessions.delete(session));
        session.on('error', () => undefined);
      });
      server.on('sessionError', () => undefined);
      server.on('streamError', () => undefined);
      server.on('error', (err) => {
        if (this.startPromise) reject(err);
      });

      this.heartbeatTimer = setInterval(() => {
        for (const set of this.sseClients.values()) {
          for (const client of set) {
            try {
              client.res.write(': ping\n\n');
            } catch {
              /* ignore broken pipe */
            }
          }
        }
      }, this.heartbeatMs);
      this.heartbeatTimer.unref();

      server.listen(this.portOpt, this.host, () => {
        const addr = server.address();
        const port = typeof addr === 'object' && addr !== null ? addr.port : this.portOpt;
        resolve({ host: this.host, port, url: `http://${this.host}:${port}` });
      });
    });
    return this.startPromise;
  }

  async stop(): Promise<void> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    for (const set of this.sseClients.values()) {
      for (const client of set) {
        try {
          client.res.end();
        } catch {
          /* ignore */
        }
      }
    }
    this.sseClients.clear();

    const server = this.server;
    if (!server) return;
    const closed = new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    // 主动关闭所有 SSE/长连接会话，避免 server.close 等待挂起
    for (const session of this.sessions) {
      try {
        session.destroy();
      } catch {
        /* ignore */
      }
    }
    this.sessions.clear();
    try {
      (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    } catch {
      /* ignore */
    }
    await closed;
    this.server = undefined;
    this.startPromise = undefined;
  }

  /**
   * 打开一个 SSE 流并加入 streamId 广播组；每 15s（可配置）发送 `: ping\n\n` 心跳。
   */
  openSseStream(
    streamId: string,
    req: { on: (ev: string, cb: () => void) => unknown; url?: string },
    res: { write: (s: string) => boolean; end: () => void; writeHead: (code: number, h: Record<string, string>) => unknown },
  ): void {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
    });
    // 立即写一条注释帧确保响应头立刻下发
    res.write(': connected\n\n');

    let lastSeq = 0;
    try {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      const rawLast = u.searchParams.get('lastSeq');
      if (rawLast !== null && rawLast !== '') lastSeq = Number(rawLast) || 0;
    } catch {
      /* ignore */
    }

    const client: SseClient = { streamId, res, lastSeq };
    let set = this.sseClients.get(streamId);
    if (!set) {
      set = new Set();
      this.sseClients.set(streamId, set);
    }
    set.add(client);

    // 断线重连补推历史缓冲
    const history = this.streamHistory.get(streamId) ?? [];
    for (const item of history) {
      if (item.seq > lastSeq) {
        res.write(item.frame);
        client.lastSeq = item.seq;
      }
    }

    const cleanup = () => {
      const current = this.sseClients.get(streamId);
      current?.delete(client);
      if (current && current.size === 0) this.sseClients.delete(streamId);
    };
    req.on('close', cleanup);
    (res as unknown as { on?: (ev: string, cb: () => void) => void }).on?.('close', cleanup);
  }

  /**
   * 向指定 streamId 的所有活跃 SSE 客户端广播 pig.chunk 帧。
   * 帧格式：`id: <streamId>:<chunkSeq>\nevent: pig.chunk\ndata: {...}\n\n`
   */
  pushStreamChunk(streamId: string, chunk: unknown): void {
    const seq = (this.streamSeq.get(streamId) ?? 0) + 1;
    this.streamSeq.set(streamId, seq);
    const data = JSON.stringify(chunk === undefined ? null : chunk);
    const frame = `id: ${streamId}:${seq}\nevent: pig.chunk\ndata: ${data}\n\n`;

    let history = this.streamHistory.get(streamId);
    if (!history) {
      history = [];
      this.streamHistory.set(streamId, history);
    }
    history.push({ seq, frame });
    if (history.length > 2000) history.shift();

    const set = this.sseClients.get(streamId);
    if (!set) return;
    for (const client of set) {
      try {
        client.res.write(frame);
        client.lastSeq = seq;
      } catch {
        /* ignore broken pipe */
      }
    }
  }

  private writeJson(
    res: { writeHead: (code: number, h: Record<string, string>) => unknown; end: (body: string) => unknown },
    status: number,
    body: unknown,
  ): void {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  }

  private toErrorJson(pe: PigException): Record<string, unknown> {
    const err = pe as PigException & { toPigError?: () => Record<string, unknown> };
    if (typeof err.toPigError === 'function') return err.toPigError();
    return {
      code: pe.code,
      message: pe.message,
      retryable: Boolean((pe as unknown as { retryable?: boolean }).retryable),
    };
  }

  private readBody(req: { on: (ev: string, cb: (arg?: any) => void) => unknown }): Promise<{ text: string; tooLarge: boolean }> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let tooLarge = false;
      req.on('data', (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buf.length;
        if (size > MAX_BODY_BYTES) {
          tooLarge = true;
        } else if (!tooLarge) {
          chunks.push(buf);
        }
      });
      req.on('end', () => resolve({ text: Buffer.concat(chunks).toString('utf8'), tooLarge }));
      req.on('error', reject);
    });
  }

  private async onRequest(
    req: Http2ServerRequest,
    res: Http2ServerResponse,
  ): Promise<void> {
    const method = req.method ?? 'GET';
    const rawUrl = req.url ?? '/';
    const url = new URL(rawUrl, 'http://127.0.0.1');
    const pathname = url.pathname;

    if (method === 'GET' && pathname === '/v1/handshake') {
      this.writeJson(res, 200, {
        nodeId: this.nodeId,
        supportedContractMajors: [1],
        preferredMinor: 0,
        encodings: ['json'],
        maxInlineBytes: MAX_INLINE_BYTES,
        timestamp: new Date().toISOString(),
        ...this.handshakeInfo,
      });
      return;
    }

    if (method === 'GET' && pathname.startsWith('/v1/stream/')) {
      const streamId = decodeURIComponent(pathname.slice('/v1/stream/'.length));
      this.openSseStream(streamId, req, res);
      return;
    }

    if (method === 'POST' && pathname === '/v1/events:ingest') {
      const { text, tooLarge } = await this.readBody(req);
      if (tooLarge) {
        const pe = new PigException('PIG_RESOURCE_EXHAUSTED', 'Request body exceeds 16MB hard limit', {
          retryable: false,
        });
        this.writeJson(res, httpStatusForPigCode(pe.code), { ok: false, error: this.toErrorJson(pe) });
        return;
      }
      let body: { events?: unknown };
      try {
        body = JSON.parse(text || '{}') as { events?: unknown };
      } catch {
        const pe = new PigException('PIG_INVALID_ARGUMENT', 'Invalid JSON body', { retryable: false });
        this.writeJson(res, 400, { ok: false, error: this.toErrorJson(pe) });
        return;
      }
      if (!Array.isArray(body.events)) {
        const pe = new PigException('PIG_INVALID_ARGUMENT', 'Expected { events: unknown[] }', {
          retryable: false,
        });
        this.writeJson(res, 400, { ok: false, error: this.toErrorJson(pe) });
        return;
      }
      try {
        const ack = this.onIngestEvents
          ? await this.onIngestEvents(body.events)
          : { deliveredEventIds: body.events.map((e) => (e as { id?: string })?.id).filter((x): x is string => typeof x === 'string') };
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(ack));
      } catch (err) {
        const pe = toPigException(err);
        this.writeJson(res, httpStatusForPigCode(pe.code), { ok: false, error: this.toErrorJson(pe) });
      }
      return;
    }

    if (method === 'POST' && pathname.startsWith('/v1/rpc/')) {
      const rpcMethod = decodeURIComponent(pathname.slice('/v1/rpc/'.length));
      const { text, tooLarge } = await this.readBody(req);
      if (tooLarge) {
        const pe = new PigException('PIG_RESOURCE_EXHAUSTED', 'Request body exceeds 16MB hard limit', {
          retryable: false,
        });
        this.writeJson(res, httpStatusForPigCode(pe.code), { ok: false, error: this.toErrorJson(pe) });
        return;
      }
      let parsed: unknown;
      try {
        parsed = text.length > 0 ? JSON.parse(text) : {};
      } catch {
        const pe = new PigException('PIG_INVALID_ARGUMENT', 'Invalid JSON request body', {
          retryable: false,
        });
        this.writeJson(res, 400, { ok: false, error: this.toErrorJson(pe) });
        return;
      }

      let payload: unknown;
      let envelope: unknown;
      if (
        parsed !== null &&
        typeof parsed === 'object' &&
        'payload' in (parsed as Record<string, unknown>) &&
        ('kind' in (parsed as Record<string, unknown>) ||
          'messageId' in (parsed as Record<string, unknown>) ||
          'contractVersion' in (parsed as Record<string, unknown>))
      ) {
        envelope = parsed;
        payload = (parsed as Record<string, unknown>).payload;
      } else {
        payload = parsed;
        envelope = makeEnvelope({ method: rpcMethod, payload });
      }

      try {
        if (Buffer.byteLength(JSON.stringify(payload === undefined ? null : payload), 'utf8') > MAX_INLINE_BYTES) {
          throw new PigException(
            'PIG_RESOURCE_EXHAUSTED',
            `Inline payload exceeds MAX_INLINE_BYTES (${MAX_INLINE_BYTES}); use Data Core ObjectRef`,
            { retryable: false },
          );
        }
        const result = await this.handler(rpcMethod, payload, envelope);
        this.writeJson(res, 200, { ok: true, result });
      } catch (err) {
        const pe = toPigException(err);
        this.writeJson(res, httpStatusForPigCode(pe.code), {
          ok: false,
          error: this.toErrorJson(pe),
        });
      }
      return;
    }

    this.writeJson(res, 404, {
      ok: false,
      error: { code: 'PIG_NOT_FOUND', message: `No route for ${method} ${pathname}`, retryable: false },
    });
  }
}
