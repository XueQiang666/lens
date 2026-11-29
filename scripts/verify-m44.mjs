#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { RingBuffer } from '../src/realtime/ring-buffer.mjs';
import { createRealtimeServer } from '../src/realtime/server.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { inspectBackup } from '../src/store/restore.mjs';
import { TEST_AUTH_TOKEN, authHeaders } from '../test/helpers.mjs';

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const home = mkdtempSync(join(tmpdir(), 'lens-verify-m44-'));
const dbPath = join(home, 'lens.db');
const env = { ...process.env, LENS_HOME: home, LENS_CONFIG: join(home, 'lens.config.json') };
const results = [];
let serve = null;

function check(name, pass, evidence = {}) {
  results.push({ name, pass: Boolean(pass), evidence });
}

function cli(args) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024 });
}

function json(args) {
  const run = cli(args);
  assert.equal(run.status, 0, run.stderr || run.stdout);
  return JSON.parse(run.stdout);
}

function request(port, path, { method = 'GET', body = null } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === null ? null : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port, path, method,
      headers: { ...authHeaders(TEST_AUTH_TOKEN), ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) },
    }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: text }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

async function stopServe() {
  if (!serve || serve.exitCode !== null) return;
  serve.kill('SIGTERM');
  await Promise.race([
    new Promise((resolve) => serve.once('exit', resolve)),
    new Promise((resolve) => setTimeout(resolve, 3000)),
  ]);
  serve = null;
}

try {
  writeFileSync(env.LENS_CONFIG, JSON.stringify({ dataDir: home, timezone: 'Asia/Shanghai', sources: { fixture: { enabled: true } } }));
  json(['init', '--json', '--db', dbPath]);
  json(['ingest', '--source', 'fixture', '--json', '--db', dbPath]);
  const backup = json(['backup', '--json', '--db', dbPath]);
  const inspected = await inspectBackup({ backupPath: backup.path });
  check('M44-1 snapshot is self-contained and passes full integrity', backup.integrity === 'ok'
    && inspected.summary.counts.usage_event === 10, { rows: inspected.summary.counts.usage_event });

  const db = openDatabase(dbPath);
  insertEvents(db, [{ source: 'fixture', event_id: 'after-snapshot', ts_utc: '2026-11-27T00:00:00.000Z', input_tokens: 1, output_tokens: 1 }], { timezone: 'Asia/Shanghai' });
  closeDatabase(db);
  const dry = json(['backup', 'restore', '--from', backup.path, '--db', dbPath, '--json']);
  check('M44-2 dry-run reports source and target without writing', dry.applied === false
    && dry.backup.summary.counts.usage_event === 10 && dry.current.summary.counts.usage_event === 11);

  serve = spawn(process.execPath, [CLI, 'serve', '--port', '0', '--json'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let port = null;
  serve.stdout.on('data', (chunk) => { stdout += chunk; });
  for (let i = 0; i < 100 && port === null; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    const match = stdout.match(/"port":\s*(\d+)/);
    if (match) port = Number(match[1]);
  }
  assert.ok(port, 'serve did not start');
  const blocked = cli(['backup', 'restore', '--from', backup.path, '--db', dbPath, '--apply', '--json']);
  check('M44-3 apply refuses while Lens serve is online', blocked.status !== 0
    && /serve_running|stop lens serve/.test(`${blocked.stderr}${blocked.stdout}`));
  await stopServe();

  const applied = json(['backup', 'restore', '--from', backup.path, '--db', dbPath, '--apply', '--json']);
  const restored = openDatabase(dbPath, { readOnly: true });
  const rows = restored.prepare('SELECT COUNT(*) AS n FROM usage_event').get().n;
  const extra = restored.prepare("SELECT COUNT(*) AS n FROM usage_event WHERE event_id='after-snapshot'").get().n;
  restored.close();
  check('M44-4 apply restores exact counts and keeps a safety snapshot', applied.applied === true
    && applied.verified === true && rows === 10 && extra === 0 && existsSync(applied.safetyBackup), { rows, safetyBackup: applied.safetyBackup });

  const corrupt = join(home, 'backups', 'lens-2026-11-29-214830.db');
  writeFileSync(corrupt, 'not sqlite');
  const bad = cli(['backup', 'restore', '--from', corrupt, '--db', dbPath, '--apply', '--json']);
  check('M44-5 corrupt snapshots are rejected before any write', bad.status !== 0
    && /backup_integrity_failed|integrity check failed/.test(`${bad.stderr}${bad.stderr}${bad.stdout}`));

  const future = join(home, 'backups', 'lens-2026-11-29-214831.db');
  const fdb = openDatabase(future);
  fdb.prepare('INSERT INTO schema_version(version, name, applied_at) VALUES (999, ?, ?)').run('future', '2026-11-27T00:00:00.000Z');
  closeDatabase(fdb);
  const newer = cli(['backup', 'restore', '--from', future, '--db', dbPath, '--apply', '--json']);
  check('M44-6 future-schema snapshots are rejected', newer.status !== 0 && /backup_schema_newer/.test(newer.stderr));

  writeFileSync(env.LENS_CONFIG, JSON.stringify({ dataDir: home, timezone: 'Asia/Shanghai', backup: { enabled: false }, sources: { workbuddy: { enabled: true } } }));
  const riskDb = openDatabase(dbPath);
  riskDb.prepare("INSERT INTO source_state(source,cursor_json,updated_at,last_ok_at) VALUES('workbuddy',NULL,?,?)")
    .run('2026-11-27T00:00:00.000Z', '2026-11-20T00:00:00.000Z');
  closeDatabase(riskDb);
  let backupRuns = 0;
  const riskServer = createRealtimeServer({
    authToken: TEST_AUTH_TOKEN, dbPath, configPath: env.LENS_CONFIG,
    config: { dataDir: home, timezone: 'Asia/Shanghai', backup: { enabled: false }, sources: { workbuddy: { enabled: true } } },
    ring: new RingBuffer(10), port: 0,
    backupRunNow: async () => { backupRuns += 1; return { ok: true }; },
    backupStatus: () => ({ enabled: false }),
  });
  const riskPort = await riskServer.listen();
  try {
    const health = JSON.parse((await request(riskPort, '/health')).body);
    check('M44-7 health exposes stale sources and first-run data risk', health.sourceStale?.[0]?.id === 'workbuddy'
      && health.dataRisk?.backup?.needsAttention === true
      && health.dataRisk?.sourceWindow?.sources?.some((source) => source.id === 'workbuddy'));

    const collectors = JSON.parse((await request(riskPort, '/api/collectors')).body);
    check('M44-8 collectors view receives the same risk and stale signals', collectors.summary?.stale === 1
      && collectors.risks?.backup?.enabled === false
      && collectors.collectors?.find((source) => source.id === 'workbuddy')?.stale === true);

    const enabled = await request(riskPort, '/api/backup', { method: 'POST', body: { enabled: true } });
    check('M44-9 one-click backup enable persists and triggers a snapshot', enabled.status === 200
      && JSON.parse(enabled.body).enabled === true && backupRuns === 1
      && JSON.parse(readFileSync(env.LENS_CONFIG, 'utf8')).backup.enabled === true);
  } finally {
    await riskServer.close();
  }
} catch (error) {
  check('M44 harness completed without throwing', false, { error: String(error?.stack ?? error) });
} finally {
  await stopServe();
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

const failed = results.filter((result) => !result.pass);
console.log(JSON.stringify({ ok: failed.length === 0, results }, null, 2));
process.exitCode = failed.length === 0 ? 0 : 1;
