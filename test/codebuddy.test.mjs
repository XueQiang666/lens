import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, rmSync, statSync, truncateSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import {
  codebuddyAdapter,
  normalizeCodeBuddy,
  parseCodeBuddyLines,
  projectKeyFromLogName,
} from '../src/adapters/codebuddy.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { makeTempHome } from './helpers.mjs';

const REL = '2026-11-20/lens__f670f08e766833f9f6798d3bfc3eb6bf.log';
const CONV = '6906aec5dc394742aaa25952b7c6842c';
const REQ = '80b94719529c4e31a3bda99c381a6101';
const MSG1 = '2ec0f4b2bc93408ba820ea3feb22284c';
const MSG2 = '73eaa64bd0bf4723b11e0b34d581f52e';

function line(time, body) {
  return `[${time}] [Info] ${body}`;
}

function modelLine(time, { conversationId = CONV, modelId = 'deepseek-v4.1-flash' } = {}) {
  return line(time, `[ModelSelection] conversationId=${conversationId}, mode=craft, modelId=${modelId}, source=user-selected`);
}

function agentStartLine(time, { conversationId = CONV, requestId = REQ, agent = 'craft', prompt = '閲嶅惎' } = {}) {
  return line(
    time,
    `[AgentReporter] [trace${requestId.slice(-8)}]  onAgentStart: userInput=${prompt} agent=${agent} mode=craft conversationId=${conversationId} requestId=${requestId}`,
  );
}

function stepStartLine(time, { requestId = REQ, step = 1, messageId = MSG1, agent = 'craft' } = {}) {
  return line(time, `[BaseAgent:${agent}] [${requestId}]  notifyStepStart, step: ${step}, requestId: ${requestId}, messageId: ${messageId}`);
}

function stepEndLine(time, { requestId = REQ, step = 1, messageId = MSG1, agent = 'craft', usage = {}, filter = false } = {}) {
  const payload = {
    inputTokens: 140053,
    outputTokens: 469,
    totalTokens: 140522,
    cacheTokens: 7040,
    cachedWriteTokens: 0,
    cachedMissTokens: 133013,
    lastTokens: 140522,
    credit: 4.36,
    thinkingTokens: 266,
    ...usage,
  };
  return line(
    time,
    `[BaseAgent:${agent}] [${requestId}]  notifyStepEnd, step: ${step}, requestId: ${requestId}, messageId: ${messageId}, usage: ${JSON.stringify(payload)}, isMaxTokenLimit: false, isMaxStepLimit: false, hasReactiveTool:false, isContentFilter: ${filter}`,
  );
}

function finishLine(time, { messageId = MSG1, reason = 'tool-calls', agent = 'craft' } = {}) {
  return line(time, `[BaseAgent:${agent}]  streamText onStepFinish, finishReason: ${reason}, msgId: ${messageId}`);
}

function agentEndLine(time, { requestId = REQ, agent = 'craft' } = {}) {
  return line(time, `[BaseAgent:${agent}] [${requestId}]  notifyAgentEnd`);
}

function setupLog(dir, lines) {
  const logsDir = join(dir, 'logs');
  const full = join(logsDir, REL);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, `${lines.join('\n')}\n`, 'utf8');
  const stamp = new Date('2026-12-03T00:52:29.342Z');
  utimesSync(full, stamp, stamp);
  return { logsDir, full };
}

function basicLines() {
  return [
    modelLine('2026/11/20 12:52:14.382'),
    agentStartLine('2026/11/20 12:52:14.439'),
    stepStartLine('2026/11/20 12:52:14.762'),
    finishLine('2026/11/20 12:52:29.341'),
    stepEndLine('2026/11/20 12:52:29.342'),
  ];
}

test('codebuddy discover lists daily log files', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { logsDir } = setupLog(dir, basicLines());
    const discovery = await codebuddyAdapter.discover({ logsDir });
    assert.equal(discovery.available, true);
    assert.equal(discovery.files.length, 1);
    assert.equal(discovery.files[0].relPath, REL);
  } finally {
    cleanup();
  }
});

test('codebuddy accepts unpadded month/day in the log prefix', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { logsDir } = setupLog(dir, basicLines().map((line) => line.replaceAll('2026/11/20', '2026/12/1')));
    const sourceConfig = { logsDir, timezone: 'Asia/Shanghai' };
    const result = await codebuddyAdapter.readIncremental({}, sourceConfig, await codebuddyAdapter.discover(sourceConfig));

    assert.equal(result.events.length, 1);
    assert.equal(result.events[0].endedAt, '2026-12-01T04:52:29.342Z');
    assert.equal(result.events[0].durationMs, 14580, 'step window still resolves');
  } finally {
    cleanup();
  }
});

