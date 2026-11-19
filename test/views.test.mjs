import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildReport } from '../src/report/engine.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { makeTempHome } from './helpers.mjs';

const TZ = 'Asia/Shanghai';

function seedDb(dbPath, events) {
  const db = openDatabase(dbPath);
  insertEvents(db, events, { timezone: TZ });
  return db;
}

test('heatmap buckets by local weekday and hour, Monday-first, zero-filled to 168', () => {
  const { dbPath, cleanup } = makeTempHome();
  try {
    const db = seedDb(dbPath, [
      // +08:00: 11-18 02:00Z -> Wed 10:00 (dow 2, hour 10)
      { source: 'zcode', event_id: 'hm1', ts_utc: '2026-11-18T02:00:00.000Z', input_tokens: 10, output_tokens: 1 },
      { source: 'zcode', event_id: 'hm2', ts_utc: '2026-11-18T02:45:00.000Z', input_tokens: 20, output_tokens: 2, token_quality: 'estimated' },
      // 11-18 16:30Z -> Thu 11-19 00:30 (dow 3, hour 0): crosses the local day
      { source: 'qoder', event_id: 'hm3', ts_utc: '2026-11-18T16:30:00.000Z', input_tokens: 30, output_tokens: 3 },
      // 11-16 23:00Z -> Tue 11-17 07:00 (dow 1, hour 7)
      { source: 'qoder', event_id: 'hm4', ts_utc: '2026-11-16T23:00:00.000Z', input_tokens: 40, output_tokens: 4 },
    ]);
    try {
      const report = buildReport(db, { kind: 'heatmap', flags: {}, config: { timezone: TZ } });
      assert.equal(report.dowCount, 7);
      assert.equal(report.hourCount, 24);
      assert.equal(report.rows.length, 168, 'a week has 168 cells even when empty');
      const at = (dow, hour) => report.rows[dow * 24 + hour];
      assert.equal(at(2, 10).requests, 2);
      assert.equal(at(2, 10).total_tokens, 33);
      assert.equal(at(2, 10).estimated_requests, 1);
      assert.equal(at(3, 0).requests, 1, 'UTC evening rolls into the next local weekday');
      assert.equal(at(1, 7).requests, 1);
      assert.equal(report.rows.filter((c) => c.requests === 0).length, 165, 'empty cells are zero-filled');
      assert.equal(report.summary.totalRequests, 4);
      assert.equal(report.summary.activeCells, 3);
      assert.deepEqual(report.summary.peak, { dow: 2, hour: 10, requests: 2 });
      assert.equal(report.summary.estimatedRatio, 0.25);
      assert.equal(report.summary.crossSourceTokenSum, null);

      const filtered = buildReport(db, { kind: 'heatmap', flags: { source: 'zcode' }, config: { timezone: TZ } });
      assert.equal(filtered.summary.totalRequests, 2);
      assert.equal(filtered.summary.activeCells, 1);

      const empty = buildReport(db, { kind: 'heatmap', flags: { source: 'nope' }, config: { timezone: TZ } });
      assert.equal(empty.summary.peak, null, 'no peak when nothing matches');
      assert.equal(empty.rows.length, 168);
    } finally {
      closeDatabase(db);
    }
  } finally {
    cleanup();
  }
});

test('composition splits input into cache-read and fresh without double counting', () => {
  const { dbPath, cleanup } = makeTempHome();
  try {
    const db = seedDb(dbPath, [
      { source: 'workbuddy', event_id: 'c1', model_display: 'GLM-4.6', model_raw: 'glm-4.6', ts_utc: '2026-11-18T02:00:00.000Z', input_tokens: 1000, cache_read_tokens: 500, output_tokens: 200, reasoning_tokens: 50 },
      { source: 'workbuddy', event_id: 'c2', model_display: 'GLM-4.6', model_raw: 'glm-4.6', ts_utc: '2026-11-18T03:00:00.000Z', input_tokens: 1000, cache_read_tokens: 0, output_tokens: 300, reasoning_tokens: 0 },
      { source: 'zcode', event_id: 'c3', model_display: 'Auto X', model_raw: 'auto-x', ts_utc: '2026-11-18T04:00:00.000Z', input_tokens: 400, output_tokens: 100 },
    ]);
    try {
      const report = buildReport(db, { kind: 'composition', flags: {}, config: { timezone: TZ } });
      assert.equal(report.bySource.length, 2);
      const wb = report.bySource[0];
      assert.equal(wb.source, 'workbuddy', 'ordered by total tokens desc');
      assert.equal(wb.requests, 2);
      assert.equal(wb.cache_read_tokens, 500);
      assert.equal(wb.fresh_input_tokens, 1500);
      assert.equal(wb.cache_hit_rate, 0.25);
      assert.equal(wb.reasoning_ratio, 0.1, 'reasoning is a share of output, not a stack segment');
      const zc = report.bySource[1];
      assert.equal(zc.fresh_input_tokens, 400, 'sources without cache show whole input as fresh');
      for (const row of report.bySource) {
        assert.equal(
          row.cache_read_tokens + row.fresh_input_tokens + row.output_tokens,
          row.input_tokens + row.output_tokens,
          'segments must sum to input+output',
        );
      }
      assert.equal(report.byModel.length, 2);
      assert.equal(report.byModel[0].model_display, 'GLM-4.6');
      assert.equal(report.summary.cacheReadTotal, 500);
      assert.equal(report.summary.reasoningTotal, 50);
      assert.equal(report.summary.crossSourceTokenSum, null);
    } finally {
      closeDatabase(db);
    }
  } finally {
    cleanup();
  }
});

test('agent report groups by role and stays drillable', () => {
  const { dbPath, cleanup } = makeTempHome();
  try {
    const db = seedDb(dbPath, [
      { source: 'qoder', event_id: 'a1', agent_role: 'main', ts_utc: '2026-11-18T02:00:00.000Z', input_tokens: 10, output_tokens: 1, ttft_ms: 100, output_tps: 10 },
      { source: 'qoder', event_id: 'a2', agent_role: 'main', ts_utc: '2026-11-18T03:00:00.000Z', input_tokens: 20, output_tokens: 2, ttft_ms: 300, output_tps: 30 },
      { source: 'qoder', event_id: 'a3', agent_role: 'subagent', ts_utc: '2026-11-18T04:00:00.000Z', input_tokens: 30, output_tokens: 3 },
    ]);
    try {
      const report = buildReport(db, { kind: 'agent', flags: {}, config: { timezone: TZ } });
      const main = report.rows.find((r) => r.agent_role === 'main');
      assert.equal(main.requests, 2);
      assert.equal(main.avg_ttft_ms, 200);
      assert.equal(report.rows.find((r) => r.agent_role === 'subagent').requests, 1);
    } finally {
      closeDatabase(db);
    }
  } finally {
    cleanup();
  }
});