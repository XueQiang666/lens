// Model identity and channel-pricing behavior through the public report/query seams.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { buildQuery, buildReport, listDimensions } from '../src/report/engine.mjs';
import { defaultConfig } from '../src/config.mjs';
import { loadCatalog } from '../src/pricing/catalog.mjs';
import { seedCatalog, upsertPriceRow } from '../src/pricing/store.mjs';
import { makeTempHome } from './helpers.mjs';

function insertEvent(db, row) {
  db.prepare(
    `INSERT INTO usage_event
       (source, event_id, model_raw, model_display, provider, ts_utc, ts_local_day, input_tokens, cache_read_tokens,
        cache_write_tokens, output_tokens, reasoning_tokens, total_tokens, token_quality, credits, credit_unit, ingested_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'recorded', ?, ?, ?)`,
  ).run(
    row.source,
    row.eventId,
    row.modelRaw ?? null,
    row.modelDisplay ?? null,
    row.provider ?? null,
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
  seedCatalog(db, loadCatalog());
  return { db, home, cleanup: () => { closeDatabase(db); home.cleanup(); } };
}

test('cost report folds mapped variants: priced inheritance and unpriced merge', () => {
  const { db, home, cleanup } = seededDb();
  try {
    insertEvent(db, { source: 'dsh', eventId: 'm1', modelRaw: 'trae-cn/deepseek-v4.1-flash-max', modelDisplay: 'trae-cn/deepseek-v4.1-flash-max', ts: '2026-11-19T02:00:00.000Z', input: 100_000, output: 10_000, total: 110_000 });
    insertEvent(db, { source: 'dsh', eventId: 'm2', modelRaw: 'astudio/xdeepseek-flash-in', modelDisplay: 'astudio/xdeepseek-flash-in', ts: '2026-11-19T03:00:00.000Z', input: 50_000, output: 5_000, total: 55_000 });
    insertEvent(db, { source: 'qoder', eventId: 'm3', modelRaw: 'qmodel_latest_preview', modelDisplay: 'qmodel_latest_preview', ts: '2026-11-19T04:00:00.000Z', input: 1_000, output: 1_000, total: 2_000, credits: 3.5, creditUnit: 'qoder-credit' });
    insertEvent(db, { source: 'raccoon', eventId: 'm4', modelRaw: 'sn-qwen4-max-p', modelDisplay: 'sn-qwen4-max-p', ts: '2026-11-19T05:00:00.000Z', input: 2_000, output: 2_000, total: 4_000 });
    insertEvent(db, { source: 'raccoon', eventId: 'm5', modelRaw: 'sn-qwen4-max', modelDisplay: 'sn-qwen4-max', ts: '2026-11-19T06:00:00.000Z', input: 3_000, output: 3_000, total: 6_000 });
    const config = {
      timezone: 'Asia/Shanghai',
      modelAliases: {
        'trae-cn/deepseek-v4.1-flash-max': 'DeepSeek-V4-Flash',
        'astudio/xdeepseek-flash-in': 'DeepSeek-V4-Flash',
        'sn-qwen4-max-p': 'Qwen-Max（渠道变体）',
        'sn-qwen4-max': 'Qwen-Max（渠道变体）',
      },
    };
    const report = buildReport(db, { kind: 'cost', flags: {}, config });

    // Priced fold: both deepseek spellings merge into the canonical's bucket
    // (catalog prices deepseek-v4.1-flash, whose aliases include deepseek-v4-flash).
    const deepseek = report.rows.find((row) => row.model_key === 'deepseek-v4.1-flash');
    assert.ok(deepseek, 'mapped variants inherit the canonical price row');
    assert.equal(deepseek.requests, 2);
    assert.equal(deepseek.model, 'DeepSeek-V4-Flash');
    assert.ok(deepseek.estimated_amount > 0);

    // Unpriced fold: two SenseNova spellings become one honest 未定价 row;
    // the unmapped qmodel spelling stays its own row.
    const unpriced = report.rows.filter((row) => !row.priced);
    assert.equal(unpriced.length, 2, 'one folded Qwen row + one unmapped spelling');
    const qwen = unpriced.find((row) => row.model === 'Qwen-Max（渠道变体）');
    assert.ok(qwen, 'mapped variants fold under the canonical name');
    assert.equal(qwen.requests, 2);
    assert.equal(report.summary.unpricedModels, 2);

    // 只读采集纪律：raw rows keep the original strings.
    const raws = db.prepare("SELECT DISTINCT model_raw FROM usage_event WHERE model_raw LIKE '%deepseek%' ORDER BY 1").all().map((row) => row.model_raw);
    assert.deepEqual(raws, ['astudio/xdeepseek-flash-in', 'trae-cn/deepseek-v4.1-flash-max']);
  } finally {
    cleanup();
  }
});

test('model filter expands to folded spellings; empty map keeps exact match', () => {
  const { db, home, cleanup } = seededDb();
  try {
    insertEvent(db, { source: 'dsh', eventId: 'f1', modelRaw: 'trae-cn/deepseek-v4.1-flash-max', modelDisplay: 'trae-cn/deepseek-v4.1-flash-max', ts: '2026-11-19T02:00:00.000Z', input: 10_000, output: 1_000, total: 11_000 });
    insertEvent(db, { source: 'dsh', eventId: 'f2', modelRaw: 'dfmodel', modelDisplay: 'DeepSeek-V4-Flash', ts: '2026-11-19T03:00:00.000Z', input: 10_000, output: 1_000, total: 11_000 });
    const config = { timezone: 'Asia/Shanghai', modelAliases: { 'trae-cn/deepseek-v4.1-flash-max': 'DeepSeek-V4-Flash' } };

    const folded = buildQuery(db, { flags: { model: 'DeepSeek-V4-Flash' }, config });
    assert.equal(folded.aggregate.requests, 2, 'canonical filter lands on mapped raw spellings too');

    const exact = buildQuery(db, { flags: { model: 'DeepSeek-V4-Flash' }, config: { timezone: 'Asia/Shanghai' } });
    assert.equal(exact.aggregate.requests, 1, 'without aliases the filter stays exact');
  } finally {
    cleanup();
  }
});

test('cost report merges actual model identity while pricing each channel separately', () => {
  const { db, cleanup } = seededDb();
  try {
    insertEvent(db, { source: 'raccoon', eventId: 'c1', provider: 'Qoder CN', modelRaw: 'sn-qwen-max', modelDisplay: 'sn-qwen-max', ts: '2026-11-19T02:00:00.000Z', input: 1_000_000, output: 0, total: 1_000_000 });
    insertEvent(db, { source: 'qoder', eventId: 'c2', provider: 'Qoder CN', modelRaw: 'qmodel_latest_preview', modelDisplay: 'qmodel_latest_preview', ts: '2026-11-19T03:00:00.000Z', input: 1_000_000, output: 0, total: 1_000_000 });
    upsertPriceRow(db, {
      modelKey: 'qwen/qwen-max', source: 'raccoon', provider: 'qoder cn', isManual: true,
      currency: 'CNY', unit: '1M tokens', input: 2, output: 8,
      version: 'manual-raccoon', fetchedAt: '2026-11-20T00:00:00.000Z', confidence: 'official',
    });
    upsertPriceRow(db, {
      modelKey: 'qwen/qwen-max', source: 'qoder', provider: '', isManual: true,
      currency: 'CNY', unit: '1M tokens', input: 4, output: 12,
      version: 'manual-qoder', fetchedAt: '2026-11-20T00:00:00.000Z', confidence: 'official',
    });
    const config = {
      timezone: 'Asia/Shanghai',
      modelMappings: [
        { source: 'raccoon', raw: 'sn-qwen-max', model: 'qwen/qwen-max', name: 'Qwen-Max' },
        { source: 'qoder', raw: 'qmodel_latest_preview', model: 'qwen/qwen-max', name: 'Qwen-Max' },
      ],
    };

    const report = buildReport(db, { kind: 'cost', flags: {}, config });
    assert.equal(report.rows.length, 1);
    assert.equal(report.rows[0].model, 'Qwen-Max');
    assert.equal(report.rows[0].model_key, 'qwen/qwen-max');
    assert.equal(report.rows[0].requests, 2);
    assert.equal(report.rows[0].estimated_amount, 6);
    assert.equal(report.rows[0].price_mixed, true);
    assert.equal(report.rows[0].price_variants.length, 2);
    assert.deepEqual(report.rows[0].sources, ['qoder', 'raccoon']);
  } finally {
    cleanup();
  }
});

test('cost report keeps one actual-model row when only some channels are priced', () => {
  const { db, cleanup } = seededDb();
  try {
    insertEvent(db, { source: 'raccoon', eventId: 'p1', modelRaw: 'shared', modelDisplay: 'shared', ts: '2026-11-19T02:00:00.000Z', input: 1_000_000, output: 0 });
    insertEvent(db, { source: 'qoder', eventId: 'p2', modelRaw: 'shared', modelDisplay: 'shared', ts: '2026-11-19T03:00:00.000Z', input: 1_000_000, output: 0 });
    upsertPriceRow(db, {
      modelKey: 'vendor/model', source: 'raccoon', isManual: true,
      currency: 'CNY', unit: '1M tokens', input: 2, output: 8,
      version: 'manual-raccoon', fetchedAt: '2026-11-20T00:00:00.000Z', confidence: 'official',
    });
    const config = {
      timezone: 'Asia/Shanghai',
      modelMappings: [
        { source: 'raccoon', raw: 'shared', model: 'vendor/model', name: 'Model' },
        { source: 'qoder', raw: 'shared', model: 'vendor/model', name: 'Model' },
      ],
    };
    const report = buildReport(db, { kind: 'cost', flags: {}, config });
    assert.equal(report.rows.length, 1);
    assert.equal(report.rows[0].requests, 2);
    assert.equal(report.rows[0].estimated_amount, 2);
    assert.equal(report.rows[0].priced_tokens, 1_000_000);
    assert.equal(report.rows[0].unpriced_tokens, 1_000_000);
    assert.equal(report.summary.unpricedRequests, 1);
    assert.equal(report.unpriced[0].requests, 1);
  } finally {
    cleanup();
  }
});

test('model filter respects scoped mappings when one raw name means different models', () => {
  const { db, cleanup } = seededDb();
  try {
    insertEvent(db, { source: 'raccoon', eventId: 's1', modelRaw: 'shared', modelDisplay: 'shared', ts: '2026-11-19T02:00:00.000Z', input: 10, output: 1 });
    insertEvent(db, { source: 'qoder', eventId: 's2', modelRaw: 'shared', modelDisplay: 'shared', ts: '2026-11-19T03:00:00.000Z', input: 10, output: 1 });
    const config = {
      timezone: 'Asia/Shanghai',
      modelAliases: { shared: 'Model A' },
      modelMappings: [
        { source: 'raccoon', raw: 'shared', model: 'vendor/model-a', name: 'Model A' },
        { source: 'qoder', raw: 'shared', model: 'vendor/model-b', name: 'Model B' },
      ],
    };

    assert.equal(buildQuery(db, { flags: { model: 'Model A' }, config }).aggregate.requests, 1);
    assert.equal(buildQuery(db, { flags: { model: 'Model B' }, config }).aggregate.requests, 1);
    assert.equal(buildQuery(db, { flags: { model: 'Model A', source: 'qoder' }, config }).aggregate.requests, 0);
    assert.equal(buildQuery(db, { flags: { model: 'Model B', source: 'qoder' }, config }).aggregate.requests, 1);
  } finally {
    cleanup();
  }
});

test('model dimensions expose actual identities instead of raw spellings', () => {
  const { db, cleanup } = seededDb();
  try {
    insertEvent(db, { source: 'raccoon', eventId: 'd1', modelRaw: 'shared', modelDisplay: 'shared', ts: '2026-11-19T02:00:00.000Z', input: 10, output: 1 });
    insertEvent(db, { source: 'qoder', eventId: 'd2', modelRaw: 'shared', modelDisplay: 'shared', ts: '2026-11-19T03:00:00.000Z', input: 10, output: 1 });
    const config = {
      modelMappings: [
        { source: 'raccoon', raw: 'shared', model: 'vendor/model-a', name: 'Model A' },
        { source: 'qoder', raw: 'shared', model: 'vendor/model-b', name: 'Model B' },
      ],
    };
    const dimensions = listDimensions(db, config);
    assert.deepEqual(dimensions.models.map((row) => [row.model_display, row.requests]), [['Model A', 1], ['Model B', 1]]);
    assert.ok(dimensions.models.every((row) => row.model_raw === 'shared'));
    assert.deepEqual(dimensions.models.map((row) => row.model_key), ['vendor/model-a', 'vendor/model-b']);
  } finally {
    cleanup();
  }
});

test('cost report keeps mixed currencies separate and never sums them', () => {
  const { db, cleanup } = seededDb();
  try {
    insertEvent(db, { source: 'raccoon', eventId: 'cur1', modelRaw: 'shared', modelDisplay: 'shared', ts: '2026-11-19T02:00:00.000Z', input: 1_000_000 });
    insertEvent(db, { source: 'qoder', eventId: 'cur2', modelRaw: 'shared', modelDisplay: 'shared', ts: '2026-11-19T03:00:00.000Z', input: 1_000_000 });
    insertEvent(db, { source: 'dsh', eventId: 'cur3', modelRaw: 'shared', modelDisplay: 'shared', ts: '2026-11-19T04:00:00.000Z', input: 1_000_000 });
    for (const [source, input, currency, confidence] of [
      ['raccoon', 2, 'CNY', 'official'],
      ['qoder', 5, 'USD', 'assumed'],
      ['dsh', 3, 'CNY', 'assumed'],
    ]) {
      upsertPriceRow(db, {
        modelKey: 'vendor/model', source, isManual: true,
        currency, unit: '1M tokens', input, output: 8,
        version: `manual-${source}`, fetchedAt: '2026-11-20T00:00:00.000Z', confidence,
      });
    }
    const config = {
      timezone: 'Asia/Shanghai',
      modelMappings: ['raccoon', 'qoder', 'dsh'].map((source) => ({ source, raw: 'shared', model: 'vendor/model', name: 'Model' })),
    };

    const report = buildReport(db, { kind: 'cost', flags: {}, config });
    assert.equal(report.rows.length, 1);
    assert.equal(report.rows[0].estimated_amount, null);
    assert.deepEqual(report.rows[0].estimated_amounts_by_currency, { CNY: 5, USD: 5 });
    assert.deepEqual(report.rows[0].currencies, ['CNY', 'USD']);
    assert.equal(report.rows[0].periods.peak_amount, null);
    assert.equal(report.rows[0].amountsByCurrency, undefined);
    assert.equal(report.summary.estimatedAmount, null);
    assert.deepEqual(report.summary.estimatedAmountsByCurrency, { CNY: 5, USD: 5 });
    assert.equal(report.summary.officialAmount, 2);
    assert.equal(report.summary.assumedAmount, null);
    assert.deepEqual(report.summary.officialAmountsByCurrency, { CNY: 2 });
    assert.deepEqual(report.summary.assumedAmountsByCurrency, { CNY: 3, USD: 5 });
  } finally {
    cleanup();
  }
});

test('default config ships an empty alias map (zero behavior change)', () => {
  assert.deepEqual(defaultConfig().modelAliases, {});
});
