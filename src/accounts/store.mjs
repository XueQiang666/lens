import { randomUUID } from 'node:crypto';

import { nextAccountStatus } from './authorization.mjs';
import { HttpError } from '../http-error.mjs';

function text(value, label, max = 200) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`invalid ${label}`);
  return value.trim();
}

function optionalText(value, label, max = 200) {
  if (value === null || value === undefined || value === '') return null;
  return text(value, label, max);
}

function optionalErrorCode(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string' || !/^[a-z0-9_.:-]{1,120}$/.test(value)) throw new Error('invalid errorCode');
  return value;
}

function optionalSubjectHash(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) throw new Error('invalid providerSubjectHash');
  return value;
}

function nowIso(now) {
  return now ?? new Date().toISOString();
}

export function createAccount(db, { source, alias, providerSubjectHash = null, now = null } = {}) {
  const at = nowIso(now);
  const accountId = randomUUID();
  const row = {
    account_id: accountId,
    source: text(source, 'source', 80),
    alias: text(alias, 'alias', 80),
    provider_subject_hash: optionalSubjectHash(providerSubjectHash),
    status: 'pending',
    credential_ref: `lens:account:${accountId}`,
    created_at: at,
    updated_at: at,
  };
  db.prepare(`INSERT INTO credit_account
    (account_id, source, alias, provider_subject_hash, status, credential_ref, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(row.account_id, row.source, row.alias, row.provider_subject_hash, row.status, row.credential_ref, row.created_at, row.updated_at);
  return row;
}

export function getAccount(db, accountId) {
  const row = db.prepare('SELECT * FROM credit_account WHERE account_id = ?').get(accountId);
  if (!row) return null;
  const sync = db.prepare('SELECT * FROM account_sync_state WHERE account_id = ?').get(accountId) ?? null;
  const audit = db.prepare('SELECT * FROM account_audit WHERE account_id = ? ORDER BY created_at DESC, audit_id DESC LIMIT 50').all(accountId);
  return { ...row, sync, audit };
}

export function listAccounts(db, { limit = 200 } = {}) {
  const safeLimit = Math.min(1000, Math.max(1, Number(limit) || 200));
  return db.prepare(`SELECT a.*, s.last_attempt_at, s.last_success_at, s.consecutive_failures,
                            s.next_retry_at, s.last_error_code, s.updated_at AS sync_updated_at
       FROM credit_account a LEFT JOIN account_sync_state s ON s.account_id = a.account_id
      ORDER BY a.created_at DESC, a.account_id DESC LIMIT ?`).all(safeLimit);
}

export function updateAccountStatus(db, accountId, action, { now = null, errorCode = null, expectedStatus = null } = {}) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const current = db.prepare('SELECT status FROM credit_account WHERE account_id = ?').get(accountId);
    if (!current) throw new HttpError(404, 'account_not_found', 'account not found');
    if (expectedStatus !== null && current.status !== expectedStatus) throw new HttpError(409, 'account_authorization_conflict', 'account authorization transition conflict');
    const status = nextAccountStatus(current.status, action);
    const at = nowIso(now);
    db.prepare('UPDATE credit_account SET status = ?, updated_at = ? WHERE account_id = ?').run(status, at, accountId);
    recordAccountAudit(db, { accountId, action, result: errorCode ? 'failure' : 'success', errorCode, now: at });
    db.exec('COMMIT');
    return status;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* preserve the original failure */ }
    throw error;
  }
}

export function recordAccountAudit(db, { accountId, action, result, errorCode = null, now = null }) {
  db.prepare(`INSERT INTO account_audit (account_id, action, result, error_code, created_at)
              VALUES (?, ?, ?, ?, ?)`)
    .run(accountId, text(action, 'action', 80), text(result, 'result', 40), optionalErrorCode(errorCode), nowIso(now));
}

export function recordSyncStart(db, accountId, { now = null } = {}) {
  const at = nowIso(now);
  db.prepare(`INSERT INTO account_sync_state (account_id, last_attempt_at, updated_at)
              VALUES (?, ?, ?)
              ON CONFLICT(account_id) DO UPDATE SET last_attempt_at = excluded.last_attempt_at, updated_at = excluded.updated_at`)
    .run(accountId, at, at);
}

export function recordSyncFailure(db, accountId, { errorCode, retryAt = null, now = null } = {}) {
  const at = nowIso(now);
  db.prepare(`INSERT INTO account_sync_state
                (account_id, last_attempt_at, consecutive_failures, next_retry_at, last_error_code, updated_at)
              VALUES (?, ?, 1, ?, ?, ?)
              ON CONFLICT(account_id) DO UPDATE SET
                last_attempt_at = excluded.last_attempt_at,
                consecutive_failures = account_sync_state.consecutive_failures + 1,
                next_retry_at = excluded.next_retry_at,
                last_error_code = excluded.last_error_code,
                updated_at = excluded.updated_at`)
    .run(accountId, at, optionalText(retryAt, 'retryAt', 64), optionalErrorCode(errorCode), at);
}

export function recordSyncSuccess(db, accountId, { now = null } = {}) {
  const at = nowIso(now);
  db.prepare(`INSERT INTO account_sync_state
                (account_id, last_attempt_at, last_success_at, consecutive_failures, next_retry_at, last_error_code, updated_at)
              VALUES (?, ?, ?, 0, NULL, NULL, ?)
              ON CONFLICT(account_id) DO UPDATE SET
                last_attempt_at = excluded.last_attempt_at,
                last_success_at = excluded.last_success_at,
                consecutive_failures = 0,
                next_retry_at = NULL,
                last_error_code = NULL,
                updated_at = excluded.updated_at`)
    .run(accountId, at, at, at);
}
