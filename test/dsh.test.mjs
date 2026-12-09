import assert from 'node:assert/strict';
import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import zlib from 'node:zlib';

import { assertCrossChunkContinuity } from '../src/adapters/base.mjs';
import { dshAdapter, decodeFrames, extractSessionEvents, normalizeDsh, parseDshSession, splitFrames } from '../src/adapters/dsh.mjs';
import { makeTempHome } from './helpers.mjs';

// dsh writes one zstd frame per append, so fixtures must do the same.
function zstdFrames(chunks) {
  return Buffer.concat(chunks.map((c) => zlib.zstdCompressSync(Buffer.from(c, 'utf8'))));
}

function jsonl(records) {
  return `${records.map((r) => JSON.stringify(r)).join('\n')}\n`;
}

function sampleSession({ id = 'session-abc', cwd = 'D:\\work\\alpha' } = {}) {
  const t0 = 1_700_000_000_000;
  return [
    { type: 'session', version: 4, id, createdAt: t0, cwd, agentPreset: 'standard' },
    { type: 'turn/start', seq: 1, time: t0, data: { turn: 1 } },
    { type: 'step/start', seq: 2, time: t0 + 1000, data: { turn: 1, step: 1 } },
    { type: 'model/selection', seq: 3, time: t0 + 1010, data: { model: 'auto/hy4free', provider: 'magpie' } },
    {
      type: 'assistant/message',
      seq: 4,
      time: t0 + 5000,
      data: {
        turn: 1,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
        // the first stream block arrives at t0+3000: ttft 2000, generation 2000
        stream: [
          { type: 'chunk', time: t0 + 3000, chunk: { index: 0, blockType: 'text' } },
          { type: 'text-chunks', time0: t0 + 3001, index: 0, dt: [], texts: [] },
          { type: 'chunk', time: t0 + 3200, chunk: { index: 1, blockType: 'text' } },
          { type: 'chunk', time: t0 + 5000, chunk: { type: 'usage' } },
        ],
        // dsh semantics: inputTokens EXCLUDES cache; total = input + cache + output
        usage: { inputTokens: 1000, outputTokens: 100, totalTokens: 2600, cacheReadTokens: 1500 },
      },
    },
    { type: 'step/end', seq: 5, time: t0 + 5200, data: { turn: 1, step: 1 } },
    { type: 'step/start', seq: 6, time: t0 + 9000, data: { turn: 1, step: 2 } },
    // second request: no cache, no usage-bearing message before the step end
    { type: 'assistant/message', seq: 7, time: t0 + 12000, data: { turn: 1, step: 2, message: { role: 'assistant', content: [] }, stream: [{ type: 'chunk', time: t0 + 10000, chunk: { index: 0, blockType: 'text' } }, { type: 'text-chunks', time0: t0 + 10001, index: 0, dt: [], texts: [] }, { type: 'chunk', time: t0 + 11000, chunk: { index: 1 } }, { type: 'chunk', time: t0 + 12000, chunk: { type: 'usage' } }], usage: { inputTokens: 2000, outputTokens: 200, totalTokens: 2200, cacheReadTokens: 0 } } },
    { type: 'step/end', seq: 8, time: t0 + 12100, data: { turn: 1, step: 2 } },
    { type: 'turn/end', seq: 9, time: t0 + 13000, data: { turn: 1, reason: { kind: 'completed' } } },
  ];
}

test('splitFrames finds every zstd frame in a multi-frame file', () => {
  const frames = ['aaa', 'bbb', 'ccc'].map((t) => zlib.zstdCompressSync(Buffer.from(t, 'utf8')));
  const buf = Buffer.concat(frames);
  const starts = splitFrames(buf);
  assert.equal(starts.length, 3, 'three appends produce three frames');
  assert.deepEqual(starts, [0, frames[0].length, frames[0].length + frames[1].length]);

  // A single-frame file is still one frame.
  assert.deepEqual(splitFrames(frames[0]), [0]);
  // Not a zstd file at all.
  assert.deepEqual(splitFrames(Buffer.from('plain text')), []);
});

test('decodeFrames concatenates every frame instead of only the first', () => {
  const chunks = ['{"a":1}\n', '{"b":2}\n', '{"c":3}\n'];
  const buf = zstdFrames(chunks);
  const { text, decoded } = decodeFrames(buf);
  assert.equal(text, chunks.join(''), 'all frames decoded, in order');
  assert.equal(decoded, 3, 'every good frame is counted for the cursor');

  // Regression: one frame alone carries one line, so a decoder that stops at
  // the first frame loses data. Decoding frame by frame is what keeps the
  // other two. Whole-buffer zstdDecompressSync is not a usable reference here:
  // it stops at the first frame on some runtimes and concatenates all of them
  // on others, so asserting its output would pin a runtime detail.
  const starts = splitFrames(buf);
  const firstOnly = zlib.zstdDecompressSync(buf.subarray(starts[0], starts[1])).toString('utf8');
  assert.equal(firstOnly, chunks[0], 'the first frame alone carries only the first line');
});

