import { DatabaseSync } from 'node:sqlite';

import { closeDatabase } from '../db/index.mjs';

// The memory library is a separate sqlite file with its own schema lineage
// (starting at version 1), so usage-db migrations and memory migrations never
// interfere. FTS5 trigram powers Chinese substring recall; two-character
// queries (which trigram cannot index) fall back to LIKE in the store layer.
export const MEMORY_SCHEMA_VERSION = 4;

export const memoryMigrations = [
  {
    version: 4,
    name: 'memory-collect',
    up(db) {
      db.exec(`
CREATE TABLE memory_collect_state (
  source TEXT PRIMARY KEY,
  state_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`);
    },
  },
  {
    version: 3,
    name: 'call-analytics',
    up(db) {
      db.exec(`
ALTER TABLE memory_mcp_call ADD COLUMN query_id TEXT;
ALTER TABLE memory_mcp_call ADD COLUMN detail TEXT;
ALTER TABLE memory_feedback ADD COLUMN note TEXT;
CREATE INDEX idx_memory_mcp_call_query ON memory_mcp_call(query_id);
`);
    },
  },
  {
    version: 2,
    name: 'embedding-worker',
    up(db) {
      db.exec(`
ALTER TABLE memory_item ADD COLUMN embedding_attempts INTEGER NOT NULL DEFAULT 0;

CREATE TABLE memory_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`);
    },
  },
  {
    version: 1,
    name: 'init',
    up(db) {
      db.exec(`
CREATE TABLE memory_item (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL DEFAULT 'note',
  scope TEXT NOT NULL DEFAULT 'global',
  project_key TEXT,
  session_id TEXT,
  title TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'manual',
  trust TEXT NOT NULL DEFAULT 'reported',
  content_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  superseded_by INTEGER,
  conflicted_with TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  access_count INTEGER NOT NULL DEFAULT 0,
  last_access_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  embedding_status TEXT NOT NULL DEFAULT 'pending',
  embedding_model TEXT,
  embedding_dim INTEGER,
  embedding BLOB,
  tags TEXT NOT NULL DEFAULT ''
);

CREATE INDEX idx_memory_scope_project ON memory_item(scope, project_key);
CREATE INDEX idx_memory_status ON memory_item(status);
CREATE INDEX idx_memory_source ON memory_item(source);
CREATE INDEX idx_memory_session ON memory_item(session_id);
CREATE INDEX idx_memory_title_active ON memory_item(title) WHERE status = 'active';
CREATE UNIQUE INDEX idx_memory_hash_active ON memory_item(content_hash) WHERE status = 'active';

CREATE TABLE memory_tag (
  item_id INTEGER NOT NULL,
  tag TEXT NOT NULL,
  PRIMARY KEY (item_id, tag)
);

CREATE TABLE memory_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  action TEXT NOT NULL,
  item_id INTEGER,
  source TEXT,
  content_hash TEXT,
  threat_type TEXT,
  detail TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX idx_memory_audit_time ON memory_audit(created_at);

CREATE TABLE memory_mcp_call (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client TEXT,
  tool TEXT NOT NULL,
  query_hash TEXT,
  result_count INTEGER,
  latency_ms INTEGER,
  ok INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_memory_mcp_call_time ON memory_mcp_call(created_at);

CREATE TABLE memory_feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  query_id TEXT NOT NULL,
  item_id INTEGER NOT NULL,
  verdict TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_memory_feedback_query ON memory_feedback(query_id);

CREATE VIRTUAL TABLE memory_fts USING fts5(
  title, body, tags,
  content='memory_item',
  content_rowid='id',
  tokenize='trigram'
);

CREATE TRIGGER memory_fts_insert AFTER INSERT ON memory_item BEGIN
  INSERT INTO memory_fts(rowid, title, body, tags) VALUES (new.id, new.title, new.body, new.tags);
END;

CREATE TRIGGER memory_fts_update AFTER UPDATE OF title, body, tags ON memory_item
WHEN old.title IS NOT new.title OR old.body IS NOT new.body OR old.tags IS NOT old.tags
BEGIN
  INSERT INTO memory_fts(memory_fts, rowid, title, body, tags) VALUES ('delete', old.id, old.title, old.body, old.tags);
  INSERT INTO memory_fts(rowid, title, body, tags) VALUES (new.id, new.title, new.body, new.tags);
END;

CREATE TRIGGER memory_fts_delete AFTER DELETE ON memory_item BEGIN
  INSERT INTO memory_fts(memory_fts, rowid, title, body, tags) VALUES ('delete', old.id, old.title, old.body, old.tags);
END;
`);
    },
  },
];

function busySleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Flipping a fresh database file into WAL takes an exclusive moment, and a
// concurrent opener of the same new file gets an immediate SQLITE_BUSY (the
// journal-mode pragma does not wait out the busy handler here). Tolerate the
// race when a sibling opener already won (the file ends up WAL anyway) and
// back off briefly otherwise.
function setWalMode(db) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      db.exec('PRAGMA journal_mode = WAL');
      return;
    } catch (error) {
      const row = db.prepare('PRAGMA journal_mode').get();
      if (row && /wal/i.test(String(row.journal_mode))) return;
      if (attempt >= 5) throw error;
      busySleep(attempt * 50);
    }
  }
}

export function openMemoryDatabase(dbPath, { readOnly = false } = {}) {
  // allowExtension permits the sqlite-vec loader (M31); the flag only grants
  // the capability and loads nothing by itself.
  const db = new DatabaseSync(dbPath, { readOnly, allowExtension: true });
  // Wait out short competing writers even for read-only sessions (audit
  // reads run concurrently with CLI writes).
  db.exec('PRAGMA busy_timeout = 5000');
  if (!readOnly) {
    setWalMode(db);
    runMemoryMigrations(db);
  }
  return db;
}

export function runMemoryMigrations(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_version (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`);

  const applied = new Set(
    db.prepare('SELECT version FROM schema_version').all().map((row) => row.version),
  );

  for (const migration of [...memoryMigrations].sort((a, b) => a.version - b.version)) {
    if (applied.has(migration.version)) continue;
    db.exec('BEGIN IMMEDIATE');
    try {
      // Re-check under the write lock: a concurrent opener may have committed
      // this migration between our fast-path read and acquiring the lock.
      const alreadyApplied = db.prepare('SELECT 1 FROM schema_version WHERE version = ?').get(migration.version);
      if (alreadyApplied) {
        db.exec('COMMIT');
        continue;
      }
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

export function memorySchemaVersion(db) {
  const row = db.prepare('SELECT MAX(version) AS version FROM schema_version').get();
  return row?.version ?? 0;
}

export function memoryTableNames(db) {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((row) => row.name);
}

export function memoryIndexNames(db) {
  return db
    .prepare("SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all();
}

export { closeDatabase };
