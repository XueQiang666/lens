import assert from 'node:assert/strict';
import { test } from 'node:test';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { buildReport } from '../src/report/engine.mjs';
import { loadCatalog, validateCatalog } from '../src/pricing/catalog.mjs';
import {
  buildPriceIndex,
  effectivePrices,
  latestPriceSummary,
  resolvePrice,
  seedCatalog,
  upsertPriceRow,
} from '../src/pricing/store.mjs';
import { bucketCost, parsePeakRule, periodFor } from '../src/pricing/peak.mjs';
import { resolveModelIdentity } from '../src/pricing/model-identity.mjs';
import * as holidays from '../src/pricing/holidays.mjs';
import { makeTempHome } from './helpers.mjs';

const CONFIG = { timezone: 'Asia/Shanghai' };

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
    '2026-11-19T13:00:00.000Z',
  );
}

function seededDb() {
  const home = makeTempHome();
  const db = openDatabase(home.dbPath);
  const catalog = loadCatalog();
  seedCatalog(db, catalog);
  return { db, catalog, cleanup: () => { closeDatabase(db); home.cleanup(); } };
}

test('bundled catalog is valid, versioned and sourced', () => {
  const catalog = loadCatalog();
  assert.equal(catalog.currency, 'CNY');
  assert.equal(catalog.unit, '1M tokens');
  assert.match(catalog.version, /^\d{4}\.\d{2}\.\d{2}$/);
  assert.ok(!Number.isNaN(Date.parse(catalog.fetchedAt)));
  assert.ok(catalog.models.length >= 10);
  for (const model of catalog.models) {
    assert.ok(model.key, 'model key required');
    assert.ok(model.keys.includes(model.key) || model.key, 'alias list present');
    assert.ok(model.source || catalog.source, `source missing for ${model.key}`);
    assert.ok(['official', 'assumed'].includes(model.confidence), `confidence missing for ${model.key}`);
  }
});

test('D141 negative prices are rejected by catalog, store and the database guard', () => {
  const catalog = structuredClone(loadCatalog());
  if (catalog.models[0].peak) catalog.models[0].peak.input = -1;
  else catalog.models[0].input = -1;
  assert.throws(() => validateCatalog(catalog), /non-negative/i);

  const { db, cleanup } = seededDb();
  try {
    assert.throws(() => upsertPriceRow(db, {
      modelKey: 'negative-store', currency: 'CNY', unit: '1M tokens', input: -1, output: 1,
      version: 'bad', fetchedAt: '2026-12-01T00:00:00.000Z',
    }), /non-negative/i);
    assert.throws(() => db.prepare(`INSERT INTO model_price
      (model_key, source, provider, is_manual, currency, unit, input_price, output_price, fetched_at)
      VALUES ('negative-direct', '', '', 0, 'CNY', '1M tokens', -1, 1, '2026-12-01T00:00:00.000Z')`).run(),
    /non-negative/i);
  } finally {
    cleanup();
  }
});

test('D142-D146 pricing boundaries reject ambiguity, bad time/peak rules and over-subset tokens', () => {
  const home = makeTempHome();
  const db = openDatabase(home.dbPath);
  try {
    const base = structuredClone(loadCatalog());
    const duplicate = structuredClone(base);
    duplicate.models[1].keys = [...duplicate.models[1].keys, duplicate.models[0].keys[0]];
    assert.throws(() => validateCatalog(duplicate), /alias/i);

    const badPeak = structuredClone(base);
    badPeak.models[0].peakRule = { ...badPeak.models[0].peakRule, windows: '09:00-12:00' };
    assert.throws(() => validateCatalog(badPeak), /windows/i);

    const partial = {
      currency: 'CNY', unit: '1M tokens', version: 'atomic', fetchedAt: '2026-12-01T00:00:00.000Z',
      models: [
        { key: 'ok-model', keys: ['ok-model'], input: 1, output: 1 },
        { key: '', keys: ['broken'], input: 1, output: 1 },
      ],
    };
    assert.throws(() => seedCatalog(db, partial), /modelKey/);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM model_price').get().c, 0, 'a failed seed leaves no half catalog');

    const price = (version, fetchedAt) => ({
      modelKey: 'dated', currency: 'CNY', unit: '1M tokens', input: 1, output: 1,
      version, fetchedAt,
    });
    upsertPriceRow(db, price('old-offset', '2026-11-20T10:00:00+08:00'));
    upsertPriceRow(db, price('new-utc', '2026-11-20T03:00:00Z'));
    const effective = [...effectivePrices(db).values()].find((row) => row.model_key === 'dated');
    assert.equal(effective.version, 'new-utc', 'offsets must compare as instants, not strings');

    const cost = bucketCost(
      { inputTokens: 10, cacheReadTokens: 20, outputTokens: 10, reasoningTokens: 20 },
      { input: 1, cacheRead: 2, output: 1, reasoning: 3 },
    );
    assert.deepEqual(cost.invalidSubsets, ['cacheRead', 'reasoning']);
    assert.ok(Math.abs(cost.amount - 0.00005) < 1e-12, JSON.stringify(cost));
  } finally {
    closeDatabase(db);
    home.cleanup();
  }
});

