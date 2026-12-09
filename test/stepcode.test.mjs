import assert from 'node:assert/strict';
import { mkdirSync, truncateSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import {
  normalizeStepCode,
  parseStepCodeLines,
  sessionIdFromFileName,
  stepcodeAdapter,
} from '../src/adapters/stepcode.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { makeTempHome } from './helpers.mjs';

const SESSION_ID = '01a23570-a22a-7dac-9d5c-9757efe91ad7';
// Sample paths use the generic "developer" account name: fixtures must exercise
// Windows drive paths without embedding a real user's home directory.
const CWD = 'C:\\Users\\developer\\Documents\\StepCode\\tasks\\7baa748c';
// projectKeyFromPath only swaps separators for dashes; the drive colon keeps one.
const PROJECT_KEY = 'C--Users-developer-Documents-StepCode-tasks-7baa748c';
const REL = `--${PROJECT_KEY}--/2026-12-02T06-28-23-722Z_${SESSION_ID}.jsonl`;

function header({ id = SESSION_ID, cwd = CWD, timestamp = '2026-12-02T06:28:23.722Z' } = {}) {
  return JSON.stringify({ type: 'session', version: 3, id, timestamp, cwd });
}

function record({
  role = 'assistant',
  model = 'step-5',
  provider = 'step-api',
  input = 18193,
  output = 82,
  cacheRead = 0,
  cacheWrite = 0,
  reasoning = 37,
  timestamp = '2026-12-02T06:28:27.488Z',
  messageTimestamp = Date.parse(timestamp),
  stopReason = 'toolUse',
  id = 'c55cd3fa',
  responseId = '91aad62833b6cabe7e3c46e19c2af35b.01a23570a5c97d8ba6f350653ce19f6e',
  text = '这段正文不应入库',
} = {}) {
  return JSON.stringify({
    type: 'message',
    id,
    parentId: '092943a9',
    timestamp,
    message: {
      role,
      content: [{ type: 'text', text }],
      api: 'openai-completions',
      provider,
      model,
      usage: {
        input,
        output,
        cacheRead,
        cacheWrite,
        reasoning,
        totalTokens: input + output + cacheRead + cacheWrite,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason,
      timestamp: messageTimestamp,
      responseId,
    },
  });
}

function setupSession(dir, lines) {
  const sessionsDir = join(dir, 'sessions');
  const full = join(sessionsDir, REL);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, `${lines.join('\n')}\n`, 'utf8');
  return { sessionsDir, full };
}

test('stepcode session id falls back to the file name', () => {
  assert.equal(sessionIdFromFileName(`${REL.split('/').pop()}`), SESSION_ID);
  assert.equal(sessionIdFromFileName('2026-12-02T06-28-23-722Z_plain.jsonl'), null);
  assert.equal(sessionIdFromFileName('random.jsonl'), null);
});

test('stepcode discover walks jsonl session files', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir } = setupSession(dir, [header(), record()]);
    const discovery = await stepcodeAdapter.discover({ sessionsDir });
    assert.equal(discovery.available, true);
    assert.equal(discovery.files.length, 1);
    assert.equal(discovery.files[0].relPath, REL);
  } finally {
    cleanup();
  }
});

test('stepcode maps usage with cache folded into input', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir } = setupSession(dir, [
      header(),
      record({ input: 100, output: 20, cacheRead: 80, cacheWrite: 5, reasoning: 7 }),
    ]);
    const sourceConfig = { sessionsDir };
    const result = await stepcodeAdapter.readIncremental({}, sourceConfig, await stepcodeAdapter.discover(sourceConfig));
    assert.equal(result.events.length, 1);

    const event = stepcodeAdapter.normalize(result.events[0]);
    assert.equal(event.source, 'stepcode');
    assert.equal(event.event_id, '91aad62833b6cabe7e3c46e19c2af35b.01a23570a5c97d8ba6f350653ce19f6e');
    assert.equal(event.session_id, SESSION_ID);
    assert.equal(event.project_key, PROJECT_KEY);
    assert.equal(event.project_path, CWD);
    assert.equal(event.model_display, 'step-5');
    assert.equal(event.provider, 'step-api');
    assert.equal(event.input_tokens, 100 + 80 + 5, 'cache is a subset of input');
    assert.equal(event.cache_read_tokens, 80);
    assert.equal(event.cache_write_tokens, 5);
    assert.equal(event.reasoning_tokens, 7);
    assert.equal(event.total_tokens, 205, 'equals the source totalTokens');
    assert.equal(event.token_quality, 'recorded');
    assert.equal(event.timing_quality, 'unknown');
    assert.equal(event.duration_ms, null);
    assert.equal(event.credits, null, 'cost is all zeros, not a real price');
    assert.equal(event.status, 'completed');
    assert.equal(event.stop_reason, 'toolUse');
    assert.equal(event.raw_ref, `${REL}:2`, 'the header is line 1');
  } finally {
    cleanup();
  }
});

