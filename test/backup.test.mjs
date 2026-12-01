import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { listBackups, parseRetention, pruneBackups, runBackup, SAFETY_BACKUP_PATTERN } from '../src/store/backup.mjs';
import { makeTempHome, runCli } from './helpers.mjs';

function seed(dbPath, count = 5) {
  const db = openDatabase(dbPath);
  const events = Array.from({ length: count }, (_, i) => ({
    source: 'zcode',
    event_id: `bk-${i}`,
    ts_utc: new Date(Date.UTC(2026, 10, 18, 0, i)).toISOString(),
    input_tokens: 100 + i,
    output_tokens: 10,
  }));
  insertEvents(db, events, { timezone: 'Asia/Shanghai' });
  closeDatabase(db);
}

test('parseRetention accepts non-negative safe integers and rejects nonsense', () => {
  assert.equal(parseRetention('7'), 7);
  assert.equal(parseRetention('7d'), 7);
  assert.equal(parseRetention(' 30 '), 30);
  assert.equal(parseRetention('0'), 0);
  assert.equal(parseRetention('0d'), 0);
  assert.equal(parseRetention(String(Number.MAX_SAFE_INTEGER)), Number.MAX_SAFE_INTEGER);
  for (const value of ['-1', '1.5', 'abc', '', 'NaN', 'Infinity', '9007199254740992', -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(parseRetention(value), null, `must reject ${String(value)}`);
  }
});

test('runBackup writes a consistent snapshot that opens and verifies', () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  try {
    seed(dbPath, 5);
    mkdirSync(dir, { recursive: true });

    const result = runBackup({ dbPath, backupsDir: join(dir, 'backups') });
    assert.equal(result.ok, true);
    assert.ok(existsSync(result.path));
    assert.match(result.path, /lens-2026-\d{2}-\d{2}-/);
    assert.equal(result.integrity, 'ok');
    assert.equal(result.rows, 5);

    // The snapshot must be a standalone database (no -wal dependency).
    const snap = openDatabase(result.path, { readOnly: true });
    const cols = snap.prepare('PRAGMA table_info(usage_event)').all().map((c) => c.name);
    const rows = snap.prepare('SELECT COUNT(*) n FROM usage_event').get().n;
    const sums = snap.prepare('SELECT COALESCE(SUM(input_tokens),0) i FROM usage_event').get().i;
    snap.close();
    assert.equal(rows, 5);
    assert.equal(sums, 100 + 101 + 102 + 103 + 104);
    assert.ok(cols.includes('event_id'));

    // VACUUM INTO writes a fresh file without WAL sidecars.
    assert.equal(existsSync(`${result.path}-wal`), false);
    assert.equal(result.bytes > 0, true);
  } finally {
    cleanup();
  }
});

test('runBackup reflects committed rows that still live in the WAL', () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  try {
    seed(dbPath, 3);
    // Keep the writer open (simulating the resident collector) and commit more
    // rows; a file copy would miss them, a transactional snapshot must not.
    const db = openDatabase(dbPath);
    const extra = Array.from({ length: 4 }, (_, i) => ({
      source: 'zcode',
      event_id: `wal-${i}`,
      ts_utc: new Date(Date.UTC(2026, 10, 18, 1, i)).toISOString(),
      input_tokens: 1,
      output_tokens: 1,
    }));
    insertEvents(db, extra, { timezone: 'Asia/Shanghai' });

    const result = runBackup({ dbPath, backupsDir: join(dir, 'backups') });
    const snap = openDatabase(result.path, { readOnly: true });
    const rows = snap.prepare('SELECT COUNT(*) n FROM usage_event').get().n;
    snap.close();
    closeDatabase(db);
    assert.equal(rows, 7, 'snapshot must include commits sitting in the WAL');
    assert.equal(result.rows, 7);
  } finally {
    cleanup();
  }
});

