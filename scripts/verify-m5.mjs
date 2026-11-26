#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { RingBuffer } from '../src/realtime/ring-buffer.mjs';
import { createCollector } from '../src/realtime/collector.mjs';
import { createRealtimeServer } from '../src/realtime/server.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';

const CLI_PATH = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const AUTH_TOKEN = 'verify-m5-token-0123456789abcdef0123456789abcdef';
const results = [];
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function check(name, pass, evidence) {
  results.push({ name, pass: Boolean(pass), evidence });
}

function cli(args, env) {
  const result = spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
  if (result.status !== 0) throw new Error(`cli ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  return JSON.parse(result.stdout);
}

function logLine(time, messageId) {
  const payload = {
    conversation_id: 'c1', conversation_request_id: 'r1', message_id: messageId, model: 'hy4flash-free',
    prompt_tokens: '1000', completion_tokens: '100', total_tokens: '1100', ttft_ms: '800', total_cost_ms: '4000',
    finish_flag: 'done', finish_reason: 'stop',
  };
  return `[${time}] [Info] [pid=1] [ModelProvider]  [SseMonitor#x] qua.end: ${JSON.stringify(payload)}`;
}

function sseClient(port, lastEventId) {
  return new Promise((resolve, reject) => {
    const headers = { Authorization: `Bearer ${AUTH_TOKEN}` };
    if (lastEventId !== undefined) headers['Last-Event-ID'] = String(lastEventId);
    const req = http.get({ host: '127.0.0.1', port, path: '/events', headers }, (res) => {
      let buffer = '';
      const events = [];
      res.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        let idx;
        while ((idx = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const dataMatch = frame.match(/^data: (.+)$/m);
          const idMatch = frame.match(/^id: (\d+)$/m);
          if (dataMatch) {
            try {
              events.push({ seq: idMatch ? Number(idMatch[1]) : null, event: JSON.parse(dataMatch[1]) });
            } catch {
              // ignore non-data frames
            }
          }
        }
      });
      resolve({ events, close: () => req.destroy() });
    });
    req.on('error', reject);
  });
}

function getJson(port, path) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, headers: { Authorization: `Bearer ${AUTH_TOKEN}` } }, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve(JSON.parse(body)));
    }).on('error', reject);
  });
}

async function waitFor(predicate, timeoutMs = 4000, stepMs = 25) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return Date.now() - start;
    await wait(stepMs);
  }
  return -1;
}

const home = mkdtempSync(join(tmpdir(), 'lens-verify-m5-'));
const logsDir = join(home, 'logs');
const full = join(logsDir, '2026-11-18/proj__x.log');
const dbPath = join(home, 'lens.db');
mkdirSync(dirname(full), { recursive: true });
const dayStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()).replace(/-/g, '/');
writeFileSync(full, `${logLine(`${dayStr} 21:17:31.668`, 'm1')}\n`, 'utf8');

const config = {
  timezone: 'Asia/Shanghai',
  sources: {
    workbuddy: { enabled: true, logsDir },
    zcode: { enabled: true, dbPath: join(home, 'missing.sqlite') },
    qoder: { enabled: false },
    fixture: { enabled: false },
  },
};
const env = { LENS_HOME: home };

const ring = new RingBuffer(500);
const server = createRealtimeServer({ authToken: AUTH_TOKEN, dbPath, config, ring, port: 0 });
const collector = createCollector({ config, dbPath, ring, onEvents: (item) => server.broadcast(item), activeIntervalMs: 200, idleIntervalMs: 1000 });

