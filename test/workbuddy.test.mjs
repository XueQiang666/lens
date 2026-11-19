import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, truncateSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { normalizeWorkBuddy, workbuddyAdapter, workbuddyIntlAdapter } from '../src/adapters/workbuddy.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { deleteEventsByRawRefPrefix, insertEvents } from '../src/store/events.mjs';
import { makeTempHome } from './helpers.mjs';

const REL = '2026-11-18/test-workspace__abc.log';

function logLine(time, marker, payload) {
  return `[${time}] [Info] [pid=1] [ModelProvider]  [SseMonitor#x] ${marker} ${JSON.stringify(payload)}`;
}

function endPayload(messageId, overrides = {}) {
  return {
    conversation_id: 'c1',
    conversation_request_id: 'r1',
    message_id: messageId,
    model: 'hy4flash-free',
    agent_name: 'cli',
    scene: 'craft',
    prompt_tokens: '1000',
    completion_tokens: '100',
    total_tokens: '1100',
    ttft_ms: '800',
    total_cost_ms: '4000',
    sse_connect_cost_ms: '700',
    text_first_cost_ms: '100',
    think_first_cost_ms: '2',
    text_total_tokens: '80',
    think_total_tokens: '20',
    finish_flag: 'done',
    finish_reason: 'stop',
    interval_0_50_count: '5',
    interval_0_50_total_ms: '100',
    ...overrides,
  };
}

function setupLog(dir) {
  const logsDir = join(dir, 'logs');
  const full = join(logsDir, REL);
  mkdirSync(dirname(full), { recursive: true });
  const lines = [
    logLine('2026/11/18 21:17:27.588', 'qua.start:', { conversation_id: 'c1', conversation_request_id: 'r1', message_id: 'm1' }),
    logLine('2026/11/18 21:17:31.668', 'qua.end:', endPayload('m1')),
    '[2026/11/18 21:18:00.000] [Info] [pid=1] [ModelProvider]  [SseMonitor#bad] qua.end: {"message_id":"bad", broken',
    logLine('2026/11/18 21:19:00.000', 'qua.start:', { conversation_id: 'c2', conversation_request_id: 'r2', message_id: 'm2' }),
  ];
  writeFileSync(full, `${lines.join('\n')}\n`, 'utf8');
  return { logsDir, full };
}

test('workbuddy discover lists log files', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { logsDir } = setupLog(dir);
    const discovery = await workbuddyAdapter.discover({ logsDir });
    assert.equal(discovery.available, true);
    assert.equal(discovery.files.length, 1);
    assert.equal(discovery.files[0].relPath, REL);
  } finally {
    cleanup();
  }
});

test('workbuddy parses qua.end, counts bad lines and coverage gap', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { logsDir } = setupLog(dir);
    const discovery = await workbuddyAdapter.discover({ logsDir });
    const result = await workbuddyAdapter.readIncremental({}, { logsDir, timezone: 'Asia/Shanghai' }, discovery);

    assert.equal(result.events.length, 1);
    assert.equal(result.badLines, 1);
    assert.equal(result.coverage.startUniqueIds, 2);
    assert.equal(result.coverage.endUniqueIds, 1);
    assert.deepEqual(result.coverage.missingEndIds, ['m2']);
    assert.equal(result.events[0].payload.message_id, 'm1');
    assert.equal(result.events[0].lineNo, 2);
  } finally {
    cleanup();
  }
});

