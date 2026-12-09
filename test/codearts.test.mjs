import assert from 'node:assert/strict';
import { mkdirSync, truncateSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { codeartsAdapter, normalizeCodeArts, parseCodeArtsLines } from '../src/adapters/codearts.mjs';
import { defaultConfig } from '../src/config.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { makeTempHome } from './helpers.mjs';

const SESSION_ID = '147cffb0-89df-464d-93e6-8497e58984ac';
const REL = `2026-11-24-21-30-41-943c5db63ceed400/${SESSION_ID}/history.jsonl`;
// Sample paths use the generic "developer" account name: fixtures must exercise
// Windows drive paths without embedding a real user's home directory.
const CWD = 'C:\\Users\\developer\\codearts\\lens';
const PROJECT_KEY = 'C--Users-developer-codearts-lens';

function record({
  id = 'msg-1',
  role = 'Assistant',
  model = 'glm-5.3-flash',
  provider = 'inferhub-provider',
  input = 8863,
  output = 276,
  cache = 0,
  reasoning = 166,
  timestamp = '2026-11-24T13:30:53.206739500Z',
  finishReason = 'tool_calls',
  agent = 'CLI Agent',
  text = 'codearts-secret-prompt',
  usage = true,
} = {}) {
  return JSON.stringify({
    id,
    role,
    content: [{ type: 'text', text }],
    timestamp,
    model_ref: role === 'Assistant' ? { provider_id: provider, model_id: model } : undefined,
    token_usage: usage ? {
      prompt_tokens: input,
      completion_tokens: output,
      total_tokens: input + output,
      max_tokens: 1048576,
      reasoning_tokens: reasoning,
      cached_tokens: cache,
    } : null,
    finish_reason: role === 'Assistant' ? finishReason : null,
    reasoning_content: 'codearts-secret-thinking',
    synthetic: false,
    agent: role === 'Assistant' ? agent : undefined,
  });
}

function setupSession(dir, lines, { withMeta = true } = {}) {
  const sessionsDir = join(dir, 'sessions');
  const full = join(sessionsDir, REL);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, `${lines.join('\n')}\n`, 'utf8');
  if (withMeta) {
    writeFileSync(join(dirname(full), 'meta.json'), JSON.stringify({
      session_id: SESSION_ID,
      working_directory: CWD,
      input_tokens: 73524,
      output_tokens: 1192,
      used_tokens: 74716,
    }), 'utf8');
  }
  return { sessionsDir, full };
}

test('D128 a JSON null meta.json falls back to the directory identity instead of failing the source', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir, full } = setupSession(dir, [record()]);
    writeFileSync(join(dirname(full), 'meta.json'), 'null', 'utf8');

    const result = await codeartsAdapter.readIncremental({}, { sessionsDir }, await codeartsAdapter.discover({ sessionsDir }));
    assert.equal(result.events.length, 1);
    assert.equal(result.events[0].sessionId, SESSION_ID);
    assert.equal(result.coverage.badLines ?? 0, 0);
  } finally {
    cleanup();
  }
});

test('codearts discover finds history files and reads session identity from meta.json', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir } = setupSession(dir, [record()]);
    const discovery = await codeartsAdapter.discover({ sessionsDir });
    assert.equal(discovery.available, true);
    assert.equal(discovery.files.length, 1);
    assert.equal(discovery.files[0].relPath, REL);

    const result = await codeartsAdapter.readIncremental({}, { sessionsDir }, discovery);
    assert.equal(result.events.length, 1);
    assert.equal(result.events[0].sessionId, SESSION_ID);
    assert.equal(result.events[0].cwd, CWD);
    assert.deepEqual(result.coverage, {
      sessions: 1,
      assistantMessages: 1,
      requests: 1,
      missingUsage: 0,
      skipped: 0,
    });
  } finally {
    cleanup();
  }
});

test('codearts normalizes recorded usage with cache and reasoning as subsets', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir } = setupSession(dir, [record({ input: 10082, output: 79, cache: 8832, reasoning: 21 })]);
    const result = await codeartsAdapter.readIncremental({}, { sessionsDir }, await codeartsAdapter.discover({ sessionsDir }));
    const event = codeartsAdapter.normalize(result.events[0]);

    assert.equal(event.source, 'codearts');
    assert.equal(event.event_id, 'msg-1');
    assert.equal(event.session_id, SESSION_ID);
    assert.equal(event.project_key, PROJECT_KEY);
    assert.equal(event.project_path, CWD);
    assert.equal(event.agent_role, 'CLI Agent');
    assert.equal(event.model_raw, 'glm-5.3-flash');
    assert.equal(event.model_display, 'glm-5.3-flash');
    assert.equal(event.provider, 'inferhub-provider');
    assert.equal(event.ts_utc, '2026-11-24T13:30:53.206Z');
    assert.equal(event.input_tokens, 10082);
    assert.equal(event.cache_read_tokens, 8832);
    assert.equal(event.cache_write_tokens, null);
    assert.equal(event.output_tokens, 79);
    assert.equal(event.reasoning_tokens, 21);
    assert.equal(event.total_tokens, 10161);
    assert.equal(event.token_quality, 'recorded');
    assert.equal(event.timing_quality, 'unknown');
    assert.equal(event.duration_ms, null);
    assert.equal(event.ttft_ms, null);
    assert.equal(event.credits, null);
    assert.equal(event.status, 'completed');
    assert.equal(event.stop_reason, 'tool_calls');
    assert.equal(event.raw_ref, `${REL}:1`);
  } finally {
    cleanup();
  }
});

