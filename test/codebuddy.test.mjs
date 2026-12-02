import assert from 'node:assert/strict';
import { mkdirSync, statSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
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

function agentStartLine(time, { conversationId = CONV, requestId = REQ, agent = 'craft', prompt = '重启' } = {}) {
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
    assert.equal(repaired.cursor.parserVersion, 2);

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
    agentStartLine('2026/11/20 12:52:14.439', { prompt: '这段正文不应入库' }),
    stepStartLine('2026/11/20 12:52:14.762'),
    finishLine('2026/11/20 12:52:29.341'),
    stepEndLine('2026/11/20 12:52:29.342'),
  ].join('\n')}\n`;
  const parsed = parseCodeBuddyLines(text, {}, { timezone: 'Asia/Shanghai' });
  const serialized = JSON.stringify(parsed.events);
  assert.ok(!serialized.includes('这段正文不应入库'));
  assert.ok(!serialized.includes('userInput'));
  const event = normalizeCodeBuddy({ ...parsed.events[0], relPath: REL }, { timezone: 'Asia/Shanghai' });
  assert.ok(!JSON.stringify(event).includes('这段正文不应入库'));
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
