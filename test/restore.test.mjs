import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { runBackup } from '../src/store/backup.mjs';
import { inspectBackup, previewRestore, restoreBackup } from '../src/store/restore.mjs';
import { acquireFileMutex } from '../src/store/file-mutex.mjs';
import { allowedRestoreSnapshot } from '../src/store/restore-policy.mjs';
import { makeTempHome } from './helpers.mjs';

function event(id) {
  return {
    source: 'fixture', event_id: id, ts_utc: '2026-11-27T00:00:00.000Z',
    input_tokens: 10, output_tokens: 5,
  };
}

function seed(dbPath, ids) {
  const db = openDatabase(dbPath);
  insertEvents(db, ids.map(event), { timezone: 'Asia/Shanghai' });
  closeDatabase(db);
}

test('D79 restore snapshots must resolve inside the configured backup directory', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  try {
    const backupsDir = join(dir, 'backups');
    const source = openDatabase(dbPath);
    insertEvents(source, [event('a')]);
    closeDatabase(source);
    const backup = runBackup({ dbPath, backupsDir });
    assert.equal(allowedRestoreSnapshot(backup.path, backupsDir), true);
    const nested = join(backupsDir, 'nested');
    mkdirSync(nested, { recursive: true });
    const nestedSnapshot = join(nested, 'lens-2026-11-20-000000.db');
    writeFileSync(nestedSnapshot, readFileSync(backup.path));
    assert.equal(allowedRestoreSnapshot(nestedSnapshot, backupsDir), true);

    const outside = join(dir, 'lens-2026-11-20-000000.db');
    writeFileSync(outside, readFileSync(backup.path));
    assert.equal(allowedRestoreSnapshot(outside, backupsDir), false);
    assert.equal(allowedRestoreSnapshot(join(backupsDir, '..', 'lens-2026-11-20-000000.db'), backupsDir), false);
    const sibling = join(dir, 'backups-evil');
    mkdirSync(sibling, { recursive: true });
    const siblingSnapshot = join(sibling, 'lens-2026-11-20-000000.db');
    writeFileSync(siblingSnapshot, readFileSync(backup.path));
    assert.equal(allowedRestoreSnapshot(siblingSnapshot, backupsDir), false);
    const externalDir = join(dir, 'external');
    mkdirSync(externalDir, { recursive: true });
    const externalSnapshot = join(externalDir, 'lens-2026-11-20-000000.db');
    writeFileSync(externalSnapshot, readFileSync(backup.path));
    const junction = join(dir, 'backup-link');
    symlinkSync(externalDir, junction, 'junction');
    assert.equal(allowedRestoreSnapshot(join(junction, 'lens-2026-11-20-000000.db'), backupsDir), false);
    await assert.rejects(() => inspectBackup({ backupPath: outside, backupsDir }), (error) => error.code === 'backup_not_allowed');
  } finally {
    cleanup();
  }
});

test('restore dry-run inspects a snapshot without touching the target', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  try {
    seed(dbPath, ['a', 'b']);
    const backupsDir = join(dir, 'backups');
    const backup = runBackup({ dbPath, backupsDir });
    seed(dbPath, ['a', 'b', 'c']);

    const result = await restoreBackup({ backupPath: backup.path, dbPath, backupsDir, dataDir: dir, apply: false });
    assert.equal(result.applied, false);
    assert.equal(result.backup.integrity, 'ok');
    assert.equal(result.backup.summary.counts.usage_event, 2);
    assert.equal(result.current.summary.counts.usage_event, 3);

    const db = openDatabase(dbPath, { readOnly: true });
    assert.equal(db.prepare('SELECT COUNT(*) c FROM usage_event').get().c, 3);
    closeDatabase(db);
  } finally {
    cleanup();
  }
});

test('D123 restore refuses to race a serve that holds the database lifecycle lock', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  try {
    seed(dbPath, ['a', 'b']);
    const backupsDir = join(dir, 'backups');
    const backup = runBackup({ dbPath, backupsDir });
    seed(dbPath, ['a', 'b', 'c']);
    const releaseServe = acquireFileMutex(`${dbPath}.serve.lock`);

    try {
      await assert.rejects(
        () => restoreBackup({
          backupPath: backup.path, dbPath, backupsDir, dataDir: dir, apply: true,
          probeServe: async () => ({ running: false }),
        }),
        (error) => error.code === 'serve_or_restore_active',
      );
    } finally {
      releaseServe();
    }
    const stillCurrent = openDatabase(dbPath, { readOnly: true });
    try {
      assert.equal(stillCurrent.prepare('SELECT COUNT(*) c FROM usage_event').get().c, 3, 'no replacement may happen while serve owns the lock');
    } finally {
      closeDatabase(stillCurrent);
    }

    const result = await restoreBackup({
      backupPath: backup.path, dbPath, backupsDir, dataDir: dir, apply: true,
      probeServe: async () => ({ running: false }),
    });
    assert.equal(result.applied, true);
    assert.equal(result.restored.summary.counts.usage_event, 2);
  } finally {
    cleanup();
  }
});

