import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildFilters, buildReport, buildQuery, listDimensions } from '../src/report/engine.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { makeTempHome, runCli } from './helpers.mjs';

const TZ = 'Asia/Shanghai';

function seedDb(dbPath, events) {
  const db = openDatabase(dbPath);
  insertEvents(db, events, { timezone: TZ });
  return db;
}

test('engine buildFilters maps flags to SQL clause with the same semantics as CLI', () => {
  const { clause, params, range } = buildFilters(
    { source: 'zcode', model: 'GLM-4.6', range: '7d', quality: 'recorded', 'timing-quality': 'exact' },
    { timezone: TZ },
  );
  assert.ok(clause.includes('source = ?'));
  assert.ok(clause.includes('(model_display = ? OR model_raw = ?)'));
  assert.ok(clause.includes('token_quality = ?'));
  assert.ok(clause.includes('timing_quality = ?'));
  assert.ok(clause.includes('ts_utc >= ?'));
  assert.ok(params.includes('zcode'));
  assert.ok(params.includes('GLM-4.6'));
  assert.equal(range.label, '7d');
  const empty = buildFilters({}, { timezone: TZ });
  assert.equal(empty.clause, '');
  assert.deepEqual(empty.params, []);
  assert.equal(empty.range.label, 'all');
});

test('engine buildReport source matches known fixture literals and CLI output', () => {
  const { dbPath, env, cleanup } = makeTempHome();
  try {
    runCli(['init', '--json', '--db', dbPath], { env });
    runCli(['ingest', '--source', 'fixture', '--json', '--db', dbPath], { env });
    const db = openDatabase(dbPath);
    try {
      const report = buildReport(db, { kind: 'source', flags: {}, config: { timezone: TZ } });
      assert.equal(report.kind, 'source');
      assert.equal(report.rows.length, 1);
      assert.equal(report.rows[0].source, 'fixture');
      assert.equal(report.rows[0].requests, 10);
      assert.equal(report.rows[0].input_tokens, 10450);
      assert.equal(report.rows[0].output_tokens, 1315);
      assert.equal(report.rows[0].total_tokens, 11765);
      assert.equal(report.summary.totalRequests, 10);
      assert.equal(report.summary.crossSourceTokenSum, null);
      assert.equal(report.summary.estimatedRatio, 0);
      const cli = JSON.parse(runCli(['report', 'source', '--json', '--db', dbPath], { env }).stdout);
      // Compare through JSON round-trip: node:sqlite returns null-prototype rows.
      assert.deepEqual(JSON.parse(JSON.stringify(report.rows)), cli.rows);
      assert.deepEqual(JSON.parse(JSON.stringify(report.summary)), cli.summary);
    } finally {
      closeDatabase(db);
    }
  } finally {
    cleanup();
  }
});

test('engine buildReport latency recomputes nearest-rank percentiles from known literals', () => {
  const { dbPath, cleanup } = makeTempHome();
  try {
    const db = seedDb(dbPath, [
      { source: 'workbuddy', event_id: 'l1', ts_utc: '2026-11-18T02:00:00.000Z', ttft_ms: 100, duration_ms: 1000, output_tps: 10, input_tokens: 1000, cache_read_tokens: 500, output_tokens: 100, token_quality: 'recorded', timing_quality: 'exact', status: 'completed' },
      { source: 'workbuddy', event_id: 'l2', ts_utc: '2026-11-18T03:00:00.000Z', ttft_ms: 200, duration_ms: 2000, output_tps: 20, input_tokens: 1000, cache_read_tokens: 0, output_tokens: 200, token_quality: 'recorded', timing_quality: 'exact', status: 'completed' },
      { source: 'workbuddy', event_id: 'l3', ts_utc: '2026-11-18T04:00:00.000Z', ttft_ms: 300, duration_ms: 3000, output_tps: 30, input_tokens: 1000, cache_read_tokens: 500, output_tokens: 300, token_quality: 'recorded', timing_quality: 'exact', status: 'error' },
    ]);
    try {
      const report = buildReport(db, { kind: 'latency', flags: {}, config: { timezone: TZ } });
      const row = report.rows.find((r) => r.source === 'workbuddy');
      assert.equal(row.requests, 3);
      assert.equal(row.ttft.p50, 200);
      assert.equal(row.ttft.p90, 300);
      assert.equal(row.ttft.avg, 200);
      assert.equal(row.cache_hit_rate, 1 / 3);
      assert.equal(row.error_rate, 1 / 3);
      assert.equal(row.estimated_ratio, 0);
    } finally {
      closeDatabase(db);
    }
  } finally {
    cleanup();
  }
});

test('engine buildQuery filters by source and returns request rows', () => {
  const { dbPath, cleanup } = makeTempHome();
  try {
    const db = seedDb(dbPath, [
      { source: 'zcode', event_id: 'q1', session_id: 's1', ts_utc: '2026-11-18T02:00:00.000Z', input_tokens: 10, output_tokens: 5 },
      { source: 'zcode', event_id: 'q2', session_id: 's1', ts_utc: '2026-11-18T03:00:00.000Z', input_tokens: 20, output_tokens: 5 },
      { source: 'workbuddy', event_id: 'q3', session_id: 's2', ts_utc: '2026-11-18T04:00:00.000Z', input_tokens: 30, output_tokens: 5 },
    ]);
    try {
      const result = buildQuery(db, { flags: { source: 'zcode', rows: true, limit: '10' }, config: { timezone: TZ } });
      assert.equal(result.aggregate.requests, 2);
      assert.equal(result.aggregate.input_tokens, 30);
      assert.equal(result.aggregate.total_tokens, 40);
      assert.equal(result.rows.length, 2);
      assert.equal(result.rows[0].event_id, 'q2');
      const none = buildQuery(db, { flags: { source: 'nope', rows: true }, config: { timezone: TZ } });
      assert.equal(none.aggregate.requests, 0);
      assert.deepEqual(none.rows, []);
    } finally {
      closeDatabase(db);
    }
  } finally {
    cleanup();
  }
});

