import { DatabaseSync } from 'node:sqlite';
import { migrations, CURRENT_SCHEMA_VERSION } from './migrations.mjs';
import { assertSqliteRuntime } from './runtime.mjs';

const REQUIRED_TABLES = [
  'usage_event', 'credit_event', 'activity_session', 'source_state', 'ingest_run', 'schema_version',
  'session', 'project', 'model_price', 'calibration', 'alert', 'credit_account',
  'account_sync_state', 'account_audit', 'recap_session', 'recap_day', 'recap_todo', 'recap_skill',
  'recap_todo_state', 'recap_todo_audit',
];

function databaseError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function missingRequiredTables(db) {
  const tables = new Set(listTables(db));
  return REQUIRED_TABLES.filter((table) => !tables.has(table));
}

export function validateDatabase(db, { readOnly = false } = {}) {
  const tables = new Set(listTables(db));
  if (!tables.has('schema_version')) throw databaseError('database_schema_invalid', 'database schema_version table is missing');
  const version = schemaVersion(db);
  if (version > CURRENT_SCHEMA_VERSION) {
    throw databaseError('database_schema_newer', `database schema ${version} is newer than supported schema ${CURRENT_SCHEMA_VERSION}`);
  }
  const missing = missingRequiredTables(db);
  if (missing.length) throw databaseError('database_schema_invalid', `database is missing required tables: ${missing.join(', ')}`);
  if (!readOnly) {
    const checks = db.prepare('PRAGMA quick_check').all();
    if (checks.length !== 1 || checks[0].quick_check !== 'ok') {
      throw databaseError('database_integrity_failed', 'database quick_check failed');
    }
  }
}

export function openDatabase(dbPath, { readOnly = false } = {}) {
  const db = new DatabaseSync(dbPath, { readOnly, enableForeignKeyConstraints: false });
  try {
    assertSqliteRuntime(db);
    if (!readOnly) {
      db.exec('PRAGMA busy_timeout = 5000');
      db.exec('PRAGMA journal_mode = WAL');
      runMigrations(db);
    }
    db.exec('PRAGMA foreign_keys = ON');
    if (db.prepare('PRAGMA foreign_keys').get()?.foreign_keys !== 1) {
      throw databaseError('database_foreign_keys_unavailable', 'database foreign key enforcement could not be enabled');
    }
    validateDatabase(db, { readOnly });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function runMigrations(db) {
  let current = 0;
  const hasVersionTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_version'").get();
  if (hasVersionTable) {
    current = db.prepare('SELECT MAX(version) AS version FROM schema_version').get()?.version ?? 0;
    if (current >= CURRENT_SCHEMA_VERSION) {
      const missing = missingRequiredTables(db);
      if (missing.length) throw databaseError('database_schema_invalid', `database is missing required tables: ${missing.join(', ')}`);
      return { from: current, to: current, applied: [] };
    }
  }
  const appliedReports = [];
  db.exec('BEGIN IMMEDIATE');
  try {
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
      const details = migration.up(db);
      db.prepare('INSERT INTO schema_version(version, name, applied_at) VALUES (?, ?, ?)').run(
        migration.version,
        migration.name,
        new Date().toISOString(),
      );
      appliedReports.push({ version: migration.version, name: migration.name, ...(details ?? {}) });
      applied.add(migration.version);
    }
    db.exec('COMMIT');
    return { from: current, to: schemaVersion(db), applied: appliedReports };
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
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
