import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { acquireFileMutex } from '../src/store/file-mutex.mjs';
import {
  createGitRunner,
  listShardEnvelopes,
  offsiteLockPath,
  syncShards,
} from '../src/store/offsite-sync.mjs';
import { commitExportWatermark, exportShard, readMergeStates } from '../src/store/shard.mjs';

const GIT_OK = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;
const PASSPHRASE = 'shard-sync-test-passphrase-0123456789';

process.env.GIT_AUTHOR_NAME = process.env.GIT_AUTHOR_NAME || 'lens-test';
process.env.GIT_AUTHOR_EMAIL = process.env.GIT_AUTHOR_EMAIL || 'lens@example.test';
process.env.GIT_COMMITTER_NAME = process.env.GIT_COMMITTER_NAME || 'lens-test';
process.env.GIT_COMMITTER_EMAIL = process.env.GIT_COMMITTER_EMAIL || 'lens@example.test';

function at(iso) {
  return () => new Date(iso);
}

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'lens-shard-sync-'));
  const remote = join(root, 'remote.git');
  createGitRunner()(root, ['init', '--bare', '--initial-branch=main', remote]);
  return { root, remote };
}

function seed(dbPath, ids, ingestedAt = '2026-12-11T00:00:00.000Z') {
  const db = openDatabase(dbPath);
  try {
    const insert = db.prepare(`INSERT INTO usage_event
      (source, event_id, session_id, project_key, ts_utc, ts_local_day, input_tokens, output_tokens, total_tokens, token_quality, timing_quality, ingested_at)
      VALUES ('qoder', ?, 's1', 'p1', '2026-12-01T00:00:00.000Z', '2026-12-01', 10, 20, 30, 'recorded', 'exact', ?)`);
    for (const id of ids) insert.run(id, ingestedAt);
  } finally {
    closeDatabase(db);
  }
}

function device(root, label, ids = []) {
  const dbPath = join(root, `${label}.db`);
  seed(dbPath, ids);
  return { deviceId: `dev-${label}`, dbPath, staging: join(root, `staging-${label}`) };
}

function eventCount(dbPath) {
  const db = openDatabase(dbPath);
  try {
    return Number(db.prepare('SELECT COUNT(*) AS n FROM usage_event').get().n);
  } finally {
    closeDatabase(db);
  }
}

function eventIds(dbPath) {
  const db = openDatabase(dbPath);
  try {
    return db.prepare('SELECT event_id FROM usage_event ORDER BY event_id').all().map((row) => row.event_id);
  } finally {
    closeDatabase(db);
  }
}

function sync(target, remote, extra = {}) {
  return syncShards({
    dbPath: target.dbPath,
    stagingDir: target.staging,
    repo: remote,
    branch: 'main',
    deviceId: target.deviceId,
    deviceName: target.deviceId,
    passphrase: PASSPHRASE,
    ...extra,
  });
}

test('M62 export watermark is not advanced until committed explicitly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lens-shard-wm-'));
  const dbPath = join(dir, 'lens.db');
  try {
    seed(dbPath, ['e1', 'e2']);
    const now = at('2026-12-12T00:00:00.000Z');
    const first = exportShard({ dbPath, outPath: join(dir, 'a.db'), deviceId: 'dev-a', since: 'auto', now, commitWatermark: false });
    assert.equal(first.watermarkCommitted, false);
    assert.equal(first.counts.usage_event, 2);
    assert.equal(readMergeStates(dbPath).some((row) => row.key === 'export:dev-a'), false);

    const second = exportShard({ dbPath, outPath: join(dir, 'b.db'), deviceId: 'dev-a', since: 'auto', now, commitWatermark: false });
    assert.equal(second.counts.usage_event, 2, 'uncommitted watermark re-exports the same rows');

    commitExportWatermark({ dbPath, deviceId: 'dev-a', exportedAt: first.exportedAt, watermarkUsageId: first.watermarkUsageId });
    const third = exportShard({ dbPath, outPath: join(dir, 'c.db'), deviceId: 'dev-a', since: 'auto', now, commitWatermark: true });
    assert.equal(third.watermarkCommitted, true);
    assert.equal(third.counts.usage_event, 0, 'committed watermark excludes already-exported rows');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M62 two devices converge through one repo without echoing rows back', { skip: !GIT_OK }, () => {
  const ws = workspace();
  const a = device(ws.root, 'a', ['a1', 'a2']);
  const b = device(ws.root, 'b', ['b1']);
  try {
    const r1 = sync(a, ws.remote, { now: at('2026-12-12T10:00:00Z') });
    assert.equal(r1.pushed.full, true);
    assert.equal(r1.pushed.counts.usage_event, 2);

    const r2 = sync(b, ws.remote, { now: at('2026-12-12T10:05:00Z') });
    assert.equal(r2.pulled.imported.length, 1);
    assert.equal(r2.pulled.imported[0].gap, false);
    assert.deepEqual(eventIds(b.dbPath), ['a1', 'a2', 'b1']);

    const r3 = sync(a, ws.remote, { now: at('2026-12-12T10:10:00Z') });
    assert.equal(r3.pulled.imported.length, 1);
    assert.deepEqual(eventIds(a.dbPath), ['a1', 'a2', 'b1']);

    const ownShards = listShardEnvelopes({ stagingDir: a.staging }).filter((entry) => entry.device === 'dev-a');
    const newestOwn = ownShards[ownShards.length - 1];
    assert.equal(newestOwn.file, r3.pushed.envelope);
    assert.equal(newestOwn.counts.usage_event, 0, 'peer rows are never re-exported by this device');

    const r4 = sync(b, ws.remote, { now: at('2026-12-12T10:15:00Z') });
    assert.equal(r4.pulled.imported.length, 1);
    assert.equal(r4.pulled.imported[0].inserted, 0, 'round trip adds nothing');
    assert.equal(eventCount(b.dbPath), 3);

    const tracked = createGitRunner()(ws.root, ['--git-dir', ws.remote, 'ls-tree', '-r', '--name-only', 'main'])
      .stdout.split('\n').filter(Boolean);
    assert.ok(tracked.includes('manifest.jsonl'));
    assert.ok(tracked.some((file) => file.startsWith('shards/dev-a/') && file.endsWith('.db.enc')));
    assert.ok(tracked.some((file) => file.startsWith('shards/dev-b/') && file.endsWith('.db.enc')));
    assert.equal(tracked.some((file) => /\.(db|sqlite)$/i.test(file)), false, 'plaintext never reaches the remote');
  } finally {
    rmSync(ws.root, { recursive: true, force: true });
  }
});

