import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { RingBuffer } from '../src/realtime/ring-buffer.mjs';
import { todayTotals, activeSessions, lastRequest } from '../src/realtime/aggregate.mjs';
import { createCollector } from '../src/realtime/collector.mjs';
import { registerAdapter } from '../src/adapters/index.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { saveSourceState } from '../src/store/state.mjs';
import { makeTempHome, stopCollector } from './helpers.mjs';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await wait(10);
  }
  throw new Error('condition not met before timeout');
}

function logLine(time, messageId) {
  const payload = {
    conversation_id: 'c1', conversation_request_id: 'r1', message_id: messageId, model: 'hy4flash-free',
    prompt_tokens: '1000', completion_tokens: '100', total_tokens: '1100', ttft_ms: '800', total_cost_ms: '4000',
    finish_flag: 'done', finish_reason: 'stop',
  };
  return `[${time}] [Info] [pid=1] [ModelProvider]  [SseMonitor#x] qua.end: ${JSON.stringify(payload)}`;
}

test('RingBuffer assigns monotonic seq, replays since and caps capacity', () => {
  const ring = new RingBuffer(3);
  const a = ring.push({ event_id: 'a' });
  const b = ring.push({ event_id: 'b' });
  const c = ring.push({ event_id: 'c' });
  ring.push({ event_id: 'd' });
  assert.equal(a, 1);
  assert.equal(ring.lastSeq, 4);
  assert.equal(ring.size, 3);
  assert.deepEqual(ring.since(b).map((item) => item.event.event_id), ['c', 'd']);
  assert.deepEqual(ring.recent(2).map((item) => item.event.event_id), ['c', 'd']);
});

test('D16 RingBuffer treats a Last-Event-ID ahead of this boot as a stale pre-restart id', () => {
  // A serve restart resets seq to 0. A client reconnecting with the old boot's
  // id (2) must still receive the new boot's frames — an id ahead of the
  // current counter cannot belong to this boot, so replay everything held.
  const ring = new RingBuffer(500);
  ring.push({ event_id: 'n1' });
  assert.deepEqual(ring.since(2).map((item) => item.event.event_id), ['n1'], 'stale larger id replays the new boot');
  assert.deepEqual(ring.since('2').map((item) => item.event.event_id), ['n1'], 'header strings behave the same');
  // Within one boot the normal resume rule is unchanged.
  ring.push({ event_id: 'n2' });
  assert.deepEqual(ring.since(1).map((item) => item.event.event_id), ['n2']);
  assert.deepEqual(ring.since(2), [], 'an up-to-date id replays nothing');
});

test('DATA-02 replay marks an incomplete delta instead of silently truncating it', () => {
  const evicted = new RingBuffer(5);
  for (let i = 1; i <= 7; i += 1) evicted.push({ event_id: `e${i}` });
  const behind = evicted.replay(0, 50);
  assert.equal(behind.gap?.evicted, true, 'frames past the requested id are no longer in the ring');
  assert.equal(behind.gap.firstSeq, 3);
  assert.equal(behind.gap.requested, 0);

  const capped = new RingBuffer(10);
  for (let i = 1; i <= 5; i += 1) capped.push({ event_id: `e${i}` });
  const truncated = capped.replay(0, 2);
  assert.deepEqual(truncated.items.map((item) => item.event.event_id), ['e4', 'e5'], 'the cap keeps the newest frames');
  assert.equal(truncated.gap?.dropped, 3, 'the dropped head is reported as a gap');
  assert.equal(truncated.gap?.evicted, false);

  assert.equal(capped.replay(4, 50).gap, null, 'an up-to-date client needs no marker');
  assert.deepEqual(capped.replay(4, 50).items.map((item) => item.event.event_id), ['e5']);
});

test('aggregate reads today totals, active sessions and last request from SQLite', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    // Fixed local-noon instant: a real `now` minus one hour crosses midnight
    // during the first hour of the local day and flips `old` into yesterday.
    const now = new Date('2026-11-19T04:00:00.000Z');
    const recent = { source: 'workbuddy', event_id: 'e1', session_id: 's1', project_key: 'p1', ts_utc: now.toISOString(), input_tokens: 100, output_tokens: 20, total_tokens: 120 };
    const old = { source: 'workbuddy', event_id: 'e2', session_id: 's2', ts_utc: new Date(now.getTime() - 60 * 60 * 1000).toISOString(), input_tokens: 1, output_tokens: 1, total_tokens: 2 };
    insertEvents(db, [recent, old]);
    const totals = todayTotals(db, 'Asia/Shanghai', now);
    assert.equal(totals.total.requests, 2);
    assert.equal(totals.total.total_tokens, 122);
    const sessions = activeSessions(db, { now: now.getTime() });
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].session_id, 's1');
    assert.equal(lastRequest(db).event_id, 'e1');
  } finally {
    // Close before cleanup so a failed assertion surfaces itself instead of
    // being masked by an EPERM from removing a still-open database file.
    closeDatabase(db);
    cleanup();
  }
});

