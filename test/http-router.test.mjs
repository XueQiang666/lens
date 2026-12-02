import assert from 'node:assert/strict';
import { test } from 'node:test';

import { HttpError } from '../src/http-error.mjs';
import { createHttpRouter } from '../src/realtime/http-router.mjs';

const TOKEN = 'boot-token';
const PORT = 8787;

function fakeRes() {
  const res = {
    status: null,
    body: '',
    headersSent: false,
    destroyed: false,
    writeHead(status) {
      res.status = status;
      res.headersSent = true;
      return res;
    },
    end(chunk) {
      if (chunk !== undefined) res.body += String(chunk);
      res.headersSent = true;
    },
    destroy() {
      res.destroyed = true;
    },
  };
  return res;
}

function fakeReq({ url = '/', method = 'GET', headers = {}, auth = false, host = `127.0.0.1:${PORT}` } = {}) {
  const merged = { host, ...headers };
  if (auth) merged.authorization = `Bearer ${TOKEN}`;
  return { url, method, headers: merged };
}

function makeRouter({ extraRoutes = [], options = {} } = {}) {
  const calls = [];
  const routes = [
    { method: '*', path: '/health', public: true, handler: (req, res) => { calls.push('health'); res.writeHead(200); res.end('ok'); } },
    { method: '*', path: '/events', handler: (req, res) => { calls.push('events'); res.writeHead(200); res.end('ok'); } },
    { method: 'GET', path: '/api/things', handler: (req, res) => { calls.push('get'); res.writeHead(200); res.end('ok'); } },
    { method: 'POST', path: '/api/things', handler: (req, res) => { calls.push('post'); res.writeHead(200); res.end('ok'); } },
    // An optional route with no handler is the usage-only server: no MCP surface.
    { method: '*', path: '/mcp', optional: true, handler: null },
    ...extraRoutes,
  ];
  const router = createHttpRouter({ routes, authToken: TOKEN, getPort: () => PORT, ...options });
  return { router, calls };
}

async function call(router, req) {
  const res = fakeRes();
  await router(req, res);
  return res;
}

test('an untrusted host is rejected before any routing', async () => {
  const { router, calls } = makeRouter();
  const res = await call(router, fakeReq({ url: '/health', host: 'evil.example:8787' }));
  assert.equal(res.status, 403);
  assert.equal(res.body, JSON.stringify({ error: 'untrusted origin' }));
  assert.deepEqual(calls, [], 'nothing may run for an untrusted source');
});

test('only /health and /report are reachable without a token', async () => {
  const { router, calls } = makeRouter();
  assert.equal((await call(router, fakeReq({ url: '/health' }))).status, 200);
  assert.equal((await call(router, fakeReq({ url: '/events' }))).status, 401);
  assert.equal((await call(router, fakeReq({ url: '/events', auth: true }))).status, 200);
  assert.deepEqual(calls, ['health', 'events']);
});

test('a query string makes /health non-public, which is the behaviour we already shipped', async () => {
  // The public check runs on the raw URL before parsing, so this has always
  // required a token. It is asserted rather than fixed: changing it would make
  // /report?range=today reachable unauthenticated, which nobody asked for.
  const { router } = makeRouter();
  assert.equal((await call(router, fakeReq({ url: '/health?probe=1' }))).status, 401);
  assert.equal((await call(router, fakeReq({ url: '/health?probe=1', auth: true }))).status, 200);
});

test('ARCH-01 the route table is the only source of the public surface', async () => {
  const { router } = makeRouter({
    extraRoutes: [{ method: 'GET', path: '/open', public: true, handler: (_req, res) => { res.writeHead(200); res.end('open'); } }],
  });
  assert.equal((await call(router, fakeReq({ url: '/open' }))).status, 200, 'a route marked public is reachable without a token');
  assert.equal((await call(router, fakeReq({ url: '/events' }))).status, 401, 'a route without the flag still requires one');
});

