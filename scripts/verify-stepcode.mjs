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

function statusOf(reason) {
  if (!reason) return 'completed';
  if (['error', 'failed', 'failure'].includes(reason)) return 'error';
  if (['aborted', 'cancelled', 'canceled'].includes(reason)) return 'cancelled';
  if (['interrupt', 'interrupted'].includes(reason)) return 'interrupt';
  return 'completed';
}

const STOP_ALIASES = { toolUse: 'tool_use', stop: 'end_turn', tool_calls: 'tool_use', 'tool-calls': 'tool_use' };

// Independent replay: re-read every session file without using the adapter.
// A record is keyed by its responseId; the header supplies session id and cwd.
function scanSource(rootDir) {
  const rows = new Map();
  const sessions = new Map();
  const files = [];
  let sourceTotalMismatch = 0;
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        files.push(full);
      }
    }
  }
  walk(rootDir);
  for (const file of files) {
    let sessionId = null;
    let cwd = null;
    let lineNo = 0;
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      lineNo += 1;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      if (record.type === 'session') {
        if (!sessionId) {
          sessionId = typeof record.id === 'string' ? record.id : null;
          cwd = typeof record.cwd === 'string' ? record.cwd : null;
        }
        continue;
      }
      const message = record.message;
      const usage = message?.usage;
      if (record.type !== 'message' || message?.role !== 'assistant' || !usage) continue;
      const input = Number(usage.input);
      const output = Number(usage.output);
      if (!Number.isFinite(input) || !Number.isFinite(output)) continue;
      const cacheRead = Number(usage.cacheRead) || 0;
      const cacheWrite = Number(usage.cacheWrite) || 0;
      // A provider error (429) can be logged with a usage block that omits
      // `reasoning` entirely. Coercing that to 0 would assert "recorded zero",
      // while the store keeps NULL for "not reported" (same caliber as
      // codearts). Replay the absence instead of inventing a value.
      const reasoning = usage.reasoning === undefined || usage.reasoning === null || !Number.isFinite(Number(usage.reasoning))
        ? null
        : Number(usage.reasoning);
      if (Number(usage.totalTokens) !== input + output + cacheRead + cacheWrite) sourceTotalMismatch += 1;
      const eventId = typeof message.responseId === 'string' && message.responseId
        ? message.responseId
        : `${sessionId ?? file}:${record.id ?? lineNo}`;
      const row = {
        input: input + cacheRead + cacheWrite,
        output,
        cacheRead,
        cacheWrite,
        reasoning,
        total: input + output + cacheRead + cacheWrite,
        model: message.model ?? null,
        provider: message.provider ?? null,
        sessionId,
        projectKey: projectKey(cwd),
        timestamp: new Date(record.timestamp).toISOString(),
        status: statusOf(message.stopReason),
        stopReason: message.stopReason ? (STOP_ALIASES[message.stopReason] ?? message.stopReason) : null,
      };
      rows.set(eventId, row);
      const sum = sessions.get(sessionId) ?? { input: 0, output: 0, reasoning: 0 };
      sum.input += row.input;
      sum.output += row.output;
      sum.reasoning += row.reasoning ?? 0;
      sessions.set(sessionId, sum);
    }
  }
  return { rows, sessions, files, sourceTotalMismatch };
}

function mtimes(files) {
  return new Map(files.map((file) => [file, statSync(file).mtimeMs]));
}

function changedMtimes(before) {
  return [...before].filter(([file, mtime]) => !fs.existsSync(file) || statSync(file).mtimeMs !== mtime).map(([file]) => file);
}

