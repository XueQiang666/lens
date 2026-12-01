import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, truncateSync, statSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { normalizeWorkBuddy, workbuddyAdapter, workbuddyIntlAdapter } from '../src/adapters/workbuddy.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { deleteEventsByRawRefPrefix, insertEvents } from '../src/store/events.mjs';
import { ingestSource } from '../src/store/ingest.mjs';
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

test('workbuddy accepts unpadded month/day in the log prefix', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const logsDir = join(dir, 'logs');
    const full = join(logsDir, '2026-12-01/single-digit-day__abc.log');
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, `${logLine('2026/12/1 08:10:19.081', 'qua.end:', endPayload('m1'))}\n`, 'utf8');
    const sourceConfig = { logsDir, timezone: 'Asia/Shanghai' };
    const result = await workbuddyAdapter.readIncremental({}, sourceConfig, await workbuddyAdapter.discover(sourceConfig));

    assert.equal(result.events.length, 1);
    assert.equal(result.events[0].tsUtc, '2026-12-01T00:10:19.081Z');
    const event = workbuddyAdapter.normalize(result.events[0], sourceConfig);
    assert.equal(event.ts_utc, '2026-12-01T00:10:19.081Z', 'an unpadded day must not yield a null timestamp');
  } finally {
    cleanup();
  }
});

test('workbuddy coverage audits the enqueue denominator with missing-end attribution', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const logsDir = join(dir, 'logs');
    const full = join(logsDir, REL);
    mkdirSync(dirname(full), { recursive: true });
    const pidLine = (time, marker, payload, pid) => `[${time}] [Info] [pid=${pid}] [ModelProvider]  [SseMonitor#x] ${marker} ${JSON.stringify(payload)}`;
    const idPayload = (id) => ({ conversation_id: 'c1', conversation_request_id: 'r1', message_id: id });
    const lines = [
      pidLine('2026/11/18 21:00:00.000', 'qua.enqueue:', idPayload('m1'), 1),
      pidLine('2026/11/18 21:00:01.000', 'qua.start:', idPayload('m1'), 1),
      pidLine('2026/11/18 21:00:05.000', 'qua.end:', endPayload('m1'), 1),
      pidLine('2026/11/18 21:01:00.000', 'qua.enqueue:', idPayload('m2'), 1),
      pidLine('2026/11/18 21:01:01.000', 'qua.start:', idPayload('m2'), 1),
      pidLine('2026/11/18 21:01:59.000', 'qua.enqueue:', idPayload('m3'), 2),
      pidLine('2026/11/18 21:02:00.000', 'qua.start:', idPayload('m3'), 2),
      pidLine('2026/11/18 21:02:05.000', 'qua.end:', endPayload('m3'), 2),
      pidLine('2026/11/18 21:03:00.000', 'qua.enqueue:', idPayload('m4'), 2),
      pidLine('2026/11/18 21:03:05.000', 'qua.end:', endPayload('m4'), 2),
      pidLine('2026/11/18 21:04:00.000', 'qua.enqueue:', idPayload('m5'), 2),
      pidLine('2026/11/18 21:04:01.000', 'qua.start:', idPayload('m5'), 2),
    ];
    writeFileSync(full, `${lines.join('\n')}\n`, 'utf8');
    const discovery = await workbuddyAdapter.discover({ logsDir });
    const result = await workbuddyAdapter.readIncremental({}, { logsDir, timezone: 'Asia/Shanghai' }, discovery);

    assert.equal(result.coverage.enqueueUniqueIds, 5);
    const totals = result.coverage.totals;
    assert.equal(totals.enqueueUniqueIds, 5);
    assert.equal(totals.startUniqueIds, 4);
    assert.equal(totals.endUniqueIds, 3);
    assert.deepEqual([...totals.missingEndIds].sort(), ['m2', 'm5']);
    assert.deepEqual(totals.endNoStartIds, ['m4']);
    assert.deepEqual(totals.missingEndAttribution.processRestart, ['m2'], 'later pid change proves process restart');
    assert.deepEqual(totals.missingEndAttribution.windowEdge, ['m5'], 'last qua line of the file may still be in flight');
    assert.deepEqual(totals.missingEndAttribution.noEndSamePid, []);
    assert.deepEqual(totals.missingEndAttribution.rotated, []);
  } finally {
    cleanup();
  }
});

