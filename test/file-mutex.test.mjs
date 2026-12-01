import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { getAdapter } from '../src/adapters/index.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { acquireFileMutex } from '../src/store/file-mutex.mjs';
import { ingestSource } from '../src/store/ingest.mjs';
import { makeTempHome } from './helpers.mjs';

test('file mutex is exclusive, idempotent to release and recovers stale pid files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lens-file-mutex-'));
  try {
    const lock = join(dir, 'operation.lock');
    const release = acquireFileMutex(lock);
    assert.throws(() => acquireFileMutex(lock), (error) => error.code === 'file_mutex_busy');
    release();
    release();
    assert.equal(existsSync(lock), false);
    writeFileSync(lock, '99999999');
    const recovered = acquireFileMutex(lock);
    recovered();
    assert.equal(existsSync(lock), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('D121 empty or malformed lock files are recovered instead of blocking forever', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lens-file-mutex-'));
  try {
    for (const contents of ['', 'not-a-pid', '0', '-1']) {
      const lock = join(dir, `${contents || 'empty'}.lock`);
      writeFileSync(lock, contents, 'utf8');
      const release = acquireFileMutex(lock);
      assert.equal(existsSync(lock), true, 'the recovered lock is now owned');
      release();
      assert.equal(existsSync(lock), false, `${JSON.stringify(contents)} must not poison the lock path`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ingest reports a busy cross-process lock without touching source state', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  const release = acquireFileMutex(`${dbPath}.ingest.lock`);
  try {
    const result = await ingestSource(db, getAdapter('fixture'), {}, { dbPath });
    assert.equal(result.run.error, 'another ingest is already running for this database');
    assert.equal(result.run.rowsNew, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM source_state').get().c, 0);
    assert.equal(existsSync(`${dbPath}.ingest.lock`), true);
  } finally {
    release();
    closeDatabase(db);
    cleanup();
  }
});
