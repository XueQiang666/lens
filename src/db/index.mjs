import { DatabaseSync } from 'node:sqlite';
import { migrations, CURRENT_SCHEMA_VERSION } from './migrations.mjs';

export function openDatabase(dbPath, { readOnly = false } = {}) {
  const db = new DatabaseSync(dbPath, { readOnly });
  if (!readOnly) {
    db.exec('PRAGMA journal_mode = WAL');
    // serve writes continuously while the user runs CLI writers (recap, price
    // set, ingest, backup). Without a busy timeout the second writer throws
    // SQLITE_BUSY immediately; wait out short competing transactions instead.
    db.exec('PRAGMA busy_timeout = 5000');
    runMigrations(db);
  }
  return db;
}

export function runMigrations(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_version (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`);

  const applied = new Set(
    db.prepare('SELECT version FROM schema_version').all().map((row) => row.version),
  );

  for (const migration of [...migrations].sort((a, b) => a.version - b.version)) {
    if (applied.has(migration.version)) continue;
    db.exec('BEGIN');
    try {
      migration.up(db);
      db.prepare('INSERT INTO schema_version(version, name, applied_at) VALUES (?, ?, ?)').run(
        migration.version,
        migration.name,
        new Date().toISOString(),
      );
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
}

export function schemaVersion(db) {
  const row = db.prepare('SELECT MAX(version) AS version FROM schema_version').get();
  return row?.version ?? 0;
}

export function listTables(db) {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((row) => row.name);
}

export function listIndexes(db) {
  return db
    .prepare("SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all();
}

export function closeDatabase(db) {
  db?.close();
}

export { CURRENT_SCHEMA_VERSION };
