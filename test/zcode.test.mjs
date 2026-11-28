import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { normalizeZCode, zcodeAdapter } from '../src/adapters/zcode.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { ingestSource } from '../src/store/ingest.mjs';
import { loadSourceState } from '../src/store/state.mjs';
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

test('D17-1 an externally rebuilt source db resets the watermark and re-reads', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const dbPath = join(dir, 'source.sqlite');
    const src = createSourceDb(dbPath);
    insertUsage(src, { id: 'u1', logical_request_id: 'r1', completed_at: 1000 });
    insertUsage(src, { id: 'u2', logical_request_id: 'r2', completed_at: 2000 });
    src.close();

    const config = { dbPath };
    const first = await zcodeAdapter.readIncremental({}, config, await zcodeAdapter.discover(config));
    assert.equal(first.events.length, 2);
    assert.equal(first.cursor.completedAtWatermark, 2000);
    assert.ok(first.cursor.sourceIdentity, 'cursor carries the source identity');
    assert.equal(first.rebuild, false);

    // External rebuild: drop and recreate the source db with NEW rows whose
    // completed_at is BELOW the old watermark. Without detection they'd be skipped.
    const { rmSync } = await import('node:fs');
    rmSync(dbPath);
    const src2 = createSourceDb(dbPath);
    insertUsage(src2, { id: 'u3', logical_request_id: 'r3', completed_at: 500 });
    src2.close();

    const second = await zcodeAdapter.readIncremental(first.cursor, config, await zcodeAdapter.discover(config));
    assert.equal(second.rebuild, true, 'rebuild detected via change counter regression');
    assert.equal(second.events.length, 1, 'the new low-watermark row is read, not skipped');
    assert.equal(second.events[0].logical_request_id, 'r3');
    assert.equal(second.cursor.completedAtWatermark, 500);
    assert.equal(second.coverage.sourceRebuilt, true);
    assert.deepEqual(second.scannedFiles, ['model_usage'], 'rebuild scopes the purge to the zcode prefix');
  } finally {
    cleanup();
  }
});

test('D33 zcode uses read-time identity when the source changes after discover', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const dbPath = join(dir, 'source.sqlite');
    const src = createSourceDb(dbPath);
    insertUsage(src, { id: 'u1', logical_request_id: 'r1', completed_at: 10000 });
    src.close();
    const config = { dbPath };
    const first = await zcodeAdapter.readIncremental({}, config, await zcodeAdapter.discover(config));
    const staleDiscovery = await zcodeAdapter.discover(config);

    rmSync(dbPath);
    const replacement = createSourceDb(dbPath);
    insertUsage(replacement, { id: 'u2', logical_request_id: 'r2', completed_at: 2000 });
    replacement.close();
    const second = await zcodeAdapter.readIncremental(first.cursor, config, staleDiscovery);

    assert.equal(second.rebuild, true);
    assert.deepEqual(second.events.map((row) => row.logical_request_id), ['r2']);
    assert.equal(second.cursor.completedAtWatermark, 2000);
  } finally {
    cleanup();
  }
});

test('D17-1 rebuild purge replaces stale rows end-to-end', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const dbPath = join(dir, 'source.sqlite');
    const src = createSourceDb(dbPath);
    insertUsage(src, { id: 'u1', logical_request_id: 'r1', completed_at: 1000 });
    insertUsage(src, { id: 'u2', logical_request_id: 'r2', completed_at: 2000 });
    src.close();
    const config = { dbPath };
    const lensDb = openDatabase(join(dir, 'lens.db'));
    const { ingestSource } = await import('../src/store/ingest.mjs');
    const a = await ingestSource(lensDb, zcodeAdapter, config, { timezone: 'Asia/Shanghai' });
    assert.equal(a.run.rowsNew, 2);

    // Rebuild the source with a DIFFERENT single row.
    const { rmSync } = await import('node:fs');
    rmSync(dbPath);
    const src2 = createSourceDb(dbPath);
    insertUsage(src2, { id: 'u3', logical_request_id: 'r3', completed_at: 500 });
    src2.close();

    const b = await ingestSource(lensDb, zcodeAdapter, config, { timezone: 'Asia/Shanghai' });
    assert.equal(b.run.rebuild, true);
    const ids = lensDb.prepare("SELECT event_id FROM usage_event WHERE source='zcode' ORDER BY event_id").all().map((r) => r.event_id);
    assert.deepEqual(ids, ['r3:0'], 'old rows purged, only the new db row remains');
    closeDatabase(lensDb);
  } finally {
    cleanup();
  }
});

