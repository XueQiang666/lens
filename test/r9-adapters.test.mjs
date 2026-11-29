import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { parseCodeArtsLines } from '../src/adapters/codearts.mjs';
import { parseCodeBuddyLines } from '../src/adapters/codebuddy.mjs';
import { doubaoWorkAdapter } from '../src/adapters/doubaowork.mjs';
import { parseDshSession } from '../src/adapters/dsh.mjs';
import { parseMiaoshouPayload } from '../src/adapters/miaoshou.mjs';
import { parseMiniMaxLines } from '../src/adapters/minimax.mjs';
import { parseRaccoonSession } from '../src/adapters/raccoon.mjs';
import { scanSessionFiles } from '../src/qoder/scan.mjs';

const CONV = 'a'.repeat(32);
const REQ = 'b'.repeat(32);
const MSG = 'c'.repeat(32);

function codebuddyLine(time, body) {
  return `[${time}] [Info] ${body}`;
}

test('R9 parser-backed adapters account for every malformed record they discard', () => {
  const cases = [
    ['raccoon', () => parseRaccoonSession(['{bad json']), (result) => result.badLines],
    ['dsh', () => parseDshSession(['{bad json']), (result) => result.badLines],
    ['codebuddy', () => parseCodeBuddyLines('[2026/11/20 12:00:00.000] notifyStepEnd, step: 1, requestId: req, messageId: msg, usage: {bad'), (result) => result.badLines],
    ['minimax', () => parseMiniMaxLines('{bad json'), (result) => result.badLines],
    ['codearts', () => parseCodeArtsLines('{bad json'), (result) => result.badLines],
    ['miaoshou', () => parseMiaoshouPayload({ blocks: [{ value: { v2ModelEvents: { events: [{ eventType: 'conversation.model_request.completed', payload: { model_usage: {} } }] } } }] }), (result) => result.badEvents],
  ];
  for (const [name, parse, count] of cases) {
    assert.equal(count(parse()), 1, `${name} must count a discarded malformed record`);
  }
});

test('D82 codearts interprets timezone-less timestamps in the configured timezone', () => {
  const row = (timestamp) => JSON.stringify({
    role: 'Assistant',
    id: 'msg',
    timestamp,
    token_usage: { prompt_tokens: 2, completion_tokens: 1 },
  });
  const shanghai = parseCodeArtsLines(row('2026-11-24T21:30:53.206739500'));
  assert.equal(shanghai.events[0].endedAt, '2026-11-24T13:30:53.206Z');
  const utc = parseCodeArtsLines(row('2026-11-24T21:30:53.206'), { timezone: 'UTC' });
  assert.equal(utc.events[0].endedAt, '2026-11-24T21:30:53.206Z');
  const zoned = parseCodeArtsLines(row('2026-11-24T21:30:53.206+08:00'));
  assert.equal(zoned.events[0].endedAt, '2026-11-24T13:30:53.206Z');
});

test('D85 codebuddy retains model and step state for an active request beyond the map cap', () => {
  const lines = [codebuddyLine('2026/11/20 12:00:00.000', `[ModelSelection] conversationId=${CONV}, mode=craft, modelId=active-model`)];
  for (let index = 0; index < 401; index += 1) {
    const id = index.toString(16).padStart(32, '0');
    lines.push(codebuddyLine('2026/11/20 12:00:00.000', `[ModelSelection] conversationId=${id}, mode=craft, modelId=other-${index}`));
  }
  lines.push(codebuddyLine('2026/11/20 12:00:00.001', `[AgentReporter] onAgentStart: userInput=x agent=craft mode=craft conversationId=${CONV} requestId=${REQ}`));
  lines.push(codebuddyLine('2026/11/20 12:00:00.002', `[BaseAgent:craft] [${REQ}] notifyStepStart, step: 1, requestId: ${REQ}, messageId: ${MSG}`));
  const first = parseCodeBuddyLines(`${lines.join('\n')}\n`);
  assert.equal(first.events.length, 0);
  const parsed = parseCodeBuddyLines(
    `${codebuddyLine('2026/11/20 12:00:01.002', `[BaseAgent:craft] [${REQ}] notifyStepEnd, step: 1, requestId: ${REQ}, messageId: ${MSG}, usage: {"inputTokens":1,"outputTokens":2}`)}\n`,
    first.state,
  );
  assert.equal(parsed.events.length, 1);
  assert.equal(parsed.events[0].conversationId, CONV);
  assert.equal(parsed.events[0].model, 'active-model');
  assert.equal(parsed.events[0].durationMs, 1000);
});

test('D87 qoder scan applies the skip list at the root as well as nested directories', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lens-r9-scan-'));
  try {
    const good = join(root, 'project', 'session.jsonl');
    const bad = join(root, 'node_modules', 'dependency.jsonl');
    mkdirSync(dirname(good), { recursive: true });
    mkdirSync(dirname(bad), { recursive: true });
    writeFileSync(good, '{}\n');
    writeFileSync(bad, '{}\n');
    const files = await scanSessionFiles(root);
    assert.deepEqual(files.map((file) => file.relPath), ['project/session.jsonl']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('D86 doubaowork retries an unchanged file while a partial tail remains', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lens-r9-doubao-'));
  try {
    const relPath = 'session-1/agents/agent-1/system/trajectory.jsonl';
    const full = join(root, relPath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, '{"role":"user","content":"hello"}\n{"role":"assistant"', 'utf8');
    const config = { sessionsDir: root };
    const discovery = await doubaoWorkAdapter.discover(config);
    const first = await doubaoWorkAdapter.readIncremental({}, config, discovery);
    assert.ok(first.cursor.files[relPath].offset < first.cursor.files[relPath].size);
    const before = first.cursor.files[relPath].offset;
    const second = await doubaoWorkAdapter.readIncremental(first.cursor, config, discovery);
    assert.ok(second.bytesRead > 0, 'an incomplete tail must be retried even when size and mtime are unchanged');
    assert.equal(second.cursor.files[relPath].offset, before);
    assert.equal(second.activity[0].records_total, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('D88 minimax normalizes second and microsecond timestamps without hiding invalid values', () => {
  const row = (timestamp) => JSON.stringify({
    message_id: 'msg',
    message: { role: 'assistant', timestamp, usage: { input: 1, output: 2 } },
  });
  const parsed = parseMiniMaxLines([
    row(1788318810),
    row(1788318810436),
    row(1788318810436000),
    row(Number.MAX_SAFE_INTEGER),
    row(null),
  ].join('\n'));
  assert.equal(parsed.events.length, 4);
  assert.deepEqual(parsed.events.map((event) => event.endedAt), [
    '2026-09-02T03:13:30.000Z',
    '2026-09-02T03:13:30.436Z',
    '2026-09-02T03:13:30.436Z',
    null,
  ]);
  assert.equal(parsed.badLines, 1);
});
