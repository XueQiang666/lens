import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { listAdapters } from '../src/adapters/index.mjs';
import { loadConfig, resolveConfigPath, saveSourceEnabled } from '../src/config.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { RingBuffer } from '../src/realtime/ring-buffer.mjs';
import { buildCollectors } from '../src/realtime/collectors.mjs';
import { createRealtimeServer } from '../src/realtime/server.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { ingestSource } from '../src/store/ingest.mjs';
import { recordIngestRun, saveSourceState } from '../src/store/state.mjs';
import { TEST_AUTH_TOKEN, authHeaders, makeTempHome } from './helpers.mjs';

const TZ = 'Asia/Shanghai';

const SEED = [
  { source: 'zcode', event_id: 'a1', session_id: 's1', project_key: 'p1', ts_utc: '2026-11-18T02:00:00.000Z', model_raw: 'glm-4.6', model_display: 'GLM-4.6', input_tokens: 100, output_tokens: 10, token_quality: 'recorded', timing_quality: 'exact' },
  { source: 'zcode', event_id: 'a2', session_id: 's1', project_key: 'p1', ts_utc: '2026-11-18T03:00:00.000Z', model_raw: 'glm-4.6', model_display: 'GLM-4.6', input_tokens: 200, output_tokens: 20, token_quality: 'recorded', timing_quality: 'exact' },
  { source: 'qoder', event_id: 'a3', session_id: 's2', project_key: 'p2', ts_utc: '2026-11-18T04:00:00.000Z', model_raw: 'auto-x', model_display: 'Auto X', input_tokens: 300, output_tokens: 30, token_quality: 'estimated', timing_quality: 'approx' },
];

function get(port, path) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, headers: authHeaders() }, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
}

function post(port, path, payload) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const req = http.request(
      { host: '127.0.0.1', port, path, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...authHeaders() } },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => resolve({ status: res.statusCode, body: data }));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

