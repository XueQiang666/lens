import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { loadConfig, resolveConfigPath, saveSourceEnabled } from '../src/config.mjs';
import { closeDatabase, openDatabase, validateDatabase } from '../src/db/index.mjs';
import { CURRENT_SCHEMA_VERSION } from '../src/db/migrations.mjs';
import { RingBuffer } from '../src/realtime/ring-buffer.mjs';
import { runBackup } from '../src/store/backup.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { upsertCreditEvents } from '../src/store/credits.mjs';
import { restoreBackup } from '../src/store/restore.mjs';
import { makeTempHome } from './helpers.mjs';

function event(id, extra = {}) {
  return {
    source: 'qoder', event_id: id, session_id: 's1', turn_id: 't1',
    ts_utc: '2026-11-24T10:00:00.000Z', input_tokens: 1, output_tokens: 2,
    credits: 999, credit_unit: 'qoder-credit', ...extra,
  };
}

test('D77 D106 inserted events reflect trigger writes and use batched reads', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    upsertCreditEvents(db, [{
      source: 'qoder', event_id: 'turn:s1:t1', session_id: 's1', turn_id: 't1',
      ts_utc: '2026-11-24T10:00:00.000Z', credits: 7, credit_unit: 'qoder-credit',
    }]);
    const originalPrepare = db.prepare.bind(db);
    let fullRowReads = 0;
    db.prepare = (sql) => {
      if (/^SELECT \* FROM usage_event/i.test(sql)) fullRowReads += 1;
      return originalPrepare(sql);
    };
    const result = insertEvents(db, Array.from({ length: 600 }, (_, index) => event(`u${index}`)));
    assert.equal(result.inserted, 600);
    assert.equal(result.insertedEvents.length, 600);
    assert.equal(result.insertedEvents[0].credits, null);
    assert.equal(result.insertedEvents[0].credits_excluded, 999);
    const stored = db.prepare('SELECT credits, credits_excluded FROM usage_event').get();
    assert.equal(stored.credits, null);
    assert.equal(stored.credits_excluded, 999);
    assert.ok(fullRowReads <= 2, `expected at most two batched full-row reads, got ${fullRowReads}`);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D80 schema validation requires every current operational table', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    db.exec('DROP TABLE recap_todo_state');
    assert.throws(() => validateDatabase(db, { readOnly: true }), (error) => {
      assert.equal(error.code, 'database_schema_invalid');
      assert.match(error.message, /recap_todo_state/);
      return true;
    });
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D78 restoring an old snapshot runs pending migrations before verification', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  try {
    const source = openDatabase(dbPath);
    insertEvents(source, [event('u1')]);
    source.exec(`
      DROP INDEX idx_event_source_model;
      DROP INDEX idx_recap_todo_key;
      DROP INDEX IF EXISTS idx_event_device_ts;
      DROP INDEX IF EXISTS idx_credit_event_device_ts;
      DROP INDEX IF EXISTS idx_activity_device_day;
      ALTER TABLE usage_event DROP COLUMN tokens_in_est;
      ALTER TABLE usage_event DROP COLUMN tokens_out_est;
      ALTER TABLE usage_event DROP COLUMN device_id;
      ALTER TABLE credit_event DROP COLUMN device_id;
      ALTER TABLE activity_session DROP COLUMN device_id;
      ALTER TABLE recap_todo DROP COLUMN todo_key;
      DROP TRIGGER trg_model_price_nonnegative_insert;
      DROP TRIGGER trg_model_price_nonnegative_update;
      DROP TABLE merge_state;
      DROP TABLE merge_conflict;
      DELETE FROM schema_version WHERE version > 17;
    `);
    closeDatabase(source);
    const backup = runBackup({ dbPath, backupsDir: join(dir, 'backups') });
    const target = join(dir, 'target', 'lens.db');
    const result = await restoreBackup({
      backupPath: backup.path, dbPath: target, dataDir: dir, apply: true,
      probeServe: async () => ({ running: false }),
    });
    assert.equal(result.applied, true);
    assert.equal(result.backup.needsMigration, true);
    assert.equal(result.migratedFrom, 17);
    assert.equal(result.restored.summary.schemaVersion, CURRENT_SCHEMA_VERSION);
    assert.equal(result.restored.summary.counts.usage_event, 1);
    const restored = openDatabase(target, { readOnly: true });
    try {
      const columns = restored.prepare('PRAGMA table_info(usage_event)').all().map((row) => row.name);
      assert.ok(columns.includes('tokens_in_est'));
      assert.ok(columns.includes('tokens_out_est'));
    } finally {
      closeDatabase(restored);
    }
  } finally {
    cleanup();
  }
});

test('D105 ring buffer exposes truncation and continues sequence numbers after restart', () => {
  const ring = new RingBuffer(2, { startSeq: 40 });
  ring.push({ id: 1 });
  ring.push({ id: 2 });
  assert.equal(ring.truncated, false);
  ring.push({ id: 3 });
  assert.equal(ring.truncated, true);
  assert.equal(ring.firstSeq, 42);
  assert.equal(ring.hasGapSince(40), true);
  assert.deepEqual(ring.since(40).map((item) => item.seq), [42, 43]);
  assert.equal(ring.lastSeq, 43);
});

test('D103 D104 config load and save share one resolved path and parse errors name it', async () => {
  const { dir, cleanup } = makeTempHome();
  const previousCwd = process.cwd();
  const previousConfig = process.env.LENS_CONFIG;
  try {
    process.chdir(dir);
    delete process.env.LENS_CONFIG;
    const selected = join(dir, 'lens.config.json');
    writeFileSync(selected, JSON.stringify({ timezone: 'UTC' }));
    const missingExplicit = join(dir, 'missing.json');
    const configPath = resolveConfigPath(missingExplicit);
    const loaded = loadConfig(configPath);
    assert.equal(loaded.timezone, 'UTC');
    assert.equal(saveSourceEnabled(configPath, 'fixture', true), selected);
    assert.equal(loadConfig(configPath).sources.fixture.enabled, true);

    const corrupt = join(dir, 'corrupt.json');
    writeFileSync(corrupt, '{bad json');
    assert.throws(() => loadConfig(corrupt), (error) => {
      assert.match(error.message, /corrupt\.json/);
      return true;
    });
  } finally {
    process.chdir(previousCwd);
    if (previousConfig === undefined) delete process.env.LENS_CONFIG;
    else process.env.LENS_CONFIG = previousConfig;
    cleanup();
  }
});
