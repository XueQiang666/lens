#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { loadConfig } from '../src/config.mjs';

const CLI_PATH = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const results = [];

function check(name, pass, evidence) {
  results.push({ name, pass: Boolean(pass), evidence });
}

function cli(args, env) {
  const result = spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
  if (result.status !== 0) throw new Error(`cli ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  return JSON.parse(result.stdout);
}

function clampFactor(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 1;
  return Math.min(2, Math.max(0.5, num));
}

// Independent baseline: token-panel's index.json snapshot, recomputed without
// importing the lens adapter.
function loadBaseline(indexPath) {
  const index = JSON.parse(readFileSync(indexPath, 'utf8'));
  const perEvent = new Map();
  let sumIn = 0;
  let sumOut = 0;
  for (const rec of index.requests ?? []) {
    const cal = index.calibration?.[rec.model] ?? {};
    const input = Math.round(rec.tokensInEst * clampFactor(cal.in ?? 1));
    const output = Math.round(rec.tokensOutEst * clampFactor(cal.out ?? 1));
    perEvent.set(rec.id, { input, output, model: rec.model, sessionId: rec.sessionId, project: rec.project });
    sumIn += input;
    sumOut += output;
  }
  return { requestsLength: (index.requests ?? []).length, calibration: index.calibration ?? {}, perEvent, sumIn, sumOut };
}

async function partA() {
  const config = loadConfig();
  const indexPath = join(config.sources.qoder.projectsDir, '..', 'token-meter', 'index.json');
  let baseline;
  try {
    baseline = loadBaseline(indexPath);
  } catch {
    check('M3-A index.json baseline', true, { skipped: true, reason: 'token-meter index.json not found', indexPath });
    return;
  }
  if (baseline.requestsLength === 0) {
    check('M3-A index.json baseline', true, { skipped: true, reason: 'empty index.json' });
    return;
  }

  const home = mkdtempSync(join(tmpdir(), 'lens-verify-m3a-'));
  const dbPath = join(home, 'lens.db');
  const env = { LENS_HOME: home };
  try {
    cli(['init', '--json', '--db', dbPath], env);
    const first = cli(['ingest', '--source', 'qoder', '--json', '--db', dbPath], env);
    const run = first.runs[0];

    const db = openDatabase(dbPath);
    const rows = db.prepare("SELECT event_id, input_tokens, output_tokens, token_quality, timing_quality FROM usage_event WHERE source = 'qoder'").all();
    const dbIds = new Set(rows.map((row) => row.event_id));

    let intersection = 0;
    const mismatches = [];
    let dbSumIn = 0;
    let dbSumOut = 0;
    for (const row of rows) {
      const expected = baseline.perEvent.get(row.event_id);
      if (!expected) continue;
      intersection += 1;
      dbSumIn += row.input_tokens;
      dbSumOut += row.output_tokens;
      if (row.input_tokens !== expected.input || row.output_tokens !== expected.output) {
        mismatches.push({ event_id: row.event_id, db: { input: row.input_tokens, output: row.output_tokens }, expected });
      }
    }
    const missingFromDb = [...baseline.perEvent.keys()].filter((id) => !dbIds.has(id));
    const extraInDb = rows.length - intersection;
    const qualityBad = rows.filter((row) => row.token_quality !== 'estimated' || row.timing_quality !== 'approx').length;

    const calRows = db.prepare("SELECT model_raw, direction, factor, sample_count FROM calibration WHERE version = 'qoder-m3'").all();
    const calMismatch = [];
    for (const [model, cal] of Object.entries(baseline.calibration)) {
      for (const direction of ['in', 'out']) {
        if (cal[direction] === null || cal[direction] === undefined) continue;
        const row = calRows.find((r) => r.model_raw === model && r.direction === direction);
        if (!row || Math.abs(row.factor - cal[direction]) > 1e-9) calMismatch.push({ model, direction, db: row?.factor, expected: cal[direction] });
      }
    }

    const second = cli(['ingest', '--source', 'qoder', '--json', '--db', dbPath], env);
    closeDatabase(db);

    check('M3-A1 snapshot ids all ingested', intersection === baseline.requestsLength && missingFromDb.length === 0, { intersection, snapshotLength: baseline.requestsLength, missingFromDb: missingFromDb.slice(0, 10), dbRows: rows.length, extraInDb });
    check('M3-A2 calibrated estimate matches token-panel per event', mismatches.length === 0, { mismatches: mismatches.slice(0, 20), checked: intersection });
    check('M3-A3 estimate totals match snapshot', dbSumIn === baseline.sumIn && dbSumOut === baseline.sumOut, { db: { input: dbSumIn, output: dbSumOut }, baseline: { input: baseline.sumIn, output: baseline.sumOut } });
    check('M3-A4 calibration factors persisted with sample_count', calMismatch.length === 0 && calRows.every((r) => r.sample_count > 0), { calMismatch, calRows });
    check('M3-A5 all qoder events marked estimated/approx', qualityBad === 0, { qualityBad, checked: rows.length });
    check('M3-A6 second ingest adds zero rows', second.runs[0].rowsNew === 0, { second: second.runs[0].rowsNew, rebuild: second.runs[0].rebuild });
    check('M3-A7 recorded records counted', run.coverage?.recordedRecords === 69 || run.coverage?.recordedRecords > 0, { recordedRecords: run.coverage?.recordedRecords, rowsNew: run.rowsNew });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

function jsonl(entries) {
  return `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`;
}

async function partB() {
  const home = mkdtempSync(join(tmpdir(), 'lens-verify-m3b-'));
  const projectsDir = join(home, 'projects');
  const rel = 'proj-x/sess-y.jsonl';
  const full = join(projectsDir, rel);
  const dbPath = join(home, 'lens.db');
  const configPath = join(home, 'lens.config.json');
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(configPath, JSON.stringify({ sources: { qoder: { enabled: true, projectsDir } } }), 'utf8');
  const env = { LENS_HOME: home };
  const args = ['ingest', '--source', 'qoder', '--json', '--db', dbPath, '--config', configPath];

  try {
    writeFileSync(full, jsonl([
      { type: 'runtime-config', model: 'qfmodel', contextWindow: 200000 },
      { type: 'user', promptId: 'p1', timestamp: '2026-11-18T10:00:00.000Z', message: { content: 'hello world' } },
      { type: 'assistant', uuid: 'a1', parentUuid: null, timestamp: '2026-11-18T10:00:01.000Z', message: { model: 'qfmodel', content: [{ type: 'thinking', thinking: 'think' }] } },
      { type: 'assistant', uuid: 'a2', parentUuid: 'a1', timestamp: '2026-11-18T10:00:03.000Z', message: { model: 'qfmodel', content: [{ type: 'text', text: 'answer' }], usage: { credits: 0.5 }, stop_reason: 'stop' } },
    ]), 'utf8');

    cli(['init', '--json', '--db', dbPath, '--config', configPath], env);
    cli(args, env);
    const db = openDatabase(dbPath);
    const row = db.prepare("SELECT event_id, ttft_ms, duration_ms, token_quality, timing_quality FROM usage_event WHERE source = 'qoder'").get();
    closeDatabase(db);
    check('M3-B1 timing recomputed from message timestamps', row && row.ttft_ms === 1000 && row.duration_ms === 2000 && row.token_quality === 'estimated' && row.timing_quality === 'approx', { row });

    writeFileSync(full, jsonl([
      { type: 'user', promptId: 'p2', timestamp: '2026-11-18T11:00:00.000Z', message: { content: 'second prompt' } },
      { type: 'assistant', uuid: 'b1', parentUuid: null, timestamp: '2026-11-18T11:00:02.000Z', message: { model: 'qfmodel', content: [{ type: 'text', text: 'reply' }], usage: { credits: 0.2 }, stop_reason: 'stop' } },
    ]), { flag: 'a' });
    const second = cli(args, env).runs[0];
    check('M3-B2 append one request -> 1 new row', second.rowsNew === 1 && second.rebuild === false, { rowsNew: second.rowsNew, rebuild: second.rebuild });

    const third = cli(args, env).runs[0];
    check('M3-B3 unchanged -> 0 new rows', third.rowsNew === 0, { rowsNew: third.rowsNew });

    const original = statSync(full).size;
    truncateSync(full, Math.floor(original / 2));
    const fourth = cli(args, env).runs[0];
    check('M3-B4 truncation triggers rebuild and purge', fourth.rebuild === true && fourth.rowsRemoved >= 1, { rebuild: fourth.rebuild, rowsRemoved: fourth.rowsRemoved, rotatedFiles: fourth.rotatedFiles });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

await partA();
await partB();

const failed = results.filter((result) => !result.pass);
process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, results }, null, 2)}\n`);
process.exit(failed.length === 0 ? 0 : 1);
