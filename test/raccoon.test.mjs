import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, renameSync, statSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { assertCrossChunkContinuity } from '../src/adapters/base.mjs';
import { extractSessionEvents, normalizeRaccoon, parseRaccoonSession, raccoonAdapter } from '../src/adapters/raccoon.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { ingestSource } from '../src/store/ingest.mjs';
import { makeTempHome } from './helpers.mjs';

function jsonl(records) {
  return `${records.map((r) => JSON.stringify(r)).join('\n')}\n`;
}

// A realistic slice mirroring the real files: session header, one request per
// step, thinking/text chunks with epoch-ms times, usage only on the final
// assistant/message, and one interrupted step with no usage.
function sampleRecords({ sessionId = 'sess-1', cwd = 'D:\\workspace\\lens', origin = undefined } = {}) {
  const t0 = 1_700_000_000_000;
  const header = {
    type: 'session',
    version: 1,
    id: sessionId,
    createdAt: t0,
    cwd,
    ...(origin ? { origin, parentSession: 'parent-1', delegationDepth: 1 } : {}),
  };
  return [
    header,
    { type: 'turn/start', seq: 0, time: t0, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: t0 + 1000, data: { turn: 1, step: 1 } },
    { type: 'request/header', seq: 2, time: t0 + 1010, data: { turn: 1, step: 1, header: { config: { provider: 'openai', model: 'sn-qwen4-max-p', maxOutputTokens: 100000 } } } },
    { type: 'assistant/chunk', seq: 3, time: t0 + 1500, data: { turn: 1, step: 1, kind: 'thinking', content: 'Let' } },
    { type: 'assistant/chunk', seq: 4, time: t0 + 1600, data: { turn: 1, step: 1, kind: 'text', content: 'Hi' } },
    {
      type: 'assistant/message',
      seq: 5,
      time: t0 + 4000,
      data: {
        turn: 1,
        step: 1,
        modelRound: 1,
        message: { role: 'assistant', content: 'Hi', thinking: 'Let me think', usage: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020 } },
      },
    },
    { type: 'step/end', seq: 6, time: t0 + 4200, data: { turn: 1, step: 1 } },
    // step 2: interrupted, no usage record
    { type: 'step/start', seq: 7, time: t0 + 5000, data: { turn: 1, step: 2 } },
    { type: 'request/header', seq: 8, time: t0 + 5010, data: { turn: 1, step: 2, header: { config: { provider: 'openai', model: 'sn-qwen4-max-p' } } } },
    { type: 'assistant/chunk', seq: 9, time: t0 + 5200, data: { turn: 1, step: 2, kind: 'thinking', content: 'partial' } },
    { type: 'step/end', seq: 10, time: t0 + 5300, data: { turn: 1, step: 2 } },
    // step 3: second non-interrupted request
    { type: 'step/start', seq: 11, time: t0 + 9000, data: { turn: 1, step: 3 } },
    { type: 'request/header', seq: 12, time: t0 + 9010, data: { turn: 1, step: 3, header: { config: { provider: 'openai', model: 'sn-sensenova-6-8-flash' } } } },
    { type: 'assistant/chunk', seq: 13, time: t0 + 9400, data: { turn: 1, step: 3, kind: 'text', content: 'OK' } },
    {
      type: 'assistant/message',
      seq: 14,
      time: t0 + 12000,
      data: {
        turn: 1,
        step: 3,
        modelRound: 2,
        message: { role: 'assistant', content: 'OK', usage: { prompt_tokens: 2000, completion_tokens: 50, total_tokens: 2050 } },
      },
    },
    { type: 'step/end', seq: 15, time: t0 + 12300, data: { turn: 1, step: 3 } },
    { type: 'turn/end', seq: 16, time: t0 + 13000, data: { turn: 1, reason: { kind: 'completed' } } },
  ];
}

test('parseRaccoonSession extracts usage-bearing requests with real token counts', () => {
  const records = sampleRecords();
  const parsed = parseRaccoonSession(records);

  assert.equal(parsed.session.id, 'sess-1');
  assert.equal(parsed.session.cwd, 'D:\\workspace\\lens');
  assert.equal(parsed.requests.length, 2);
  assert.equal(parsed.steps.total, 3);
  assert.equal(parsed.steps.withUsage, 2);
  assert.equal(parsed.steps.skippedNoUsage.length, 1);
  assert.equal(parsed.steps.skippedNoUsage[0], '1:2');

  const [first, second] = parsed.requests;
  assert.equal(first.turn, 1);
  assert.equal(first.step, 1);
  assert.equal(first.model, 'sn-qwen4-max-p');
  assert.equal(first.provider, 'openai');
  assert.equal(first.usage.prompt_tokens, 1000);
  assert.equal(first.usage.completion_tokens, 20);
  assert.equal(first.usage.total_tokens, 1020);
  // First chunk after step/start is thinking+text; first any-chunk is the ttft anchor.
  assert.equal(first.ttftMs, 500);
  assert.equal(first.durationMs, 3000);
  // generation = duration - ttft
  assert.equal(first.generationMs, 2500);
  assert.equal(second.model, 'sn-sensenova-6-8-flash');
  // modelRound 2 is a follow-up round inside the same step: no own first-token
  // latency (the round starts after the previous round finished).
  assert.equal(second.modelRound, 2);
  assert.equal(second.ttftMs, null);
  assert.equal(second.durationMs, 3000);
});