test('workbuddy coverage totals accumulate across increments and survive rotation', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const logsDir = join(dir, 'logs');
    const full = join(logsDir, REL);
    mkdirSync(dirname(full), { recursive: true });
    const idPayload = (id) => ({ conversation_id: 'c1', conversation_request_id: 'r1', message_id: id });
    writeFileSync(full, [
      logLine('2026/11/18 21:00:00.000', 'qua.enqueue:', idPayload('m1')),
      logLine('2026/11/18 21:00:01.000', 'qua.start:', idPayload('m1')),
      logLine('2026/11/18 21:00:05.000', 'qua.end:', endPayload('m1')),
    ].join('\n') + '\n', 'utf8');
    const first = await workbuddyAdapter.readIncremental({}, { logsDir }, await workbuddyAdapter.discover({ logsDir }));
    assert.equal(first.coverage.totals.enqueueUniqueIds, 1);
    assert.equal(first.coverage.totals.endUniqueIds, 1);

    writeFileSync(full, [
      logLine('2026/11/18 21:01:00.000', 'qua.enqueue:', idPayload('m2')),
      logLine('2026/11/18 21:01:01.000', 'qua.start:', idPayload('m2')),
    ].join('\n') + '\n', { flag: 'a' });
    const second = await workbuddyAdapter.readIncremental(first.cursor, { logsDir }, await workbuddyAdapter.discover({ logsDir }));
    assert.equal(second.coverage.startLines, 1, 'per-run delta stays incremental');
    assert.equal(second.coverage.totals.enqueueUniqueIds, 2);
    assert.equal(second.coverage.totals.startUniqueIds, 2);
    assert.equal(second.coverage.totals.endUniqueIds, 1);
    assert.deepEqual(second.coverage.totals.missingEndAttribution.windowEdge, ['m2']);

    // Rotation: the file shrinks; m2's open start is lost and must be attributed to rotation.
    writeFileSync(full, [
      logLine('2026/11/18 22:00:00.000', 'qua.enqueue:', idPayload('n1')),
      logLine('2026/11/18 22:00:01.000', 'qua.start:', idPayload('n1')),
      logLine('2026/11/18 22:00:05.000', 'qua.end:', endPayload('n1')),
    ].join('\n') + '\n', 'utf8');
    const third = await workbuddyAdapter.readIncremental(second.cursor, { logsDir }, await workbuddyAdapter.discover({ logsDir }));
    assert.deepEqual(third.rotatedFiles, [REL]);
    assert.equal(third.coverage.totals.enqueueUniqueIds, 1);
    assert.equal(third.coverage.totals.startUniqueIds, 1);
    assert.equal(third.coverage.totals.endUniqueIds, 1);
    assert.deepEqual(third.coverage.totals.missingEndIds, []);
    assert.deepEqual(third.coverage.totals.missingEndAttribution.rotated, ['m2']);
  } finally {
    cleanup();
  }
});

test('workbuddy stale cursor without auditVersion rescans to build coverage audit', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  try {
    const { logsDir } = setupLog(dir);
    const first = await workbuddyAdapter.readIncremental({}, { logsDir }, await workbuddyAdapter.discover({ logsDir }));
    assert.equal(first.coverage.totals.startUniqueIds, 2);
    // Simulate a pre-M26 cursor: file states without audit, no auditVersion.
    const stale = { files: Object.fromEntries(Object.entries(first.cursor.files).map(([k, v]) => [k, { offset: v.offset, size: v.size, mtimeMs: v.mtimeMs, lines: v.lines }])) };
    const run = await workbuddyAdapter.readIncremental(stale, { logsDir }, await workbuddyAdapter.discover({ logsDir }));
    assert.equal(run.coverage.totals.startUniqueIds, 2);
    assert.equal(run.coverage.totals.endUniqueIds, 1);
    assert.deepEqual(run.coverage.totals.missingEndIds, ['m2']);
    assert.equal(run.cursor.auditVersion, 2);
    // The rescan re-emits events; dedup is the store's job (INSERT OR IGNORE).
    const db = openDatabase(dbPath);
    try {
      const a = insertEvents(db, first.events.map((e) => workbuddyAdapter.normalize(e, { logsDir })));
      const b = insertEvents(db, run.events.map((e) => workbuddyAdapter.normalize(e, { logsDir })));
      assert.equal(a.inserted, 1);
      assert.equal(b.inserted, 0);
      assert.equal(b.duplicates, 1);
    } finally {
      closeDatabase(db);
    }
  } finally {
    cleanup();
  }
});