test('engine listDimensions returns distinct sources and models for filter dropdowns', () => {
  const { dbPath, cleanup } = makeTempHome();
  try {
    const db = seedDb(dbPath, [
      { source: 'zcode', event_id: 'd1', ts_utc: '2026-11-18T02:00:00.000Z', model_raw: 'glm-4.6', model_display: 'GLM-4.6', input_tokens: 1, output_tokens: 1 },
      { source: 'zcode', event_id: 'd2', ts_utc: '2026-11-18T03:00:00.000Z', model_raw: 'glm-4.6', model_display: 'GLM-4.6', input_tokens: 1, output_tokens: 1 },
      { source: 'qoder', event_id: 'd3', ts_utc: '2026-11-18T04:00:00.000Z', model_raw: 'auto-x', model_display: 'Auto X', input_tokens: 1, output_tokens: 1 },
    ]);
    try {
      const dims = listDimensions(db);
      assert.deepEqual(dims.sources, ['qoder', 'zcode']);
      assert.equal(dims.models.length, 2);
      const glm = dims.models.find((m) => m.model_display === 'GLM-4.6');
      assert.equal(glm.model_raw, 'glm-4.6');
      assert.equal(glm.requests, 2);
    } finally {
      closeDatabase(db);
    }
  } finally {
    cleanup();
  }
});

test('engine buildReport rejects unknown kind', () => {
  const { dbPath, cleanup } = makeTempHome();
  try {
    const db = openDatabase(dbPath);
    try {
      assert.throws(() => buildReport(db, { kind: 'nope', flags: {}, config: { timezone: TZ } }), /unknown report kind/);
    } finally {
      closeDatabase(db);
    }
  } finally {
    cleanup();
  }
});
test('engine buildReport hourly buckets events by local hour and sums equal the day total', () => {
  const { dbPath, cleanup } = makeTempHome();
  try {
    const db = seedDb(dbPath, [
      // 2026-11-18 is +08:00, so 02:00Z -> 10:00 local, 03:00Z -> 11:00 local.
      { source: 'zcode', event_id: 'h1', ts_utc: '2026-11-18T01:00:00.000Z', input_tokens: 10, output_tokens: 1 },
      { source: 'zcode', event_id: 'h2', ts_utc: '2026-11-18T01:30:00.000Z', input_tokens: 20, output_tokens: 2 },
      { source: 'zcode', event_id: 'h3', ts_utc: '2026-11-18T02:15:00.000Z', input_tokens: 30, output_tokens: 3 },
      // 15:05Z -> 23:05 on the same local day (16:05Z would roll to the next day).
      { source: 'qoder', event_id: 'h4', ts_utc: '2026-11-18T15:05:00.000Z', input_tokens: 40, output_tokens: 4, token_quality: 'estimated' },
    ]);
    try {
      // The local-day filter is what keeps hourly to a single day.
      const report = buildReport(db, {
        kind: 'hourly',
        flags: { since: '2026-11-18', until: '2026-11-18' },
        config: { timezone: TZ },
      });
      assert.equal(report.kind, 'hourly');
      assert.equal(report.hourCount, 24, 'a day has 24 buckets even when empty');
      assert.equal(report.rows.length, 24);
      assert.deepEqual(report.rows.map((r) => r.hour), Array.from({ length: 24 }, (_, h) => h));

      const by = (h) => report.rows.find((r) => r.hour === h);
      assert.equal(by(9).requests, 2, '01:00Z+01:30Z -> 09:00 local');
      assert.equal(by(9).input_tokens, 30);
      assert.equal(by(10).requests, 1);
      assert.equal(by(10).input_tokens, 30);
      assert.equal(by(23).requests, 1, '15:05Z -> 23:05 local');
      assert.equal(by(0).requests, 0, 'the next local day is outside this range');

      const filled = report.rows.filter((r) => r.requests === 0);
      assert.equal(filled.length, 21, 'empty buckets are zero-filled, not omitted');

      // Caliber: daily aggregation of the same day must agree on totals.
      const day = buildReport(db, { kind: 'daily', flags: { since: '2026-11-18', until: '2026-11-18' }, config: { timezone: TZ } });
      const dayRequests = day.rows.reduce((a, r) => a + r.requests, 0);
      const hourRequests = report.rows.reduce((a, r) => a + r.requests, 0);
      assert.equal(hourRequests, dayRequests, 'hourly and daily must agree');
      assert.equal(report.summary.totalRequests, dayRequests);
      // Estimated requests are counted per bucket, not silently merged.
      assert.equal(report.rows.reduce((a, r) => a + r.estimated_requests, 0), 1);
    } finally {
      closeDatabase(db);
    }
  } finally {
    cleanup();
  }
});
