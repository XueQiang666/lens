import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildFilters, buildReport, buildQuery, buildDigest, listDimensions } from '../src/report/engine.mjs';
import { closeDatabase, openDatabase, CURRENT_SCHEMA_VERSION } from '../src/db/index.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { upsertCalibration } from '../src/store/calibration.mjs';
import { saveSourceState } from '../src/store/state.mjs';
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

test('D134 a project filter never merges NULL keys from different paths', () => {
  const { dbPath, cleanup } = makeTempHome();
  try {
    const db = seedDb(dbPath, [
      { source: 'zcode', event_id: 'alpha', project_key: null, project_path: 'D:\\Alpha', ts_utc: '2026-11-20T01:00:00.000Z', input_tokens: 1, output_tokens: 1 },
      { source: 'zcode', event_id: 'beta', project_key: null, project_path: 'D:\\Beta', ts_utc: '2026-11-20T02:00:00.000Z', input_tokens: 1, output_tokens: 1 },
    ]);
    try {
      const filters = buildFilters({ project: 'd-alpha' }, { timezone: TZ }, db);
      const ids = db.prepare(`SELECT event_id FROM usage_event ${filters.clause} ORDER BY event_id`).all(...filters.params).map((row) => row.event_id);
      assert.deepEqual(ids, ['alpha'], 'only the selected path may pass a NULL-key filter');
    } finally {
      closeDatabase(db);
    }
  } finally {
    cleanup();
  }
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

test('engine reconcile exposes calibration metadata and estimated models', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = seedDb(dbPath, [
    { source: 'qoder', event_id: 'e1', ts_utc: '2026-11-18T02:00:00.000Z', model_raw: 'qfmodel', input_tokens: 1000, output_tokens: 100, token_quality: 'estimated' },
    { source: 'qoder', event_id: 'e2', ts_utc: '2026-11-18T03:00:00.000Z', model_raw: 'qfmodel', input_tokens: 2000, output_tokens: 200, token_quality: 'estimated' },
    { source: 'qoder', event_id: 'c1', ts_utc: '2026-11-18T04:00:00.000Z', model_raw: 'dfmodel', input_tokens: 3000, output_tokens: 300, token_quality: 'recorded' },
  ]);
  try {
    upsertCalibration(db, { dfmodel: { in: 1.4, out: null, inSamples: 3, inEstSum: 5000, inDev: { mean: 0.05, p50: 0.04, p90: 0.09 }, outDev: null } }, { version: 'qoder-m13' });
    const report = buildReport(db, { kind: 'reconcile', flags: {}, config: { timezone: TZ } });
    assert.ok(Array.isArray(report.calibration), 'reconcile must carry calibration rows');
    const row = report.calibration.find((r) => r.model_raw === 'dfmodel' && r.direction === 'in');
    assert.equal(row.factor, 1.4);
    assert.equal(row.sample_count, 3);
    assert.equal(row.dev_mean, 0.05);
    assert.equal(row.version, 'qoder-m13');
    assert.ok(Array.isArray(report.estimatedModels), 'reconcile must list estimated models');
    const qf = report.estimatedModels.find((m) => m.model_raw === 'qfmodel');
    assert.equal(qf.requests, 2);
    assert.ok(!report.estimatedModels.some((m) => m.model_raw === 'dfmodel'), 'recorded-only models are not estimated');
    const empty = buildReport(db, { kind: 'reconcile', flags: { since: '2026-11-19', until: '2026-11-20' }, config: { timezone: TZ } });
    assert.deepEqual(empty.estimatedModels, [], 'estimated models obey the report time window');
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('engine reconcile exposes persisted source coverage snapshots', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = seedDb(dbPath, [
    { source: 'workbuddy', event_id: 'w1', ts_utc: '2026-11-18T02:00:00.000Z', input_tokens: 1000, output_tokens: 100, token_quality: 'recorded' },
  ]);
  try {
    const coverage = {
      startLines: 1, endLines: 1,
      totals: {
        enqueueUniqueIds: 10, startUniqueIds: 10, endUniqueIds: 6,
        missingEndIds: ['a', 'b', 'c', 'd'], endNoStartIds: [],
        missingEndAttribution: { processRestart: ['a', 'b', 'c'], windowEdge: ['d'], noEndSamePid: [], rotated: [] },
      },
    };
    saveSourceState(db, 'workbuddy', { cursor: { files: {} }, coverage });
    const report = buildReport(db, { kind: 'reconcile', flags: {}, config: { timezone: TZ } });
    assert.ok(Array.isArray(report.coverage), 'reconcile must carry coverage snapshots');
    const wb = report.coverage.find((c) => c.source === 'workbuddy');
    assert.equal(wb.totals.enqueueUniqueIds, 10);
    assert.equal(wb.totals.startUniqueIds, 10);
    assert.equal(wb.totals.endUniqueIds, 6);
    assert.deepEqual(wb.totals.missingEndAttribution.processRestart, ['a', 'b', 'c']);
    assert.deepEqual(wb.totals.missingEndAttribution.windowEdge, ['d']);
  } finally {
    closeDatabase(db);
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

test('engine session report carries readable labels, window bounds and drill-down keys', () => {
  const { dbPath, cleanup } = makeTempHome();
  try {
    const db = openDatabase(dbPath);
    const events = [
      { source: 'zcode', event_id: 's1a', session_id: 'sess-alpha', project_key: 'D--workspace-lens', project_path: 'D:\workspace\lens', ts_utc: '2026-11-18T02:00:00.000Z', input_tokens: 100, output_tokens: 10 },
      { source: 'zcode', event_id: 's1b', session_id: 'sess-alpha', project_key: 'D--workspace-lens', project_path: 'D:\workspace\lens', ts_utc: '2026-11-18T04:00:00.000Z', input_tokens: 200, output_tokens: 20 },
      { source: 'qoder', event_id: 's2a', session_id: 'sess-beta', project_key: 'novel-selector', ts_utc: '2026-11-18T05:00:00.000Z', input_tokens: 300, output_tokens: 30, token_quality: 'estimated' },
    ];
    insertEvents(db, events, { timezone: TZ });
    // Session metadata is normally maintained by ingest; write it directly here
    // because this test seeds events without running the CLI.
    db.prepare('INSERT INTO session(source, session_id, project_key, project_path, title, agent_role, started_at, updated_at) VALUES (?,?,?,?,?,?,?,?)')
      .run('qoder', 'sess-beta', 'novel-selector', null, '重构报表', 'main', '2026-11-18T05:00:00.000Z', '2026-11-18T05:10:00.000Z');
    try {
      const report = buildReport(db, { kind: 'session', flags: { limit: '50' }, config: { timezone: TZ } });
      assert.equal(report.rows.length, 2);
      const alpha = report.rows.find((r) => r.session_id === 'sess-alpha');
      const beta = report.rows.find((r) => r.session_id === 'sess-beta');
      assert.equal(alpha.requests, 2);
      assert.equal(alpha.first_ts, '2026-11-18T02:00:00.000Z');
      assert.equal(alpha.last_ts, '2026-11-18T04:00:00.000Z');
      // Without a stored title the label falls back to project + window.
      // Labels use the normalized project name (lowercase canonical form).
      assert.match(alpha.label, /d-workspace-lens/);
      assert.equal(beta.label, '重构报表', 'stored session title wins over project key');
      assert.equal(beta.estimated_ratio, 1);
      // Drill-down must be able to filter by this session.
      const drill = buildQuery(db, { flags: { session: 'sess-alpha', rows: true, limit: '10' }, config: { timezone: TZ } });
      assert.equal(drill.aggregate.requests, 2);
      assert.equal(drill.rows.length, 2);
    } finally {
      closeDatabase(db);
    }
  } finally {
    cleanup();
  }
});

test('engine project report joins stored project names and keeps unknown keys', () => {
  const { dbPath, cleanup } = makeTempHome();
  try {
    const db = openDatabase(dbPath);
    insertEvents(db, [
      { source: 'zcode', event_id: 'p1', project_key: 'D--workspace-lens', project_path: 'D:\workspace\lens', ts_utc: '2026-11-18T02:00:00.000Z', input_tokens: 10, output_tokens: 1 },
      { source: 'raccoon', event_id: 'p2', project_key: 'D--workspace-lens', project_path: 'D:\workspace\lens', ts_utc: '2026-11-18T03:00:00.000Z', input_tokens: 20, output_tokens: 2 },
      { source: 'qoder', event_id: 'p3', project_key: 'novel-selector', ts_utc: '2026-11-18T04:00:00.000Z', input_tokens: 30, output_tokens: 3 },
      { source: 'workbuddy', event_id: 'p4', ts_utc: '2026-11-18T05:00:00.000Z', input_tokens: 40, output_tokens: 4 },
    ], { timezone: TZ });
    db.prepare('INSERT INTO project(key, path, display_name) VALUES (?,?,?)').run('D--workspace-lens', 'D:\workspace\lens', 'lens 用量中心');
    try {
      const report = buildReport(db, { kind: 'project', flags: { limit: '50' }, config: { timezone: TZ } });
      // Keys are normalized to a canonical lowercase form for grouping.
      const lens = report.rows.find((r) => /lens/i.test(r.project_key) && r.requests === 2);
      const novel = report.rows.find((r) => /novel-selector/i.test(r.project_key));
      assert.equal(lens.display_name, 'lens 用量中心', 'stored display name is used');
      assert.equal(lens.sources, 2, 'row reports how many sources contributed');
      assert.equal(novel.requests, 1);
      assert.match(novel.display_name, /novel-selector/, 'falls back to the key/path when unknown');
      const unassigned = report.rows.filter((r) => r.unassigned);
      assert.equal(unassigned.length, 1, 'events without a project stay visible as one bucket');
      assert.equal(unassigned[0].requests, 1);
      assert.equal(report.summary.unassignedRequests, 1);
    } finally {
      closeDatabase(db);
    }
  } finally {
    cleanup();
  }
});

test('project report normalizes per-source key styles so one repo is one row', () => {
  const { dbPath, cleanup } = makeTempHome();
  try {
    const db = openDatabase(dbPath);
    // Real-world mess: each adapter derives its own project key style.
    insertEvents(db, [
      { source: 'qoder', event_id: 'n1', project_key: 'D--workspace-novel-selector', ts_utc: '2026-11-18T02:00:00.000Z', input_tokens: 10, output_tokens: 1 },
      // raccoon lowercases the drive letter...
      { source: 'raccoon', event_id: 'n2', project_key: 'd--workspace-novel-selector', project_path: 'd:\workspace\novel-selector', ts_utc: '2026-11-18T03:00:00.000Z', input_tokens: 20, output_tokens: 2 },
      // ...zcode prefixes proj_ and keeps the real path...
      { source: 'zcode', event_id: 'n3', project_key: 'proj_d-workspace-novel-selector', project_path: 'D:\workspace\novel-selector', ts_utc: '2026-11-18T04:00:00.000Z', input_tokens: 30, output_tokens: 3 },
      // ...and a different repo must stay separate.
      { source: 'qoder', event_id: 'n4', project_key: 'D--workspace-jarvis', ts_utc: '2026-11-18T05:00:00.000Z', input_tokens: 40, output_tokens: 4 },
    ], { timezone: TZ });
    // A WorkBuddy-style date key is not a project and must not become one.
    const db2 = db;
    try {
      const report = buildReport(db2, { kind: 'project', flags: { limit: '50' }, config: { timezone: TZ } });
      const novel = report.rows.filter((r) => /novel-selector/i.test(String(r.project_key)));
      assert.equal(novel.length, 1, 'one repository is one row regardless of key style');
      assert.equal(novel[0].requests, 3);
      assert.equal(novel[0].sources, 3, 'qoder + raccoon + zcode merged');
      const jarvis = report.rows.filter((r) => /jarvis/i.test(String(r.project_key)));
      assert.equal(jarvis.length, 1);
      assert.equal(jarvis[0].requests, 1);
      assert.equal(report.rows.length, 2, 'no phantom rows from key styles');
    } finally {
      closeDatabase(db);
    }
  } finally {
    cleanup();
  }
});

const STATUS_SEED = [
  { source: 'zcode', event_id: 's-c1', session_id: 's1', project_key: 'p1', ts_utc: '2026-11-18T02:00:00.000Z', model_raw: 'glm-4.6', model_display: 'GLM-4.6', input_tokens: 100, output_tokens: 10, token_quality: 'recorded', timing_quality: 'exact', status: 'completed', stop_reason: 'end_turn' },
  { source: 'zcode', event_id: 's-c2', session_id: 's1', project_key: 'p1', ts_utc: '2026-11-18T02:01:00.000Z', model_raw: 'glm-4.6', model_display: 'GLM-4.6', input_tokens: 100, output_tokens: 10, token_quality: 'recorded', timing_quality: 'exact', status: 'completed', stop_reason: 'end_turn' },
  { source: 'zcode', event_id: 's-x1', session_id: 's1', project_key: 'p1', ts_utc: '2026-11-18T02:02:00.000Z', model_raw: 'glm-4.6', model_display: 'GLM-4.6', input_tokens: 100, output_tokens: 0, token_quality: 'recorded', timing_quality: 'exact', status: 'cancelled', stop_reason: null },
  { source: 'zcode', event_id: 's-e1', session_id: 's1', project_key: 'p1', ts_utc: '2026-11-18T02:03:00.000Z', model_raw: 'glm-4.6', model_display: 'GLM-4.6', input_tokens: 100, output_tokens: 0, token_quality: 'recorded', timing_quality: 'exact', status: 'error', stop_reason: null },
  { source: 'workbuddy', event_id: 's-w1', session_id: 's2', project_key: 'p1', ts_utc: '2026-11-18T03:00:00.000Z', model_raw: 'hy4flash', model_display: 'HY4 Flash', input_tokens: 200, output_tokens: 20, token_quality: 'recorded', timing_quality: 'exact', status: 'completed', stop_reason: 'end_turn' },
  { source: 'workbuddy', event_id: 's-i1', session_id: 's2', project_key: 'p1', ts_utc: '2026-11-18T03:01:00.000Z', model_raw: 'hy4flash', model_display: 'HY4 Flash', input_tokens: 200, output_tokens: 5, token_quality: 'recorded', timing_quality: 'exact', status: 'interrupt', stop_reason: null },
  { source: 'workbuddy', event_id: 's-m1', session_id: 's2', project_key: 'p1', ts_utc: '2026-11-18T03:02:00.000Z', model_raw: 'hy4flash', model_display: 'HY4 Flash', input_tokens: 200, output_tokens: 5, token_quality: 'recorded', timing_quality: 'exact', status: 'manualStop', stop_reason: null },
  { source: 'qoder', event_id: 's-q1', session_id: 's3', project_key: 'p2', ts_utc: '2026-11-18T04:00:00.000Z', model_raw: 'auto-x', model_display: 'Auto X', input_tokens: 300, output_tokens: 30, token_quality: 'estimated', timing_quality: 'approx', status: 'completed', stop_reason: 'end_turn' },
  { source: 'qoder', event_id: 's-q2', session_id: 's3', project_key: 'p2', ts_utc: '2026-11-18T04:01:00.000Z', model_raw: 'auto-x', model_display: 'Auto X', input_tokens: 300, output_tokens: 300, token_quality: 'estimated', timing_quality: 'approx', status: 'completed', stop_reason: 'max_tokens' },
];

test('engine status report builds a status x source matrix with semantics and truncation', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = seedDb(dbPath, STATUS_SEED);
  try {
    const report = buildReport(db, { kind: 'status', flags: {}, config: { timezone: TZ } });
    assert.equal(report.kind, 'status');
    assert.deepEqual(report.sources, ['zcode', 'workbuddy', 'qoder'], 'columns ordered by request volume');
    const byStatus = Object.fromEntries(report.rows.map((r) => [r.status, r]));
    assert.equal(byStatus.completed.total, 5);
    assert.deepEqual(byStatus.completed.bySource, { zcode: 2, workbuddy: 1, qoder: 2 });
    assert.equal(byStatus.completed.truncated, 1, 'max_tokens inside completed is counted as truncation');
    assert.equal(byStatus.cancelled.total, 1);
    assert.deepEqual(byStatus.cancelled.bySource, { zcode: 1 });
    assert.equal(byStatus.error.total, 1);
    assert.equal(byStatus.interrupt.total, 1);
    assert.equal(byStatus.manualStop.total, 1);
    for (const row of report.rows) {
      assert.equal(typeof row.semantics, 'string');
      assert.ok(row.semantics.length > 0, `${row.status} needs a Chinese semantic note`);
    }
    assert.notEqual(byStatus.interrupt.semantics, byStatus.cancelled.semantics);
    assert.notEqual(byStatus.cancelled.semantics, byStatus.manualStop.semantics);
    const order = report.rows.map((r) => r.status);
    assert.equal(order[order.length - 1], 'completed', 'operational signals first, completed last');
    assert.deepEqual(order.slice(0, 4).sort(), ['cancelled', 'error', 'interrupt', 'manualStop']);
    assert.deepEqual(report.truncatedBySource, [{ source: 'qoder', requests: 1 }]);
    assert.equal(report.summary.totalRequests, 9);
    assert.equal(report.summary.nonCompleted, 4);
    assert.equal(report.summary.truncated, 1);
    assert.equal(report.summary.crossSourceTokenSum, null);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('engine status report honors filters and stop-reason drill-down', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = seedDb(dbPath, STATUS_SEED);
  try {
    const zcode = buildReport(db, { kind: 'status', flags: { source: 'zcode' }, config: { timezone: TZ } });
    assert.deepEqual(zcode.sources, ['zcode']);
    assert.equal(zcode.summary.totalRequests, 4);
    assert.equal(zcode.summary.nonCompleted, 2);
    const errorsOnly = buildReport(db, { kind: 'status', flags: { status: 'error' }, config: { timezone: TZ } });
    assert.deepEqual(errorsOnly.rows.map((r) => r.status), ['error']);
    const truncated = buildQuery(db, { flags: { 'stop-reason': 'max_tokens', rows: '1' }, config: { timezone: TZ } });
    assert.equal(truncated.aggregate.requests, 1);
    assert.equal(truncated.rows[0].event_id, 's-q2');
    const interrupted = buildQuery(db, { flags: { status: 'interrupt', source: 'workbuddy', rows: '1' }, config: { timezone: TZ } });
    assert.equal(interrupted.aggregate.requests, 1);
    assert.equal(interrupted.rows[0].event_id, 's-i1');
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D136/D137 grouped limits are normalized and estimatedRatio uses the returned rows only', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = seedDb(dbPath, [
    { source: 'alpha', event_id: 'a1', ts_utc: '2026-11-18T01:00:00.000Z', input_tokens: 1, output_tokens: 0, token_quality: 'estimated', timing_quality: 'approx' },
    ...Array.from({ length: 9 }, (_, i) => ({ source: 'beta', event_id: `b${i}`, ts_utc: `2026-11-18T02:0${i}:00.000Z`, input_tokens: 100, output_tokens: 0, token_quality: 'estimated', timing_quality: 'approx' })),
  ]);
  try {
    const limited = buildReport(db, { kind: 'source', flags: { limit: '1' }, config: { timezone: TZ } });
    assert.equal(limited.rows.length, 1);
    assert.equal(limited.summary.totalRequests, 9);
    assert.equal(limited.summary.estimatedRequests, 9);
    assert.equal(limited.summary.estimatedRatio, 1);
    assert.equal(buildReport(db, { kind: 'source', flags: { limit: '-1' }, config: { timezone: TZ } }).rows.length, 1);
    assert.equal(buildReport(db, { kind: 'source', flags: { limit: 'abc' }, config: { timezone: TZ } }).rows.length, 2);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D138 session labels use project_path when project_key is missing', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = seedDb(dbPath, [{
    source: 'zcode', event_id: 'p1', session_id: 's1', project_key: null, project_path: 'D:\\Alpha',
    ts_utc: '2026-11-18T01:00:00.000Z', input_tokens: 1, output_tokens: 1,
  }]);
  try {
    const report = buildReport(db, { kind: 'session', flags: {}, config: { timezone: TZ } });
    assert.equal(report.rows[0].project_count, 1);
    assert.equal(report.rows[0].project_key, 'd-alpha');
    assert.equal(report.rows[0].label, 'd-alpha');
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D148 weekly/monthly reports keep undated activity in an unknown bucket', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = seedDb(dbPath, []);
  try {
    db.prepare(`INSERT INTO activity_session
      (source, session_id, agent_id, started_at, started_local_day, records_total, visible_total_replay_tokens, estimate_method, raw_ref, ingested_at, updated_at)
      VALUES ('doubaowork', 's-unknown', 'main', NULL, NULL, 2, 30, 'test', 'x:1', '2026-11-18T00:00:00.000Z', '2026-11-18T00:00:00.000Z')`).run();
    const weekly = buildReport(db, { kind: 'weekly', flags: {}, config: { timezone: TZ } });
    assert.deepEqual(weekly.rows.map((row) => row.period), ['unknown']);
    assert.equal(weekly.rows[0].total_tokens, 30);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('engine digest respects local-week boundaries and carries the export watermark', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = seedDb(dbPath, [
    { source: 'zcode', event_id: 'w-in', session_id: 's1', project_key: 'p1', ts_utc: '2026-11-15T16:00:00.000Z', model_raw: 'glm', model_display: 'GLM', input_tokens: 100, output_tokens: 10, token_quality: 'recorded', timing_quality: 'exact', status: 'completed' },
    { source: 'zcode', event_id: 'w-out', session_id: 's1', project_key: 'p1', ts_utc: '2026-11-15T15:59:59.000Z', model_raw: 'glm', model_display: 'GLM', input_tokens: 100, output_tokens: 10, token_quality: 'recorded', timing_quality: 'exact', status: 'completed' },
    { source: 'qoder', event_id: 'w-end', session_id: 's2', project_key: 'p2', ts_utc: '2026-11-22T15:59:59.000Z', model_raw: 'auto', model_display: 'Auto', input_tokens: 200, output_tokens: 20, token_quality: 'estimated', timing_quality: 'approx', status: 'completed' },
    { source: 'qoder', event_id: 'w-next', session_id: 's2', project_key: 'p2', ts_utc: '2026-11-22T16:00:00.000Z', model_raw: 'auto', model_display: 'Auto', input_tokens: 200, output_tokens: 20, token_quality: 'estimated', timing_quality: 'approx', status: 'completed' },
  ]);
  try {
    const digest = buildDigest(db, { flags: { week: '2026-11-18' }, config: { timezone: TZ } });
    assert.equal(digest.period.start, '2026-11-16');
    assert.equal(digest.period.end, '2026-11-22');
    const bySource = Object.fromEntries(digest.perSource.map((r) => [r.source, r]));
    assert.equal(bySource.zcode.requests, 1, 'Monday 00:00 local is inside; Sunday 23:59:59 local is outside');
    assert.equal(bySource.qoder.requests, 1, 'Sunday 23:59:59 local is inside; next Monday is outside');
    assert.equal(digest.summary.totalRequests, 2);
    assert.equal(digest.summary.estimatedRatio, 0.5);
    assert.equal(digest.watermark.dataThrough, '2026-11-22T15:59:59.000Z');
    assert.equal(digest.watermark.schemaVersion, CURRENT_SCHEMA_VERSION);
    assert.equal(digest.watermark.window.since, '2026-11-15T16:00:00.000Z');
    assert.equal(digest.watermark.window.until, '2026-11-22T15:59:59.999Z');
    assert.equal(digest.watermark.quality.recorded, 1);
    assert.equal(digest.watermark.quality.estimated, 1);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});