test('parseDshSession maps dsh usage semantics onto lens tokens', () => {
  const parsed = parseDshSession(sampleSession());
  assert.equal(parsed.session.id, 'session-abc');
  assert.equal(parsed.session.cwd, 'D:\\work\\alpha');
  assert.equal(parsed.steps.total, 2);
  assert.equal(parsed.requests.length, 2);

  const [first, second] = parsed.requests;
  // dsh: inputTokens excludes cache. lens: input INCLUDES cache (cache is a subset).
  assert.equal(first.raw.inputTokens, 1000);
  assert.equal(first.inputTokens, 2500, 'input = uncached + cacheRead');
  assert.equal(first.cacheReadTokens, 1500);
  assert.equal(first.outputTokens, 100);
  assert.equal(first.totalTokens, 2600, 'total preserved = 1000+1500+100');
  // Timing is derived from step/start -> first stream block -> message.
  assert.equal(first.ttftMs, 2000);
  assert.equal(first.durationMs, 4000);
  assert.equal(first.generationMs, 2000);
  assert.equal(second.inputTokens, 2000);
  assert.equal(second.cacheReadTokens, 0);
});

test('normalizeDsh emits lens events with recorded tokens and approx timing', () => {
  const parsed = parseDshSession(sampleSession());
  const event = normalizeDsh(parsed.requests[0], {
    sessionId: parsed.session.id,
    cwd: parsed.session.cwd,
    relPath: 'x/session.v4.jsonl.zstd',
  });
  assert.equal(event.source, 'dsh');
  assert.equal(event.event_id, 'session-abc:1:1:1');
  assert.equal(event.session_id, 'session-abc');
  // The adapter keeps the raw casing; grouping normalizes it downstream.
  assert.equal(event.project_key, 'D--work-alpha');
  assert.equal(event.project_path, 'D:\\work\\alpha');
  assert.equal(event.model_raw, 'auto/hy4free');
  assert.equal(event.provider, 'magpie');
  assert.equal(event.input_tokens, 2500);
  assert.equal(event.cache_read_tokens, 1500);
  assert.equal(event.output_tokens, 100);
  assert.equal(event.total_tokens, 2600);
  assert.equal(event.token_quality, 'recorded');
  assert.equal(event.timing_quality, 'approx');
  assert.equal(event.duration_ms, 4000);
  assert.equal(event.generation_ms, 2000);
  assert.equal(event.output_tps, 50, 'generation excludes the first-block wait');
  assert.equal(event.agent_role, 'main');
  // calibers stay consistent: cache is a subset of input
  assert.ok(event.cache_read_tokens <= event.input_tokens);
  assert.ok(event.raw_ref.startsWith('x/session.v4.jsonl.zstd:'));
});

test('dsh without a stream anchor keeps ttft null and uses the whole window as the bound', () => {
  const t0 = 1_700_000_000_000;
  const records = [
    { type: 'session', version: 4, id: 's-anchor', createdAt: t0, cwd: 'D:\\work\\alpha' },
    { type: 'step/start', seq: 1, time: t0, data: { turn: 1, step: 1 } },
    {
      type: 'assistant/message',
      seq: 2,
      time: t0 + 4000,
      data: {
        turn: 1,
        step: 1,
        message: { role: 'assistant', content: [] },
        usage: { inputTokens: 10, outputTokens: 80, totalTokens: 90, cacheReadTokens: 0 },
      },
    },
    { type: 'step/end', seq: 3, time: t0 + 4100, data: { turn: 1, step: 1 } },
  ];
  const request = parseDshSession(records).requests[0];
  assert.equal(request.ttftMs, null, 'no first-block marker means no ttft');
  assert.equal(request.durationMs, 4000);
  assert.equal(request.generationMs, 4000, 'the whole window is the lower bound');
  const event = normalizeDsh(request, { sessionId: 's-anchor', cwd: 'D:\\work\\alpha' });
  assert.equal(event.output_tps, (80 * 1000) / 4000);
});

test('dsh first block outside the step window does not mint a split', () => {
  const t0 = 1_700_000_000_000;
  const records = [
    { type: 'session', version: 4, id: 's-bad-anchor', createdAt: t0, cwd: 'D:\\work\\alpha' },
    { type: 'step/start', seq: 1, time: t0, data: { turn: 1, step: 1 } },
    {
      type: 'assistant/message',
      seq: 2,
      time: t0 + 4000,
      data: {
        turn: 1,
        step: 1,
        message: { role: 'assistant', content: [] },
        stream: [
          { type: 'chunk', time: t0 + 5000 },
          { type: 'chunk', time: t0 + 5010 },
          { type: 'chunk', time: t0 + 5020 },
        ],
        usage: { inputTokens: 10, outputTokens: 80, totalTokens: 90, cacheReadTokens: 0 },
      },
    },
    { type: 'step/end', seq: 3, time: t0 + 4100, data: { turn: 1, step: 1 } },
  ];
  const request = parseDshSession(records).requests[0];
  assert.equal(request.ttftMs, null);
  assert.equal(request.generationMs, 4000, 'invalid anchor falls back to the whole window');
});