test('codebuddy stale parserVersion rescans and recovers lines the old grammar dropped', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { logsDir, full } = setupLog(dir, basicLines().map((line) => line.replaceAll('2026/11/20', '2026/12/1')));
    const sourceConfig = { logsDir, timezone: 'Asia/Shanghai' };
    const first = await codebuddyAdapter.readIncremental({}, sourceConfig, await codebuddyAdapter.discover(sourceConfig));
    assert.equal(first.events.length, 1);

    // Cursor already consumed the file, but it predates the grammar fix, so the
    // unpadded prefix used to be skipped and the step was lost.
    const consumed = { ...first.cursor };
    delete consumed.parserVersion;
    const size = statSync(full).size;
    consumed.files = Object.fromEntries(
      Object.entries(first.cursor.files).map(([relPath, state]) => [relPath, { ...state, offset: size }]),
    );

    const repaired = await codebuddyAdapter.readIncremental(consumed, sourceConfig, await codebuddyAdapter.discover(sourceConfig));
    assert.equal(repaired.events.length, 1, 'the skipped step is re-read');
    assert.equal(repaired.events[0].messageId, MSG1);
    assert.equal(repaired.cursor.parserVersion, 3, 'v3 adds the session JSONL grammar');

    const again = await codebuddyAdapter.readIncremental(repaired.cursor, sourceConfig, await codebuddyAdapter.discover(sourceConfig));
    assert.equal(again.events.length, 0, 'a current cursor does not rescan');
    assert.equal(again.bytesRead, 0);
  } finally {
    cleanup();
  }
});

test('codebuddy resolves model, conversation, duration and finish reason from sibling lines', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { logsDir } = setupLog(dir, basicLines());
    const sourceConfig = { logsDir, timezone: 'Asia/Shanghai' };
    const discovery = await codebuddyAdapter.discover(sourceConfig);
    const result = await codebuddyAdapter.readIncremental({}, sourceConfig, discovery);

    assert.equal(result.events.length, 1);
    const [raw] = result.events;
    assert.equal(raw.conversationId, CONV);
    assert.equal(raw.model, 'deepseek-v4.1-flash');
    assert.equal(raw.durationMs, 14580, 'step window from notifyStepStart to notifyStepEnd');
    assert.equal(raw.finishReason, 'tool-calls');
    assert.equal(raw.lineNo, 5);

    const event = codebuddyAdapter.normalize(raw, sourceConfig);
    assert.equal(event.source, 'codebuddy');
    assert.equal(event.event_id, MSG1);
    assert.equal(event.session_id, CONV);
    assert.equal(event.project_key, 'lens');
    assert.equal(event.agent_role, 'craft');
    assert.equal(event.input_tokens, 140053);
    assert.equal(event.cache_read_tokens, 7040);
    assert.equal(event.cache_write_tokens, 0);
    assert.equal(event.output_tokens, 469);
    assert.equal(event.reasoning_tokens, 266);
    assert.equal(event.total_tokens, 140522, 'total is always input + output');
    assert.equal(event.token_quality, 'recorded');
    assert.equal(event.timing_quality, 'approx', 'no first-token marker, timing stays approximate');
    assert.equal(event.ttft_ms, null);
    assert.equal(event.generation_ms, null);
    assert.equal(event.output_tps, (469 * 1000) / 14580, 'lower-bound rate from the step window');
    assert.equal(event.credits, 4.36);
    assert.equal(event.credit_unit, 'codebuddy-credit');
    assert.equal(event.status, 'completed');
    assert.equal(event.stop_reason, 'tool-calls', 'adapter keeps the source word; the store normalizes it');
    assert.equal(event.raw_ref, `${REL}:5`);
  } finally {
    cleanup();
  }
});

test('codebuddy incremental tail keeps the conversation model across ticks', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { logsDir, full } = setupLog(dir, basicLines());
    const sourceConfig = { logsDir, timezone: 'Asia/Shanghai' };
    const first = await codebuddyAdapter.readIncremental({}, sourceConfig, await codebuddyAdapter.discover(sourceConfig));
    assert.equal(first.events.length, 1);

    // A second step arrives without repeating ModelSelection / onAgentStart:
    // the cursor has to remember both.
    const appended = [
      stepStartLine('2026/11/20 12:52:29.345', { step: 2, messageId: MSG2 }),
      finishLine('2026/11/20 12:52:35.683', { messageId: MSG2 }),
      stepEndLine('2026/11/20 12:52:35.684', { step: 2, messageId: MSG2 }),
    ];
    writeFileSync(full, `${appended.join('\n')}\n`, { flag: 'a' });
    const second = await codebuddyAdapter.readIncremental(first.cursor, sourceConfig, await codebuddyAdapter.discover(sourceConfig));

    assert.equal(second.events.length, 1);
    assert.equal(second.events[0].messageId, MSG2);
    assert.equal(second.events[0].conversationId, CONV);
    assert.equal(second.events[0].model, 'deepseek-v4.1-flash');
    assert.equal(second.events[0].durationMs, 6339);

    const third = await codebuddyAdapter.readIncremental(second.cursor, sourceConfig, await codebuddyAdapter.discover(sourceConfig));
    assert.equal(third.events.length, 0, 'unchanged file is skipped');
    assert.equal(third.bytesRead, 0);
  } finally {
    cleanup();
  }
});

