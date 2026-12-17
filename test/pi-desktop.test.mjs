import assert from 'node:assert/strict';
import { rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { expandPiDesktopTurn, normalizePiDesktop, piDesktopAdapter } from '../src/adapters/pi-desktop.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { ingestSource } from '../src/store/ingest.mjs';
import { makeTempHome } from './helpers.mjs';

const SOURCE_SCHEMA = `
  CREATE TABLE projects (id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, name TEXT NOT NULL);
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', project_id INTEGER REFERENCES projects(id),
    provider_id TEXT, model_id TEXT, status TEXT
  );
  CREATE TABLE turns (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'running',
    provider_id TEXT, model_id TEXT, error_code TEXT,
    input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
    usage_json TEXT, started_at INTEGER NOT NULL, ended_at INTEGER
  );
  CREATE TABLE messages (mid INTEGER PRIMARY KEY, session_id TEXT, text TEXT);
`;

function createSourceDb(dbPath, { withProject = true } = {}) {
  const db = new DatabaseSync(dbPath);
  db.exec(withProject
    ? SOURCE_SCHEMA
    : `
      CREATE TABLE turns (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'running',
        provider_id TEXT, model_id TEXT, error_code TEXT,
        input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
        usage_json TEXT, started_at INTEGER NOT NULL, ended_at INTEGER
      );
      CREATE TABLE messages (mid INTEGER PRIMARY KEY, session_id TEXT, text TEXT);
    `);
  if (withProject) {
    db.exec("INSERT INTO projects (id, path, name) VALUES (1, 'D:\\workspace\\demo', 'demo')");
    db.prepare('INSERT INTO sessions (id, title, project_id) VALUES (?, ?, ?)').run('s1', 'demo', 1);
  }
  return db;
}

function insertTurn(db, overrides = {}) {
  const row = {
    id: 't1',
    session_id: 's1',
    status: 'completed',
    provider_id: 'magpie',
    model_id: 'group/model',
    error_code: null,
    input_tokens: 0,
    output_tokens: 0,
    usage_json: null,
    started_at: 1000,
    ended_at: 2000,
    ...overrides,
  };
  db.prepare(`INSERT INTO turns (id, session_id, status, provider_id, model_id, error_code, input_tokens, output_tokens, usage_json, started_at, ended_at)
    VALUES (@id, @session_id, @status, @provider_id, @model_id, @error_code, @input_tokens, @output_tokens, @usage_json, @started_at, @ended_at)`).run(row);
  return row;
}

function usageJson(operations, extra = {}) {
  const sum = (key) => operations.reduce((total, op) => total + (Number(op[key]) || 0), 0);
  return JSON.stringify({
    aggregation: 'aggregate',
    cacheReadTokens: sum('cacheReadTokens'),
    cacheWriteTokens: sum('cacheWriteTokens'),
    costStatus: 'unknown',
    inputTokens: sum('inputTokens'),
    operations,
    outputTokens: sum('outputTokens'),
    reasoningTokens: sum('reasoningTokens'),
    totalTokens: sum('totalTokens'),
    ...extra,
  });
}

test('pi-desktop discover reports availability and missing schema', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const missing = await piDesktopAdapter.discover({ dbPath: join(dir, 'nope.sqlite') });
    assert.equal(missing.available, false);
    assert.match(missing.reason, /dbPath not found/);

    const noTurns = join(dir, 'empty.sqlite');
    const emptyDb = new DatabaseSync(noTurns);
    emptyDb.exec('CREATE TABLE other (id TEXT)');
    emptyDb.close();
    const unavailable = await piDesktopAdapter.discover({ dbPath: noTurns });
    assert.equal(unavailable.available, false);
    assert.match(unavailable.reason, /turns table missing/);

    const dbPath = join(dir, 'pi.sqlite');
    const src = createSourceDb(dbPath);
    insertTurn(src, { id: 't1', ended_at: 5000 });
    src.close();
    const discovery = await piDesktopAdapter.discover({ dbPath });
    assert.equal(discovery.available, true);
    assert.equal(discovery.count, 1);
    assert.equal(discovery.hasProject, true);
    assert.deepEqual(discovery.errors, []);
  } finally {
    cleanup();
  }
});

