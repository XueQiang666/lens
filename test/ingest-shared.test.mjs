import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';

import { getAdapter } from '../src/adapters/index.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { ingestSource } from '../src/store/ingest.mjs';
import { RingBuffer } from '../src/realtime/ring-buffer.mjs';
import { makeTempHome, runCli } from './helpers.mjs';

// D09: the CLI command and the shared ingestSource must produce identical
// rows, cursors and audit counts for the same source — one orchestration,
// two callers, no drift.
test('D09 CLI ingest and shared ingestSource agree row-for-row on the same source', async () => {
  const a = makeTempHome();
  const b = makeTempHome();
  try {
    runCli(['init', '--json', '--db', a.dbPath], { env: a.env });
    const cliRun = runCli(['ingest', '--source', 'fixture', '--json', '--db', a.dbPath], { env: a.env });
    assert.equal(cliRun.status, 0, cliRun.stderr);
    const cliOut = JSON.parse(cliRun.stdout);

    const dbB = openDatabase(b.dbPath);
    const adapter = getAdapter('fixture');
    const { run } = await ingestSource(dbB, adapter, { enabled: true }, { timezone: 'Asia/Shanghai' });

    assert.equal(run.rowsNew, cliOut.runs[0].rowsNew);
    assert.equal(run.rowsDup, cliOut.runs[0].rowsDup);
    assert.equal(run.rowsBad, cliOut.runs[0].rowsBad);
    assert.equal(run.error, cliOut.runs[0].error);

    const dbA = openDatabase(a.dbPath, { readOnly: true });
    const rowsOf = (db) => db.prepare('SELECT source, event_id, session_id, project_key, model_raw, input_tokens, output_tokens, total_tokens, token_quality, timing_quality, status, stop_reason FROM usage_event ORDER BY event_id').all();
    assert.deepEqual(JSON.parse(JSON.stringify(rowsOf(dbB))), JSON.parse(JSON.stringify(rowsOf(dbA))), 'event rows identical');
    const cursorOf = (db) => db.prepare("SELECT cursor_json FROM source_state WHERE source='fixture'").get()?.cursor_json;
    assert.equal(cursorOf(dbB), cursorOf(dbA), 'cursor identical');
    const dimsOf = (db) => ({
      sessions: db.prepare('SELECT COUNT(*) c FROM session').get().c,
      projects: db.prepare('SELECT COUNT(*) c FROM project').get().c,
    });
    assert.deepEqual(dimsOf(dbB), dimsOf(dbA), 'dimensions identical');
    closeDatabase(dbA);
    closeDatabase(dbB);
  } finally {
    a.cleanup();
    b.cleanup();
  }
});

