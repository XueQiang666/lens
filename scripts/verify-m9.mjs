#!/usr/bin/env node
// M9 acceptance: Raccoon (office-raccoon) session JSONL adapter.
// Read-only reconciliation against the live source (which keeps growing while
// we read, so every check re-reads source and DB at the same instant), plus a
// temp-copy playground for incremental / rotation / interrupted-step checks.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import path from 'node:path';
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

function jsonl(records) {
  return `${records.map((r) => JSON.stringify(r)).join('\n')}\n`;
}

// Independent source scan: no adapter code, mirrors the documented record types.
// Ids carry a per-step usage-message ordinal (v2): several real calls can share
// turn:step without an explicit modelRound.
function scanSource(sessionsDir) {
  const out = { requests: [], steps: 0, skipped: [] };
  for (const entry of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = path.join(sessionsDir, entry.name, 'session.jsonl');
    if (!fs.existsSync(file)) continue;
    let sid = null;
    const stepSeen = new Map();
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      if (rec.type === 'session') { sid = rec.id; continue; }
      const d = rec.data ?? {};
      if (!Number.isFinite(d.turn) || !Number.isFinite(d.step)) continue;
      const key = `${d.turn}:${d.step}`;
      if (rec.type === 'step/start') { out.steps += 1; stepSeen.set(key, { issued: false, usage: 0 }); continue; }
      const st = stepSeen.get(key);
      if (!st) continue;
      if (rec.type === 'request/header') st.issued = true;
      if (rec.type === 'assistant/chunk') st.issued = true;
      if (rec.type === 'assistant/message') {
        const usage = d.message?.usage;
        if (usage && Number.isFinite(usage.prompt_tokens)) {
          out.requests.push({
            id: `${sid}:${d.turn}:${d.step}:${d.modelRound ?? 0}:${st.usage}`,
            prompt: usage.prompt_tokens,
            completion: usage.completion_tokens,
          });
          st.usage += 1;
        } else if (st.usage === 0) {
          st.issued = true;
        }
      }
    }
    for (const [key, st] of stepSeen) if (st.issued && st.usage === 0) out.skipped.push(`${entry.name}/session.jsonl:${key}`);
  }
  return out;
}

