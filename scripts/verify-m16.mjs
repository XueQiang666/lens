#!/usr/bin/env node
// M16 acceptance: price catalog seeding, per-model cost estimation, real credits
// kept separate, explicit unpriced models, and price provenance (version / fetch
// date / source URL). Runs against a throwaway LENS_HOME so the live database is
// never touched; every amount is recomputed here from the raw events with an
// independent implementation of the peak/off-peak rule and the price table.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const CLI_PATH = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const CATALOG_PATH = fileURLToPath(new URL('../pricing/catalog.json', import.meta.url));
const home = mkdtempSync(join(tmpdir(), 'lens-m16-'));
const dbPath = join(home, 'lens.db');
const env = { ...process.env, LENS_HOME: home };
const results = [];

function check(name, pass, evidence) {
  results.push({ name, pass: Boolean(pass), evidence });
}

function cli(args) {
  const out = spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024 });
  return out;
}

function cliOk(args) {
  const out = cli(args);
  if (out.status !== 0) throw new Error(out.stderr || out.stdout);
  return out.stdout;
}

const cliJson = (args) => JSON.parse(cliOk([...args, '--json']));

// Independent price table, copied by hand from pricing/catalog.json so the
// engine's own loader never feeds its own expectations.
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

// Independent peak rule: Beijing weekday 09:00-12:00 / 14:00-18:00.
function localHourDow(iso) {
  const date = new Date(Date.parse(iso) + 8 * 3600 * 1000);
  return { hour: date.getUTCHours(), dow: date.getUTCDay() };
}

function isPeak(iso) {
  const { hour, dow } = localHourDow(iso);
  return dow >= 1 && dow <= 5 && ((hour >= 9 && hour < 12) || (hour >= 14 && hour < 18));
}

function amountOf(event, entry) {
  if (!entry) return 0;
  const band = entry.flat ?? (isPeak(event.ts_utc) ? entry.peak : entry.offpeak);
  // cacheWrite is a subset of input (D06): subtract from fresh input, charge
  // at its own rate or fall back to the input rate.
  const cacheWrite = event.cacheWrite ?? 0;
  const freshInput = Math.max(0, event.input - event.cache - cacheWrite);
  const freshOutput = Math.max(0, event.output - event.reasoning);
  const reasoningPrice = band.reasoning ?? band.output;
  const cacheWritePrice = band.cacheWrite ?? band.input;
  return (freshInput * band.input + event.cache * band.cacheRead + cacheWrite * cacheWritePrice + freshOutput * band.output + event.reasoning * reasoningPrice) / 1e6;
}

const EVENTS = [
  { source: 'dsh', event_id: 'p1', model_raw: 'dfmodel', model_display: 'DeepSeek-V4-Flash', ts_utc: '2026-11-19T02:00:00.000Z', input: 1000000, cache: 200000, output: 100000, reasoning: 40000, credits: null },
  { source: 'dsh', event_id: 'p2', model_raw: 'dfmodel', model_display: 'DeepSeek-V4-Flash', ts_utc: '2026-11-19T12:00:00.000Z', input: 1000000, cache: 0, output: 100000, reasoning: 0, credits: null },
  { source: 'dsh', event_id: 'p3', model_raw: 'dfmodel', model_display: 'DeepSeek-V4-Flash', ts_utc: '2026-11-21T02:00:00.000Z', input: 500000, cache: 100000, output: 50000, reasoning: 0, credits: null },
  { source: 'zcode', event_id: 'p4', model_raw: 'gfmodel', model_display: 'GLM-5.3-Flash', ts_utc: '2026-11-19T06:00:00.000Z', input: 100000, cache: 0, output: 10000, reasoning: 0, credits: null },
  { source: 'qoder', event_id: 'p5', model_raw: 'qmodel_latest', model_display: 'Qwen3.7-Max', ts_utc: '2026-11-19T05:00:00.000Z', input: 5000, cache: 0, output: 5000, reasoning: 0, credits: 12.5 },
];

const init = cliJson(['init']);
check('M16-1 init seeds the versioned catalog into model_price', init.priceSeed?.seeded === true && init.priceSeed.version === '2026.09.24' && init.priceSeed.models >= 10, init.priceSeed);

