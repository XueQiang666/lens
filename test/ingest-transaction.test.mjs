// A17a: the ingest commit unit.
//
// Today `ingestSource` commits in up to three separate transactions — rebuild,
// rotation, plain append — then writes dimensions and the cursor afterwards in
// their own statements (src/store/ingest.mjs:139-266). A failure between those
// steps leaves rows durable while the cursor still points at the old offset, so
// the next tick re-reads the same bytes (or, for rebuild, replaces rows that
// were never replaced).
//
// These tests pin the boundary the A17a batch has to close. The first and third
// are expected to fail before Task 2/3 land; the second is the D124 guard and
// must keep passing.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { ingestSource } from '../src/store/ingest.mjs';
import { makeTempHome } from './helpers.mjs';

// Minimal file-shaped adapter: one event, one cursor, no discovery work. Only
// the transaction boundary is under test here, not parsing.
function singleEventAdapter(id, { event = {}, ...result } = {}) {
  return {
    id,
    chunked: false,
    async discover() { return { available: true }; },
    async readIncremental() {
      return {
        events: [{
          source: id,
          event_id: 'e1',
          session_id: 's1',
          project_key: 'p1',
          project_path: '/tmp/p1',
          ts_utc: '2026-12-02T01:00:00.000Z',
          input_tokens: 10,
          output_tokens: 5,
          ...event,
        }],
        cursor: { offset: 10 },
        ...result,
      };
    },
    normalize(raw) { return raw; },
  };
}

const rowCount = (db, table) => db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c;
const cursorOf = (db, source) => db.prepare('SELECT cursor_json FROM source_state WHERE source = ?').get(source)?.cursor_json ?? null;
const eventIds = (db) => db.prepare('SELECT event_id FROM usage_event ORDER BY event_id').all().map((row) => row.event_id);

test('A17a-1 a dimension failure leaves rows, dimensions and cursor uncommitted', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    // Dimension upserts run after the event commit today; aborting the session
    // upsert is the cheapest way to fail a step that must join the batch.
    db.exec("CREATE TRIGGER fail_session BEFORE INSERT ON session BEGIN SELECT RAISE(ABORT, 'boom'); END");
    const adapter = singleEventAdapter('a17a-dim');

    const { run } = await ingestSource(db, adapter, {});

    assert.match(String(run.error ?? ''), /boom/, 'the failed batch is reported');
    assert.equal(rowCount(db, 'usage_event'), 0, 'no event row survives a failed batch');
    assert.equal(rowCount(db, 'session'), 0, 'no dimension row survives a failed batch');
    assert.equal(cursorOf(db, 'a17a-dim'), null, 'the cursor must not advance past uncommitted rows');
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('A17a-1 post-commit hook failure keeps the committed cursor', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const adapter = singleEventAdapter('a17a-publish');

    const { run } = await ingestSource(db, adapter, {}, {
      hooks: { onCommit() { throw new Error('sse delivery failed'); } },
    });

    assert.equal(run.rowsNew, 1);
    assert.match(String(run.error ?? ''), /onCommit: sse delivery failed/);
    assert.equal(rowCount(db, 'usage_event'), 1, 'committed rows survive a publish failure');
    assert.deepEqual(JSON.parse(cursorOf(db, 'a17a-publish')), { offset: 10 }, 'the committed cursor is kept');

    const second = await ingestSource(db, adapter, {}, {});
    assert.equal(second.run.rowsNew, 0, 'the next tick does not replay committed data');
    assert.equal(second.run.rowsDup, 1);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('A17a-1 rebuild purge and insert roll back together', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    insertEvents(db, [{
      source: 'a17a-rebuild',
      event_id: 'old',
      raw_ref: 'session.log:1',
      ts_utc: '2026-12-02T00:00:00.000Z',
      input_tokens: 10,
      output_tokens: 5,
    }]);
    db.exec("CREATE TRIGGER fail_usage_insert BEFORE INSERT ON usage_event BEGIN SELECT RAISE(ABORT, 'insert failed'); END");
    const adapter = singleEventAdapter('a17a-rebuild', {
      event: { event_id: 'new', raw_ref: 'session.log:2', ts_utc: '2026-12-02T00:05:00.000Z' },
      rebuild: true,
      scannedFiles: ['session.log'],
    });

    const { run } = await ingestSource(db, adapter, {});

    assert.match(String(run.error ?? ''), /insert failed/);
    assert.equal(run.rowsRemoved, 0, 'a rolled-back purge is not reported as removed');
    assert.deepEqual(eventIds(db), ['old'], 'the purged rows come back with the rollback');
    assert.equal(cursorOf(db, 'a17a-rebuild'), null, 'the cursor does not advance past a failed rebuild');
  } finally {
    closeDatabase(db);
    cleanup();
  }
});
