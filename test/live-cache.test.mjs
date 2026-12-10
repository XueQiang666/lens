import assert from 'node:assert/strict';
import { test } from 'node:test';

import { RingBuffer } from '../src/realtime/ring-buffer.mjs';
import { activeSessions, buildSnapshot } from '../src/realtime/aggregate.mjs';
import { canonicalQueryKey, createDataVersion, createResultCache } from '../src/realtime/cache.mjs';
import { ACTIVE_WINDOW_MS, WINDOW_PRUNE_EVERY, createSnapshotState } from '../src/realtime/snapshot-state.mjs';
import { MAX_CLIENT_BUFFER_BYTES, createClientSet } from '../src/realtime/sse-hub.mjs';
import { createRealtimeServer } from '../src/realtime/server.mjs';
import { SOURCE_STATS_TTL_MS } from '../src/realtime/collectors.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { upsertCreditEvents } from '../src/store/credits.mjs';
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

test('every read reconciles the snapshot with SQLite, even without reload()', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  const other = openDatabase(dbPath);
  try {
    insertEvents(db, [event({ event_id: 'seed' })]);
    const state = createSnapshotState({ db, timezone: TZ });
    assert.equal(state.snapshot(null).today.total.requests, 1);

    // Same connection writes behind apply(): the read must pick the row up on
    // its own. This is the shape of a purge that forgot to flag reset.
    insertEvents(db, [event({ event_id: 'direct', input_tokens: 7, output_tokens: 3, total_tokens: 10 })]);
    const direct = state.snapshot(null).today.total;
    assert.equal(direct.requests, 2);
    assert.equal(direct.total_tokens, 130);

    // Another connection deletes a row: the float must stop counting it.
    other.prepare("DELETE FROM usage_event WHERE event_id = 'direct'").run();
    const afterDelete = state.snapshot(null).today.total;
    assert.equal(afterDelete.requests, 1);
    assert.equal(afterDelete.total_tokens, 120);
  } finally {
    closeDatabase(other);
    closeDatabase(db);
    cleanup();
  }
});

