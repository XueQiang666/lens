import assert from 'node:assert/strict';
import { test } from 'node:test';

import { RingBuffer } from '../src/realtime/ring-buffer.mjs';
import { buildSnapshot } from '../src/realtime/aggregate.mjs';
import { canonicalQueryKey, createDataVersion, createResultCache } from '../src/realtime/cache.mjs';
import { createSnapshotState } from '../src/realtime/snapshot-state.mjs';
import { createRealtimeServer } from '../src/realtime/server.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { TEST_AUTH_TOKEN, authHeaders, makeTempHome } from './helpers.mjs';

const TZ = 'Asia/Shanghai';

function event(overrides) {
  return {
    source: 'workbuddy',
    session_id: 's1',
    project_key: 'p1',
    ts_utc: new Date().toISOString(),
    input_tokens: 100,
    output_tokens: 20,
    total_tokens: 120,
    ...overrides,
  };
}

function stripVolatile(snapshot) {
  // JSON round-trip normalises SQLite's null-prototype rows, exactly what the
  // HTTP surface does, so the comparison is about values and order only.
  return JSON.parse(JSON.stringify({
    dataThrough: snapshot.dataThrough,
    schemaVersion: snapshot.schemaVersion,
    today: snapshot.today,
    activeSessions: snapshot.activeSessions,
    lastRequest: snapshot.lastRequest,
  }));
}

test('canonicalQueryKey ignores parameter order', () => {
  assert.equal(
    canonicalQueryKey('/api/report', new URLSearchParams('b=2&a=1')),
    canonicalQueryKey('/api/report', new URLSearchParams('a=1&b=2')),
  );
  assert.notEqual(
    canonicalQueryKey('/api/report', new URLSearchParams('a=1')),
    canonicalQueryKey('/api/report', new URLSearchParams('a=2')),
  );
});

test('result cache serves only the version it was computed from', () => {
  const cache = createResultCache({ max: 2 });
  assert.equal(cache.get('a', 1).hit, false);
  cache.set('a', 1, { value: 'x' });
  assert.equal(cache.get('a', 1).hit, true);
  assert.equal(cache.get('a', 2).hit, false, 'a newer version must miss');
  cache.set('b', 1, { value: 'y' });
  cache.set('c', 1, { value: 'z' });
  assert.equal(cache.size, 2, 'oldest key is evicted');
  assert.equal(cache.stats.hits, 1);
});

test('dataVersion bumps on another connection commit, not on its own writes', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  const other = openDatabase(dbPath);
  try {
    const version = createDataVersion({ db });
    const start = version.version;
    insertEvents(db, [event({ event_id: 'own' })]);
    assert.equal(version.probe().changed, false, 'same-connection writes are not external');
    insertEvents(other, [event({ event_id: 'external' })]);
    const probe = version.probe();
    assert.equal(probe.changed, true);
    assert.ok(probe.version > start);
  } finally {
    closeDatabase(other);
    closeDatabase(db);
    cleanup();
  }
});