test('D09 hooks fire exactly as the collector expects (ring seq + onCommit + onEvent)', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const ring = new RingBuffer(10);
    const commits = [];
    const events = [];
    const adapter = getAdapter('fixture');
    const { run } = await ingestSource(db, adapter, { enabled: true }, {
      timezone: 'Asia/Shanghai',
      hooks: { ring, onCommit: (c) => commits.push(c), onEvent: (e) => events.push(e) },
    });
    assert.equal(run.rowsNew, 10);
    assert.equal(commits.length, 1, 'one commit callback per ingest with new rows');
    assert.equal(commits[0].reset, false);
    assert.equal(commits[0].events.length, 10);
    assert.equal(events.length, 10);
    assert.deepEqual(events.map((e) => e.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 'seq comes from the ring');
    assert.equal(ring.lastSeq, 10);

    // Idle second pass: no commit callback, no events, no new ring entries.
    const second = await ingestSource(db, adapter, { enabled: true }, {
      timezone: 'Asia/Shanghai',
      hooks: { ring, onCommit: (c) => commits.push(c), onEvent: (e) => events.push(e) },
    });
    assert.equal(second.run.rowsNew, 0);
    assert.equal(commits.length, 1, 'idle pass fires no commit');
    assert.equal(events.length, 10);
    assert.equal(ring.lastSeq, 10);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D09 the resident collector path produces the same rows as the CLI', async () => {
  const { createCollector } = await import('../src/realtime/collector.mjs');
  const { stopCollector } = await import('./helpers.mjs');
  const a = makeTempHome();
  const b = makeTempHome();
  try {
    runCli(['init', '--json', '--db', a.dbPath], { env: a.env });
    const cliRun = runCli(['ingest', '--source', 'fixture', '--json', '--db', a.dbPath], { env: a.env });
    assert.equal(cliRun.status, 0, cliRun.stderr);

    // Drive the real collector (serve's path) against an identical temp home.
    const config = { timezone: 'Asia/Shanghai', sources: { fixture: { enabled: true } }, alerts: {} };
    const ring = new RingBuffer(100);
    const collector = createCollector({ config, dbPath: b.dbPath, ring, only: 'fixture', activeIntervalMs: 50, idleIntervalMs: 50 });
    collector.start();
    for (let i = 0; i < 100 && collector.status.ticks < 1; i += 1) await new Promise((r) => setTimeout(r, 20));
    await stopCollector(collector);

    const dbA = openDatabase(a.dbPath, { readOnly: true });
    const dbB = openDatabase(b.dbPath, { readOnly: true });
    const rowsOf = (db) => db.prepare('SELECT source, event_id, session_id, project_key, model_raw, input_tokens, output_tokens, total_tokens, token_quality, timing_quality, status, stop_reason FROM usage_event ORDER BY event_id').all();
    assert.deepEqual(JSON.parse(JSON.stringify(rowsOf(dbB))), JSON.parse(JSON.stringify(rowsOf(dbA))), 'collector rows identical to CLI');
    assert.equal(ring.lastSeq, 10, 'collector pushed every inserted row to the ring');
    closeDatabase(dbA);
    closeDatabase(dbB);
  } finally {
    a.cleanup();
    b.cleanup();
  }
});

