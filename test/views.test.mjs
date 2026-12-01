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

// 2026-12-01T06:00:00Z is 14:00 on 2026-12-01 in Asia/Shanghai. Freezing the
// clock keeps these fixed-window assertions independent of the day they run.
const FROZEN_NOW = new Date('2026-12-01T06:00:00.000Z');
const FIXED = { timezone: TZ };

test('weekhours covers the last 7 local days x 24 hours, zero-filled, fixed window', () => {
  const { dbPath, cleanup } = makeTempHome();
  try {
    const db = seedDb(dbPath, [
      // 2026-11-30 23:30 local -> its own day, hour 23 (does not drift to 12-01)
      { source: 'qoder', event_id: 'w1', ts_utc: '2026-11-30T15:30:00.000Z', input_tokens: 10, output_tokens: 1 },
      // 2026-12-01 00:10 local -> hour 0 of today
      { source: 'qoder', event_id: 'w2', ts_utc: '2026-11-30T16:10:00.000Z', input_tokens: 20, output_tokens: 2, token_quality: 'estimated' },
      // 2026-12-01 09:00 local -> today, hour 9
      { source: 'zcode', event_id: 'w3', ts_utc: '2026-12-01T01:00:00.000Z', input_tokens: 30, output_tokens: 3 },
      // 2026-11-25 08:00 local -> the oldest day in the window, hour 8
      { source: 'zcode', event_id: 'w4', ts_utc: '2026-11-25T00:00:00.000Z', input_tokens: 40, output_tokens: 4 },
      // 2026-11-24 23:59 local -> one second before the window opens
      { source: 'zcode', event_id: 'w5', ts_utc: '2026-11-24T15:59:00.000Z', input_tokens: 50, output_tokens: 5 },
    ]);
    try {
      const report = buildReport(db, { kind: 'weekhours', flags: {}, config: FIXED, now: FROZEN_NOW });
      assert.equal(report.dayCount, 7);
      assert.equal(report.hourCount, 24);
      assert.equal(report.rows.length, 168);
      assert.deepEqual(report.days, ['2026-11-25', '2026-11-26', '2026-11-27', '2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01']);
      const at = (day, hour) => report.rows[report.days.indexOf(day) * 24 + hour];
      assert.equal(at('2026-11-30', 23).requests, 1, 'a 23:30 local event stays on its own day');
      assert.equal(at('2026-12-01', 0).requests, 1, '00:10 local is hour 0 of the next day');
      assert.equal(at('2026-12-01', 0).estimated_requests, 1);
      assert.equal(at('2026-12-01', 9).requests, 1);
      assert.equal(at('2026-12-01', 9).total_tokens, 33);
      assert.equal(at('2026-11-25', 8).requests, 1);
      assert.equal(report.summary.totalRequests, 4, 'the event before the window is excluded');
      assert.equal(report.summary.windowDays, 7);
      assert.equal(report.summary.fixed, true);
      assert.equal(report.summary.crossSourceTokenSum, null);
      assert.deepEqual(report.summary.peak, { day: '2026-11-25', hour: 8, requests: 1 });
      assert.equal(report.rows.filter((cell) => cell.requests === 0).length, 164, 'empty cells are zero-filled');

      // The whole point of the panel: filters must not move it.
      const filtered = buildReport(db, { kind: 'weekhours', flags: { source: 'nonexistent', range: 'today' }, config: FIXED, now: FROZEN_NOW });
      assert.equal(filtered.summary.totalRequests, 4);
      assert.deepEqual(filtered.days, report.days);

      const empty = buildReport(db, { kind: 'weekhours', flags: {}, config: FIXED, now: new Date('2020-01-01T00:00:00.000Z') });
      assert.equal(empty.rows.length, 168, 'no data still yields a full grid');
      assert.equal(empty.summary.totalRequests, 0);
      assert.equal(empty.summary.peak, null);
    } finally {
      closeDatabase(db);
    }
  } finally {
    cleanup();
  }
});