test('D26 runBackup rejects invalid retention before writing or pruning snapshots', () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  try {
    seed(dbPath, 1);
    const backupsDir = join(dir, 'backups');
    mkdirSync(backupsDir, { recursive: true });
    const oldName = 'lens-2026-01-01-000001.db';
    writeFileSync(join(backupsDir, oldName), 'existing snapshot bytes', 'utf8');
    writeFileSync(join(backupsDir, 'notes.txt'), 'unrelated notes', 'utf8');
    const before = readdirSync(backupsDir).sort();

    for (const keep of ['x', '', -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(
        () => runBackup({ dbPath, backupsDir, keep }),
        /invalid backup keep value:.*safe integer/i,
        `must reject ${String(keep)}`,
      );
      assert.deepEqual(readdirSync(backupsDir).sort(), before, 'no snapshot may be created or removed');
      assert.equal(readFileSync(join(backupsDir, oldName), 'utf8'), 'existing snapshot bytes');
      assert.equal(readFileSync(join(backupsDir, 'notes.txt'), 'utf8'), 'unrelated notes');
    }
  } finally {
    cleanup();
  }
});

test('pruneBackups keeps the newest N and never touches foreign files', () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const backupsDir = join(dir, 'backups');
    mkdirSync(backupsDir, { recursive: true });
    const names = [
      'lens-2026-11-16-090000.db',
      'lens-2026-11-17-090000.db',
      'lens-2026-11-18-090000.db',
      'lens-2026-11-19-090000.db',
    ];
    for (const name of names) writeFileSync(join(backupsDir, name), 'x', 'utf8');
    writeFileSync(join(backupsDir, 'keep-me.txt'), 'notes', 'utf8');
    writeFileSync(join(backupsDir, 'other-2026-11-01-000000.db'), 'x', 'utf8');

    const removed = pruneBackups({ backupsDir, keep: 2 });
    assert.deepEqual(removed.sort(), ['lens-2026-11-16-090000.db', 'lens-2026-11-17-090000.db']);
    const left = readdirSync(backupsDir).sort();
    assert.deepEqual(left, ['keep-me.txt', 'lens-2026-11-18-090000.db', 'lens-2026-11-19-090000.db', 'other-2026-11-01-000000.db']);

    // keep: 0 is "delete all backups" but still leaves unrelated files alone.
    const removedAll = pruneBackups({ backupsDir, keep: 0 });
    assert.equal(removedAll.length, 2);
    assert.deepEqual(readdirSync(backupsDir).sort(), ['keep-me.txt', 'other-2026-11-01-000000.db']);
  } finally {
    cleanup();
  }
});

test('D76 pruneBackups continues after deletion failures and reports the failed files', () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const backupsDir = join(dir, 'backups');
    mkdirSync(backupsDir, { recursive: true });
    const names = ['lens-2026-11-16-090000.db', 'lens-2026-11-17-090000.db', 'lens-2026-11-18-090000.db', 'lens-2026-11-19-090000.db'];
    for (const name of names) writeFileSync(join(backupsDir, name), 'x', 'utf8');
    assert.throws(() => pruneBackups({
      backupsDir,
      keep: 1,
      unlinkImpl: (path) => {
        if (path.endsWith(names[1])) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
        unlinkSync(path);
      },
    }), (error) => {
      assert.equal(error.code, 'backup_prune_failed');
      assert.deepEqual(error.failed, [names[1]]);
      return true;
    });
    assert.equal(existsSync(join(backupsDir, names[0])), false);
    assert.equal(existsSync(join(backupsDir, names[1])), true);
    assert.equal(existsSync(join(backupsDir, names[2])), false);
    assert.equal(existsSync(join(backupsDir, names[3])), true);
  } finally {
    cleanup();
  }
});

