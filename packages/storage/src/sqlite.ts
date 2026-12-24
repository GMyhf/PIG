import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

/**
 * Synchronous SQLite wrapper around Node built-in node:sqlite DatabaseSync.
 * Rule: never `await` inside `tx(fn)` — all DB work in a transaction is synchronous.
 */
export class SqliteDb {
  readonly raw: DatabaseSync;
  private depth = 0;
  private closed = false;

  constructor(filePath: string, opts?: { memory?: boolean }) {
    const isMemory = opts?.memory === true || filePath === ':memory:';
    if (!isMemory && filePath !== ':memory:') {
      fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
    }
    this.raw = new DatabaseSync(isMemory ? ':memory:' : filePath);
    if (!isMemory) {
      this.raw.exec('PRAGMA journal_mode = WAL;');
    }
    this.raw.exec('PRAGMA foreign_keys = ON;');
    this.raw.exec('PRAGMA busy_timeout = 5000;');
  }

  /**
   * Synchronous transaction. Nested calls use SAVEPOINT sp_<depth>.
   * Never pass an async function here.
   */
  tx<T>(fn: () => T): T {
    if (this.closed) throw new Error('SqliteDb is closed');
    const level = this.depth;
    const savepoint = `sp_${level + 1}`;
    if (level === 0) {
      this.raw.exec('BEGIN IMMEDIATE;');
    } else {
      this.raw.exec(`SAVEPOINT ${savepoint};`);
    }
    this.depth++;
    try {
      const result = fn();
      if (result !== null && typeof result === 'object' && typeof (result as { then?: unknown }).then === 'function') {
        throw new Error('SqliteDb.tx callback must be synchronous (no Promise / await inside tx)');
      }
      this.depth--;
      if (level === 0) {
        this.raw.exec('COMMIT;');
      } else {
        this.raw.exec(`RELEASE SAVEPOINT ${savepoint};`);
      }
      return result;
    } catch (err) {
      this.depth--;
      try {
        if (level === 0) {
          this.raw.exec('ROLLBACK;');
        } else {
          this.raw.exec(`ROLLBACK TO SAVEPOINT ${savepoint};`);
          this.raw.exec(`RELEASE SAVEPOINT ${savepoint};`);
        }
      } catch {
        // ignore rollback cleanup errors and rethrow original error
      }
      throw err;
    }
  }

  migrate(migrations: Array<Migration>): void {
    this.raw.exec(
      'CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT, applied_at TEXT)',
    );
    const appliedRows = this.raw.prepare('SELECT version FROM schema_migrations').all() as Array<{ version: number }>;
    const applied = new Set(appliedRows.map((r) => Number(r.version)));
    const sorted = [...migrations].sort((a, b) => a.version - b.version);
    for (const m of sorted) {
      if (applied.has(m.version)) continue;
      this.tx(() => {
        this.raw.exec(m.sql);
        this.raw
          .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(m.version, m.name, new Date().toISOString());
      });
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.raw.close();
    } catch {
      // already closed
    }
  }
}
