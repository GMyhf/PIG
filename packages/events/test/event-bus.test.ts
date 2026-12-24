import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteDb } from '@pig/storage';
import { CloudEventSchema, EventBus } from '@pig/events';
import type { CloudEvent } from '@pig/events';

const cleanupFns: Array<() => Promise<void> | void> = [];

function makeDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-events-test-'));
  const db = new SqliteDb(path.join(dir, 'runtime.db'));
  cleanupFns.push(() => {
    try {
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  return db;
}

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop()!;
    await fn();
  }
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout');
    await sleep(10);
  }
}

describe('CloudEventSchema', () => {
  it('parses CloudEvent 1.0 with extensions and passthrough', () => {
    const ce = CloudEventSchema.parse({
      id: 'evt_1',
      source: 'node-a',
      type: 'ai.pig.task.created',
      time: new Date().toISOString(),
      data: { a: 1 },
      sequence: 3,
      customExt: 'hello',
    });
    expect(ce.specversion).toBe('1.0');
    expect((ce as Record<string, unknown>).customExt).toBe('hello');
  });
});

describe('EventBus local pub/sub & inbox dedup', () => {
  it('delivers exact and wildcard subscriptions once per consumerId and supports unsubscribe', async () => {
    const db = makeDb();
    const bus = new EventBus({ db, nodeId: 'node-test' });
    const exactSeen: CloudEvent[] = [];
    const wildSeen: CloudEvent[] = [];
    const sharedSeen: CloudEvent[] = [];

    const unExact = bus.subscribe('ai.pig.task.done', (e) => {
      exactSeen.push(e);
    });
    bus.subscribe('ai.pig.*', (e) => {
      wildSeen.push(e);
    }, { consumerId: 'wild-consumer' });
    // 两个 handler 显式共享同一 consumerId → 第二个不会重复执行业务
    bus.subscribe('ai.pig.task.done', (e) => {
      sharedSeen.push(e);
    }, { consumerId: 'shared-consumer' });
    bus.subscribe('ai.pig.task.done', (e) => {
      sharedSeen.push(e);
    }, { consumerId: 'shared-consumer' });

    const published = bus.publish({ type: 'ai.pig.task.done', source: 'src-a', data: { ok: true } });
    expect(published.sequence).toBe(1);
    expect(published.id).toBeTruthy();

    await waitFor(() => exactSeen.length === 1 && wildSeen.length === 1 && sharedSeen.length === 1);
    await sleep(30);
    expect(exactSeen).toHaveLength(1);
    expect(wildSeen).toHaveLength(1);
    expect(sharedSeen).toHaveLength(1);

    // 非匹配前缀不触发
    bus.publish({ type: 'other.topic', source: 'src-a' });
    await sleep(30);
    expect(wildSeen).toHaveLength(1);

    unExact();
    bus.publish({ type: 'ai.pig.task.done', source: 'src-a' });
    await sleep(30);
    expect(exactSeen).toHaveLength(1);
    expect(wildSeen).toHaveLength(2);

    // 持久化校验：sequence 按 source 单调递增
    const ev3 = bus.publish({ type: 'ai.pig.task.done', source: 'src-a' });
    expect(ev3.sequence).toBe(4); // src-a 第 3 次发布? src-a 共发布 4 次
    const evOther = bus.publish({ type: 'ai.pig.ping', source: 'src-b' });
    expect(evOther.sequence).toBe(1);
    bus.close();
  });

  it('deduplicates Inbox by eventId without repeating business callbacks', () => {
    const db = makeDb();
    const ingested: CloudEvent[] = [];
    const bus = new EventBus({
      db,
      nodeId: 'node-inbox',
      onIngest: (e) => {
        ingested.push(e);
      },
    });
    const evt = CloudEventSchema.parse({
      id: 'evt-dup-001',
      source: 'remote-node',
      type: 'ai.pig.memory.updated',
      time: new Date().toISOString(),
      data: { v: 42 },
    });

    const ack1 = bus.ingestRemote([evt, { bad: 'not-a-cloudevent' }]);
    const ack2 = bus.ingestRemote([evt]);

    expect(ack1.deliveredEventIds).toEqual(['evt-dup-001']);
    expect(ack2.deliveredEventIds).toEqual(['evt-dup-001']); // 重复也 ACK，但不重复执行业务
    expect(ingested).toHaveLength(1);
    bus.close();
  });
});

