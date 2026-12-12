import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { closeDatabase, openDatabase, schemaVersion } from '../src/db/index.mjs';

function tempDb() {
  const dir = mkdtempSync(join(tmpdir(), 'lens-v25-'));
  return { dir, path: join(dir, 'lens.db') };
}

function columns(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
}

test('M58 v25 adds device provenance and the merge ledger', () => {
  const { dir, path } = tempDb();
  try {
    const db = openDatabase(path);
    try {
      assert.equal(schemaVersion(db), 25);
      for (const table of ['usage_event', 'credit_event', 'activity_session']) {
        assert.ok(columns(db, table).includes('device_id'), `${table} must carry device_id`);
      }
      db.prepare(`INSERT INTO usage_event (source, event_id, ts_utc, total_tokens, ingested_at)
                  VALUES ('qoder', 'e1', '2026-12-01T00:00:00.000Z', 1, '2026-12-01T00:00:00.000Z')`).run();
      assert.equal(db.prepare("SELECT device_id FROM usage_event WHERE event_id='e1'").get().device_id, 'local');
      assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='merge_state'").get());
      assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='merge_conflict'").get());
    } finally {
      closeDatabase(db);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M58 v25 upgrade keeps existing rows and backfills device_id', () => {
  const { dir, path } = tempDb();
  try {
    let db = openDatabase(path);
    db.prepare(`INSERT INTO usage_event (source, event_id, ts_utc, total_tokens, ingested_at)
                VALUES ('qoder', 'old-1', '2026-11-01T00:00:00.000Z', 5, '2026-11-01T00:00:00.000Z')`).run();
    // Simulate a v24 database: drop what v25 introduced, then let the migration
    // runner re-apply it on the next open.
    db.exec(`
DROP INDEX IF EXISTS idx_event_device_ts;
DROP INDEX IF EXISTS idx_credit_event_device_ts;
DROP INDEX IF EXISTS idx_activity_device_day;
ALTER TABLE usage_event DROP COLUMN device_id;
ALTER TABLE credit_event DROP COLUMN device_id;
ALTER TABLE activity_session DROP COLUMN device_id;
DROP TABLE merge_state;
DROP TABLE merge_conflict;
DELETE FROM schema_version WHERE version = 25;
`);
    assert.equal(schemaVersion(db), 24);
    closeDatabase(db);

    db = openDatabase(path);
    try {
      assert.equal(schemaVersion(db), 25);
      const row = db.prepare("SELECT device_id FROM usage_event WHERE event_id='old-1'").get();
      assert.equal(row.device_id, 'local');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM usage_event').get().n, 1);
    } finally {
      closeDatabase(db);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});