import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';

import { RingBuffer } from '../src/realtime/ring-buffer.mjs';
import { createRealtimeServer } from '../src/realtime/server.mjs';
import { createCollector } from '../src/realtime/collector.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { insertAlert } from '../src/store/alerts.mjs';
import { TEST_AUTH_TOKEN, authHeaders, makeTempHome, stopCollector } from './helpers.mjs';

const TZ = 'Asia/Shanghai';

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
    const data = JSON.stringify(payload);
    const req = http.request({ host: '127.0.0.1', port, path, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), ...authHeaders() } }, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

async function withServer(events, fn) {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  insertEvents(db, events, { timezone: TZ });
  closeDatabase(db);
  const server = createRealtimeServer({ authToken: TEST_AUTH_TOKEN, dbPath, config: { timezone: TZ }, ring: new RingBuffer(100), port: 0 });
  const port = await server.listen();
  try {
    await fn(port, dbPath);
  } finally {
    await server.close();
    cleanup();
  }
}

const SEED = [
  { source: 'zcode', event_id: 'a1', session_id: 's1', project_key: 'p1', ts_utc: '2026-11-18T02:00:00.000Z', model_raw: 'glm-4.6', model_display: 'GLM-4.6', input_tokens: 100, output_tokens: 10, token_quality: 'recorded', timing_quality: 'exact' },
  { source: 'zcode', event_id: 'a2', session_id: 's1', project_key: 'p1', ts_utc: '2026-11-18T03:00:00.000Z', model_raw: 'glm-4.6', model_display: 'GLM-4.6', input_tokens: 200, output_tokens: 20, token_quality: 'recorded', timing_quality: 'exact' },
  { source: 'qoder', event_id: 'a3', session_id: 's2', project_key: 'p2', ts_utc: '2026-11-18T04:00:00.000Z', model_raw: 'auto-x', model_display: 'Auto X', input_tokens: 300, output_tokens: 30, token_quality: 'estimated', timing_quality: 'approx' },
];

test('api report returns the same grouped rows as the engine with filters applied', async () => {
  await withServer(SEED, async (port) => {
    const res = await get(port, '/api/report?kind=source');
    assert.equal(res.status, 200);
    const data = JSON.parse(res.body);
    assert.equal(data.kind, 'source');
    assert.equal(data.summary.totalRequests, 3);
    assert.equal(data.summary.crossSourceTokenSum, null);
    const zcode = data.rows.find((r) => r.source === 'zcode');
    assert.equal(zcode.requests, 2);
    assert.equal(zcode.total_tokens, 330);

    const filtered = JSON.parse((await get(port, '/api/report?kind=model&source=zcode')).body);
    assert.equal(filtered.rows.length, 1);
    assert.equal(filtered.rows[0].model_display, 'GLM-4.6');
    assert.equal(filtered.rows[0].requests, 2);

    const daily = JSON.parse((await get(port, '/api/report?kind=daily')).body);
    assert.equal(daily.rows.length, 1);
    assert.equal(daily.rows[0].ts_local_day, '2026-11-18');
    assert.equal(daily.rows[0].requests, 3);
  });
});

test('api perf exposes cpu, memory, uptime and collector status for sampling', async () => {
  await withServer(SEED, async (port) => {
    const res = await get(port, '/api/perf');
    assert.equal(res.status, 200);
    const first = JSON.parse(res.body);
    for (const key of ['cpu_user_us', 'cpu_system_us', 'rss_bytes', 'heap_used_bytes', 'uptime_s', 'timestamp_ms', 'cores']) {
      assert.equal(typeof first[key], 'number', `${key} must be a number`);
      assert.ok(first[key] >= 0, `${key} must be non-negative`);
    }
    assert.ok(first.rss_bytes > 0);
    assert.ok(first.cores >= 1);
    assert.ok(Math.abs(first.timestamp_ms - Date.now()) < 5000, 'timestamp must be wall-clock now');
    assert.equal(first.collector, null, 'no collector attached means null status');

    const second = JSON.parse((await get(port, '/api/perf')).body);
    assert.ok(second.cpu_user_us + second.cpu_system_us >= first.cpu_user_us + first.cpu_system_us, 'cumulative cpu never decreases');
    assert.ok(second.timestamp_ms >= first.timestamp_ms);
  });
});

test('api perf includes live collector status when a collector is attached', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const config = { timezone: TZ, sources: { fixture: { enabled: true } } };
  const ring = new RingBuffer(100);
  const collector = createCollector({ config, dbPath, ring });
  const server = createRealtimeServer({ authToken: TEST_AUTH_TOKEN, dbPath, config, ring, port: 0, collector });
  const port = await server.listen();
  try {
    const res = await get(port, '/api/perf');
    assert.equal(res.status, 200);
    const data = JSON.parse(res.body);
    assert.deepEqual(data.collector, { ticking: false, ticks: 0, lastNew: 0, lastTickAt: null, lastError: null, lastSourceError: null, stopped: false, activeIntervalMs: 1000, idleIntervalMs: 5000, progress: null });
  } finally {
    await server.close();
    await stopCollector(collector);
    cleanup();
  }
});

test('api query returns aggregate and request rows for drill-down', async () => {
  await withServer(SEED, async (port) => {
    const res = await get(port, '/api/query?source=zcode&rows=1&limit=5');
    assert.equal(res.status, 200);
    const data = JSON.parse(res.body);
    assert.equal(data.aggregate.requests, 2);
    assert.equal(data.aggregate.total_tokens, 330);
    assert.equal(data.rows.length, 2);
    assert.equal(data.rows[0].event_id, 'a2');
    assert.equal(data.rows[0].model_display, 'GLM-4.6');
  });
});