test('workbuddy stale parserVersion rescans and recovers lines the old grammar dropped', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  try {
    const logsDir = join(dir, 'logs');
    const full = join(logsDir, '2026-12-01/single-digit-day__abc.log');
    mkdirSync(dirname(full), { recursive: true });
    // Written on the 1st: the pre-0.1.154 grammar (\d{2} month/day) could not
    // parse this prefix, so the line normalized to ts_utc=null and the store
    // rejected it — while the cursor still advanced past it.
    writeFileSync(full, `${logLine('2026/12/1 08:10:19.081', 'qua.end:', endPayload('m1'))}\n`, 'utf8');
    const sourceConfig = { logsDir, timezone: 'Asia/Shanghai' };
    const discovery = await workbuddyAdapter.discover(sourceConfig);

    // A cursor that already consumed the whole file but predates the grammar
    // fix: offset === size, audit v2, no parserVersion.
    const first = await workbuddyAdapter.readIncremental({}, sourceConfig, discovery);
    const consumed = { ...first.cursor };
    delete consumed.parserVersion;
    const size = statSync(full).size;
    consumed.files = Object.fromEntries(
      Object.entries(first.cursor.files).map(([relPath, state]) => [relPath, { ...state, offset: size }]),
    );

    const repaired = await workbuddyAdapter.readIncremental(consumed, sourceConfig, discovery);
    assert.equal(repaired.events.length, 1, 'the skipped line is re-read');
    assert.equal(repaired.cursor.parserVersion, 3);

    const db = openDatabase(dbPath);
    try {
      const inserted = insertEvents(db, repaired.events.map((raw) => workbuddyAdapter.normalize(raw, sourceConfig)));
      assert.equal(inserted.inserted, 1, 'the hole is filled');
      assert.equal(db.prepare("SELECT COUNT(*) c FROM usage_event WHERE source='workbuddy'").get().c, 1);
    } finally {
      closeDatabase(db);
    }

    // With the version stamped, the same unchanged file is skipped again.
    const again = await workbuddyAdapter.readIncremental(repaired.cursor, sourceConfig, await workbuddyAdapter.discover(sourceConfig));
    assert.equal(again.events.length, 0, 'a current cursor does not rescan');
    assert.equal(again.bytesRead, 0);
  } finally {
    cleanup();
  }
});

test('D120 a failed upgrade rescan keeps the old parser and audit versions', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const logsDir = join(dir, 'logs');
    const full = join(logsDir, '2026-12-01/unreadable__abc.log');
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, `${logLine('2026/12/1 08:10:19.081', 'qua.end:', endPayload('m1'))}\n`, 'utf8');
    const config = { logsDir, timezone: 'Asia/Shanghai' };
    const discovery = await workbuddyAdapter.discover(config);
    unlinkSync(full);

    const result = await workbuddyAdapter.readIncremental({ files: {}, parserVersion: 0, auditVersion: 0 }, config, discovery);
    assert.equal(result.errors.length, 1);
    assert.equal(result.cursor.parserVersion, 0, 'the upgrade must stay pending until the file is re-read');
    assert.equal(result.cursor.auditVersion, 0);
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

function creditLine(time, { sessionId = 'c1', requestId = 'r1', messageId = 'm1', credit = '0.48', source = 'stream' } = {}) {
  return `[${time}] [Info] [pid=1] [AcpUsagePublisher]  [AcpUsagePublisher] credit consumed source=${source} sessionId=${sessionId} requestId=${requestId} messageId=${messageId} credit=${credit}`;
}

test('workbuddy reads credit consumed lines into credit events keyed by message id', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const logsDir = join(dir, 'logs');
    const full = join(logsDir, REL);
    mkdirSync(dirname(full), { recursive: true });
    const lines = [
      logLine('2026/11/18 21:17:31.668', 'qua.end:', endPayload('m1')),
      creditLine('2026/11/18 21:17:31.882', { messageId: 'm1', credit: '0.48' }),
      // The neighbouring [CreditUsageSource] line reports the same request
      // twice (modelUsage/rawUsage); it must never become a second charge.
      `[2026/11/18 21:17:31.596] [Info] [pid=1] [AcpUsagePublisher]  [CreditUsageSource] source=modelUsage sessionId=c1 requestId=r1 messageId=m1 credit=0.48`,
      `[2026/11/18 21:17:31.596] [Info] [pid=1] [AcpUsagePublisher]  [CreditUsageSource] source=rawUsage sessionId=c1 requestId=r1 messageId=m1 credit=0.48`,
      // A billing line without a usable amount is reported, not billed as zero.
      creditLine('2026/11/18 21:18:00.000', { messageId: 'm2', credit: 'n/a' }),
    ];
    writeFileSync(full, `${lines.join('\n')}\n`, 'utf8');
    const sourceConfig = { logsDir, timezone: 'Asia/Shanghai' };
    const result = await workbuddyAdapter.readIncremental({}, sourceConfig, await workbuddyAdapter.discover(sourceConfig));

    assert.equal(result.events.length, 1);
    assert.equal(result.creditEvents.length, 1);
    assert.equal(result.creditEvents[0].messageId, 'm1');
    assert.equal(result.creditEvents[0].credit, 0.48);
    assert.equal(result.creditEvents[0].sessionId, 'c1');
    assert.equal(result.creditEvents[0].tsUtc, '2026-11-18T13:17:31.882Z');
    assert.equal(result.badLines, 1, 'the unusable credit line is counted once');
    assert.equal(result.coverage.creditUniqueIds, 1);

    const row = workbuddyAdapter.normalize(result.creditEvents[0], sourceConfig);
    assert.equal(row.event_id, 'm1', 'credit rows join usage rows on event_id');
    assert.equal(row.credits, 0.48);
    assert.equal(row.credit_unit, 'workbuddy-credit');
    assert.equal(row.turn_id, null);
    assert.equal(row.session_id, 'c1');
    assert.equal(row.source, 'workbuddy');
    assert.equal(row.raw_ref, `${REL}:2`);
    // The usage row keeps its own credit column empty so the two never double.
    assert.equal(workbuddyAdapter.normalize(result.events[0], sourceConfig).credits, null);
  } finally {
    cleanup();
  }
});

