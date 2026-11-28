import assert from 'node:assert/strict';
import { test } from 'node:test';

import { normalizeMiaoshou, parseMiaoshouPayload } from '../src/adapters/miaoshou.mjs';
import { normalizeMiniMax, parseMiniMaxLines } from '../src/adapters/minimax.mjs';
import { normalizeZCode } from '../src/adapters/zcode.mjs';
import { buildExportMeta } from '../src/report/engine.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { makeTempHome } from './helpers.mjs';

// D60: three sources used to answer "one token side is missing" in three
// different ways — miaoshou dropped the whole event, minimax kept the input but
// still dropped the event when the output was missing, zcode kept the row with
// a null. The agreed caliber is: keep the row, bill the side we saw, record 0
// for the side we did not, and let token_quality say the number is incomplete.
// A record missing BOTH sides is still garbage and must stay a bad line.

const CONV = 'conv-d60';
const CWD = 'D:\\workspace\\lens';
const TZ = 'Asia/Shanghai';

function miaoshouPayload(modelUsage) {
  const completed = {
    eventId: 'sevt-d60',
    eventType: 'conversation.model_request.completed',
    occurredAt: 1795524230073,
    payload: {
      conversationId: CONV,
      messageId: 'msg-d60',
      model: 'LongCat-2.5-CatPaw',
      model_request_start_id: 'sevt-d60-start',
      model_usage: modelUsage,
    },
  };
  return JSON.stringify({
    id: 'msg-d60',
    role: 'assistant',
    blocks: [{ kind: 'model', value: { v2ModelEvents: { events: [completed] } } }],
  });
}

function minimaxLine({ input = 32115, output = 345, cacheRead = 0, cacheWrite = 0 } = {}) {
  return JSON.stringify({
    message_id: 'msg-d60',
    turn_id: 'turn_1',
    message: {
      role: 'assistant',
      api: 'anthropic-messages',
      provider: 'minimax',
      model: 'MiniMax-M3.1-Flash',
      usage: { input, output, cacheRead, cacheWrite },
      stopReason: 'endTurn',
      timestamp: 1788318810436,
    },
  });
}

function zcodeRow(overrides = {}) {
  return {
    id: 'u1',
    logical_request_id: 'req1',
    attempt_index: 0,
    session_id: 'sess1',
    query_source: 'main_turn',
    provider_id: 'account:test',
    model_id: 'GLM-5.3-Flash',
    status: 'completed',
    completed_at: 1000,
    duration_ms: 1000,
    time_to_first_token_ms: 300,
    finish_reason: 'stop',
    input_tokens: 100,
    output_tokens: 20,
    reasoning_tokens: 5,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 50,
    computed_total_tokens: 120,
    ...overrides,
  };
}

test('D60 miaoshou keeps a completed event with a missing output side and marks it mixed', () => {
  const parsed = parseMiaoshouPayload(JSON.parse(miaoshouPayload({ input_tokens: 100 })), {
    conversationId: CONV,
    messageId: 'msg-d60',
    seq: 1,
    relPath: 'conversation-d60.db',
    cwd: CWD,
  });
  assert.equal(parsed.events.length, 1, 'the request really happened; it must not vanish');
  assert.equal(parsed.badEvents, 0, 'one missing side is not a bad event');
  assert.equal(parsed.completedCount, 1);

  const raw = parsed.events[0];
  assert.equal(raw.input, 100, 'the input we did see is preserved');
  assert.equal(raw.output, 0, 'the side that was not recorded counts as zero');

  const event = normalizeMiaoshou(raw);
  assert.equal(event.input_tokens, 100);
  assert.equal(event.output_tokens, 0);
  assert.equal(event.total_tokens, 100);
  assert.equal(event.token_quality, 'mixed', 'the row is visible but flagged as incomplete');
});

test('D60 miaoshou keeps a completed event with a missing input side and marks it mixed', () => {
  const parsed = parseMiaoshouPayload(JSON.parse(miaoshouPayload({ output_tokens: 42 })), {
    conversationId: CONV,
    relPath: 'conversation-d60.db',
  });
  assert.equal(parsed.events.length, 1);
  assert.equal(parsed.badEvents, 0);
  const event = normalizeMiaoshou(parsed.events[0]);
  assert.equal(event.input_tokens, 0);
  assert.equal(event.output_tokens, 42);
  assert.equal(event.token_quality, 'mixed');
});

test('D60 miaoshou still counts an event with no token side at all as bad', () => {
  const parsed = parseMiaoshouPayload(JSON.parse(miaoshouPayload({})), { conversationId: CONV });
  assert.equal(parsed.events.length, 0, 'nothing was recorded, so there is nothing to keep');
  assert.equal(parsed.badEvents, 1);
});