test('ARCH-01 the per-route body cap reaches the handler', async () => {
  const seen = [];
  const { router } = makeRouter({
    extraRoutes: [{
      method: 'POST',
      path: '/api/capped',
      bodyBytes: 1234,
      handler: (_req, res, _url, context) => { seen.push(context.bodyBytes); res.writeHead(200); res.end('ok'); },
    }],
  });
  const res = await call(router, fakeReq({
    url: '/api/capped', method: 'POST', auth: true, headers: { 'content-type': 'application/json' },
  }));
  assert.equal(res.status, 200);
  assert.deepEqual(seen, [1234], 'the handler reads the cap from the route, not a second copy');
});

test('a POST under /api requires JSON before the handler sees it', async () => {
  const { router, calls } = makeRouter();
  const noType = await call(router, fakeReq({ url: '/api/things', method: 'POST', auth: true }));
  assert.equal(noType.status, 415);
  assert.equal(noType.body, JSON.stringify({ error: 'invalid_content_type' }));

  const wrongType = await call(router, fakeReq({ url: '/api/things', method: 'POST', auth: true, headers: { 'content-type': 'text/plain' } }));
  assert.equal(wrongType.status, 415);

  const ok = await call(router, fakeReq({ url: '/api/things', method: 'POST', auth: true, headers: { 'content-type': 'application/json; charset=utf-8' } }));
  assert.equal(ok.status, 200);
  assert.deepEqual(calls, ['post'], 'the content-type gate runs before the handler');
});

test('/api distinguishes an unknown path from an unknown method', async () => {
  const { router } = makeRouter();
  assert.equal((await call(router, fakeReq({ url: '/api/nope', auth: true }))).status, 404);
  assert.equal((await call(router, fakeReq({ url: '/api/nope', method: 'POST', auth: true, headers: { 'content-type': 'application/json' } }))).status, 405);
  assert.equal((await call(router, fakeReq({ url: '/api/things', method: 'DELETE', auth: true }))).status, 405);
});

test('an optional route without a handler falls through to not found', async () => {
  const { router, calls } = makeRouter();
  const res = await call(router, fakeReq({ url: '/mcp', auth: true }));
  assert.equal(res.status, 404);
  assert.deepEqual(calls, []);
});

test('a malformed URL is a 400, not a crash', async () => {
  const { router } = makeRouter();
  const res = await call(router, fakeReq({ url: 'http://[::1', auth: true }));
  assert.equal(res.status, 400);
  assert.equal(res.body, JSON.stringify({ error: 'invalid_url' }));
});

test('a handler error becomes a stable code and never leaks the message', async () => {
  const { router } = makeRouter({
    extraRoutes: [
      { method: 'GET', path: '/api/boom', handler: () => { throw new Error('secret connection string'); } },
      { method: 'GET', path: '/api/teapot', handler: () => { throw new HttpError(418, 'short_and_stout'); } },
    ],
  });
  const boom = await call(router, fakeReq({ url: '/api/boom', auth: true }));
  assert.equal(boom.status, 500);
  assert.equal(boom.body, JSON.stringify({ error: 'internal_error' }));
  assert.equal(boom.body.includes('secret'), false);

  const teapot = await call(router, fakeReq({ url: '/api/teapot', auth: true }));
  assert.equal(teapot.status, 418);
  assert.equal(teapot.body, JSON.stringify({ error: 'short_and_stout' }));
});

test('a failure after headers are sent destroys the socket instead of rewriting them', async () => {
  const { router } = makeRouter({
    extraRoutes: [{
      method: 'GET',
      path: '/api/half',
      handler: (req, res) => { res.writeHead(200); res.end('partial'); throw new Error('late failure'); },
    }],
  });
  const res = await call(router, fakeReq({ url: '/api/half', auth: true }));
  assert.equal(res.destroyed, true);
  assert.equal(res.status, 200, 'the first status stands; it cannot be rewritten mid-stream');
});
