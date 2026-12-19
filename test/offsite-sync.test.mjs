import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import {
  createGitRunner,
  ensureStagingRepo,
  listOffsiteSnapshots,
  normalizeSyncInterval,
  parseManifest,
  parseSyncInterval,
  pullOffsite,
  pushOffsite,
  readManifest,
  resolveOffsiteSettings,
  statusOffsite,
} from '../src/store/offsite-sync.mjs';
import { unsealFile } from '../src/store/offsite.mjs';

const GIT_OK = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;
const PASSPHRASE = 'offsite-test-passphrase-0123456789';

// A commit needs an identity even on a throwaway test repo.
process.env.GIT_AUTHOR_NAME = process.env.GIT_AUTHOR_NAME || 'lens-test';
process.env.GIT_AUTHOR_EMAIL = process.env.GIT_AUTHOR_EMAIL || 'lens@example.test';
process.env.GIT_COMMITTER_NAME = process.env.GIT_COMMITTER_NAME || 'lens-test';
process.env.GIT_COMMITTER_EMAIL = process.env.GIT_COMMITTER_EMAIL || 'lens@example.test';

function seed(dbPath, count, offset = 0) {
  const db = openDatabase(dbPath);
  try {
    const insert = db.prepare(`INSERT INTO usage_event
      (source, event_id, session_id, project_key, ts_utc, ts_local_day, input_tokens, output_tokens, total_tokens, token_quality, timing_quality, ingested_at)
      VALUES ('qoder', ?, 's1', 'p1', '2026-12-01T00:00:00.000Z', '2026-12-01', 10, 20, 30, 'recorded', 'exact', '2026-12-11T00:00:00.000Z')`);
    for (let index = 0; index < count; index += 1) insert.run(`evt-${offset + index}`);
  } finally {
    closeDatabase(db);
  }
}

function workspace({ events = 5 } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'lens-offsite-sync-'));
  const remote = join(root, 'remote.git');
  createGitRunner()(root, ['init', '--bare', '--initial-branch=main', remote]);
  const dbPath = join(root, 'lens.db');
  seed(dbPath, events);
  return {
    root,
    remote,
    dbPath,
    staging: join(root, 'staging'),
    backups: join(root, 'backups'),
    passphraseFile: join(root, 'pass.txt'),
  };
}

function tree(stagingDir) {
  return createGitRunner()(stagingDir, ['ls-tree', '-r', '--name-only', 'HEAD'])
    .stdout.split('\n').filter(Boolean);
}

test('M61 push commits only the encrypted envelope and its manifest', { skip: !GIT_OK }, () => {
  const ws = workspace();
  try {
    const result = pushOffsite({
      dbPath: ws.dbPath,
      backupsDir: ws.backups,
      stagingDir: ws.staging,
      repo: ws.remote,
      branch: 'main',
      deviceId: 'dev-a',
      deviceName: 'machine A',
      keep: 2,
      passphrase: PASSPHRASE,
      now: new Date('2026-12-12T10:00:00Z'),
    });

    assert.equal(result.ok, true);
    assert.match(result.envelope, /^snapshots\/dev-a\/lens-.+\.db\.enc$/);
    assert.equal(result.committed, true);

    const tracked = tree(ws.staging);
    assert.ok(tracked.includes('manifest.jsonl'), 'manifest is published');
    assert.ok(tracked.some((file) => file.endsWith('.db.enc')), 'envelope is published');
    assert.equal(tracked.some((file) => /\.(db|sqlite)$/i.test(file)), false, 'plaintext database must never be tracked');

    const [entry] = readManifest(ws.staging);
    assert.equal(entry.file, result.envelope);
    assert.equal(entry.plainSha256, result.plainSha256);
    assert.equal(entry.bytes, result.bytes);
    // The local plaintext snapshot still exists for `backup restore`.
    assert.equal(existsSync(result.snapshotPath), true);
  } finally {
    rmSync(ws.root, { recursive: true, force: true });
  }
});

