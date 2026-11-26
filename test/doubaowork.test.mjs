import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { defaultDoubaoWorkSessionsDir, doubaoWorkAdapter, doubaoworkAdapter } from '../src/adapters/doubaowork.mjs';
import { estimateTokens, extractText } from '../src/qoder/estimate.mjs';
import { makeTempHome } from './helpers.mjs';

const SESSION_ID = 'session-1';
const AGENT_ID = 'agent-1';
const REL = `${SESSION_ID}/agents/${AGENT_ID}/system/trajectory.jsonl`;
const CREATED = '2026-11-26T08:09:10.123Z';
const USER_SECRET = 'doubao-user-secret-prompt';
const TOOL_SECRET = 'doubao-tool-secret-argument';
const RESULT_SECRET = 'doubao-tool-secret-result';

function jsonl(records) {
  return `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
}

function setupSession(dir, { assignment = true, records = [] } = {}) {
  const sessionsDir = join(dir, '.sessions');
  const systemDir = join(sessionsDir, SESSION_ID, 'agents', AGENT_ID, 'system');
  mkdirSync(systemDir, { recursive: true });
  const file = join(systemDir, 'trajectory.jsonl');
  writeFileSync(file, jsonl(records), 'utf8');
  if (assignment) {
    writeFileSync(join(systemDir, 'assignment.md'), [
      '# Assignment',
      `- Agent ID: ${AGENT_ID}`,
      '- Role: subagent',
      `- Created: ${CREATED}`,
      '',
      `assignment body must stay private: ${USER_SECRET}`,
    ].join('\n'), 'utf8');
  }
  return { sessionsDir, file, systemDir };
}

function sampleRecords() {
  return [
    { role: 'user', content: [{ type: 'text', text: 'hello' }, { type: 'text', text: '世界' }] },
    {
      role: 'assistant',
      content: [{ type: 'text', text: 'answer' }],
      tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'Bash', arguments: { command: TOOL_SECRET } } }],
    },
    { role: 'tool', content: [{ type: 'tool_result', content: [{ type: 'text', text: RESULT_SECRET }] }] },
    { role: 'assistant', content: 'done' },
  ];
}

function expectedAggregate(records) {
  const aggregate = {
    records_total: 0,
    user_records: 0,
    assistant_records: 0,
    tool_records: 0,
    visible_user_tokens: 0,
    visible_assistant_output_tokens: 0,
    visible_tool_result_tokens: 0,
    visible_input_replay_tokens: 0,
    visible_total_replay_tokens: 0,
    context: 0,
  };
  for (const record of records) {
    aggregate.records_total += 1;
    if (record.role === 'user' || record.role === 'tool') {
      const tokens = estimateTokens(extractText(record.content));
      aggregate.context += tokens;
      if (record.role === 'user') {
        aggregate.user_records += 1;
        aggregate.visible_user_tokens += tokens;
      } else {
        aggregate.tool_records += 1;
        aggregate.visible_tool_result_tokens += tokens;
      }
      continue;
    }
    const calls = JSON.stringify(record.tool_calls ?? []);
    const output = estimateTokens(`${extractText(record.content)}\n${calls}`);
    aggregate.assistant_records += 1;
    aggregate.visible_input_replay_tokens += aggregate.context;
    aggregate.visible_assistant_output_tokens += output;
    aggregate.context += output;
  }
  aggregate.visible_total_replay_tokens = aggregate.visible_input_replay_tokens + aggregate.visible_assistant_output_tokens;
  return aggregate;
}

function assertNoPrivateData(value) {
  const serialized = JSON.stringify(value);
  for (const secret of [USER_SECRET, TOOL_SECRET, RESULT_SECRET, 'assignment body must stay private']) {
    assert.ok(!serialized.includes(secret), `private text leaked: ${secret}`);
  }
  const forbidden = new Set(['content', 'tool_calls', 'arguments', 'prompt']);
  const visit = (item) => {
    if (!item || typeof item !== 'object') return;
    for (const [key, child] of Object.entries(item)) {
      assert.ok(!forbidden.has(key), `private field leaked: ${key}`);
      visit(child);
    }
  };
  visit(value);
}

test('doubaowork adapter declares the activity-only protocol and default sessions root', () => {
  assert.equal(doubaoworkAdapter, doubaoWorkAdapter, 'registry and brand-cased exports share one adapter');
  assert.equal(doubaoWorkAdapter.id, 'doubaowork');
  assert.equal(doubaoWorkAdapter.chunked, true);
  assert.equal(doubaoWorkAdapter.label, '豆包工作 · 转录粗估');
  assert.equal(doubaoWorkAdapter.normalize({ source: 'doubaowork' }), null, 'activity must never become usage_event');

  const previous = process.env.LOCALAPPDATA;
  try {
    process.env.LOCALAPPDATA = 'C:\\Users\\tester\\AppData\\Local';
    assert.equal(
      defaultDoubaoWorkSessionsDir(),
      join('C:\\Users\\tester\\AppData\\Local', 'DoubaoWork', 'User Data', 'Default', '.doubaowork', 'agent_mode', 'workspace', '.sessions'),
    );
    delete process.env.LOCALAPPDATA;
    assert.equal(defaultDoubaoWorkSessionsDir(), null);
  } finally {
    if (previous === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previous;
  }
});

test('initial read estimates visible replay and emits one metadata-only activity row', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const records = sampleRecords();
    const { sessionsDir, file } = setupSession(dir, { records });
    const before = statSync(file);
    const config = { sessionsDir };
    const discovery = await doubaoWorkAdapter.discover(config);
    assert.equal(discovery.available, true);
    assert.equal(discovery.files.length, 1);
    assert.equal(discovery.files[0].relPath, REL);

    const result = await doubaoWorkAdapter.readIncremental({}, config, discovery);
    const expected = expectedAggregate(records);
    assert.deepEqual(result.events, []);
    assert.equal(result.activity.length, 1);
    const row = result.activity[0];
    assert.deepEqual(row, {
      source: 'doubaowork',
      session_id: SESSION_ID,
      agent_id: AGENT_ID,
      agent_role: 'subagent',
      started_at: null,
      records_total: expected.records_total,
      user_records: expected.user_records,
      assistant_records: expected.assistant_records,
      tool_records: expected.tool_records,
      visible_user_tokens: expected.visible_user_tokens,
      visible_assistant_output_tokens: expected.visible_assistant_output_tokens,
      visible_tool_result_tokens: expected.visible_tool_result_tokens,
      visible_input_replay_tokens: expected.visible_input_replay_tokens,
      visible_total_replay_tokens: expected.visible_total_replay_tokens,
      token_quality: 'estimated',
      calibration_status: 'uncalibrated',
      estimate_method: 'doubao-visible-replay-v1',
      raw_ref: `${REL}:activity`,
      file_size: before.size,
      file_mtime_ms: before.mtimeMs,
    });
    assert.equal(row.visible_total_replay_tokens, row.visible_input_replay_tokens + row.visible_assistant_output_tokens);
    assert.deepEqual(doubaoWorkAdapter.normalizeActivity(row), row);

    const cursorFile = result.cursor.files[REL];
    assert.equal(cursorFile.offset, before.size);
    assert.equal(cursorFile.size, before.size);
    assert.equal(cursorFile.mtimeMs, before.mtimeMs);
    assert.equal(cursorFile.partial, 0);
    assert.deepEqual(cursorFile.aggregate, expected);
    assert.equal(result.filesScanned, 1);
    assert.equal(result.bytesRead, before.size);
    assert.equal(result.badLines, 0);
    assert.equal(result.rebuild, false);
    assert.deepEqual(result.rotatedFiles, []);
    assert.deepEqual(result.scannedFiles, [REL]);
    assert.ok(result.coverage);
    assertNoPrivateData(result);

    const after = statSync(file);
    assert.equal(after.size, before.size);
    assert.equal(after.mtimeMs, before.mtimeMs, 'source is read-only');
  } finally {
    cleanup();
  }
});

test('main agent creation time governs every agent in the same session', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir } = setupSession(dir, { records: [{ role: 'assistant', content: 'sub' }] });
    const mainCreated = '2026-09-29T01:02:03.000Z';
    const mainSystem = join(sessionsDir, SESSION_ID, 'agents', 'agent-main', 'system');
    mkdirSync(mainSystem, { recursive: true });
    writeFileSync(join(mainSystem, 'assignment.md'), `# Assignment\n- Agent ID: agent-main\n- Role: main\n- Created: ${mainCreated}\n`, 'utf8');
    writeFileSync(join(mainSystem, 'trajectory.jsonl'), jsonl([{ role: 'user', content: 'main' }]), 'utf8');
    const config = { sessionsDir };
    const result = await doubaoWorkAdapter.readIncremental({}, config, await doubaoWorkAdapter.discover(config));
    assert.equal(result.activity.length, 2);
    assert.ok(result.activity.every((row) => row.started_at === mainCreated));
  } finally {
    cleanup();
  }
});