test('dsh ignores replayed streams whose block times collapse to the end', () => {
  const t0 = 1_700_000_000_000;
  const records = [
    { type: 'session', version: 4, id: 's-replay', createdAt: t0, cwd: 'D:\\work\\alpha' },
    { type: 'step/start', seq: 1, time: t0, data: { turn: 1, step: 1 } },
    {
      type: 'assistant/message',
      seq: 2,
      time: t0 + 5000,
      data: {
        turn: 1,
        step: 1,
        message: { role: 'assistant', content: [] },
        // a replayed response rewrites every block time to the completion instant
        stream: [
          { type: 'chunk', time: t0 + 4999 },
          { type: 'chunk', time: t0 + 4999 },
          { type: 'chunk', time: t0 + 5000 },
          { type: 'chunk', time: t0 + 5000 },
        ],
        usage: { inputTokens: 10, outputTokens: 300, totalTokens: 310, cacheReadTokens: 0 },
      },
    },
    { type: 'step/end', seq: 3, time: t0 + 5100, data: { turn: 1, step: 1 } },
  ];
  const request = parseDshSession(records).requests[0];
  assert.equal(request.ttftMs, null, 'collapsed block times are not a first-token marker');
  assert.equal(request.generationMs, 5000, 'falls back to the whole window');
});

test('dsh batch deliveries keep the whole window instead of an impossible rate', () => {
  const t0 = 1_700_000_000_000;
  const records = [
    { type: 'session', version: 4, id: 's-batch', createdAt: t0, cwd: 'D:\\work\\alpha' },
    { type: 'step/start', seq: 1, time: t0, data: { turn: 1, step: 1 } },
    {
      type: 'assistant/message',
      seq: 2,
      time: t0 + 10000,
      data: {
        turn: 1,
        step: 1,
        message: { role: 'assistant', content: [] },
        // 5000 tokens arriving inside a 50 ms block span is not a stream
        stream: [
          { type: 'chunk', time: t0 + 9950 },
          { type: 'chunk', time: t0 + 9980 },
          { type: 'chunk', time: t0 + 10000 },
        ],
        usage: { inputTokens: 10, outputTokens: 5000, totalTokens: 5010, cacheReadTokens: 0 },
      },
    },
    { type: 'step/end', seq: 3, time: t0 + 10100, data: { turn: 1, step: 1 } },
  ];
  const request = parseDshSession(records).requests[0];
  assert.equal(request.ttftMs, null, 'no meaningful first-token wait');
  assert.equal(request.generationMs, 10000, 'falls back to the whole window');
  const event = normalizeDsh(request, { sessionId: 's-batch', cwd: 'D:\\work\\alpha' });
  assert.equal(event.output_tps, 500, 'lower bound from the whole window');
});

test('dsh takes the model from request/header when no selection is written', () => {
  const t0 = 1_700_000_000_000;
  const records = [
    { type: 'session', version: 4, id: 'session-hdr', createdAt: t0, cwd: 'D:\\work\\alpha' },
    { type: 'turn/start', seq: 1, time: t0, data: { turn: 1 } },
    { type: 'step/start', seq: 2, time: t0 + 1000, data: { turn: 1, step: 1 } },
    { type: 'request/header', seq: 3, time: t0 + 1010, data: { header: { config: { provider: 'magpie', model: 'auto/deepseek-v4.1-flash' } } } },
    { type: 'assistant/message', seq: 4, time: t0 + 3000, data: { turn: 1, step: 1, message: { role: 'assistant', content: [] }, usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110, cacheReadTokens: 0 } } },
    { type: 'step/end', seq: 5, time: t0 + 3100, data: { turn: 1, step: 1 } },
  ];

  const parsed = parseDshSession(records);
  assert.equal(parsed.requests.length, 1);
  assert.equal(parsed.requests[0].model, 'auto/deepseek-v4.1-flash', 'header supplies the dispatched model');
  assert.equal(parsed.requests[0].provider, 'magpie');
  assert.equal(parsed.requests[0].durationMs, 2000);

  // A later header wins over an earlier selection: the dispatched model is the
  // one the usage belongs to.
  const mixed = [
    ...records.slice(0, 2),
    { type: 'model/selection', seq: 30, time: t0 + 900, data: { model: 'group/auto-x', provider: 'magpie' } },
    ...records.slice(2),
  ];
  assert.equal(parseDshSession(mixed).requests[0].model, 'auto/deepseek-v4.1-flash');
});

test('D49 dsh reads string turn/step instead of dropping the record silently', () => {
  const t0 = 1_700_000_000_000;
  const records = [
    { type: 'session', version: 4, id: 'session-str', createdAt: t0, cwd: 'D:\\work\\alpha' },
    { type: 'turn/start', seq: 1, time: t0, data: { turn: 1 } },
    { type: 'step/start', seq: 2, time: t0 + 1000, data: { turn: '1', step: '1' } },
    { type: 'model/selection', seq: 3, time: t0 + 1010, data: { turn: '1', model: 'auto/str', provider: 'magpie' } },
    {
      type: 'assistant/message',
      seq: 4,
      time: t0 + 3000,
      data: {
        turn: '1',
        step: '1',
        message: { role: 'assistant', content: [] },
        usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110, cacheReadTokens: 0 },
      },
    },
    { type: 'step/end', seq: 5, time: t0 + 3100, data: { turn: '1', step: '1' } },
  ];

  const parsed = parseDshSession(records);
  assert.equal(parsed.badLines, 0, 'a numeric string is not a bad line');
  assert.equal(parsed.requests.length, 1, 'the record is ingested, not dropped');
  assert.equal(parsed.requests[0].turn, 1);
  assert.equal(parsed.requests[0].step, 1);
  assert.equal(parsed.requests[0].model, 'auto/str');
  assert.equal(parsed.requests[0].inputTokens, 100);
});

