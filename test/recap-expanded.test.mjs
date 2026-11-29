import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import zlib from 'node:zlib';

import { openDatabase } from '../src/db/index.mjs';
import { collectExpandedRecap } from '../src/recap/expanded-store.mjs';
import { queryRecap } from '../src/recap/query.mjs';
import { summarizeSources } from '../src/recap/aggregate.mjs';

const NOW = new Date('2026-11-27T12:00:00.000Z');
const T = Date.parse('2026-11-27T02:00:00.000Z');

function record(type, time, data = {}) {
  return JSON.stringify({ type, time, data });
}

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'lens-recap-expanded-'));
  const raccoonDir = path.join(root, 'raccoon', 'hash-a');
  const dshDir = path.join(root, 'dsh', 'project-a', 'session-a');
  mkdirSync(raccoonDir, { recursive: true });
  mkdirSync(dshDir, { recursive: true });
  const raccoonPath = path.join(raccoonDir, 'session.jsonl');
  const dshPath = path.join(dshDir, 'session.v4.jsonl.zstd');
  const raccoonRows = [
    JSON.stringify({ type: 'session', id: 'r-real', cwd: 'D:\\workspace\\alpha', origin: 'subagent' }),
    record('user/message', T, { source: 'user', content: '先不做旧方案，下次再看' }),
    record('user/message', T + 1, { source: 'runtime', content: 'runtime secret body' }),
    record('tool/call', T + 2, { name: 'read_file', arguments: { path: 'D:\\workspace\\alpha\\a.txt' } }),
  ];
  writeFileSync(raccoonPath, `${raccoonRows.join('\n')}\n`);
  const dshRows = [
    JSON.stringify({ type: 'session', id: 'd-real', cwd: 'D:\\workspace\\beta' }),
    record('model/selection', T, { model: 'd-model' }),
    record('user/message', T + 3, { source: { kind: 'user' }, content: [{ type: 'text', text: '待办：补回归测试' }] }),
    record('user/message', T + 4, { source: { kind: 'agent-instructions' }, content: [{ type: 'text', text: 'injected secret body' }] }),
    record('tool/call', T + 5, { name: 'write_file', arguments: JSON.stringify([{ path: 'D:\\workspace\\beta\\b.mjs' }]) }),
  ];
  writeFileSync(dshPath, zlib.zstdCompressSync(Buffer.from(`${dshRows.join('\n')}\n`)));
  return {
    root, raccoonPath, dshPath,
    sources: { raccoon: { enabled: true, sessionsDir: path.join(root, 'raccoon') }, dsh: { enabled: true, sessionsDir: path.join(root, 'dsh') } },
  };
}

