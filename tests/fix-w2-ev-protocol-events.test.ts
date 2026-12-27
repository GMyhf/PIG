import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import http2 from 'node:http2';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { SqliteDb } from '@pig/storage';
import { EventBus, CloudEventSchema } from '@pig/events';
import type { CloudEvent } from '@pig/events';
import { H2RpcServer, H2RpcClient, MAX_INLINE_BYTES } from '@pig/protocol';
import { PigException } from '@pig/contract';

const cleanups: Array<() => Promise<void> | void> = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    try {
      await cleanups.pop()!();
    } catch {
      /* ignore cleanup errors */
    }
  }
  while (tempDirs.length > 0) {
    try {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

function makeDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-w2ev-'));
  tempDirs.push(dir);
  const db = new SqliteDb(path.join(dir, 'runtime.db'));
  cleanups.push(() => {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  });
  return db;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean, timeoutMs = 4000, label = 'condition'): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor timeout: ${label}`);
    await sleep(15);
  }
}

function makeEvent(id: string, seq: number, source = 'src-seq', type = 'ai.pig.test'): CloudEvent {
  return CloudEventSchema.parse({
    specversion: '1.0',
    id,
    source,
    sequence: seq,
    type,
    time: new Date().toISOString(),
    data: { seq },
  });
}

function getLanIpv4(): string | undefined {
  for (const infos of Object.values(os.networkInterfaces())) {
    for (const item of infos ?? []) {
      if (!item.internal && item.family === 'IPv4') return item.address;
    }
  }
  return undefined;
}

describe('W2-EV EventBus Inbox / withInboxTx / DLQ / Outbox / sequence gaps', () => {
  it('does not claim completed Inbox on handler failure; retries to success once and recovers pending after restart', async () => {
    const db = makeDb();
    const bus1 = new EventBus({ db, nodeId: 'n1', inboxRetryBaseMs: 25, inboxMaxAttempts: 3 });
    let flakyCalls = 0;
    const effects: string[] = [];
    bus1.subscribe('biz.flaky', (e) => {
      flakyCalls++;
      if (flakyCalls < 3) throw new Error('transient failure');
      effects.push(`effect:${e.id}`);
    }, { consumerId: 'biz-consumer' });

    const ev1 = bus1.publish({ type: 'biz.flaky', source: 'local-src', data: { x: 1 } });
    await waitFor(() => effects.length === 1, 3000, 'flaky retry success');
    expect(flakyCalls).toBe(3);
    expect(effects).toEqual([`effect:${ev1.id}`]);
    // 已 delivered 再重投不再执行
    await bus1.retryInbox('biz-consumer', ev1.id);
    expect(effects).toHaveLength(1);

    // 模拟 handler 执行中崩溃：handler 永不返回，Inbox 仅 pending，不视为 delivered
    const hanging = new Promise<void>(() => undefined);
    bus1.subscribe('biz.hang', () => hanging, { consumerId: 'crash-consumer' });
    const ev2 = bus1.publish({ type: 'biz.hang', source: 'local-src', data: {} });
    await waitFor(() => bus1.getInboxRowStatus('crash-consumer', ev2.id)?.status === 'pending');
    expect(bus1.getInboxRowStatus('crash-consumer', ev2.id)?.status).not.toBe('delivered');
    bus1.close();

    // 重启后新 EventBus 实例重新订阅同 consumerId，recoverPendingDeliveries 重新派发
    const recoveredEffects: string[] = [];
    const bus2 = new EventBus({ db, nodeId: 'n1' });
    cleanups.push(() => bus2.close());
    bus2.subscribe('biz.hang', (e) => {
      recoveredEffects.push(e.id);
    }, { consumerId: 'crash-consumer' });
    const n = await bus2.recoverPendingDeliveries();
    expect(n).toBe(1);
    expect(recoveredEffects).toEqual([ev2.id]);
    expect(bus2.getInboxRowStatus('crash-consumer', ev2.id)?.status).toBe('delivered');
  });

  it('sends poison local handler to DLQ after configured attempts, listDlq & replayDlq redeliver and clear DLQ', async () => {
    const db = makeDb();
    const bus = new EventBus({ db, nodeId: 'n-dlq', inboxRetryBaseMs: 15, inboxMaxAttempts: 3 });
    cleanups.push(() => bus.close());
    let shouldFail = true;
    const delivered: string[] = [];
    bus.subscribe('dlq.topic', (e) => {
      if (shouldFail) throw new Error('poison business error');
      delivered.push(e.id);
    }, { consumerId: 'poison-consumer' });

    const ev = bus.publish({ type: 'dlq.topic', source: 's', data: {} });
    await waitFor(() => bus.getInboxRowStatus('poison-consumer', ev.id)?.status === 'dlq', 3000);
    expect(bus.getDlqCount()).toBe(1);
    const list = bus.listDlq({ origin: 'inbox' });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ origin: 'inbox', eventId: ev.id, consumerId: 'poison-consumer', attempts: 3 });

    shouldFail = false;
    const replay = await bus.replayDlq(list[0]!.id);
    expect(replay.replayed).toBe(1);
    expect(replay.delivered).toBe(1);
    expect(delivered).toEqual([ev.id]);
    expect(bus.listDlq()).toHaveLength(0);
    expect(bus.getInboxRowStatus('poison-consumer', ev.id)?.status).toBe('delivered');
  });

  it('never ACKs failed onIngest; Outbox sender retries via HTTP until receiver business succeeds', async () => {
    const dbRx = makeDb();
    const dbTx = makeDb();
    let shouldFail = true;
    let ingestAttempts = 0;
    const busRx = new EventBus({
      db: dbRx,
      nodeId: 'rx',
      onIngest: (e) => {
        ingestAttempts++;
        if (shouldFail) throw new Error('DB write failed');
        void e;
      },
    });
    cleanups.push(() => busRx.close());

    const ev = CloudEventSchema.parse({
      id: 'evt-no-fake-ack', source: 'tx', type: 'ai.pig.sync', time: new Date().toISOString(), data: { v: 1 },
    });
    const failSync = busRx.ingestRemote([ev], 'external-consumer-A') as { ok: boolean; deliveredEventIds: string[] };
    expect(failSync.ok).toBe(false);
    expect(failSync.deliveredEventIds).toEqual([]);
    // 即使换 consumerId 也不会误 ACK 未成功的业务（因为 onIngest 未完成，且内部固定 ingress 键未 delivered）
    const failRotate = busRx.ingestRemote([ev], 'rotated-consumer-B') as { ok: boolean; deliveredEventIds: string[] };
    expect(failRotate.deliveredEventIds).toEqual([]);

    // 异步 onIngest 拒绝同样不 ACK
    busRx.onIngest = async () => {
      throw new Error('async fail');
    };
    const asyncFail = await busRx.ingestRemoteAsync([makeEvent('evt-async-fail', 99, 'other-src')]);
    expect(asyncFail.ok).toBe(false);
    expect(asyncFail.deliveredEventIds).toEqual([]);

    // 真实 HTTP /v1/events:ingest 包装：非 ok 返回 503
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', async () => {
        const body = JSON.parse(raw || '{}');
        const out = await busRx.ingestRemoteAsync(body.events ?? [], 'http-authed-peer');
        res.writeHead(out.ok ? 200 : 503, { 'content-type': 'application/json' });
        res.end(JSON.stringify(out));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    busRx.onIngest = (e) => {
      ingestAttempts++;
      if (shouldFail) throw new Error('still failing');
      void e;
    };
    const busTx = new EventBus({ db: dbTx, nodeId: 'tx', outboxTimeoutMs: 1000 });
    cleanups.push(() => busTx.close());
    const outEv = busTx.publish({ type: 'ai.pig.sync', source: 'tx' }, { targetUrl: url });
    const r1 = await busTx.flushOutbox();
    expect(r1.delivered).toBe(0);
    expect(r1.failed).toBe(1);
    expect(busTx.getOutboxRow(outEv.id)?.status).toBe('pending');

    // 修改退避到期并恢复接收端业务 -> 发送端 Outbox 重投成功
    shouldFail = false;
    dbTx.raw.prepare('UPDATE event_outbox SET next_attempt_at = 0 WHERE event_id = ?').run(outEv.id);
    const r2 = await busTx.flushOutbox();
    expect(r2.delivered).toBe(1);
    expect(busTx.getOutboxRow(outEv.id)?.status).toBe('delivered');
    expect(ingestAttempts).toBeGreaterThanOrEqual(2);
  });

  it('dedups by sub.consumerId even when external consumerId rotates, and does not run handler twice', async () => {
    const db = makeDb();
    const bus = new EventBus({ db, nodeId: 'rx-dedup' });
    cleanups.push(() => bus.close());
    const calls: string[] = [];
    bus.subscribe('ai.pig.memory.updated', (e) => {
      calls.push(e.id);
    }, { consumerId: 'stable-sub-consumer' });

    const ev = makeEvent('evt-rotate-dedup', 1, 'remote-A', 'ai.pig.memory.updated');
    const r1 = await bus.ingestRemoteAsync([ev], 'attacker-consumer-1');
    const r2 = await bus.ingestRemoteAsync([ev], 'attacker-consumer-2');
    expect(r1.ok && r2.ok).toBe(true);
    expect(r2.deliveredEventIds).toEqual([ev.id]); // 已消费事件仍幂等 ACK
    expect(calls).toEqual([ev.id]); // 恰好一次业务调用，无 onIngest/dispatchLocal 双重执行
  });

  it('withInboxTx commits business write and Inbox together, rolls back on error; publish defers until outer commit', async () => {
    const db = makeDb();
    db.raw.exec('CREATE TABLE IF NOT EXISTS biz_effects (id TEXT PRIMARY KEY, val TEXT NOT NULL)');
    const bus = new EventBus({ db, nodeId: 'tx-bus', inboxRetryBaseMs: 20 });
    cleanups.push(() => bus.close());

    let failFirst = true;
    const handled: string[] = [];
    bus.subscribe('biz.atomic', (e) => {
      bus.withInboxTx('tx-sub', e.id, () => {
        db.raw.prepare('INSERT INTO biz_effects(id, val) VALUES (?, ?)').run(e.id, 'v1');
        if (failFirst) throw new Error('force rollback after business write');
      });
      handled.push(e.id);
    }, { consumerId: 'tx-sub' });

    const ev = bus.publish({ type: 'biz.atomic', source: 'local-tx' });
    await waitFor(() => bus.getInboxRowStatus('tx-sub', ev.id)?.status === 'failed');
    // 第一次失败回滚了业务写，效果表必须 0 行（而非重复行）
    expect((db.raw.prepare('SELECT COUNT(*) AS c FROM biz_effects WHERE id = ?').get(ev.id) as { c: number }).c).toBe(0);
    expect(handled).toHaveLength(0);

    failFirst = false;
    await bus.retryInbox('tx-sub', ev.id);
    expect(handled).toEqual([ev.id]);
    expect((db.raw.prepare('SELECT COUNT(*) AS c FROM biz_effects WHERE id = ?').get(ev.id) as { c: number }).c).toBe(1);
    expect(bus.getInboxRowStatus('tx-sub', ev.id)?.status).toBe('delivered');

    // 手动外层事务未提交时本地订阅不得派发；回滚后事件彻底不派发
    const deferredSeen: string[] = [];
    bus.subscribe('biz.outertx', (e) => {
      deferredSeen.push(e.id);
    }, { consumerId: 'outer-sub' });
    db.raw.exec('BEGIN');
    const evCommit = bus.publish({ type: 'biz.outertx', source: 'outer-src' });
    await sleep(30); // 若错误使用 queueMicrotask，这里早已派发
    expect(deferredSeen).toHaveLength(0);
    db.raw.exec('COMMIT');
    await waitFor(() => deferredSeen.includes(evCommit.id), 1000);
    // 回滚一个单独外层事务
    db.raw.exec('BEGIN');
    bus.publish({ type: 'biz.outertx', id: 'ev-rollback-only', source: 'outer-src-2' });
    db.raw.exec('ROLLBACK');
    await sleep(60);
    expect(deferredSeen).toEqual([evCommit.id]);
  });

  it('aborts hung Outbox fetch via timeout and releases single-flight lock, attaching signed headers', async () => {
    const db = makeDb();
    let fetchCalls = 0;
    let sawSignature = 0;
    let firstSignal: AbortSignal | undefined;
    const fakeFetch: typeof fetch = (async (_url: unknown, init?: RequestInit) => {
      fetchCalls++;
      const headers = new Headers(init?.headers);
      if (headers.get('x-test-sig') === 'signed-ok') sawSignature++;
      if (fetchCalls === 1) {
        firstSignal = init?.signal as AbortSignal;
        // 故意忽略 signal 挂起，测试总线必须靠 race timeout 释放
        return new Promise<Response>(() => undefined);
      }
      const body = JSON.parse(String(init?.body)) as { events: CloudEvent[] };
      return new Response(JSON.stringify({ deliveredEventIds: body.events.map((e) => e.id) }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const bus = new EventBus({
      db,
      fetchFn: fakeFetch,
      nodeId: 'ob-timeout',
      outboxTimeoutMs: 60,
      getRequestHeaders: (url, bodyObj) => {
        expect(url).toContain('/v1/events:ingest');
        expect((bodyObj as { events: unknown[] }).events.length).toBeGreaterThan(0);
        return { 'x-test-sig': 'signed-ok' };
      },
    });
    cleanups.push(() => bus.close());

    const ev = bus.publish({ type: 't.remote', source: 's' }, { targetUrl: 'http://peer-hang.test' });
    bus.startAutoFlush({ intervalMs: 30 });
    // 第一次超时后手动提前到期，让下一轮单飞立即重试
    const poke = setInterval(() => {
      db.raw.prepare(`UPDATE event_outbox SET next_attempt_at = 0 WHERE status = 'pending'`).run();
    }, 40);
    cleanups.push(() => clearInterval(poke));

    await waitFor(() => bus.getOutboxRow(ev.id)?.status === 'delivered', 4000, 'outbox delivered after timeout');
    bus.stopAutoFlush();
    expect(fetchCalls).toBeGreaterThanOrEqual(2);
    expect(sawSignature).toBeGreaterThanOrEqual(2);
    expect(firstSignal?.aborted).toBe(true);
  });

  it('moves 401 Outbox responses to backoff then DLQ, supports Outbox DLQ replay', async () => {
    const db = makeDb();
    let rejectAll = true;
    const fakeFetch: typeof fetch = (async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { events: CloudEvent[] };
      if (rejectAll) return new Response('unauthorized', { status: 401 });
      return new Response(JSON.stringify({ deliveredEventIds: body.events.map((e) => e.id) }), { status: 200 });
    }) as typeof fetch;
    const bus = new EventBus({ db, fetchFn: fakeFetch, maxOutboxAttempts: 2 });
    cleanups.push(() => bus.close());
    const ev = bus.publish({ type: 't.auth', source: 's' }, { targetUrl: 'http://peer-auth.test' });
    await bus.flushOutbox();
    expect(bus.getOutboxRow(ev.id)?.status).toBe('pending');
    db.raw.prepare(`UPDATE event_outbox SET attempts = 2, next_attempt_at = 0 WHERE event_id = ?`).run(ev.id);
    await bus.flushOutbox();
    expect(bus.getOutboxRow(ev.id)?.status).toBe('dlq');
    expect(bus.getDlqCount()).toBe(1);
    const dlq = bus.listDlq({ origin: 'outbox' });
    expect(dlq[0]?.eventId).toBe(ev.id);

    rejectAll = false;
    const rep = await bus.replayDlq({ origin: 'outbox' });
    expect(rep.delivered).toBe(1);
    expect(bus.getOutboxRow(ev.id)?.status).toBe('delivered');
    expect(bus.getDlqCount()).toBe(0);
  });

  it('tracks source+sequence cursor and gaps in ingestRemote and backfills via requestMissingEvents', async () => {
    const db = makeDb();
    const source = 'peer-gap-node';
    const remoteLog = [1, 2, 3, 4, 5].map((s) => makeEvent(`seq-ev-${s}`, s, source));
    const bus = new EventBus({
      db,
      nodeId: 'gap-consumer',
      fetchMissingEvents: async (_src, ranges) =>
        remoteLog.filter((e) => ranges.some((r) => (e.sequence ?? 0) >= r.fromSeq && (e.sequence ?? 0) <= r.toSeq)),
    });
    cleanups.push(() => bus.close());
    bus.subscribe('ai.pig.test', () => undefined, { consumerId: 'seq-sub' });

    await bus.ingestRemoteAsync([remoteLog[0]], 'peer-auth'); // seq 1
    expect(bus.getLastAckedSeq(source)).toBe(1);
    await bus.ingestRemoteAsync([remoteLog[1], remoteLog[4]], 'peer-auth'); // seq 2 与 seq 5（缺 3,4）
    expect(bus.getLastAckedSeq(source)).toBe(2);
    expect(bus.getMissingRanges(source, 1, 5)).toEqual([{ fromSeq: 3, toSeq: 4 }]);
    expect(bus.listSequenceGaps(source)).toEqual([
      { source, fromSeq: 3, toSeq: 4, status: 'open' },
    ]);

    const res = await bus.requestMissingEvents(source);
    expect(res.deliveredEventIds.sort()).toEqual(['seq-ev-3', 'seq-ev-4']);
    expect(bus.getMissingRanges(source, 1, 5)).toEqual([]);
    expect(bus.getLastAckedSeq(source)).toBe(5);
    expect(bus.listSequenceGaps(source)).toEqual([]);
  });
});

describe('W2-EV L2 H2 security, TLS, cancel, version negotiation and SSE resume', () => {
  it('refuses non-loopback plaintext by default; 401s unsigned LAN requests; verifies caller and overrides forged payload.caller; loopback exempt', async () => {
    const insecure = new H2RpcServer({
      host: '0.0.0.0',
      port: 0,
      allowPlaintextH2C: false,
      handler: () => ({}),
    });
    await expect(insecure.start()).rejects.toMatchObject({ code: 'PIG_UNAUTHENTICATED' });

    const server = new H2RpcServer({
      nodeId: 'auth-server',
      host: '0.0.0.0',
      port: 0,
      allowPlaintextH2C: true,
      verifyRequest: (req, _body, _env) => {
        const h = req.headers as Record<string, unknown>;
        if (h['x-test-auth'] !== 'secret-token') return { ok: false, reason: 'bad_token' };
        return { ok: true, nodeId: String(h['x-test-node'] ?? 'peer-authenticated') };
      },
      handler: (method, payload, ctx) => ({
        method,
        payloadCaller: (payload as { caller?: { nodeId?: string } })?.caller?.nodeId,
        authenticatedNodeId: ctx?.authenticatedNodeId,
        legacyEnvelopeCaller: (ctx as { caller?: { nodeId?: string } } | undefined)?.caller?.nodeId,
      }),
    });
    cleanups.push(() => server.stop());
    const info = await server.start();
    const lan = getLanIpv4();
    expect(lan).toBeTruthy();

    // 非 loopback（真实 LAN IP 源地址与 authority）无签名：裸请求 /v1/rpc/echo 返回 401/403
    const httpStatus = await new Promise<number>((resolve, reject) => {
      const sess = http2.connect(`http://${lan}:${info.port}`);
      sess.on('error', reject);
      const req = sess.request({ ':method': 'POST', ':path': '/v1/rpc/echo' });
      req.on('response', (h) => resolve(Number(h[':status'])));
      req.on('error', reject);
      req.end('{}');
      setTimeout(() => {
        try { sess.destroy(); } catch { /* ignore */ }
      }, 2000).unref?.();
    });
    expect([401, 403]).toContain(httpStatus);

    // 未认证 H2RpcClient 非 loopback 自动握手也被 401 拒绝
    const unauthedClient = new H2RpcClient(`http://${lan}:${info.port}`);
    cleanups.push(() => unauthedClient.close());
    await expect(unauthedClient.rpc('echo', {})).rejects.toMatchObject({ code: 'PIG_UNAUTHENTICATED' });

    // 认证客户端：payload.caller 伪造为 forged-evil，handler 拿到认证 nodeId 并覆盖 caller
    const signedClient = new H2RpcClient(`http://${lan}:${info.port}`, {
      getAuthHeaders: (method, path, bodyObj) => {
        expect(['GET', 'POST']).toContain(method);
        expect(path.startsWith('/v1/')).toBe(true);
        void bodyObj;
        return { 'x-test-auth': 'secret-token', 'x-test-node': 'peer-authenticated' };
      },
    });
    cleanups.push(() => signedClient.close());
    const r = await signedClient.rpc<{ payloadCaller: string; authenticatedNodeId: string }>('echo', {
      caller: { nodeId: 'forged-evil' },
      value: 42,
    });
    expect(r.authenticatedNodeId).toBe('peer-authenticated');
    expect(r.payloadCaller).toBe('peer-authenticated');

    // 同一绑定 0.0.0.0 服务的 loopback 访问默认豁免认证（兼容本地测试）
    const loopClient = new H2RpcClient(`http://127.0.0.1:${info.port}`);
    cleanups.push(() => loopClient.close());
    const loopR = await loopClient.rpc<{ authenticatedNodeId?: string }>('echo', { ok: 1 });
    expect(loopR.authenticatedNodeId).toBeUndefined();
  }, 20000);

  it('supports HTTPS/TLS HTTP2 server with createSecureServer and H2RpcClient CA verification + auth headers', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-h2-tls-'));
    tempDirs.push(dir);
    const keyPath = path.join(dir, 'key.pem');
    const certPath = path.join(dir, 'cert.pem');
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath,
      '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
    ], { stdio: 'ignore' });
    const key = fs.readFileSync(keyPath, 'utf8');
    const cert = fs.readFileSync(certPath, 'utf8');

    const server = new H2RpcServer({
      nodeId: 'tls-server',
      tls: { key, cert },
      requireAuth: true,
      verifyRequest: (req) => {
        const h = req.headers as Record<string, unknown>;
        return h.authorization === 'Bearer tls-ok' ? { ok: true, nodeId: 'tls-peer' } : { ok: false, reason: 'no bearer' };
      },
      handler: (method, payload, ctx) => ({ echoed: payload, node: ctx?.authenticatedNodeId }),
    });
    cleanups.push(() => server.stop());
    const info = await server.start();
    expect(info.url.startsWith('https://')).toBe(true);

    const client = new H2RpcClient(`https://127.0.0.1:${info.port}`, {
      tls: { ca: cert, rejectUnauthorized: true },
      getAuthHeaders: () => ({ authorization: 'Bearer tls-ok' }),
    });
    cleanups.push(() => client.close());
    const out = await client.rpc<{ echoed: { n: number; caller?: { nodeId?: string } }; node: string }>('secure.echo', { n: 7 });
    expect(out.node).toBe('tls-peer');
    expect(out.echoed).toMatchObject({ n: 7, caller: { nodeId: 'tls-peer' } });
  }, 20000);

  it('propagates client signal abort as PIG_CANCELLED and aborts server handler signal; supports cancel RPC & registerRpc', async () => {
    const onCancelCalls: Array<{ taskId: string; token?: unknown }> = [];
    let serverSignalAborted = false;
    const server = new H2RpcServer({
      nodeId: 'cancel-server',
      onCancel: (taskId, info) => {
        onCancelCalls.push({ taskId, token: info.fencingToken });
      },
      onResumeStream: (payload) => ({ resumed: true, payload }),
      handler: async (method, payload, ctx) => {
        if (method === 'hang.forever') {
          return new Promise((resolve) => {
            ctx?.signal.addEventListener('abort', () => {
              serverSignalAborted = true;
              resolve({ aborted: true });
            }, { once: true });
          });
        }
        if (method === 'long.task') {
          const p = payload as { taskId: string };
          return new Promise((resolve) => {
            ctx?.signal.addEventListener('abort', () => {
              resolve({ taskId: p.taskId, cancelledBySignal: true });
            }, { once: true });
          });
        }
        return { ok: true };
      },
    });
    server.registerRpc('custom.ping', (m) => ({ custom: m }));
    cleanups.push(() => server.stop());
    const info = await server.start();
    const client = new H2RpcClient(info.url, { timeoutMs: 5000 });
    cleanups.push(() => client.close());

    const ac = new AbortController();
    const p = client.rpc('hang.forever', {}, { signal: ac.signal });
    setTimeout(() => ac.abort(), 80);
    await expect(p).rejects.toMatchObject({ code: 'PIG_CANCELLED' });
    await waitFor(() => serverSignalAborted, 2000, 'server signal aborted after RST_STREAM');

    // 已中止 signal 预检直接抛 PIG_CANCELLED
    const ac2 = new AbortController();
    ac2.abort();
    await expect(client.rpc('any', {}, { signal: ac2.signal })).rejects.toMatchObject({ code: 'PIG_CANCELLED' });

    // 协作式 task.cancel 中止正在执行的同 taskId 请求，并调用 onCancel(taskId, info)
    const longP = client.rpc<{ taskId: string; cancelledBySignal: boolean }>('long.task', { taskId: 'task-777' });
    await sleep(100);
    const cancelRes = await client.rpc<{ cancelled: boolean; abortedStreams: number }>('task.cancel', {
      taskId: 'task-777',
      attemptId: 'attempt-1',
      fencingToken: 9,
    });
    expect(cancelRes.ok).toBe(true);
    expect(cancelRes.abortedStreams).toBeGreaterThanOrEqual(1);
    const longRes = await longP;
    expect(longRes.cancelledBySignal).toBe(true);
    expect(onCancelCalls.some((c) => c.taskId === 'task-777' && c.token === 9)).toBe(true);

    // 可注册 RPC 映射与 task.resumeStream 映射
    const pingRes = await client.rpc<{ custom: string }>('custom.ping', {});
    expect(pingRes.custom).toBe('custom.ping');
    const resumeRes = await client.rpc<{ resumed: boolean }>('task.resumeStream', { taskId: 'task-777', lastReceivedChunkSeq: 3 });
    expect(resumeRes.resumed).toBe(true);
  }, 20000);

  it('enforces version negotiation: major mismatch -> PIG_VERSION_INCOMPATIBLE, negotiated maxInlineBytes, downgradeWarnings audit and requiredExtensions', async () => {
    const serverMajor2 = new H2RpcServer({
      supportedContractMajors: [2],
      handler: (_m, p) => p,
    });
    cleanups.push(() => serverMajor2.stop());
    const info2 = await serverMajor2.start();
    const clientMaj1 = new H2RpcClient(info2.url, {
      handshake: { supportedContractMajors: [1] },
      onAudit: () => undefined,
    });
    cleanups.push(() => clientMaj1.close());
    await expect(clientMaj1.handshake()).rejects.toMatchObject({ code: 'PIG_VERSION_INCOMPATIBLE' });
    // rpc 首次连接自动握手协商，主版本不符拒绝发送
    await expect(clientMaj1.rpc('x', {})).rejects.toMatchObject({ code: 'PIG_VERSION_INCOMPATIBLE' });

    const serverV1 = new H2RpcServer({
      maxInlineBytes: 2048,
      preferredMinor: 0,
      supportedExtensions: [],
      handler: (_m, p) => p,
    });
    cleanups.push(() => serverV1.stop());
    const infoV1 = await serverV1.start();
    const audits: Array<Record<string, unknown>> = [];
    const clientV1 = new H2RpcClient(infoV1.url, {
      handshake: { maxInlineBytes: 8192, preferredMinor: 2, supportedExtensions: ['energyBudget'] },
      onAudit: (entry) => audits.push(entry),
    });
    cleanups.push(() => clientV1.close());
    const hs = await clientV1.handshake();
    expect(hs.maxInlineBytes).toBe(2048);
    expect(Array.isArray(hs.downgradeWarnings) && (hs.downgradeWarnings as string[]).length).toBeGreaterThan(0);
    expect(audits.some((a) => Array.isArray(a.downgradeWarnings) && (a.downgradeWarnings as string[]).length > 0)).toBe(true);

    // 内联上限使用双方最小值 2048 而非默认 256KB
    await expect(clientV1.rpc('echo', { blob: 'x'.repeat(3000) })).rejects.toMatchObject({ code: 'PIG_RESOURCE_EXHAUSTED' });
    const ok = await clientV1.rpc<{ blob: string }>('echo', { blob: 'x'.repeat(1000) });
    expect(ok.blob).toHaveLength(1000);

    // 安全关键 requiredExtensions 缺失拒绝有损降级
    const strictClient = new H2RpcClient(infoV1.url, {
      handshake: { requiredExtensions: ['fencing-lease'] },
    });
    cleanups.push(() => strictClient.close());
    await expect(strictClient.handshake()).rejects.toMatchObject({ code: 'PIG_VERSION_INCOMPATIBLE' });
    void MAX_INLINE_BYTES;
  });

  it('reconnects SSE automatically with lastSeq after stream/server drop and delivers missed chunks without duplicates', async () => {
    const log: Array<{ chunkSeq: number; type: string; payload: unknown }> = [
      { chunkSeq: 1, type: 'text_delta', payload: { text: 'a' } },
      { chunkSeq: 2, type: 'text_delta', payload: { text: 'b' } },
      { chunkSeq: 3, type: 'text_delta', payload: { text: 'c' } },
    ];
    const seenLastSeq: number[] = [];
    const makeServer = (port: number) =>
      new H2RpcServer({
        port,
        host: '127.0.0.1',
        streamSource: {
          subscribe: (_streamId, lastSeq, emit) => {
            seenLastSeq.push(lastSeq);
            for (const c of log.filter((x) => x.chunkSeq > lastSeq)) emit(c);
            return () => undefined;
          },
        },
        handler: () => ({}),
      });

    const s0 = makeServer(0);
    const info = await s0.start();
    await s0.stop();

    let server = makeServer(info.port);
    await server.start();
    cleanups.push(() => server.stop());
    const client = new H2RpcClient(`http://127.0.0.1:${info.port}`);
    cleanups.push(() => client.close());

    const receivedSeqs: number[] = [];
    const sub = client.subscribeSSE('/v1/stream/task-resume-1', (chunk) => {
      receivedSeqs.push((chunk as { chunkSeq: number }).chunkSeq);
    }, () => undefined, { autoReconnect: true, reconnectDelayMs: 80 });
    cleanups.push(() => sub.close());

    await waitFor(() => receivedSeqs.join(',') === '1,2,3', 3000, 'initial replay 1..3');
    expect(sub.lastReceivedChunkSeq).toBe(3);

    // 服务端断流（重启端口监听模拟进程重启/断连），断流期间日志追加 4,5
    await server.stop();
    log.push({ chunkSeq: 4, type: 'text_delta', payload: { text: 'd' } });
    log.push({ chunkSeq: 5, type: 'end', payload: { status: 'succeeded' } });
    server = makeServer(info.port);
    await server.start();

    await waitFor(() => receivedSeqs.includes(4) && receivedSeqs.includes(5), 6000, 'reconnect resumes 4,5');
    expect(seenLastSeq.length).toBeGreaterThanOrEqual(2);
    expect(seenLastSeq[0]).toBe(0);
    expect(seenLastSeq.slice(1)).toContain(3);
    expect(receivedSeqs).toEqual([1, 2, 3, 4, 5]);
    expect(sub.lastReceivedChunkSeq).toBe(5);
  }, 15000);

  it('emits PIG_RESYNC_REQUIRED on ring-window overflow and streamSource resync error; client stops blind reconnect', async () => {
    // 1) 内存环形缓冲窗口越界
    const server = new H2RpcServer({
      streamBufferSize: 3,
      handler: () => null,
    });
    cleanups.push(() => server.stop());
    const info = await server.start();
    for (let i = 1; i <= 5; i++) server.pushStreamChunk('s-overflow', { chunkSeq: i, type: 'progress' });

    const client = new H2RpcClient(info.url);
    cleanups.push(() => client.close());
    const resyncInfos: Array<Record<string, unknown>> = [];
    const chunks: unknown[] = [];
    let subCalls = 0;
    const sub = client.subscribeSSE('/v1/stream/s-overflow?lastSeq=1', (c) => chunks.push(c), () => undefined, {
      onResyncRequired: (infoObj) => {
        subCalls++;
        resyncInfos.push(infoObj);
      },
      reconnectDelayMs: 30,
    });
    cleanups.push(() => sub.close());
    await waitFor(() => resyncInfos.length === 1, 2000, 'ring overflow resync');
    await sleep(150);
    expect(resyncInfos[0]).toMatchObject({ code: 'PIG_RESYNC_REQUIRED' });
    expect(subCalls).toBe(1);
    expect(chunks).toHaveLength(0);

    // 2) streamSource 抛 PIG_RESYNC_REQUIRED -> SSE error 帧触发 onResyncRequired
    let sourceSubs = 0;
    const server2 = new H2RpcServer({
      handler: () => null,
      streamSource: {
        subscribe: () => {
          sourceSubs++;
          throw new PigException('PIG_RESYNC_REQUIRED', 'outside durable window', { retryable: true });
        },
      },
    });
    cleanups.push(() => server2.stop());
    const info2 = await server2.start();
    const client2 = new H2RpcClient(info2.url);
    cleanups.push(() => client2.close());
    let resync2 = 0;
    const sub2 = client2.subscribeSSE('/v1/stream/s2?lastSeq=2', () => undefined, () => undefined, {
      onResyncRequired: () => {
        resync2++;
      },
      reconnectDelayMs: 30,
    });
    cleanups.push(() => sub2.close());
    await waitFor(() => resync2 === 1, 2000, 'source resync');
    await sleep(150);
    expect(resync2).toBe(1);
    expect(sourceSubs).toBe(1);
  });
});
