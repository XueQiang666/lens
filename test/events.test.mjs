import assert from 'node:assert/strict';
import { test } from 'node:test';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import {
  EVENT_COLUMNS,
  deleteEventsByRawRefPrefix,
  insertEvents,
  normalizeEvent,
  purgeRebuildEvents,
} from '../src/store/events.mjs';
import { makeTempHome } from './helpers.mjs';

function sampleEvent(overrides = {}) {
  return {
    source: 'fixture',
    event_id: 'event-1',
    ts_utc: '2026-11-18T00:00:00.000Z',
    input_tokens: 1000,
    cache_read_tokens: 400,
    output_tokens: 120,
    reasoning_tokens: 20,
    token_quality: 'recorded',
    ttft_ms: 900,
    duration_ms: 4200,
    generation_ms: 3300,
    timing_quality: 'exact',
    raw_ref: 'fixture://event-1',
    ...overrides,
  };
}

test('duplicate (source, event_id) is ignored', () => {
  const { dbPath, cleanup } = makeTempHome();
  try {
    const db = openDatabase(dbPath);
    const event = sampleEvent();
    const first = insertEvents(db, [event]);
    const second = insertEvents(db, [event]);

    assert.equal(first.inserted, 1);
    assert.equal(second.inserted, 0);
    assert.equal(second.duplicates, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM usage_event').get().c, 1);
    closeDatabase(db);
  } finally {
    cleanup();
  }
});

test('invalid events are counted as bad and do not abort the batch', () => {
  const { dbPath, cleanup } = makeTempHome();
  try {
    const db = openDatabase(dbPath);
    const result = insertEvents(db, [
      sampleEvent({ event_id: 'ok-1' }),
      { source: 'fixture', ts_utc: '2026-11-18T00:00:00.000Z' },
      { source: 'fixture', event_id: 'bad-ts', ts_utc: 'not-a-date' },
      sampleEvent({ event_id: 'ok-2' }),
    ]);

    assert.equal(result.inserted, 2);
    assert.equal(result.bad.length, 2);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM usage_event').get().c, 2);
    closeDatabase(db);
  } finally {
    cleanup();
  }
});

test('D05 total_tokens is always recomputed as input+output when both are present', () => {
  const { dbPath, cleanup } = makeTempHome();
  try {
    const db = openDatabase(dbPath);
    // A source that disagrees with its own total: the store must not trust it.
    const result = insertEvents(db, [
      sampleEvent({ event_id: 'liar', input_tokens: 100, output_tokens: 10, total_tokens: 999 }),
    ]);
    assert.equal(result.inserted, 1);
    const row = db.prepare("SELECT total_tokens FROM usage_event WHERE event_id='liar'").get();
    assert.equal(row.total_tokens, 110, 'total is recomputed, the source value is not trusted');
    closeDatabase(db);
  } finally {
    cleanup();
  }
});

test('D05 negative token or duration counts are rejected as bad rows', () => {
  const { dbPath, cleanup } = makeTempHome();
  try {
    const db = openDatabase(dbPath);
    const result = insertEvents(db, [
      sampleEvent({ event_id: 'neg-input', input_tokens: -5 }),
      sampleEvent({ event_id: 'neg-output', output_tokens: -1 }),
      sampleEvent({ event_id: 'neg-ttft', ttft_ms: -100 }),
      sampleEvent({ event_id: 'neg-duration', duration_ms: -1 }),
      sampleEvent({ event_id: 'neg-cache', cache_read_tokens: -3 }),
      sampleEvent({ event_id: 'ok-after' }),
    ]);
    assert.equal(result.inserted, 1, 'only the clean row lands');
    assert.equal(result.bad.length, 5, 'every negative count is reported, not silently stored');
    assert.ok(result.bad.every((b) => /negative/.test(b.reason)), 'the reason names the problem');
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM usage_event').get().c, 1);
    closeDatabase(db);
  } finally {
    cleanup();
  }
});

test('D05 a null input or output keeps the source total untouched', () => {
  const { dbPath, cleanup } = makeTempHome();
  try {
    const db = openDatabase(dbPath);
    // qoder-style estimate-only rows may carry one side null; the old behavior
    // (keep whatever the source gave, or null) must survive.
    insertEvents(db, [
      sampleEvent({ event_id: 'half', input_tokens: null, output_tokens: 50, total_tokens: 50 }),
      sampleEvent({ event_id: 'none', input_tokens: null, output_tokens: null, total_tokens: null }),
    ]);
    const half = db.prepare("SELECT total_tokens FROM usage_event WHERE event_id='half'").get();
    const none = db.prepare("SELECT total_tokens FROM usage_event WHERE event_id='none'").get();
    assert.equal(half.total_tokens, 50);
    assert.equal(none.total_tokens, null);
    closeDatabase(db);
  } finally {
    cleanup();
  }
});

test('normalizeEvent canonicalizes stop_reason aliases across sources', () => {
  const cases = [
    ['tool-calls', 'tool_use'],
    ['tool_calls', 'tool_use'],
    ['stop', 'end_turn'],
    ['tool_use', 'tool_use'],
    ['end_turn', 'end_turn'],
    ['max_tokens', 'max_tokens'],
    ['stop_sequence', 'stop_sequence'],
    ['future_reason', 'future_reason'],
  ];
  for (const [input, expected] of cases) {
    const normalized = normalizeEvent(sampleEvent({ stop_reason: input }));
    assert.equal(normalized.ok, true);
    assert.equal(normalized.row.stop_reason, expected, `stop_reason ${input}`);
  }
  assert.equal(normalizeEvent(sampleEvent({ stop_reason: null })).row.stop_reason, null);
});

test('normalizeEvent derives local day, total tokens and output rate', () => {
  const normalized = normalizeEvent(
    sampleEvent({ event_id: 'derived', total_tokens: null, output_tps: null }),
    { timezone: 'Asia/Shanghai' },
  );

  assert.equal(normalized.ok, true);
  assert.equal(normalized.row.ts_local_day, '2026-11-18');
  assert.equal(normalized.row.total_tokens, 1120);
  assert.ok(Math.abs(normalized.row.output_tps - (120 * 1000) / 3300) < 1e-9);
});

test('usage_event schema carries no message-body columns', () => {
  const { dbPath, cleanup } = makeTempHome();
  try {
    const db = openDatabase(dbPath);
    const columns = db.prepare('PRAGMA table_info(usage_event)').all().map((row) => row.name);
    const expected = new Set([...EVENT_COLUMNS, 'id', 'credits_excluded', 'device_id']);
    const unexpected = columns.filter((column) => !expected.has(column));

    assert.deepEqual(unexpected, []);
    for (const forbidden of ['message', 'content', 'prompt', 'text', 'body']) {
      assert.ok(!columns.includes(forbidden), `forbidden column ${forbidden}`);
    }
    closeDatabase(db);
  } finally {
    cleanup();
  }
});

function seedQoderEvent(eventId, rawRef) {
  return { source: 'qoder', event_id: eventId, ts_utc: '2026-11-19T10:00:00.000Z', raw_ref: rawRef };
}

test('deleteEventsByRawRefPrefix matches non-BMP prefixes by code point', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    insertEvents(db, [seedQoderEvent('u1', 'proj😀/s.jsonl:1')]);

    assert.equal(deleteEventsByRawRefPrefix(db, 'qoder', 'proj😀/s.jsonl:'), 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM usage_event').get().c, 0);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('purgeRebuildEvents without scannedFiles purges the whole source', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    insertEvents(db, [
      seedQoderEvent('u1', 'proj-a/s.jsonl:u1'),
      seedQoderEvent('u2', 'proj-b/t.jsonl:u2'),
    ]);

    assert.equal(purgeRebuildEvents(db, 'qoder', undefined), 2);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM usage_event').get().c, 0);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('purgeRebuildEvents is scoped and does not over-match legacy # separator', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    insertEvents(db, [
      seedQoderEvent('u1', 'proj-a/s.jsonl:u1'),
      seedQoderEvent('u2', 'proj-a/s.jsonl#u2'),
      seedQoderEvent('u3', 'proj-a/s.jsonl#bak.jsonl:u3'),
      seedQoderEvent('u4', 'proj-a/other.jsonl:u4'),
    ]);

    assert.equal(purgeRebuildEvents(db, 'qoder', ['proj-a/s.jsonl']), 2);
    const remaining = db
      .prepare('SELECT event_id FROM usage_event ORDER BY event_id')
      .all()
      .map((row) => row.event_id);
    assert.deepEqual(remaining, ['u3', 'u4']);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('purgeRebuildEvents handles non-BMP file paths', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    insertEvents(db, [seedQoderEvent('u1', 'proj😀/s.jsonl:u1')]);

    assert.equal(purgeRebuildEvents(db, 'qoder', ['proj😀/s.jsonl']), 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM usage_event').get().c, 0);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('insertEvents with transaction:false leaves commit to the caller', () => {
  const { dbPath, cleanup } = makeTempHome();
  try {
    const db = openDatabase(dbPath);
    const event = { source: 'workbuddy', event_id: 'tx-1', ts_utc: '2026-11-19T10:00:00.000Z', input_tokens: 1, output_tokens: 1 };
    db.exec('BEGIN');
    insertEvents(db, [event], { transaction: false });
    // uncommitted rows must be invisible to a second connection
    const other = openDatabase(dbPath);
    const visible = other.prepare("SELECT COUNT(*) c FROM usage_event WHERE event_id = 'tx-1'").get().c;
    closeDatabase(other);
    assert.equal(visible, 0, 'insertEvents must not COMMIT when transaction:false');
    db.exec('ROLLBACK');
    const after = db.prepare("SELECT COUNT(*) c FROM usage_event WHERE event_id = 'tx-1'").get().c;
    closeDatabase(db);
    assert.equal(after, 0, 'caller ROLLBACK discards the rows');
  } finally {
    cleanup();
  }
});

