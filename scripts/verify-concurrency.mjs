#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { listAdapters } from '../src/adapters/index.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI = join(ROOT, 'src', 'cli.mjs');
const ROWS = Number(process.env.LENS_CONCURRENCY_ROWS ?? 100000);
const home = mkdtempSync(join(tmpdir(), 'lens-concurrency-'));
const dbPath = join(home, 'lens.db');
const logsDir = join(home, 'logs');
const logFile = join(logsDir, '2026-11-20', 'race__demo.log');
const lockFile = `${dbPath}.ingest.lock`;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function run(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: ROOT,
      env: { ...process.env, LENS_HOME: home },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => { child.kill(); reject(new Error(`CLI timeout: ${args.join(' ')}`)); }, 120000);
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function parseJson(result) {
  try { return JSON.parse(result.stdout.trim()); } catch { return null; }
}

try {
  mkdirSync(dirname(logFile), { recursive: true });
  const lines = [];
  for (let index = 0; index < ROWS; index += 1) {
    const messageId = `race-${index}`;
    const payload = {
      conversation_id: 'race-conversation', conversation_request_id: `request-${index}`, message_id: messageId,
      model: 'hy4flash-free', prompt_tokens: '100', completion_tokens: '10', total_tokens: '110',
      ttft_ms: '10', total_cost_ms: '20', finish_flag: 'done', finish_reason: 'stop',
    };
    lines.push(`[2026/11/20 10:00:00.000] [Info] [pid=1] [ModelProvider] [SseMonitor#race] qua.end: ${JSON.stringify(payload)}`);
  }
  writeFileSync(logFile, `${lines.join('\n')}\n`, 'utf8');
  const sourceMtime = statSync(logFile).mtimeMs;
  const disabled = Object.fromEntries(listAdapters().filter((id) => id !== 'workbuddy').map((id) => [id, { enabled: false }]));
  writeFileSync(join(home, 'lens.config.json'), JSON.stringify({
    timezone: 'Asia/Shanghai',
    sources: { ...disabled, workbuddy: { enabled: true, logsDir } },
  }, null, 2), 'utf8');
  const init = spawnSync(process.execPath, [CLI, 'init', '--json', '--db', dbPath], {
    cwd: ROOT, env: { ...process.env, LENS_HOME: home }, encoding: 'utf8', windowsHide: true,
  });
  if (init.status !== 0) throw new Error(`init failed: ${init.stderr || init.stdout}`);

  const args = ['ingest', '--source', 'workbuddy', '--json', '--db', dbPath];
  const firstPromise = run(args);
  let observedLock = false;
  const lockDeadline = Date.now() + 10000;
  while (Date.now() < lockDeadline) {
    if (existsSync(lockFile)) { observedLock = true; break; }
    await wait(2);
  }
  if (!observedLock) throw new Error('first ingest did not expose its lock file');
  const secondPromise = run(args);
  const [first, second] = await Promise.all([firstPromise, secondPromise]);
  const firstJson = parseJson(first);
  const secondJson = parseJson(second);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  let counts;
  let integrity;
  try {
    counts = db.prepare("SELECT COUNT(*) AS rows, COUNT(DISTINCT event_id) AS uniqueEvents FROM usage_event WHERE source='workbuddy'").get();
    integrity = db.prepare('PRAGMA integrity_check').get().integrity_check;
  } finally {
    db.close();
  }
  const result = {
    ok: observedLock && first.code === 0 && second.code === 1
      && secondJson?.runs?.[0]?.error?.includes('another ingest is already running')
      && counts.rows === ROWS && counts.uniqueEvents === ROWS && integrity === 'ok'
      && !existsSync(lockFile) && statSync(logFile).mtimeMs === sourceMtime,
    rows: ROWS,
    observedLock,
    first: { code: first.code, rowsNew: firstJson?.runs?.[0]?.rowsNew ?? null, error: firstJson?.runs?.[0]?.error ?? null },
    second: { code: second.code, rowsNew: secondJson?.runs?.[0]?.rowsNew ?? null, error: secondJson?.runs?.[0]?.error ?? null },
    counts,
    integrity,
    lockReleased: !existsSync(lockFile),
    sourceMtimeUnchanged: statSync(logFile).mtimeMs === sourceMtime,
  };
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
