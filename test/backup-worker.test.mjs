// M39 备份自动化：worker 默认关、配置热生效、单库快照、保留策略只删自家、
// 同秒不覆盖、busy 兼容。临时库 + 真实 runBackup 路径。
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { openDatabase } from '../src/db/index.mjs';
import { createBackupWorker } from '../src/store/backup-worker.mjs';
import { ingestSource } from '../src/store/ingest.mjs';
import { fixtureAdapter } from '../src/adapters/fixture.mjs';
import { RingBuffer } from '../src/realtime/ring-buffer.mjs';
import { createRealtimeServer } from '../src/realtime/server.mjs';

function makeHome() {
  const dir = mkdtempSync(join(tmpdir(), 'lens-backup-worker-'));
  const cleanup = () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  return { dir, cleanup };
}

function writeConfig(home, backupBlock) {
  writeFileSync(join(home.dir, 'lens.config.json'), JSON.stringify({
    dataDir: home.dir,
    timezone: 'Asia/Shanghai',
    ...(backupBlock ? { backup: backupBlock } : {}),
  }));
}

test('M39 backup worker: disabled by default — zero backup IO', async () => {
  const home = makeHome();
  const usageDb = openDatabase(join(home.dir, 'lens.db'));
  await ingestSource(usageDb, fixtureAdapter, {}, {});
  let worker = null;
  try {
    writeConfig(home, null); // 无 backup 块 = 默认关
    worker = createBackupWorker({ configPath: join(home.dir, 'lens.config.json'), usageDbPath: join(home.dir, 'lens.db'), dataDir: home.dir });
    const result = await worker.runNow();
    assert.equal(result, null, 'disabled worker runs nothing');
    assert.equal(worker.status().enabled, false);
    assert.equal(existsSync(join(home.dir, 'backups')), false, 'no backups directory is created');
  } finally {
    worker?.stop?.();
    usageDb.close();
    home.cleanup();
  }
});

test('M39 backup worker: enabled via config snapshots the usage db, retention keeps its own prefix only, config re-read live', async () => {
  const home = makeHome();
  const usageDb = openDatabase(join(home.dir, 'lens.db'));
  await ingestSource(usageDb, fixtureAdapter, {}, {});
  try {
    writeConfig(home, { enabled: true, intervalHours: 24, keep: 2 });
    const worker = createBackupWorker({ configPath: join(home.dir, 'lens.config.json'), usageDbPath: join(home.dir, 'lens.db'), dataDir: home.dir });
    // 无关文件落在备份目录：保留策略绝不触碰
    const backupsDir = join(home.dir, 'backups');
    mkdirSync(backupsDir, { recursive: true });
    writeFileSync(join(backupsDir, 'notes.txt'), 'not a snapshot');
    // 预置 3 份旧 lens 快照：keep=2 时首轮就裁到 2
    for (const name of ['lens-2026-01-01-000001.db', 'lens-2026-01-01-000002.db', 'lens-2026-01-01-000003.db']) {
      writeFileSync(join(backupsDir, name), 'old snapshot content');
    }
    const result = await worker.runNow();
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.snapshots.length, 1, 'usage db snapshotted');
    const names = readdirSync(backupsDir);
    assert.ok(names.some((n) => /^lens-\d{4}-\d{2}-\d{2}-\d{6}.*\.db$/.test(n)), 'lens snapshot present');
    assert.ok(names.includes('notes.txt'), 'unrelated file untouched');
    assert.equal(names.filter((n) => /^lens-/.test(n)).length, 2, 'lens retention pruned to keep=2');
    assert.ok(result.snapshots.every((snap) => snap.integrity === 'ok'), 'snapshot passes integrity check');

    // 配置热生效：关掉后 runNow 不再出快照
    writeConfig(home, { enabled: false });
    const afterOff = await worker.runNow();
    assert.equal(afterOff, null, 'disabled config stops the worker without restart');
    assert.equal(worker.status().enabled, false);
    worker.stop();
  } finally {
    usageDb.close();
    home.cleanup();
  }
});