test('resident collector surfaces per-source failures in lastError', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const { createCollector } = await import('../src/realtime/collector.mjs');
    const { stopCollector } = await import('./helpers.mjs');
    const config = {
      timezone: 'Asia/Shanghai',
      sources: { zcode: { enabled: true, dbPath: join(dir, 'missing.sqlite') } },
      alerts: {},
    };
    const collector = createCollector({ config, dbPath, db, only: 'zcode', activeIntervalMs: 50, idleIntervalMs: 50 });
    collector.start();
    for (let i = 0; i < 100 && collector.status.ticks < 1; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    await stopCollector(collector);
    assert.match(collector.status.lastError ?? '', /zcode/i);
    assert.match(collector.status.lastSourceError ?? '', /zcode/i);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('ROB-03 one throwing source does not stop the sources after it', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const { createCollector } = await import('../src/realtime/collector.mjs');
    const { stopCollector } = await import('./helpers.mjs');
    // `enabled` reads fine, but spreading the config throws. That lands before
    // ingestSource's own try/catch — the same shape a locked database produces
    // from loadSourceState, and the reason the tick needs a per-source guard.
    const broken = { enabled: true };
    Object.defineProperty(broken, Symbol('broken'), {
      enumerable: true,
      get() { throw new Error('source config is unreadable'); },
    });
    const config = {
      timezone: 'Asia/Shanghai',
      sources: { zcode: broken, fixture: { enabled: true } },
      alerts: {},
    };
    const collector = createCollector({ config, dbPath, db, activeIntervalMs: 50, idleIntervalMs: 50 });
    collector.start();
    for (let i = 0; i < 100 && collector.status.ticks < 1; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    await stopCollector(collector);

    assert.match(collector.status.lastSourceError ?? '', /zcode: source config is unreadable/);
    assert.equal(
      db.prepare("SELECT COUNT(*) c FROM usage_event WHERE source = 'fixture'").get().c,
      10,
      'the source after the throwing one still ingested',
    );
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D124 a post-commit hook failure is reported without rolling the cursor back', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const adapter = {
      id: 'post-commit-test',
      chunked: false,
      async discover() { return { available: true }; },
      async readIncremental() {
        return {
          events: [{
            source: 'post-commit-test', event_id: 'e1', session_id: 's1', project_key: 'p1',
            ts_utc: '2026-11-18T10:00:00.000Z', input_tokens: 1, output_tokens: 1,
          }],
          cursor: { offset: 1 },
        };
      },
      normalize(event) { return event; },
    };
    const { run } = await ingestSource(db, adapter, {}, {
      hooks: {
        onCommit() { throw new Error('sse delivery failed'); },
        onEvent() { throw new Error('ring push failed'); },
      },
    });
    assert.equal(run.rowsNew, 1);
    assert.match(run.error, /onCommit: sse delivery failed/);
    assert.match(run.error, /onEvent: ring push failed/);
    const state = JSON.parse(db.prepare("SELECT cursor_json FROM source_state WHERE source = 'post-commit-test'").get().cursor_json);
    assert.deepEqual(state, { offset: 1 }, 'the committed event keeps its cursor');

    const second = await ingestSource(db, adapter, {}, {});
    assert.equal(second.run.rowsNew, 0, 'the next tick does not replay committed data');
    assert.equal(second.run.rowsDup, 1);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM session').get().c, 1, 'dimensions were still derived');
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D25 a failed rotation insert rolls back the preceding purge', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    insertEvents(db, [{
      source: 'rotate-test', event_id: 'old', raw_ref: 'session.log:1', ts_utc: '2026-11-18T10:00:00.000Z',
      input_tokens: 10, output_tokens: 5,
    }]);
    db.exec("CREATE TRIGGER fail_usage_insert BEFORE INSERT ON usage_event BEGIN SELECT RAISE(ABORT, 'insert failed'); END");
    const adapter = {
      id: 'rotate-test',
      chunked: false,
      async discover() { return { available: true }; },
      async readIncremental() {
        return {
          events: [{ source: 'rotate-test', event_id: 'new', raw_ref: 'session.log:2', ts_utc: '2026-11-18T10:01:00.000Z', input_tokens: 20, output_tokens: 6 }],
          rotatedFiles: ['session.log'],
          cursor: { offset: 2 },
        };
      },
      normalize(event) { return event; },
    };

    const { run } = await ingestSource(db, adapter, {});
    assert.match(run.error, /insert failed/);
    assert.equal(run.rowsRemoved, 0, 'a rolled-back purge must not be reported as removed');
    assert.deepEqual(JSON.parse(JSON.stringify(db.prepare('SELECT event_id FROM usage_event').all())), [{ event_id: 'old' }]);
    assert.equal(db.prepare("SELECT cursor_json FROM source_state WHERE source = 'rotate-test'").get()?.cursor_json ?? null, null, 'failed replacement keeps the previous cursor');
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D25 source snapshot is revalidated inside the replacement transaction', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    insertEvents(db, [{
      source: 'rotate-test', event_id: 'old', raw_ref: 'session.log:1', ts_utc: '2026-11-18T10:00:00.000Z',
      input_tokens: 10, output_tokens: 5,
    }]);
    let validations = 0;
    const adapter = {
      id: 'rotate-test',
      chunked: false,
      async discover() { return { available: true }; },
      async readIncremental() {
        return {
          events: [{ source: 'rotate-test', event_id: 'new', raw_ref: 'session.log:2', ts_utc: '2026-11-18T10:01:00.000Z', input_tokens: 20, output_tokens: 6 }],
          rotatedFiles: ['session.log'],
          cursor: { offset: 2 },
          guard: {
            validate() {
              validations += 1;
              throw new Error('source changed before commit');
            },
          },
        };
      },
      normalize(event) { return event; },
    };

    const { run } = await ingestSource(db, adapter, {});
    assert.equal(validations, 1);
    assert.match(run.error, /source changed before commit/);
    assert.equal(run.rowsRemoved, 0);
    assert.deepEqual(JSON.parse(JSON.stringify(db.prepare('SELECT event_id FROM usage_event').all())), [{ event_id: 'old' }]);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D09 without hooks the shared path stays side-effect free (CLI caliber)', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const adapter = getAdapter('fixture');
    const { run, insertedEvents } = await ingestSource(db, adapter, { enabled: true }, { timezone: 'Asia/Shanghai' });
    assert.equal(run.rowsNew, 10);
    assert.equal(insertedEvents.length, 10);
    // run is JSON-safe (no row payloads leak into the CLI summary)
    const round = JSON.parse(JSON.stringify(run));
    assert.equal(round.rowsNew, 10);
    assert.equal(round.insertedEvents, undefined);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});