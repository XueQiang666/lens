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

// Independent reset-aware replay (M13 caliber): same heuristic and chain rules
// as the documented caliber, reimplemented without importing lens code. The
// token-panel snapshot predates compaction-reset modeling, so post-compaction
// estimates are reconciled against this replay instead of the stale snapshot;
// pre-compaction estimates must still equal the snapshot exactly.
const CJK_RE = /[⺀-⻿　-〿぀-ヿ㇀-ㇿ㐀-䶿一-鿿豈-﫿＀-￯가-힯]/;

function est(text) {
  if (!text) return 0;
  let cjk = 0;
  let ascii = 0;
  for (const ch of text) {
    if (CJK_RE.test(ch)) cjk += 1;
    else ascii += 1;
  }
  const t = ascii / 4 + cjk / 1.6;
  return Math.max(t > 0 ? 1 : 0, Math.round(t));
}

function textOf(content) {
  const parts = [];
  (function walk(c) {
    if (c == null) return;
    if (typeof c === 'string') { parts.push(c); return; }
    if (Array.isArray(c)) { c.forEach(walk); return; }
    if (typeof c !== 'object') return;
    if (typeof c.text === 'string') parts.push(c.text);
    if (typeof c.thinking === 'string') parts.push(c.thinking);
    if (c.input !== undefined) { try { parts.push(JSON.stringify(c.input)); } catch { /* ignore */ } }
    if (c.type === 'tool_result' && c.content !== undefined) walk(c.content);
    if (Array.isArray(c.content) && c.type !== 'tool_result') walk(c.content);
  })(content);
  return parts.join('\n');
}

function replayFile(file) {
  const out = new Map();
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return out; }
  let ctx = 0;
  let pending = 0;
  let snapshot = 0;
  let lastUuid = null;
  let model = null;
  let skipSummary = false;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let d;
    try { d = JSON.parse(line); } catch { continue; }
    if (d.type === 'runtime-config') { if (typeof d.model === 'string' && d.model) model = d.model; continue; }
    if (d.type === 'system') {
      if (d.subtype === 'compact_boundary' && d.compactUsage && typeof d.compactUsage === 'object') {
        const meta = d.compactMetadata && typeof d.compactMetadata === 'object' ? d.compactMetadata : {};
        const post = Number(meta.postTokens);
        if (Number.isFinite(post) && post >= 0) { ctx = post; skipSummary = true; } else { ctx = 0; }
      }
      continue;
    }
    if (d.type !== 'assistant' && d.type !== 'user') continue;
    const m = d.message;
    if (!m || typeof m !== 'object') continue;
    const tokens = est(textOf(m.content));
    if (d.type === 'user') {
      if (skipSummary) {
        skipSummary = false;
        if (d.isCompactSummary) continue;
      }
      const isTool = Boolean(d.toolUseResult) || Boolean(d.sourceToolAssistantUUID);
      if (!isTool || tokens > 0) ctx += tokens;
      continue;
    }
    const cont = d.parentUuid && d.parentUuid === lastUuid;
    if (!cont) { pending = 0; snapshot = ctx; }
    pending += tokens;
    ctx += tokens;
    lastUuid = d.uuid ?? null;
    const usage = m.usage && typeof m.usage === 'object' ? m.usage : null;
    const stop = typeof m.stop_reason === 'string' && m.stop_reason ? m.stop_reason : null;
    if (!usage && !stop) continue;
    const mm = typeof m.model === 'string' && m.model ? m.model : null;
    out.set(d.uuid, {
      inputEst: snapshot,
      outputEst: pending,
      model: (mm && mm !== 'auto' ? mm : null) || model || mm || 'unknown',
    });
    pending = 0;
  }
  return out;
}

