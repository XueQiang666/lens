#!/usr/bin/env node
// M13 acceptance: compactUsage collection, context-reset modeling, calibration
// deviation metadata.
//
// Everything expected is recomputed here independently of src/qoder/: the
// token heuristic (ASCII/4 + CJK/1.6), text extraction, context replay with
// compaction reset, chain sampling and bucket calibration are reimplemented
// from the documented caliber so a parser bug cannot hide behind shared code.
// Source files are only read; ingestion runs against temp databases.
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const CLI_PATH = 'D:/workspace/lens/src/cli.mjs';
const results = [];

function check(name, pass, evidence) {
  results.push({ name, pass: Boolean(pass), evidence });
}

function cli(args, env) {
  const out = spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, env: { ...process.env, ...env } });
  if (out.status !== 0) throw new Error(out.stderr || out.stdout);
  return JSON.parse(out.stdout);
}

// ---- independent implementation of the documented caliber ----
const CJK_RE = /[⺀-⻿　-〿぀-ヿ㇀-ㇿ㐀-䶿一-鿿豈-﫿＀-￯가-힯]/;

function estTokens(text) {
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
  const walk = (c) => {
    if (c == null) return;
    if (typeof c === 'string') { parts.push(c); return; }
    if (Array.isArray(c)) { c.forEach(walk); return; }
    if (typeof c !== 'object') return;
    if (typeof c.text === 'string') parts.push(c.text);
    if (typeof c.thinking === 'string') parts.push(c.thinking);
    if (c.input !== undefined) { try { parts.push(JSON.stringify(c.input)); } catch { /* skip */ } }
    if (c.type === 'tool_result' && c.content !== undefined) walk(c.content);
    if (Array.isArray(c.content) && c.type !== 'tool_result') walk(c.content);
  };
  walk(content);
  return parts.join('\n');
}

const positive = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);

// Replays one session file: context accumulation, compaction reset, chain
// sampling. Returns compact boundaries and old-format real-token chain samples.
function replayFile(text) {
  let ctx = 0;
  let model = null;
  let skipSummary = false;
  let lastAssistantUuid = null;
  let pendingOut = 0;
  let inputSnapshot = 0;
  const compacts = [];
  const chainSamples = [];

  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type === 'runtime-config') {
      if (typeof e.model === 'string' && e.model) model = e.model;
      continue;
    }
    if (e.type === 'system') {
      if (e.subtype === 'compact_boundary' && e.compactUsage && typeof e.compactUsage === 'object') {
        const cu = e.compactUsage;
        const meta = e.compactMetadata && typeof e.compactMetadata === 'object' ? e.compactMetadata : {};
        const reqId = Array.isArray(e.modelRequestIds) && typeof e.modelRequestIds[0] === 'string' && e.modelRequestIds[0] ? e.modelRequestIds[0] : null;
        compacts.push({
          id: reqId ?? e.uuid,
          model: model || 'unknown',
          realIn: positive(cu.input_tokens),
          realOut: positive(cu.output_tokens),
          cacheRead: positive(cu.cache_read_input_tokens),
          credits: Number.isFinite(cu.credits) ? cu.credits : null,
          durationMs: Number.isFinite(meta.durationMs) ? meta.durationMs : null,
          estIn: ctx,
        });
        const post = Number(meta.postTokens);
        if (Number.isFinite(post) && post >= 0) { ctx = post; skipSummary = true; } else { ctx = 0; }
      }
      continue;
    }
    if (e.type !== 'user' && e.type !== 'assistant') continue;
    const m = e.message;
    if (!m || typeof m !== 'object') continue;
    const est = estTokens(textOf(m.content));
    if (e.type === 'user') {
      if (skipSummary) {
        skipSummary = false;
        if (e.isCompactSummary) continue;
      }
      const toolResult = Boolean(e.toolUseResult) || Boolean(e.sourceToolAssistantUUID);
      if (!toolResult || est > 0) ctx += est;
      continue;
    }
    const continues = e.parentUuid && e.parentUuid === lastAssistantUuid;
    if (!continues) { pendingOut = 0; inputSnapshot = ctx; }
    pendingOut += est;
    ctx += est;
    lastAssistantUuid = e.uuid ?? null;
    const usage = m.usage && typeof m.usage === 'object' ? m.usage : null;
    const stop = typeof m.stop_reason === 'string' && m.stop_reason ? m.stop_reason : null;
    if (!usage && !stop) continue;
    const u = usage ?? {};
    const realIn = positive(u.input_tokens);
    const realOut = positive(u.output_tokens);
    if (realIn !== null || realOut !== null) {
      const mm = typeof m.model === 'string' && m.model ? m.model : null;
      chainSamples.push({
        id: e.uuid,
        model: (mm && mm !== 'auto' ? mm : null) || model || mm || 'unknown',
        realIn, realOut, estIn: inputSnapshot, estOut: pendingOut,
      });
    }
    pendingOut = 0;
  }
  return { compacts, chainSamples };
}

