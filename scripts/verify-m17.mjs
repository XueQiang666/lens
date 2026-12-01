#!/usr/bin/env node
// M17 acceptance: project x source matrix + cost attribution. Every number is
// recomputed here from the raw events with an independent project-key
// normalization, an independent peak rule and a hard-coded price table, so the
// engine's own helpers never grade their own homework.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const CLI_PATH = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const home = mkdtempSync(join(tmpdir(), 'lens-m17-'));
const dbPath = join(home, 'lens.db');
const env = { ...process.env, LENS_HOME: home };
const results = [];

function check(name, pass, evidence) {
  results.push({ name, pass: Boolean(pass), evidence });
}

function cli(args) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024 });
}

function cliOk(args) {
  const out = cli(args);
  if (out.status !== 0) throw new Error(out.stderr || out.stdout);
  return out.stdout;
}

const cliJson = (args) => JSON.parse(cliOk([...args, '--json']));

const EVENTS = [
  { source: 'dsh', id: 'a1', project: 'D--workspace-alpha', path: null, model: 'dfmodel', display: 'DeepSeek-V4-Flash', ts: '2026-11-19T02:00:00.000Z', input: 1000000, cache: 200000, output: 100000, reasoning: 40000, credits: 0 },
  { source: 'qoder', id: 'a2', project: 'd--workspace-alpha', path: null, model: 'dfmodel', display: 'DeepSeek-V4-Flash', ts: '2026-11-19T12:00:00.000Z', input: 1000000, cache: 0, output: 100000, reasoning: 0, credits: 5 },
  { source: 'zcode', id: 'b1', project: 'proj_d-workspace-beta', path: 'D:\\workspace\\beta', model: 'gfmodel', display: 'GLM-5.3-Flash', ts: '2026-11-19T06:00:00.000Z', input: 100000, cache: 0, output: 10000, reasoning: 0, credits: 0 },
  { source: 'dsh', id: 'b2', project: 'D--workspace-beta', path: null, model: 'dfmodel', display: 'DeepSeek-V4-Flash', ts: '2026-11-19T13:00:00.000Z', input: 200000, cache: 0, output: 20000, reasoning: 0, credits: 0 },
  { source: 'workbuddy', id: 'g1', project: 'gamma', path: null, model: 'qmodel_latest', display: 'Qwen3.7-Max', ts: '2026-11-19T07:00:00.000Z', input: 5000, cache: 0, output: 0, reasoning: 0, credits: 0 },
  { source: 'dsh', id: 'g2', project: 'd-workspace-gamma', path: null, model: 'dfmodel', display: 'DeepSeek-V4-Flash', ts: '2026-11-19T12:30:00.000Z', input: 10000, cache: 0, output: 1000, reasoning: 0, credits: 0 },
  { source: 'dsh', id: 'u1', project: '2026-11-18-21-16-59', path: null, model: 'dfmodel', display: 'DeepSeek-V4-Flash', ts: '2026-11-19T02:00:00.000Z', input: 100000, cache: 0, output: 10000, reasoning: 0, credits: 0 },
  { source: 'qoder', id: 'u2', project: null, path: null, model: 'qmodel_latest', display: 'Qwen3.7-Max', ts: '2026-11-19T05:00:00.000Z', input: 100, cache: 0, output: 0, reasoning: 0, credits: 1.5 },
];

const PRICES = {
  'deepseek-v4.1-flash': { aliases: ['dfmodel', 'deepseek-v4.1-flash', 'deepseek-v4-flash'], peak: { input: 2, output: 8, cacheRead: 0.04 }, offpeak: { input: 1, output: 4, cacheRead: 0.02 } },
  'glm-5.3-flash': { aliases: ['gfmodel', 'glm-5.3-flash'], flat: { input: 0.8, output: 2.8, cacheRead: 0.23 } },
};

function priceFor(raw, display) {
  const key = String(raw ?? display ?? '').toLowerCase();
  for (const [name, entry] of Object.entries(PRICES)) {
    if (entry.aliases.includes(key)) return { key: name, ...entry };
  }
  return null;
}

// Independent normalization: proj_ prefix off, separators to '-', collapse,
// lowercase, date-shaped folders are not projects.
function normalizeKey(key, path = null) {
  let text = key ? String(key).trim() : '';
  if (!text) {
    if (!path) return null;
    text = String(path);
  }
  text = text.replace(/^proj_/i, '').replace(/[/:]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '').toLowerCase();
  if (!text) return null;
  if (/^\d{4}-\d{2}-\d{2}(-\d{2}){0,3}$/.test(text)) return null;
  return text;
}

