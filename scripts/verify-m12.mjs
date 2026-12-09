#!/usr/bin/env node
// M12 acceptance: stop_reason normalization + duration "not recorded" caliber.
//
// Expected canonical vocabulary is hardcoded here (not imported from
// src/store/stop-reason.mjs) so a wrong mapping table cannot validate itself.
// The real database is only ever read; the v3 upgrade runs on a VACUUM INTO
// copy and on synthetic temp databases.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { runMigrations } from '../src/db/index.mjs';
import { migrations } from '../src/db/migrations.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI_PATH = join(REPO_ROOT, 'src', 'cli.mjs');
const results = [];

function check(name, pass, evidence) {
  results.push({ name, pass: Boolean(pass), evidence });
}

function cli(args, env) {
  const out = spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, env: { ...process.env, ...env } });
  if (out.status !== 0) throw new Error(out.stderr || out.stdout);
  return JSON.parse(out.stdout);
}

// Independent expectation: OpenAI-style spellings fold into the Anthropic-style
// canonical vocabulary; anything else passes through untouched.
const EXPECTED_ALIASES = { 'tool-calls': 'tool_use', tool_calls: 'tool_use', stop: 'end_turn' };
const ALIAS_SPELLINGS = Object.keys(EXPECTED_ALIASES);

const realDbPath = join(process.env.LENS_HOME ?? join(homedir(), '.lens'), 'lens.db');
const realMtimeBefore = statSync(realDbPath).mtimeMs;

// ---- Part A: real database upgrade on a snapshot copy ----
const liveHome = mkdtempSync(join(tmpdir(), 'lens-verify-m12-live-'));
const copyPath = join(liveHome, 'lens-copy.db');
const env = { LENS_HOME: liveHome };

const real = new DatabaseSync(realDbPath, { readOnly: true });
const preRows = real.prepare('SELECT COUNT(*) c FROM usage_event').get().c;
const preAliases = real
  .prepare(`SELECT stop_reason, COUNT(*) c FROM usage_event WHERE stop_reason IN (${ALIAS_SPELLINGS.map(() => '?').join(',')}) GROUP BY stop_reason`)
  .all(...ALIAS_SPELLINGS);
const preZeros = real
  .prepare("SELECT source, COUNT(*) c FROM usage_event WHERE duration_ms = 0 GROUP BY source")
  .all();
real.prepare('VACUUM INTO ?').run(copyPath);
real.close();

cli(['init', '--json', '--db', copyPath], env); // opens the copy and applies v3

const copy = new DatabaseSync(copyPath, { readOnly: true });
const postRows = copy.prepare('SELECT COUNT(*) c FROM usage_event').get().c;
const postAliases = copy
  .prepare(`SELECT COUNT(*) c FROM usage_event WHERE stop_reason IN (${ALIAS_SPELLINGS.map(() => '?').join(',')})`)
  .get(...ALIAS_SPELLINGS).c;
const grouped = copy.prepare('SELECT stop_reason, COUNT(*) c FROM usage_event GROUP BY stop_reason ORDER BY c DESC').all();
const postZeros = copy
  .prepare("SELECT source, COUNT(*) c FROM usage_event WHERE duration_ms = 0 GROUP BY source")
  .all();
const qoderNulls = copy
  .prepare("SELECT source, COUNT(*) c FROM usage_event WHERE source IN ('qoder','qoder-desktop') AND duration_ms IS NULL GROUP BY source")
  .all();

// M12-1: migration backfill keeps every row and removes alias spellings.
check('M12-1 migration backfill preserves rows and removes alias spellings', postRows === preRows && postAliases === 0, {
  preRows, postRows, preAliases, postAliases,
});

// M12-2: unknown source vocabulary is preserved, but known aliases must not split
// a canonical group. The migration-level alias assertion lives in M12-1; this
// check keeps the live grouping evidence independent of the adapter.
const unexpected = grouped.filter((g) => g.stop_reason !== null && Object.hasOwn(EXPECTED_ALIASES, g.stop_reason));
check('M12-2 stop_reason grouping preserves unknown values without synonym splits', unexpected.length === 0 && grouped.length > 0, {
  groups: grouped, unexpected,
});

