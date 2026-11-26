import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { RingBuffer } from '../src/realtime/ring-buffer.mjs';
import { createRealtimeServer } from '../src/realtime/server.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { TEST_AUTH_TOKEN, authHeaders, makeTempHome } from './helpers.mjs';

async function request(port, path, payload) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    headers: authHeaders(),
    ...(payload === undefined ? {} : {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify(payload),
    }),
  });
  return { status: response.status, json: await response.json() };
}

async function withPricingServer(fn) {
  const home = makeTempHome();
  const configPath = join(home.dir, 'lens.config.json');
  writeFileSync(configPath, JSON.stringify({ realtime: { idleIntervalMs: 2000 }, modelAliases: { legacy: 'Legacy' } }));
  const db = openDatabase(home.dbPath);
  insertEvents(db, [{
    source: 'raccoon', event_id: 'map-1', provider: 'Qoder CN', model_raw: 'shared', model_display: 'shared',
    ts_utc: '2026-11-24T02:00:00.000Z', input_tokens: 1_000_000, output_tokens: 0,
    token_quality: 'recorded', timing_quality: 'exact',
  }], { timezone: 'Asia/Shanghai' });
  const config = { timezone: 'Asia/Shanghai', sources: { raccoon: { enabled: true } }, modelMappings: [] };
  const server = createRealtimeServer({ authToken: TEST_AUTH_TOKEN, db, config, configPath, ring: new RingBuffer(100), port: 0 });
  const port = await server.listen();
  try {
    await fn({ port, db, configPath, config });
  } finally {
    await server.close();
    closeDatabase(db);
    home.cleanup();
  }
}

test('model mappings save atomically, hot-reload reports and preserve other config', async () => {
  await withPricingServer(async ({ port, configPath }) => {
    const before = await request(port, '/api/report?kind=cost');
    assert.equal(before.json.rows[0].priced, false);

    const mappings = [{ source: 'raccoon', raw: 'shared', model: 'vendor/model', name: 'Model' }];
    const saved = await request(port, '/api/model-mappings', { mappings });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.equal(saved.json.ok, true);
    assert.deepEqual(saved.json.mappings, mappings);

    const persisted = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.deepEqual(persisted.modelMappings, mappings);
    assert.equal(persisted.realtime.idleIntervalMs, 2000);
    assert.deepEqual(persisted.modelAliases, { legacy: 'Legacy' });

    const listed = await request(port, '/api/pricing');
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.json.mappings, mappings);

    const rejected = await request(port, '/api/model-mappings', { mappings: [{ raw: 'shared' }] });
    assert.equal(rejected.status, 400);
    assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')).modelMappings, mappings);
  });
});

test('manual channel prices save through the API and invalidate cached cost reports', async () => {
  await withPricingServer(async ({ port }) => {
    const mappings = [{ source: 'raccoon', raw: 'shared', model: 'vendor/model', name: 'Model' }];
    assert.equal((await request(port, '/api/model-mappings', { mappings })).status, 200);

    const before = await request(port, '/api/report?kind=cost');
    assert.equal(before.json.rows[0].estimated_amount, null);

    const saved = await request(port, '/api/prices', {
      modelKey: 'vendor/model', source: 'raccoon', provider: 'Qoder CN', currency: 'CNY',
      unit: '1M tokens', input: 2, output: 8, version: 'manual-ui', confidence: 'official',
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.equal(saved.json.ok, true);
    assert.equal(saved.json.action, 'inserted');

    const after = await request(port, '/api/report?kind=cost');
    assert.equal(after.json.rows[0].estimated_amount, 2);
    const listed = await request(port, '/api/pricing');
    const price = listed.json.prices.find((row) => row.modelKey === 'vendor/model');
    assert.equal(price.source, 'raccoon');
    assert.equal(price.provider, 'qoder cn');
    assert.equal(price.isManual, true);
    assert.equal(price.input, 2);

    const removed = await request(port, '/api/prices/delete', {
      modelKey: 'vendor/model', source: 'raccoon', provider: 'Qoder CN', version: 'manual-ui',
    });
    assert.equal(removed.status, 200, JSON.stringify(removed.json));
    assert.equal(removed.json.deleted, 1);
    assert.equal((await request(port, '/api/report?kind=cost')).json.rows[0].estimated_amount, null);

    const rejected = await request(port, '/api/prices', {
      modelKey: 'vendor/model', source: 'raccoon', currency: 'CNY', unit: '1M tokens',
      input: -1, output: 8, version: 'manual-bad',
    });
    assert.equal(rejected.status, 400);
    const badUnit = await request(port, '/api/prices', {
      modelKey: 'vendor/model', source: 'raccoon', currency: 'CNY', unit: '1K tokens',
      input: 2, output: 8, version: 'manual-bad-unit',
    });
    assert.equal(badUnit.status, 400);
  });
});

test('pricing mutations reject cross-origin and non-JSON browser requests', async () => {
  await withPricingServer(async ({ port }) => {
    const crossOrigin = await fetch(`http://127.0.0.1:${port}/api/model-mappings`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', Origin: 'http://evil.example' },
      body: JSON.stringify({ mappings: [] }),
    });
    assert.equal(crossOrigin.status, 403);

    const plainText = await fetch(`http://127.0.0.1:${port}/api/model-mappings`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', ...authHeaders() },
      body: JSON.stringify({ mappings: [] }),
    });
    assert.equal(plainText.status, 415);
  });
});
