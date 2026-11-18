import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { normalizeZCode, zcodeAdapter } from '../src/adapters/zcode.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { makeTempHome } from './helpers.mjs';

function createSourceDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, directory TEXT);
    CREATE TABLE model_usage (
      id TEXT PRIMARY KEY, logical_request_id TEXT, attempt_index INTEGER, session_id TEXT,
      query_source TEXT, provider_id TEXT, model_id TEXT, status TEXT,
      completed_at INTEGER, duration_ms INTEGER, time_to_first_token_ms INTEGER, finish_reason TEXT,
      input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER,
      cache_creation_input_tokens INTEGER, cache_read_input_tokens INTEGER, computed_total_tokens INTEGER
    );
    INSERT INTO session VALUES ('sess1', 'proj_a', 'D:\\workspace\\a');
  `);
  return db;
}

function insertUsage(db, overrides = {}) {
  const row = {
    id: 'usage_1', logical_request_id: 'req1', attempt_index: 0, session_id: 'sess1',
    query_source: 'main_turn', provider_id: 'account:test', model_id: 'GLM-5.3-Flash', status: 'completed',
    completed_at: 1000, duration_ms: 1000, time_to_first_token_ms: 300, finish_reason: 'stop',
    input_tokens: 100, output_tokens: 20, reasoning_tokens: 5,
    cache_creation_input_tokens: 0, cache_read_input_tokens: 50, computed_total_tokens: 120,
    ...overrides,
  };
  db.prepare(`INSERT INTO model_usage (id, logical_request_id, attempt_index, session_id, query_source, provider_id, model_id, status, completed_at, duration_ms, time_to_first_token_ms, finish_reason, input_tokens, output_tokens, reasoning_tokens, cache_creation_input_tokens, cache_read_input_tokens, computed_total_tokens)
    VALUES (@id, @logical_request_id, @attempt_index, @session_id, @query_source, @provider_id, @model_id, @status, @completed_at, @duration_ms, @time_to_first_token_ms, @finish_reason, @input_tokens, @output_tokens, @reasoning_tokens, @cache_creation_input_tokens, @cache_read_input_tokens, @computed_total_tokens)`).run(row);
  return row;
}

test('zcode discover reports availability and count', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const dbPath = join(dir, 'zcode.sqlite');
    const src = createSourceDb(dbPath);
    insertUsage(src);
    src.close();
    const discovery = await zcodeAdapter.discover({ dbPath });
    assert.equal(discovery.available, true);
    assert.equal(discovery.count, 1);
  } finally {
    cleanup();
  }
});

test('zcode normalize maps fields, derives rate and joins project', () => {
  const row = {
    id: 'usage_1', logical_request_id: 'req1', attempt_index: 0, session_id: 'sess1',
    query_source: 'subagent', provider_id: 'account:test', model_id: 'GLM-5.3-Flash', status: 'completed',
    completed_at: 1000, duration_ms: 1000, time_to_first_token_ms: 300, finish_reason: 'stop',
    input_tokens: 100, output_tokens: 20, reasoning_tokens: 5,
    cache_creation_input_tokens: 0, cache_read_input_tokens: 50, computed_total_tokens: 120,
    project_id: 'proj_a', directory: 'D:\\workspace\\a',
  };
  const event = normalizeZCode(row, { timezone: 'Asia/Shanghai' });
  assert.equal(event.source, 'zcode');
  assert.equal(event.event_id, 'req1:0');
  assert.equal(event.ts_utc, '1970-01-01T00:00:01.000Z');
  assert.equal(event.project_key, 'proj_a');
  assert.equal(event.project_path, 'D:\\workspace\\a');
  assert.equal(event.agent_role, 'subagent');
  assert.equal(event.input_tokens, 100);
  assert.equal(event.output_tokens, 20);
  assert.equal(event.total_tokens, 120);
  assert.equal(event.cache_read_tokens, 50);
  assert.equal(event.reasoning_tokens, 5);
  assert.equal(event.ttft_ms, 300);
  assert.equal(event.duration_ms, 1000);
  assert.equal(event.generation_ms, 700);
  assert.ok(Math.abs(event.output_tps - (20 * 1000) / 700) < 1e-9);
  assert.equal(event.token_quality, 'recorded');
  assert.equal(event.timing_quality, 'exact');
  assert.equal(event.raw_ref, 'model_usage:usage_1');
  assert.ok(event.cache_read_tokens <= event.input_tokens);
});

test('zcode incremental watermark, dedup and null-completed exclusion', async () => {
  const { dir, dbPath: lensDbPath, cleanup } = makeTempHome();
  try {
    const dbPath = join(dir, 'zcode.sqlite');
    const src = createSourceDb(dbPath);
    insertUsage(src, { id: 'u1', logical_request_id: 'req1', completed_at: 1000 });
    insertUsage(src, { id: 'u2', logical_request_id: 'req2', completed_at: 2000 });
    insertUsage(src, { id: 'u3', logical_request_id: 'req3', completed_at: null });
    src.close();

    const cfg = { dbPath, timezone: 'Asia/Shanghai' };
    const first = await zcodeAdapter.readIncremental({}, cfg);
    assert.equal(first.events.length, 2);
    assert.equal(first.coverage.nullCompleted, 1);
    assert.equal(first.cursor.completedAtWatermark, 2000);

    const lensDb = openDatabase(lensDbPath);
    const events = first.events.map((raw) => zcodeAdapter.normalize(raw, cfg));
    const ins1 = insertEvents(lensDb, events);
    assert.equal(ins1.inserted, 2);

    const second = await zcodeAdapter.readIncremental(first.cursor, cfg);
    const ins2 = insertEvents(lensDb, second.events.map((raw) => zcodeAdapter.normalize(raw, cfg)));
    assert.equal(ins2.inserted, 0);
    assert.ok(ins2.duplicates >= 1);

    const src2 = new DatabaseSync(dbPath);
    insertUsage(src2, { id: 'u4', logical_request_id: 'req4', completed_at: 3000 });
    src2.close();
    const third = await zcodeAdapter.readIncremental(second.cursor, cfg);
    const ins3 = insertEvents(lensDb, third.events.map((raw) => zcodeAdapter.normalize(raw, cfg)));
    assert.equal(ins3.inserted, 1);
    assert.equal(third.cursor.completedAtWatermark, 3000);
    closeDatabase(lensDb);
  } finally {
    cleanup();
  }
});