test('normalizeRaccoon maps to the lens event shape with recorded tokens and approx timing', () => {
  const parsed = parseRaccoonSession(sampleRecords());
  const event = normalizeRaccoon(parsed.requests[0], {
    sessionId: parsed.session.id,
    cwd: parsed.session.cwd,
    timezone: 'Asia/Shanghai',
  });

  assert.equal(event.source, 'raccoon');
  assert.equal(event.event_id, 'sess-1:1:1:1:0');
  assert.equal(event.session_id, 'sess-1');
  assert.equal(event.project_path, 'D:\\workspace\\lens');
  assert.equal(event.project_key, 'D--workspace-lens');
  assert.equal(event.model_raw, 'sn-qwen4-max-p');
  assert.equal(event.provider, 'openai');
  assert.equal(event.agent_role, 'main');
  assert.equal(event.input_tokens, 1000);
  assert.equal(event.output_tokens, 20);
  assert.equal(event.total_tokens, 1020);
  assert.equal(event.token_quality, 'recorded');
  assert.equal(event.timing_quality, 'approx');
  assert.equal(event.ttft_ms, 500);
  assert.equal(event.duration_ms, 3000);
  assert.equal(event.generation_ms, 2500);
  assert.equal(event.output_tps, 8);
  // Local day for Asia/Shanghai (+8): 1700000004000 ms = 2023-11-15T06:13:24Z -> local 14:13
  assert.equal(event.ts_utc, new Date(1_700_000_004_000).toISOString());
  assert.equal(event.status, 'completed');
  assert.equal(event.cache_read_tokens, null);
  assert.equal(event.reasoning_tokens, null);
  assert.equal(event.raw_ref, 'sessions:sess-1:1:1:1:0');
});

test('normalizeRaccoon falls back to the step window and rejects corrupt anchors', () => {
  const parsed = parseRaccoonSession(sampleRecords());
  const base = parsed.requests[0];
  const options = { sessionId: parsed.session.id, cwd: parsed.session.cwd };

  const fallback = normalizeRaccoon({ ...base, generationMs: null }, options);
  assert.equal(fallback.output_tps, (20 * 1000) / 3000, 'no first-chunk marker: step window is the lower bound');

  const corrupt = normalizeRaccoon(
    { ...base, generationMs: null, durationMs: 2, ttftMs: 100032 },
    options,
  );
  assert.equal(corrupt.output_tps, null, 'window shorter than its own TTFT is anchor-corrupted');

  const zeroWindow = normalizeRaccoon({ ...base, generationMs: null, durationMs: 0 }, options);
  assert.equal(zeroWindow.output_tps, null);
});

test('normalizeRaccoon marks subagent sessions and keeps parent linkage in raw_ref', () => {
  const parsed = parseRaccoonSession(sampleRecords({ sessionId: 'subagent-abc', origin: 'subagent' }));
  const event = normalizeRaccoon(parsed.requests[0], {
    sessionId: parsed.session.id,
    cwd: parsed.session.cwd,
    origin: parsed.session.origin,
    parentSession: parsed.session.parentSession,
    timezone: 'Asia/Shanghai',
  });
  assert.equal(event.agent_role, 'subagent');
  assert.equal(event.session_id, 'subagent-abc');
  assert.ok(event.raw_ref.includes('parent-1'));
});

test('parseRaccoonSession tolerates torn JSONL lines and unknown record types', () => {
  const records = sampleRecords();
  const text = `${jsonl(records)}{"type":"assistant/chunk","seq":99,"time":1,"data":{"turn":1,"step":9,"kind":"text","content":"x"`;
  const parsed = parseRaccoonSession(text);
  assert.equal(parsed.badLines, 1);
  assert.equal(parsed.requests.length, 2);
});

