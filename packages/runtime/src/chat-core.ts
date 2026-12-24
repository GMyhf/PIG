/**
 * ChatCore — v1.3 §4.1 Chat Core：会话线程索引、人格提示配置、Data Core 不可变消息批次归档。
 * 六类权威边界：Session History = Chat Core 线程 + Data Core Append-only 不可变消息批次 Object。
 */
import crypto from 'node:crypto';
import { SqliteDb } from '@pig/storage';

export class ChatCore {
  private db: SqliteDb;
  private ownsDb: boolean;
  private dataCore?: any;
  private events?: any;

  constructor(opts: { db?: SqliteDb; dataDir?: string; dataCore?: any; events?: any }) {
    if (opts.db) {
      this.db = opts.db;
      this.ownsDb = false;
    } else {
      this.db = new SqliteDb(opts.dataDir ? `${opts.dataDir}/chat.db` : `${process.cwd()}/chat.db`);
      this.ownsDb = true;
    }
    this.dataCore = opts.dataCore;
    this.events = opts.events;
    this.migrate();
  }

  private migrate(): void {
    this.db.migrate([{
      version: 8100,
      name: 'chat_core_init',
      sql: `
        CREATE TABLE IF NOT EXISTS chat_threads (
          thread_id TEXT PRIMARY KEY,
          title TEXT,
          persona_id TEXT,
          system_prompt TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          last_object_ref TEXT,
          archived INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS chat_messages (
          message_id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          role TEXT NOT NULL,
          object_ref TEXT,
          content_cache TEXT NOT NULL,
          created_at TEXT NOT NULL,
          batch_id TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_chat_msgs_thread ON chat_messages(thread_id, created_at);
      `,
    }]);
  }

  createThread(input: { title?: string; personaId?: string; threadId?: string } = {}): string {
    const threadId = input.threadId || `th_${crypto.randomBytes(8).toString('hex')}`;
    const now = new Date().toISOString();
    this.db.raw.prepare('INSERT OR REPLACE INTO chat_threads(thread_id, title, persona_id, created_at, updated_at, archived) VALUES(?,?,?,?,?,0)')
      .run(threadId, input.title || '新会话', input.personaId || null, now, now);
    return threadId;
  }

  setPersona(threadId: string, personaId: string, systemPrompt: string): void {
    this.db.raw.prepare('UPDATE chat_threads SET persona_id=?, system_prompt=?, updated_at=? WHERE thread_id=?')
      .run(personaId, systemPrompt, new Date().toISOString(), threadId);
  }

  private archiveBatch(threadId: string, messages: Array<{ messageId: string; role: string; content: string; createdAt: string }>): string | null {
    if (!this.dataCore || messages.length === 0) return null;
    const created = this.dataCore.createObject({
      namespace: 'sessions',
      logicalPath: `/threads/${threadId}/${Date.now()}.json`,
      kind: 'structured_record',
      mimeType: 'application/json',
      data: Buffer.from(JSON.stringify({ threadId, messages }, null, 2), 'utf8'),
      tags: ['session_history'],
    }, { principalId: 'chat-core' });
    // 新版本时拿最新 Pinned ref；首版 createObject 已给 headVersionId
    const meta = this.dataCore.getMeta ? this.dataCore.getMeta(created.objectId, created.namespace) || created : created;
    const v = meta.headVersionId || created.headVersionId;
    return v ? `pig://sessions/${created.objectId}@${String(v).startsWith('sha256:') ? v : 'sha256:' + v}` : `pig://sessions/${created.objectId}`;
  }

  appendMessage(input: { threadId: string; role: 'user' | 'assistant' | 'system' | 'tool'; content: string }): string {
    const messageId = `msg_${crypto.randomBytes(8).toString('hex')}`;
    const createdAt = new Date().toISOString();
    // 单条即时归档不可变 Object（简单可靠），多消息归档批次在 archiveThread 汇总
    let objectRef: string | null = null;
    if (this.dataCore) {
      try {
        objectRef = this.archiveBatch(input.threadId, [{ messageId, role: input.role, content: input.content, createdAt }]);
      } catch { objectRef = null; }
    }
    this.db.tx(() => {
      this.db.raw.prepare('INSERT INTO chat_messages(message_id, thread_id, role, object_ref, content_cache, created_at) VALUES(?,?,?,?,?,?)')
        .run(messageId, input.threadId, input.role, objectRef, input.content, createdAt);
      this.db.raw.prepare('UPDATE chat_threads SET updated_at=?, last_object_ref=COALESCE(?, last_object_ref) WHERE thread_id=?')
        .run(createdAt, objectRef, input.threadId);
    });
    return messageId;
  }

  getHistory(threadId: string, limit = 50): Array<{ messageId: string; role: string; content: string; objectRef?: string | null; createdAt: string }> {
    const rows = this.db.raw.prepare('SELECT message_id, role, object_ref, content_cache, created_at FROM chat_messages WHERE thread_id=? ORDER BY created_at DESC LIMIT ?')
      .all(threadId, limit) as Array<Record<string, unknown>>;
    return rows.reverse().map(r => ({
      messageId: String(r.message_id), role: String(r.role), content: String(r.content_cache),
      objectRef: r.object_ref ? String(r.object_ref) : null, createdAt: String(r.created_at),
    }));
  }

  getContextRefs(threadId: string, limit = 10): string[] {
    const rows = this.db.raw.prepare('SELECT DISTINCT object_ref FROM chat_messages WHERE thread_id=? AND object_ref IS NOT NULL ORDER BY created_at DESC LIMIT ?')
      .all(threadId, limit) as Array<{ object_ref: string }>;
    return rows.map(r => r.object_ref);
  }

  archiveThread(threadId: string): { ok: boolean; batchObjectRef?: string | null; messageCount: number } {
    const hist = this.getHistory(threadId, 1000);
    const batchRef = this.archiveBatch(threadId, hist);
    this.db.raw.prepare('UPDATE chat_threads SET archived=1, updated_at=?, last_object_ref=COALESCE(?, last_object_ref) WHERE thread_id=?')
      .run(new Date().toISOString(), batchRef, threadId);
    if (this.events?.publish) {
      this.events.publish({
        type: 'ai.pig.session.archived',
        source: 'pig://runtime/core/chat',
        subject: threadId,
        data: { threadId, batchObjectRef: batchRef, messageCount: hist.length },
      });
    }
    return { ok: true, batchObjectRef: batchRef, messageCount: hist.length };
  }

  listThreads(): Array<Record<string, unknown>> {
    const rows = this.db.raw.prepare('SELECT * FROM chat_threads ORDER BY updated_at DESC').all() as Array<Record<string, unknown>>;
    return rows.map(r => ({
      threadId: r.thread_id, title: r.title, personaId: r.persona_id, systemPrompt: r.system_prompt,
      createdAt: r.created_at, updatedAt: r.updated_at, lastObjectRef: r.last_object_ref, archived: Boolean(r.archived),
    }));
  }

  close(): void { if (this.ownsDb) this.db.close(); }
}