test('D49 dsh counts a step-scoped record with an unreadable turn as a bad line', () => {
  const parsed = parseDshSession([
    { type: 'step/start', time: 1_700_000_001_000, data: { turn: 'nope', step: 1 } },
    { type: 'assistant/message', time: 1_700_000_002_000, data: { step: 1, usage: { inputTokens: 5, outputTokens: 1 } } },
  ]);
  assert.equal(parsed.badLines, 2, 'each unplaceable step-scoped record is accounted for');
  assert.equal(parsed.requests.length, 0);

  // Turn-level records carry no step and are not losses.
  const turnOnly = parseDshSession([
    { type: 'turn/start', time: 1_700_000_000_000, data: { turn: 1 } },
    { type: 'turn/end', time: 1_700_000_009_000, data: { turn: 1 } },
  ]);
  assert.equal(turnOnly.badLines, 0);
});

test('parseDshSession reports steps without usage instead of dropping them', () => {
  const records = [
    ...sampleSession(),
    { type: 'step/start', seq: 10, time: 1_700_000_020_000, data: { turn: 2, step: 1 } },
    { type: 'tool/call', seq: 11, time: 1_700_000_020_100, data: { turn: 2, step: 1 } },
    { type: 'step/end', seq: 12, time: 1_700_000_021_000, data: { turn: 2, step: 1 } },
  ];
  const parsed = parseDshSession(records);
  assert.equal(parsed.steps.total, 3);
  assert.equal(parsed.steps.withUsage, 2);
  assert.deepEqual(parsed.steps.skippedNoUsage, ['2:1']);
});

test('parseDshSession reports a started step without a timestamp and carries it across frames', () => {
  const parsed = parseDshSession([
    { type: 'step/start', data: { turn: 1, step: 1 } },
  ]);
  assert.equal(parsed.steps.total, 1);
  assert.equal(parsed.steps.withUsage, 0);
  assert.deepEqual(parsed.steps.skippedNoUsage, ['1:1']);
  assert.equal(parsed.state.steps['1:1'].started, true);

  const resumed = parseDshSession([
    { type: 'tool/call', data: { turn: 1, step: 1 } },
  ], parsed.state);
  assert.deepEqual(resumed.steps.skippedNoUsage, ['1:1']);

  const orphan = parseDshSession([
    { type: 'step/end', data: { turn: 2, step: 1 } },
  ]);
  assert.equal(orphan.steps.total, 0);
  assert.deepEqual(orphan.steps.skippedNoUsage, []);
});

test('extractSessionEvents tolerates torn JSONL lines and unknown records', () => {
  const text = `${jsonl(sampleSession())}{"type":"assistant/message","seq":99,"time":1,"data":{"turn":9,"step":9`;
  const parsed = parseDshSession(text);
  assert.equal(parsed.badLines, 1);
  assert.equal(parsed.requests.length, 2);
});

test('dsh adapter discovers .zstd sessions and decodes them incrementally', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const sessionsDir = join(dir, 'sessions');
    const proj = '--D-work-alpha--';
    const sess = 'session-abc';
    const fileDir = join(sessionsDir, proj, sess);
    mkdirSync(fileDir, { recursive: true });
    const file = join(fileDir, 'session.v4.jsonl.zstd');

    const head = sampleSession().slice(0, 3);
    writeFileSync(file, zstdFrames([jsonl(head)]));

    const config = { enabled: true, sessionsDir, timezone: 'Asia/Shanghai' };
    const discovery = await dshAdapter.discover(config);
    assert.equal(discovery.available, true);
    assert.equal(discovery.files.length, 1);
    assert.equal(discovery.files[0].relPath, `${proj}/${sess}/session.v4.jsonl.zstd`);

    // First read: no usage yet (only header + turn/step start).
    const first = await dshAdapter.readIncremental({}, config, discovery);
    assert.equal(first.events.length, 0);
    assert.equal(first.coverage.steps, 1);
    assert.equal(first.coverage.stepsWithUsage, 0);
    assert.equal(first.cursor.files[`${proj}/${sess}/session.v4.jsonl.zstd`].frames, 1);
    assert.ok(first.cursor.files[`${proj}/${sess}/session.v4.jsonl.zstd`].identity);
    assert.ok(first.cursor.files[`${proj}/${sess}/session.v4.jsonl.zstd`].head);
    assert.equal(typeof first.guard?.validate, 'function');

    // Append one frame containing the completed request.
    const rest = sampleSession().slice(3);
    writeFileSync(file, zstdFrames([jsonl(rest)]), { flag: 'a' });
    const second = await dshAdapter.readIncremental(first.cursor, config);
    assert.equal(second.events.length, 2, 'both requests decoded after the append');
    assert.equal(second.cursor.files[`${proj}/${sess}/session.v4.jsonl.zstd`].frames, 2);

    // Normalization keeps the lens caliber.
    const event = dshAdapter.normalize(second.events[0], config);
    assert.equal(event.input_tokens, 2500);
    assert.equal(event.total_tokens, 2600);

    // Re-running with the same cursor changes nothing.
    const third = await dshAdapter.readIncremental(second.cursor, config);
    assert.equal(third.events.length, 0);
  } finally {
    cleanup();
  }
});