test('seeding is idempotent and keeps the price version on every row', () => {
  const { db, catalog, cleanup } = seededDb();
  try {
    const first = db.prepare('SELECT COUNT(*) AS c FROM model_price').get().c;
    assert.equal(first, catalog.models.length);
    const again = seedCatalog(db, catalog);
    assert.equal(again.inserted, 0);
    assert.equal(again.updated, catalog.models.length);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM model_price').get().c, first);
    const row = db.prepare("SELECT * FROM model_price WHERE model_key = 'deepseek-v4.1-flash'").get();
    assert.equal(row.version, catalog.version);
    assert.equal(row.currency, 'CNY');
    assert.equal(row.unit, '1M tokens');
    assert.equal(row.fetched_at, catalog.fetchedAt);
    assert.match(row.source_url, /^https:\/\//);
    assert.equal(row.confidence, 'assumed');
    assert.ok(JSON.parse(row.aliases_json).includes('dfmodel'));
  } finally {
    cleanup();
  }
});

test('exact alias resolution covers raw ids, provider prefixes and display names', () => {
  const { db, cleanup } = seededDb();
  try {
    const index = buildPriceIndex(effectivePrices(db));
    const cases = [
      ['dfmodel', 'DeepSeek-V4-Flash', 'deepseek-v4.1-flash'],
      ['group/auto-deepseek-v4-1-flash', null, 'deepseek-v4.1-flash'],
      ['raccoon/sn-deepseek-v4-1-flash-1017', null, 'deepseek-v4.1-flash'],
      ['gfmodel', 'GLM-5.3-Flash', 'glm-5.3-flash'],
      ['qfmodel', 'Qwen3.8-Flash', 'qwen3.8-flash'],
      ['qmodel_38max', 'Qwen3.8-Max', 'qwen3.8-max'],
      ['mmodel', 'MiniMax-M3', 'minimax-m3'],
      [null, 'Kimi-K3', 'kimi-k3'],
    ];
    for (const [raw, display, expected] of cases) {
      const price = resolvePrice(index, { modelRaw: raw, modelDisplay: display });
      assert.ok(price, `no price for ${raw ?? display}`);
      assert.equal(price.model_key, expected, `${raw ?? display} resolved to ${price.model_key}`);
    }
    // No fuzzy matching: an unknown model stays explicitly unpriced.
    assert.equal(resolvePrice(index, { modelRaw: 'qmodel_latest', modelDisplay: 'Qwen3.7-Max' }), null);
    assert.equal(resolvePrice(index, { modelRaw: 'auto/hy4free', modelDisplay: 'auto/hy4free' }), null);
  } finally {
    cleanup();
  }
});

test('an explicit model mapping never falls back to another models raw alias price', () => {
  const { db, cleanup } = seededDb();
  try {
    const index = buildPriceIndex(effectivePrices(db));
    const price = resolvePrice(index, {
      modelKey: 'vendor/model-a',
      modelRaw: 'dfmodel',
      modelDisplay: 'DeepSeek-V4-Flash',
      matched: true,
    });
    assert.equal(price, null);
  } finally {
    cleanup();
  }
});

test('resolveModelIdentity output prices by its raw name when no mapping applies', () => {
  const { db, cleanup } = seededDb();
  try {
    const index = buildPriceIndex(effectivePrices(db));
    // No alias maps this model, so the price row is only reachable through the
    // raw id that `resolveModelIdentity` reports as `raw` (not `modelRaw`).
    const identity = resolveModelIdentity(CONFIG, {
      source: 'workbuddy',
      modelRaw: 'deepseek-v4.1-flash',
      modelDisplay: 'DeepSeek V4.1 Flash',
    });
    assert.equal(identity.matched, false);
    assert.equal(identity.raw, 'deepseek-v4.1-flash');
    const price = resolvePrice(index, identity);
    assert.ok(price, 'identity with an unmapped display name should still price by raw id');
    assert.equal(price.model_key, 'deepseek-v4.1-flash');
  } finally {
    cleanup();
  }
});

test('peak periods follow the Beijing weekday windows', () => {
  const { db, cleanup } = seededDb();
  try {
    const row = db.prepare("SELECT * FROM model_price WHERE model_key = 'deepseek-v4.1-flash'").get();
    const rule = parsePeakRule(row);
    assert.ok(rule);
    // SQLite %w: 0 Sunday .. 6 Saturday; hour is the local hour.
    assert.equal(periodFor(rule, 4, 10), 'peak');
    assert.equal(periodFor(rule, 4, 15), 'peak');
    assert.equal(periodFor(rule, 4, 12), 'offpeak');
    assert.equal(periodFor(rule, 4, 20), 'offpeak');
    assert.equal(periodFor(rule, 6, 10), 'offpeak');
    assert.equal(periodFor(null, 4, 10), 'flat');
    for (const [hour, expected] of [[8.9833, 'offpeak'], [9, 'peak'], [11.9833, 'peak'], [12, 'offpeak'], [13.9833, 'offpeak'], [14, 'peak'], [17.9833, 'peak'], [18, 'offpeak']]) {
      assert.equal(periodFor(rule, 4, hour), expected, `boundary ${hour}`);
    }
    assert.equal(periodFor({ ...rule, windows: [['09:30', '10:30']] }, 4, 9.5), 'peak');
    assert.equal(periodFor({ ...rule, windows: [['09:30', '10:30']] }, 4, 9.25), 'offpeak');
  } finally {
    cleanup();
  }
});

test('bucket cost charges cache-read and reasoning at their own rate without double counting', () => {
  const prices = { input: 2, output: 8, cacheRead: 0.04, cacheWrite: null, reasoning: null };
  const peak = bucketCost(
    { inputTokens: 1_000_000, cacheReadTokens: 200_000, outputTokens: 100_000, reasoningTokens: 40_000 },
    { ...prices, reasoning: 8 },
  );
  assert.equal(peak.amount.toFixed(3), '2.408');
  const flat = bucketCost({ inputTokens: 1_000_000, outputTokens: 100_000 }, { ...prices, reasoning: 8 });
  assert.equal(flat.amount.toFixed(3), '2.800');
  // cacheWrite is a SUBSET of input (minimax/dsh fold it in): with no own rate
  // it falls back to the input rate, never reported as a missing price.
  const missing = bucketCost({ inputTokens: 1_000_000, cacheWriteTokens: 10_000 }, prices);
  assert.deepEqual(missing.missing, []);
  assert.equal(missing.amount.toFixed(3), '2.000', 'the whole input is charged once at the input rate');
});

test('D06 cacheWrite inside input is never double counted, with or without its own rate', () => {
  // minimax caliber: input = uncached + cacheRead + cacheWrite (all folded in).
  // 26151 input contains 26151 cacheWrite; output 63.
  const bucket = { inputTokens: 26151, cacheReadTokens: 0, cacheWriteTokens: 26151, outputTokens: 63, reasoningTokens: 0 };
  const noWriteRate = { input: 2.1, output: 8.4, cacheRead: 0.42, cacheWrite: null, reasoning: null };
  const withWriteRate = { ...noWriteRate, cacheWrite: 2.6 };

  const a = bucketCost(bucket, noWriteRate);
  const b = bucketCost(bucket, withWriteRate);
  // Without an own rate the write tokens price at the input rate: one charge.
  const expectedA = (26151 * 2.1 + 63 * 8.4) / 1e6;
  assert.equal(Number(a.amount.toFixed(6)), Number(expectedA.toFixed(6)));
  assert.deepEqual(a.missing, [], 'no phantom missing cacheWrite price');
  // With an own rate the write tokens price at that rate INSTEAD of the input
  // rate (differential), never on top of it.
  const expectedB = (26151 * 2.6 + 63 * 8.4) / 1e6;
  assert.equal(Number(b.amount.toFixed(6)), Number(expectedB.toFixed(6)));
  assert.ok(b.amount < expectedA * 1.5, 'the own rate replaces, not doubles');

  // Mixed bucket: fresh + cacheRead + cacheWrite all inside input.
  const mixed = { inputTokens: 1_000_000, cacheReadTokens: 200_000, cacheWriteTokens: 100_000, outputTokens: 100_000, reasoningTokens: 0 };
  const m = bucketCost(mixed, { input: 2, output: 8, cacheRead: 0.04, cacheWrite: 2.5, reasoning: null });
  // fresh = 1M - 200k - 100k = 700k at 2; read 200k at 0.04; write 100k at 2.5; out 100k at 8.
  const expectedM = (700_000 * 2 + 200_000 * 0.04 + 100_000 * 2.5 + 100_000 * 8) / 1e6;
  assert.equal(Number(m.amount.toFixed(6)), Number(expectedM.toFixed(6)));
});

test('D27 cacheRead without an own rate falls back to input instead of free tokens', () => {
  const result = bucketCost(
    { inputTokens: 1_000_000, cacheReadTokens: 900_000, outputTokens: 0 },
    { input: 2, output: 8, cacheRead: null, cacheWrite: null, reasoning: null },
  );
  assert.equal(result.amount, 2);
  assert.deepEqual(result.missing, []);
});

test('D27 cost report treats cacheRead fallback tokens as fully priced', () => {
  const { db, cleanup } = seededDb();
  try {
    upsertPriceRow(db, {
      modelKey: 'deepseek-v4.1-flash', isManual: true,
      currency: 'CNY', unit: '1M tokens', input: 2, output: 8, cacheRead: null,
      version: 'manual-no-cache-read', fetchedAt: '2026-11-25T00:00:00.000Z', confidence: 'official',
      aliasesJson: JSON.stringify(['dfmodel', 'DeepSeek-V4-Flash']),
    });
    insertEvent(db, {
      source: 'dsh', eventId: 'cache-fallback', modelRaw: 'dfmodel', modelDisplay: 'DeepSeek-V4-Flash',
      ts: '2026-11-19T02:00:00.000Z', input: 1_000_000, cacheRead: 900_000, output: 0,
    });
    const report = buildReport(db, { kind: 'cost', flags: {}, config: CONFIG });
    assert.equal(report.summary.estimatedAmount, 2);
    assert.equal(report.summary.pricedTokenRatio, 1);
    assert.equal(report.summary.unpricedTokens, 0);
    assert.equal(report.summary.missingPriceFields.includes('cacheRead'), false);
    const matrix = buildReport(db, { kind: 'matrix', flags: {}, config: CONFIG });
    const billing = buildReport(db, { kind: 'billing', flags: {}, config: CONFIG, now: '2026-11-25T00:00:00.000Z' });
    assert.equal(matrix.summary.estimatedAmount, 2);
    assert.equal(matrix.summary.pricedTokenRatio, 1);
    assert.equal(billing.months[0].estimated_amount, 2);
    assert.equal(billing.months[0].priced_token_ratio, 1);

    upsertPriceRow(db, {
      modelKey: 'deepseek-v4.1-flash', isManual: true,
      currency: 'CNY', unit: '1M tokens', input: 2, output: 8, cacheRead: 0.5,
      version: 'manual-no-cache-read', fetchedAt: '2026-11-25T00:00:00.000Z', confidence: 'official',
      aliasesJson: JSON.stringify(['dfmodel', 'DeepSeek-V4-Flash']),
    });
    assert.equal(buildReport(db, { kind: 'cost', flags: {}, config: CONFIG }).summary.estimatedAmount, 0.65);
    assert.equal(buildReport(db, { kind: 'matrix', flags: {}, config: CONFIG }).summary.estimatedAmount, 0.65);
    assert.equal(buildReport(db, { kind: 'billing', flags: {}, config: CONFIG, now: '2026-11-25T00:00:00.000Z' }).months[0].estimated_amount, 0.65);
  } finally {
    cleanup();
  }
});

test('D27 missing parent prices stay unpriced even when a price row exists', () => {
  const { db, cleanup } = seededDb();
  try {
    upsertPriceRow(db, {
      modelKey: 'deepseek-v4.1-flash', isManual: true,
      currency: 'CNY', unit: '1M tokens', input: null, output: 8, cacheRead: null,
      version: 'manual-missing-input', fetchedAt: '2026-11-25T00:00:00.000Z', confidence: 'official',
      aliasesJson: JSON.stringify(['dfmodel', 'DeepSeek-V4-Flash']),
    });
    insertEvent(db, {
      source: 'dsh', eventId: 'missing-input', modelRaw: 'dfmodel', modelDisplay: 'DeepSeek-V4-Flash',
      ts: '2026-11-19T02:00:00.000Z', input: 1_000_000, cacheRead: 900_000, output: 0,
    });
    const cost = buildReport(db, { kind: 'cost', flags: {}, config: CONFIG });
    assert.equal(cost.summary.pricedTokenRatio, 0);
    assert.equal(cost.summary.unpricedTokens, 1_000_000);
    assert.equal(cost.rows[0].partial, true);
    assert.ok(cost.summary.missingPriceFields.includes('input'));
    const matrix = buildReport(db, { kind: 'matrix', flags: {}, config: CONFIG });
    assert.equal(matrix.summary.pricedTokenRatio, 0);
    assert.equal(matrix.summary.unpricedModels, 1);
    assert.equal(matrix.rows[0].partial, true);
    const billing = buildReport(db, { kind: 'billing', flags: {}, config: CONFIG, now: '2026-11-25T00:00:00.000Z' });
    assert.equal(billing.months[0].priced_token_ratio, 0);
    assert.equal(billing.months[0].unpriced_tokens, 1_000_000);
    assert.equal(billing.months[0].pricing_partial, true);

    upsertPriceRow(db, {
      modelKey: 'deepseek-v4.1-flash', isManual: true,
      currency: 'CNY', unit: '1M tokens', input: 2, output: null, cacheRead: null,
      version: 'manual-missing-input', fetchedAt: '2026-11-25T00:00:00.000Z', confidence: 'official',
      aliasesJson: JSON.stringify(['dfmodel', 'DeepSeek-V4-Flash']),
    });
    db.prepare("UPDATE usage_event SET output_tokens = 100, total_tokens = 1100000 WHERE event_id = 'missing-input'").run();
    const partial = buildReport(db, { kind: 'cost', flags: {}, config: CONFIG });
    assert.equal(partial.summary.estimatedAmount, 2, 'known input amount is retained while coverage stays partial');
    assert.equal(partial.summary.pricedTokenRatio, 0);
    assert.equal(partial.summary.unpricedTokens, 1_100_000);
  } finally {
    cleanup();
  }
});

test('cost report splits peak/off-peak, keeps credits separate and lists unpriced models', () => {
  const { db, cleanup } = seededDb();
  try {
    insertEvent(db, { source: 'dsh', eventId: 'p1', modelRaw: 'dfmodel', modelDisplay: 'DeepSeek-V4-Flash', ts: '2026-11-19T02:00:00.000Z', input: 1_000_000, cacheRead: 200_000, output: 100_000, reasoning: 40_000, total: 1_100_000 });
    insertEvent(db, { source: 'dsh', eventId: 'p2', modelRaw: 'dfmodel', modelDisplay: 'DeepSeek-V4-Flash', ts: '2026-11-19T12:00:00.000Z', input: 1_000_000, output: 100_000, total: 1_100_000 });
    insertEvent(db, { source: 'qoder', eventId: 'p3', modelRaw: 'qmodel_latest', modelDisplay: 'Qwen3.7-Max', ts: '2026-11-19T05:00:00.000Z', input: 5_000, output: 5_000, total: 10_000, credits: 12.5, creditUnit: 'qoder-credit' });
    insertEvent(db, { source: 'zcode', eventId: 'p4', modelRaw: 'gfmodel', modelDisplay: 'GLM-5.3-Flash', ts: '2026-11-19T06:00:00.000Z', input: 100_000, output: 10_000, total: 110_000 });

    const report = buildReport(db, { kind: 'cost', flags: {}, config: CONFIG });
    const deepseek = report.rows.find((row) => row.model_key === 'deepseek-v4.1-flash');
    assert.equal(deepseek.requests, 2);
    assert.equal(deepseek.estimated_amount, 3.808);
    assert.equal(deepseek.periods.peak_amount, 2.408);
    assert.equal(deepseek.periods.offpeak_amount, 1.4);
    assert.equal(deepseek.periods.peak_tokens, 1_100_000);
    assert.equal(deepseek.periods.offpeak_tokens, 1_100_000);

    const unpriced = report.rows.find((row) => !row.priced);
    assert.equal(unpriced.model, 'Qwen3.7-Max');
    assert.equal(unpriced.credits, 12.5);
    assert.equal(unpriced.estimated_amount, null);

    assert.equal(report.summary.estimatedAmount, 3.916);
    assert.equal(report.summary.realCredits, 12.5);
    assert.deepEqual(report.summary.creditsBySource, { qoder: 12.5 });
    assert.equal(report.summary.unpricedModels, 1);
    assert.equal(report.summary.priceVersions.length, 1);
    assert.match(report.summary.priceFetchedAt, /^2026-09-23/);
    assert.ok(report.summary.priceSources.every((url) => url.startsWith('https://')));
  } finally {
    cleanup();
  }
});

test('D29 peak pricing uses the rule timezone and excludes published holidays', () => {
  const { db, cleanup } = seededDb();
  try {
    insertEvent(db, {
      source: 'dsh', eventId: 'holiday', modelRaw: 'dfmodel', modelDisplay: 'DeepSeek-V4-Flash',
      ts: '2026-10-01T02:00:00.000Z', input: 1_000_000, output: 0,
    });
    insertEvent(db, {
      source: 'dsh', eventId: 'weekday', modelRaw: 'dfmodel', modelDisplay: 'DeepSeek-V4-Flash',
      ts: '2026-11-19T01:00:00.000Z', input: 1_000_000, output: 0,
    });
    const report = buildReport(db, { kind: 'cost', flags: {}, config: { timezone: 'UTC' } });
    const row = report.rows.find((entry) => entry.model_key === 'deepseek-v4.1-flash');
    assert.equal(row.estimated_amount, 3);
    assert.equal(row.periods.peak_amount, 2);
    assert.equal(row.periods.offpeak_amount, 1);
    assert.deepEqual(report.summary.peakCalendarVersions, ['2026.11.29']);
    assert.equal(report.summary.peakCalendarCovered, true);
  } finally {
    cleanup();
  }
});

test('D29 fractional-hour rule timezones keep minute buckets separate', () => {
  const { db, cleanup } = seededDb();
  try {
    upsertPriceRow(db, {
      modelKey: 'kathmandu-model', isManual: true,
      currency: 'CNY', unit: '1M tokens', input: 1, output: 4,
      peakRuleJson: JSON.stringify({
        // D64: the rule opts out of the holiday calendar, so the peak split
        // stays available in a timezone the bundled calendar cannot describe.
        timezone: 'Asia/Kathmandu', excludeHolidays: false, weekdays: [1, 2, 3, 4, 5],
        windows: [['09:00', '12:00']], peak: { input: 2, output: 8 }, offpeak: { input: 1, output: 4 },
      }),
      version: 'manual-kathmandu', fetchedAt: '2026-11-25T00:00:00.000Z', confidence: 'official',
      aliasesJson: JSON.stringify(['kathmandu-model']),
    });
    insertEvent(db, { source: 'dsh', eventId: 'before', modelRaw: 'kathmandu-model', ts: '2026-11-19T03:00:00.000Z', input: 1_000_000 });
    insertEvent(db, { source: 'dsh', eventId: 'after', modelRaw: 'kathmandu-model', ts: '2026-11-19T03:30:00.000Z', input: 1_000_000 });
    const report = buildReport(db, { kind: 'cost', flags: {}, config: { timezone: 'UTC' } });
    assert.equal(report.summary.estimatedAmount, 3);
    assert.equal(report.rows[0].periods.offpeak_amount, 1);
    assert.equal(report.rows[0].periods.peak_amount, 2);
    assert.equal(report.summary.peakCalendarCovered, true);
    assert.deepEqual(report.summary.peakCalendarVersions, [], 'opting out means no calendar version was applied');
  } finally {
    cleanup();
  }
});

test('D64 a rule timezone the calendar cannot describe is priced flat and marked', () => {
  const { db, cleanup } = seededDb();
  try {
    upsertPriceRow(db, {
      modelKey: 'kathmandu-model', isManual: true,
      currency: 'CNY', unit: '1M tokens', input: 1, output: 4,
      peakRuleJson: JSON.stringify({
        timezone: 'Asia/Kathmandu', weekdays: [1, 2, 3, 4, 5],
        windows: [['09:00', '12:00']], peak: { input: 2, output: 8 }, offpeak: { input: 1, output: 4 },
      }),
      version: 'manual-kathmandu', fetchedAt: '2026-11-25T00:00:00.000Z', confidence: 'official',
      aliasesJson: JSON.stringify(['kathmandu-model']),
    });
    insertEvent(db, { source: 'dsh', eventId: 'before', modelRaw: 'kathmandu-model', ts: '2026-11-19T03:00:00.000Z', input: 1_000_000 });
    insertEvent(db, { source: 'dsh', eventId: 'after', modelRaw: 'kathmandu-model', ts: '2026-11-19T03:30:00.000Z', input: 1_000_000 });
    const report = buildReport(db, { kind: 'cost', flags: {}, config: { timezone: 'UTC' } });
    assert.equal(report.rows[0].peak_calendar_covered, false);
    assert.equal(report.rows[0].estimated_amount, 2, 'both hours fall back to the flat base rate instead of a guessed band');
    assert.equal(report.rows[0].periods.peak_amount, 0);
    assert.equal(report.rows[0].periods.offpeak_amount, 0);
    assert.equal(report.summary.peakCalendarCovered, false);
    assert.equal(report.summary.peakCalendarUncoveredRows, 1);
  } finally {
    cleanup();
  }
});

test('D64 uncovered holiday years are priced flat and marked instead of silently claimed complete', () => {
  const { db, cleanup } = seededDb();
  try {
    insertEvent(db, {
      source: 'dsh', eventId: 'future-holiday', modelRaw: 'dfmodel', modelDisplay: 'DeepSeek-V4-Flash',
      ts: '2027-10-01T02:00:00.000Z', input: 1_000_000, output: 0,
    });
    const report = buildReport(db, { kind: 'cost', flags: {}, config: { timezone: 'UTC' } });
    const row = report.rows.find((entry) => entry.model_key === 'deepseek-v4.1-flash');
    assert.equal(row.peak_calendar_covered, false, 'the row itself says the calendar did not cover its date');
    assert.equal(row.estimated_amount, 1, 'a Friday inside the peak window is billed flat, not at the peak band');
    assert.equal(row.periods.peak_amount, 0);
    assert.equal(row.periods.offpeak_amount, 0);
    assert.equal(row.periods.peak_tokens, 0);
    assert.equal(report.summary.peakCalendarCovered, false);
    assert.equal(report.summary.peakCalendarUncoveredRows, 1);
    assert.deepEqual(report.summary.peakCalendarVersions, []);
  } finally {
    cleanup();
  }
});

test('D64 the row-level calendar marker separates covered rows from guessed ones', () => {
  const { db, cleanup } = seededDb();
  try {
    insertEvent(db, {
      source: 'dsh', eventId: 'covered', modelRaw: 'dfmodel', modelDisplay: 'DeepSeek-V4-Flash',
      ts: '2026-11-19T01:00:00.000Z', input: 1_000_000, output: 0,
    });
    insertEvent(db, {
      source: 'dsh', eventId: 'uncovered', modelRaw: 'deepseek-v4-pro', modelDisplay: 'DeepSeek-V4-Pro',
      ts: '2027-10-01T02:00:00.000Z', input: 1_000_000, output: 0,
    });
    const report = buildReport(db, { kind: 'cost', flags: {}, config: { timezone: 'UTC' } });
    const covered = report.rows.find((entry) => entry.model_key === 'deepseek-v4.1-flash');
    const guessed = report.rows.find((entry) => entry.model_key === 'deepseek-v4-pro');
    assert.equal(covered.peak_calendar_covered, true);
    assert.equal(guessed.peak_calendar_covered, false);
    assert.equal(report.summary.peakCalendarCovered, false, 'the summary still aggregates to "not fully covered"');
    assert.equal(report.summary.peakCalendarUncoveredRows, 1);
  } finally {
    cleanup();
  }
});

test('D65 makeup workdays are priced as peak even though they fall on a weekend', () => {
  const { db, cleanup } = seededDb();
  try {
    // 2026-10-10 is a Saturday, but 国办发明电〔2025〕7号 makes it a work day.
    insertEvent(db, { source: 'dsh', eventId: 'makeup', modelRaw: 'dfmodel', modelDisplay: 'DeepSeek-V4-Flash', ts: '2026-10-10T02:00:00.000Z', input: 1_000_000, output: 0 });
    // An ordinary Saturday stays off-peak, and a published holiday stays off-peak.
    insertEvent(db, { source: 'dsh', eventId: 'weekend', modelRaw: 'dfmodel', modelDisplay: 'DeepSeek-V4-Flash', ts: '2026-10-17T02:00:00.000Z', input: 1_000_000, output: 0 });
    insertEvent(db, { source: 'dsh', eventId: 'holiday', modelRaw: 'dfmodel', modelDisplay: 'DeepSeek-V4-Flash', ts: '2026-10-01T02:00:00.000Z', input: 1_000_000, output: 0 });
    const report = buildReport(db, { kind: 'cost', flags: {}, config: { timezone: 'UTC' } });
    const row = report.rows.find((entry) => entry.model_key === 'deepseek-v4.1-flash');
    assert.equal(row.estimated_amount, 4, 'makeup 2 + weekend 1 + holiday 1');
    assert.equal(row.periods.peak_amount, 2);
    assert.equal(row.periods.offpeak_amount, 2);
    assert.equal(row.periods.peak_tokens, 1_000_000);
    assert.equal(row.periods.offpeak_tokens, 2_000_000);
  } finally {
    cleanup();
  }
});

test('D65 periodFor lets a makeup workday override the weekday list', () => {
  const rule = { weekdays: [1, 2, 3, 4, 5], windows: [['09:00', '12:00']], peak: { input: 2 }, offpeak: { input: 1 } };
  assert.equal(periodFor(rule, 6, 10), 'offpeak');
  assert.equal(periodFor(rule, 6, 10, { makeupWorkday: true }), 'peak');
  assert.equal(periodFor(rule, 0, 10, { makeupWorkday: true }), 'peak');
  assert.equal(periodFor(rule, 0, 10), 'offpeak');
  assert.equal(periodFor(null, 6, 10, { makeupWorkday: true }), 'flat');
});

test('D65 the bundled calendar declares its makeup workdays and schema version', () => {
  assert.equal(holidays.HOLIDAY_CALENDAR_VERSION, '2026.11.29');
  assert.deepEqual(holidays.HOLIDAY_CALENDAR_WARNINGS, [], 'the bundled calendar satisfies the current schema');
  assert.equal(holidays.holidayStatus({}, '2026-10-10').isMakeupWorkday, true);
  assert.equal(holidays.holidayStatus({}, '2026-10-17').isMakeupWorkday, false);
  assert.equal(holidays.holidayStatus({}, '2026-10-01').isHoliday, true);
  assert.equal(holidays.holidayStatus({}, '2026-10-01').isMakeupWorkday, false);
  // A year outside the calendar cannot answer either question, so both are
  // reported as unknown rather than "not a makeup day".
  assert.equal(holidays.holidayStatus({}, '2027-10-10').covered, false);
  assert.equal(holidays.holidayStatus({}, '2027-10-10').isMakeupWorkday, false);
  assert.equal(holidays.holidayStatus({ excludeHolidays: false }, '2026-10-10').covered, true);
  assert.equal(holidays.holidayStatus({ excludeHolidays: false }, '2026-10-10').isMakeupWorkday, false);
});

test('a manual price set supersedes the effective row but keeps the old version', () => {
  const { db, cleanup } = seededDb();
  try {
    upsertPriceRow(db, {
      modelKey: 'qwen3.7-max',
      currency: 'CNY',
      unit: '1M tokens',
      input: 10,
      output: 30,
      cacheRead: 1,
      cacheWrite: null,
      reasoning: null,
      peakRuleJson: null,
      version: 'manual-2026-11-20',
      sourceUrl: 'https://example.invalid/pricing',
      fetchedAt: '2026-11-20T01:00:00.000Z',
      confidence: 'official',
      note: null,
      aliasesJson: JSON.stringify(['qmodel_latest', 'Qwen3.7-Max']),
    });
    const rows = latestPriceSummary(db);
    const effective = rows.find((row) => row.modelKey === 'qwen3.7-max');
    assert.equal(effective.input, 10);
    assert.equal(effective.version, 'manual-2026-11-20');
    const versions = db.prepare("SELECT version FROM model_price WHERE model_key = 'qwen3.7-max'").all().map((row) => row.version);
    assert.equal(versions.length, 1);
    const index = buildPriceIndex(effectivePrices(db));
    assert.equal(resolvePrice(index, { modelRaw: 'qmodel_latest' }).model_key, 'qwen3.7-max');
  } finally {
    cleanup();
  }
});

test('catalog seeding cannot overwrite a manual row with the same version', () => {
  const { db, catalog, cleanup } = seededDb();
  try {
    upsertPriceRow(db, {
      modelKey: 'deepseek-v4.1-flash', source: '', provider: '', isManual: true,
      currency: 'CNY', unit: '1M tokens', input: 99, output: 199,
      version: catalog.version, fetchedAt: '2026-11-24T00:00:00.000Z', confidence: 'official',
    });
    const result = seedCatalog(db, catalog);
    const row = db.prepare("SELECT * FROM model_price WHERE model_key = 'deepseek-v4.1-flash' AND source = '' AND provider = ''").get();
    assert.equal(row.input_price, 99);
    assert.equal(row.is_manual, 1);
    assert.equal(result.skippedManual, 1);
  } finally {
    cleanup();
  }
});

test('channel prices resolve by scope and manual rows outrank newer catalog rows', () => {
  const { db, cleanup } = seededDb();
  try {
    upsertPriceRow(db, {
      modelKey: 'deepseek-v4.1-flash', source: 'raccoon', provider: '', isManual: false,
      currency: 'CNY', unit: '1M tokens', input: 3, output: 9,
      version: 'channel-1', fetchedAt: '2026-11-21T00:00:00.000Z', confidence: 'official',
    });
    upsertPriceRow(db, {
      modelKey: 'deepseek-v4.1-flash', source: 'qoder', provider: '', isManual: false,
      currency: 'CNY', unit: '1M tokens', input: 4, output: 12,
      version: 'channel-1', fetchedAt: '2026-11-21T00:00:00.000Z', confidence: 'official',
    });
    upsertPriceRow(db, {
      modelKey: 'deepseek-v4.1-flash', source: '', provider: '', isManual: true,
      currency: 'CNY', unit: '1M tokens', input: 7, output: 21,
      version: 'manual-old', fetchedAt: '2026-11-20T00:00:00.000Z', confidence: 'official',
    });
    upsertPriceRow(db, {
      modelKey: 'deepseek-v4.1-flash', source: 'raccoon', provider: 'Qoder CN', isManual: true,
      currency: 'CNY', unit: '1M tokens', input: 11, output: 33,
      version: 'manual-channel', fetchedAt: '2026-11-19T00:00:00.000Z', confidence: 'official',
    });

    const index = buildPriceIndex(effectivePrices(db));
    const scoped = resolvePrice(index, {
      modelKey: 'deepseek-v4.1-flash', modelRaw: 'dfmodel', source: 'raccoon', provider: 'qoder cn',
    });
    assert.equal(scoped.input_price, 11, 'the exact manual channel wins despite the oldest timestamp');
    assert.equal(scoped.source, 'raccoon');
    assert.equal(scoped.provider, 'qoder cn');
    assert.equal(scoped.is_manual, 1);

    const globalManual = resolvePrice(index, {
      modelKey: 'deepseek-v4.1-flash', modelRaw: 'dfmodel', source: 'qoder', provider: 'Qoder CN',
    });
    assert.equal(globalManual.input_price, 7, 'a global manual price outranks a newer channel catalog price');
    assert.equal(globalManual.source, '', 'the global manual row is not rewritten as a qoder channel row');

    const summary = latestPriceSummary(db).filter((row) => row.modelKey === 'deepseek-v4.1-flash');
    assert.ok(summary.some((row) => row.source === 'raccoon' && row.provider === ''));
    assert.ok(summary.some((row) => row.source === 'qoder' && row.provider === ''));
  } finally {
    cleanup();
  }
});
