// Billing report: monthly/yearly folds over the cost caliber + a two-rate
// month projection. `now` is pinned so the projection math is assertable.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { buildBillingReport } from '../src/report/billing.mjs';
import { loadCatalog } from '../src/pricing/catalog.mjs';
import { seedCatalog } from '../src/pricing/store.mjs';
import { makeTempHome } from './helpers.mjs';

function insertEvent(db, row) {
  db.prepare(
    `INSERT INTO usage_event
       (source, event_id, model_raw, model_display, ts_utc, ts_local_day, input_tokens, cache_read_tokens,
        cache_write_tokens, output_tokens, reasoning_tokens, total_tokens, token_quality, credits, credit_unit, ingested_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'recorded', ?, ?, ?)`,
  ).run(
    row.source,
    row.eventId,
    row.modelRaw ?? null,
    row.modelDisplay ?? null,
    row.ts,
    row.ts.slice(0, 10),
    row.input ?? 0,
    row.cacheRead ?? 0,
    row.cacheWrite ?? 0,
    row.output ?? 0,
    row.reasoning ?? 0,
    row.total ?? (row.input ?? 0) + (row.output ?? 0),
    row.credits ?? null,
    row.creditUnit ?? null,
    '2026-01-15T13:00:00.000Z',
  );
}

function seededDb() {
  const home = makeTempHome();
  const db = openDatabase(home.dbPath);
  seedCatalog(db, loadCatalog());
  return { db, cleanup: () => { closeDatabase(db); home.cleanup(); } };
}

const TZ = { timezone: 'Asia/Shanghai' };
// 2026-01-15T10:00Z = 2026-01-15 18:00 Shanghai → day 15 of 31.
const NOW = '2026-01-15T10:00:00.000Z';

test('billing folds months and years over the cost caliber (peak, credits, unpriced)', () => {
  const { db, cleanup } = seededDb();
  try {
    insertEvent(db, { source: 'dsh', eventId: 'b1', modelRaw: 'dfmodel', modelDisplay: 'DeepSeek-V4-Flash', ts: '2025-12-05T06:00:00.000Z', input: 1_000_000, output: 100_000, total: 1_100_000 });
    insertEvent(db, { source: 'qoder', eventId: 'b2', modelRaw: 'qmodel_latest', modelDisplay: 'Qwen3.7-Max', ts: '2026-01-05T06:00:00.000Z', input: 5_000, output: 5_000, total: 10_000, credits: 12.5, creditUnit: 'qoder-credit' });
    const report = buildBillingReport(db, { clause: '', params: [], range: { label: 'all' }, config: TZ, now: NOW });

    assert.deepEqual(report.months.map((row) => row.month), ['2025-12', '2026-01']);
    assert.deepEqual(report.years.map((row) => row.year), ['2025', '2026']);
    const dec = report.months[0];
    const jan = report.months[1];
    assert.equal(dec.partial, false);
    assert.equal(jan.partial, true, 'the current calendar month is flagged 进行中');
    assert.ok(dec.estimated_amount > 0, 'priced rows carry the estimate');
    assert.equal(jan.estimated_amount, 0, 'unpriced-only month contributes no amount');
    assert.equal(jan.credits, 12.5, 'real credits stay separate from estimates');
    assert.equal(jan.priced_token_ratio, 0, 'unpriced tokens are visible in the ratio');
    assert.ok(report.years[0].estimated_amount > 0);
    assert.equal(report.projection.currency, 'CNY');
  } finally {
    cleanup();
  }
});

test('projection math: two run-rates and the same-period MoM comparison', () => {
  const { db, cleanup } = seededDb();
  try {
    // December: one event inside the 1..15 same-period window, one after it.
    // All three land on Saturday 14:00 Shanghai (off-peak, flat rate) so the
    // per-event price is identical and the ratios stay exact.
    insertEvent(db, { source: 'dsh', eventId: 'p1', modelRaw: 'dfmodel', modelDisplay: 'DeepSeek-V4-Flash', ts: '2025-12-06T06:00:00.000Z', input: 1_000_000, output: 100_000, total: 1_100_000 });
    insertEvent(db, { source: 'dsh', eventId: 'p2', modelRaw: 'dfmodel', modelDisplay: 'DeepSeek-V4-Flash', ts: '2025-12-20T06:00:00.000Z', input: 1_000_000, output: 100_000, total: 1_100_000 });
    // January: one event month-to-date.
    insertEvent(db, { source: 'dsh', eventId: 'p3', modelRaw: 'dfmodel', modelDisplay: 'DeepSeek-V4-Flash', ts: '2026-01-10T06:00:00.000Z', input: 1_000_000, output: 100_000, total: 1_100_000 });
    const report = buildBillingReport(db, { clause: '', params: [], range: { label: 'all' }, config: TZ, now: NOW });
    const p = report.projection;
    const dec = report.months.find((row) => row.month === '2025-12');
    const jan = report.months.find((row) => row.month === '2026-01');

    assert.equal(p.month, '2026-01');
    assert.equal(p.dayOfMonth, 15);
    assert.equal(p.daysInMonth, 31);
    // Same period = Dec 1..15 only: the identical Dec-20 event must be excluded.
    const round4 = (n) => Math.round(n * 10000) / 10000;
    assert.equal(p.lastMonthSamePeriod, round4(dec.estimated_amount / 2));
    assert.equal(p.monthToDate, jan.estimated_amount);
    assert.equal(p.projected, round4((jan.estimated_amount / 15) * 31));
    assert.equal(p.projectedByLastMonth, round4((dec.estimated_amount / 2 / 15) * 31));
    assert.equal(p.lastMonth, dec.estimated_amount);
    assert.equal(p.momRatio, round4(jan.estimated_amount / (dec.estimated_amount / 2) - 1));
  } finally {
    cleanup();
  }
});

test('model aliases fold into billing pricing; unmapped variants stay unpriced', () => {
  const { db, cleanup } = seededDb();
  try {
    insertEvent(db, { source: 'dsh', eventId: 'a1', modelRaw: 'trae-cn/deepseek-v4.1-flash-max', modelDisplay: 'trae-cn/deepseek-v4.1-flash-max', ts: '2026-01-05T06:00:00.000Z', input: 100_000, output: 10_000, total: 110_000 });
    const base = { clause: '', params: [], range: { label: 'all' }, now: NOW };
    const without = buildBillingReport(db, { ...base, config: TZ });
    const withAlias = buildBillingReport(db, { ...base, config: { ...TZ, modelAliases: { 'trae-cn/deepseek-v4.1-flash-max': 'DeepSeek-V4-Flash' } } });
    assert.equal(without.months[0].estimated_amount, 0, 'unmapped variant contributes no estimate');
    assert.ok(withAlias.months[0].estimated_amount > 0, 'aliased variant inherits the canonical price');
    assert.equal(without.months[0].total_tokens, withAlias.months[0].total_tokens, 'tokens are identical either way');
  } finally {
    cleanup();
  }
});

test('empty database: null projection, no crash', () => {
  const { db, cleanup } = seededDb();
  try {
    const report = buildBillingReport(db, { clause: '', params: [], range: { label: 'all' }, config: TZ, now: NOW });
    assert.deepEqual(report.months, []);
    assert.deepEqual(report.years, []);
    assert.equal(report.projection.projected, null);
    assert.equal(report.projection.monthToDate, 0);
    assert.equal(report.projection.lastMonthSamePeriod, 0, 'no events last month = a real zero, not unknown');
  } finally {
    cleanup();
  }
});
