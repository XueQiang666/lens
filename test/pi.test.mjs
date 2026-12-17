import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { normalizePi, parsePiLines, piAdapter } from '../src/adapters/pi.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { makeTempHome } from './helpers.mjs';

const SESSION_ID = '01a23570-a22a-7dac-9d5c-9757efe91ad7';
const CWD = 'C:\\Users\\developer\\Documents\\demo';
const PROJECT_KEY = 'C--Users-developer-Documents-demo';
const REL = `--C--Users-developer-Documents-demo--/2026-12-14T01-50-19-784Z_${SESSION_ID}.jsonl`;

function header({ cwd = CWD, id = SESSION_ID } = {}) {
  return { type: 'session', version: 3, id, timestamp: '2026-12-14T01:50:19.784Z', cwd };
}

function assistant({
  entryId = 'a1',
  responseId = 'resp_01A',
  model = 'deepseek-v4',
  provider = 'magpie',
  ts = '2026-12-14T01:51:26.000Z',
  input = 10,
  cacheRead = 100,
  cacheWrite = 5,
  output = 20,
  reasoning = 7,
  stopReason = 'stop',
} = {}) {
  return {
    type: 'message',
    id: entryId,
    parentId: null,
    timestamp: ts,
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: '这段正文不应入库' }],
      api: 'openai-completions',
      provider,
      model,
      usage: {
        input,
        output,
        cacheRead,
        cacheWrite,
        reasoning,
        totalTokens: input + output + cacheRead + cacheWrite,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason,
      timestamp: Date.parse(ts) - 1000,
      responseId,
    },
  };
}

function setup(dir, rows, rel = REL) {
  const sessionsDir = join(dir, 'pi', 'sessions');
  const full = join(sessionsDir, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
  return { sessionsDir, full };
}

test('pi discover walks session transcripts recursively', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir } = setup(dir, [header(), assistant()]);
    const discovery = await piAdapter.discover({ sessionsDir });
    assert.equal(discovery.available, true);
    assert.equal(discovery.files.length, 1);
    assert.equal(discovery.files[0].relPath, REL);
  } finally {
    cleanup();
  }
});

test('pi folds cache into input, keeps reasoning separate and timing unknown', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir } = setup(dir, [header(), assistant({ input: 10, cacheRead: 100, cacheWrite: 5, output: 20, reasoning: 7 })]);
    const config = { sessionsDir };
    const result = await piAdapter.readIncremental({}, config, await piAdapter.discover(config));
    assert.equal(result.events.length, 1);

    const event = piAdapter.normalize(result.events[0]);
    assert.equal(event.source, 'pi');
    assert.equal(event.event_id, 'resp_01A');
    assert.equal(event.session_id, SESSION_ID);
    assert.equal(event.project_key, PROJECT_KEY);
    assert.equal(event.project_path, CWD);
    assert.equal(event.model_display, 'deepseek-v4');
    assert.equal(event.provider, 'magpie');
    assert.equal(event.agent_role, null);
    assert.equal(event.input_tokens, 10 + 100 + 5, 'cache is a subset of input');
    assert.equal(event.cache_read_tokens, 100);
    assert.equal(event.cache_write_tokens, 5);
    assert.equal(event.output_tokens, 20);
    assert.equal(event.reasoning_tokens, 7, 'reasoning stays visible without being added again');
    assert.equal(event.total_tokens, 115 + 20);
    assert.equal(event.token_quality, 'recorded');
    assert.equal(event.timing_quality, 'unknown');
    assert.equal(event.ttft_ms, null);
    assert.equal(event.duration_ms, null);
    assert.equal(event.credits, null);
    assert.equal(event.status, 'completed');
    assert.equal(event.stop_reason, 'stop');
    assert.equal(event.ts_utc, '2026-12-14T01:51:26.000Z');
    assert.equal(event.raw_ref, `${REL}:2`);
  } finally {
    cleanup();
  }
});