test('pi-desktop expands operations, folds cache and joins project', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const dbPath = join(dir, 'pi.sqlite');
    const src = createSourceDb(dbPath);
    insertTurn(src, {
      id: 't1',
      started_at: 3000,
      ended_at: 5000,
      input_tokens: 18,
      output_tokens: 12,
      usage_json: usageJson([
        {
          operationId: 'op1',
          providerId: 'magpie',
          modelId: 'raccoon/sn-deepseek-v4',
          inputTokens: 10,
          outputTokens: 5,
          cacheReadTokens: 100,
          cacheWriteTokens: 3,
          reasoningTokens: 2,
          totalTokens: 118,
          usageOrigin: 'pi',
          costStatus: 'unknown',
        },
        {
          operationId: 'op2',
          inputTokens: 8,
          outputTokens: 7,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 15,
        },
      ]),
    });
    insertTurn(src, {
      id: 't2',
      started_at: 9000,
      ended_at: 11000,
      usage_json: usageJson([
        { operationId: 'op3', providerId: 'magpie', modelId: 'm-single', inputTokens: 1, outputTokens: 2, cacheReadTokens: 4, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 7 },
      ]),
    });
    insertTurn(src, {
      id: 't3',
      status: 'error',
      error_code: 'PROVIDER_UNAUTHORIZED',
      started_at: 12000,
      ended_at: 13000,
      usage_json: usageJson([
        { operationId: 'op4', providerId: 'magpie', modelId: 'group/model', inputTokens: 20, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 21 },
      ]),
    });
    insertTurn(src, { id: 't4', status: 'aborted', started_at: 14000, ended_at: 15000 });
    src.close();

    const config = { dbPath };
    const result = await piDesktopAdapter.readIncremental({}, config, await piDesktopAdapter.discover(config));
    assert.equal(result.events.length, 4, 'aborted zero-token turn is skipped');
    assert.equal(result.coverage.emptyTurns, 1);
    assert.equal(result.badLines, 0);

    const events = result.events.map((raw) => piDesktopAdapter.normalize(raw));
    const op1 = events[0];
    assert.equal(op1.source, 'pi-desktop');
    assert.equal(op1.event_id, 'op1');
    assert.equal(op1.session_id, 's1');
    assert.equal(op1.turn_id, 't1');
    assert.equal(op1.project_key, 'D--workspace-demo');
    assert.equal(op1.project_path, 'D:\\workspace\\demo');
    assert.equal(op1.model_display, 'raccoon/sn-deepseek-v4');
    assert.equal(op1.provider, 'magpie');
    assert.equal(op1.input_tokens, 10 + 100 + 3, 'cache is a subset of input');
    assert.equal(op1.cache_read_tokens, 100);
    assert.equal(op1.cache_write_tokens, 3);
    assert.equal(op1.output_tokens, 5);
    assert.equal(op1.reasoning_tokens, 2);
    assert.equal(op1.total_tokens, 118);
    assert.equal(op1.token_quality, 'recorded');
    assert.equal(op1.timing_quality, 'approx', 'multi-operation turns have no per-request timing');
    assert.equal(op1.duration_ms, null);
    assert.equal(op1.ts_utc, '1970-01-01T00:00:05.000Z');
    assert.equal(op1.status, 'completed');
    assert.equal(op1.stop_reason, null);
    assert.equal(op1.credits, null);
    assert.equal(op1.raw_ref, 'turns:t1:op1');

    const op2 = events[1];
    assert.equal(op2.model_display, 'group/model', 'operation falls back to the turn model');
    assert.equal(op2.provider, 'magpie');
    assert.equal(op2.input_tokens, 8);

    const single = events[2];
    assert.equal(single.timing_quality, 'exact');
    assert.equal(single.duration_ms, 2000);
    assert.equal(single.input_tokens, 5);
    assert.equal(single.total_tokens, 7);

    const failed = events[3];
    assert.equal(failed.status, 'error');
    assert.equal(failed.stop_reason, 'PROVIDER_UNAUTHORIZED');
  } finally {
    cleanup();
  }
});

