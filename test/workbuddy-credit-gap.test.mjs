import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { test } from 'node:test';

import { workbuddyAdapter } from '../src/adapters/workbuddy.mjs';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { makeTempHome } from './helpers.mjs';

const REL = '2026-12-09/test-workspace__abc.log';

function logLine(time, marker, payload) {
  return `[${time}] [Info] [pid=1] [ModelProvider]  [SseMonitor#x] ${marker} ${JSON.stringify(payload)}`;
}

function endPayload(messageId) {
  return {
    conversation_id: 'c1',
    conversation_request_id: 'r1',
    message_id: messageId,
    model: 'deepseek-v4.1-flash',
    prompt_tokens: '1000',
    completion_tokens: '100',
    total_tokens: '1100',
    ttft_ms: '800',
    total_cost_ms: '4000',
    finish_flag: 'done',
    finish_reason: 'stop',
  };
}

function setupLog(dir, { credit = true } = {}) {
  const logsDir = join(dir, 'logs');
  const full = join(logsDir, REL);
  mkdirSync(dirname(full), { recursive: true });
  const lines = [];
  for (const id of ['m1', 'm2']) {
    lines.push(logLine('2026/12/9 21:17:27.588', 'qua.start:', { conversation_id: 'c1', conversation_request_id: `r-${id}`, message_id: id }));
    lines.push(logLine('2026/12/9 21:17:31.668', 'qua.end:', endPayload(id)));
  }
  if (credit) {
    lines.push(
      `[2026/12/9 21:17:32.000] [Info] [pid=1] [ModelProvider] credit consumed source=workbuddy sessionId=s1 requestId=r-m2 messageId=m2 credit=0.14`,
    );
  }
  writeFileSync(full, `${lines.join('\n')}\n`, 'utf8');
  return { logsDir, full };
}

test('workbuddy flags usage without settlement lines as partial coverage', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { logsDir } = setupLog(dir, { credit: false });
    const first = await workbuddyAdapter.readIncremental({}, { logsDir, timezone: 'Asia/Shanghai' }, await workbuddyAdapter.discover({ logsDir }));
    assert.equal(first.events.length, 2, 'usage still ingests');
    assert.equal(first.coverage.creditLines, 0);
    assert.equal(first.coverage.outcome, 'partial');
    assert.equal(first.coverage.reason, 'usage without settlement lines');
    assert.match(first.coverage.detail, /积分暂不可得/);

    // A quiet tick (no new lines) must not blink the note off.
    const quiet = await workbuddyAdapter.readIncremental(first.cursor, { logsDir, timezone: 'Asia/Shanghai' }, await workbuddyAdapter.discover({ logsDir }));
    assert.equal(quiet.events.length, 0);
    assert.equal(quiet.coverage.outcome, 'partial');
    assert.equal(quiet.cursor.coverage.reason, 'usage without settlement lines');
  } finally {
    cleanup();
  }
});

test('workbuddy clears the note once settlement lines are being read again', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { logsDir, full } = setupLog(dir, { credit: false });
    const first = await workbuddyAdapter.readIncremental({}, { logsDir, timezone: 'Asia/Shanghai' }, await workbuddyAdapter.discover({ logsDir }));
    assert.equal(first.coverage.outcome, 'partial');
    appendFileSync(
      full,
      `[2026/12/9 21:20:00.000] [Info] [pid=1] [ModelProvider] credit consumed source=workbuddy sessionId=s1 requestId=r-m1 messageId=m1 credit=0.20\n`,
    );
    const next = await workbuddyAdapter.readIncremental(first.cursor, { logsDir, timezone: 'Asia/Shanghai' }, await workbuddyAdapter.discover({ logsDir }));
    assert.equal(next.coverage.creditLines, 1);
    assert.equal(next.coverage.outcome, undefined, 'a live settlement stream needs no note');
    assert.equal(next.cursor.coverage, undefined);
    // And the sticky flag must not resurrect it on the next quiet tick.
    const quiet = await workbuddyAdapter.readIncremental(next.cursor, { logsDir, timezone: 'Asia/Shanghai' }, await workbuddyAdapter.discover({ logsDir }));
    assert.equal(quiet.coverage.outcome, undefined);
  } finally {
    cleanup();
  }
});