// M12-3: qoder-family zero durations become NULL; other sources keep theirs.
const preZeroBySource = Object.fromEntries(preZeros.map((r) => [r.source, r.c]));
const postZeroBySource = Object.fromEntries(postZeros.map((r) => [r.source, r.c]));
const qoderZeroBefore = (preZeroBySource.qoder ?? 0) + (preZeroBySource['qoder-desktop'] ?? 0);
const qoderZeroAfter = (postZeroBySource.qoder ?? 0) + (postZeroBySource['qoder-desktop'] ?? 0);
const otherZerosUnchanged = Object.keys(preZeroBySource)
  .filter((s) => s !== 'qoder' && s !== 'qoder-desktop')
  .every((s) => (postZeroBySource[s] ?? 0) === preZeroBySource[s]);
const nullsCoverBackfill = qoderNulls.every((r) => r.c >= (preZeroBySource[r.source] ?? 0));
check('M12-3 qoder zero durations backfilled to NULL, other sources untouched', qoderZeroAfter === 0 && otherZerosUnchanged && nullsCoverBackfill, {
  qoderZeroBefore, qoderZeroAfter, preZeroBySource, postZeroBySource, qoderNulls,
});

// M12-7: latency report averages only measured spans — fake zeros no longer
// dilute the mean, and NULL rows are excluded from the sample count.
const latency = cli(['report', 'latency', '--range', 'all', '--json', '--db', copyPath], env);
const qoderLatency = latency.rows.filter((r) => r.source === 'qoder' || r.source === 'qoder-desktop');
const independent = new DatabaseSync(copyPath, { readOnly: true });
const latencyEvidence = [];
let latencyHolds = qoderLatency.length > 0;
for (const r of qoderLatency) {
  const measured = independent
    .prepare('SELECT duration_ms FROM usage_event WHERE source = ? AND duration_ms IS NOT NULL')
    .all(r.source)
    .map((x) => x.duration_ms);
  const avg = measured.length ? measured.reduce((a, b) => a + b, 0) / measured.length : null;
  const countMatches = r.duration.count === measured.length && measured.length < r.requests;
  const avgMatches = avg === null ? r.duration.avg === null : Math.abs(r.duration.avg - avg) < 1e-9;
  latencyHolds = latencyHolds && countMatches && avgMatches;
  latencyEvidence.push({ source: r.source, requests: r.requests, report: r.duration, independentCount: measured.length, independentAvg: avg });
}
independent.close();
check('M12-7 latency duration excludes unrecorded rows and matches independent recompute', latencyHolds, { qoderLatency: latencyEvidence });
copy.close();

// M12-4: real database untouched (mtime) and the upgrade is idempotent.
cli(['init', '--json', '--db', copyPath], env);
const reopened = new DatabaseSync(copyPath, { readOnly: true });
const reopenRows = reopened.prepare('SELECT COUNT(*) c FROM usage_event').get().c;
const reopenVersion = reopened.prepare('SELECT MAX(version) v FROM schema_version').get().v;
reopened.close();
const realMtimeAfter = statSync(realDbPath).mtimeMs;
check('M12-4 real db mtime unchanged, upgrade idempotent with v3 applied', realMtimeAfter === realMtimeBefore && reopenRows === postRows && reopenVersion >= 3, {
  realMtimeBefore, realMtimeAfter, reopenRows, reopenVersion,
});

