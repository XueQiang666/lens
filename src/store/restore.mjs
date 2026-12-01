import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, openSync, closeSync, fsyncSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { closeDatabase, openDatabase, validateDatabase } from '../db/index.mjs';
import { CURRENT_SCHEMA_VERSION } from '../db/migrations.mjs';
import { readServeAuth } from '../realtime/auth-token.mjs';
import { pruneBackups, runBackup, SAFETY_BACKUP_PATTERN, SAFETY_KEEP } from './backup.mjs';
import { allowedRestoreSnapshot } from './restore-policy.mjs';
import { acquireFileMutex } from './file-mutex.mjs';
import { assertTableName } from './sql-identifiers.mjs';

const COUNT_TABLES = [
  'usage_event', 'credit_event', 'activity_session', 'source_state', 'ingest_run',
  'session', 'project', 'model_price', 'calibration', 'alert', 'credit_account',
  'account_sync_state', 'account_audit', 'schema_version',
  'recap_session', 'recap_day', 'recap_todo', 'recap_skill', 'recap_todo_state', 'recap_todo_audit',
];

function restoreError(code, message) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  return error;
}

function tableNames(db) {
  return new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name));
}

function summarize(db) {
  const tables = tableNames(db);
  const counts = {};
  for (const table of COUNT_TABLES) {
    counts[table] = tables.has(table) ? db.prepare(`SELECT COUNT(*) AS n FROM ${assertTableName(table, db)}`).get().n : null;
  }
  const usage = tables.has('usage_event')
    ? db.prepare(`SELECT COUNT(*) AS rows,
        COALESCE(SUM(input_tokens),0) AS input_tokens,
        COALESCE(SUM(output_tokens),0) AS output_tokens,
        COALESCE(SUM(total_tokens),0) AS total_tokens,
        COALESCE(SUM(credits),0) AS credits,
        MAX(ts_utc) AS max_ts_utc FROM usage_event`).get()
    : null;
  const credits = tables.has('credit_event')
    ? db.prepare('SELECT COUNT(*) AS rows, COALESCE(SUM(credits),0) AS credits, MAX(ts_utc) AS max_ts_utc FROM credit_event').get()
    : null;
  const versionRow = tables.has('schema_version')
    ? db.prepare('SELECT MAX(version) AS version FROM schema_version').get()
    : null;
  return { schemaVersion: versionRow?.version ?? 0, counts, usage, credits };
}

function inspectDatabase(path, { backup = false } = {}) {
  let db;
  try {
    db = new DatabaseSync(path, { readOnly: true });
  } catch (error) {
    throw restoreError(backup ? 'backup_integrity_failed' : 'database_unreadable', `cannot open database: ${String(error?.message ?? error)}`);
  }
  try {
    let checks;
    try {
      checks = db.prepare('PRAGMA integrity_check').all();
    } catch (error) {
      throw restoreError(backup ? 'backup_integrity_failed' : 'database_integrity_failed', `database integrity check failed: ${String(error?.message ?? error)}`);
    }
    if (checks.length !== 1 || checks[0].integrity_check !== 'ok') {
      throw restoreError(backup ? 'backup_integrity_failed' : 'database_integrity_failed', 'database integrity check failed');
    }
    try {
      validateDatabase(db, { readOnly: true });
    } catch (error) {
      const code = error?.code === 'database_schema_newer'
        ? 'backup_schema_newer'
        : backup ? 'backup_schema_invalid' : 'database_schema_invalid';
      throw restoreError(code, String(error?.message ?? error));
    }
    const summary = summarize(db);
    return { integrity: 'ok', summary };
  } finally {
    db.close();
  }
}

export async function inspectBackup({ backupPath, backupsDir = null }) {
  if (!backupPath || !existsSync(backupPath)) throw restoreError('backup_not_found', `backup not found: ${backupPath ?? '(unset)'}`);
  if (backupsDir && !allowedRestoreSnapshot(backupPath, backupsDir)) throw restoreError('backup_not_allowed', 'backup path is outside the allowed backup directory');
  const inspected = inspectDatabase(backupPath, { backup: true });
  return {
    backupPath,
    integrity: inspected.integrity,
    schemaVersion: inspected.summary.schemaVersion,
    needsMigration: inspected.summary.schemaVersion < CURRENT_SCHEMA_VERSION,
    summary: inspected.summary,
  };
}

function comparableCounts(summary) {
  const counts = { ...summary.counts };
  delete counts.schema_version;
  return counts;
}

function normalizedPath(value) {
  const path = resolve(value);
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

export async function detectServe({ dataDir, dbPath = null } = {}) {
  if (!dataDir) return { running: false };
  const auth = readServeAuth(dataDir);
  if (!auth) return { running: false };
  if (dbPath && auth.dbPath && normalizedPath(auth.dbPath) !== normalizedPath(dbPath)) return { running: false };
  try {
    const response = await fetch(`http://127.0.0.1:${auth.port}/health`, { signal: AbortSignal.timeout(1500) });
    if (!response.ok) throw new Error(`health HTTP ${response.status}`);
    const health = await response.json();
    if (health?.bootId === auth.bootId) return { running: true, port: auth.port, pid: auth.pid ?? null };
    if (auth.pid) {
      try { process.kill(auth.pid, 0); return { running: true, port: auth.port, pid: auth.pid, unverified: true }; } catch { /* stale pid */ }
    }
    return { running: false };
  } catch (error) {
    if (auth.pid) {
      try { process.kill(auth.pid, 0); return { running: true, port: auth.port, pid: auth.pid, unverified: true }; } catch { return { running: false }; }
    }
    throw restoreError('serve_state_unknown', `cannot verify whether Lens serve is stopped: ${String(error?.message ?? error)}`);
  }
}

function acquireWriteLock(dbPath) {
  if (!existsSync(dbPath)) return null;
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 0');
    db.exec('BEGIN IMMEDIATE');
    return {
      db,
      release() {
        try { if (db.isTransaction) db.exec('ROLLBACK'); } finally { db.close(); }
      },
      checkpointAndClose() {
        try {
          if (db.isTransaction) db.exec('COMMIT');
          db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        } finally {
          db.close();
        }
      },
    };
  } catch (error) {
    db.close();
    throw restoreError('database_busy', `database is in use: ${String(error?.message ?? error)}`);
  }
}