describe('EventBus Outbox retry, ACK, DLQ and batch limit', () => {
  it('retries failed HTTP deliveries with backoff and marks delivered after valid ACK', async () => {
    const db = makeDb();
    const calls: Array<{ url: string; batchSize: number }> = [];
    let attempt = 0;
    const fakeFetch: typeof fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      attempt++;
      const body = JSON.parse(String(init?.body)) as { events: CloudEvent[] };
      calls.push({ url: String(url), batchSize: body.events.length });
      if (attempt <= 2) {
        return new Response('internal error', { status: 500 });
      }
      return new Response(
        JSON.stringify({ deliveredEventIds: body.events.map((e) => e.id) }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    const bus = new EventBus({ db, fetchFn: fakeFetch, nodeId: 'outbox-node' });
    const ev = bus.publish(
      { type: 'ai.pig.calc.result', source: 'node-pc', data: { answer: 42 } },
      { targetUrl: 'http://127.0.0.1:19999' },
    );
    expect(bus.getPendingCount()).toBe(1);

    // 第 1 次失败：attempts=1，退避约 1s ±20%
    const before1 = Date.now();
    const r1 = await bus.flushOutbox();
    expect(r1.delivered).toBe(0);
    expect(r1.failed).toBe(1);
    let row = bus.getOutboxRow(ev.id)!;
    expect(row.status).toBe('pending');
    expect(Number(row.attempts)).toBe(1);
    const delay1 = Number(row.next_attempt_at) - before1;
    expect(delay1).toBeGreaterThanOrEqual(750);
    expect(delay1).toBeLessThanOrEqual(1250);

    // 手动推进 next_attempt_at 触发第 2 次失败：attempts=2，退避约 2s ±20%
    db.raw.prepare('UPDATE event_outbox SET next_attempt_at = 0 WHERE event_id = ?').run(ev.id);
    const before2 = Date.now();
    await bus.flushOutbox();
    row = bus.getOutboxRow(ev.id)!;
    expect(Number(row.attempts)).toBe(2);
    const delay2 = Number(row.next_attempt_at) - before2;
    expect(delay2).toBeGreaterThanOrEqual(1500);
    expect(delay2).toBeLessThanOrEqual(2500);
    expect(bus.getPendingCount()).toBe(1);

    // 第 3 次成功 ACK → delivered
    db.raw.prepare('UPDATE event_outbox SET next_attempt_at = 0 WHERE event_id = ?').run(ev.id);
    const r3 = await bus.flushOutbox();
    expect(r3.delivered).toBe(1);
    row = bus.getOutboxRow(ev.id)!;
    expect(row.status).toBe('delivered');
    expect(bus.getPendingCount()).toBe(0);
    expect(calls).toHaveLength(3);
    expect(calls[0]!.url).toBe('http://127.0.0.1:19999/v1/events:ingest');
    bus.close();
  });

  it('sends at most 100 events per batch and caps custom limit at 100', async () => {
    const db = makeDb();
    const batchSizes: number[] = [];
    const fakeFetch: typeof fetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { events: CloudEvent[] };
      batchSizes.push(body.events.length);
      return new Response(JSON.stringify({ deliveredEventIds: body.events.map((e) => e.id) }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const bus = new EventBus({ db, fetchFn: fakeFetch });
    for (let i = 0; i < 230; i++) {
      bus.publish(
        { type: 'ai.pig.bulk', source: 'bulk-src', data: { i } },
        { targetUrl: 'http://peer.local' },
      );
    }
    expect(bus.getPendingCount()).toBe(230);

    await bus.flushOutbox({ limit: 500 }); // 仍受 100 硬上限约束
    await bus.flushOutbox();
    await bus.flushOutbox();
    expect(batchSizes).toEqual([100, 100, 30]);
    expect(bus.getPendingCount()).toBe(0);
    bus.close();
  });

  it('moves poison messages to DLQ after >15 failed attempts or 24h age', async () => {
    const db = makeDb();
    const failFetch: typeof fetch = (async () => new Response('boom', { status: 500 })) as typeof fetch;
    const bus = new EventBus({ db, fetchFn: failFetch });
    const ev1 = bus.publish({ type: 't.a', source: 's' }, { targetUrl: 'http://peer' });
    const ev2 = bus.publish({ type: 't.b', source: 's' }, { targetUrl: 'http://peer' });

    db.raw.prepare('UPDATE event_outbox SET attempts = 15, next_attempt_at = 0 WHERE event_id = ?').run(ev1.id);
    db.raw
      .prepare('UPDATE event_outbox SET created_at = ? WHERE event_id = ?')
      .run(Date.now() - 25 * 3600 * 1000, ev2.id);

    await bus.flushOutbox();
    expect(bus.getDlqCount()).toBe(2);
    expect(bus.getPendingCount()).toBe(0);
    bus.close();
  });
});