test('pi collects usage entries, compaction, branch summary and nested tool usage', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const rows = [
      header(),
      assistant({ entryId: 'a1', responseId: 'resp_1' }),
      {
        type: 'usage',
        id: 'u1',
        parentId: 'a1',
        timestamp: '2026-12-14T01:52:00.000Z',
        kind: 'cache_warm',
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        usage: { input: 0, output: 0, cacheRead: 50000, cacheWrite: 0, totalTokens: 50000, cost: {} },
      },
      {
        type: 'compaction',
        id: 'c1',
        parentId: 'u1',
        timestamp: '2026-12-14T01:53:00.000Z',
        summary: 'x',
        firstKeptEntryId: 'a1',
        tokensBefore: 50000,
        usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110, cost: {} },
      },
      {
        type: 'branch_summary',
        id: 'b1',
        parentId: 'c1',
        timestamp: '2026-12-14T01:54:00.000Z',
        fromId: 'a1',
        summary: 'y',
        usage: { input: 20, output: 4, cacheRead: 30, cacheWrite: 0, totalTokens: 54, cost: {} },
      },
      {
        type: 'message',
        id: 't1',
        parentId: 'b1',
        timestamp: '2026-12-14T01:55:00.000Z',
        message: {
          role: 'toolResult',
          toolCallId: 'call_1',
          toolName: 'imagegen',
          content: [{ type: 'text', text: 'z' }],
          usage: { input: 50, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 55, cost: {} },
          isError: false,
          timestamp: Date.parse('2026-12-14T01:54:59.000Z'),
        },
      },
    ];
    const { sessionsDir } = setup(dir, rows);
    const config = { sessionsDir };
    const result = await piAdapter.readIncremental({}, config, await piAdapter.discover(config));
    assert.equal(result.events.length, 5);
    const events = result.events.map((raw) => piAdapter.normalize(raw));
    assert.deepEqual(events.map((event) => event.event_id), [
      'resp_1',
      `${SESSION_ID}:u1`,
      `${SESSION_ID}:c1`,
      `${SESSION_ID}:b1`,
      `${SESSION_ID}:t1`,
    ]);
    assert.equal(events[1].provider, 'anthropic');
    assert.equal(events[1].model_display, 'claude-sonnet-4-5');
    assert.equal(events[1].input_tokens, 50000);
    assert.equal(events[1].cache_read_tokens, 50000);
    assert.equal(events[2].input_tokens, 100);
    assert.equal(events[2].output_tokens, 10);
    assert.equal(events[3].input_tokens, 50, 'branch summary folds cacheRead');
    assert.equal(events[3].output_tokens, 4);
    assert.equal(events[4].agent_role, 'tool');
    assert.equal(events[4].input_tokens, 50);
    assert.equal(events[4].model_display, null, 'nested tool usage has no model of its own');
  } finally {
    cleanup();
  }
});

test('pi counts bad lines and skips usage-less or non-assistant messages', () => {
  const noUsage = assistant({ entryId: 'a2' });
  delete noUsage.message.usage;
  const zeroUsage = assistant({ entryId: 'a3' });
  zeroUsage.message.usage = { input: null, output: null };
  const badTs = assistant({ entryId: 'a4', ts: 'not-a-date' });
  badTs.message.timestamp = 'not-a-number';
  const parsed = parsePiLines([
    JSON.stringify(header()),
    '{bad json',
    JSON.stringify({ type: 'message', id: 'u0', message: { role: 'user', content: 'hello' } }),
    JSON.stringify(noUsage),
    JSON.stringify(zeroUsage),
    JSON.stringify(badTs),
    JSON.stringify(assistant({ entryId: 'a5', responseId: 'resp_ok' })),
  ].join('\n'));
  assert.equal(parsed.events.length, 1);
  assert.equal(parsed.events[0].messageId, 'resp_ok');
  assert.equal(parsed.badLines, 3, 'bad json + unusable usage + invalid timestamp');
  assert.equal(parsed.missingUsage, 1);
  assert.equal(parsed.skipped, 3, 'header + user message + assistant without usage');
  assert.equal(parsed.lineNo, 7);
});