test('stepcode keeps cache writes in the input bucket', () => {
  const parsed = parseStepCodeLines(`${record({ input: 0, output: 63, cacheRead: 0, cacheWrite: 26151, reasoning: 0 })}\n`);
  assert.equal(parsed.events.length, 1);
  const event = normalizeStepCode({ ...parsed.events[0], sessionId: SESSION_ID, relPath: REL });
  assert.equal(event.input_tokens, 26151);
  assert.equal(event.cache_write_tokens, 26151);
  assert.equal(event.total_tokens, 26214, 'equals the source totalTokens');
});

test('stepcode skips non-assistant records, other record types and bad lines', () => {
  const withoutUsage = JSON.stringify({ type: 'message', id: 'm-u', message: { role: 'assistant', model: 'step-5', content: [] } });
  const user = record({ role: 'user', responseId: 'resp-user' });
  const modelChange = JSON.stringify({ type: 'model_change', id: 'mc', provider: 'step', modelId: 'step-3.5-flash-2603' });
  const parsed = parseStepCodeLines([header(), modelChange, withoutUsage, user, '{bad json', record()].join('\n'));
  assert.equal(parsed.events.length, 1);
  assert.equal(parsed.session.sessionId, SESSION_ID);
  assert.equal(parsed.badLines, 1);
  assert.equal(parsed.skipped, 4);
  assert.equal(parsed.assistantMessages, 2);
  assert.equal(parsed.missingUsage, 1);
});

test('D46 stepcode counts an out-of-range timestamp as a bad line instead of throwing', () => {
  const lines = [
    record({ timestamp: 1e300, messageTimestamp: null }),
    record({ timestamp: Number.MAX_SAFE_INTEGER, messageTimestamp: null }),
    record({ timestamp: -1e300, messageTimestamp: null }),
  ].join('\n');
  const parsed = parseStepCodeLines(lines);
  assert.equal(parsed.events.length, 0);
  assert.equal(parsed.badLines, 3, 'each unrepresentable timestamp is accounted for');
  assert.equal(parsed.lineNo, 3, 'the cursor still advances past every line');

  const mixed = parseStepCodeLines([
    record({ timestamp: 1e300, messageTimestamp: null }),
    record({ responseId: 'resp-ok' }),
    record({ timestamp: -1e300, messageTimestamp: null }),
  ].join('\n'));
  assert.equal(mixed.events.length, 1, 'a bad line never takes its neighbours down');
  assert.equal(mixed.events[0].messageId, 'resp-ok');
  assert.equal(mixed.events[0].endedAt, '2026-12-02T06:28:27.488Z');
  assert.equal(mixed.badLines, 2);
});

test('D46 stepcode still accepts an ISO record timestamp and a millisecond fallback', () => {
  const parsed = parseStepCodeLines([
    record({ responseId: 'resp-iso' }),
    record({ responseId: 'resp-ms', timestamp: null, messageTimestamp: 1788318810436 }),
  ].join('\n'));
  assert.equal(parsed.events.length, 2);
  assert.equal(parsed.badLines, 0);
  assert.equal(parsed.events[0].endedAt, '2026-12-02T06:28:27.488Z');
  assert.equal(parsed.events[1].endedAt, '2026-09-02T03:13:30.436Z');
});