test('D26 pruneBackups rejects invalid retention without touching snapshots', () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const backupsDir = join(dir, 'backups');
    mkdirSync(backupsDir, { recursive: true });
    const names = ['lens-2026-01-01-000001.db', 'lens-2026-01-01-000002.db'];
    for (const name of names) writeFileSync(join(backupsDir, name), 'existing snapshot bytes', 'utf8');
    writeFileSync(join(backupsDir, 'notes.txt'), 'unrelated notes', 'utf8');
    const before = readdirSync(backupsDir).sort();

    for (const keep of ['x', '', -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, null]) {
      assert.throws(() => pruneBackups({ backupsDir, keep }), /invalid backup keep value:.*safe integer/i);
      assert.deepEqual(readdirSync(backupsDir).sort(), before);
      for (const name of names) assert.equal(readFileSync(join(backupsDir, name), 'utf8'), 'existing snapshot bytes');
      assert.equal(readFileSync(join(backupsDir, 'notes.txt'), 'utf8'), 'unrelated notes');
    }
  } finally {
    cleanup();
  }
});

test('listBackups reports name, size and time in newest-first order', () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const backupsDir = join(dir, 'backups');
    mkdirSync(backupsDir, { recursive: true });
    writeFileSync(join(backupsDir, 'lens-2026-11-18-090000.db'), 'abc', 'utf8');
    writeFileSync(join(backupsDir, 'lens-2026-11-19-090000.db'), 'abcd', 'utf8');
    writeFileSync(join(backupsDir, 'notes.txt'), 'x', 'utf8');
    const items = listBackups({ backupsDir });
    assert.equal(items.length, 2);
    assert.equal(items[0].name, 'lens-2026-11-19-090000.db');
    assert.equal(items[0].bytes, 4);
    assert.equal(items[1].bytes, 3);
  } finally {
    cleanup();
  }
});

test('listBackups orders same-second twins by sequence, not bytewise name', () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const backupsDir = join(dir, 'backups');
    mkdirSync(backupsDir, { recursive: true });
    // '-2.db' < '.db' bytewise ('-' > '.'), so plain name sort would report
    // the older base snapshot as newer than its same-second twin.
    writeFileSync(join(backupsDir, 'lens-2026-11-20-054613.db'), 'a', 'utf8');
    writeFileSync(join(backupsDir, 'lens-2026-11-20-054613-2.db'), 'ab', 'utf8');
    writeFileSync(join(backupsDir, 'lens-2026-11-20-054612.db'), 'abc', 'utf8');
    const items = listBackups({ backupsDir });
    assert.deepEqual(items.map((i) => i.name), [
      'lens-2026-11-20-054613-2.db',
      'lens-2026-11-20-054613.db',
      'lens-2026-11-20-054612.db',
    ]);
  } finally {
    cleanup();
  }
});

test('runBackup removes an unpublished temporary snapshot when verification fails', () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  try {
    seed(dbPath, 1);
    const backupsDir = join(dir, 'backups');
    assert.throws(() => runBackup({ dbPath, backupsDir, countQuery: 'missing_table' }), /missing_table/);
    assert.deepEqual(readdirSync(backupsDir), []);
  } finally {
    cleanup();
  }
});

test('cli backup writes a snapshot, applies retention and reports JSON', () => {
  const { dbPath, env, cleanup } = makeTempHome();
  try {
    runCli(['init', '--json', '--db', dbPath], { env });
    runCli(['ingest', '--source', 'fixture', '--json', '--db', dbPath], { env });

    const first = runCli(['backup', '--json', '--db', dbPath], { env });
    assert.equal(first.status, 0, first.stderr);
    const out = JSON.parse(first.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.rows, 10);
    assert.equal(out.integrity, 'ok');
    assert.match(out.path, /backups/);

    // A second run must not clobber the first snapshot.
    const second = runCli(['backup', '--json', '--db', dbPath, '--keep', '1'], { env });
    const out2 = JSON.parse(second.stdout);
    assert.notEqual(out2.path, out.path);
    assert.equal(out2.kept, 1);
    assert.equal(out2.keptLimit, 1);
    assert.ok(Array.isArray(out2.pruned));
    assert.equal(out2.prunedCount, out2.pruned.length);
    assert.equal(out2.prunedCount + out2.kept, 2, 'the two runs together account for both snapshots');
    assert.ok(existsSync(out.path) === false || out.path !== out2.path);

    const listed = runCli(['backup', '--list', '--json', '--db', dbPath], { env });
    const listOut = JSON.parse(listed.stdout);
    assert.equal(listOut.backups.length, 1);
    assert.equal(listOut.backups[0].path, out2.path);
  } finally {
    cleanup();
  }
});

