import assert from 'node:assert/strict';
import { test } from 'node:test';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { buildQuery, buildReport } from '../src/report/engine.mjs';
import { loadCatalog } from '../src/pricing/catalog.mjs';
import { seedCatalog, upsertPriceRow } from '../src/pricing/store.mjs';
import { makeTempHome } from './helpers.mjs';

const CONFIG = { timezone: 'Asia/Shanghai' };

function insertEvent(db, row) {
  db.prepare(
    `INSERT INTO usage_event
       (source, event_id, project_key, project_path, model_raw, model_display, provider, ts_utc, ts_local_day,
        input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, reasoning_tokens, total_tokens,
        token_quality, credits, credit_unit, session_id, ingested_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'recorded', ?, ?, ?, '2026-11-19T13:00:00.000Z')`,
  ).run(
    row.source,
    row.eventId,
    row.projectKey ?? null,
    row.projectPath ?? null,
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
    row.session ?? `s-${row.eventId}`,
  );
}

function seededDb() {
  const home = makeTempHome();
  const db = openDatabase(home.dbPath);
  seedCatalog(db, loadCatalog());
  return { db, cleanup: () => { closeDatabase(db); home.cleanup(); } };
}

function seedEvents(db) {
  // Peak (Thu 10:00 +08) and off-peak (Thu 20:00) for the same project but
  // different raw key spellings: the matrix must merge them and price each hour.
  insertEvent(db, { source: 'dsh', eventId: 'a1', projectKey: 'D--workspace-alpha', modelRaw: 'dfmodel', modelDisplay: 'DeepSeek-V4-Flash', ts: '2026-11-19T02:00:00.000Z', input: 1000000, cacheRead: 200000, output: 100000, reasoning: 40000 });
  insertEvent(db, { source: 'qoder', eventId: 'a2', projectKey: 'd--workspace-alpha', modelRaw: 'dfmodel', modelDisplay: 'DeepSeek-V4-Flash', ts: '2026-11-19T12:00:00.000Z', input: 1000000, output: 100000, credits: 5, creditUnit: 'qoder-credit' });
  insertEvent(db, { source: 'zcode', eventId: 'b1', projectKey: 'proj_d-workspace-beta', projectPath: 'D:\\workspace\\beta', modelRaw: 'gfmodel', modelDisplay: 'GLM-5.3-Flash', ts: '2026-11-19T06:00:00.000Z', input: 100000, output: 10000 });
  // Short name from workbuddy + full path elsewhere: merged into one project.
  insertEvent(db, { source: 'workbuddy', eventId: 'g1', projectKey: 'gamma', modelRaw: 'qmodel_latest', modelDisplay: 'Qwen3.7-Max', ts: '2026-11-19T07:00:00.000Z', input: 5000, output: 0 });
  insertEvent(db, { source: 'dsh', eventId: 'g2', projectKey: 'd-workspace-gamma', modelRaw: 'dfmodel', modelDisplay: 'DeepSeek-V4-Flash', ts: '2026-11-19T12:30:00.000Z', input: 10000, output: 1000 });
  // A date-shaped log folder plus a null key: both are "未归属", not projects.
  insertEvent(db, { source: 'dsh', eventId: 'u1', projectKey: '2026-11-18-21-16-59', modelRaw: 'dfmodel', modelDisplay: 'DeepSeek-V4-Flash', ts: '2026-11-19T02:00:00.000Z', input: 100000, output: 10000 });
  insertEvent(db, { source: 'qoder', eventId: 'u2', modelRaw: 'qmodel_latest', modelDisplay: 'Qwen3.7-Max', ts: '2026-11-19T05:00:00.000Z', input: 100, output: 0 });
}

