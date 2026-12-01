import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import {
  defaultMiaoshouDbDir,
  miaoshouAdapter,
  normalizeMiaoshou,
  parseMiaoshouPayload,
} from '../src/adapters/miaoshou.mjs';
import { defaultConfig } from '../src/config.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { ingestSource } from '../src/store/ingest.mjs';
import { loadSourceState } from '../src/store/state.mjs';
import { buildCollectors } from '../src/realtime/collectors.mjs';
import { makeTempHome } from './helpers.mjs';

const CONV = 'conv-1';
const WORKSPACE = 'workspace-1';
const CWD = 'D:\\workspace\\lens';
const DB_NAME = 'conversation-fixture.db';

function createSource(dbPath, { cwd = CWD, parentConversationId = null } = {}) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE chat_conversations (
        conversation_id TEXT PRIMARY KEY,
        workspace_id TEXT,
        parent_conversation_id TEXT
      );
      CREATE TABLE chat_messages (
        conversation_id TEXT,
        seq INTEGER,
        message_id TEXT,
        updated_at_ms INTEGER,
        payload TEXT,
        PRIMARY KEY (conversation_id, seq)
      );
      CREATE TABLE client_v3_dir_workspaces (native_id TEXT PRIMARY KEY, body TEXT);
    `);
    db.prepare('INSERT INTO chat_conversations VALUES (?, ?, ?)').run(CONV, WORKSPACE, parentConversationId);
    if (cwd) db.prepare('INSERT INTO client_v3_dir_workspaces VALUES (?, ?)').run(WORKSPACE, JSON.stringify({ value: { cwd } }));
  } finally {
    db.close();
  }
}

function payload({
  id = 'msg-1',
  eventId = 'sevt-completed-1',
  startId = 'sevt-started-1',
  startAt = 1795524214403,
  endAt = 1795524230073,
  model = 'LongCat-2.5-CatPaw',
  input = 8788,
  output = 619,
  cacheRead = 7296,
  cacheWrite = 0,
  isError = false,
  completed = true,
  text = 'miaoshou-secret-prompt',
} = {}) {
  const events = [{
    eventId: startId,
    eventType: 'conversation.model_request.started',
    occurredAt: startAt,
    payload: { conversationId: CONV, messageId: id, model, requestId: startId },
  }];
  if (completed) events.push({
    eventId,
    eventType: 'conversation.model_request.completed',
    occurredAt: endAt,
    payload: {
      conversationId: CONV,
      messageId: id,
      model,
      model_request_start_id: startId,
      is_error: isError,
      model_usage: {
        input_tokens: input,
        output_tokens: output,
        cache_read_input_tokens: cacheRead,
        cache_creation_input_tokens: cacheWrite,
      },
      context_window: { current_context_tokens: input + output + cacheRead + cacheWrite },
    },
  });
  return JSON.stringify({
    id,
    role: 'assistant',
    blocks: [{ kind: 'model', value: { v2ModelEvents: { events }, content: [{ type: 'text', text }] } }],
  });
}

function putMessage(dbPath, { seq = 1, id = 'msg-1', updatedAt = 1795524230073, value, ...payloadOptions } = {}) {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare(`INSERT INTO chat_messages (conversation_id, seq, message_id, updated_at_ms, payload)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(conversation_id, seq) DO UPDATE SET message_id=excluded.message_id, updated_at_ms=excluded.updated_at_ms, payload=excluded.payload`).run(CONV, seq, id, updatedAt, value ?? payload({ id, ...payloadOptions }));
  } finally {
    db.close();
  }
}

function setupSources(dir, names = [DB_NAME]) {
  const dbDir = path.join(dir, 'conversation-appserver-v3');
  mkdirSync(dbDir, { recursive: true });
  for (const name of names) createSource(path.join(dbDir, name));
  return { dbDir, paths: names.map((name) => path.join(dbDir, name)) };
}

test('D129 an out-of-range occurredAt is a bad event, not a source-stopping exception', () => {
  const parsed = parseMiaoshouPayload({
    blocks: [{
      value: {
        v2ModelEvents: {
          events: [
            { eventId: 'start', eventType: 'conversation.model_request.started', occurredAt: 1e300, payload: {} },
            {
              eventId: 'end',
              eventType: 'conversation.model_request.completed',
              occurredAt: 1e300,
              payload: {
                model_request_start_id: 'start',
                model_usage: { input_tokens: 10, output_tokens: 2 },
              },
            },
          ],
        },
      },
    }],
  }, { conversationId: CONV, messageId: 'msg-bad-time', seq: 1 });

  assert.equal(parsed.events.length, 0);
  assert.equal(parsed.badEvents, 1, 'the unplaceable event is counted and the batch continues');
});

test('miaoshou parses completed events and folds cache into input', () => {
  const parsed = parseMiaoshouPayload(JSON.parse(payload()), { conversationId: CONV, messageId: 'msg-1', seq: 2, relPath: DB_NAME, cwd: CWD });
  assert.equal(parsed.events.length, 1);
  assert.equal(parsed.badEvents, 0);
  assert.equal(parsed.startedCount, 1);
  assert.equal(parsed.completedCount, 1);
  const raw = parsed.events[0];
  assert.equal(raw.input, 8788 + 7296);
  assert.equal(raw.cacheRead, 7296);
  assert.equal(raw.cacheWrite, 0);
  assert.equal(raw.output, 619);
  assert.equal(raw.durationMs, 15670);

  const event = normalizeMiaoshou(raw);
  assert.equal(event.source, 'miaoshou');
  assert.equal(event.event_id, 'sevt-completed-1');
  assert.equal(event.session_id, CONV);
  assert.equal(event.project_key, 'D--workspace-lens');
  assert.equal(event.project_path, CWD);
  assert.equal(event.agent_role, 'main');
  assert.equal(event.model_raw, 'LongCat-2.5-CatPaw');
  assert.equal(event.provider, 'meituan');
  assert.equal(event.ts_utc, '2026-11-24T12:43:50.073Z');
  assert.equal(event.input_tokens, 16084);
  assert.equal(event.cache_read_tokens, 7296);
  assert.equal(event.output_tokens, 619);
  assert.equal(event.total_tokens, 16703);
  assert.equal(event.token_quality, 'recorded');
  assert.equal(event.timing_quality, 'exact');
  assert.equal(event.duration_ms, 15670);
  assert.equal(event.ttft_ms, null);
  assert.equal(event.status, 'completed');
  assert.equal(event.raw_ref, `${DB_NAME}:sevt-completed-1`);
});

test('miaoshou keeps cache writes and marks errors and subagents', () => {
  const parsed = parseMiaoshouPayload(JSON.parse(payload({ input: 10, output: 5, cacheRead: 20, cacheWrite: 30, isError: true })), {
    cwd: CWD,
    parentConversationId: 'parent-1',
  });
  const event = normalizeMiaoshou(parsed.events[0]);
  assert.equal(event.input_tokens, 60);
  assert.equal(event.cache_write_tokens, 30);
  assert.equal(event.total_tokens, 65);
  assert.equal(event.status, 'error');
  assert.equal(event.agent_role, 'subagent');
});

test('miaoshou reports malformed payloads and missing usage without leaking content', () => {
  // D60: only a completed event with no token side at all is unreadable now;
  // one-sided usage is kept and flagged as `mixed` downstream.
  const missingUsage = JSON.stringify({ blocks: [{ value: { v2ModelEvents: { events: [{
    eventId: 'sevt-bad', eventType: 'conversation.model_request.completed', occurredAt: 1,
    payload: { model_usage: {} },
  }] } } }] });
  const oneSided = JSON.stringify({ blocks: [{ value: { v2ModelEvents: { events: [{
    eventId: 'sevt-one', eventType: 'conversation.model_request.completed', occurredAt: 1,
    payload: { model_usage: { input_tokens: 1 } },
  }] } } }] });
  const parsed = parseMiaoshouPayload(JSON.parse(payload()));
  const bad = parseMiaoshouPayload(JSON.parse(missingUsage));
  assert.equal(bad.events.length, 0);
  assert.equal(bad.badEvents, 1);
  const partial = parseMiaoshouPayload(JSON.parse(oneSided));
  assert.equal(partial.events.length, 1);
  assert.equal(partial.badEvents, 0);
  assert.equal(normalizeMiaoshou(partial.events[0]).token_quality, 'mixed');
  const serialized = JSON.stringify(parsed.events.map((raw) => normalizeMiaoshou(raw)));
  assert.ok(!serialized.includes('miaoshou-secret-prompt'));
  assert.ok(!serialized.includes('content'));
});

test('miaoshou discover scans multiple conversation databases and ignores sidecars', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { dbDir } = setupSources(dir, [DB_NAME, 'conversation-second.db']);
    writeFileSync(path.join(dbDir, `${DB_NAME}-wal`), 'not sqlite', 'utf8');
    writeFileSync(path.join(dbDir, 'catpaw-design.db'), 'not sqlite', 'utf8');
    const discovery = await miaoshouAdapter.discover({ dbDir });
    assert.equal(discovery.available, true);
    assert.deepEqual(discovery.files.map((file) => file.relPath), [DB_NAME, 'conversation-second.db']);
    assert.equal(discovery.errors.length, 0);
  } finally {
    cleanup();
  }
});

test('miaoshou incremental reads row updates with overlap and store-level deduplication', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  try {
    const { dbDir, paths } = setupSources(dir);
    const source = paths[0];
    putMessage(source, { value: payload({ completed: false }), updatedAt: 1795524214403 });
    const config = { dbDir };
    const first = await miaoshouAdapter.readIncremental({}, config, await miaoshouAdapter.discover(config));
    assert.equal(first.events.length, 0);
    assert.equal(first.coverage.startedEvents, 0);
    assert.equal(first.coverage.rowsScanned, 0, 'started-only messages are filtered out in SQL');

    putMessage(source, { updatedAt: 1795524230073 });
    const second = await miaoshouAdapter.readIncremental(first.cursor, config, await miaoshouAdapter.discover(config));
    assert.equal(second.events.length, 1);
    const db = openDatabase(dbPath);
    try {
      assert.equal(insertEvents(db, second.events.map((raw) => miaoshouAdapter.normalize(raw))).inserted, 1);
      assert.equal(insertEvents(db, second.events.map((raw) => miaoshouAdapter.normalize(raw))).inserted, 0);
    } finally {
      closeDatabase(db);
    }

    putMessage(source, { seq: 2, id: 'msg-2', eventId: 'sevt-completed-2', startId: 'sevt-started-2', updatedAt: 1795526230073 });
    const third = await miaoshouAdapter.readIncremental(second.cursor, config, await miaoshouAdapter.discover(config));
    assert.ok(third.events.some((event) => event.eventId === 'sevt-completed-2'));
  } finally {
    cleanup();
  }
});

test('D120 a failed Miaoshou upgrade keeps the old parser version pending', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { dbDir, paths } = setupSources(dir);
    putMessage(paths[0], { updatedAt: 1795526230073 });
    const config = { dbDir };
    const discovery = await miaoshouAdapter.discover(config);
    rmSync(paths[0], { force: true });

    const result = await miaoshouAdapter.readIncremental({ files: {}, parserVersion: 0 }, config, discovery);
    assert.equal(result.errors.length, 1);
    assert.equal(result.cursor.parserVersion, 0, 'the next tick must retry the full-version upgrade');
    assert.equal(result.rebuild, true);
  } finally {
    cleanup();
  }
});

test('miaoshou new databases read their full history even with older timestamps', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { dbDir, paths } = setupSources(dir, [DB_NAME, 'conversation-second.db']);
    putMessage(paths[0], { updatedAt: 1795526230073 });
    const config = { dbDir };
    const first = await miaoshouAdapter.readIncremental({}, config, await miaoshouAdapter.discover(config));
    assert.equal(first.events.length, 1);

    putMessage(paths[1], { id: 'msg-old', eventId: 'sevt-old', startId: 'sevt-old-start', updatedAt: 1795524214403 });
    const second = await miaoshouAdapter.readIncremental(first.cursor, config, await miaoshouAdapter.discover(config));
    assert.ok(second.events.some((event) => event.eventId === 'sevt-old'));
    assert.equal(second.rebuild, false);
  } finally {
    cleanup();
  }
});

test('miaoshou replaces a reset database from zero and reports rebuild', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { dbDir, paths } = setupSources(dir);
    const source = paths[0];
    putMessage(source, { updatedAt: 1795526230073 });
    const config = { dbDir };
    const first = await miaoshouAdapter.readIncremental({}, config, await miaoshouAdapter.discover(config));
    rmSync(source, { force: true });
    createSource(source);
    putMessage(source, { id: 'msg-new', eventId: 'sevt-new', startId: 'sevt-new-start', updatedAt: 1795524214403 });
    const second = await miaoshouAdapter.readIncremental(first.cursor, config, await miaoshouAdapter.discover(config));
    assert.equal(second.rebuild, true);
    assert.equal(second.events.length, 1);
    assert.equal(second.events[0].eventId, 'sevt-new');
    assert.deepEqual(second.rotatedFiles, [DB_NAME]);
  } finally {
    cleanup();
  }
});

test('miaoshou counts malformed rows and leaves missing workspaces unassigned', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { dbDir, paths } = setupSources(dir, [DB_NAME]);
    rmSync(paths[0], { force: true });
    createSource(paths[0], { cwd: null });
    putMessage(paths[0], { value: 'conversation.model_request.completed {bad json', updatedAt: 1795524230073 });
    putMessage(paths[0], { seq: 2, id: 'msg-2', eventId: 'sevt-2', startId: 'sevt-start-2', updatedAt: 1795524231073 });
    const config = { dbDir };
    const result = await miaoshouAdapter.readIncremental({}, config, await miaoshouAdapter.discover(config));
    assert.equal(result.events.length, 1);
    assert.equal(result.badLines, 1);
    assert.equal(miaoshouAdapter.normalize(result.events[0]).project_key, null);
  } finally {
    cleanup();
  }
});

test('miaoshou events survive the store round trip', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  try {
    const { dbDir, paths } = setupSources(dir);
    putMessage(paths[0]);
    const config = { dbDir };
    const result = await miaoshouAdapter.readIncremental({}, config, await miaoshouAdapter.discover(config));
    const db = openDatabase(dbPath);
    try {
      assert.equal(insertEvents(db, result.events.map((raw) => miaoshouAdapter.normalize(raw))).inserted, 1);
      const row = db.prepare("SELECT source, event_id, input_tokens, cache_read_tokens, output_tokens, total_tokens, duration_ms, timing_quality, model_raw, provider FROM usage_event WHERE source='miaoshou'").get();
      assert.equal(row.source, 'miaoshou');
      assert.equal(row.event_id, 'sevt-completed-1');
      assert.equal(row.input_tokens, 16084);
      assert.equal(row.cache_read_tokens, 7296);
      assert.equal(row.output_tokens, 619);
      assert.equal(row.total_tokens, 16703);
      assert.equal(row.duration_ms, 15670);
      assert.equal(row.timing_quality, 'exact');
      assert.equal(row.model_raw, 'LongCat-2.5-CatPaw');
      assert.equal(row.provider, 'meituan');
    } finally {
      closeDatabase(db);
    }
  } finally {
    cleanup();
  }
});

test('D39 schema drift in one database is partial failure while healthy rows still ingest', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const { dbDir, paths } = setupSources(dir, [DB_NAME, 'conversation-bad.db']);
    rmSync(paths[1], { force: true });
    const bad = new DatabaseSync(paths[1]);
    bad.exec('CREATE TABLE chat_messages (wrong TEXT)');
    bad.close();
    putMessage(paths[0]);
    const sourceConfig = { dbDir };
    const { run } = await ingestSource(db, miaoshouAdapter, sourceConfig);
    assert.equal(run.rowsNew, 1);
    assert.equal(run.coverage.outcome, 'partial');
    assert.equal(run.coverage.databases, 2);
    assert.equal(run.coverage.databasesScanned, 1);
    assert.equal(run.coverage.failedDatabases, 1);
    assert.equal(run.errors[0].file, 'conversation-bad.db');
    assert.match(run.error, /conversation-bad\.db/);
    const state = loadSourceState(db, 'miaoshou');
    assert.equal(state.lastOkAt, null, 'partial success must not advance complete-success time');
    assert.match(state.lastError, /conversation-bad\.db/);
    const collectors = buildCollectors(db, { config: { sources: { miaoshou: { enabled: true, dbDir } } } });
    const collector = collectors.collectors.find((item) => item.id === 'miaoshou');
    assert.equal(collector.status, 'partial');
    assert.equal(collector.coverage.outcome, 'partial');
    assert.equal(collectors.summary.partial, 1);
    assert.equal(JSON.stringify(run).includes('miaoshou-secret-prompt'), false);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D44 redacts credentials in failed database names and SQLite reasons', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const secretName = 'conversation-api_key=sk-secret.db';
    const bad = new DatabaseSync(path.join(dir, secretName));
    bad.exec('CREATE VIEW chat_messages AS SELECT * FROM "missing_""api_key"": ""sk-secret"""');
    bad.close();

    const { run } = await ingestSource(db, miaoshouAdapter, { dbDir: dir });
    assert.equal(run.coverage.outcome, 'unavailable');
    assert.equal(run.errors.length, 1);
    assert.match(run.errors[0].file, /\[redacted\]/);
    assert.match(run.errors[0].reason, /\[redacted\]/);
    assert.doesNotMatch(run.error, /sk-secret/);
    assert.doesNotMatch(loadSourceState(db, 'miaoshou').lastError, /sk-secret/);
    assert.doesNotMatch(db.prepare("SELECT error FROM ingest_run WHERE source='miaoshou'").get().error, /sk-secret/);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D44 redaction does not change the failed database cursor identity', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const secretName = 'conversation-api_key=sk-secret.db';
    const healthyName = 'conversation-healthy.db';
    createSource(path.join(dir, secretName));
    createSource(path.join(dir, healthyName));
    await ingestSource(db, miaoshouAdapter, { dbDir: dir });
    assert.ok(loadSourceState(db, 'miaoshou').cursor.files[secretName]);

    rmSync(path.join(dir, secretName), { force: true });
    const bad = new DatabaseSync(path.join(dir, secretName));
    bad.exec('CREATE TABLE chat_messages (wrong TEXT)');
    bad.close();
    const { run } = await ingestSource(db, miaoshouAdapter, { dbDir: dir });

    assert.equal(run.coverage.outcome, 'partial');
    assert.doesNotMatch(run.error, /sk-secret/);
    assert.ok(loadSourceState(db, 'miaoshou').cursor.files[secretName], 'redacted display name must not replace the cursor key');
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D44 redacts quoted secret values containing spaces and punctuation', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const bad = new DatabaseSync(path.join(dir, 'conversation-quoted.db'));
    bad.exec('CREATE VIEW chat_messages AS SELECT * FROM "missing_""password"": ""correct horse battery staple, ok; done"""');
    bad.close();

    const discovery = await miaoshouAdapter.discover({ dbDir: dir });
    const reason = discovery.errors[0]?.reason ?? '';
    assert.match(reason, /password/);
    assert.match(reason, /\[redacted\]/);
    assert.doesNotMatch(reason, /correct horse|battery staple|ok; done/);
  } finally {
    cleanup();
  }
});

test('D44 redacts the full Bearer value even when it contains spaces', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const bad = new DatabaseSync(path.join(dir, 'conversation-bearer.db'));
    bad.exec('CREATE VIEW chat_messages AS SELECT * FROM "missing_Authorization: Bearer correct horse battery staple"');
    bad.close();

    const discovery = await miaoshouAdapter.discover({ dbDir: dir });
    const reason = discovery.errors[0]?.reason ?? '';
    assert.match(reason, /\[redacted\]/);
    assert.doesNotMatch(reason, /correct horse|battery staple/);
  } finally {
    cleanup();
  }
});

test('D44 redacts URL userinfo and query credentials from failure reasons', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const bad = new DatabaseSync(path.join(dir, 'conversation-url.db'));
    bad.exec('CREATE VIEW chat_messages AS SELECT * FROM "missing_https://user:pass@example.test/?token=sk-secret"');
    bad.close();

    const discovery = await miaoshouAdapter.discover({ dbDir: dir });
    const reason = discovery.errors[0]?.reason ?? '';
    assert.match(reason, /\[redacted\]/);
    assert.doesNotMatch(reason, /user:pass|sk-secret/);
  } finally {
    cleanup();
  }
});

test('S23 bounds miaoshou failure text before redaction', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const bad = new DatabaseSync(path.join(dir, 'conversation-long.db'));
    bad.exec(`CREATE VIEW chat_messages AS SELECT * FROM "missing_${'x'.repeat(5000)} token=sk-secret"`);
    bad.close();
    const discovery = await miaoshouAdapter.discover({ dbDir: dir });
    const reason = discovery.errors[0]?.reason ?? '';
    assert.ok(reason.length <= 300);
    assert.ok(!reason.includes('sk-secret'));
  } finally {
    cleanup();
  }
});

test('D44 probe-stage failures are redacted and preserve the raw cursor key', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const secretName = 'conversation-token=probe-secret.db';
    const { dbDir, paths } = setupSources(dir, [DB_NAME, secretName]);
    const discovery = await miaoshouAdapter.discover({ dbDir });
    rmSync(paths[1], { force: true });
    writeFileSync(paths[1], 'not sqlite', 'utf8');
    const result = await miaoshouAdapter.readIncremental({ files: { [secretName]: { watermark: 123 } } }, { dbDir }, discovery);
    const failure = result.errors.find((error) => error.stage === 'probe');
    assert.ok(failure);
    assert.match(failure.file, /\[redacted\]/);
    assert.doesNotMatch(JSON.stringify(result.errors), /probe-secret/);
    assert.equal(result.cursor.files[secretName].watermark, 123);
  } finally {
    cleanup();
  }
});

test('D44 redacts unquoted sensitive keys without hiding the reason', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const bad = new DatabaseSync(path.join(dir, 'conversation-keys.db'));
    bad.exec('CREATE VIEW chat_messages AS SELECT * FROM "missing_token=token-secret password=password-secret secret=secret-secret authorization=auth-secret"');
    bad.close();

    const discovery = await miaoshouAdapter.discover({ dbDir: dir });
    const reason = discovery.errors[0]?.reason ?? '';
    assert.match(reason, /no such table/);
    assert.doesNotMatch(reason, /token-secret|password-secret|secret-secret|auth-secret/);
  } finally {
    cleanup();
  }
});

test('D39 read-stage failure preserves the failed database cursor and healthy results', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { dbDir, paths } = setupSources(dir, [DB_NAME, 'conversation-bad.db']);
    putMessage(paths[0]);
    const config = { dbDir };
    const discovery = await miaoshouAdapter.discover(config);
    rmSync(paths[1], { force: true });
    const bad = new DatabaseSync(paths[1]);
    bad.exec(`
      CREATE TABLE chat_messages (
        conversation_id TEXT, seq INTEGER, message_id TEXT, updated_at_ms INTEGER, payload TEXT
      );
      CREATE TABLE conversation_rows (
        conversation_id TEXT, workspace_id TEXT, parent_conversation_id TEXT, doc TEXT
      );
      INSERT INTO conversation_rows VALUES ('conv', 'workspace', NULL, '{');
      CREATE VIEW chat_conversations AS
        SELECT conversation_id, workspace_id, parent_conversation_id FROM conversation_rows
        WHERE json_extract(doc, '$') IS NOT NULL;
    `);
    bad.close();
    const result = await miaoshouAdapter.readIncremental({ files: { 'conversation-bad.db': { watermark: 123 } } }, config, discovery);
    assert.equal(result.events.length, 1);
    assert.equal(result.coverage.outcome, 'partial');
    assert.ok(result.errors.some((error) => error.file === 'conversation-bad.db' && error.stage === 'read'), JSON.stringify(result.errors));
    assert.equal(result.cursor.files['conversation-bad.db'].watermark, 123);
  } finally {
    cleanup();
  }
});

test('D39 all failed databases are unavailable and recovery is auditable', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const { dbDir, paths } = setupSources(dir, ['conversation-bad.db']);
    rmSync(paths[0], { force: true });
    const bad = new DatabaseSync(paths[0]);
    bad.exec('CREATE TABLE chat_messages (wrong TEXT)');
    bad.close();
    const sourceConfig = { dbDir };
    const failed = await ingestSource(db, miaoshouAdapter, sourceConfig);
    assert.equal(failed.run.coverage.outcome, 'unavailable');
    assert.equal(failed.run.rowsNew, 0);
    let collectors = buildCollectors(db, { config: { sources: { miaoshou: { enabled: true, dbDir } } } });
    assert.equal(collectors.collectors.find((item) => item.id === 'miaoshou').status, 'unavailable');

    rmSync(paths[0], { force: true });
    createSource(paths[0]);
    const recovered = await ingestSource(db, miaoshouAdapter, sourceConfig);
    assert.equal(recovered.run.error, null);
    assert.equal(recovered.run.rowsNew, 0);
    assert.equal(recovered.run.coverage.outcome, 'complete');
    assert.ok(loadSourceState(db, 'miaoshou').lastOkAt);
    collectors = buildCollectors(db, { config: { sources: { miaoshou: { enabled: true, dbDir } } } });
    assert.equal(collectors.collectors.find((item) => item.id === 'miaoshou').status, 'ok');
    const runs = db.prepare("SELECT error FROM ingest_run WHERE source='miaoshou' ORDER BY id").all();
    assert.ok(runs.some((row) => row.error));
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('miaoshou is registered with a platform-aware default directory', async () => {
  const { listAdapters } = await import('../src/adapters/index.mjs');
  assert.ok(listAdapters().includes('miaoshou'));
  const source = defaultConfig().sources.miaoshou;
  assert.equal(source.enabled, true);
  assert.equal(source.dbDir, defaultMiaoshouDbDir());
  if (process.platform === 'win32') {
    assert.equal(source.dbDir, path.join(process.env.APPDATA, 'catpaw-moon', 'conversation-appserver-v3'));
  }
});
