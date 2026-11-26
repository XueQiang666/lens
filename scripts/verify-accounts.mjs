#!/usr/bin/env node
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createAccountService } from '../src/accounts/service.mjs';
import { createAccount, recordSyncFailure, recordSyncStart, recordSyncSuccess } from '../src/accounts/store.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { RingBuffer } from '../src/realtime/ring-buffer.mjs';
import { createRealtimeServer } from '../src/realtime/server.mjs';
import { runBackup } from '../src/store/backup.mjs';
import { CLI_PATH, TEST_AUTH_TOKEN, authHeaders, runCli } from '../test/helpers.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const packaged = process.argv.includes('--packaged');
const credentialModule = packaged
  ? join(ROOT, 'dist', 'win-unpacked', 'resources', 'app.asar.unpacked', 'src', 'accounts', 'credential-store.mjs')
  : join(ROOT, 'src', 'accounts', 'credential-store.mjs');
const { createCredentialStore } = await import(pathToFileURL(credentialModule).href);
const PACKAGED_NODE_RUNNER = String.raw`
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const input = JSON.parse(readFileSync(0, 'utf8'));
const { createCredentialStore } = await import(pathToFileURL(input.modulePath).href);
const store = createCredentialStore();
let ok = false;
try {
  await store.set(input.ref, input.secret);
  ok = await store.get(input.ref) === input.secret;
} finally {
  await store.delete(input.ref);
}
console.log(JSON.stringify({ ok }));
`;
const home = mkdtempSync(join(tmpdir(), 'lens-verify-accounts-'));
const dbPath = join(home, 'lens.db');
const canaryA = `TEST_SECRET_CANARY_A_${randomBytes(700).toString('hex')}`;
const canaryB = `TEST_SECRET_CANARY_B_${randomBytes(700).toString('hex')}`;
const results = [];

function check(name, pass, evidence = {}) {
  results.push({ name, pass: Boolean(pass), evidence });
}

function verifyPackagedNode(secret) {
  const executable = join(ROOT, 'dist', 'win-unpacked', 'Lens.exe');
  const child = spawnSync(executable, ['--input-type=module', '-e', PACKAGED_NODE_RUNNER], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    input: JSON.stringify({ modulePath: credentialModule, ref: `lens:account:${randomUUID()}`, secret }),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
  });
  if (child.status !== 0) return false;
  try { return JSON.parse(child.stdout.trim()).ok === true; } catch { return false; }
}

function request(port, path, { method = 'GET', headers = authHeaders(), body = null } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === null ? null : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port, path, method,
      headers: { ...headers, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) },
    }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: text }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

function filesUnder(directory) {
  const output = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) output.push(...filesUnder(full));
    else output.push(full);
  }
  return output;
}

function scanText(text) {
  return !text.includes(canaryA) && !text.includes(canaryB);
}

