// A16: file adapter contract matrix.
//
// Every file adapter must survive the same nine situations. This is the safety
// net for any refactor of the read loop: it asserts observable behaviour
// (rows, cursor offset, replacement reporting, version fields), never the shape
// of the implementation.
//
// Two expectations are declared per source instead of assumed:
//   - `rotation`: how a replaced file is reported. `purge` = per-file
//     `rotatedFiles`; `rebuild` = the whole source is re-read. Both are legal;
//     what is illegal is reporting neither.
//   - `parserVersion`: minimax and codearts have no grammar-version contract at
//     all, so that scenario is skipped for them with a reason rather than
//     silently passing.
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, rmSync, truncateSync, writeFileSync } from 'node:fs';

import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { codeartsAdapter } from '../src/adapters/codearts.mjs';
import { claudeCodeAdapter } from '../src/adapters/claude-code.mjs';
import { codebuddyAdapter } from '../src/adapters/codebuddy.mjs';
import { codexAdapter } from '../src/adapters/codex.mjs';
import { doubaoWorkAdapter } from '../src/adapters/doubaowork.mjs';
import { minimaxAdapter } from '../src/adapters/minimax.mjs';
import { piAdapter } from '../src/adapters/pi.mjs';
import { qoderAdapter } from '../src/adapters/qoder.mjs';
import { raccoonAdapter } from '../src/adapters/raccoon.mjs';
import { stepcodeAdapter } from '../src/adapters/stepcode.mjs';
import { workbuddyAdapter } from '../src/adapters/workbuddy.mjs';
import { tempRoot } from '../scripts/temp-root.mjs';