test('calendar covers six local months Monday-first, pads the window edge, keeps credits per unit', () => {
  const { dbPath, cleanup } = makeTempHome();
  try {
    const db = seedDb(dbPath, [
      { source: 'qoder', event_id: 'k1', ts_utc: '2026-11-30T15:30:00.000Z', input_tokens: 10, output_tokens: 1, credits: 5, credit_unit: 'qoder-credit' },
      { source: 'qoder', event_id: 'k2', ts_utc: '2026-11-30T02:00:00.000Z', input_tokens: 20, output_tokens: 2, credits: 7, credit_unit: 'qoder-credit' },
      { source: 'workbuddy', event_id: 'k3', ts_utc: '2026-12-01T01:00:00.000Z', input_tokens: 30, output_tokens: 3, credits: 2, credit_unit: 'workbuddy-credit' },
      // 2026-07-01 09:00 local -> the first day of the window
      { source: 'zcode', event_id: 'k4', ts_utc: '2026-07-01T01:00:00.000Z', input_tokens: 40, output_tokens: 4 },
      // 2026-06-30 23:59 local -> before the window, must not count
      { source: 'zcode', event_id: 'k5', ts_utc: '2026-06-30T15:59:00.000Z', input_tokens: 50, output_tokens: 5 },
    ]);
    try {
      const report = buildReport(db, { kind: 'calendar', flags: {}, config: FIXED, now: FROZEN_NOW });
      assert.equal(report.rowCount, 7);
      assert.equal(report.startDay, '2026-07-01', 'six calendar months including the current one');
      assert.equal(report.endDay, '2026-12-01');
      assert.equal(report.rows.length, report.columns * 7);
      // July 1st 2026 is a Wednesday, so the grid still opens on Monday June 29.
      assert.equal(report.days[0], '2026-06-29', 'columns start on Monday');
      assert.equal(report.days.at(-1), '2026-12-06', 'the last column runs to the Sunday of the current week');
      const cell = (day) => report.rows.find((row) => row.day === day);
      assert.equal(cell('2026-11-30').requests, 2, 'both 11-30 events land on the same local day');
      assert.equal(cell('2026-11-30').total_tokens, 33);
      assert.equal(cell('2026-11-30').credits, 12);
      assert.equal(cell('2026-12-01').requests, 1);
      assert.equal(cell('2026-12-01').credits, 2);
      assert.equal(cell('2026-07-01').requests, 1);
      assert.equal(cell('2026-06-30').requests, 0, 'the day before the window is not counted');
      assert.equal(report.summary.totalRequests, 4, 'the day before the window is excluded');
      assert.equal(report.summary.windowMonths, 6);
      assert.equal(report.summary.windowDays, 154, 'Jul 1 through Dec 1 inclusive');
      assert.equal(report.summary.fixed, true);
      assert.equal(report.summary.crossSourceTokenSum, null);
      assert.deepEqual(report.summary.peak, { day: '2026-11-30', requests: 2 });
      // Two units in one cell must never be added into one number.
      const mixed = report.rows.find((row) => row.day === '2026-11-30');
      assert.equal(mixed.credits_by_unit['qoder-credit'], 12);

      const filtered = buildReport(db, { kind: 'calendar', flags: { source: 'nonexistent', range: 'today' }, config: FIXED, now: FROZEN_NOW });
      assert.equal(filtered.summary.totalRequests, 4, 'filters do not move the calendar');
      assert.equal(filtered.startDay, report.startDay);

      // The two leading cells (Mon/Tue) belong to the grid but sit before the window:
      // they are placeholders, not "days with no usage".
      const leading = report.rows.filter((row) => row.day < report.startDay);
      assert.equal(leading.length, 2, 'Mon and Tue are placeholders');
      for (const row of leading) assert.equal(row.in_window, false);
      for (const row of report.rows.filter((item) => item.day >= report.startDay && item.day <= report.endDay)) assert.equal(row.in_window, true);
      assert.equal(report.rows.filter((item) => item.in_window).length, report.summary.windowDays);
    } finally {
      closeDatabase(db);
    }
  } finally {
    cleanup();
  }
});