test('A04 dsh detects a same-size replacement through the shared file identity guard', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const sessionsDir = join(dir, 'sessions');
    const relPath = '--D-work-alpha--/session-abc/session.v4.jsonl.zstd';
    const fileDir = join(sessionsDir, '--D-work-alpha--', 'session-abc');
    mkdirSync(fileDir, { recursive: true });
    const file = join(fileDir, 'session.v4.jsonl.zstd');
    const original = sampleSession();
    original[0].padding = 'x'.repeat(20);
    writeFileSync(file, zstdFrames([jsonl(original)]));
    const config = { enabled: true, sessionsDir, timezone: 'Asia/Shanghai' };
    const first = await dshAdapter.readIncremental({}, config, await dshAdapter.discover(config));
    const beforeSize = statSync(file).size;
    const changed = structuredClone(original);
    let replacement;
    let replacementInput;
    for (let input = 1001; input <= 1200 && !replacement; input += 1) {
      changed[4].data.usage.inputTokens = input;
      for (let padding = 0; padding <= 64; padding += 1) {
        changed[0].padding = 'x'.repeat(padding);
        const candidate = zstdFrames([jsonl(changed)]);
        if (candidate.length === beforeSize) {
          replacement = candidate;
          replacementInput = input;
          break;
        }
      }
    }
    assert.ok(replacement, 'fixture must preserve the compressed file size');
    writeFileSync(file, replacement);
    assert.equal(statSync(file).size, beforeSize);
    const second = await dshAdapter.readIncremental(first.cursor, config, await dshAdapter.discover(config));
    assert.deepEqual(second.rotatedFiles, [relPath]);
    assert.equal(second.events.length, 2);
    assert.equal(dshAdapter.normalize(second.events[0], config).input_tokens, replacementInput + 1500);
  } finally {
    cleanup();
  }
});

test('dsh carries model selection and step start across a frame boundary', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const sessionsDir = join(dir, 'sessions');
    const relPath = '--D-work-alpha--/session-abc/session.v4.jsonl.zstd';
    const fileDir = join(sessionsDir, '--D-work-alpha--', 'session-abc');
    mkdirSync(fileDir, { recursive: true });
    const file = join(fileDir, 'session.v4.jsonl.zstd');
    const records = sampleSession();

    // Frame 1 ends right after model/selection: the step is still open.
    writeFileSync(file, zstdFrames([jsonl(records.slice(0, 4))]));
    const config = { enabled: true, sessionsDir, timezone: 'Asia/Shanghai' };
    const first = await dshAdapter.readIncremental({}, config, await dshAdapter.discover(config));
    assert.equal(first.events.length, 0);

    const saved = first.cursor.files[relPath].parseState;
    assert.equal(saved.model, 'auto/hy4free', 'model selection is kept for later frames');
    assert.equal(saved.steps['1:1'].startedAt, 1_700_000_001_000, 'the open step keeps its start time');

    // Frame 2 only holds replies; model and start time must come from the cursor.
    writeFileSync(file, zstdFrames([jsonl(records.slice(4))]), { flag: 'a' });
    // Round-trip through JSON: this is what SQLite persistence does to the cursor.
    const cursor = JSON.parse(JSON.stringify(first.cursor));
    const second = await dshAdapter.readIncremental(cursor, config, await dshAdapter.discover(config));

    assert.equal(second.events.length, 2);
    const [one, two] = second.events.map((e) => dshAdapter.normalize(e, config));
    assert.equal(one.model_raw, 'auto/hy4free', 'model survives the frame boundary');
    assert.equal(one.ttft_ms, 2000, 'step start from the previous frame anchors the first-block wait');
    assert.equal(one.duration_ms, 4000);
    assert.equal(two.model_raw, 'auto/hy4free');
    assert.equal(two.ttft_ms, 1000);
    assert.equal(two.duration_ms, 3000);

    assert.deepEqual(second.cursor.files[relPath].parseState.steps, {}, 'closed steps are dropped from the cursor');
  } finally {
    cleanup();
  }
});

test('dsh continues step ordinals across frames instead of colliding', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const sessionsDir = join(dir, 'sessions');
    const relPath = '--D-work-alpha--/session-abc/session.v4.jsonl.zstd';
    const fileDir = join(sessionsDir, '--D-work-alpha--', 'session-abc');
    mkdirSync(fileDir, { recursive: true });
    const file = join(fileDir, 'session.v4.jsonl.zstd');
    const records = sampleSession();

    // Frame 1 emits the first usage of step 1:1 and leaves the step open.
    writeFileSync(file, zstdFrames([jsonl(records.slice(0, 5))]));
    const config = { enabled: true, sessionsDir, timezone: 'Asia/Shanghai' };
    const first = await dshAdapter.readIncremental({}, config, await dshAdapter.discover(config));
    assert.equal(first.events.length, 1);
    assert.equal(first.events[0].request.ordinal, 1);
    assert.equal(first.cursor.files[relPath].parseState.steps['1:1'].emitted, 1);

    // Frame 2 carries a second usage-bearing message of the same step.
    const extra = { ...records[4], seq: 50, time: 1_700_000_006_000 };
    const tail = [extra, { ...records[5], time: 1_700_000_006_100 }];
    writeFileSync(file, zstdFrames([jsonl(tail)]), { flag: 'a' });

    const second = await dshAdapter.readIncremental(JSON.parse(JSON.stringify(first.cursor)), config, await dshAdapter.discover(config));
    assert.equal(second.events.length, 1);
    assert.equal(second.events[0].request.ordinal, 2, 'the ordinal continues instead of restarting at 1');
    const event = dshAdapter.normalize(second.events[0], config);
    assert.ok(event.event_id.endsWith(':1:1:2'), 'the new event id cannot collide with the stored one');
    assert.equal(event.duration_ms, 1000, 'timing continues from the previous message');
    assert.equal(event.ttft_ms, null, 'ttft belongs to the first request of a step only');
  } finally {
    cleanup();
  }
});

