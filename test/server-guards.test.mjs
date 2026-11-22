import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import { createRealtimeServer } from '../src/realtime/server.mjs';
import { RingBuffer } from '../src/realtime/ring-buffer.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { makeTempHome } from './helpers.mjs';

function get(port, path) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
}

function post(port, path, payload) {
  return new Promise((resolve, reject) => {
    const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const req = http.request({ host: '127.0.0.1', port, path, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function withServer(fn, overrides = {}) {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  const server = createRealtimeServer({ dbPath, db, config: { timezone: 'Asia/Shanghai', sources: {}, alerts: {} }, ring: new RingBuffer(10), port: 0, ...overrides });
  const port = await server.listen();
  try {
    await fn(port);
  } finally {
    await server.close();
    closeDatabase(db);
    cleanup();
  }
}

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
    assert.match(JSON.parse(res.body).error, /too large/i);
    // A normal small body still works after the rejection.
    const ok = await post(port, '/api/alerts/mute', { muted: true });
    assert.equal(ok.status, 200);
  });
});

test('D17-5 a malformed JSON body is a 500, not a crash', async () => {
  await withServer(async (port) => {
    const res = await post(port, '/api/alerts/mute', '{not json');
    assert.equal(res.status, 500);
    // server still alive
    const health = JSON.parse((await get(port, '/health')).body);
    assert.equal(health.ok, true);
  });
});
test('M34.5 /health exposes the service block for the memory status view', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  const server = createRealtimeServer({
    dbPath,
    db,
    config: { timezone: 'Asia/Shanghai', sources: {}, alerts: {} },
    ring: new RingBuffer(10),
    port: 0,
    serviceInfo: () => ({ pid: 4242, startedAt: '2026-11-22T00:00:00.000Z', uptimeSeconds: 42, version: '0.1.65' }),
    memoryHealth: () => ({ items: 3, pendingEmbeddings: 1, failedEmbeddings: 0, lastWrite: null, mcpSessions: 2, mcpClients: [{ client: 'qoder', connectedAt: '2026-11-22T00:00:00.000Z', lastSeenAt: '2026-11-22T00:01:00.000Z', idleSeconds: 12 }] }),
  });
  const port = await server.listen();
  try {
    const health = JSON.parse((await get(port, '/health')).body);
    assert.equal(health.service.pid, 4242);
    assert.equal(health.service.startedAt, '2026-11-22T00:00:00.000Z');
    assert.equal(health.service.uptimeSeconds, 42);
    assert.equal(health.service.version, '0.1.65');
    assert.equal(health.memory.items, 3);
    assert.equal(health.memory.mcpSessions, 2, 'mcp session count rides the memory health block');
    assert.equal(health.memory.mcpClients[0].client, 'qoder', 'per-editor roster rides through to /health');
    assert.equal(health.memory.mcpClients[0].idleSeconds, 12);
  } finally {
    await server.close();
    closeDatabase(db);
    cleanup();
  }
});

test('H-1 a rejecting /api/memory handler answers 500 instead of killing the serve process', async () => {
  // 审计 2026-11-22 H-1（R9）：memoryApi 的 promise 拒绝必须被挂载处接住转 500，
  // 进程保持存活——usage 域与 /mcp 早已各有边界，挂载点不能是漏网的第三个。
  const memoryApi = async () => {
    throw new TypeError('The "path" argument must be of type string. Received undefined');
  };
  await withServer(async (port) => {
    const first = await get(port, '/api/memory/agents');
    assert.equal(first.status, 500);
    assert.ok(JSON.parse(first.body).error.includes('path'), 'error message reaches the response body');
    const again = await get(port, '/api/memory/agents');
    assert.equal(again.status, 500, 'process must stay alive after a failed memory request');
    assert.equal((await get(port, '/health')).status, 200);
  }, { memoryApi });
});