const write = (path, text) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, 'utf8');
};
const jsonl = (rows) => `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;

const rowCount = (result) => (result.events?.length ?? 0) + (result.activity?.length ?? 0);
const usageRows = (result) => result.events?.length ?? 0;
const offsetOf = (result, relPath) => result.cursor?.files?.[relPath]?.offset;
const reportedReplacement = (result, relPath) => result.rebuild === true || (result.rotatedFiles ?? []).includes(relPath);
const errorMentions = (result, relPath) => (result.errors ?? []).some((error) => String(error).startsWith(relPath));

// --- fixtures ---------------------------------------------------------------
// One unit = exactly one new row. `half` is a single record without its
// trailing newline: the reader must leave it for the next tick.

const CB = (n) => `[2026/11/20 10:00:0${n}.000] [Info] [BaseAgent:craft] [req${n}]  notifyStepEnd, step: ${n}, requestId: req${n}, messageId: msg${n}, usage: {"inputTokens":100,"outputTokens":10,"totalTokens":110}\n`;
const WB = (n) => `[2026/11/18 21:17:2${n}.000] [Info] [pid=1] [ModelProvider]  [SseMonitor#x] qua.end: {"conversation_id":"c1","conversation_request_id":"r1","message_id":"m${n}","model":"hy4flash-free","prompt_tokens":"100","completion_tokens":"10","total_tokens":"110"}\n`;
const MM = (n, model = 'MiniMax-M3.1-Flash') => ({
  message_id: `msg-${n}`,
  turn_id: 'turn_1',
  message: {
    role: 'assistant',
    content: [{ type: 'text', text: 'x' }],
    api: 'anthropic-messages',
    provider: 'minimax',
    model,
    usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 },
    stopReason: 'endTurn',
    timestamp: 1788318810436 + n * 1000,
    responseId: `resp_${n}`,
  },
});
const CA = (n) => ({
  id: `msg-${n}`,
  role: 'Assistant',
  content: [{ type: 'text', text: 'x' }],
  timestamp: '2026-11-24T13:30:53.206Z',
  model_ref: { provider_id: 'inferhub-provider', model_id: 'glm-5.3-flash' },
  token_usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, reasoning_tokens: 0, cached_tokens: 0 },
  finish_reason: 'stop',
  synthetic: false,
  agent: 'CLI Agent',
});
const SC_SESSION = '01a23570-a22a-7dac-9d5c-9757efe91ad7';
const SC_HEADER = (cwd = 'C:\\w') => ({ type: 'session', version: 3, id: SC_SESSION, timestamp: '2026-12-02T06:28:23.722Z', cwd });
const SC = (n) => ({
  type: 'message',
  id: `c55cd3f${n}`,
  parentId: 'p',
  timestamp: `2026-12-02T06:28:${20 + n}.488Z`,
  message: {
    role: 'assistant',
    content: [{ type: 'text', text: 'x' }],
    api: 'openai-completions',
    provider: 'step-api',
    model: 'step-5',
    usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 110, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'toolUse',
    timestamp: 1796192904011 + n * 1000,
    responseId: `resp-${n}`,
  },
});
const PI_SESSION = '5d2c0a10-5e4e-4f6a-9c3b-2f0b0a7d9e11';
const PI_HEADER = (cwd = 'C:\\w') => ({ type: 'session', version: 3, id: PI_SESSION, timestamp: '2026-12-14T01:50:19.784Z', cwd });
const PI = (n) => ({
  type: 'message',
  id: `pi${n}`,
  parentId: 'p',
  timestamp: `2026-12-14T01:51:2${n}.000Z`,
  message: {
    role: 'assistant',
    content: [{ type: 'text', text: 'x' }],
    api: 'openai-completions',
    provider: 'pi-provider',
    model: 'pi-model',
    usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 110, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'stop',
    timestamp: 1796192904011 + n * 1000,
    responseId: `pi-resp-${n}`,
  },
});
const QD = (n) => [
  { type: 'user', uuid: `u${n}`, promptId: `p${n}`, timestamp: '2026-11-18T10:00:00.000Z', message: { content: 'hello' } },
  { type: 'assistant', uuid: `a${n}`, parentUuid: null, timestamp: '2026-11-18T10:00:03.000Z', message: { model: 'qfmodel', content: [{ type: 'text', text: 'answer' }], usage: { credits: 0.5 }, stop_reason: 'stop' } },
];
const RC_HEADER = [
  { type: 'session', version: 1, id: 'sess-1', createdAt: 1_700_000_000_000, cwd: 'D:\\work\\alpha' },
  { type: 'turn/start', seq: 0, time: 1_700_000_000_000, data: { turn: 1 } },
];
const RC_STEP = (n) => {
  const t0 = 1_700_000_000_000 + n * 10_000;
  return [
    { type: 'step/start', seq: n * 10, time: t0, data: { turn: 1, step: n } },
    { type: 'request/header', seq: n * 10 + 1, time: t0 + 10, data: { turn: 1, step: n, header: { config: { provider: 'openai', model: 'sn-qwen4-max-p' } } } },
    { type: 'assistant/message', seq: n * 10 + 2, time: t0 + 4000, data: { turn: 1, step: n, modelRound: 1, message: { role: 'assistant', content: 'hi', usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } } } },
    { type: 'step/end', seq: n * 10 + 3, time: t0 + 4200, data: { turn: 1, step: n } },
  ];
};
const DB = (role, text) => ({ role, content: [{ type: 'text', text }] });
const CODEX_SESSION = '01a26427-4709-70d2-837a-5df9018442d8';
const CODEX_TURN = '01a26427-489f-7b71-9efb-7389dc36b535';
const CODEX_META = (cwd = 'C:\\w') => ({ timestamp: '2026-12-11T08:10:26.022Z', type: 'session_meta', payload: { session_id: CODEX_SESSION, id: CODEX_SESSION, cwd, model_provider: 'openai' } });
const CODEX_START = { timestamp: '2026-12-11T08:10:25.600Z', type: 'event_msg', payload: { type: 'task_started', turn_id: CODEX_TURN, started_at: 1796976625 } };
const CODEX_CTX = { timestamp: '2026-12-11T08:10:26.041Z', type: 'turn_context', payload: { turn_id: CODEX_TURN, model: 'gpt-5.3-codex' } };
const CODEX_USAGE = (n) => ({
  timestamp: `2026-12-11T08:10:3${n}.000Z`,
  type: 'token_usage_record',
  payload: {
    session_id: CODEX_SESSION,
    turn_id: CODEX_TURN,
    root_turn_id: CODEX_TURN,
    response_id: `resp_${n}`,
    usage: { input_tokens: 100, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 0, total_tokens: 110 },
  },
});
const CC_SESSION = '8f6b8f6a-4d4c-4f4f-9d0e-5a3d2b1c0e9f';
const CC_USER = (text = 'hello') => ({ type: 'user', sessionId: CC_SESSION, cwd: 'C:\\w', timestamp: '2026-12-11T08:10:26.000Z', message: { role: 'user', content: text } });
const CC_ASSISTANT = (n) => ({
  type: 'assistant',
  sessionId: CC_SESSION,
  cwd: 'C:\\w',
  isSidechain: false,
  requestId: `req_${n}`,
  timestamp: `2026-12-11T08:10:3${n}.000Z`,
  message: {
    id: `msg_${n}`,
    model: 'claude-sonnet-4-5-20250929',
    role: 'assistant',
    content: [{ type: 'text', text: 'x' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 3, cache_creation_input_tokens: 100, cache_read_input_tokens: 0, output_tokens: 10 },
  },
});

const MINIMAX_SESSION = 'mvs_aecbdb2f9a664c5a828224fdc7bf04e2';
const MINIMAX_DIR = `2026/11/20/10-00-00-000-session_${Buffer.from(MINIMAX_SESSION, 'utf8').toString('base64url')}`;

const SOURCES = [
  {
    id: 'codebuddy',
    adapter: codebuddyAdapter,
    rotation: 'purge',
    parserVersion: { key: 'parserVersion', previous: 0, current: 3 },
    create(dir) {
      const rel = '2026-11-20/lens__f670f08e766833f9f6798d3bfc3eb6bf.log';
      const file = join(dir, 'logs', rel);
      return {
        config: { logsDir: join(dir, 'logs') },
        rel,
        file,
        initial: () => CB(1) + CB(2),
        next: () => CB(3),
        half: () => CB(4).trimEnd(),
        sameSize: () => CB(1).replace('msg1', 'msgX'),
        bigger: () => CB(1).replace('[Info]', '[Warn]') + CB(2) + CB(5),
      };
    },
  },
  {
    id: 'workbuddy',
    adapter: workbuddyAdapter,
    rotation: 'purge',
    parserVersion: { key: 'parserVersion', previous: 0, current: 3 },
    create(dir) {
      const rel = '2026-11-18/test-workspace__abc.log';
      const file = join(dir, 'logs', rel);
      return {
        config: { logsDir: join(dir, 'logs') },
        rel,
        file,
        initial: () => WB(1) + WB(2),
        next: () => WB(3),
        half: () => WB(4).trimEnd(),
        sameSize: () => WB(1).replace('"m1"', '"mX"'),
        bigger: () => WB(1).replace('[ModelProvider]', '[ModelProvidr]') + WB(2) + WB(5),
      };
    },
  },
  {
    id: 'minimax',
    adapter: minimaxAdapter,
    rotation: 'purge',
    parserVersion: null,
    create(dir) {
      const rel = `${MINIMAX_DIR}/messages.jsonl`;
      const file = join(dir, 'sessions', rel);
      return {
        config: { sessionsDir: join(dir, 'sessions') },
        rel,
        file,
        initial: () => jsonl([MM(1), MM(2)]),
        next: () => `${JSON.stringify(MM(3))}\n`,
        half: () => JSON.stringify(MM(4)),
        sameSize: () => jsonl([MM(1, 'MiniMax-M3.1-FlasX'), MM(2)]),
        bigger: () => jsonl([MM(1, 'MiniMax-M3.1-FlashX'), MM(2), MM(5)]),
      };
    },
  },
  {
    id: 'codearts',
    adapter: codeartsAdapter,
    rotation: 'purge',
    parserVersion: null,
    create(dir) {
      const sessionId = '147cffb0-89df-464d-93e6-8497e58984ac';
      const rel = `2026-11-24-21-30-41-943c5db63ceed400/${sessionId}/history.jsonl`;
      const file = join(dir, 'sessions', rel);
      write(join(dir, 'sessions', dirname(rel), 'meta.json'), JSON.stringify({ session_id: sessionId, working_directory: 'C:\\w' }));
      return {
        config: { sessionsDir: join(dir, 'sessions') },
        rel,
        file,
        initial: () => jsonl([CA(1), CA(2)]),
        next: () => `${JSON.stringify(CA(3))}\n`,
        half: () => JSON.stringify(CA(4)),
        sameSize: () => jsonl([{ ...CA(1), id: 'msg-X' }, CA(2)]),
        bigger: () => jsonl([{ ...CA(1), id: 'msg-Y' }, CA(2), CA(5)]),
      };
    },
  },
  {
    id: 'stepcode',
    adapter: stepcodeAdapter,
    rotation: 'purge',
    parserVersion: { key: 'parserVersion', previous: 0, current: 1 },
    create(dir) {
      const rel = `--C--w--/2026-12-02T06-28-23-722Z_${SC_SESSION}.jsonl`;
      const file = join(dir, 'sessions', rel);
      return {
        config: { sessionsDir: join(dir, 'sessions') },
        rel,
        file,
        initial: () => jsonl([SC_HEADER(), SC(1), SC(2)]),
        next: () => `${JSON.stringify(SC(3))}\n`,
        half: () => JSON.stringify(SC(4)),
        sameSize: () => jsonl([SC_HEADER('C:\\x'), SC(1), SC(2)]),
        bigger: () => jsonl([SC_HEADER('C:\\workspace-long'), SC(1), SC(2), SC(5)]),
      };
    },
  },
  {
    id: 'pi',
    adapter: piAdapter,
    rotation: 'purge',
    parserVersion: { key: 'parserVersion', previous: 0, current: 1 },
    create(dir) {
      const rel = `--C--w--/2026-12-14T01-50-19-784Z_${PI_SESSION}.jsonl`;
      const file = join(dir, 'sessions', rel);
      return {
        config: { sessionsDir: join(dir, 'sessions') },
        rel,
        file,
        initial: () => jsonl([PI_HEADER(), PI(1), PI(2)]),
        next: () => `${JSON.stringify(PI(3))}\n`,
        half: () => JSON.stringify(PI(4)),
        sameSize: () => jsonl([PI_HEADER('C:\\x'), PI(1), PI(2)]),
        bigger: () => jsonl([PI_HEADER('C:\\workspace-long'), PI(1), PI(2), PI(5)]),
      };
    },
  },
  {
    id: 'raccoon',
    adapter: raccoonAdapter,
    rotation: 'rebuild',
    parserVersion: { key: 'parserVersion', previous: 1, current: 3 },
    create(dir) {
      const rel = 'sess-1/session.jsonl';
      const file = join(dir, 'sessions', rel);
      return {
        config: { sessionsDir: join(dir, 'sessions') },
        rel,
        file,
        initial: () => jsonl([...RC_HEADER, ...RC_STEP(1)]),
        next: () => jsonl(RC_STEP(2)),
        half: () => JSON.stringify(RC_STEP(3)[2]),
        sameSize: () => jsonl([{ ...RC_HEADER[0], id: 'sess-X' }, ...RC_HEADER.slice(1), ...RC_STEP(1)]),
        bigger: () => jsonl([{ ...RC_HEADER[0], id: 'sess-Y' }, ...RC_HEADER.slice(1), ...RC_STEP(1), ...RC_STEP(2)]),
      };
    },
  },
  {
    id: 'qoder',
    adapter: qoderAdapter,
    rotation: 'rebuild',
    parserVersion: { key: 'parserVersion', previous: 1, current: 6 },
    create(dir) {
      const rel = 'proj-a/sess-1.jsonl';
      const file = join(dir, 'projects', rel);
      const head = { type: 'runtime-config', model: 'qfmodel', contextWindow: 200000 };
      return {
        config: { projectsDir: join(dir, 'projects') },
        rel,
        file,
        initial: () => jsonl([head, ...QD(1)]),
        next: () => jsonl(QD(2)),
        half: () => JSON.stringify(QD(3)[1]),
        sameSize: () => jsonl([head, ...QD(1)]).replace('"a1"', '"aX"'),
        bigger: () => jsonl([{ ...head, contextWindow: 200001 }, ...QD(1), ...QD(2)]),
      };
    },
  },
  {
    id: 'doubaowork',
    adapter: doubaoWorkAdapter,
    rotation: 'purge',
    parserVersion: { key: 'parserVersion', previous: 0, current: 1 },
    create(dir) {
      const rel = 'session-1/agents/agent-1/system/trajectory.jsonl';
      const file = join(dir, '.sessions', rel);
      write(join(dir, '.sessions/session-1/agents/agent-1/system/assignment.md'), '# Assignment\n- Agent ID: agent-1\n- Role: subagent\n- Created: 2026-11-26T08:09:10.123Z\n');
      return {
        config: { sessionsDir: join(dir, '.sessions') },
        rel,
        file,
        initial: () => jsonl([DB('user', 'hello'), DB('assistant', 'answer')]),
        next: () => `${JSON.stringify(DB('assistant', 'more'))}\n`,
        half: () => JSON.stringify(DB('assistant', 'partial')),
        sameSize: () => jsonl([DB('user', 'hellO'), DB('assistant', 'answer')]),
        bigger: () => jsonl([DB('user', 'hello!'), DB('assistant', 'answer'), DB('assistant', 'more')]),
      };
    },
  },
  {
    id: 'codex',
    adapter: codexAdapter,
    rotation: 'purge',
    parserVersion: { key: 'parserVersion', previous: 0, current: 1 },
    create(dir) {
      const rel = `sessions/2026/12/11/rollout-2026-12-11T16-10-25-${CODEX_SESSION}.jsonl`;
      const file = join(dir, 'codex', rel);
      return {
        config: { dataDir: join(dir, 'codex') },
        rel,
        file,
        initial: () => jsonl([CODEX_META(), CODEX_START, CODEX_CTX, CODEX_USAGE(1), CODEX_USAGE(2)]),
        next: () => `${JSON.stringify(CODEX_USAGE(3))}\n`,
        half: () => JSON.stringify(CODEX_USAGE(4)),
        sameSize: () => jsonl([CODEX_META('C:\\x'), CODEX_START, CODEX_CTX, CODEX_USAGE(1), CODEX_USAGE(2)]),
        bigger: () => jsonl([CODEX_META('C:\\workspace-long'), CODEX_START, CODEX_CTX, CODEX_USAGE(1), CODEX_USAGE(2), CODEX_USAGE(5)]),
      };
    },
  },
  {
    id: 'claude-code',
    adapter: claudeCodeAdapter,
    rotation: 'purge',
    parserVersion: { key: 'parserVersion', previous: 0, current: 1 },
    create(dir) {
      const rel = `C--w--/${CC_SESSION}.jsonl`;
      const file = join(dir, 'claude', 'projects', rel);
      return {
        config: { projectsDir: join(dir, 'claude', 'projects') },
        rel,
        file,
        initial: () => jsonl([CC_USER(), CC_ASSISTANT(1), CC_ASSISTANT(2)]),
        next: () => `${JSON.stringify(CC_ASSISTANT(3))}\n`,
        half: () => JSON.stringify(CC_ASSISTANT(4)),
        sameSize: () => jsonl([CC_USER('hellO'), CC_ASSISTANT(1), CC_ASSISTANT(2)]),
        bigger: () => jsonl([CC_USER('hello!'), CC_ASSISTANT(1), CC_ASSISTANT(2), CC_ASSISTANT(5)]),
      };
    },
  },
];

async function withFixture(source, run) {
  const dir = tempRoot(`lens-contract-${source.id}`);
  try {
    const fixture = source.create(dir);
    write(fixture.file, fixture.initial());
    const { adapter, config } = { adapter: source.adapter, config: fixture.config };
    const discovery = await adapter.discover(config);
    const first = await adapter.readIncremental({}, config, discovery);
    return await run({ ...fixture, adapter, discovery, first, dir });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Break the file without changing its path: a directory cannot be opened for
// reading, so the adapter must record one file-scoped error and keep the rest.
function makeUnreadable(file) {
  rmSync(file, { force: true });
  mkdirSync(file, { recursive: true });
}

// --- the matrix -------------------------------------------------------------

for (const source of SOURCES) {
  test(`A16 ${source.id}: first read produces rows and parks the cursor at EOF`, async () => {
    await withFixture(source, async ({ rel, discovery, first }) => {
      assert.ok(rowCount(first) > 0, 'a fresh file yields rows');
      assert.equal(offsetOf(first, rel), discovery.files[0].size, 'the cursor consumes the whole file');
      assert.ok(Array.isArray(first.errors) && first.errors.length === 0);
      assert.ok(Array.isArray(first.rotatedFiles), 'rotatedFiles is always an array');
      assert.equal(typeof first.filesScanned, 'number');
      assert.equal(typeof first.bytesRead, 'number');
      assert.equal(typeof first.guard?.validate, 'function', 'the snapshot guard is always present');
      if (source.parserVersion) {
        assert.equal(first.cursor[source.parserVersion.key], source.parserVersion.current, 'a complete read advances the grammar version');
      }
    });
  });

  test(`A16 ${source.id}: unchanged file re-reads nothing and keeps the offset`, async () => {
    await withFixture(source, async ({ adapter, config, rel, first }) => {
      const second = await adapter.readIncremental(first.cursor, config, await adapter.discover(config));
      assert.equal(rowCount(second), 0, 'no new rows from an unchanged file');
      assert.equal(offsetOf(second, rel), offsetOf(first, rel));
      assert.deepEqual(second.errors, []);
      assert.deepEqual(second.rotatedFiles, []);
      assert.notEqual(second.rebuild, true, 'an unchanged file never forces a rebuild');
    });
  });

  test(`A16 ${source.id}: appending a complete record yields exactly one row`, async () => {
    await withFixture(source, async ({ adapter, config, rel, file, first, next }) => {
      appendFileSync(file, next(), 'utf8');
      const second = await adapter.readIncremental(first.cursor, config, await adapter.discover(config));
      assert.equal(rowCount(second), 1, 'one appended record, one row');
      assert.ok(offsetOf(second, rel) > offsetOf(first, rel), 'the cursor moves past the appended record');
    });
  });

  test(`A16 ${source.id}: a half-written trailing record is never consumed`, async () => {
    await withFixture(source, async ({ adapter, config, rel, file, first, initial, half }) => {
      writeFileSync(file, initial() + half(), 'utf8');
      const second = await adapter.readIncremental(first.cursor, config, await adapter.discover(config));
      assert.equal(usageRows(second), 0, 'a record without its newline is not a record yet');
      assert.equal(offsetOf(second, rel), offsetOf(first, rel), 'and the cursor does not step over it');
    });
  });

  test(`A16 ${source.id}: truncating to empty reports a replacement and resets the offset`, async () => {
    await withFixture(source, async ({ adapter, config, rel, file, first }) => {
      truncateSync(file, 0);
      const second = await adapter.readIncremental(first.cursor, config, await adapter.discover(config));
      assert.ok(reportedReplacement(second, rel), `a ${source.rotation} source must report the replacement`);
      assert.equal(offsetOf(second, rel), 0, 'an emptied file restarts at zero');
    });
  });

  test(`A16 ${source.id}: a same-size rewrite is a replacement, not an append`, async () => {
    await withFixture(source, async ({ adapter, config, rel, file, first, sameSize }) => {
      const before = offsetOf(first, rel);
      writeFileSync(file, sameSize(), 'utf8');
      const second = await adapter.readIncremental(first.cursor, config, await adapter.discover(config));
      assert.ok(reportedReplacement(second, rel), 'the head fingerprint changed at the same size');
      assert.ok(offsetOf(second, rel) <= before, 'the cursor never keeps a stale offset across a replacement');
    });
  });

  test(`A16 ${source.id}: a larger rewrite with a changed head is a replacement`, async () => {
    await withFixture(source, async ({ adapter, config, rel, file, first, bigger }) => {
      writeFileSync(file, bigger(), 'utf8');
      const second = await adapter.readIncremental(first.cursor, config, await adapter.discover(config));
      assert.ok(reportedReplacement(second, rel), 'a bigger file with a new head is a new incarnation');
    });
  });

  test(`A16 ${source.id}: an unreadable file is one scoped error and keeps its cursor`, async () => {
    await withFixture(source, async ({ adapter, config, rel, file, first, discovery }) => {
      makeUnreadable(file);
      const second = await adapter.readIncremental(first.cursor, config, discovery);
      assert.ok(second.errors.length > 0, 'the failure is reported, not swallowed');
      assert.ok(errorMentions(second, rel), 'the error names the file');
      assert.equal(offsetOf(second, rel), offsetOf(first, rel), 'the unreadable file keeps its previous offset for the retry');
    });
  });

  if (source.parserVersion) {
    test(`A16 ${source.id}: a grammar upgrade stays pending while any file is unreadable`, async () => {
      await withFixture(source, async ({ adapter, config, file, first, discovery }) => {
        const { key, previous, current } = source.parserVersion;
        makeUnreadable(file);
        const stale = { ...first.cursor, [key]: previous };
        const second = await adapter.readIncremental(stale, config, discovery);
        assert.ok(second.errors.length > 0);
        assert.equal(second.cursor[key], previous, `the version must not reach ${current} while a file was unreadable`);
      });
    });
  } else {
    test(`A16 ${source.id}: grammar-version upgrade is not applicable`, {
      skip: `${source.id} has no parserVersion contract: its cursor carries no grammar version, so there is nothing to advance or hold back`,
    }, () => {});
  }
}