test('restore preview reports backup, target and serve state without writing', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  try {
    seed(dbPath, ['a', 'b']);
    const backupsDir = join(dir, 'backups');
    const backup = runBackup({ dbPath, backupsDir });
    seed(dbPath, ['a', 'b', 'c']);

    const result = await previewRestore({
      backupPath: backup.path, dbPath, dataDir: dir,
      probeServe: async () => ({ running: true, port: 8787 }),
    });
    assert.equal(result.previewOnly, true);
    assert.equal(result.canApply, false);
    assert.equal(result.backup.summary.counts.usage_event, 2);
    assert.equal(result.backup.summary.counts.recap_todo_state, 0);
    assert.equal(result.backup.summary.counts.recap_todo_audit, 0);
    assert.equal(result.current.summary.counts.usage_event, 3);
    assert.equal(result.serve.running, true);
    assert.equal(existsSync(`${dbPath}.restore.lock`), false);

    const db = openDatabase(dbPath, { readOnly: true });
    assert.equal(db.prepare('SELECT COUNT(*) c FROM usage_event').get().c, 3);
    closeDatabase(db);
  } finally {
    cleanup();
  }
});

test('restore apply replaces the database, keeps a safety snapshot and verifies counts', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  try {
    seed(dbPath, ['a', 'b']);
    const backupsDir = join(dir, 'backups');
    const backup = runBackup({ dbPath, backupsDir });
    seed(dbPath, ['a', 'b', 'c']);

    const result = await restoreBackup({ backupPath: backup.path, dbPath, backupsDir, dataDir: dir, apply: true });
    assert.equal(result.applied, true);
    assert.equal(result.verified, true);
    assert.ok(existsSync(result.safetyBackup));
    assert.equal(result.restored.summary.counts.usage_event, 2);

    const db = openDatabase(dbPath, { readOnly: true });
    assert.equal(db.prepare('SELECT COUNT(*) c FROM usage_event').get().c, 2);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM usage_event WHERE event_id='c'").get().c, 0);
    closeDatabase(db);
  } finally {
    cleanup();
  }
});

test('restore rejects corrupt and future-schema snapshots', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  try {
    seed(dbPath, ['a']);
    const corrupt = join(dir, 'corrupt.db');
    writeFileSync(corrupt, 'not a sqlite database');
    await assert.rejects(() => inspectBackup({ backupPath: corrupt }), (error) => error.code === 'backup_integrity_failed');

    const future = join(dir, 'future.db');
    const db = openDatabase(future);
    db.prepare('UPDATE schema_version SET version = 999 WHERE version = 18').run();
    closeDatabase(db);
    await assert.rejects(() => inspectBackup({ backupPath: future }), (error) => error.code === 'backup_schema_newer');
  } finally {
    cleanup();
  }
});

test('restore rejects snapshots missing required operational tables', async () => {
  const { dbPath, cleanup } = makeTempHome();
  try {
    seed(dbPath, ['a']);
    const db = openDatabase(dbPath);
    db.exec('DROP TABLE source_state');
    closeDatabase(db);
    await assert.rejects(() => inspectBackup({ backupPath: dbPath }), (error) => error.code === 'backup_schema_invalid');
  } finally {
    cleanup();
  }
});

test('restore verification failure rolls the target back to its pre-restore state', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  try {
    seed(dbPath, ['a', 'b']);
    const backupsDir = join(dir, 'backups');
    const backup = runBackup({ dbPath, backupsDir });
    seed(dbPath, ['a', 'b', 'c']);
    const alternate = join(dir, 'alternate.db');
    seed(alternate, ['x']);

    await assert.rejects(() => restoreBackup({
      backupPath: backup.path, dbPath, backupsDir, dataDir: dir, apply: true,
      probeServe: async () => {
        writeFileSync(backup.path, readFileSync(alternate));
        return { running: false };
      },
    }), (error) => error.code === 'restore_verification_failed');

    const db = openDatabase(dbPath, { readOnly: true });
    assert.equal(db.prepare('SELECT COUNT(*) c FROM usage_event').get().c, 3);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM usage_event WHERE event_id='c'").get().c, 1);
    closeDatabase(db);
  } finally {
    cleanup();
  }
});

test('restore refuses a concurrent restore lock for the same database', async () => {
  const { dbPath, cleanup } = makeTempHome();
  try {
    seed(dbPath, ['a']);
    const backupsDir = join(dbPath + '-backups');
    const backup = runBackup({ dbPath, backupsDir });
    writeFileSync(`${dbPath}.restore.lock`, String(process.pid));
    await assert.rejects(() => restoreBackup({
      backupPath: backup.path, dbPath, backupsDir, dataDir: dbPath + '-home', apply: true,
      probeServe: async () => ({ running: false }),
    }), (error) => error.code === 'restore_in_progress');
  } finally {
    cleanup();
  }
});

test('restore refuses while serve is online or the target is write-locked', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  try {
    seed(dbPath, ['a']);
    const backupsDir = join(dir, 'backups');
    const backup = runBackup({ dbPath, backupsDir });
    await assert.rejects(() => restoreBackup({
      backupPath: backup.path, dbPath, backupsDir, dataDir: dir, apply: true,
      probeServe: async () => ({ running: true, port: 8787 }),
    }), (error) => error.code === 'serve_running');

    const db = openDatabase(dbPath);
    db.exec('BEGIN IMMEDIATE');
    try {
      await assert.rejects(() => restoreBackup({
        backupPath: backup.path, dbPath, backupsDir, dataDir: dir, apply: true,
        probeServe: async () => ({ running: false }),
      }), (error) => error.code === 'database_busy');
    } finally {
      db.exec('ROLLBACK');
      closeDatabase(db);
    }
  } finally {
    cleanup();
  }
});
