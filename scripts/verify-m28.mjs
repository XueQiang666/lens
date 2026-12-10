#!/usr/bin/env node
// M28 acceptance: MiniMax Code (MCode) adapter.
// Part A reconciles against the live ~/.minimax/v2/sessions tree read-only:
// historical days must match exactly (they never change), and a bounded sample
// is compared row by row because today's file is still being appended.
// Part B drives a temp copy for incremental / torn line / rotation / privacy.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { mkdirSync, mkdtempSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { defaultMinimaxSessionsDirs } from '../src/adapters/minimax.mjs';

const CLI_PATH = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const results = [];

function check(name, pass, evidence) {
  results.push({ name, pass: Boolean(pass), evidence });
}

function cli(args, env) {
  const result = spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, ...env },
  });
  if (result.status !== 0) throw new Error(`cli ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  return JSON.parse(result.stdout);
}

const minimaxDefaults = defaultMinimaxSessionsDirs();
const sessionsDirs = [minimaxDefaults.sessionsDir, ...minimaxDefaults.extraSessionsDirs].filter((dir) => fs.existsSync(dir));
const todayKey = new Date().toLocaleDateString('sv-SE');

function scanSource() {
  const rows = new Map();
  const dayTotals = new Map();
  const files = [];
  for (const sessionsDir of sessionsDirs) {
    (function walk(dir) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name === 'messages.jsonl') files.push(full);
      }
    })(sessionsDir);
  }

  for (const file of files) {
    const before = statSync(file).mtimeMs;
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      const message = record.message;
      if (!message?.usage || message.role !== 'assistant') continue;
      const u = message.usage;
      const id = record.message_id;
      // A data-parent move leaves the same session under both parents; the store
      // keys on message_id, so the reference scan has to dedup the same way.
      if (rows.has(id)) continue;
      rows.set(id, { input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, timestamp: message.timestamp, model: message.model });
      const day = new Date(message.timestamp).toLocaleDateString('sv-SE');
      const bucket = dayTotals.get(day) ?? { count: 0, total: 0 };
      bucket.count += 1;
      bucket.total += u.input + u.cacheRead + u.cacheWrite + u.output;
      dayTotals.set(day, bucket);
    }
    const after = statSync(file).mtimeMs;
    if (before !== after) throw new Error(`source file changed while reading: ${file}`);
  }
  return { rows, dayTotals, files };
}

// ---- Part A: live reconciliation ----
let liveSummary = null;
if (!sessionsDirs.length) {
  check('M28-1 live MiniMax sessions are discovered and ingested', false, { sessionsDirs: [minimaxDefaults.sessionsDir, ...minimaxDefaults.extraSessionsDirs], error: 'no MiniMax sessions root found' });
} else {
  const liveHome = mkdtempSync(join(tmpdir(), 'lens-verify-m28-live-'));
  const liveDb = join(liveHome, 'lens.db');
  try {
    cli(['init', '--json', '--db', liveDb], { LENS_HOME: liveHome });
    const first = cli(['ingest', '--source', 'minimax', '--json', '--db', liveDb], { LENS_HOME: liveHome });
    const scan = scanSource();
    cli(['ingest', '--source', 'minimax', '--json', '--db', liveDb], { LENS_HOME: liveHome });

    const db = openDatabase(liveDb);
    try {
      const total = db.prepare("SELECT COUNT(1) c, COALESCE(SUM(input_tokens),0) i, COALESCE(SUM(output_tokens),0) o, COALESCE(SUM(cache_read_tokens),0) cr FROM usage_event WHERE source='minimax'").get();
      const missModel = db.prepare("SELECT COUNT(1) c FROM usage_event WHERE source='minimax' AND model_raw IS NULL").get().c;
      const badTotal = db.prepare("SELECT COUNT(1) c FROM usage_event WHERE source='minimax' AND total_tokens <> input_tokens + output_tokens").get().c;
      const cacheOver = db.prepare("SELECT COUNT(1) c FROM usage_event WHERE source='minimax' AND cache_read_tokens + cache_write_tokens > input_tokens").get().c;
      const fakeProject = db.prepare("SELECT COUNT(1) c FROM usage_event WHERE source='minimax' AND project_key IS NOT NULL").get().c;
      const days = Object.fromEntries(db.prepare("SELECT ts_local_day d, COUNT(1) c, SUM(total_tokens) t FROM usage_event WHERE source='minimax' GROUP BY ts_local_day").all().map((r) => [r.d, { count: r.c, total: r.t }]));

      liveSummary = { rows: total.c, input: total.i, output: total.o, cacheRead: total.cr, files: scan.files.length, days: Object.keys(days).length };

      check('M28-1 live sessions are discovered and ingested', first.runs[0].filesScanned > 0 && total.c > 0, {
        filesScanned: first.runs[0].filesScanned,
        rowsNew: first.totals.rowsNew,
        rows: total.c,
      });

      // Historical days are immutable, so they must reconcile exactly; today is
      // still being appended and is covered by the sample below instead.
      let dayMismatch = 0;
      const dayExamples = [];
      for (const [day, expected] of Object.entries(days)) {
        if (day === todayKey) continue;
        const source = scan.dayTotals.get(day);
        if (!source || source.count !== expected.count || source.total !== expected.total) {
          dayMismatch += 1;
          if (dayExamples.length < 3) dayExamples.push({ day, expected, source: source ?? null });
        }
      }
      check('M28-2 every past day matches the source exactly', dayMismatch === 0, { daysChecked: Object.keys(days).filter((d) => d !== todayKey).length, dayMismatch, dayExamples });

      const sample = [...scan.rows.entries()].slice(0, 400);
      const stmt = db.prepare("SELECT input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens, model_raw FROM usage_event WHERE source='minimax' AND event_id = ?");
      let mismatched = 0;
      const examples = [];
      for (const [id, expected] of sample) {
        const row = stmt.get(id);
        const inputTotal = expected.input + expected.cacheRead + expected.cacheWrite;
        const same = row
          && row.input_tokens === inputTotal
          && row.output_tokens === expected.output
          && row.cache_read_tokens === expected.cacheRead
          && row.cache_write_tokens === expected.cacheWrite
          && row.total_tokens === inputTotal + expected.output
          && row.model_raw === expected.model;
        if (!same) {
          mismatched += 1;
          if (examples.length < 3) examples.push({ id, expected, row: row ?? null });
        }
      }
      check('M28-3 sampled rows match the source token for token', sample.length > 0 && mismatched === 0, { sampled: sample.length, mismatched, examples });

      check('M28-4 total is input+output and cache stays a subset', badTotal === 0 && cacheOver === 0, { badTotal, cacheOver });

      check('M28-5 every record carries a model and no fake project key', missModel === 0 && fakeProject === 0, { missModel, fakeProject });

      const before = scan.files.map((file) => [file, statSync(file).mtimeMs]);
      cli(['ingest', '--source', 'minimax', '--json', '--db', liveDb], { LENS_HOME: liveHome });
      const changed = before.filter(([file, mtime]) => statSync(file).mtimeMs !== mtime).map(([file]) => file);
      check('M28-6 source files stay read-only (mtime unchanged by ingest)', changed.length === 0, { changed });
    } finally {
      closeDatabase(db);
    }
  } catch (error) {
    check('M28-1 live sessions are discovered and ingested', false, { error: String(error?.message ?? error), sessionsDirs });
    liveSummary = liveSummary ?? { error: String(error?.message ?? error) };
  }
}

// ---- Part B: temp copy ----
try {
  const playHome = mkdtempSync(join(tmpdir(), 'lens-verify-m28-play-'));
  const playRoot = join(playHome, 'sessions', '2026', '11', '20', '10-00-00-000-session_bXZzX2FlY2JkYjJmOWE2NjRjNWE4MjgyMjRmZGM3YmYwNGUy');
  mkdirSync(playRoot, { recursive: true });
  const playFile = join(playRoot, 'messages.jsonl');
  const playDb = join(playHome, 'lens.db');
  const configFile = join(playHome, 'lens.config.json');
  writeFileSync(configFile, `${JSON.stringify({ sources: { minimax: { enabled: true, sessionsDir: join(playHome, 'sessions') } } }, null, 2)}\n`, 'utf8');
  const env = { LENS_HOME: playHome };
  const marker = 'm28-secret-prompt';

  const rec = ({ id = 'msg-1', input = 32115, output = 345, cacheRead = 3840, cacheWrite = 0, stop = 'toolUse', ts = 1788318810436, text = marker } = {}) => JSON.stringify({
    message_id: id,
    turn_id: 'turn_1',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text }],
      api: 'anthropic-messages',
      provider: 'minimax',
      model: 'MiniMax-M3.1-Flash',
      usage: { input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: stop,
      timestamp: ts,
      responseId: 'resp_1',
    },
  });

  writeFileSync(playFile, `${rec()}\n`, 'utf8');
  const a = cli(['ingest', '--source', 'minimax', '--json', '--config', configFile, '--db', playDb], env);
  const pdb = openDatabase(playDb);
  const row1 = pdb.prepare("SELECT input_tokens, output_tokens, cache_read_tokens, total_tokens, stop_reason FROM usage_event WHERE source='minimax'").get();
  pdb.close();
  check('M28-7 temp copy ingests with cache folded into input', a.totals.rowsNew === 1 && row1?.input_tokens === 35955 && row1?.total_tokens === 36300 && row1?.stop_reason === 'tool_use', {
    rowsNew: a.totals.rowsNew,
    row: row1,
  });

  // Torn tail: the record must wait for its newline, then land once.
  writeFileSync(playFile, rec({ id: 'msg-2', ts: 1788318811436 }), { flag: 'a' });
  const torn = cli(['ingest', '--source', 'minimax', '--json', '--config', configFile, '--db', playDb], env);
  writeFileSync(playFile, '\n', { flag: 'a' });
  const b = cli(['ingest', '--source', 'minimax', '--json', '--config', configFile, '--db', playDb], env);
  check('M28-8 torn tail is retried and lands exactly once', torn.totals.rowsNew === 0 && b.totals.rowsNew === 1, {
    tornRows: torn.totals.rowsNew,
    rowsNew: b.totals.rowsNew,
  });

  const pdb2 = openDatabase(playDb);
  const dump = JSON.stringify(pdb2.prepare("SELECT * FROM usage_event WHERE source='minimax'").all());
  pdb2.close();
  check('M28-9 prompt text never reaches the store', !dump.includes(marker), { leaked: dump.includes(marker) });

  truncateSync(playFile, 20);
  const rotated = cli(['ingest', '--source', 'minimax', '--json', '--config', configFile, '--db', playDb], env);
  check('M28-10 shrunken file is reported as rotated', rotated.runs[0].rotatedFiles.length === 1, { rotatedFiles: rotated.runs[0].rotatedFiles });
} catch (error) {
  check('M28-7 temp copy ingests with cache folded into input', false, { error: String(error?.message ?? error) });
}

const failed = results.filter((r) => !r.pass);
process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, live: liveSummary, results }, null, 2)}\n`);
process.exit(failed.length === 0 ? 0 : 1);
