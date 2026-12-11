import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { claudeCodeAdapter, normalizeClaudeCode, parseClaudeLines } from '../src/adapters/claude-code.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { makeTempHome } from './helpers.mjs';

const SESSION_ID = '8f6b8f6a-4d4c-4f4f-9d0e-5a3d2b1c0e9f';
const CWD = 'C:\\Users\\developer\\Documents\\demo';
const PROJECT_KEY = 'C--Users-developer-Documents-demo';
const REL = `C--Users-developer-Documents-demo/${SESSION_ID}.jsonl`;

function user({ text = 'hello', ts = '2026-12-11T08:10:26.000Z' } = {}) {
  return {
    type: 'user',
    sessionId: SESSION_ID,
    cwd: CWD,
    timestamp: ts,
    message: { role: 'user', content: text },
  };
}

function assistant({
  id = 'msg_01A',
  requestId = 'req_01A',
  model = 'claude-sonnet-4-5-20250929',
  ts = '2026-12-11T08:10:30.215Z',
  input = 3,
  cacheRead = 0,
  cacheWrite = 18860,
  output = 42,
  sidechain = false,
  stopReason = 'end_turn',
} = {}) {
  return {
    type: 'assistant',
    sessionId: SESSION_ID,
    cwd: CWD,
    isSidechain: sidechain,
    requestId,
    timestamp: ts,
    message: {
      id,
      model,
      role: 'assistant',
      content: [{ type: 'text', text: '这段正文不应入库' }],
      stop_reason: stopReason,
      usage: {
        input_tokens: input,
        cache_creation_input_tokens: cacheWrite,
        cache_read_input_tokens: cacheRead,
        output_tokens: output,
        output_tokens_details: { thinking_tokens: 7 },
      },
    },
  };
}

function setup(dir, rows, rel = REL) {
  const projectsDir = join(dir, 'claude', 'projects');
  const full = join(projectsDir, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
  return { projectsDir, full };
}

test('claude-code discover walks project transcripts recursively', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { projectsDir } = setup(dir, [user(), assistant()]);
    const discovery = await claudeCodeAdapter.discover({ projectsDir });
    assert.equal(discovery.available, true);
    assert.equal(discovery.files.length, 1);
    assert.equal(discovery.files[0].relPath, REL);
  } finally {
    cleanup();
  }
});

test('claude-code folds cache into input and keeps timing unknown', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { projectsDir } = setup(dir, [user(), assistant({ input: 3, cacheRead: 100, cacheWrite: 18860, output: 42 })]);
    const config = { projectsDir };
    const result = await claudeCodeAdapter.readIncremental({}, config, await claudeCodeAdapter.discover(config));
    assert.equal(result.events.length, 1);

    const event = claudeCodeAdapter.normalize(result.events[0]);
    assert.equal(event.source, 'claude-code');
    assert.equal(event.event_id, 'msg_01A');
    assert.equal(event.session_id, SESSION_ID);
    assert.equal(event.project_key, PROJECT_KEY);
    assert.equal(event.project_path, CWD);
    assert.equal(event.model_display, 'claude-sonnet-4-5-20250929');
    assert.equal(event.agent_role, 'main');
    assert.equal(event.input_tokens, 3 + 100 + 18860, 'cache is a subset of input');
    assert.equal(event.cache_read_tokens, 100);
    assert.equal(event.cache_write_tokens, 18860);
    assert.equal(event.output_tokens, 42);
    assert.equal(event.reasoning_tokens, 7, 'thinking tokens stay visible in their own column');
    assert.equal(event.total_tokens, 18963 + 42);
    assert.equal(event.token_quality, 'recorded');
    assert.equal(event.timing_quality, 'unknown');
    assert.equal(event.ttft_ms, null);
    assert.equal(event.duration_ms, null);
    assert.equal(event.status, 'completed');
    assert.equal(event.stop_reason, 'end_turn');
    assert.equal(event.provider, null);
    assert.equal(event.raw_ref, `${REL}:2`);
  } finally {
    cleanup();
  }
});

test('claude-code counts one response once even when the transcript splits it into blocks', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    // The same message.id appears on thinking/text/tool_use records with the
    // same usage; only the first one is a request.
    const { projectsDir } = setup(dir, [
      user(),
      assistant({ id: 'msg_shared' }),
      assistant({ id: 'msg_shared' }),
      assistant({ id: 'msg_shared' }),
      assistant({ id: 'msg_next', ts: '2026-12-11T08:10:40.000Z' }),
    ]);
    const config = { projectsDir };
    const result = await claudeCodeAdapter.readIncremental({}, config, await claudeCodeAdapter.discover(config));
    assert.equal(result.events.length, 2);
    const ids = result.events.map((raw) => claudeCodeAdapter.normalize(raw).event_id);
    assert.deepEqual(ids, ['msg_shared', 'msg_next']);
  } finally {
    cleanup();
  }
});