function* walkJsonl(dir) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walkJsonl(p);
    else if (e.isFile() && e.name.endsWith('.jsonl')) yield p;
  }
}

// Bucket calibration with the documented thresholds and nearest-rank devs.
function calibrationOf(samples) {
  const buckets = new Map();
  for (const s of samples) {
    const b = buckets.get(s.model) ?? { recIn: 0, estIn: 0, recOut: 0, estOut: 0, inSamples: 0, outSamples: 0, pairsIn: [], pairsOut: [] };
    if (s.realIn !== null && s.estIn > 0) {
      b.recIn += s.realIn; b.estIn += s.estIn; b.inSamples += 1; b.pairsIn.push([s.realIn, s.estIn]);
    }
    if (s.realOut !== null && s.estOut > 0) {
      b.recOut += s.realOut; b.estOut += s.estOut; b.outSamples += 1; b.pairsOut.push([s.realOut, s.estOut]);
    }
    buckets.set(s.model, b);
  }
  const cal = {};
  for (const [model, b] of buckets) {
    const fin = b.estIn >= 2000 && b.recIn > 0 ? b.recIn / b.estIn : null;
    const fout = b.estOut >= 500 && b.recOut > 0 ? b.recOut / b.estOut : null;
    if (fin === null && fout === null) continue;
    cal[model] = { in: fin, out: fout, inSamples: b.inSamples, outSamples: b.outSamples, pairsIn: b.pairsIn, pairsOut: b.pairsOut };
  }
  return cal;
}

function devStats(pairs, factor) {
  if (!pairs || pairs.length < 2 || !(factor > 0)) return null;
  const devs = pairs.filter(([r]) => r > 0).map(([r, e]) => Math.abs(e * factor - r) / r).sort((a, b) => a - b);
  if (devs.length < 2) return null;
  const rank = (p) => devs[Math.min(devs.length - 1, Math.ceil((p / 100) * devs.length) - 1)];
  return { mean: devs.reduce((a, b) => a + b, 0) / devs.length, p50: rank(50), p90: rank(90) };
}

// D57: the stored sample pairs are a fixed tail window (the running sums carry
// the factors), so the comparison below uses the last SAMPLE_WINDOW pairs of the
// independent replay. Kept as a literal because this script deliberately does
// not import src/qoder/.
const SAMPLE_WINDOW = 500;
const close = (a, b) => (a === null && b === null) || (Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b)));
const pairKey = (p) => `${p[0]}|${p[1]}`;
const sortedKeys = (pairs) => (pairs ?? []).map(pairKey).sort();
const tailPairs = (pairs) => (pairs ?? []).slice(-SAMPLE_WINDOW);

// ---- frozen snapshots of both live sources ----
const sourceRoots = {
  qoder: join(homedir(), '.qoder-cn', 'projects'),
  'qoder-desktop': join(homedir(), '.qoder', 'projects'),
};
const liveHome = mkdtempSync(join(tmpdir(), 'lens-verify-m13-'));
const roots = {};
const sourceConfig = {};
for (const [source, root] of Object.entries(sourceRoots)) {
  const snapshotRoot = join(liveHome, 'sources', source);
  mkdirSync(snapshotRoot, { recursive: true });
  for (const file of walkJsonl(root)) {
    const target = join(snapshotRoot, relative(root, file));
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(file, target);
  }
  roots[source] = snapshotRoot;
  sourceConfig[source] = { enabled: true, projectsDir: snapshotRoot };
}
const configPath = join(liveHome, 'lens.config.json');
writeFileSync(configPath, JSON.stringify({ sources: sourceConfig }), 'utf8');
const scan = {};
const mtimesBefore = new Map();
for (const [source, root] of Object.entries(roots)) {
  const compacts = [];
  const chainSamples = [];
  let files = 0;
  for (const f of walkJsonl(root)) {
    files += 1;
    mtimesBefore.set(f, statSync(f).mtimeMs);
    const r = replayFile(readFileSync(f, 'utf8'));
    for (const c of r.compacts) compacts.push({ ...c, source, file: f });
    chainSamples.push(...r.chainSamples);
  }
  scan[source] = { files, compacts, chainSamples, cal: calibrationOf([...chainSamples, ...compacts.map((c) => ({ model: c.model, realIn: c.realIn, realOut: null, estIn: c.estIn, estOut: null }))]) };
}

