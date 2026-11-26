#!/usr/bin/env node
// M15 acceptance: serve idle/active CPU + RSS instrumentation.
//
// Spawns a real `lens serve` on an ephemeral port against a temp database and
// a temp WorkBuddy log root (every other source disabled), then samples
// /api/perf twice per phase. CPU% = Δ(user+system)µs / Δwallµs × 100, i.e.
// percent of ONE core (can exceed 100 on multicore bursts). Thresholds below
// are the M5 promise (idle < 1% of a core) plus sane memory caps; the active
// phase appends real qua.enqueue/start/end triples so the collector ingests
// continuously. All counts are cross-checked against the temp SQLite file
// with an independent read-only connection.
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { listAdapters } from '../src/adapters/index.mjs';
import { readServeAuth } from '../src/realtime/auth-token.mjs';

const CLI_PATH = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const IDLE_CPU_MAX_PCT = 1;      // M5 promise: idle polling < 1% of one core
const IDLE_RSS_MAX_MB = 150;
const ACTIVE_CPU_MAX_PCT = 60;   // sanity cap, not a target
const ACTIVE_RSS_MAX_MB = 200;
const RSS_GROWTH_MAX_MB = 100;
const IDLE_WINDOW_MS = 10_000;   // > idle-interval (5s) so ≥1 real tick lands inside
const ACTIVE_WINDOW_MS = 7_000;
const SETTLE_WINDOW_MS = 8_000;  // > active(1s) + idle(5s) backoff chain

const results = [];
function check(name, pass, evidence) {
  results.push({ name, pass: Boolean(pass), evidence });
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const mb = (bytes) => bytes / (1024 * 1024);

let authToken = null;

async function perf(port) {
  const res = await fetch(`http://127.0.0.1:${port}/api/perf`, { headers: { Authorization: `Bearer ${authToken}` } });
  if (!res.ok) throw new Error(`/api/perf HTTP ${res.status}`);
  return res.json();
}

function cpuPct(a, b) {
  const cpuUs = (b.cpu_user_us + b.cpu_system_us) - (a.cpu_user_us + a.cpu_system_us);
  const wallUs = (b.timestamp_ms - a.timestamp_ms) * 1000;
  return (cpuUs / wallUs) * 100;
}

function quaLine(marker, payload) {
  const now = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const stamp = `${now.getFullYear()}/${pad(now.getMonth() + 1)}/${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}.${pad(now.getMilliseconds(), 3)}`;
  return `[${stamp}] [Info] [pid=1] [ModelProvider]  [SseMonitor#m15] ${marker} ${JSON.stringify(payload)}`;
}

function requestTriple(id) {
  const ids = { conversation_id: 'perf-c1', conversation_request_id: `r-${id}`, message_id: id };
  const end = {
    ...ids,
    model: 'hy4flash-free',
    agent_name: 'cli',
    scene: 'craft',
    prompt_tokens: '1000',
    completion_tokens: '100',
    total_tokens: '1100',
    ttft_ms: '800',
    total_cost_ms: '4000',
    sse_connect_cost_ms: '700',
    text_first_cost_ms: '100',
    think_first_cost_ms: '2',
    text_total_tokens: '80',
    think_total_tokens: '20',
    finish_flag: 'done',
    finish_reason: 'stop',
  };
  return [quaLine('qua.enqueue:', ids), quaLine('qua.start:', ids), quaLine('qua.end:', end)].join('\n') + '\n';
}

function startServe({ configPath, dbPath, env }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, 'serve', '--config', configPath, '--db', dbPath, '--port', '0', '--json'], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`serve startup timeout: ${stderr || stdout}`));
    }, 20_000);
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      try {
        // The hello banner is pretty-printed JSON; parse the whole buffer.
        const hello = JSON.parse(stdout.trim());
        if (hello?.ok && hello.port) {
          clearTimeout(timer);
          resolve({ child, port: hello.port });
        }
      } catch { /* wait for the complete banner */ }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`serve exited early (${code}): ${stderr || stdout}`));
    });
  });
}

const tmp = mkdtempSync(join(tmpdir(), 'lens-m15-'));
const logsDir = join(tmp, 'logs');
const logFile = join(logsDir, '2026-11-20', 'perf-probe__m15.log');
const dbPath = join(tmp, 'lens.db');
const configPath = join(tmp, 'lens.config.json');
mkdirSync(join(logsDir, '2026-11-20'), { recursive: true });
writeFileSync(logFile, '', 'utf8');

const disabled = Object.fromEntries(listAdapters().filter((id) => id !== 'workbuddy').map((id) => [id, { enabled: false }]));
writeFileSync(configPath, JSON.stringify({ timezone: 'Asia/Shanghai', sources: { ...disabled, workbuddy: { enabled: true, logsDir } } }, null, 2), 'utf8');

