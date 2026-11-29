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

export function createAccountService({ db, credentialStore }) {
  if (!db || !credentialStore) throw new Error('account service requires db and credentialStore');
  const queues = new Map();
  const requireAccount = (accountId) => {
    const account = getAccount(db, accountId);
    if (!account) throw new HttpError(404, 'account_not_found', 'account not found');
    return account;
  };
  const serialize = (accountId, operation) => {
    const previous = queues.get(accountId) ?? Promise.resolve();
    const run = previous.then(operation, operation);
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
