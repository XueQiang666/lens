import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { test } from 'node:test';

import { qoderCreditsAdapter } from '../src/adapters/qoder-credits.mjs';
import { defaultConfig } from '../src/config.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { buildExportMeta, buildReport } from '../src/report/engine.mjs';
import { todayTotals } from '../src/realtime/aggregate.mjs';
import { attachUsage } from '../src/recap/aggregate.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { ingestSource } from '../src/store/ingest.mjs';
import { upsertCreditEvents } from '../src/store/credits.mjs';
import { makeTempHome } from './helpers.mjs';

const CREATED_AT = Date.parse('2026-11-24T10:00:00.000Z');

function sourceDatabase(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE chat_sessions (
      session_id TEXT PRIMARY KEY,
      cwd TEXT,
      model TEXT
    );
    CREATE TABLE chat_session_messages (
      session_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      turn_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      turn_credits REAL,
      payload_json TEXT NOT NULL
    );
  `);
  db.prepare('INSERT INTO chat_sessions(session_id, cwd, model) VALUES (?, ?, ?)')
    .run('session-1', 'D:\\workspace\\lens', 'dfmodel');
  const insert = db.prepare(
    `INSERT INTO chat_session_messages
       (session_id, message_id, turn_id, created_at, updated_at, turn_credits, payload_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  insert.run('session-1', 'assistant:turn-1', 'turn-1', CREATED_AT, 1000, 12.34, 'secret-body-1');
  insert.run('session-1', 'assistant:turn-2', 'turn-2', CREATED_AT + 1000, 2000, 0, 'secret-body-2');
  insert.run('session-1', 'assistant:unbilled', null, CREATED_AT + 2000, 3000, null, 'secret-body-3');
  db.close();
}

test('D133 a missing or partial chat_sessions table degrades attribution instead of failing every read', async () => {
  const { dbPath, cleanup } = makeTempHome();
  try {
    const source = new DatabaseSync(dbPath);
    source.exec(`CREATE TABLE chat_session_messages (
      session_id TEXT NOT NULL, message_id TEXT NOT NULL, turn_id TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, turn_credits REAL, payload_json TEXT NOT NULL
    )`);
    source.prepare('INSERT INTO chat_session_messages VALUES (?,?,?,?,?,?,?)')
      .run('s1', 'm1', 't1', CREATED_AT, 1000, 2, 'body');
    source.close();

    const discovery = await qoderCreditsAdapter.discover({ dbPath });
    assert.equal(discovery.available, true);
    const result = await qoderCreditsAdapter.readIncremental({}, { dbPath }, discovery);
    assert.equal(result.creditEvents.length, 1);
    assert.equal(result.creditEvents[0].cwd, null);
    assert.equal(result.creditEvents[0].sessionModel, null);
  } finally {
    cleanup();
  }
});

test('qoder-credits reads real turn credits without request tokens or message bodies', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  try {
    sourceDatabase(dbPath);
    const discovery = await qoderCreditsAdapter.discover({ dbPath });
    assert.equal(discovery.available, true);
    const result = await qoderCreditsAdapter.readIncremental({}, { dbPath }, discovery);
    assert.equal(result.creditEvents.length, 2);
    assert.equal(result.coverage.rowsScanned, 2);
    assert.equal(result.coverage.invalidRows, 0);

    const first = qoderCreditsAdapter.normalize(result.creditEvents[0]);
    assert.equal(first.source, 'qoder');
    assert.equal(first.event_id, 'turn:session-1:turn-1');
    assert.equal(first.session_id, 'session-1');
    assert.equal(first.turn_id, 'turn-1');
    assert.equal(first.project_key, 'D-workspace-lens');
    assert.equal(first.project_path, 'D:\\workspace\\lens');
    assert.equal(first.model_raw, 'dfmodel');
    assert.equal(first.provider, 'qoder-cn');
    assert.equal(first.ts_utc, '2026-11-24T10:00:00.000Z');
    assert.equal(first.credits, 12.34);
    assert.equal(first.credit_unit, 'qoder-credit');
    assert.equal(first.token_quality, 'unknown');
    assert.equal(first.timing_quality, 'unknown');
    assert.equal(qoderCreditsAdapter.normalize(result.creditEvents[1]).credits, 0);
    assert.doesNotMatch(JSON.stringify(result.creditEvents), /secret-body/);
  } finally {
    cleanup();
  }
});

