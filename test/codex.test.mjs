import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { codexAdapter, normalizeCodex, parseCodexLines } from '../src/adapters/codex.mjs';
import { assertCrossChunkContinuity } from '../src/adapters/base.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { makeTempHome } from './helpers.mjs';

const SESSION_ID = '01a26427-4709-70d2-837a-5df9018442d8';
const TURN_ID = '01a26427-489f-7b71-9efb-7389dc36b535';
const CWD = 'C:\\Users\\developer\\Documents\\demo';
const PROJECT_KEY = 'C--Users-developer-Documents-demo';
const REL = `sessions/2026/12/11/rollout-2026-12-11T16-10-25-${SESSION_ID}.jsonl`;
const TASK_STARTED_ISO = '2026-12-11T08:10:25.000Z';

function meta({ id = SESSION_ID, cwd = CWD, provider = 'openai' } = {}) {
  return {
    timestamp: '2026-12-11T08:10:26.022Z',
    type: 'session_meta',
    payload: { session_id: id, id, cwd, model_provider: provider },
  };
}

function turnContext({ model = 'gpt-5.3-codex', turnId = TURN_ID, cwd = CWD } = {}) {
  return { timestamp: '2026-12-11T08:10:26.041Z', type: 'turn_context', payload: { turn_id: turnId, cwd, model } };
}

function taskStarted({ turnId = TURN_ID, startedAt = Date.parse(TASK_STARTED_ISO) / 1000 } = {}) {
  return {
    timestamp: '2026-12-11T08:10:25.600Z',
    type: 'event_msg',
    payload: { type: 'task_started', turn_id: turnId, turn_attribution: { turn_id: turnId }, started_at: startedAt },
  };
}

function outputItem({ ts = '2026-12-11T08:10:28.506Z', type = 'reasoning', role = null } = {}) {
  const payload = type === 'message' ? { type, role } : { type };
  return { timestamp: ts, type: 'response_item', payload };
}

function usage({
  responseId = 'resp_1',
  turnId = TURN_ID,
  ts = '2026-12-11T08:10:30.215Z',
  input = 100,
  cached = 0,
  cacheWrite = 0,
  output = 10,
  reasoning = 0,
} = {}) {
  return {
    timestamp: ts,
    type: 'token_usage_record',
    payload: {
      session_id: SESSION_ID,
      turn_id: turnId,
      root_turn_id: turnId,
      response_id: responseId,
      usage: {
        input_tokens: input,
        cached_input_tokens: cached,
        cache_write_input_tokens: cacheWrite,
        output_tokens: output,
        reasoning_output_tokens: reasoning,
        total_tokens: input + output,
      },
    },
  };
}

function cumulativeTokenCount({ ts = '2026-12-11T08:10:31.000Z' } = {}) {
  return {
    timestamp: ts,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: { input_tokens: 999991, cached_input_tokens: 0, output_tokens: 999991, total_tokens: 1999982 },
      },
    },
  };
}

function setupDataDir(dir, rows, rel = REL) {
  const dataDir = join(dir, 'codex');
  const full = join(dataDir, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
  return { dataDir, full };
}

test('codex discover walks both sessions and archived_sessions', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { dataDir } = setupDataDir(dir, [meta()], `sessions/2026/12/11/rollout-a.jsonl`);
    setupDataDir(dir, [meta()], `archived_sessions/rollout-b.jsonl`);
    const discovery = await codexAdapter.discover({ dataDir });
    assert.equal(discovery.available, true);
    assert.deepEqual(
      discovery.files.map((file) => file.relPath),
      ['archived_sessions/rollout-b.jsonl', 'sessions/2026/12/11/rollout-a.jsonl'],
    );
  } finally {
    cleanup();
  }
});