let db;
let server;
try {
  if (packaged && !existsSync(credentialModule)) throw new Error('packaged credential module missing; run npm run dist:dir first');
  const store = createCredentialStore();
  check('Windows credential manager is available', store.available, { packaged });
  if (!store.available) throw new Error('Windows credential manager unavailable');
  if (packaged) check('packaged Electron Node runtime accesses the credential manager', verifyPackagedNode(canaryA), {
    runtime: 'electron-run-as-node',
  });

  const init = runCli(['init', '--json', '--db', dbPath], { env: { LENS_HOME: home } });
  assert.equal(init.status, 0, init.stderr || init.stdout);
  db = openDatabase(dbPath);
  const account = createAccount(db, { source: 'qoder', alias: 'Qoder A', providerSubjectHash: 'a'.repeat(64), now: '2026-11-27T10:00:00.000Z' });
  const service = createAccountService({ db, credentialStore: store });

  await service.authorize(account.account_id, canaryA);
  check('authorize stores a chunked credential outside SQLite', await store.get(account.credential_ref) === canaryA
    && service.get(account.account_id).status === 'authorized', { bytes: Buffer.byteLength(canaryA) });

  await service.refresh(account.account_id, canaryB);
  check('refresh replaces the credential and keeps authorized state', await store.get(account.credential_ref) === canaryB
    && service.get(account.account_id).status === 'authorized');

  let failRefresh = true;
  const failingService = createAccountService({ db, credentialStore: {
    available: store.available,
    async get(ref) { return store.get(ref); },
    async delete(ref) { return store.delete(ref); },
    async set(ref, secret) {
      if (failRefresh) {
        failRefresh = false;
        throw Object.assign(new Error('injected refresh failure'), { code: 'credential_store_error' });
      }
      return store.set(ref, secret);
    },
  } });
  await assert.rejects(() => failingService.refresh(account.account_id, canaryA), (error) => error.code === 'credential_store_error');
  const failedRefresh = service.get(account.account_id);
  check('failed refresh preserves the prior credential and records a sanitized failure', await store.get(account.credential_ref) === canaryB
    && failedRefresh.status === 'authorized'
    && failedRefresh.audit[0]?.result === 'failure', {
      credentialPreserved: await store.get(account.credential_ref) === canaryB,
      status: failedRefresh.status,
      auditResult: failedRefresh.audit[0]?.result ?? null,
    });

  recordSyncStart(db, account.account_id, { now: '2026-11-27T10:01:00.000Z' });
  recordSyncFailure(db, account.account_id, { errorCode: 'timeout', retryAt: '2026-11-27T10:02:00.000Z', now: '2026-11-27T10:01:00.000Z' });
  recordSyncSuccess(db, account.account_id, { now: '2026-11-27T10:02:00.000Z' });
  check('sync failure and recovery retain only short error codes', service.get(account.account_id).sync.consecutive_failures === 0
    && service.get(account.account_id).sync.last_error_code === null);

  const backup = runBackup({ dbPath, backupsDir: join(home, 'backups'), keep: 2 });
  const csvPath = join(home, 'accounts.csv');
  const exported = runCli(['accounts', 'list', '--out', csvPath, '--json', '--db', dbPath], { env: { LENS_HOME: home } });
  assert.equal(exported.status, 0, exported.stderr || exported.stdout);
  const listed = runCli(['accounts', 'list', '--json', '--db', dbPath], { env: { LENS_HOME: home } });
  assert.equal(listed.status, 0, listed.stderr || listed.stdout);

  server = createRealtimeServer({
    authToken: TEST_AUTH_TOKEN, dbPath, db, config: { timezone: 'Asia/Shanghai' },
    ring: new RingBuffer(10), port: 0, accountService: service,
  });
  const port = await server.listen();
  const unauth = await request(port, '/api/accounts', { headers: {} });
  const apiList = await request(port, '/api/accounts');
  const rejected = await request(port, '/api/accounts/revoke', { method: 'POST', body: { accountId: account.account_id } });
  const revoked = await request(port, '/api/accounts/revoke', { method: 'POST', body: { accountId: account.account_id, confirm: true } });
  check('account API requires auth and explicit revoke confirmation', unauth.status === 401 && apiList.status === 200
    && rejected.status === 400 && revoked.status === 200);
  check('revoke deletes the OS credential and updates account state', await store.get(account.credential_ref) === null
    && JSON.parse(revoked.body).account.status === 'revoked');
  await server.close();
  server = null;

  const diskFiles = filesUnder(home);
  const diskLeaks = diskFiles.filter((file) => {
    const data = readFileSync(file);
    return data.includes(canaryA) || data.includes(canaryB);
  }).map((file) => pathRelative(file));
  const textOutputs = [init.stdout, init.stderr, exported.stdout, exported.stderr, listed.stdout, listed.stderr, apiList.body, revoked.body];
  check('database, WAL, backup, CSV, CLI and API contain no credential canary', diskLeaks.length === 0
    && textOutputs.every(scanText) && statSync(backup.path).size > 0, { diskLeaks, scannedFiles: diskFiles.length });

  const failed = results.filter((result) => !result.pass);
  console.log(JSON.stringify({ ok: failed.length === 0, packaged, results }, null, 2));
  process.exitCode = failed.length === 0 ? 0 : 1;
} catch (error) {
  console.error(JSON.stringify({ ok: false, packaged, error: String(error?.message ?? error), results }, null, 2));
  process.exitCode = 1;
} finally {
  if (server) await server.close();
  if (db) closeDatabase(db);
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function pathRelative(file) {
  return file.slice(home.length + 1);
}