test('incremental append parses only complete new lines and retries a half line without caching its body', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const initial = sampleRecords().slice(0, 2);
    const { sessionsDir, file } = setupSession(dir, { records: initial });
    const config = { sessionsDir };
    const first = await doubaoWorkAdapter.readIncremental({}, config, await doubaoWorkAdapter.discover(config));
    const firstOffset = first.cursor.files[REL].offset;

    const tool = sampleRecords()[2];
    const assistantLine = JSON.stringify({ role: 'assistant', content: USER_SECRET });
    const cut = Math.floor(assistantLine.length / 2);
    const half = assistantLine.slice(0, cut);
    appendFileSync(file, `${JSON.stringify(tool)}\n${half}`, 'utf8');

    const partial = await doubaoWorkAdapter.readIncremental(JSON.parse(JSON.stringify(first.cursor)), config, await doubaoWorkAdapter.discover(config));
    assert.equal(partial.activity.length, 1);
    assert.equal(partial.activity[0].records_total, 3);
    assert.equal(partial.activity[0].assistant_records, 1);
    assert.equal(partial.cursor.files[REL].offset, firstOffset + Buffer.byteLength(`${JSON.stringify(tool)}\n`, 'utf8'));
    assert.equal(partial.cursor.files[REL].partial, Buffer.byteLength(half, 'utf8'));
    assert.ok(partial.cursor.files[REL].offset < partial.cursor.files[REL].size);
    assertNoPrivateData(partial);

    const tail = `${assistantLine.slice(cut)}\n`;
    appendFileSync(file, tail, 'utf8');
    const completed = await doubaoWorkAdapter.readIncremental(partial.cursor, config, await doubaoWorkAdapter.discover(config));
    assert.equal(completed.activity.length, 1);
    assert.equal(completed.activity[0].records_total, 4);
    assert.equal(completed.activity[0].assistant_records, 2);
    assert.equal(completed.cursor.files[REL].partial, 0);
    assert.equal(completed.cursor.files[REL].offset, statSync(file).size);
    assert.equal(completed.bytesRead, Buffer.byteLength(`${half}${tail}`, 'utf8'));

    const whole = await doubaoWorkAdapter.readIncremental({}, config, await doubaoWorkAdapter.discover(config));
    assert.deepEqual(completed.activity[0], whole.activity[0], 'increment aggregate equals a whole-file read');
    assert.deepEqual(completed.cursor.files[REL].aggregate, whole.cursor.files[REL].aggregate);

    const unchanged = await doubaoWorkAdapter.readIncremental(completed.cursor, config, await doubaoWorkAdapter.discover(config));
    assert.deepEqual(unchanged.activity, []);
    assert.equal(unchanged.bytesRead, 0);
    assertNoPrivateData(unchanged);
  } finally {
    cleanup();
  }
});

