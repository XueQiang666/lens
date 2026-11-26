import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import {
  createAccount, getAccount, listAccounts, recordAccountAudit,
  recordSyncFailure, recordSyncStart, recordSyncSuccess, updateAccountStatus,
} from '../src/accounts/store.mjs';
import { makeTempHome, runCli } from './helpers.mjs';

const NOW = '2026-11-27T10:00:00.000Z';

test('account store isolates multiple accounts and never returns credential material', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const first = createAccount(db, { source: 'qoder', alias: 'Qoder A', providerSubjectHash: 'a'.repeat(64), now: NOW });
    const second = createAccount(db, { source: 'qoder', alias: 'Qoder B', providerSubjectHash: 'b'.repeat(64), now: NOW });
    assert.notEqual(first.account_id, second.account_id);
    assert.match(first.credential_ref, /^lens:account:/);
    assert.equal(Object.hasOwn(first, 'access_token'), false);
    assert.equal(Object.hasOwn(first, 'refresh_token'), false);
    assert.equal(listAccounts(db).length, 2);
    assert.throws(() => createAccount(db, { source: 'qoder', alias: 'Duplicate', providerSubjectHash: 'a'.repeat(64), now: NOW }), /UNIQUE/);
    assert.throws(() => createAccount(db, { source: 'qoder', alias: 'Raw identity', providerSubjectHash: 'person@example.test', now: NOW }), /invalid providerSubjectHash/);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('cli accounts list emits only sanitized account fields', () => {
  const { dbPath, env, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    createAccount(db, { source: 'qoder', alias: 'Qoder A', providerSubjectHash: 'a'.repeat(64), now: NOW });
  } finally {
    closeDatabase(db);
  }
  try {
    const result = runCli(['accounts', 'list', '--json', '--db', dbPath], { env });
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.accounts.length, 1);
    assert.equal(result.stdout.includes('credential_ref'), false);
    assert.equal(result.stdout.includes('provider_subject_hash'), false);
  } finally {
    cleanup();
  }
});

test('cli accounts list exports sanitized CSV without credential references', () => {
  const { dir, dbPath, env, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    createAccount(db, { source: 'qoder', alias: 'Qoder A', providerSubjectHash: 'a'.repeat(64), now: NOW });
    const account = listAccounts(db)[0];
    recordSyncFailure(db, account.account_id, { errorCode: 'timeout', now: NOW });
  } finally {
    closeDatabase(db);
  }
  try {
    const out = join(dir, 'accounts.csv');
    const result = runCli(['accounts', 'list', '--out', out, '--json', '--db', dbPath], { env });
    assert.equal(result.status, 0, result.stderr);
    const text = readFileSync(out, 'utf8');
    assert.ok(text.includes('account_id,source,alias,status'));
    assert.equal(text.includes('credential_ref'), false);
    assert.equal(text.includes('provider_subject_hash'), false);
    assert.equal(text.includes('last_error_code'), false);
  } finally {
    cleanup();
  }
});

test('account audit rejects free-form error details', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const account = createAccount(db, { source: 'qoder', alias: 'Qoder A', now: NOW });
    assert.throws(() => recordAccountAudit(db, { accountId: account.account_id, action: 'sync', result: 'failure', errorCode: 'TEST_SECRET_CANARY', now: NOW }), /invalid errorCode/);
    assert.throws(() => recordSyncFailure(db, account.account_id, { errorCode: 'Bearer TEST_SECRET_CANARY', now: NOW }), /invalid errorCode/);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('account status changes and sync state are auditable', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const account = createAccount(db, { source: 'qoder', alias: 'Qoder A', now: NOW });
    updateAccountStatus(db, account.account_id, 'authorize', { now: NOW });
    recordAccountAudit(db, { accountId: account.account_id, action: 'authorize', result: 'success', now: NOW });
    recordSyncStart(db, account.account_id, { now: NOW });
    recordSyncFailure(db, account.account_id, { errorCode: 'timeout', retryAt: '2026-11-27T10:01:00.000Z', now: NOW });
    recordSyncSuccess(db, account.account_id, { now: '2026-11-27T10:02:00.000Z' });
    const stored = getAccount(db, account.account_id);
    assert.equal(stored.status, 'authorized');
    assert.equal(stored.sync.consecutive_failures, 0);
    assert.equal(stored.sync.next_retry_at, null);
    assert.equal(stored.audit[0].action, 'authorize');
  } finally {
    closeDatabase(db);
    cleanup();
  }
});
