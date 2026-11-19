import assert from 'node:assert/strict';
import http from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { listAdapters } from '../src/adapters/index.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { RingBuffer } from '../src/realtime/ring-buffer.mjs';
import { buildCollectors } from '../src/realtime/collectors.mjs';
import { createRealtimeServer } from '../src/realtime/server.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { recordIngestRun, saveSourceState } from '../src/store/state.mjs';
import { makeTempHome } from './helpers.mjs';

const TZ = 'Asia/Shanghai';

const SEED = [
  { source: 'zcode', event_id: 'a1', session_id: 's1', project_key: 'p1', ts_utc: '2026-11-18T02:00:00.000Z', model_raw: 'glm-4.6', model_display: 'GLM-4.6', input_tokens: 100, output_tokens: 10, token_quality: 'recorded', timing_quality: 'exact' },
  { source: 'zcode', event_id: 'a2', session_id: 's1', project_key: 'p1', ts_utc: '2026-11-18T03:00:00.000Z', model_raw: 'glm-4.6', model_display: 'GLM-4.6', input_tokens: 200, output_tokens: 20, token_quality: 'recorded', timing_quality: 'exact' },
  { source: 'qoder', event_id: 'a3', session_id: 's2', project_key: 'p2', ts_utc: '2026-11-18T04:00:00.000Z', model_raw: 'auto-x', model_display: 'Auto X', input_tokens: 300, output_tokens: 30, token_quality: 'estimated', timing_quality: 'approx' },
];

function get(port, path) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path }, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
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

test('api collectors endpoint serves registry status with live collector state', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  insertEvents(db, SEED, { timezone: TZ });
  saveSourceState(db, 'zcode', { cursor: {} });
  closeDatabase(db);
  const collector = { status: { ticking: false, ticks: 3, lastNew: 0, lastTickAt: '2026-11-19T12:00:00.000Z', stopped: false } };
  const config = { timezone: TZ, sources: { zcode: { enabled: true, dbPath: '/tmp/z.sqlite' } } };
  const server = createRealtimeServer({ dbPath, config, ring: new RingBuffer(10), port: 0, collector });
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