test('D26 backup worker: keep 0 removes all Lens snapshots but preserves foreign files', async () => {
  const home = makeHome();
  const usageDb = openDatabase(join(home.dir, 'lens.db'));
  await ingestSource(usageDb, fixtureAdapter, {}, {});
  let worker = null;
  try {
    writeConfig(home, { enabled: true, keep: 0 });
    const backupsDir = join(home.dir, 'backups');
    mkdirSync(backupsDir, { recursive: true });
    writeFileSync(join(backupsDir, 'lens-2026-01-01-000001.db'), 'old snapshot', 'utf8');
    writeFileSync(join(backupsDir, 'lens-2026-01-01-000002.db'), 'older snapshot', 'utf8');
    writeFileSync(join(backupsDir, 'notes.txt'), 'unrelated notes', 'utf8');
    worker = createBackupWorker({ configPath: join(home.dir, 'lens.config.json'), usageDbPath: join(home.dir, 'lens.db'), dataDir: home.dir });

    const result = await worker.runNow();
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.snapshots.length, 1, 'backup still runs before applying explicit delete-all retention');
    assert.deepEqual(readdirSync(backupsDir), ['notes.txt']);
    assert.equal(readFileSync(join(backupsDir, 'notes.txt'), 'utf8'), 'unrelated notes');
    assert.equal(worker.status().keep, 0);
    assert.equal(worker.status().lastError, null);
  } finally {
    worker?.stop?.();
    usageDb.close();
    home.cleanup();
  }
});

test('D26 backup worker: invalid keep skips backup, preserves snapshots and exposes the config error', async () => {
  const home = makeHome();
  const usageDb = openDatabase(join(home.dir, 'lens.db'));
  await ingestSource(usageDb, fixtureAdapter, {}, {});
  let worker = null;
  try {
    const backupsDir = join(home.dir, 'backups');
    mkdirSync(backupsDir, { recursive: true });
    const oldName = 'lens-2026-01-01-000001.db';
    writeFileSync(join(backupsDir, oldName), 'existing snapshot bytes', 'utf8');
    writeFileSync(join(backupsDir, 'notes.txt'), 'unrelated notes', 'utf8');
    const before = readdirSync(backupsDir).sort();

    for (const keep of ['x', '', -1, 0.5, 'NaN', 'Infinity', Number.MAX_SAFE_INTEGER + 1]) {
      writeConfig(home, { enabled: true, keep });
      worker = createBackupWorker({ configPath: join(home.dir, 'lens.config.json'), usageDbPath: join(home.dir, 'lens.db'), dataDir: home.dir });
      const result = await worker.runNow();
      assert.equal(result.ok, false, `keep=${JSON.stringify(keep)} must disable this backup`);
      assert.deepEqual(result.snapshots, []);
      assert.match(result.errors.join(' | '), /backup\.keep.*safe integer/i);

      const status = worker.status();
      assert.equal(status.keep, null);
      assert.equal(status.totalRuns, 0, 'invalid config must not attempt runBackup');
      assert.equal(status.lastRunAt, null);
      assert.match(status.error, /backup\.keep.*safe integer/i);
      assert.match(status.lastError, /backup\.keep.*safe integer/i);
      assert.deepEqual(readdirSync(backupsDir).sort(), before, 'no snapshot may be created or removed');
      assert.equal(readFileSync(join(backupsDir, oldName), 'utf8'), 'existing snapshot bytes');
      assert.equal(readFileSync(join(backupsDir, 'notes.txt'), 'utf8'), 'unrelated notes');
      worker.stop();
    }

    writeConfig(home, { enabled: true, keep: 'x' });
    worker = createBackupWorker({ configPath: join(home.dir, 'lens.config.json'), usageDbPath: join(home.dir, 'lens.db'), dataDir: home.dir });
    const server = createRealtimeServer({
      dbPath: join(home.dir, 'lens.db'),
      db: usageDb,
      config: { timezone: 'Asia/Shanghai' },
      ring: new RingBuffer(),
      port: 0,
      backupStatus: () => worker.status(),
    });
    try {
      const port = await server.listen();
      const response = await fetch(`http://127.0.0.1:${port}/health`, {
        headers: { Authorization: `Bearer ${server.authToken}` },
      });
      assert.equal(response.status, 200);
      const health = await response.json();
      assert.match(health.backup.error, /backup\.keep.*safe integer/i);
      assert.match(health.backup.lastError, /backup\.keep.*safe integer/i);
      assert.equal(health.backup.keep, null);
    } finally {
      await server.close();
    }
  } finally {
    worker?.stop?.();
    usageDb.close();
    home.cleanup();
  }
});