test('M62 a failed push keeps the export watermark uncommitted and retries', { skip: !GIT_OK }, () => {
  const ws = workspace();
  const a = device(ws.root, 'a', ['a1', 'a2']);
  try {
    const realGit = createGitRunner();
    let failures = 1;
    const flakyOnce = (cwd, args, options) => {
      if (args[0] === 'push' && failures > 0) {
        failures -= 1;
        return { status: 1, stdout: '', stderr: 'rejected (simulated)' };
      }
      return realGit(cwd, args, options);
    };
    const retried = sync(a, ws.remote, { git: flakyOnce, maxPushAttempts: 3, now: at('2026-12-12T10:00:00Z') });
    assert.equal(retried.pushed.attempts, 2);
    assert.equal(readMergeStates(a.dbPath).some((row) => row.key === 'export:dev-a'), true);

    // Persistent failure: watermark must stay unset, so the next tick still
    // carries the same rows instead of leaving a hole on peers.
    const b = device(ws.root, 'b', []);
    const alwaysFail = (cwd, args, options) => {
      if (args[0] === 'push') return { status: 1, stdout: '', stderr: 'down (simulated)' };
      return realGit(cwd, args, options);
    };
    seed(b.dbPath, ['b1'], '2026-12-13T00:00:00.000Z');
    assert.throws(
      () => sync(b, ws.remote, { git: alwaysFail, maxPushAttempts: 1, now: at('2026-12-13T01:00:00Z') }),
      (error) => error.code === 'offsite_git_failed',
    );
    assert.equal(readMergeStates(b.dbPath).some((row) => row.key === 'export:dev-b'), false);
    const recovered = sync(b, ws.remote, { now: at('2026-12-13T01:05:00Z') });
    assert.equal(recovered.pushed.counts.usage_event, 1, 'rows exported before the failed push are still included');
    assert.equal(readMergeStates(b.dbPath).some((row) => row.key === 'export:dev-b'), true);
  } finally {
    rmSync(ws.root, { recursive: true, force: true });
  }
});

test('M62 a pruned shard gap is reported and backfilled by the daily full shard', { skip: !GIT_OK }, () => {
  const ws = workspace();
  const a = device(ws.root, 'a', ['a1']);
  const b = device(ws.root, 'b', []);
  try {
    const t1 = sync(a, ws.remote, { now: at('2026-12-11T01:00:00Z') });
    assert.equal(t1.pushed.full, true);

    seed(a.dbPath, ['a2'], '2026-12-12T00:00:00.000Z');
    const t2 = sync(a, ws.remote, { keep: 1, now: at('2026-12-12T00:30:00Z') });
    assert.equal(t2.pushed.full, false, 'within the full-shard window');
    assert.equal(t2.pushed.counts.usage_event, 1);
    assert.equal(t2.pushed.pruned.length, 1, 'the full shard is pruned from the remote worktree');

    const t3 = sync(b, ws.remote, { now: at('2026-12-12T02:00:00Z') });
    assert.equal(t3.pulled.gaps.length, 1, 'missing full shard is reported as a gap');
    assert.equal(t3.pulled.imported[0].gap, true);
    assert.deepEqual(eventIds(b.dbPath), ['a2']);

    const t4 = sync(a, ws.remote, { keep: 2, now: at('2026-12-13T02:00:00Z') });
    assert.equal(t4.pushed.full, true, 'no recent full shard -> export one');
    assert.equal(t4.pushed.counts.usage_event, 2);

    const t5 = sync(b, ws.remote, { now: at('2026-12-13T03:00:00Z') });
    assert.equal(t5.pulled.gaps.length, 0);
    assert.deepEqual(eventIds(b.dbPath), ['a1', 'a2']);
  } finally {
    rmSync(ws.root, { recursive: true, force: true });
  }
});

test('M62 a held sync lock rejects a concurrent shard sync', { skip: !GIT_OK }, () => {
  const ws = workspace();
  const a = device(ws.root, 'a', ['a1']);
  try {
    const release = acquireFileMutex(offsiteLockPath(a.staging));
    try {
      assert.throws(
        () => sync(a, ws.remote, { now: at('2026-12-12T10:00:00Z') }),
        (error) => error.code === 'offsite_sync_busy',
      );
    } finally {
      release();
    }
    assert.equal(existsSync(offsiteLockPath(a.staging)), false);
  } finally {
    rmSync(ws.root, { recursive: true, force: true });
  }
});
