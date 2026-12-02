import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { loadConfig } from '../src/config.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { readServeAuth } from '../src/realtime/auth-token.mjs';
import { RingBuffer } from '../src/realtime/ring-buffer.mjs';
import { buildCollectors } from '../src/realtime/collectors.mjs';
import { buildDataRisk, buildSourceStale } from '../src/realtime/data-risk.mjs';
import { createRealtimeServer } from '../src/realtime/server.mjs';
import { runBackup } from '../src/store/backup.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { TEST_AUTH_TOKEN, authHeaders, makeTempHome, CLI_PATH } from './helpers.mjs';

const NOW = Date.parse('2026-11-27T12:00:00.000Z');
const DAY = 86400000;

function request(port, path, { method = 'GET', body = null, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === null ? null : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port, path, method,
      headers: { ...authHeaders(), ...headers, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) },
    }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: text }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

test('source stale uses 3/7 day thresholds, excludes disabled and never-successful sources', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const config = { sources: { workbuddy: { enabled: true }, qoder: { enabled: true }, raccoon: { enabled: false }, dsh: { enabled: true } } };
    db.prepare("INSERT INTO source_state(source,cursor_json,updated_at,last_ok_at) VALUES('workbuddy',NULL,?,?)").run(new Date(NOW).toISOString(), new Date(NOW - 4 * DAY).toISOString());
    db.prepare("INSERT INTO source_state(source,cursor_json,updated_at,last_ok_at) VALUES('qoder',NULL,?,?)").run(new Date(NOW).toISOString(), new Date(NOW - 6 * DAY).toISOString());
    db.prepare("INSERT INTO source_state(source,cursor_json,updated_at,last_ok_at) VALUES('raccoon',NULL,?,?)").run(new Date(NOW).toISOString(), new Date(NOW - 30 * DAY).toISOString());
    const stale = buildSourceStale(db, { config, now: NOW });
    assert.deepEqual(stale.map((item) => item.id), ['workbuddy']);
    assert.equal(stale[0].thresholdDays, 3);
    assert.equal(stale[0].staleDays, 4);
    const collectors = buildCollectors(db, { config, now: NOW });
    assert.equal(collectors.summary.stale, 1);
    assert.equal(collectors.collectors.find((item) => item.id === 'workbuddy').stale, true);
    assert.equal(collectors.collectors.find((item) => item.id === 'qoder').stale, false);
    assert.equal(collectors.collectors.find((item) => item.id === 'dsh').stale, false);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('data risk reports first-run backup and source-window cards from disk and database', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  const configPath = join(dir, 'lens.config.json');
  const db = openDatabase(dbPath);
  insertEvents(db, [{ source: 'zcode', event_id: 'e1', ts_utc: '2026-11-18T00:00:00.000Z', input_tokens: 1, output_tokens: 1 }], { timezone: 'Asia/Shanghai' });
  closeDatabase(db);
  const config = { dataDir: dir, backup: { enabled: false }, sources: { zcode: { enabled: true } } };
  try {
    const first = buildDataRisk({ dbPath, config, configPath, backupsDir: join(dir, 'backups'), now: NOW });
    assert.equal(first.firstRun, true);
    assert.equal(first.backup.needsAttention, true);
    assert.equal(first.backup.snapshotCount, 0);
    assert.equal(first.sourceWindow.sources.find((item) => item.id === 'zcode').earliestEventAt, '2026-11-18T00:00:00.000Z');

    runBackup({ dbPath, backupsDir: join(dir, 'backups') });
    config.backup.enabled = true;
    const readyDb = openDatabase(dbPath, { readOnly: true });
    const ready = buildDataRisk({ db: readyDb, config, configPath, backupsDir: join(dir, 'backups'), now: NOW });
    readyDb.close();
    assert.equal(ready.firstRun, false);
    assert.equal(ready.backup.needsAttention, false);
    assert.equal(ready.backup.snapshotCount, 1);
    assert.ok(!Number.isNaN(Date.parse(ready.backup.latestSnapshotAt)));
  } finally {
    cleanup();
  }
});

test('health degrades safely when the backup directory cannot be listed', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  closeDatabase(db);
  writeFileSync(join(dir, 'backups'), 'not a directory');
  const config = { dataDir: dir, timezone: 'Asia/Shanghai', backup: { enabled: false }, sources: {} };
  const server = createRealtimeServer({ authToken: TEST_AUTH_TOKEN, dbPath, config, ring: new RingBuffer(10), port: 0 });
  const port = await server.listen();
  try {
    const response = await request(port, '/health');
    assert.equal(response.status, 200);
    const health = JSON.parse(response.body);
    assert.equal(health.dataRisk.error, 'data_risk_unavailable');
    assert.equal(health.dataRisk.backup.needsAttention, true);
  } finally {
    await server.close();
    cleanup();
  }
});