test('D49 raccoon reads string turn/step instead of dropping the record silently', () => {
  const t0 = 1_700_000_000_000;
  const records = [
    { type: 'session', version: 1, id: 'sess-str', createdAt: t0, cwd: 'D:\\workspace\\lens' },
    { type: 'turn/start', seq: 0, time: t0, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: t0 + 1000, data: { turn: '1', step: '1' } },
    { type: 'request/header', seq: 2, time: t0 + 1010, data: { turn: '1', step: '1', header: { config: { provider: 'openai', model: 'sn-qwen4-max-p' } } } },
    {
      type: 'assistant/message',
      seq: 3,
      time: t0 + 4000,
      data: {
        turn: '1',
        step: '1',
        message: { role: 'assistant', content: 'Hi', usage: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020 } },
      },
    },
    { type: 'step/end', seq: 4, time: t0 + 4200, data: { turn: '1', step: '1' } },
  ];

  const parsed = parseRaccoonSession(jsonl(records));
  assert.equal(parsed.badLines, 0, 'a numeric string is not a bad line');
  assert.equal(parsed.requests.length, 1, 'the record is ingested, not dropped');
  assert.equal(parsed.requests[0].model, 'sn-qwen4-max-p');
});

test('D49 raccoon counts a step-scoped record with an unreadable turn as a bad line', () => {
  const parsed = parseRaccoonSession([
    { type: 'step/start', time: 1_700_000_001_000, data: { turn: 'nope', step: 1 } },
    { type: 'assistant/chunk', time: 1_700_000_002_000, data: { step: 1, kind: 'text', content: 'x' } },
  ]);
  assert.equal(parsed.badLines, 2, 'each unplaceable step-scoped record is accounted for');
  assert.equal(parsed.requests.length, 0);

  const turnOnly = parseRaccoonSession([
    { type: 'turn/start', time: 1_700_000_000_000, data: { turn: 1 } },
    { type: 'turn/end', time: 1_700_000_009_000, data: { turn: 1 } },
  ]);
  assert.equal(turnOnly.badLines, 0, 'turn-level records carry no step and are not losses');
});

test('extractSessionEvents yields one event per usage-bearing request', () => {
  const events = extractSessionEvents(sampleRecords(), { timezone: 'Asia/Shanghai' });
  assert.equal(events.length, 2);
  assert.deepEqual(events.map((e) => e.event_id).sort(), ['sess-1:1:1:1:0', 'sess-1:1:3:2:0']);
  assert.ok(events.every((e) => e.token_quality === 'recorded' && e.timing_quality === 'approx'));
});

test('raccoon adapter discovers session files and ingests incrementally by offset', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  try {
    const sessionsDir = join(dir, 'sessions');
    const dirName = 'ab'.repeat(32);
    const fileDir = join(sessionsDir, dirName);
    mkdirSync(fileDir, { recursive: true });
    const file = join(fileDir, 'session.jsonl');
    const records = sampleRecords();
    writeFileSync(file, jsonl(records), 'utf8');

    const { raccoonAdapter } = await import('../src/adapters/raccoon.mjs');
    const config = { enabled: true, sessionsDir, timezone: 'Asia/Shanghai' };

    const discovery = await raccoonAdapter.discover(config);
    assert.equal(discovery.available, true);
    assert.equal(discovery.files.length, 1);
    assert.equal(discovery.files[0].relPath, `${dirName}/session.jsonl`);

    const first = await raccoonAdapter.readIncremental({}, config, discovery);
    assert.equal(first.events.length, 2);
    assert.equal(first.coverage.steps, 3);
    assert.equal(first.coverage.stepsWithUsage, 2);
    assert.deepEqual(first.coverage.skippedNoUsage, [`${dirName}/session.jsonl:1:2`]);
    assert.equal(first.cursor.files[`${dirName}/session.jsonl`].offset, Buffer.byteLength(jsonl(records), 'utf8'));

    const appended = [
      { type: 'step/start', seq: 17, time: 1_700_000_020_000, data: { turn: 2, step: 1 } },
      { type: 'request/header', seq: 18, time: 1_700_000_020_010, data: { turn: 2, step: 1, header: { config: { provider: 'openai', model: 'sn-qwen4-max' } } } },
      { type: 'assistant/chunk', seq: 19, time: 1_700_000_020_300, data: { turn: 2, step: 1, kind: 'text', content: 'y' } },
      { type: 'assistant/message', seq: 20, time: 1_700_000_021_000, data: { turn: 2, step: 1, modelRound: 1, message: { role: 'assistant', content: 'y', usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } } } },
      { type: 'step/end', seq: 21, time: 1_700_000_021_100, data: { turn: 2, step: 1 } },
    ];
    writeFileSync(file, jsonl(appended), { flag: 'a' });
    const second = await raccoonAdapter.readIncremental(first.cursor, config);
    assert.equal(second.events.length, 1);
    assert.equal(second.events[0].request.model, 'sn-qwen4-max');
    assert.equal(second.events[0].session.id, 'sess-1');
    assert.equal(second.coverage.steps, 1);

    // The adapter protocol normalizes raw records into lens events.
    const normalized = raccoonAdapter.normalize(second.events[0], config);
    assert.equal(normalized.event_id, 'sess-1:2:1:1:0');
    assert.equal(normalized.model_raw, 'sn-qwen4-max');
    assert.equal(normalized.input_tokens, 10);

    const third = await raccoonAdapter.readIncremental(second.cursor, config);
    assert.equal(third.events.length, 0);
  } finally {
    cleanup();
  }
});