test('D46 qoder-credits treats an out-of-range created_at as an invalid row, not a crash', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  try {
    sourceDatabase(dbPath);
    const db = new DatabaseSync(dbPath);
    db.prepare(
      `INSERT INTO chat_session_messages
         (session_id, message_id, turn_id, created_at, updated_at, turn_credits, payload_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run('session-1', 'assistant:turn-huge', 'turn-huge', 1e300, 4000, 5, 'secret-body-4');
    db.close();

    const discovery = await qoderCreditsAdapter.discover({ dbPath });
    const result = await qoderCreditsAdapter.readIncremental({}, { dbPath }, discovery);
    assert.equal(result.coverage.rowsScanned, 3, 'the bad row is still scanned');
    assert.equal(result.coverage.turnsProduced, 2, 'the valid turns still come through');
    assert.equal(result.coverage.invalidRows, 1, 'the unrepresentable timestamp is counted');
    assert.equal(result.badLines, 1);
    assert.equal(qoderCreditsAdapter.normalize(result.creditEvents.find((row) => row.turnId === 'turn-huge')), null);
    assert.doesNotMatch(JSON.stringify(result.creditEvents), /secret-body/);
  } finally {
    cleanup();
  }
});

test('D88 qoder-credits normalizes second and microsecond created_at values', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  try {
    sourceDatabase(dbPath);
    const db = new DatabaseSync(dbPath);
    db.prepare('UPDATE chat_session_messages SET created_at = ? WHERE turn_id = ?').run(Math.floor(CREATED_AT / 1000), 'turn-1');
    db.prepare('UPDATE chat_session_messages SET created_at = ? WHERE turn_id = ?').run(CREATED_AT * 1000 + 1000, 'turn-2');
    db.close();
    const discovery = await qoderCreditsAdapter.discover({ dbPath });
    const result = await qoderCreditsAdapter.readIncremental({}, { dbPath }, discovery);
    assert.equal(result.coverage.invalidRows, 0);
    assert.deepEqual(result.creditEvents.map((row) => qoderCreditsAdapter.normalize(row).ts_utc), [
      '2026-11-24T10:00:00.000Z',
      '2026-11-24T10:00:00.001Z',
    ]);
  } finally {
    cleanup();
  }
});

test('qoder-credits incrementally re-reads updated turns and tolerates old schemas', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  try {
    sourceDatabase(dbPath);
    const discovery = await qoderCreditsAdapter.discover({ dbPath });
    const first = await qoderCreditsAdapter.readIncremental({}, { dbPath }, discovery);
    const db = new DatabaseSync(dbPath);
    db.prepare(
      'UPDATE chat_session_messages SET turn_credits = ?, updated_at = ? WHERE turn_id = ?',
    ).run(13.5, 7000, 'turn-1');
    db.close();
    const second = await qoderCreditsAdapter.readIncremental(first.cursor, { dbPath }, discovery);
    assert.equal(second.creditEvents.length, 2);
    const updated = second.creditEvents.find((row) => row.turnId === 'turn-1');
    assert.equal(updated.credits, 13.5);
    assert.equal(second.cursor.lastUpdatedAt, 7000);

    const old = new DatabaseSync(dbPath);
    old.exec('ALTER TABLE chat_session_messages RENAME TO chat_session_messages_old');
    old.exec('CREATE TABLE chat_session_messages (session_id TEXT, message_id TEXT)');
    old.close();
    const missing = await qoderCreditsAdapter.discover({ dbPath });
    assert.equal(missing.available, false);
    assert.match(missing.reason, /missing columns/);
  } finally {
    cleanup();
  }
});

test('D33 qoder-credits replaces stale turns when the source database is swapped', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  const sourcePath = join(dir, 'source.sqlite');
  let db;
  try {
    sourceDatabase(sourcePath);
    db = openDatabase(dbPath);
    const config = { dbPath: sourcePath };
    const first = await ingestSource(db, qoderCreditsAdapter, config);
    assert.equal(first.run.rowsNew, 2);

    rmSync(sourcePath);
    const replacement = new DatabaseSync(sourcePath);
    replacement.exec(`
      CREATE TABLE chat_sessions (session_id TEXT PRIMARY KEY, cwd TEXT, model TEXT);
      CREATE TABLE chat_session_messages (
        session_id TEXT NOT NULL, message_id TEXT NOT NULL, turn_id TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        turn_credits REAL, payload_json TEXT NOT NULL
      );
    `);
    replacement.prepare('INSERT INTO chat_sessions VALUES (?, ?, ?)').run('session-new', 'D:\\workspace\\new', 'm');
    replacement.prepare('INSERT INTO chat_session_messages VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('session-new', 'assistant:turn-new', 'turn-new', 1000, 2000, 7, 'secret');
    replacement.close();

    const second = await ingestSource(db, qoderCreditsAdapter, config);
    assert.equal(second.run.rebuild, true);
    assert.equal(second.run.rowsRemoved, 2);
    assert.equal(second.run.rowsNew, 1);
    const turns = db.prepare('SELECT event_id, credits FROM credit_event ORDER BY event_id').all();
    assert.deepEqual(JSON.parse(JSON.stringify(turns)), [{ event_id: 'turn:session-new:turn-new', credits: 7 }]);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D33 a failed credit rebuild rolls back usage and credit purges together', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  const sourcePath = join(dir, 'source.sqlite');
  let db;
  try {
    sourceDatabase(sourcePath);
    db = openDatabase(dbPath);
    const config = { dbPath: sourcePath };
    await ingestSource(db, qoderCreditsAdapter, config);
    db.exec("CREATE TRIGGER fail_credit_insert BEFORE INSERT ON credit_event BEGIN SELECT RAISE(ABORT, 'credit insert failed'); END");

    rmSync(sourcePath);
    const replacement = new DatabaseSync(sourcePath);
    replacement.exec(`
      CREATE TABLE chat_sessions (session_id TEXT PRIMARY KEY, cwd TEXT, model TEXT);
      CREATE TABLE chat_session_messages (
        session_id TEXT NOT NULL, message_id TEXT NOT NULL, turn_id TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        turn_credits REAL, payload_json TEXT NOT NULL
      );
    `);
    replacement.prepare('INSERT INTO chat_session_messages VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('session-new', 'assistant:turn-new', 'turn-new', 1000, 2000, 7, 'secret');
    replacement.close();

    const { run } = await ingestSource(db, qoderCreditsAdapter, config);
    assert.match(run.error, /credit insert failed/);
    assert.equal(run.rowsRemoved, 0);
    assert.deepEqual(JSON.parse(JSON.stringify(db.prepare('SELECT event_id FROM credit_event ORDER BY event_id').all())), [
      { event_id: 'turn:session-1:turn-1' },
      { event_id: 'turn:session-1:turn-2' },
    ]);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('credit-only groups survive empty usage reports and stop-reason filters stay request-scoped', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    upsertCreditEvents(db, [{
      source: 'qoder', event_id: 'turn:session-credit:turn-1', session_id: 'session-credit', turn_id: 'turn-1',
      project_key: 'credit-only-project', model_raw: 'credit-only-model', model_display: 'credit-only-model', provider: 'qoder-cn',
      ts_utc: '2026-11-24T10:00:00.000Z', credits: 4.5, credit_unit: 'qoder-credit',
    }]);
    const config = defaultConfig();
    const source = buildReport(db, { kind: 'source', flags: { range: 'all' }, config });
    assert.equal(source.summary.totalRequests, 0);
    assert.equal(source.rows.length, 1);
    assert.equal(source.rows[0].source, 'qoder');
    assert.equal(source.rows[0].requests, 0);
    assert.equal(source.rows[0].credits, 4.5);

    const model = buildReport(db, { kind: 'model', flags: { range: 'all' }, config });
    assert.equal(model.rows.length, 1);
    assert.equal(model.rows[0].model_raw, 'credit-only-model');
    assert.equal(model.rows[0].requests, 0);
    assert.equal(model.rows[0].total_tokens, 0);
    assert.equal(model.rows[0].credits, 4.5);

    const mappedConfig = {
      ...config,
      modelMappings: [{ source: 'qoder', raw: 'credit-only-model', model: 'mapped-credit-model', name: 'Mapped Credit Model' }],
    };
    const mapped = buildReport(db, { kind: 'model', flags: { range: 'all', model: 'mapped-credit-model' }, config: mappedConfig });
    assert.equal(mapped.rows.length, 1);
    assert.equal(mapped.rows[0].model_raw, 'credit-only-model');
    assert.equal(mapped.rows[0].requests, 0);
    assert.equal(mapped.rows[0].credits, 4.5);

    const stopped = buildReport(db, { kind: 'model', flags: { range: 'all', 'stop-reason': 'end_turn' }, config });
    assert.equal(stopped.rows.length, 0);
    for (const kind of ['weekly', 'monthly', 'hourly', 'cost', 'billing', 'matrix']) {
      const report = buildReport(db, { kind, flags: { range: 'all', 'stop-reason': 'end_turn' }, config });
      assert.equal(report.kind, kind);
    }
    assert.doesNotThrow(() => buildExportMeta(db, { flags: { range: 'all', 'stop-reason': 'end_turn' }, config }));
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('credit events upsert idempotently and merge into reports without inflating requests', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    insertEvents(db, [{
      source: 'qoder',
      event_id: 'request-1',
      session_id: 'session-1',
      project_key: 'D-workspace-lens',
      model_raw: 'dfmodel',
      model_display: 'dfmodel',
      provider: 'qoder-cn',
      ts_utc: '2026-11-24T10:00:00.000Z',
      input_tokens: 100,
      output_tokens: 10,
      credits: 5,
      credit_unit: 'qoder-credit',
      token_quality: 'estimated',
    }]);
    const credits = [
      {
        source: 'qoder', event_id: 'turn:session-1:turn-1', session_id: 'session-1', turn_id: 'turn-1',
        project_key: 'D-workspace-lens', model_raw: 'dfmodel', model_display: 'dfmodel', provider: 'qoder-cn',
        ts_utc: '2026-11-24T10:00:00.000Z', credits: 12.34, credit_unit: 'qoder-credit',
      },
      {
        source: 'qoder', event_id: 'turn:session-1:turn-2', session_id: 'session-1', turn_id: 'turn-2',
        project_key: 'D-workspace-lens', model_raw: 'dfmodel', model_display: 'dfmodel', provider: 'qoder-cn',
        ts_utc: '2026-11-24T10:00:01.000Z', credits: 0, credit_unit: 'qoder-credit',
      },
    ];
    assert.equal(upsertCreditEvents(db, credits).inserted, 2);
    assert.equal(upsertCreditEvents(db, credits).duplicates, 2);
    const updated = upsertCreditEvents(db, [{ ...credits[0], credits: 13.5 }]);
    assert.equal(updated.updated, 1);
    assert.equal(updated.inserted, 0);

    const config = defaultConfig();
    const source = buildReport(db, { kind: 'source', flags: { range: 'all' }, config });
    assert.equal(source.summary.totalRequests, 1);
    assert.equal(source.rows.find((row) => row.source === 'qoder').credits, 18.5);

    const cost = buildReport(db, { kind: 'cost', flags: { range: 'all' }, config });
    assert.equal(cost.summary.totalRequests, 1);
    assert.equal(cost.summary.realCredits, 18.5);
    assert.equal(cost.summary.creditsBySource.qoder, 18.5);

    const matrix = buildReport(db, { kind: 'matrix', flags: { range: 'all' }, config });
    assert.equal(matrix.summary.totalRequests, 1);
    assert.equal(matrix.summary.credits, 18.5);

    const billing = buildReport(db, { kind: 'billing', flags: { range: 'all' }, config, now: '2026-11-24T12:00:00.000Z' });
    assert.equal(billing.months.find((row) => row.month === '2026-11').credits, 18.5);

    const today = todayTotals(db, 'Asia/Shanghai', new Date('2026-11-24T12:00:00.000Z'));
    assert.equal(today.total.requests, 1);
    assert.equal(today.total.credits, 18.5);

    const recap = attachUsage(db, [{ sessionId: 'session-1', project: null, projectPath: null }], {
      since: Date.parse('2026-11-24T00:00:00.000Z'),
    });
    assert.equal(recap[0].requests, 1);
    assert.equal(recap[0].credits, 18.5);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});