const sessionsDir = join(homedir(), '.stepcode', 'agent', 'sessions');
let liveSummary = null;
if (!fs.existsSync(sessionsDir)) {
  check('SC-1 live Step Code sessions are discovered and ingested', false, { sessionsDir, error: 'sessionsDir not found' });
} else {
  const home = mkdtempSync(join(tmpdir(), 'lens-verify-stepcode-live-'));
  const dbPath = join(home, 'lens.db');
  try {
    const beforeScan = scanSource(sessionsDir);
    const beforeMtimes = mtimes(beforeScan.files);
    cli(['init', '--json', '--db', dbPath], { LENS_HOME: home });
    const first = cli(['ingest', '--source', 'stepcode', '--json', '--db', dbPath], { LENS_HOME: home });
    const afterScan = scanSource(sessionsDir);
    const expected = new Map([...beforeScan.rows, ...afterScan.rows]);
    const second = cli(['ingest', '--source', 'stepcode', '--json', '--db', dbPath], { LENS_HOME: home });
    const finalScan = scanSource(sessionsDir);
    for (const [id, row] of finalScan.rows) expected.set(id, row);

    const db = openDatabase(dbPath);
    try {
      const rows = db.prepare("SELECT event_id, session_id, project_key, model_raw, provider, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, total_tokens, token_quality, timing_quality, ts_utc, status, stop_reason FROM usage_event WHERE source='stepcode'").all();
      const mismatches = [];
      for (const row of rows) {
        const source = expected.get(row.event_id);
        if (!source) {
          mismatches.push({ id: row.event_id, reason: 'not in source' });
          continue;
        }
        if (row.input_tokens !== source.input || row.output_tokens !== source.output
          || row.cache_read_tokens !== source.cacheRead || row.cache_write_tokens !== source.cacheWrite
          || row.reasoning_tokens !== source.reasoning || row.total_tokens !== source.total
          || row.model_raw !== source.model || row.provider !== source.provider
          || row.session_id !== source.sessionId || row.project_key !== source.projectKey
          || row.ts_utc !== source.timestamp || row.status !== source.status || row.stop_reason !== source.stopReason) {
          mismatches.push({ id: row.event_id, db: row, expected: source });
        }
      }
      const missing = [...expected.keys()].filter((id) => !rows.some((row) => row.event_id === id));
      const badCaliber = rows.filter((row) => row.total_tokens !== row.input_tokens + row.output_tokens
        || row.token_quality !== 'recorded' || row.timing_quality !== 'unknown'
        || (row.cache_read_tokens ?? 0) + (row.cache_write_tokens ?? 0) > row.input_tokens
        || (row.reasoning_tokens ?? 0) > row.output_tokens).length;

      const grouped = new Map();
      for (const row of rows) {
        const sum = grouped.get(row.session_id) ?? { input: 0, output: 0, reasoning: 0 };
        sum.input += row.input_tokens;
        sum.output += row.output_tokens;
        sum.reasoning += row.reasoning_tokens ?? 0;
        grouped.set(row.session_id, sum);
      }
      const sessionMismatches = [];
      for (const [sessionId, sum] of grouped) {
        const source = finalScan.sessions.get(sessionId);
        if (!source || source.input !== sum.input || source.output !== sum.output || source.reasoning !== sum.reasoning) {
          sessionMismatches.push({ sessionId, db: sum, source: source ?? null });
        }
      }

      liveSummary = { files: finalScan.files.length, sessions: finalScan.sessions.size, requests: rows.length };
      check('SC-1 live Step Code sessions are discovered and ingested', first.runs[0].filesScanned > 0 && rows.length > 0, {
        filesScanned: first.runs[0].filesScanned,
        rowsNew: first.totals.rowsNew,
        rows: rows.length,
      });
      check('SC-2 every stored request matches independent source replay', rows.length === expected.size && mismatches.length === 0 && missing.length === 0, {
        expected: expected.size,
        actual: rows.length,
        mismatches: mismatches.slice(0, 3),
        missing: missing.slice(0, 3),
      });
      check('SC-3 per-session sums match the independent replay', sessionMismatches.length === 0, { sessionsChecked: grouped.size, sessionMismatches });
      check('SC-4 recorded caliber and subset invariants hold', badCaliber === 0 && finalScan.sourceTotalMismatch === 0, {
        badCaliber,
        sourceTotalMismatch: finalScan.sourceTotalMismatch,
      });
      check('SC-5 unchanged second ingest adds zero rows', second.totals.rowsNew === 0 && second.runs[0].rebuild === false, {
        rowsNew: second.totals.rowsNew,
        rebuild: second.runs[0].rebuild,
      });
    } finally {
      closeDatabase(db);
    }
    check('SC-6 ingest leaves source mtimes unchanged', changedMtimes(beforeMtimes).length === 0, { changed: changedMtimes(beforeMtimes) });
  } catch (error) {
    check('SC-1 live Step Code sessions are discovered and ingested', false, { error: String(error?.message ?? error), sessionsDir });
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const home = mkdtempSync(join(tmpdir(), 'lens-verify-stepcode-play-'));
try {
  const sessionId = '01a23570-a22a-7dac-9d5c-9757efe91ad7';
  const sessionsRoot = join(home, 'sessions');
  const rel = `--C--w--/2026-12-02T06-28-23-722Z_${sessionId}.jsonl`;
  const file = join(sessionsRoot, rel);
  const dbPath = join(home, 'lens.db');
  const configPath = join(home, 'lens.config.json');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(configPath, JSON.stringify({ sources: { stepcode: { enabled: true, sessionsDir: sessionsRoot } } }), 'utf8');
  const marker = 'stepcode-verify-secret';
  const header = JSON.stringify({ type: 'session', version: 3, id: sessionId, timestamp: '2026-12-02T06:28:23.722Z', cwd: 'C:\\w' });
  const rec = (id, ts) => JSON.stringify({
    type: 'message',
    id,
    parentId: 'p',
    timestamp: ts,
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: marker }],
      api: 'openai-completions',
      provider: 'step-api',
      model: 'step-5',
      usage: { input: 100, output: 20, cacheRead: 80, cacheWrite: 0, reasoning: 5, totalTokens: 200, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'toolUse',
      timestamp: Date.parse(ts),
      responseId: `resp-${id}`,
    },
  });
  const args = ['ingest', '--source', 'stepcode', '--json', '--db', dbPath, '--config', configPath];
  const env = { LENS_HOME: home };
  writeFileSync(file, `${header}\n${rec('msg-1', '2026-12-02T10:00:00.000Z')}\n`, 'utf8');
  const first = cli(args, env);
  let db = openDatabase(dbPath);
  let row = db.prepare("SELECT input_tokens, output_tokens, cache_read_tokens, reasoning_tokens, total_tokens, project_key, stop_reason, status FROM usage_event WHERE source='stepcode'").get();
  closeDatabase(db);
  check('SC-7 fixture ingests real usage, folds cache and normalizes stop reason', first.totals.rowsNew === 1 && row?.input_tokens === 180
    && row?.total_tokens === 200 && row?.cache_read_tokens === 80 && row?.project_key === 'C--w'
    && row?.stop_reason === 'tool_use' && row?.status === 'completed', { rowsNew: first.totals.rowsNew, row });

  writeFileSync(file, rec('msg-2', '2026-12-02T10:01:00.000Z'), { flag: 'a' });
  const torn = cli(args, env);
  writeFileSync(file, '\n', { flag: 'a' });
  const completed = cli(args, env);
  check('SC-8 torn tail is retried and lands exactly once', torn.totals.rowsNew === 0 && completed.totals.rowsNew === 1, {
    tornRows: torn.totals.rowsNew,
    completedRows: completed.totals.rowsNew,
  });

  db = openDatabase(dbPath);
  const dump = JSON.stringify(db.prepare("SELECT * FROM usage_event WHERE source='stepcode'").all());
  closeDatabase(db);
  check('SC-9 prompt text never reaches the store', !dump.includes(marker), { leaked: dump.includes(marker) });

  writeFileSync(file, `${header}\n${rec('msg-3', '2026-12-02T10:02:00.000Z')}\n`, 'utf8');
  const rotated = cli(args, env);
  db = openDatabase(dbPath);
  const ids = db.prepare("SELECT event_id FROM usage_event WHERE source='stepcode' ORDER BY event_id").all().map((r) => r.event_id);
  closeDatabase(db);
  check('SC-10 rotation purges old raw_ref rows and keeps only the new file', rotated.runs[0].rotatedFiles.length === 1
    && rotated.runs[0].rowsRemoved === 2 && ids.length === 1 && ids[0] === 'resp-msg-3', {
    rotatedFiles: rotated.runs[0].rotatedFiles,
    rowsRemoved: rotated.runs[0].rowsRemoved,
    ids,
  });
} catch (error) {
  check('SC-7 fixture ingests real usage, folds cache and normalizes stop reason', false, { error: String(error?.message ?? error) });
} finally {
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

const failed = results.filter((result) => !result.pass);
process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, live: liveSummary, results }, null, 2)}\n`);
process.exit(failed.length === 0 ? 0 : 1);
