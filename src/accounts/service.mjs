import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { acquireFileMutex } from '../store/file-mutex.mjs';
import { nextAccountStatus } from './authorization.mjs';
import { redactAccountText } from './redact.mjs';
import { getAccount, listAccounts, recordAccountAudit, updateAccountStatus } from './store.mjs';
import { HttpError } from '../http-error.mjs';

function safeFailure(error, fallback = 'account_operation_failed') {
  const wrapped = new Error(fallback);
  wrapped.code = typeof error?.code === 'string' && /^[a-z0-9_.:-]{1,120}$/.test(error.code) ? error.code : fallback;
  Object.defineProperty(wrapped, 'cause', { value: redactAccountText(String(error?.message ?? fallback)), configurable: true });
  return wrapped;
}

export function createAccountService({ db, credentialStore, lockDir = null }) {
  if (!db || !credentialStore) throw new Error('account service requires db and credentialStore');
  const queues = new Map();
  if (lockDir) mkdirSync(lockDir, { recursive: true });
  const requireAccount = (accountId) => {
    const account = getAccount(db, accountId);
    if (!account) throw new HttpError(404, 'account_not_found', 'account not found');
    return account;
  };
  const serialize = (accountId, operation) => {
    const previous = queues.get(accountId) ?? Promise.resolve();
    // The in-process queue cannot coordinate two CLI/serve processes. Both
    // derive the same lock path and take turns across the credential write and
    // status CAS, so an older refresh cannot land after a newer one (D162).
    const guarded = async () => {
      if (!lockDir) return operation();
      const lockPath = join(lockDir, `account-${createHash('sha256').update(accountId).digest('hex').slice(0, 32)}.lock`);
      let release = null;
      for (let attempt = 0; !release; attempt += 1) {
        try {
          release = acquireFileMutex(lockPath, { code: 'account_operation_busy', message: 'another process is changing this account' });
        } catch (error) {
          if (error?.code !== 'account_operation_busy' || attempt >= 100) throw error;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }
      try { return await operation(); } finally { release(); }
    };
    const run = previous.then(guarded, guarded);
    const tail = run.then(() => undefined, () => undefined);
    queues.set(accountId, tail);
    tail.then(() => {
      if (queues.get(accountId) === tail) queues.delete(accountId);
    });
    return run;
  };
  const failure = (accountId, action, error, now = null) => {
    const safe = safeFailure(error);
    recordAccountAudit(db, { accountId, action, result: 'failure', errorCode: safe.code, now });
    return safe;
  };
  const compensate = async (account, secret, secretKnown) => {
    try {
      const current = getAccount(db, account.account_id);
      if (secretKnown && typeof secret === 'string' && secret && current && ['authorized', 'expired'].includes(current.status)) {
        await credentialStore.set(account.credential_ref, secret);
      } else {
        await credentialStore.delete(account.credential_ref);
      }
    } catch {
      try { await credentialStore.delete(account.credential_ref); } catch { /* preserve the original failure */ }
    }
  };
  return {
    list() {
      return listAccounts(db).map(({ provider_subject_hash, credential_ref, ...account }) => account);
    },
    get(accountId) {
      const account = requireAccount(accountId);
      const { provider_subject_hash, credential_ref, ...safe } = account;
      return safe;
    },
    async authorize(accountId, secret, { now = null } = {}) {
      return serialize(accountId, async () => {
        const account = requireAccount(accountId);
        nextAccountStatus(account.status, 'authorize');
        try {
          await credentialStore.set(account.credential_ref, secret);
          updateAccountStatus(db, accountId, 'authorize', { now, expectedStatus: account.status });
        } catch (error) {
          await compensate(account, null, false);
          throw failure(accountId, 'authorize', error, now);
        }
        return this.get(accountId);
      });
    },
    async refresh(accountId, secret, { now = null } = {}) {
      return serialize(accountId, async () => {
        const account = requireAccount(accountId);
        nextAccountStatus(account.status, 'refresh');
        let previous = null;
        let known = false;
        let attempted = false;
        try {
          previous = await credentialStore.get(account.credential_ref);
          known = true;
          attempted = true;
          await credentialStore.set(account.credential_ref, secret);
          updateAccountStatus(db, accountId, 'refresh', { now, expectedStatus: account.status });
        } catch (error) {
          if (attempted) await compensate(account, previous, known);
          throw failure(accountId, 'refresh', error, now);
        }
        return this.get(accountId);
      });
    },
    async revoke(accountId, { now = null } = {}) {
      return serialize(accountId, async () => {
        const account = requireAccount(accountId);
        nextAccountStatus(account.status, 'revoke');
        let previous = null;
        let known = false;
        let attempted = false;
        try {
          previous = await credentialStore.get(account.credential_ref);
          known = true;
          attempted = true;
          await credentialStore.delete(account.credential_ref);
          updateAccountStatus(db, accountId, 'revoke', { now, expectedStatus: account.status });
        } catch (error) {
          if (attempted) await compensate(account, previous, known);
          throw failure(accountId, 'revoke', error, now);
        }
        return this.get(accountId);
      });
    },
  };
}