test('matrix merges project keys, keeps cells additive and prices per project', () => {
  const { db, cleanup } = seededDb();
  try {
    seedEvents(db);
    const report = buildReport(db, { kind: 'matrix', flags: {}, config: CONFIG });
    assert.equal(report.kind, 'matrix');
    assert.deepEqual(report.sources, ['dsh', 'qoder', 'workbuddy', 'zcode']);

    const alpha = report.rows.find((row) => row.project_key === 'd-workspace-alpha');
    assert.ok(alpha, 'two raw spellings of the same repo must merge');
    assert.equal(alpha.requests, 2);
    assert.deepEqual(alpha.sources, ['dsh', 'qoder']);
    assert.equal(Number(alpha.estimated_amount.toFixed(4)), 3.808);
    assert.equal(Number(alpha.by_source.dsh.estimated_amount.toFixed(4)), 2.408);
    assert.equal(Number(alpha.by_source.qoder.estimated_amount.toFixed(4)), 1.4);
    assert.equal(alpha.by_source.qoder.credits, 5);
    assert.equal(Number(alpha.peak_amount.toFixed(4)), 2.408);
    assert.equal(Number(alpha.offpeak_amount.toFixed(4)), 1.4);

    const beta = report.rows.find((row) => row.project_key === 'd-workspace-beta');
    assert.ok(beta, 'proj_ prefixed key must normalize');
    assert.equal(Number(beta.estimated_amount.toFixed(4)), 0.108);
    assert.equal(beta.path, 'D:\\workspace\\beta');

    const gamma = report.rows.find((row) => row.project_key === 'd-workspace-gamma');
    assert.ok(gamma, 'short name must merge into the single full path');
    assert.equal(gamma.requests, 2);
    assert.equal(gamma.unpriced_tokens, 5000);
    assert.equal(Number(gamma.estimated_amount.toFixed(4)), 0.014);

    const unassigned = report.rows.find((row) => row.unassigned);
    assert.ok(unassigned, 'date-shaped keys and null keys collapse into 未归属');
    assert.equal(unassigned.requests, 2);
    assert.equal(unassigned.project_key, '(未归属)');
    assert.equal(Number(unassigned.estimated_amount.toFixed(4)), 0.28);

    // Cells must add up to the row and rows to the summary: no double counting.
    for (const row of report.rows) {
      const cellRequests = Object.values(row.by_source).reduce((sum, cell) => sum + cell.requests, 0);
      const cellAmount = Object.values(row.by_source).reduce((sum, cell) => sum + cell.estimated_amount, 0);
      assert.equal(cellRequests, row.requests);
      assert.ok(Math.abs(cellAmount - row.estimated_amount) < 0.0005);
    }
    assert.equal(report.summary.projects, 3);
    assert.equal(report.summary.totalRequests, 7);
    assert.equal(Number(report.summary.estimatedAmount.toFixed(4)), 4.21);
    assert.equal(report.summary.credits, 5);
    assert.equal(report.summary.unpricedModels, 1);
    assert.deepEqual(report.summary.unpricedModelNames, ['Qwen3.7-Max']);
    const totalTokens = report.rows.reduce((sum, row) => sum + row.total_tokens, 0);
    const unpricedTokens = report.rows.reduce((sum, row) => sum + row.unpriced_tokens, 0);
    assert.ok(Math.abs(report.summary.pricedTokenRatio - (totalTokens - unpricedTokens) / totalTokens) < 1e-9);
    assert.equal(report.summary.peakSplit, true);
    assert.deepEqual(report.summary.priceVersions, ['2026.09.24']);
    assert.match(report.summary.priceFetchedAt, /^2026-09-23/);
    assert.ok(report.summary.priceSources.every((url) => url.startsWith('https://')));
  } finally {
    cleanup();
  }
});

test('drill-down by normalized project key reaches every raw spelling', () => {
  const { db, cleanup } = seededDb();
  try {
    seedEvents(db);
    const query = buildQuery(db, { flags: { project: 'd-workspace-alpha' }, config: CONFIG });
    assert.equal(query.aggregate.requests, 2);

    const unassigned = buildQuery(db, { flags: { project: '(未归属)' }, config: CONFIG });
    assert.equal(unassigned.aggregate.requests, 2);

    const scoped = buildQuery(db, { flags: { project: 'd-workspace-alpha', source: 'qoder' }, config: CONFIG });
    assert.equal(scoped.aggregate.requests, 1, 'cell drill-down combines project and source');

    const unknown = buildQuery(db, { flags: { project: 'no-such-project' }, config: CONFIG });
    assert.equal(unknown.aggregate.requests, 0);
  } finally {
    cleanup();
  }
});

