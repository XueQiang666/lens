import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import {
  isTrustedSenderUrl,
  parseSseFrame,
  requestLoopback,
  validateRequest,
} from '../desktop/ipc-bridge.mjs';

test('D17-4 isTrustedSenderUrl anchors to the app renderer root when provided', () => {
  const root = 'D:/work/alpha/desktop/renderer';
  assert.equal(isTrustedSenderUrl('file:///D:/work/alpha/desktop/renderer/index.html', root), true);
  assert.equal(isTrustedSenderUrl('file:///D:/work/alpha/desktop/renderer/dashboard.html', root), true);
  // A foreign page that merely contains the substring must NOT be trusted.
  assert.equal(isTrustedSenderUrl('file:///C:/evil/desktop/renderer/page.html', root), false);
  assert.equal(isTrustedSenderUrl('file:///D:/work/alpha/desktop/renderer-evil/x.html', root), false);
  assert.equal(isTrustedSenderUrl('https://example.com/desktop/renderer/x.html', root), false);
  // Backslash normalization still works.
  assert.equal(isTrustedSenderUrl('file:///D:\\work\\alpha\\desktop\\renderer\\index.html', root), true);
  // Without a root the legacy substring rule applies (backward compatible).
  assert.equal(isTrustedSenderUrl('file:///D:/work/alpha/desktop/renderer/index.html'), true);
});

test('D17-4 encoded install paths (spaces, non-ASCII) are still trusted', () => {
  const spaced = 'D:/Program Files/Lens/resources/app.asar/desktop/renderer';
  assert.equal(
    isTrustedSenderUrl('file:///D:/Program%20Files/Lens/resources/app.asar/desktop/renderer/index.html', spaced),
    true,
    'an install under Program Files must not read as untrusted',
  );
  const chinese = 'C:/Users/me/安装目录/Lens/desktop/renderer';
  assert.equal(
    isTrustedSenderUrl('file:///C:/Users/me/%E5%AE%89%E8%A3%85%E7%9B%AE%E5%BD%95/Lens/desktop/renderer/index.html', chinese),
    true,
  );
  // A foreign directory that only shares the encoded prefix stays untrusted.
  assert.equal(isTrustedSenderUrl('file:///D:/Program%20Files/Evil/desktop/renderer/index.html', spaced), false);
});

test('bridge forwards whitelisted read models and the two mutating endpoints', () => {
  for (const path of [
    '/snapshot',
    '/health',
    '/api/dimensions',
    '/api/report?kind=daily&range=7d',
    '/api/query?rows=1&limit=12',
    '/api/collectors',
    '/api/alerts?limit=200',
  ]) {
    assert.deepEqual(validateRequest({ path }), { path, method: 'GET' }, `${path} must be allowed`);
  }
  assert.deepEqual(validateRequest({ path: '/api/alerts/mute', method: 'post' }), { path: '/api/alerts/mute', method: 'POST' });
  assert.deepEqual(validateRequest({ path: '/api/collectors', method: 'POST' }), { path: '/api/collectors', method: 'POST' });
});

test('bridge rejects schemes, traversal, unknown paths and non-GET/POST', () => {
  const bad = [
    { path: 'http://127.0.0.1:8787/snapshot' },
    { path: '//evil.example/snapshot' },
    { path: '/api/../secret' },
    { path: '/events' },
    { path: '/api' },
    { path: '/snapshot#frag' },
    { path: '/api/report?x=1\nHost: evil' },
    { path: '/api/query', method: 'DELETE' },
    { path: '/api/query', method: 'PUT' },
    { path: '/snapshot', method: 'POST' },
    { path: 42 },
    {},
  ];
  for (const payload of bad) {
    assert.throws(() => validateRequest(payload), Error, `must reject ${JSON.stringify(payload)}`);
  }
});