try {
  cli(['init', '--json', '--db', dbPath], env);
  const port = await server.listen();
  collector.start();
  await waitFor(() => ring.lastSeq >= 1);

  // M5-1: append a request, measure time until it appears on a live SSE stream.
  const live = await sseClient(port, ring.lastSeq);
  const t0 = Date.now();
  writeFileSync(full, `${logLine(`${dayStr} 21:20:00.000`, 'm2')}\n`, { flag: 'a' });
  const elapsed = await waitFor(() => live.events.some((item) => item.event.event_id === 'm2'), 2500);
  const m2Frame = live.events.find((item) => item.event.event_id === 'm2');
  check('M5-1 new request reaches SSE within 2s', elapsed >= 0 && elapsed < 2000, { elapsedMs: elapsed, event: m2Frame?.event?.event_id });

  // M5-2: SSE event fields match the SQLite row.
  const db = openDatabase(dbPath);
  const m2Row = db.prepare("SELECT * FROM usage_event WHERE source='workbuddy' AND event_id='m2'").get();
  closeDatabase(db);
  const fieldMatch = m2Frame && m2Row && ['event_id', 'session_id', 'input_tokens', 'output_tokens', 'total_tokens', 'ttft_ms', 'duration_ms', 'token_quality', 'timing_quality'].every((f) => m2Frame.event[f] === m2Row[f]);
  check('M5-2 SSE event matches SQLite row', Boolean(fieldMatch), { sse: m2Frame?.event, db: m2Row ? { event_id: m2Row.event_id, input_tokens: m2Row.input_tokens, ttft_ms: m2Row.ttft_ms } : null });

  // M5-3: disconnect, produce events while away, reconnect with Last-Event-ID and replay.
  const lastSeqBeforeDisconnect = ring.lastSeq;
  live.close();
  await wait(100);
  writeFileSync(full, `${logLine(`${dayStr} 21:25:00.000`, 'm3')}\n`, { flag: 'a' });
  await waitFor(() => ring.lastSeq > lastSeqBeforeDisconnect);
  const resumed = await sseClient(port, lastSeqBeforeDisconnect);
  await waitFor(() => resumed.events.some((item) => item.event.event_id === 'm3'), 2000);
  const replayedIds = resumed.events.map((item) => item.event.event_id);
  check('M5-3 reconnect replays missed events without duplicates', replayedIds.includes('m3') && !replayedIds.includes('m1') && !replayedIds.includes('m2') && new Set(replayedIds).size === replayedIds.length, { lastSeqBeforeDisconnect, replayedIds });
  resumed.close();

  // M5-4: live today totals match CLI query for the same instant.
  const snapshot = await getJson(port, '/snapshot');
  const queryToday = cli(['query', '--range', 'today', '--source', 'workbuddy', '--json', '--db', dbPath], env);
  const snapWorkbuddy = snapshot.today.perSource.find((row) => row.source === 'workbuddy');
  check('M5-4 snapshot today totals match CLI query', snapWorkbuddy && snapWorkbuddy.requests === queryToday.aggregate.requests && snapWorkbuddy.total_tokens === queryToday.aggregate.total_tokens, { snapshot: snapWorkbuddy, cli: queryToday.aggregate });

  // M5-7: failing source isolated, workbuddy keeps ingesting, error recorded.
  const db2 = openDatabase(dbPath);
  const zcodeError = db2.prepare("SELECT error FROM ingest_run WHERE source='zcode' AND error IS NOT NULL LIMIT 1").get();
  const workbuddyCount = db2.prepare("SELECT COUNT(*) c FROM usage_event WHERE source='workbuddy'").get().c;
  closeDatabase(db2);
  check('M5-7 failing source isolated and recorded', Boolean(zcodeError) && workbuddyCount >= 3, { zcodeError: zcodeError?.error, workbuddyCount });

  // M5-6: stop and restart collector, resume from cursor without re-ingesting.
  collector.stop();
  const mtimeBeforeRestart = statSync(full).mtimeMs;
  const ring2 = new RingBuffer(500);
  const pushed2 = [];
  const collector2 = createCollector({ config, dbPath, ring: ring2, onEvents: (item) => pushed2.push(item), activeIntervalMs: 200, idleIntervalMs: 1000 });
  collector2.start();
  await wait(600);
  const mtimeAfterRestart = statSync(full).mtimeMs;
  const db3 = openDatabase(dbPath);
  const countAfterRestart = db3.prepare("SELECT COUNT(*) c FROM usage_event WHERE source='workbuddy'").get().c;
  closeDatabase(db3);
  check('M5-6 restart resumes from cursor without duplicates', pushed2.length === 0 && countAfterRestart === workbuddyCount, { pushedAfterRestart: pushed2.length, countAfterRestart, before: workbuddyCount });
  collector2.stop();

  // M5-5: during the idle restart window the collector only reads the source.
  check('M5-5 idle collector leaves source untouched', mtimeBeforeRestart === mtimeAfterRestart, { mtimeBeforeRestart, mtimeAfterRestart, idleIntervalMs: 1000, note: 'CPU occupancy not instrumented; idle polling backs off to 1s in this test' });
} finally {
  collector.stop();
  await server.close();
  rmSync(home, { recursive: true, force: true });
}

const failed = results.filter((result) => !result.pass);
process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, results }, null, 2)}\n`);
process.exit(failed.length === 0 ? 0 : 1);