test('pi falls back to session + entry id and then the file name', async () => {
  const noResp = assistant({ entryId: 'e1' });
  delete noResp.message.responseId;
  const parsed = parsePiLines(JSON.stringify(noResp));
  const event = normalizePi({ ...parsed.events[0], sessionId: SESSION_ID, cwd: CWD, relPath: REL });
  assert.equal(event.event_id, `${SESSION_ID}:e1`);

  const { dir, cleanup } = makeTempHome();
  try {
    const row = assistant({ entryId: 'e2' });
    delete row.message.responseId;
    const { sessionsDir } = setup(dir, [row]);
    const config = { sessionsDir };
    const result = await piAdapter.readIncremental({}, config, await piAdapter.discover(config));
    const normalized = piAdapter.normalize(result.events[0]);
    assert.equal(normalized.session_id, SESSION_ID, 'session id comes from the file name when the header is missing');
    assert.equal(normalized.event_id, `${SESSION_ID}:e2`);
  } finally {
    cleanup();
  }
});

test('pi maps aborted and error stop reasons to statuses', () => {
  const aborted = normalizePi({
    ...parsePiLines(JSON.stringify(assistant({ stopReason: 'aborted' }))).events[0],
    sessionId: SESSION_ID, cwd: CWD, relPath: REL,
  });
  assert.equal(aborted.status, 'cancelled');
  assert.equal(aborted.stop_reason, 'aborted');
  const failed = normalizePi({
    ...parsePiLines(JSON.stringify(assistant({ stopReason: 'error' }))).events[0],
    sessionId: SESSION_ID, cwd: CWD, relPath: REL,
  });
  assert.equal(failed.status, 'error');
});

test('pi incrementally tails appended assistant messages and dedupes through the store', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  try {
    const { sessionsDir, full } = setup(dir, [header(), assistant({ entryId: 'a1', responseId: 'resp_1' })]);
    const config = { sessionsDir };
    const first = await piAdapter.readIncremental({}, config, await piAdapter.discover(config));
    assert.equal(first.events.length, 1);
    assert.equal(first.cursor.parserVersion, 1);

    writeFileSync(full, `${JSON.stringify(assistant({ entryId: 'a2', responseId: 'resp_2', ts: '2026-12-14T01:51:36.000Z' }))}\n`, { flag: 'a' });
    const second = await piAdapter.readIncremental(first.cursor, config, await piAdapter.discover(config));
    assert.equal(second.events.length, 1);
    assert.equal(second.events[0].messageId, 'resp_2');
    assert.equal(piAdapter.normalize(second.events[0]).session_id, SESSION_ID);
    assert.equal(piAdapter.normalize(second.events[0]).project_key, PROJECT_KEY);

    const db = openDatabase(dbPath);
    try {
      const inserted = insertEvents(db, [...first.events, ...second.events].map((raw) => piAdapter.normalize(raw)));
      assert.equal(inserted.inserted, 2);
      const replay = insertEvents(db, second.events.map((raw) => piAdapter.normalize(raw)));
      assert.equal(replay.inserted, 0, 'unique source+event_id drops the duplicate');
      assert.equal(replay.duplicates, 1);
    } finally {
      closeDatabase(db);
    }
  } finally {
    cleanup();
  }
});

test('pi never carries prompt text into the stored event', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const marker = 'pi-verify-secret';
    const row = assistant();
    row.message.content = [{ type: 'text', text: marker }];
    const { sessionsDir } = setup(dir, [header(), row]);
    const config = { sessionsDir };
    const result = await piAdapter.readIncremental({}, config, await piAdapter.discover(config));
    const serialized = JSON.stringify(result.events.map((raw) => piAdapter.normalize(raw)));
    assert.ok(!serialized.includes(marker));
    assert.ok(!serialized.includes('content'));
  } finally {
    cleanup();
  }
});

test('pi is configured, registered and resolvable', async () => {
  const { defaultConfig } = await import('../src/config.mjs');
  const { listAdapters, resolveAdapters } = await import('../src/adapters/index.mjs');
  const cfg = defaultConfig();
  assert.equal(cfg.sources.pi.enabled, true);
  assert.match(cfg.sources.pi.sessionsDir, /\.pi[\\/]agent[\\/]sessions$/);
  assert.ok(listAdapters().includes('pi'));
  assert.ok(resolveAdapters(cfg).map((target) => target.adapter.id).includes('pi'));
});