test('codearts parser skips non-assistant rows and reports missing usage and malformed rows', () => {
  const parsed = parseCodeArtsLines([
    record({ role: 'User', usage: false }),
    record({ id: 'msg-no-usage', usage: false }),
    '{bad json',
    record({ id: 'msg-negative', input: -1 }),
    record({ id: 'msg-ok' }),
  ].join('\n'));
  assert.equal(parsed.events.length, 1);
  assert.equal(parsed.events[0].messageId, 'msg-ok');
  assert.equal(parsed.badLines, 2);
  assert.equal(parsed.skipped, 2);
  assert.equal(parsed.assistantMessages, 3);
  assert.equal(parsed.missingUsage, 1);
  assert.equal(parsed.lineNo, 5);
});

test('codearts always recomputes total from input and output', () => {
  const raw = {
    messageId: 'msg-total',
    sessionId: SESSION_ID,
    relPath: REL,
    lineNo: 1,
    input: 10,
    output: 4,
    cacheRead: 8,
    reasoning: 3,
    model: 'glm-5.3-flash',
    endedAt: '2026-11-24T13:30:53.206Z',
    finishReason: 'stop',
  };
  assert.equal(normalizeCodeArts(raw).total_tokens, 14);
});

test('codearts incremental tail retries a torn line and then becomes idempotent', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir, full } = setupSession(dir, [record()]);
    const sourceConfig = { sessionsDir };
    const first = await codeartsAdapter.readIncremental({}, sourceConfig, await codeartsAdapter.discover(sourceConfig));
    assert.equal(first.events.length, 1);

    const secondRecord = record({ id: 'msg-2', timestamp: '2026-11-24T13:31:04.947971200Z' });
    writeFileSync(full, secondRecord, { flag: 'a' });
    const torn = await codeartsAdapter.readIncremental(first.cursor, sourceConfig, await codeartsAdapter.discover(sourceConfig));
    assert.equal(torn.events.length, 0);
    assert.ok(torn.cursor.files[REL].offset < torn.cursor.files[REL].size);

    writeFileSync(full, '\n', { flag: 'a' });
    const second = await codeartsAdapter.readIncremental(torn.cursor, sourceConfig, await codeartsAdapter.discover(sourceConfig));
    assert.equal(second.events.length, 1);
    assert.equal(second.events[0].messageId, 'msg-2');
    assert.equal(second.events[0].sessionId, SESSION_ID);
    assert.equal(second.events[0].cwd, CWD);

    const third = await codeartsAdapter.readIncremental(second.cursor, sourceConfig, await codeartsAdapter.discover(sourceConfig));
    assert.equal(third.events.length, 0);
    assert.equal(third.bytesRead, 0);
  } finally {
    cleanup();
  }
});

test('codearts reloads session identity when an empty rotated file later receives a record', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir, full } = setupSession(dir, [record()]);
    const sourceConfig = { sessionsDir };
    const first = await codeartsAdapter.readIncremental({}, sourceConfig, await codeartsAdapter.discover(sourceConfig));
    truncateSync(full, 0);
    const emptied = await codeartsAdapter.readIncremental(first.cursor, sourceConfig, await codeartsAdapter.discover(sourceConfig));
    assert.deepEqual(emptied.rotatedFiles, [REL]);

    writeFileSync(full, `${record({ id: 'msg-after-empty' })}\n`, 'utf8');
    const appended = await codeartsAdapter.readIncremental(emptied.cursor, sourceConfig, await codeartsAdapter.discover(sourceConfig));
    assert.equal(appended.events.length, 1);
    assert.equal(appended.events[0].sessionId, SESSION_ID);
    assert.equal(appended.events[0].cwd, CWD);
  } finally {
    cleanup();
  }
});

test('codearts falls back to the session directory name when meta.json is absent', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir } = setupSession(dir, [record()], { withMeta: false });
    const result = await codeartsAdapter.readIncremental({}, { sessionsDir }, await codeartsAdapter.discover({ sessionsDir }));
    assert.equal(result.events[0].sessionId, SESSION_ID);
    assert.equal(result.events[0].cwd, null);
    assert.equal(codeartsAdapter.normalize(result.events[0]).project_key, null);
  } finally {
    cleanup();
  }
});

