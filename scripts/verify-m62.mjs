#!/usr/bin/env node
// M62 gate: two machines share one private Git remote, each `backup sync`
// pulls the peer's encrypted shard, merges it, exports its own shard, seals and
// pushes. A local bare repository stands in for Gitee/GitHub.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const home = mkdtempSync(join(tmpdir(), 'lens-verify-m62-'));
const results = [];

function check(name, pass, evidence = {}) {
  results.push({ name, pass: Boolean(pass), evidence });
}

function machineEnv(label) {
  const root = join(home, label);
  return {
    root,
    dataHome: root,
    LENS_HOME: root,
    LENS_CONFIG: join(root, 'lens.config.json'),
    GIT_AUTHOR_NAME: 'lens-verify',
    GIT_AUTHOR_EMAIL: 'lens-verify@example.test',
    GIT_COMMITTER_NAME: 'lens-verify',
    GIT_COMMITTER_EMAIL: 'lens-verify@example.test',
  };
}

function envFor(machine) {
  return {
    ...process.env,
    LENS_HOME: machine.LENS_HOME,
    LENS_CONFIG: machine.LENS_CONFIG,
    GIT_AUTHOR_NAME: machine.GIT_AUTHOR_NAME,
    GIT_AUTHOR_EMAIL: machine.GIT_AUTHOR_EMAIL,
    GIT_COMMITTER_NAME: machine.GIT_COMMITTER_NAME,
    GIT_COMMITTER_EMAIL: machine.GIT_COMMITTER_EMAIL,
  };
}

function cli(machine, args, { allowFailure = false } = {}) {
  const run = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: envFor(machine), maxBuffer: 64 * 1024 * 1024 });
  if (!allowFailure) assert.equal(run.status, 0, run.stderr || run.stdout);
  return run;
}

function json(machine, args) {
  return JSON.parse(cli(machine, args).stdout);
}