test('D26 cli backup reports invalid keep without touching snapshots and preserves keep 0 semantics', () => {
  const { dir, dbPath, env, cleanup } = makeTempHome();
  try {
    runCli(['init', '--json', '--db', dbPath], { env });
    const backupsDir = join(dir, 'backups');
    mkdirSync(backupsDir, { recursive: true });
    const oldName = 'lens-2026-01-01-000001.db';
    writeFileSync(join(backupsDir, oldName), 'existing snapshot bytes', 'utf8');
    writeFileSync(join(backupsDir, 'notes.txt'), 'unrelated notes', 'utf8');
    const before = readdirSync(backupsDir).sort();

    for (const keep of ['x', '9007199254740992']) {
      const cli = runCli(['backup', '--json', '--db', dbPath, '--dir', backupsDir, '--keep', keep], { env });
      assert.notEqual(cli.status, 0, `--keep ${keep} must fail`);
      assert.match(`${cli.stdout}${cli.stderr}`, new RegExp(`invalid --keep value: ${keep}`));
      assert.deepEqual(readdirSync(backupsDir).sort(), before);
      assert.equal(readFileSync(join(backupsDir, oldName), 'utf8'), 'existing snapshot bytes');
      assert.equal(readFileSync(join(backupsDir, 'notes.txt'), 'utf8'), 'unrelated notes');
    }

    const zero = runCli(['backup', '--json', '--db', dbPath, '--dir', backupsDir, '--keep', '0'], { env });
    assert.equal(zero.status, 0, zero.stderr);
    const out = JSON.parse(zero.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.kept, 0);
    assert.deepEqual(readdirSync(backupsDir), ['notes.txt']);
    assert.equal(readFileSync(join(backupsDir, 'notes.txt'), 'utf8'), 'unrelated notes');
  } finally {
    cleanup();
  }
});

test('D117 cli backup --dry-run is rejected before any snapshot is written or pruned', () => {
  const { dir, dbPath, env, cleanup } = makeTempHome();
  try {
    runCli(['init', '--json', '--db', dbPath], { env });
    const backupsDir = join(dir, 'backups');
    mkdirSync(backupsDir, { recursive: true });
    const oldName = 'lens-2026-01-01-000001.db';
    writeFileSync(join(backupsDir, oldName), 'existing snapshot bytes', 'utf8');

    const result = runCli(['backup', '--db', dbPath, '--dir', backupsDir, '--dry-run', '--json'], { env });
    assert.notEqual(result.status, 0, 'backup --dry-run must be an error, not a real backup');
    assert.match(`${result.stderr}${result.stdout}`, /dry-run.*restore|restore.*dry-run/i);
    assert.deepEqual(readdirSync(backupsDir), [oldName], 'no snapshot may be written or pruned');
    assert.equal(readFileSync(join(backupsDir, oldName), 'utf8'), 'existing snapshot bytes');
  } finally {
    cleanup();
  }
});