test('D60 miaoshou keeps a fully recorded event at recorded quality', () => {
  const parsed = parseMiaoshouPayload(JSON.parse(miaoshouPayload({ input_tokens: 100, output_tokens: 20 })), {
    conversationId: CONV,
  });
  const event = normalizeMiaoshou(parsed.events[0]);
  assert.equal(event.token_quality, 'recorded');
  assert.equal(event.total_tokens, 120);
});

test('D60 minimax keeps a record with a missing output side and marks it mixed', () => {
  const parsed = parseMiniMaxLines(`${minimaxLine({ output: null })}\n`);
  assert.equal(parsed.events.length, 1, 'the turn happened; it must not be dropped');
  assert.equal(parsed.badLines, 0);

  const raw = parsed.events[0];
  assert.equal(raw.input, 32115);
  assert.equal(raw.output, 0);
  assert.equal(raw.incomplete, true);

  const event = normalizeMiniMax({ ...raw, sessionId: 'mvs_d60', relPath: 'sessions/messages.jsonl' });
  assert.equal(event.input_tokens, 32115);
  assert.equal(event.output_tokens, 0);
  assert.equal(event.token_quality, 'mixed');
});

test('D60 minimax still counts a record with neither side as a bad line', () => {
  const parsed = parseMiniMaxLines(`${minimaxLine({ input: null, output: null })}\n`);
  assert.equal(parsed.events.length, 0);
  assert.equal(parsed.badLines, 1);
});

test('D60 zcode keeps a row with one token side and marks it mixed', () => {
  const missingOutput = normalizeZCode(zcodeRow({ output_tokens: null, computed_total_tokens: null }), { timezone: TZ });
  assert.equal(missingOutput.input_tokens, 100);
  assert.equal(missingOutput.output_tokens, 0);
  assert.equal(missingOutput.total_tokens, 100, 'total falls back to what the row can prove');
  assert.equal(missingOutput.token_quality, 'mixed');

  const missingInput = normalizeZCode(zcodeRow({ input_tokens: null, computed_total_tokens: null }), { timezone: TZ });
  assert.equal(missingInput.input_tokens, 0);
  assert.equal(missingInput.output_tokens, 20);
  assert.equal(missingInput.token_quality, 'mixed');

  const complete = normalizeZCode(zcodeRow(), { timezone: TZ });
  assert.equal(complete.token_quality, 'recorded');
  assert.equal(complete.total_tokens, 120);
});

test('D60 all three sources agree on the same one-sided usage', () => {
  const miaoshou = normalizeMiaoshou(parseMiaoshouPayload(JSON.parse(miaoshouPayload({ input_tokens: 100 })), {
    conversationId: CONV,
  }).events[0]);
  const minimax = normalizeMiniMax({
    ...parseMiniMaxLines(`${minimaxLine({ input: 100, output: null })}\n`).events[0],
    sessionId: 'mvs_d60',
    relPath: 'sessions/messages.jsonl',
  });
  const zcode = normalizeZCode(zcodeRow({ input_tokens: 100, output_tokens: null, computed_total_tokens: null }), { timezone: TZ });

  for (const [label, event] of [['miaoshou', miaoshou], ['minimax', minimax], ['zcode', zcode]]) {
    assert.equal(event.input_tokens, 100, `${label} keeps the input side`);
    assert.equal(event.output_tokens, 0, `${label} counts the missing side as zero`);
    assert.equal(event.token_quality, 'mixed', `${label} flags the row as incomplete`);
  }
});

test('D60 the export caliber separates mixed rows from estimated ones', () => {
  const { dbPath, cleanup } = makeTempHome();
  try {
    const db = openDatabase(dbPath);
    try {
      insertEvents(db, [
        {
          source: 'miaoshou',
          event_id: 'recorded-1',
          ts_utc: '2026-11-28T02:00:00.000Z',
          input_tokens: 100,
          output_tokens: 20,
          token_quality: 'recorded',
          timing_quality: 'exact',
        },
        {
          source: 'miaoshou',
          event_id: 'mixed-1',
          ts_utc: '2026-11-28T03:00:00.000Z',
          input_tokens: 100,
          output_tokens: 0,
          token_quality: 'mixed',
          timing_quality: 'exact',
        },
      ], { timezone: TZ });

      const meta = buildExportMeta(db, { kind: 'source', flags: {}, config: { timezone: TZ } });
      assert.equal(meta.quality.recorded, 1);
      assert.equal(meta.quality.mixed, 1, 'incomplete rows are counted on their own caliber');
      assert.equal(meta.quality.estimated, 0);
      assert.equal(meta.estimatedRatio, 0, 'mixed is not an estimate and must not inflate the estimate ratio');
      assert.equal(meta.incompleteRatio, 0.5, 'the export says how much of the window was incomplete');
    } finally {
      closeDatabase(db);
    }
  } finally {
    cleanup();
  }
});
