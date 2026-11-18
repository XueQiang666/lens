import assert from 'node:assert/strict';
import { test } from 'node:test';

import { closeDatabase, listIndexes, listTables, openDatabase, schemaVersion } from '../src/db/index.mjs';
import { makeTempHome } from './helpers.mjs';

const EXPECTED_TABLES = [
  'usage_event',
  'session',
  'project',
  'source_state',
  'ingest_run',
  'model_price',
  'calibration',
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
];

test('migrations create the full schema', () => {
  const { dbPath, cleanup } = makeTempHome();
  try {
    const db = openDatabase(dbPath);
    const tables = listTables(db);
    const indexes = listIndexes(db).map((row) => row.name);

    for (const table of EXPECTED_TABLES) assert.ok(tables.includes(table), `missing table ${table}`);
    for (const index of EXPECTED_INDEXES) assert.ok(indexes.includes(index), `missing index ${index}`);
    assert.equal(schemaVersion(db), 1);

    const unique = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'usage_event'")
      .get();
    assert.match(unique.sql, /UNIQUE\(source, event_id\)/);

    closeDatabase(db);
  } finally {
    cleanup();
  }
});

test('migrations are idempotent across reopens', () => {
  const { dbPath, cleanup } = makeTempHome();
  try {
    const first = openDatabase(dbPath);
    closeDatabase(first);
    const second = openDatabase(dbPath);
    assert.equal(schemaVersion(second), 1);
    assert.equal(second.prepare('SELECT COUNT(*) AS c FROM schema_version').get().c, 1);
    closeDatabase(second);
  } finally {
    cleanup();
  }
});
