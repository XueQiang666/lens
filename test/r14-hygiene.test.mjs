import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { getAdapter, listAdapters, registerAdapter, resolveAdapters } from '../src/adapters/index.mjs';
import { defineAdapter, defineChunkedAdapter } from '../src/adapters/base.mjs';
import { fixtureAdapter } from '../src/adapters/fixture.mjs';
import { createDataVersion } from '../src/realtime/cache.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { upsertCalibration } from '../src/store/calibration.mjs';
import { assertTableName } from '../src/store/sql-identifiers.mjs';
import { makeTempHome } from './helpers.mjs';

test('D96 a failed data_version read does not replace the last good baseline', () => {
  let reads = 0;
  const db = {
    prepare() {
      return { get() {
        reads += 1;
        if (reads === 2 || reads === 3) throw new Error('temporary pragma failure');
        return { data_version: reads === 1 ? 1 : 2 };
      } };
    },
  };
  const version = createDataVersion({ db });
  assert.equal(version.probe().changed, false);
  assert.equal(version.probe().changed, false);
  assert.equal(version.probe().changed, true);
});

test('D97 calibration participates in an outer transaction without owning it', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    db.exec('BEGIN');
    upsertCalibration(db, { m: { in: 1.2 } }, { version: 'v1' });
    assert.equal(db.isTransaction, true, 'the caller still owns the transaction');
    db.exec('ROLLBACK');
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM calibration').get().c, 0);

    db.exec('BEGIN');
    db.exec('CREATE TABLE marker(value INTEGER)');
    db.exec("CREATE TRIGGER reject_calibration BEFORE INSERT ON calibration WHEN NEW.factor = 2 BEGIN SELECT RAISE(ABORT, 'rejected'); END");
    assert.throws(() => upsertCalibration(db, { m: { in: 2 } }, { version: 'v2' }), /rejected/);
    assert.equal(db.isTransaction, true, 'a bound failure must not roll back the caller');
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name='marker'").get());
    db.exec('ROLLBACK');
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('A12 table names are validated against the live schema before SQL interpolation', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE usage_event(id INTEGER)');
    assert.equal(assertTableName('usage_event', db), 'usage_event');
    assert.throws(() => assertTableName('usage_event; DROP TABLE usage_event', db), /invalid table name/);
    assert.throws(() => assertTableName('missing_table', db), /missing_table/);
  } finally {
    db.close();
  }
});

test('A13 adapter registry rejects duplicate ids and unknown sources', () => {
  assert.throws(() => registerAdapter({ ...fixtureAdapter }), /duplicate adapter id: fixture/);
  assert.equal(getAdapter('fixture'), fixtureAdapter);
  assert.throws(() => resolveAdapters({ sources: { typo: { enabled: true } } }), /unknown source: typo; available sources:/);
  assert.throws(() => resolveAdapters({ sources: {} }, { only: 'typo' }), /unknown source: typo/);
  assert.ok(listAdapters().includes('fixture'));
});

test('A09 every chunked adapter has an executable JSON cursor boundary', async () => {
  assert.throws(() => defineChunkedAdapter({ ...fixtureAdapter, id: 'r14-missing-read', chunked: true, readIncremental: undefined }), /requires method readIncremental/);
  const ids = ['workbuddy', 'workbuddy-intl', 'raccoon', 'dsh', 'codebuddy', 'doubaowork'];
  const sources = Object.fromEntries(ids.map((id) => [id, { enabled: true }]));
  for (const { adapter } of resolveAdapters({ sources })) {
    assert.equal(typeof adapter.parseState, 'function', adapter.id);
    assert.equal(typeof adapter.serializeState, 'function', adapter.id);
  }

  const adapter = defineChunkedAdapter({
    ...fixtureAdapter,
    id: 'r14-codec-fixture',
    chunked: true,
    async readIncremental(cursor) {
      return { events: [], cursor: { nested: { value: cursor.nested?.value ?? 0 } } };
    },
  });
  const input = { nested: { value: 7 } };
  const result = await adapter.readIncremental(input, {}, {});
  input.nested.value = 99;
  assert.deepEqual(result.cursor, { nested: { value: 7 } });
  assert.notEqual(result.cursor.nested, input.nested);

  const broken = defineChunkedAdapter({
    ...fixtureAdapter,
    id: 'r14-codec-broken',
    chunked: true,
    async readIncremental() { return { events: [] }; },
  });
  await assert.rejects(() => broken.readIncremental({}, {}, {}), /must return cursor state/);

  registerAdapter(defineAdapter({ ...fixtureAdapter, id: 'r14-missing-state', chunked: true }));
  assert.throws(() => resolveAdapters({ sources: { 'r14-missing-state': { enabled: true } } }), /requires parseState\(\) and serializeState\(\)/);
});