test('buildCollectors classifies status, picks the latest run and totals per source', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    insertEvents(db, SEED, { timezone: TZ });
    const home = homedir();
    const zcodePath = join(home, '.zcode', 'cli', 'db', 'db.sqlite');
    const config = {
      timezone: TZ,
      sources: {
        zcode: { enabled: true, dbPath: zcodePath },
        qoder: { enabled: true, projectsDir: join(home, '.qoder-cn', 'projects') },
        raccoon: { enabled: true, sessionsDir: join(home, '.office-raccoon', 'agent', 'sessions') },
        dsh: { enabled: true, sessionsDir: join(home, '.dsh', 'sessions') },
        fixture: { enabled: false },
      },
    };
    saveSourceState(db, 'zcode', { cursor: { lastRowId: 5 } });
    saveSourceState(db, 'qoder', { cursor: {}, error: new Error('parser blew up') });
    saveSourceState(db, 'dsh', { cursor: null, error: 'sessionsDir not found' });
    recordIngestRun(db, { source: 'zcode', startedAt: '2026-11-19T10:00:00.000Z', finishedAt: '2026-11-19T10:00:01.000Z', filesScanned: 1, bytesRead: 100, rowsNew: 1, rowsDup: 0, rowsBad: 0 });
    recordIngestRun(db, { source: 'zcode', startedAt: '2026-11-19T11:00:00.000Z', finishedAt: '2026-11-19T11:00:01.000Z', filesScanned: 2, bytesRead: 200, rowsNew: 7, rowsDup: 3, rowsBad: 1 });
    const live = { status: { ticking: true, ticks: 42, lastNew: 7, lastTickAt: '2026-11-19T11:00:00.000Z', stopped: false } };

    const out = buildCollectors(db, { config, collector: live });
    assert.equal(out.summary.total, listAdapters().length);
    const byId = new Map(out.collectors.map((c) => [c.id, c]));

    const zcode = byId.get('zcode');
    assert.equal(zcode.status, 'ok');
    assert.equal(zcode.label, 'ZCode CLI');
    assert.equal(zcode.path, `~${zcodePath.slice(home.length)}`);
    assert.equal(zcode.requests, 2);
    assert.equal(zcode.totalTokens, 330);
    assert.equal(zcode.estimated, false);
    assert.ok(zcode.lastOkAt);
    assert.equal(zcode.lastRun.rowsNew, 7, 'must pick the latest ingest run');
    assert.equal(zcode.lastRun.filesScanned, 2);
    assert.equal(zcode.lastRun.rowsBad, 1);
    assert.equal(zcode.recentRuns.length, 2, 'recent runs feed the expandable detail');

    const qoder = byId.get('qoder');
    assert.equal(qoder.status, 'error');
    assert.equal(qoder.lastError, 'parser blew up');
    assert.equal(qoder.estimated, true);
    assert.equal(qoder.requests, 1);

    assert.equal(byId.get('dsh').status, 'unavailable', 'discover-level absence is not a runtime error');
    const raccoon = byId.get('raccoon');
    assert.equal(raccoon.status, 'idle');
    assert.equal(raccoon.lastRun, null);
    assert.equal(raccoon.requests, 0);
    const fixture = byId.get('fixture');
    assert.equal(fixture.status, 'disabled');
    assert.equal(fixture.path, null);

    assert.equal(out.summary.enabled, 4);
    assert.equal(out.summary.ok, 1);
    assert.equal(out.summary.error, 1);
    assert.equal(out.summary.unavailable, 1);
    assert.equal(out.summary.idle, 1);
    assert.equal(out.summary.disabled, out.summary.total - 4);
    assert.equal(out.summary.requests, 3);
    assert.deepEqual(out.summary.collector, live.status);
    assert.ok(out.collectors.slice(0, 4).every((c) => c.enabled), 'enabled sources sort first');
    assert.ok(out.collectors.slice(4).every((c) => !c.enabled));

    const offline = buildCollectors(db, { config });
    assert.equal(offline.summary.collector, null);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('a readable log directory without files reports empty, not unavailable', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const logsDir = join(dir, 'empty-workbuddy-logs');
    mkdirSync(logsDir, { recursive: true });
    const config = { timezone: TZ, sources: { workbuddy: { enabled: true, logsDir } } };
    const { workbuddyAdapter } = await import('../src/adapters/workbuddy.mjs');
    const { run } = await ingestSource(db, workbuddyAdapter, config.sources.workbuddy, { timezone: TZ });
    assert.equal(run.error, 'no log files found');

    const out = buildCollectors(db, { config });
    const wb = out.collectors.find((c) => c.id === 'workbuddy');
    assert.equal(wb.status, 'empty', 'existing but empty directory is not a failure');
    assert.equal(wb.lastError, 'no log files found');
    assert.equal(out.summary.empty, 1);
    assert.equal(out.summary.unavailable, 0);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('a healthy source whose coverage is partial is surfaced, not called ok', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const config = { timezone: TZ, sources: { workbuddy: { enabled: true, logsDir: join(homedir(), '.workbuddy', 'logs') } } };
    // The upstream shape WorkBuddy writes today: last_ok_at fresh, no error,
    // coverage partial because no settlement lines were found.
    saveSourceState(db, 'workbuddy', {
      cursor: { files: {} },
      coverage: {
        startLines: 2,
        endLines: 2,
        creditLines: 0,
        outcome: 'partial',
        reason: 'usage without settlement lines',
        detail: '已读到 usage 请求但没有任何 credit consumed 结算行；该版本的 WorkBuddy 日志不再写结算，积分暂不可得',
      },
    });
    const out = buildCollectors(db, { config });
    const wb = out.collectors.find((c) => c.id === 'workbuddy');
    assert.equal(wb.status, 'partial', 'a working collector with dark credits is not ok');
    assert.equal(wb.lastError, null, 'nothing failed, so the error channel stays empty');
    assert.equal(wb.outcome, 'partial');
    assert.equal(wb.coverageReason, 'usage without settlement lines', 'the surface needs the reason, not just the outcome');
    assert.match(wb.coverageDetail, /积分暂不可得/);
    assert.equal(out.summary.partial, 1);
    assert.equal(out.summary.ok, 0);
    // An explicit error keeps its own classification.
    saveSourceState(db, 'workbuddy', { cursor: { files: {} }, coverage: { outcome: 'partial', reason: 'x' }, error: 'parser blew up' });
    const errored = buildCollectors(db, { config }).collectors.find((c) => c.id === 'workbuddy');
    assert.equal(errored.status, 'partial');
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('api collectors endpoint serves registry status with live collector state', async () => {  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  insertEvents(db, SEED, { timezone: TZ });
  saveSourceState(db, 'zcode', { cursor: {} });
  closeDatabase(db);
  const collector = { status: { ticking: false, ticks: 3, lastNew: 0, lastTickAt: '2026-11-19T12:00:00.000Z', stopped: false } };
  const config = { timezone: TZ, sources: { zcode: { enabled: true, dbPath: '/tmp/z.sqlite' } } };
  const server = createRealtimeServer({ authToken: TEST_AUTH_TOKEN, dbPath, config, ring: new RingBuffer(10), port: 0, collector });
  const port = await server.listen();
  try {
    const res = await get(port, '/api/collectors');
    assert.equal(res.status, 200);
    const data = JSON.parse(res.body);
    assert.equal(data.summary.collector.ticks, 3);
    assert.equal(data.summary.collector.ticking, false);
    const zcode = data.collectors.find((c) => c.id === 'zcode');
    assert.equal(zcode.status, 'ok');
    assert.equal(zcode.requests, 2);
    const health = JSON.parse((await get(port, '/health')).body);
    assert.equal(health.ok, true);
    const report = JSON.parse((await get(port, '/api/report?kind=source')).body);
    assert.equal(report.summary.totalRequests, 3);
  } finally {
    await server.close();
    cleanup();
  }
});

test('post collectors toggle flips in-memory config, persists atomically and validates input', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  insertEvents(db, SEED, { timezone: TZ });
  closeDatabase(db);
  const configPath = join(dir, 'lens.config.json');
  writeFileSync(configPath, JSON.stringify({ sources: { zcode: { enabled: true, dbPath: '/tmp/z.sqlite' } } }));
  const config = { timezone: TZ, sources: { zcode: { enabled: true, dbPath: '/tmp/z.sqlite' }, fixture: { enabled: false } } };
  const server = createRealtimeServer({ authToken: TEST_AUTH_TOKEN, dbPath, config, ring: new RingBuffer(10), port: 0, configPath });
  const port = await server.listen();
  try {
    const off = await post(port, '/api/collectors', { source: 'zcode', enabled: false });
    assert.equal(off.status, 200);
    const offData = JSON.parse(off.body);
    assert.equal(offData.ok, true);
    assert.equal(offData.configPath, configPath);
    assert.equal(config.sources.zcode.enabled, false, 'in-memory config flips so the next tick obeys');
    assert.equal(offData.collectors.find((c) => c.id === 'zcode').status, 'disabled');
    const persisted = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.equal(persisted.sources.zcode.enabled, false);
    assert.equal(persisted.sources.zcode.dbPath, '/tmp/z.sqlite', 'existing source keys preserved');

    const on = await post(port, '/api/collectors', { source: 'zcode', enabled: true });
    assert.equal(on.status, 200);
    assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).sources.zcode.enabled, true);
    assert.equal(loadConfig(configPath).sources.zcode.enabled, true, 'a restart reloads the choice');

    assert.equal((await post(port, '/api/collectors', { source: 'nope', enabled: true })).status, 404);
    assert.equal((await post(port, '/api/collectors', { source: 'zcode', enabled: 'yes' })).status, 400);
    assert.equal((await post(port, '/api/report?kind=source', {})).status, 405);
    const minimal = await post(port, '/api/collectors', { source: 'fixture', enabled: true });
    assert.equal(minimal.status, 200);
    const minimalFile = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.deepEqual(minimalFile.sources.fixture, { enabled: true }, 'new overrides stay minimal; defaults supply paths');
    const still = JSON.parse((await get(port, '/api/collectors')).body);
    const zcodeStill = still.collectors.find((c) => c.id === 'zcode');
    assert.equal(zcodeStill.enabled, true);
    assert.equal(zcodeStill.status, 'idle', 're-enabled but no successful run yet in this fresh db');
  } finally {
    await server.close();
    cleanup();
  }
});

