import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';

import { HttpError } from '../src/http-error.mjs';
import { readBody } from '../src/realtime/body.mjs';
import { createRoutes } from '../src/realtime/server/routes/index.mjs';
import { createRealtimeServer } from '../src/realtime/server.mjs';
import { RingBuffer } from '../src/realtime/ring-buffer.mjs';
import { openDatabase } from '../src/db/index.mjs';
import { TEST_AUTH_TOKEN, makeTempHome } from './helpers.mjs';

test('shared body reader parses UTF-8 and classifies malformed JSON', async () => {
  const bytes = Buffer.from('{"value":"中文"}');
  const split = bytes.indexOf(Buffer.from('中')) + 1;
  const parsed = await readBody(Readable.from([bytes.subarray(0, split), bytes.subarray(split)]));
  assert.deepEqual(parsed, { value: '中文' });
  await assert.rejects(() => readBody(Readable.from(['{bad'])), (error) => {
    assert.ok(error instanceof HttpError);
    assert.equal(error.status, 400);
    assert.equal(error.code, 'invalid_json');
    return true;
  });
});

test('shared body reader enforces byte limits instead of character limits', async () => {
  await assert.rejects(() => readBody(Readable.from([Buffer.from('中文文')]), { maxBytes: 5 }), (error) => {
    assert.equal(error.status, 413);
    assert.equal(error.code, 'body_too_large');
    return true;
  });
});

test('S02 a 65KB UTF-8 body is rejected by the shared byte limit', async () => {
  const body = Buffer.from(`{"value":"${'中'.repeat(23000)}"}`);
  assert.ok(body.length > 65 * 1024);
  await assert.rejects(() => readBody(Readable.from([body]), { maxBytes: 64 * 1024 }), (error) => {
    assert.equal(error.status, 413);
    assert.equal(error.code, 'body_too_large');
    return true;
  });
});

test('live server exposes the same route registry used for dispatch', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  const server = createRealtimeServer({ authToken: TEST_AUTH_TOKEN, dbPath, db, config: { timezone: 'UTC', sources: {} }, ring: new RingBuffer(10), port: 0 });
  await server.listen();
  try {
    assert.equal(server.routes.length, 26);
    assert.ok(server.routes.some((route) => route.method === 'POST' && route.path === '/api/accounts/revoke'));
    assert.ok(server.routes.some((route) => route.path === '/health' && route.public));
  } finally {
    await server.close();
    db.close();
    cleanup();
  }
});

test('server route registry is enumerable and has one declaration per method and path', () => {
  const handler = () => {};
  const routes = createRoutes({
    report: handler, events: handler, snapshot: handler, health: handler, mcp: handler, api: handler,
    modelMappings: handler, priceSave: handler, priceDelete: handler, collectorToggle: handler,
    collectorInterval: handler, backupToggle: handler, alertMute: handler, todoTransition: handler, accountRevoke: handler,
  });
  const keys = routes.map((route) => `${route.method} ${route.path}`);
  assert.equal(new Set(keys).size, keys.length);
  assert.ok(routes.every((route) => typeof route.handler === 'function' && typeof route.public === 'boolean'));
  assert.equal(routes.filter((route) => route.public).length, 2);
});