test('api dimensions lists sources and models', async () => {
  await withServer(SEED, async (port) => {
    const res = await get(port, '/api/dimensions');
    assert.equal(res.status, 200);
    const data = JSON.parse(res.body);
    assert.deepEqual(data.sources, ['qoder', 'zcode']);
    assert.equal(data.models.length, 2);
    assert.equal(data.models[0].requests, 2);
  });
});

test('api report rejects unknown kind with 400 and keeps existing endpoints intact', async () => {
  await withServer(SEED, async (port) => {
    const bad = await get(port, '/api/report?kind=bogus');
    assert.equal(bad.status, 400);
    assert.equal(JSON.parse(bad.body).error, 'unknown_report_kind');
    const badRange = await get(port, '/api/report?kind=source&since=not-a-date');
    assert.equal(badRange.status, 400);
    assert.equal(JSON.parse(badRange.body).error, 'invalid_range');
    for (const range of ['999999999999999999999d', '3651d', '01d']) {
      const response = await get(port, `/api/report?kind=source&range=${range}`);
      assert.equal(response.status, 400);
      assert.equal(JSON.parse(response.body).error, 'invalid_range');
    }
    const health = JSON.parse((await get(port, '/health')).body);
    assert.equal(health.ok, true);
    const snap = JSON.parse((await get(port, '/snapshot')).body);
    // Seeds are dated yesterday, so today's totals are legitimately zero.
    assert.equal(snap.today.total.requests, 0);
    assert.equal(snap.lastRequest.event_id, 'a3');
    const missing = await get(port, '/api/nope');
    assert.equal(missing.status, 404);
  });
});
test('api status report and status/stop-reason drill-down share the engine contract', async () => {
  const events = [
    ...SEED,
    { source: 'workbuddy', event_id: 'i1', session_id: 's4', project_key: 'p1', ts_utc: '2026-11-18T05:00:00.000Z', model_raw: 'hy4flash', model_display: 'HY4 Flash', input_tokens: 100, output_tokens: 5, token_quality: 'recorded', timing_quality: 'exact', status: 'interrupt' },
    { source: 'qoder', event_id: 't1', session_id: 's2', project_key: 'p2', ts_utc: '2026-11-18T05:01:00.000Z', model_raw: 'auto-x', model_display: 'Auto X', input_tokens: 300, output_tokens: 300, token_quality: 'estimated', timing_quality: 'approx', status: 'completed', stop_reason: 'max_tokens' },
  ];
  await withServer(events, async (port) => {
    const res = await get(port, '/api/report?kind=status');
    assert.equal(res.status, 200);
    const data = JSON.parse(res.body);
    assert.equal(data.kind, 'status');
    assert.equal(data.summary.totalRequests, 5);
    // SEED rows carry no status: NULL groups as unknown and counts as
    // non-completed (honest: not confirmed completed), alongside interrupt.
    assert.equal(data.summary.nonCompleted, 4);
    assert.equal(data.summary.truncated, 1);
    const unknown = data.rows.find((r) => r.status === 'unknown');
    assert.equal(unknown.total, 3);
    assert.equal(unknown.semantics, '源未记录状态');
    const interrupt = data.rows.find((r) => r.status === 'interrupt');
    assert.ok(interrupt.semantics.length > 0);
    assert.deepEqual(interrupt.bySource, { workbuddy: 1 });

    const drill = JSON.parse((await get(port, '/api/query?status=interrupt&source=workbuddy&rows=1')).body);
    assert.equal(drill.aggregate.requests, 1);
    assert.equal(drill.rows[0].event_id, 'i1');
    const truncated = JSON.parse((await get(port, '/api/query?stop-reason=max_tokens&rows=1')).body);
    assert.equal(truncated.aggregate.requests, 1);
    assert.equal(truncated.rows[0].event_id, 't1');
  });
});

test('api alerts exposes history, defaults and a persisting mute toggle', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  insertAlert(db, { kind: 'ttft', source: 'zcode', ts_utc: '2026-11-18T05:00:00.000Z', ts_local_day: '2026-11-18', value: 45000, threshold: 30000, message: '首字时延超限：45000ms > 30000ms' });
  closeDatabase(db);
  const configPath = join(dir, 'lens.config.json');
  // resolveConfigPath prefers an existing file; without this the mute toggle
  // would persist into the real ~/.lens/lens.config.json.
  writeFileSync(configPath, '{}\n', 'utf8');
  const config = { timezone: TZ };
  const server = createRealtimeServer({ authToken: TEST_AUTH_TOKEN, dbPath, config, ring: new RingBuffer(10), port: 0, configPath });
  const port = await server.listen();
  try {
    const res = await get(port, '/api/alerts');
    assert.equal(res.status, 200);
    const data = JSON.parse(res.body);
    assert.equal(data.muted, false);
    assert.equal(data.thresholds.requestTokens, 100000);
    assert.equal(data.defaults.ttftMs, 30000);
    assert.equal(data.alerts.length, 1);
    assert.equal(data.alerts[0].kind, 'ttft');

    const bad = await post(port, '/api/alerts/mute', { muted: 'yes' });
    assert.equal(bad.status, 400);
    const ok = await post(port, '/api/alerts/mute', { muted: true });
    assert.equal(ok.status, 200);
    assert.equal(JSON.parse(ok.body).muted, true);
    assert.equal(config.alerts.muted, true, 'in-memory config flips for the next tick');
    assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).alerts.muted, true, 'mute persists');
    const after = JSON.parse((await get(port, '/api/alerts')).body);
    assert.equal(after.muted, true);
  } finally {
    await server.close();
    cleanup();
  }
});