test('collector ingests incrementally, pushes new events and isolates a failing source', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  let collector;
  try {
    const logsDir = join(dir, 'logs');
    const full = join(logsDir, '2026-11-18/proj__x.log');
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, `${logLine('2026/11/18 21:17:31.668', 'm1')}\n`, 'utf8');

    const config = {
      timezone: 'Asia/Shanghai',
      sources: {
        workbuddy: { enabled: true, logsDir },
        zcode: { enabled: true, dbPath: join(dir, 'missing.sqlite') },
        qoder: { enabled: false },
        fixture: { enabled: false },
      },
    };
    const ring = new RingBuffer(100);
    const pushed = [];
    collector = createCollector({ config, dbPath, ring, onEvents: (item) => pushed.push(item), activeIntervalMs: 40, idleIntervalMs: 120 });
    collector.start();
    await waitFor(() => pushed.length === 1);
    assert.equal(pushed.length, 1);
    assert.equal(pushed[0].event.event_id, 'm1');

    writeFileSync(full, `${logLine('2026/11/18 21:20:00.000', 'm2')}\n`, { flag: 'a' });
    // The full suite runs many files in parallel; 5s is tight for a 40ms tick
    // plus a fsync and the shared DB. The assertion itself stays exact.
    await waitFor(() => pushed.length === 2, 10000);
    assert.equal(pushed.length, 2);
    assert.equal(pushed[1].event.event_id, 'm2');
    await stopCollector(collector);
    collector = null;

    const db = openDatabase(dbPath);
    const count = db.prepare("SELECT COUNT(*) c FROM usage_event WHERE source='workbuddy'").get().c;
    const zcodeError = db.prepare("SELECT error FROM ingest_run WHERE source='zcode' AND error IS NOT NULL LIMIT 1").get();
    closeDatabase(db);
    assert.equal(count, 2);
    assert.ok(zcodeError, 'failing zcode source should record an error while workbuddy keeps ingesting');
  } finally {
    await stopCollector(collector);
    cleanup();
  }
});

test('D24 collector reschedules after an alert callback throws', async () => {
  const { dbPath, cleanup } = makeTempHome();
  let collector;
  try {
    const config = {
      timezone: 'Asia/Shanghai',
      sources: { fixture: { enabled: true } },
      alerts: { requestTokens: 1 },
    };
    let callbacks = 0;
    collector = createCollector({
      config,
      dbPath,
      ring: new RingBuffer(20),
      activeIntervalMs: 40,
      idleIntervalMs: 80,
      onAlert: () => {
        callbacks += 1;
        throw new Error('alert callback failed');
      },
    });
    collector.start();
    await waitFor(() => collector.status.ticks >= 2 && collector.status.lastError?.includes('alert callback failed'));

    assert.equal(callbacks, 1);
    assert.ok(collector.status.ticks >= 2, 'a failed tick must not cancel future ticks');
    assert.equal(collector.status.ticking, false);
    assert.match(collector.status.lastError, /alert callback failed/);
  } finally {
    await stopCollector(collector);
    cleanup();
  }
});

test('D24 collector reschedules after alert evaluation rejects invalid config', async () => {
  const { dbPath, cleanup } = makeTempHome();
  let collector;
  try {
    collector = createCollector({
      config: {
        timezone: 'Asia/Shanghai',
        sources: { fixture: { enabled: true } },
        alerts: { errorRateWindow: 0.5 },
      },
      dbPath,
      ring: new RingBuffer(20),
      activeIntervalMs: 40,
      idleIntervalMs: 80,
    });
    collector.start();
    await waitFor(() => collector.status.ticks >= 2, 5000);
    assert.equal(collector.status.ticking, false);
    assert.match(collector.status.lastError, /errorRateWindow.*positive safe integer/);
  } finally {
    await stopCollector(collector);
    cleanup();
  }
});

test('D24 collector reschedules after an alert insert fails', async () => {
  const { dbPath, cleanup } = makeTempHome();
  let collector;
  let db;
  try {
    db = openDatabase(dbPath);
    db.exec("CREATE TRIGGER fail_alert BEFORE INSERT ON alert BEGIN SELECT RAISE(ABORT, 'alert insert failed'); END");
    closeDatabase(db);
    db = null;
    collector = createCollector({
      config: { timezone: 'Asia/Shanghai', sources: { fixture: { enabled: true } }, alerts: { requestTokens: 1 } },
      dbPath,
      ring: new RingBuffer(20),
      activeIntervalMs: 40,
      idleIntervalMs: 80,
    });
    collector.start();
    await waitFor(() => collector.status.ticks >= 2 && collector.status.lastError?.includes('alert insert failed'), 10000);
    assert.equal(collector.status.ticking, false);
  } finally {
    await stopCollector(collector);
    closeDatabase(db);
    cleanup();
  }
});