test('dsh cold start and stale cursors rebuild with a scoped purge list', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const sessionsDir = join(dir, 'sessions');
    const relPath = '--D-work-alpha--/session-abc/session.v4.jsonl.zstd';
    const fileDir = join(sessionsDir, '--D-work-alpha--', 'session-abc');
    mkdirSync(fileDir, { recursive: true });
    writeFileSync(join(fileDir, 'session.v4.jsonl.zstd'), zstdFrames([jsonl(sampleSession())]));

    const config = { enabled: true, sessionsDir, timezone: 'Asia/Shanghai' };
    const discovery = await dshAdapter.discover(config);

    const first = await dshAdapter.readIncremental({}, config, discovery);
    assert.equal(first.rebuild, true, 'cold start under a new parser version rebuilds');
    const parserVersion = first.cursor.parserVersion;
    assert.ok(Number.isInteger(parserVersion) && parserVersion >= 5, 'cursor carries the current cross-frame parser version');
    assert.equal(first.events.length, 2);
    assert.deepEqual(first.scannedFiles, [relPath], 'purge is scoped to the files just read');

    const second = await dshAdapter.readIncremental(first.cursor, config, discovery);
    assert.equal(second.rebuild, false, 'a current cursor stays incremental');
    assert.equal(second.events.length, 0);

    // A v1 cursor stored only `files`; it must re-emit the whole session.
    const stale = { files: first.cursor.files };
    const third = await dshAdapter.readIncremental(stale, config, discovery);
    assert.equal(third.rebuild, true);
    assert.equal(third.events.length, 2, 'every request is decoded again');
    assert.deepEqual(third.scannedFiles, [relPath]);
    assert.equal(third.cursor.parserVersion, parserVersion);
  } finally {
    cleanup();
  }
});

test('D120 a failed DSH upgrade decode keeps the old parser version pending', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const sessionsDir = join(dir, 'sessions');
    const fileDir = join(sessionsDir, '--D-work-alpha--', 'session-abc');
    mkdirSync(fileDir, { recursive: true });
    const full = join(fileDir, 'session.v4.jsonl.zstd');
    writeFileSync(full, zstdFrames([jsonl(sampleSession())]));
    const config = { enabled: true, sessionsDir, timezone: 'Asia/Shanghai' };
    const discovery = await dshAdapter.discover(config);
    rmSync(full);

    const result = await dshAdapter.readIncremental({ files: {}, parserVersion: 1 }, config, discovery);
    assert.equal(result.cursor.parserVersion, 1, 'a failed file must not let the upgrade commit');
    assert.equal(result.errors.length, 1, 'a failed file must be observable');
    assert.equal(result.rebuild, true);
    assert.deepEqual(result.scannedFiles, []);
  } finally {
    cleanup();
  }
});

test('D152 zstd frame count and decoded size are bounded', () => {
  const buf = zstdFrames([jsonl(sampleSession()), jsonl(sampleSession()), jsonl(sampleSession())]);
  assert.throws(() => splitFrames(buf, 0, { maxFrames: 2 }), /frame limit/i);
  assert.throws(() => decodeFrames(buf, { maxDecodedBytes: 16 }), /decoded size limit/i);
});

test('dsh reports a truncated session as rotated and rebuilds it', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const sessionsDir = join(dir, 'sessions');
    const relPath = '--D-work-alpha--/session-abc/session.v4.jsonl.zstd';
    const file = join(sessionsDir, '--D-work-alpha--', 'session-abc', 'session.v4.jsonl.zstd');
    mkdirSync(join(sessionsDir, '--D-work-alpha--', 'session-abc'), { recursive: true });
    writeFileSync(file, zstdFrames([jsonl(sampleSession())]));

    const config = { enabled: true, sessionsDir, timezone: 'Asia/Shanghai' };
    const first = await dshAdapter.readIncremental({}, config, await dshAdapter.discover(config));
    assert.equal(first.events.length, 2);

    // Truncate and start over: the session is rewritten, not appended to.
    const fresh = sampleSession().slice(0, 6);
    writeFileSync(file, zstdFrames([jsonl(fresh)]));

    const second = await dshAdapter.readIncremental(first.cursor, config, await dshAdapter.discover(config));
    assert.deepEqual(second.rotatedFiles, [relPath]);
    assert.equal(second.rebuild, true, 'rotation rebuilds rather than appending duplicates');
    assert.deepEqual(second.scannedFiles, [relPath]);
    assert.equal(second.events.length, 1, 'only the truncated session content is emitted');
  } finally {
    cleanup();
  }
});