const db = new DatabaseSync(dbPath);
const insert = db.prepare(
  `INSERT INTO usage_event (source, event_id, model_raw, model_display, ts_utc, ts_local_day, input_tokens, cache_read_tokens,
     output_tokens, reasoning_tokens, total_tokens, token_quality, credits, credit_unit, ingested_at)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'recorded', ?, ?, '2026-11-19T13:00:00.000Z')`,
);
for (const event of EVENTS) {
  insert.run(
    event.source, event.event_id, event.model_raw, event.model_display, event.ts_utc, event.ts_utc.slice(0, 10),
    event.input, event.cache, event.output, event.reasoning, event.input + event.output,
    event.credits, event.credits === null ? null : 'qoder-credit',
  );
}
const seededRows = db.prepare('SELECT * FROM model_price ORDER BY model_key').all();
const priceCountBefore = seededRows.length;
const catalog = JSON.parse(readFileSync(CATALOG_PATH, 'utf8'));
db.close();

const report = cliJson(['report', 'cost']);

// M16-2: per-model amount equals an independent recomputation from raw events.
const expectedByModel = {};
for (const event of EVENTS) {
  const entry = priceFor(event.model_raw, event.model_display);
  const key = entry ? entry.key : `unpriced:${event.model_display}`;
  expectedByModel[key] = (expectedByModel[key] ?? 0) + amountOf(event, entry);
}
const compared = report.rows.map((row) => {
  const engineKey = row.priced ? row.model_key : `unpriced:${row.model}`;
  const expected = expectedByModel[engineKey] ?? 0;
  const actual = row.estimated_amount ?? 0;
  return { model: row.model, key: engineKey, expected: Number(expected.toFixed(4)), actual, diff: Math.abs(expected - actual) };
});
check('M16-2 per-model estimated amount matches an independent recomputation', compared.every((row) => row.diff < 0.0005) && compared.length === 3, compared);

// M16-3: real credits stay separate from money.
const engineCredits = report.rows.filter((row) => row.credits > 0).map((row) => [row.model, row.credits]);
const expectedCredits = Math.round(EVENTS.reduce((sum, event) => sum + (event.credits ?? 0), 0) * 10000) / 10000;
check('M16-3 real credits are summed exactly and not folded into money', report.summary.realCredits === expectedCredits
  && engineCredits.length === 1 && engineCredits[0][1] === expectedCredits
  && report.rows.find((row) => row.model === 'Qwen3.7-Max')?.estimated_amount === null
  && report.summary.estimatedAmount === Math.round(compared.reduce((sum, row) => sum + row.actual, 0) * 10000) / 10000, {
  realCredits: report.summary.realCredits, expectedCredits, engineCredits, estimatedAmount: report.summary.estimatedAmount,
});

// M16-4: unpriced models are listed, excluded from the amount, and counted.
const unpricedModels = report.unpriced.map((row) => row.model);
check('M16-4 unpriced models are explicit and excluded from the estimate', unpricedModels.includes('Qwen3.7-Max')
  && report.summary.unpricedModels === 1 && report.summary.unpricedRequests === 1
  && report.summary.pricedRequests === EVENTS.length - 1, {
  unpricedModels, summary: { unpricedModels: report.summary.unpricedModels, unpricedRequests: report.summary.unpricedRequests, pricedRequests: report.summary.pricedRequests },
});

