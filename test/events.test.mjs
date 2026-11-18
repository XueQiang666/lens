import assert from 'node:assert/strict';
import { test } from 'node:test';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { EVENT_COLUMNS, insertEvents, normalizeEvent } from '../src/store/events.mjs';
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
    const expected = new Set([...EVENT_COLUMNS, 'id']);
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