function localHourDow(iso) {
  const date = new Date(Date.parse(iso) + 8 * 3600 * 1000);
  return { hour: date.getUTCHours(), dow: date.getUTCDay() };
}

function isPeak(iso) {
  const { hour, dow } = localHourDow(iso);
  return dow >= 1 && dow <= 5 && ((hour >= 9 && hour < 12) || (hour >= 14 && hour < 18));
}

function amountOf(event) {
  const entry = priceFor(event.model, event.display);
  if (!entry) return { amount: 0, priced: false };
  const band = entry.flat ?? (isPeak(event.ts) ? entry.peak : entry.offpeak);
  // cacheWrite is a subset of input (D06): subtract it from fresh input and
  // charge it at its own rate, falling back to the input rate when absent.
  const cacheWrite = event.cacheWrite ?? 0;
  const freshInput = Math.max(0, event.input - event.cache - cacheWrite);
  const freshOutput = Math.max(0, event.output - event.reasoning);
  const reasoningPrice = band.reasoning ?? band.output;
  const cacheWritePrice = band.cacheWrite ?? band.input;
  return {
    amount: (freshInput * band.input + event.cache * band.cacheRead + cacheWrite * cacheWritePrice + freshOutput * band.output + event.reasoning * reasoningPrice) / 1e6,
    priced: true,
  };
}

// Short names merge into the single longer key that ends with them (same rule
// the project view documents); done independently against EVENTS.
function projectKeyOf(event) {
  return normalizeKey(event.project, event.path) ?? '(未归属)';
}
const mergedKeys = new Map();
for (const event of EVENTS) {
  const key = projectKeyOf(event);
  if (key === '(未归属)') continue;
  const holders = new Set(EVENTS.map(projectKeyOf).filter((other) => other !== '(未归属)' && other !== key && other.endsWith(`-${key}`)));
  const looksShort = !/^[a-z]:-/.test(key);
  mergedKeys.set(key, looksShort && holders.size === 1 ? [...holders][0] : key);
}
const canonical = (key) => mergedKeys.get(key) ?? key;

const expected = new Map();
for (const event of EVENTS) {
  const project = canonical(projectKeyOf(event));
  const cost = amountOf(event);
  const bucketKey = `${project}|${event.source}`;
  const cell = expected.get(bucketKey) ?? { project, source: event.source, requests: 0, tokens: 0, credits: 0, amount: 0, pricedTokens: 0, unpricedTokens: 0 };
  cell.requests += 1;
  cell.tokens += event.input + event.output;
  cell.credits += event.credits;
  if (cost.priced) {
    cell.amount += cost.amount;
    cell.pricedTokens += event.input + event.output;
  } else {
    cell.unpricedTokens += event.input + event.output;
  }
  expected.set(bucketKey, cell);
}

const init = cliJson(['init']);
check('M17-1 init seeds price rows so the cost column has a caliber', init.priceSeed?.seeded === true && init.priceSeed.models >= 10, init.priceSeed);

const db = new DatabaseSync(dbPath);
const insert = db.prepare(
  `INSERT INTO usage_event (source, event_id, project_key, project_path, model_raw, model_display, ts_utc, ts_local_day,
     input_tokens, cache_read_tokens, output_tokens, reasoning_tokens, total_tokens, token_quality, credits, credit_unit, session_id, ingested_at)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'recorded', ?, ?, ?, '2026-11-19T13:00:00.000Z')`,
);
for (const event of EVENTS) {
  insert.run(
    event.source, event.id, event.project, event.path, event.model, event.display, event.ts, event.ts.slice(0, 10),
    event.input, event.cache, event.output, event.reasoning, event.input + event.output,
    event.credits, event.credits ? 'qoder-credit' : null, `s-${event.id}`,
  );
}
db.close();

const matrix = cliJson(['report', 'matrix', '--limit', '100']);

// M17-2: structure, normalization and the 未归属 bucket.
const projectKeys = matrix.rows.map((row) => row.project_key);
const unassigned = matrix.rows.find((row) => row.unassigned);
check('M17-2 key normalization merges spellings, filters date folders into 未归属', projectKeys.includes('d-workspace-alpha')
  && projectKeys.includes('d-workspace-beta') && projectKeys.includes('d-workspace-gamma')
  && !projectKeys.some((key) => /^\d{4}-\d{2}-\d{2}/.test(key))
  && unassigned?.requests === 2 && unassigned.project_key === '(未归属)'
  && matrix.summary.projects === 3 && matrix.summary.unassignedRequests === 2, {
  projectKeys, unassigned: unassigned && { requests: unassigned.requests, tokens: unassigned.total_tokens }, summary: { projects: matrix.summary.projects, unassignedRequests: matrix.summary.unassignedRequests },
});

