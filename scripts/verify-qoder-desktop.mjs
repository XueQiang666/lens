#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { loadConfig } from '../src/config.mjs';
import { qoderDesktopAdapter } from '../src/adapters/qoder.mjs';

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

// ---- independent baseline: re-implements estimation + chain replay without
// ---- importing lens parse/estimate code.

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

function replay(file) {
  const out = new Map();
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return out; }
  let ctx = 0;
  let pending = 0;
  let snapshot = 0;
  let lastUuid = null;
  let model = null;
  let skipSummary = false;
  const pos = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let d;
    try { d = JSON.parse(line); } catch { continue; }
    if (d.type === 'runtime-config') { if (typeof d.model === 'string' && d.model) model = d.model; continue; }
    if (d.type === 'system') {
      if (d.subtype === 'compact_boundary' && d.compactUsage && typeof d.compactUsage === 'object') {
        const cu = d.compactUsage;
        const meta = d.compactMetadata && typeof d.compactMetadata === 'object' ? d.compactMetadata : {};
        const reqId = Array.isArray(d.modelRequestIds) && typeof d.modelRequestIds[0] === 'string' && d.modelRequestIds[0] ? d.modelRequestIds[0] : null;
        out.set(reqId ?? d.uuid, {
          compact: true,
          realIn: pos(cu.input_tokens),
          realOut: pos(cu.output_tokens),
          model: model || 'unknown',
          ts: d.timestamp ?? null,
          credits: Number.isFinite(cu.credits) ? cu.credits : null,
          recorded: true,
        });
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
    const u = usage ?? {};
    const mm = typeof m.model === 'string' && m.model ? m.model : null;
    // Mirror lens positiveOrNull: recorded sample = finite usage token count > 0.
    const recIn = Number(u.input_tokens);
    const recOut = Number(u.output_tokens);
    const recorded = (Number.isFinite(recIn) && recIn > 0) || (Number.isFinite(recOut) && recOut > 0);
    out.set(d.uuid, {
      inputEst: snapshot,
      outputEst: pending,
      model: (mm && mm !== 'auto' ? mm : null) || model || mm || 'unknown',
      ts: d.timestamp ?? null,
      credits: Number.isFinite(u.credits) ? u.credits : null,
      recorded,
    });
    pending = 0;
  }
  return out;
}

// Walker parity with src/qoder/scan.mjs: same MAX_DEPTH semantics (walk stops
// when depth > 4), same SKIP_DIRS (only below the root), same final ordering
// (relative path with '/' separators, localeCompare).
const MAX_DEPTH = 4;
const SKIP_DIRS = new Set(['node_modules', '.git', 'canvases', 'memory']);

function relPathOf(root, full) {
  return relative(root, full).split(sep).join('/');
}

function walkFiles(root, dir = root, depth = 0, acc = []) {
  if (depth > MAX_DEPTH) return acc;
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      if (depth === 0 || !SKIP_DIRS.has(e.name)) walkFiles(root, full, depth + 1, acc);
      continue;
    }
    if (e.isFile() && e.name.endsWith('.jsonl')) acc.push(full);
  }
  if (depth === 0) acc.sort((a, b) => relPathOf(root, a).localeCompare(relPathOf(root, b)));
  return acc;
}

function baselineFor(projectsDir) {
  const perEvent = new Map();
  const recordedModels = new Set();
  const files = walkFiles(projectsDir);
  for (const file of files) {
    for (const [id, rec] of replay(file)) {
      // The store is INSERT OR IGNORE on (source, event_id), so the first
      // occurrence wins when a session was copied into multiple project files.
      if (!perEvent.has(id)) perEvent.set(id, rec);
      if (rec.recorded) recordedModels.add(rec.model);
    }
  }
  return { files, perEvent, recordedModels };
}

// Live-source race: the editor appends to the real projects dirs while this
// script runs, so chains may complete between the pre-ingest baseline and the
// ingest itself. Reconcile counts against the UNION of the pre-ingest and
// post-ingest baselines; per-event values stay strict against whichever
// baseline contains the id (first baseline wins when both do — values are
// stable once a chain tail is written). `missing` is still enforced against
// the FIRST baseline: everything seen before ingest must be ingested.
function unionBaselines(first, second) {
  return new Map([...second.perEvent, ...first.perEvent]);
}

