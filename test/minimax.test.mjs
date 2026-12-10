import assert from 'node:assert/strict';
import { mkdirSync, truncateSync, writeFileSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import {
  defaultMinimaxSessionsDirs,
  defaultSessionsRoot,
  minimaxAdapter,
  normalizeMiniMax,
  parseMiniMaxLines,
  resolveSessionRoots,
  rootTag,
  sessionIdFromDirName,
} from '../src/adapters/minimax.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { makeTempHome } from './helpers.mjs';

const SESSION_ID = 'mvs_aecbdb2f9a664c5a828224fdc7bf04e2';
const SESSION_B64 = Buffer.from(SESSION_ID, 'utf8').toString('base64url');
const REL = `2026/11/20/10-00-00-000-session_${SESSION_B64}/messages.jsonl`;

function record({
  role = 'assistant',
  model = 'MiniMax-M3.1-Flash',
  input = 32115,
  output = 345,
  cacheRead = 3840,
  cacheWrite = 0,
  timestamp = 1788318810436,
  stopReason = 'toolUse',
  messageId = 'msg-1',
  text = '这段正文不应入库',
} = {}) {
  return JSON.stringify({
    message_id: messageId,
    turn_id: 'turn_1',
    message: {
      role,
      content: [{ type: 'text', text }],
      api: 'anthropic-messages',
      provider: 'minimax',
      model,
      usage: { input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason,
      timestamp,
      responseId: 'resp_1',
    },
  });
}

function setupSession(dir, lines, { sibilingManifest = false } = {}) {
  const sessionsDir = join(dir, 'sessions');
  const full = join(sessionsDir, REL);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, `${lines.join('\n')}\n`, 'utf8');
  if (sibilingManifest) {
    writeFileSync(join(dirname(full), 'manifest.json'), JSON.stringify({ schemaVersion: 1, sessionId: SESSION_ID }), 'utf8');
  }
  return { sessionsDir, full };
}

test('D151 an empty rotation resets the logical line counter', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir, full } = setupSession(dir, [record(), record({ messageId: 'msg-2', timestamp: 1788318820436 })]);
    const first = await minimaxAdapter.readIncremental({}, { sessionsDir, timezone: 'Asia/Shanghai' }, await minimaxAdapter.discover({ sessionsDir, timezone: 'Asia/Shanghai' }));
    assert.ok(first.cursor.files[REL].lines > 0);
    truncateSync(full, 0);
    const rotated = await minimaxAdapter.readIncremental(first.cursor, { sessionsDir, timezone: 'Asia/Shanghai' }, await minimaxAdapter.discover({ sessionsDir, timezone: 'Asia/Shanghai' }));
    assert.equal(rotated.cursor.files[REL].lines, 0);
  } finally {
    cleanup();
  }
});

test('minimax session id decodes from the directory name', () => {
  assert.equal(sessionIdFromDirName(`session_${SESSION_B64}`), SESSION_ID);
  assert.equal(sessionIdFromDirName('session_not-base64!!'), null);
  assert.equal(sessionIdFromDirName('other'), null);
});

test('minimax discover walks messages.jsonl under dated session dirs', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir } = setupSession(dir, [record()]);
    const discovery = await minimaxAdapter.discover({ sessionsDir });
    assert.equal(discovery.available, true);
    assert.equal(discovery.files.length, 1);
    assert.equal(discovery.files[0].relPath, REL);
  } finally {
    cleanup();
  }
});

test('minimax maps usage with cache folded into input', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir } = setupSession(dir, [record()]);
    const sourceConfig = { sessionsDir };
    const result = await minimaxAdapter.readIncremental({}, sourceConfig, await minimaxAdapter.discover(sourceConfig));
    assert.equal(result.events.length, 1);

    const event = minimaxAdapter.normalize(result.events[0]);
    assert.equal(event.source, 'minimax');
    assert.equal(event.event_id, 'msg-1');
    assert.equal(event.session_id, SESSION_ID);
    assert.equal(event.project_key, null, 'no workspace outside prompt text');
    assert.equal(event.model_display, 'MiniMax-M3.1-Flash');
    assert.equal(event.provider, 'minimax');
    assert.equal(event.input_tokens, 32115 + 3840, 'cache read is a subset of input');
    assert.equal(event.cache_read_tokens, 3840);
    assert.equal(event.input_tokens + event.output_tokens, 36300, 'matches the source totalTokens');
    assert.equal(event.total_tokens, 36300);
    assert.equal(event.token_quality, 'recorded');
    assert.equal(event.timing_quality, 'unknown');
    assert.equal(event.duration_ms, null);
    assert.equal(event.credits, null, 'cost is all zeros, not a real price');
    assert.equal(event.status, 'completed');
    assert.equal(event.stop_reason, 'toolUse');
    assert.equal(event.raw_ref, `${REL}:1`);
  } finally {
    cleanup();
  }
});

