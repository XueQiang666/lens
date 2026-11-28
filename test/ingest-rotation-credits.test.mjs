import assert from 'node:assert/strict';
import { test } from 'node:test';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { upsertCreditEvents } from '../src/store/credits.mjs';
import { ingestSource } from '../src/store/ingest.mjs';
import { makeTempHome } from './helpers.mjs';

// D59: the rotation branch purges usage_event and activity_session by raw_ref
// prefix but used to leave credit_event behind. Credit rows are money: a turn
// that vanished upstream keeps billing forever, and a turn that survived keeps
// its stale raw_ref. Both branches must purge the same file scope.

const TZ = 'Asia/Shanghai';
const TS = '2026-11-18T10:00:00.000Z';

function usage(db, { eventId, turnId, rawRef, credits = 2, sessionId = 's1' }) {
  return insertEvents(db, [{
    source: 'qoder', event_id: eventId, session_id: sessionId, turn_id: turnId,
    project_key: 'p1', model_raw: 'm', model_display: 'm', provider: 'qoder-cn',
    ts_utc: TS, credits, credit_unit: 'qoder-credit', raw_ref: rawRef,
    token_quality: 'estimated',
  }], { timezone: TZ });
}

function credit(db, { eventId, turnId, rawRef, credits, sessionId = 's1' }) {
  return upsertCreditEvents(db, [{
    source: 'qoder', event_id: eventId, session_id: sessionId, turn_id: turnId,
    project_key: 'p1', model_raw: 'm', model_display: 'm', provider: 'qoder-cn',
    ts_utc: TS, credits, credit_unit: 'qoder-credit', raw_ref: rawRef,
  }], { timezone: TZ });
}

function creditsOf(db) {
  return db.prepare('SELECT event_id, credits, raw_ref FROM credit_event ORDER BY event_id').all()
    .map((row) => ({ ...row }));
}

function rotateAdapter({ rotatedFiles = [], events = [], creditEvents = null, rebuild = false, scannedFiles } = {}) {
  return {
    id: 'qoder',
    creditSource: 'qoder',
    chunked: false,
    async discover() { return { available: true }; },
    async readIncremental() {
      return {
        events,
        creditEvents,
        rotatedFiles,
        rebuild,
        ...(scannedFiles ? { scannedFiles } : {}),
        cursor: { offset: 1 },
      };
    },
    normalize(event) { return event; },
  };
}