// Hash exactly the first `size` bytes of a file, chunked so large sessions
// never require a single size-sized allocation.
function hashPrefix(path, size) {
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(Math.min(size, 1 << 20));
    let pos = 0;
    while (pos < size) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
      pos += n;
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

function mtimes(files) {
  const map = new Map();
  for (const f of files) {
    try {
      const s = statSync(f);
      map.set(f, { mtimeMs: s.mtimeMs, size: s.size, hash: hashPrefix(f, s.size) });
    } catch { /* vanished */ }
  }
  return map;
}

// JSONL sources are append-only; growth is tolerated only when the original
// byte prefix is unchanged (prefix hash proves no rewrite-and-grow). Appended
// bytes cannot be attributed to a specific writer, and files newly created in
// source dirs mid-run are outside the snapshot set — both accepted assumptions.
// Shrink, same-size mtime change and vanish still fail.
function mtimeDiff(before, files) {
  const grew = [];
  const changed = [];
  const vanished = [];
  for (const f of files) {
    const was = before.get(f);
    if (was === undefined) continue;
    let now;
    try { now = statSync(f); } catch { vanished.push(f); continue; }
    if (now.mtimeMs === was.mtimeMs) continue;
    if (now.size > was.size && hashPrefix(f, was.size) === was.hash) grew.push(f);
    else changed.push(f);
  }
  return { ok: changed.length === 0 && vanished.length === 0, grew, changed, vanished };
}

// ---- Part A: CN source recovered from the usage-less format regression.

async function partA() {
  const config = loadConfig();
  const projectsDir = config.sources.qoder.projectsDir;
  const { files, perEvent, recordedModels } = baselineFor(projectsDir);
  if (files.length === 0) {
    check('QD-A CN source available', true, { skipped: true, projectsDir });
    return;
  }
  const home = mkdtempSync(join(tmpdir(), 'lens-verify-qd-a-'));
  const dbPath = join(home, 'lens.db');
  const env = { LENS_HOME: home };
  const before = mtimes(files);
  try {
    cli(['init', '--json', '--db', dbPath], env);
    const run = cli(['ingest', '--source', 'qoder', '--json', '--db', dbPath], env).runs[0];
    const after = baselineFor(projectsDir);
    const union = unionBaselines({ perEvent }, after);
    // Independent calibration exemption: models with at least one tail carrying
    // recorded positive usage tokens in the replay (union of both baselines to
    // tolerate live appends). NOT the DB's own calibration table — that would
    // be self-referential. lens only creates factors once estIn>=2000/estOut>=500
    // samples accumulate, so the DB calibrated set may be a strict subset.
    const exemptSet = new Set([...recordedModels, ...after.recordedModels]);
    const db = openDatabase(dbPath);
    let rows;
    let calibrated;
    try {
      rows = db.prepare("SELECT event_id, model_raw, input_tokens, output_tokens, credits, token_quality, timing_quality FROM usage_event WHERE source = 'qoder'").all();
      calibrated = new Set(db.prepare("SELECT DISTINCT model_raw FROM calibration WHERE version = 'qoder-m13'").all().map((r) => r.model_raw));
    } finally {
      closeDatabase(db);
    }

    const dbIds = new Set(rows.map((r) => r.event_id));
    const missing = [...perEvent.keys()].filter((id) => !dbIds.has(id));
    const notInBaseline = rows.filter((r) => !union.has(r.event_id)).map((r) => r.event_id);
    const tokenCheckedRows = rows.filter((r) => !exemptSet.has(r.model_raw));
    const mismatches = [];
    for (const row of rows) {
      const exp = union.get(row.event_id);
      if (!exp) continue;
      // Token equality is strict for non-exempt rows only; model_raw is
      // reconciled for ALL rows regardless of exemption. Compact-boundary
      // events carry recorded usage and are checked against real tokens.
      const tokensDiffer = exp.compact
        ? row.input_tokens !== exp.realIn || row.output_tokens !== exp.realOut
        : !exemptSet.has(row.model_raw) && (row.input_tokens !== exp.inputEst || row.output_tokens !== exp.outputEst);
      if (tokensDiffer || row.model_raw !== exp.model) {
        mismatches.push({ event_id: row.event_id, db: { input: row.input_tokens, output: row.output_tokens, model: row.model_raw }, expected: exp });
      }
    }
    const creditMismatch = rows.filter((r) => {
      const exp = union.get(r.event_id);
      return exp && exp.credits !== null && r.credits !== exp.credits;
    });
    const qualityBad = rows.filter((r) => {
      const exp = union.get(r.event_id);
      const okToken = exp?.compact ? r.token_quality === 'recorded' : r.token_quality === 'estimated';
      return !okToken || r.timing_quality !== 'approx';
    }).length;
    const estimateOnlyRows = rows.filter((r) => r.credits === null).length;
    const calibratedWithoutSamples = [...calibrated].filter((m) => !exemptSet.has(m));
    const mtime = mtimeDiff(before, files);

    check('QD-A1 CN chain count matches independent replay', missing.length === 0 && notInBaseline.length === 0, { db: rows.length, firstBaseline: perEvent.size, union: union.size, missing: missing.slice(0, 10), notInBaseline: notInBaseline.slice(0, 10), rowsNew: run.rowsNew });
    check('QD-A2 new-format history recovered (rows beyond old 36675 era)', run.rowsNew > 0 && estimateOnlyRows > 0, { rowsNew: run.rowsNew, rebuild: run.rebuild, estimateOnlyRows });
    check('QD-A3 uncalibrated estimates match independent replay', mismatches.length === 0, { checked: tokenCheckedRows.length, calibratedModels: [...calibrated].slice(0, 20), mismatches: mismatches.slice(0, 10) });
    check('QD-A4 recorded credits preserved', creditMismatch.length === 0, { creditMismatch: creditMismatch.slice(0, 10) });
    check('QD-A5 quality labels: chains estimated/approx, compacts recorded/approx', qualityBad === 0, { qualityBad });
    check('QD-A6 CN source files untouched', mtime.ok, { files: files.length, grew: mtime.grew.slice(0, 10), changed: mtime.changed.slice(0, 10), vanished: mtime.vanished.slice(0, 10) });
    check('QD-A7 calibration membership matches recorded samples', calibratedWithoutSamples.length === 0, { calibratedModels: [...calibrated].slice(0, 20), recordedSampleModels: [...exemptSet].slice(0, 20), calibratedWithoutSamples: calibratedWithoutSamples.slice(0, 10) });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

// ---- Part B: Desktop source full per-event reconciliation + idempotence.

async function partB() {
  const config = loadConfig();
  const projectsDir = config.sources['qoder-desktop'].projectsDir;
  const { files, perEvent, recordedModels } = baselineFor(projectsDir);
  if (files.length === 0) {
    check('QD-B Desktop source available', true, { skipped: true, projectsDir });
    return;
  }
  const home = mkdtempSync(join(tmpdir(), 'lens-verify-qd-b-'));
  const dbPath = join(home, 'lens.db');
  const env = { LENS_HOME: home };
  const before = mtimes(files);
  try {
    cli(['init', '--json', '--db', dbPath], env);
    const first = cli(['ingest', '--source', 'qoder-desktop', '--json', '--db', dbPath], env).runs[0];
    const after = baselineFor(projectsDir);
    const union = unionBaselines({ perEvent }, after);
    // Independent recorded-sample derivation (as in Part A) guards the
    // membership assertion below; the token filter keeps the DB-derived set.
    const exemptSet = new Set([...recordedModels, ...after.recordedModels]);
    const db = openDatabase(dbPath);
    let rows;
    let calibrated;
    try {
      rows = db.prepare("SELECT event_id, model_raw, input_tokens, output_tokens, credits, provider, token_quality, timing_quality, ts_utc FROM usage_event WHERE source = 'qoder-desktop'").all();
      calibrated = new Set(db.prepare("SELECT DISTINCT model_raw FROM calibration WHERE version = 'qoder-desktop-m13'").all().map((r) => r.model_raw));
    } finally {
      closeDatabase(db);
    }

    const mismatches = [];
    for (const row of rows) {
      const exp = union.get(row.event_id);
      if (!exp) { mismatches.push({ event_id: row.event_id, reason: 'not in baseline' }); continue; }
      const tokensDiffer = exp.compact
        ? row.input_tokens !== exp.realIn || row.output_tokens !== exp.realOut
        : !calibrated.has(row.model_raw) && (row.input_tokens !== exp.inputEst || row.output_tokens !== exp.outputEst);
      // Object.is so NaN/NaN (both timestamps unparseable/null) does not
      // false-mismatch the way NaN !== NaN would.
      const tsDiffer = !Object.is(Date.parse(row.ts_utc), Date.parse(exp.ts));
      if (tokensDiffer || row.model_raw !== exp.model || tsDiffer) {
        mismatches.push({ event_id: row.event_id, db: { input: row.input_tokens, output: row.output_tokens, model: row.model_raw, ts: row.ts_utc }, expected: exp });
      }
    }
    const dbIds = new Set(rows.map((r) => r.event_id));
    const missing = [...perEvent.keys()].filter((id) => !dbIds.has(id));
    // The real Desktop dir also holds old-format history with recorded
    // usage.credits (alongside new-format estimate-only chains), so credits
    // are reconciled against the independent replay instead of asserting a
    // universal null: recorded credits must be preserved exactly, and
    // estimate-only events must stay null.
    const creditsMismatch = rows.filter((r) => {
      const exp = union.get(r.event_id);
      if (!exp) return false;
      return exp.credits === null ? r.credits !== null : r.credits !== exp.credits;
    });
    const recordedCreditsRows = rows.filter((r) => r.credits !== null).length;
    const providerBad = rows.filter((r) => r.provider !== 'qoder-desktop').length;
    const qualityBad = rows.filter((r) => {
      const exp = union.get(r.event_id);
      const okToken = exp?.compact ? r.token_quality === 'recorded' : r.token_quality === 'estimated';
      return !okToken || r.timing_quality !== 'approx';
    }).length;

    const second = cli(['ingest', '--source', 'qoder-desktop', '--json', '--db', dbPath], env).runs[0];
    const calibratedWithoutSamples = [...calibrated].filter((m) => !exemptSet.has(m));
    const mtime = mtimeDiff(before, files);

    check('QD-B1 Desktop per-event tokens/model/ts match independent replay', missing.length === 0 && mismatches.length === 0, { db: rows.length, firstBaseline: perEvent.size, union: union.size, calibratedModels: [...calibrated], mismatches: mismatches.slice(0, 10), missing: missing.slice(0, 10) });
    check('QD-B2 credits match replay, provider qoder-desktop, chains estimated / compacts recorded', creditsMismatch.length === 0 && providerBad === 0 && qualityBad === 0, { recordedCreditsRows, creditsMismatch: creditsMismatch.slice(0, 10), providerBad, qualityBad });
    check('QD-B3 second ingest adds zero rows', second.rowsNew === 0 && second.rebuild === false, { rowsNew: second.rowsNew, rebuild: second.rebuild });
    check('QD-B4 Desktop source files untouched', mtime.ok, { files: files.length, grew: mtime.grew.slice(0, 10), changed: mtime.changed.slice(0, 10), vanished: mtime.vanished.slice(0, 10) });
    check('QD-B5 calibration membership matches recorded samples', calibratedWithoutSamples.length === 0, { calibratedModels: [...calibrated].slice(0, 20), recordedSampleModels: [...exemptSet].slice(0, 20), calibratedWithoutSamples: calibratedWithoutSamples.slice(0, 10) });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

// ---- Part C: synthetic fixture — mixed formats, coverage, rebuild, rotation.

function jsonl(entries) {
  return `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`;
}

async function partC() {
  const home = mkdtempSync(join(tmpdir(), 'lens-verify-qd-c-'));
  const projectsDir = join(home, 'projects');
  const rel = 'proj-x/sess-y.jsonl';
  const full = join(projectsDir, rel);
  const dbPath = join(home, 'lens.db');
  const configPath = join(home, 'lens.config.json');
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(configPath, JSON.stringify({ sources: { 'qoder-desktop': { enabled: true, projectsDir } } }), 'utf8');
  const env = { LENS_HOME: home };
  const args = ['ingest', '--source', 'qoder-desktop', '--json', '--db', dbPath, '--config', configPath];
  const cfg = { projectsDir };

  try {
    writeFileSync(full, jsonl([
      { type: 'runtime-config', model: 'qfmodel', contextWindow: 200000 },
      { type: 'user', promptId: 'p1', timestamp: '2026-11-19T10:00:00.000Z', message: { content: 'hello world' } },
      { type: 'assistant', uuid: 'a1', parentUuid: null, timestamp: '2026-11-19T10:00:01.000Z', message: { model: 'qfmodel', content: [{ type: 'thinking', thinking: 'think' }] } },
      { type: 'assistant', uuid: 'a2', parentUuid: 'a1', timestamp: '2026-11-19T10:00:03.000Z', message: { model: 'qfmodel', content: [{ type: 'text', text: 'answer' }], usage: { input_tokens: 10, output_tokens: 4, credits: 0.5 }, stop_reason: 'stop' } },
      { type: 'user', promptId: 'p2', timestamp: '2026-11-19T11:00:00.000Z', message: { content: 'second prompt' } },
      { type: 'assistant', uuid: 'b1', parentUuid: null, timestamp: '2026-11-19T11:00:01.000Z', message: { model: 'auto', content: [{ type: 'text', text: 'interrupted' }] } },
      { type: 'user', promptId: 'p3', timestamp: '2026-11-19T12:00:00.000Z', message: { content: 'third prompt' } },
      { type: 'assistant', uuid: 'c1', parentUuid: null, timestamp: '2026-11-19T12:00:02.000Z', message: { model: 'auto', content: [{ type: 'text', text: 'reply' }], stop_reason: 'end_turn' } },
    ]), 'utf8');

    cli(['init', '--json', '--db', dbPath, '--config', configPath], env);
    const run = cli(args, env).runs[0];
    const db = openDatabase(dbPath);
    let rows;
    try {
      rows = db.prepare("SELECT event_id, credits FROM usage_event WHERE source = 'qoder-desktop' ORDER BY event_id").all();
    } finally {
      closeDatabase(db);
    }
    check('QD-C1 mixed formats: old credits kept, new estimate-only', rows.length === 2 && rows.find((r) => r.event_id === 'a2')?.credits === 0.5 && rows.find((r) => r.event_id === 'c1')?.credits === null, { rows, coverage: run.coverage });
    check('QD-C2 coverage reports interrupted chain', run.coverage?.skippedNoEnd === 1 && run.coverage?.estimatedOnlyRecords === 1 && run.coverage?.recordedRecords === 1, { coverage: run.coverage });

    const discovery = await qoderDesktopAdapter.discover(cfg);
    const first = await qoderDesktopAdapter.readIncremental({}, cfg, discovery);
    const stale = { ...first.cursor };
    delete stale.parserVersion;
    const rebuilt = await qoderDesktopAdapter.readIncremental(stale, cfg, discovery);
    check('QD-C3 stale parser cursor triggers rebuild', rebuilt.rebuild === true && rebuilt.events.length === 2, { rebuild: rebuilt.rebuild, events: rebuilt.events.length });

    const original = statSync(full).size;
    truncateSync(full, Math.floor(original / 2));
    const fourth = cli(args, env).runs[0];
    check('QD-C4 truncation triggers rebuild and purge', fourth.rebuild === true && fourth.rowsRemoved >= 1, { rebuild: fourth.rebuild, rowsRemoved: fourth.rowsRemoved, rotatedFiles: fourth.rotatedFiles });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

await partA();
await partB();
await partC();

const failed = results.filter((r) => !r.pass);
process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, results }, null, 2)}\n`);
// exitCode (not exit) so stdout flushes fully on Windows pipes.
process.exitCode = failed.length === 0 ? 0 : 1;