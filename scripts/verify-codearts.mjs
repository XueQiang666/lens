#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';

const CLI_PATH = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const results = [];

function check(name, pass, evidence) {
  results.push({ name, pass: Boolean(pass), evidence });
}

function cli(args, env) {
  const result = spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, ...env },
  });
  if (result.status !== 0) throw new Error(`cli ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  return JSON.parse(result.stdout);
}

function projectKey(value) {
  if (!value) return null;
  const trimmed = value.replace(/[\\/]+$/, '');
  return trimmed ? trimmed.replace(/\\/g, '-').replace(/\//g, '-').replace(/:/g, '-') : null;
}

function scanSource(rootDir) {
  const rows = new Map();
  const sessions = new Map();
  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name === 'history.jsonl') {
        files.push(full);
      }
    }
  }
  walk(rootDir);
  for (const file of files) {
    const meta = JSON.parse(readFileSync(join(dirname(file), 'meta.json'), 'utf8'));
    const sessionId = meta.session_id || dirname(file).split(/[\\/]/).pop();
    const cwd = meta.working_directory || null;
    const sum = sessions.get(sessionId) ?? { input: 0, output: 0, reasoning: 0, meta: meta };
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      if (record.role !== 'Assistant' || !record.token_usage) continue;
      const usage = record.token_usage;
      const input = Number(usage.prompt_tokens);
      const output = Number(usage.completion_tokens);
      if (!Number.isFinite(input) || !Number.isFinite(output)) continue;
      rows.set(record.id, {
        input,
        output,
        cacheRead: Number(usage.cached_tokens) || 0,
        reasoning: Number(usage.reasoning_tokens) || 0,
        model: record.model_ref?.model_id ?? null,
        provider: record.model_ref?.provider_id ?? 'codearts',
        sessionId,
        projectKey: projectKey(cwd),
        timestamp: new Date(record.timestamp).toISOString(),
      });
      sum.input += input;
      sum.output += output;
      sum.reasoning += Number(usage.reasoning_tokens) || 0;
    }
    sessions.set(sessionId, sum);
  }
  return { rows, sessions, files };
}

function mtimes(files) {
  return new Map(files.map((file) => [file, statSync(file).mtimeMs]));
}

function changedMtimes(before) {
  return [...before].filter(([file, mtime]) => !fs.existsSync(file) || statSync(file).mtimeMs !== mtime).map(([file]) => file);
}

const sessionsDir = join(homedir(), '.codearts', 'kernel', 'sessions');
let liveSummary = null;
if (!fs.existsSync(sessionsDir)) {
  check('CA-1 live CodeArts sessions are discovered and ingested', false, { sessionsDir, error: 'sessionsDir not found' });
} else {
  const home = mkdtempSync(join(tmpdir(), 'lens-verify-codearts-live-'));
  const dbPath = join(home, 'lens.db');
  try {
    const beforeScan = scanSource(sessionsDir);
    const beforeMtimes = mtimes(beforeScan.files);
    cli(['init', '--json', '--db', dbPath], { LENS_HOME: home });
    const first = cli(['ingest', '--source', 'codearts', '--json', '--db', dbPath], { LENS_HOME: home });
    const afterScan = scanSource(sessionsDir);
    const expected = new Map([...beforeScan.rows, ...afterScan.rows]);
    const second = cli(['ingest', '--source', 'codearts', '--json', '--db', dbPath], { LENS_HOME: home });
    const finalScan = scanSource(sessionsDir);
    for (const [id, row] of finalScan.rows) expected.set(id, row);

    const db = openDatabase(dbPath);
    try {
      const rows = db.prepare("SELECT event_id, session_id, project_key, model_raw, provider, input_tokens, output_tokens, cache_read_tokens, reasoning_tokens, total_tokens, token_quality, timing_quality, ts_utc FROM usage_event WHERE source='codearts'").all();
      const mismatches = [];
      for (const row of rows) {
        const source = expected.get(row.event_id);
        if (!source) {
          mismatches.push({ id: row.event_id, reason: 'not in source' });
          continue;
        }
        if (row.input_tokens !== source.input || row.output_tokens !== source.output
          || row.cache_read_tokens !== source.cacheRead || row.reasoning_tokens !== source.reasoning
          || row.total_tokens !== source.input + source.output || row.model_raw !== source.model
          || row.provider !== source.provider || row.session_id !== source.sessionId
          || row.project_key !== source.projectKey || row.ts_utc !== source.timestamp) {
          mismatches.push({ id: row.event_id, db: row, expected: source });
        }
      }
      const missing = [...expected.keys()].filter((id) => !rows.some((row) => row.event_id === id));
      const badCaliber = rows.filter((row) => row.total_tokens !== row.input_tokens + row.output_tokens
        || row.token_quality !== 'recorded' || row.timing_quality !== 'unknown'
        || row.cache_read_tokens > row.input_tokens || row.reasoning_tokens > row.output_tokens).length;

      const grouped = new Map();
      for (const row of rows) {
        const sum = grouped.get(row.session_id) ?? { input: 0, output: 0, reasoning: 0 };
        sum.input += row.input_tokens;
        sum.output += row.output_tokens;
        sum.reasoning += row.reasoning_tokens ?? 0;
        grouped.set(row.session_id, sum);
      }
      const metaMismatches = [];
      for (const [sessionId, sum] of grouped) {
        const source = finalScan.sessions.get(sessionId);
        if (!source || source.meta.input_tokens !== sum.input || source.meta.output_tokens !== sum.output || source.meta.reasoning_tokens !== sum.reasoning) {
          metaMismatches.push({ sessionId, db: sum, source: source?.meta ?? null });
        }
      }

      liveSummary = { files: finalScan.files.length, sessions: finalScan.sessions.size, requests: rows.length };
      check('CA-1 live CodeArts sessions are discovered and ingested', first.runs[0].filesScanned > 0 && rows.length > 0, {
        filesScanned: first.runs[0].filesScanned,
        rowsNew: first.totals.rowsNew,
        rows: rows.length,
      });
      check('CA-2 every stored request matches independent source replay', rows.length === expected.size && mismatches.length === 0 && missing.length === 0, {
        expected: expected.size,
        actual: rows.length,
        mismatches: mismatches.slice(0, 3),
        missing: missing.slice(0, 3),
      });
      check('CA-3 per-session sums match meta.json', metaMismatches.length === 0, { sessionsChecked: grouped.size, metaMismatches });
      check('CA-4 recorded caliber and subset invariants hold', badCaliber === 0, { badCaliber });
      check('CA-5 unchanged second ingest adds zero rows', second.totals.rowsNew === 0 && second.runs[0].rebuild === false, {
        rowsNew: second.totals.rowsNew,
        rebuild: second.runs[0].rebuild,
      });
    } finally {
      closeDatabase(db);
    }
    check('CA-6 ingest leaves source mtimes unchanged', changedMtimes(beforeMtimes).length === 0, { changed: changedMtimes(beforeMtimes) });
  } catch (error) {
    check('CA-1 live CodeArts sessions are discovered and ingested', false, { error: String(error?.message ?? error), sessionsDir });
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const home = mkdtempSync(join(tmpdir(), 'lens-verify-codearts-play-'));
try {
  const root = join(home, 'sessions', 'workspace', 'session-fixture');
  const history = join(root, 'history.jsonl');
  const dbPath = join(home, 'lens.db');
  const configPath = join(home, 'lens.config.json');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'meta.json'), JSON.stringify({ session_id: 'session-fixture', working_directory: 'D:\\workspace\\lens' }), 'utf8');
  writeFileSync(configPath, JSON.stringify({ sources: { codearts: { enabled: true, sessionsDir: join(home, 'sessions') } } }), 'utf8');
  const marker = 'codearts-verify-secret';
  const rec = (id, ts) => JSON.stringify({
    id,
    role: 'Assistant',
    content: [{ type: 'text', text: marker }],
    timestamp: ts,
    model_ref: { provider_id: 'inferhub-provider', model_id: 'glm-5.3-flash' },
    token_usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, reasoning_tokens: 5, cached_tokens: 80 },
    finish_reason: 'tool_calls',
    agent: 'CLI Agent',
  });
  const args = ['ingest', '--source', 'codearts', '--json', '--db', dbPath, '--config', configPath];
  const env = { LENS_HOME: home };
  writeFileSync(history, `${rec('msg-1', '2026-11-24T10:00:00.000Z')}\n`, 'utf8');
  const first = cli(args, env);
  let db = openDatabase(dbPath);
  let row = db.prepare("SELECT input_tokens, output_tokens, cache_read_tokens, reasoning_tokens, total_tokens, stop_reason FROM usage_event WHERE source='codearts'").get();
  closeDatabase(db);
  check('CA-7 fixture ingests real usage and normalizes stop reason', first.totals.rowsNew === 1 && row?.total_tokens === 120 && row?.stop_reason === 'tool_use', { rowsNew: first.totals.rowsNew, row });

  writeFileSync(history, rec('msg-2', '2026-11-24T10:01:00.000Z'), { flag: 'a' });
  const torn = cli(args, env);
  writeFileSync(history, '\n', { flag: 'a' });
  const completed = cli(args, env);
  check('CA-8 torn tail is retried and lands exactly once', torn.totals.rowsNew === 0 && completed.totals.rowsNew === 1, { tornRows: torn.totals.rowsNew, completedRows: completed.totals.rowsNew });

  db = openDatabase(dbPath);
  const dump = JSON.stringify(db.prepare("SELECT * FROM usage_event WHERE source='codearts'").all());
  closeDatabase(db);
  check('CA-9 prompt text never reaches the store', !dump.includes(marker), { leaked: dump.includes(marker) });

  writeFileSync(history, `${rec('msg-3', '2026-11-24T10:02:00.000Z')}\n`, 'utf8');
  const rotated = cli(args, env);
  db = openDatabase(dbPath);
  const ids = db.prepare("SELECT event_id FROM usage_event WHERE source='codearts' ORDER BY event_id").all().map((r) => r.event_id);
  closeDatabase(db);
  check('CA-10 rotation purges old raw_ref rows and keeps only the new file', rotated.runs[0].rotatedFiles.length === 1 && rotated.runs[0].rowsRemoved === 2 && ids.length === 1 && ids[0] === 'msg-3', {
    rotatedFiles: rotated.runs[0].rotatedFiles,
    rowsRemoved: rotated.runs[0].rowsRemoved,
    ids,
  });
} catch (error) {
  check('CA-7 fixture ingests real usage and normalizes stop reason', false, { error: String(error?.message ?? error) });
} finally {
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

const failed = results.filter((result) => !result.pass);
process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, live: liveSummary, results }, null, 2)}\n`);
process.exit(failed.length === 0 ? 0 : 1);