test('claude-code marks sidechain rows as subagent', async () => {
  const parsed = parseClaudeLines([user(), assistant({ id: 'msg_side', sidechain: true })].map((row) => JSON.stringify(row)).join('\n'));
  const event = normalizeClaudeCode({ ...parsed.events[0], sessionId: SESSION_ID, cwd: CWD, relPath: REL });
  assert.equal(event.agent_role, 'subagent');
});

test('claude-code falls back to requestId and then to the file name', async () => {
  const noId = assistant({ requestId: 'req_only' });
  delete noId.message.id;
  const parsed = parseClaudeLines(JSON.stringify(noId));
  assert.equal(parsed.events[0].messageId, null);
  assert.equal(normalizeClaudeCode({ ...parsed.events[0], sessionId: SESSION_ID, cwd: CWD, relPath: REL }).event_id, 'req_only');

  const { dir, cleanup } = makeTempHome();
  try {
    const row = assistant({ requestId: null });
    delete row.message.id;
    delete row.requestId;
    const { projectsDir } = setup(dir, [row]);
    const config = { projectsDir };
    const result = await claudeCodeAdapter.readIncremental({}, config, await claudeCodeAdapter.discover(config));
    const event = claudeCodeAdapter.normalize(result.events[0]);
    assert.equal(event.session_id, SESSION_ID);
    assert.equal(event.event_id, `${SESSION_ID}:1`);
  } finally {
    cleanup();
  }
});

test('claude-code falls back to the transcript file name when the record has no session id', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const row = assistant();
    delete row.sessionId;
    const { projectsDir } = setup(dir, [row]);
    const config = { projectsDir };
    const result = await claudeCodeAdapter.readIncremental({}, config, await claudeCodeAdapter.discover(config));
    assert.equal(claudeCodeAdapter.normalize(result.events[0]).session_id, SESSION_ID);
  } finally {
    cleanup();
  }
});

test('claude-code counts bad lines and keeps their neighbours', () => {
  const noUsage = assistant();
  delete noUsage.message.usage;
  const parsed = parseClaudeLines(
    [JSON.stringify(user()), '{bad json', JSON.stringify(noUsage), JSON.stringify(assistant({ id: 'msg_ok' }))].join('\n'),
  );
  assert.equal(parsed.events.length, 1);
  assert.equal(parsed.events[0].messageId, 'msg_ok');
  assert.equal(parsed.badLines, 1);
  assert.equal(parsed.skipped, 2, 'the user record and the usage-less assistant record are skipped');
  assert.equal(parsed.lineNo, 4);
});

test('claude-code dedupes across chunks through the store unique key', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  try {
    const { projectsDir, full } = setup(dir, [user(), assistant({ id: 'msg_dup' })]);
    const config = { projectsDir };
    const first = await claudeCodeAdapter.readIncremental({}, config, await claudeCodeAdapter.discover(config));
    // A later block of the same response lands in a new chunk.
    writeFileSync(full, `${JSON.stringify(assistant({ id: 'msg_dup' }))}\n`, { flag: 'a' });
    const second = await claudeCodeAdapter.readIncremental(first.cursor, config, await claudeCodeAdapter.discover(config));
    assert.equal(second.events.length, 1, 'the adapter emits the repeated block');

    const db = openDatabase(dbPath);
    try {
      const events = [...first.events, ...second.events].map((raw) => claudeCodeAdapter.normalize(raw));
      assert.equal(insertEvents(db, events).inserted, 1, 'the unique key keeps one row');
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM usage_event WHERE source='claude-code'").get().n, 1);
    } finally {
      closeDatabase(db);
    }
  } finally {
    cleanup();
  }
});

test('claude-code never carries prompt text into the stored event', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { projectsDir } = setup(dir, [user({ text: 'claude-secret-prompt' }), assistant()]);
    const config = { projectsDir };
    const result = await claudeCodeAdapter.readIncremental({}, config, await claudeCodeAdapter.discover(config));
    const serialized = JSON.stringify(result.events.map((raw) => claudeCodeAdapter.normalize(raw)));
    assert.ok(!serialized.includes('claude-secret-prompt'));
    assert.ok(!serialized.includes('content'));
  } finally {
    cleanup();
  }
});

test('claude-code is registered as its own source', async () => {
  const { listAdapters } = await import('../src/adapters/index.mjs');
  assert.ok(listAdapters().includes('claude-code'));
});