// ---- Part A: live source reconciliation (read-only) ----
const liveHome = mkdtempSync(join(tmpdir(), 'lens-verify-m9-live-'));
const liveDb = join(liveHome, 'lens.db');
const env = { LENS_HOME: liveHome };
try {
  cli(['init', '--json', '--db', liveDb], env);
  const ingest = cli(['ingest', '--source', 'raccoon', '--json', '--db', liveDb], env);

  const defaultSessions = join(process.env.USERPROFILE ?? process.env.HOME ?? tmpdir(), '.office-raccoon', 'agent', 'sessions');
  // The live source keeps appending while we read, so ingest once more after
  // the scan and compare against the same instant.
  const source = scanSource(defaultSessions.replace(/\\/g, '/'));
  cli(['ingest', '--source', 'raccoon', '--json', '--db', liveDb], env);
  const db = openDatabase(liveDb);
  const lens = db.prepare("SELECT COUNT(*) n, COALESCE(SUM(input_tokens),0) i, COALESCE(SUM(output_tokens),0) o, COALESCE(SUM(total_tokens),0) t FROM usage_event WHERE source='raccoon'").get();
  const dbIds = new Set(db.prepare("SELECT event_id FROM usage_event WHERE source='raccoon'").all().map((r) => r.event_id));
  const sourceIds = new Set(source.requests.map((r) => r.id));
  const missing = [...sourceIds].filter((id) => !dbIds.has(id));


  // M9-1: every source request id present and none invented. The live source
  // keeps appending between the scan and the ingest, so the DB may trail by the
  // few requests written in that window; what must never happen is an id in the
  // DB that the source does not have.
  const dbOnly = [...dbIds].filter((id) => !sourceIds.has(id));
  check('M9-1 no invented ids; DB trails the live source by at most a tick', dbOnly.length === 0 && missing.length <= 10, { sourceIds: sourceIds.size, dbIds: dbIds.size, missing: missing.slice(0, 5), dbOnly: dbOnly.slice(0, 5) });

  // M9-2: per-request tokens match the source usage exactly.
  const dl = openDatabase(liveDb);
  const tokenMismatch = [];
  let tokenChecked = 0;
  for (const req of source.requests) {
    const row = dl.prepare('SELECT input_tokens, output_tokens FROM usage_event WHERE source=? AND event_id=?').get('raccoon', req.id);
    tokenChecked += 1;
    if (!row) continue; // absence is M9-1's job; here every present row must match
    if (row.input_tokens !== req.prompt || row.output_tokens !== req.completion) tokenMismatch.push({ id: req.id, db: row, source: req });
  }
  check('M9-2 every ingested request matches source input/output exactly', tokenMismatch.length === 0 && tokenChecked === source.requests.length, { tokenChecked, tokenMismatch: tokenMismatch.slice(0, 5) });

  // M9-3: total_tokens = input + output everywhere, and caliber labels are uniform.
  const tot = dl.prepare("SELECT COUNT(*) c FROM usage_event WHERE source='raccoon' AND total_tokens != input_tokens + output_tokens").get().c;
  const q = dl.prepare("SELECT token_quality, timing_quality, COUNT(*) c FROM usage_event WHERE source='raccoon' GROUP BY 1,2").all();
  check('M9-3 total=input+output and recorded/approx calibers', tot === 0 && q.length === 1 && q[0].token_quality === 'recorded' && q[0].timing_quality === 'approx', { violations: tot, quality: q });

  // M9-4: dimensions present — sessions, projects, models.
  const dims = dl.prepare("SELECT COUNT(DISTINCT session_id) s, COUNT(DISTINCT project_key) p, COUNT(DISTINCT model_raw) m FROM usage_event WHERE source='raccoon'").get();
  check('M9-4 session/project/model dimensions populated', dims.s >= 1 && dims.p >= 1 && dims.m >= 1, dims);

  // M9-5: interrupted steps reported, not silently dropped. withUsage counts
  // distinct steps (a step may carry several real calls); steps without usage
  // split into interrupted (issued a request) and empty (never issued one),
  // so skippedNoUsage is a subset of missingUsage, not necessarily equal.
  const cov = ingest.runs[0].coverage ?? {};
  const skipped = cov.skippedNoUsage ?? [];
  const scanSkipped = new Set(source.skipped);
  const inventedSkips = skipped.filter((k) => !scanSkipped.has(k));
  const growthSkips = source.skipped.filter((k) => !skipped.includes(k));
  check('M9-5 interrupted steps explicitly reported', Array.isArray(skipped)
    && cov.steps === cov.stepsWithUsage + cov.missingUsage
    && cov.requests >= cov.stepsWithUsage
    && skipped.length <= cov.missingUsage
    && inventedSkips.length === 0 && growthSkips.length <= 5, {
    steps: cov.steps, withUsage: cov.stepsWithUsage, requests: cov.requests, missingUsage: cov.missingUsage,
    skippedReported: skipped.length, skippedIndependent: source.skipped.length, inventedSkips: inventedSkips.slice(0, 3), growthSkips: growthSkips.slice(0, 3),
  });
  dl.close();
  db.close();
} finally {
  // Leftover temp dirs under the OS temp root are harmless; deleting them can
  // trip host cleanup guards and must never mask check results.
}

