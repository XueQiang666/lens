#!/usr/bin/env node
// M10 acceptance: database backups.
//
// The point of these checks is the failure mode that motivated the feature:
// the store runs in WAL mode, so a naive file copy can produce an empty or
// torn database while committed rows still sit in lens.db-wal. Every check
// below is independent of src/store/backup.mjs (it recomputes with SQLite).
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const CLI_PATH = 'D:/workspace/lens/src/cli.mjs';
const results = [];

function check(name, pass, evidence) {
  results.push({ name, pass: Boolean(pass), evidence });
}

function cli(args, env) {
  const out = spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...env } });
  return { status: out.status, stdout: out.stdout, stderr: out.stderr };
}

function json(r) {
  if (r.status !== 0) throw new Error(r.stderr || r.stdout);
  return JSON.parse(r.stdout);
}

const home = mkdtempSync(join(tmpdir(), 'lens-verify-m10-'));
const dbPath = join(home, 'lens.db');
const backupsDir = join(home, 'backups');
const env = { LENS_HOME: home };
const open = (p) => new DatabaseSync(p, { readOnly: true });

try {
  json(cli(['init', '--json', '--db', dbPath], env));
  json(cli(['ingest', '--source', 'fixture', '--json', '--db', dbPath], env));

  // M10-1: a snapshot is written, opens on its own, and passes integrity_check.
  const first = json(cli(['backup', '--json', '--db', dbPath], env));
  const snap = open(first.path);
  const integrity = Object.values(snap.prepare('PRAGMA integrity_check').get() ?? {})[0];
  const rows = snap.prepare('SELECT COUNT(*) n FROM usage_event').get().n;
  snap.close();
  check('M10-1 snapshot written, self-contained and integrity ok', first.ok === true && first.integrity === 'ok' && integrity === 'ok' && rows === 10 && rows === first.rows && existsSync(`${first.path}-wal`) === false, { path: first.path, rows, rowsFromCli: first.rows, integrity, walSidecar: existsSync(`${first.path}-wal`) });

  // M10-2: the snapshot reproduces the live numbers exactly (same instant).
  const liveAgg = json(cli(['query', '--json', '--db', dbPath], env)).aggregate;
  const snapDb = open(first.path);
  const snapAgg = snapDb.prepare(`SELECT COUNT(*) requests, COALESCE(SUM(input_tokens),0) input_tokens,
      COALESCE(SUM(cache_read_tokens),0) cache_read_tokens, COALESCE(SUM(output_tokens),0) output_tokens,
      COALESCE(SUM(total_tokens),0) total_tokens, COALESCE(SUM(credits),0) credits FROM usage_event`).get();
  snapDb.close();
  check('M10-2 snapshot aggregates equal the live aggregate', snapAgg.requests === liveAgg.requests && snapAgg.input_tokens === liveAgg.input_tokens && snapAgg.output_tokens === liveAgg.output_tokens && snapAgg.total_tokens === liveAgg.total_tokens, { live: { requests: liveAgg.requests, total: liveAgg.total_tokens }, snapshot: { requests: snapAgg.requests, total: snapAgg.total_tokens } });

  // M10-3: retention keeps the newest N and never deletes foreign files.
  const keepDir = join(home, 'retention');
  mkdirSync(keepDir, { recursive: true });
  writeFileSync(join(keepDir, 'notes.txt'), 'do not delete', 'utf8');
  for (const stamp of ['2026-11-16-090000', '2026-11-17-090000', '2026-11-18-090000']) {
    writeFileSync(join(keepDir, `lens-${stamp}.db`), 'x', 'utf8');
  }
  const kept = json(cli(['backup', '--json', '--db', dbPath, '--dir', keepDir, '--keep', '2'], env));
  const left = readdirSync(keepDir).sort();
  check('M10-3 retention keeps newest N and preserves foreign files', kept.kept === 2 && left.includes('notes.txt') && !left.includes('lens-2026-11-16-090000.db') && !left.includes('lens-2026-11-17-090000.db') && kept.pruned.length === 2, { keot: kept.kept, pruned: kept.pruned, left });

  // M10-4: two backups in the same second must not clobber each other.
  const twins = [];
  for (let i = 0; i < 2; i += 1) twins.push(json(cli(['backup', '--json', '--db', dbPath, '--dir', join(home, 'twins')], env)));
  const twinFiles = readdirSync(join(home, 'twins'));
  check('M10-4 same-second backups create distinct files', twins[0].path !== twins[1].path && twinFiles.length === 2 && twinFiles.every((n) => /^lens-\d{4}-\d{2}-\d{2}-\d{6}(-\d+)?\.db$/.test(n)), { paths: twins.map((t) => t.path), twinFiles });

  // M10-5: list reports every snapshot newest-first, by (timestamp, seq)
  // lexicographic order. Same-second twins carry a -N suffix; plain string
  // order is the trap the implementation avoids ('-2.db' < '.db' bytewise).
  // The two backups may land in the same second or adjacent ones, so the
  // check must hold for both, not only for twins.
  const listed = json(cli(['backup', '--list', '--json', '--db', dbPath, '--dir', join(home, 'twins')], env));
  const parseName = (name) => {
    const m = name.match(/^lens-(\d{4}-\d{2}-\d{2}-\d{6})(?:-(\d+))?\.db$/);
    return { stamp: m?.[1] ?? '', seq: Number(m?.[2] ?? 0) };
  };
  const newerFirst = (a, b) => {
    const pa = parseName(a);
    const pb = parseName(b);
    return pa.stamp > pb.stamp || (pa.stamp === pb.stamp && pa.seq > pb.seq);
  };
  check('M10-5 --list reports snapshots newest-first', listed.backups.length === 2
    && newerFirst(listed.backups[0].name, listed.backups[1].name)
    && listed.backups.every((b) => b.bytes > 0), { backups: listed.backups.map((b) => b.name) });

  // M10-6: the WAL trap. Keep a writer open with uncheckpointed commits, then
  // prove a naive file copy loses them while the snapshot does not.
  const walDb = join(home, 'wal.db');
  const wdb = new DatabaseSync(walDb);
  wdb.exec('PRAGMA journal_mode = WAL');
  wdb.exec('PRAGMA wal_autocheckpoint = 0');
  wdb.exec('CREATE TABLE usage_event (input_tokens INTEGER, output_tokens INTEGER, total_tokens INTEGER)');
  for (let i = 0; i < 40; i += 1) wdb.prepare('INSERT INTO usage_event VALUES (?,?,?)').run(1, 1, 2);
  const liveRows = wdb.prepare('SELECT COUNT(*) n FROM usage_event').get().n;

  const naive = join(home, 'naive-copy.db');
  const { copyFileSync } = await import('node:fs');
  copyFileSync(walDb, naive);
  let naiveRows = 'unreadable';
  try {
    const n = new DatabaseSync(naive, { readOnly: true });
    naiveRows = n.prepare('SELECT COUNT(*) n FROM usage_event').get().n;
    n.close();
  } catch (error) {
    naiveRows = `error:${String(error?.message ?? error).slice(0, 40)}`;
  }

  const walBackup = json(cli(['backup', '--json', '--db', walDb], env));
  const walSnap = new DatabaseSync(walBackup.path, { readOnly: true });
  const snapRows = walSnap.prepare('SELECT COUNT(*) n FROM usage_event').get().n;
  walSnap.close();
  wdb.close();
  check('M10-6 snapshot captures WAL-resident commits that a file copy loses', snapRows === liveRows && (naiveRows !== liveRows), { liveRows, naiveCopyRows: naiveRows, snapshotRows: snapRows });

  // M10-7: a missing database is an error, not an empty backup.
  const missing = cli(['backup', '--json', '--db', join(home, 'absent.db')], env);
  check('M10-7 missing database fails loudly', missing.status !== 0 && /not found/i.test(`${missing.stderr}${missing.stdout}`) && !existsSync(join(home, 'absent.db')), { status: missing.status, message: `${missing.stderr}${missing.stdout}`.trim().slice(0, 120) });
} catch (error) {
  check('M10 harness completed without throwing', false, { error: String(error?.message ?? error) });
} finally {
  // Temp dirs under the OS temp root are intentionally left behind (deleting
  // them can trip host cleanup guards and must never mask check results).
}

const failed = results.filter((r) => !r.pass);
process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, results }, null, 2)}\n`);
process.exit(failed.length === 0 ? 0 : 1);
