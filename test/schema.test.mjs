import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { closeDatabase, listIndexes, listTables, openDatabase, runMigrations, schemaVersion } from '../src/db/index.mjs';
import { CURRENT_SCHEMA_VERSION, migrations } from '../src/db/migrations.mjs';
import { recapTodoKey } from '../src/recap/todo-state.mjs';
import { upsertPriceRow } from '../src/pricing/store.mjs';
import { recordIngestRun } from '../src/store/state.mjs';
import { makeTempHome } from './helpers.mjs';

const EXPECTED_TABLES = [
  'usage_event',
  'session',
  'project',
  'source_state',
  'ingest_run',
  'model_price',
  'calibration',
  'alert',
  'credit_event',
  'activity_session',
  'credit_account',
  'account_sync_state',
  'account_audit',
  'schema_version',
];

const EXPECTED_INDEXES = [
  'idx_event_ts',
  'idx_event_day',
  'idx_event_source_ts',
  'idx_event_project_ts',
  'idx_event_model_ts',
  'idx_event_session',
  'idx_ingest_source_time',
  'idx_ingest_source_finished',
  'idx_ingest_active_error',
  'idx_alert_ts',
  'idx_alert_kind_source',
  'idx_model_price_scope',
  'idx_credit_event_ts',
  'idx_credit_event_day',
  'idx_credit_event_source_ts',
  'idx_credit_event_project_ts',
  'idx_credit_event_model_ts',
  'idx_credit_event_session',
  'idx_activity_session_day',
  'idx_activity_session_source_day',
  'idx_activity_session_role',
  'idx_usage_event_turn',
  'idx_credit_event_turn',
  'idx_credit_account_subject',
  'idx_credit_account_source_status',
  'idx_account_sync_retry',
  'idx_account_audit_account_time',
];

