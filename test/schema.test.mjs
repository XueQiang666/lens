import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { closeDatabase, listIndexes, listTables, openDatabase, schemaVersion } from '../src/db/index.mjs';
import { migrations } from '../src/db/migrations.mjs';
import { upsertPriceRow } from '../src/pricing/store.mjs';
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
];

test('migrations create the full schema', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const tables = listTables(db);
    const indexes = listIndexes(db).map((row) => row.name);

    for (const table of EXPECTED_TABLES) assert.ok(tables.includes(table), `missing table ${table}`);
    for (const index of EXPECTED_INDEXES) assert.ok(indexes.includes(index), `missing index ${index}`);
    assert.equal(schemaVersion(db), 11);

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
    assert.equal(schemaVersion(second), 11);
    assert.equal(second.prepare('SELECT COUNT(*) AS c FROM schema_version').get().c, 11);
  } finally {
    closeDatabase(second);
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
