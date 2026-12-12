#!/usr/bin/env node
// M57 gate: an offsite envelope roundtrips a real snapshot, rejects the wrong
// passphrase and a tampered byte, and reports the plaintext digest it verified.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const home = mkdtempSync(join(tmpdir(), 'lens-verify-m57-'));
const env = { ...process.env, LENS_HOME: home, LENS_CONFIG: join(home, 'lens.config.json') };
const results = [];

function check(name, pass, evidence = {}) {
  results.push({ name, pass: Boolean(pass), evidence });
}

function cli(args) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024 });
}

function json(args) {
  const run = cli(args);
  assert.equal(run.status, 0, run.stderr || run.stdout);
  return JSON.parse(run.stdout);
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

try {
  const dbPath = join(home, 'lens.db');
  const db = openDatabase(dbPath);
  const insert = db.prepare(`INSERT INTO usage_event
    (source, event_id, session_id, project_key, ts_utc, ts_local_day, input_tokens, output_tokens, total_tokens, token_quality, timing_quality, ingested_at)
    VALUES ('qoder', ?, 's1', 'p1', '2026-12-01T00:00:00.000Z', '2026-12-01', 10, 20, 30, 'recorded', 'exact', '2026-12-11T00:00:00.000Z')`);
  for (let index = 0; index < 50; index += 1) insert.run(`m57-${index}`);
  closeDatabase(db);

  const snapshot = json(['backup', '--json']).path;
  check('M57-1 snapshot produced', Boolean(snapshot) && statSync(snapshot).size > 0, { snapshot });

  const passFile = join(home, 'pass.txt');
  writeFileSync(passFile, 'm57-verify-passphrase-0123456789\n');
  const envelope = join(home, 'snapshot.enc');
  const sealed = json(['backup', 'seal', '--json', '--in', snapshot, '--out', envelope, '--passphrase-file', passFile]);
  check('M57-2 seal writes an envelope with the plaintext digest', sealed.ok === true && /^[0-9a-f]{64}$/.test(sealed.plainSha256));

  const verified = json(['backup', 'verify', '--json', '--in', envelope, '--passphrase-file', passFile, '--expect', sealed.plainSha256]);
  check('M57-3 verify accepts the matching digest', verified.ok === true && verified.plainSha256 === sealed.plainSha256);

  const restored = join(home, 'restored.db');
  json(['backup', 'unseal', '--json', '--in', envelope, '--out', restored, '--passphrase-file', passFile]);
  check('M57-4 unseal restores byte-identical plaintext', sha256(restored) === sha256(snapshot));

  const wrong = spawnSync(process.execPath, [CLI, 'backup', 'verify', '--json', '--in', envelope, '--passphrase-file', 'm57-verify-WRONG-passphrase-000'], { encoding: 'utf8', env });
  check('M57-5 wrong passphrase exits non-zero', wrong.status !== 0);

  const tampered = join(home, 'tampered.enc');
  const bytes = readFileSync(envelope);
  bytes[40] ^= 0xff;
  writeFileSync(tampered, bytes);
  const tamperRun = spawnSync(process.execPath, [CLI, 'backup', 'verify', '--json', '--in', tampered, '--passphrase-file', passFile, '--expect', sealed.plainSha256], { encoding: 'utf8', env });
  check('M57-6 tampered envelope is rejected', tamperRun.status !== 0);
} catch (error) {
  check('M57 harness completed without throwing', false, { error: String(error?.stack ?? error) });
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

const failed = results.filter((result) => !result.pass);
console.log(JSON.stringify({ ok: failed.length === 0, results }, null, 2));
process.exitCode = failed.length === 0 ? 0 : 1;