test('insertEvents default still commits on its own', () => {
  const { dbPath, cleanup } = makeTempHome();
  try {
    const db = openDatabase(dbPath);
    insertEvents(db, [{ source: 'workbuddy', event_id: 'tx-2', ts_utc: '2026-11-19T10:00:00.000Z' }]);
    const other = openDatabase(dbPath);
    const visible = other.prepare("SELECT COUNT(*) c FROM usage_event WHERE event_id = 'tx-2'").get().c;
    closeDatabase(other);
    closeDatabase(db);
    assert.equal(visible, 1);
  } finally {
    cleanup();
  }
});

test('failed rebuild insert rolls back purge, keeping original rows', () => {
  const { dbPath, cleanup } = makeTempHome();
  try {
    const db = openDatabase(dbPath);
    insertEvents(db, [{ source: 'qoder', event_id: 'keep-1', ts_utc: '2026-11-19T10:00:00.000Z', raw_ref: 'proj-a/s.jsonl:keep-1' }]);
    const boom = { toString() { throw new Error('boom'); } };
    db.exec('BEGIN');
    try {
      purgeRebuildEvents(db, 'qoder', ['proj-a/s.jsonl']);
      insertEvents(db, [{ source: 'qoder', event_id: 'keep-1', ts_utc: '2026-11-19T10:00:00.000Z', raw_ref: boom }], { transaction: false });
      db.exec('COMMIT');
      assert.fail('insert should have thrown');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      assert.match(String(error.message), /boom/);
    }
    const rows = db.prepare("SELECT event_id FROM usage_event WHERE source = 'qoder'").all();
    closeDatabase(db);
    assert.deepEqual(rows.map((r) => r.event_id), ['keep-1'], 'purged row restored by caller rollback');
  } finally {
    cleanup();
  }
});