test('a torn trailing line is retried instead of being lost to the size shortcut', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const sessionsDir = join(dir, 'sessions');
    const dirName = 'ef'.repeat(32);
    mkdirSync(join(sessionsDir, dirName), { recursive: true });
    const file = join(sessionsDir, dirName, 'session.jsonl');

    // First tick: header + step/start only, then a half-written message line.
    const t0 = 1_700_000_000_000;
    const head = [
      { type: 'session', version: 1, id: 'sess-torn', createdAt: t0, cwd: 'D:\\workspace\\lens' },
      { type: 'step/start', seq: 1, time: t0 + 1000, data: { turn: 1, step: 1 } },
      { type: 'request/header', seq: 2, time: t0 + 1010, data: { turn: 1, step: 1, header: { config: { provider: 'openai', model: 'sn-qwen4-max-p' } } } },
    ];
    writeFileSync(file, jsonl(head), 'utf8');
    const half = '{"type":"assistant/message","seq":3,"time":1700000004000,"data":{"turn":1,"step":1,"modelRound":1,"message":{"usage":{"prompt_tokens":1000,';
    writeFileSync(file, half, { flag: 'a' });

    const { raccoonAdapter } = await import('../src/adapters/raccoon.mjs');
    const config = { enabled: true, sessionsDir, timezone: 'Asia/Shanghai' };

    const first = await raccoonAdapter.readIncremental({}, config);
    assert.equal(first.events.length, 0, 'the request is incomplete, nothing to emit yet');
    // Cursor must NOT claim the full size while a partial line remains.
    const cursorEntry = first.cursor.files[`${dirName}/session.jsonl`];
    assert.equal(cursorEntry.size, -1);

    // Second tick: the writer completes the line.
    const tail = '"completion_tokens":20,"total_tokens":1020}}}}\n{"type":"step/end","seq":4,"time":1700000004200,"data":{"turn":1,"step":1}}\n';
    writeFileSync(file, tail, { flag: 'a' });

    const second = await raccoonAdapter.readIncremental(first.cursor, config);
    assert.equal(second.events.length, 1, 'the completed request must be ingested, not skipped');
    const event = raccoonAdapter.normalize(second.events[0], config);
    assert.equal(event.event_id, 'sess-torn:1:1:1:0');
    assert.equal(event.input_tokens, 1000);
    assert.equal(event.output_tokens, 20);

    const third = await raccoonAdapter.readIncremental(second.cursor, config);
    assert.equal(third.events.length, 0);
  } finally {
    cleanup();
  }
});

test('multiple usage messages without modelRound keep distinct ids and tokens', () => {
  const t0 = 1_700_000_000_000;
  const records = [
    { type: 'session', version: 1, id: 'sess-multi', createdAt: t0, cwd: 'D:\\workspace\\x' },
    { type: 'step/start', seq: 1, time: t0 + 1000, data: { turn: 1, step: 3 } },
    { type: 'request/header', seq: 2, time: t0 + 1010, data: { turn: 1, step: 3, header: { config: { model: 'm', provider: 'p' } } } },
    { type: 'assistant/message', seq: 3, time: t0 + 2000, data: { turn: 1, step: 3, message: { role: 'assistant', content: 'a', usage: { prompt_tokens: 13274, completion_tokens: 606, total_tokens: 13880 } } } },
    { type: 'assistant/message', seq: 4, time: t0 + 3000, data: { turn: 1, step: 3, message: { role: 'assistant', content: 'b', usage: { prompt_tokens: 20032, completion_tokens: 4145, total_tokens: 24177 } }, contextUsage: {} } },
    { type: 'step/end', seq: 5, time: t0 + 3200, data: { turn: 1, step: 3 } },
  ];
  const events = extractSessionEvents(records);
  assert.equal(events.length, 2, 'the second real call must not be deduped away');
  assert.deepEqual(events.map((e) => e.event_id), ['sess-multi:1:3:0:0', 'sess-multi:1:3:0:1']);
  assert.equal(events[0].input_tokens, 13274);
  assert.equal(events[0].output_tokens, 606);
  assert.equal(events[1].input_tokens, 20032);
  assert.equal(events[1].output_tokens, 4145);
  const parsed = parseRaccoonSession(records);
  assert.equal(parsed.steps.total, 1);
  assert.equal(parsed.steps.withUsage, 1, 'withUsage counts distinct steps, not messages');
  assert.equal(parsed.steps.requests, 2);
});

