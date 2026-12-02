import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { RingBuffer } from '../src/realtime/ring-buffer.mjs';
import { createCollector } from '../src/realtime/collector.mjs';
import { createRealtimeServer } from '../src/realtime/server.mjs';
import { saveRealtimeConfig } from '../src/config.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { TEST_AUTH_TOKEN, authHeaders, makeTempHome, stopCollector } from './helpers.mjs';

const desktopDir = join(process.cwd(), 'desktop');

test('saveRealtimeConfig merges the cadence into the config file', () => {
  const { dir, cleanup } = makeTempHome();
  try {
    // resolveConfigPath prefers an existing config file, so create the temp one
// first or the write could land in the real ~/.lens/lens.config.json.
    const configPath = join(dir, 'lens.config.json');
    writeFileSync(configPath, '{}\n', 'utf8');
    saveRealtimeConfig(configPath, { idleIntervalMs: 1000 });
    saveRealtimeConfig(configPath, { activeIntervalMs: 800 });
    const saved = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.deepEqual(saved.realtime, { idleIntervalMs: 1000, activeIntervalMs: 800 });
  } finally {
    cleanup();
  }
});

test('collector accepts a live cadence change without restarting', async () => {
  const { dbPath, cleanup } = makeTempHome();
  let collector;
  try {
    collector = createCollector({
      config: { timezone: 'Asia/Shanghai', sources: {} },
      dbPath,
      ring: new RingBuffer(5),
      activeIntervalMs: 1000,
      idleIntervalMs: 5000,
    });
    assert.equal(collector.status.idleIntervalMs, 5000);
    const next = collector.setIntervals({ idleIntervalMs: 1000 });
    assert.deepEqual(next, { activeIntervalMs: 1000, idleIntervalMs: 1000 });
    assert.equal(collector.status.idleIntervalMs, 1000);
    await stopCollector(collector);
    collector = null;
  } finally {
    await stopCollector(collector);
    cleanup();
  }
});

async function pendingDelayAfterHotSwap(sources, dbPath) {
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const delays = [];
  let collector;
  globalThis.setTimeout = (_fn, delay) => {
    delays.push(delay);
    return delays.length;
  };
  globalThis.clearTimeout = () => {};
  try {
    collector = createCollector({
      config: { timezone: 'UTC', sources }, dbPath,
      activeIntervalMs: 1000, idleIntervalMs: 5000,
    });
    collector.start();
    for (let attempt = 0; attempt < 100 && (collector.status.ticks === 0 || collector.status.ticking); attempt += 1) {
      await new Promise((resolve) => originalSetTimeout(resolve, 10));
    }
    assert.equal(collector.status.ticks, 1);
    collector.setIntervals({ activeIntervalMs: 1200, idleIntervalMs: 2300 });
    return delays.at(-1);
  } finally {
    collector?.stop();
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
}

test('D112 hot-swapped pending timers keep the active or idle cadence', async () => {
  const { dbPath, cleanup } = makeTempHome();
  try {
    assert.equal(await pendingDelayAfterHotSwap({ fixture: { enabled: true } }, dbPath), 1200);
    assert.equal(await pendingDelayAfterHotSwap({}, dbPath), 2300);
  } finally {
    cleanup();
  }
});

test('POST /api/collectors/interval hot-swaps, persists and rejects unknown choices', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  const configPath = join(dir, 'lens.config.json');
  writeFileSync(configPath, '{}\n', 'utf8');
  const calls = [];
  const config = { timezone: 'Asia/Shanghai', sources: {}, alerts: {}, realtime: { activeIntervalMs: 1000, idleIntervalMs: 5000 } };
  const collector = { status: { ticking: false }, setIntervals: (value) => calls.push(value) };
  const server = createRealtimeServer({ authToken: TEST_AUTH_TOKEN, dbPath, db, config, ring: new RingBuffer(5), port: 0, collector, configPath });
  try {
    const port = await server.listen();
    const post = (idleIntervalMs) => fetch(`http://127.0.0.1:${port}/api/collectors/interval`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ idleIntervalMs }),
    });
    const ok = await post(1000);
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json().then((body) => body.idleIntervalMs), 1000);
    assert.deepEqual(calls.at(-1), { idleIntervalMs: 1000 });
    assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).realtime.idleIntervalMs, 1000);

    const bad = await post(3000);
    assert.equal(bad.status, 400);
    assert.equal(calls.length, 1, 'rejected values never reach the collector');
  } finally {
    await server.close();
    closeDatabase(db);
    cleanup();
  }
});

test('ROB-04 a cadence that persists but cannot re-arm is a warning, not a failure', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  const configPath = join(dir, 'lens.config.json');
  writeFileSync(configPath, '{}\n', 'utf8');
  const config = { timezone: 'Asia/Shanghai', sources: {}, alerts: {}, realtime: { activeIntervalMs: 1000, idleIntervalMs: 5000 } };
  const collector = {
    status: { ticking: false },
    setIntervals() { throw new Error('collector is shutting down'); },
  };
  const server = createRealtimeServer({ authToken: TEST_AUTH_TOKEN, dbPath, db, config, ring: new RingBuffer(5), port: 0, collector, configPath });
  try {
    const port = await server.listen();
    const res = await fetch(`http://127.0.0.1:${port}/api/collectors/interval`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ idleIntervalMs: 2000 }),
    });
    assert.equal(res.status, 200, 'the write already landed; it must not read as a failed write');
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.idleIntervalMs, 2000);
    assert.match(body.warning ?? '', /collector is shutting down/);
    assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).realtime.idleIntervalMs, 2000, 'the file keeps the new value');
  } finally {
    await server.close();
    closeDatabase(db);
    cleanup();
  }
});

test('the collectors view offers the idle cadence control', () => {
  const html = readFileSync(join(desktopDir, 'renderer', 'dashboard.html'), 'utf8');
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');
  assert.ok(html.includes('id="collector-idle"'), 'idle cadence select must exist');
  assert.equal((html.match(/<option value="1000">1 秒<\/option>/g) ?? []).length, 3, '1s is offered for float, dashboard and collector cadences');
  assert.match(js, /\/api\/collectors\/interval/, 'the view must post the cadence');
  assert.match(js, /idleIntervalMs/, 'the view must reconcile the live value');
});