test('stepcode incremental tail waits for a complete line and keeps the session id', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir, full } = setupSession(dir, [header(), record()]);
    const sourceConfig = { sessionsDir };
    const first = await stepcodeAdapter.readIncremental({}, sourceConfig, await stepcodeAdapter.discover(sourceConfig));
    assert.equal(first.events.length, 1);

    writeFileSync(full, record({ id: 'c2', responseId: 'resp-2' }), { flag: 'a' });
    const torn = await stepcodeAdapter.readIncremental(first.cursor, sourceConfig, await stepcodeAdapter.discover(sourceConfig));
    assert.equal(torn.events.length, 0, 'a record without its newline is not parsed yet');

    writeFileSync(full, '\n', { flag: 'a' });
    const second = await stepcodeAdapter.readIncremental(torn.cursor, sourceConfig, await stepcodeAdapter.discover(sourceConfig));
    assert.equal(second.events.length, 1);
    assert.equal(second.events[0].messageId, 'resp-2');
    assert.equal(second.events[0].sessionId, SESSION_ID);

    const third = await stepcodeAdapter.readIncremental(second.cursor, sourceConfig, await stepcodeAdapter.discover(sourceConfig));
    assert.equal(third.events.length, 0);
    assert.equal(third.bytesRead, 0);
  } finally {
    cleanup();
  }
});

test('stepcode rotation rescans from zero', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir, full } = setupSession(dir, [header(), record()]);
    const sourceConfig = { sessionsDir };
    const first = await stepcodeAdapter.readIncremental({}, sourceConfig, await stepcodeAdapter.discover(sourceConfig));
    truncateSync(full, 5);
    const rotated = await stepcodeAdapter.readIncremental(first.cursor, sourceConfig, await stepcodeAdapter.discover(sourceConfig));
    assert.deepEqual(rotated.rotatedFiles, [REL]);
  } finally {
    cleanup();
  }
});

test('D151 stepcode rotation resets the logical line counter', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir, full } = setupSession(dir, [header(), record()]);
    const sourceConfig = { sessionsDir };
    const first = await stepcodeAdapter.readIncremental({}, sourceConfig, await stepcodeAdapter.discover(sourceConfig));
    assert.ok(first.cursor.files[REL].lines > 0);
    truncateSync(full, 0);
    const rotated = await stepcodeAdapter.readIncremental(first.cursor, sourceConfig, await stepcodeAdapter.discover(sourceConfig));
    assert.equal(rotated.cursor.files[REL].lines, 0);
  } finally {
    cleanup();
  }
});

test('D34 stepcode detects an equal-size same-path replacement', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir, full } = setupSession(dir, [header(), record()]);
    const config = { sessionsDir };
    const first = await stepcodeAdapter.readIncremental({}, config, await stepcodeAdapter.discover(config));
    writeFileSync(full, `${header()}\n${record({ responseId: 'resp-X' })}\n`, 'utf8');

    const replaced = await stepcodeAdapter.readIncremental(first.cursor, config, await stepcodeAdapter.discover(config));
    assert.deepEqual(replaced.rotatedFiles, [REL]);
    assert.equal(replaced.events.length, 1);
    assert.equal(replaced.events[0].messageId, 'resp-X');
  } finally {
    cleanup();
  }
});

// DATA-01: a rotation re-reads from zero, so the header is in hand and must be
// used. Losing it here is not a one-off: the cursor keeps the identity, so every
// later append would inherit the null workspace.
test('DATA-01 stepcode rotation restores the workspace from the re-read header', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir, full } = setupSession(dir, [header(), record()]);
    const config = { sessionsDir };
    const first = await stepcodeAdapter.readIncremental({}, config, await stepcodeAdapter.discover(config));
    const projectKey = stepcodeAdapter.normalize(first.events[0]).project_key;
    assert.ok(projectKey, 'the first read derives a project from the header');

    writeFileSync(full, `${header()}\n${record({ responseId: 'resp-rotated' })}\n`, 'utf8');
    const rotated = await stepcodeAdapter.readIncremental(first.cursor, config, await stepcodeAdapter.discover(config));
    assert.deepEqual(rotated.rotatedFiles, [REL]);
    assert.equal(rotated.events[0].messageId, 'resp-rotated');
    assert.equal(rotated.events[0].cwd, CWD);
    assert.equal(rotated.events[0].sessionId, SESSION_ID);
    assert.equal(stepcodeAdapter.normalize(rotated.events[0]).project_key, projectKey);
    assert.equal(rotated.cursor.files[REL].cwd, CWD, 'the cursor keeps the recovered workspace');

    writeFileSync(full, `${record({ id: 'c2', responseId: 'resp-after' })}\n`, { flag: 'a' });
    const appended = await stepcodeAdapter.readIncremental(rotated.cursor, config, await stepcodeAdapter.discover(config));
    assert.equal(appended.events.length, 1);
    assert.equal(appended.events[0].cwd, CWD, 'an append after rotation does not drop the workspace');
    assert.equal(stepcodeAdapter.normalize(appended.events[0]).project_key, projectKey);
  } finally {
    cleanup();
  }
});

