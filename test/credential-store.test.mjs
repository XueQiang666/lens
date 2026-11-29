import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createCredentialStore, powerShellPath } from '../src/accounts/credential-store.mjs';

const REF = 'lens:account:11111111-1111-4111-8111-111111111111';

test('credential store saves, reads and deletes through an injected operating-system adapter', async () => {
  const values = new Map();
  const store = createCredentialStore({
    platform: 'win32',
    runner: async ({ operation, target, secret, items, targets }) => {
      if (operation === 'set_many') for (const item of items) values.set(item.target, item.secret);
      if (operation === 'get_many') return { ok: true, values: Object.fromEntries(targets.map((target) => [target, values.get(target) ?? null])) };
      if (operation === 'delete_many') for (const item of targets) values.delete(item);
      return { ok: true };
    },
  });
  await store.set(REF, 'TEST_SECRET_CANARY');
  assert.equal(await store.get(REF), 'TEST_SECRET_CANARY');
  await store.delete(REF);
  assert.equal(await store.get(REF), null);
});

test('credential store chunks long secrets and removes every chunk on delete', async () => {
  const values = new Map();
  const store = createCredentialStore({
    platform: 'win32',
    runner: async ({ operation, target, secret, items, targets }) => {
      if (operation === 'set_many') for (const item of items) values.set(item.target, item.secret);
      if (operation === 'get_many') return { ok: true, values: Object.fromEntries(targets.map((target) => [target, values.get(target) ?? null])) };
      if (operation === 'delete_many') for (const item of targets) values.delete(item);
      return { ok: true };
    },
  });
  const secret = 'TEST_SECRET_CANARY_'.repeat(80);
  await store.set(REF, secret);
  assert.ok(values.size > 2);
  assert.ok([...values.values()].every((value) => Buffer.byteLength(value) <= 480));
  assert.equal(await store.get(REF), secret);
  await store.delete(REF);
  assert.equal(values.size, 0);
});

test('S08 PowerShell resolves only to an absolute system path', () => {
  assert.equal(powerShellPath('win32', { SystemRoot: 'C:\\Windows' }), 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.equal(powerShellPath('win32', {}), null);
  assert.equal(powerShellPath('linux', { SystemRoot: 'C:\\Windows' }), null);
});

test('S10 credential writes publish pending meta before chunks and recover pending deletes', async () => {
  const values = new Map();
  const states = [];
  const store = createCredentialStore({
    platform: 'win32',
    runner: async ({ operation, items, targets }) => {
      if (operation === 'set_many') {
        for (const item of items) {
          values.set(item.target, item.secret);
          if (item.target.endsWith(':meta') || item.target.endsWith(':pending')) states.push(JSON.parse(item.secret).state);
        }
      }
      if (operation === 'get_many') return { ok: true, values: Object.fromEntries(targets.map((target) => [target, values.get(target) ?? null])) };
      if (operation === 'delete_many') for (const target of targets) values.delete(target);
      return { ok: true };
    },
  });
  await store.set(REF, 'TEST_SECRET_CANARY');
  assert.deepEqual(states, ['pending', 'active']);
  const meta = JSON.parse(values.get(`${REF}:meta`));
  const orphanGeneration = '22222222-2222-4222-8222-222222222222';
  values.set(`${REF}:chunk:${orphanGeneration}:0`, Buffer.from('orphan').toString('base64'));
  values.delete(`${REF}:meta`);
  values.set(`${REF}:pending`, JSON.stringify({
    ...meta,
    state: 'pending',
    generations: [{ generation: meta.generation, chunks: meta.chunks }, { generation: orphanGeneration, chunks: 1 }],
  }));
  assert.equal(await store.get(REF), null);
  await store.delete(REF);
  assert.equal(values.size, 0);
});

test('credential store rejects invalid references and fails closed on unsupported platforms', async () => {
  const store = createCredentialStore({ platform: 'linux', runner: async () => ({ ok: true }) });
  await assert.rejects(() => store.set('bad-ref', 'secret'), /invalid credential reference/);
  await assert.rejects(() => store.set(REF, 'secret'), /credential store unavailable/);
});

test('credential store never includes operating-system error details', async () => {
  const store = createCredentialStore({
    platform: 'win32',
    runner: async () => ({ ok: false, error: 'TEST_SECRET_CANARY failed' }),
  });
  await assert.rejects(() => store.set(REF, 'TEST_SECRET_CANARY'), (error) => {
    assert.equal(error.code, 'credential_store_error');
    assert.equal(error.message.includes('TEST_SECRET_CANARY'), false);
    return true;
  });
});

test('failed credential refresh preserves the previous active generation', async () => {
  for (const failure of ['chunks', 'meta']) {
    const values = new Map();
    let fail = false;
    const store = createCredentialStore({
      platform: 'win32',
      runner: async ({ operation, items, targets }) => {
        if (operation === 'set_many') {
          if (fail && ((failure === 'chunks' && items.some((item) => item.target.includes(':chunk:')))
            || (failure === 'meta' && items.some((item) => item.target.endsWith(':meta'))))) {
            throw new Error('injected write failure');
          }
          for (const item of items) values.set(item.target, item.secret);
        }
        if (operation === 'get_many') return { ok: true, values: Object.fromEntries(targets.map((target) => [target, values.get(target) ?? null])) };
        if (operation === 'delete_many') for (const target of targets) values.delete(target);
        return { ok: true };
      },
    });
    await store.set(REF, 'TEST_SECRET_CANARY_OLD');
    fail = true;
    await assert.rejects(() => store.set(REF, 'TEST_SECRET_CANARY_NEW'), /injected write failure/);
    assert.equal(await store.get(REF), 'TEST_SECRET_CANARY_OLD');
  }
});

test('credential store rejects malformed chunk encoding instead of decoding it silently', async () => {
  const values = new Map();
  const store = createCredentialStore({
    platform: 'win32',
    runner: async ({ operation, items, targets }) => {
      if (operation === 'set_many') for (const item of items) values.set(item.target, item.secret);
      if (operation === 'get_many') return { ok: true, values: Object.fromEntries(targets.map((target) => [target, values.get(target) ?? null])) };
      if (operation === 'delete_many') for (const target of targets) values.delete(target);
      return { ok: true };
    },
  });
  await store.set(REF, 'TEST_SECRET_CANARY');
  const chunk = [...values.keys()].find((target) => target.includes(':chunk:'));
  values.set(chunk, '!!!!');
  await assert.rejects(() => store.get(REF), (error) => error.code === 'credential_store_error');
});

test('failed chunk cleanup leaves a deletion tombstone and fails the revoke', async () => {
  const values = new Map();
  let failDelete = false;
  const store = createCredentialStore({
    platform: 'win32',
    runner: async ({ operation, items, targets }) => {
      if (operation === 'set_many') for (const item of items) values.set(item.target, item.secret);
      if (operation === 'get_many') return { ok: true, values: Object.fromEntries(targets.map((target) => [target, values.get(target) ?? null])) };
      if (operation === 'delete_many') {
        if (failDelete) throw new Error('injected delete failure');
        for (const target of targets) values.delete(target);
      }
      return { ok: true };
    },
  });
  await store.set(REF, 'TEST_SECRET_CANARY');
  failDelete = true;
  await assert.rejects(() => store.delete(REF), (error) => error.code === 'credential_store_error');
  assert.equal(await store.get(REF), null);
  assert.equal(JSON.parse(values.get(`${REF}:meta`)).state, 'deleted');
});
