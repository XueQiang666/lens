#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';

const CLI_PATH = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const results = [];

function check(name, pass, evidence) {
  results.push({ name, pass: Boolean(pass), evidence });
}

function cli(args, env) {
  const result = spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, env: { ...process.env, ...env } });
  if (result.status !== 0) throw new Error(`cli ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  return JSON.parse(result.stdout);
}

// Independent nearest-rank percentile, not imported from src/report/stats.
function pct(values, p) {
  const nums = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!nums.length) return null;
  const rank = Math.ceil((p / 100) * nums.length);
  return nums[Math.min(Math.max(rank - 1, 0), nums.length - 1)];
}
function mean(values) {
  const nums = values.filter((v) => Number.isFinite(v));
  return nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : null;
}
const close = (a, b) => (a === null && b === null) || (Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) < 1e-6);

const home = mkdtempSync(join(tmpdir(), 'lens-verify-m7-'));
const dbPath = join(home, 'lens.db');
const env = { LENS_HOME: home };

try {
  cli(['init', '--json', '--db', dbPath], env);
  cli(['ingest', '--json', '--db', dbPath], env);

  const db = openDatabase(dbPath);
  const totalRequests = db.prepare('SELECT COUNT(*) c FROM usage_event').get().c;

  // M7-1: per-source request counts sum to the total.
  const sourceReport = cli(['report', 'source', '--json', '--limit', '100', '--db', dbPath], env);
  const sourceSum = sourceReport.rows.reduce((a, r) => a + r.requests, 0);
  check('M7-1 per-source request counts sum to total', sourceSum === totalRequests && sourceReport.summary.totalRequests === totalRequests, { sourceSum, totalRequests, summaryTotal: sourceReport.summary.totalRequests });

  // M7-5: cross-source summary has no single token sum and reports estimated ratio.
  const estimatedCount = db.prepare("SELECT COUNT(*) c FROM usage_event WHERE token_quality='estimated'").get().c;
  const expectedRatio = totalRequests ? estimatedCount / totalRequests : null;
  check('M7-5 cross-source summary avoids single token sum, shows estimated ratio', sourceReport.summary.crossSourceTokenSum === null && close(sourceReport.summary.estimatedRatio, expectedRatio), { crossSourceTokenSum: sourceReport.summary.crossSourceTokenSum, estimatedRatio: sourceReport.summary.estimatedRatio, expectedRatio, estimatedCount });

  // M7-2: caliber labels per source.
  const reconcile = cli(['report', 'reconcile', '--json', '--db', dbPath], env);
  const qualityFor = (source) => reconcile.quality.filter((q) => q.source === source);
  // M13: qoder chains are estimated/approx; compact-boundary requests carry
  // recorded usage with approx timing.
  const qoderOk = qualityFor('qoder').every((q) => (q.token_quality === 'estimated' || q.token_quality === 'recorded') && q.timing_quality === 'approx');
  const wbOk = qualityFor('workbuddy').every((q) => q.token_quality === 'recorded' && q.timing_quality === 'exact');
  const zcodeOk = qualityFor('zcode').every((q) => q.token_quality === 'recorded' && q.timing_quality === 'exact');
  check('M7-2 caliber labels correct per source', qoderOk && wbOk && zcodeOk, { qoder: qualityFor('qoder'), workbuddy: qualityFor('workbuddy'), zcode: qualityFor('zcode') });

  // M7-3 + M7-4: latency percentiles and cache hit rate independently recomputed.
  const latency = cli(['report', 'latency', '--json', '--db', dbPath], env);
  const latencyMismatch = [];
  for (const row of latency.rows) {
    const events = db.prepare('SELECT ttft_ms, output_tps, duration_ms, cache_read_tokens, input_tokens FROM usage_event WHERE source = ?').all(row.source);
    const ttft = events.map((e) => e.ttft_ms);
    const tps = events.map((e) => e.output_tps);
    const duration = events.map((e) => e.duration_ms);
    if (!close(row.ttft.p50, pct(ttft, 50)) || !close(row.ttft.p90, pct(ttft, 90)) || !close(row.ttft.avg, mean(ttft))) latencyMismatch.push({ source: row.source, field: 'ttft', report: row.ttft, independent: { p50: pct(ttft, 50), p90: pct(ttft, 90), avg: mean(ttft) } });
    if (!close(row.output_tps.p50, pct(tps, 50)) || !close(row.duration.p90, pct(duration, 90))) latencyMismatch.push({ source: row.source, field: 'tps/duration' });
    const cacheRead = events.reduce((a, e) => a + (e.cache_read_tokens ?? 0), 0);
    const input = events.reduce((a, e) => a + (e.input_tokens ?? 0), 0);
    const expectedHit = input ? cacheRead / input : null;
    if (!close(row.cache_hit_rate, expectedHit)) latencyMismatch.push({ source: row.source, field: 'cache_hit_rate', report: row.cache_hit_rate, expected: expectedHit });
  }
  check('M7-3/4 latency percentiles and cache hit rate match independent recompute', latencyMismatch.length === 0, { latencyMismatch, sources: latency.rows.map((r) => r.source) });

  // M7-4b: WorkBuddy output_tps equals completion_tokens * 1000 / generation_ms.
  const wbTpsBad = db.prepare("SELECT COUNT(*) c FROM usage_event WHERE source='workbuddy' AND generation_ms > 0 AND ABS(output_tps - output_tokens * 1000.0 / generation_ms) > 1e-6").get().c;
  check('M7-4b WorkBuddy output_tps formula holds', wbTpsBad === 0, { violations: wbTpsBad });

  // M7-6: reconcile per-source matches SQL.
  const reconcileMismatch = [];
  for (const row of reconcile.perSource) {
    const sql = db.prepare(`SELECT COUNT(*) requests,
      COALESCE(SUM(input_tokens),0) input,
      COALESCE(SUM(cache_read_tokens),0) cache,
      COALESCE(SUM(output_tokens),0) output,
      COALESCE(SUM(credits),0) + COALESCE((SELECT SUM(credits) FROM credit_event WHERE source=?),0) credits
      FROM usage_event WHERE source=?`).get(row.source, row.source);
    if (row.requests !== sql.requests || row.input_tokens !== sql.input || row.cache_read_tokens !== sql.cache || row.output_tokens !== sql.output || Math.abs(row.credits - sql.credits) > 1e-6) reconcileMismatch.push({ source: row.source, report: row, sql });
  }
  check('M7-6 reconcile per-source matches SQL', reconcileMismatch.length === 0, { reconcileMismatch });

  // M7-7: drill down to request-level detail for one session and one project; counts match aggregates.
  const drillSession = db.prepare('SELECT session_id, COUNT(*) c FROM usage_event WHERE session_id IS NOT NULL GROUP BY session_id ORDER BY c ASC LIMIT 1').get();
  const drillProject = db.prepare('SELECT project_key, COUNT(*) c FROM usage_event WHERE project_key IS NOT NULL GROUP BY project_key ORDER BY c ASC LIMIT 1').get();
  const sessionDrill = cli(['query', '--session', drillSession.session_id, '--rows', '--limit', '1000000', '--json', '--db', dbPath], env);
  const projectDrill = cli(['query', '--project', drillProject.project_key, '--rows', '--limit', '1000000', '--json', '--db', dbPath], env);
  check(
    'M7-7 drill-down detail count matches aggregate (session + project)',
    sessionDrill.rows.length === drillSession.c && sessionDrill.aggregate.requests === drillSession.c && projectDrill.rows.length === drillProject.c && projectDrill.aggregate.requests === drillProject.c,
    { session: drillSession.session_id, sessionRows: sessionDrill.rows.length, sessionAgg: sessionDrill.aggregate.requests, project: drillProject.project_key, projectRows: projectDrill.rows.length, projectAgg: projectDrill.aggregate.requests },
  );

  // M7-8: stable JSON field names.
  const stableFields = ['requests', 'input_tokens', 'cache_read_tokens', 'output_tokens', 'total_tokens', 'credits'];
  const fieldsOk = sourceReport.rows.every((row) => stableFields.every((f) => f in row));
  check('M7-8 JSON output fields are stable', fieldsOk, { stableFields });

  closeDatabase(db);
} finally {
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    // Windows may briefly lock SQLite WAL files; leftover temp dir is harmless.
  }
}

const failed = results.filter((result) => !result.pass);
process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, results }, null, 2)}\n`);
process.exit(failed.length === 0 ? 0 : 1);