test('codebuddy leaves a torn trailing line for the next tick', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const logsDir = join(dir, 'logs');
    const full = join(logsDir, REL);
    mkdirSync(dirname(full), { recursive: true });
    const head = `${basicLines().slice(0, 3).join('\n')}\n`;
    const tail = `${finishLine('2026/11/20 12:52:29.341')}\n${stepEndLine('2026/11/20 12:52:29.342')}\n`;
    writeFileSync(full, head, 'utf8');
    const sourceConfig = { logsDir, timezone: 'Asia/Shanghai' };
    const first = await codebuddyAdapter.readIncremental({}, sourceConfig, await codebuddyAdapter.discover(sourceConfig));
    assert.equal(first.events.length, 0, 'no step end yet');

    writeFileSync(full, tail, { flag: 'a' });
    const second = await codebuddyAdapter.readIncremental(first.cursor, sourceConfig, await codebuddyAdapter.discover(sourceConfig));
    assert.equal(second.events.length, 1, 'appended tail completes the step');
    assert.equal(second.events[0].durationMs, 14580, 'step start came from the previous chunk');
  } finally {
    cleanup();
  }
});

test('codebuddy rotation rescans the file and reports it', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { logsDir, full } = setupLog(dir, basicLines());
    const sourceConfig = { logsDir, timezone: 'Asia/Shanghai' };
    const first = await codebuddyAdapter.readIncremental({}, sourceConfig, await codebuddyAdapter.discover(sourceConfig));
    assert.equal(first.events.length, 1);

    truncateSync(full, 10);
    const rotated = await codebuddyAdapter.readIncremental(first.cursor, sourceConfig, await codebuddyAdapter.discover(sourceConfig));
    assert.deepEqual(rotated.rotatedFiles, [REL]);
  } finally {
    cleanup();
  }
});

test('D119 a rotation that cannot be read keeps the old cursor and reports no rotated file', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { logsDir, full } = setupLog(dir, basicLines());
    const sourceConfig = { logsDir, timezone: 'Asia/Shanghai' };
    const first = await codebuddyAdapter.readIncremental({}, sourceConfig, await codebuddyAdapter.discover(sourceConfig));
    assert.equal(first.events.length, 1);
    const previous = first.cursor.files[REL];

    truncateSync(full, 10);
    const discovery = await codebuddyAdapter.discover(sourceConfig);
    unlinkSync(full);
    const failed = await codebuddyAdapter.readIncremental(first.cursor, sourceConfig, discovery);

    assert.deepEqual(failed.rotatedFiles, [], 'an unreadable replacement must not authorize deleting old rows');
    assert.deepEqual(failed.cursor.files[REL], previous, 'the old cursor must survive a failed rotation read');
    assert.equal(failed.errors.length, 1, 'the source must not report a false healthy state');
  } finally {
    cleanup();
  }
});

test('D119 an empty replacement is still a successful rotation and retires old rows', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { logsDir, full } = setupLog(dir, basicLines());
    const sourceConfig = { logsDir, timezone: 'Asia/Shanghai' };
    const first = await codebuddyAdapter.readIncremental({}, sourceConfig, await codebuddyAdapter.discover(sourceConfig));

    writeFileSync(full, '', 'utf8');
    const rotated = await codebuddyAdapter.readIncremental(first.cursor, sourceConfig, await codebuddyAdapter.discover(sourceConfig));

    assert.deepEqual(rotated.rotatedFiles, [REL], 'a readable empty replacement retires the old incarnation');
    assert.equal(rotated.events.length, 0);
    assert.equal(rotated.cursor.files[REL].offset, 0);
  } finally {
    cleanup();
  }
});

test('D120 a failed CodeBuddy upgrade rescan keeps the old parser version', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { logsDir, full } = setupLog(dir, basicLines());
    const sourceConfig = { logsDir, timezone: 'Asia/Shanghai' };
    const discovery = await codebuddyAdapter.discover(sourceConfig);
    unlinkSync(full);

    const result = await codebuddyAdapter.readIncremental({ files: {}, parserVersion: 1 }, sourceConfig, discovery);
    assert.equal(result.cursor.parserVersion, 1, 'the next tick must retry the rescan');
  } finally {
    cleanup();
  }
});

test('D48 codebuddy detects an equal-size same-path replacement as a rotation', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { logsDir, full } = setupLog(dir, basicLines());
    const sourceConfig = { logsDir, timezone: 'Asia/Shanghai' };
    const first = await codebuddyAdapter.readIncremental({}, sourceConfig, await codebuddyAdapter.discover(sourceConfig));
    assert.equal(first.events.length, 1);

    // Same byte count, same path: the old `size < offset` test saw nothing.
    const swapped = basicLines().map((text) => text.replace(CONV, '6906aec5dc394742aaa25952b7c6842d'));
    writeFileSync(full, `${swapped.join('\n')}\n`, 'utf8');

    const replaced = await codebuddyAdapter.readIncremental(first.cursor, sourceConfig, await codebuddyAdapter.discover(sourceConfig));
    assert.deepEqual(replaced.rotatedFiles, [REL], 'a same-size rewrite is a rotation, not an append');
    assert.equal(replaced.events.length, 1);
    assert.equal(replaced.events[0].conversationId, '6906aec5dc394742aaa25952b7c6842d');
  } finally {
    cleanup();
  }
});

