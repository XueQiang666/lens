import assert from 'node:assert/strict';
import { test } from 'node:test';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { createAccountService } from '../src/accounts/service.mjs';
import { createAccount } from '../src/accounts/store.mjs';
import { makeTempHome } from './helpers.mjs';

function memoryCredentials() {
  const values = new Map();
  return {
    values,
    store: {
      async set(ref, secret) { values.set(ref, secret); },
      async get(ref) { return values.get(ref) ?? null; },
      async delete(ref) { values.delete(ref); },
    },
  };
}

test('account service authorizes, refreshes and revokes without returning secrets', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  const { values, store } = memoryCredentials();
  try {
    const account = createAccount(db, { source: 'qoder', alias: 'Qoder A', now: '2026-11-27T10:00:00.000Z' });
    const service = createAccountService({ db, credentialStore: store });
    await service.authorize(account.account_id, 'TEST_SECRET_CANARY_A');
    assert.equal(values.get(account.credential_ref), 'TEST_SECRET_CANARY_A');
    assert.equal(service.get(account.account_id).status, 'authorized');
    await service.refresh(account.account_id, 'TEST_SECRET_CANARY_B');
    assert.equal(values.get(account.credential_ref), 'TEST_SECRET_CANARY_B');
    await service.revoke(account.account_id);
    assert.equal(values.has(account.credential_ref), false);
    assert.equal(service.get(account.account_id).status, 'revoked');
    assert.equal(JSON.stringify(service.list()).includes('TEST_SECRET_CANARY'), false);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D162 two service instances serialize account refresh across processes', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  const values = new Map();
  const store = {
    async set(ref, secret) {
      if (secret === 'OLD_SECRET') await new Promise((resolve) => setTimeout(resolve, 40));
      values.set(ref, secret);
    },
    async get(ref) { return values.get(ref) ?? null; },
    async delete(ref) { values.delete(ref); },
  };
  try {
    const account = createAccount(db, { source: 'qoder', alias: 'Qoder A', now: '2026-11-27T10:00:00.000Z' });
    const first = createAccountService({ db, credentialStore: store, lockDir: dbPath.slice(0, -3) + '-locks' });
    const second = createAccountService({ db, credentialStore: store, lockDir: dbPath.slice(0, -3) + '-locks' });
    await first.authorize(account.account_id, 'BASE');
    const older = first.refresh(account.account_id, 'OLD_SECRET');
    await new Promise((resolve) => setTimeout(resolve, 10));
    const newer = second.refresh(account.account_id, 'NEW_SECRET');
    await Promise.all([older, newer]);
    assert.equal(values.get(account.credential_ref), 'NEW_SECRET', 'the later process must win, not the slower write');
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('account service rejects invalid refresh before writing a credential', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  const { values, store } = memoryCredentials();
  try {
    const account = createAccount(db, { source: 'qoder', alias: 'Qoder A', now: '2026-11-27T10:00:00.000Z' });
    const service = createAccountService({ db, credentialStore: store });
    await assert.rejects(() => service.refresh(account.account_id, 'TEST_SECRET_CANARY'), /invalid account authorization transition/);
    assert.equal(values.has(account.credential_ref), false);
    assert.equal(service.get(account.account_id).status, 'pending');
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('account service sanitizes untrusted error codes before audit', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const account = createAccount(db, { source: 'qoder', alias: 'Qoder A', now: '2026-11-27T10:00:00.000Z' });
    const service = createAccountService({ db, credentialStore: {
      async set() { throw Object.assign(new Error('failure'), { code: 'Bearer TEST_SECRET_CANARY' }); },
      async get() { return null; },
      async delete() {},
    } });
    await assert.rejects(() => service.authorize(account.account_id, 'TEST_SECRET_CANARY'), (error) => {
      assert.equal(error.code, 'account_operation_failed');
      return true;
    });
    assert.equal(JSON.stringify(service.get(account.account_id)).includes('TEST_SECRET_CANARY'), false);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('account service failed authorization leaves no credential and records a sanitized failure', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const account = createAccount(db, { source: 'qoder', alias: 'Qoder A', now: '2026-11-27T10:00:00.000Z' });
    const service = createAccountService({ db, credentialStore: {
      async set() { throw Object.assign(new Error('secret_key=TEST_SECRET_CANARY failure'), { code: 'credential_store_error' }); },
      async get() { return null; },
      async delete() {},
    } });
    await assert.rejects(() => service.authorize(account.account_id, 'TEST_SECRET_CANARY'), (error) => {
      assert.equal(error.code, 'credential_store_error');
      assert.equal(error.message.includes('TEST_SECRET_CANARY'), false);
      assert.equal(error.cause.includes('TEST_SECRET_CANARY'), false);
      return true;
    });
    const stored = service.get(account.account_id);
    assert.equal(stored.status, 'pending');
    assert.equal(stored.audit[0].result, 'failure');
    assert.equal(JSON.stringify(stored).includes('TEST_SECRET_CANARY'), false);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('account service serializes refresh and revoke for the same account', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  const { values, store } = memoryCredentials();
  try {
    const account = createAccount(db, { source: 'qoder', alias: 'Qoder A', now: '2026-11-27T10:00:00.000Z' });
    const service = createAccountService({ db, credentialStore: store });
    await service.authorize(account.account_id, 'TEST_SECRET_CANARY_OLD');
    let release;
    let started;
    const gate = new Promise((resolve) => { release = resolve; });
    const refreshStarted = new Promise((resolve) => { started = resolve; });
    store.set = async (ref, secret) => {
      if (secret === 'TEST_SECRET_CANARY_NEW') {
        started();
        await gate;
      }
      values.set(ref, secret);
    };
    const refresh = service.refresh(account.account_id, 'TEST_SECRET_CANARY_NEW');
    await refreshStarted;
    const revoke = service.revoke(account.account_id);
    release();
    await Promise.all([refresh, revoke]);
    assert.equal(values.has(account.credential_ref), false);
    assert.equal(service.get(account.account_id).status, 'revoked');
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('account status and audit roll back together when audit insertion fails', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  const { values, store } = memoryCredentials();
  try {
    const account = createAccount(db, { source: 'qoder', alias: 'Qoder A', now: '2026-11-27T10:00:00.000Z' });
    const service = createAccountService({ db, credentialStore: store });
    db.exec("CREATE TRIGGER fail_account_audit BEFORE INSERT ON account_audit BEGIN SELECT RAISE(ABORT, 'audit failed'); END");
    await assert.rejects(() => service.authorize(account.account_id, 'TEST_SECRET_CANARY'));
    assert.equal(service.get(account.account_id).status, 'pending');
    assert.equal(values.has(account.credential_ref), false);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('failed refresh status update restores the previous credential', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  const { values, store } = memoryCredentials();
  try {
    const account = createAccount(db, { source: 'qoder', alias: 'Qoder A', now: '2026-11-27T10:00:00.000Z' });
    const service = createAccountService({ db, credentialStore: store });
    await service.authorize(account.account_id, 'TEST_SECRET_CANARY_OLD');
    db.exec("CREATE TRIGGER fail_account_audit BEFORE INSERT ON account_audit BEGIN SELECT RAISE(ABORT, 'audit failed'); END");
    await assert.rejects(() => service.refresh(account.account_id, 'TEST_SECRET_CANARY_NEW'));
    assert.equal(service.get(account.account_id).status, 'authorized');
    assert.equal(values.get(account.credential_ref), 'TEST_SECRET_CANARY_OLD');
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('credential read failure does not delete or replace the existing credential', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  const { values, store } = memoryCredentials();
  try {
    const account = createAccount(db, { source: 'qoder', alias: 'Qoder A', now: '2026-11-27T10:00:00.000Z' });
    const service = createAccountService({ db, credentialStore: store });
    await service.authorize(account.account_id, 'TEST_SECRET_CANARY_OLD');
    store.get = async () => { throw Object.assign(new Error('read failed'), { code: 'credential_store_error' }); };
    await assert.rejects(() => service.refresh(account.account_id, 'TEST_SECRET_CANARY_NEW'), (error) => error.code === 'credential_store_error');
    await assert.rejects(() => service.revoke(account.account_id), (error) => error.code === 'credential_store_error');
    assert.equal(service.get(account.account_id).status, 'authorized');
    assert.equal(values.get(account.credential_ref), 'TEST_SECRET_CANARY_OLD');
  } finally {
    closeDatabase(db);
    cleanup();
  }
});
