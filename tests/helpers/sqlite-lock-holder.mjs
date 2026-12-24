// Holds a real SQLite IMMEDIATE write transaction lock for a fixed duration so that
// another SqliteDb instance exercises PRAGMA busy_timeout serialization (not fake mocks).
// Usage: node sqlite-lock-holder.mjs <dbPath> <holdMs>
import { fileURLToPath, pathToFileURL } from 'node:url';

const storageModuleUrl = pathToFileURL(
  fileURLToPath(new URL('../../packages/storage/dist/index.js', import.meta.url)),
).href;
const { SqliteDb } = await import(storageModuleUrl);

const dbPath = process.argv[2];
const holdMs = Number(process.argv[3] || 700);
const db = new SqliteDb(dbPath);

try {
  db.raw.exec('BEGIN IMMEDIATE;');
  process.stdout.write('LOCKED\n', () => {
    setTimeout(() => {
      try {
        db.raw.exec('COMMIT;');
        db.close();
        process.exit(0);
      } catch (err) {
        process.stderr.write(String(err && err.stack ? err.stack : err) + '\n');
        try { db.close(); } catch { /* ignore */ }
        process.exit(1);
      }
    }, holdMs);
  });
} catch (err) {
  process.stderr.write(String(err && err.stack ? err.stack : err) + '\n');
  try { db.close(); } catch { /* ignore */ }
  process.exit(1);
}