test('D17-1 a normal append does not trigger a rebuild', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const dbPath = join(dir, 'source.sqlite');
    const src = createSourceDb(dbPath);
    insertUsage(src, { id: 'u1', completed_at: 1000 });
    src.close();
    const config = { dbPath };
    const first = await zcodeAdapter.readIncremental({}, config, await zcodeAdapter.discover(config));
    const src2 = new DatabaseSync(dbPath);
    insertUsage(src2, { id: 'u2', logical_request_id: 'r2', completed_at: 3000 });
    src2.close();
    const second = await zcodeAdapter.readIncremental(first.cursor, config, await zcodeAdapter.discover(config));
    assert.equal(second.rebuild, false, 'append advances the counter, no rebuild');
    // >= watermark re-reads the boundary row (u1 at 1000); dedup is the store's job.
    assert.equal(second.events.length, 2);
    assert.equal(second.cursor.completedAtWatermark, 3000);
  } finally {
    cleanup();
  }
});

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

// D63: `model_usage` is the only table `discover` used to verify, but every
// read joins `session` for project attribution. An upstream that drops
// `session` therefore looked healthy to discovery and then failed on every
// tick forever. Losing the join must cost attribution, not the whole source.
test('D63 zcode reads usage rows without the session table instead of failing every tick', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const dbPath = join(dir, 'zcode.sqlite');
    const src = createSourceDb(dbPath);
    insertUsage(src, { id: 'u1', logical_request_id: 'req1', completed_at: 1000 });
    src.exec('DROP TABLE session');
    src.close();

    const discovery = await zcodeAdapter.discover({ dbPath });
    assert.equal(discovery.available, true, 'usage rows are still readable without the join');
    assert.equal(discovery.hasSession, false);
    assert.equal(discovery.count, 1);
    assert.equal(discovery.errors.length, 1, 'discovery reports the missing attribution');
    assert.match(discovery.errors[0].reason, /session/);

    const result = await zcodeAdapter.readIncremental({}, { dbPath });
    assert.equal(result.events.length, 1, 'the usage row still comes through');
    const event = zcodeAdapter.normalize(result.events[0], { dbPath });
    assert.equal(event.raw_ref, 'model_usage:u1');
    assert.equal(event.project_key, null, 'attribution is null, not a crash');
    assert.equal(event.project_path, null);
    assert.equal(event.total_tokens, 120, 'the measurement itself is intact');
  } finally {
    cleanup();
  }
});

// D63: the degradation has to be visible on the source state, not only in the
// adapter. ingestSource turns discovery errors into `last_error`, so an
// operator sees the source as degraded while the rows keep landing.
test('D63 zcode missing session table degrades the source state and recovers', async () => {
  const { dir, dbPath: lensDbPath, cleanup } = makeTempHome();
  const lensDb = openDatabase(lensDbPath);
  try {
    const dbPath = join(dir, 'zcode.sqlite');
    const src = createSourceDb(dbPath);
    insertUsage(src, { id: 'u1', logical_request_id: 'req1', completed_at: 1000 });
    src.close();

    const cfg = { enabled: true, dbPath };
    const first = await ingestSource(lensDb, zcodeAdapter, cfg, { timezone: 'Asia/Shanghai' });
    assert.equal(first.run.rowsNew, 1);
    assert.equal(first.run.error, null);
    assert.equal(loadSourceState(lensDb, 'zcode').lastError, null);

    const broken = new DatabaseSync(dbPath);
    broken.exec('DROP TABLE session');
    insertUsage(broken, { id: 'u2', logical_request_id: 'req2', completed_at: 2000 });
    broken.close();

    const second = await ingestSource(lensDb, zcodeAdapter, cfg, { timezone: 'Asia/Shanghai' });
    assert.equal(second.run.rowsNew, 2, 'both rows are re-read after the schema change');
    assert.ok(second.run.rebuild, 'the dropped table changes the schema cookie');
    assert.match(second.run.error ?? '', /session/, 'the degradation is reported, not silent');
    const degraded = loadSourceState(lensDb, 'zcode');
    assert.match(degraded.lastError ?? '', /session/, 'last_error stays readable');
    assert.equal(lensDb.prepare("SELECT COUNT(*) AS c FROM usage_event WHERE source = 'zcode'").get().c, 2);

    const restored = new DatabaseSync(dbPath);
    restored.exec("CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, directory TEXT); INSERT INTO session VALUES ('sess1', 'proj_a', 'D:\\\\workspace\\\\a');");
    restored.close();

    const third = await ingestSource(lensDb, zcodeAdapter, cfg, { timezone: 'Asia/Shanghai' });
    assert.equal(third.run.error, null, 'attribution is back, so the source is healthy again');
    assert.equal(loadSourceState(lensDb, 'zcode').lastError, null);
    const joined = lensDb.prepare("SELECT project_key FROM usage_event WHERE source = 'zcode' AND event_id = 'req2:0'").get();
    assert.equal(joined.project_key, 'proj_a', 'the join is used again once the table returns');
  } finally {
    closeDatabase(lensDb);
    cleanup();
  }
});