test('minimax keeps cache writes in the input bucket', () => {
  const parsed = parseMiniMaxLines(`${record({ input: 0, output: 63, cacheRead: 0, cacheWrite: 26151 })}\n`);
  assert.equal(parsed.events.length, 1);
  const event = normalizeMiniMax({ ...parsed.events[0], sessionId: SESSION_ID, relPath: REL });
  assert.equal(event.input_tokens, 26151);
  assert.equal(event.cache_write_tokens, 26151);
  assert.equal(event.total_tokens, 26214, 'equals the source totalTokens');
});

test('minimax skips non-assistant records, missing usage and bad lines', () => {
  const withoutUsage = JSON.stringify({ message_id: 'msg-u', message: { role: 'assistant', model: 'MiniMax-M3', content: [] } });
  const user = record({ role: 'user', messageId: 'msg-user' });
  const parsed = parseMiniMaxLines([withoutUsage, user, '{bad json', record()].join('\n'));
  assert.equal(parsed.events.length, 1);
  assert.equal(parsed.badLines, 1);
  assert.equal(parsed.skipped, 2);
});

test('D46 minimax counts an out-of-range timestamp as a bad line instead of throwing', () => {
  const lines = [
    record({ messageId: 'msg-huge', timestamp: 1e300 }),
    record({ messageId: 'msg-max', timestamp: Number.MAX_SAFE_INTEGER }),
    record({ messageId: 'msg-neg', timestamp: -1e300 }),
  ].join('\n');
  const parsed = parseMiniMaxLines(lines);
  assert.equal(parsed.events.length, 0);
  assert.equal(parsed.badLines, 3, 'each unrepresentable timestamp is accounted for');
  assert.equal(parsed.lineNo, 3, 'the cursor still advances past every line');

  const mixed = parseMiniMaxLines([
    record({ messageId: 'msg-huge', timestamp: 1e300 }),
    record({ messageId: 'msg-ok', timestamp: 1788318810436 }),
    record({ messageId: 'msg-neg', timestamp: -1e300 }),
  ].join('\n'));
  assert.equal(mixed.events.length, 1, 'a bad line never takes its neighbours down');
  assert.equal(mixed.events[0].messageId, 'msg-ok');
  assert.equal(mixed.events[0].endedAt, '2026-09-02T03:13:30.436Z');
  assert.equal(mixed.badLines, 2);
});

test('D46 minimax still accepts legal millisecond, second-precision and string timestamps', () => {
  const parsed = parseMiniMaxLines([
    record({ messageId: 'msg-ms', timestamp: 1788318810436 }),
    record({ messageId: 'msg-str', timestamp: '1788318810436' }),
  ].join('\n'));
  assert.equal(parsed.events.length, 2);
  assert.equal(parsed.badLines, 0);
  assert.equal(parsed.events[0].endedAt, parsed.events[1].endedAt);
});

test('minimax incremental tail waits for a complete line and keeps the session id', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir, full } = setupSession(dir, [record()]);
    const sourceConfig = { sessionsDir };
    const first = await minimaxAdapter.readIncremental({}, sourceConfig, await minimaxAdapter.discover(sourceConfig));
    assert.equal(first.events.length, 1);

    const secondRecord = record({ messageId: 'msg-2', timestamp: 1788318811436 });
    writeFileSync(full, secondRecord, { flag: 'a' });
    const torn = await minimaxAdapter.readIncremental(first.cursor, sourceConfig, await minimaxAdapter.discover(sourceConfig));
    assert.equal(torn.events.length, 0, 'a record without its newline is not parsed yet');

    writeFileSync(full, '\n', { flag: 'a' });
    const second = await minimaxAdapter.readIncremental(torn.cursor, sourceConfig, await minimaxAdapter.discover(sourceConfig));
    assert.equal(second.events.length, 1);
    assert.equal(second.events[0].messageId, 'msg-2');
    assert.equal(second.events[0].sessionId, SESSION_ID);

    const third = await minimaxAdapter.readIncremental(second.cursor, sourceConfig, await minimaxAdapter.discover(sourceConfig));
    assert.equal(third.events.length, 0);
    assert.equal(third.bytesRead, 0);
  } finally {
    cleanup();
  }
});