test('pi-desktop falls back to turn summary columns when operations are absent', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const dbPath = join(dir, 'pi.sqlite');
    const src = createSourceDb(dbPath);
    insertTurn(src, { id: 't1', input_tokens: 100, output_tokens: 20, started_at: 1000, ended_at: 2000 });
    insertTurn(src, {
      id: 't2',
      input_tokens: 50,
      output_tokens: 5,
      started_at: 3000,
      ended_at: 4000,
      usage_json: JSON.stringify({ inputTokens: 50, outputTokens: 5, cacheReadTokens: 40, cacheWriteTokens: 0, reasoningTokens: 1, totalTokens: 95, operations: [] }),
    });
    insertTurn(src, { id: 't3', input_tokens: 7, output_tokens: 3, started_at: 5000, ended_at: 6000, usage_json: '{bad json' });
    insertTurn(src, { id: 't4', status: 'aborted', started_at: 7000, ended_at: 8000, usage_json: null });
    src.close();

    const config = { dbPath };
    const result = await piDesktopAdapter.readIncremental({}, config, await piDesktopAdapter.discover(config));
    assert.equal(result.badLines, 1, 'malformed usage_json is counted but the row still lands');
    assert.equal(result.events.length, 3);
    const events = result.events.map((raw) => piDesktopAdapter.normalize(raw));

    assert.equal(events[0].event_id, 't1');
    assert.equal(events[0].input_tokens, 100);
    assert.equal(events[0].cache_read_tokens, 0);
    assert.equal(events[0].reasoning_tokens, null);
    assert.equal(events[0].timing_quality, 'exact');
    assert.equal(events[0].duration_ms, 1000);
    assert.equal(events[0].raw_ref, 'turns:t1:turn');

    assert.equal(events[1].event_id, 't2');
    assert.equal(events[1].input_tokens, 90, 'aggregate cache is folded into input');
    assert.equal(events[1].cache_read_tokens, 40);
    assert.equal(events[1].reasoning_tokens, 1);
    assert.equal(events[1].total_tokens, 95);

    assert.equal(events[2].event_id, 't3');
    assert.equal(events[2].input_tokens, 7);
    assert.equal(events[2].output_tokens, 3);
  } finally {
    cleanup();
  }
});

test('pi-desktop incremental watermark waits for running turns to finish', async () => {
  const { dir, dbPath: lensDbPath, cleanup } = makeTempHome();
  try {
    const dbPath = join(dir, 'pi.sqlite');
    const src = createSourceDb(dbPath);
    insertTurn(src, {
      id: 't1',
      ended_at: 1000,
      usage_json: usageJson([{ operationId: 'op1', inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 12 }]),
    });
    insertTurn(src, { id: 't2', status: 'running', started_at: 2000, ended_at: null });
    src.close();

    const config = { dbPath };
    const first = await piDesktopAdapter.readIncremental({}, config, await piDesktopAdapter.discover(config));
    assert.equal(first.events.length, 1);
    assert.equal(first.coverage.nullEnded, 1);
    assert.equal(first.cursor.endedAtWatermark, 1000);

    // While t2 is still running it is not read; the boundary turn is re-read
    // and collapses to a duplicate at insert time.
    const lensDb = openDatabase(lensDbPath);
    try {
      const insertedFirst = insertEvents(lensDb, first.events.map((raw) => piDesktopAdapter.normalize(raw)));
      assert.equal(insertedFirst.inserted, 1);
      const replay = insertEvents(lensDb, first.events.map((raw) => piDesktopAdapter.normalize(raw)));
      assert.equal(replay.inserted, 0, 'unique source+event_id drops the boundary duplicate');
      assert.equal(replay.duplicates, 1);
    } finally {
      closeDatabase(lensDb);
    }

    // Finish t2 after t1: next read picks it up once its ended_at is stamped.
    const src3 = new DatabaseSync(dbPath);
    src3.prepare('UPDATE turns SET status = ?, ended_at = ?, input_tokens = ?, output_tokens = ?, usage_json = ? WHERE id = ?')
      .run('completed', 3000, 20, 4, usageJson([
        { operationId: 'op2', inputTokens: 20, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 24 },
      ]), 't2');
    src3.close();

    const second = await piDesktopAdapter.readIncremental(first.cursor, config, await piDesktopAdapter.discover(config));
    assert.equal(second.events.length, 2, 'boundary t1 plus completed t2');
    assert.equal(second.cursor.endedAtWatermark, 3000);
    const ids = second.events.map((raw) => piDesktopAdapter.normalize(raw).event_id);
    assert.deepEqual(ids, ['op1', 'op2']);
  } finally {
    cleanup();
  }
});

