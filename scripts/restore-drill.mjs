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
const dbPath = databasePath(config, null);
const backupsDir = join(config.dataDir, 'backups');
const started = Date.now();
const backup = runBackup({ dbPath, backupsDir, keep: null, countQuery: 'usage_event' });
const backupMs = Date.now() - started;
const inspected = await inspectBackup({ backupPath: backup.path });
const home = mkdtempSync(join(tmpdir(), 'lens-restore-drill-'));
const target = join(home, 'lens.db');
const restoreStarted = Date.now();
let result;
let independentMatches = false;
let sourceSnapshot;
let restoredSnapshot;
try {
  result = await restoreBackup({ backupPath: backup.path, dbPath: target, backupsDir: join(home, 'backups'), dataDir: home, apply: true });
  sourceSnapshot = independentSnapshot(backup.path);
  restoredSnapshot = independentSnapshot(target);
  independentMatches = JSON.stringify(sourceSnapshot) === JSON.stringify(restoredSnapshot);
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
const restoreMs = Date.now() - restoreStarted;
const summaryMatches = JSON.stringify(inspected.summary) === JSON.stringify(result.restored.summary);
console.log(JSON.stringify({
  ok: result.verified && summaryMatches && independentMatches,
  dbPath,
  backupPath: backup.path,
  backupBytes: statSync(backup.path).size,
  backupMs,
  restoreMs,
  integrity: result.restored.integrity,
  summaryMatches,
  independentMatches,
  counts: restoredSnapshot.counts,
  usage: restoredSnapshot.usage,
  credits: restoredSnapshot.credits,
  schemaVersion: result.restored.summary.schemaVersion,
  home: homedir(),
}, null, 2));
process.exitCode = result.verified && summaryMatches && independentMatches ? 0 : 1;
