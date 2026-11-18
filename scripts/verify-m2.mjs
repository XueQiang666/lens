#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { loadConfig } from '../src/config.mjs';

const CLI_PATH = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const results = [];
const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });

function check(name, pass, evidence) {
  results.push({ name, pass: Boolean(pass), evidence });
}

function cli(args, env) {
  const result = spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
  if (result.status !== 0) throw new Error(`cli ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  return JSON.parse(result.stdout);
}

// Independent recompute: opens the source read-only and does NOT import the adapter.
function independentScan(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const countAll = db.prepare('SELECT COUNT(*) c FROM model_usage').get().c;
    const nullCompleted = db.prepare('SELECT COUNT(*) c FROM model_usage WHERE completed_at IS NULL').get().c;
    const rows = db.prepare(`
      SELECT m.id, m.logical_request_id, m.attempt_index, m.session_id, m.query_source, m.completed_at,
             m.input_tokens, m.output_tokens, m.computed_total_tokens, m.cache_read_input_tokens,
             m.time_to_first_token_ms, m.duration_ms, s.project_id AS project_id
      FROM model_usage m LEFT JOIN session s ON m.session_id = s.id
      WHERE m.completed_at IS NOT NULL`).all();

    const perEvent = new Map();
    const perDay = new Map();
    const perSession = new Map();
    const perSource = new Map();
    const projects = new Set();
    let sumInput = 0;
    let sumOutput = 0;
    let sumComputed = 0;
    let totalMismatch = 0;
    let cacheViolation = 0;

    for (const row of rows) {
      const eventId = `${row.logical_request_id}:${row.attempt_index ?? 0}`;
      const localDay = dayFmt.format(new Date(row.completed_at));
      perEvent.set(eventId, {
        session_id: row.session_id,
        localDay,
        project_id: row.project_id,
        query_source: row.query_source,
        input_tokens: row.input_tokens,
        output_tokens: row.output_tokens,
        total_tokens: row.computed_total_tokens,
        cache_read_tokens: row.cache_read_input_tokens,
        ttft_ms: row.time_to_first_token_ms,
        duration_ms: row.duration_ms,
      });
      sumInput += row.input_tokens;
      sumOutput += row.output_tokens;
      sumComputed += row.computed_total_tokens;
      if (row.input_tokens + row.output_tokens !== row.computed_total_tokens) totalMismatch += 1;
      if (row.cache_read_input_tokens > row.input_tokens) cacheViolation += 1;
      if (row.project_id) projects.add(row.project_id);

      const day = perDay.get(localDay) ?? { requests: 0, input: 0, output: 0, total: 0 };
      day.requests += 1; day.input += row.input_tokens; day.output += row.output_tokens; day.total += row.computed_total_tokens;
      perDay.set(localDay, day);

      const session = perSession.get(row.session_id) ?? { requests: 0, total: 0 };
      session.requests += 1; session.total += row.computed_total_tokens;
      perSession.set(row.session_id, session);

      perSource.set(row.query_source, (perSource.get(row.query_source) ?? 0) + 1);
    }

    const turnChecks = [];
    const turns = db.prepare('SELECT turn_id, computed_total_tokens FROM turn_usage LIMIT 3').all();
    for (const turn of turns) {
      const agg = db.prepare('SELECT COALESCE(SUM(computed_total_tokens), 0) s, COUNT(*) c FROM model_usage WHERE turn_id = ?').get(turn.turn_id);
      turnChecks.push({ turn_id: turn.turn_id, turnTotal: turn.computed_total_tokens, requestSum: agg.s, requests: agg.c, match: agg.s === turn.computed_total_tokens });
    }

    return { countAll, nullCompleted, completedCount: rows.length, perEvent, perDay, perSession, perSource, projects, sumInput, sumOutput, sumComputed, totalMismatch, cacheViolation, turnChecks };
  } finally {
    db.close();
  }
}

const config = loadConfig();
const dbPath = config.sources.zcode.dbPath;
const scan = independentScan(dbPath);

if (scan.completedCount === 0) {
  check('M2 real-source reconciliation', true, { skipped: true, reason: 'no completed model_usage rows', dbPath });
} else {
  const home = mkdtempSync(join(tmpdir(), 'lens-verify-m2-'));
  const lensDbPath = join(home, 'lens.db');
  const env = { LENS_HOME: home };
  const sourceMtimeBefore = statSync(dbPath).mtimeMs;
  try {
    cli(['init', '--json', '--db', lensDbPath], env);
    const first = cli(['ingest', '--source', 'zcode', '--json', '--db', lensDbPath], env);
    const run = first.runs[0];

    const db = openDatabase(lensDbPath);
    const rows = db.prepare("SELECT event_id, session_id, project_key, agent_role, ts_local_day, input_tokens, output_tokens, total_tokens, cache_read_tokens, ttft_ms, duration_ms FROM usage_event WHERE source = 'zcode'").all();

    const mismatches = [];
    for (const row of rows) {
      const expected = scan.perEvent.get(row.event_id);
      if (!expected) { mismatches.push({ event_id: row.event_id, reason: 'not in independent scan' }); continue; }
      for (const field of ['session_id', 'input_tokens', 'output_tokens', 'total_tokens', 'cache_read_tokens', 'ttft_ms', 'duration_ms']) {
        if (row[field] !== expected[field]) mismatches.push({ event_id: row.event_id, field, db: row[field], expected: expected[field] });
      }
      if (row.ts_local_day !== expected.localDay) mismatches.push({ event_id: row.event_id, field: 'ts_local_day', db: row.ts_local_day, expected: expected.localDay });
      if (row.project_key !== expected.project_id) mismatches.push({ event_id: row.event_id, field: 'project_key', db: row.project_key, expected: expected.project_id });
      if (row.agent_role !== expected.query_source) mismatches.push({ event_id: row.event_id, field: 'agent_role', db: row.agent_role, expected: expected.query_source });
    }

    const dbSums = db.prepare("SELECT COUNT(*) requests, SUM(input_tokens) input, SUM(output_tokens) output, SUM(total_tokens) total, SUM(cache_read_tokens) cache_read FROM usage_event WHERE source = 'zcode'").get();
    const dbDays = db.prepare("SELECT ts_local_day, COUNT(*) requests, SUM(input_tokens) input, SUM(output_tokens) output, SUM(total_tokens) total FROM usage_event WHERE source = 'zcode' GROUP BY ts_local_day").all();
    const dbSessions = db.prepare("SELECT session_id, COUNT(*) requests, SUM(total_tokens) total FROM usage_event WHERE source = 'zcode' GROUP BY session_id").all();
    const dbSources = db.prepare("SELECT agent_role, COUNT(*) c FROM usage_event WHERE source = 'zcode' GROUP BY agent_role").all();
    const dbProjects = db.prepare("SELECT COUNT(DISTINCT project_key) c FROM usage_event WHERE source = 'zcode'").get().c;
    const cacheViolationsDb = db.prepare("SELECT COUNT(*) c FROM usage_event WHERE source = 'zcode' AND cache_read_tokens > input_tokens").get().c;
    const totalMismatchDb = db.prepare("SELECT COUNT(*) c FROM usage_event WHERE source = 'zcode' AND input_tokens + output_tokens <> total_tokens").get().c;

    const dayMismatches = [];
    for (const day of dbDays) {
      const expected = scan.perDay.get(day.ts_local_day);
      if (!expected || day.requests !== expected.requests || day.input !== expected.input || day.output !== expected.output || day.total !== expected.total) {
        dayMismatches.push({ day: day.ts_local_day, db: day, expected });
      }
    }
    const sessionMismatches = [];
    for (const session of dbSessions) {
      const expected = scan.perSession.get(session.session_id);
      if (!expected || session.requests !== expected.requests || session.total !== expected.total) sessionMismatches.push({ session: session.session_id, db: session, expected });
    }
    const sourceMismatches = [];
    for (const source of dbSources) {
      if ((scan.perSource.get(source.agent_role) ?? 0) !== source.c) sourceMismatches.push({ source: source.agent_role, db: source.c, expected: scan.perSource.get(source.agent_role) });
    }

    const second = cli(['ingest', '--source', 'zcode', '--json', '--db', lensDbPath], env);
    closeDatabase(db);
    const sourceMtimeAfter = statSync(dbPath).mtimeMs;

    check('M2-1 ingested count == completed model_usage count', rows.length === scan.completedCount && run.rowsNew === scan.completedCount, { dbRows: rows.length, independentCompleted: scan.completedCount, countAll: scan.countAll, nullCompleted: scan.nullCompleted, rowsNew: run.rowsNew });
    check('M2-2 token totals: input+output == computed_total', dbSums.input + dbSums.output === dbSums.total && dbSums.total === scan.sumComputed && scan.totalMismatch === 0 && totalMismatchDb === 0, { dbSums, independent: { input: scan.sumInput, output: scan.sumOutput, computed: scan.sumComputed }, totalMismatchSource: scan.totalMismatch, totalMismatchDb });
    check('M2-3 cache_read <= input everywhere', scan.cacheViolation === 0 && cacheViolationsDb === 0, { sourceViolations: scan.cacheViolation, dbViolations: cacheViolationsDb });
    check('M2-4 per-event field match (all rows)', mismatches.length === 0, { mismatches: mismatches.slice(0, 20), checked: rows.length });
    check('M2-5 query_source aggregation match', sourceMismatches.length === 0 && dbSources.length === scan.perSource.size, { sourceMismatches, db: dbSources, independent: [...scan.perSource.entries()] });
    check('M2-6 per-day aggregation match', dayMismatches.length === 0 && dbDays.length === scan.perDay.size, { dayMismatches, dbDays: dbDays.length, independentDays: scan.perDay.size });
    check('M2-7 per-session aggregation match', sessionMismatches.length === 0 && dbSessions.length === scan.perSession.size, { sessionMismatches, dbSessions: dbSessions.length, independentSessions: scan.perSession.size });
    check('M2-8 project dimension populated', dbProjects === scan.projects.size, { dbProjects, independentProjects: scan.projects.size });
    check('M2-9 second ingest adds zero rows', second.runs[0].rowsNew === 0, { second: second.runs[0].rowsNew, duplicates: second.runs[0].rowsDup });
    check('M2-10 turn_usage cross-check (3 turns)', scan.turnChecks.every((t) => t.match), { turnChecks: scan.turnChecks });
    check('M2-11 source file untouched (read-only)', sourceMtimeBefore === sourceMtimeAfter && !run.error, { mtimeBefore: sourceMtimeBefore, mtimeAfter: sourceMtimeAfter, error: run.error });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const failed = results.filter((result) => !result.pass);
process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, results }, null, 2)}\n`);
process.exit(failed.length === 0 ? 0 : 1);