let serve = null;
try {
  serve = await startServe({ configPath, dbPath, env: { LENS_HOME: tmp } });
  const { port } = serve;
  authToken = readServeAuth(tmp, { port })?.token;
  if (!authToken) throw new Error('serve auth credential missing');
  await sleep(2000); // let the first discovery tick settle

  // M15-1: endpoint contract + collector attached.
  const p0 = await perf(port);
  const numericKeys = ['cpu_user_us', 'cpu_system_us', 'rss_bytes', 'heap_used_bytes', 'uptime_s', 'timestamp_ms', 'cores'];
  const contractOk = numericKeys.every((k) => typeof p0[k] === 'number' && p0[k] >= 0)
    && p0.rss_bytes > 0 && p0.cores >= 1
    && p0.collector && typeof p0.collector.ticks === 'number' && p0.collector.ticks >= 1;
  check('M15-1 /api/perf contract (cpu/memory/uptime/timestamp/cores/collector)', contractOk, { sample: p0 });

  // M15-2: idle CPU — no appends, ≥1 real idle tick inside the window.
  const idleA = await perf(port);
  const idleWallStart = Date.now();
  await sleep(IDLE_WINDOW_MS);
  const idleB = await perf(port);
  const idleWallMs = Date.now() - idleWallStart;
  const idleCpu = cpuPct(idleA, idleB);
  const idleTicks = idleB.collector.ticks - idleA.collector.ticks;
  check('M15-2 idle CPU < 1% of one core (M5 promise)', idleCpu < IDLE_CPU_MAX_PCT && idleTicks >= 1, {
    idleCpuPct: Number(idleCpu.toFixed(4)), thresholdPct: IDLE_CPU_MAX_PCT, windowMs: idleWallMs, idleTicks,
  });

  // M15-3: idle RSS cap.
  check('M15-3 idle RSS within cap', mb(idleB.rss_bytes) < IDLE_RSS_MAX_MB, {
    idleRssMb: Number(mb(idleB.rss_bytes).toFixed(1)), capMb: IDLE_RSS_MAX_MB, heapUsedMb: Number(mb(idleB.heap_used_bytes).toFixed(1)),
  });

  // M15-4: active phase — append 1 request triple every 200ms while sampling.
  const activeA = await perf(port);
  const activeWallStart = Date.now();
  let appended = 0;
  while (Date.now() - activeWallStart < ACTIVE_WINDOW_MS) {
    appendFileSync(logFile, requestTriple(`m15-${appended}`), 'utf8');
    appended += 1;
    await sleep(200);
  }
  await sleep(1500); // let the last active tick drain the tail
  const activeB = await perf(port);
  const activeCpu = cpuPct(activeA, activeB);
  const activeTicks = activeB.collector.ticks - activeA.collector.ticks;
  const query = await (await fetch(`http://127.0.0.1:${port}/api/query?source=workbuddy&rows=0`, { headers: { Authorization: `Bearer ${authToken}` } })).json();
  const roDb = new DatabaseSync(dbPath, { readOnly: true });
  const dbCount = roDb.prepare("SELECT COUNT(*) c FROM usage_event WHERE source='workbuddy'").get().c;
  const integrity = roDb.prepare('PRAGMA integrity_check').get();
  roDb.close();
  check('M15-4 active ingestion keeps up and CPU stays sane', activeCpu < ACTIVE_CPU_MAX_PCT && query.aggregate.requests === appended && dbCount === appended && activeTicks >= 1, {
    activeCpuPct: Number(activeCpu.toFixed(4)), capPct: ACTIVE_CPU_MAX_PCT, appended, apiRequests: query.aggregate.requests, dbRows: dbCount, activeTicks,
  });

  // M15-5: active RSS cap + bounded growth over idle.
  const growthMb = mb(activeB.rss_bytes) - mb(idleB.rss_bytes);
  check('M15-5 active RSS within cap and growth bounded', mb(activeB.rss_bytes) < ACTIVE_RSS_MAX_MB && growthMb < RSS_GROWTH_MAX_MB, {
    activeRssMb: Number(mb(activeB.rss_bytes).toFixed(1)), capMb: ACTIVE_RSS_MAX_MB, growthMb: Number(growthMb.toFixed(1)), growthCapMb: RSS_GROWTH_MAX_MB,
  });

  // M15-6: sampling math sanity — server timestamp delta tracks client wall clock.
  const driftMs = Math.abs((activeB.timestamp_ms - activeA.timestamp_ms) - (Date.now() - activeWallStart));
  const monotonic = activeB.cpu_user_us + activeB.cpu_system_us >= activeA.cpu_user_us + activeA.cpu_system_us;
  check('M15-6 perf timestamps track wall clock and cpu is monotonic', driftMs < 2500 && monotonic, {
    serverWindowMs: activeB.timestamp_ms - activeA.timestamp_ms, clientWindowMs: Date.now() - activeWallStart, driftMs,
  });

  // M15-7: back to idle after appends stop (backoff restores the idle promise).
  await sleep(SETTLE_WINDOW_MS);
  const settled = await perf(port);
  const settleA = settled;
  await sleep(IDLE_WINDOW_MS);
  const settleB = await perf(port);
  const settleCpu = cpuPct(settleA, settleB);
  check('M15-7 collector backs off to idle and CPU returns under threshold', settled.collector.lastNew === 0 && settleCpu < IDLE_CPU_MAX_PCT, {
    lastNew: settled.collector.lastNew, settleCpuPct: Number(settleCpu.toFixed(4)), thresholdPct: IDLE_CPU_MAX_PCT,
  });

  // M15-8: data intact after the perf run (independent read-only connection).
  check('M15-8 temp db integrity ok with all appended rows persisted', integrity.integrity_check === 'ok' && dbCount === appended, {
    integrity: integrity.integrity_check, dbRows: dbCount, appended,
  });
} finally {
  if (serve) {
    serve.child.kill();
    await new Promise((resolve) => serve.child.on('exit', resolve));
    await sleep(500); // Windows releases SQLite file handles slightly after process exit
  }
  try {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  } catch (error) {
    process.stderr.write(`cleanup warning: ${error.message}\n`);
  }
}

const failed = results.filter((r) => !r.pass);
process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, results }, null, 2)}\n`);
process.exit(failed.length === 0 ? 0 : 1);