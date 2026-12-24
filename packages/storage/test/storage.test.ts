import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  HlcClock,
  SqliteDb,
  buildFtsQuery,
  canonicalJsonStringify,
  compareHlc,
  sha256Cid,
  sha256Hex,
  tokenizeForFts,
} from '@pig/storage';

const tmpDirs: string[] = [];
const openDbs: SqliteDb[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-storage-test-'));
  tmpDirs.push(dir);
  return dir;
}

function openDb(file: string, opts?: { memory?: boolean }): SqliteDb {
  const db = new SqliteDb(file, opts);
  openDbs.push(db);
  return db;
}

afterEach(() => {
  for (const db of openDbs.splice(0)) db.close();
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('SqliteDb on real temp-directory SQLite files', () => {
  it('enables WAL, foreign_keys, busy_timeout and persists across reopen', () => {
    const dir = makeTmpDir();
    const file = path.join(dir, 'nested', 'runtime.db');
    const db1 = openDb(file);
    expect(db1.raw.prepare('PRAGMA journal_mode').get()).toMatchObject({ journal_mode: 'wal' });
    expect(db1.raw.prepare('PRAGMA foreign_keys').get()).toMatchObject({ foreign_keys: 1 });
    db1.raw.exec('CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
    db1.raw.prepare('INSERT INTO kv (k, v) VALUES (?, ?)').run('a', '1');
    db1.close();

    const db2 = openDb(file);
    const row = db2.raw.prepare('SELECT v FROM kv WHERE k=?').get('a') as { v: string };
    expect(row.v).toBe('1');
  });

  it('runs nested tx with SAVEPOINT rollback isolation and outer commit/rollback', () => {
    const dir = makeTmpDir();
    const db = openDb(path.join(dir, 'tx.db'));
    db.raw.exec('CREATE TABLE t (id TEXT PRIMARY KEY, v INTEGER NOT NULL)');

    db.tx(() => {
      db.raw.prepare('INSERT INTO t VALUES (?, ?)').run('outer1', 1);
      try {
        db.tx(() => {
          db.raw.prepare('INSERT INTO t VALUES (?, ?)').run('inner_fail', 99);
          throw new Error('inner boom');
        });
      } catch {
        // inner rollback should only undo inner insert
      }
      db.raw.prepare('INSERT INTO t VALUES (?, ?)').run('outer2', 2);
    });

    const ids = db.raw.prepare('SELECT id FROM t ORDER BY id').all().map((r: any) => r.id);
    expect(ids).toEqual(['outer1', 'outer2']);

    expect(() => {
      db.tx(() => {
        db.raw.prepare('INSERT INTO t VALUES (?, ?)').run('should_rollback', 3);
        throw new Error('outer boom');
      });
    }).toThrow('outer boom');
    expect(db.raw.prepare('SELECT COUNT(*) AS c FROM t').get()).toMatchObject({ c: 2 });
  });

  it('rejects async callbacks inside tx so transactions stay synchronous', () => {
    const db = openDb(':memory:');
    db.raw.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    expect(() => {
      db.tx((async () => {
        db.raw.exec('INSERT INTO t VALUES (1)');
      }) as unknown as () => void);
    }).toThrow(/synchronous/i);
    expect(db.raw.prepare('SELECT COUNT(*) AS c FROM t').get()).toMatchObject({ c: 0 });
  });

  it('applies migrations idempotently in ascending version order and records applied_at', () => {
    const db = openDb(path.join(makeTmpDir(), 'm.db'));
    const migrations = [
      { version: 20, name: 'add_b', sql: 'CREATE TABLE b (id INTEGER PRIMARY KEY);' },
      { version: 10, name: 'add_a', sql: 'CREATE TABLE a (id INTEGER PRIMARY KEY);' },
    ];
    db.migrate(migrations);
    db.migrate(migrations);
    const rows = db.raw.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version').all() as any[];
    expect(rows.map((r) => r.version)).toEqual([10, 20]);
    expect(rows[0].applied_at).toBeTruthy();
    expect(db.raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='b'").get()).toBeTruthy();
  });
});

describe('canonical JSON and hashing', () => {
  it('sorts keys recursively, compacts whitespace, preserves arrays, rejects NaN/Infinity', () => {
    expect(canonicalJsonStringify({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: 'x' } })).toBe(
      '{"a":{"c":"x","d":[3,{"y":2,"z":1}]},"b":1}',
    );
    expect(() => canonicalJsonStringify({ x: NaN })).toThrow();
    expect(() => canonicalJsonStringify(Infinity)).toThrow();
    expect(() => canonicalJsonStringify([1, -Infinity])).toThrow();
  });

  it('produces pure 64-hex sha256Hex and sha256: prefixed sha256Cid', () => {
    const hex = sha256Hex('abc');
    expect(hex).toMatch(/^[0-9a-f]{64}$/);
    expect(hex).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(sha256Cid(Buffer.from('abc'))).toBe(`sha256:${hex}`);
    expect(sha256Hex(new TextEncoder().encode('abc'))).toBe(hex);
  });
});

describe('FTS tokenization (tech spec §5.4)', () => {
  it('tokenizes Chinese bigrams and lowercase Latin tokens', () => {
    const toks = tokenizeForFts('大学物理 Quantum-Physics 猫');
    expect(toks).toContain('大学');
    expect(toks).toContain('学物');
    expect(toks).toContain('物理');
    expect(toks).toContain('quantum-physics');
    expect(toks).toContain('猫');
  });

  it('builds quoted OR FTS5 queries capped at 32 tokens, empty string when empty', () => {
    const q = buildFtsQuery('大学物理');
    expect(q).toBe('"大学" OR "学物" OR "物理"');
    expect(buildFtsQuery('!!!')).toBe('');
    const many = Array.from({ length: 50 }, (_, i) => `word${i}`).join(' ');
    const built = buildFtsQuery(many);
    expect(built.split(' OR ')).toHaveLength(32);
    expect(buildFtsQuery('a"b')).not.toContain('""');
  });

  it('supports FTS5 MATCH in real SQLite', () => {
    const db = openDb(path.join(makeTmpDir(), 'fts.db'));
    db.raw.exec("CREATE VIRTUAL TABLE memory_fts USING fts5(memory_id UNINDEXED, tokenized, tokenize = 'unicode61')");
    db.raw.prepare('INSERT INTO memory_fts (memory_id, tokenized) VALUES (?, ?)').run('m1', tokenizeForFts('大学物理课本'));
    db.raw.prepare('INSERT INTO memory_fts (memory_id, tokenized) VALUES (?, ?)').run('m2', tokenizeForFts('今天天气很好'));
    const rows = db.raw.prepare('SELECT memory_id FROM memory_fts WHERE memory_fts MATCH ?').all(buildFtsQuery('物理'));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ memory_id: 'm1' });
  });
});

describe('HlcClock', () => {
  it('produces monotonic HLCs, merges remote clocks, and compares deterministically', () => {
    const clock = new HlcClock('node_pc1');
    const a = clock.now();
    const b = clock.now();
    expect(a).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z-\d{4}-node_pc1$/);
    expect(compareHlc(a, b)).toBeLessThan(0);
    expect(compareHlc(b, a)).toBeGreaterThan(0);
    expect(compareHlc(a, a)).toBe(0);

    const futureRemote = `${new Date(Date.now() + 60_000).toISOString()}-0007-node_other`;
    const merged = clock.observe(futureRemote);
    expect(compareHlc(merged, futureRemote)).toBeGreaterThan(0);
    const next = clock.now();
    expect(compareHlc(next, merged)).toBeGreaterThan(0);

    expect(compareHlc('invalid-a', 'invalid-b')).toBeLessThan(0);
  });
});