test('minimax falls back to manifest.json when the directory name is opaque', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const sessionsDir = join(dir, 'sessions');
    const sessionDir = join(sessionsDir, '2026', '11', '20', 'plain-dir');
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, 'messages.jsonl'), `${record()}\n`, 'utf8');
    writeFileSync(join(sessionDir, 'manifest.json'), JSON.stringify({ schemaVersion: 1, sessionId: SESSION_ID }), 'utf8');

    const sourceConfig = { sessionsDir };
    const result = await minimaxAdapter.readIncremental({}, sourceConfig, await minimaxAdapter.discover(sourceConfig));
    assert.equal(result.events.length, 1);
    assert.equal(result.events[0].sessionId, SESSION_ID);
  } finally {
    cleanup();
  }
});

test('D25 minimax keeps the old cursor when a rotated file cannot be opened', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir, full } = setupSession(dir, [record()]);
    const config = { sessionsDir };
    const first = await minimaxAdapter.readIncremental({}, config, await minimaxAdapter.discover(config));
    truncateSync(full, 0);
    const discovery = await minimaxAdapter.discover(config);
    unlinkSync(full);

    const failed = await minimaxAdapter.readIncremental(first.cursor, config, discovery);
    assert.deepEqual(failed.rotatedFiles, []);
    assert.deepEqual(failed.cursor.files[REL], first.cursor.files[REL]);
    assert.equal(failed.errors.length, 1);
  } finally {
    cleanup();
  }
});

test('D34 minimax upgrades an unchanged legacy cursor with file tracking anchors', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir } = setupSession(dir, [record()]);
    const config = { sessionsDir };
    const first = await minimaxAdapter.readIncremental({}, config, await minimaxAdapter.discover(config));
    const legacy = JSON.parse(JSON.stringify(first.cursor));
    delete legacy.files[REL].identity;
    delete legacy.files[REL].head;
    delete legacy.files[REL].anchor;

    const upgraded = await minimaxAdapter.readIncremental(legacy, config, await minimaxAdapter.discover(config));
    assert.equal(upgraded.events.length, 0);
    assert.ok(upgraded.cursor.files[REL].identity);
    assert.ok(upgraded.cursor.files[REL].head);
    assert.equal(Object.hasOwn(upgraded.cursor.files[REL], 'anchor'), true);
  } finally {
    cleanup();
  }
});

test('D34 minimax detects an equal-size same-path replacement', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir, full } = setupSession(dir, [record()]);
    const config = { sessionsDir };
    const first = await minimaxAdapter.readIncremental({}, config, await minimaxAdapter.discover(config));
    writeFileSync(full, `${record({ messageId: 'msg-2' })}\n`, 'utf8');

    const replaced = await minimaxAdapter.readIncremental(first.cursor, config, await minimaxAdapter.discover(config));
    assert.deepEqual(replaced.rotatedFiles, [REL]);
    assert.equal(replaced.events.length, 1);
    assert.equal(replaced.events[0].messageId, 'msg-2');
  } finally {
    cleanup();
  }
});

test('D34 minimax detects a larger replacement with an unchanged head', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir, full } = setupSession(dir, [record({ role: 'user', text: 'x'.repeat(600) }), record()]);
    const config = { sessionsDir };
    const first = await minimaxAdapter.readIncremental({}, config, await minimaxAdapter.discover(config));
    writeFileSync(full, `${record({ role: 'user', text: 'x'.repeat(600) })}\n${record({ stopReason: 'endTurn' })}\n`, 'utf8');

    const replaced = await minimaxAdapter.readIncremental(first.cursor, config, await minimaxAdapter.discover(config));
    assert.deepEqual(replaced.rotatedFiles, [REL]);
    assert.equal(replaced.events.length, 1);
    assert.equal(replaced.events[0].stopReason, 'endTurn');
  } finally {
    cleanup();
  }
});

test('minimax rotation rescans from zero', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir, full } = setupSession(dir, [record()]);
    const sourceConfig = { sessionsDir };
    const first = await minimaxAdapter.readIncremental({}, sourceConfig, await minimaxAdapter.discover(sourceConfig));
    truncateSync(full, 5);
    const rotated = await minimaxAdapter.readIncremental(first.cursor, sourceConfig, await minimaxAdapter.discover(sourceConfig));
    assert.deepEqual(rotated.rotatedFiles, [REL]);
  } finally {
    cleanup();
  }
});