test('D118 cli backup rejects an unknown subcommand instead of running a real backup', () => {
  const { dir, dbPath, env, cleanup } = makeTempHome();
  try {
    runCli(['init', '--json', '--db', dbPath], { env });
    const backupsDir = join(dir, 'backups');

    const result = runCli(['backup', 'restaur', '--db', dbPath, '--dir', backupsDir, '--json'], { env });
    assert.notEqual(result.status, 0, 'a misspelled backup subcommand must fail');
    assert.match(`${result.stderr}${result.stdout}`, /unknown backup (subcommand|command)/i);
    assert.equal(existsSync(backupsDir), false, 'the misspelled command must not create a backup');
  } finally {
    cleanup();
  }
});

test('D122 report export refuses to overwrite an existing backup snapshot', () => {
  const { dbPath, env, cleanup } = makeTempHome();
  try {
    runCli(['init', '--json', '--db', dbPath], { env });
    runCli(['ingest', '--source', 'fixture', '--json', '--db', dbPath], { env });
    const backup = runCli(['backup', '--json', '--db', dbPath], { env });
    assert.equal(backup.status, 0, backup.stderr);
    const snapshot = JSON.parse(backup.stdout).path;
    const before = readFileSync(snapshot);

    const exported = runCli(['report', 'source', '--db', dbPath, '--out', snapshot, '--json'], { env });
    assert.notEqual(exported.status, 0, 'an export must not replace a backup snapshot');
    assert.match(`${exported.stderr}${exported.stdout}`, /拒绝导出|受保护/);
    assert.deepEqual(readFileSync(snapshot), before, 'the snapshot bytes must be unchanged');
  } finally {
    cleanup();
  }
});

test('D126 pre-restore safety snapshots have their own bounded retention', () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const backupsDir = join(dir, 'backups');
    mkdirSync(backupsDir, { recursive: true });
    for (let i = 1; i <= 9; i += 1) {
      writeFileSync(join(backupsDir, `lens-pre-restore-2026-11-0${i}-000000.db`), 'safety', 'utf8');
    }
    const removed = pruneBackups({ backupsDir, keep: 7, pattern: SAFETY_BACKUP_PATTERN });
    assert.equal(removed.length, 2);
    assert.equal(listBackups({ backupsDir, pattern: SAFETY_BACKUP_PATTERN }).length, 7);
  } finally {
    cleanup();
  }
});

test('cli backup restore defaults to dry-run and applies only with --apply', () => {
  const { dbPath, env, cleanup } = makeTempHome();
  try {
    runCli(['init', '--json', '--db', dbPath], { env });
    runCli(['ingest', '--source', 'fixture', '--json', '--db', dbPath], { env });
    const backup = runCli(['backup', '--json', '--db', dbPath], { env });
    assert.equal(backup.status, 0, backup.stderr);
    const snapshot = JSON.parse(backup.stdout).path;

    const db = openDatabase(dbPath);
    insertEvents(db, [{ source: 'fixture', event_id: 'after-backup', ts_utc: '2026-11-27T00:00:00.000Z', input_tokens: 1, output_tokens: 1 }], { timezone: 'Asia/Shanghai' });
    closeDatabase(db);

    const dry = runCli(['backup', 'restore', '--from', snapshot, '--db', dbPath, '--json'], { env });
    assert.equal(dry.status, 0, dry.stderr);
    const dryOut = JSON.parse(dry.stdout);
    assert.equal(dryOut.applied, false);
    assert.equal(dryOut.backup.summary.counts.usage_event, 10);
    assert.equal(dryOut.current.summary.counts.usage_event, 11);

    const applied = runCli(['backup', 'restore', '--from', snapshot, '--db', dbPath, '--apply', '--json'], { env });
    assert.equal(applied.status, 0, applied.stderr);
    const appliedOut = JSON.parse(applied.stdout);
    assert.equal(appliedOut.applied, true);
    assert.equal(appliedOut.verified, true);
    assert.ok(existsSync(appliedOut.safetyBackup));

    const restored = openDatabase(dbPath, { readOnly: true });
    assert.equal(restored.prepare('SELECT COUNT(*) c FROM usage_event').get().c, 10);
    closeDatabase(restored);
  } finally {
    cleanup();
  }
});