test('migrations create the full schema', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const tables = listTables(db);
    const indexes = listIndexes(db).map((row) => row.name);

    for (const table of EXPECTED_TABLES) assert.ok(tables.includes(table), `missing table ${table}`);
    for (const index of EXPECTED_INDEXES) assert.ok(indexes.includes(index), `missing index ${index}`);
    assert.equal(schemaVersion(db), CURRENT_SCHEMA_VERSION);

    const unique = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'usage_event'")
      .get();
    assert.match(unique.sql, /UNIQUE\(source, event_id\)/);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('migrations are idempotent across reopens', () => {
  const { dbPath, cleanup } = makeTempHome();
  const first = openDatabase(dbPath);
  closeDatabase(first);
  const second = openDatabase(dbPath);
  try {
    assert.equal(schemaVersion(second), CURRENT_SCHEMA_VERSION);
    assert.equal(second.prepare('SELECT COUNT(*) AS c FROM schema_version').get().c, CURRENT_SCHEMA_VERSION);
  } finally {
    closeDatabase(second);
    cleanup();
  }
});

test('migration v12 deactivates legacy errors and adds retention audit fields', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`CREATE TABLE schema_version (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`);
    for (const migration of migrations.filter((entry) => entry.version <= 11)) {
      migration.up(db);
      db.prepare('INSERT INTO schema_version(version, name, applied_at) VALUES (?, ?, ?)').run(
        migration.version,
        migration.name,
        '2026-11-26T00:00:00.000Z',
      );
    }
    const insert = db.prepare(
      `INSERT INTO ingest_run
        (source, started_at, finished_at, files_scanned, bytes_read, rows_new, rows_dup, rows_bad, error, error_fingerprint, active)
       VALUES (?, '2026-11-26T00:00:00.000Z', '2026-11-26T00:00:01.000Z', 1, 1, ?, 0, 0, ?, ?, ?)`,
    );
    insert.run('legacy-ok', 0, null, null, 0);
    insert.run('legacy-error', 0, 'old failure', null, 1);
    insert.run('current-error', 0, 'current failure', 'a'.repeat(64), 1);

    runMigrations(db);

    assert.equal(schemaVersion(db), CURRENT_SCHEMA_VERSION);
    const columnInfo = db.prepare('PRAGMA table_info(ingest_run)').all();
    const columns = columnInfo.map((column) => column.name);
    assert.ok(columns.includes('rows_updated'));
    assert.ok(columns.includes('state_transition'));
    for (const name of ['rows_updated', 'state_transition']) {
      const column = columnInfo.find((item) => item.name === name);
      assert.equal(column.notnull, 1);
      assert.equal(column.dflt_value, '0');
    }
    const rows = db.prepare('SELECT source, active, error_fingerprint FROM ingest_run ORDER BY id').all();
    assert.deepEqual(rows.map(({ source, active }) => ({ source, active })), [
      { source: 'legacy-ok', active: 0 },
      { source: 'legacy-error', active: 0 },
      { source: 'current-error', active: 1 },
    ]);
    assert.equal(rows[2].error_fingerprint, 'a'.repeat(64));
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('migration v12 repairs large legacy error history without touching business tables', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`CREATE TABLE schema_version (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`);
    for (const migration of migrations.filter((entry) => entry.version <= 11)) {
      migration.up(db);
      db.prepare('INSERT INTO schema_version(version, name, applied_at) VALUES (?, ?, ?)').run(
        migration.version, migration.name, '2026-11-26T00:00:00.000Z',
      );
    }
    db.prepare("INSERT INTO usage_event(source,event_id,ts_utc,ingested_at) VALUES('legacy','e1','2026-11-26T00:00:00Z','2026-11-26T00:00:00Z')").run();
    db.prepare("INSERT INTO credit_event(source,event_id,ts_utc,ts_local_day,credits,credit_unit,ingested_at,updated_at) VALUES('legacy','c1','2026-11-26T00:00:00Z','2026-11-26',1,'credit','2026-11-26T00:00:00Z','2026-11-26T00:00:00Z')").run();
    db.prepare("INSERT INTO source_state(source,cursor_json,updated_at) VALUES('legacy','{}','2026-11-26T00:00:00Z')").run();
    const insert = db.prepare(`INSERT INTO ingest_run
      (source,started_at,finished_at,files_scanned,bytes_read,rows_new,rows_dup,rows_bad,error)
      VALUES ('legacy','2026-11-26T00:00:00Z','2026-11-26T00:00:01Z',1,1,0,0,0,'old failure')`);
    db.exec('BEGIN');
    for (let i = 0; i < 10000; i += 1) insert.run();
    db.exec('COMMIT');

    runMigrations(db);

    const legacy = db.prepare("SELECT COUNT(*) c, SUM(active) active, SUM(rows_updated) updated, SUM(state_transition) transitions FROM ingest_run WHERE source='legacy'").get();
    assert.equal(legacy.c, 10000);
    assert.equal(legacy.active, 0);
    assert.equal(legacy.updated, 0);
    assert.equal(legacy.transitions, 0);
    recordIngestRun(db, {
      source: 'legacy', startedAt: '2026-11-26T00:00:02Z', finishedAt: '2026-11-26T00:00:03Z', error: 'new failure',
    });
    assert.equal(db.prepare("SELECT COUNT(*) c FROM ingest_run WHERE source='legacy'").get().c, 200);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM ingest_run WHERE source='legacy' AND active=0").get().c, 199);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM ingest_run WHERE source='legacy' AND active=1 AND error='new failure'").get().c, 1);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM usage_event').get().c, 1);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM credit_event').get().c, 1);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM source_state').get().c, 1);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('migration v14 adds Qoder turn priority columns and triggers without touching business rows', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`CREATE TABLE schema_version (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`);
    for (const migration of migrations.filter((entry) => entry.version <= 13)) {
      migration.up(db);
      db.prepare('INSERT INTO schema_version(version, name, applied_at) VALUES (?, ?, ?)').run(
        migration.version, migration.name, '2026-11-27T00:00:00.000Z',
      );
    }
    db.prepare("INSERT INTO usage_event(source,event_id,session_id,ts_utc,ingested_at) VALUES('qoder','legacy','s1','2026-11-24T10:00:00Z','2026-11-24T10:00:00Z')").run();
    runMigrations(db);
    assert.equal(schemaVersion(db), CURRENT_SCHEMA_VERSION);
    const accountColumns = db.prepare('PRAGMA table_info(credit_account)').all().map((column) => column.name);
    assert.ok(accountColumns.includes('credential_ref'));
    assert.ok(!accountColumns.some((column) => /token|secret|password|cookie/i.test(column)));
    const auditColumns = db.prepare('PRAGMA table_info(account_audit)').all().map((column) => column.name);
    assert.ok(!auditColumns.some((column) => /payload|body|content|token|secret/i.test(column)));
    const usageColumns = db.prepare('PRAGMA table_info(usage_event)').all().map((column) => column.name);
    assert.ok(usageColumns.includes('turn_id'));
    assert.ok(usageColumns.includes('credits_excluded'));
    const triggers = db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' ORDER BY name").all().map((row) => row.name);
    assert.deepEqual(triggers, [
      'trg_credit_turn_usage_delete', 'trg_credit_turn_usage_insert', 'trg_credit_turn_usage_update',
      'trg_model_price_nonnegative_insert', 'trg_model_price_nonnegative_update',
      'trg_usage_credit_turn_insert', 'trg_usage_credit_turn_update',
    ]);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM usage_event WHERE event_id='legacy'").get().c, 1);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('migration v15 upgrades v14 triggers and preserves existing credit priority rows', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`CREATE TABLE schema_version (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`);
    for (const migration of migrations.filter((entry) => entry.version <= 14)) {
      migration.up(db);
      db.prepare('INSERT INTO schema_version(version, name, applied_at) VALUES (?, ?, ?)').run(
        migration.version, migration.name, '2026-11-27T00:00:00.000Z',
      );
    }
    db.exec(`
DROP TRIGGER trg_usage_credit_turn_update;
DROP TRIGGER trg_credit_turn_usage_update;
DROP TRIGGER trg_credit_turn_usage_delete;
CREATE TRIGGER trg_usage_credit_turn_update
AFTER UPDATE OF turn_id, credits ON usage_event
WHEN NEW.turn_id IS NOT NULL AND NEW.credits IS NOT NULL
BEGIN
  UPDATE usage_event SET credits_excluded = COALESCE(credits_excluded, NEW.credits), credits = NULL
   WHERE id = NEW.id AND EXISTS (SELECT 1 FROM credit_event c
    WHERE c.source=NEW.source AND c.session_id=NEW.session_id AND c.turn_id=NEW.turn_id);
END;
CREATE TRIGGER trg_credit_turn_usage_update
AFTER UPDATE OF turn_id, session_id, source ON credit_event
WHEN NEW.turn_id IS NOT NULL
BEGIN
  UPDATE usage_event SET credits=COALESCE(credits,credits_excluded),credits_excluded=NULL
   WHERE source=OLD.source AND session_id=OLD.session_id AND turn_id=OLD.turn_id AND credits_excluded IS NOT NULL;
  UPDATE usage_event SET credits_excluded=COALESCE(credits_excluded,credits),credits=NULL
   WHERE source=NEW.source AND session_id=NEW.session_id AND turn_id=NEW.turn_id AND credits IS NOT NULL;
END;
CREATE TRIGGER trg_credit_turn_usage_delete
AFTER DELETE ON credit_event
WHEN OLD.turn_id IS NOT NULL
BEGIN
  UPDATE usage_event SET credits=COALESCE(credits,credits_excluded),credits_excluded=NULL
   WHERE source=OLD.source AND session_id=OLD.session_id AND turn_id=OLD.turn_id AND credits_excluded IS NOT NULL;
END;
`);
    db.prepare(`INSERT INTO usage_event(source,event_id,session_id,turn_id,ts_utc,ts_local_day,credits,credit_unit,ingested_at)
      VALUES ('qoder','request-1','s1','turn-1','2026-11-24T10:00:00Z','2026-11-24',2,'qoder-credit','2026-11-24T10:00:00Z')`).run();
    db.prepare(`INSERT INTO credit_event(source,event_id,session_id,turn_id,ts_utc,ts_local_day,credits,credit_unit,ingested_at,updated_at)
      VALUES ('qoder','turn:s1:turn-1:a','s1','turn-1','2026-11-24T10:00:00Z','2026-11-24',5,'qoder-credit','2026-11-24T10:00:00Z','2026-11-24T10:00:00Z')`).run();
    db.prepare(`INSERT INTO credit_event(source,event_id,session_id,turn_id,ts_utc,ts_local_day,credits,credit_unit,ingested_at,updated_at)
      VALUES ('qoder','turn:s1:turn-1:b','s1','turn-1','2026-11-24T10:00:00Z','2026-11-24',1,'qoder-credit','2026-11-24T10:00:00Z','2026-11-24T10:00:00Z')`).run();
    db.prepare("DELETE FROM credit_event WHERE event_id='turn:s1:turn-1:a'").run();
    db.exec('DROP TRIGGER trg_usage_credit_turn_update');
    db.prepare("UPDATE usage_event SET credits=2,credits_excluded=NULL WHERE event_id='request-1'").run();
    db.exec('CREATE TRIGGER trg_usage_credit_turn_update AFTER UPDATE OF turn_id,credits ON usage_event BEGIN SELECT 1; END;');
    const before = db.prepare("SELECT credits,credits_excluded FROM usage_event WHERE event_id='request-1'").get();
    assert.equal(before.credits, 2);
    assert.equal(before.credits_excluded, null);
    runMigrations(db);
    assert.equal(schemaVersion(db), CURRENT_SCHEMA_VERSION);
    const repaired = db.prepare("SELECT credits,credits_excluded FROM usage_event WHERE event_id='request-1'").get();
    assert.equal(repaired.credits, null);
    assert.equal(repaired.credits_excluded, 2);
    db.prepare("UPDATE usage_event SET turn_id='turn-2' WHERE event_id='request-1'").run();
    const row = db.prepare("SELECT credits, credits_excluded FROM usage_event WHERE event_id='request-1'").get();
    assert.equal(row.credits, 2);
    assert.equal(row.credits_excluded, null);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('migration v18 keeps the raw token estimate beside the calibrated amount', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const columns = db.prepare('PRAGMA table_info(usage_event)').all().map((c) => c.name);
    assert.ok(columns.includes('tokens_in_est'), 'missing column tokens_in_est');
    assert.ok(columns.includes('tokens_out_est'), 'missing column tokens_out_est');
    const indexes = listIndexes(db).map((row) => row.name);
    assert.ok(indexes.includes('idx_event_source_model'), 'missing idx_event_source_model');
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('migration v17 adds recap todo workflow tables without touching business rows', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`CREATE TABLE schema_version (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`);
    for (const migration of migrations.filter((entry) => entry.version <= 15)) {
      migration.up(db);
      db.prepare('INSERT INTO schema_version(version, name, applied_at) VALUES (?, ?, ?)').run(
        migration.version, migration.name, '2026-11-27T00:00:00.000Z',
      );
    }
    db.prepare("INSERT INTO usage_event(source,event_id,ts_utc,ingested_at) VALUES('qoder','legacy','2026-11-27T00:00:00Z','2026-11-27T00:00:00Z')").run();
    runMigrations(db);
    assert.equal(schemaVersion(db), CURRENT_SCHEMA_VERSION);
    const tables = listTables(db);
    for (const table of ['credit_account', 'account_sync_state', 'account_audit', 'recap_todo_state', 'recap_todo_audit']) assert.ok(tables.includes(table));
    const accountColumns = db.prepare('PRAGMA table_info(credit_account)').all().map((column) => column.name);
    assert.ok(accountColumns.includes('credential_ref'));
    assert.ok(!accountColumns.some((column) => /token|secret|password|cookie/i.test(column)));
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM usage_event WHERE event_id='legacy'").get().c, 1);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('migration v19 gives recap todos full-text identities without losing legacy rows', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`CREATE TABLE schema_version (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`);
    for (const migration of migrations.filter((entry) => entry.version <= 18)) {
      migration.up(db);
      db.prepare('INSERT INTO schema_version(version, name, applied_at) VALUES (?, ?, ?)').run(
        migration.version, migration.name, '2026-11-27T00:00:00.000Z',
      );
    }
    db.prepare(`INSERT INTO recap_todo(source,session_id,ts_utc,project_key,quote)
      VALUES ('qoder','s1','2026-11-27T00:00:00.000Z','p1','待办：旧数据')`).run();
    const legacy = db.prepare('SELECT source, session_id, ts_utc, quote FROM recap_todo').get();
    const oldKey = recapTodoKey(legacy);
    db.prepare(`INSERT INTO recap_todo_state(todo_key,status,version,updated_at,updated_by)
      VALUES (?, 'confirmed', 2, '2026-11-27T00:00:00.000Z', 'tester')`).run(oldKey);
    db.prepare(`INSERT INTO recap_todo_audit(todo_key,from_status,to_status,action,operator,created_at)
      VALUES (?, 'candidate', 'confirmed', 'confirm', 'tester', '2026-11-27T00:00:00.000Z')`).run(oldKey);
    runMigrations(db);
    assert.equal(schemaVersion(db), CURRENT_SCHEMA_VERSION);
    const row = db.prepare('SELECT source, session_id, ts_utc, quote, text_hash FROM recap_todo').get();
    assert.equal(row.quote, '待办：旧数据');
    assert.match(row.text_hash, /^[a-f0-9]{64}$/);
    const newKey = recapTodoKey(row);
    assert.equal(db.prepare('SELECT status FROM recap_todo_state WHERE todo_key = ?').get(newKey)?.status, 'confirmed');
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM recap_todo_audit WHERE todo_key = ?').get(newKey).c, 1);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recap_todo_legacy'").get(), undefined);
    assert.ok(listIndexes(db).some((entry) => entry.name === 'idx_recap_todo_legacy_quote'));
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('migration v20 indexes recap todo keys without losing state or audit', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`CREATE TABLE schema_version (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`);
    for (const migration of migrations.filter((entry) => entry.version <= 19)) {
      migration.up(db);
      db.prepare('INSERT INTO schema_version(version, name, applied_at) VALUES (?, ?, ?)').run(
        migration.version, migration.name, '2026-11-27T00:00:00.000Z',
      );
    }
    const textHash = 'a'.repeat(64);
    db.prepare(`INSERT INTO recap_todo(source,session_id,ts_utc,project_key,quote,text_hash)
      VALUES ('qoder','s1','2026-11-27T00:00:00.000Z','p1','待办：旧数据',?)`).run(textHash);
    const key = recapTodoKey({ source: 'qoder', session_id: 's1', ts_utc: '2026-11-27T00:00:00.000Z', text_hash: textHash });
    db.prepare(`INSERT INTO recap_todo_state(todo_key,status,version,updated_at,updated_by)
      VALUES (?, 'confirmed', 2, '2026-11-27T00:00:00.000Z', 'tester')`).run(key);
    runMigrations(db);
    assert.equal(schemaVersion(db), CURRENT_SCHEMA_VERSION);
    assert.equal(db.prepare('SELECT todo_key FROM recap_todo').get().todo_key, key);
    assert.equal(db.prepare('SELECT status FROM recap_todo_state WHERE todo_key = ?').get(key)?.status, 'confirmed');
    assert.ok(listIndexes(db).some((entry) => entry.name === 'idx_recap_todo_key'));
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('openDatabase rejects future schemas and incomplete current schemas', () => {
  const { dbPath, cleanup } = makeTempHome();
  try {
    const db = openDatabase(dbPath);
    db.prepare('INSERT INTO schema_version(version, name, applied_at) VALUES (999, ?, ?)').run('future-schema', '2026-11-27T00:00:00.000Z');
    closeDatabase(db);
    assert.throws(() => openDatabase(dbPath), (error) => error.code === 'database_schema_newer');

    const incompletePath = dbPath.replace('.db', '-incomplete.db');
    const complete = openDatabase(incompletePath);
    closeDatabase(complete);
    const raw = new DatabaseSync(incompletePath);
    raw.exec('DROP TABLE usage_event');
    raw.close();
    assert.throws(() => openDatabase(incompletePath), (error) => error.code === 'database_schema_invalid');
  } finally {
    cleanup();
  }
});

test('a failed migration rolls back the whole batch and preserves the prior schema', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE schema_version (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)');
    for (const migration of migrations.filter((entry) => entry.version <= 15)) {
      migration.up(db);
      db.prepare('INSERT INTO schema_version(version, name, applied_at) VALUES (?, ?, ?)').run(
        migration.version, migration.name, '2026-11-27T00:00:00.000Z',
      );
    }
    db.exec('CREATE TABLE credit_account (account_id TEXT PRIMARY KEY)');
    assert.throws(() => runMigrations(db), /already exists/);
    assert.equal(db.prepare('SELECT MAX(version) AS version FROM schema_version').get().version, 15);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name);
    assert.ok(!tables.includes('account_sync_state'));
    assert.ok(!tables.includes('account_audit'));
    assert.ok(tables.includes('credit_account'));
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('source_state carries a coverage snapshot column', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const columns = db.prepare('PRAGMA table_info(source_state)').all().map((c) => c.name);
    assert.ok(columns.includes('coverage_json'), 'missing column coverage_json');
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('model_price carries reasoning price and provenance columns', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const columns = db.prepare('PRAGMA table_info(model_price)').all().map((c) => c.name);
    for (const col of ['reasoning_price', 'confidence', 'note', 'aliases_json', 'source', 'provider', 'is_manual']) {
      assert.ok(columns.includes(col), `missing column ${col}`);
    }
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('migration v9 preserves old prices and allows channel-scoped versions', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`CREATE TABLE schema_version (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`);
    for (const migration of migrations.filter((entry) => entry.version <= 8)) {
      migration.up(db);
      db.prepare('INSERT INTO schema_version(version, name, applied_at) VALUES (?, ?, ?)').run(
        migration.version,
        migration.name,
        '2026-11-24T00:00:00.000Z',
      );
    }
    db.prepare(
      `INSERT INTO model_price
        (model_key, currency, unit, input_price, output_price, version, fetched_at, confidence, aliases_json)
       VALUES ('qwen-max', 'CNY', '1M tokens', 2, 8, 'manual-v8', '2026-11-20T00:00:00.000Z', 'official', '["qmodel_latest"]')`,
    ).run();
    db.prepare(
      `INSERT INTO model_price
        (model_key, currency, unit, input_price, output_price, version, fetched_at, source_url)
       VALUES ('owner-model', 'USD', '1M tokens', 3, 9, 'owner-v2', '2026-11-20T00:00:00.000Z', NULL)`,
    ).run();
    db.prepare(
      `INSERT INTO model_price
        (model_key, currency, unit, input_price, output_price, version, fetched_at, source_url)
       VALUES ('deepseek-v4.1-flash', 'CNY', '1M tokens', 1, 4, '2026.09.24', '2026-09-23T10:00:00+08:00', 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing')`,
    ).run();

    migrations.find((entry) => entry.version === 9).up(db);

    const preserved = db.prepare("SELECT * FROM model_price WHERE model_key = 'qwen-max'").get();
    assert.equal(preserved.input_price, 2);
    assert.equal(preserved.output_price, 8);
    assert.equal(preserved.source, '');
    assert.equal(preserved.provider, '');
    assert.equal(preserved.is_manual, 1);
    assert.deepEqual(JSON.parse(preserved.aliases_json), ['qmodel_latest']);
    assert.equal(db.prepare("SELECT is_manual FROM model_price WHERE model_key = 'owner-model'").get().is_manual, 1);
    assert.equal(db.prepare("SELECT is_manual FROM model_price WHERE model_key = 'deepseek-v4.1-flash'").get().is_manual, 0);
    assert.equal(upsertPriceRow(db, {
      modelKey: 'owner-model', version: 'owner-v2', currency: 'USD', unit: '1M tokens',
      input: 7, output: 7, fetchedAt: '2026-11-21T00:00:00.000Z',
    }), 'skipped-manual');

    db.prepare(
      `INSERT INTO model_price
        (model_key, source, provider, currency, unit, input_price, output_price, version, fetched_at)
       VALUES ('qwen-max', 'raccoon', '', 'CNY', '1M tokens', 3, 9, 'v8', '2026-11-21T00:00:00.000Z')`,
    ).run();
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM model_price WHERE model_key = 'qwen-max'").get().c, 2);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('calibration table carries deviation columns', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const columns = db.prepare('PRAGMA table_info(calibration)').all().map((c) => c.name);
    for (const col of ['dev_mean', 'dev_p50', 'dev_p90']) {
      assert.ok(columns.includes(col), `missing column ${col}`);
    }
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('migration v3 backfills stop_reason aliases and qoder zero durations', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const v3 = migrations.find((m) => m.version === 3);
    assert.ok(v3, 'migration v3 must exist');

    const insert = db.prepare(
      `INSERT INTO usage_event (source, event_id, ts_utc, ingested_at, stop_reason, duration_ms)
       VALUES (?, ?, '2026-11-18T00:00:00.000Z', '2026-11-18T00:00:01.000Z', ?, ?)`,
    );
    insert.run('zcode', 'z1', 'tool-calls', 100);
    insert.run('workbuddy', 'w1', 'tool_calls', 100);
    insert.run('workbuddy', 'w2', 'stop', 100);
    insert.run('qoder', 'q1', 'tool_use', 0);
    insert.run('qoder-desktop', 'q2', 'tool_use', 0);
    insert.run('zcode', 'z2', 'stop', 0);
    insert.run('dsh', 'd1', null, null);

    v3.up(db);

    const reasons = db.prepare('SELECT event_id, stop_reason, duration_ms FROM usage_event ORDER BY event_id').all();
    const byId = Object.fromEntries(reasons.map((r) => [r.event_id, r]));
    assert.equal(byId.z1.stop_reason, 'tool_use');
    assert.equal(byId.w1.stop_reason, 'tool_use');
    assert.equal(byId.w2.stop_reason, 'end_turn');
    assert.equal(byId.z2.stop_reason, 'end_turn');
    assert.equal(byId.q1.duration_ms, null);
    assert.equal(byId.q2.duration_ms, null);
    assert.equal(byId.z2.duration_ms, 0, 'non-qoder zero durations are real measurements, keep them');
    assert.equal(byId.d1.stop_reason, null);
    assert.equal(byId.d1.duration_ms, null);

    v3.up(db);
    const after = db.prepare('SELECT event_id, stop_reason, duration_ms FROM usage_event ORDER BY event_id').all();
    assert.deepEqual(after, reasons, 'backfill must be idempotent');
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('migration v23 backfills output_tps from step windows and skips corrupt raccoon anchors', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const v23 = migrations.find((m) => m.version === 23);
    assert.ok(v23, 'migration v23 must exist');

    const insert = db.prepare(
      `INSERT INTO usage_event (source, event_id, ts_utc, ingested_at, output_tokens, duration_ms, ttft_ms, output_tps)
       VALUES (?, ?, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:01.000Z', ?, ?, ?, NULL)`,
    );
    insert.run('dsh', 'd1', 100, 4000, 4000);
    insert.run('codebuddy', 'c1', 469, 14580, null);
    insert.run('raccoon', 'r1', 20, 3000, 500);
    insert.run('raccoon', 'r2', 606, 2, 100032);
    insert.run('raccoon', 'r3', 20, 3000, null);
    insert.run('workbuddy', 'w1', 100, 4000, null);

    v23.up(db);

    const rows = db.prepare('SELECT event_id, output_tps FROM usage_event ORDER BY event_id').all();
    const byId = Object.fromEntries(rows.map((r) => [r.event_id, r.output_tps]));
    assert.equal(byId.d1, 25);
    assert.ok(Math.abs(byId.c1 - (469 * 1000) / 14580) < 1e-9);
    assert.ok(Math.abs(byId.r1 - (20 * 1000) / 3000) < 1e-9);
    assert.equal(byId.r2, null, 'window shorter than TTFT is anchor-corrupted');
    assert.ok(Math.abs(byId.r3 - (20 * 1000) / 3000) < 1e-9);
    assert.equal(byId.w1, null, 'sources with real rates are untouched');

    const again = v23.up(db);
    assert.equal(again.output_tps, 0, 'backfill must be idempotent');
    const after = db.prepare('SELECT event_id, output_tps FROM usage_event ORDER BY event_id').all();
    assert.deepEqual(after, rows);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('migration v24 clears fake dsh ttft and leaves other sources alone', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const v24 = migrations.find((m) => m.version === 24);
    assert.ok(v24, 'migration v24 must exist');

    const insert = db.prepare(
      `INSERT INTO usage_event (source, event_id, ts_utc, ingested_at, ttft_ms, duration_ms, output_tps)
       VALUES (?, ?, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:01.000Z', ?, ?, ?)`,
    );
    insert.run('dsh', 'd1', 5000, 5000, 20);
    insert.run('workbuddy', 'w1', 800, 4000, 25);

    const first = v24.up(db);
    assert.equal(first.ttft_ms, 1);
    assert.equal(first.ttft_backup, 1, 'the cleared value is archived first');
    const archived = db.prepare('SELECT event_id, ttft_ms FROM migration_backup_dsh_ttft ORDER BY event_id').all()
      .map((row) => ({ event_id: row.event_id, ttft_ms: row.ttft_ms }));
    assert.deepEqual(archived, [{ event_id: 'd1', ttft_ms: 5000 }], 'DATA-03: the only copy is kept in an archive table');

    const rows = db.prepare('SELECT event_id, ttft_ms, duration_ms, output_tps FROM usage_event ORDER BY event_id').all();
    const byId = Object.fromEntries(rows.map((r) => [r.event_id, r]));
    assert.equal(byId.d1.ttft_ms, null, 'fake ttft is cleared');
    assert.equal(byId.d1.duration_ms, 5000, 'duration is untouched');
    assert.equal(byId.d1.output_tps, 20, 'rate is untouched');
    assert.equal(byId.w1.ttft_ms, 800, 'other sources keep their ttft');

    const again = v24.up(db);
    assert.equal(again.ttft_ms, 0, 'clear is idempotent');
    assert.equal(again.ttft_backup, 0, 'the archive does not grow on a re-run');
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM migration_backup_dsh_ttft').get().c, 1);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});
