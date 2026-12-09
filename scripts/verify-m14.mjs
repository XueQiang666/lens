#!/usr/bin/env node
// M14 acceptance: status x source matrix, Chinese semantics, max_tokens
// truncation marking and request drill-down. Every count is recomputed here
// with independent SQL over a read-only connection to a frozen snapshot;
// the CLI/engine output is only compared against, never trusted as source.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI_PATH = join(REPO_ROOT, 'src', 'cli.mjs');
const liveDbPath = join(process.env.LENS_HOME || join(homedir(), '.lens'), 'lens.db');
const tmp = mkdtempSync(join(tmpdir(), 'lens-verify-m14-'));
const liveDb = join(tmp, 'snapshot.db');
const snapshotSource = new DatabaseSync(liveDbPath, { readOnly: true });
snapshotSource.prepare('VACUUM INTO ?').run(liveDb);
snapshotSource.close();
const results = [];

function check(name, pass, evidence) {
  results.push({ name, pass: Boolean(pass), evidence });
}

function cli(args) {
  const out = spawnSync(process.execPath, [CLI_PATH, ...args, '--db', liveDb], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (out.status !== 0) throw new Error(out.stderr || out.stdout);
  return out.stdout;
}
const cliJson = (args) => JSON.parse(cli([...args, '--json']));

const db = new DatabaseSync(liveDb, { readOnly: true });
const cells = db.prepare("SELECT COALESCE(status, 'unknown') AS status, source, COUNT(*) AS c FROM usage_event GROUP BY 1, source").all();
const totalAll = db.prepare('SELECT COUNT(*) c FROM usage_event').get().c;
const nonCompletedAll = db.prepare("SELECT COUNT(*) c FROM usage_event WHERE COALESCE(status, 'unknown') != 'completed'").get().c;
const truncRows = db.prepare("SELECT source, event_id FROM usage_event WHERE stop_reason = 'max_tokens'").all();
db.close();

const report = cliJson(['report', 'status']);

// M14-1: every matrix cell equals the independent GROUP BY.
const independent = new Map(cells.map((r) => [`${r.status}|${r.source}`, r.c]));
let cellMismatches = [];
let covered = 0;
for (const row of report.rows) {
  for (const [source, count] of Object.entries(row.bySource)) {
    covered += 1;
    if (independent.get(`${row.status}|${source}`) !== count) cellMismatches.push({ status: row.status, source, engine: count, sql: independent.get(`${row.status}|${source}`) });
  }
  const sqlTotal = cells.filter((r) => r.status === row.status).reduce((a, r) => a + r.c, 0);
  if (row.total !== sqlTotal) cellMismatches.push({ status: row.status, total: row.total, sql: sqlTotal });
}
check('M14-1 status x source matrix matches independent SQL cell by cell', cellMismatches.length === 0 && covered === independent.size, {
  cells: covered, independentCells: independent.size, mismatches: cellMismatches, statuses: report.rows.map((r) => r.status),
});

// M14-2: Chinese semantics present, distinct and grounded for the operational statuses.
const semantics = Object.fromEntries(report.rows.map((r) => [r.status, r.semantics]));
const observed = [...new Set(cells.map((r) => r.status))];
const allNoted = observed.every((s) => typeof semantics[s] === 'string' && semantics[s].length > 0);
const distinct = new Set([semantics.interrupt, semantics.cancelled, semantics.manualStop]).size === 3;
const grounded = /打断/.test(semantics.interrupt ?? '') && /取消/.test(semantics.cancelled ?? '') && /手动停止/.test(semantics.manualStop ?? '');
check('M14-2 interrupt/cancelled/manualStop carry distinct grounded Chinese semantics', allNoted && distinct && grounded, { semantics, observed });

// M14-3: summary counters equal independent counts.
check('M14-3 summary totals/nonCompleted/truncated match independent SQL', report.summary.totalRequests === totalAll && report.summary.nonCompleted === nonCompletedAll && report.summary.truncated === truncRows.length, {
  engine: { total: report.summary.totalRequests, nonCompleted: report.summary.nonCompleted, truncated: report.summary.truncated },
  sql: { total: totalAll, nonCompleted: nonCompletedAll, truncated: truncRows.length },
});

// M14-4: truncation per source equals independent GROUP BY.
const truncBySource = {};
for (const row of truncRows) truncBySource[row.source] = (truncBySource[row.source] ?? 0) + 1;
const engineTrunc = Object.fromEntries(report.truncatedBySource.map((r) => [r.source, r.requests]));
check('M14-4 truncatedBySource matches independent max_tokens grouping', JSON.stringify(engineTrunc) === JSON.stringify(truncBySource), { engine: engineTrunc, sql: truncBySource });

// M14-5: each non-completed cell drills to exactly its request count.
const drillMismatches = [];
let drills = 0;
for (const row of report.rows.filter((r) => r.status !== 'completed')) {
  for (const [source, count] of Object.entries(row.bySource)) {
    drills += 1;
    const q = cliJson(['query', '--status', row.status, '--source', source, '--rows', '--limit', '500']);
    if (q.aggregate.requests !== count || q.rows.length !== Math.min(count, 500)) drillMismatches.push({ status: row.status, source, cell: count, drill: q.aggregate.requests });
  }
}
check('M14-5 non-completed cells drill down to exactly the cell count', drillMismatches.length === 0 && drills > 0, { drills, mismatches: drillMismatches });

// M14-6: stop-reason drill returns exactly the truncated request ids.
const truncDrill = cliJson(['query', '--stop-reason', 'max_tokens', '--rows', '--limit', '500']);
const drillIds = truncDrill.rows.map((r) => `${r.source}:${r.event_id}`).sort();
const sqlIds = truncRows.map((r) => `${r.source}:${r.event_id}`).sort();
check('M14-6 stop-reason drill returns exactly the max_tokens requests', JSON.stringify(drillIds) === JSON.stringify(sqlIds) && truncDrill.aggregate.requests === sqlIds.length, {
  drill: drillIds, sql: sqlIds,
});

// M14-7: markdown export keeps semantics and flattens source columns.
const md = cli(['report', 'status', '--format', 'md']);
const expectedSources = new Set();
for (const row of report.rows ?? []) {
  for (const [source, count] of Object.entries(row.bySource ?? {})) {
    if (count > 0) expectedSources.add(source);
  }
}
const mdSourceName = (source) => source.replace(/[-]/g, '\\-');
const missingSources = [...expectedSources].filter((s) => !md.includes(`| ${mdSourceName(s)} |`));
check('M14-7 md export has semantics column and flattened per-source columns', md.includes('# report status') && md.includes('| semantics |') && missingSources.length === 0 && !md.includes('[object Object]'), {
  hasSemantics: md.includes('| semantics |'), sourceColumns: missingSources.length === 0, missingSources, bytes: md.length,
});

// M14-8: deterministic output and range filter consistency against the echoed window.
const rerun = cliJson(['report', 'status']);
const deterministic = JSON.stringify(rerun) === JSON.stringify(report);
const ranged = cliJson(['report', 'status', '--range', '7d']);
const db2 = new DatabaseSync(liveDb, { readOnly: true });
const where = ranged.range.until ? 'ts_utc >= ? AND ts_utc <= ?' : 'ts_utc >= ?';
const windowParams = ranged.range.until ? [ranged.range.since, ranged.range.until] : [ranged.range.since];
const rangedSql = db2.prepare(`SELECT COUNT(*) c FROM usage_event WHERE ${where}`).get(...windowParams).c;
const rangedCells = db2.prepare(`SELECT COALESCE(status, 'unknown') AS status, source, COUNT(*) c FROM usage_event WHERE ${where} GROUP BY 1, source`).all(...windowParams);
db2.close();
const rangedIndependent = new Map(rangedCells.map((r) => [`${r.status}|${r.source}`, r.c]));
let rangedMismatch = ranged.summary.totalRequests !== rangedSql;
for (const row of ranged.rows) {
  for (const [source, count] of Object.entries(row.bySource)) {
    if (rangedIndependent.get(`${row.status}|${source}`) !== count) rangedMismatch = true;
  }
}
check('M14-8 rerun deterministic and 7d matrix consistent with its echoed window', deterministic && !rangedMismatch && ranged.summary.totalRequests <= report.summary.totalRequests, {
  deterministic, rangedTotal: ranged.summary.totalRequests, rangedSql, window: { since: ranged.range.since, until: ranged.range.until },
});

const failed = results.filter((r) => !r.pass);
rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, results }, null, 2)}\n`);
process.exit(failed.length === 0 ? 0 : 1);