test('D48 codebuddy detects a larger replacement whose head is unchanged', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { logsDir, full } = setupLog(dir, basicLines());
    const sourceConfig = { logsDir, timezone: 'Asia/Shanghai' };
    const first = await codebuddyAdapter.readIncremental({}, sourceConfig, await codebuddyAdapter.discover(sourceConfig));
    assert.equal(first.events.length, 1);

    // First 256 bytes untouched (head digest matches), size grows past the
    // cursor: only the boundary anchor can tell this is a rewrite.
    const rewritten = basicLines();
    rewritten[4] = stepEndLine('2026/11/20 13:52:29.342');
    writeFileSync(full, `${rewritten.join('\n')}\n${agentEndLine('2026/11/20 13:52:29.500')}\n`, 'utf8');

    const replaced = await codebuddyAdapter.readIncremental(first.cursor, sourceConfig, await codebuddyAdapter.discover(sourceConfig));
    assert.deepEqual(replaced.rotatedFiles, [REL]);
    assert.equal(replaced.events.length, 1, 'the rewritten step is re-emitted once');
  } finally {
    cleanup();
  }
});

test('D48 codebuddy still treats a plain append as an append, not a rotation', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { logsDir, full } = setupLog(dir, basicLines());
    const sourceConfig = { logsDir, timezone: 'Asia/Shanghai' };
    const first = await codebuddyAdapter.readIncremental({}, sourceConfig, await codebuddyAdapter.discover(sourceConfig));
    writeFileSync(full, `${stepStartLine('2026/11/20 12:53:00.000', { step: 2, messageId: MSG2 })}\n${stepEndLine('2026/11/20 12:53:10.000', { step: 2, messageId: MSG2 })}\n`, { flag: 'a' });

    const appended = await codebuddyAdapter.readIncremental(first.cursor, sourceConfig, await codebuddyAdapter.discover(sourceConfig));
    assert.deepEqual(appended.rotatedFiles, []);
    assert.equal(appended.events.length, 1);
    assert.equal(appended.events[0].messageId, MSG2);

    const idle = await codebuddyAdapter.readIncremental(appended.cursor, sourceConfig, await codebuddyAdapter.discover(sourceConfig));
    assert.equal(idle.events.length, 0, 'an untouched file is still skipped');
    assert.equal(idle.bytesRead, 0);
  } finally {
    cleanup();
  }
});

test('codebuddy infers the conversation for subagent steps and counts the inference', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const subReq = '78224648c5b342c59b0b8652df423bfd';
    const subMsg = '959f3a19b255451092394229683d5e37';
    const lines = [
      modelLine('2026/11/18 11:26:20.000'),
      agentStartLine('2026/11/18 11:26:24.000'),
      // Subagents log notifyAgentStart only (no conversationId).
      line('2026/11/18 11:26:25.736', `[BaseAgent:code-explorer] [${subReq}]  notifyAgentStart`),
      stepStartLine('2026/11/18 11:26:25.737', { requestId: subReq, messageId: subMsg, agent: 'code-explorer' }),
      stepEndLine('2026/11/18 11:26:28.008', {
        requestId: subReq,
        messageId: subMsg,
        agent: 'code-explorer',
        usage: { inputTokens: 4036, outputTokens: 166, totalTokens: 4202, cacheTokens: 0, cachedMissTokens: 4036, credit: 0.3, thinkingTokens: 0 },
      }),
      agentEndLine('2026/11/18 11:26:28.010', { requestId: subReq, agent: 'code-explorer' }),
    ];
    const { logsDir } = setupLog(dir, lines);
    const sourceConfig = { logsDir, timezone: 'Asia/Shanghai' };
    const result = await codebuddyAdapter.readIncremental({}, sourceConfig, await codebuddyAdapter.discover(sourceConfig));

    assert.equal(result.events.length, 1);
    assert.equal(result.events[0].conversationId, CONV, 'inherits the open parent request');
    assert.equal(result.events[0].conversationInferred, true);
    assert.equal(result.events[0].agent, 'code-explorer');
    assert.equal(result.coverage.inferredConversation, 1);
    assert.equal(result.coverage.unmappedConversation, 0);
  } finally {
    cleanup();
  }
});

