import { connect, constants } from 'node:http2';
import type { ClientHttp2Session, ClientHttp2Stream } from 'node:http2';
import { PigException } from '@pig/contract';
import { MAX_INLINE_BYTES, makeEnvelope } from './version.js';

export interface H2RpcClientOptions {
  timeoutMs?: number;
  nodeId?: string;
}

export interface RpcCallOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  /** 默认 true：包装为 PigEnvelope 发送；false 则直接发送 JSON body。 */
  envelope?: boolean;
}

export interface SseSubscription {
  close: () => void;
  (): void;
}

/**
 * L2 RPC / SSE 客户端：基于 node:http2.connect 会话复用，断开后下次请求自动重连。
 */
export class H2RpcClient {
  private readonly origin: string;
  private readonly basePath: string;
  private readonly timeoutMs: number;
  private readonly nodeId: string;
  private session: ClientHttp2Session | null = null;
  private readonly activeStreams = new Set<ClientHttp2Stream>();
  private closed = false;

  constructor(baseUrl: string, opts?: H2RpcClientOptions) {
    const u = new URL(baseUrl);
    this.origin = u.origin;
    this.basePath = u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, '');
    this.timeoutMs = opts?.timeoutMs ?? 30_000;
    this.nodeId = opts?.nodeId ?? 'h2-client';
  }

  private getSession(): ClientHttp2Session {
    if (this.closed) {
      throw new PigException('PIG_CANCELLED', 'H2RpcClient is closed', { retryable: false });
    }
    if (this.session && !this.session.closed && !this.session.destroyed) {
      return this.session;
    }
    const session = connect(this.origin);
    session.on('error', () => {
      // 防止未捕获 session error 导致进程崩溃；后续请求会自动重建 session
    });
    session.on('close', () => {
      if (this.session === session) this.session = null;
    });
    session.on('goaway', () => {
      if (this.session === session) {
        this.session = null;
      }
    });
    this.session = session;
    return session;
  }

  private request(
    method: string,
    path: string,
    body?: string,
    timeoutMs?: number,
  ): Promise<{ status: number; text: string }> {
    return new Promise((resolve, reject) => {
      let session: ClientHttp2Session;
      try {
        session = this.getSession();
      } catch (err) {
        reject(err);
        return;
      }
      const headers: Record<string, string | number> = {
        [constants.HTTP2_HEADER_METHOD]: method,
        [constants.HTTP2_HEADER_PATH]: this.basePath + path,
        accept: 'application/json',
      };
      if (body !== undefined) {
        headers['content-type'] = 'application/json';
        headers['content-length'] = Buffer.byteLength(body);
      }
      const req = session.request(headers);
      this.activeStreams.add(req);
      let settled = false;
      let status = 0;
      const chunks: Buffer[] = [];

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          req.close(constants.NGHTTP2_CANCEL);
        } catch {
          /* ignore */
        }
        this.activeStreams.delete(req);
        reject(
          new PigException('PIG_TIMEOUT', `RPC request timed out after ${timeoutMs ?? this.timeoutMs}ms`, {
            retryable: true,
          }),
        );
      }, timeoutMs ?? this.timeoutMs);
      timer.unref();

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.activeStreams.delete(req);
        fn();
      };

      req.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      req.on('response', (resHeaders) => {
        status = Number(resHeaders[constants.HTTP2_HEADER_STATUS] ?? 200);
      });
      req.on('end', () => {
        finish(() =>
          resolve({ status: status || 200, text: Buffer.concat(chunks).toString('utf8') }),
        );
      });
      req.on('error', (err) => {
        finish(() =>
          reject(
            new PigException('PIG_UPSTREAM_ERROR', `HTTP/2 request failed: ${(err as Error).message}`, {
              retryable: true,
              cause: err,
            }),
          ),
        );
      });

      if (body !== undefined) req.write(body);
      req.end();
    });
  }

  async handshake(): Promise<Record<string, unknown>> {
    const res = await this.request('GET', '/v1/handshake');
    const body = JSON.parse(res.text || '{}') as Record<string, unknown>;
    return body;
  }

  async rpc<T = unknown>(
    method: string,
    payload: unknown,
    opts?: RpcCallOptions,
  ): Promise<T> {
    const jsonSize = Buffer.byteLength(JSON.stringify(payload === undefined ? null : payload), 'utf8');
    if (jsonSize > MAX_INLINE_BYTES) {
      throw new PigException(
        'PIG_RESOURCE_EXHAUSTED',
        `Inline payload ${jsonSize} bytes exceeds MAX_INLINE_BYTES (${MAX_INLINE_BYTES}); use Data Core ObjectRef`,
        { retryable: false },
      );
    }
    const bodyObj =
      opts?.envelope === false
        ? payload
        : makeEnvelope({
            kind: 'request',
            method,
            payload,
            caller: { nodeId: this.nodeId },
            ...(opts?.timeoutMs ? { deadlineMs: Date.now() + opts.timeoutMs } : {}),
          });
    const res = await this.request(
      'POST',
      `/v1/rpc/${encodeURIComponent(method)}`,
      JSON.stringify(bodyObj ?? null),
      opts?.timeoutMs,
    );

    let parsed: unknown;
    try {
      parsed = res.text.length > 0 ? JSON.parse(res.text) : {};
    } catch {
      throw new PigException('PIG_INTERNAL', `Invalid JSON from RPC server (HTTP ${res.status})`, {
        retryable: false,
      });
    }

    if (parsed !== null && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>;
      if (obj.ok === false) {
        const e = (obj.error ?? {}) as Record<string, unknown>;
        throw new PigException(
          typeof e.code === 'string' ? e.code : 'PIG_INTERNAL',
          typeof e.message === 'string' ? e.message : 'Remote RPC failed',
          {
            retryable: Boolean(e.retryable),
            ...(typeof e.retryAfterMs === 'number' ? { retryAfterMs: e.retryAfterMs } : {}),
            ...(typeof e.detailsRef === 'string' ? { detailsRef: e.detailsRef } : {}),
            ...(e.details !== undefined && typeof e.details === 'object' ? { details: e.details as Record<string, unknown> } : {}),
            ...(Array.isArray(e.fieldViolations)
              ? { fieldViolations: e.fieldViolations as never }
              : {}),
          },
        );
      }
      if (obj.ok === true) {
        return obj.result as T;
      }
      if (obj.kind === 'response' && 'payload' in obj) {
        return obj.payload as T;
      }
    }
    if (res.status >= 400) {
      throw new PigException('PIG_INTERNAL', `HTTP ${res.status} error from RPC server`, {
        retryable: false,
      });
    }
    return parsed as T;
  }

  /**
   * 订阅 SSE 流：仅对含 `data:` 的帧回调 JSON 解析结果；心跳注释帧（`: ping`）不会触发 onChunk。
   * `path` 以 `/` 开头时直接使用（如 `/v1/stream/task-1`）；否则视为 streamId 拼接 `/v1/stream/<id>`。
   */
  subscribeSSE(
    path: string,
    onChunk: (data: unknown) => void,
    onError?: (err: unknown) => void,
  ): SseSubscription {
    const reqPath = path.startsWith('/') ? path : `/v1/stream/${encodeURIComponent(path)}`;
    let stream: ClientHttp2Stream | null = null;
    let stopped = false;

    try {
      const session = this.getSession();
      stream = session.request({
        [constants.HTTP2_HEADER_METHOD]: 'GET',
        [constants.HTTP2_HEADER_PATH]: this.basePath + reqPath,
        accept: 'text/event-stream',
      });
      this.activeStreams.add(stream);
      const s = stream;
      let buffer = '';

      s.on('response', (headers) => {
        const status = Number(headers[constants.HTTP2_HEADER_STATUS] ?? 200);
        if (status >= 400) {
          onError?.(new PigException('PIG_UPSTREAM_ERROR', `SSE HTTP status ${status}`, { retryable: true }));
        }
      });
      s.setEncoding('utf8');
      s.on('data', (chunk: string) => {
        if (stopped) return;
        buffer += chunk.replace(/\r\n/g, '\n');
        let idx: number;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const dataLines: string[] = [];
          for (const line of block.split('\n')) {
            if (line.startsWith(':') || line.trim() === '') continue;
            if (line.startsWith('data:')) {
              const value = line.slice(5);
              dataLines.push(value.startsWith(' ') ? value.slice(1) : value);
            }
          }
          if (dataLines.length > 0) {
            const raw = dataLines.join('\n');
            let parsed: unknown = raw;
            try {
              parsed = JSON.parse(raw);
            } catch {
              /* 非 JSON 帧保留字符串 */
            }
            try {
              onChunk(parsed);
            } catch (err) {
              onError?.(err);
            }
          }
        }
      });
      s.on('error', (err) => {
        if (!stopped) onError?.(err);
      });
      s.on('close', () => {
        this.activeStreams.delete(s);
      });
      s.end();
    } catch (err) {
      queueMicrotask(() => onError?.(err));
    }

    const closeFn = (() => {
      stopped = true;
      if (stream) {
        this.activeStreams.delete(stream);
        try {
          stream.close(constants.NGHTTP2_CANCEL);
        } catch {
          try {
            stream.destroy();
          } catch {
            /* ignore */
          }
        }
      }
    }) as SseSubscription;
    closeFn.close = closeFn;
    return closeFn;
  }

  close(): void {
    this.closed = true;
    for (const s of this.activeStreams) {
      try {
        s.destroy();
      } catch {
        /* ignore */
      }
    }
    this.activeStreams.clear();
    if (this.session) {
      try {
        this.session.destroy();
      } catch {
        /* ignore */
      }
      this.session = null;
    }
  }
}
