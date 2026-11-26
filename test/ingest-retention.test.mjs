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
    rowsRemoved: 0,
    error: null,
    ...overrides,
  };
}

test('D10 idle ticks are not recorded; changed runs are', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    assert.equal(recordIngestRun(db, run('zcode', 1)), null);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM ingest_run').get().c, 0);
    assert.ok(recordIngestRun(db, run('zcode', 2, { rowsNew: 3 })) > 0);
    assert.ok(recordIngestRun(db, run('zcode', 3, { rowsDup: 2 })) > 0);
    assert.ok(recordIngestRun(db, run('zcode', 4, { rowsBad: 1 })) > 0);
    assert.ok(recordIngestRun(db, run('zcode', 5, { rowsRemoved: 4 })) > 0);
    recordIngestRun(db, run('zcode', 7));
    assert.equal(db.prepare('SELECT COUNT(*) c FROM ingest_run').get().c, 4);
    assert.ok(recordIngestRun(db, run('zcode', 6, { error: 'boom' })) > 0);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM ingest_run').get().c, 5);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D40 repeated identical failures update one active fingerprint instead of inserting per tick', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const first = recordIngestRun(db, run('zcode', 1, { error: 'source unavailable' }));
    db.exec('BEGIN');
    for (let i = 2; i < 10002; i += 1) recordIngestRun(db, run('zcode', i, { error: 'source unavailable' }));
    db.exec('COMMIT');
    const rows = db.prepare("SELECT * FROM ingest_run WHERE source='zcode'").all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, first);
    assert.equal(rows[0].error_count, 10001);
    assert.equal(rows[0].active, 1);
    assert.equal(rows[0].finished_at, run('zcode', 10001).finishedAt);
    assert.match(rows[0].error_fingerprint, /^[a-f0-9]{64}$/);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D40 volatile timestamps and pids do not split the same error fingerprint', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    recordIngestRun(db, run('zcode', 1, { error: 'timeout at 2026-11-21T00:00:00.000Z pid=123' }));
    recordIngestRun(db, run('zcode', 2, { error: 'timeout at 2026-11-21T00:00:05.000Z pid=456' }));
    const row = db.prepare("SELECT * FROM ingest_run WHERE source='zcode'").get();
    assert.equal(db.prepare("SELECT COUNT(*) c FROM ingest_run WHERE source='zcode'").get().c, 1);
    assert.equal(row.error_count, 2);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D40 changed errors, recovery and recurrence preserve state transitions', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    recordIngestRun(db, run('zcode', 1, { error: 'disk locked' }));
    recordIngestRun(db, run('zcode', 2, { error: 'schema drift' }));
    let rows = db.prepare("SELECT * FROM ingest_run WHERE source='zcode' ORDER BY id").all();
    assert.equal(rows.length, 2);
    assert.equal(rows[0].active, 0);
    assert.equal(rows[1].active, 1);

    recordIngestRun(db, run('zcode', 3, { previousError: 'schema drift' }));
    rows = db.prepare("SELECT * FROM ingest_run WHERE source='zcode' ORDER BY id").all();
    assert.equal(rows.length, 3);
    assert.equal(rows[1].active, 0);
    assert.equal(rows[2].error, null);
    assert.equal(rows[2].active, 0);

    recordIngestRun(db, run('zcode', 4, { error: 'schema drift' }));
    rows = db.prepare("SELECT * FROM ingest_run WHERE source='zcode' ORDER BY id").all();
    assert.equal(rows.length, 4);
    assert.equal(rows[3].active, 1);
    assert.deepEqual(rows.map((row) => row.state_transition), [1, 1, 1, 1]);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D40 meaningful data changes bypass error aggregation and remain visible', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    recordIngestRun(db, run('zcode', 1, { error: 'partial failure', rowsNew: 2 }));
    recordIngestRun(db, run('zcode', 2, { error: 'partial failure', rowsBad: 1 }));
    recordIngestRun(db, run('zcode', 3, { error: 'partial failure', rowsRemoved: 1 }));
    const rows = db.prepare("SELECT * FROM ingest_run WHERE source='zcode' ORDER BY id").all();
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.map((row) => row.active), [0, 0, 1]);
    assert.equal(rows[2].rows_removed, 1);
    recordIngestRun(db, run('zcode', 4, { error: 'partial failure' }));
    const aggregated = db.prepare("SELECT * FROM ingest_run WHERE source='zcode' AND active=1").get();
    assert.equal(aggregated.id, rows[2].id);
    assert.equal(aggregated.error_count, 2);
    assert.equal(aggregated.rows_removed, 1, 'aggregation must preserve the meaningful change that created the row');
    assert.equal(aggregated.rows_bad, 0);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D40 duplicate-only failures still aggregate without losing the first duplicate count', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    recordIngestRun(db, run('zcode', 1, { error: 'partial failure', rowsDup: 5 }));
    recordIngestRun(db, run('zcode', 2, { error: 'partial failure', rowsDup: 7 }));
    const rows = db.prepare("SELECT * FROM ingest_run WHERE source='zcode'").all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].error_count, 2);
    assert.equal(rows[0].rows_dup, 5);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D40 retention enforces a hard per-source cap and is idempotent', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    recordIngestRun(db, run('zcode', 0, { rowsNew: 9 }));
    recordIngestRun(db, run('zcode', 1, { error: 'old failure' }));
    for (let i = 2; i < 302; i += 1) recordIngestRun(db, run('zcode', i, { rowsDup: 1 }));
    for (let i = 0; i < 10; i += 1) recordIngestRun(db, run('dsh', i, { rowsDup: 1 }));
    assert.equal(db.prepare('SELECT COUNT(*) c FROM ingest_run').get().c, 210);
    assert.equal(pruneIngestRuns(db, { keep: RUN_KEEP_PER_SOURCE }), 0);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM ingest_run WHERE source='zcode'").get().c, RUN_KEEP_PER_SOURCE);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM ingest_run WHERE source='dsh'").get().c, 10);
    assert.equal(pruneIngestRuns(db, { keep: RUN_KEEP_PER_SOURCE }), 0);
    const recent = recentIngestRuns(db, { limit: 5, source: 'zcode' });
    assert.equal(recent.length, 5);
    assert.ok(recent[0].finished_at >= recent[4].finished_at);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D43 recordIngestRun enforces the hard cap without an explicit prune', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    for (let i = 0; i < 201; i += 1) recordIngestRun(db, run('zcode', i, { rowsDup: 1 }));
    assert.equal(db.prepare("SELECT COUNT(*) c FROM ingest_run WHERE source='zcode'").get().c, RUN_KEEP_PER_SOURCE);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D43 updated rows are audited and outrank duplicate-only runs', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    recordIngestRun(db, run('qoder-credits', 0, { rowsUpdated: 4 }));
    for (let i = 1; i < 301; i += 1) recordIngestRun(db, run('qoder-credits', i, { rowsDup: 1 }));
    const rows = db.prepare("SELECT * FROM ingest_run WHERE source='qoder-credits'").all();
    assert.equal(rows.length, RUN_KEEP_PER_SOURCE);
    assert.equal(rows.find((row) => row.rows_updated === 4)?.rows_updated, 4);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D43 meaningful runs outrank duplicate-only runs under the hard cap', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    recordIngestRun(db, run('zcode', 0, { rowsNew: 9 }));
    for (let i = 1; i < 301; i += 1) recordIngestRun(db, run('zcode', i, { rowsDup: 1 }));
    const rows = db.prepare("SELECT * FROM ingest_run WHERE source='zcode'").all();
    assert.equal(rows.length, RUN_KEEP_PER_SOURCE);
    assert.equal(rows.filter((row) => row.rows_new === 9).length, 1);
    assert.equal(rows.filter((row) => row.rows_dup === 1).length, RUN_KEEP_PER_SOURCE - 1);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D43 active errors survive newer duplicate-only records', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const activeId = recordIngestRun(db, run('zcode', 0, { error: 'still failing' }));
    const insert = db.prepare(`INSERT INTO ingest_run
      (source,started_at,finished_at,files_scanned,bytes_read,rows_new,rows_dup,rows_bad,error,active)
      VALUES ('zcode',?,?,1,1,0,1,0,NULL,0)`);
    for (let i = 1; i < 251; i += 1) {
      const at = new Date(Date.parse('2026-11-21T00:00:00.000Z') + i * 1000).toISOString();
      insert.run(at, at);
    }
    recordIngestRun(db, run('zcode', 251, { error: 'still failing' }));
    assert.equal(db.prepare('SELECT COUNT(*) c FROM ingest_run').get().c, RUN_KEEP_PER_SOURCE);
    assert.equal(db.prepare('SELECT active FROM ingest_run WHERE id = ?').get(activeId).active, 1);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D43 meaningful records older than the cap are evicted by recency', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    for (let i = 0; i < 201; i += 1) recordIngestRun(db, run('zcode', i, { rowsNew: 1 }));
    const rows = db.prepare("SELECT started_at FROM ingest_run WHERE source='zcode' ORDER BY started_at").all();
    assert.equal(rows.length, RUN_KEEP_PER_SOURCE);
    assert.equal(rows[0].started_at, run('zcode', 1).startedAt);
    assert.equal(rows.at(-1).started_at, run('zcode', 200).startedAt);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D40 prune cannot be configured above the hard 200-row cap', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    for (let i = 0; i < 201; i += 1) recordIngestRun(db, run('zcode', i, { rowsDup: 1 }));
    pruneIngestRuns(db, { keep: 201 });
    assert.equal(db.prepare("SELECT COUNT(*) c FROM ingest_run WHERE source='zcode'").get().c, 200);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D40 prune never touches usage, credits or source state', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    db.prepare("INSERT INTO usage_event(source,event_id,ts_utc,ingested_at) VALUES('zcode','e1','2026-11-21T00:00:00.000Z','2026-11-21T00:00:00.000Z')").run();
    db.prepare("INSERT INTO credit_event(source,event_id,ts_utc,ts_local_day,credits,credit_unit,ingested_at,updated_at) VALUES('qoder','c1','2026-11-21T00:00:00.000Z','2026-11-21',1,'qoder-credit','2026-11-21T00:00:00.000Z','2026-11-21T00:00:00.000Z')").run();
    db.prepare("INSERT INTO source_state(source,cursor_json,updated_at) VALUES('zcode','{}','2026-11-21T00:00:00.000Z')").run();
    for (let i = 0; i < 250; i += 1) recordIngestRun(db, run('zcode', i, { rowsDup: 1 }));
    pruneIngestRuns(db, { keep: 10 });
    assert.equal(db.prepare('SELECT COUNT(*) c FROM usage_event').get().c, 1);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM credit_event').get().c, 1);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM source_state').get().c, 1);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM ingest_run').get().c, 10);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});