test('D01 a request whose step/start landed in an earlier chunk is still ingested', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const sessionsDir = join(dir, 'sessions');
    const dirName = 'cd'.repeat(32);
    mkdirSync(join(sessionsDir, dirName), { recursive: true });
    const file = join(sessionsDir, dirName, 'session.jsonl');
    const t0 = 1_700_000_000_000;
    // Chunk 1 ends after the first chunk of step 1:1 — the step stays open and
    // its usage lands in a later read (the serve tick boundary case).
    const head = [
      { type: 'session', version: 1, id: 'sess-cross', createdAt: t0, cwd: 'D:\\workspace\\lens' },
      { type: 'step/start', seq: 1, time: t0 + 1000, data: { turn: 1, step: 1 } },
      { type: 'request/header', seq: 2, time: t0 + 1010, data: { turn: 1, step: 1, header: { config: { provider: 'openai', model: 'sn-qwen4-max-p' } } } },
      { type: 'assistant/chunk', seq: 3, time: t0 + 1500, data: { turn: 1, step: 1, kind: 'text', content: 'Hi' } },
    ];
    writeFileSync(file, jsonl(head), 'utf8');
    const { raccoonAdapter } = await import('../src/adapters/raccoon.mjs');
    const config = { enabled: true, sessionsDir, timezone: 'Asia/Shanghai' };
    const first = await raccoonAdapter.readIncremental({}, config, await raccoonAdapter.discover(config));
    assert.equal(first.events.length, 0, 'the request is still open, nothing to emit yet');

    // Chunk 2 carries only the reply and the step end — no step/start.
    const tail = [
      { type: 'assistant/message', seq: 4, time: t0 + 4000, data: { turn: 1, step: 1, modelRound: 1, message: { role: 'assistant', content: 'Hi', usage: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020 } } } },
      { type: 'step/end', seq: 5, time: t0 + 4200, data: { turn: 1, step: 1 } },
    ];
    writeFileSync(file, jsonl(tail), { flag: 'a' });
    const second = await raccoonAdapter.readIncremental(JSON.parse(JSON.stringify(first.cursor)), config, await raccoonAdapter.discover(config));
    assert.equal(second.events.length, 1, 'the cross-chunk request must be ingested, not silently dropped');
    const event = raccoonAdapter.normalize(second.events[0], config);
    assert.equal(event.event_id, 'sess-cross:1:1:1:0');
    assert.equal(event.model_raw, 'sn-qwen4-max-p', 'model from the earlier chunk survives');
    assert.equal(event.input_tokens, 1000);
    assert.equal(event.output_tokens, 20);
    assert.equal(event.ttft_ms, 500, 'first chunk from the earlier chunk still anchors ttft');
    assert.equal(event.duration_ms, 3000, 'step/start from the earlier chunk still anchors duration');
    assert.equal(event.generation_ms, 2500);

    // Spec D01-2: the incremental result must equal a whole-file re-read.
    const whole = await raccoonAdapter.readIncremental({}, config, await raccoonAdapter.discover(config));
    assert.equal(whole.events.length, second.events.length, 'chunked reads emit exactly the whole-file requests');
    const wholeEvent = raccoonAdapter.normalize(whole.events[0], config);
    assert.deepEqual(
      { id: wholeEvent.event_id, input: wholeEvent.input_tokens, output: wholeEvent.output_tokens, ttft: wholeEvent.ttft_ms, duration: wholeEvent.duration_ms, generation: wholeEvent.generation_ms },
      { id: event.event_id, input: event.input_tokens, output: event.output_tokens, ttft: event.ttft_ms, duration: event.duration_ms, generation: event.generation_ms },
      'every field matches the whole-file read',
    );

    // The cursor must not re-emit the request on the next tick.
    const third = await raccoonAdapter.readIncremental(JSON.parse(JSON.stringify(second.cursor)), config, await raccoonAdapter.discover(config));
    assert.equal(third.events.length, 0);
    // Spec D01-4: coverage requests and emitted events stay in lockstep.
    assert.equal(second.coverage.requests, second.events.length, 'coverage.requests equals emitted events');
  } finally {
    cleanup();
  }
});

test('D01 a step left open at the chunk boundary keeps its identity for the next read', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const sessionsDir = join(dir, 'sessions');
    const dirName = 'ce'.repeat(32);
    mkdirSync(join(sessionsDir, dirName), { recursive: true });
    const file = join(sessionsDir, dirName, 'session.jsonl');
    const t0 = 1_700_000_000_000;
    const head = [
      { type: 'session', version: 1, id: 'sess-open', createdAt: t0, cwd: 'D:\\workspace\\lens' },
      { type: 'step/start', seq: 1, time: t0 + 1000, data: { turn: 1, step: 1 } },
      { type: 'request/header', seq: 2, time: t0 + 1010, data: { turn: 1, step: 1, header: { config: { provider: 'openai', model: 'm1' } } } },
    ];
    writeFileSync(file, jsonl(head), 'utf8');
    const { raccoonAdapter } = await import('../src/adapters/raccoon.mjs');
    const config = { enabled: true, sessionsDir, timezone: 'Asia/Shanghai' };
    const first = await raccoonAdapter.readIncremental({}, config, await raccoonAdapter.discover(config));
    const entry = first.cursor.files[`${dirName}/session.jsonl`];
    assert.ok(entry.parseState, 'the cursor carries per-file parse state');
    assert.equal(entry.parseState.steps['1:1'].startedAt, t0 + 1000, 'the open step keeps its start time');
    assert.equal(entry.parseState.steps['1:1'].model, 'm1', 'the open step keeps its model');
  } finally {
    cleanup();
  }
});

