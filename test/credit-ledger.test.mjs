import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { queryCreditLedger } from '../src/credits/ledger.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { upsertCreditEvents } from '../src/store/credits.mjs';
import { makeTempHome, runCli } from './helpers.mjs';

const TZ = 'Asia/Shanghai';

function seed(dbPath) {
  const db = openDatabase(dbPath);
  insertEvents(db, [{
    source: 'qoder', event_id: 'request-with-credits', session_id: 's1', turn_id: 'turn-1',
    project_key: 'D-workspace-lens', model_raw: 'dfmodel', model_display: 'dfmodel', provider: 'qoder-cn',
    ts_utc: '2026-11-24T10:00:00.000Z', credits: 999, credit_unit: 'qoder-credit', token_quality: 'estimated',
  }], { timezone: TZ });
  upsertCreditEvents(db, [
    {
      source: 'qoder', event_id: 'turn:s1:turn-1', session_id: 's1', turn_id: 'turn-1',
      project_key: 'D-workspace-lens', project_path: 'D:\\workspace\\lens',
      model_raw: 'dfmodel', model_display: 'dfmodel', provider: 'qoder-cn',
      ts_utc: '2026-11-24T10:00:00.000Z', credits: 12.5, credit_unit: 'qoder-credit', status: 'completed',
    },
    {
      source: 'qoder', event_id: 'turn:s1:turn-2', session_id: 's1', turn_id: 'turn-2',
      project_key: 'D-workspace-lens', project_path: 'D:\\workspace\\lens',
      model_raw: 'dfmodel', model_display: 'dfmodel', provider: 'qoder-cn',
      ts_utc: '2026-11-24T10:01:00.000Z', credits: 0, credit_unit: 'qoder-credit', status: 'completed',
    },
    {
      source: 'qoder', event_id: 'turn:s2:turn-1', session_id: 's2', turn_id: 'turn-1',
      project_key: 'other-project', project_path: 'D:\\workspace\\other',
      model_raw: 'qmodel_latest', model_display: 'QModel Latest', provider: 'qoder-cn',
      ts_utc: '2026-11-25T10:00:00.000Z', credits: 7.25, credit_unit: 'qoder-credit', status: 'completed',
    },
  ], { timezone: TZ });
  return db;
}

