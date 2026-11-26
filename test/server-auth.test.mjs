import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import { RingBuffer } from '../src/realtime/ring-buffer.mjs';
import { createRealtimeServer } from '../src/realtime/server.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { makeTempHome } from './helpers.mjs';

const TOKEN = 'test-boot-token-0123456789abcdef0123456789abcdef';
const NEW_TOKEN = 'new-boot-token-0123456789abcdef0123456789abcdef';

function rawRequest(base, path, { headers: extraHeaders = {}, method = 'GET', body = null } = {}) {
  const target = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: target.hostname, port: target.port, path, method,
      headers: { ...extraHeaders, ...(body === null ? {} : { 'Content-Length': Buffer.byteLength(body) }) },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, json: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function withServer(fn, authToken = TOKEN) {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  const server = createRealtimeServer({
    dbPath, db, authToken,
    config: { timezone: 'Asia/Shanghai', sources: {}, alerts: {} },
    ring: new RingBuffer(10), port: 0,
  });
  const port = await server.listen();
  try {
    await fn({ port, server, base: `http://127.0.0.1:${port}` });
  } finally {
    await server.close();
    closeDatabase(db);
    cleanup();
  }
}

function headers(token = TOKEN, extra = {}) {
  return { Authorization: `Bearer ${token}`, ...extra };
}

test('D35 protected reads and writes require the boot token', async () => {
  await withServer(async ({ base }) => {
    for (const path of ['/snapshot', '/api/query', '/api/recap', '/api/collectors']) {
      const response = await fetch(`${base}${path}`);
      assert.equal(response.status, 401, `${path} must reject a tokenless local request`);
      assert.equal((await response.json()).error, 'unauthorized');
    }
    const write = await fetch(`${base}/api/alerts/mute`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ muted: true }),
    });
    assert.equal(write.status, 401);
    assert.equal((await fetch(`${base}/api/query`, { headers: headers() })).status, 200);
    const authorizedWrite = await fetch(`${base}/api/alerts/mute`, {
      method: 'POST', headers: headers(TOKEN, { 'Content-Type': 'application/json' }), body: JSON.stringify({ muted: true }),
    });
    assert.equal(authorizedWrite.status, 200);
  });
});

test('D35 malicious Host, cross-origin Origin and cross-site POST are rejected before auth', async () => {
  await withServer(async ({ base, port }) => {
    const cases = [
      { headers: headers(TOKEN, { Host: `evil.example:${port}` }) },
      { headers: headers(TOKEN, { Origin: 'https://evil.example' }) },
      { headers: headers(TOKEN, { 'Sec-Fetch-Site': 'cross-site' }) },
    ];
    for (const options of cases) {
      const response = await rawRequest(base, '/api/query', { headers: options.headers });
      assert.equal(response.status, 403);
      assert.equal(response.json.error, 'untrusted origin');
    }
    const simplePost = await rawRequest(base, '/api/alerts/mute', {
      method: 'POST',
      headers: headers(TOKEN, { Origin: 'https://evil.example', 'Content-Type': 'text/plain' }),
      body: JSON.stringify({ muted: true }),
    });
    assert.equal(simplePost.status, 403);
  });
});

test('D35 report page issues an HttpOnly cookie and never embeds the token', async () => {
  await withServer(async ({ base, server }) => {
    const response = await fetch(`${base}/report`);
    assert.equal(response.status, 200);
    const cookie = response.headers.get('set-cookie') ?? '';
    assert.match(cookie, /lens_auth=/);
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /SameSite=Strict/i);
    const html = await response.text();
    assert.equal(html.includes(TOKEN), false);
    assert.equal(response.url.includes(TOKEN), false);
    const authorized = await fetch(`${base}/api/query`, { headers: { Cookie: cookie.split(';')[0] } });
    assert.equal(authorized.status, 200);
    assert.equal(JSON.stringify(await (await fetch(`${base}/health`)).json()).includes(TOKEN), false);
    assert.equal(server.authToken, TOKEN);
  });
});

test('D35 a restarted server invalidates the previous boot token', async () => {
  await withServer(async ({ base }) => {
    assert.equal((await fetch(`${base}/api/query`, { headers: headers('old-token') })).status, 401);
    assert.equal((await fetch(`${base}/api/query`, { headers: headers(NEW_TOKEN) })).status, 200);
  }, NEW_TOKEN);
});
