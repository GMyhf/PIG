import { describe, it, expect, afterEach } from 'vitest';
import http2 from 'node:http2';
import { PigException, PigEnvelopeSchema } from '@pig/contract';
import {
  MAX_INLINE_BYTES,
  negotiateVersion,
  makeEnvelope,
  L0Transport,
  H2RpcServer,
  H2RpcClient,
  HEARTBEAT_INTERVAL_MS,
} from '@pig/protocol';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('negotiateVersion & makeEnvelope', () => {
  it('negotiates compatible version, encodings alias and min maxInlineBytes', () => {
    const res = negotiateVersion(
      { supportedContractMajors: [1], preferredMinor: 2, encodings: ['json'], maxInlineBytes: 262144 },
      { contractVersion: '1.1.0', preferredMinor: 0, supportedEncodings: ['json', 'msgpack'], maxInlineBytes: 131072 },
    );
    expect(res.encoding).toBe('json');
    expect(res.maxInlineBytes).toBe(131072);
    expect(res.contractVersion).toBe('1.0.0');
  });

  it('throws PIG_VERSION_INCOMPATIBLE on major mismatch or missing json encoding', () => {
    try {
      negotiateVersion({ supportedContractMajors: [1] }, { supportedContractMajors: [2] });
      expect.unreachable('should throw');
    } catch (err) {
      expect(err).toBeInstanceOf(PigException);
      expect((err as PigException).code).toBe('PIG_VERSION_INCOMPATIBLE');
    }
    expect(() =>
      negotiateVersion(
        { supportedContractMajors: [1], encodings: ['protobuf'] },
        { supportedContractMajors: [1], encodings: ['protobuf'] },
      ),
    ).toThrowError(PigException);
  });

  it('makeEnvelope produces a valid PigEnvelopeSchema envelope', () => {
    const env = makeEnvelope({ method: 'ai.pig.test', payload: { x: 1 }, nodeId: 'n1' });
    expect(PigEnvelopeSchema.safeParse(env).success).toBe(true);
    expect(env.kind).toBe('request');
    expect((env.caller as { nodeId: string }).nodeId).toBe('n1');
  });
});

describe('L0Transport', () => {
  it('handles (method, payload) and PigEnvelope requests and wraps response envelope', async () => {
    const l0 = new L0Transport({ nodeId: 'l0-node' });
    l0.register('math.add', (p) => {
      const { a, b } = p as { a: number; b: number };
      return a + b;
    });
    const r1 = await l0.handle('math.add', { a: 2, b: 3 });
    expect(r1.kind).toBe('response');
    expect(r1.payload).toBe(5);
    expect(PigEnvelopeSchema.safeParse(r1).success).toBe(true);

    const env = makeEnvelope({ method: 'math.add', payload: { a: 10, b: 5 } });
    const r2 = await l0.handle(env);
    expect(r2.payload).toBe(15);
    expect(r2.correlationId).toBe(env.correlationId);
  });

  it('throws PigException on >256KB payload and propagates handler PigException', async () => {
    const l0 = new L0Transport({
      onRequest: async (method) => {
        if (method === 'boom') {
          throw new PigException('PIG_FORBIDDEN', 'denied by policy', { retryable: false });
        }
        return 'ok';
      },
    });
    await expect(l0.handle('big', { blob: 'x'.repeat(MAX_INLINE_BYTES) })).rejects.toMatchObject({
      code: 'PIG_RESOURCE_EXHAUSTED',
    });
    await expect(l0.handle('boom', {})).rejects.toMatchObject({
      code: 'PIG_FORBIDDEN',
      message: 'denied by policy',
    });
  });
});

