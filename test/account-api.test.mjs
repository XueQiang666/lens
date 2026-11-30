import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { createAccountService } from '../src/accounts/service.mjs';
import { createAccount } from '../src/accounts/store.mjs';
import { RingBuffer } from '../src/realtime/ring-buffer.mjs';
import { createRealtimeServer } from '../src/realtime/server.mjs';
import { TEST_AUTH_TOKEN, authHeaders, makeTempHome } from './helpers.mjs';

function request(port, path, { method = 'GET', headers = authHeaders(), body = null } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === null ? null : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path, method, headers: { ...headers, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) } }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: text }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

test('account API lists sanitized accounts and revokes only after explicit confirmation', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  const values = new Map();
  const account = createAccount(db, { source: 'qoder', alias: 'Qoder A', providerSubjectHash: 'a'.repeat(64), now: '2026-11-27T10:00:00.000Z' });
  const service = createAccountService({ db, credentialStore: {
    async set(ref, secret) { values.set(ref, secret); },
    async get(ref) { return values.get(ref) ?? null; },
    async delete(ref) { values.delete(ref); },
  } });
  await service.authorize(account.account_id, 'TEST_SECRET_CANARY');
  const server = createRealtimeServer({ authToken: TEST_AUTH_TOKEN, dbPath, db, config: { timezone: 'Asia/Shanghai' }, ring: new RingBuffer(10), port: 0, accountService: service });
  const port = await server.listen();
  try {
    const unauth = await request(port, '/api/accounts', { headers: {} });
    assert.equal(unauth.status, 401);
    const listed = await request(port, '/api/accounts');
    assert.equal(listed.status, 200);
    const payload = JSON.parse(listed.body);
    assert.equal(payload.accounts.length, 1);
    assert.equal(payload.accounts[0].status, 'authorized');
    assert.equal(Object.hasOwn(payload.accounts[0], 'credential_ref'), false);
    assert.equal(Object.hasOwn(payload.accounts[0], 'provider_subject_hash'), false);
    assert.equal(listed.body.includes('TEST_SECRET_CANARY'), false);

    const rejected = await request(port, '/api/accounts/revoke', { method: 'POST', body: { accountId: account.account_id } });
    assert.equal(rejected.status, 400);
    const revoked = await request(port, '/api/accounts/revoke', { method: 'POST', body: { accountId: account.account_id, confirm: true } });
    assert.equal(revoked.status, 200);
    assert.equal(JSON.parse(revoked.body).account.status, 'revoked');
    assert.equal(values.has(account.credential_ref), false);
    const missing = await request(port, '/api/accounts/revoke', { method: 'POST', body: { accountId: 'missing-account', confirm: true } });
    assert.equal(missing.status, 404);
    assert.deepEqual(JSON.parse(missing.body), { error: 'account_not_found' });
  } finally {
    await server.close();
    closeDatabase(db);
    cleanup();
  }
});
