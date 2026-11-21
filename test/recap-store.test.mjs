import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { openDatabase } from '../src/db/index.mjs';
import { collectRecap } from '../src/recap/store.mjs';
import { queryRecap, recapDayKeys } from '../src/recap/query.mjs';

const CLI_PATH = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));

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
    assert.equal(stats.filesRead, 1);
    assert.equal(stats.errors, 0);
    assert.equal(stats.rowsBad, 0);
    assert.equal(stats.skills, 1);

    const session = ctx.db.prepare('SELECT * FROM recap_session').get();
    assert.equal(session.session_id, 'sess-a');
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