test('stepcode falls back to the file name when the header is missing', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir } = setupSession(dir, [record()]);
    const sourceConfig = { sessionsDir };
    const result = await stepcodeAdapter.readIncremental({}, sourceConfig, await stepcodeAdapter.discover(sourceConfig));
    assert.equal(result.events.length, 1);
    assert.equal(result.events[0].sessionId, SESSION_ID);
    assert.equal(result.events[0].cwd, null, 'no header, no workspace guess');
  } finally {
    cleanup();
  }
});

test('stepcode prefixes the short record id with the session when responseId is absent', () => {
  const parsed = parseStepCodeLines(`${record({ responseId: null, id: 'c55cd3fa' })}\n`);
  const event = normalizeStepCode({ ...parsed.events[0], sessionId: SESSION_ID, relPath: REL });
  assert.equal(event.event_id, `${SESSION_ID}:c55cd3fa`);
});

test('stepcode never carries prompt text into the stored event', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir } = setupSession(dir, [header(), record({ text: 'stepcode-secret-prompt' })]);
    const sourceConfig = { sessionsDir };
    const result = await stepcodeAdapter.readIncremental({}, sourceConfig, await stepcodeAdapter.discover(sourceConfig));
    const serialized = JSON.stringify(result.events.map((raw) => stepcodeAdapter.normalize(raw)));
    assert.ok(!serialized.includes('stepcode-secret-prompt'));
    assert.ok(!serialized.includes('content'));
  } finally {
    cleanup();
  }
});

test('stepcode events survive the store round trip and map stop reasons', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  try {
    const { sessionsDir } = setupSession(dir, [
      header(),
      record({ responseId: 'resp-ok', stopReason: 'stop' }),
      record({ responseId: 'resp-abort', stopReason: 'aborted', timestamp: '2026-12-02T06:29:27.488Z' }),
    ]);
    const sourceConfig = { sessionsDir };
    const result = await stepcodeAdapter.readIncremental({}, sourceConfig, await stepcodeAdapter.discover(sourceConfig));
    const events = result.events.map((raw) => stepcodeAdapter.normalize(raw));

    const db = openDatabase(dbPath);
    try {
      assert.equal(insertEvents(db, events).inserted, 2);
      const rows = db.prepare("SELECT event_id, total_tokens, ts_local_day, status, stop_reason, project_key FROM usage_event WHERE source='stepcode' ORDER BY event_id").all();
      assert.equal(rows.length, 2);
      assert.equal(rows[0].status, 'cancelled');
      assert.equal(rows[0].stop_reason, 'aborted');
      assert.equal(rows[1].status, 'completed');
      assert.equal(rows[1].stop_reason, 'end_turn', 'stop normalizes to the shared vocabulary');
      assert.equal(rows[1].total_tokens, 18193 + 82);
      assert.equal(rows[1].ts_local_day, '2026-12-02');
      assert.equal(rows[1].project_key, PROJECT_KEY);
    } finally {
      closeDatabase(db);
    }
  } finally {
    cleanup();
  }
});

test('stepcode is registered as its own source', async () => {
  const { listAdapters } = await import('../src/adapters/index.mjs');
  assert.ok(listAdapters().includes('stepcode'));
});
