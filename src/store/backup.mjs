// Database backups for the local lens store.
//
// The store runs in WAL mode, so a plain file copy can silently produce an
// empty or torn database (committed rows may still live in lens.db-wal).
// Backups therefore use SQLite's transactional `VACUUM INTO`, which writes a
// single standalone file with no sidecars and compacts it while copying.
//
// Snapshots are named `lens-YYYY-MM-DD-HHmmss.db`; retention only ever removes
// files matching that pattern, so unrelated files in the backups directory
// (notes, exports, snapshots of other tools) are never touched.

import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { DatabaseSync } from 'node:sqlite';
import { assertTableName } from './sql-identifiers.mjs';

// Snapshots are named lens-YYYY-MM-DD-HHmmss.db; a same-second collision gets
// an extra -N suffix, so the pattern must accept it or those snapshots would be
// invisible to listing and retention (and accumulate forever).
export const BACKUP_PATTERN = /^lens-(\d{4}-\d{2}-\d{2}-\d{6})(?:-(\d+))?\.db$/;
export const SAFETY_BACKUP_PATTERN = /^lens-pre-restore-(\d{4}-\d{2}-\d{2}-\d{6})(?:-(\d+))?\.db$/;
export const SAFETY_KEEP = 7;
export const DEFAULT_KEEP = 7;

function pad(n) {
  return String(n).padStart(2, '0');
}

// Snapshot name encodes the local clock time so a directory listing sorts
// chronologically even on filesystems with coarse mtime granularity.
function snapshotName(now = new Date(), prefix = 'lens') {
  return `${prefix}-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.db`;
}

// `7` or `7d` -> 7; anything else -> null (caller reports the bad value).
// Zero is valid and explicitly means "remove all Lens snapshots".
export function parseRetention(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim().toLowerCase();
  const match = /^(\d+)(?:d)?$/.exec(text);
  if (!match) return null;
  const keep = Number(match[1]);
  return Number.isSafeInteger(keep) ? keep : null;
}

function requireRetention(value) {
  const keep = parseRetention(value);
  if (keep === null) {
    throw new Error(`invalid backup keep value: ${String(value)} (expected a non-negative safe integer N or Nd)`);
  }
  return keep;
}

export function listBackups({ backupsDir, pattern = BACKUP_PATTERN }) {
  if (!backupsDir || !existsSync(backupsDir)) return [];
  const items = [];
  for (const name of readdirSync(backupsDir)) {
    if (!pattern.test(name)) continue;
    const path = join(backupsDir, name);
    let stat;
    try {
      stat = statSync(path);
    } catch {
      continue;
    }
    items.push({ name, path, bytes: stat.size, mtime: stat.mtime.toISOString() });
  }
  // Sort by the encoded clock time, then by the same-second sequence number.
  // Plain name ordering is wrong here: "...-112700.db" sorts before
  // "...-112700-2.db" because '-' > '.', which would report the older twin as
  // newer and make retention keep the wrong file.
  items.sort((a, b) => {
    const am = pattern.exec(a.name);
    const bm = pattern.exec(b.name);
    if (am[1] !== bm[1]) return bm[1].localeCompare(am[1]);
    return Number(bm[2] ?? 1) - Number(am[2] ?? 1);
  });
  return items;
}

// Delete snapshots beyond the newest `keep`; returns the removed names.
// Retention only ever touches files matching its own prefix pattern — unrelated
// files in the backups directory are never touched.
function removeBackups(items, unlinkImpl) {
  const removed = [];
  const failed = [];
  for (const item of items) {
    try {
      unlinkImpl(item.path);
      removed.push(item.name);
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      failed.push(item.name);
    }
  }
  if (failed.length) {
    const error = new Error(`backup prune failed: ${failed.join(', ')}`);
    error.code = 'backup_prune_failed';
    error.failed = failed;
    throw error;
  }
  return removed;
}

export function pruneBackups({ backupsDir, keep = DEFAULT_KEEP, pattern = BACKUP_PATTERN, unlinkImpl = unlinkSync }) {
  keep = requireRetention(keep);
  const items = listBackups({ backupsDir, pattern });
  return removeBackups(keep <= 0 ? items : items.slice(keep), unlinkImpl);
}

export function runBackup({ dbPath, backupsDir, keep = null, now = new Date(), prefix = 'lens', countQuery = 'usage_event' }) {
  if (keep !== null) keep = requireRetention(keep);
  if (!dbPath || !existsSync(dbPath)) {
    throw new Error(`database not found: ${dbPath ?? '(unset)'}`);
  }
  mkdirSync(backupsDir, { recursive: true });

  let target = null;
  const temp = join(backupsDir, `.${snapshotName(now, prefix)}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);

  const db = new DatabaseSync(dbPath);
  // L-3（审计 2026-11-22）同款口径：独立短命连接必须自带 busy_timeout，否则
  // serve 并发写时 VACUUM INTO 直接 SQLITE_BUSY（node:sqlite 默认 0）。
  db.exec('PRAGMA busy_timeout = 5000');
  let rows = null;
  let integrity = null;
  try {
    db.exec(`VACUUM INTO '${temp.replaceAll('\\', '/').replaceAll("'", "''")}'`);
    // Verify the copy in its own read-only connection: a snapshot that cannot
    // be opened (or fails integrity_check) must be reported, not silently kept.
    const snap = new DatabaseSync(temp, { readOnly: true });
    try {
      const check = snap.prepare('PRAGMA integrity_check').get();
      integrity = Object.values(check ?? {})[0] ?? null;
      rows = countQuery ? snap.prepare(`SELECT COUNT(*) AS n FROM ${assertTableName(countQuery, snap)}`).get().n : null;
    } finally {
      snap.close();
    }
  } catch (error) {
    if (existsSync(temp)) unlinkSync(temp);
    throw error;
  } finally {
    db.close();
  }

  try {
    if (integrity !== 'ok') throw new Error(`backup integrity check failed: ${integrity}`);
    const fd = openSync(temp, 'r+');
    try { fsyncSync(fd); } finally { closeSync(fd); }
    // Publish with an atomic hard link: existsSync + rename let two processes
    // pick the same name and silently overwrite each other (D125).
    for (let attempt = 1; !target; attempt += 1) {
      const candidate = join(backupsDir, attempt === 1
        ? snapshotName(now, prefix)
        : snapshotName(now, prefix).replace('.db', `-${attempt}.db`));
      try {
        linkSync(temp, candidate);
        target = candidate;
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
      }
      if (attempt > 1000) throw new Error('unable to allocate a unique backup name');
    }
    unlinkSync(temp);
  } catch (error) {
    if (existsSync(temp)) unlinkSync(temp);
    throw error;
  }

  const bytes = statSync(target).size;
  const pruned = keep === null ? [] : pruneBackups({ backupsDir, keep });

  return {
    ok: true,
    path: target,
    bytes,
    rows,
    integrity,
    pruned,
    kept: listBackups({ backupsDir }).length,
    dir: dirname(target),
  };
}
