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

function memoryCredentialStore({ failChunkDelete = false } = {}) {
  const values = new Map();
  const store = createCredentialStore({
    platform: 'win32',
    runner: async ({ operation, items, targets }) => {
      if (operation === 'set_many') for (const item of items) values.set(item.target, item.secret);
      if (operation === 'get_many') return { ok: true, values: Object.fromEntries(targets.map((target) => [target, values.get(target) ?? null])) };
      if (operation === 'delete_many') {
        if (failChunkDelete && targets.some((target) => target.includes(':chunk:'))) throw new Error('injected chunk delete failure');
        for (const target of targets) values.delete(target);
      }
      return { ok: true };
    },
  });
  return { values, store };
}

function oversizedMeta(meta, count = 93) {
  return JSON.stringify({
    ...meta,
    stale: Array.from({ length: count }, (_, index) => ({
      generation: `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`,
      chunks: 1,
    })),
  });
}

test('S09 repeated refresh stops before writing an unparseable stale list', async () => {
  const { values, store } = memoryCredentialStore({ failChunkDelete: true });
  let attempts = 0;
  let rejection = null;
  for (let index = 1; index <= 93; index += 1) {
    try {
      await store.set(REF, `TEST_SECRET_${index}`);
      attempts += 1;
    } catch (error) {
      rejection = error;
      break;
    }
  }
  assert.equal(attempts, 92);
  assert.equal(rejection?.code, 'credential_stale_limit');
  assert.equal(rejection?.message.includes('TEST_SECRET_'), false);
  const meta = JSON.parse(values.get(`${REF}:meta`));
  assert.equal(meta.stale.length, 91);
  assert.equal(values.has(`${REF}:pending`), false);
  assert.equal(await store.get(REF), 'TEST_SECRET_92');
});

test('S09 oversized legacy active meta stays readable and refreshes after stale cleanup', async () => {
  const { values, store } = memoryCredentialStore();
  await store.set(REF, 'TEST_SECRET_OLD');
  values.set(`${REF}:meta`, oversizedMeta(JSON.parse(values.get(`${REF}:meta`))));
  assert.equal(await store.get(REF), 'TEST_SECRET_OLD');
  await store.set(REF, 'TEST_SECRET_NEW');
  assert.equal(await store.get(REF), 'TEST_SECRET_NEW');
  assert.deepEqual(JSON.parse(values.get(`${REF}:meta`)).stale, []);
});

test('S09 oversized legacy active meta can be revoked without trusting its stale count', async () => {
  const { values, store } = memoryCredentialStore();
  await store.set(REF, 'TEST_SECRET_OLD');
  const meta = JSON.parse(values.get(`${REF}:meta`));
  values.set(`${REF}:meta`, oversizedMeta(meta));
  await store.delete(REF);
  assert.equal(values.size, 0);
  assert.equal(await store.get(REF), null);
});

test('S09 failed overflow cleanup preserves the readable active credential', async () => {
  const { values, store } = memoryCredentialStore({ failChunkDelete: true });
  await store.set(REF, 'TEST_SECRET_OLD');
  values.set(`${REF}:meta`, oversizedMeta(JSON.parse(values.get(`${REF}:meta`))));
  assert.equal(await store.get(REF), 'TEST_SECRET_OLD');
  await assert.rejects(() => store.set(REF, 'TEST_SECRET_NEW'), (error) => error.code === 'credential_stale_limit');
  await assert.rejects(() => store.delete(REF), (error) => error.code === 'credential_store_error');
  assert.equal(await store.get(REF), 'TEST_SECRET_OLD');
  assert.equal(JSON.parse(values.get(`${REF}:meta`)).stale.length, 93);
});

test('S09 overflow recovery still rejects malformed stale generations', async () => {
  const { values, store } = memoryCredentialStore();
  await store.set(REF, 'TEST_SECRET_OLD');
  const meta = JSON.parse(values.get(`${REF}:meta`));
  values.set(`${REF}:meta`, JSON.stringify({ ...meta, stale: [{ generation: 'not-a-uuid', chunks: 1 }] }));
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
