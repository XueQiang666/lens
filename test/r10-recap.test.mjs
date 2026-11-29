import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { openDatabase } from '../src/db/index.mjs';
import { parseSourceRecords } from '../src/recap/sources.mjs';
import { collectRecap } from '../src/recap/store.mjs';
import { queryRecap } from '../src/recap/query.mjs';

const NOW = Date.parse('2026-11-20T12:00:00.000Z');

function userRow(ts, text) {
  return JSON.stringify({
    type: 'user', timestamp: new Date(ts).toISOString(), origin: { kind: 'human' },
    message: { role: 'user', content: [{ type: 'text', text }] },
  });
}

test('D75 TODO matching requires an explicit marker or a deferred action', () => {
  const records = [
    { type: 'user/message', time: NOW, data: { source: { kind: 'user' }, content: '下次会议记录' } },
    { type: 'user/message', time: NOW + 1, data: { source: { kind: 'user' }, content: '下次修复发布脚本' } },
  ];
  const facts = parseSourceRecords('raccoon', records);
  assert.equal(facts.todos.length, 1);
  assert.match(facts.todos[0].quote, /下次修复/);
});

test('D75 todos with the same 60-character prefix keep distinct full-text identities', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lens-r10-recap-'));
  const db = openDatabase(':memory:');
  try {
    const projectsDir = join(root, 'projects');
    const rel = 'D--workspace-demo/session.jsonl';
    const full = join(projectsDir, rel);
    mkdirSync(dirname(full), { recursive: true });
    const prefix = `待办：${'相同前缀'.repeat(20)}`;
    writeFileSync(full, [
      JSON.stringify({ type: 'workspace-directories', directories: ['D:\\workspace\\demo'] }),
      userRow(NOW - 2000, `${prefix}方案甲`),
      userRow(NOW - 2000, `${prefix}方案乙`),
      userRow(NOW - 1000, '下次会议记录'),
      '',
    ].join('\n'));
    const result = await collectRecap({ db, projectsDir, timezone: 'Asia/Shanghai', now: NOW, sources: {} });
    assert.equal(result.errors, 0, result.lastError);
    const rows = db.prepare('SELECT quote, text_hash FROM recap_todo ORDER BY id').all();
    assert.equal(rows.length, 2);
    assert.equal(rows[0].quote, rows[1].quote);
    assert.notEqual(rows[0].text_hash, rows[1].text_hash);
    assert.ok(rows.every((row) => /^[a-f0-9]{64}$/.test(row.text_hash)));
    const window = queryRecap(db, { days: 1, timezone: 'Asia/Shanghai', now: new Date(NOW) });
    assert.equal(window.todos.length, 2);
    assert.notEqual(window.todos[0].key, window.todos[1].key);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
