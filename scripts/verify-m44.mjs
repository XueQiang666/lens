#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { inspectBackup } from '../src/store/restore.mjs';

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

  const corrupt = join(home, 'corrupt.db');
  writeFileSync(corrupt, 'not sqlite');
  const bad = cli(['backup', 'restore', '--from', corrupt, '--db', dbPath, '--apply', '--json']);
  check('M44-5 corrupt snapshots are rejected before any write', bad.status !== 0
    && /backup_integrity_failed|integrity check failed/.test(`${bad.stderr}${bad.stderr}${bad.stdout}`));

  const future = join(home, 'future.db');
  const fdb = openDatabase(future);
  fdb.prepare('INSERT INTO schema_version(version, name, applied_at) VALUES (999, ?, ?)').run('future', '2026-11-27T00:00:00.000Z');
  closeDatabase(fdb);
  const newer = cli(['backup', 'restore', '--from', future, '--db', dbPath, '--apply', '--json']);
  check('M44-6 future-schema snapshots are rejected', newer.status !== 0 && /backup_schema_newer/.test(newer.stderr));
} catch (error) {
  check('M44 harness completed without throwing', false, { error: String(error?.stack ?? error) });
} finally {
  await stopServe();
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

const failed = results.filter((result) => !result.pass);
console.log(JSON.stringify({ ok: failed.length === 0, results }, null, 2));
process.exitCode = failed.length === 0 ? 0 : 1;