test('M61 keep prunes the remote worktree but keeps manifest history', { skip: !GIT_OK }, () => {
  const ws = workspace();
  try {
    const base = new Date('2026-12-12T10:00:00Z').getTime();
    for (let index = 0; index < 3; index += 1) {
      seed(ws.dbPath, 1, 100 + index);
      pushOffsite({
        dbPath: ws.dbPath,
        backupsDir: ws.backups,
        stagingDir: ws.staging,
        repo: ws.remote,
        branch: 'main',
        deviceId: 'dev-a',
        keep: 2,
        passphrase: PASSPHRASE,
        now: new Date(base + index * 1000),
      });
    }

    const snapshots = listOffsiteSnapshots({ stagingDir: ws.staging });
    assert.equal(snapshots.length, 2, 'only the newest envelopes stay in the worktree');
    assert.equal(readManifest(ws.staging).length, 3, 'manifest keeps the full publish history');
    assert.equal(tree(ws.staging).filter((file) => file.endsWith('.db.enc')).length, 2);
  } finally {
    rmSync(ws.root, { recursive: true, force: true });
  }
});

test('M62 rolling snapshot repo keeps a single commit on the remote and in staging', { skip: !GIT_OK }, () => {
  const ws = workspace();
  try {
    const base = new Date('2026-12-12T10:00:00Z').getTime();
    let firstCommit = null;
    for (let index = 0; index < 3; index += 1) {
      seed(ws.dbPath, 1, 300 + index);
      pushOffsite({
        dbPath: ws.dbPath,
        backupsDir: ws.backups,
        stagingDir: ws.staging,
        repo: ws.remote,
        branch: 'main',
        deviceId: 'dev-a',
        keep: 2,
        passphrase: PASSPHRASE,
        now: new Date(base + index * 1000),
      });
      if (index === 0) firstCommit = createGitRunner()(ws.staging, ['rev-parse', 'HEAD']).stdout.trim();
    }

    const remoteCommits = createGitRunner()(ws.root, ['--git-dir', ws.remote, 'rev-list', '--count', 'main']).stdout.trim();
    assert.equal(remoteCommits, '1', 'remote history is a single rolling commit');
    const localCommits = createGitRunner()(ws.staging, ['rev-list', '--count', 'main']).stdout.trim();
    assert.equal(localCommits, '1', 'local staging history collapses too');
    const oldGone = createGitRunner()(ws.staging, ['cat-file', '-e', firstCommit], { allowFailure: true }).status !== 0;
    assert.equal(oldGone, true, 'old commit objects are compacted away after the push');
    const remoteFiles = createGitRunner()(ws.root, ['--git-dir', ws.remote, 'ls-tree', '-r', '--name-only', 'main'])
      .stdout.split('\n').filter(Boolean);
    assert.equal(remoteFiles.filter((file) => file.endsWith('.db.enc')).length, 2, 'keep=2 leaves only the newest two versions');
    assert.equal(readManifest(ws.staging).length, 3, 'manifest still records every published version');
    const status = statusOffsite({ stagingDir: ws.staging, repo: ws.remote, branch: 'main' });
    assert.equal(status.dirty, false);
    assert.deepEqual(
      status.snapshots.map((item) => item.createdAt),
      ['2026-12-12T10:00:02.000Z', '2026-12-12T10:00:01.000Z'],
    );
  } finally {
    rmSync(ws.root, { recursive: true, force: true });
  }
});

test('M61 pull lists snapshots and an envelope decrypts to the recorded digest', { skip: !GIT_OK }, () => {
  const ws = workspace();
  try {
    pushOffsite({
      dbPath: ws.dbPath,
      backupsDir: ws.backups,
      stagingDir: ws.staging,
      repo: ws.remote,
      branch: 'main',
      deviceId: 'dev-a',
      keep: 4,
      passphrase: PASSPHRASE,
      now: new Date('2026-12-12T10:00:00Z'),
    });

    const snapshots = pullOffsite({ stagingDir: ws.staging, branch: 'main' });
    assert.equal(snapshots.length, 1);
    const [snapshot] = snapshots;
    assert.equal(snapshot.device, 'dev-a');
    assert.match(snapshot.plainSha256, /^[0-9a-f]{64}$/);

    const restored = join(ws.root, 'restored.db');
    const opened = unsealFile({
      input: join(ws.staging, snapshot.file),
      output: restored,
      passphrase: PASSPHRASE,
      expectSha256: snapshot.plainSha256,
    });
    assert.equal(opened.plainSha256, snapshot.plainSha256);
    // SQLite files start with the "SQLite format 3" magic.
    assert.equal(readFileSync(restored).subarray(0, 15).toString('utf8'), 'SQLite format 3');
  } finally {
    rmSync(ws.root, { recursive: true, force: true });
  }
});