test('expanded recap captures raccoon and dsh facts separately without persisting bodies', async () => {
  const ctx = fixture();
  const db = openDatabase(':memory:');
  try {
    const stats = await collectExpandedRecap(db, { sources: ctx.sources, timezone: 'Asia/Shanghai' });
    assert.equal(stats.sources.raccoon.filesRead, 1, stats.sources.raccoon.lastError);
    assert.equal(stats.sources.dsh.filesRead, 1, stats.sources.dsh.lastError);
    const window = queryRecap(db, { days: 2, timezone: 'Asia/Shanghai', now: NOW });
    assert.deepEqual(window.sessions.map((s) => s.source).sort(), ['dsh', 'raccoon']);
    const raccoon = window.sessions.find((s) => s.source === 'raccoon');
    const dsh = window.sessions.find((s) => s.source === 'dsh');
    assert.equal(raccoon.human.length, 1);
    assert.equal(raccoon.tools, 1);
    assert.equal(raccoon.subagent, true);
    assert.equal(dsh.human.length, 1);
    assert.equal(dsh.tools, 1);
    assert.deepEqual(Object.keys(dsh.edits), ['workspace/beta/b.mjs']);
    assert.equal(summarizeSources(window.sessions).find((row) => row.source === 'dsh').edits, 1);
    assert.equal(window.todos.length, 2);
    const dump = ['recap_session', 'recap_day', 'recap_todo'].flatMap((table) =>
      db.prepare(`SELECT * FROM ${table}`).all().map((row) => JSON.stringify(row))).join('\n');
    assert.doesNotMatch(dump, /runtime secret body|injected secret body/);
    assert.match(dump, /待办：补回归测试/);
  } finally {
    db.close();
    rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('D72 a file with no complete record advances its cursor instead of being re-read', async () => {
  const ctx = fixture();
  const db = openDatabase(':memory:');
  try {
    // A raccoon transcript whose last line is still being written: the tail
    // holds no newline, so there is no complete record to parse yet.
    writeFileSync(ctx.raccoonPath, record('user/message', T + 30, { source: 'user', content: '半行还没写完' }));
    const first = await collectExpandedRecap(db, { sources: ctx.sources, timezone: 'Asia/Shanghai' });
    assert.equal(first.sources.raccoon.filesIdle, 1, first.sources.raccoon.lastError);
    assert.equal(first.sources.raccoon.filesRead, 0);

    // Before the fix the cursor entry was left untouched (offset 0 against a
    // non-empty file), so the unchanged check never matched and the file was
    // re-read and re-decoded on every tick. The idle path records the snapshot
    // instead, which makes the next tick a plain skip.
    const second = await collectExpandedRecap(db, { sources: ctx.sources, timezone: 'Asia/Shanghai' });
    assert.equal(second.sources.raccoon.filesSkipped, 1);
    assert.equal(second.sources.raccoon.filesIdle, 0);

    // Completing the line makes the record available, and the cursor still
    // starts where it left off.
    appendFileSync(ctx.raccoonPath, '\n');
    const third = await collectExpandedRecap(db, { sources: ctx.sources, timezone: 'Asia/Shanghai' });
    assert.equal(third.sources.raccoon.filesRead, 1, third.sources.raccoon.lastError);
    const row = db.prepare("SELECT * FROM recap_day WHERE source = 'raccoon'").get();
    assert.equal(row.messages, 1);
  } finally {
    db.close();
    rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('expanded recap is incremental and rebuilds a rotated raccoon file', async () => {
  const ctx = fixture();
  const db = openDatabase(':memory:');
  try {
    const first = await collectExpandedRecap(db, { sources: ctx.sources, timezone: 'Asia/Shanghai' });
    assert.equal(first.sources.raccoon.filesRead, 1);
    const second = await collectExpandedRecap(db, { sources: ctx.sources, timezone: 'Asia/Shanghai' });
    assert.equal(second.sources.raccoon.filesSkipped, 1);
    appendFileSync(ctx.raccoonPath, `${record('tool/call', T + 10, { name: 'read_file', arguments: { path: 'a' } })}\n`);
    await collectExpandedRecap(db, { sources: ctx.sources, timezone: 'Asia/Shanghai' });
    let row = db.prepare("SELECT * FROM recap_day WHERE source = 'raccoon'").get();
    assert.equal(row.tools, 2);
    writeFileSync(ctx.raccoonPath, `${JSON.stringify({ type: 'session', id: 'r-new', cwd: 'D:\\workspace\\alpha' })}\n`);
    const rotated = await collectExpandedRecap(db, { sources: ctx.sources, timezone: 'Asia/Shanghai' });
    assert.equal(rotated.sources.raccoon.filesRebuilt, 1);
    row = db.prepare("SELECT * FROM recap_day WHERE source = 'raccoon'").get();
    assert.equal(row, undefined);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM recap_todo WHERE source = 'raccoon'").get().n, 0);
    writeFileSync(ctx.dshPath, zlib.zstdCompressSync(Buffer.from(`${[
      JSON.stringify({ type: 'session', id: 'd-new', cwd: 'D:\\workspace\\beta' }),
      record('user/message', T + 20, { source: { kind: 'user' }, content: [{ type: 'text', text: '替换后的会话' }] }),
    ].join('\n')}\n`)));
    const dshRotated = await collectExpandedRecap(db, { sources: ctx.sources, timezone: 'Asia/Shanghai' });
    assert.equal(dshRotated.sources.dsh.filesRebuilt, 1);
    row = db.prepare("SELECT * FROM recap_day WHERE source = 'dsh'").get();
    assert.equal(row.messages, 1);
    assert.equal(row.tools, 0);
  } finally {
    db.close();
    rmSync(ctx.root, { recursive: true, force: true });
  }
});