test('dsh keeps unreadable files out of scannedFiles so rebuild cannot purge them', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const sessionsDir = join(dir, 'sessions');
    const readableRel = 'proj-a/sess-a/session.v4.jsonl.zstd';
    const goneRel = 'proj-b/sess-b/session.v4.jsonl.zstd';
    for (const [rel, id] of [[readableRel, 'sess-a'], [goneRel, 'sess-b']]) {
      const filePath = join(sessionsDir, ...rel.split('/'));
      mkdirSync(join(filePath, '..'), { recursive: true });
      writeFileSync(filePath, zstdFrames([jsonl(sampleSession({ id }))]));
    }

    const config = { enabled: true, sessionsDir, timezone: 'Asia/Shanghai' };
    const discovery = await dshAdapter.discover(config);
    assert.equal(discovery.files.length, 2);

    // Vanish between discovery and read: the read fails with ENOENT.
    rmSync(join(sessionsDir, ...goneRel.split('/')));

    const run = await dshAdapter.readIncremental({}, config, discovery);
    assert.equal(run.rebuild, true);
    assert.deepEqual(run.scannedFiles, [readableRel], 'the failed file must not be purged');
    assert.ok(!(goneRel in run.cursor.files), 'and it must not be marked as read');
    assert.equal(run.events.length, 2);
  } finally {
    cleanup();
  }
});

test('dsh keeps a file whose frames all fail outside the purge scope', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const sessionsDir = join(dir, 'sessions');
    const relPath = '--D-work-alpha--/session-abc/session.v4.jsonl.zstd';
    const file = join(sessionsDir, '--D-work-alpha--', 'session-abc', 'session.v4.jsonl.zstd');
    mkdirSync(join(sessionsDir, '--D-work-alpha--', 'session-abc'), { recursive: true });
    writeFileSync(file, zstdFrames([jsonl(sampleSession())]));

    const config = { enabled: true, sessionsDir, timezone: 'Asia/Shanghai' };
    const first = await dshAdapter.readIncremental({}, config, await dshAdapter.discover(config));
    assert.equal(first.events.length, 2);

    // A frame header with nothing decodable behind it: every frame is torn.
    writeFileSync(file, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x01, 0x02]));

    const second = await dshAdapter.readIncremental(first.cursor, config, await dshAdapter.discover(config));
    assert.equal(second.rebuild, true);
    assert.ok(second.coverage.badFrames > 0, 'the torn frame is reported');
    assert.equal(second.errors.length, 1, 'the unreadable file is reported, not silently skipped (ROB-05)');
    assert.match(second.errors[0], /no decodable frames/);
    assert.deepEqual(second.scannedFiles, [], 'nothing was re-emitted, so nothing may be purged');
    assert.ok(!(relPath in second.cursor.files), 'the file is retried next round');
  } finally {
    cleanup();
  }
});

test('D02 a torn trailing frame is re-read once the writer completes it', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const sessionsDir = join(dir, 'sessions');
    const relPath = '--D-work-alpha--/session-torn/session.v4.jsonl.zstd';
    const file = join(sessionsDir, '--D-work-alpha--', 'session-torn', 'session.v4.jsonl.zstd');
    mkdirSync(join(sessionsDir, '--D-work-alpha--', 'session-torn'), { recursive: true });
    const records = sampleSession();
    const frame1 = zstdFrames([jsonl(records.slice(0, 5))]);
    writeFileSync(file, frame1);

    const config = { enabled: true, sessionsDir, timezone: 'Asia/Shanghai' };
    const first = await dshAdapter.readIncremental({}, config, await dshAdapter.discover(config));
    assert.equal(first.events.length, 1);
    assert.equal(first.cursor.files[relPath].frames, 1);

    // A half-written second frame: magic plus a few bytes, nothing decodable.
    writeFileSync(file, Buffer.concat([frame1, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x01, 0x02])]));
    const second = await dshAdapter.readIncremental(JSON.parse(JSON.stringify(first.cursor)), config, await dshAdapter.discover(config));
    assert.equal(second.coverage.badFrames, 1, 'the torn frame is reported');
    assert.equal(second.cursor.files[relPath].frames, 1, 'a torn frame must NOT advance the resume index');
    assert.equal(second.events.length, 0);

    // The writer completes the frame in place (same frame position, now valid).
    const frame2 = zstdFrames([jsonl(records.slice(5))]);
    writeFileSync(file, Buffer.concat([frame1, frame2]));
    const third = await dshAdapter.readIncremental(JSON.parse(JSON.stringify(second.cursor)), config, await dshAdapter.discover(config));
    assert.equal(third.events.length, 1, 'the completed frame content must be ingested, not skipped forever');
    assert.equal(third.cursor.files[relPath].frames, 2);
    const event = dshAdapter.normalize(third.events[0], config);
    assert.equal(event.input_tokens, 2000);
    assert.equal(event.total_tokens, 2200);

    const fourth = await dshAdapter.readIncremental(JSON.parse(JSON.stringify(third.cursor)), config, await dshAdapter.discover(config));
    assert.equal(fourth.events.length, 0, 'no re-emission after the frame is consumed');
  } finally {
    cleanup();
  }
});