test('D25 codearts keeps the old cursor when a rotated file cannot be opened', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir, full } = setupSession(dir, [record()]);
    const config = { sessionsDir };
    const first = await codeartsAdapter.readIncremental({}, config, await codeartsAdapter.discover(config));
    truncateSync(full, 0);
    const discovery = await codeartsAdapter.discover(config);
    const { unlinkSync } = await import('node:fs');
    unlinkSync(full);

    const failed = await codeartsAdapter.readIncremental(first.cursor, config, discovery);
    assert.deepEqual(failed.rotatedFiles, []);
    assert.deepEqual(failed.cursor.files[REL], first.cursor.files[REL]);
    assert.equal(failed.errors.length, 1);
  } finally {
    cleanup();
  }
});

test('codearts rotation rescans from zero and reports the file', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir, full } = setupSession(dir, [record()]);
    const sourceConfig = { sessionsDir };
    const first = await codeartsAdapter.readIncremental({}, sourceConfig, await codeartsAdapter.discover(sourceConfig));
    truncateSync(full, 20);
    const rotated = await codeartsAdapter.readIncremental(first.cursor, sourceConfig, await codeartsAdapter.discover(sourceConfig));
    assert.deepEqual(rotated.rotatedFiles, [REL]);
    assert.equal(rotated.cursor.files[REL].offset, 0);
    assert.equal(rotated.cursor.files[REL].lines, 0);
  } finally {
    cleanup();
  }
});

test('codearts detects a same-path replacement that grows beyond the old offset', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const firstRecord = record({ id: 'msg-shared-head', text: 'x'.repeat(600) });
    const { sessionsDir, full } = setupSession(dir, [firstRecord, record({ id: 'msg-old-2' })]);
    const sourceConfig = { sessionsDir };
    const first = await codeartsAdapter.readIncremental({}, sourceConfig, await codeartsAdapter.discover(sourceConfig));
    writeFileSync(full, `${firstRecord}\n${record({ id: 'msg-new-2' })}\n${record({ id: 'msg-new-3' })}\n`, 'utf8');
    const rotated = await codeartsAdapter.readIncremental(first.cursor, sourceConfig, await codeartsAdapter.discover(sourceConfig));
    assert.deepEqual(rotated.rotatedFiles, [REL]);
    assert.deepEqual(rotated.events.map((event) => event.messageId), ['msg-shared-head', 'msg-new-2', 'msg-new-3']);
    assert.equal(rotated.cursor.files[REL].offset, rotated.cursor.files[REL].size);
  } finally {
    cleanup();
  }
});

test('codearts does not carry prompt or thinking text into normalized events', () => {
  const parsed = parseCodeArtsLines(`${record()}\n`);
  const serialized = JSON.stringify(parsed.events.map((raw) => normalizeCodeArts({ ...raw, sessionId: SESSION_ID, cwd: CWD, relPath: REL })));
  assert.ok(!serialized.includes('codearts-secret-prompt'));
  assert.ok(!serialized.includes('codearts-secret-thinking'));
  assert.ok(!serialized.includes('content'));
});

test('codearts events survive the store round trip and normalize tool_calls', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  try {
    const { sessionsDir } = setupSession(dir, [record()]);
    const result = await codeartsAdapter.readIncremental({}, { sessionsDir }, await codeartsAdapter.discover({ sessionsDir }));
    const db = openDatabase(dbPath);
    try {
      assert.equal(insertEvents(db, result.events.map((raw) => codeartsAdapter.normalize(raw))).inserted, 1);
      const row = db.prepare("SELECT event_id, input_tokens, output_tokens, cache_read_tokens, reasoning_tokens, total_tokens, token_quality, timing_quality, status, stop_reason, ts_local_day FROM usage_event WHERE source='codearts'").get();
      assert.equal(row.event_id, 'msg-1');
      assert.equal(row.input_tokens, 8863);
      assert.equal(row.output_tokens, 276);
      assert.equal(row.cache_read_tokens, 0);
      assert.equal(row.reasoning_tokens, 166);
      assert.equal(row.total_tokens, 9139);
      assert.equal(row.token_quality, 'recorded');
      assert.equal(row.timing_quality, 'unknown');
      assert.equal(row.status, 'completed');
      assert.equal(row.stop_reason, 'tool_use');
      assert.equal(row.ts_local_day, '2026-11-24');
    } finally {
      closeDatabase(db);
    }
  } finally {
    cleanup();
  }
});

test('codearts is registered and enabled by default at the real session root', async () => {
  const { listAdapters } = await import('../src/adapters/index.mjs');
  assert.ok(listAdapters().includes('codearts'));
  const source = defaultConfig().sources.codearts;
  assert.equal(source.enabled, true);
  assert.equal(source.sessionsDir, join(homedir(), '.codearts', 'kernel', 'sessions'));
});
