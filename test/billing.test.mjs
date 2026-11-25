// Billing report: monthly/yearly folds over the cost caliber + a two-rate
// month projection. `now` is pinned so the projection math is assertable.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { buildBillingReport } from '../src/report/billing.mjs';
import { buildReport } from '../src/report/engine.mjs';
import { loadCatalog } from '../src/pricing/catalog.mjs';
import { seedCatalog, upsertPriceRow } from '../src/pricing/store.mjs';
import { makeTempHome, runCli } from './helpers.mjs';

function insertEvent(db, row) {
  db.prepare(
    `INSERT INTO usage_event
       (source, event_id, model_raw, model_display, provider, project_key, status, ts_utc, ts_local_day, input_tokens, cache_read_tokens,
        cache_write_tokens, output_tokens, reasoning_tokens, total_tokens, token_quality, credits, credit_unit, ingested_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'recorded', ?, ?, ?)`,
  ).run(
    row.source,
    row.eventId,
    row.modelRaw ?? null,
    row.modelDisplay ?? null,
    row.provider ?? null,
    row.projectKey ?? null,
    row.status ?? 'completed',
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
  return { db, dbPath: home.dbPath, env: home.env, cleanup: () => { closeDatabase(db); home.cleanup(); } };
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

test('billing CSV exports both monthly and yearly rows with explicit period types', () => {
  const { db, dbPath, env, cleanup } = seededDb();
  try {
    insertEvent(db, { source: 'dsh', eventId: 'csv-dec', modelRaw: 'dfmodel', modelDisplay: 'DeepSeek-V4-Flash', ts: '2025-12-05T06:00:00.000Z', input: 1_000_000, output: 100_000, total: 1_100_000 });
    insertEvent(db, { source: 'qoder', eventId: 'csv-jan', modelRaw: 'qmodel_latest', modelDisplay: 'Qwen3.7-Max', ts: '2026-01-05T06:00:00.000Z', input: 5_000, output: 5_000, total: 10_000, credits: 12.5, creditUnit: 'qoder-credit' });
    const out = `${dbPath}.csv`;
    const result = runCli(['report', 'billing', '--format', 'csv', '--out', out, '--db', dbPath], { env });
    assert.equal(result.status, 0, result.stderr);
    const records = readFileSync(out, 'utf8').split('\n').filter((line) => line && !line.startsWith('#'));
    assert.match(records[0], /^period_type,period,requests,/);
    assert.equal(records.length, 5);
    assert.ok(records.some((line) => line.startsWith('month,2025-12,')));
    assert.ok(records.some((line) => line.startsWith('month,2026-01,')));
    assert.ok(records.some((line) => line.startsWith('year,2025,')));
    assert.ok(records.some((line) => line.startsWith('year,2026,')));
    assert.ok(records.join('\n').includes('qoder-credit 12.5'));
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

test('billing prices mapped models through their exact editor channel', () => {
  const { db, cleanup } = seededDb();
  try {
    insertEvent(db, { source: 'raccoon', eventId: 'bc1', provider: 'Qoder CN', modelRaw: 'sn-qwen-max', modelDisplay: 'sn-qwen-max', ts: '2026-01-05T06:00:00.000Z', input: 1_000_000, output: 0 });
    insertEvent(db, { source: 'qoder', eventId: 'bc2', provider: 'Qoder CN', modelRaw: 'qmodel_latest_preview', modelDisplay: 'qmodel_latest_preview', ts: '2026-01-06T06:00:00.000Z', input: 1_000_000, output: 0 });
    upsertPriceRow(db, {
      modelKey: 'qwen/qwen-max', source: 'raccoon', provider: 'qoder cn', isManual: true,
      currency: 'CNY', unit: '1M tokens', input: 2, output: 8,
      version: 'manual-raccoon', fetchedAt: '2026-11-20T00:00:00.000Z', confidence: 'official',
    });
    upsertPriceRow(db, {
      modelKey: 'qwen/qwen-max', source: 'qoder', isManual: true,
      currency: 'CNY', unit: '1M tokens', input: 4, output: 12,
      version: 'manual-qoder', fetchedAt: '2026-11-20T00:00:00.000Z', confidence: 'official',
    });
    const config = {
      ...TZ,
      modelMappings: [
        { source: 'raccoon', raw: 'sn-qwen-max', model: 'qwen/qwen-max', name: 'Qwen-Max' },
        { source: 'qoder', raw: 'qmodel_latest_preview', model: 'qwen/qwen-max', name: 'Qwen-Max' },
      ],
    };
    const report = buildBillingReport(db, { clause: '', params: [], range: { label: 'all' }, config, now: NOW });
    assert.equal(report.months[0].estimated_amount, 6);
    assert.equal(report.months[0].priced_token_ratio, 1);
  } finally {
    cleanup();
  }
});

test('billing keeps mixed currencies separate in months, years and projections', () => {
  const { db, cleanup } = seededDb();
  try {
    insertEvent(db, { source: 'raccoon', eventId: 'cur1', modelRaw: 'shared', modelDisplay: 'shared', ts: '2026-01-05T06:00:00.000Z', input: 1_000_000 });
    insertEvent(db, { source: 'qoder', eventId: 'cur2', modelRaw: 'shared', modelDisplay: 'shared', ts: '2026-01-06T06:00:00.000Z', input: 1_000_000 });
    upsertPriceRow(db, {
      modelKey: 'vendor/model', source: 'raccoon', isManual: true,
      currency: 'CNY', unit: '1M tokens', input: 2, output: 8,
      version: 'manual-raccoon', fetchedAt: '2026-11-20T00:00:00.000Z', confidence: 'official',
    });
    upsertPriceRow(db, {
      modelKey: 'vendor/model', source: 'qoder', isManual: true,
      currency: 'USD', unit: '1M tokens', input: 5, output: 8,
      version: 'manual-qoder', fetchedAt: '2026-11-20T00:00:00.000Z', confidence: 'assumed',
    });
    const config = {
      ...TZ,
      modelMappings: [
        { source: 'raccoon', raw: 'shared', model: 'vendor/model', name: 'Model' },
        { source: 'qoder', raw: 'shared', model: 'vendor/model', name: 'Model' },
      ],
    };
    const report = buildBillingReport(db, { clause: '', params: [], range: { label: 'all' }, config, now: NOW });
    assert.equal(report.months[0].estimated_amount, null);
    assert.deepEqual(report.months[0].estimated_amounts_by_currency, { CNY: 2, USD: 5 });
    assert.equal(report.months[0].official_amount, 2);
    assert.equal(report.months[0].assumed_amount, 5);
    assert.equal(report.months[0].amountsByCurrency, undefined);
    assert.equal(report.years[0].estimated_amount, null);
    assert.deepEqual(report.years[0].estimated_amounts_by_currency, { CNY: 2, USD: 5 });
    assert.equal(report.projection.monthToDate, null);
    assert.equal(report.projection.projected, null);
    assert.deepEqual(report.projection.monthToDateAmountsByCurrency, { CNY: 2, USD: 5 });
    assert.deepEqual(report.projection.projectedAmountsByCurrency, { CNY: 4.1333, USD: 10.3333 });
    assert.equal(report.summary.currency, null);
  } finally {
    cleanup();
  }
});

test('D30 billing ignores time range while keeping source and model filters', () => {
  const { db, dbPath, env, cleanup } = seededDb();
  try {
    insertEvent(db, { source: 'dsh', eventId: 'oct', projectKey: 'alpha', modelRaw: 'dfmodel', modelDisplay: 'DeepSeek-V4-Flash', ts: '2026-10-05T06:00:00.000Z', input: 1_000_000 });
    insertEvent(db, { source: 'dsh', eventId: 'nov', projectKey: 'alpha', modelRaw: 'dfmodel', modelDisplay: 'DeepSeek-V4-Flash', ts: '2026-11-05T06:00:00.000Z', input: 1_000_000 });
    insertEvent(db, { source: 'qoder', eventId: 'other', modelRaw: 'qmodel_latest', modelDisplay: 'Qwen3.7-Max', ts: '2026-11-06T06:00:00.000Z', input: 100 });

    const report = buildReport(db, {
      kind: 'billing', flags: { range: '7d', source: 'dsh' }, config: TZ, now: '2026-11-10T10:00:00.000Z',
    });
    assert.deepEqual(report.months.map((row) => row.month), ['2026-10', '2026-11']);
    assert.equal(report.months.reduce((sum, row) => sum + row.requests, 0), 2);
    assert.equal(report.range.label, 'all');
    insertEvent(db, { source: 'dsh', eventId: 'nonmatching', projectKey: 'beta', status: 'error', modelRaw: 'gfmodel', modelDisplay: 'GLM-5.3-Flash', ts: '2026-11-07T06:00:00.000Z', input: 100 });
    for (const filters of [
      { model: 'DeepSeek-V4-Flash' },
      { project: 'alpha' },
      { status: 'completed' },
      { since: '2026-11-01', until: '2026-11-10', model: 'DeepSeek-V4-Flash' },
    ]) {
      const filtered = buildReport(db, {
        kind: 'billing', flags: { range: '7d', source: 'dsh', ...filters }, config: TZ, now: '2026-11-10T10:00:00.000Z',
      });
      assert.equal(filtered.months.reduce((sum, row) => sum + row.requests, 0), 2);
    }

    const out = `${dbPath}.billing.md`;
    const exported = runCli(['report', 'billing', '--range', '7d', '--out', out, '--db', dbPath], { env });
    assert.equal(exported.status, 0, exported.stderr);
    assert.match(readFileSync(out, 'utf8'), /window=all/);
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