test('a file containing only a torn first line emits a zero-record row and keeps numeric partial state', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir, file } = setupSession(dir);
    const half = `{"role":"user","content":"${USER_SECRET}`;
    writeFileSync(file, half, 'utf8');
    const config = { sessionsDir };
    const result = await doubaoWorkAdapter.readIncremental({}, config, await doubaoWorkAdapter.discover(config));
    assert.equal(result.activity.length, 1);
    assert.equal(result.activity[0].records_total, 0);
    assert.equal(result.activity[0].file_size, Buffer.byteLength(half));
    assert.equal(result.cursor.files[REL].offset, 0);
    assert.equal(result.cursor.files[REL].partial, Buffer.byteLength(half));
    assert.equal(result.badLines, 0, 'an incomplete line is not malformed yet');
    assertNoPrivateData(result);

    appendFileSync(file, '"}\n', 'utf8');
    const completed = await doubaoWorkAdapter.readIncremental(result.cursor, config, await doubaoWorkAdapter.discover(config));
    assert.equal(completed.activity[0].records_total, 1);
    assert.equal(completed.activity[0].user_records, 1);
    assert.equal(completed.cursor.files[REL].partial, 0);
  } finally {
    cleanup();
  }
});

test('shrink and same-size replacement recalculate the whole file and report rotation', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir, file } = setupSession(dir, { records: sampleRecords() });
    const config = { sessionsDir };
    const first = await doubaoWorkAdapter.readIncremental({}, config, await doubaoWorkAdapter.discover(config));
    const oldTime = new Date(first.cursor.files[REL].mtimeMs);

    const replacement = [{ role: 'user', content: 'new' }];
    writeFileSync(file, jsonl(replacement), 'utf8');
    utimesSync(file, new Date(oldTime.getTime() + 2000), new Date(oldTime.getTime() + 2000));
    const shrunk = await doubaoWorkAdapter.readIncremental(first.cursor, config, await doubaoWorkAdapter.discover(config));
    assert.deepEqual(shrunk.rotatedFiles, [REL]);
    assert.equal(shrunk.rebuild, false);
    assert.equal(shrunk.activity.length, 1);
    assert.equal(shrunk.activity[0].records_total, 1);
    assert.equal(shrunk.activity[0].assistant_records, 0);
    assert.equal(shrunk.bytesRead, statSync(file).size);
    assert.deepEqual(shrunk.cursor.files[REL].aggregate, expectedAggregate(replacement));

    const sameSizeA = jsonl([{ role: 'user', content: 'aaaa' }]);
    const sameSizeB = jsonl([{ role: 'user', content: 'bbbb' }]);
    assert.equal(Buffer.byteLength(sameSizeA), Buffer.byteLength(sameSizeB));
    writeFileSync(file, sameSizeA, 'utf8');
    const base = await doubaoWorkAdapter.readIncremental({}, config, await doubaoWorkAdapter.discover(config));
    writeFileSync(file, sameSizeB, 'utf8');
    utimesSync(file, new Date(base.cursor.files[REL].mtimeMs + 2000), new Date(base.cursor.files[REL].mtimeMs + 2000));
    const replaced = await doubaoWorkAdapter.readIncremental(base.cursor, config, await doubaoWorkAdapter.discover(config));
    assert.deepEqual(replaced.rotatedFiles, [REL]);
    assert.equal(replaced.activity.length, 1);
    assert.equal(replaced.bytesRead, Buffer.byteLength(sameSizeB));
    assert.equal(replaced.cursor.files[REL].offset, Buffer.byteLength(sameSizeB));
    assertNoPrivateData(replaced);
  } finally {
    cleanup();
  }
});

