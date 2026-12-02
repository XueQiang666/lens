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
import { ingestSource, deriveDimensions } from '../src/store/ingest.mjs';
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

// --- A17a-2: the commit unit itself -----------------------------------------

// Records every SQL statement the batch issues, without faking a database.
// Statement order is the contract: purge → rows → dimensions → cursor.
function spyDatabase(db) {
  const calls = [];
  const proxy = new Proxy(db, {
    get(target, prop) {
      const value = target[prop];
      if (prop === 'exec' || prop === 'prepare') {
        return (sql) => {
          calls.push(String(sql));
          return value.call(target, sql);
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { db: proxy, calls };
}

const STAGES = [
  ['begin', /^BEGIN/],
  ['rollback', /^ROLLBACK/],
  ['commit', /^COMMIT/],
  ['purge-events', /^DELETE FROM usage_event/],
  ['purge-credits', /^DELETE FROM credit_event/],
  ['purge-activity', /^DELETE FROM activity_session/],
  ['insert-events', /^INSERT OR IGNORE INTO usage_event/],
  ['insert-credits', /^INSERT OR IGNORE INTO credit_event/],
  ['insert-activity', /^INSERT OR IGNORE INTO activity_session/],
  ['derive-session', /^INSERT INTO session\b/],
  ['derive-project', /^INSERT INTO project\b/],
  ['save-cursor', /^INSERT INTO source_state\b/],
];

const stagesOf = (calls) => calls
  .map((sql) => STAGES.find(([, pattern]) => pattern.test(sql))?.[0] ?? null)
  .filter(Boolean);

function makeBundle(source, { rebuild = false, rotatedFiles = [], scannedFiles = undefined } = {}) {
  const events = [{
    source,
    event_id: 'e1',
    session_id: 's1',
    project_key: 'p1',
    project_path: '/tmp/p1',
    ts_utc: '2026-12-02T01:00:00.000Z',
    input_tokens: 10,
    output_tokens: 5,
  }];
  const creditEvents = [{
    source,
    event_id: 'c1',
    session_id: 's1',
    project_key: 'p1',
    ts_utc: '2026-12-02T01:00:00.000Z',
    credits: 3,
    credit_unit: 'points',
  }];
  const activity = [{
    source,
    session_id: 's1',
    agent_id: 'a1',
    raw_ref: 'session.log:1',
    started_at: '2026-12-02T01:00:00.000Z',
    estimate_method: 'chars/4',
  }];
  return {
    source,
    creditSource: source,
    rebuild,
    scannedFiles,
    rotatedFiles,
    events,
    creditEvents,
    activity,
    allNormalizedRows: [...events, ...creditEvents],
    nextCursor: { offset: 10 },
    coverage: { total: 10 },
  };
}

const rowCount = (db, table) => db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c;
const cursorOf = (db, source) => db.prepare('SELECT cursor_json FROM source_state WHERE source = ?').get(source)?.cursor_json ?? null;
const eventIds = (db) => db.prepare('SELECT event_id FROM usage_event ORDER BY event_id').all().map((row) => row.event_id);
const seedCursor = (db, source, cursor) => db
  .prepare('INSERT INTO source_state(source, cursor_json, updated_at) VALUES (?, ?, ?)')
  .run(source, JSON.stringify(cursor), new Date().toISOString());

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

test('A17a-2 commitIngestBatch runs purge, rows, dimensions and cursor in one transaction', async () => {
  const { commitIngestBatch } = await import('../src/store/ingest/commit.mjs');
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const { db: spy, calls } = spyDatabase(db);
    const bundle = makeBundle('a17a-commit', { rebuild: true, scannedFiles: ['session.log'] });

    const result = commitIngestBatch(spy, bundle, { deriveDimensions });

    assert.deepEqual(stagesOf(calls), [
      'begin',
      'purge-events',
      'purge-credits',
      'purge-activity',
      'insert-events',
      'insert-credits',
      'insert-activity',
      'derive-session',
      'derive-project',
      'save-cursor',
      'commit',
    ], 'purge → rows → dimensions → cursor, wrapped in exactly one transaction');
    assert.equal(result.inserted.inserted, 1);
    assert.equal(result.credits.inserted, 1);
    assert.equal(result.activityResult.inserted, 1);
    assert.equal(result.removed, 0);
    assert.deepEqual(result.committedCursor, { offset: 10 });
    assert.equal(rowCount(db, 'usage_event'), 1);
    assert.equal(rowCount(db, 'session'), 1);
    assert.deepEqual(JSON.parse(cursorOf(db, 'a17a-commit')), { offset: 10 });
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('A17a-2 a failed step rolls the batch back exactly once', async () => {
  const { commitIngestBatch } = await import('../src/store/ingest/commit.mjs');
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    db.exec("CREATE TRIGGER fail_session BEFORE INSERT ON session BEGIN SELECT RAISE(ABORT, 'boom'); END");
    const { db: spy, calls } = spyDatabase(db);

    assert.throws(
      () => commitIngestBatch(spy, makeBundle('a17a-rollback'), { deriveDimensions }),
      /boom/,
    );

    const stages = stagesOf(calls);
    assert.equal(stages.filter((stage) => stage === 'rollback').length, 1, 'exactly one rollback');
    assert.equal(stages.filter((stage) => stage === 'commit').length, 0, 'never commits a failed batch');
    assert.equal(rowCount(db, 'usage_event'), 0, 'rows written before the failure are gone');
    assert.equal(rowCount(db, 'credit_event'), 0);
    assert.equal(rowCount(db, 'activity_session'), 0);
    assert.equal(cursorOf(db, 'a17a-rollback'), null, 'the cursor never advances past a failed batch');
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('A17a-3 a cursor write failure rolls the rows and dimensions back', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    seedCursor(db, 'a17a-cursor', { offset: 5 });
    // Only the success write (error IS NULL) fails; the failure path must still
    // be able to record its own error against the previous cursor.
    db.exec("CREATE TRIGGER fail_cursor_write BEFORE INSERT ON source_state WHEN NEW.last_error IS NULL BEGIN SELECT RAISE(ABORT, 'cursor write failed'); END");
    const adapter = singleEventAdapter('a17a-cursor');

    const { run } = await ingestSource(db, adapter, {});

    assert.match(String(run.error ?? ''), /cursor write failed/);
    assert.equal(rowCount(db, 'usage_event'), 0, 'rows written before the cursor failure are gone');
    assert.equal(rowCount(db, 'session'), 0, 'dimensions roll back with the rows');
    assert.deepEqual(JSON.parse(cursorOf(db, 'a17a-cursor')), { offset: 5 }, 'the cursor stays at the previous offset');
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('A17a-3 an insert failure keeps the previous cursor', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    seedCursor(db, 'a17a-insert', { offset: 5 });
    db.exec("CREATE TRIGGER fail_usage_insert BEFORE INSERT ON usage_event BEGIN SELECT RAISE(ABORT, 'insert failed'); END");
    const adapter = singleEventAdapter('a17a-insert');

    const { run } = await ingestSource(db, adapter, {});

    assert.match(String(run.error ?? ''), /insert failed/);
    assert.equal(rowCount(db, 'usage_event'), 0);
    assert.deepEqual(JSON.parse(cursorOf(db, 'a17a-insert')), { offset: 5 }, 'a failed batch never advances the cursor');
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('A17a-3 a successful batch commits rows and cursor together', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const adapter = singleEventAdapter('a17a-ok');

    const { run } = await ingestSource(db, adapter, {});

    assert.equal(run.error, null);
    assert.equal(run.rowsNew, 1);
    assert.equal(rowCount(db, 'usage_event'), 1);
    assert.deepEqual(JSON.parse(cursorOf(db, 'a17a-ok')), { offset: 10 }, 'the stored cursor is the batch cursor');
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('A17a-4 publish runs after the commit in onCommit → ring → onEvent order', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const order = [];
    const adapter = singleEventAdapter('a17a-order');

    const { run } = await ingestSource(db, adapter, {}, {
      hooks: {
        onCommit: () => order.push('onCommit'),
        ring: { push: () => { order.push('ring'); return order.length; } },
        onEvent: () => order.push('onEvent'),
      },
    });

    assert.equal(run.error, null);
    assert.deepEqual(order, ['onCommit', 'ring', 'onEvent']);
    assert.equal(rowCount(db, 'usage_event'), 1);
    assert.deepEqual(JSON.parse(cursorOf(db, 'a17a-order')), { offset: 10 });
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('A17a-4 a ring failure is reported by stage and keeps the committed batch', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const adapter = singleEventAdapter('a17a-ring');

    const { run } = await ingestSource(db, adapter, {}, {
      hooks: { ring: { push() { throw new Error('ring is full'); } } },
    });

    assert.match(String(run.error ?? ''), /ring: ring is full/);
    assert.equal(rowCount(db, 'usage_event'), 1, 'a delivery failure never rewinds the rows');
    assert.deepEqual(JSON.parse(cursorOf(db, 'a17a-ring')), { offset: 10 }, 'nor the cursor');

    const second = await ingestSource(db, adapter, {}, {});
    assert.equal(second.run.rowsNew, 0, 'the next tick does not re-read the committed bytes');
    assert.equal(second.run.rowsDup, 1);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('A17a-2 rotated files purge only their own raw_ref prefixes', async () => {
  const { commitIngestBatch } = await import('../src/store/ingest/commit.mjs');
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    insertEvents(db, [
      { source: 'a17a-rotate', event_id: 'keep', raw_ref: 'other.log:1', ts_utc: '2026-12-02T00:00:00.000Z', input_tokens: 1, output_tokens: 1 },
      { source: 'a17a-rotate', event_id: 'drop', raw_ref: 'session.log:1', ts_utc: '2026-12-02T00:01:00.000Z', input_tokens: 1, output_tokens: 1 },
    ]);
    const bundle = makeBundle('a17a-rotate', { rotatedFiles: ['session.log'] });

    const result = commitIngestBatch(db, bundle, { deriveDimensions });

    assert.equal(result.removed, 1, 'only the rotated prefix is purged');
    assert.deepEqual(eventIds(db), ['e1', 'keep'], 'the rotated row is replaced, the untouched one stays');
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

// --- Batch 2: the failure paths around the commit unit ----------------------

// Publish-side failures are per-event, so the batch needs more than one event
// to tell "skip this row" from "stop the batch".
function multiEventAdapter(id, eventIds) {
  return {
    id,
    chunked: false,
    async discover() { return { available: true }; },
    async readIncremental() {
      return {
        events: eventIds.map((eventId, index) => ({
          source: id,
          event_id: eventId,
          session_id: 's1',
          project_key: 'p1',
          project_path: '/tmp/p1',
          ts_utc: `2026-12-02T01:0${index}:00.000Z`,
          input_tokens: 10,
          output_tokens: 5,
        })),
        cursor: { offset: 20 },
      };
    },
    normalize(raw) { return raw; },
  };
}

test('ROB-01 a ring failure drops one event instead of the rest of the batch', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const adapter = multiEventAdapter('rob-01-ring', ['e1', 'e2', 'e3']);
    const pushed = [];
    const delivered = [];
    let calls = 0;

    const { run } = await ingestSource(db, adapter, {}, {
      hooks: {
        ring: {
          push(row) {
            calls += 1;
            if (calls === 1) throw new Error('ring write failed');
            pushed.push(row.event_id);
            return calls;
          },
        },
        onEvent: ({ seq, event }) => delivered.push({ seq, id: event.event_id }),
      },
    });

    assert.equal(run.rowsNew, 3, 'all three rows are durable regardless of delivery');
    assert.match(String(run.error ?? ''), /ring: ring write failed/);
    assert.deepEqual(pushed, ['e2', 'e3'], 'later events still reach the ring');
    assert.deepEqual(delivered, [{ seq: 2, id: 'e2' }, { seq: 3, id: 'e3' }], 'and still fan out, without a null seq');
    assert.deepEqual(JSON.parse(cursorOf(db, 'rob-01-ring')), { offset: 20 });
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('ROB-02 a calibration write failure after the commit keeps the cursor', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    db.exec("CREATE TRIGGER fail_calibration BEFORE INSERT ON calibration BEGIN SELECT RAISE(ABORT, 'calibration locked'); END");
    const adapter = singleEventAdapter('rob-02-calibration', {
      calibration: { m1: { in: 2, out: 2 } },
    });

    const { run } = await ingestSource(db, adapter, {});

    assert.match(String(run.error ?? ''), /calibration: calibration locked/);
    assert.equal(run.calibrationWritten, 0, 'the failed write is not counted');
    assert.equal(rowCount(db, 'usage_event'), 1, 'the committed row stays');
    assert.deepEqual(JSON.parse(cursorOf(db, 'rob-02-calibration')), { offset: 10 }, 'the committed cursor stays');

    const second = await ingestSource(db, adapter, {});
    assert.equal(second.run.rowsNew, 0, 'the next tick does not re-read committed bytes');
    assert.equal(second.run.rowsDup, 1);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('ROB-02 a reprice failure after the commit keeps the cursor', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    db.exec("CREATE TRIGGER fail_reprice BEFORE UPDATE ON usage_event BEGIN SELECT RAISE(ABORT, 'reprice locked'); END");
    const adapter = singleEventAdapter('rob-02-reprice', {
      event: { model_raw: 'm1' },
      calibration: { m1: { in: 2 } },
      recalibrate: ['m1'],
    });

    const { run } = await ingestSource(db, adapter, {});

    assert.match(String(run.error ?? ''), /recalibrate: reprice locked/);
    assert.equal(run.rowsRepriced, 0);
    assert.equal(run.calibrationWritten, 1, 'the other post-commit step still ran');
    assert.equal(rowCount(db, 'usage_event'), 1);
    assert.deepEqual(JSON.parse(cursorOf(db, 'rob-02-reprice')), { offset: 10 }, 'the committed cursor stays');
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('ROB-03 an audit write failure neither escapes nor rewinds the tick', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    db.exec("CREATE TRIGGER fail_ingest_run BEFORE INSERT ON ingest_run BEGIN SELECT RAISE(ABORT, 'audit db is busy'); END");
    const adapter = singleEventAdapter('rob-03-audit');

    const { run } = await ingestSource(db, adapter, {});

    assert.match(String(run.error ?? ''), /recordIngestRun: audit db is busy/);
    assert.equal(rowCount(db, 'usage_event'), 1, 'the committed row stays');
    assert.deepEqual(JSON.parse(cursorOf(db, 'rob-03-audit')), { offset: 10 }, 'and so does the cursor');
  } finally {
    closeDatabase(db);
    cleanup();
  }
});