test('D59 rotation drops credit rows of the replaced file instead of billing turns that vanished', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    usage(db, { eventId: 'request-1', turnId: 'turn-1', rawRef: 'session.log:1' });
    usage(db, { eventId: 'request-2', turnId: 'turn-2', rawRef: 'session.log:2' });
    credit(db, { eventId: 'turn:s1:turn-1', turnId: 'turn-1', rawRef: 'session.log:1', credits: 5 });
    credit(db, { eventId: 'turn:s1:turn-2', turnId: 'turn-2', rawRef: 'session.log:2', credits: 7 });
    assert.equal(creditsOf(db).length, 2);

    const adapter = rotateAdapter({
      rotatedFiles: ['session.log'],
      events: [{
        source: 'qoder', event_id: 'request-1', session_id: 's1', turn_id: 'turn-1',
        project_key: 'p1', model_raw: 'm', model_display: 'm', provider: 'qoder-cn',
        ts_utc: TS, credits: 2, credit_unit: 'qoder-credit', raw_ref: 'session.log:1',
        token_quality: 'estimated',
      }],
      creditEvents: [{
        source: 'qoder', event_id: 'turn:s1:turn-1', session_id: 's1', turn_id: 'turn-1',
        project_key: 'p1', model_raw: 'm', model_display: 'm', provider: 'qoder-cn',
        ts_utc: TS, credits: 6, credit_unit: 'qoder-credit', raw_ref: 'session.log:1',
      }],
    });

    const { run } = await ingestSource(db, adapter, {}, { timezone: TZ });
    assert.equal(run.error, null, run.error);
    // turn-2 disappeared upstream: its credit row must not survive the rotation.
    assert.deepEqual(creditsOf(db), [{ event_id: 'turn:s1:turn-1', credits: 6, raw_ref: 'session.log:1' }]);
    assert.equal(
      db.prepare('SELECT COALESCE(SUM(credits), 0) AS total FROM credit_event').get().total,
      6,
      'the rotation must not keep billing the deleted turn',
    );
    assert.equal(run.rowsRemoved, 4, 'both usage rows and both credit rows of the replaced file are purged');
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D59 rotation keeps credit rows belonging to files that were not replaced', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    credit(db, { eventId: 'turn:s1:turn-1', turnId: 'turn-1', rawRef: 'session.log:1', credits: 5 });
    credit(db, { eventId: 'turn:s2:turn-9', turnId: 'turn-9', rawRef: 'other.log:9', credits: 3, sessionId: 's2' });

    const adapter = rotateAdapter({ rotatedFiles: ['session.log'], events: [], creditEvents: [] });
    const { run } = await ingestSource(db, adapter, {}, { timezone: TZ });
    assert.equal(run.error, null, run.error);
    assert.deepEqual(creditsOf(db), [{ event_id: 'turn:s2:turn-9', credits: 3, raw_ref: 'other.log:9' }]);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D59 a failed rotation insert rolls back the credit purge too', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    credit(db, { eventId: 'turn:s1:turn-1', turnId: 'turn-1', rawRef: 'session.log:1', credits: 5 });
    credit(db, { eventId: 'turn:s1:turn-2', turnId: 'turn-2', rawRef: 'session.log:2', credits: 7 });
    db.exec("CREATE TRIGGER fail_usage_insert BEFORE INSERT ON usage_event BEGIN SELECT RAISE(ABORT, 'insert failed'); END");

    const adapter = rotateAdapter({
      rotatedFiles: ['session.log'],
      events: [{
        source: 'qoder', event_id: 'request-9', session_id: 's1', turn_id: 'turn-1',
        project_key: 'p1', model_raw: 'm', model_display: 'm', provider: 'qoder-cn',
        ts_utc: TS, credits: 2, credit_unit: 'qoder-credit', raw_ref: 'session.log:9',
        token_quality: 'estimated',
      }],
    });

    const { run } = await ingestSource(db, adapter, {}, { timezone: TZ });
    assert.match(run.error, /insert failed/);
    assert.equal(run.rowsRemoved, 0, 'a rolled-back purge must not be reported as removed');
    assert.deepEqual(creditsOf(db), [
      { event_id: 'turn:s1:turn-1', credits: 5, raw_ref: 'session.log:1' },
      { event_id: 'turn:s1:turn-2', credits: 7, raw_ref: 'session.log:2' },
    ]);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D59 the rebuild branch still scopes the credit purge to the scanned files', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    credit(db, { eventId: 'turn:s1:turn-1', turnId: 'turn-1', rawRef: 'session.log:1', credits: 5 });
    credit(db, { eventId: 'turn:s2:turn-9', turnId: 'turn-9', rawRef: 'other.log:9', credits: 3, sessionId: 's2' });

    const adapter = rotateAdapter({
      rebuild: true,
      scannedFiles: ['session.log'],
      events: [],
      creditEvents: [{
        source: 'qoder', event_id: 'turn:s1:turn-1', session_id: 's1', turn_id: 'turn-1',
        project_key: 'p1', model_raw: 'm', model_display: 'm', provider: 'qoder-cn',
        ts_utc: TS, credits: 8, credit_unit: 'qoder-credit', raw_ref: 'session.log:1',
      }],
    });
    const { run } = await ingestSource(db, adapter, {}, { timezone: TZ });
    assert.equal(run.error, null, run.error);
    assert.deepEqual(creditsOf(db), [
      { event_id: 'turn:s1:turn-1', credits: 8, raw_ref: 'session.log:1' },
      { event_id: 'turn:s2:turn-9', credits: 3, raw_ref: 'other.log:9' },
    ]);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});