test('D01 a follow-up round resumed across chunks times from the previous message', () => {
  const t0 = 1_700_000_000_000;
  const chunk1 = [
    { type: 'session', version: 1, id: 'sess-round', createdAt: t0, cwd: 'D:\\workspace\\x' },
    { type: 'step/start', seq: 1, time: t0 + 1000, data: { turn: 1, step: 1 } },
    { type: 'request/header', seq: 2, time: t0 + 1010, data: { turn: 1, step: 1, header: { config: { model: 'm', provider: 'p' } } } },
    { type: 'assistant/message', seq: 3, time: t0 + 2000, data: { turn: 1, step: 1, modelRound: 1, message: { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } } } },
  ];
  const first = parseRaccoonSession(chunk1);
  assert.equal(first.requests.length, 1);
  assert.equal(first.state.steps['1:1'].emitted, 1);
  assert.equal(first.state.steps['1:1'].endedAt, t0 + 2000, 'the last message end is kept for the next chunk');

  // Chunk 2: a second round of the SAME step, no new step/start.
  const chunk2 = [
    { type: 'assistant/message', seq: 4, time: t0 + 5000, data: { turn: 1, step: 1, modelRound: 2, message: { usage: { prompt_tokens: 200, completion_tokens: 20, total_tokens: 220 } } } },
    { type: 'step/end', seq: 5, time: t0 + 5100, data: { turn: 1, step: 1 } },
  ];
  const second = parseRaccoonSession(chunk2, first.state);
  assert.equal(second.requests.length, 1);
  const round2 = second.requests[0];
  assert.equal(round2.messageIndex, 1, 'the ordinal continues across chunks');
  assert.equal(round2.durationMs, 3000, 'round 2 times from the previous message end (5000-2000), not the step start');
  assert.equal(round2.ttftMs, null, 'follow-up rounds have no own first-token latency');
});

test('raccoon parser version bump triggers a full rebuild rescan', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const sessionsDir = join(dir, 'sessions');
    const fileDir = join(sessionsDir, 'hash1');
    mkdirSync(fileDir, { recursive: true });
    writeFileSync(join(fileDir, 'session.jsonl'), jsonl(sampleRecords()), 'utf8');
    const { raccoonAdapter } = await import('../src/adapters/raccoon.mjs');
    const config = { enabled: true, sessionsDir, timezone: 'Asia/Shanghai' };
    const discovery = await raccoonAdapter.discover(config);
    const first = await raccoonAdapter.readIncremental({}, config, discovery);
    assert.equal(first.cursor.parserVersion, 3);
    assert.equal(first.rebuild, true, 'cold start under a new parser version rebuilds');
    const second = await raccoonAdapter.readIncremental(first.cursor, config, discovery);
    assert.equal(second.rebuild, false);
    assert.equal(second.events.length, 0);
    const stale = { files: first.cursor.files };
    const third = await raccoonAdapter.readIncremental(stale, config, discovery);
    assert.equal(third.rebuild, true, 'pre-version cursor forces a full rescan');
    assert.ok(third.events.length >= 2);
    assert.deepEqual(third.scannedFiles, ['hash1/session.jsonl']);
    assert.equal(third.cursor.parserVersion, 3);
  } finally {
    cleanup();
  }
});