test('M61 status reports the remote, branch and last commit', { skip: !GIT_OK }, () => {
  const ws = workspace();
  try {
    pushOffsite({
      dbPath: ws.dbPath,
      backupsDir: ws.backups,
      stagingDir: ws.staging,
      repo: ws.remote,
      branch: 'main',
      deviceId: 'dev-a',
      keep: 4,
      passphrase: PASSPHRASE,
      now: new Date('2026-12-12T10:00:00Z'),
    });
    const status = statusOffsite({ stagingDir: ws.staging, repo: ws.remote, branch: 'main' });
    assert.equal(status.initialized, true);
    assert.equal(status.remote, ws.remote);
    assert.equal(status.dirty, false);
    assert.match(status.lastCommit, /snapshot dev-a/);
    assert.equal(status.snapshots.length, 1);
  } finally {
    rmSync(ws.root, { recursive: true, force: true });
  }
});

test('M61 refuses to sync without a repo and leaves no staging behind', () => {
  const ws = workspace();
  try {
    assert.throws(
      () => pushOffsite({
        dbPath: ws.dbPath,
        backupsDir: ws.backups,
        stagingDir: ws.staging,
        repo: null,
        passphrase: PASSPHRASE,
      }),
      (error) => error.code === 'offsite_repo_missing',
    );
    assert.equal(existsSync(join(ws.staging, '.git')), false);
  } finally {
    rmSync(ws.root, { recursive: true, force: true });
  }
});

test('M61 manifest parser ignores malformed lines and keeps valid entries', () => {
  const entries = parseManifest('not json\n{"file":"snapshots/a/x.db.enc","bytes":1}\n\n');
  assert.deepEqual(entries, [{ file: 'snapshots/a/x.db.enc', bytes: 1 }]);
});

test('M61 auto-sync accepts only the offered cadences', () => {
  for (const offer of [5, 15, 30, 60, 1440]) {
    assert.equal(parseSyncInterval(offer), offer);
    assert.equal(parseSyncInterval(String(offer)), offer);
  }
  assert.equal(parseSyncInterval('30m'), 30);
  assert.equal(parseSyncInterval('1h'), 60);
  assert.equal(parseSyncInterval('1d'), 1440);
  assert.equal(parseSyncInterval(' OFF '), 0);
  assert.equal(parseSyncInterval(0), 0);
  assert.equal(parseSyncInterval('0'), 0);
  // Anything else is a typo, not "off": the CLI must be able to reject it
  // instead of silently disabling the backup it was asked to keep running.
  assert.equal(parseSyncInterval(7), null);
  assert.equal(parseSyncInterval('7'), null);
  assert.equal(parseSyncInterval('weekly'), null);
  assert.equal(parseSyncInterval(null), null);
  assert.equal(parseSyncInterval(undefined), null);
  assert.equal(normalizeSyncInterval('weekly'), 0);
});

test('M61 seeds a staging commit identity when the machine has none', () => {
  const root = mkdtempSync(join(tmpdir(), 'lens-offsite-identity-'));
  try {
    const staging = join(root, 'staging');
    // No global/system git config and no author env vars: a fresh machine with
    // git installed but never configured, which is where the first unattended
    // push used to die with "unable to auto-detect email address".
    const env = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: join(root, 'missing-global-config'),
      GIT_CONFIG_SYSTEM: join(root, 'missing-system-config'),
    };
    for (const key of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL']) delete env[key];
    const git = createGitRunner({ env });
    ensureStagingRepo({ stagingDir: staging, repo: join(root, 'remote.git'), branch: 'main', git });
    assert.equal(git(staging, ['config', '--get', 'user.email']).stdout.trim(), 'lens@localhost');
    writeFileSync(join(staging, 'manifest.jsonl'), '{"file":"x"}\n');
    git(staging, ['add', '-A']);
    // Throws when the identity is missing, so reaching the assert is the proof.
    git(staging, ['commit', '-m', 'snapshot test']);
    assert.match(git(staging, ['log', '--oneline']).stdout, /snapshot test/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('M61 offsite settings carry the auto-sync cadence and degrade a typo to off', () => {
  const dataDir = join(tmpdir(), 'lens-offsite-settings');
  assert.equal(resolveOffsiteSettings({ dataDir, backup: { offsite: {} } }).intervalMinutes, 0);
  assert.equal(resolveOffsiteSettings({ dataDir, backup: { offsite: { intervalMinutes: 15 } } }).intervalMinutes, 15);
  assert.equal(resolveOffsiteSettings({ dataDir, backup: { offsite: { intervalMinutes: '1h' } } }).intervalMinutes, 60);
  assert.equal(resolveOffsiteSettings({ dataDir, backup: { offsite: { intervalMinutes: 7 } } }).intervalMinutes, 0);
});
