import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { RingBuffer } from '../src/realtime/ring-buffer.mjs';
import { todayTotals, activeSessions, lastRequest } from '../src/realtime/aggregate.mjs';
import { createCollector } from '../src/realtime/collector.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { saveSourceState } from '../src/store/state.mjs';
import { makeTempHome, stopCollector } from './helpers.mjs';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
    await wait(120);
    assert.equal(pushed.length, 1);
    assert.equal(pushed[0].event.event_id, 'm1');

    writeFileSync(full, `${logLine('2026/11/18 21:20:00.000', 'm2')}\n`, { flag: 'a' });
    await wait(200);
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