test('workbuddy normalize maps metrics and derives rate', () => {
  const raw = {
    payload: endPayload('m1'),
    relPath: REL,
    lineNo: 2,
    tsUtc: '2026-11-18T13:17:31.668Z',
  };
  const event = normalizeWorkBuddy(raw, { timezone: 'Asia/Shanghai' });

  assert.equal(event.source, 'workbuddy');
  assert.equal(event.event_id, 'm1');
  assert.equal(event.session_id, 'c1');
  assert.equal(event.project_key, 'test-workspace');
  assert.equal(event.input_tokens, 1000);
  assert.equal(event.output_tokens, 100);
  assert.equal(event.total_tokens, 1100);
  assert.equal(event.reasoning_tokens, 20);
  assert.equal(event.text_output_tokens, 80);
  assert.equal(event.ttft_ms, 800);
  assert.equal(event.duration_ms, 4000);
  assert.equal(event.generation_ms, 3200);
  assert.ok(Math.abs(event.output_tps - 31.25) < 1e-9);
  assert.equal(event.token_quality, 'recorded');
  assert.equal(event.timing_quality, 'exact');
  assert.equal(event.raw_ref, `${REL}:2`);
  assert.equal(event.status, 'completed');
  assert.ok(event.chunk_stats_json.interval_0_50_count === '5');
});

test('workbuddy-intl runs the same parser as its own source', () => {
  const raw = {
    payload: endPayload('intl-1'),
    relPath: REL,
    lineNo: 7,
    tsUtc: '2026-11-18T13:17:31.668Z',
  };
  const event = workbuddyIntlAdapter.normalize(raw, { timezone: 'Asia/Shanghai' });

  // Same product, separate install: provider stays the product name while the
  // source key keeps domestic and international usage from ever mixing.
  assert.equal(event.source, 'workbuddy-intl');
  assert.equal(event.provider, 'workbuddy');
  assert.equal(event.event_id, 'intl-1');
  assert.equal(event.input_tokens, 1000);
  assert.equal(event.total_tokens, 1100);
});

test('both WorkBuddy builds are registered as separate adapters', async () => {
  const { listAdapters } = await import('../src/adapters/index.mjs');
  const ids = listAdapters();
  assert.ok(ids.includes('workbuddy'), 'domestic adapter registered');
  assert.ok(ids.includes('workbuddy-intl'), 'international adapter registered');
});

test('workbuddy incremental reads only appended lines', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { logsDir, full } = setupLog(dir);
    const sourceConfig = { logsDir, timezone: 'Asia/Shanghai' };
    const discovery = await workbuddyAdapter.discover(sourceConfig);
    const first = await workbuddyAdapter.readIncremental({}, sourceConfig, discovery);
    const second = await workbuddyAdapter.readIncremental(first.cursor, sourceConfig, discovery);
    assert.equal(second.events.length, 0);

    writeFileSync(full, `${logLine('2026/11/18 21:20:00.000', 'qua.end:', endPayload('m3', { conversation_id: 'c3' }))}\n`, { flag: 'a' });
    const discovery2 = await workbuddyAdapter.discover(sourceConfig);
    const third = await workbuddyAdapter.readIncremental(second.cursor, sourceConfig, discovery2);
    assert.equal(third.events.length, 1);
    assert.equal(third.events[0].payload.message_id, 'm3');
  } finally {
    cleanup();
  }
});

test('workbuddy rotation rescans file and store can purge old events', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  try {
    const { logsDir, full } = setupLog(dir);
    const sourceConfig = { logsDir, timezone: 'Asia/Shanghai' };
    const discovery = await workbuddyAdapter.discover(sourceConfig);
    const first = await workbuddyAdapter.readIncremental({}, sourceConfig, discovery);

    const db = openDatabase(dbPath);
    const events = first.events.map((raw) => workbuddyAdapter.normalize(raw, sourceConfig));
    insertEvents(db, events);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM usage_event WHERE source='workbuddy'").get().c, 1);

    const original = statSync(full).size;
    truncateSync(full, Math.floor(original / 2));
    const discovery2 = await workbuddyAdapter.discover(sourceConfig);
    const rotated = await workbuddyAdapter.readIncremental(first.cursor, sourceConfig, discovery2);
    assert.ok(rotated.rotatedFiles.includes(REL));

    const removed = deleteEventsByRawRefPrefix(db, 'workbuddy', `${REL}:`);
    assert.equal(removed, 1);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM usage_event WHERE source='workbuddy'").get().c, 0);
    closeDatabase(db);
  } finally {
    cleanup();
  }
});