test('parserVersion changes trigger a full rebuild with stable activity identity', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const records = sampleRecords();
    const { sessionsDir, file } = setupSession(dir, { records });
    const config = { sessionsDir };
    const first = await doubaoWorkAdapter.readIncremental({}, config, await doubaoWorkAdapter.discover(config));
    appendFileSync(file, jsonl([{ role: 'tool', content: RESULT_SECRET }]), 'utf8');
    const second = await doubaoWorkAdapter.readIncremental(first.cursor, config, await doubaoWorkAdapter.discover(config));
    assert.equal(second.activity[0].records_total, 5);

    const rebuilt = await doubaoWorkAdapter.readIncremental({ ...second.cursor, parserVersion: 0 }, config, await doubaoWorkAdapter.discover(config));
    assert.equal(rebuilt.rebuild, true);
    assert.deepEqual(rebuilt.scannedFiles, [REL]);
    assert.deepEqual(rebuilt.rotatedFiles, []);
    assert.equal(rebuilt.activity.length, 1);
    assert.equal(rebuilt.activity[0].records_total, 5);
    assert.equal(rebuilt.activity[0].raw_ref, first.activity[0].raw_ref);
    assert.equal(rebuilt.bytesRead, statSync(file).size);
    assert.equal(rebuilt.cursor.parserVersion, 1);
    assert.deepEqual(rebuilt.cursor.files[REL].aggregate, expectedAggregate([...records, { role: 'tool', content: RESULT_SECRET }]));

    const noVersion = await doubaoWorkAdapter.readIncremental({ files: rebuilt.cursor.files }, config, await doubaoWorkAdapter.discover(config));
    assert.equal(noVersion.rebuild, true, 'legacy file cursors without parserVersion are rebuilt');
    assertNoPrivateData(rebuilt);
  } finally {
    cleanup();
  }
});