test('credit ledger filters by project/model/session and paginates with a stable cursor', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = seed(dbPath);
  try {
    const config = { timezone: TZ };
    const filtered = queryCreditLedger(db, { flags: { range: 'all', source: 'qoder', project: 'D-workspace-lens', model: 'dfmodel', session: 's1', rows: true }, config });
    assert.equal(filtered.summary.entries, 2);
    assert.equal(filtered.summary.credits, 12.5);
    assert.deepEqual(filtered.rows.map((row) => row.turn_id), ['turn-2', 'turn-1']);

    const first = queryCreditLedger(db, { flags: { range: 'all', rows: true, limit: '2' }, config });
    assert.equal(first.rows.length, 2);
    assert.equal(first.page.has_more, true);
    const second = queryCreditLedger(db, { flags: { range: 'all', rows: true, limit: '2', cursor: first.page.next_cursor }, config });
    assert.equal(second.rows.length, 1);
    assert.equal(second.rows[0].event_id, 'turn:s1:turn-1');
    assert.equal(second.page.has_more, false);
    assert.equal(second.page.next_cursor, null);
    assert.throws(() => queryCreditLedger(db, { flags: { rows: true, cursor: 'not-a-cursor' }, config }), /invalid cursor/);
    assert.throws(() => queryCreditLedger(db, { flags: { rows: true, limit: '0' }, config }), /invalid limit/);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('credit ledger keeps request-only stop-reason filters out of the credit table', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = seed(dbPath);
  try {
    const result = queryCreditLedger(db, { flags: { range: 'all', rows: true, 'stop-reason': 'end_turn', model: 'dfmodel', project: 'D-workspace-lens' }, config: { timezone: TZ } });
    assert.equal(result.summary.entries, 0);
    assert.equal(result.summary.credits, 0);
    assert.deepEqual(result.rows, []);
    assert.equal(result.coverage.dataThrough, null);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('credit ledger applies quality filters to credit quality instead of token quality', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = seed(dbPath);
  try {
    const config = { timezone: TZ };
    const recorded = queryCreditLedger(db, { flags: { range: 'all', rows: true, quality: 'recorded' }, config });
    assert.equal(recorded.summary.entries, 3);
    for (const quality of ['estimated', 'mixed']) {
      const result = queryCreditLedger(db, { flags: { range: 'all', rows: true, quality }, config });
      assert.equal(result.summary.entries, 0, quality);
    }
    const unknownTiming = queryCreditLedger(db, { flags: { range: 'all', rows: true, 'timing-quality': 'unknown' }, config });
    assert.equal(unknownTiming.summary.entries, 3);
    const exactTiming = queryCreditLedger(db, { flags: { range: 'all', rows: true, 'timing-quality': 'exact' }, config });
    assert.equal(exactTiming.summary.entries, 0);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('credit ledger filters by unit and turn without crossing sessions', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = seed(dbPath);
  try {
    const result = queryCreditLedger(db, { flags: { range: 'all', rows: true, 'credit-unit': 'qoder-credit', turn: 'turn-1', session: 's2' }, config: { timezone: TZ } });
    assert.equal(result.summary.entries, 1);
    assert.equal(result.rows[0].event_id, 'turn:s2:turn-1');
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('credit ledger cursor follows timestamp order even when ids are out of order', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = seed(dbPath);
  try {
    db.exec('UPDATE credit_event SET id = 30 WHERE event_id = \'turn:s1:turn-1\'');
    db.exec('UPDATE credit_event SET id = 20 WHERE event_id = \'turn:s1:turn-2\'');
    db.exec('UPDATE credit_event SET id = 10 WHERE event_id = \'turn:s2:turn-1\'');
    const config = { timezone: TZ };
    const first = queryCreditLedger(db, { flags: { range: 'all', rows: true, limit: '1' }, config });
    assert.equal(first.rows[0].event_id, 'turn:s2:turn-1');
    const second = queryCreditLedger(db, { flags: { range: 'all', rows: true, limit: '1', cursor: first.page.next_cursor }, config });
    assert.equal(second.rows[0].event_id, 'turn:s1:turn-2');
    const third = queryCreditLedger(db, { flags: { range: 'all', rows: true, limit: '1', cursor: second.page.next_cursor }, config });
    assert.equal(third.rows[0].event_id, 'turn:s1:turn-1');
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('cli report credits emits the turn ledger and exports a watermarked CSV', () => {
  const { dir, dbPath, env, cleanup } = makeTempHome();
  const db = seed(dbPath);
  closeDatabase(db);
  try {
    const result = runCli(['report', 'credits', '--range', 'all', '--rows', '--json', '--db', dbPath], { env });
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.kind, 'credits');
    assert.equal(payload.summary.entries, 3);
    assert.equal(payload.rows.length, 3);
    assert.equal(payload.page.limit, 10000);

    const out = join(dir, 'credits.csv');
    const exported = runCli(['report', 'credits', '--range', 'all', '--rows', '--source', 'qoder', '--model', 'dfmodel', '--project', 'D-workspace-lens', '--session', 's1', '--credit-unit', 'qoder-credit', '--out', out, '--json', '--db', dbPath], { env });
    assert.equal(exported.status, 0, exported.stderr);
    const ack = JSON.parse(exported.stdout);
    assert.equal(ack.rows, 2);
    const text = readFileSync(out, 'utf8');
    assert.ok(text.startsWith('# lens export kind=credits'));
    assert.ok(text.includes('recorded=2'));
    assert.ok(text.includes('filters='));
    assert.ok(text.includes('source=qoder'));
    assert.ok(text.includes('model=dfmodel'));
    assert.ok(text.includes('project=D-workspace-lens'));
    assert.ok(text.includes('session=s1'));
    assert.ok(text.includes('credit-unit=qoder-credit'));
    assert.ok(text.includes('turn:s1:turn-2'));
    assert.ok(!text.includes('request-with-credits'));
  } finally {
    cleanup();
  }
});

test('cli report credits reads every page instead of stopping at the api page cap', () => {
  const { dir, dbPath, env, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    db.exec(`INSERT INTO credit_event
      (source, event_id, session_id, turn_id, project_key, model_raw, model_display, provider,
       ts_utc, ts_local_day, credits, credit_unit, agent_role, status, token_quality, timing_quality, raw_ref, ingested_at, updated_at)
      SELECT 'qoder', 'turn:bulk:' || x, 'bulk', 'turn-' || x, 'bulk-project', 'm', 'm', 'qoder-cn',
             '2026-11-24T10:00:00.000Z', '2026-11-24', 1, 'qoder-credit', 'turn', 'completed',
             'unknown', 'unknown', 'bulk:' || x, '2026-11-24T10:00:00.000Z', '2026-11-24T10:00:00.000Z'
      FROM (WITH RECURSIVE c(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM c WHERE x < 10001) SELECT x FROM c)`);
  } finally {
    closeDatabase(db);
  }
  try {
    const out = join(dir, 'bulk-credits.csv');
    const result = runCli(['report', 'credits', '--range', 'all', '--out', out, '--json', '--db', dbPath], { env });
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.rows, 10001);
    const text = readFileSync(out, 'utf8');
    assert.equal(text.split('\n').filter((line) => line && !line.startsWith('#')).length, 10002);
  } finally {
    cleanup();
  }
});

test('credit ledger reads Qoder turn charges without mixing request credits or inflating requests', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = seed(dbPath);
  try {
    const result = queryCreditLedger(db, { flags: { range: 'all', rows: true }, config: { timezone: TZ } });
    assert.equal(result.kind, 'credits');
    assert.equal(result.summary.entries, 3);
    assert.equal(result.summary.credits, 19.75);
    assert.deepEqual(result.summary.credits_by_unit, { 'qoder-credit': 19.75 });
    assert.equal(result.summary.requests, 0);
    assert.equal(result.rows.length, 3);
    assert.equal(result.rows[0].event_id, 'turn:s2:turn-1');
    assert.equal(result.rows[1].credits, 0);
    assert.ok(result.rows.every((row) => row.provenance === 'credit_event'));
    assert.ok(result.rows.every((row) => row.entry_kind === 'turn'));
    assert.ok(result.rows.every((row) => row.direction === 'debit'));
    assert.ok(result.rows.every((row) => row.quality === 'recorded'));
    assert.equal(result.rows.some((row) => row.event_id === 'request-with-credits'), false);
    assert.equal(result.coverage.dataThrough, '2026-11-25T10:00:00.000Z');
  } finally {
    closeDatabase(db);
    cleanup();
  }
});