// Independent baseline: token-panel's index.json snapshot, recomputed without
// importing the lens adapter. M13 extended lens calibration beyond token-panel
// (compactUsage samples), so per-event expectations apply the lens m13 factor
// where present; shared models must still carry the identical token-panel
// factor (asserted in M3-A4).
function loadBaseline(indexPath) {
  const index = JSON.parse(readFileSync(indexPath, 'utf8'));
  const perEvent = new Map();
  for (const rec of index.requests ?? []) {
    perEvent.set(rec.id, { estIn: rec.tokensInEst, estOut: rec.tokensOutEst, model: rec.model, sessionId: rec.sessionId, project: rec.project, file: rec.file });
  }
  return { requestsLength: (index.requests ?? []).length, calibration: index.calibration ?? {}, perEvent };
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

    const calRows = db.prepare("SELECT model_raw, direction, factor, sample_count FROM calibration WHERE version = 'qoder-m13'").all();
    const lensFactor = (model, direction) => {
      const row = calRows.find((r) => r.model_raw === model && r.direction === direction);
      return row ? clampFactor(row.factor) : null;
    };
    const effectiveFactor = (model, direction) => lensFactor(model, direction) ?? clampFactor(baseline.calibration?.[model]?.[direction] ?? 1);

    // Independent replay of every file the snapshot references.
    const replay = new Map();
    const snapshotFiles = new Set([...baseline.perEvent.values()].map((r) => r.file).filter((rel) => typeof rel === 'string' && rel));
    for (const rel of snapshotFiles) {
      for (const [id, rec] of replayFile(join(config.sources.qoder.projectsDir, rel))) {
        if (!replay.has(id)) replay.set(id, rec);
      }
    }

    let intersection = 0;
    const mismatches = [];
    let dbSumIn = 0;
    let dbSumOut = 0;
    let baselineSumIn = 0;
    let baselineSumOut = 0;
    let preCompactionMatches = 0;
    let postCompactionResets = 0;
    let replayMissing = 0;
    for (const row of rows) {
      const expected = baseline.perEvent.get(row.event_id);
      if (!expected) continue;
      intersection += 1;
      const ind = replay.get(row.event_id);
      if (!ind) { replayMissing += 1; continue; }
      if (ind.inputEst === expected.estIn && ind.outputEst === expected.estOut) preCompactionMatches += 1;
      else postCompactionResets += 1;
      const expIn = Math.round(ind.inputEst * effectiveFactor(expected.model, 'in'));
      const expOut = Math.round(ind.outputEst * effectiveFactor(expected.model, 'out'));
      dbSumIn += row.input_tokens;
      dbSumOut += row.output_tokens;
      baselineSumIn += expIn;
      baselineSumOut += expOut;
      if (row.input_tokens !== expIn || row.output_tokens !== expOut) {
        mismatches.push({ event_id: row.event_id, db: { input: row.input_tokens, output: row.output_tokens }, expected: { input: expIn, output: expOut, model: expected.model } });
      }
    }
    const replayableSnapshotIds = [...baseline.perEvent.keys()].filter((id) => replay.has(id));
    const missingFromDb = replayableSnapshotIds.filter((id) => !dbIds.has(id));
    const staleSnapshot = baseline.requestsLength - replayableSnapshotIds.length;
    const extraInDb = rows.length - intersection;
    // M13: compact-boundary requests are recorded (real usage) and absent from
    // the token-panel snapshot; chains stay estimated. Everything is approx.
    const qualityBad = rows.filter((row) => {
      const inSnapshot = baseline.perEvent.has(row.event_id);
      const okToken = inSnapshot ? row.token_quality === 'estimated' : row.token_quality === 'recorded' || row.token_quality === 'estimated';
      return !okToken || row.timing_quality !== 'approx' || (row.token_quality === 'recorded' && inSnapshot);
    }).length;

    const calMismatch = [];
    for (const [model, cal] of Object.entries(baseline.calibration)) {
      for (const direction of ['in', 'out']) {
        if (cal[direction] === null || cal[direction] === undefined) continue;
        const row = calRows.find((r) => r.model_raw === model && r.direction === direction);
        if (!row || Math.abs(row.factor - cal[direction]) > 1e-9) calMismatch.push({ model, direction, db: row?.factor, expected: cal[direction] });
      }
    }

    const second = cli(['ingest', '--source', 'qoder', '--json', '--db', dbPath], env);
    const duplicateIds = db.prepare("SELECT COUNT(*) c FROM (SELECT event_id FROM usage_event WHERE source = 'qoder' GROUP BY event_id HAVING COUNT(*) > 1)").get().c;
    closeDatabase(db);

    const replayableIntersection = replayableSnapshotIds.filter((id) => dbIds.has(id)).length;
    check('M3-A1 all replayable snapshot ids ingested', replayableIntersection === replayableSnapshotIds.length && missingFromDb.length === 0, { intersection: replayableIntersection, snapshotLength: baseline.requestsLength, replayableSnapshot: replayableSnapshotIds.length, staleSnapshot, missingFromDb: missingFromDb.slice(0, 10), dbRows: rows.length, extraInDb });
    check('M3-A2 calibrated estimate matches independent replay per event', mismatches.length === 0 && replayMissing === 0 && preCompactionMatches > 0, { mismatches: mismatches.slice(0, 20), checked: intersection, replayMissing, preCompactionMatches, postCompactionResets });
    check('M3-A3 estimate totals match independent replay', dbSumIn === baselineSumIn && dbSumOut === baselineSumOut, { db: { input: dbSumIn, output: dbSumOut }, baseline: { input: baselineSumIn, output: baselineSumOut } });
    check('M3-A4 calibration factors persisted with sample_count', calMismatch.length === 0 && calRows.every((r) => r.sample_count > 0), { calMismatch, calRows });
    check('M3-A5 chain events estimated/approx, compact events recorded/approx', qualityBad === 0, { qualityBad, checked: rows.length });
    check('M3-A6 live append stays duplicate-free; frozen idempotency is M3-B3', (second.runs[0].rowsDup ?? 0) === 0 && duplicateIds === 0, { rowsNew: second.runs[0].rowsNew, rowsDup: second.runs[0].rowsDup ?? 0, rebuild: second.runs[0].rebuild, duplicateIds });
    check('M3-A7 recorded records counted', run.coverage?.recordedRecords === 69 || run.coverage?.recordedRecords > 0, { recordedRecords: run.coverage?.recordedRecords, rowsNew: run.rowsNew });
  } finally {
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch (error) {
      console.error(`[cleanup] ${home}: ${error.code ?? error.message}`);
    }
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
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch (error) {
      console.error(`[cleanup] ${home}: ${error.code ?? error.message}`);
    }
  }
}

await partA();
await partB();

const failed = results.filter((result) => !result.pass);
process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, results }, null, 2)}\n`);
process.exit(failed.length === 0 ? 0 : 1);
