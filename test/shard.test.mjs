import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { exportShard, importShard, inspectShard } from '../src/store/shard.mjs';

const NOW = () => new Date('2026-12-12T00:00:00.000Z');

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'lens-shard-'));
}

function addUsage(db, { source = 'qoder', id, ts = '2026-12-01T00:00:00.000Z', tokens = 100, session = 's1', turn = null, project = 'p1', ingested = '2026-12-11T00:00:00.000Z' } = {}) {
  db.prepare(
    `INSERT INTO usage_event
      (source, event_id, session_id, turn_id, project_key, project_path, ts_utc, ts_local_day,
       input_tokens, output_tokens, total_tokens, token_quality, timing_quality, ingested_at)
     VALUES (?, ?, ?, ?, ?, 'D:/work/x', ?, ?, ?, ?, ?, 'recorded', 'exact', ?)`,
  ).run(source, id, session, turn, project, ts, ts.slice(0, 10), tokens, tokens, tokens * 2, ingested);
}

function addTodo(db, { key = 'todo-1', version = 1, status = 'candidate', updatedAt = '2026-12-01T00:00:00.000Z' } = {}) {
  db.prepare(`INSERT OR IGNORE INTO recap_todo (source, session_id, ts_utc, project_key, quote, text_hash, todo_key)
              VALUES ('qoder', 's1', '2026-12-01T00:00:00.000Z', 'p1', 'quote', 'hash-1', ?)`).run(key);
  db.prepare(`INSERT INTO recap_todo_state (todo_key, status, previous_status, version, updated_at, updated_by)
              VALUES (?, ?, 'candidate', ?, ?, 'tester')
              ON CONFLICT(todo_key) DO UPDATE SET status = excluded.status, version = excluded.version, updated_at = excluded.updated_at`).run(key, status, version, updatedAt);
}