test('D23 a rotation rebuild re-reads unchanged files before purging history', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  let db;
  try {
    const sessionsDir = join(dir, 'sessions');
    const aDir = join(sessionsDir, 'aa'.repeat(32));
    const bDir = join(sessionsDir, 'bb'.repeat(32));
    mkdirSync(aDir, { recursive: true });
    mkdirSync(bDir, { recursive: true });
    const aFile = join(aDir, 'session.jsonl');
    const bFile = join(bDir, 'session.jsonl');
    writeFileSync(aFile, jsonl(sampleRecords({ sessionId: 'sess-a', cwd: 'D:\\workspace\\a' })), 'utf8');
    writeFileSync(bFile, jsonl(sampleRecords({ sessionId: 'sess-b', cwd: 'D:\\workspace\\b' })), 'utf8');

    const config = { enabled: true, sessionsDir, timezone: 'Asia/Shanghai' };
    db = openDatabase(dbPath);
    const first = await ingestSource(db, raccoonAdapter, config);
    assert.equal(first.run.rowsNew, 4);

    const rotated = sampleRecords({ sessionId: 'sess-a-new', cwd: 'D:\\workspace\\a' }).slice(0, 8);
    writeFileSync(aFile, jsonl(rotated), 'utf8');
    const mtimes = [aFile, bFile].map((file) => statSync(file).mtimeMs);
    const second = await ingestSource(db, raccoonAdapter, config);

    assert.equal(second.run.rebuild, true);
    assert.equal(second.run.filesScanned, 2);
    assert.equal(second.run.rowsRemoved, 4);
    assert.equal(second.run.coverage.requests, 3);
    assert.equal(second.run.rowsNew, 3, 'one new A request plus both unchanged B requests');
    const rows = db.prepare('SELECT event_id, input_tokens, output_tokens FROM usage_event ORDER BY event_id').all()
      .map((row) => ({ event_id: row.event_id, input_tokens: row.input_tokens, output_tokens: row.output_tokens }));
    assert.deepEqual(rows, [
      { event_id: 'sess-a-new:1:1:1:0', input_tokens: 1000, output_tokens: 20 },
      { event_id: 'sess-b:1:1:1:0', input_tokens: 1000, output_tokens: 20 },
      { event_id: 'sess-b:1:3:2:0', input_tokens: 2000, output_tokens: 50 },
    ]);
    assert.deepEqual([aFile, bFile].map((file) => statSync(file).mtimeMs), mtimes, 'source files stay untouched');
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D23 a rebuild keeps history for a file that becomes unreadable after discovery', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  let db;
  try {
    const sessionsDir = join(dir, 'sessions');
    const aDir = join(sessionsDir, 'aa'.repeat(32));
    const bDir = join(sessionsDir, 'bb'.repeat(32));
    mkdirSync(aDir, { recursive: true });
    mkdirSync(bDir, { recursive: true });
    const aFile = join(aDir, 'session.jsonl');
    const bFile = join(bDir, 'session.jsonl');
    const bRecords = sampleRecords({ sessionId: 'sess-b', cwd: 'D:\\workspace\\b' });
    const bText = jsonl(bRecords);
    writeFileSync(aFile, jsonl(sampleRecords({ sessionId: 'sess-a', cwd: 'D:\\workspace\\a' })), 'utf8');
    writeFileSync(bFile, bText, 'utf8');

    const config = { enabled: true, sessionsDir, timezone: 'Asia/Shanghai' };
    db = openDatabase(dbPath);
    assert.equal((await ingestSource(db, raccoonAdapter, config)).run.rowsNew, 4);
    writeFileSync(aFile, jsonl(sampleRecords({ sessionId: 'sess-a-new', cwd: 'D:\\workspace\\a' }).slice(0, 8)), 'utf8');

    const faultAdapter = {
      ...raccoonAdapter,
      async discover(sourceConfig) {
        const discovery = await raccoonAdapter.discover(sourceConfig);
        unlinkSync(bFile);
        return discovery;
      },
    };
    const second = await ingestSource(db, faultAdapter, config);
    assert.equal(second.run.rebuild, true);
    assert.equal(second.run.coverage.unreadableFiles, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM usage_event WHERE session_id = 'sess-b'").get().n, 2);

    writeFileSync(bFile, bText, 'utf8');
    const third = await ingestSource(db, raccoonAdapter, config);
    assert.equal(third.run.rebuild, true, 'a restored file with a new identity is safely replayed');
    assert.equal(third.run.rowsNew, 3);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM usage_event').get().n, 3);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D25 raccoon excludes an unreadable rotated file from the rebuild purge', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const sessionsDir = join(dir, 'sessions');
    const fileDir = join(sessionsDir, 'ab'.repeat(32));
    mkdirSync(fileDir, { recursive: true });
    const full = join(fileDir, 'session.jsonl');
    writeFileSync(full, jsonl(sampleRecords()), 'utf8');
    const config = { sessionsDir };
    const first = await raccoonAdapter.readIncremental({}, config, await raccoonAdapter.discover(config));
    truncateSync(full, 0);
    const discovery = await raccoonAdapter.discover(config);
    unlinkSync(full);

    const failed = await raccoonAdapter.readIncremental(first.cursor, config, discovery);
    assert.equal(failed.rebuild, true);
    assert.deepEqual(failed.rotatedFiles, []);
    assert.deepEqual(failed.scannedFiles, []);
    assert.equal(failed.errors.length, 1);
    assert.deepEqual(failed.cursor.files[`${'ab'.repeat(32)}/session.jsonl`], first.cursor.files[`${'ab'.repeat(32)}/session.jsonl`], 'failed rebuild preserves the old cursor for replacement detection');

    writeFileSync(full, jsonl(sampleRecords({ sessionId: 'sess-recovered' })), 'utf8');
    const recovered = await raccoonAdapter.readIncremental(failed.cursor, config, await raccoonAdapter.discover(config));
    assert.equal(recovered.rebuild, true);
    assert.ok(recovered.events.length > 0);
    assert.ok(recovered.events.every((event) => event.session.id === 'sess-recovered'));
  } finally {
    cleanup();
  }
});

test('D25 raccoon keeps a stale parser version when the rebuild file is temporarily unreadable', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const sessionsDir = join(dir, 'sessions');
    const fileDir = join(sessionsDir, 'ab'.repeat(32));
    mkdirSync(fileDir, { recursive: true });
    const full = join(fileDir, 'session.jsonl');
    const moved = join(dir, 'session.moved');
    writeFileSync(full, jsonl(sampleRecords()), 'utf8');
    const config = { sessionsDir };
    const first = await raccoonAdapter.readIncremental({}, config, await raccoonAdapter.discover(config));
    const stale = { ...first.cursor, parserVersion: 2 };
    const discovery = await raccoonAdapter.discover(config);
    renameSync(full, moved);

    const failed = await raccoonAdapter.readIncremental(stale, config, discovery);
    assert.equal(failed.cursor.parserVersion, 2, 'a failed migration must remain stale');
    renameSync(moved, full);
    const recovered = await raccoonAdapter.readIncremental(failed.cursor, config, await raccoonAdapter.discover(config));
    assert.equal(recovered.rebuild, true);
    assert.equal(recovered.events.length, 2);
  } finally {
    cleanup();
  }
});