test('D41 encoded traversal, separators and double encoding are rejected for GET and POST', () => {
  const bad = [
    '/api/%2e%2e/events',
    '/api/%2E%2E/events',
    '/api/%252e%252e/events',
    '/api/%2e%2e%2fevents',
    '/api/%2F..%2Fevents',
    '/api/%5c..%5cevents',
    '/api\\..\\events',
    '/api/%c0%ae%c0%ae/events',
    '/api/%',
  ];
  for (const path of bad) {
    assert.throws(() => validateRequest({ path }), Error, `GET must reject ${path}`);
    assert.throws(() => validateRequest({ path, method: 'POST' }), Error, `POST must reject ${path}`);
  }
  assert.deepEqual(validateRequest({ path: '/api/report?kind=cost&project=a%2Fb' }), {
    path: '/api/report?kind=cost&project=a%2Fb', method: 'GET',
  });
});

test('D35 requestLoopback forwards the boot token without putting it in the URL', async () => {
  let seen = null;
  const server = http.createServer((req, res) => {
    seen = { url: req.url, authorization: req.headers.authorization };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const token = 'bridge-token-0123456789abcdef0123456789abcdef';
    const result = await requestLoopback({ port: server.address().port, token, payload: { path: '/api/query?range=7d' } });
    assert.equal(result.ok, true);
    assert.deepEqual(seen, { url: '/api/query?range=7d', authorization: `Bearer ${token}` });
    assert.equal(seen.url.includes(token), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('requestLoopback resolves transport failures instead of throwing', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/api/collectors' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, echoed: JSON.parse(body) }));
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"value":7}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const read = await requestLoopback({ port, payload: { path: '/snapshot' } });
    assert.equal(read.ok, true);
    assert.deepEqual(read.json, { value: 7 });

    const write = await requestLoopback({ port, payload: { path: '/api/collectors', method: 'POST', body: { source: 'zcode', enabled: false } } });
    assert.equal(write.ok, true);
    assert.deepEqual(write.json.echoed, { source: 'zcode', enabled: false });

    const blocked = await requestLoopback({ port, payload: { path: '/events' } });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // Port with nothing listening: a stopped serve must degrade to 重连中, not crash.
  const dead = await requestLoopback({ port: 1, payload: { path: '/snapshot' }, timeoutMs: 2000 });
  assert.equal(dead.ok, false);
  assert.equal(dead.status, 0);
});

test('parseSseFrame keeps event/data and drops heartbeat comments', () => {
  assert.deepEqual(parseSseFrame('event: alert\ndata: {"message":"x"}'), { event: 'alert', data: '{"message":"x"}', id: null });
  assert.deepEqual(parseSseFrame('data: {"seq":1}'), { event: 'usage', data: '{"seq":1}', id: null });
  assert.equal(parseSseFrame(': ping'), null);
  assert.equal(parseSseFrame(''), null);
});

test('D16 parseSseFrame extracts the SSE id for Last-Event-ID resume', () => {
  assert.deepEqual(parseSseFrame('id: 42\nevent: usage\ndata: {"seq":42}'), { event: 'usage', data: '{"seq":42}', id: '42' });
  assert.equal(parseSseFrame('id: 42'), null, 'id without data carries no payload');
  assert.deepEqual(parseSseFrame('event: alert\ndata: {}'), { event: 'alert', data: '{}', id: null });
});

test('only own file:// renderer pages are trusted bridge senders', () => {
  assert.equal(isTrustedSenderUrl('file:///D:/work/alpha/desktop/renderer/dashboard.html'), true);
  assert.equal(isTrustedSenderUrl('file:///D:/work/alpha/desktop/renderer/index.html'), true);
  assert.equal(isTrustedSenderUrl('https://evil.example/app.html'), false);
  assert.equal(isTrustedSenderUrl('file:///D:/work/alpha/desktop/main.mjs'), false);
  assert.equal(isTrustedSenderUrl(''), false);
  assert.equal(isTrustedSenderUrl(undefined), false);
});
