#!/usr/bin/env node
// G4: real-machine restore drill over the offsite channel (M57 + M59 path).
//
// It exercises the exact operator sequence documented in README:
//   snapshot -> seal -> (transport) -> unseal -> restore --dry-run -> restore --apply
//
// Everything after the first `VACUUM INTO` happens outside the real data
// directory: the drill never writes to ~/.lens, never stops serve, and never
// touches the live database. The independent SQL comparison at the end does not
// trust the restore implementation's own verdict.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { databasePath, loadConfig } from '../src/config.mjs';

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const REAL_DB = databasePath(loadConfig(null), null);
const REAL_HOME = join(homedir(), '.lens');
const work = mkdtempSync(join(homedir(), '.lens-restore-drill-'));

const results = [];
const check = (name, pass, evidence = {}) => results.push({ name, pass: Boolean(pass), evidence });
const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

function countSnapshotFiles(dir) {
  try {
    return readdirSync(dir).filter((name) => /^lens-\d{4}-\d{2}-\d{2}-\d{6}(?:-\d+)?\.db$/.test(name)).length;
  } catch {
    return 0;
  }
}

function isInside(parent, child) {
  const rel = relative(resolve(parent), resolve(child));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function cli(args, { env = {}, allowFailure = false } = {}) {
  const run = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, ...env },
  });
  if (!allowFailure && run.status !== 0) throw new Error(`${args.join(' ')} failed: ${run.stderr || run.stdout}`);
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

function cliJson(args, options) {
  return JSON.parse(cli([...args, '--json'], options).stdout);
}

function snapshotFacts(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((row) => row.name);
    const counts = Object.fromEntries(tables.map((table) => [table, db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n]));
    const usage = db
      .prepare(`SELECT COUNT(*) AS rows, COALESCE(SUM(input_tokens),0) AS input_tokens,
        COALESCE(SUM(output_tokens),0) AS output_tokens, COALESCE(SUM(total_tokens),0) AS total_tokens,
        COALESCE(SUM(credits),0) AS credits, MAX(ts_utc) AS max_ts_utc FROM usage_event`)
      .get();
    const credits = db
      .prepare('SELECT COUNT(*) AS rows, COALESCE(SUM(credits),0) AS credits, MAX(ts_utc) AS max_ts_utc FROM credit_event')
      .get();
    const devices = db.prepare('SELECT device_id, COUNT(*) AS n FROM usage_event GROUP BY 1 ORDER BY 1').all();
    return { counts, usage, credits, devices };
  } finally {
    db.close();
  }
}

