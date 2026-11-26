import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const rendererDir = fileURLToPath(new URL('../desktop/renderer', import.meta.url));

function dashboardSource() {
  return readFileSync(join(rendererDir, 'dashboard.js'), 'utf8');
}

test('credits view has a navigation entry, honest empty state and export action', () => {
  const js = dashboardSource();
  const html = readFileSync(join(rendererDir, 'dashboard.html'), 'utf8');
  assert.ok(html.includes('data-view="credits"'));
  assert.ok(html.includes('id="view-credits"'));
  assert.ok(html.includes('id="credits-cards"'));
  assert.ok(html.includes('id="credits-table"'));
  assert.ok(html.includes('id="credits-export"'));
  assert.ok(html.includes('id="credits-more"'));
  assert.ok(html.includes('id="credits-unit"'));
  assert.ok(html.includes('id="credits-session"'));
  assert.ok(js.includes('credits: renderCredits'));
  assert.ok(js.includes('/api/credits?'));
  assert.ok(js.includes('尚无已采集的 Qoder CN 轮次积分'));
  assert.ok(js.includes('不与请求积分合并'));
});

test('credits CSV uses the production csvCell, carries a watermark and neutralizes formulas', () => {
  const js = dashboardSource();
  const source = js.match(/function creditCsv[\s\S]*?(?=function renderCreditsTable)/)?.[0];
  const cellSource = js.match(/function csvCell\(value\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(source);
  assert.ok(cellSource);
  const csv = new Function('srcLabel', 'rows', 'meta', cellSource + '\n' + source + '\nreturn creditCsv(rows, meta);')(
    (source) => source,
    [{
      ts_utc: '2026-11-24T10:00:00.000Z', source: '=cmd', event_id: 'turn:s1:turn-1',
      session_id: 's1', turn_id: 'turn-1', project_key: 'p1', model_display: 'Model',
      credits: 12.5, credit_unit: '@unit', status: 'completed',
    }],
    { generatedAt: '2026-11-24T10:01:00.000Z', filter: 'range=all&source=qoder', dataThrough: '2026-11-24T10:00:00.000Z', entries: 1, schemaVersion: 13 },
  );
  assert.ok(csv.startsWith('# lens export kind=credits'));
  assert.ok(csv.includes('generated=2026-11-24T10:01:00.000Z'));
  assert.ok(csv.includes('filter=range=all&source=qoder'));
  assert.ok(csv.includes('dataThrough=2026-11-24T10:00:00.000Z'));
  assert.ok(csv.includes('schema=13'));
  assert.ok(csv.includes('estimatedRatio=0'));
  assert.ok(csv.includes('不跨单位加总'));
  assert.ok(csv.includes("'=cmd"));
  assert.ok(csv.includes("'@unit"));
  assert.ok(csv.includes('turn:s1:turn-1'));
  assert.ok(csv.includes('轮次实扣'));
});

test('creditQuery combines shared filters with credit unit and session', () => {
  const js = dashboardSource();
  const source = js.match(/function creditQuery\(extra = \{\}\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(source);
  const query = new Function('state', 'filterQuery', source + '\nreturn creditQuery({ rows: 1, limit: 100 });')(
    { creditUnit: 'qoder-credit', creditSession: 's1' },
    (extra) => new URLSearchParams({ range: 'all', source: 'qoder', ...extra }).toString(),
  );
  assert.ok(query.includes('credit-unit=qoder-credit'));
  assert.ok(query.includes('session=s1'));
  assert.ok(query.includes('rows=1'));
});

test('fetchAllCredits follows every page for the current filter', async () => {
  const js = dashboardSource();
  const source = js.match(/async function fetchAllCredits\(current\) \{[\s\S]*?(?=async function exportCredits)/)?.[0];
  assert.ok(source);
  const calls = [];
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const result = await new AsyncFunction('api', 'current', source + '\nreturn fetchAllCredits(current);')(
    async (path) => {
      calls.push(path);
      if (path.includes('cursor=')) return { rows: [{ ledger_id: 'b' }], page: { next_cursor: null }, summary: { entries: 2 }, coverage: { dataThrough: 't2' } };
      return { rows: [{ ledger_id: 'a' }], page: { next_cursor: 'c1' }, summary: { entries: 2 }, coverage: { dataThrough: 't1' } };
    },
    { query: 'range=all&source=qoder&rows=1&limit=100' },
  );
  assert.deepEqual(result.rows.map((row) => row.ledger_id), ['a', 'b']);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].includes('limit=10000'));
  assert.ok(calls[1].includes('cursor=c1'));
});

test('loadMoreCredits ignores a response after filters changed', async () => {
  const js = dashboardSource();
  const source = js.match(/async function loadMoreCredits\(\) \{[\s\S]*?(?=async function fetchAllCredits)/)?.[0];
  assert.ok(source);
  let resolveResponse;
  const pending = new Promise((resolve) => { resolveResponse = resolve; });
  const current = { query: 'range=all', rows: [{ ledger_id: 'old' }], page: { next_cursor: 'c1' } };
  const state = { credits: current };
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const promise = new AsyncFunction('api', '$', 'renderCreditsTable', 'state', source + '\nreturn loadMoreCredits();')(
    () => pending,
    () => ({ hidden: false, disabled: false }),
    () => { throw new Error('stale response must not repaint'); },
    state,
  );
  state.credits = { ...current, rows: [] };
  resolveResponse({ rows: [{ ledger_id: 'stale' }], page: { next_cursor: null } });
  await promise;
  assert.deepEqual(current.rows.map((row) => row.ledger_id), ['old']);
});

test('exportCredits discards a stale full export after filters changed', async () => {
  const js = dashboardSource();
  const source = js.match(/async function exportCredits\(\) \{[\s\S]*?(?=async function renderCost)/)?.[0];
  assert.ok(source);
  let resolveExport;
  const pending = new Promise((resolve) => { resolveExport = resolve; });
  const current = { query: 'range=all', summary: { entries: 1 }, schemaVersion: 13 };
  const state = { credits: current };
  let wrote = false;
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const promise = new AsyncFunction('fetchAllCredits', 'creditCsv', 'window', '$', 'fmtInt', 'state', source + '\nreturn exportCredits();')(
    () => pending,
    () => 'csv',
    { lens: { exportCsv: async () => { wrote = true; return { ok: true, path: 'x' }; } } },
    () => ({ disabled: false, textContent: '' }),
    String,
    state,
  );
  state.credits = { ...current, query: 'range=7d' };
  resolveExport({ rows: [{ ledger_id: 'stale' }], summary: { entries: 1 }, coverage: { dataThrough: 't' } });
  await promise;
  assert.equal(wrote, false);
});

test('renderCredits requests rows and presents unit-aware summary cards', async () => {
  const js = dashboardSource();
  const source = js.match(/async function renderCredits\(\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(source);
  const data = {
    summary: { entries: 2, credits: 12.5, credits_by_unit: { 'qoder-credit': 12.5 }, today_credits: 0, today_credits_by_unit: { 'qoder-credit': 0 } },
    coverage: { dataThrough: '2026-11-24T10:00:00.000Z' },
    rows: [{ event_id: 'turn:s1:turn-1', ts_utc: '2026-11-24T10:00:00.000Z', credits: 12.5, credit_unit: 'qoder-credit' }],
    page: { has_more: false, next_cursor: null },
  };
  const cells = new Map();
  const $ = (id) => {
    if (!cells.has(id)) cells.set(id, { textContent: '', hidden: false, disabled: false });
    return cells.get(id);
  };
  let requested = '';
  let cards = [];
  let rows = [];
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  await new AsyncFunction(
    'deps',
    'const { api, creditQuery, $, renderCards, renderCreditsTable, fmtInt, fmtCreditValue, fmtTime } = deps;\n'
      + "let state = { filters: { range: 'all', source: 'qoder' }, credits: null, creditsSeq: 0, creditUnit: 'qoder-credit', creditSession: 's1' };\n"
      + source
      + '\nreturn renderCredits();',
  )({
    api: async (path) => { requested = path; return data; },
    creditQuery: (extra) => new URLSearchParams({ range: 'all', source: 'qoder', 'credit-unit': 'qoder-credit', session: 's1', ...extra }).toString(),
    $,
    renderCards: (_host, value) => { cards = value; },
    renderCreditsTable: (value) => { rows = value.rows ?? []; },
    fmtInt: String,
    fmtCreditValue: (value, units) => units?.['qoder-credit'] != null ? `qoder-credit ${units['qoder-credit']}` : String(value),
    fmtTime: String,
  });
  assert.ok(requested.startsWith('/api/credits?'));
  assert.ok(requested.includes('rows=1'));
  assert.ok(requested.includes('credit-unit=qoder-credit'));
  assert.ok(requested.includes('session=s1'));
  assert.equal(cards.length, 3);
  assert.equal(cards[0].k, '本期消费');
  assert.equal(rows.length, 1);
  assert.equal($('credits-more').hidden, true);
});