// ---- Part B: synthetic legacy upgrade path (v2 -> v3) ----
const play = mkdtempSync(join(tmpdir(), 'lens-verify-m12-play-'));
const playEnv = { LENS_HOME: play };
const upgradeDb = join(play, 'upgrade.db');
{
  const db = new DatabaseSync(upgradeDb);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('CREATE TABLE schema_version (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)');
  for (const m of migrations.filter((x) => x.version <= 2)) {
    m.up(db);
    db.prepare('INSERT INTO schema_version(version, name, applied_at) VALUES (?, ?, ?)').run(m.version, m.name, new Date().toISOString());
  }
  const insert = db.prepare(
    `INSERT INTO usage_event (source, event_id, ts_utc, ingested_at, stop_reason, duration_ms)
     VALUES (?, ?, '2026-11-18T00:00:00.000Z', '2026-11-18T00:00:01.000Z', ?, ?)`,
  );
  insert.run('zcode', 'z1', 'tool-calls', 100);
  insert.run('workbuddy', 'w1', 'tool_calls', 100);
  insert.run('workbuddy-intl', 'i1', 'stop', 100);
  insert.run('qoder', 'q1', 'tool_use', 0);
  insert.run('qoder-desktop', 'q2', 'end_turn', 0);
  insert.run('zcode', 'z2', 'stop', 0);
  insert.run('dsh', 'd1', null, null);
  insert.run('raccoon', 'r1', 'max_tokens', 500);

  runMigrations(db); // the real upgrade path a v0.1.31 database takes

  const rows = Object.fromEntries(
    db.prepare('SELECT event_id, stop_reason, duration_ms FROM usage_event').all().map((r) => [r.event_id, r]),
  );
  const mappingHolds =
    rows.z1.stop_reason === EXPECTED_ALIASES['tool-calls'] &&
    rows.w1.stop_reason === EXPECTED_ALIASES.tool_calls &&
    rows.i1.stop_reason === EXPECTED_ALIASES.stop &&
    rows.z2.stop_reason === EXPECTED_ALIASES.stop &&
    rows.r1.stop_reason === 'max_tokens' &&
    rows.d1.stop_reason === null;
  const durationHolds = rows.q1.duration_ms === null && rows.q2.duration_ms === null && rows.z2.duration_ms === 0 && rows.d1.duration_ms === null;
  const version = db.prepare('SELECT MAX(version) v FROM schema_version').get().v;
  db.close();
  check('M12-6 v2 database with legacy rows upgrades through v3 with correct backfill', mappingHolds && durationHolds && version >= 3, { rows, version });
}

// ---- Part C: ingest path normalizes end to end ----
{
  const ingestDb = join(play, 'ingest.db');
  cli(['init', '--json', '--db', ingestDb], playEnv);
  const ingest = cli(['ingest', '--source', 'fixture', '--json', '--db', ingestDb], playEnv);
  const db = new DatabaseSync(ingestDb, { readOnly: true });
  const reasons = db.prepare('SELECT DISTINCT stop_reason FROM usage_event').all().map((r) => r.stop_reason);
  const rows = db.prepare('SELECT COUNT(*) c FROM usage_event').get().c;
  db.close();
  // The fixture adapter emits OpenAI-style 'stop'; the store must fold it.
  check('M12-5 ingest normalizes source stop_reason before it lands', ingest.totals.rowsNew > 0 && rows > 0 && reasons.length === 1 && reasons[0] === 'end_turn', {
    rowsNew: ingest.totals.rowsNew, distinctReasons: reasons,
  });
}

// ---- Part D: UI renders missing duration as 未记录 ----
{
  const dashboard = readFileSync(join(REPO_ROOT, 'desktop', 'renderer', 'dashboard.js'), 'utf8');
  const float = readFileSync(join(REPO_ROOT, 'desktop', 'renderer', 'renderer.js'), 'utf8');
  const helper = /function fmtDuration\(n\)\s*{\s*if \(n === null \|\| n === undefined\) return '未记录';/;
  const cols = [...dashboard.matchAll(/title: '(时长[^']*)', render: \(r\) => (\w+)\(/g)];
  const allDurationCols = cols.length > 0 && cols.every(([, , helperName]) => helperName === 'fmtDuration');
  const floatUses = /时长 \$\{fmtDuration\(lr\.duration_ms\)\}/.test(float);
  check('M12-8 dashboard and float box render missing duration as 未记录', helper.test(dashboard) && helper.test(float) && allDurationCols && floatUses, {
    durationColumns: cols.map(([, title, helperName]) => ({ title, helper: helperName })), floatUses,
  });
}

const failed = results.filter((r) => !r.pass);
process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, results }, null, 2)}\n`);
process.exit(failed.length === 0 ? 0 : 1);