import assert from 'node:assert/strict';
import { test } from 'node:test';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { defineAdapter } from '../src/adapters/base.mjs';
import { buildExportMeta, buildReport, listDimensions } from '../src/report/engine.mjs';
import { normalizeActivitySession, upsertActivitySessions } from '../src/store/activity.mjs';
import { ingestSource } from '../src/store/ingest.mjs';
import { makeTempHome } from './helpers.mjs';

const rawActivity = {
  source: 'doubaowork',
  session_id: 'session-1',
  agent_id: 'agent-1',
  agent_role: 'main',
  started_at: '2026-11-24T01:02:03.000Z',
  records_total: 3,
  user_records: 1,
  assistant_records: 1,
  tool_records: 1,
  visible_user_tokens: 10,
  visible_assistant_output_tokens: 20,
  visible_tool_result_tokens: 30,
  visible_input_replay_tokens: 40,
  visible_total_replay_tokens: 999,
  token_quality: 'estimated',
  calibration_status: 'uncalibrated',
  estimate_method: 'doubao-visible-replay-v1',
  raw_ref: 'session-1/agents/agent-1/system/trajectory.jsonl:activity',
  file_size: 123,
  file_mtime_ms: 456,
};

test('activity sessions normalize as estimated replay totals and upsert idempotently', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const normalized = normalizeActivitySession(rawActivity);
    assert.equal(normalized.ok, true);
    assert.equal(normalized.row.started_local_day, '2026-11-24');
    assert.equal(normalized.row.visible_total_replay_tokens, 60);
    assert.equal(normalized.row.token_quality, 'estimated');
    assert.equal(normalized.row.calibration_status, 'uncalibrated');

    const first = upsertActivitySessions(db, [rawActivity]);
    assert.equal(first.inserted, 1);
    const second = upsertActivitySessions(db, [rawActivity]);
    assert.equal(second.duplicates, 1);
    const changed = upsertActivitySessions(db, [{ ...rawActivity, visible_assistant_output_tokens: 25 }]);
    assert.equal(changed.updated, 1);
    assert.equal(db.prepare('SELECT visible_total_replay_tokens AS total FROM activity_session').get().total, 65);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM usage_event').get().c, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM credit_event').get().c, 0);
    assert.equal(normalizeActivitySession({ ...rawActivity, visible_user_tokens: -1 }).ok, false);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

