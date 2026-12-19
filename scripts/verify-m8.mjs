#!/usr/bin/env node
// M8 acceptance: full dashboard window + multidimensional read-only API.
// Runs against the real sources (read-only) in a temp LENS_HOME, independently
// recomputes report numbers from SQLite, and launches Electron with a live
// serve to assert the renderer actually connects (SSE clients > 0).
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import electronPath from 'electron';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { defaultConfig } from '../src/config.mjs';
import { normalizeModelKey, resolveModelIdentity } from '../src/pricing/model-identity.mjs';
import { listAdapters } from '../src/adapters/index.mjs';
import { readServeAuth } from '../src/realtime/auth-token.mjs';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = join(projectRoot, 'src', 'cli.mjs');
const results = [];
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function check(name, pass, evidence) {
  results.push({ name, pass: Boolean(pass), evidence });
}

function cli(args, env) {
  const result = spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, env: { ...process.env, ...env } });
  if (result.status !== 0) throw new Error(`cli ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  return JSON.parse(result.stdout);
}

function get(port, path) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, headers: { Authorization: `Bearer ${authToken}` } }, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
}

async function waitFor(predicate, timeoutMs, stepMs = 100) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return true;
    await wait(stepMs);
  }
  return false;
}

function killTree(pid) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore' });
  else process.kill(pid, 'SIGTERM');
}

const home = mkdtempSync(join(tmpdir(), 'lens-verify-m8-'));
const dbPath = join(home, 'lens.db');
const env = { LENS_HOME: home };
let serve = null;
let electron = null;
let port = 0;
let authToken = null;

try {
  cli(['init', '--json', '--db', dbPath], env);
  const defaults = defaultConfig();
  const frozenSources = {};
  for (const id of ['qoder', 'qoder-desktop']) {
    const sourceDir = defaults.sources[id]?.projectsDir;
    if (!sourceDir || !existsSync(sourceDir)) continue;
    const frozenDir = join(home, `${id}-projects`);
    cpSync(sourceDir, frozenDir, { recursive: true });
    frozenSources[id] = { projectsDir: frozenDir };
  }
  writeFileSync(join(home, 'lens.config.json'), JSON.stringify({ sources: frozenSources }), 'utf8');
  cli(['ingest', '--json', '--db', dbPath], env);
  // Freeze the temp database for the three-way comparison: the real source
  // files keep growing while this script runs (the user's own agents are
  // logging), so serve's collector must not ingest during the checks.
  const allSources = listAdapters();
  writeFileSync(join(home, 'lens.config.json'), JSON.stringify({ sources: Object.fromEntries(allSources.map((id) => [id, { enabled: false }])) }), 'utf8');

  serve = spawn(process.execPath, [CLI_PATH, 'serve', '--port', '0', '--db', dbPath], { env: { ...process.env, ...env } });
  let serveOut = '';
  serve.stdout.on('data', (chunk) => (serveOut += chunk.toString('utf8')));
  const serveReady = await waitFor(() => /port: \d+/.test(serveOut), 15000);
  const portMatch = serveOut.match(/port: (\d+)/);
  port = portMatch ? Number(portMatch[1]) : 0;
  authToken = readServeAuth(home, { port })?.token ?? null;
  check('M8-1 serve starts with analysis API endpoints', serveReady && port > 0 && serveOut.includes('/api/report'), { port, ready: serveReady });

  const db = openDatabase(dbPath);
  const totalRequests = db.prepare('SELECT COUNT(*) c FROM usage_event').get().c;

  // M8-2: API source report matches CLI report and independent SQL recompute.
  const apiSource = JSON.parse((await get(port, '/api/report?kind=source&limit=100')).body);
  const cliSource = cli(['report', 'source', '--json', '--limit', '100', '--db', dbPath], env);
  const sqlPerSource = db.prepare('SELECT source, COUNT(*) requests, COALESCE(SUM(total_tokens),0) total FROM usage_event GROUP BY source').all();
  const sourceMatch = apiSource.rows.every((row) => {
    const sql = sqlPerSource.find((s) => s.source === row.source);
    const cliRow = cliSource.rows.find((r) => r.source === row.source);
    return sql && cliRow && row.requests === sql.requests && row.total_tokens === sql.total && row.requests === cliRow.requests && row.total_tokens === cliRow.total_tokens;
  });
  check('M8-2 API source report matches CLI and independent SQL', sourceMatch && apiSource.summary.totalRequests === totalRequests, { apiRows: apiSource.rows.length, totalRequests, sqlSources: sqlPerSource.length });

  // M8-3: time dimension (daily/weekly/monthly) request sums equal the total.
  const timeOk = [];
  for (const kind of ['daily', 'weekly', 'monthly']) {
    const data = JSON.parse((await get(port, `/api/report?kind=${kind}&limit=1000`)).body);
    const sum = data.rows.reduce((a, r) => a + r.requests, 0);
    timeOk.push({ kind, sum, ok: sum === totalRequests });
  }
  check('M8-3 daily/weekly/monthly request sums equal total', timeOk.every((t) => t.ok), { timeOk, totalRequests });

  // M8-4: model dimension matches independent SQL group-by.
  const apiModel = JSON.parse((await get(port, '/api/report?kind=model&limit=1000')).body);
  const sqlModels = db.prepare('SELECT model_display, model_raw, COUNT(*) requests, COALESCE(SUM(total_tokens),0) total, COALESCE(SUM(credits),0) credits FROM usage_event GROUP BY model_display, model_raw').all();
  const sqlCreditModels = db.prepare('SELECT model_display, model_raw, COALESCE(SUM(credits),0) credits FROM credit_event GROUP BY model_display, model_raw').all();
  const sqlUsageCreditUnits = db.prepare('SELECT model_display, model_raw, credit_unit, COALESCE(SUM(credits),0) credits FROM usage_event GROUP BY model_display, model_raw, credit_unit').all();
  const sqlCreditUnits = db.prepare('SELECT model_display, model_raw, credit_unit, COALESCE(SUM(credits),0) credits FROM credit_event GROUP BY model_display, model_raw, credit_unit').all();
  const modelKey = (row) => JSON.stringify([row.model_display ?? null, row.model_raw ?? null]);
  const expectedModelKeys = new Set([...sqlModels, ...sqlCreditModels].map(modelKey));
  const modelMatch = apiModel.rows.length === expectedModelKeys.size && apiModel.rows.every((row) => {
    const usage = sqlModels.find((item) => modelKey(item) === modelKey(row));
    const expectedUnits = {};
    for (const item of [...sqlUsageCreditUnits, ...sqlCreditUnits]) {
      if (modelKey(item) !== modelKey(row)) continue;
      if (!item.credit_unit && !item.credits) continue;
      const unit = item.credit_unit || '(未标注)';
      expectedUnits[unit] = (expectedUnits[unit] ?? 0) + item.credits;
    }
    const units = Object.keys(expectedUnits);
    const expectedScalar = units.length > 1 ? null : units.reduce((sum, unit) => sum + expectedUnits[unit], 0);
    const actualUnits = Object.fromEntries(Object.entries(row.credits_by_unit ?? {}).sort());
    const sortedExpected = Object.fromEntries(Object.entries(expectedUnits).sort());
    return row.requests === (usage?.requests ?? 0)
      && row.total_tokens === (usage?.total ?? 0)
      && row.credits === expectedScalar
      && JSON.stringify(actualUnits) === JSON.stringify(sortedExpected);
  });
  check('M8-4 API model report matches independent SQL', modelMatch, { apiModels: apiModel.rows.length, sqlModels: sqlModels.length, creditOnlyModels: sqlCreditModels.filter((row) => !sqlModels.some((item) => modelKey(item) === modelKey(row))).length });

  // M8-5: filtered drill-down count matches aggregate (source + model filters).
  const drillSource = apiSource.rows[0]?.source;
  const drillModel = apiModel.rows[0]?.model_display || apiModel.rows[0]?.model_raw;
  const drill = JSON.parse((await get(port, `/api/query?source=${encodeURIComponent(drillSource)}&model=${encodeURIComponent(drillModel)}&rows=1&limit=1000000`)).body);
  const drillSql = db.prepare('SELECT COUNT(*) c FROM usage_event WHERE source = ? AND (model_display = ? OR model_raw = ?)').get(drillSource, drillModel, drillModel);
  const expectedRows = Math.min(drill.aggregate.requests, 10000);
  check('M8-5 drill-down rows match aggregate and SQL under combined filters', drill.rows.length === expectedRows && drill.aggregate.requests === drillSql.c, { source: drillSource, model: drillModel, rows: drill.rows.length, expectedRows, aggregate: drill.aggregate.requests, sql: drillSql.c, rowCap: 10000 });

  // M8-6: caliber preserved — cross-source sum stays null, estimated ratio present.
  const estimatedCount = db.prepare("SELECT COUNT(*) c FROM usage_event WHERE token_quality='estimated'").get().c;
  const expectedRatio = totalRequests ? estimatedCount / totalRequests : null;
  const ratioOk = apiSource.summary.crossSourceTokenSum === null && (expectedRatio === null ? apiSource.summary.estimatedRatio === null : Math.abs(apiSource.summary.estimatedRatio - expectedRatio) < 1e-9);
  check('M8-6 cross-source caliber preserved in API', ratioOk, { crossSourceTokenSum: apiSource.summary.crossSourceTokenSum, estimatedRatio: apiSource.summary.estimatedRatio, expectedRatio });

  // M8-7: dimensions endpoint lists real sources/models.
  const dims = JSON.parse((await get(port, '/api/dimensions')).body);
  const dimSources = db.prepare('SELECT DISTINCT source FROM usage_event ORDER BY source').all().map((r) => r.source);
  const dimRows = db.prepare('SELECT source, provider, model_display, model_raw, COUNT(*) AS requests FROM usage_event GROUP BY source, provider, model_display, model_raw').all();
  const expectedModels = new Map();
  for (const row of dimRows) {
    const identity = resolveModelIdentity(defaultConfig(), {
      source: row.source, provider: row.provider, modelRaw: row.model_raw, modelDisplay: row.model_display,
    });
    const key = normalizeModelKey(identity.modelKey) ?? normalizeModelKey(identity.display) ?? '(未知)';
    expectedModels.set(key, (expectedModels.get(key) ?? 0) + row.requests);
  }
  const actualModels = new Map(dims.models.map((row) => [
    normalizeModelKey(row.model_key) ?? normalizeModelKey(row.model_display) ?? normalizeModelKey(row.model_raw) ?? '(未知)',
    row.requests,
  ]));
  const dimModelsOk = expectedModels.size === actualModels.size
    && [...expectedModels].every(([key, requests]) => actualModels.get(key) === requests);
  check('M8-7 dimensions endpoint matches SQL distinct', JSON.stringify(dims.sources) === JSON.stringify(dimSources) && dimModelsOk, { sources: dims.sources, models: dims.models.length, expectedModels: expectedModels.size, rawModelGroups: sqlModels.length });

  // M8-8: unknown kind is a 400, existing endpoints untouched.
  const bad = await get(port, '/api/report?kind=bogus');
  const health = JSON.parse((await get(port, '/health')).body);
  check('M8-8 invalid kind rejected, health intact', bad.status === 400 && health.ok === true, { badStatus: bad.status, health });

  closeDatabase(db);

  // M8-9: Electron launches with the dashboard window and the shell really has
  // a live feed. Since M20 that single SSE socket lives in the main process
  // (renderers hold none), so clients===1 is the positive signal — still the
  // regression guard for the preload ESM bug that M6 automation missed.
  const settingsFile = join(home, 'desktop-settings.json');
  writeFileSync(settingsFile, JSON.stringify({ autostart: false, clickThrough: true, port, onboardingDone: true }), 'utf8');
  let electronOut = '';
  let electronErr = '';
  // Same host trap as verify-m6: an inherited ELECTRON_RUN_AS_NODE=1 turns the
  // GUI launch into plain Node, where `import { BrowserWindow } from 'electron'`
  // has no named exports. The isolated profile keeps the single-instance lock
  // and cache away from the user's running Lens window.
  const electronEnv = { ...process.env, LENS_HOME: home };
  delete electronEnv.ELECTRON_RUN_AS_NODE;
  electron = spawn(electronPath, ['.', `--user-data-dir=${join(home, 'electron-profile')}`], { cwd: projectRoot, env: electronEnv });
  electron.stdout.on('data', (chunk) => (electronOut += chunk.toString('utf8')));
  electron.stderr.on('data', (chunk) => (electronErr += chunk.toString('utf8')));
  const ready = await waitFor(() => electronOut.includes('desktop-ready'), 30000);
  const diagLine = electronOut.split('\n').find((l) => l.includes('desktop-ready'));
  let diag = null;
  try { diag = diagLine ? JSON.parse(diagLine) : null; } catch { diag = null; }
  const connected = await waitFor(async () => {
    const h = JSON.parse((await get(port, '/health')).body);
    return h.clients === 1;
  }, 20000);
  const finalHealth = JSON.parse((await get(port, '/health')).body);
  const noPreloadError = !/Cannot use import statement|window\.lens|getPort/.test(electronErr);
  check('M8-9 Electron dashboard connects live (one main-process feed, no preload errors)', ready && Boolean(diag?.mainWindow?.created) && connected && noPreloadError, { ready, mainWindow: diag?.mainWindow, clients: finalHealth.clients, stderrTail: electronErr.slice(-300) });
} finally {
  if (electron && electron.pid) killTree(electron.pid);
  if (serve && serve.pid) killTree(serve.pid);
  await wait(300);
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    // Windows may briefly lock SQLite WAL files; leftover temp dir is harmless.
  }
}

const failed = results.filter((result) => !result.pass);
process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, results }, null, 2)}\n`);
process.exit(failed.length === 0 ? 0 : 1);