test('codebuddy falls back to the provider model when the conversation is unknown', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const subReq = '78224648c5b342c59b0b8652df423bfd';
    const subMsg = '959f3a19b255451092394229683d5e37';
    const { logsDir } = setupLog(dir, [
      line('2026/11/18 11:26:25.738', '[BaseAgent:code-explorer]  DeepSeek ModelProvider initialized, modelId: deepseek-v4.1-flash, modelName: Deepseek-V4.1-Flash'),
      stepStartLine('2026/11/18 11:26:25.737', { requestId: subReq, messageId: subMsg, agent: 'code-explorer' }),
      stepEndLine('2026/11/18 11:26:28.008', {
        requestId: subReq,
        messageId: subMsg,
        agent: 'code-explorer',
        usage: { inputTokens: 4036, outputTokens: 166, totalTokens: 4202, cacheTokens: 0, cachedMissTokens: 4036, credit: 0.3, thinkingTokens: 0 },
      }),
    ]);
    const sourceConfig = { logsDir, timezone: 'Asia/Shanghai' };
    const result = await codebuddyAdapter.readIncremental({}, sourceConfig, await codebuddyAdapter.discover(sourceConfig));

    assert.equal(result.events.length, 1);
    assert.equal(result.events[0].conversationId, null, 'no parent request is open, so no conversation is invented');
    assert.equal(result.events[0].model, 'deepseek-v4.1-flash', 'provider init names the model this run used');
    assert.equal(result.coverage.unmappedConversation, 1);
  } finally {
    cleanup();
  }
});

test('codebuddy keeps fake workspaces out of the project dimension', () => {
  assert.equal(projectKeyFromLogName(REL), 'lens');
  assert.equal(projectKeyFromLogName('2026-11-20/unknown-workspace__abc.log'), null);
  assert.equal(projectKeyFromLogName('2026-11-20/20261120062910__abc.log'), null);
  assert.equal(projectKeyFromLogName('2026-11-20/some.log'), 'some');
});

test('D150 a missing CodeBuddy credit stays null instead of becoming a zero charge', () => {
  for (const credit of [null, undefined, '']) {
    const event = normalizeCodeBuddy({
      relPath: REL, messageId: `msg-${String(credit)}`, endedAt: '2026-11-20T04:52:29.342Z',
      usage: { inputTokens: 10, outputTokens: 2, credit },
    });
    assert.equal(event.credits, null, `credit ${String(credit)} is absence, not zero`);
    assert.equal(event.credit_unit, null);
  }
});

test('codebuddy parser never carries prompt text out of the log line', () => {
  const text = `${[
    modelLine('2026/11/20 12:52:14.382'),
    agentStartLine('2026/11/20 12:52:14.439', { prompt: '杩欐姝ｆ枃涓嶅簲鍏ュ簱' }),
    stepStartLine('2026/11/20 12:52:14.762'),
    finishLine('2026/11/20 12:52:29.341'),
    stepEndLine('2026/11/20 12:52:29.342'),
  ].join('\n')}\n`;
  const parsed = parseCodeBuddyLines(text, {}, { timezone: 'Asia/Shanghai' });
  const serialized = JSON.stringify(parsed.events);
    assert.ok(!serialized.includes('不应该入库的思考正文'));
    assert.ok(!serialized.includes('不应该入库的思考正文'));
  const event = normalizeCodeBuddy({ ...parsed.events[0], relPath: REL }, { timezone: 'Asia/Shanghai' });
  assert.ok(!JSON.stringify(event).includes('杩欐姝ｆ枃涓嶅簲鍏ュ簱'));
});

test('codebuddy counts a step without usage as missing', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { logsDir } = setupLog(dir, [
      modelLine('2026/11/20 12:52:14.382'),
      agentStartLine('2026/11/20 12:52:14.439'),
      stepStartLine('2026/11/20 12:52:14.762'),
    ]);
    const sourceConfig = { logsDir, timezone: 'Asia/Shanghai' };
    const result = await codebuddyAdapter.readIncremental({}, sourceConfig, await codebuddyAdapter.discover(sourceConfig));
    assert.equal(result.events.length, 0);
    assert.equal(result.coverage.stepStarts, 1);
    assert.equal(result.coverage.stepEnds, 0);
    assert.equal(result.coverage.missingUsage, 1);
  } finally {
    cleanup();
  }
});

test('codebuddy events survive the store round trip', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  try {
    const { logsDir } = setupLog(dir, basicLines());
    const sourceConfig = { logsDir, timezone: 'Asia/Shanghai' };
    const result = await codebuddyAdapter.readIncremental({}, sourceConfig, await codebuddyAdapter.discover(sourceConfig));
    const events = result.events.map((raw) => codebuddyAdapter.normalize(raw, sourceConfig));

    const db = openDatabase(dbPath);
    try {
      const first = insertEvents(db, events);
      assert.equal(first.inserted, 1);
      const row = db.prepare("SELECT source, total_tokens, credits, ts_local_day, stop_reason FROM usage_event WHERE source='codebuddy'").get();
      assert.equal(row.total_tokens, 140522);
      assert.equal(row.credits, 4.36);
      assert.equal(row.ts_local_day, '2026-11-20');
      assert.equal(row.stop_reason, 'tool_use');

      const again = insertEvents(db, events);
      assert.equal(again.inserted, 0);
      assert.equal(again.duplicates, 1);
    } finally {
      closeDatabase(db);
    }
  } finally {
    cleanup();
  }
});

test('codebuddy is registered as its own source', async () => {
  const { listAdapters } = await import('../src/adapters/index.mjs');
  assert.ok(listAdapters().includes('codebuddy'));
});

