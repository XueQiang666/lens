import assert from 'node:assert/strict';
import { closeSync, openSync, readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { readSqliteIdentity, sqliteSourceRebuilt } from '../src/adapters/sqlite-source.mjs';
import { makeTempHome } from './helpers.mjs';

function makeSourceDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE session (id TEXT PRIMARY KEY, cwd TEXT);
    CREATE TABLE model_usage (id TEXT PRIMARY KEY, session_id TEXT);
  `);
  db.exec("INSERT INTO session VALUES ('s1', 'D:\\workspace\\a');");
  db.close();
}

function schemaVersion(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare('PRAGMA schema_version').get().schema_version;
  } finally {
    db.close();
  }
}

// SQLite records the library version number of the writing process at byte 96
// of the database header. Rewriting it emulates an upstream app upgrading its
// bundled SQLite without touching the schema at all.
function rewriteWriterVersion(dbPath, value) {
  const header = readFileSync(dbPath).subarray(0, 100);
  header.writeUInt32BE(value, 96);
  const fd = openSync(dbPath, 'r+');
  try {
    writeSync(fd, header, 0, header.length, 0);
  } finally {
    closeSync(fd);
  }
}

test('D47 the schema cookie comes from header offset 40, not the writer version at 96', () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const dbPath = join(dir, 'source.sqlite');
    makeSourceDb(dbPath);
    const identity = readSqliteIdentity(dbPath);
    assert.equal(identity.schemaCookie, schemaVersion(dbPath), 'matches PRAGMA schema_version');
    assert.equal(identity.schemaCookie, 2, 'two CREATE TABLE statements bumped it twice');

    const raw = readFileSync(dbPath);
    assert.equal(raw.readUInt32BE(40), identity.schemaCookie);
    assert.notEqual(raw.readUInt32BE(96), identity.schemaCookie, 'offset 96 holds the writer version');
  } finally {
    cleanup();
  }
});

test('D47 an upstream SQLite upgrade no longer looks like a schema change', () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const dbPath = join(dir, 'source.sqlite');
    makeSourceDb(dbPath);
    const before = readSqliteIdentity(dbPath);
    rewriteWriterVersion(dbPath, 3045001);

    const after = readSqliteIdentity(dbPath);
    assert.equal(after.schemaCookie, before.schemaCookie, 'the schema cookie is unchanged');
    assert.equal(
      sqliteSourceRebuilt(before, after, { watermark: 0, rowCount: 1, maxUpdatedAt: 1 }),
      false,
      'a writer-version bump must not purge and re-read the whole source',
    );
  } finally {
    cleanup();
  }
});

test('S25 upstream retention that removes old rows is not mistaken for a rebuild', () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const dbPath = join(dir, 'source.sqlite');
    makeSourceDb(dbPath);
    const identity = readSqliteIdentity(dbPath);
    assert.equal(
      sqliteSourceRebuilt(identity, identity, { watermark: 100, rowCount: 1, maxUpdatedAt: 200 }),
      false,
      'a smaller retained row set with a forward watermark is normal retention',
    );
    assert.equal(
      sqliteSourceRebuilt(identity, identity, { watermark: 200, rowCount: 1, maxUpdatedAt: 100 }),
      true,
      'a backward watermark still proves the source was replaced',
    );
  } finally {
    cleanup();
  }
});

test('D47 a real schema change still triggers a rebuild', () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const dbPath = join(dir, 'source.sqlite');
    makeSourceDb(dbPath);
    const before = readSqliteIdentity(dbPath);

    const db = new DatabaseSync(dbPath);
    db.exec('ALTER TABLE model_usage ADD COLUMN completed_at INTEGER;');
    db.close();

    const after = readSqliteIdentity(dbPath);
    assert.notEqual(after.schemaCookie, before.schemaCookie, 'the cookie moved');
    assert.equal(after.schemaCookie, schemaVersion(dbPath));
    assert.equal(sqliteSourceRebuilt(before, after, { watermark: 0, rowCount: 1, maxUpdatedAt: 1 }), true);
  } finally {
    cleanup();
  }
});