// ---- Part A: temp ingestion of both sources ----
const liveDb = join(liveHome, 'lens.db');
const env = { LENS_HOME: liveHome };
cli(['init', '--json', '--db', liveDb, '--config', configPath], env);
const ingests = {};
for (const source of Object.keys(roots)) {
  ingests[source] = cli(['ingest', '--source', source, '--json', '--db', liveDb, '--config', configPath], env);
}

const db = new DatabaseSync(liveDb, { readOnly: true });

// M13-1: every compact boundary became an event with exact recorded tokens.
const compactRows = db.prepare("SELECT * FROM usage_event WHERE source IN ('qoder','qoder-desktop') AND token_quality = 'recorded'").all();
const expectedCompacts = Object.values(scan).flatMap((s) => s.compacts);
const byKey = new Map(compactRows.map((r) => [`${r.source}:${r.event_id}`, r]));
const mismatched = [];
for (const c of expectedCompacts) {
  const row = byKey.get(`${c.source}:${c.id}`);
  if (!row) { mismatched.push({ id: c.id, missing: true }); continue; }
  if (row.input_tokens !== c.realIn || row.output_tokens !== c.realOut || row.cache_read_tokens !== c.cacheRead || row.duration_ms !== c.durationMs) {
    mismatched.push({ id: c.id, row: { i: row.input_tokens, o: row.output_tokens, cr: row.cache_read_tokens, d: row.duration_ms }, expected: { i: c.realIn, o: c.realOut, cr: c.cacheRead, d: c.durationMs } });
  }
}
check('M13-1 compact boundaries ingested with exact recorded tokens', compactRows.length === expectedCompacts.length && mismatched.length === 0 && expectedCompacts.length > 0, {
  lensRows: compactRows.length, independent: expectedCompacts.length, mismatched: mismatched.slice(0, 5),
});

// M13-2: compact events carry the recorded caliber end to end.
const caliberBad = compactRows.filter((r) => r.token_quality !== 'recorded' || r.timing_quality !== 'approx' || (r.input_tokens !== null && r.output_tokens !== null && r.total_tokens !== r.input_tokens + r.output_tokens) || (r.cache_read_tokens !== null && r.input_tokens !== null && r.cache_read_tokens > r.input_tokens));
const creditBad = expectedCompacts.filter((c) => {
  const row = byKey.get(`${c.source}:${c.id}`);
  return c.credits !== null && row && (row.credits === null || Math.abs(row.credits - c.credits) > 1e-9 || row.credit_unit !== 'qoder-credit');
});
check('M13-2 compact events: recorded/approx, total=input+output, cache<=input, real credits', caliberBad.length === 0 && creditBad.length === 0 && compactRows.length > 0, {
  caliberViolations: caliberBad.length, creditViolations: creditBad.length,
});

// M13-3: calibration sample pairs (real, est) match independent context replay,
// proving the postTokens reset and summary-skip semantics.
const pairProblems = [];
for (const source of Object.keys(roots)) {
  const state = db.prepare('SELECT cursor_json FROM source_state WHERE source = ?').get(source);
  const sums = JSON.parse(state.cursor_json).sums ?? {};
  const models = new Set([...Object.keys(sums), ...Object.keys(scan[source].cal)]);
  for (const model of models) {
    // D57: lens stores only the trailing window, so compare against the tail of
    // the independent replay rather than its full history.
    const lensIn = sortedKeys(sums[model]?.pairsIn);
    const lensOut = sortedKeys(sums[model]?.pairsOut);
    const indIn = sortedKeys(tailPairs(scan[source].cal[model]?.pairsIn));
    const indOut = sortedKeys(tailPairs(scan[source].cal[model]?.pairsOut));
    if (JSON.stringify(lensIn) !== JSON.stringify(indIn) || JSON.stringify(lensOut) !== JSON.stringify(indOut)) {
      pairProblems.push({ source, model, lensIn: lensIn.length, indIn: indIn.length, lensOut: lensOut.length, indOut: indOut.length });
    }
  }
}
check('M13-3 sample pairs match independent replay (context reset + summary skip)', pairProblems.length === 0, { pairProblems });