test('workbuddy credit rows reach the store once and dedup on re-read', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  try {
    const logsDir = join(dir, 'logs');
    const full = join(logsDir, REL);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, `${[
      logLine('2026/11/18 21:17:31.668', 'qua.end:', endPayload('m1')),
      creditLine('2026/11/18 21:17:31.882', { messageId: 'm1', credit: '0.48' }),
    ].join('\n')}\n`, 'utf8');
    const sourceConfig = { logsDir, timezone: 'Asia/Shanghai' };
    const db = openDatabase(dbPath);
    try {
      const first = await ingestSource(db, workbuddyAdapter, sourceConfig);
      assert.equal(first.run.rowsNew, 2, 'one usage row plus one credit row');
      assert.equal(first.run.rowsBad, 0);
      const stored = db.prepare("SELECT source, event_id, credits, credit_unit FROM credit_event").all();
      assert.deepEqual(JSON.parse(JSON.stringify(stored)), [
        { source: 'workbuddy', event_id: 'm1', credits: 0.48, credit_unit: 'workbuddy-credit' },
      ]);

      // A re-read of the same lines must not charge twice.
      const second = await ingestSource(db, workbuddyAdapter, sourceConfig);
      assert.equal(second.run.rowsNew, 0);
      assert.equal(db.prepare('SELECT COUNT(*) c FROM credit_event').get().c, 1);
      assert.equal(db.prepare("SELECT COUNT(*) c FROM usage_event WHERE source='workbuddy'").get().c, 1);
    } finally {
      closeDatabase(db);
    }
  } finally {
    cleanup();
  }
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

test('D25 workbuddy keeps the old cursor when a rotated file cannot be opened', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { logsDir, full } = setupLog(dir);
    const config = { logsDir };
    const first = await workbuddyAdapter.readIncremental({}, config, await workbuddyAdapter.discover(config));
    truncateSync(full, 0);
    const discovery = await workbuddyAdapter.discover(config);
    unlinkSync(full);

    const failed = await workbuddyAdapter.readIncremental(first.cursor, config, discovery);
    assert.deepEqual(failed.rotatedFiles, []);
    assert.deepEqual(failed.cursor.files[REL], first.cursor.files[REL]);
    assert.equal(failed.errors.length, 1);
  } finally {
    cleanup();
  }
});

test('D34 workbuddy detects an equal-size same-path replacement', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { logsDir, full } = setupLog(dir);
    const config = { logsDir };
    const first = await workbuddyAdapter.readIncremental({}, config, await workbuddyAdapter.discover(config));
    const original = readFileSync(full, 'utf8');
    writeFileSync(full, original.replaceAll('m1', 'm9'), 'utf8');

    const replaced = await workbuddyAdapter.readIncremental(first.cursor, config, await workbuddyAdapter.discover(config));
    assert.deepEqual(replaced.rotatedFiles, [REL]);
    assert.ok(replaced.events.some((event) => event.payload.message_id === 'm9'));
    assert.ok(replaced.events.every((event) => event.payload.message_id !== 'm1'));
  } finally {
    cleanup();
  }
});

test('D34 workbuddy detects a larger replacement with an unchanged head', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { logsDir, full } = setupLog(dir);
    const config = { logsDir };
    const first = await workbuddyAdapter.readIncremental({}, config, await workbuddyAdapter.discover(config));
    const original = readFileSync(full, 'utf8');
    const changedBoundary = original.replaceAll('"message_id":"m2"', '"message_id":"m9"');
    writeFileSync(full, `${changedBoundary}${logLine('2026/11/18 22:10:00.000', 'qua.end:', endPayload('m3'))}\n`, 'utf8');

    const replaced = await workbuddyAdapter.readIncremental(first.cursor, config, await workbuddyAdapter.discover(config));
    assert.deepEqual(replaced.rotatedFiles, [REL]);
    assert.ok(replaced.events.some((event) => event.payload.message_id === 'm3'));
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