const liveMtimeBefore = existsSync(REAL_DB) ? statSync(REAL_DB).mtimeMs : null;
const REAL_BACKUPS = join(REAL_HOME, 'backups');
const realBackupsBefore = countSnapshotFiles(REAL_BACKUPS);
let summary = null;
try {
  // 1. Snapshot the real database through a read-only connection.
  const snapshot = join(work, 'snapshot.db');
  const source = new DatabaseSync(REAL_DB, { readOnly: true });
  try {
    source.exec(`VACUUM INTO '${snapshot.replaceAll("'", "''")}'`);
  } finally {
    source.close();
  }
  const snapshotBytes = statSync(snapshot).size;
  check('G4-1 real snapshot taken without touching the live database', snapshotBytes > 0, { snapshotBytes });

  // 2. Seal with a throwaway passphrase kept in a file (never argv).
  const passphraseFile = join(work, 'pass.txt');
  const passphrase = `drill-${randomBytes(24).toString('base64url')}`;
  writeFileSync(passphraseFile, `${passphrase}\n`, { mode: 0o600 });
  const remote = join(work, 'remote');
  const envelope = join(remote, 'lens-snapshot.enc');
  const sealed = cliJson(['backup', 'seal', '--in', snapshot, '--out', envelope, '--passphrase-file', passphraseFile]);
  check('G4-2 seal produces an envelope and the plaintext digest', /^[0-9a-f]{64}$/.test(sealed.plainSha256) && existsSync(envelope), {
    bytes: sealed.bytes,
    overheadBytes: sealed.bytes - snapshotBytes,
  });

  // 3. Simulate the transport: copy out of the "remote" into a download dir and
  //    prove the bytes survived. This is the step a Gitee/GitHub round trip adds.
  const downloadDir = join(work, 'download');
  mkdirSync(downloadDir, { recursive: true });
  const downloaded = join(downloadDir, 'lens-snapshot.enc');
  copyFileSync(envelope, downloaded);
  check('G4-3 transport copy is byte-identical', sha256(envelope) === sha256(downloaded));

  // 4. Verify the envelope before decrypting, then decrypt.
  const verified = cliJson(['backup', 'verify', '--in', downloaded, '--passphrase-file', passphraseFile, '--expect', sealed.plainSha256]);
  check('G4-4 verify accepts the downloaded envelope', verified.ok === true && verified.plainSha256 === sealed.plainSha256);

  const unsealed = join(work, 'unsealed.db');
  cliJson(['backup', 'unseal', '--in', downloaded, '--out', unsealed, '--passphrase-file', passphraseFile, '--expect', sealed.plainSha256]);
  check('G4-5 unsealed plaintext equals the original snapshot', sha256(unsealed) === sha256(snapshot));

  // 5. Restore into a throwaway LENS_HOME, the way an operator would.
  const targetHome = join(work, 'restored-home');
  const targetBackups = join(targetHome, 'backups');
  mkdirSync(targetBackups, { recursive: true });
  // The restore policy only accepts snapshots named like a lens snapshot, so the
  // downloaded file is staged under a compliant name. The policy itself is a
  // path-escape guard and is deliberately NOT relaxed for the drill.
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
    + `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const stagedSnapshot = join(targetBackups, `lens-${stamp}.db`);
  copyFileSync(unsealed, stagedSnapshot);
  const env = { LENS_HOME: targetHome, LENS_CONFIG: join(targetHome, 'lens.config.json') };

  // `backup restore --dry-run` returns the restoreBackup preview shape
  // (applied:false + inspected backup), not the desktop previewRestore shape.
  const dryRun = cliJson(['backup', 'restore', '--from', stagedSnapshot, '--dry-run'], { env });
  check('G4-6 dry-run reports a clean, migratable snapshot', dryRun.applied === false
    && dryRun.backup.integrity === 'ok'
    && dryRun.backup.needsMigration === false
    && dryRun.backup.schemaVersion === 25
    && dryRun.current === null, {
    applied: dryRun.applied,
    integrity: dryRun.backup.integrity,
    schemaVersion: dryRun.backup.schemaVersion,
    needsMigration: dryRun.backup.needsMigration,
    current: dryRun.current,
  });

  const applied = cliJson(['backup', 'restore', '--from', stagedSnapshot, '--apply'], { env });
  check('G4-7 apply restores and verifies', applied.applied === true && applied.verified === true, {
    safetyBackup: applied.safetyBackup ?? null,
    migratedFrom: applied.migratedFrom,
  });

  // 6. Independent comparison — the drill does not trust restoreBackup's verdict.
  const sourceFacts = snapshotFacts(snapshot);
  const restoredFacts = snapshotFacts(join(targetHome, 'lens.db'));
  const dataCounts = (facts) => {
    const counts = { ...facts.counts };
    delete counts.schema_version;
    return counts;
  };
  const diffTables = Object.keys({ ...sourceFacts.counts, ...restoredFacts.counts })
    .filter((table) => table !== 'schema_version' && sourceFacts.counts[table] !== restoredFacts.counts[table]);
  const aggregatesMatch = JSON.stringify(sourceFacts.usage) === JSON.stringify(restoredFacts.usage)
    && JSON.stringify(sourceFacts.credits) === JSON.stringify(restoredFacts.credits);
  check('G4-8 every table count matches the snapshot', diffTables.length === 0, { diffTables });
  check('G4-9 usage/credit aggregates and max timestamps match', aggregatesMatch, {
    usage: restoredFacts.usage,
    credits: restoredFacts.credits,
  });
  check('G4-10 device provenance survived the round trip', restoredFacts.devices.length > 0, { devices: restoredFacts.devices });

  // 7. The live database and its backup directory were never involved. mtime is
  // reported but not asserted: the resident collector legitimately writes the
  // live database while the drill runs, so a changing mtime proves nothing. What
  // must hold is that the drill's target is outside the real home and that it
  // added no snapshot to the real backups directory.
  const liveMtimeAfter = statSync(REAL_DB).mtimeMs;
  const realBackupsAfter = countSnapshotFiles(REAL_BACKUPS);
  check('G4-11 live database and its backups directory were not written by the drill', realBackupsBefore === realBackupsAfter
    && !isInside(REAL_HOME, join(targetHome, 'lens.db')), {
    liveMtimeBefore,
    liveMtimeAfter,
    mtimeChangedByCollector: liveMtimeBefore !== liveMtimeAfter,
    realBackupSnapshotsBefore: realBackupsBefore,
    realBackupSnapshotsAfter: realBackupsAfter,
    restoredTarget: join(targetHome, 'lens.db'),
  });

  summary = {
    ok: results.every((result) => result.pass),
    realDb: REAL_DB,
    realHome: REAL_HOME,
    snapshotBytes,
    envelopeBytes: sealed.bytes,
    overheadBytes: sealed.bytes - snapshotBytes,
    restored: {
      schemaVersion: applied.restored?.summary?.schemaVersion ?? null,
      counts: restoredFacts.counts,
      usage: restoredFacts.usage,
      credits: restoredFacts.credits,
      devices: restoredFacts.devices,
    },
    results,
  };
} catch (error) {
  check('G4 drill completed without throwing', false, { error: String(error?.stack ?? error) });
  summary = { ok: false, results };
} finally {
  rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

console.log(JSON.stringify(summary, null, 2));
process.exitCode = summary.ok ? 0 : 1;