// D53: `--apply=true` used to arrive as the string "true", so `flags.apply === true`
// failed and the restore silently degraded to a dry-run with exit code 0 — the one
// failure direction a restore must never take. Booleans now normalize in parseArgs.
function seedBackupForRestore() {
  const { dbPath, env, cleanup } = makeTempHome();
  runCli(['init', '--json', '--db', dbPath], { env });
  runCli(['ingest', '--source', 'fixture', '--json', '--db', dbPath], { env });
  const backup = runCli(['backup', '--json', '--db', dbPath], { env });
  assert.equal(backup.status, 0, backup.stderr);
  const snapshot = JSON.parse(backup.stdout).path;
  const db = openDatabase(dbPath);
  insertEvents(db, [{ source: 'fixture', event_id: 'after-backup', ts_utc: '2026-11-27T00:00:00.000Z', input_tokens: 1, output_tokens: 1 }], { timezone: 'Asia/Shanghai' });
  closeDatabase(db);
  return { dbPath, env, snapshot, cleanup };
}

test('D53 backup restore --apply=true actually restores instead of silently dry-running', () => {
  const { dbPath, env, snapshot, cleanup } = seedBackupForRestore();
  try {
    const applied = runCli(['backup', 'restore', '--from', snapshot, '--db', dbPath, '--apply=true', '--json'], { env });
    assert.equal(applied.status, 0, applied.stderr);
    const payload = JSON.parse(applied.stdout);
    assert.equal(payload.applied, true, '--apply=true must not degrade to a dry-run');
    assert.equal(payload.verified, true);
    const restored = openDatabase(dbPath, { readOnly: true });
    assert.equal(restored.prepare('SELECT COUNT(*) c FROM usage_event').get().c, 10);
    closeDatabase(restored);
  } finally {
    cleanup();
  }
});

test('D53 backup restore rejects contradictory and non-boolean apply flags', () => {
  const { dbPath, env, snapshot, cleanup } = seedBackupForRestore();
  try {
    const both = runCli(['backup', 'restore', '--from', snapshot, '--db', dbPath, '--apply=true', '--dry-run=true', '--json'], { env });
    assert.notEqual(both.status, 0, 'contradictory flags must fail, not pick a winner');
    assert.match(`${both.stderr}${both.stdout}`, /either --dry-run or --apply/);

    const nonsense = runCli(['backup', 'restore', '--from', snapshot, '--db', dbPath, '--apply=yes', '--json'], { env });
    assert.notEqual(nonsense.status, 0, 'an unparsable boolean must not fall through to dry-run');
    assert.match(`${nonsense.stderr}${nonsense.stdout}`, /--apply/);
  } finally {
    cleanup();
  }
});

test('D53 backup restore --apply=false is an explicit dry-run and says so', () => {
  const { dbPath, env, snapshot, cleanup } = seedBackupForRestore();
  try {
    const dry = runCli(['backup', 'restore', '--from', snapshot, '--db', dbPath, '--apply=false'], { env });
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /applied: false/);
    assert.match(dry.stderr, /--apply=false requests a dry-run/);
    const current = openDatabase(dbPath, { readOnly: true });
    assert.equal(current.prepare('SELECT COUNT(*) c FROM usage_event').get().c, 11, 'dry-run must not touch the database');
    closeDatabase(current);
  } finally {
    cleanup();
  }
});

test('backup refuses to run when the database is missing', () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const missing = join(dir, 'nope.db');
    assert.throws(() => runBackup({ dbPath: missing, backupsDir: join(dir, 'backups') }), /database not found/i);
    const cli = runCli(['backup', '--json', '--db', missing], { env: { LENS_HOME: dir } });
    assert.notEqual(cli.status, 0);
    assert.match(`${cli.stderr}${cli.stdout}`, /not found|database/i);
  } finally {
    cleanup();
  }
});
