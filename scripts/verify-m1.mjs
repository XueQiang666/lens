#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promises as fs } from 'node:fs';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { loadConfig } from '../src/config.mjs';

const CLI_PATH = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const PREFIX_RE = /^\[(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2}):(\d{2})\.(\d{3})\]/;
const results = [];

function check(name, pass, evidence) {
  results.push({ name, pass: Boolean(pass), evidence });
}

function cli(args, env) {
  const result = spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
  if (result.status !== 0) {
    throw new Error(`cli ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return JSON.parse(result.stdout);
}

async function listLogs(rootDir) {
  const files = [];
  async function walk(dir) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      if (entry.isFile() && entry.name.toLowerCase().endsWith('.log')) files.push(full);
    }
  }
  await walk(rootDir);
  return files.sort();
}

function payloadOf(line, marker) {
  const markerIndex = line.indexOf(marker);
  if (markerIndex < 0) return null;
  const start = line.indexOf('{', markerIndex + marker.length);
  if (start < 0) return null;
  return JSON.parse(line.slice(start).trim());
}

// Independent recompute: does NOT import the adapter, so it can catch mapping bugs.
async function independentScan(logsDir) {
  const files = await listLogs(logsDir);
  const perEvent = new Map();
  const perDay = new Map();
  const perSession = new Map();
  const startIds = new Set();
  const endIds = new Set();
  let startLines = 0;
  let endLines = 0;
  let badLines = 0;

  for (const full of files) {
    const text = readFileSync(full, 'utf8');
    for (const line of text.split('\n')) {
      if (!line) continue;
      const isStart = line.includes('qua.start:');
      const isEnd = line.includes('qua.end:');
      if (!isStart && !isEnd) continue;
      let payload;
      try {
        payload = payloadOf(line, isEnd ? 'qua.end:' : 'qua.start:');
      } catch {
        if (isEnd) badLines += 1;
        continue;
      }
      if (!payload) {
        if (isEnd) badLines += 1;
        continue;
      }
      const messageId = payload.message_id || null;
      if (isStart) {
        startLines += 1;
        if (messageId) startIds.add(messageId);
        continue;
      }
      endLines += 1;
      if (messageId) endIds.add(messageId);
      if (!messageId || perEvent.has(messageId)) continue;

      const prefix = PREFIX_RE.exec(line);
      const localDay = prefix ? `${prefix[1]}-${prefix[2]}-${prefix[3]}` : null;
      const metrics = {
        session_id: payload.conversation_id || null,
        localDay,
        input_tokens: Number(payload.prompt_tokens),
        output_tokens: Number(payload.completion_tokens),
        total_tokens: Number(payload.total_tokens),
        ttft_ms: Number(payload.ttft_ms),
        duration_ms: Number(payload.total_cost_ms),
      };
      perEvent.set(messageId, metrics);

      if (localDay) {
        const day = perDay.get(localDay) ?? { requests: 0, input: 0, output: 0, total: 0, ttftSum: 0, durationSum: 0 };
        day.requests += 1;
        day.input += metrics.input_tokens;
        day.output += metrics.output_tokens;
        day.total += metrics.total_tokens;
        day.ttftSum += metrics.ttft_ms;
        day.durationSum += metrics.duration_ms;
        perDay.set(localDay, day);
      }
      if (metrics.session_id) {
        const session = perSession.get(metrics.session_id) ?? { requests: 0, total: 0 };
        session.requests += 1;
        session.total += metrics.total_tokens;
        perSession.set(metrics.session_id, session);
      }
    }
  }

  return {
    fileCount: files.length,
    startLines,
    endLines,
    badLines,
    startUniqueIds: startIds.size,
    endUniqueIds: endIds.size,
    missingEndIds: [...startIds].filter((id) => !endIds.has(id)).sort(),
    perEvent,
    perDay,
    perSession,
  };
}

function logLine(time, marker, payload) {
  return `[${time}] [Info] [pid=1] [ModelProvider]  [SseMonitor#x] ${marker} ${JSON.stringify(payload)}`;
}

function syntheticEnd(messageId, overrides = {}) {
  return {
    conversation_id: 'c1',
    conversation_request_id: 'r1',
    message_id: messageId,
    model: 'hy4flash-free',
    prompt_tokens: '1000',
    completion_tokens: '100',
    total_tokens: '1100',
    ttft_ms: '800',
    total_cost_ms: '4000',
    finish_flag: 'done',
    finish_reason: 'stop',
    ...overrides,
  };
}

async function partA() {
  const config = loadConfig();
  const logsDir = config.sources.workbuddy.logsDir;
  const scan = await independentScan(logsDir);

  if (scan.fileCount === 0) {
    check('M1-A real-source reconciliation', true, { skipped: true, reason: 'no WorkBuddy logs found on this machine', logsDir });
    return;
  }

  const home = mkdtempSync(join(tmpdir(), 'lens-verify-m1a-'));
  const dbPath = join(home, 'lens.db');
  const env = { LENS_HOME: home };
  try {
    cli(['init', '--json', '--db', dbPath], env);
    const first = cli(['ingest', '--source', 'workbuddy', '--json', '--db', dbPath], env);
    const run = first.runs[0];

    const db = openDatabase(dbPath);
    const rows = db
      .prepare("SELECT event_id, session_id, ts_local_day, input_tokens, output_tokens, total_tokens, ttft_ms, duration_ms FROM usage_event WHERE source = 'workbuddy'")
      .all();

    const mismatches = [];
    for (const row of rows) {
      const expected = scan.perEvent.get(row.event_id);
      if (!expected) {
        mismatches.push({ event_id: row.event_id, reason: 'not in independent scan' });
        continue;
      }
      for (const field of ['session_id', 'input_tokens', 'output_tokens', 'total_tokens', 'ttft_ms', 'duration_ms']) {
        if (row[field] !== expected[field]) mismatches.push({ event_id: row.event_id, field, db: row[field], expected: expected[field] });
      }
      if (row.ts_local_day !== expected.localDay) mismatches.push({ event_id: row.event_id, field: 'ts_local_day', db: row.ts_local_day, expected: expected.localDay });
    }

    const dbDays = db
      .prepare("SELECT ts_local_day, COUNT(*) requests, SUM(input_tokens) input, SUM(output_tokens) output, SUM(total_tokens) total, AVG(ttft_ms) avgTtft, AVG(duration_ms) avgDuration FROM usage_event WHERE source = 'workbuddy' GROUP BY ts_local_day")
      .all();
    const dayMismatches = [];
    for (const day of dbDays) {
      const expected = scan.perDay.get(day.ts_local_day);
      if (!expected) {
        dayMismatches.push({ day: day.ts_local_day, reason: 'not in independent scan' });
        continue;
      }
      if (day.requests !== expected.requests || day.input !== expected.input || day.output !== expected.output || day.total !== expected.total) {
        dayMismatches.push({ day: day.ts_local_day, db: day, expected });
      }
      if (Math.abs(day.avgTtft - expected.ttftSum / expected.requests) > 1e-6 || Math.abs(day.avgDuration - expected.durationSum / expected.requests) > 1e-6) {
        dayMismatches.push({ day: day.ts_local_day, reason: 'avg mismatch', db: day, expected });
      }
    }

    const dbSessions = db
      .prepare("SELECT session_id, COUNT(*) requests, SUM(total_tokens) total FROM usage_event WHERE source = 'workbuddy' GROUP BY session_id")
      .all();
    const sessionMismatches = [];
    for (const session of dbSessions) {
      const expected = scan.perSession.get(session.session_id);
      if (!expected || session.requests !== expected.requests || session.total !== expected.total) {
        sessionMismatches.push({ session: session.session_id, db: session, expected });
      }
    }

    const coverageGap = (run.coverage?.missingEndIds ?? []).slice().sort();
    const second = cli(['ingest', '--source', 'workbuddy', '--json', '--db', dbPath], env);
    closeDatabase(db);

    check(
      'M1-A1 ingested count == unique message_id count',
      rows.length === scan.perEvent.size && run.rowsNew === scan.perEvent.size,
      { dbRows: rows.length, independentUnique: scan.perEvent.size, rowsNew: run.rowsNew, endLines: scan.endLines, endUniqueIds: scan.endUniqueIds },
    );
    check('M1-A2 per-event field match (ttft/duration/input/output/total/session/day)', mismatches.length === 0, { mismatches: mismatches.slice(0, 20), checked: rows.length });
    check('M1-A3 per-day aggregation match', dayMismatches.length === 0 && dbDays.length === scan.perDay.size, { dayMismatches, dbDays: dbDays.length, independentDays: scan.perDay.size });
    check('M1-A4 per-session aggregation match', sessionMismatches.length === 0 && dbSessions.length === scan.perSession.size, { sessionMismatches, dbSessions: dbSessions.length, independentSessions: scan.perSession.size });
    check('M1-A5 second ingest adds zero rows', second.runs[0].rowsNew === 0, { second: second.runs[0].rowsNew });
    check('M1-A6 coverage gap reported (start ids without end)', JSON.stringify(coverageGap) === JSON.stringify(scan.missingEndIds), { ingestMissingEndIds: coverageGap, independentMissingEndIds: scan.missingEndIds, startUniqueIds: scan.startUniqueIds, endUniqueIds: scan.endUniqueIds });
    check('M1-A7 bad lines counted without abort', run.rowsBad === scan.badLines && !run.error, { rowsBad: run.rowsBad, independentBadLines: scan.badLines, error: run.error });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

async function partB() {
  const home = mkdtempSync(join(tmpdir(), 'lens-verify-m1b-'));
  const logsDir = join(home, 'logs');
  const rel = '2026-11-18/synthetic-workspace__x.log';
  const full = join(logsDir, rel);
  const dbPath = join(home, 'lens.db');
  const configPath = join(home, 'lens.config.json');
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(configPath, JSON.stringify({ sources: { workbuddy: { enabled: true, logsDir } } }), 'utf8');
  const env = { LENS_HOME: home };
  const args = ['ingest', '--source', 'workbuddy', '--json', '--db', dbPath, '--config', configPath];

  try {
    const lines = [
      logLine('2026/11/18 21:17:27.588', 'qua.start:', { conversation_id: 'c1', message_id: 'm1' }),
      logLine('2026/11/18 21:17:31.668', 'qua.end:', syntheticEnd('m1')),
      '[2026/11/18 21:18:00.000] [Info] [pid=1] [ModelProvider]  [SseMonitor#bad] qua.end: {"message_id":"bad", broken',
      logLine('2026/11/18 21:19:00.000', 'qua.start:', { conversation_id: 'c2', message_id: 'm2' }),
    ];
    writeFileSync(full, `${lines.join('\n')}\n`, 'utf8');

    cli(['init', '--json', '--db', dbPath, '--config', configPath], env);
    const first = cli(args, env).runs[0];
    check('M1-B1 first ingest: 1 new + 1 bad + coverage gap', first.rowsNew === 1 && first.rowsBad === 1 && JSON.stringify((first.coverage?.missingEndIds ?? []).sort()) === JSON.stringify(['m2']), { rowsNew: first.rowsNew, rowsBad: first.rowsBad, coverage: first.coverage });

    writeFileSync(full, `${logLine('2026/11/18 21:20:00.000', 'qua.end:', syntheticEnd('m3', { conversation_id: 'c3' }))}\n`, { flag: 'a' });
    const second = cli(args, env).runs[0];
    check('M1-B2 append one line -> 1 new row', second.rowsNew === 1, { rowsNew: second.rowsNew });

    const third = cli(args, env).runs[0];
    check('M1-B3 unchanged -> 0 new rows', third.rowsNew === 0, { rowsNew: third.rowsNew });

    const original = statSync(full).size;
    truncateSync(full, Math.floor(original / 2));
    const fourth = cli(args, env).runs[0];
    check('M1-B4 rotation purges old events and rescans', fourth.rowsRemoved >= 1 && (fourth.rotatedFiles ?? []).includes(rel), { rowsRemoved: fourth.rowsRemoved, rotatedFiles: fourth.rotatedFiles });

    const db = openDatabase(dbPath);
    const bodyColumns = db.prepare('PRAGMA table_info(usage_event)').all().map((row) => row.name);
    const forbidden = bodyColumns.filter((name) => /prompt_text|message_body|content|response_text|completion_text/i.test(name));
    const sample = db.prepare("SELECT raw_ref FROM usage_event WHERE source = 'workbuddy' LIMIT 5").all();
    closeDatabase(db);
    check('M1-B5 no message-body columns; raw_ref is file:line only', forbidden.length === 0 && sample.every((row) => /^[^:]+:\d+$/.test(row.raw_ref)), { forbidden, sample });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

await partA();
await partB();

const failed = results.filter((result) => !result.pass);
process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, results }, null, 2)}\n`);
process.exit(failed.length === 0 ? 0 : 1);