test('D03 drill-down by a merged display key reaches the short-name rows too', () => {
  const { db, cleanup } = seededDb();
  try {
    seedEvents(db);
    // gamma (workbuddy short name) merges into d-workspace-gamma in the matrix;
    // the drill-down must resolve BOTH raw keys, not just the full-path one.
    const matrix = buildReport(db, { kind: 'matrix', flags: {}, config: CONFIG });
    const gamma = matrix.rows.find((row) => row.project_key === 'd-workspace-gamma');
    assert.equal(gamma.requests, 2, 'the merged row shows both requests');

    const drill = buildQuery(db, { flags: { project: 'd-workspace-gamma' }, config: CONFIG });
    assert.equal(drill.aggregate.requests, gamma.requests, 'drill-down must equal the merged row, not drop the short-name rows');

    // Cell drill (project + source) must also see the short-name source rows.
    const cell = buildQuery(db, { flags: { project: 'd-workspace-gamma', source: 'workbuddy' }, config: CONFIG });
    assert.equal(cell.aggregate.requests, 1, 'the workbuddy short-name row is reachable through the merged key');
    const cellDsh = buildQuery(db, { flags: { project: 'd-workspace-gamma', source: 'dsh' }, config: CONFIG });
    assert.equal(cellDsh.aggregate.requests, 1);

    // The project view merges the same way; its row and the drill must agree.
    const project = buildReport(db, { kind: 'project', flags: {}, config: CONFIG });
    const gammaProject = project.rows.find((row) => row.project_key === 'd-workspace-gamma');
    assert.equal(gammaProject.requests, drill.aggregate.requests, 'project view and drill-down agree on the merged key');
  } finally {
    cleanup();
  }
});

test('D14 sessions are deduplicated across sources and spellings, not summed', () => {
  const { db, cleanup } = seededDb();
  try {
    // The SAME session id seen through two sources (qoder family shares a uuid
    // space) plus a second distinct session: unique sessions = 2, not 3.
    insertEvent(db, { source: 'dsh', eventId: 'x1', projectKey: 'd-workspace-zeta', session: 'shared-uuid', modelRaw: 'dfmodel', modelDisplay: 'DeepSeek-V4-Flash', ts: '2026-11-19T02:00:00.000Z', input: 100, output: 10 });
    insertEvent(db, { source: 'qoder', eventId: 'x2', projectKey: 'D--workspace-zeta', session: 'shared-uuid', modelRaw: 'dfmodel', modelDisplay: 'DeepSeek-V4-Flash', ts: '2026-11-19T03:00:00.000Z', input: 200, output: 20 });
    insertEvent(db, { source: 'dsh', eventId: 'x3', projectKey: 'd-workspace-zeta', session: 'other-uuid', modelRaw: 'dfmodel', modelDisplay: 'DeepSeek-V4-Flash', ts: '2026-11-19T04:00:00.000Z', input: 300, output: 30 });

    const matrix = buildReport(db, { kind: 'matrix', flags: {}, config: CONFIG });
    const zeta = matrix.rows.find((row) => row.project_key === 'd-workspace-zeta');
    assert.equal(zeta.requests, 3, 'requests still add up');
    assert.equal(zeta.sessions, 2, 'the shared session counts once, not per source');

    const project = buildReport(db, { kind: 'project', flags: {}, config: CONFIG });
    const zetaProject = project.rows.find((row) => row.project_key === 'd-workspace-zeta');
    assert.equal(zetaProject.sessions, 2, 'project view dedups the same way');
  } finally {
    cleanup();
  }
});

test('D14 short-name merge also dedups sessions across the merged keys', () => {
  const { db, cleanup } = seededDb();
  try {
    // gamma (short) and d-workspace-gamma (full) merge; the same session id
    // appears under both spellings and must count once after the merge.
    insertEvent(db, { source: 'workbuddy', eventId: 'm1', projectKey: 'gamma', session: 'merge-uuid', modelRaw: 'dfmodel', modelDisplay: 'DeepSeek-V4-Flash', ts: '2026-11-19T02:00:00.000Z', input: 100, output: 10 });
    insertEvent(db, { source: 'dsh', eventId: 'm2', projectKey: 'd-workspace-gamma', session: 'merge-uuid', modelRaw: 'dfmodel', modelDisplay: 'DeepSeek-V4-Flash', ts: '2026-11-19T03:00:00.000Z', input: 200, output: 20 });
    const matrix = buildReport(db, { kind: 'matrix', flags: {}, config: CONFIG });
    const gamma = matrix.rows.find((row) => row.project_key === 'd-workspace-gamma');
    assert.equal(gamma.requests, 2);
    assert.equal(gamma.sessions, 1, 'merged keys dedup the shared session');
  } finally {
    cleanup();
  }
});