test('M58 export keeps facts, drops machine state, and stamps the device id', () => {
  const dir = tempDir();
  const sourcePath = join(dir, 'source.db');
  const shardPath = join(dir, 'shard.db');
  try {
    const db = openDatabase(sourcePath);
    addUsage(db, { id: 'e1' });
    addUsage(db, { id: 'e2', tokens: 200 });
    db.prepare(`INSERT INTO source_state (source, cursor_json, updated_at) VALUES ('qoder', '{"offset":99}', '2026-12-11T00:00:00.000Z')`).run();
    db.prepare(`INSERT INTO model_price (model_key, currency, unit, input_price, output_price, version, fetched_at) VALUES ('m1','CNY','1M tokens',1,2,'v1','2026-12-11T00:00:00.000Z')`).run();
    closeDatabase(db);

    const result = exportShard({ dbPath: sourcePath, outPath: shardPath, deviceId: 'dev-a', deviceName: 'A', since: 'full', now: NOW });
    assert.equal(result.ok, true);
    assert.match(result.sha256, /^[0-9a-f]{64}$/);

    const inspected = inspectShard(shardPath);
    assert.equal(inspected.manifest.device_id, 'dev-a');
    assert.equal(inspected.counts.usage_event, 2);
    assert.equal(inspected.counts.source_state, undefined);
    assert.equal(inspected.counts.model_price, undefined);

    const shard = openDatabase(shardPath);
    try {
      const devices = shard.prepare('SELECT DISTINCT device_id FROM usage_event').all().map((row) => row.device_id);
      assert.deepEqual(devices, ['dev-a']);
      assert.equal(shard.prepare('SELECT COUNT(*) AS n FROM source_state').get().n, 0);
      assert.equal(shard.prepare('SELECT COUNT(*) AS n FROM model_price').get().n, 0);
    } finally {
      closeDatabase(shard);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M58 export is deterministic for unchanged data', () => {
  const dir = tempDir();
  const sourcePath = join(dir, 'source.db');
  try {
    const db = openDatabase(sourcePath);
    addUsage(db, { id: 'e1' });
    closeDatabase(db);
    const first = exportShard({ dbPath: sourcePath, outPath: join(dir, 'a.db'), deviceId: 'dev-a', since: 'full', now: NOW });
    const second = exportShard({ dbPath: sourcePath, outPath: join(dir, 'b.db'), deviceId: 'dev-a', since: 'full', now: NOW });
    // SQLite stamps its own header per file, so the file hash is allowed to
    // differ; the fact content must be byte-identical.
    assert.equal(first.contentSha256, second.contentSha256);
    assert.deepEqual(first.counts, second.counts);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M59 import does not collide with local autoincrement ids', () => {
  const dir = tempDir();
  const sourcePath = join(dir, 'source.db');
  const shardPath = join(dir, 'shard.db');
  const targetPath = join(dir, 'target.db');
  try {
    const source = openDatabase(sourcePath);
    addUsage(source, { id: 'e1' });
    addUsage(source, { id: 'e2' });
    closeDatabase(source);
    exportShard({ dbPath: sourcePath, outPath: shardPath, deviceId: 'dev-a', since: 'full', now: NOW });

    // Target already has its own row (id=1); the shard's ids 1/2 must not take it down.
    const target = openDatabase(targetPath);
    addUsage(target, { id: 'local-1' });
    closeDatabase(target);

    const result = importShard({ dbPath: targetPath, shardPath, now: NOW });
    assert.equal(result.report.usage_event.inserted, 2);
    const check = openDatabase(targetPath);
    try {
      assert.deepEqual(
        check.prepare('SELECT event_id FROM usage_event ORDER BY event_id').all().map((row) => row.event_id),
        ['e1', 'e2', 'local-1'],
      );
    } finally {
      closeDatabase(check);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M59 import is additive and idempotent', () => {
  const dir = tempDir();
  const sourcePath = join(dir, 'source.db');
  const shardPath = join(dir, 'shard.db');
  const targetPath = join(dir, 'target.db');
  try {
    const source = openDatabase(sourcePath);
    addUsage(source, { id: 'e1' });
    addUsage(source, { id: 'e2', tokens: 300 });
    closeDatabase(source);
    exportShard({ dbPath: sourcePath, outPath: shardPath, deviceId: 'dev-a', since: 'full', now: NOW });

    const target = openDatabase(targetPath);
    closeDatabase(target);

    const first = importShard({ dbPath: targetPath, shardPath, now: NOW });
    assert.equal(first.report.usage_event.inserted, 2);
    assert.equal(first.report.usage_event.duplicates, 0);

    const second = importShard({ dbPath: targetPath, shardPath, now: NOW });
    assert.equal(second.report.usage_event.inserted, 0);
    assert.equal(second.report.usage_event.duplicates, 2);

    const check = openDatabase(targetPath);
    try {
      assert.equal(check.prepare('SELECT COUNT(*) AS n FROM usage_event').get().n, 2);
      assert.equal(check.prepare("SELECT device_id FROM usage_event WHERE event_id='e1'").get().device_id, 'dev-a');
    } finally {
      closeDatabase(check);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M59 same key with different content becomes a conflict, local row untouched', () => {
  const dir = tempDir();
  const sourcePath = join(dir, 'source.db');
  const shardPath = join(dir, 'shard.db');
  const targetPath = join(dir, 'target.db');
  try {
    const source = openDatabase(sourcePath);
    addUsage(source, { id: 'e1', tokens: 999 });
    closeDatabase(source);
    exportShard({ dbPath: sourcePath, outPath: shardPath, deviceId: 'dev-a', since: 'full', now: NOW });

    const target = openDatabase(targetPath);
    addUsage(target, { id: 'e1', tokens: 10 });
    closeDatabase(target);

    const result = importShard({ dbPath: targetPath, shardPath, now: NOW });
    assert.equal(result.report.usage_event.inserted, 0);
    assert.equal(result.report.usage_event.conflicts, 1);

    const check = openDatabase(targetPath);
    try {
      const row = check.prepare("SELECT total_tokens FROM usage_event WHERE event_id='e1'").get();
      assert.equal(row.total_tokens, 20, 'local row must not be overwritten');
      assert.equal(check.prepare('SELECT COUNT(*) AS n FROM merge_conflict').get().n, 1);
    } finally {
      closeDatabase(check);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M59 per-machine tables in a shard are reported and never merged', () => {
  const dir = tempDir();
  const sourcePath = join(dir, 'source.db');
  const shardPath = join(dir, 'shard.db');
  const targetPath = join(dir, 'target.db');
  try {
    const source = openDatabase(sourcePath);
    addUsage(source, { id: 'e1' });
    closeDatabase(source);
    exportShard({ dbPath: sourcePath, outPath: shardPath, deviceId: 'dev-a', since: 'full', now: NOW });

    const shard = openDatabase(shardPath);
    shard.prepare(`INSERT INTO source_state (source, cursor_json, updated_at) VALUES ('qoder', '{"bad":true}', '2026-12-11T00:00:00.000Z')`).run();
    closeDatabase(shard);

    const target = openDatabase(targetPath);
    closeDatabase(target);
    const result = importShard({ dbPath: targetPath, shardPath, now: NOW });
    assert.equal(result.forbidden.source_state, 1);

    const check = openDatabase(targetPath);
    try {
      assert.equal(check.prepare('SELECT COUNT(*) AS n FROM source_state').get().n, 0);
    } finally {
      closeDatabase(check);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M59 todo state merges by version, older state does not overwrite', () => {
  const dir = tempDir();
  const sourcePath = join(dir, 'source.db');
  const shardPath = join(dir, 'shard.db');
  const targetPath = join(dir, 'target.db');
  try {
    const source = openDatabase(sourcePath);
    addTodo(source, { key: 'todo-1', version: 2, status: 'confirmed', updatedAt: '2026-12-02T00:00:00.000Z' });
    closeDatabase(source);
    exportShard({ dbPath: sourcePath, outPath: shardPath, deviceId: 'dev-a', since: 'full', now: NOW });

    const target = openDatabase(targetPath);
    addTodo(target, { key: 'todo-1', version: 1, status: 'candidate', updatedAt: '2026-12-01T00:00:00.000Z' });
    closeDatabase(target);

    importShard({ dbPath: targetPath, shardPath, now: NOW });
    const check = openDatabase(targetPath);
    try {
      const state = check.prepare("SELECT status, version FROM recap_todo_state WHERE todo_key='todo-1'").get();
      assert.equal(state.version, 2);
      assert.equal(state.status, 'confirmed');
    } finally {
      closeDatabase(check);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M59 dry-run reports the merge and rolls everything back', () => {
  const dir = tempDir();
  const sourcePath = join(dir, 'source.db');
  const shardPath = join(dir, 'shard.db');
  const targetPath = join(dir, 'target.db');
  try {
    const source = openDatabase(sourcePath);
    addUsage(source, { id: 'e1' });
    closeDatabase(source);
    exportShard({ dbPath: sourcePath, outPath: shardPath, deviceId: 'dev-a', since: 'full', now: NOW });

    const target = openDatabase(targetPath);
    closeDatabase(target);
    const preview = importShard({ dbPath: targetPath, shardPath, dryRun: true, now: NOW });
    assert.equal(preview.dryRun, true);
    assert.equal(preview.report.usage_event.inserted, 1);

    const check = openDatabase(targetPath);
    try {
      assert.equal(check.prepare('SELECT COUNT(*) AS n FROM usage_event').get().n, 0);
    } finally {
      closeDatabase(check);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});