test('D51 backup worker: an unparseable intervalHours falls back to 24h instead of vacuuming every tick', async () => {
  const home = makeHome();
  const usageDb = openDatabase(join(home.dir, 'lens.db'));
  await ingestSource(usageDb, fixtureAdapter, {}, {});
  let worker = null;
  try {
    for (const intervalHours of ['24h', null, 0, -1, 'Infinity', 'NaN']) {
      writeConfig(home, { enabled: true, keep: 7, intervalHours });
      worker = createBackupWorker({ configPath: join(home.dir, 'lens.config.json'), usageDbPath: join(home.dir, 'lens.db'), dataDir: home.dir });
      const status = worker.status();
      assert.equal(status.intervalHours, 24, `intervalHours=${JSON.stringify(intervalHours)} must fall back to 24`);
      assert.match(status.warning ?? '', /backup\.intervalHours.*positive number of hours/i);
      assert.equal(status.error, null, 'a bad interval must not disable the worker outright');
      worker.stop();
    }

    // The dangerous shape was `Math.max(1, NaN) === NaN`, which made the
    // throttle always false: the worker vacuumed the whole db on every tick.
    writeConfig(home, { enabled: true, keep: 7, intervalHours: '24h' });
    worker = createBackupWorker({ configPath: join(home.dir, 'lens.config.json'), usageDbPath: join(home.dir, 'lens.db'), dataDir: home.dir });
    const first = await worker.runNow();
    assert.equal(first.ok, true, JSON.stringify(first));
    const forced = await worker.runNow(); // force bypasses the throttle by design
    assert.equal(forced.ok, true);
    assert.equal(worker.status().totalRuns, 2);

    // The warning is derived from the current config, not sticky state.
    writeConfig(home, { enabled: true, keep: 7, intervalHours: 6 });
    const fixed = worker.status();
    assert.equal(fixed.intervalHours, 6);
    assert.equal(fixed.warning, null, 'the fallback value is not sticky once config is fixed');
    worker.stop();
  } finally {
    worker?.stop?.();
    usageDb.close();
    home.cleanup();
  }
});

test('D51 backup worker: legal intervalHours values keep their throttle semantics', async () => {
  const home = makeHome();
  const usageDb = openDatabase(join(home.dir, 'lens.db'));
  await ingestSource(usageDb, fixtureAdapter, {}, {});
  let worker = null;
  try {
    for (const intervalHours of [1, 6, 24, 168]) {
      writeConfig(home, { enabled: true, keep: 7, intervalHours });
      worker = createBackupWorker({ configPath: join(home.dir, 'lens.config.json'), usageDbPath: join(home.dir, 'lens.db'), dataDir: home.dir });
      const status = worker.status();
      assert.equal(status.intervalHours, intervalHours);
      assert.equal(status.warning, null, `intervalHours=${intervalHours} is legal`);
      assert.equal(status.error, null);
      worker.stop();
    }
  } finally {
    worker?.stop?.();
    usageDb.close();
    home.cleanup();
  }
});

test('M39 backup worker: same-second snapshots get -N suffix, never clobber', async () => {
  const home = makeHome();
  const usageDb = openDatabase(join(home.dir, 'lens.db'));
  await ingestSource(usageDb, fixtureAdapter, {}, {});
  try {
    writeConfig(home, { enabled: true, keep: 7 });
    const worker = createBackupWorker({ configPath: join(home.dir, 'lens.config.json'), usageDbPath: join(home.dir, 'lens.db'), dataDir: home.dir });
    const first = await worker.runNow();
    const second = await worker.runNow();
    assert.equal(second.ok, true, 'same-second second run succeeds');
    const names = readdirSync(join(home.dir, 'backups')).filter((n) => /^lens-/.test(n));
    assert.equal(names.length, 2, 'both lens snapshots coexist');
    assert.ok(names.some((n) => /-\d+\.db$/.test(n)), 'second one carries the -N suffix');
    assert.ok(first.snapshots[0].path !== second.snapshots[0].path, 'no clobber');
    worker.stop();
  } finally {
    usageDb.close();
    home.cleanup();
  }
});

test('M39 backup worker: snapshot survives a concurrent writer (busy_timeout, D11)', async () => {
  const home = makeHome();
  const usageDb = openDatabase(join(home.dir, 'lens.db'));
  await ingestSource(usageDb, fixtureAdapter, {}, {});
  try {
    writeConfig(home, { enabled: true, keep: 7 });
    const worker = createBackupWorker({ configPath: join(home.dir, 'lens.config.json'), usageDbPath: join(home.dir, 'lens.db'), dataDir: home.dir });
    // 另一连接持写事务 600ms：备份连接靠 busy_timeout=5000 等到锁释放
    const { DatabaseSync } = await import('node:sqlite');
    const writer = new DatabaseSync(join(home.dir, 'lens.db'));
    writer.exec('PRAGMA busy_timeout = 1000');
    writer.exec('BEGIN IMMEDIATE');
    writer.exec('INSERT INTO ingest_run(source, started_at, finished_at) VALUES (\'busy-test\', \'2026-01-01T00:00:00.000Z\', \'2026-01-01T00:00:00.000Z\')');
    const hold = new Promise((resolve) => setTimeout(resolve, 600));
    const [result] = await Promise.all([worker.runNow(), hold.then(() => {
      writer.exec('COMMIT');
      writer.close();
    })]);
    assert.equal(result.ok, true, 'backup waited out the writer lock instead of failing');
    worker.stop();
  } finally {
    usageDb.close();
    home.cleanup();
  }
});