// ---- Part B: temp copy playground (incremental / rotation / bad lines) ----
const play = mkdtempSync(join(tmpdir(), 'lens-verify-m9-play-'));
const playDb = join(play, 'lens.db');
const playEnv = { LENS_HOME: play };
try {
  const sessionsDir = join(play, 'sessions');
  const dayDir = 'cd'.repeat(32);
  mkdirSync(join(sessionsDir, dayDir), { recursive: true });
  const file = join(sessionsDir, dayDir, 'session.jsonl');
  const t0 = 1_700_000_000_000;
  const base = [
    { type: 'session', version: 1, id: 'sess-play', createdAt: t0, cwd: 'D:\\workspace\\demo' },
    { type: 'step/start', seq: 1, time: t0 + 1000, data: { turn: 1, step: 1 } },
    { type: 'request/header', seq: 2, time: t0 + 1010, data: { turn: 1, step: 1, header: { config: { provider: 'openai', model: 'sn-qwen4-max-p' } } } },
    { type: 'assistant/chunk', seq: 3, time: t0 + 1500, data: { turn: 1, step: 1, kind: 'thinking', content: 'x' } },
    { type: 'assistant/message', seq: 4, time: t0 + 4000, data: { turn: 1, step: 1, modelRound: 1, message: { role: 'assistant', content: 'x', usage: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020 } } } },
    { type: 'step/end', seq: 5, time: t0 + 4200, data: { turn: 1, step: 1 } },
    { type: 'step/start', seq: 6, time: t0 + 5000, data: { turn: 1, step: 2 } },
    { type: 'request/header', seq: 7, time: t0 + 5010, data: { turn: 1, step: 2, header: { config: { provider: 'openai', model: 'sn-qwen4-max-p' } } } },
    { type: 'assistant/chunk', seq: 8, time: t0 + 5100, data: { turn: 1, step: 2, kind: 'thinking', content: 'y' } },
    { type: 'step/end', seq: 9, time: t0 + 5200, data: { turn: 1, step: 2 } },
  ];
  writeFileSync(file, jsonl(base), 'utf8');
  const configFile = join(play, 'lens.config.json');
  writeFileSync(configFile, JSON.stringify({ sources: { raccoon: { enabled: true, sessionsDir }, workbuddy: { enabled: false }, zcode: { enabled: false }, qoder: { enabled: false }, fixture: { enabled: false } } }), 'utf8');

  const first = cli(['ingest', '--source', 'raccoon', '--json', '--config', configFile, '--db', playDb], playEnv);
  const pdb = openDatabase(playDb);
  const count1 = pdb.prepare("SELECT COUNT(*) c FROM usage_event WHERE source='raccoon'").get().c;
  pdb.close();
  check('M9-6 first ingest stores one completed request and reports the interrupted step', first.totals.rowsNew === 1 && first.runs[0].coverage.missingUsage === 1 && count1 === 1, { rowsNew: first.totals.rowsNew, coverage: first.runs[0].coverage, count1 });

  const mtimeBefore = statSync(file).mtimeMs;
  const second = cli(['ingest', '--source', 'raccoon', '--json', '--config', configFile, '--db', playDb], playEnv);
  check('M9-7 rerun is idempotent and leaves the source untouched', second.totals.rowsNew === 0 && statSync(file).mtimeMs === mtimeBefore, { rowsNew: second.totals.rowsNew, rowsDup: second.totals.rowsDup });

  const appended = [
    { type: 'step/start', seq: 10, time: t0 + 9000, data: { turn: 2, step: 1 } },
    { type: 'request/header', seq: 11, time: t0 + 9010, data: { turn: 2, step: 1, header: { config: { provider: 'openai', model: 'sn-sensenova-6-8-flash' } } } },
    { type: 'assistant/chunk', seq: 12, time: t0 + 9300, data: { turn: 2, step: 1, kind: 'text', content: 'z' } },
    { type: 'assistant/message', seq: 13, time: t0 + 10000, data: { turn: 2, step: 1, modelRound: 2, message: { role: 'assistant', content: 'z', usage: { prompt_tokens: 2000, completion_tokens: 50, total_tokens: 2050 } } } },
    { type: 'step/end', seq: 14, time: t0 + 10100, data: { turn: 2, step: 1 } },
  ];
  writeFileSync(file, jsonl(appended), { flag: 'a' });
  const third = cli(['ingest', '--source', 'raccoon', '--json', '--config', configFile, '--db', playDb], playEnv);
  const pdb2 = openDatabase(playDb);
  const countAfterAppend = pdb2.prepare("SELECT COUNT(*) c FROM usage_event WHERE source='raccoon'").get().c;
  const t2 = pdb2.prepare("SELECT input_tokens, output_tokens FROM usage_event WHERE source='raccoon' AND event_id='sess-play:2:1:2:0'").get();
  pdb2.close();
  check('M9-8 appended tail is ingested incrementally with correct labels', third.totals.rowsNew === 1 && countAfterAppend === 2 && t2?.input_tokens === 2000 && t2?.output_tokens === 50, { rowsNew: third.totals.rowsNew, countAfterAppend, t2 });

  // Bad line must count as rowsBad without breaking the batch.
  writeFileSync(file, '{"type":"assistant/chunk","seq":99,"time":1,broken\n', { flag: 'a' });
  const fourth = cli(['ingest', '--source', 'raccoon', '--json', '--config', configFile, '--db', playDb], playEnv);
  check('M9-9 torn JSONL line counted as bad, batch continues', fourth.totals.rowsBad === 1 && fourth.totals.rowsNew === 0, { rowsBad: fourth.totals.rowsBad, rowsNew: fourth.totals.rowsNew });

  // Rotation: shrink the file, the adapter must rescan and replace old events.
  writeFileSync(file, jsonl([base[0]]), 'utf8');
  const fifth = cli(['ingest', '--source', 'raccoon', '--json', '--config', configFile, '--db', playDb], playEnv);
  const pdb3 = openDatabase(playDb);
  const countAfterRotation = pdb3.prepare("SELECT COUNT(*) c FROM usage_event WHERE source='raccoon'").get().c;
  pdb3.close();
  check('M9-10 shrunken file triggers rescan that replaces stale events', fifth.runs[0].rotatedFiles.length === 1 && countAfterRotation === 0, { rotated: fifth.runs[0].rotatedFiles, countAfterRotation });

  // M9-11: a torn trailing line must be retried, never treated as fully read.
  const torn = join(sessionsDir, 'ab'.repeat(32));
  mkdirSync(torn, { recursive: true });
  const tornFile = join(torn, 'session.jsonl');
  const t1 = 1_700_000_000_000;
  writeFileSync(tornFile, jsonl([
    { type: 'session', version: 1, id: 'sess-torn', createdAt: t1, cwd: 'D:\workspace\demo' },
    { type: 'step/start', seq: 1, time: t1 + 1000, data: { turn: 1, step: 1 } },
    { type: 'request/header', seq: 2, time: t1 + 1010, data: { turn: 1, step: 1, header: { config: { provider: 'openai', model: 'sn-qwen4-max-p' } } } },
  ]), 'utf8');
  writeFileSync(tornFile, '{"type":"assistant/message","seq":3,"time":1700000004000,"data":{"turn":1,"step":1,"modelRound":1,"message":{"usage":{"prompt_tokens":1000,', { flag: 'a' });
  const partial = cli(['ingest', '--source', 'raccoon', '--json', '--config', configFile, '--db', playDb], playEnv);
  writeFileSync(tornFile, '"completion_tokens":20,"total_tokens":1020}}}}' + String.fromCharCode(10), { flag: 'a' });
  const completed = cli(['ingest', '--source', 'raccoon', '--json', '--config', configFile, '--db', playDb], playEnv);
  const tdb = openDatabase(playDb);
  const tornRow = tdb.prepare("SELECT input_tokens, output_tokens FROM usage_event WHERE source='raccoon' AND event_id='sess-torn:1:1:1:0'").get();
  tdb.close();
  check('M9-11 torn trailing line is retried and completed after the writer finishes', completed.totals.rowsNew === 1 && tornRow?.input_tokens === 1000 && tornRow?.output_tokens === 20, { partialRowsNew: partial.totals.rowsNew, completedRowsNew: completed.totals.rowsNew, tornRow });

  // M9-13 (D01): a request whose step/start landed in an earlier chunk must be
  // ingested when its usage arrives later — the serve tick boundary case that
  // used to drop the request silently while the cursor advanced past it.
  const crossDir = join(sessionsDir, 'df'.repeat(32));
  mkdirSync(crossDir, { recursive: true });
  const crossFile = join(crossDir, 'session.jsonl');
  const t2x = 1_700_000_000_000;
  writeFileSync(crossFile, jsonl([
    { type: 'session', version: 1, id: 'sess-cross', createdAt: t2x, cwd: 'D:\\workspace\\demo' },
    { type: 'step/start', seq: 1, time: t2x + 1000, data: { turn: 1, step: 1 } },
    { type: 'request/header', seq: 2, time: t2x + 1010, data: { turn: 1, step: 1, header: { config: { provider: 'openai', model: 'sn-qwen4-max-p' } } } },
    { type: 'assistant/chunk', seq: 3, time: t2x + 1500, data: { turn: 1, step: 1, kind: 'text', content: 'hi' } },
  ]), 'utf8');
  const crossFirst = cli(['ingest', '--source', 'raccoon', '--json', '--config', configFile, '--db', playDb], playEnv);
  writeFileSync(crossFile, jsonl([
    { type: 'assistant/message', seq: 4, time: t2x + 4000, data: { turn: 1, step: 1, modelRound: 1, message: { role: 'assistant', content: 'hi', usage: { prompt_tokens: 700, completion_tokens: 30, total_tokens: 730 } } } },
    { type: 'step/end', seq: 5, time: t2x + 4200, data: { turn: 1, step: 1 } },
  ]), { flag: 'a' });
  const crossSecond = cli(['ingest', '--source', 'raccoon', '--json', '--config', configFile, '--db', playDb], playEnv);
  const cdb = openDatabase(playDb);
  const crossRow = cdb.prepare("SELECT input_tokens, output_tokens, ttft_ms, duration_ms FROM usage_event WHERE source='raccoon' AND event_id='sess-cross:1:1:1:0'").get();
  cdb.close();
  check('M9-13 cross-chunk request ingested with timing from the earlier chunk (D01)', crossFirst.totals.rowsNew === 0 && crossSecond.totals.rowsNew === 1
    && crossRow?.input_tokens === 700 && crossRow?.output_tokens === 30 && crossRow?.ttft_ms === 500 && crossRow?.duration_ms === 3000, { firstRowsNew: crossFirst.totals.rowsNew, secondRowsNew: crossSecond.totals.rowsNew, crossRow });
} finally {
  // Leftover temp dir is harmless (see above).
}

// M9-12: total_tokens is always recomputed as input + output at the adapter
// layer, even when a source record disagrees with its own total.
try {
  const { normalizeRaccoon } = await import('../src/adapters/raccoon.mjs');
  const ev = normalizeRaccoon({
    turn: 1, step: 1, modelRound: 1, model: 'sn-qwen4-max-p', provider: 'openai', startedAt: 0, endedAt: 10, ttftMs: 1, durationMs: 10, generationMs: 9, finishReason: null,
    usage: { prompt_tokens: 100, completion_tokens: 7, total_tokens: 999, source_total_tokens: 999 },
  }, { sessionId: 's1', cwd: 'D:\workspace\demo', relPath: 'x/session.jsonl' });
  check('M9-12 total_tokens recomputed as input+output (source total not trusted)', ev.total_tokens === 107, { total: ev.total_tokens, input: ev.input_tokens, output: ev.output_tokens });
} catch (error) {
  check('M9-12 total_tokens recomputed as input+output (source total not trusted)', false, { error: String(error?.message ?? error) });
}

const failed = results.filter((r) => !r.pass);
process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, results }, null, 2)}\n`);
process.exit(failed.length === 0 ? 0 : 1);