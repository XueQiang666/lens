import assert from 'node:assert/strict';
import { test } from 'node:test';

import { percentile, summarize, ratio, weekStart, monthKey } from '../src/report/stats.mjs';
import { parseRange } from '../src/time.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { makeTempHome, runCli } from './helpers.mjs';

test('percentile uses nearest-rank on sorted finite values', () => {
  assert.equal(percentile([1, 2, 3, 4, 5], 50), 3);
  assert.equal(percentile([1, 2, 3, 4, 5], 90), 5);
  assert.equal(percentile([5, 1, 3], 50), 3);
  assert.equal(percentile([null, undefined, NaN], 50), null);
  assert.equal(percentile([], 90), null);
  const s = summarize([10, 20, 30]);
  assert.equal(s.count, 3);
  assert.equal(s.avg, 20);
  assert.equal(s.p50, 20);
});

test('ratio guards zero denominator; weekStart returns Monday; monthKey truncates', () => {
  assert.equal(ratio(1, 0), null);
  assert.equal(ratio(1, 4), 0.25);
  assert.equal(weekStart('2026-11-19'), '2026-11-16');
  assert.equal(weekStart('2026-11-16'), '2026-11-16');
  assert.equal(monthKey('2026-11-19'), '2026-11');
});

test('custom date-only bounds are wall-clock days in the reporting timezone', () => {
  const r = parseRange({ since: '2026-11-18', until: '2026-11-18', timezone: 'Asia/Shanghai' });
  assert.equal(r.label, 'custom');
  assert.equal(r.since, '2026-11-17T16:00:00.000Z');
  assert.equal(r.until, '2026-11-18T15:59:59.999Z');
  const full = parseRange({ since: '2026-11-18T02:00:00.000Z', timezone: 'Asia/Shanghai' });
  assert.equal(full.since, '2026-11-18T02:00:00.000Z');
  const wall = parseRange({ until: '2026-11-18T23:59:59', timezone: 'Asia/Shanghai' });
  assert.equal(wall.until, '2026-11-18T15:59:59.000Z');
});

test('D07 parseRange accepts any positive integer Nd with local-day semantics', () => {
  const r14 = parseRange({ range: '14d', timezone: 'Asia/Shanghai' });
  assert.equal(r14.label, '14d');
  assert.ok(r14.since, '14d has a real window start, not the all fallback');
  assert.equal(r14.until, null);
  // 14d spans 14 local days: since is local midnight 13 days before today.
  const r7 = parseRange({ range: '7d', timezone: 'Asia/Shanghai' });
  const spanMs = Date.parse(r7.since) - Date.parse(r14.since);
  assert.equal(spanMs, 7 * 86400000, '14d starts exactly 7 local days before 7d');
  // 1d is today; 30d unchanged.
  assert.equal(parseRange({ range: '1d', timezone: 'Asia/Shanghai' }).since, parseRange({ range: 'today', timezone: 'Asia/Shanghai' }).since);
  assert.equal(parseRange({ range: '30d', timezone: 'Asia/Shanghai' }).label, '30d');
});

test('D07 an unrecognized range is rejected instead of silently falling back to all', () => {
  assert.throws(() => parseRange({ range: 'banana', timezone: 'Asia/Shanghai' }), /range/i);
  assert.throws(() => parseRange({ range: '0d', timezone: 'Asia/Shanghai' }), /range/i);
  assert.throws(() => parseRange({ range: '-3d', timezone: 'Asia/Shanghai' }), /range/i);
  assert.throws(() => parseRange({ range: '1.5d', timezone: 'Asia/Shanghai' }), /range/i);
  // Empty/absent range still means all (the documented default).
  assert.equal(parseRange({ timezone: 'Asia/Shanghai' }).label, 'all');
  assert.equal(parseRange({ range: 'all', timezone: 'Asia/Shanghai' }).label, 'all');
});

test('cross-midnight UTC event lands on the correct local day', () => {
  const { dbPath, cleanup } = makeTempHome();
  try {
    const db = openDatabase(dbPath);
    const event = { source: 'workbuddy', event_id: 'midnight', ts_utc: '2026-11-18T16:30:00.000Z', input_tokens: 1, output_tokens: 1 };
    insertEvents(db, [event], { timezone: 'Asia/Shanghai' });
    const row = db.prepare("SELECT ts_local_day FROM usage_event WHERE event_id='midnight'").get();
    closeDatabase(db);
    assert.equal(row.ts_local_day, '2026-11-19');
  } finally {
    cleanup();
  }
});

test('report source summary, latency and monthly run on fixture events', () => {
  const { dbPath, env, cleanup } = makeTempHome();
  try {
    runCli(['init', '--json', '--db', dbPath], { env });
    runCli(['ingest', '--source', 'fixture', '--json', '--db', dbPath], { env });

    const src = JSON.parse(runCli(['report', 'source', '--json', '--db', dbPath], { env }).stdout);
    assert.equal(src.summary.totalRequests, 10);
    assert.equal(src.summary.crossSourceTokenSum, null);
    assert.ok(src.rows.every((row) => 'estimated_ratio' in row));

    const lat = JSON.parse(runCli(['report', 'latency', '--json', '--db', dbPath], { env }).stdout);
    assert.ok(lat.rows.length >= 1);
    assert.ok(lat.rows[0].ttft && 'p50' in lat.rows[0].ttft);

    const monthly = JSON.parse(runCli(['report', 'monthly', '--json', '--db', dbPath], { env }).stdout);
    assert.ok(monthly.rows.length >= 1);
    assert.match(monthly.rows[0].period, /^\d{4}-\d{2}$/);

    const md = runCli(['report', 'source', '--format', 'md', '--db', dbPath], { env }).stdout;
    assert.ok(md.includes('| source |'));
  } finally {
    cleanup();
  }
});