test('minimax never carries prompt text into the stored event', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { sessionsDir } = setupSession(dir, [record({ text: 'v28-secret-prompt' })]);
    const sourceConfig = { sessionsDir };
    const result = await minimaxAdapter.readIncremental({}, sourceConfig, await minimaxAdapter.discover(sourceConfig));
    const serialized = JSON.stringify(result.events.map((raw) => minimaxAdapter.normalize(raw)));
    assert.ok(!serialized.includes('v28-secret-prompt'));
    assert.ok(!serialized.includes('content'));
  } finally {
    cleanup();
  }
});

test('minimax events survive the store round trip and map aborted stops', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  try {
    const { sessionsDir } = setupSession(dir, [
      record({ messageId: 'msg-ok' }),
      record({ messageId: 'msg-abort', stopReason: 'aborted', timestamp: 1788318812436 }),
    ]);
    const sourceConfig = { sessionsDir };
    const result = await minimaxAdapter.readIncremental({}, sourceConfig, await minimaxAdapter.discover(sourceConfig));
    const events = result.events.map((raw) => minimaxAdapter.normalize(raw));

    const db = openDatabase(dbPath);
    try {
      assert.equal(insertEvents(db, events).inserted, 2);
      const rows = db.prepare("SELECT event_id, total_tokens, ts_local_day, status, stop_reason FROM usage_event WHERE source='minimax' ORDER BY event_id").all();
      assert.equal(rows.length, 2);
      assert.equal(rows[0].status, 'aborted');
      assert.equal(rows[1].status, 'completed');
      assert.equal(rows[1].total_tokens, 36300);
      assert.equal(rows[1].ts_local_day, '2026-09-02');
      assert.equal(rows[1].stop_reason, 'tool_use', 'toolUse normalizes to the shared vocabulary');
    } finally {
      closeDatabase(db);
    }
  } finally {
    cleanup();
  }
});

test('minimax is registered as its own source', async () => {
  const { listAdapters } = await import('../src/adapters/index.mjs');
  assert.ok(listAdapters().includes('minimax'));
});

test('minimax reads every data parent it is configured with', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const primary = join(dir, 'home-side', 'v2', 'sessions');
    const moved = join(dir, 'moved-side', '.minimax', 'v2', 'sessions');
    const movedId = 'mvs_0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f';
    const movedRel = `2026/12/10/15-00-08-412-session_${Buffer.from(movedId, 'utf8').toString('base64url')}/messages.jsonl`;
    const primaryFull = join(primary, REL);
    mkdirSync(dirname(primaryFull), { recursive: true });
    writeFileSync(primaryFull, `${record()}\n`, 'utf8');
    const movedFull = join(moved, movedRel);
    mkdirSync(dirname(movedFull), { recursive: true });
    writeFileSync(movedFull, `${record({ messageId: 'msg-moved', timestamp: 1796910682749 })}\n`, 'utf8');

    const config = { sessionsDir: primary, extraSessionsDirs: [moved] };
    const discovery = await minimaxAdapter.discover(config);
    assert.deepEqual(discovery.roots, [primary, moved]);
    assert.equal(discovery.files.length, 2);
    const tag = rootTag(moved, primary);
    assert.ok(tag.endsWith('/'), 'a secondary root must be namespaced');
    assert.ok(discovery.files.some((file) => file.relPath === REL), 'the primary root keeps its historical relPath');
    assert.ok(discovery.files.some((file) => file.relPath === `${tag}${movedRel}`));

    const first = await minimaxAdapter.readIncremental({}, config, discovery);
    assert.equal(first.events.length, 2, 'both roots contribute');
    assert.equal(first.coverage.roots.length, 2);
    assert.match(first.coverage.detail, /数据根 2/);

    const again = await minimaxAdapter.readIncremental(first.cursor, config, await minimaxAdapter.discover(config));
    assert.equal(again.events.length, 0, 'each root keeps its own cursor');
    assert.equal(Object.keys(again.cursor.files).length, 2);
  } finally {
    cleanup();
  }
});

test('rootTag namespaces only non-primary roots', () => {
  const primary = join(homedir(), '.minimax', 'v2', 'sessions');
  assert.equal(rootTag(primary, primary), '');
  assert.match(rootTag(join('D:', 'data', 'minimax', '.minimax', 'v2', 'sessions'), primary), /^[A-Za-z0-9._-]+\/$/);
});

