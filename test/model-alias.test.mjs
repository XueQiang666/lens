// M42 model alias mapping: config-driven name folding for the cost view.
// Mapping asserts "same model, same price" — raw rows stay untouched, mapped
// variants inherit the canonical's price row or fold into one honest 未定价
// row, and the model filter lands on every folded spelling.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { buildQuery, buildReport } from '../src/report/engine.mjs';
import { canonicalModelName, modelAliasMap, rawModelNamesFor } from '../src/report/model-alias.mjs';
import { defaultConfig } from '../src/config.mjs';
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
    '2026-11-19T13:00:00.000Z',
  );
}

function seededDb() {
  const home = makeTempHome();
  const db = openDatabase(home.dbPath);
  seedCatalog(db, loadCatalog());
  return { db, home, cleanup: () => { closeDatabase(db); home.cleanup(); } };
}

test('modelAliasMap helpers: case-insensitive keys, self-maps dropped, reverse expansion', () => {
  const map = modelAliasMap({
    modelAliases: {
      '  Trae-CN/DeepSeek-V4.1-Flash-Max ': 'DeepSeek-V4-Flash',
      'DeepSeek-V4-Flash': 'DeepSeek-V4-Flash', // self-map: no-op, dropped
      '': 'ignored',
      'broken': '   ',
    },
  });
  assert.equal(map.size, 1);
  assert.equal(canonicalModelName(map, { modelDisplay: 'trae-CN/deepseek-v4.1-flash-max', fallback: null }), 'DeepSeek-V4-Flash');
  assert.equal(canonicalModelName(map, { modelDisplay: 'other', modelRaw: 'other', fallback: 'stored-name' }), 'stored-name');
  const spellings = rawModelNamesFor(map, 'DeepSeek-V4-Flash');
  assert.equal(spellings.length, 2);
  assert.ok(spellings.includes('DeepSeek-V4-Flash'));
  assert.ok(spellings.includes('Trae-CN/DeepSeek-V4.1-Flash-Max'), 'reverse expansion returns the trimmed original spelling');
});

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

test('default config ships an empty alias map (zero behavior change)', () => {
  assert.deepEqual(defaultConfig().modelAliases, {});
});