// ---------------------------------------------------------------------------
// Session JSONL (CodeBuddy 3.10 layout): ~/.codebuddy/projects/<dir>/<uuid>.jsonl
// ---------------------------------------------------------------------------

const SID = '9078b14f-b439-486e-aa0f-0915d1855c9c';
const SESSION_REL = `c-Users-14520-CodeBuddy-20261209143019-c24uqh3u/${SID}.jsonl`;
const SC_CWD = 'c:\\Users\\14520\\CodeBuddy\\20261209143019-c24uqh3u';

// A real step record, trimmed to the fields the adapter reads. The numbers are
// one measured line from the 2026-12-09 session.
function sessionCallRecord({
  stepSeq = 2,
  messageId = '01a25983f1f97d409a84ca96cd7729ad',
  conversationRequestId = '01a25983d0de73a3ac5c8eb74274f138',
  model = 'deepseek-v4.1-flash',
  timestamp = 1796798151957,
  credit = 0.13,
  cwd = SC_CWD,
  usage = null,
} = {}) {
  return JSON.stringify({
    id: `01a25983-fcb4-77e4-8820-610bba3596f4-${stepSeq}`,
    type: 'function_call',
    timestamp,
    cwd,
    providerData: {
      conversationRequestId,
      messageId,
      stepSeq,
      model,
      requestModelId: model,
      rawUsage: {
        prompt_tokens: 24333,
        completion_tokens: 99,
        total_tokens: 24432,
        prompt_cache_hit_tokens: 23296,
        prompt_cache_miss_tokens: 1037,
        prompt_cache_write_tokens: 0,
        completion_thinking_tokens: 8,
        credit,
        model_calls: [{ attempt_no: 1, duration_ms: 2747, time_to_first_token_ms: 1925, finish_reason: 'tool_calls', model, output_tokens: 99 }],
      },
      usage: usage ?? {
        requests: 1,
        inputTokens: 24333,
        outputTokens: 99,
        totalTokens: 24432,
        inputTokensDetails: [{ cached_tokens: 23296 }],
        outputTokensDetails: [{ reasoning_tokens: 8 }],
      },
      reasoning: '不应该入库的思考正文',
      argumentsDisplayText: 'ls -la',
    },
    arguments: '{}',
  });
}

function sessionMetaRecord() {
  return JSON.stringify({ id: 'session-meta', type: 'session-meta', timestamp: 1796798150000, cwd: SC_CWD, sessionId: SID });
}

function setupSession(dir, lines, relPath = SESSION_REL) {
  const sessionsDir = join(dir, 'projects');
  const full = join(sessionsDir, ...relPath.split('/'));
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, `${lines.join('\n')}\n`, 'utf8');
  return { sessionsDir, full };
}

test('codebuddy reads the session JSONL without a legacy log tree', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir } = setupSession(dir, [sessionMetaRecord(), sessionCallRecord({ stepSeq: 1 }), sessionCallRecord({ stepSeq: 2 })]);
    const sourceConfig = { sessionsDir, timezone: 'Asia/Shanghai' };
    const result = await codebuddyAdapter.readIncremental({}, sourceConfig, await codebuddyAdapter.discover(sourceConfig));

    assert.equal(result.events.length, 2);
    assert.equal(result.events[0].layout, 'session-jsonl');
    assert.equal(result.events[0].messageId, '01a25983f1f97d409a84ca96cd7729ad');
    assert.equal(result.events[0].sessionId, SID);
    assert.equal(result.events[0].endedAt, '2026-12-09T06:35:51.957Z');
    assert.equal(result.coverage.sessionFilesScanned, 1);
    assert.equal(result.coverage.legacyLogFilesScanned, 0);
    assert.equal(result.coverage.sessionRecordsWithUsage, 2);
    assert.equal(result.cursor.parserVersion, 3);

    const [raw] = result.events;
    const event = codebuddyAdapter.normalize(raw, sourceConfig);
    assert.equal(event.event_id, '01a25983f1f97d409a84ca96cd7729ad');
    assert.equal(event.session_id, SID);
    assert.equal(event.project_key, SC_CWD, 'the project is the workspace cwd, not the encoded dir name');
    assert.equal(event.input_tokens, 24333);
    assert.equal(event.output_tokens, 99);
    assert.equal(event.total_tokens, 24432, 'total is input + output, the cached share is inside input');
    assert.equal(event.cache_read_tokens, 23296);
    assert.equal(event.reasoning_tokens, 8);
    assert.equal(event.credits, 0.13);
    assert.equal(event.credit_unit, 'codebuddy-credit');
    assert.equal(event.ttft_ms, 1925);
    assert.equal(event.duration_ms, 2747);
    assert.equal(event.generation_ms, 822, 'generation window excludes the first-token wait');
    assert.equal(event.output_tps, (99 * 1000) / 822);
    assert.equal(event.timing_quality, 'exact');
    assert.equal(event.stop_reason, 'tool_calls');
    assert.equal(event.model_raw, 'deepseek-v4.1-flash');
  } finally {
    cleanup();
  }
});