test('snapshot state matches a SQL recompute and applies commits incrementally', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  const ring = new RingBuffer(10);
  try {
    const now = Date.now();
    const seeded = insertEvents(db, [
      event({ event_id: 'e1', ts_utc: new Date(now - 60_000).toISOString(), credits: 1.5 }),
      event({
        source: 'qoder', event_id: 'e2', session_id: 's2', project_key: 'p2',
        ts_utc: new Date(now - 120_000).toISOString(), input_tokens: 50, output_tokens: 5, total_tokens: 55,
      }),
    ]);
    assert.equal(seeded.inserted, 2);
    assert.equal(typeof seeded.insertedEvents[0].id, 'number', 'inserted rows carry their rowid');

    const state = createSnapshotState({ db, timezone: TZ });
    assert.deepEqual(stripVolatile(state.snapshot(ring)), stripVolatile(buildSnapshot(db, { timezone: TZ, ring: null })));

    const extra = insertEvents(db, [
      event({ event_id: 'e3', ts_utc: new Date(now - 10_000).toISOString(), input_tokens: 10, output_tokens: 1, total_tokens: 11 }),
    ]);
    state.apply(extra.insertedEvents[0]);
    const after = stripVolatile(state.snapshot(ring));
    const recomputed = stripVolatile(buildSnapshot(db, { timezone: TZ, ring: null }));
    assert.deepEqual(after, recomputed);
    assert.equal(after.today.total.requests, 3);
    assert.equal(after.lastRequest.event_id, 'e3');
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('rebuilds reload from SQLite so deleted history leaves the snapshot', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    insertEvents(db, [event({ event_id: 'old', ts_utc: new Date().toISOString() })]);
    const state = createSnapshotState({ db, timezone: TZ });
    assert.equal(state.snapshot(null).today.total.requests, 1);
    db.prepare('DELETE FROM usage_event').run();
    state.reload();
    assert.equal(state.snapshot(null).today.total.requests, 0);
    assert.equal(state.snapshot(null).lastRequest, null);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D08 snapshot rolls the local day at midnight without any new event', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    // A controllable clock: 2026-11-20 23:59 Shanghai (= 15:59Z).
    let nowMs = Date.parse('2026-11-20T15:59:00.000Z');
    const now = () => nowMs;
    const state = createSnapshotState({ db, timezone: TZ, now });
    insertEvents(db, [event({ event_id: 'late', ts_utc: new Date(nowMs - 60_000).toISOString() })]);
    state.reload();
    const before = state.snapshot(null);
    assert.equal(before.today.day, '2026-11-20');
    assert.equal(before.today.total.requests, 1);

    // Cross midnight with NO new events, no external writes, no reload call:
    // the snapshot itself must notice the day change and recompute.
    nowMs = Date.parse('2026-11-20T16:00:30.000Z'); // 2026-11-21 00:00:30 Shanghai
    const after = state.snapshot(null);
    assert.equal(after.today.day, '2026-11-21', 'the day label must roll at midnight');
    assert.equal(after.today.total.requests, 0, 'yesterday totals must not leak into the new day');
    assert.equal(after.today.perSource.length, 0);

    // And a fresh event on the new day accumulates from zero, not from yesterday.
    insertEvents(db, [event({ event_id: 'first-of-day', ts_utc: new Date(nowMs).toISOString() })]);
    state.reload();
    const fresh = state.snapshot(null);
    assert.equal(fresh.today.day, '2026-11-21');
    assert.equal(fresh.today.total.requests, 1);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('server caches reports between writes and invalidates on external commits', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  insertEvents(db, [event({ event_id: 'e1', ts_utc: new Date().toISOString() })]);
  let prepares = 0;
  const sqls = [];
  const counted = {
    prepare(sql) {
      prepares += 1;
      sqls.push(sql);
      return db.prepare(sql);
    },
    exec(sql) {
      return db.exec(sql);
    },
    close() {
      return db.close();
    },
  };
  const config = { timezone: TZ, sources: {}, alerts: {} };
  const ring = new RingBuffer(10);
  const server = createRealtimeServer({ authToken: TEST_AUTH_TOKEN, dbPath, db: counted, config, ring, port: 0 });
  let other = null;
  try {
    const port = await server.listen();
    const url = `http://127.0.0.1:${port}/api/report?kind=reconcile&range=today`;
    const first = await (await fetch(url, { headers: authHeaders() })).json();
    assert.equal(first.kind, 'reconcile');
    assert.equal(first.perSource.length, 1);
    const afterFirst = prepares;

    const second = await (await fetch(url, { headers: authHeaders() })).json();
    assert.deepEqual(second, first);
    assert.equal(prepares, afterFirst, 'a cached hit runs no SQL');

    const snapUrl = `http://127.0.0.1:${port}/snapshot`;
    await (await fetch(snapUrl, { headers: authHeaders() })).json();
    const afterSnap = prepares;
    const snapAgain = await (await fetch(snapUrl, { headers: authHeaders() })).json();
    assert.equal(prepares, afterSnap, 'snapshot polling is served from memory');
    assert.equal(snapAgain.today.total.requests, 1);

    // The resident collectors view re-reads cursors but must not re-scan
    // usage_event on every refresh.
    const collectorUrl = `http://127.0.0.1:${port}/api/collectors`;
    await (await fetch(collectorUrl, { headers: authHeaders() })).json();
    const collectorStart = sqls.length;
    await (await fetch(collectorUrl, { headers: authHeaders() })).json();
    const rescans = sqls.slice(collectorStart).filter((sql) => sql.includes('FROM usage_event GROUP BY source'));
    assert.equal(rescans.length, 0, 'collector stats stay version-cached');

    other = openDatabase(dbPath);
    insertEvents(other, [event({ source: 'qoder', event_id: 'e2', ts_utc: new Date().toISOString(), total_tokens: 70 })]);
    const third = await (await fetch(url, { headers: authHeaders() })).json();
    assert.ok(prepares > afterFirst, 'external commit invalidates the cache');
    assert.equal(third.perSource.length, 2);
  } finally {
    await server.close();
    if (other) closeDatabase(other);
    closeDatabase(db);
    cleanup();
  }
});