import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { openDatabase } from '../src/db/index.mjs';
import { collectRecap } from '../src/recap/store.mjs';
import { attachUsage } from '../src/recap/aggregate.mjs';
import { saveSourceState } from '../src/store/state.mjs';
import { queryRecap, recapDayKeys } from '../src/recap/query.mjs';

const CLI_PATH = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));

test('D131 a bad optional skill file cannot stop expanded recap collection', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lens-r18-'));
  const db = openDatabase(path.join(root, 'lens.db'));
  try {
    const projectsDir = path.join(root, 'projects');
    mkdirSync(projectsDir);
    const skillPath = path.join(root, 'skill-usage.json');
    writeFileSync(skillPath, JSON.stringify({ broken: { lastUsedAt: 1e300, usageCount: 1 } }));
    const stats = await collectRecap({
      db, projectsDir, skillUsagePath: skillPath, now: NOW, sources: {}, timezone: 'Asia/Shanghai',
    });
    assert.equal(stats.skills, 0);
    assert.match(stats.skillError, /Invalid time value/);
    assert.ok(stats.expandedSources, 'expanded sources still ran');
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('D166 recap query chunks large key sets instead of exceeding SQLite variables', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lens-r18-'));
  const db = openDatabase(path.join(root, 'lens.db'));
  try {
    const keys = Array.from({ length: 1200 }, (_, i) => `2000-01-${String((i % 28) + 1).padStart(2, '0')}`);
    const result = queryRecap(db, { days: 7, timezone: 'Asia/Shanghai', dayKeys: keys });
    assert.deepEqual(result.sessions, []);
    assert.deepEqual(result.truncated, { dayRows: false, messages: false, todos: false });
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

const NOW = Date.parse('2026-11-20T12:00:00.000Z');
const HOUR = 3600000;

function userRow(ts, text) {
  return JSON.stringify({
    type: 'user',
    timestamp: new Date(ts).toISOString(),
    origin: { kind: 'human' },
    message: { role: 'user', content: [{ type: 'text', text }] },
  });
}
function toolRow(ts, name, filePath) {
  return JSON.stringify({
    type: 'assistant',
    timestamp: new Date(ts).toISOString(),
    message: { role: 'assistant', content: [{ type: 'tool_use', name, input: filePath ? { file_path: filePath } : {} }] },
  });
}

function setup() {
  const root = mkdtempSync(path.join(tmpdir(), 'lens-recap-store-'));
  const projectsDir = path.join(root, 'projects');
  const dir = path.join(projectsDir, 'D--workspace-demo');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'sess-a.jsonl');
  const head = [
    JSON.stringify({ type: 'workspace-directories', directories: ['D:\\workspace\\demo'] }),
    JSON.stringify({ type: 'runtime-config', model: 'model-a' }),
  ].join('\n');
  writeFileSync(file, `${head}\n${userRow(NOW - HOUR, '把缓存补上')}\n${toolRow(NOW - HOUR, 'Edit', 'D:\\workspace\\demo\\src\\a.mjs')}\n`);
  const skillFile = path.join(root, 'skill-usage.json');
  writeFileSync(skillFile, JSON.stringify({ 'demo-skill': { usageCount: 3, lastUsedAt: NOW - HOUR } }));
  const db = openDatabase(':memory:');
  return {
    root, projectsDir, file, skillFile, db,
    collect: (extra = {}) => collectRecap({ db, projectsDir, skillUsagePath: skillFile, timezone: 'Asia/Shanghai', now: NOW, ...extra }),
    close: () => {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test('recapDayKeys returns the last N local days ending today', () => {
  const keys = recapDayKeys(3, 'Asia/Shanghai', new Date(NOW));
  assert.equal(keys.length, 3);
  assert.equal(keys[2], '2026-11-20');
  assert.equal(keys[0], '2026-11-18');
});

test('D12 recapDayKeys rejects non-integer and out-of-range day counts', () => {
  for (const bad of [0.5, 0, -1, 40000, NaN, '7', null, undefined]) {
    assert.throws(() => recapDayKeys(bad), /days/i, `days=${bad} must be rejected`);
  }
  assert.equal(recapDayKeys(1, 'Asia/Shanghai', new Date(NOW)).length, 1);
  assert.equal(recapDayKeys(3650, 'Asia/Shanghai', new Date(NOW)).length, 3650);
});

test('D12 queryRecap validates days before touching SQL', () => {
  const ctx = setup();
  try {
    for (const bad of [0.5, 0, -1, 40000, NaN]) {
      assert.throws(() => queryRecap(ctx.db, { days: bad }), /days/i, `days=${bad} must be rejected, not crash SQL`);
    }
    const ok = queryRecap(ctx.db, { days: 7, timezone: 'Asia/Shanghai', now: new Date(NOW) });
    assert.equal(ok.dayKeys.length, 7);
  } finally {
    ctx.close();
  }
});

test('D12 CLI recap --days rejects non-integer and oversized values with exit 1', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lens-recap-days-'));
  try {
    const projectsDir = path.join(root, 'projects');
    mkdirSync(projectsDir, { recursive: true });
    const configFile = path.join(root, 'lens.config.json');
    writeFileSync(configFile, JSON.stringify({ sources: { qoder: { projectsDir } } }));
    const dbPath = path.join(root, 'lens.db');
    for (const bad of ['0.5', '0', '-1', '40000', 'abc']) {
      const r = spawnSync(process.execPath, [CLI_PATH, 'recap', '--days', bad, '--config', configFile, '--db', dbPath], { encoding: 'utf8' });
      assert.equal(r.status, 1, `--days ${bad} must exit 1`);
      assert.match(`${r.stderr}${r.stdout}`, /days/i);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('collectRecap stores session, day and todo rows from a transcript', async () => {
  const ctx = setup();
  try {
    const stats = await ctx.collect();
    assert.equal(stats.errors, 0, stats.lastError);
    assert.equal(stats.filesRead, 1);
    assert.equal(stats.errors, 0);
    assert.equal(stats.rowsBad, 0);
    assert.equal(stats.skills, 1);

    const session = ctx.db.prepare('SELECT * FROM recap_session').get();
    assert.equal(session.session_id, 'qoder:D--workspace-demo/sess-a.jsonl');
    assert.equal(session.model, 'model-a');
    assert.equal(session.project_key, 'd-workspace-demo');

    const day = ctx.db.prepare('SELECT * FROM recap_day').get();
    assert.equal(day.messages, 1);
    assert.equal(day.tools, 1);
    assert.deepEqual(JSON.parse(day.files_json), { 'workspace/demo/src/a.mjs': 1 });
    assert.deepEqual(JSON.parse(day.tool_json), { Edit: 1 });

    assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM recap_skill').get().n, 1);
    assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM recap_todo').get().n, 0);

    const window = queryRecap(ctx.db, { days: 3, timezone: 'Asia/Shanghai', now: new Date(NOW) });
    assert.equal(window.sessions.length, 1);
    assert.equal(window.sessions[0].tools, 1);
    assert.equal(window.sessions[0].human.length, 1);
    assert.equal(window.skills.length, 1);
    // Store mode has no bodies: headline falls back to the placeholder.
    assert.equal(window.sessions[0].human[0].text, '');
  } finally {
    ctx.close();
  }
});

test('collectRecap is incremental and idempotent, and picks up appended rows', async () => {
  const ctx = setup();
  try {
    await ctx.collect();
    const second = await ctx.collect();
    assert.equal(second.filesSkipped, 1);
    assert.equal(second.filesRead, 0);
    assert.equal(ctx.db.prepare('SELECT SUM(messages) AS n FROM recap_day').get().n, 1);

    appendFileSync(ctx.file, `${userRow(NOW - 30 * 60000, '先不做这个，下次再说')}\n`);
    const third = await ctx.collect();
    assert.equal(third.filesRead, 1);
    assert.equal(ctx.db.prepare('SELECT SUM(messages) AS n FROM recap_day').get().n, 2);
    const todo = ctx.db.prepare('SELECT quote FROM recap_todo').get();
    assert.match(todo.quote, /先不做这个/);
  } finally {
    ctx.close();
  }
});

test('collectRecap rebuilds a shrunk file and ignores a half-written tail', async () => {
  const ctx = setup();
  try {
    await ctx.collect();
    // Half row: write the first part without a newline -> not consumed yet.
    const full = userRow(NOW - 60000, '半行测试');
    appendFileSync(ctx.file, full.slice(0, 25));
    const pending = await ctx.collect();
    assert.equal(pending.filesRead, 0);
    appendFileSync(ctx.file, `${full.slice(25)}\n`);
    const completed = await ctx.collect();
    assert.equal(completed.filesRead, 1);
    assert.equal(completed.rowsBad, 0);

    // Rewrite shorter than the stored offset -> clear and re-collect.
    const fresh = [
      JSON.stringify({ type: 'workspace-directories', directories: ['D:\\workspace\\demo'] }),
      userRow(NOW - 2 * HOUR, '重写后的唯一消息'),
    ].join('\n');
    writeFileSync(ctx.file, `${fresh}\n`);
    const rebuilt = await ctx.collect();
    assert.equal(rebuilt.filesRebuilt, 1);
    const day = ctx.db.prepare('SELECT messages, tools FROM recap_day').get();
    assert.equal(day.messages, 1);
    assert.equal(day.tools, 0);
    assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM recap_session').get().n, 1);
  } finally {
    ctx.close();
  }
});

test('D71 an unusable stored cursor clears the rows instead of doubling them', async () => {
  const ctx = setup();
  try {
    await ctx.collect();
    const before = ctx.db.prepare('SELECT messages, tools FROM recap_day').get();
    assert.equal(before.messages, 1);
    const todosBefore = ctx.db.prepare('SELECT COUNT(*) AS n FROM recap_todo').get().n;

    // A cursor whose version matches but whose file map is unusable cannot be
    // migrated: migrateLegacyCursor sees the current version and bails, so
    // loadCursor reports needsReset. Before the fix every file looked new
    // (reset: true) while the stored rows stayed, and applyRows added on top of
    // them — the counters doubled on each collect.
    ctx.db.prepare("UPDATE source_state SET cursor_json = ? WHERE source = 'recap'")
      .run(JSON.stringify({ version: 2, files: null }));
    const stats = await ctx.collect();
    assert.equal(stats.filesRead, 1);
    const after = ctx.db.prepare('SELECT messages, tools FROM recap_day').get();
    assert.deepEqual(after, before, 'a reset cursor rebuilds the same counts, it does not add to them');
    assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM recap_session').get().n, 1);
    assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM recap_todo').get().n, todosBefore);

    // And the reset is stable: the next collect is a plain skip.
    const again = await ctx.collect();
    assert.equal(again.filesSkipped, 1);
    assert.deepEqual(ctx.db.prepare('SELECT messages, tools FROM recap_day').get(), before);
  } finally {
    ctx.close();
  }
});

test('D32 same-name transcripts in different directories keep separate sessions', async () => {
  const ctx = setup();
  try {
    const otherDir = path.join(ctx.projectsDir, 'D--workspace-other');
    mkdirSync(otherDir, { recursive: true });
    writeFileSync(path.join(otherDir, 'sess-a.jsonl'), `${userRow(NOW - 2 * HOUR, '另一个项目的同名会话')}\n`);
    await ctx.collect();
    const rows = ctx.db.prepare('SELECT session_id, project_key FROM recap_session ORDER BY project_key').all();
    assert.equal(rows.length, 2);
    assert.notEqual(rows[0].session_id, rows[1].session_id);
    assert.deepEqual(rows.map((row) => row.project_key), ['d-workspace-demo', 'd-workspace-other']);
    const window = queryRecap(ctx.db, { days: 1, timezone: 'Asia/Shanghai', now: new Date(NOW) });
    assert.equal(window.sessions.length, 2);
    assert.equal(new Set(window.sessions.map((session) => session.recapSessionId)).size, 2);
    assert.ok(window.sessions.every((session) => session.human.length === 1));
    assert.ok(window.sessions.every((session) => session.sessionId === session.recapSessionId));
    assert.ok(window.sessions.every((session) => session.displaySessionId === 'sess-a'));
  } finally {
    ctx.close();
  }
});

test('D32 equal-size replacement rebuilds instead of skipping the file', async () => {
  const ctx = setup();
  try {
    await ctx.collect();
    const original = readFileSync(ctx.file, 'utf8');
    const replacement = `${userRow(NOW - 2 * HOUR, '等长替换后的新消息')}\n${userRow(NOW - 2 * HOUR, '第二条新消息')}`;
    const padding = Buffer.byteLength(original) - Buffer.byteLength(`${replacement}\n`);
    assert.ok(padding >= 0, 'fixture must leave room for equal-size padding');
    writeFileSync(ctx.file, `${replacement}${' '.repeat(padding)}\n`);
    assert.equal(Buffer.byteLength(readFileSync(ctx.file, 'utf8')), Buffer.byteLength(original));
    const rebuilt = await ctx.collect();
    assert.equal(rebuilt.filesRebuilt, 1);
    const day = ctx.db.prepare('SELECT messages, tools FROM recap_day').get();
    assert.equal(day.messages, 2);
    assert.equal(day.tools, 0);
  } finally {
    ctx.close();
  }
});

test('D32 larger replacement with an unchanged head rebuilds from byte zero', async () => {
  const ctx = setup();
  try {
    const prefix = `${JSON.stringify({ type: 'runtime-config', model: `model-${'x'.repeat(400)}` })}\n`;
    writeFileSync(ctx.file, `${prefix}${userRow(NOW - 2 * HOUR, '旧正文')}\n${toolRow(NOW - 2 * HOUR, 'Edit', 'D:\\workspace\\demo\\old.mjs')}\n`);
    await ctx.collect();
    const oldSize = readFileSync(ctx.file).length;
    writeFileSync(ctx.file, `${prefix}${userRow(NOW - 2 * HOUR, '新正文一')}\n${userRow(NOW - 2 * HOUR, '新正文二')}\n${userRow(NOW - 2 * HOUR, '新正文三')}\n`);
    assert.ok(readFileSync(ctx.file).length > oldSize);
    const rebuilt = await ctx.collect();
    assert.equal(rebuilt.filesRebuilt, 1);
    const day = ctx.db.prepare('SELECT messages, tools FROM recap_day').get();
    assert.equal(day.messages, 3);
    assert.equal(day.tools, 0);
  } finally {
    ctx.close();
  }
});

test('D32 legacy cursor triggers one clean rebuild under file-based session ids', async () => {
  const ctx = setup();
  try {
    await ctx.collect();
    const state = ctx.db.prepare("SELECT cursor_json FROM source_state WHERE source = 'recap'").get();
    const cursor = JSON.parse(state.cursor_json);
    ctx.db.prepare("UPDATE source_state SET cursor_json = ? WHERE source = 'recap'").run(JSON.stringify({ ...cursor, version: 1 }));
    const rebuilt = await ctx.collect();
    assert.equal(rebuilt.filesRead, 1);
    assert.equal(rebuilt.filesRebuilt, 1);
    assert.equal(rebuilt.migration.migratedSessions, 1);
    assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM recap_session').get().n, 1);
    assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM recap_day').get().n, 1);
  } finally {
    ctx.close();
  }
});

test('D32 larger rewrite that preserves head and boundary anchor is caught by prefix hash', async () => {
  const ctx = setup();
  try {
    const prefix = `${JSON.stringify({ type: 'runtime-config', model: `model-${'x'.repeat(400)}` })}\n`;
    const oldLine = userRow(NOW - 2 * HOUR, `OLD-MIDDLE-${'x'.repeat(100)}`);
    const newLine = toolRow(NOW - 2 * HOUR, 'Edit', 'D:\\workspace\\demo\\new.mjs');
    const padding = Buffer.byteLength(oldLine) - Buffer.byteLength(newLine);
    assert.ok(padding >= 0);
    const tail = Array.from({ length: 40 }, (_, index) => userRow(NOW - 2 * HOUR, `tail-${index}`)).join('\n');
    writeFileSync(ctx.file, `${prefix}${oldLine}\n${tail}\n`);
    await ctx.collect();
    const oldSize = readFileSync(ctx.file).length;
    writeFileSync(ctx.file, `${prefix}${newLine}${' '.repeat(padding)}\n${tail}\n${userRow(NOW - 2 * HOUR, 'appended')}\n`);
    assert.ok(readFileSync(ctx.file).length > oldSize);
    const rebuilt = await ctx.collect();
    assert.equal(rebuilt.filesRebuilt, 1);
    const day = ctx.db.prepare('SELECT messages, tools FROM recap_day').get();
    assert.equal(day.messages, 41);
    assert.equal(day.tools, 1);
  } finally {
    ctx.close();
  }
});

test('D32 legacy collisions are preserved for audit and excluded from double-counted results', async () => {
  const ctx = setup();
  try {
    const otherDir = path.join(ctx.projectsDir, 'D--workspace-other');
    mkdirSync(otherDir, { recursive: true });
    const otherFile = path.join(otherDir, 'sess-a.jsonl');
    writeFileSync(otherFile, `${userRow(NOW - HOUR, '另一个同名会话')}\n`);
    const relA = 'D--workspace-demo/sess-a.jsonl';
    const relB = 'D--workspace-other/sess-a.jsonl';
    ctx.db.prepare("DELETE FROM recap_day WHERE source = 'qoder'").run();
    ctx.db.prepare("DELETE FROM recap_todo WHERE source = 'qoder'").run();
    ctx.db.prepare("DELETE FROM recap_session WHERE source = 'qoder'").run();
    ctx.db.prepare(`INSERT INTO recap_session(source, session_id, project_key, first_ts, last_ts, meta_json)
      VALUES ('qoder', 'sess-a', 'legacy-collision', ?, ?, NULL)`).run(new Date(NOW).toISOString(), new Date(NOW).toISOString());
    ctx.db.prepare(`INSERT INTO recap_day(source, session_id, day_key, project_key, messages, tools)
      VALUES ('qoder', 'sess-a', '2026-11-20', 'legacy-collision', 2, 0)`).run();
    const cursor = { version: 1, files: {
      [relA]: { sessionId: 'sess-a', offset: readFileSync(ctx.file).length, size: readFileSync(ctx.file).length },
      [relB]: { sessionId: 'sess-a', offset: readFileSync(otherFile).length, size: readFileSync(otherFile).length },
    } };
    saveSourceState(ctx.db, 'recap', { cursor });
    const stats = await ctx.collect();
    assert.deepEqual(stats.migration.collisions, [{ sessionId: 'sess-a', relPaths: [relA, relB], preserved: true }]);
    assert.deepEqual(stats.migration.preservedSessions, ['sess-a']);
    const legacy = ctx.db.prepare("SELECT meta_json FROM recap_session WHERE session_id = 'sess-a'").get();
    assert.equal(JSON.parse(legacy.meta_json).legacyAmbiguous, true);
    const window = queryRecap(ctx.db, { days: 1, timezone: 'Asia/Shanghai', now: new Date(NOW) });
    assert.equal(window.sessions.length, 2);
    assert.ok(window.sessions.every((session) => session.human.length === 1));
  } finally {
    ctx.close();
  }
});

test('D32 missing unique legacy files keep their history under the new identity', async () => {
  const ctx = setup();
  try {
    await ctx.collect();
    const relPath = 'D--workspace-demo/sess-a.jsonl';
    ctx.db.prepare("UPDATE recap_session SET session_id = 'sess-a', meta_json = NULL WHERE source = 'qoder'").run();
    ctx.db.prepare("UPDATE recap_day SET session_id = 'sess-a' WHERE source = 'qoder'").run();
    ctx.db.prepare("UPDATE recap_todo SET session_id = 'sess-a' WHERE source = 'qoder'").run();
    const current = JSON.parse(ctx.db.prepare("SELECT cursor_json FROM source_state WHERE source = 'recap'").get().cursor_json);
    ctx.db.prepare("UPDATE source_state SET cursor_json = ? WHERE source = 'recap'").run(JSON.stringify({
      version: 1, files: { [relPath]: { ...current.files[relPath], sessionId: 'sess-a' } },
    }));
    rmSync(ctx.file);
    const stats = await ctx.collect();
    assert.deepEqual(stats.migration.missingFiles, [relPath]);
    assert.equal(stats.migration.migratedSessions, 1);
    const window = queryRecap(ctx.db, { days: 1, timezone: 'Asia/Shanghai', now: new Date(NOW) });
    assert.equal(window.sessions.length, 1);
    assert.equal(window.sessions[0].sessionId, `qoder:${relPath}`);
    assert.equal(window.sessions[0].human.length, 1);
  } finally {
    ctx.close();
  }
});

test('D32 usage is not attached when a same-name file exists outside the current window', async () => {
  const ctx = setup();
  try {
    const otherDir = path.join(ctx.projectsDir, 'D--workspace-other');
    mkdirSync(otherDir, { recursive: true });
    writeFileSync(path.join(otherDir, 'sess-a.jsonl'), `${userRow(NOW - 48 * HOUR, '窗口外的同名会话')}\n`);
    await ctx.collect();
    ctx.db.prepare(`INSERT INTO usage_event(source, event_id, session_id, ts_utc, ts_local_day, total_tokens, ingested_at)
      VALUES ('qoder', 'u1', 'sess-a', ?, '2026-11-20', 120, ?)`).run(new Date(NOW).toISOString(), new Date(NOW).toISOString());
    const window = queryRecap(ctx.db, { days: 1, timezone: 'Asia/Shanghai', now: new Date(NOW) });
    assert.equal(window.sessions.length, 1);
    attachUsage(ctx.db, window.sessions, { since: window.sinceMs, until: window.untilMs });
    assert.equal(window.sessions[0].requests, null);
    assert.equal(window.sessions[0].tokens, null);
  } finally {
    ctx.close();
  }
});

test('queryRecap windows by local day and hides older sessions', async () => {
  const ctx = setup();
  try {
    await ctx.collect();
    const narrow = queryRecap(ctx.db, { days: 1, timezone: 'Asia/Shanghai', now: new Date(NOW) });
    assert.equal(narrow.sessions.length, 1);
    const later = queryRecap(ctx.db, { days: 3, timezone: 'Asia/Shanghai', now: new Date(NOW + 10 * 24 * HOUR) });
    assert.equal(later.sessions.length, 0);
    assert.equal(later.todos.length, 0);
  } finally {
    ctx.close();
  }
});