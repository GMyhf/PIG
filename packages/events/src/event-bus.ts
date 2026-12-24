import type { DatabaseSync } from 'node:sqlite';
import { PigException, toPigException, ulid } from '@pig/contract';
import { CloudEventSchema } from './cloud-event.js';
import type { CloudEvent, CloudEventInput } from './cloud-event.js';

/**
 * 与 @pig/storage 的 SqliteDb 结构完全兼容的最小接口。
 * 采用结构类型使 @pig/events 在 package.json 仅声明 @pig/contract 依赖时也能独立通过 tsc，
 * 同时外部传入任意 SqliteDb 实例均可直接赋值使用。
 */
export interface EventBusSqliteDb {
  readonly raw: DatabaseSync;
  tx<T>(fn: () => T): T;
  migrate(migrations: Array<{ version: number; name: string; sql: string }>): void;
}

/** Outbox 单批投递上限（协议硬约束 ≤100）。 */
export const MAX_OUTBOX_BATCH = 100;
/** 重试次数上限：超过该次数转入 DLQ。 */
export const MAX_OUTBOX_ATTEMPTS = 15;
/** 最大存活时间：超过 24h 仍未投递成功转入 DLQ。 */
export const MAX_OUTBOX_AGE_MS = 24 * 60 * 60 * 1000;

const MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS event_outbox (
  event_id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  source TEXT NOT NULL,
  subject TEXT,
  sequence INTEGER NOT NULL,
  target_topic TEXT NOT NULL,
  target_url TEXT,
  payload_json TEXT NOT NULL,
  next_attempt_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_event_outbox_status_next
  ON event_outbox(status, next_attempt_at);

CREATE TABLE IF NOT EXISTS event_inbox (
  consumer_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  source TEXT,
  sequence INTEGER,
  received_at TEXT NOT NULL,
  PRIMARY KEY (consumer_id, event_id)
);
CREATE INDEX IF NOT EXISTS idx_event_inbox_source_seq
  ON event_inbox(source, sequence);

CREATE TABLE IF NOT EXISTS event_stream_seq (
  source TEXT PRIMARY KEY,
  last_sequence INTEGER NOT NULL
);
`;

interface Subscription {
  pattern: string;
  handler: (event: CloudEvent) => void | Promise<void>;
  consumerId: string;
}

interface OutboxRow {
  event_id: string;
  type: string;
  source: string;
  subject: string | null;
  sequence: number;
  target_topic: string;
  target_url: string | null;
  payload_json: string;
  next_attempt_at: number;
  attempts: number;
  status: string;
  created_at: number;
}

export interface EventBusOptions {
  db: EventBusSqliteDb;
  nodeId?: string;
  fetchFn?: typeof fetch;
  onIngest?: (event: CloudEvent) => void | Promise<void>;
  defaultConsumerId?: string;
}

export interface PublishOptions {
  targetUrl?: string;
  topic?: string;
  targetNodeUrl?: string;
  consumer?: (event: CloudEvent) => void;
}

export interface FlushOutboxOptions {
  targetUrl?: string;
  limit?: number;
}

export interface FlushOutboxResult {
  attempted: number;
  delivered: number;
  failed: number;
  dlq: number;
}

export interface AutoFlushOptions {
  intervalMs?: number;
  targetUrl?: string;
  consumerId?: string;
}

/**
 * 基于 SQLite Outbox/Inbox 的事件总线。
 * 铁律：所有 SQLite 读写都在同步 db.tx 内完成；网络 fetch 与业务回调一律在事务外执行。
 */
export class EventBus {
  private readonly db: EventBusSqliteDb;
  readonly nodeId: string;
  private readonly fetchFn: typeof fetch;
  onIngest?: (event: CloudEvent) => void | Promise<void>;
  private readonly defaultConsumerId: string;
  private readonly subscriptions = new Map<string, Subscription>();
  private subSeq = 0;
  private closed = false;
  private autoFlushTimer: NodeJS.Timeout | null = null;
  private autoFlushInFlight = false;
  private autoFlushConsumerId: string | undefined;

  constructor(opts: EventBusOptions) {
    this.db = opts.db;
    this.nodeId = opts.nodeId ?? `node_${ulid()}`;
    this.fetchFn = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.onIngest = opts.onIngest;
    this.defaultConsumerId = opts.defaultConsumerId ?? `remote:${this.nodeId}`;
    // version 100 避开 runtime.db 其他业务迁移版本段
    this.db.migrate([{ version: 100, name: 'pig_event_bus_outbox_inbox', sql: MIGRATION_SQL }]);
  }

  private get raw() {
    return this.db.raw;
  }

  /**
   * 同步事务内分配每 source 单调递增 sequence 并写 Outbox；
   * 事务提交后通过微任务异步派发本地订阅 handler。
   */
  publish(input: CloudEventInput, opts?: PublishOptions): CloudEvent {
    const parsed = CloudEventSchema.safeParse({
      ...input,
      specversion: input.specversion ?? '1.0',
      id: input.id ?? ulid(),
      source: input.source ?? this.nodeId,
      time: input.time ?? new Date().toISOString(),
    });
    if (!parsed.success) {
      throw toPigException(parsed.error);
    }
    const baseEvent = parsed.data;
    const targetUrl = opts?.targetUrl ?? opts?.targetNodeUrl ?? null;
    const targetTopic = opts?.topic ?? baseEvent.type;
    const now = Date.now();

    const event = this.db.tx((): CloudEvent => {
      const seqRow = this.raw
        .prepare('SELECT last_sequence AS lastSequence FROM event_stream_seq WHERE source = ?')
        .get(baseEvent.source) as { lastSequence: number } | undefined;
      const sequence = (seqRow?.lastSequence ?? 0) + 1;
      this.raw
        .prepare(
          `INSERT INTO event_stream_seq(source, last_sequence) VALUES (?, ?)
           ON CONFLICT(source) DO UPDATE SET last_sequence = excluded.last_sequence`,
        )
        .run(baseEvent.source, sequence);

      const withSeq: CloudEvent = CloudEventSchema.parse({ ...baseEvent, sequence });
      this.raw
        .prepare(
          `INSERT INTO event_outbox
             (event_id, type, source, subject, sequence, target_topic, target_url, payload_json, next_attempt_at, attempts, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'pending', ?)`,
        )
        .run(
          withSeq.id,
          withSeq.type,
          withSeq.source,
          withSeq.subject ?? null,
          sequence,
          targetTopic,
          targetUrl,
          JSON.stringify(withSeq),
          now,
          now,
        );
      return withSeq;
    });

    if (opts?.consumer) {
      const consumer = opts.consumer;
      queueMicrotask(() => {
        try {
          consumer(event);
        } catch {
          // 调用方自带一次性回调异常不污染总线
        }
      });
    }

    // 事务提交后异步触发本地订阅（handler 内部仍各自按 consumerId 做 Inbox 幂等）
    queueMicrotask(() => {
      void this.dispatchLocal(event);
    });

    return event;
  }

  /**
   * 订阅事件：支持精确类型（'ai.pig.task.done'）与前缀通配（'ai.pig.*' 或 '*'）。
   * 本地投递按 (consumerId, eventId) 写 event_inbox 去重，重复事件不重复执行业务回调。
   * 返回退订函数。
   */
  subscribe(
    pattern: string,
    handler: (event: CloudEvent) => void | Promise<void>,
    opts?: { consumerId?: string },
  ): () => void {
    const key = `sub_${++this.subSeq}_${ulid()}`;
    this.subscriptions.set(key, {
      pattern,
      handler,
      consumerId: opts?.consumerId ?? `sub:${key}`,
    });
    return () => {
      this.subscriptions.delete(key);
    };
  }

  private matches(pattern: string, type: string): boolean {
    if (pattern === '*' || pattern === '#' || pattern === type) return true;
    if (pattern.endsWith('*')) {
      const prefix = pattern.slice(0, -1);
      return type.startsWith(prefix);
    }
    if (pattern.endsWith('#')) {
      const prefix = pattern.slice(0, -1).replace(/\.$/, '');
      return type === prefix || type.startsWith(`${prefix}.`);
    }
    return false;
  }

  /** 在同步 tx 内抢占 Inbox 幂等键；只有首次插入成功才返回 true。 */
  private claimInbox(consumerId: string, event: CloudEvent): boolean {
    return this.db.tx(() => {
      const res = this.raw
        .prepare(
          `INSERT OR IGNORE INTO event_inbox(consumer_id, event_id, source, sequence, received_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(consumerId, event.id, event.source, event.sequence ?? 0, new Date().toISOString()) as {
        changes: number | bigint;
      };
      return Number(res.changes) === 1;
    });
  }

  private async dispatchLocal(event: CloudEvent): Promise<void> {
    for (const sub of this.subscriptions.values()) {
      if (this.closed) return;
      if (!this.matches(sub.pattern, event.type)) continue;
      let claimed = false;
      try {
        claimed = this.claimInbox(sub.consumerId, event);
      } catch {
        continue;
      }
      if (!claimed) continue;
      try {
        await sub.handler(event);
      } catch {
        // 单个订阅者异常不影响其他订阅者；Inbox 已记录避免毒消息死循环
      }
    }
  }

  /**
   * 投递 Outbox 待发送事件到远端 `<targetUrl>/v1/events:ingest`。
   * 单批 ≤100 条；收到合法 deliveredEventIds ACK 后才在 tx 内标 delivered；
   * 失败按 (1,2,4,8...)s ±20% 抖动更新 next_attempt_at 与 attempts+1，>15 次或超 24h 转 dlq。
   */
  async flushOutbox(
    optsOrFetch?: FlushOutboxOptions | typeof fetch,
  ): Promise<FlushOutboxResult> {
    const opts: FlushOutboxOptions =
      typeof optsOrFetch === 'function' ? {} : (optsOrFetch ?? {});
    const fetchFn = typeof optsOrFetch === 'function' ? optsOrFetch : this.fetchFn;
    const limit = Math.max(1, Math.min(MAX_OUTBOX_BATCH, Math.floor(opts.limit ?? MAX_OUTBOX_BATCH)));
    const now = Date.now();
    const overrideTarget = opts.targetUrl ? this.stripTrailingSlash(opts.targetUrl) : undefined;

    const rows = this.raw
      .prepare(
        overrideTarget
          ? `SELECT * FROM event_outbox WHERE status = 'pending' AND next_attempt_at <= ?
             ORDER BY created_at ASC, sequence ASC LIMIT ?`
          : `SELECT * FROM event_outbox WHERE status = 'pending' AND next_attempt_at <= ? AND target_url IS NOT NULL
             ORDER BY created_at ASC, sequence ASC LIMIT ?`,
      )
      .all(now, limit) as unknown as OutboxRow[];

    const result: FlushOutboxResult = { attempted: rows.length, delivered: 0, failed: 0, dlq: 0 };
    if (rows.length === 0) return result;

    // 按目标 URL 分组（opts.targetUrl 覆盖所有行的 target_url）
    const groups = new Map<string, OutboxRow[]>();
    for (const row of rows) {
      const base = overrideTarget ?? (row.target_url ? this.stripTrailingSlash(row.target_url) : undefined);
      if (!base) continue;
      const list = groups.get(base) ?? [];
      list.push(row);
      groups.set(base, list);
    }

    for (const [baseUrl, batch] of groups) {
      const payloadEvents = batch.map((r) => JSON.parse(r.payload_json) as CloudEvent);
      let ackIds: string[] | null = null;
      try {
        const res = await fetchFn(`${baseUrl}/v1/events:ingest`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ events: payloadEvents }),
        });
        if (res.ok) {
          const body = (await res.json()) as { deliveredEventIds?: unknown; result?: { deliveredEventIds?: unknown } };
          const rawIds = body?.deliveredEventIds ?? body?.result?.deliveredEventIds;
          if (Array.isArray(rawIds)) {
            ackIds = rawIds.filter((x): x is string => typeof x === 'string');
          }
        }
      } catch {
        ackIds = null;
      }

      if (ackIds !== null) {
        const ackSet = new Set(ackIds);
        const ackedRows = batch.filter((r) => ackSet.has(r.event_id));
        const unackedRows = batch.filter((r) => !ackSet.has(r.event_id));
        if (ackedRows.length > 0) {
          this.db.tx(() => {
            const stmt = this.raw.prepare(
              `UPDATE event_outbox SET status = 'delivered', attempts = attempts + 1 WHERE event_id = ? AND status = 'pending'`,
            );
            for (const r of ackedRows) stmt.run(r.event_id);
          });
          result.delivered += ackedRows.length;
        }
        if (unackedRows.length > 0) {
          const stats = this.applyRetryBackoff(unackedRows);
          result.failed += stats.failed;
          result.dlq += stats.dlq;
        }
      } else {
        const stats = this.applyRetryBackoff(batch);
        result.failed += stats.failed;
        result.dlq += stats.dlq;
      }
    }

    return result;
  }

  private applyRetryBackoff(rows: OutboxRow[]): { failed: number; dlq: number } {
    const now = Date.now();
    let failed = 0;
    let dlq = 0;
    this.db.tx(() => {
      const updateStmt = this.raw.prepare(
        `UPDATE event_outbox SET attempts = ?, next_attempt_at = ?, status = ? WHERE event_id = ?`,
      );
      for (const row of rows) {
        const nextAttempts = row.attempts + 1;
        const createdAt = row.created_at || now;
        const expired = now - createdAt > MAX_OUTBOX_AGE_MS;
        if (nextAttempts > MAX_OUTBOX_ATTEMPTS || expired) {
          updateStmt.run(nextAttempts, now, 'dlq', row.event_id);
          dlq++;
        } else {
          // (1, 2, 4, 8...) 秒指数退避，封顶 1 小时，±20% 随机抖动
          const baseMs = Math.min(3600_000, 1000 * 2 ** row.attempts);
          const jitteredMs = Math.round(baseMs * (0.8 + Math.random() * 0.4));
          updateStmt.run(nextAttempts, now + jitteredMs, 'pending', row.event_id);
          failed++;
        }
      }
    });
    return { failed, dlq };
  }

  /**
   * 远端事件接收入口（供 POST /v1/events:ingest 使用）。
   * Zod 校验 CloudEvent；Inbox 去重；返回所有收到过的合法 eventId（含重复已收事件）作为 ACK。
   * 仅对新插入的事件触发 onIngest 回调与本地订阅派发。
   */
  ingestRemote(
    events: unknown[],
    consumerId?: string,
  ): { deliveredEventIds: string[] } {
    if (!Array.isArray(events)) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'events must be an array', { retryable: false });
    }
    const cid = consumerId ?? this.defaultConsumerId;
    const deliveredEventIds: string[] = [];
    const newEvents: CloudEvent[] = [];
    const validEvents: CloudEvent[] = [];

    for (const rawEvent of events) {
      const parsed = CloudEventSchema.safeParse(rawEvent);
      if (!parsed.success) continue;
      validEvents.push(parsed.data);
      deliveredEventIds.push(parsed.data.id);
    }

    // 在单个同步 tx 内批量写 Inbox 去重
    this.db.tx(() => {
      const stmt = this.raw.prepare(
        `INSERT OR IGNORE INTO event_inbox(consumer_id, event_id, source, sequence, received_at)
         VALUES (?, ?, ?, ?, ?)`,
      );
      for (const ev of validEvents) {
        const res = stmt.run(
          cid,
          ev.id,
          ev.source,
          ev.sequence ?? 0,
          new Date().toISOString(),
        ) as { changes: number | bigint };
        if (Number(res.changes) === 1) newEvents.push(ev);
      }
    });

    for (const ev of newEvents) {
      if (this.onIngest) {
        try {
          const ret = this.onIngest(ev);
          if (ret && typeof (ret as Promise<void>).catch === 'function') {
            void (ret as Promise<void>).catch(() => undefined);
          }
        } catch {
          // 业务回调异常不阻断 ACK（Inbox 已落盘）
        }
      }
      queueMicrotask(() => {
        void this.dispatchLocal(ev);
      });
    }

    return { deliveredEventIds };
  }

  getPendingCount(): number {
    const row = this.raw
      .prepare(`SELECT COUNT(*) AS count FROM event_outbox WHERE status = 'pending'`)
      .get() as { count: number };
    return Number(row.count);
  }

  getDlqCount(): number {
    const row = this.raw
      .prepare(`SELECT COUNT(*) AS count FROM event_outbox WHERE status = 'dlq'`)
      .get() as { count: number };
    return Number(row.count);
  }

  /** 仅供测试/诊断查询某条 outbox 状态。 */
  getOutboxRow(eventId: string): Record<string, unknown> | undefined {
    return this.raw.prepare('SELECT * FROM event_outbox WHERE event_id = ?').get(eventId) as
      | Record<string, unknown>
      | undefined;
  }

  /**
   * 启动后台自动 Outbox 投递（默认 3000ms，unref 定时器不阻止进程退出，单飞防重入）。
   * 未指定 targetUrl 时投递 event_outbox 行内自带的 target_url；指定 targetUrl 则作为覆盖目标。
   */
  startAutoFlush(opts: AutoFlushOptions = {}): () => void {
    this.stopAutoFlush();
    this.closed = false;
    const intervalMs = Math.max(10, Math.floor(opts.intervalMs ?? 3000));
    const targetUrl = opts.targetUrl ? this.stripTrailingSlash(opts.targetUrl) : undefined;
    this.autoFlushConsumerId = opts.consumerId;

    const tick = (): void => {
      if (this.closed || this.autoFlushInFlight) return;
      this.autoFlushInFlight = true;
      Promise.resolve()
        .then(() => this.flushOutbox(targetUrl ? { targetUrl } : {}))
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          // 投递异常只记日志，绝不抛出定时器导致进程崩溃
          console.warn(`[pig-events] autoFlush error: ${msg}`);
        })
        .finally(() => {
          this.autoFlushInFlight = false;
        });
    };

    tick();
    this.autoFlushTimer = setInterval(tick, intervalMs);
    this.autoFlushTimer.unref?.();
    return () => this.stopAutoFlush();
  }

  stopAutoFlush(): void {
    if (this.autoFlushTimer) {
      clearInterval(this.autoFlushTimer);
      this.autoFlushTimer = null;
    }
  }

  close(): void {
    this.closed = true;
    this.stopAutoFlush();
    this.subscriptions.clear();
  }

  private stripTrailingSlash(url: string): string {
    return url.replace(/\/+$/, '');
  }
}
