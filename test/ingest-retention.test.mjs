import assert from 'node:assert/strict';
import { test } from 'node:test';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { recordIngestRun, recentIngestRuns, pruneIngestRuns, RUN_KEEP_PER_SOURCE } from '../src/store/state.mjs';
import { makeTempHome } from './helpers.mjs';

function run(source, i, overrides = {}) {
  return {
    source,
    startedAt: new Date(Date.parse('2026-11-21T00:00:00.000Z') + i * 1000).toISOString(),
    finishedAt: new Date(Date.parse('2026-11-21T00:00:00.000Z') + i * 1000 + 500).toISOString(),
    filesScanned: 1,
    bytesRead: 10,
    rowsNew: 0,
    rowsDup: 0,
    rowsBad: 0,
    error: null,
    ...overrides,
  };
}

test('D10 idle ticks are not recorded; changed or failed runs always are', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const idle = recordIngestRun(db, run('zcode', 1));
    assert.equal(idle, null, 'a fully idle tick must not insert a row');
    assert.equal(db.prepare('SELECT COUNT(*) c FROM ingest_run').get().c, 0);

    const changed = recordIngestRun(db, run('zcode', 2, { rowsNew: 3 }));
    assert.ok(changed > 0, 'a run with new rows is recorded');
    const dup = recordIngestRun(db, run('zcode', 3, { rowsDup: 2 }));
    assert.ok(dup > 0, 'duplicates are activity too');
    const bad = recordIngestRun(db, run('zcode', 4, { rowsBad: 1 }));
    assert.ok(bad > 0);
    const removed = recordIngestRun(db, run('zcode', 5, { rowsRemoved: 4 }));
    assert.ok(removed > 0, 'rotation/rebuild removals are activity');
    const failed = recordIngestRun(db, run('zcode', 6, { error: 'boom' }));
    assert.ok(failed > 0, 'errors are always recorded');
    assert.equal(db.prepare('SELECT COUNT(*) c FROM ingest_run').get().c, 5);

    // Idempotence: another idle tick still adds nothing.
    recordIngestRun(db, run('zcode', 7));
    assert.equal(db.prepare('SELECT COUNT(*) c FROM ingest_run').get().c, 5);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D10 retention keeps the newest N runs plus every changed/failed run, however old', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    // Ancient changed + error runs FIRST, then 300 duplicate-only runs, so the
    // protected old rows fall outside the newest-200 window and must survive.
    recordIngestRun(db, run('zcode', 0, { rowsNew: 9 }));
    recordIngestRun(db, run('zcode', 1, { error: 'old failure' }));
    for (let i = 2; i < 302; i += 1) recordIngestRun(db, run('zcode', i, { rowsDup: 1 }));
    for (let i = 0; i < 10; i += 1) recordIngestRun(db, run('dsh', i, { rowsDup: 1 }));
    const before = db.prepare('SELECT COUNT(*) c FROM ingest_run').get().c;
    assert.equal(before, 312);

    const pruned = pruneIngestRuns(db, { keep: RUN_KEEP_PER_SOURCE });
    assert.equal(pruned, 300 - RUN_KEEP_PER_SOURCE, 'only surplus duplicate-only runs of the crowded source go');
    const left = db.prepare("SELECT COUNT(*) c FROM ingest_run WHERE source='zcode'").get().c;
    assert.equal(left, RUN_KEEP_PER_SOURCE + 2, 'newest N plus the ancient changed and failed runs survive');
    assert.ok(db.prepare("SELECT COUNT(*) c FROM ingest_run WHERE source='zcode' AND rows_new=9").get().c === 1, 'the ancient changed run is kept');
    assert.ok(db.prepare("SELECT COUNT(*) c FROM ingest_run WHERE source='zcode' AND error IS NOT NULL").get().c === 1, 'the ancient error run is kept');
    assert.equal(db.prepare("SELECT COUNT(*) c FROM ingest_run WHERE source='dsh'").get().c, 10, 'other sources untouched');

    // Idempotent: a second prune removes nothing.
    assert.equal(pruneIngestRuns(db, { keep: RUN_KEEP_PER_SOURCE }), 0);

    // recentIngestRuns still returns the newest first.
    const recent = recentIngestRuns(db, { limit: 5, source: 'zcode' });
    assert.equal(recent.length, 5);
    assert.ok(recent[0].started_at >= recent[4].started_at);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D10 prune never touches other tables', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    db.prepare("INSERT INTO usage_event(source,event_id,ts_utc,ingested_at) VALUES('zcode','e1','2026-11-21T00:00:00.000Z','2026-11-21T00:00:00.000Z')").run();
    for (let i = 0; i < 250; i += 1) recordIngestRun(db, run('zcode', i, { rowsDup: 1 }));
    pruneIngestRuns(db, { keep: 10 });
    assert.equal(db.prepare('SELECT COUNT(*) c FROM usage_event').get().c, 1, 'usage_event untouched');
    assert.equal(db.prepare('SELECT COUNT(*) c FROM ingest_run').get().c, 10);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});