test('codex maps usage with cache folded into input and ignores the cumulative token_count', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { dataDir } = setupDataDir(dir, [
      meta(),
      taskStarted(),
      turnContext(),
      outputItem(),
      cumulativeTokenCount(),
      usage({ input: 100, cached: 80, cacheWrite: 5, output: 20, reasoning: 7 }),
    ]);
    const config = { dataDir };
    const result = await codexAdapter.readIncremental({}, config, await codexAdapter.discover(config));
    assert.equal(result.events.length, 1, 'token_count never becomes a second row');

    const event = codexAdapter.normalize(result.events[0]);
    assert.equal(event.source, 'codex');
    assert.equal(event.event_id, 'resp_1');
    assert.equal(event.session_id, SESSION_ID);
    assert.equal(event.turn_id, TURN_ID);
    assert.equal(event.project_key, PROJECT_KEY);
    assert.equal(event.project_path, CWD);
    assert.equal(event.model_display, 'gpt-5.3-codex');
    assert.equal(event.provider, 'openai');
    assert.equal(event.input_tokens, 100 + 80 + 5, 'cache is a subset of input');
    assert.equal(event.cache_read_tokens, 80);
    assert.equal(event.cache_write_tokens, 5);
    assert.equal(event.output_tokens, 20);
    assert.equal(event.reasoning_tokens, 7);
    assert.equal(event.total_tokens, 205);
    assert.equal(event.token_quality, 'recorded');
    assert.equal(event.timing_quality, 'approx');
    assert.equal(event.ts_utc, '2026-12-11T08:10:30.215Z');
    assert.equal(event.raw_ref, `${REL}:6`);
  } finally {
    cleanup();
  }
});

test('codex approximates ttft from task_started to the first output item', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { dataDir } = setupDataDir(dir, [
      meta(),
      taskStarted(),
      // Input messages precede the answer: they must not anchor the first output.
      outputItem({ ts: '2026-12-11T08:10:26.100Z', type: 'message', role: 'user' }),
      outputItem({ ts: '2026-12-11T08:10:28.506Z', type: 'reasoning' }),
      usage({ responseId: 'resp_1' }),
      usage({ responseId: 'resp_2', ts: '2026-12-11T08:10:34.000Z' }),
    ]);
    const config = { dataDir };
    const result = await codexAdapter.readIncremental({}, config, await codexAdapter.discover(config));
    assert.equal(result.events.length, 2);

    const [first, second] = result.events.map((raw) => codexAdapter.normalize(raw));
    assert.equal(first.ttft_ms, 3506, 'wait from task start to the first assistant-side record');
    assert.equal(first.duration_ms, 5215, 'first usage spans from the turn start');
    assert.equal(second.ttft_ms, null, 'only the first call of a turn carries ttft');
    assert.equal(second.duration_ms, 3785, 'later calls span from the previous usage');
  } finally {
    cleanup();
  }
});

test('codex counts bad lines and keeps their neighbours', async () => {
  const withoutUsage = {
    timestamp: '2026-12-11T08:10:29.000Z',
    type: 'token_usage_record',
    payload: { response_id: 'resp-broken', usage: null },
  };
  const parsed = parseCodexLines(
    [
      JSON.stringify(meta()),
      '{not json',
      JSON.stringify(withoutUsage),
      JSON.stringify(usage({ responseId: 'resp-ok' })),
    ].join('\n'),
  );
  assert.equal(parsed.requests.length, 1);
  assert.equal(parsed.requests[0].responseId, 'resp-ok');
  assert.equal(parsed.badLines, 2);
  assert.equal(parsed.lineNo, 4);
});

test('codex carries the turn state across chunks so ttft and model survive the cut', async () => {
  const { dir, cleanup } = makeTempHome();
  const { dataDir, full } = setupDataDir(dir, [meta()]);
  try {
    const blocks = [
      `${JSON.stringify(taskStarted())}\n${JSON.stringify(turnContext())}\n`,
      `${JSON.stringify(outputItem())}\n`,
      `${JSON.stringify(usage({ responseId: 'resp_1' }))}\n`,
      `${JSON.stringify(usage({ responseId: 'resp_2', ts: '2026-12-11T08:10:34.000Z' }))}\n`,
    ];
    const config = { dataDir };
    const reset = (chunks) => {
      writeFileSync(full, `${JSON.stringify(meta())}\n`, 'utf8');
      for (const chunk of chunks) writeFileSync(full, chunk, { flag: 'a' });
    };
    const result = await assertCrossChunkContinuity({
      adapter: codexAdapter,
      config,
      chunks: blocks,
      append: (chunk) => writeFileSync(full, chunk, { flag: 'a' }),
      reset: (chunks) => reset(chunks),
    });
    assert.equal(result.streamed, 2);
    assert.equal(result.whole, 2);
    const whole = await codexAdapter.readIncremental({}, config, await codexAdapter.discover(config));
    const [first] = whole.events.map((raw) => codexAdapter.normalize(raw));
    assert.equal(first.ttft_ms, 3506, 'the cross-chunk read keeps the task start anchor');
    assert.equal(first.model_display, 'gpt-5.3-codex', 'the cross-chunk read keeps the model');
  } finally {
    cleanup();
  }
});