test('D24 collector reschedules after retention pruning fails', async () => {
  const { dbPath, cleanup } = makeTempHome();
  let collector;
  let db;
  try {
    db = openDatabase(dbPath);
    const insert = db.prepare('INSERT INTO ingest_run(source, started_at, finished_at) VALUES (?, ?, ?)');
    for (let i = 0; i < 201; i += 1) insert.run('seed', '2026-11-18T10:00:00.000Z', '2026-11-18T10:00:00.000Z');
    db.exec("CREATE TRIGGER fail_prune BEFORE DELETE ON ingest_run BEGIN SELECT RAISE(ABORT, 'prune failed'); END");
    closeDatabase(db);
    db = null;
    collector = createCollector({
      config: { timezone: 'Asia/Shanghai', sources: { fixture: { enabled: true } } },
      dbPath,
      ring: new RingBuffer(20),
      activeIntervalMs: 40,
      idleIntervalMs: 80,
      pruneEveryTicks: 2,
    });
    collector.start();
    await waitFor(() => collector.status.lastError?.includes('prune failed'));
    assert.ok(collector.status.ticks >= 2);
    assert.equal(collector.status.ticking, false);
  } finally {
    await stopCollector(collector);
    closeDatabase(db);
    cleanup();
  }
});

test('D24 repeated start cannot overlap ticks and stop waits for the in-flight tick', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const source = `d24-slow-${process.pid}`;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  registerAdapter({
    id: source,
    chunked: false,
    label: 'D24 slow fixture',
    async discover() {
      await gate;
      return { available: true };
    },
    async readIncremental() {
      return {
        events: [{
          source, event_id: 'late', session_id: 's1', ts_utc: '2026-11-18T10:00:00.000Z',
          input_tokens: 10, output_tokens: 5, total_tokens: 15,
        }],
        cursor: {},
      };
    },
    normalize(event) {
      return event;
    },
  });

  let collector;
  let db;
  try {
    collector = createCollector({
      config: { timezone: 'Asia/Shanghai', sources: { [source]: { enabled: true } } },
      dbPath,
      ring: new RingBuffer(10),
      activeIntervalMs: 40,
      idleIntervalMs: 80,
    });
    collector.start();
    collector.start();
    await waitFor(() => collector.status.ticking);
    assert.equal(collector.status.ticks, 1, 'a second start must not launch a concurrent tick');

    collector.stop();
    assert.equal(collector.status.ticking, true, 'stop defers closing while the tick is in flight');
    release();
    await waitFor(() => !collector.status.ticking);
    db = openDatabase(dbPath, { readOnly: true });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM usage_event').get().n, 1, 'the in-flight write commits before close');
  } finally {
    release();
    await stopCollector(collector);
    closeDatabase(db);
    cleanup();
  }
});

test('D24 collector keeps ticking when an adapter throws and recovers on the next tick', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const source = `d24-throw-${process.pid}`;
  let discoveries = 0;
  registerAdapter({
    id: source,
    chunked: false,
    label: 'D24 throwing fixture',
    async discover() {
      discoveries += 1;
      if (discoveries === 1) throw new Error('adapter discover failed');
      return { available: true };
    },
    async readIncremental() {
      return {
        events: [{
          source, event_id: 'recovered', session_id: 's1', ts_utc: '2026-11-18T10:00:00.000Z',
          input_tokens: 10, output_tokens: 5, total_tokens: 15,
        }],
        cursor: {},
      };
    },
    normalize(event) {
      return event;
    },
  });

  let collector;
  let db;
  try {
    collector = createCollector({
      config: { timezone: 'Asia/Shanghai', sources: { [source]: { enabled: true } } },
      dbPath,
      ring: new RingBuffer(10),
      activeIntervalMs: 40,
      idleIntervalMs: 80,
    });
    collector.start();
    await waitFor(() => collector.status.ticks >= 2 && discoveries >= 2);
    assert.equal(collector.status.ticking, false);
    db = openDatabase(dbPath, { readOnly: true });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM usage_event').get().n, 1);
    assert.match(db.prepare("SELECT error FROM ingest_run WHERE source = ? AND error IS NOT NULL").get(source).error, /adapter discover failed/);
  } finally {
    await stopCollector(collector);
    closeDatabase(db);
    cleanup();
  }
});

