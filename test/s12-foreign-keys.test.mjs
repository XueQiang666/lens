import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { closeDatabase, openDatabase, runMigrations, schemaVersion } from '../src/db/index.mjs';
import { CURRENT_SCHEMA_VERSION } from '../src/db/migrations.mjs';
import { migrations } from '../src/db/migrations.mjs';
import { makeTempHome } from './helpers.mjs';

function insertAccount(db, accountId) {
  db.prepare(`INSERT INTO credit_account(account_id,source,alias,credential_ref,created_at,updated_at)
    VALUES (?, 'qoder', ?, ?, '2026-11-30T00:00:00.000Z', '2026-11-30T00:00:00.000Z')`)
    .run(accountId, accountId, `credential:${accountId}`);
}

function seedLegacyV20(dbPath) {
  const db = new DatabaseSync(dbPath, { enableForeignKeyConstraints: false });
  try {
    db.exec('CREATE TABLE schema_version (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)');
    for (const migration of migrations.filter((entry) => entry.version <= 20)) {
      migration.up(db);
      db.prepare('INSERT INTO schema_version(version,name,applied_at) VALUES (?,?,?)').run(
        migration.version, migration.name, '2026-11-30T00:00:00.000Z',
      );
    }
    insertAccount(db, 'kept-account');
    db.prepare("INSERT INTO account_sync_state(account_id,updated_at) VALUES ('kept-account','2026-11-30T00:00:00.000Z')").run();
    db.prepare("INSERT INTO account_sync_state(account_id,updated_at) VALUES ('orphan-state','2026-11-30T00:00:00.000Z')").run();
    db.prepare("INSERT INTO account_audit(account_id,action,result,created_at) VALUES ('kept-account','authorize','success','2026-11-30T00:00:00.000Z')").run();
    db.prepare("INSERT INTO account_audit(account_id,action,result,created_at) VALUES ('orphan-audit','authorize','success','2026-11-30T00:00:00.000Z')").run();
  } finally {
    db.close();
  }
}

test('S12 upgrade removes legacy account orphans before enforcing foreign keys', () => {
  const { dbPath, cleanup } = makeTempHome();
  try {
    seedLegacyV20(dbPath);
    const db = openDatabase(dbPath);
    try {
      assert.equal(schemaVersion(db), CURRENT_SCHEMA_VERSION);
      assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM account_sync_state WHERE account_id='orphan-state'").get().n, 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM account_audit WHERE account_id='orphan-audit'").get().n, 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM account_sync_state WHERE account_id='kept-account'").get().n, 1);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM account_audit WHERE account_id='kept-account'").get().n, 1);
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    } finally {
      closeDatabase(db);
    }
    const reopened = openDatabase(dbPath, { readOnly: true });
    try {
      assert.equal(schemaVersion(reopened), CURRENT_SCHEMA_VERSION);
      assert.equal(reopened.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
      assert.deepEqual(reopened.prepare('PRAGMA foreign_key_check').all(), []);
    } finally {
      closeDatabase(reopened);
    }
  } finally {
    cleanup();
  }
});

test('S12 migration reports orphan deletion counts and rolls back atomically', () => {
  const first = makeTempHome();
  try {
    seedLegacyV20(first.dbPath);
    const db = new DatabaseSync(first.dbPath, { enableForeignKeyConstraints: false });
    try {
      const report = runMigrations(db);
      const migration = report.applied.find((entry) => entry.version === 21);
      assert.deepEqual(migration.removedOrphans, { account_sync_state: 1, account_audit: 1 });
      assert.equal(schemaVersion(db), CURRENT_SCHEMA_VERSION);
      assert.deepEqual(runMigrations(db).applied, []);
    } finally {
      closeDatabase(db);
    }
  } finally {
    first.cleanup();
  }

  const second = makeTempHome();
  try {
    seedLegacyV20(second.dbPath);
    const blocked = new DatabaseSync(second.dbPath, { enableForeignKeyConstraints: false });
    try {
      blocked.exec("CREATE TRIGGER reject_audit_cleanup BEFORE DELETE ON account_audit BEGIN SELECT RAISE(ABORT, 'cleanup blocked'); END");
      assert.throws(() => runMigrations(blocked), /cleanup blocked/);
      assert.equal(schemaVersion(blocked), 20);
      assert.equal(blocked.prepare("SELECT COUNT(*) AS n FROM account_audit WHERE account_id='orphan-audit'").get().n, 1);
      assert.equal(blocked.prepare("SELECT COUNT(*) AS n FROM account_sync_state WHERE account_id='orphan-state'").get().n, 1);
      assert.equal(blocked.isTransaction, false);
    } finally {
      closeDatabase(blocked);
    }
  } finally {
    second.cleanup();
  }
});

test('S12 enabled foreign keys reject orphans and cascade account deletion', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    insertAccount(db, 'cascade-account');
    db.prepare("INSERT INTO account_sync_state(account_id,updated_at) VALUES ('cascade-account','2026-11-30T00:00:00.000Z')").run();
    db.prepare("INSERT INTO account_audit(account_id,action,result,created_at) VALUES ('cascade-account','authorize','success','2026-11-30T00:00:00.000Z')").run();
    assert.throws(() => db.prepare("INSERT INTO account_sync_state(account_id,updated_at) VALUES ('missing','2026-11-30T00:00:00.000Z')").run(), /FOREIGN KEY constraint failed/);
    assert.throws(() => db.prepare("INSERT INTO account_audit(account_id,action,result,created_at) VALUES ('missing','authorize','success','2026-11-30T00:00:00.000Z')").run(), /FOREIGN KEY constraint failed/);
    db.prepare("DELETE FROM credit_account WHERE account_id='cascade-account'").run();
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM account_sync_state WHERE account_id='cascade-account'").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM account_audit WHERE account_id='cascade-account'").get().n, 0);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});
