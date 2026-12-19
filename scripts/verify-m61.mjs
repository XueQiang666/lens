#!/usr/bin/env node
// M61 gate: publish an encrypted snapshot to a private Git remote, fetch it on
// a clean machine, and prove the plaintext database never leaves the machine.
//
// A local bare repository stands in for Gitee/GitHub so the gate is offline and
// deterministic; the commands exercised are exactly the ones a user runs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const home = mkdtempSync(join(tmpdir(), 'lens-verify-m61-'));
const env = {
  ...process.env,
  LENS_HOME: home,
  LENS_CONFIG: join(home, 'lens.config.json'),
  GIT_AUTHOR_NAME: 'lens-verify',
  GIT_AUTHOR_EMAIL: 'lens-verify@example.test',
  GIT_COMMITTER_NAME: 'lens-verify',
  GIT_COMMITTER_EMAIL: 'lens-verify@example.test',
};
const results = [];

function check(name, pass, evidence = {}) {
  results.push({ name, pass: Boolean(pass), evidence });
}

function cli(args, { allowFailure = false } = {}) {
  const run = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024 });
  if (!allowFailure) assert.equal(run.status, 0, run.stderr || run.stdout);
  return run;
}

function json(args) {
  return JSON.parse(cli(args).stdout);
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function git(args) {
  const run = spawnSync('git', args, { encoding: 'utf8', env });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  return run.stdout;
}

try {
  assert.equal(spawnSync('git', ['--version'], { encoding: 'utf8' }).status, 0, 'git is required for verify:m61');

  const remote = join(home, 'remote.git');
  git(['init', '--bare', '--initial-branch=main', remote]);

  const dbPath = join(home, 'lens.db');
  const db = openDatabase(dbPath);
  try {
    const insert = db.prepare(`INSERT INTO usage_event
      (source, event_id, session_id, project_key, ts_utc, ts_local_day, input_tokens, output_tokens, total_tokens, token_quality, timing_quality, ingested_at)
      VALUES ('qoder', ?, 's1', 'p1', '2026-12-01T00:00:00.000Z', '2026-12-01', 10, 20, 30, 'recorded', 'exact', '2026-12-11T00:00:00.000Z')`);
    for (let index = 0; index < 40; index += 1) insert.run(`m61-${index}`);
  } finally {
    closeDatabase(db);
  }

  const passFile = join(home, 'pass.txt');
  writeFileSync(passFile, 'm61-verify-passphrase-0123456789\n');

  const synced = json(['backup', 'sync', '--json', '--repo', remote, '--branch', 'main', '--keep', '2', '--passphrase-file', passFile]);
  check('M61-1 sync publishes an encrypted envelope', synced.ok === true && /^snapshots\/.+\.db\.enc$/.test(synced.envelope), { envelope: synced.envelope });

  const tracked = git(['--git-dir', remote, 'ls-tree', '-r', '--name-only', 'main']).split('\n').filter(Boolean);
  check('M61-2 remote holds envelopes + manifest only', tracked.includes('manifest.jsonl')
    && tracked.some((file) => file.endsWith('.db.enc'))
    && !tracked.some((file) => /\.(db|sqlite)$/i.test(file)), { tracked });

  const fresh = join(home, 'fresh');
  const pulled = json(['backup', 'pull', '--json', '--repo', remote, '--branch', 'main', '--staging', fresh]);
  check('M61-3 pull lists the published snapshot on a clean staging', pulled.ok === true && pulled.snapshots.length === 1, { snapshots: pulled.snapshots });

  const snapshot = pulled.snapshots[0];
  const restored = join(home, 'restored.db');
  json(['backup', 'unseal', '--json', '--in', join(fresh, snapshot.file), '--out', restored, '--passphrase-file', passFile, '--expect', snapshot.plainSha256]);
  check('M61-4 unseal restores a SQLite database with the recorded digest', readFileSync(restored).subarray(0, 15).toString('utf8') === 'SQLite format 3'
    && sha256(restored) === snapshot.plainSha256);

  const status = json(['backup', 'remote', '--json', '--staging', fresh]);
  const remoteTree = git(['--git-dir', remote, 'ls-tree', '-r', '--name-only', 'main']).split('\n').filter(Boolean);
  check('M61-5 remote status reports the configured repo and latest commit', status.ok === true && status.initialized === true
    && /(snapshot|shards) /.test(status.lastCommit ?? '')
    && remoteTree.some((file) => file.startsWith('snapshots/') && file.endsWith('.db.enc')), { lastCommit: status.lastCommit });

  for (let index = 0; index < 2; index += 1) {
    json(['backup', 'sync', '--json', '--repo', remote, '--branch', 'main', '--keep', '2', '--passphrase-file', passFile]);
  }
  const afterPrune = json(['backup', 'remote', '--json', '--staging', fresh]);
  check('M61-6 keep=2 prunes older envelopes in the worktree', afterPrune.snapshots.length === 2, { snapshots: afterPrune.snapshots.length });

  const wrong = cli(['backup', 'unseal', '--json', '--in', join(fresh, afterPrune.snapshots[0].file), '--out', join(home, 'nope.db'), '--passphrase-file', 'm61-WRONG-passphrase-000000'], { allowFailure: true });
  check('M61-7 wrong passphrase exits non-zero and leaves no plaintext', wrong.status !== 0 && !existsSync(join(home, 'nope.db')));

  const syncArgs = ['backup', 'sync', '--json', '--repo', remote, '--branch', 'main', '--keep', '2', '--passphrase-file', passFile];
  json([...syncArgs, '--interval', '15']);
  const saved = JSON.parse(readFileSync(env.LENS_CONFIG, 'utf8'));
  const reported = json(['backup', 'remote', '--json', '--staging', fresh]);
  check('M61-8 --interval persists the auto-sync cadence',
    saved.backup?.offsite?.intervalMinutes === 15 && reported.intervalMinutes === 15,
    { saved: saved.backup?.offsite?.intervalMinutes, reported: reported.intervalMinutes });

  const badInterval = cli([...syncArgs, '--interval', '7'], { allowFailure: true });
  check('M61-9 an unknown cadence is rejected instead of silently disabling sync',
    badInterval.status !== 0 && !/15/.test(String(badInterval.stdout)), { stderr: String(badInterval.stderr).slice(0, 200) });

  json([...syncArgs, '--interval', 'off']);
  const cleared = JSON.parse(readFileSync(env.LENS_CONFIG, 'utf8'));
  check('M61-10 --interval off turns auto-sync back off', cleared.backup?.offsite?.intervalMinutes === 0, { saved: cleared.backup?.offsite?.intervalMinutes });
} catch (error) {
  check('M61 harness completed without throwing', false, { error: String(error?.stack ?? error) });
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

const failed = results.filter((result) => !result.pass);
console.log(JSON.stringify({ ok: failed.length === 0, results }, null, 2));
process.exitCode = failed.length === 0 ? 0 : 1;