test('codebuddy session JSONL never carries prompt, thinking or arguments out of the record', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir } = setupSession(dir, [sessionCallRecord()]);
    const sourceConfig = { sessionsDir, timezone: 'Asia/Shanghai' };
    const result = await codebuddyAdapter.readIncremental({}, sourceConfig, await codebuddyAdapter.discover(sourceConfig));
    const serialized = JSON.stringify(result.events.map((raw) => codebuddyAdapter.normalize(raw, sourceConfig)));
    assert.ok(!serialized.includes('不应该入库的思考正文'));
    assert.ok(!serialized.includes('不应该入库的思考正文'));
  } finally {
    cleanup();
  }
});

test('codebuddy session JSONL tail resumes across ticks and keeps a torn line for the next tick', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir, full } = setupSession(dir, [sessionCallRecord({ stepSeq: 1 })]);
    const sourceConfig = { sessionsDir, timezone: 'Asia/Shanghai' };
    const first = await codebuddyAdapter.readIncremental({}, sourceConfig, await codebuddyAdapter.discover(sourceConfig));
    assert.equal(first.events.length, 1);

    appendFileSync(full, `${sessionCallRecord({ stepSeq: 2 })}\n`);
    const second = await codebuddyAdapter.readIncremental(first.cursor, sourceConfig, await codebuddyAdapter.discover(sourceConfig));
    assert.equal(second.events.length, 1, 'only the appended step is new');
    assert.equal(second.events[0].step, 2);
    assert.equal(second.events[0].sessionId, SID, 'the session identity is carried by the cursor');

    // A half-written last line is not consumed; the next tick picks it up.
    const torn = sessionCallRecord({ stepSeq: 3 });
    appendFileSync(full, torn.slice(0, 40));
    const third = await codebuddyAdapter.readIncremental(second.cursor, sourceConfig, await codebuddyAdapter.discover(sourceConfig));
    assert.equal(third.events.length, 0);
    appendFileSync(full, `${torn.slice(40)}\n`);
    const fourth = await codebuddyAdapter.readIncremental(third.cursor, sourceConfig, await codebuddyAdapter.discover(sourceConfig));
    assert.equal(fourth.events.length, 1);
    assert.equal(fourth.events[0].step, 3);
  } finally {
    cleanup();
  }
});

test('codebuddy session rows survive the store round trip with tokens, credits and the local day', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  try {
    const { sessionsDir } = setupSession(dir, [sessionMetaRecord(), sessionCallRecord()]);
    const sourceConfig = { sessionsDir, timezone: 'Asia/Shanghai' };
    const result = await codebuddyAdapter.readIncremental({}, sourceConfig, await codebuddyAdapter.discover(sourceConfig));
    const events = result.events.map((raw) => codebuddyAdapter.normalize(raw, sourceConfig));

    const db = openDatabase(dbPath);
    try {
      const first = insertEvents(db, events);
      assert.equal(first.inserted, 1);
      const row = db.prepare("SELECT total_tokens, credits, ts_local_day, project_key, timing_quality FROM usage_event WHERE source='codebuddy'").get();
      assert.equal(row.total_tokens, 24432);
      assert.equal(row.credits, 0.13);
      assert.equal(row.ts_local_day, '2026-12-09');
      assert.equal(row.project_key, SC_CWD);
      assert.equal(row.timing_quality, 'exact');
      const again = insertEvents(db, events);
      assert.equal(again.inserted, 0);
      assert.equal(again.duplicates, 1);
    } finally {
      closeDatabase(db);
    }
  } finally {
    cleanup();
  }
});

test('codebuddy explains the emptied legacy log tree only across a complete lease block', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    // The block that ends at the 3rd still has files: no note yet.
    const { logsDir } = setupLog(dir, basicLines().map((line) => line.replaceAll('2026/11/20', '2026/12/3')));
    const sourceConfig = { logsDir, timezone: 'Asia/Shanghai' };
    const early = await codebuddyAdapter.readIncremental({}, sourceConfig, await codebuddyAdapter.discover(sourceConfig));
    assert.equal(early.coverage.legacyReplacedSince, null, 'a live log tree is not a replaced one');

    // After a rewrite pass the tree is gone and only the journal remains. The
    // cursor still remembers the logs, so the note can name the switch.
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const { sessionsDir } = setupSession(dir, [sessionCallRecord()]);
    const next = { ...sourceConfig, sessionsDir };
    // The cursor remembers the logs it used to read; a ctime far in the
    // future makes this look like a block this lease did read (alive), so the
    // disappearance is this lease's to explain.
    const remembered = JSON.parse(JSON.stringify(early.cursor));
    const future = Date.now() + 60_000;
    for (const [relPath, state] of Object.entries(remembered.files)) {
      assert.ok(!relPath.includes('/projects/'));
      remembered.files[relPath] = { ...state, mtimeMs: Date.parse('2026-12-03T00:52:29.342Z'), ctimeMs: future };
    }
    const later = await codebuddyAdapter.readIncremental(remembered, next, await codebuddyAdapter.discover(next));
    assert.equal(later.coverage.legacyLogFilesScanned, 0);
    assert.equal(later.coverage.sessionFilesScanned, 1);
    assert.equal(later.coverage.legacyReplacedSince, '2026-12-03T00:52:29.342Z', 'names when the last legacy block ended');
    assert.equal(later.cursor.legacy.replaced, true);

    // The note is sticky: an identical corpus next tick does not erase it.
    await appendFileSync(join(sessionsDir, ...SESSION_REL.split('/')), `${sessionCallRecord({ stepSeq: 9 })}\n`);
    const again = await codebuddyAdapter.readIncremental(later.cursor, next, await codebuddyAdapter.discover(next));
    assert.equal(again.coverage.legacyReplacedSince, '2026-12-03T00:52:29.342Z');
  } finally {
    cleanup();
  }
});