function acquireRestoreMutex(dbPath) {
  return acquireFileMutex(`${dbPath}.restore.lock`, {
    code: 'restore_in_progress',
    message: 'another restore is already running for this database',
  });
}

function syncFile(path) {
  const fd = openSync(path, 'r+');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export async function previewRestore({ backupPath, dbPath, dataDir = null, backupsDir = null, probeServe = detectServe } = {}) {
  if (!dbPath) throw restoreError('database_path_required', 'restore preview requires a database path');
  const home = dataDir ?? dirname(dbPath);
  const backup = await inspectBackup({ backupPath, backupsDir: backupsDir ?? join(home, 'backups') });
  const current = existsSync(dbPath) ? inspectDatabase(dbPath) : null;
  const serve = await probeServe({ dataDir: home, dbPath });
  return {
    previewOnly: true,
    canApply: !serve?.running,
    target: dbPath,
    backup,
    current,
    serve,
  };
}

export async function restoreBackup({
  backupPath,
  dbPath,
  backupsDir = null,
  dataDir = null,
  apply = false,
  probeServe = detectServe,
} = {}) {
  if (!dbPath) throw restoreError('database_path_required', 'restore requires --db or a configured database path');
  const home = dataDir ?? dirname(dbPath);
  const safetyDir = backupsDir ?? join(home, 'backups');
  const backup = await inspectBackup({ backupPath, backupsDir: safetyDir });
  const current = existsSync(dbPath) ? inspectDatabase(dbPath) : null;
  const result = { applied: false, target: dbPath, backup, current };
  if (!apply) return result;

  const serve = await probeServe({ dataDir: home, dbPath });
  if (serve?.running) throw restoreError('serve_running', 'stop lens serve before applying a restore');
  let lock = null;
  let replaced = false;

  const destinationDir = dirname(dbPath);
  mkdirSync(destinationDir, { recursive: true });
  mkdirSync(safetyDir, { recursive: true });
  const releaseMutex = acquireRestoreMutex(dbPath);
  // Serve holds this lock for its whole lifetime. Acquiring it after the probe
  // closes the probe -> rename window: whichever process wins the lock owns the
  // database lifecycle; the loser fails loudly instead of writing two databases
  // through the same path (D123).
  let releaseServeLock = null;
  try {
    releaseServeLock = acquireFileMutex(`${dbPath}.serve.lock`, {
      code: 'serve_or_restore_active',
      message: 'lens serve or another restore owns the database lifecycle lock',
    });
  } catch (error) {
    releaseMutex();
    throw restoreError('serve_or_restore_active', String(error?.message ?? error));
  }
  let safetyBackup = null;
  const temp = join(destinationDir, `.lens.restore-${process.pid}-${randomBytes(6).toString('hex')}.db`);
  try {
    lock = acquireWriteLock(dbPath);
    if (current) {
      safetyBackup = runBackup({ dbPath, backupsDir: safetyDir, keep: null, prefix: 'lens-pre-restore', countQuery: 'usage_event' }).path;
      // Safety snapshots are full database copies. Give them their own bounded
      // retention instead of accumulating one per restore forever (D126).
      pruneBackups({ backupsDir: safetyDir, keep: SAFETY_KEEP, pattern: SAFETY_BACKUP_PATTERN });
    }
    copyFileSync(backupPath, temp);
    syncFile(temp);
    if (lock) {
      lock.checkpointAndClose();
      lock = null;
    }
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
    renameSync(temp, dbPath);
    replaced = true;
    const migratedFrom = backup.needsMigration ? backup.schemaVersion : null;
    if (backup.needsMigration) {
      const migrationDb = openDatabase(dbPath);
      closeDatabase(migrationDb);
    }
    const restored = inspectDatabase(dbPath);
    if (JSON.stringify(comparableCounts(restored.summary)) !== JSON.stringify(comparableCounts(backup.summary))) {
      throw restoreError('restore_verification_failed', 'restored database summary does not match the backup');
    }
    releaseMutex();
    releaseServeLock();
    return { ...result, applied: true, verified: true, safetyBackup, restored, migratedFrom };
  } catch (error) {
    releaseMutex();
    releaseServeLock();
    if (lock) {
      try { lock.release(); } catch { /* preserve the original failure */ }
    }
    try { rmSync(temp, { force: true }); } catch { /* preserve the original failure */ }
    if (replaced) {
      if (safetyBackup) {
        const rollback = join(destinationDir, `.lens.rollback-${process.pid}-${randomBytes(6).toString('hex')}.db`);
        copyFileSync(safetyBackup, rollback);
        rmSync(`${dbPath}-wal`, { force: true });
        rmSync(`${dbPath}-shm`, { force: true });
        renameSync(rollback, dbPath);
      } else {
        try { rmSync(dbPath, { force: true }); } catch { /* preserve the original failure */ }
      }
    }
    throw error;
  }
}