test('overlapping roots collapse to one row because the id is path-independent', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  try {
    const primary = join(dir, 'home-side', 'v2', 'sessions');
    const copied = join(dir, 'moved-side', '.minimax', 'v2', 'sessions');
    for (const root of [primary, copied]) {
      const full = join(root, REL);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, `${[record(), record({ messageId: 'msg-2', timestamp: 1788318820436 })].join('\n')}\n`, 'utf8');
    }
    const config = { sessionsDir: primary, extraSessionsDirs: [copied] };
    const result = await minimaxAdapter.readIncremental({}, config, await minimaxAdapter.discover(config));
    assert.equal(result.events.length, 4, 'both roots really report the same records');

    const db = openDatabase(dbPath);
    try {
      const inserted = insertEvents(db, result.events.map((raw) => minimaxAdapter.normalize(raw)));
      assert.equal(inserted.inserted, 2, 'the copy collapses to the original rows');
      assert.equal(inserted.duplicates, 2, 'the overlapping half is accounted for');
      assert.equal(db.prepare("SELECT COUNT(1) c FROM usage_event WHERE source='minimax'").get().c, 2);
    } finally {
      closeDatabase(db);
    }
  } finally {
    cleanup();
  }
});

test('defaultMinimaxSessionsDirs follows the parents MiniMax recorded', () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const appData = join(dir, 'Roaming');
    mkdirSync(join(appData, 'MiniMax'), { recursive: true });
    writeFileSync(join(appData, 'MiniMax', 'minimax-agent-cn-config.json'), JSON.stringify({
      config: {
        localRuntimeDataParentDir: join(dir, 'moved'),
        localRuntimePreviousDataParentDirs: [join(dir, 'older'), homedir()],
      },
    }), 'utf8');
    const found = defaultMinimaxSessionsDirs({ appData });
    assert.equal(found.sessionsDir, join(homedir(), '.minimax', 'v2', 'sessions'));
    assert.deepEqual(found.extraSessionsDirs, [
      join(dir, 'moved', '.minimax', 'v2', 'sessions'),
      join(dir, 'older', '.minimax', 'v2', 'sessions'),
    ], 'the parent equal to the default root must not be listed twice');
  } finally {
    cleanup();
  }
});

test('defaultMinimaxSessionsDirs degrades to the single root without a profile', () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const found = defaultMinimaxSessionsDirs({ appData: join(dir, 'missing') });
    assert.deepEqual(found.extraSessionsDirs, []);
    assert.equal(found.sessionsDir, join(homedir(), '.minimax', 'v2', 'sessions'));
  } finally {
    cleanup();
  }
});

test('resolveSessionRoots pins to a configured sessionsDir', () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const appData = join(dir, 'Roaming');
    mkdirSync(join(appData, 'MiniMax'), { recursive: true });
    writeFileSync(join(appData, 'MiniMax', 'minimax-agent-cn-config.json'), JSON.stringify({
      config: { localRuntimeDataParentDir: join(dir, 'recorded') },
    }), 'utf8');
    const configured = join(dir, 'copy', 'sessions');
    assert.deepEqual(resolveSessionRoots({ sessionsDir: configured }, { appData }), [configured],
      'a run pointed at a copy must not pick up the live install');
  } finally {
    cleanup();
  }
});

test('resolveSessionRoots follows recorded parents only for the default root', () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const appData = join(dir, 'Roaming');
    mkdirSync(join(appData, 'MiniMax'), { recursive: true });
    writeFileSync(join(appData, 'MiniMax', 'minimax-agent-cn-config.json'), JSON.stringify({
      config: { localRuntimeDataParentDir: join(dir, 'moved') },
    }), 'utf8');
    const moved = join(dir, 'moved', '.minimax', 'v2', 'sessions');
    assert.deepEqual(resolveSessionRoots({}, { appData }), [defaultSessionsRoot(), moved]);
    assert.deepEqual(resolveSessionRoots({ sessionsDir: defaultSessionsRoot() }, { appData }), [defaultSessionsRoot(), moved]);
    assert.deepEqual(resolveSessionRoots({ sessionsDir: defaultSessionsRoot(), extraSessionsDirs: [] }, { appData }),
      [defaultSessionsRoot()], 'an explicit empty list pins the default root');
  } finally {
    cleanup();
  }
});