// M13-4: persisted factors / sample counts / deviation stats match independent
// recomputation, under the m13 version.
const calRows = db.prepare('SELECT * FROM calibration ORDER BY model_raw, direction').all();
const calProblems = [];
let expectedCalRows = 0;
for (const source of Object.keys(roots)) {
  for (const [model, cal] of Object.entries(scan[source].cal)) {
    for (const [dir, factor, samples, pairs] of [['in', cal.in, cal.inSamples, cal.pairsIn], ['out', cal.out, cal.outSamples, cal.pairsOut]]) {
      if (factor === null) continue;
      expectedCalRows += 1;
      const row = calRows.find((r) => r.model_raw === model && r.direction === dir && r.version === `${source}-m13`);
      if (!row) { calProblems.push({ source, model, dir, missing: true }); continue; }
      const dev = devStats(tailPairs(pairs), factor);
      if (!close(row.factor, factor) || row.sample_count !== samples || !close(row.dev_mean, dev?.mean ?? null) || !close(row.dev_p50, dev?.p50 ?? null) || !close(row.dev_p90, dev?.p90 ?? null)) {
        calProblems.push({ source, model, dir, row: { f: row.factor, n: row.sample_count, dev: [row.dev_mean, row.dev_p50, row.dev_p90] }, expected: { f: factor, n: samples, dev: dev ? [dev.mean, dev.p50, dev.p90] : null } });
      }
    }
  }
}
check('M13-4 calibration factors/samples/deviations match independent recompute (m13)', calProblems.length === 0 && calRows.length === expectedCalRows && expectedCalRows > 0, {
  lensRows: calRows.length, expectedRows: expectedCalRows, calProblems,
});

// M13-5: reconcile report exposes the same metadata plus estimated models.
const reconcile = cli(['report', 'reconcile', '--range', 'all', '--json', '--db', liveDb, '--config', configPath], env);
const dbCal = JSON.parse(JSON.stringify(calRows));
const estModels = db.prepare("SELECT model_raw, COUNT(*) AS requests FROM usage_event WHERE token_quality = 'estimated' GROUP BY model_raw ORDER BY requests DESC").all();
check('M13-5 reconcile report carries calibration rows and estimated models', JSON.stringify(reconcile.calibration) === JSON.stringify(dbCal) && JSON.stringify(reconcile.estimatedModels) === JSON.stringify(JSON.parse(JSON.stringify(estModels))), {
  calibrationRows: reconcile.calibration?.length, estimatedModels: reconcile.estimatedModels?.length,
});

// M13-6: sample ceiling evidence — expansion beyond the 69-sample snapshot.
const chainCount = Object.fromEntries(Object.entries(scan).map(([s, v]) => [s, v.chainSamples.length]));
const compactCount = Object.fromEntries(Object.entries(scan).map(([s, v]) => [s, v.compacts.length]));
const totalSamples = Object.values(chainCount).reduce((a, b) => a + b, 0) + Object.values(compactCount).reduce((a, b) => a + b, 0);
check('M13-6 real samples expanded beyond the 69-sample ceiling snapshot', totalSamples > 69 && Object.values(compactCount).reduce((a, b) => a + b, 0) > 0, {
  chainSamples: chainCount, compactSamples: compactCount, totalSamples,
});
db.close();

// M13-7: source files untouched (mtime unchanged across both ingests).
let mtimeChanged = 0;
for (const [f, before] of mtimesBefore) {
  if (statSync(f).mtimeMs !== before) mtimeChanged += 1;
}
check('M13-7 source file mtimes unchanged (read-only collection)', mtimeChanged === 0 && mtimesBefore.size > 0, { files: mtimesBefore.size, changed: mtimeChanged });

// M13-8: rerun is idempotent, compact events do not duplicate.
const reruns = {};
for (const source of Object.keys(roots)) {
  reruns[source] = cli(['ingest', '--source', source, '--json', '--db', liveDb, '--config', configPath], env);
}
const db2 = new DatabaseSync(liveDb, { readOnly: true });
const compactAfter = db2.prepare("SELECT COUNT(*) c FROM usage_event WHERE source IN ('qoder','qoder-desktop') AND token_quality = 'recorded'").get().c;
db2.close();
check('M13-8 second ingest idempotent, compact events stable', Object.values(reruns).every((r) => r.totals.rowsNew === 0) && compactAfter === expectedCompacts.length, {
  rowsNew: Object.fromEntries(Object.entries(reruns).map(([s, r]) => [s, r.totals.rowsNew])), compactAfter,
});

rmSync(liveHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
const failed = results.filter((r) => !r.pass);
process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, results }, null, 2)}\n`);
process.exit(failed.length === 0 ? 0 : 1);