// M16-5: every amount is traceable to currency, price version, fetch date and URL.
const provenance = report.rows.filter((row) => row.priced).map((row) => ({
  model: row.model,
  currency: row.price.currency,
  version: row.price.version,
  fetchedAt: row.price.fetched_at,
  sourceUrl: row.price.source_url,
  confidence: row.price.confidence,
}));
check('M16-5 price provenance (currency/version/date/source/confidence) travels with every row', provenance.length === 2
  && provenance.every((row) => row.currency === 'CNY' && row.version === catalog.version && row.fetchedAt === catalog.fetchedAt
    && /^https:\/\//.test(row.sourceUrl) && ['official', 'assumed'].includes(row.confidence))
  && report.summary.priceVersions.length === 1 && report.summary.priceFetchedAt === catalog.fetchedAt, provenance);

// M16-6: peak/off-peak split is exact per hour, not a daily average.
const deepseek = report.rows.find((row) => row.model_key === 'deepseek-v4.1-flash');
const peakTokens = EVENTS.filter((event) => event.model_raw === 'dfmodel' && isPeak(event.ts_utc)).reduce((sum, event) => sum + event.input + event.output, 0);
const offpeakTokens = EVENTS.filter((event) => event.model_raw === 'dfmodel' && !isPeak(event.ts_utc)).reduce((sum, event) => sum + event.input + event.output, 0);
const expectedDeepseek = EVENTS.filter((event) => event.model_raw === 'dfmodel').reduce((sum, event) => sum + amountOf(event, priceFor(event.model_raw)), 0);
check('M16-6 peak/off-peak buckets match an independent hour-by-hour split', deepseek?.periods.peak_tokens === peakTokens
  && deepseek?.periods.offpeak_tokens === offpeakTokens
  && Math.abs((deepseek?.periods.peak_amount + deepseek?.periods.offpeak_amount) - expectedDeepseek) < 0.0005
  && report.summary.peakSplit === true, {
  engine: { peak: deepseek?.periods.peak_tokens, offpeak: deepseek?.periods.offpeak_tokens, amount: expectedDeepseek },
  expected: { peak: peakTokens, offpeak: offpeakTokens },
});

// M16-7: reseeding is idempotent; a manual price takes effect and is versioned.
const reseed = cliJson(['price', 'seed']);
const set = cliJson(['price', 'set', 'qwen3.7-max', '--input', '10', '--output', '30', '--cache-read', '1', '--version', 'manual-test', '--aliases', 'qmodel_latest,Qwen3.7-Max', '--source-url', 'https://example.invalid/pricing']);
const afterSet = cliJson(['report', 'cost']);
const qwen = afterSet.rows.find((row) => row.model === 'Qwen3.7-Max');
const expectedQwen = (5000 * 10 + 5000 * 30) / 1e6;
const db2 = new DatabaseSync(dbPath);
const priceRows = db2.prepare('SELECT COUNT(*) AS c FROM model_price').get().c;
const versions = db2.prepare("SELECT version FROM model_price WHERE model_key = 'qwen3.7-max'").all().map((row) => row.version);
db2.close();
check('M16-7 reseed is idempotent and a manual price is versioned + effective', reseed.inserted === 0 && reseed.updated === priceCountBefore
  && priceRows === priceCountBefore + 1 && set.action === 'inserted'
  && qwen?.priced === true && Math.abs(qwen.estimated_amount - expectedQwen) < 0.0005
  && qwen.price.version === 'manual-test' && versions.includes('manual-test')
  && afterSet.summary.unpricedModels === 0 && afterSet.summary.priceVersions.length === 2, {
  reseed, priceRows, versions, qwen: { amount: qwen?.estimated_amount, expected: expectedQwen, version: qwen?.price.version }, summary: afterSet.summary,
});

// M16-9 (D06): cacheWrite folded into input is never double counted. Insert a
// minimax-caliber event (input includes cacheWrite), price it with and without
// an own cacheWrite rate, and recompute independently: the write tokens price
// at the input rate (no own rate) or at the own rate INSTEAD of it (differential).
const db3 = new DatabaseSync(dbPath);
db3.prepare(
  `INSERT INTO usage_event (source, event_id, model_raw, model_display, ts_utc, ts_local_day, input_tokens, cache_read_tokens,
     cache_write_tokens, output_tokens, reasoning_tokens, total_tokens, token_quality, ingested_at)
   VALUES ('minimax', 'cw1', 'minimax-m3.1-flash', 'MiniMax-M3.1-Flash', '2026-11-19T03:00:00.000Z', '2026-11-19',
     26151, 0, 26151, 63, 0, 26214, 'recorded', '2026-11-19T13:00:00.000Z')`,
).run();
db3.close();
const cwNoRate = cliJson(['report', 'cost']);
const cwRowNo = cwNoRate.rows.find((row) => row.model === 'MiniMax-M3.1-Flash');
// Independent recompute: whole input at 2.1 (write falls back to input rate), output at 8.4.
const cwExpectedNo = (26151 * 2.1 + 63 * 8.4) / 1e6;
const cwMissingNo = cwNoRate.summary.missingPriceFields ?? [];
cliJson(['price', 'set', 'minimax-m3.1-flash', '--input', '2.1', '--output', '8.4', '--cache-read', '0.42', '--cache-write', '2.6', '--version', 'cw-test', '--aliases', 'minimax-m3.1-flash,MiniMax-M3.1-Flash', '--source-url', 'https://example.invalid/pricing']);
const cwWithRate = cliJson(['report', 'cost']);
const cwRowWith = cwWithRate.rows.find((row) => row.model === 'MiniMax-M3.1-Flash');
// Independent recompute: write tokens at 2.6 INSTEAD of 2.1, output at 8.4.
const cwExpectedWith = (26151 * 2.6 + 63 * 8.4) / 1e6;
check('M16-9 cacheWrite inside input is charged once, own rate replaces not doubles (D06)', cwRowNo?.priced === true
  && Math.abs(cwRowNo.estimated_amount - cwExpectedNo) < 0.0005
  && !cwMissingNo.includes('cacheWrite')
  && cwRowWith?.priced === true
  && Math.abs(cwRowWith.estimated_amount - cwExpectedWith) < 0.0005
  && cwRowWith.estimated_amount < cwRowNo.estimated_amount * 1.5, {
  noRate: { amount: cwRowNo?.estimated_amount, expected: cwExpectedNo, missing: cwMissingNo },
  withRate: { amount: cwRowWith?.estimated_amount, expected: cwExpectedWith },
});

// M16-8: validation + exports + read-only discipline.
const badSet = cli(['price', 'set', 'nope', '--input', '1', '--output', '2']);
const before = new DatabaseSync(dbPath);
const countBefore = before.prepare('SELECT COUNT(*) AS c FROM usage_event').get().c;
const priceBefore = before.prepare('SELECT COUNT(*) AS c FROM model_price').get().c;
before.close();
const md = cliOk(['report', 'cost', '--format', 'md']);
const csvPath = join(home, 'cost.csv');
const csvExport = cliJson(['report', 'cost', '--out', csvPath]);
const csv = readFileSync(csvPath, 'utf8');
const after = new DatabaseSync(dbPath);
const countAfter = after.prepare('SELECT COUNT(*) AS c FROM usage_event').get().c;
const priceAfter = after.prepare('SELECT COUNT(*) AS c FROM model_price').get().c;
after.close();
check('M16-8 missing --version is rejected; md/csv exports carry the price watermark and rows', badSet.status !== 0
  && /--version/.test(`${badSet.stderr}${badSet.stdout}`)
  && md.includes('# report cost') && md.includes('价格版本 2026.09.24') && md.includes('manual-test')
  && md.includes('| model |') && md.includes('estimated\\_amount')
  && csv.includes('price_version') && csv.includes('estimated_amount') && csv.includes('price_confidence')
  && csvExport.ok === true && csvExport.format === 'csv'
  && countAfter === countBefore && priceAfter === priceBefore, {
  badExit: badSet.status, mdBytes: md.length, csvHeader: csv.split('\n').find((line) => line.startsWith('model')), csvPath: csvExport.path, counts: { events: [countBefore, countAfter], prices: [priceBefore, priceAfter] },
  checks: {
    badVersionRejected: /--version/.test(`${badSet.stderr}${badSet.stdout}`),
    mdCost: md.includes('# report cost'),
    mdVersion: md.includes('价格版本 2026.09.24'),
    mdManual: md.includes('manual-test'),
    mdModel: md.includes('| model |'),
    mdEstimated: md.includes('estimated\\_amount'),
    csvVersion: csv.includes('price_version'),
    csvEstimated: csv.includes('estimated_amount'),
    csvConfidence: csv.includes('price_confidence'),
    exportOk: csvExport.ok === true && csvExport.format === 'csv',
  },
});

rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
const failed = results.filter((row) => !row.pass);
process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, results }, null, 2)}\n`);
process.exit(failed.length === 0 ? 0 : 1);
