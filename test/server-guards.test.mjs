import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { test } from 'node:test';

import { createClientSet } from '../src/realtime/sse-hub.mjs';
import { createRealtimeServer } from '../src/realtime/server.mjs';
import { RingBuffer } from '../src/realtime/ring-buffer.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { TEST_AUTH_TOKEN, authHeaders, makeTempHome } from './helpers.mjs';

function get(port, path) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, headers: authHeaders() }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
}

function rawGet(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path, headers }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.setTimeout(1000, () => req.destroy(new Error('raw request timeout')));
    req.on('error', reject);
  });
}

function post(port, path, payload) {
  return new Promise((resolve, reject) => {
    const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const req = http.request({ host: '127.0.0.1', port, path, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...authHeaders() } }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function postText(port, path, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'POST', headers: { 'Content-Type': 'text/plain', 'Content-Length': Buffer.byteLength(body), ...authHeaders() } }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function withServer(fn, overrides = {}) {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  const server = createRealtimeServer({ authToken: TEST_AUTH_TOKEN, dbPath, db, config: { timezone: 'Asia/Shanghai', sources: {}, alerts: {} }, ring: new RingBuffer(10), port: 0, ...overrides });
  const port = await server.listen();
  try {
    await fn(port);
  } finally {
    await server.close();
    closeDatabase(db);
    cleanup();
  }
}

test('D130 listen rejects when the port is already owned instead of hanging', async () => {
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const port = blocker.address().port;
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  const server = createRealtimeServer({ authToken: TEST_AUTH_TOKEN, dbPath, db, config: { timezone: 'Asia/Shanghai', sources: {}, alerts: {} }, ring: new RingBuffer(10), port });
  try {
    await assert.rejects(server.listen(), /EADDRINUSE|address already in use/i);
  } finally {
    await server.close();
    closeDatabase(db);
    blocker.close();
    cleanup();
  }
});

test('D154 endAll destroys stalled SSE clients so close cannot wait forever', () => {
  const clients = createClientSet();
  const res = {
    destroyed: false, writableEnded: false, writableLength: 0, ended: false,
    on() {}, end() { this.ended = true; }, destroy() { this.destroyed = true; },
  };
  clients.add(res);
  clients.endAll();
  assert.equal(res.ended, true);
  assert.equal(res.destroyed, true);
  assert.equal(clients.size, 0);
});

test('D17-2 /health exposes a bootId that changes across server instances', async () => {
  await withServer(async (port) => {
    const a = JSON.parse((await get(port, '/health')).body);
    assert.ok(a.bootId, 'health carries a bootId');
    assert.equal(a.ok, true);
  });
  // A second server instance (simulating a restart) must have a different bootId.
  let firstBoot;
  await withServer(async (port) => { firstBoot = JSON.parse((await get(port, '/health')).body).bootId; });
  await withServer(async (port) => {
    const secondBoot = JSON.parse((await get(port, '/health')).body).bootId;
    assert.notEqual(secondBoot, firstBoot, 'a restart yields a new bootId');
  });
});

test('D17-5 an oversized POST body is rejected with 413 while streaming', async () => {
  await withServer(async (port) => {
    const huge = JSON.stringify({ source: 'x', enabled: true, pad: 'a'.repeat(8192) });
    const res = await post(port, '/api/collectors', huge);
    assert.equal(res.status, 413, 'oversized body rejected');
    assert.equal(JSON.parse(res.body).error, 'body_too_large');
    // A normal small body still works after the rejection.
    const ok = await post(port, '/api/alerts/mute', { muted: true });
    assert.equal(ok.status, 200);
  });
});

test('S04 a malformed JSON body is a 400 with a stable code, not a crash', async () => {
  await withServer(async (port) => {
    const res = await post(port, '/api/alerts/mute', '{not json');
    assert.equal(res.status, 400);
    assert.deepEqual(JSON.parse(res.body), { error: 'invalid_json' });
    assert.doesNotMatch(res.body, /Unexpected token|position/i);
    const health = JSON.parse((await get(port, '/health')).body);
    assert.equal(health.ok, true);
  });
});

test('S03 malformed URLs and handler failures are contained without leaking details', async () => {
  const ring = new RingBuffer(10);
  Object.defineProperty(ring, 'lastSeq', { get() { throw new Error('SQL CANARY secret at C:\\private'); } });
  const uncaught = [];
  const onUncaught = (error) => uncaught.push(error);
  process.on('uncaughtException', onUncaught);
  try {
    await withServer(async (port) => {
      const malformed = await rawGet(port, '//[', authHeaders());
      assert.equal(malformed.status, 400);
      assert.deepEqual(JSON.parse(malformed.body), { error: 'invalid_url' });
      const unauthorized = await rawGet(port, '//[');
      assert.equal(unauthorized.status, 401);
      assert.deepEqual(JSON.parse(unauthorized.body), { error: 'unauthorized' });
      const failed = await get(port, '/health');
      assert.equal(failed.status, 500);
      assert.deepEqual(JSON.parse(failed.body), { error: 'internal_error' });
      assert.doesNotMatch(failed.body, /SQL|CANARY|private/);
      assert.deepEqual(uncaught, []);
    }, { ring });
  } finally {
    process.removeListener('uncaughtException', onUncaught);
  }
});

test('S05 internal errors return only a stable code', async () => {
  await withServer(async (port) => {
    const res = await post(port, '/api/accounts/revoke', { accountId: 'a', confirm: true });
    assert.equal(res.status, 500);
    assert.deepEqual(JSON.parse(res.body), { error: 'account_revoke_failed' });
    assert.doesNotMatch(res.body, /SQL|CANARY|secret/i);
  }, {
    accountService: { async revoke() { throw new Error('SQL CANARY secret at C:\\private'); } },
  });
});

test('S07 every mutation endpoint rejects non-JSON content before side effects', async () => {
  await withServer(async (port) => {
    for (const path of ['/api/model-mappings', '/api/prices', '/api/prices/delete', '/api/collectors', '/api/collectors/interval', '/api/backup', '/api/alerts/mute', '/api/recap/todos', '/api/accounts/revoke']) {
      const res = await postText(port, path, '{}');
      assert.equal(res.status, 415, path);
      assert.deepEqual(JSON.parse(res.body), { error: 'invalid_content_type' });
    }
  });
});
test('M34.5 /health exposes the service block and MCP session status', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  const server = createRealtimeServer({
    authToken: TEST_AUTH_TOKEN,
    dbPath,
    db,
    config: { timezone: 'Asia/Shanghai', sources: {}, alerts: {} },
    ring: new RingBuffer(10),
    port: 0,
    serviceInfo: () => ({ pid: 4242, startedAt: '2026-11-22T00:00:00.000Z', uptimeSeconds: 42, version: '0.1.65' }),
    mcpStatus: () => ({ sessions: 2, sessionTotal: 3, sessionResets: { observed: 1 } }),
  });
  const port = await server.listen();
  try {
    const health = JSON.parse((await get(port, '/health')).body);
    assert.equal(health.service.pid, 4242);
    assert.equal(health.service.startedAt, '2026-11-22T00:00:00.000Z');
    assert.equal(health.service.uptimeSeconds, 42);
    assert.equal(health.service.version, '0.1.65');
    assert.equal(health.mcp.sessions, 2, 'mcp session count rides the health block');
    assert.equal(health.mcp.sessionResets.observed, 1, 'session reset counter rides through');
  } finally {
    await server.close();
    closeDatabase(db);
    cleanup();
  }
});