// M17-3: every cell matches the independent aggregate (requests / tokens / credits).
const mismatches = [];
for (const row of matrix.rows) {
  for (const [source, cell] of Object.entries(row.by_source)) {
    const want = expected.get(`${row.project_key}|${source}`);
    if (!want) { mismatches.push({ project: row.project_key, source, reason: 'unexpected cell' }); continue; }
    if (want.requests !== cell.requests || want.tokens !== cell.total_tokens || Math.abs(want.credits - cell.credits) > 1e-9) {
      mismatches.push({ project: row.project_key, source, engine: { requests: cell.requests, tokens: cell.total_tokens, credits: cell.credits }, expected: want });
    }
  }
}
check('M17-3 cross table cells match an independent project x source aggregate', mismatches.length === 0
  && matrix.rows.every((row) => Object.values(row.by_source).reduce((sum, cell) => sum + cell.requests, 0) === row.requests), { mismatches, sources: matrix.sources });

// M17-4: cost per cell equals the independent recomputation, and the whole
// matrix agrees with the model cost report on the same snapshot.
const costDiffs = [];
for (const row of matrix.rows) {
  for (const [source, cell] of Object.entries(row.by_source)) {
    const want = expected.get(`${row.project_key}|${source}`);
    if (want && Math.abs(want.amount - cell.estimated_amount) > 0.0005) costDiffs.push({ project: row.project_key, source, engine: cell.estimated_amount, expected: want.amount });
  }
}
const cost = cliJson(['report', 'cost', '--limit', '100']);
const matrixTotal = matrix.rows.reduce((sum, row) => sum + row.estimated_amount, 0);
check('M17-4 project cost column uses the pricing caliber and agrees with report cost', costDiffs.length === 0
  && Math.abs(matrixTotal - matrix.summary.estimatedAmount) < 0.0005
  && Math.abs(matrix.summary.estimatedAmount - cost.summary.estimatedAmount) < 0.0005
  && matrix.summary.priceVersions.join() === cost.summary.priceVersions.join(), {
  costDiffs, matrixTotal: Number(matrixTotal.toFixed(4)), matrixSummary: matrix.summary.estimatedAmount, costSummary: cost.summary.estimatedAmount,
});

// M17-5: credits stay credits; unpriced models only contribute tokens.
const expectedCredits = EVENTS.reduce((sum, event) => sum + event.credits, 0);
const expectedUnpriced = EVENTS.filter((event) => !priceFor(event.model, event.display)).reduce((sum, event) => sum + event.input + event.output, 0);
const unpricedRow = matrix.rows.find((row) => row.project_key === 'd-workspace-gamma');
check('M17-5 credits are not folded into money and unpriced tokens are marked', matrix.summary.credits === expectedCredits
  && matrix.summary.unpricedModels === 1 && matrix.summary.unpricedModelNames[0] === 'Qwen3.7-Max'
  && unpricedRow.unpriced_tokens === 5000
  && matrix.summary.totalTokens > 0
  && Math.abs(matrix.summary.pricedTokenRatio - (matrix.summary.totalTokens - expectedUnpriced) / matrix.summary.totalTokens) < 1e-9, {
  credits: matrix.summary.credits, expectedCredits, unpricedModels: matrix.summary.unpricedModelNames, unpricedRow: unpricedRow && { tokens: unpricedRow.total_tokens, unpriced: unpricedRow.unpriced_tokens, amount: unpricedRow.estimated_amount }, ratio: matrix.summary.pricedTokenRatio,
});

// M17-6: drill-down by the displayed (normalized) key reaches raw spellings,
// and a cell drill adds the source filter.
const alphaCount = JSON.parse(cliOk(['query', '--project', 'd-workspace-alpha', '--json'])).aggregate.requests;
const alphaDsh = JSON.parse(cliOk(['query', '--project', 'd-workspace-alpha', '--source', 'dsh', '--json'])).aggregate.requests;
const unassignedCount = JSON.parse(cliOk(['query', '--project', '(未归属)', '--json'])).aggregate.requests;
check('M17-6 drill-down resolves normalized project keys back to raw adapter keys', alphaCount === 2 && alphaDsh === 1
  && unassignedCount === 2, { alphaCount, alphaDsh, unassignedCount });