test('codex appends after the header chunk without re-reading the header', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { dataDir, full } = setupDataDir(dir, [meta(), taskStarted(), turnContext(), usage({ responseId: 'resp_1' })]);
    const config = { dataDir };
    const first = await codexAdapter.readIncremental({}, config, await codexAdapter.discover(config));
    assert.equal(first.events.length, 1);

    writeFileSync(full, `${JSON.stringify(usage({ responseId: 'resp_2', ts: '2026-12-11T08:10:34.000Z' }))}\n`, { flag: 'a' });
    const second = await codexAdapter.readIncremental(first.cursor, config, await codexAdapter.discover(config));
    assert.equal(second.events.length, 1);
    const event = codexAdapter.normalize(second.events[0]);
    assert.equal(event.event_id, 'resp_2');
    assert.equal(event.project_key, PROJECT_KEY, 'cwd is inherited from the first chunk');
    assert.equal(event.model_display, 'gpt-5.3-codex', 'model is inherited from the first chunk');
  } finally {
    cleanup();
  }
});

test('codex dedupes a response that sits in both sessions and archived_sessions', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  try {
    const { dataDir } = setupDataDir(dir, [meta(), taskStarted(), turnContext(), usage({ responseId: 'resp_dup' })]);
    setupDataDir(dir, [meta(), usage({ responseId: 'resp_dup' })], 'archived_sessions/rollout-archived.jsonl');
    const config = { dataDir };
    const result = await codexAdapter.readIncremental({}, config, await codexAdapter.discover(config));
    assert.equal(result.events.length, 2, 'both files are read');

    const events = result.events.map((raw) => codexAdapter.normalize(raw));
    const db = openDatabase(dbPath);
    try {
      assert.equal(insertEvents(db, events).inserted, 1, 'the unique key keeps one row');
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM usage_event WHERE source='codex'").get().n, 1);
    } finally {
      closeDatabase(db);
    }
  } finally {
    cleanup();
  }
});

test('codex archived sessions without token_usage_record are a quiet source', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { dataDir } = setupDataDir(dir, [meta(), cumulativeTokenCount()], 'archived_sessions/rollout-old.jsonl');
    const config = { dataDir };
    const result = await codexAdapter.readIncremental({}, config, await codexAdapter.discover(config));
    assert.equal(result.events.length, 0, 'the cumulative form is not usage');
    assert.equal(result.badLines, 0);
    assert.deepEqual(result.errors, []);
  } finally {
    cleanup();
  }
});

test('codex prints nothing from the prompt payload', () => {
  const event = normalizeCodex({
    responseId: 'resp_1',
    sessionId: SESSION_ID,
    turnId: TURN_ID,
    model: 'gpt-5.3-codex',
    provider: 'openai',
    tsMs: Date.parse('2026-12-11T08:10:30.215Z'),
    input: 1,
    cached: 0,
    cacheWrite: 0,
    output: 1,
    reasoning: 0,
    incomplete: false,
    ttftMs: null,
    durationMs: null,
    lineNo: 1,
    cwd: CWD,
  });
  assert.ok(!JSON.stringify(event).toLowerCase().includes('prompt'));
});

test('codex is registered as its own source', async () => {
  const { listAdapters } = await import('../src/adapters/index.mjs');
  assert.ok(listAdapters().includes('codex'));
});
