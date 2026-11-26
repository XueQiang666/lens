import assert from 'node:assert/strict';
import { test } from 'node:test';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { buildReport } from '../src/report/engine.mjs';
import { todayTotals } from '../src/realtime/aggregate.mjs';
import { attachUsage } from '../src/recap/aggregate.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { upsertCreditEvents } from '../src/store/credits.mjs';
import { makeTempHome } from './helpers.mjs';

const TZ = 'Asia/Shanghai';
const TS = '2026-11-24T10:00:00.000Z';

function usage(db, { eventId, turnId = null, credits = 1, sessionId = 's1' } = {}) {
  return insertEvents(db, [{
    source: 'qoder', event_id: eventId, session_id: sessionId, turn_id: turnId,
    project_key: 'p1', model_raw: 'm', model_display: 'm', provider: 'qoder-cn',
    ts_utc: TS, credits, credit_unit: 'qoder-credit', token_quality: 'estimated',
  }], { timezone: TZ });
}

function turn(db, { eventId, turnId, credits, sessionId = 's1' }) {
  upsertCreditEvents(db, [{
    source: 'qoder', event_id: eventId, session_id: sessionId, turn_id: turnId,
    project_key: 'p1', model_raw: 'm', model_display: 'm', provider: 'qoder-cn',
    ts_utc: TS, credits, credit_unit: 'qoder-credit',
  }], { timezone: TZ });
}

test('Qoder turn actual credits override mapped request credits while preserving the raw value', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    usage(db, { eventId: 'request-overlap', turnId: 'turn-1', credits: 1.8594 });
    usage(db, { eventId: 'request-gap', turnId: 'turn-2', credits: 0.5 });
    turn(db, { eventId: 'turn:s1:turn-1', turnId: 'turn-1', credits: 3.9 });
    turn(db, { eventId: 'turn:s1:turn-3', turnId: 'turn-3', credits: 0 });

    const overlapped = db.prepare("SELECT credits, credits_excluded FROM usage_event WHERE event_id='request-overlap'").get();
    assert.equal(overlapped.credits, null);
    assert.equal(overlapped.credits_excluded, 1.8594);
    const gap = db.prepare("SELECT credits, credits_excluded FROM usage_event WHERE event_id='request-gap'").get();
    assert.equal(gap.credits, 0.5);
    assert.equal(gap.credits_excluded, null);

    const config = { timezone: TZ };
    const source = buildReport(db, { kind: 'source', flags: { range: 'all' }, config });
    assert.equal(source.rows.find((row) => row.source === 'qoder').credits, 4.4);
    const cost = buildReport(db, { kind: 'cost', flags: { range: 'all' }, config });
    assert.equal(cost.summary.realCredits, 4.4);
    const billing = buildReport(db, { kind: 'billing', flags: { range: 'all' }, config, now: '2026-11-24T12:00:00.000Z' });
    assert.equal(billing.months.find((row) => row.month === '2026-11').credits, 4.4);
    const today = todayTotals(db, TZ, new Date('2026-11-24T12:00:00.000Z'));
    assert.equal(today.total.credits, 4.4);
    const recap = attachUsage(db, [{ sessionId: 's1', project: null, projectPath: null }], { since: Date.parse('2026-11-24T00:00:00.000Z') });
    assert.equal(recap[0].credits, 4.4);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('credit updates keep priority and deleting a turn restores the request fallback', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    usage(db, { eventId: 'request-1', turnId: 'turn-1', credits: 2 });
    turn(db, { eventId: 'turn:s1:turn-1', turnId: 'turn-1', credits: 5 });
    turn(db, { eventId: 'turn:s1:turn-1', turnId: 'turn-1', credits: 6 });
    let row = db.prepare("SELECT credits, credits_excluded FROM usage_event WHERE event_id='request-1'").get();
    assert.equal(row.credits, null);
    assert.equal(row.credits_excluded, 2);
    assert.equal(buildReport(db, { kind: 'source', flags: { range: 'all' }, config: { timezone: TZ } }).rows[0].credits, 6);

    db.prepare("DELETE FROM credit_event WHERE event_id='turn:s1:turn-1'").run();
    row = db.prepare("SELECT credits, credits_excluded FROM usage_event WHERE event_id='request-1'").get();
    assert.equal(row.credits, 2);
    assert.equal(row.credits_excluded, null);
    assert.equal(buildReport(db, { kind: 'source', flags: { range: 'all' }, config: { timezone: TZ } }).rows[0].credits, 2);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('usage rebinding restores the old fallback and re-applies priority on the new turn', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    usage(db, { eventId: 'request-1', turnId: 'turn-1', credits: 2 });
    turn(db, { eventId: 'turn:s1:turn-1', turnId: 'turn-1', credits: 5 });
    db.prepare("UPDATE usage_event SET turn_id='turn-2' WHERE event_id='request-1'").run();
    let row = db.prepare("SELECT credits, credits_excluded FROM usage_event WHERE event_id='request-1'").get();
    assert.equal(row.credits, 2);
    assert.equal(row.credits_excluded, null);

    db.prepare("UPDATE usage_event SET turn_id='turn-1' WHERE event_id='request-1'").run();
    row = db.prepare("SELECT credits, credits_excluded FROM usage_event WHERE event_id='request-1'").get();
    assert.equal(row.credits, null);
    assert.equal(row.credits_excluded, 2);

    db.prepare("UPDATE usage_event SET credits=3 WHERE event_id='request-1'").run();
    row = db.prepare("SELECT credits, credits_excluded FROM usage_event WHERE event_id='request-1'").get();
    assert.equal(row.credits, null);
    assert.equal(row.credits_excluded, 3);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('deleting one of multiple turn records keeps priority until the last record is gone', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    usage(db, { eventId: 'request-1', turnId: 'turn-1', credits: 2 });
    turn(db, { eventId: 'turn:s1:turn-1:a', turnId: 'turn-1', credits: 5 });
    turn(db, { eventId: 'turn:s1:turn-1:b', turnId: 'turn-1', credits: 1 });
    db.prepare("DELETE FROM credit_event WHERE event_id='turn:s1:turn-1:a'").run();
    let row = db.prepare("SELECT credits, credits_excluded FROM usage_event WHERE event_id='request-1'").get();
    assert.equal(row.credits, null);
    assert.equal(row.credits_excluded, 2);
    db.prepare("DELETE FROM credit_event WHERE event_id='turn:s1:turn-1:b'").run();
    row = db.prepare("SELECT credits, credits_excluded FROM usage_event WHERE event_id='request-1'").get();
    assert.equal(row.credits, 2);
    assert.equal(row.credits_excluded, null);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('usage inserted after turn actual is excluded and unmapped usage outside turn sessions remains counted', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    turn(db, { eventId: 'turn:s1:turn-1', turnId: 'turn-1', credits: 5 });
    const lateInsert = usage(db, { eventId: 'request-late', turnId: 'turn-1', credits: 2 });
    usage(db, { eventId: 'request-unmapped', turnId: null, credits: 3, sessionId: 'legacy-session' });
    assert.equal(lateInsert.insertedEvents[0].credits, null);
    assert.equal(lateInsert.insertedEvents[0].credits_excluded, 2);
    assert.equal(buildReport(db, { kind: 'source', flags: { range: 'all' }, config: { timezone: TZ } }).rows[0].credits, 8);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});