test('D34 raccoon detects an equal-size same-path replacement', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const sessionsDir = join(dir, 'sessions');
    const fileDir = join(sessionsDir, 'ab'.repeat(32));
    mkdirSync(fileDir, { recursive: true });
    const full = join(fileDir, 'session.jsonl');
    writeFileSync(full, jsonl(sampleRecords()), 'utf8');
    const config = { sessionsDir };
    const first = await raccoonAdapter.readIncremental({}, config, await raccoonAdapter.discover(config));
    writeFileSync(full, readFileSync(full, 'utf8').replaceAll('sess-1', 'sess-2'), 'utf8');

    const replaced = await raccoonAdapter.readIncremental(first.cursor, config, await raccoonAdapter.discover(config));
    assert.deepEqual(replaced.rotatedFiles, [`${'ab'.repeat(32)}/session.jsonl`]);
    assert.ok(replaced.events.length > 0);
    assert.ok(replaced.events.every((event) => event.session.id === 'sess-2'));
  } finally {
    cleanup();
  }
});

test('D34 raccoon detects a larger replacement with an unchanged head', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const sessionsDir = join(dir, 'sessions');
    const fileDir = join(sessionsDir, 'ab'.repeat(32));
    mkdirSync(fileDir, { recursive: true });
    const full = join(fileDir, 'session.jsonl');
    writeFileSync(full, jsonl(sampleRecords()), 'utf8');
    const config = { sessionsDir };
    const first = await raccoonAdapter.readIncremental({}, config, await raccoonAdapter.discover(config));
    writeFileSync(full, readFileSync(full, 'utf8').replaceAll('"kind":"completed"', '"kind":"cancelled"'), 'utf8');

    const replaced = await raccoonAdapter.readIncremental(first.cursor, config, await raccoonAdapter.discover(config));
    assert.deepEqual(replaced.rotatedFiles, [`${'ab'.repeat(32)}/session.jsonl`]);
    assert.ok(replaced.events.length > 0);
  } finally {
    cleanup();
  }
});

test('A-6 cross-chunk continuity: chunked reads emit exactly the whole-file request set', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const sessionsDir = join(dir, 'sessions');
    const dirName = 'ef'.repeat(32);
    mkdirSync(join(sessionsDir, dirName), { recursive: true });
    const file = join(sessionsDir, dirName, 'session.jsonl');
    const records = sampleRecords();
    // 四块切在两个未闭合请求的边界上：c1/c3 各停在 request/header 之后
    const chunks = [
      jsonl(records.slice(0, 4)),
      jsonl(records.slice(4, 8)),
      jsonl(records.slice(8, 13)),
      jsonl(records.slice(13)),
    ];
    let firstChunk = true;
    const result = await assertCrossChunkContinuity({
      adapter: raccoonAdapter,
      config: { enabled: true, sessionsDir, timezone: 'Asia/Shanghai' },
      chunks,
      append: (text) => {
        if (firstChunk) {
          writeFileSync(file, text, 'utf8');
          firstChunk = false;
        } else {
          writeFileSync(file, text, { flag: 'a' });
        }
      },
      reset: (parts) => writeFileSync(file, parts.join(''), 'utf8'),
    });
    assert.equal(result.streamed, 2, 'both usage-bearing requests survive the chunk boundaries');
  } finally {
    cleanup();
  }
});