test('D04 a structurally torn frame counts as bad even when decompression returns empty', () => {
  // Node >= 24.15 returns an empty buffer instead of throwing for this input;
  // the frame-structure check must catch it regardless of runtime behavior.
  const torn = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x01, 0x02]);
  let bad = 0;
  const { text, decoded } = decodeFrames(torn, { onBadFrame: () => { bad += 1; } });
  assert.equal(bad, 1, 'the torn frame is counted');
  assert.equal(decoded, 0);
  assert.equal(text, '');

  // A truncated REAL frame (valid header, missing tail bytes) is also bad,
  // even though the runtime would silently return a prefix of its content.
  const good = zlib.zstdCompressSync(Buffer.from('{"type":"session","id":"x"}\n', 'utf8'));
  const cut = good.subarray(0, good.length - 2);
  let bad2 = 0;
  const r2 = decodeFrames(cut, { onBadFrame: () => { bad2 += 1; } });
  assert.equal(bad2, 1, 'a truncated frame is torn by structure, not by throw');
  assert.equal(r2.decoded, 0);
  assert.equal(r2.text, '', 'no partial content may leak into the parse');

  // A legal empty append (zero-byte content frame) stays good.
  const empty = zlib.zstdCompressSync(Buffer.alloc(0));
  let bad3 = 0;
  const r3 = decodeFrames(empty, { onBadFrame: () => { bad3 += 1; } });
  assert.equal(bad3, 0, 'a legal empty frame is not torn');
  assert.equal(r3.decoded, 1);
});

test('D02 a mid-file bad frame never makes the next read re-decode good frames', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const sessionsDir = join(dir, 'sessions');
    const relPath = '--D-work-alpha--/session-mid/session.v4.jsonl.zstd';
    const file = join(sessionsDir, '--D-work-alpha--', 'session-mid', 'session.v4.jsonl.zstd');
    mkdirSync(join(sessionsDir, '--D-work-alpha--', 'session-mid'), { recursive: true });
    const records = sampleSession();
    const frame1 = zstdFrames([jsonl(records.slice(0, 5))]);
    const frame2 = zstdFrames([jsonl(records.slice(5))]);
    // A torn frame sandwiched between two good ones: the resume index must
    // point past frame2 (the last good frame), not count good frames.
    const torn = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x01, 0x02]);
    writeFileSync(file, Buffer.concat([frame1, torn, frame2]));
    const config = { enabled: true, sessionsDir, timezone: 'Asia/Shanghai' };
    const first = await dshAdapter.readIncremental({}, config, await dshAdapter.discover(config));
    assert.equal(first.events.length, 2, 'both good frames are decoded');
    assert.equal(first.coverage.badFrames, 1, 'the sandwiched torn frame is reported');
    assert.equal(first.cursor.files[relPath].frames, 3, 'resume index points past the last good frame (offsets index, not good count)');

    // Append a third good frame; the next read must decode ONLY it.
    const extra = [
      { type: 'step/start', seq: 20, time: 1_700_000_020_000, data: { turn: 2, step: 1 } },
      { type: 'assistant/message', seq: 21, time: 1_700_000_023_000, data: { turn: 2, step: 1, message: { role: 'assistant', content: [] }, usage: { inputTokens: 500, outputTokens: 50, totalTokens: 550, cacheReadTokens: 0 } } },
      { type: 'step/end', seq: 22, time: 1_700_000_023_100, data: { turn: 2, step: 1 } },
    ];
    writeFileSync(file, zstdFrames([jsonl(extra)]), { flag: 'a' });
    const second = await dshAdapter.readIncremental(JSON.parse(JSON.stringify(first.cursor)), config, await dshAdapter.discover(config));
    assert.equal(second.events.length, 1, 'only the new frame is decoded; old good frames are not re-emitted');
    assert.equal(second.coverage.badFrames, 0, 'the already-skipped torn frame is not re-counted');
    assert.equal(second.cursor.files[relPath].frames, 4);
  } finally {
    cleanup();
  }
});

test('dsh fails loudly when the runtime lacks built-in zstd', async () => {
  const { assertZstdAvailable } = await import('../src/adapters/dsh.mjs');
  // Current runtime has zstd, so the guard passes here.
  assert.doesNotThrow(() => assertZstdAvailable());

  // Simulate an old runtime: hide the API and expect an explicit error rather
  // than a silent "every frame is bad" empty ingest.
  const original = zlib.zstdDecompressSync;
  try {
    delete zlib.zstdDecompressSync;
    assert.throws(() => assertZstdAvailable(), /built-in zstd/i);
    assert.throws(() => decodeFrames(Buffer.from('x')), /built-in zstd/i);
  } finally {
    zlib.zstdDecompressSync = original;
  }
});

test('A-6 cross-chunk continuity: frame-boundary reads emit exactly the whole-file request set', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const sessionsDir = join(dir, 'sessions');
    const fileDir = join(sessionsDir, '--D-work-alpha--', 'session-cross');
    mkdirSync(fileDir, { recursive: true });
    const file = join(fileDir, 'session.v4.jsonl.zstd');
    const records = sampleSession();
    // 四帧切在 open step 的边界上：c1 停在 model/selection 之后，c3 停在 step/start 之后
    const chunks = [
      jsonl(records.slice(0, 4)),
      jsonl(records.slice(4, 6)),
      jsonl(records.slice(6, 9)),
      jsonl(records.slice(9)),
    ];
    let firstChunk = true;
    const result = await assertCrossChunkContinuity({
      adapter: dshAdapter,
      config: { enabled: true, sessionsDir, timezone: 'Asia/Shanghai' },
      chunks,
      append: (text) => {
        if (firstChunk) {
          writeFileSync(file, zstdFrames([text]));
          firstChunk = false;
        } else {
          writeFileSync(file, zstdFrames([text]), { flag: 'a' });
        }
      },
      reset: (parts) => writeFileSync(file, zstdFrames(parts)),
    });
    assert.equal(result.streamed, 2, 'both usage-bearing requests survive the frame boundaries');
  } finally {
    cleanup();
  }
});