test('pi-desktop rebuild detection purges stale rows end-to-end', async () => {
  const { dir, dbPath: lensDbPath, cleanup } = makeTempHome();
  try {
    const dbPath = join(dir, 'pi.sqlite');
    const src = createSourceDb(dbPath);
    insertTurn(src, {
      id: 't1',
      ended_at: 1000,
      usage_json: usageJson([{ operationId: 'op1', inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 12 }]),
    });
    src.close();

    const config = { dbPath };
    const lensDb = openDatabase(lensDbPath);
    try {
      const a = await ingestSource(lensDb, piDesktopAdapter, config, { timezone: 'Asia/Shanghai' });
      assert.equal(a.run.rowsNew, 1);

      rmSync(dbPath, { force: true });
      const replacement = createSourceDb(dbPath);
      insertTurn(replacement, {
        id: 't9',
        ended_at: 500,
        usage_json: usageJson([{ operationId: 'op9', inputTokens: 30, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 33 }]),
      });
      replacement.close();

      const b = await ingestSource(lensDb, piDesktopAdapter, config, { timezone: 'Asia/Shanghai' });
      assert.equal(b.run.rebuild, true);
      const ids = lensDb.prepare("SELECT event_id FROM usage_event WHERE source = 'pi-desktop' ORDER BY event_id").all().map((row) => row.event_id);
      assert.deepEqual(ids, ['op9'], 'old rows purged, only the rebuilt database row remains');
    } finally {
      closeDatabase(lensDb);
    }
  } finally {
    cleanup();
  }
});

test('pi-desktop reads usage without attribution tables instead of failing', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const dbPath = join(dir, 'pi.sqlite');
    const src = createSourceDb(dbPath, { withProject: false });
    insertTurn(src, {
      id: 't1',
      ended_at: 2000,
      usage_json: usageJson([{ operationId: 'op1', inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 12 }]),
    });
    src.close();

    const config = { dbPath };
    const discovery = await piDesktopAdapter.discover(config);
    assert.equal(discovery.available, true);
    assert.equal(discovery.hasProject, false);
    assert.equal(discovery.errors.length, 1);
    assert.match(discovery.errors[0].reason, /project attribution/);

    const result = await piDesktopAdapter.readIncremental({}, config, discovery);
    assert.equal(result.events.length, 1);
    const event = piDesktopAdapter.normalize(result.events[0]);
    assert.equal(event.project_key, null);
    assert.equal(event.project_path, null);
    assert.equal(event.input_tokens, 10);
  } finally {
    cleanup();
  }
});

test('pi-desktop never leaks message text and leaves the source database untouched', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const dbPath = join(dir, 'pi.sqlite');
    const src = createSourceDb(dbPath);
    insertTurn(src, {
      id: 't1',
      ended_at: 2000,
      usage_json: usageJson([{ operationId: 'op1', inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 12 }]),
    });
    src.prepare('INSERT INTO messages (mid, session_id, text) VALUES (1, ?, ?)').run('s1', 'pi-desktop-secret-prompt');
    src.close();
    const before = statSync(dbPath).mtimeMs;

    const config = { dbPath };
    const result = await piDesktopAdapter.readIncremental({}, config, await piDesktopAdapter.discover(config));
    const events = result.events.map((raw) => piDesktopAdapter.normalize(raw));
    const serialized = JSON.stringify(events);
    assert.ok(!serialized.includes('pi-desktop-secret-prompt'));
    assert.ok(events.every((event) => !Object.hasOwn(event, 'text')));
    assert.equal(statSync(dbPath).mtimeMs, before, 'read-only ingest does not touch the source database');
  } finally {
    cleanup();
  }
});

test('pi-desktop operation without id falls back to a turn-scoped key', () => {
  const expanded = expandPiDesktopTurn({
    id: 't1',
    session_id: 's1',
    status: 'completed',
    started_at: 1000,
    ended_at: 2000,
    usage_json: usageJson([{ inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 12 }]),
  });
  assert.equal(expanded.events.length, 1);
  const event = normalizePiDesktop(expanded.events[0]);
  assert.equal(event.event_id, 't1:op0');
  assert.equal(event.raw_ref, 'turns:t1:op0');
});

test('pi-desktop is configured, registered and resolvable', async () => {
  const { defaultConfig } = await import('../src/config.mjs');
  const { listAdapters, resolveAdapters } = await import('../src/adapters/index.mjs');
  const cfg = defaultConfig();
  assert.equal(cfg.sources['pi-desktop'].enabled, true);
  assert.match(cfg.sources['pi-desktop'].dbPath, /\.pi-desktop[\\/]pi\.sqlite$/);
  assert.ok(listAdapters().includes('pi-desktop'));
  assert.ok(resolveAdapters(cfg).map((target) => target.adapter.id).includes('pi-desktop'));
});