function git(args) {
  const run = spawnSync('git', args, { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  return run.stdout;
}

function seed(dbPath, ids, { tokens = 10, ingested = '2026-12-11T00:00:00.000Z' } = {}) {
  const db = openDatabase(dbPath);
  try {
    const insert = db.prepare(`INSERT INTO usage_event
      (source, event_id, session_id, project_key, ts_utc, ts_local_day, input_tokens, output_tokens, total_tokens, token_quality, timing_quality, ingested_at)
      VALUES ('qoder', ?, 's1', 'p1', '2026-12-01T00:00:00.000Z', '2026-12-01', 10, 20, ?, 'recorded', 'exact', ?)`);
    for (const id of ids) insert.run(id, tokens, ingested);
  } finally {
    closeDatabase(db);
  }
}

function events(dbPath) {
  const db = openDatabase(dbPath);
  try {
    return db.prepare('SELECT event_id, total_tokens, device_id FROM usage_event ORDER BY event_id').all()
      .map((row) => ({ ...row }));
  } finally {
    closeDatabase(db);
  }
}

function conflicts(dbPath) {
  const db = openDatabase(dbPath);
  try {
    return Number(db.prepare('SELECT COUNT(*) AS n FROM merge_conflict').get().n);
  } finally {
    closeDatabase(db);
  }
}

try {
  assert.equal(spawnSync('git', ['--version'], { encoding: 'utf8' }).status, 0, 'git is required for verify:m62');

  const remote = join(home, 'remote.git');
  git(['init', '--bare', '--initial-branch=main', remote]);

  const a = machineEnv('a');
  const b = machineEnv('b');
  mkdirSync(a.root, { recursive: true });
  mkdirSync(b.root, { recursive: true });
  const passFile = join(home, 'pass.txt');
  writeFileSync(passFile, 'm62-verify-passphrase-0123456789\n');
  const syncArgs = ['backup', 'sync', '--json', '--repo', remote, '--branch', 'main', '--keep', '2', '--passphrase-file', passFile];

  seed(join(a.dataHome, 'lens.db'), ['a1', 'a2', 'a3', 'a4']);
  seed(join(b.dataHome, 'lens.db'), ['b1', 'b2']);

  const syncA1 = json(a, syncArgs);
  check('M62-1 first sync pushes a full encrypted shard plus the snapshot',
    syncA1.ok === true
      && /^shards\/[^/]+\/lens-shard-.+\.db\.enc$/.test(syncA1.merge?.pushed?.envelope ?? '')
      && syncA1.merge.pushed.full === true
      && syncA1.merge.pushed.counts.usage_event === 4,
    { envelope: syncA1.merge?.pushed?.envelope, counts: syncA1.merge?.pushed?.counts });

  const tracked = git(['--git-dir', remote, 'ls-tree', '-r', '--name-only', 'main']).split('\n').filter(Boolean);
  check('M62-2 remote carries encrypted shards/snapshots only, no plaintext database',
    tracked.includes('manifest.jsonl')
      && tracked.some((file) => file.startsWith('shards/') && file.endsWith('.db.enc'))
      && tracked.some((file) => file.startsWith('snapshots/') && file.endsWith('.db.enc'))
      && !tracked.some((file) => /\.(db|sqlite)$/i.test(file)),
    { tracked });

  const syncB1 = json(b, syncArgs);
  const bEvents = events(join(b.dataHome, 'lens.db'));
  check('M62-3 peer sync pulls, merges A shard and pushes its own',
    syncB1.merge.pulled.imported.length === 1
      && syncB1.merge.pulled.imported[0].inserted === 4
      && bEvents.length === 6
      && /^shards\//.test(syncB1.merge.pushed.envelope),
    { imported: syncB1.merge.pulled.imported, bEvents: bEvents.length });

  const syncA2 = json(a, syncArgs);
  const aEvents = events(join(a.dataHome, 'lens.db'));
  check('M62-4 A pulls B shard and converges on the union',
    syncA2.merge.pulled.imported.length === 1
      && syncA2.merge.pulled.imported[0].inserted === 2
      && aEvents.length === 6,
    { imported: syncA2.merge.pulled.imported, aEvents: aEvents.length });

  const syncA3 = json(a, syncArgs);
  check('M62-5 repeated sync is idempotent',
    syncA3.merge.pulled.imported.length === 0 && events(join(a.dataHome, 'lens.db')).length === 6,
    { pulled: syncA3.merge.pulled.imported.length });

  seed(join(a.dataHome, 'lens.db'), ['shared-1'], { tokens: 10, ingested: '2099-01-01T00:00:00.000Z' });
  seed(join(b.dataHome, 'lens.db'), ['shared-1'], { tokens: 99, ingested: '2099-01-01T00:00:00.000Z' });
  json(a, syncArgs);
  const syncB2 = json(b, syncArgs);
  const bShared = events(join(b.dataHome, 'lens.db')).find((row) => row.event_id === 'shared-1');
  check('M62-6 same key with different content becomes a conflict and keeps the local row',
    syncB2.merge.pulled.imported.some((item) => item.conflicts >= 1)
      && bShared?.total_tokens === 99
      && conflicts(join(b.dataHome, 'lens.db')) >= 1,
    { conflicts: syncB2.merge.pulled.imported.map((item) => item.conflicts), bShared });

  const devicesA = json(a, ['backup', 'devices', '--json']);
  const keys = devicesA.state.map((item) => item.key);
  check('M62-7 merge_state records both export and peer import watermarks',
    keys.some((key) => key.startsWith('export:')) && keys.some((key) => key.startsWith('import:')),
    { keys });

  const remoteStatus = json(a, ['backup', 'remote', '--json']);
  check('M62-8 remote status lists published shards',
    Array.isArray(remoteStatus.shards) && remoteStatus.shards.length >= 2,
    { shards: remoteStatus.shards?.length });

  // The shard envelope must be ciphertext, never a plaintext SQLite header.
  const shardRel = syncA1.merge.pushed.envelope;
  const raw = readFileSync(join(home, 'a', 'offsite', shardRel));
  check('M62-9 published shard starts with the envelope magic, not SQLite',
    raw.subarray(0, 8).toString('utf8') === 'LENSBKP1' && raw.subarray(0, 15).toString('utf8') !== 'SQLite format 3',
    { magic: raw.subarray(0, 8).toString('utf8') });
} catch (error) {
  check('M62 harness completed without throwing', false, { error: String(error?.stack ?? error) });
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

const failed = results.filter((result) => !result.pass);
console.log(JSON.stringify({ ok: failed.length === 0, results }, null, 2));
process.exitCode = failed.length === 0 ? 0 : 1;
