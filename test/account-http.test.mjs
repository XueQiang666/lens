import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createAccountHttpClient } from '../src/accounts/http.mjs';

const ORIGIN = 'https://api.example.test';

function jsonResponse(value, init = {}) {
  return new Response(JSON.stringify(value), { status: 200, headers: { 'Content-Type': 'application/json' }, ...init });
}

test('account HTTP client only calls configured HTTPS origins', async () => {
  const calls = [];
  const client = createAccountHttpClient({ allowedOrigins: [ORIGIN], fetchImpl: async (url, init) => { calls.push({ url, init }); return jsonResponse({ ok: true }); } });
  const result = await client.requestJson({ url: `${ORIGIN}/v1/quota`, headers: { Authorization: 'Bearer test' } });
  assert.deepEqual(result, { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.headers['User-Agent'], 'Lens/account-client');
  for (const url of ['http://api.example.test/v1/quota', 'https://evil.example/v1/quota', `${ORIGIN}:444/v1/quota`, 'not-a-url']) {
    await assert.rejects(() => client.requestJson({ url }), /invalid account API URL/);
  }
});

test('account HTTP client rejects cross-origin redirects and follows same-origin redirects', async () => {
  let count = 0;
  const client = createAccountHttpClient({
    allowedOrigins: [ORIGIN],
    fetchImpl: async (url) => {
      count += 1;
      if (count === 1) return new Response(null, { status: 302, headers: { Location: '/v2/quota' } });
      return jsonResponse({ ok: true });
    },
  });
  assert.deepEqual(await client.requestJson({ url: `${ORIGIN}/v1/quota` }), { ok: true });
  assert.equal(count, 2);

  const cross = createAccountHttpClient({ allowedOrigins: [ORIGIN], fetchImpl: async () => new Response(null, { status: 302, headers: { Location: 'https://evil.example/steal' } }) });
  await assert.rejects(() => cross.requestJson({ url: `${ORIGIN}/v1/quota` }), /cross-origin redirect/);
});

test('account HTTP client rejects cookie headers, secret query parameters and unsupported methods', async () => {
  const client = createAccountHttpClient({ allowedOrigins: [ORIGIN], fetchImpl: async () => jsonResponse({ ok: true }) });
  await assert.rejects(() => client.requestJson({ url: `${ORIGIN}/v1/quota`, headers: { Cookie: 'session=secret' } }), /unsupported account API header/);
  await assert.rejects(() => client.requestJson({ url: `${ORIGIN}/v1/quota?access_token=secret` }), /secret query parameter/);
  for (const key of ['cookie', 'session', 'session_id', 'code', 'auth', 'jwt']) {
    await assert.rejects(() => client.requestJson({ url: `${ORIGIN}/v1/quota?${key}=secret` }), /secret query parameter/, key);
  }
  await assert.rejects(() => client.requestJson({ url: `${ORIGIN}/v1/quota`, method: 'DELETE' }), /unsupported account API method/);
});

test('account HTTP client caps request bodies before calling fetch', async () => {
  let called = false;
  const client = createAccountHttpClient({ allowedOrigins: [ORIGIN], maxBodyBytes: 8, fetchImpl: async () => { called = true; return jsonResponse({ ok: true }); } });
  await assert.rejects(() => client.requestJson({ url: `${ORIGIN}/v1/quota`, method: 'POST', body: { value: 'too-large' } }), /request body too large/);
  assert.equal(called, false);
});

test('account HTTP client caps response bytes and never exposes auth headers in errors', async () => {
  const client = createAccountHttpClient({
    allowedOrigins: [ORIGIN], maxResponseBytes: 8,
    fetchImpl: async () => new Response('too-large-response', { status: 200 }),
  });
  await assert.rejects(() => client.requestJson({ url: `${ORIGIN}/v1/quota`, headers: { Authorization: 'Bearer TEST_SECRET_CANARY' } }), (error) => {
    assert.equal(error.code, 'response_too_large');
    assert.equal(error.message.includes('TEST_SECRET_CANARY'), false);
    return true;
  });
});

test('account HTTP client timeout includes response body reads', async () => {
  const client = createAccountHttpClient({
    allowedOrigins: [ORIGIN],
    timeoutMs: 10,
    fetchImpl: async (url, { signal }) => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{'));
        signal.addEventListener('abort', () => controller.error(new Error('aborted')), { once: true });
      },
    }), { status: 200 }),
  });
  await assert.rejects(() => client.requestJson({ url: `${ORIGIN}/v1/quota` }), (error) => {
    assert.equal(error.code, 'account_api_timeout');
    return true;
  });
});