test('serve resolves implicit config paths before deciding first-run risk', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  const configPath = join(dir, 'lens.config.json');
  writeFileSync(configPath, JSON.stringify({ dataDir: dir, timezone: 'Asia/Shanghai', backup: { enabled: true }, sources: {} }));
  const db = openDatabase(dbPath);
  closeDatabase(db);
  const child = spawn(process.execPath, [CLI_PATH, 'serve', '--port', '0', '--json'], {
    env: { ...process.env, LENS_HOME: dir, LENS_CONFIG: configPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  let port = null;
  try {
    for (let i = 0; i < 100 && port === null; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const match = stdout.match(/"port":\s*(\d+)/);
      if (match) port = Number(match[1]);
    }
    assert.ok(port, 'serve did not start');
    // SEC-02: /health only answers in detail for the boot token. This test is
    // about the resolved config path, so read the credential serve published.
    const token = readServeAuth(dir, { port })?.token;
    assert.ok(token, 'serve publishes its boot token to the local credential file');
    const health = JSON.parse((await request(port, '/health', { headers: { Authorization: `Bearer ${token}` } })).body);
    assert.equal(health.dataRisk.firstRun, false);
  } finally {
    if (child.exitCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      await exited;
    }
    cleanup();
  }
});

test('health and collectors share stale signals and backup enable persists then runs', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  const configPath = join(dir, 'lens.config.json');
  const db = openDatabase(dbPath);
  insertEvents(db, [{ source: 'workbuddy', event_id: 'e1', ts_utc: '2026-11-18T00:00:00.000Z', input_tokens: 1, output_tokens: 1 }], { timezone: 'Asia/Shanghai' });
  db.prepare("INSERT INTO source_state(source,cursor_json,updated_at,last_ok_at) VALUES('workbuddy',NULL,?,?)").run(new Date(NOW).toISOString(), new Date(NOW - 4 * DAY).toISOString());
  closeDatabase(db);
  const config = { dataDir: dir, timezone: 'Asia/Shanghai', backup: { enabled: false }, sources: { workbuddy: { enabled: true } } };
  let backupRuns = 0;
  const server = createRealtimeServer({
    authToken: TEST_AUTH_TOKEN, dbPath, config, configPath, ring: new RingBuffer(10), port: 0,
    backupRunNow: async () => { backupRuns += 1; return { ok: true }; },
    backupStatus: () => ({ enabled: config.backup.enabled }),
  });
  const port = await server.listen();
  try {
    const health = JSON.parse((await request(port, '/health')).body);
    assert.equal(health.sourceStale[0].id, 'workbuddy');
    assert.equal(health.dataRisk.firstRun, true);
    const collectors = JSON.parse((await request(port, '/api/collectors')).body);
    assert.equal(collectors.summary.stale, 1);
    assert.equal(collectors.risks.firstRun, true);

    const enabled = await request(port, '/api/backup', { method: 'POST', body: { enabled: true } });
    assert.equal(enabled.status, 200);
    assert.equal(JSON.parse(enabled.body).backup.enabled, true);
    assert.equal(backupRuns, 1);
    assert.equal(loadConfig(configPath).backup.enabled, true);
  } finally {
    await server.close();
    cleanup();
  }
});

test('ROB-04 a failed first backup run still reports the switch as saved', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  const configPath = join(dir, 'lens.config.json');
  const db = openDatabase(dbPath);
  closeDatabase(db);
  const config = { dataDir: dir, timezone: 'Asia/Shanghai', backup: { enabled: false }, sources: {} };
  const server = createRealtimeServer({
    authToken: TEST_AUTH_TOKEN, dbPath, config, configPath, ring: new RingBuffer(10), port: 0,
    backupRunNow: async () => { throw new Error('disk is full'); },
    backupStatus: () => ({ enabled: true }),
  });
  const port = await server.listen();
  try {
    const res = await request(port, '/api/backup', { method: 'POST', body: { enabled: true } });
    assert.equal(res.status, 200, 'the switch is on disk; a failed run is a warning');
    const body = JSON.parse(res.body);
    assert.equal(body.ok, true);
    assert.equal(body.enabled, true);
    assert.match(body.warning ?? '', /disk is full/);
    assert.equal(loadConfig(configPath).backup.enabled, true, 'the file keeps the new value');
  } finally {
    await server.close();
    cleanup();
  }
});