test('discovery errors keep a rebuild pending instead of advancing parserVersion', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir } = setupSession(dir, { records: [{ role: 'user', content: 'valid' }] });
    const config = { sessionsDir };
    const discovery = await doubaoWorkAdapter.discover(config);
    const result = await doubaoWorkAdapter.readIncremental({ parserVersion: 0, files: {} }, { ...config, forceRebuild: true }, { ...discovery, errors: ['scan incomplete'] });
    assert.equal(result.rebuild, true);
    assert.equal(result.cursor.pendingRebuild, true);
    assert.equal(result.cursor.parserVersion, 0);
    assert.equal(result.coverage.complete, false);
  } finally {
    cleanup();
  }
});

test('malformed complete lines are counted once without aborting valid activity records', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir, file } = setupSession(dir);
    writeFileSync(file, [
      JSON.stringify({ role: 'user', content: 'valid' }),
      '{bad json',
      'null',
      JSON.stringify({ role: 'system', content: 'unknown role' }),
      '',
    ].join('\n'), 'utf8');
    const config = { sessionsDir };
    const result = await doubaoWorkAdapter.readIncremental({}, config, await doubaoWorkAdapter.discover(config));
    assert.equal(result.badLines, 3);
    assert.equal(result.activity[0].records_total, 1);
    assert.equal(result.activity[0].user_records, 1);
    assert.equal(result.cursor.files[REL].offset, statSync(file).size);

    const unchanged = await doubaoWorkAdapter.readIncremental(result.cursor, config, await doubaoWorkAdapter.discover(config));
    assert.equal(unchanged.badLines, 0);
    assert.deepEqual(unchanged.activity, []);
  } finally {
    cleanup();
  }
});

test('missing assignment leaves role and start time null and discovery stays deterministic', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir } = setupSession(dir, { assignment: false, records: [{ role: 'assistant', content: 'ok' }] });
    const otherFile = join(sessionsDir, 'session-0', 'agents', 'agent-0', 'system', 'trajectory.jsonl');
    mkdirSync(dirname(otherFile), { recursive: true });
    writeFileSync(otherFile, jsonl([{ role: 'user', content: 'first' }]), 'utf8');
    writeFileSync(join(sessionsDir, 'unrelated.txt'), 'ignored', 'utf8');

    const config = { sessionsDir };
    const discovery = await doubaoWorkAdapter.discover(config);
    assert.deepEqual(discovery.files.map((entry) => entry.relPath), [
      'session-0/agents/agent-0/system/trajectory.jsonl',
      REL,
    ]);
    const result = await doubaoWorkAdapter.readIncremental({}, config, discovery);
    assert.equal(result.activity.length, 2);
    const row = result.activity.find((entry) => entry.session_id === SESSION_ID);
    assert.equal(row.agent_role, null);
    assert.equal(row.started_at, null);
    assert.equal(result.filesScanned, 2);
    assert.equal(readFileSync(join(sessionsDir, 'unrelated.txt'), 'utf8'), 'ignored');
  } finally {
    cleanup();
  }
});

test('cursor and activity output never contain transcript or tool payload fields', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir } = setupSession(dir, { records: sampleRecords() });
    const result = await doubaoWorkAdapter.readIncremental({}, { sessionsDir }, await doubaoWorkAdapter.discover({ sessionsDir }));
    assertNoPrivateData(result);
    assertNoPrivateData(JSON.parse(JSON.stringify(result.cursor)));
    assertNoPrivateData(result.activity);
    assert.equal(Object.hasOwn(result.cursor.files[REL], 'content'), false);
    assert.equal(Object.hasOwn(result.cursor.files[REL], 'tool_calls'), false);
    assert.equal(Object.hasOwn(result.cursor.files[REL], 'arguments'), false);
    assert.equal(Object.hasOwn(result.cursor.files[REL], 'prompt'), false);
  } finally {
    cleanup();
  }
});