test('config falls back to the data-home file and toggles merge without clobbering', () => {
  const { dir, cleanup } = makeTempHome();
  const prev = process.env.LENS_HOME;
  process.env.LENS_HOME = dir;
  try {
    const homeFile = join(dir, 'lens.config.json');
    assert.equal(resolveConfigPath(), homeFile, 'no explicit/project config means the data-home file');
    writeFileSync(homeFile, JSON.stringify({ sources: { zcode: { enabled: false, dbPath: '/x/db.sqlite' } } }));
    const cfg = loadConfig();
    assert.equal(cfg.sources.zcode.enabled, false);
    assert.equal(cfg.sources.zcode.dbPath, '/x/db.sqlite');
    assert.equal(cfg.sources.qoder.enabled, true, 'defaults still merge under the override');
    const path = saveSourceEnabled(null, 'fixture', true);
    assert.equal(path, homeFile);
    const saved = JSON.parse(readFileSync(homeFile, 'utf8'));
    assert.equal(saved.sources.fixture.enabled, true);
    assert.equal(saved.sources.zcode.enabled, false, 'other overrides preserved');
    assert.equal(loadConfig().sources.fixture.enabled, true);
  } finally {
    if (prev === undefined) delete process.env.LENS_HOME;
    else process.env.LENS_HOME = prev;
    cleanup();
  }
});