test('collector skips unavailable source with stale cursor instead of wiping history', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  let collector;
  try {
    const seed = openDatabase(dbPath);
    insertEvents(seed, [{ source: 'qoder', event_id: 'keep-me', session_id: 's1', ts_utc: '2026-11-18T10:00:00.000Z', input_tokens: 10, output_tokens: 5 }]);
    saveSourceState(seed, 'qoder', { cursor: { files: {}, sums: {}, calibration: {} } });
    closeDatabase(seed);

    const config = {
      timezone: 'Asia/Shanghai',
      sources: {
        qoder: { enabled: true, projectsDir: join(dir, 'missing-projects') },
        workbuddy: { enabled: false }, zcode: { enabled: false }, fixture: { enabled: false },
      },
    };
    collector = createCollector({ config, dbPath, ring: new RingBuffer(10), activeIntervalMs: 40, idleIntervalMs: 120 });
    collector.start();
    await wait(120);
    await stopCollector(collector);
    collector = null;

    const db = openDatabase(dbPath);
    const count = db.prepare("SELECT COUNT(*) c FROM usage_event WHERE source='qoder'").get().c;
    const errorRun = db.prepare("SELECT error FROM ingest_run WHERE source='qoder' AND error IS NOT NULL LIMIT 1").get();
    closeDatabase(db);
    assert.equal(count, 1, 'stale cursor + unavailable dir must not delete existing rows');
    assert.ok(errorRun, 'unavailable source should record an error run');
  } finally {
    await stopCollector(collector);
    cleanup();
  }
});

test('collector restart resumes from cursor without re-ingesting', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  let c1;
  let c2;
  try {
    const logsDir = join(dir, 'logs');
    const full = join(logsDir, '2026-11-18/proj__x.log');
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, `${logLine('2026/11/18 21:17:31.668', 'm1')}\n`, 'utf8');
    const config = { timezone: 'Asia/Shanghai', sources: { workbuddy: { enabled: true, logsDir }, zcode: { enabled: false }, qoder: { enabled: false }, fixture: { enabled: false } } };

    const ring1 = new RingBuffer(100);
    c1 = createCollector({ config, dbPath, ring: ring1, activeIntervalMs: 40, idleIntervalMs: 120 });
    c1.start();
    await wait(120);
    await stopCollector(c1);
    c1 = null;

    const ring2 = new RingBuffer(100);
    const pushed2 = [];
    c2 = createCollector({ config, dbPath, ring: ring2, onEvents: (item) => pushed2.push(item), activeIntervalMs: 40, idleIntervalMs: 120 });
    c2.start();
    await wait(150);
    await stopCollector(c2);
    c2 = null;
    assert.equal(pushed2.length, 0);

    const db = openDatabase(dbPath);
    const count = db.prepare("SELECT COUNT(*) c FROM usage_event WHERE source='workbuddy'").get().c;
    closeDatabase(db);
    assert.equal(count, 1);
  } finally {
    await stopCollector(c1);
    await stopCollector(c2);
    cleanup();
  }
});

test('collector evaluates alert thresholds after ingest and persists history', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  let collector;
  try {
    const logsDir = join(dir, 'logs');
    const full = join(logsDir, '2026-11-18/proj__x.log');
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, `${logLine('2026/11/18 21:17:31.668', 'm1')}\n`, 'utf8');
    const config = {
      timezone: 'Asia/Shanghai',
      sources: {
        workbuddy: { enabled: true, logsDir },
        zcode: { enabled: false }, qoder: { enabled: false }, fixture: { enabled: false },
      },
      alerts: { requestTokens: 1000, ttftMs: 500 },
    };
    const fired = [];
    collector = createCollector({ config, dbPath, ring: new RingBuffer(100), onAlert: (a) => fired.push(a), activeIntervalMs: 40, idleIntervalMs: 120 });
    collector.start();
    await wait(150);
    await stopCollector(collector);
    collector = null;
    const kinds = fired.map((a) => a.kind).sort();
    assert.ok(kinds.includes('request_tokens'), 'total 1100 > 1000 fires');
    assert.ok(kinds.includes('ttft'), 'ttft 800 > 500 fires');
    assert.equal(fired[0].muted, false);
    assert.ok(fired.every((a) => a.id > 0), 'alerts carry their persisted id');
    const db = openDatabase(dbPath);
    const rows = db.prepare('SELECT * FROM alert ORDER BY id').all();
    closeDatabase(db);
    assert.equal(rows.length, fired.length);
    assert.ok(rows.every((r) => r.source === 'workbuddy'));
  } finally {
    await stopCollector(collector);
    cleanup();
  }
});
