import assert from 'node:assert/strict';
import { test } from 'node:test';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { addAmount, compareAmountRows, currencySet, singleCurrencyAmount } from '../src/pricing/amounts.mjs';
import { buildReport } from '../src/report/engine.mjs';
import { upsertPriceRow } from '../src/pricing/store.mjs';
import { shortNameMerges } from '../src/report/project-key.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { upsertCreditEvents } from '../src/store/credits.mjs';
import { makeTempHome } from './helpers.mjs';

const CONFIG = { timezone: 'Asia/Shanghai', modelAliases: {}, modelMappings: [] };

function usage(eventId, extra = {}) {
  return {
    source: 'fixture', event_id: eventId, session_id: eventId, project_key: eventId,
    ts_utc: '2026-11-24T10:00:00.000Z', input_tokens: 1, output_tokens: 1,
    total_tokens: 2, ...extra,
  };
}

test('D90 combined reports apply top-N only after merging usage and activity groups', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    insertEvents(db, [usage('u1', { total_tokens: 100 }), usage('u2', { total_tokens: 90 })]);
    const originalPrepare = db.prepare.bind(db);
    db.prepare = (sql) => {
      if (sql.includes('GROUP BY source, session_id') || sql.includes('FROM activity_session')) {
        assert.doesNotMatch(sql, /LIMIT \?/i, 'aggregate candidates must not be truncated before the final merge');
      }
      return originalPrepare(sql);
    };
    const report = buildReport(db, { kind: 'session', flags: { limit: '1' }, config: CONFIG });
    assert.equal(report.rows.length, 1);
    assert.equal(report.rows[0].session_id, 'u1');
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D89 zero amounts do not create a currency bucket', () => {
  const amounts = new Map();
  addAmount(amounts, 'CNY', 0);
  assert.equal(currencySet(amounts).size, 0);
  assert.equal(singleCurrencyAmount(currencySet(amounts), amounts, null), null);
  addAmount(amounts, 'CNY', 5);
  addAmount(amounts, 'CNY', -5);
  assert.equal(currencySet(amounts).size, 0);
});

test('D89 a zero-priced foreign currency does not poison the single-currency total', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    upsertPriceRow(db, {
      modelKey: 'cny-model', isManual: true, currency: 'CNY', unit: '1M tokens', input: 2, output: 0,
      version: 'r10-zero', fetchedAt: '2026-11-24T00:00:00.000Z', confidence: 'official', aliasesJson: JSON.stringify(['cny-model']),
    });
    upsertPriceRow(db, {
      modelKey: 'usd-model', isManual: true, currency: 'USD', unit: '1M tokens', input: 0, output: 0,
      version: 'r10-zero', fetchedAt: '2026-11-24T00:00:00.000Z', confidence: 'official', aliasesJson: JSON.stringify(['usd-model']),
    });
    insertEvents(db, [
      usage('cny', { model_raw: 'cny-model', model_display: 'cny-model', input_tokens: 1_000_000, output_tokens: 0 }),
      usage('usd', { model_raw: 'usd-model', model_display: 'usd-model', input_tokens: 1_000_000, output_tokens: 0 }),
    ]);
    const report = buildReport(db, { kind: 'cost', flags: {}, config: CONFIG });
    assert.deepEqual(report.summary.currencies, ['CNY']);
    assert.equal(report.summary.estimatedAmount, 2);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D92 amount sorting never compares different currency magnitudes', () => {
  const mixed = { estimated_amount: null, estimated_amounts_by_currency: { CNY: 100, USD: 1 }, total_tokens: 10 };
  const cny = { estimated_amount: 1, estimated_amounts_by_currency: { CNY: 1 }, total_tokens: 1000 };
  assert.ok(compareAmountRows(cny, mixed) < 0, 'different currencies fall back to token ordering, not max-amount arithmetic');
  const cnyLarge = { estimated_amount: 100, estimated_amounts_by_currency: { CNY: 100 }, total_tokens: 10 };
  const cnySmall = { estimated_amount: 1, estimated_amounts_by_currency: { CNY: 1 }, total_tokens: 1000 };
  assert.ok(compareAmountRows(cnyLarge, cnySmall) < 0, 'same-currency rows still sort by amount');
});

test('D93 a full path key is never merged away as a short name', () => {
  const merges = shortNameMerges(['d-workspace-alpha', 'archive-d-workspace-alpha']);
  assert.equal(merges.has('d-workspace-alpha'), false);
  assert.equal(shortNameMerges(['alpha', 'd-workspace-alpha']).get('alpha'), 'd-workspace-alpha');
});

test('D91 invalid report limits are bounded instead of reaching SQLite or slice', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    insertEvents(db, [usage('a'), usage('b'), usage('c')]);
    const negative = buildReport(db, { kind: 'project', flags: { limit: '-1' }, config: CONFIG });
    assert.equal(negative.rows.length, 1);
    const nan = buildReport(db, { kind: 'project', flags: { limit: 'NaN' }, config: CONFIG });
    assert.equal(nan.rows.length, 3);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D94 session metadata keys cannot collide through colon concatenation', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    insertEvents(db, [
      usage('u1', { source: 'a:b', session_id: 'c', project_key: 'p1' }),
      usage('u2', { source: 'a', session_id: 'b:c', project_key: 'p2' }),
    ]);
    db.prepare('INSERT INTO session(source, session_id, title) VALUES (?, ?, ?)').run('a:b', 'c', 'first');
    db.prepare('INSERT INTO session(source, session_id, title) VALUES (?, ?, ?)').run('a', 'b:c', 'second');
    const report = buildReport(db, { kind: 'session', flags: {}, config: CONFIG });
    const titles = Object.fromEntries(report.rows.map((row) => [`${row.source}/${row.session_id}`, row.title]));
    assert.equal(titles['a:b/c'], 'first');
    assert.equal(titles['a/b:c'], 'second');
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D95 hourly credits count a turn once even if legacy rows carry both copies', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    for (const name of ['trg_usage_credit_turn_insert', 'trg_usage_credit_turn_update', 'trg_credit_turn_usage_insert', 'trg_credit_turn_usage_update', 'trg_credit_turn_usage_delete']) {
      db.exec(`DROP TRIGGER IF EXISTS ${name}`);
    }
    insertEvents(db, [usage('u1', { source: 'qoder', session_id: 's1', turn_id: 't1', credits: 5, credit_unit: 'qoder-credit' })]);
    upsertCreditEvents(db, [{
      source: 'qoder', event_id: 'turn:s1:t1', session_id: 's1', turn_id: 't1',
      ts_utc: '2026-11-24T10:00:00.000Z', credits: 5, credit_unit: 'qoder-credit',
    }]);
    const report = buildReport(db, { kind: 'hourly', flags: {}, config: CONFIG });
    assert.equal(report.rows.reduce((sum, row) => sum + (row.credits ?? 0), 0), 5);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});