test('codebuddy does not explain a gap a whole lease block spans the layout switch', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    // A cursor whose legacy block straddles the boundary (the 5th cleaned while
    // the journal already ran): those rows were never offered and cannot be
    // counted, so the surface must not claim the switch explains them.
    const { logsDir } = setupLog(dir, basicLines().map((line) => line.replaceAll('2026/11/20', '2026/12/06')));
    const sourceConfig = { logsDir, timezone: 'Asia/Shanghai' };
    const firstRead = await codebuddyAdapter.readIncremental({}, sourceConfig, await codebuddyAdapter.discover(sourceConfig));
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const { sessionsDir } = setupSession(dir, [sessionCallRecord()]);
    const next = { ...sourceConfig, sessionsDir };
    // The tree is gone and the journal is live; the only honest answer is the
    // unexplained one, because those rows were never offered to this lease.
    const discovery = await codebuddyAdapter.discover(next);
    assert.deepEqual(discovery.errors.map((error) => error.reason), ['logsDir not found'], 'the empty tree is named, not hidden');
    // The empty tree went away inside one lease block (its ctime is later than
    // the block's last event), so the gap is dated and can be explained.
    const result = await codebuddyAdapter.readIncremental(firstRead.cursor, next, discovery);
    assert.equal(result.coverage.legacyReplacedSince, '2026-12-03T00:52:29.342Z', 'the switch dates the last legacy row it saw');
    assert.equal(result.coverage.legacyReplacedBroken, false, 'the whole gap sits inside one lease block');
    assert.equal(result.coverage.sessionFilesScanned, 1);
  } finally {
    cleanup();
  }
});

test('codebuddy discovery reports both roots and keeps a missing journal separate from an old log tree', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { logsDir } = setupLog(dir, basicLines());
    const discovery = await codebuddyAdapter.discover({ logsDir, sessionsDir: join(dir, 'projects') });
    assert.equal(discovery.available, true);
    assert.equal(discovery.files.length, 1);
    assert.equal(discovery.errors.length, 1);
    assert.match(discovery.errors[0].reason, /sessionsDir not found/);

    // Both roots empty is still "nothing to collect yet", not a failure.
    mkdirSync(join(dir, 'projects'), { recursive: true });
    const empty = await codebuddyAdapter.discover({ sessionsDir: join(dir, 'projects'), logsDir: join(dir, 'empty-logs') });
    assert.equal(empty.available, false);
    assert.equal(empty.reason, 'no log files found');
  } finally {
    cleanup();
  }
});

// A hand-written config that only points logsDir somewhere else keeps working:
// the deep-merged default sessionsDir would otherwise mix this machine's real
// journals into a corpus the operator never asked us to read.
test('codebuddy keeps a logsDir-only config on the legacy contract', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { logsDir: otherLogs } = setupLog(dir, basicLines().map((line) => line.replaceAll('2026/11/20', '2026/12/03')));
    const { sessionsDir } = setupSession(dir, [sessionCallRecord()]);

    // The merged block carries both roots, the raw one only names logsDir.
    const merged = { logsDir: otherLogs, sessionsDir, declared: { logsDir: otherLogs } };
    const legacyOnly = await codebuddyAdapter.discover(merged);
    assert.equal(legacyOnly.available, true);
    assert.equal(legacyOnly.files.every((file) => file.layout === 'legacy-log'), true);
    assert.deepEqual(legacyOnly.errors, [], 'the journal the raw config never asked for is not probed');

    // Without the raw block (an adapter called directly) the resolved value
    // stands, which is what the rest of the suite relies on.
    const both = await codebuddyAdapter.discover({ logsDir: otherLogs, sessionsDir });
    assert.equal(both.files.some((file) => file.layout === 'session-jsonl'), true);

    const read = await codebuddyAdapter.readIncremental({}, { ...merged, timezone: 'Asia/Shanghai' }, legacyOnly);
    assert.equal(read.events.every((event) => event.layout === 'legacy-log'), true);
    assert.equal(read.coverage.sessionRecords, 0);
    assert.equal(read.coverage.legacyLogFilesScanned, 1);
  } finally {
    cleanup();
  }
});
