import assert from 'node:assert/strict';
import { test } from 'node:test';

import { closeDatabase, listIndexes, listTables, openDatabase, schemaVersion } from '../src/db/index.mjs';
import { migrations } from '../src/db/migrations.mjs';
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
  'idx_alert_ts',
  'idx_alert_kind_source',
];

test('migrations create the full schema', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const tables = listTables(db);
    const indexes = listIndexes(db).map((row) => row.name);

    for (const table of EXPECTED_TABLES) assert.ok(tables.includes(table), `missing table ${table}`);
    for (const index of EXPECTED_INDEXES) assert.ok(indexes.includes(index), `missing index ${index}`);
    assert.equal(schemaVersion(db), 8);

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
    assert.equal(schemaVersion(second), 8);
    assert.equal(second.prepare('SELECT COUNT(*) AS c FROM schema_version').get().c, 8);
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
    for (const col of ['reasoning_price', 'confidence', 'note', 'aliases_json']) {
      assert.ok(columns.includes(col), `missing column ${col}`);
    }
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