test('matrix uses the same actual-model identity and channel prices as cost', () => {
  const { db, cleanup } = seededDb();
  try {
    insertEvent(db, { source: 'raccoon', eventId: 'mc1', projectKey: 'd-workspace-model', provider: 'Qoder CN', modelRaw: 'sn-qwen-max', modelDisplay: 'sn-qwen-max', ts: '2026-11-19T02:00:00.000Z', input: 1_000_000, output: 0 });
    insertEvent(db, { source: 'qoder', eventId: 'mc2', projectKey: 'd-workspace-model', provider: 'Qoder CN', modelRaw: 'qmodel_latest_preview', modelDisplay: 'qmodel_latest_preview', ts: '2026-11-19T03:00:00.000Z', input: 1_000_000, output: 0 });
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
      timezone: 'Asia/Shanghai',
      modelMappings: [
        { source: 'raccoon', raw: 'sn-qwen-max', model: 'qwen/qwen-max', name: 'Qwen-Max' },
        { source: 'qoder', raw: 'qmodel_latest_preview', model: 'qwen/qwen-max', name: 'Qwen-Max' },
      ],
    };

    const matrix = buildReport(db, { kind: 'matrix', flags: {}, config });
    const cost = buildReport(db, { kind: 'cost', flags: {}, config });
    const row = matrix.rows.find((entry) => entry.project_key === 'd-workspace-model');
    assert.equal(row.estimated_amount, 6);
    assert.equal(row.unpriced_tokens, 0);
    assert.equal(matrix.summary.estimatedAmount, cost.summary.estimatedAmount);
  } finally {
    cleanup();
  }
});

test('matrix keeps mixed currencies separate at cell, project and summary levels', () => {
  const { db, cleanup } = seededDb();
  try {
    insertEvent(db, { source: 'raccoon', eventId: 'cur1', projectKey: 'd-workspace-currency', modelRaw: 'shared', modelDisplay: 'shared', ts: '2026-11-19T02:00:00.000Z', input: 1_000_000 });
    insertEvent(db, { source: 'qoder', eventId: 'cur2', projectKey: 'd-workspace-currency', modelRaw: 'shared', modelDisplay: 'shared', ts: '2026-11-19T03:00:00.000Z', input: 1_000_000 });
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
      timezone: 'Asia/Shanghai',
      modelMappings: [
        { source: 'raccoon', raw: 'shared', model: 'vendor/model', name: 'Model' },
        { source: 'qoder', raw: 'shared', model: 'vendor/model', name: 'Model' },
      ],
    };
    const report = buildReport(db, { kind: 'matrix', flags: {}, config });
    const row = report.rows.find((entry) => entry.project_key === 'd-workspace-currency');
    assert.equal(row.estimated_amount, null);
    assert.deepEqual(row.estimated_amounts_by_currency, { CNY: 2, USD: 5 });
    assert.equal(row.by_source.raccoon.estimated_amount, 2);
    assert.equal(row.by_source.qoder.estimated_amount, 5);
    assert.equal(row.by_source.raccoon.amountsByCurrency, undefined);
    assert.equal(report.summary.estimatedAmount, null);
    assert.deepEqual(report.summary.estimatedAmountsByCurrency, { CNY: 2, USD: 5 });
    assert.equal(report.summary.officialAmount, 2);
    assert.equal(report.summary.assumedAmount, 5);
  } finally {
    cleanup();
  }
});

test('matrix limit keeps the unassigned row and rerun is deterministic', () => {
  const { db, cleanup } = seededDb();
  try {
    seedEvents(db);
    const first = buildReport(db, { kind: 'matrix', flags: { limit: '1' }, config: CONFIG });
    assert.equal(first.rows.length, 2, 'one project row + the always-visible 未归属 row');
    assert.equal(first.rows[0].project_key, 'd-workspace-alpha', 'money first: the peak-heavy repo leads');
    assert.ok(first.rows.some((row) => row.unassigned));
    const again = buildReport(db, { kind: 'matrix', flags: { limit: '1' }, config: CONFIG });
    assert.equal(JSON.stringify(first), JSON.stringify(again));
  } finally {
    cleanup();
  }
});