// D55: activity_session has two unique indexes — PRIMARY KEY(source, session_id,
// agent_id) and UNIQUE(source, raw_ref). INSERT OR IGNORE collapses both into
// changes === 0, so a source file that reports a new (session_id, agent_id) used
// to have its row silently dropped: gone from the table and from every counter.
test('D55 a raw_ref collision re-keys the row instead of dropping it', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const first = upsertActivitySessions(db, [rawActivity]);
    assert.equal(first.inserted, 1);

    // Same source file (raw_ref), different agent: the row must move, not vanish.
    const moved = upsertActivitySessions(db, [{ ...rawActivity, session_id: 'session-9', agent_id: 'agent-9' }]);
    assert.equal(moved.updated, 1, 'a raw_ref collision must re-key the existing row');
    assert.equal(moved.inserted, 0);
    assert.equal(moved.bad.length, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM activity_session').get().c, 1);
    const after = db.prepare('SELECT session_id, agent_id FROM activity_session').get();
    assert.equal(after.session_id, 'session-9');
    assert.equal(after.agent_id, 'agent-9');

    // Replaying the same move changes nothing and counts as a duplicate.
    const again = upsertActivitySessions(db, [{ ...rawActivity, session_id: 'session-9', agent_id: 'agent-9' }]);
    assert.equal(again.duplicates, 1);
    assert.equal(again.updated, 0);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('activity ingest writes only the independent session table and invalidates on change', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  let commits = 0;
  const adapter = defineAdapter({
    id: 'doubaowork',
    chunked: false,
    discover: async () => ({ available: true }),
    readIncremental: async () => ({
      events: [],
      activity: [rawActivity],
      cursor: { version: 1 },
      filesScanned: 1,
      bytesRead: 123,
      coverage: { outcome: 'complete', estimate_method: 'doubao-visible-replay-v1' },
    }),
    normalize: () => { throw new Error('activity must not normalize as usage'); },
  });
  try {
    const first = await ingestSource(db, adapter, { enabled: true }, { hooks: { onCommit: () => { commits += 1; } } });
    assert.equal(first.run.rowsNew, 1);
    assert.equal(first.run.activityNew, 1);
    assert.equal(first.insertedEvents.length, 0);
    assert.equal(commits, 1);
    const second = await ingestSource(db, adapter, { enabled: true }, { hooks: { onCommit: () => { commits += 1; } } });
    assert.equal(second.run.activityDup, 1);
    assert.equal(commits, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM activity_session').get().c, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM usage_event').get().c, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM credit_event').get().c, 0);
    const cursor = JSON.parse(db.prepare("SELECT cursor_json FROM source_state WHERE source = 'doubaowork'").get().cursor_json);
    assert.deepEqual(cursor, { version: 1 });
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('activity report groups by session creation day and exports an honest watermark', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    upsertActivitySessions(db, [rawActivity, { ...rawActivity, session_id: 'session-2', agent_id: 'agent-2', started_at: null, raw_ref: 'session-2/agents/agent-2/system/trajectory.jsonl:activity' }]);
    const all = buildReport(db, { kind: 'activity', flags: { source: 'doubaowork', range: 'all' }, config: { timezone: 'Asia/Shanghai' } });
    assert.equal(all.summary.sessions, 2);
    assert.equal(all.summary.visible_total_replay_tokens, 120);
    assert.equal(all.summary.unknown_started_at, 1);
    assert.equal(all.rows[0].visible_total_replay_tokens, 60);
    assert.equal(all.rows[0].requests, undefined);
    assert.equal(all.rows[0].credits, undefined);

    const source = buildReport(db, { kind: 'source', flags: { range: 'all' }, config: { timezone: 'Asia/Shanghai' } });
    const activitySource = source.rows.find((row) => row.source === 'doubaowork');
    assert.equal(activitySource.requests, 0);
    assert.equal(activitySource.total_tokens, 120);
    assert.equal(activitySource.activity_only, true);
    assert.equal(source.summary.totalRequests, 0);
    assert.equal(source.summary.activitySessions, 2);
    assert.equal(source.summary.activityRecords, 6);
    const sessions = buildReport(db, { kind: 'session', flags: { range: 'all' }, config: { timezone: 'Asia/Shanghai' } });
    assert.equal(sessions.rows.length, 2);
    assert.ok(sessions.rows.every((row) => row.activity_only && row.requests === 0));
    assert.equal(sessions.summary.totalRequests, 0);
    const daily = buildReport(db, { kind: 'daily', flags: { range: 'all' }, config: { timezone: 'Asia/Shanghai' } });
    assert.equal(daily.rows.find((row) => row.ts_local_day === '2026-11-24').total_tokens, 60);
    assert.ok(listDimensions(db).sources.includes('doubaowork'));
    const modelFiltered = buildReport(db, { kind: 'source', flags: { range: 'all', model: 'unknown-model' }, config: { timezone: 'Asia/Shanghai' } });
    assert.ok(!modelFiltered.rows.some((row) => row.activity_only));
    const weekly = buildReport(db, { kind: 'weekly', flags: { range: 'all' }, config: { timezone: 'Asia/Shanghai' } });
    assert.ok(weekly.rows.some((row) => row.activity_sessions === 1 && row.total_tokens === 60));
    const monthly = buildReport(db, { kind: 'monthly', flags: { range: 'all' }, config: { timezone: 'Asia/Shanghai' } });
    assert.ok(monthly.rows.some((row) => row.activity_sessions === 1 && row.total_tokens === 60));

    const day = buildReport(db, { kind: 'activity', flags: { source: 'doubaowork', range: 'custom', since: '2026-11-24', until: '2026-11-24' }, config: { timezone: 'Asia/Shanghai' } });
    assert.equal(day.summary.sessions, 1);
    assert.equal(day.byDay[0].day, '2026-11-24');

    const meta = buildExportMeta(db, { kind: 'activity', flags: { source: 'doubaowork', range: 'all' }, config: { timezone: 'Asia/Shanghai' } });
    assert.equal(meta.quality.estimated, 2);
    assert.equal(meta.estimatedRatio, 1);
    assert.deepEqual(meta.creditUnits, []);
    assert.match(meta.note, /非请求数\/积分\/账单/);
    assert.equal(meta.dataThrough, '2026-11-24T01:02:03.000Z');
    const filteredMeta = buildExportMeta(db, { kind: 'activity', flags: { source: 'doubaowork', session: 'session-1', agent: 'main', range: 'all' }, config: { timezone: 'Asia/Shanghai' } });
    assert.equal(filteredMeta.quality.estimated, 1);
    const mergedMeta = buildExportMeta(db, { kind: 'source', flags: { source: 'doubaowork', range: 'all' }, config: { timezone: 'Asia/Shanghai' } });
    assert.equal(mergedMeta.activitySessions, 2);
    assert.equal(mergedMeta.activityReplayTokens, 120);
    assert.equal(mergedMeta.dataThrough, '2026-11-24T01:02:03.000Z');
    assert.equal(mergedMeta.quality.estimated, 0);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});
