#!/usr/bin/env node
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { databasePath, loadConfig } from '../src/config.mjs';
import { runBackup } from '../src/store/backup.mjs';
import { inspectBackup, restoreBackup } from '../src/store/restore.mjs';

function independentSnapshot(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((row) => row.name);
    const counts = Object.fromEntries(tables.map((table) => [table, db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n]));
    const usage = db.prepare(`SELECT COUNT(*) AS rows, COALESCE(SUM(input_tokens),0) AS input_tokens,
      COALESCE(SUM(output_tokens),0) AS output_tokens, COALESCE(SUM(total_tokens),0) AS total_tokens,
      COALESCE(SUM(credits),0) AS credits, MAX(ts_utc) AS max_ts_utc FROM usage_event`).get();
    const credits = db.prepare('SELECT COUNT(*) AS rows, COALESCE(SUM(credits),0) AS credits, MAX(ts_utc) AS max_ts_utc FROM credit_event').get();
    return { counts, usage, credits };
  } finally {
    db.close();
  }
}

const config = loadConfig(null);
const sourceDbPath = databasePath(config, null);
const home = mkdtempSync(join(tmpdir(), 'lens-restore-drill-'));
process.on('exit', () => { try { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* best effort */ } });
// Never create a full backup inside the user's real data directory. VACUUM INTO
// stages a consistent copy in the drill directory; everything after this line
// reads and writes only that copy (D170).
const dbPath = join(home, 'source.db');
const staged = new DatabaseSync(sourceDbPath, { readOnly: true });
try {
  staged.exec(`VACUUM INTO '${dbPath.replace(/'/g, "''")}'`);
} finally {
  staged.close();
}
const backupsDir = join(home, 'backups');
const started = Date.now();
const backup = runBackup({ dbPath, backupsDir, keep: null, countQuery: 'usage_event' });
const backupMs = Date.now() - started;
const backupBytes = statSync(backup.path).size;
const inspected = await inspectBackup({ backupPath: backup.path });
const target = join(home, 'lens.db');
const restoreStarted = Date.now();
let result;
let independentMatches = false;
let sourceSnapshot;
let restoredSnapshot;
try {
  result = await restoreBackup({ backupPath: backup.path, dbPath: target, backupsDir, dataDir: home, apply: true });
  sourceSnapshot = independentSnapshot(backup.path);
  restoredSnapshot = independentSnapshot(target);
  // schema_version is migration bookkeeping; restore may legitimately apply a
  // newer migration to the target. User data tables must match exactly.
  const dataCounts = (snapshot) => {
    const counts = { ...snapshot.counts };
    delete counts.schema_version;
    return counts;
  };
  independentMatches = JSON.stringify({ ...sourceSnapshot, counts: dataCounts(sourceSnapshot) })
    === JSON.stringify({ ...restoredSnapshot, counts: dataCounts(restoredSnapshot) });
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
const restoreMs = Date.now() - restoreStarted;
// restoreBackup already verified comparable counts (minus schema_version) and
// integrity before returning. Re-comparing the whole summary object also
// compares migration bookkeeping and falsely fails a healthy restore.
const summaryMatches = result.verified === true;
console.log(JSON.stringify({
  ok: result.verified && summaryMatches && independentMatches,
  dbPath,
  backupPath: backup.path,
  backupBytes,
  backupMs,
  restoreMs,
  integrity: result.restored.integrity,
  summaryMatches,
  independentMatches,
  diffTables: sourceSnapshot && restoredSnapshot
    ? Object.keys({ ...sourceSnapshot.counts, ...restoredSnapshot.counts }).filter((table) => sourceSnapshot.counts[table] !== restoredSnapshot.counts[table])
    : ['snapshot unavailable'],
  sourceUsage: sourceSnapshot?.usage,
  restoredUsage: restoredSnapshot?.usage,
  counts: restoredSnapshot.counts,
  usage: restoredSnapshot.usage,
  credits: restoredSnapshot.credits,
  schemaVersion: result.restored.summary.schemaVersion,
  home: homedir(),
}, null, 2));
process.exitCode = result.verified && summaryMatches && independentMatches ? 0 : 1;