test('reconciliation catches credit-only writes as well as usage rows', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  const other = openDatabase(dbPath);
  try {
    insertEvents(db, [event({ event_id: 'u1' })]);
    const state = createSnapshotState({ db, timezone: TZ });
    assert.equal(state.snapshot(null).today.total.credits, 0);

    upsertCreditEvents(other, [{
      source: 'qoder',
      event_id: 'c1',
      ts_utc: new Date().toISOString(),
      credits: 3.5,
      credit_unit: 'qoder-credit',
    }]);
    const after = state.snapshot(null).today.total;
    assert.equal(after.credits, 3.5, 'a credit_event written elsewhere must reload the totals');
    assert.equal(after.requests, 1, 'credit rows add no requests');
  } finally {
    closeDatabase(other);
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

test('D67 a serve polled only for reports keeps the active window bounded', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const base = Date.parse('2026-11-20T12:00:00.000Z');
    let nowMs = base;
    const state = createSnapshotState({ db, timezone: TZ, now: () => nowMs });

    // 400 events, all older than the active window, arriving one by one with
    // no /snapshot read in between — the shape of a headless serve that is
    // only polled for /api/report.
    for (let i = 0; i < 400; i += 1) {
      nowMs = base + i * 100;
      const inserted = insertEvents(db, [event({
        event_id: `old-${i}`,
        session_id: `s${i % 7}`,
        ts_utc: new Date(base - 10 * 60 * 1000 + i * 100).toISOString(),
      })]);
      state.apply(inserted.insertedEvents[0]);
    }
    const stale = state.windowSize();
    assert.ok(stale <= WINDOW_PRUNE_EVERY, `stale rows must be pruned on write, kept ${stale}`);

    // Fresh events still land in the window and survive the next prune: at most
    // one prune interval of stale rows may linger, the live ones never go.
    for (let i = 0; i < 5; i += 1) {
      nowMs = base + 400 * 100 + i;
      const inserted = insertEvents(db, [event({ event_id: `fresh-${i}`, session_id: 'live', ts_utc: new Date(nowMs - 1000).toISOString() })]);
      state.apply(inserted.insertedEvents[0]);
    }
    assert.ok(
      state.windowSize() - 5 <= WINDOW_PRUNE_EVERY,
      'a write-time prune may only leave the amortisation tail behind',
    );
    // And a read collapses the tail: the snapshot sees exactly the live rows.
    const live = state.snapshot(null);
    assert.equal(state.windowSize(), 5, 'in-window rows are never dropped by a prune');
    assert.equal(live.activeSessions.length, 1);
    assert.equal(live.activeSessions[0].requests, 5);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D67 a 24-hour run retains a bounded window instead of the whole history', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    // A fake 24h clock with one event per second: 86_400 rows pass through the
    // window. Rows are committed to SQLite in batches before apply(), because
    // the snapshot reconciles itself against the database on read — an in-memory
    // only feed would (correctly) look like drift. The run starts at 00:00
    // Shanghai so the whole span stays inside one local day.
    const startMs = Date.parse('2026-11-20T16:00:00.000Z'); // 2026-11-21 00:00 Shanghai
    const day = '2026-11-21';
    let nowMs = startMs;
    const state = createSnapshotState({ db, timezone: TZ, now: () => nowMs });
    const ring = new RingBuffer(50);
    let peakWindow = 0;
    let batch = [];

    function flush() {
      if (batch.length) {
        const inserted = insertEvents(db, batch);
        for (const row of inserted.insertedEvents) state.apply(row);
        batch = [];
      }
      state.snapshot(ring);
      peakWindow = Math.max(peakWindow, state.windowSize());
    }

    for (let i = 0; i < 86_400; i += 1) {
      nowMs = startMs + i * 1000;
      batch.push({
        source: 'workbuddy',
        event_id: `e-${i}`,
        session_id: `s${i % 12}`,
        project_key: 'p1',
        ts_utc: new Date(nowMs).toISOString(),
        ts_local_day: day,
        total_tokens: 100,
        input_tokens: 90,
        output_tokens: 10,
        credits: 0,
      });
      // A read every 1,200 rows: enough to keep totals honest, not enough to
      // hide a write-path leak behind the read-path prune.
      if (i % 1200 === 0) flush();
    }
    flush();

    // A 5-minute window at 1 event/s holds 300 rows; the amortisation tail adds
    // at most one prune interval. Anything near 86_400 is the unbounded leak.
    const ceiling = Math.ceil(ACTIVE_WINDOW_MS / 1000) + WINDOW_PRUNE_EVERY;
    assert.ok(peakWindow <= ceiling, `window peaked at ${peakWindow} rows, ceiling ${ceiling}`);

    const live = state.snapshot(ring);
    assert.equal(live.today.total.requests, 86_400, 'totals still count every event');
    assert.equal(live.activeSessions.length, 12);
    assert.ok(
      live.activeSessions.every((row) => row.requests <= Math.ceil(ACTIVE_WINDOW_MS / 1000 / 12) + 2),
      'each active session only aggregates its own in-window requests',
    );
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D67 the write-time prune drops exactly what the read-time prune would', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const base = Date.parse('2026-11-20T12:00:00.000Z');
    let nowMs = base;
    const state = createSnapshotState({ db, timezone: TZ, now: () => nowMs });
    const ring = new RingBuffer(10);

    // Interleave inside and outside the window so a prune that used the wrong
    // clock (or pruned by arrival order) would keep the wrong half.
    for (let i = 0; i < 200; i += 1) {
      nowMs = base + i * 1000;
      const inside = i % 3 !== 0;
      const inserted = insertEvents(db, [event({
        event_id: `e-${i}`,
        session_id: `s${i % 4}`,
        ts_utc: new Date(nowMs - (inside ? 60_000 : 7 * 60 * 1000)).toISOString(),
      })]);
      state.apply(inserted.insertedEvents[0]);
      if (i % 17 === 0) state.snapshot(ring); // some reads, some not
    }

    const live = state.snapshot(ring);
    // Same clock on both sides: the in-memory window must agree with the SQL
    // recompute for this instant, or the prune kept rows it should have dropped.
    const recomputed = activeSessions(db, { now: nowMs });
    assert.deepEqual(
      JSON.parse(JSON.stringify(live.activeSessions)),
      JSON.parse(JSON.stringify(recomputed)),
      'the pruned window aggregates to the same sessions as a fresh SQL read',
    );
    assert.ok(
      live.activeSessions.every((row) => Date.parse(row.last_ts) >= nowMs - ACTIVE_WINDOW_MS),
      'no session outside the active window may survive a prune',
    );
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

// A stand-in for an http.ServerResponse: just the surface createClientSet
// touches, so the buffer and error rules can be driven without sockets.
function fakeRes({ writableLength = 0 } = {}) {
  const listeners = new Map();
  const written = [];
  const res = {
    writableLength,
    destroyed: false,
    writableEnded: false,
    written,
    ended: false,
    on(event, handler) {
      listeners.set(event, [...(listeners.get(event) ?? []), handler]);
      return res;
    },
    emit(event) {
      for (const handler of listeners.get(event) ?? []) handler();
    },
    write(chunk) {
      written.push(chunk);
      return true;
    },
    end() {
      res.ended = true;
    },
    destroy() {
      res.destroyed = true;
    },
  };
  return res;
}

test('D68 a dead SSE client leaves the broadcast set and a stalled one is dropped', () => {
  const clients = createClientSet({ maxBufferBytes: 64 });
  const healthy = fakeRes();
  const dead = fakeRes();
  clients.add(healthy);
  clients.add(dead);
  assert.equal(clients.size, 2);

  // A socket that errors is forgotten, so the broadcast loop never writes to it
  // again (the old code had no error listener at all: an EPIPE would escape as
  // an unhandled error event).
  dead.emit('error');
  assert.equal(clients.size, 1);
  assert.equal(clients.has(dead), false);
  assert.equal(clients.send('frame'), 1);
  assert.deepEqual(healthy.written, ['frame']);

  // A client that stops draining is dropped once its write buffer passes the
  // cap, instead of letting the buffer grow for the whole session.
  const stalled = fakeRes({ writableLength: 65 });
  clients.add(stalled);
  assert.equal(clients.send('frame'), 1, 'the stalled client is not counted as reached');
  assert.equal(stalled.destroyed, true);
  assert.equal(clients.has(stalled), false);

  // A half-closed socket is skipped without being written to.
  const closed = fakeRes();
  closed.writableEnded = true;
  clients.add(closed);
  assert.equal(clients.send('frame'), 1);
  assert.deepEqual(closed.written, []);
  assert.equal(clients.size, 1);
  assert.equal(MAX_CLIENT_BUFFER_BYTES, 1024 * 1024, 'the production cap stays at 1 MiB');
  clients.endAll();
  assert.equal(healthy.ended, true);
  assert.equal(clients.size, 0);
});

test('D69 a relative window is retired at local midnight without any write', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  // parseRange resolves "today" against the real clock, so the seeded row has to
  // sit in the real local day; only the cache key follows the injected clock.
  const todayEvent = new Date();
  insertEvents(db, [
    event({ event_id: 'd1', source: 'workbuddy', ts_utc: todayEvent.toISOString(), total_tokens: 10 }),
    event({
      source: 'qoder',
      event_id: 'd2',
      ts_utc: new Date(todayEvent.getTime() - 10 * 24 * 60 * 60 * 1000).toISOString(),
      total_tokens: 20,
    }),
  ]);
  let nowMs = Date.parse('2026-11-20T04:00:00.000Z'); // 2026-11-20 12:00 Shanghai
  let prepares = 0;
  const counted = {
    prepare(sql) {
      prepares += 1;
      return db.prepare(sql);
    },
    exec(sql) {
      return db.exec(sql);
    },
    close() {
      return db.close();
    },
  };
  const server = createRealtimeServer({
    authToken: TEST_AUTH_TOKEN,
    dbPath,
    db: counted,
    config: { timezone: TZ, sources: {}, alerts: {} },
    ring: new RingBuffer(10),
    port: 0,
    clock: () => nowMs,
  });
  try {
    const port = await server.listen();
    const url = `http://127.0.0.1:${port}/api/report?kind=source&range=today`;
    const first = await (await fetch(url, { headers: authHeaders() })).json();
    assert.deepEqual(first.rows.map((row) => row.source), ['workbuddy'], 'only the today row is in window');
    const afterFirst = prepares;

    // Same local day, no writes: served from cache.
    const cached = await (await fetch(url, { headers: authHeaders() })).json();
    assert.deepEqual(cached, first);
    assert.equal(prepares, afterFirst, 'within one local day the answer is cached');

    // Cross local midnight with no commit anywhere. The data version does not
    // move, so only the day folded into the cache key can retire the entry —
    // without it the serve would keep answering with yesterday's window until
    // some unrelated write bumped the version.
    nowMs += 24 * 60 * 60 * 1000;
    const next = await (await fetch(url, { headers: authHeaders() })).json();
    assert.ok(prepares > afterFirst, 'the day change retires the cached window');

    // An explicit window is not clock-relative, so it keeps its own key and is
    // still served from cache across the same boundary.
    const since = new Date(todayEvent.getTime() - 10 * 24 * 60 * 60 * 1000).toISOString();
    const sinceUrl = `http://127.0.0.1:${port}/api/report?kind=source&since=${encodeURIComponent(since)}`;
    const explicit = await (await fetch(sinceUrl, { headers: authHeaders() })).json();
    assert.equal(explicit.rows.length, 2, 'an explicit since keeps both days');
    const beforeExplicit = prepares;
    const explicitAgain = await (await fetch(sinceUrl, { headers: authHeaders() })).json();
    assert.deepEqual(explicitAgain, explicit);
    assert.equal(prepares, beforeExplicit, 'an explicit window is not day-scoped');
    assert.deepEqual(next.rows, first.rows, 'the recompute still resolves the same real window');
  } finally {
    await server.close();
    closeDatabase(db);
    cleanup();
  }
});

test('D70 collector stats survive a version bump inside the TTL window', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  insertEvents(db, [event({ event_id: 'e1', ts_utc: new Date().toISOString() })]);
  let nowMs = Date.parse('2026-11-29T04:00:00.000Z');
  let scans = 0;
  const counted = {
    prepare(sql) {
      if (sql.includes('FROM usage_event GROUP BY source')) scans += 1;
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
  const server = createRealtimeServer({
    authToken: TEST_AUTH_TOKEN,
    dbPath,
    db: counted,
    config,
    ring: new RingBuffer(10),
    port: 0,
    clock: () => nowMs,
  });
  const other = openDatabase(dbPath);
  try {
    const port = await server.listen();
    const url = `http://127.0.0.1:${port}/api/collectors`;
    await (await fetch(url, { headers: authHeaders() })).json();
    const afterFirst = scans;
    assert.equal(afterFirst, 1, 'the first refresh runs the aggregate once');

    // The shape of a busy ingest: every tick commits, and every commit bumps the
    // data version. A version-keyed cache would rescan on each of these.
    for (let i = 0; i < 5; i += 1) {
      nowMs += 500;
      insertEvents(other, [event({ event_id: `live-${i}`, ts_utc: new Date(nowMs).toISOString() })]);
      const view = await (await fetch(url, { headers: authHeaders() })).json();
      // The panel lags inside the TTL window on purpose — that is the price of
      // not rescanning. What must not happen is a rescan per commit.
      assert.equal(view.summary.requests, 1, 'inside the TTL the panel serves the last scan');
    }
    assert.equal(scans, afterFirst, 'five version bumps inside one TTL window cost zero rescans');

    // Past the TTL the numbers are refreshed and catch up in one scan, so the
    // staleness is bounded by the TTL rather than by the write rate.
    nowMs += SOURCE_STATS_TTL_MS + 1;
    const refreshed = await (await fetch(url, { headers: authHeaders() })).json();
    assert.equal(refreshed.summary.requests, 6, 'the TTL expiry catches up on every committed request');
    assert.equal(scans, afterFirst + 1, 'the TTL expiry refreshes the bundle exactly once');
  } finally {
    await server.close();
    closeDatabase(other);
    closeDatabase(db);
    cleanup();
  }
});