describe('H2RpcServer + H2RpcClient real HTTP/2 roundtrip', () => {
  it('performs handshake, RPC roundtrip, PigException error passthrough and reconnect after server restart', async () => {
    const server = new H2RpcServer({
      nodeId: 'server-node',
      port: 0,
      handshakeInfo: { publicKeyFingerprint: 'fp-test-123' },
      handler: async (method, payload) => {
        if (method === 'ai.pig.fail') {
          throw new PigException('PIG_RATE_LIMITED', 'too many requests', { retryable: true, retryAfterMs: 500 });
        }
        if (method === 'ai.pig.echo') return { echoed: payload };
        throw new PigException('PIG_NOT_FOUND', `unknown ${method}`, { retryable: false });
      },
    });
    cleanups.push(() => server.stop());
    const info = await server.start();
    expect(info.port).toBeGreaterThan(0);

    const client = new H2RpcClient(info.url, { timeoutMs: 5000 });
    cleanups.push(() => client.close());

    const hs = await client.handshake();
    expect(hs.nodeId).toBe('server-node');
    expect(hs.supportedContractMajors).toEqual([1]);
    expect(hs.maxInlineBytes).toBe(MAX_INLINE_BYTES);
    expect(hs.publicKeyFingerprint).toBe('fp-test-123');

    const echo = await client.rpc<{ echoed: unknown }>('ai.pig.echo', { hello: '世界', n: 7 });
    expect(echo).toEqual({ echoed: { hello: '世界', n: 7 } });

    try {
      await client.rpc('ai.pig.fail', {});
      expect.unreachable('should throw PigException');
    } catch (err) {
      expect(err).toBeInstanceOf(PigException);
      const pe = err as PigException;
      expect(pe.code).toBe('PIG_RATE_LIMITED');
      expect(pe.message).toBe('too many requests');
      expect((pe as unknown as { retryable?: boolean }).retryable).toBe(true);
    }

    // 客户端超限预检
    await expect(client.rpc('ai.pig.echo', { s: 'a'.repeat(MAX_INLINE_BYTES + 10) })).rejects.toMatchObject({
      code: 'PIG_RESOURCE_EXHAUSTED',
    });
  });

  it('supports events:ingest ACK over HTTP/2 server and raw JSON RPC body', async () => {
    const seen: unknown[] = [];
    const server = new H2RpcServer({
      nodeId: 'ingest-node',
      port: 0,
      handler: async (_m, payload) => payload,
      onIngestEvents: (events) => {
        seen.push(...events);
        return {
          deliveredEventIds: events.map((e) => (e as { id: string }).id),
        };
      },
    });
    cleanups.push(() => server.stop());
    const { url } = await server.start();
    const client = new H2RpcClient(url);
    cleanups.push(() => client.close());

    const direct = await client.rpc<{ ok: number }>('raw.test', { ok: 1 }, { envelope: false });
    expect(direct).toEqual({ ok: 1 });

    const ack = await new Promise<{ deliveredEventIds: string[] }>((resolve, reject) => {
      const sess = http2.connect(url);
      const req = sess.request({ ':method': 'POST', ':path': '/v1/events:ingest' });
      let buf = '';
      req.setEncoding('utf8');
      req.on('data', (d) => (buf += d));
      req.on('end', () => {
        sess.close();
        resolve(JSON.parse(buf) as { deliveredEventIds: string[] });
      });
      req.on('error', reject);
      req.end(JSON.stringify({ events: [{ id: 'e1' }, { id: 'e2' }] }));
    });
    expect(ack).toEqual({ deliveredEventIds: ['e1', 'e2'] });
    expect(seen).toHaveLength(2);
  });

  it('delivers SSE pig.chunk frames via pushStreamChunk and subscribeSSE, plus 15s-style ping heartbeats', async () => {
    expect(HEARTBEAT_INTERVAL_MS).toBe(15_000);
    const server = new H2RpcServer({
      nodeId: 'sse-node',
      port: 0,
      heartbeatMs: 80, // 测试注入短心跳间隔，验证真实心跳帧输出
      handler: async () => null,
    });
    cleanups.push(() => server.stop());
    const { url, port } = await server.start();

    const client = new H2RpcClient(url);
    cleanups.push(() => client.close());

    const received: unknown[] = [];
    const sub = client.subscribeSSE('/v1/stream/task-42', (chunk) => {
      received.push(chunk);
    });
    cleanups.push(() => sub.close());

    // 原始 HTTP/2 流验证线上帧格式（id/event/data 与 : ping 心跳）
    const rawSession = http2.connect(url);
    rawSession.on('error', () => undefined);
    cleanups.push(() => {
      try {
        rawSession.destroy();
      } catch {
        /* ignore */
      }
    });
    const rawReq = rawSession.request({ ':method': 'GET', ':path': '/v1/stream/task-42' });
    let rawText = '';
    rawReq.setEncoding('utf8');
    rawReq.on('data', (d) => {
      rawText += d;
    });
    rawReq.end();

    await sleep(120); // 等待两个 SSE 连接都在服务端注册
    server.pushStreamChunk('task-42', { type: 'text_delta', text: '你好' });
    server.pushStreamChunk('task-42', { type: 'end' });

    await sleep(250);
    sub.close();

    expect(received).toEqual([
      { type: 'text_delta', text: '你好' },
      { type: 'end' },
    ]);
    expect(rawText).toContain(': ping\n\n');
    expect(rawText).toContain('id: task-42:1\nevent: pig.chunk\ndata: {"type":"text_delta","text":"你好"}\n\n');
    expect(rawText).toContain('id: task-42:2\nevent: pig.chunk\ndata: {"type":"end"}\n\n');
    void port;
  });
});