// M17-9 (D03): a merged display key drills down to ALL its requests, including
// the short-name rows; every matrix row and cell must agree with its drill.
const gammaRow = matrix.rows.find((row) => row.project_key === 'd-workspace-gamma');
const gammaDrill = JSON.parse(cliOk(['query', '--project', 'd-workspace-gamma', '--json'])).aggregate.requests;
const gammaWb = JSON.parse(cliOk(['query', '--project', 'd-workspace-gamma', '--source', 'workbuddy', '--json'])).aggregate.requests;
const drillDiffs = [];
for (const row of matrix.rows) {
  const total = JSON.parse(cliOk(['query', '--project', row.project_key, '--json'])).aggregate.requests;
  if (total !== row.requests) drillDiffs.push({ project: row.project_key, row: row.requests, drill: total });
  for (const [source, cell] of Object.entries(row.by_source)) {
    const cellDrill = JSON.parse(cliOk(['query', '--project', row.project_key, '--source', source, '--json'])).aggregate.requests;
    if (cellDrill !== cell.requests) drillDiffs.push({ project: row.project_key, source, cell: cell.requests, drill: cellDrill });
  }
}
check('M17-9 merged-key drill-down equals the matrix row and every cell (D03)', gammaRow?.requests === 2 && gammaDrill === 2
  && gammaWb === 1 && drillDiffs.length === 0, { gammaRow: gammaRow?.requests, gammaDrill, gammaWb, drillDiffs });

// M17-10 (D14): sessions are unique ids across sources, not summed per group.
// Insert a session shared by two sources under one project and check the count.
const dbS = new DatabaseSync(dbPath);
dbS.prepare(
  `INSERT INTO usage_event (source, event_id, project_key, model_raw, model_display, ts_utc, ts_local_day,
     input_tokens, output_tokens, total_tokens, token_quality, session_id, ingested_at)
   VALUES ('dsh', 'dup-s1', 'd-workspace-alpha', 'dfmodel', 'DeepSeek-V4-Flash', '2026-11-19T05:00:00.000Z', '2026-11-19',
     100, 10, 110, 'recorded', 'shared-session', '2026-11-19T13:00:00.000Z'),
          ('qoder', 'dup-s2', 'd-workspace-alpha', 'dfmodel', 'DeepSeek-V4-Flash', '2026-11-19T06:00:00.000Z', '2026-11-19',
     200, 20, 220, 'recorded', 'shared-session', '2026-11-19T13:00:00.000Z')`,
).run();
dbS.close();
const matrixDup = cliJson(['report', 'matrix', '--limit', '100']);
const alphaDup = matrixDup.rows.find((row) => row.project_key === 'd-workspace-alpha');
// alpha had 2 distinct sessions (s-a1, s-a2); the shared one adds exactly 1, not 2.
check('M17-10 sessions dedup across sources sharing one id (D14)', alphaDup?.sessions === 3 && alphaDup?.requests === 4, { sessions: alphaDup?.sessions, requests: alphaDup?.requests });

// M17-7: exports flatten the matrix and keep the watermark.
const md = cliOk(['report', 'matrix', '--format', 'md']);
const csvPath = join(home, 'matrix.csv');
const csvAck = cliJson(['report', 'matrix', '--out', csvPath]);
const csv = readFileSync(csvPath, 'utf8');
const csvHeader = csv.split('\n').find((line) => line.startsWith('project_key')) ?? '';
check('M17-7 md/csv exports carry per-editor columns, cost and the snapshot watermark', md.includes('# report matrix')
  && md.includes('| project |') && md.includes('estimated\\_amount') && md.includes('价格版本 2026.09.24')
  && csv.startsWith('# lens export kind=matrix') && csvHeader.includes('dsh_tokens') && csvHeader.includes('zcode_tokens')
  && csvHeader.includes('estimated_amount') && csvAck.format === 'csv' && csvAck.rows === matrix.rows.length, {
  mdBytes: md.length, csvHeader, csvRows: csvAck.rows,
});

// M17-8: reporting never writes, and the same snapshot yields the same bytes.
const before = new DatabaseSync(dbPath);
const countsBefore = {
  events: before.prepare('SELECT COUNT(*) AS c FROM usage_event').get().c,
  prices: before.prepare('SELECT COUNT(*) AS c FROM model_price').get().c,
};
before.close();
const rerun = cliJson(['report', 'matrix', '--limit', '100']);
const after = new DatabaseSync(dbPath);
const countsAfter = {
  events: after.prepare('SELECT COUNT(*) AS c FROM usage_event').get().c,
  prices: after.prepare('SELECT COUNT(*) AS c FROM model_price').get().c,
};
after.close();
check('M17-8 report matrix is read-only and deterministic', JSON.stringify(rerun) === JSON.stringify(matrixDup)
  && countsAfter.events === countsBefore.events && countsAfter.prices === countsBefore.prices, { countsBefore, countsAfter });

rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
const failed = results.filter((row) => !row.pass);
process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, results }, null, 2)}\n`);
process.exit(failed.length === 0 ? 0 : 1);
