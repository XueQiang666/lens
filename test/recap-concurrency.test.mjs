import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { openDatabase } from '../src/db/index.mjs';
import { collectRecap } from '../src/recap/store.mjs';

const NOW = Date.parse('2026-11-20T12:00:00.000Z');

function userRow(text) {
  return JSON.stringify({
    type: 'user',
    timestamp: new Date(NOW).toISOString(),
    origin: { kind: 'human' },
    message: { role: 'user', content: [{ type: 'text', text }] },
  });
}

function setup() {
  const root = mkdtempSync(path.join(tmpdir(), 'lens-recap-concurrency-'));
  const projectsDir = path.join(root, 'projects');
  mkdirSync(projectsDir, { recursive: true });
  const dbPath = path.join(root, 'lens.db');
  const first = openDatabase(dbPath);
  const second = openDatabase(dbPath);
  return {
    projectsDir, dbPath, first, second,
    file(name) {
      const full = path.join(projectsDir, name);
      writeFileSync(full, `${userRow(name)}\n`);
      return full;
    },
    collect(db) {
      return collectRecap({ db, projectsDir, timezone: 'Asia/Shanghai', now: NOW });
    },
    close() {
      first.close();
      second.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test('D31 concurrent collectors preserve different-file cursor updates without double counting', async () => {
  const ctx = setup();
  try {
    ctx.file('a.jsonl');
    ctx.file('b.jsonl');
    await Promise.all([ctx.collect(ctx.first), ctx.collect(ctx.second)]);
    assert.equal(ctx.first.prepare('SELECT COUNT(*) AS n FROM recap_session').get().n, 2);
    assert.equal(ctx.first.prepare('SELECT SUM(messages) AS n FROM recap_day').get().n, 2);
    const cursor = JSON.parse(ctx.first.prepare("SELECT cursor_json FROM source_state WHERE source = 'recap'").get().cursor_json);
    assert.deepEqual(Object.keys(cursor.files).sort(), ['a.jsonl', 'b.jsonl']);
  } finally {
    ctx.close();
  }
});

test('D31 two processes collect the same appended transcript once', async () => {
  const ctx = setup();
  const children = [];
  try {
    const file = ctx.file('processes.jsonl');
    writeFileSync(file, `${Array.from({ length: 100 }, (_, index) => userRow(`row-${index}`)).join('\n')}\n`);
    await ctx.collect(ctx.first);
    appendFileSync(file, `${userRow('appended')}\n`);
    const barrier = path.join(path.dirname(ctx.dbPath), 'start');
    const ready = [0, 1].map((index) => path.join(path.dirname(ctx.dbPath), `ready-${index}`));
    const script = `
      import { existsSync, writeFileSync } from 'node:fs';
      const { openDatabase } = await import(process.argv[1]);
      const { collectRecap } = await import(process.argv[2]);
      const db = openDatabase(process.argv[3]);
      writeFileSync(process.argv[6], 'ready');
      const sleeper = new Int32Array(new SharedArrayBuffer(4));
      while (!existsSync(process.argv[5])) Atomics.wait(sleeper, 0, 0, 20);
      const stats = await collectRecap({ db, projectsDir: process.argv[4], timezone: 'Asia/Shanghai', now: ${NOW} });
      console.log(JSON.stringify(stats));
      db.close();
    `;
    for (let index = 0; index < 2; index += 1) {
      children.push(spawn(process.execPath, ['--input-type=module', '-e', script,
        new URL('../src/db/index.mjs', import.meta.url).href,
        new URL('../src/recap/store.mjs', import.meta.url).href,
        ctx.dbPath, ctx.projectsDir, barrier, ready[index],
      ], { stdio: ['ignore', 'pipe', 'pipe'] }));
    }
    const deadline = Date.now() + 5000;
    while (!ready.every((filePath) => existsSync(filePath)) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(ready.every((filePath) => existsSync(filePath)), 'both collectors must reach the start barrier');
    writeFileSync(barrier, 'go');
    const exits = await Promise.all(children.map((child) => new Promise((resolve, reject) => {
      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
      child.once('error', reject);
      child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(stderr || `collector exited ${code}`)));
    })));
    assert.equal(exits.length, 2);
    assert.equal(ctx.first.prepare('SELECT SUM(messages) AS n FROM recap_day').get().n, 101);
    const cursor = JSON.parse(ctx.first.prepare("SELECT cursor_json FROM source_state WHERE source = 'recap'").get().cursor_json);
    assert.equal(cursor.files['processes.jsonl'].offset, readFileSync(file).length);
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill();
    ctx.close();
  }
});

test('D31 concurrent collectors read the latest same-file offset and count an append once', async () => {
  const ctx = setup();
  try {
    const file = ctx.file('same.jsonl');
    await ctx.collect(ctx.first);
    appendFileSync(file, `${userRow('appended')}\n`);
    await Promise.all([ctx.collect(ctx.first), ctx.collect(ctx.second)]);
    assert.equal(ctx.first.prepare('SELECT SUM(messages) AS n FROM recap_day').get().n, 2);
    const cursor = JSON.parse(ctx.first.prepare("SELECT cursor_json FROM source_state WHERE source = 'recap'").get().cursor_json);
    assert.equal(cursor.files['same.jsonl'].offset, Buffer.byteLength(`${userRow('same.jsonl')}\n${userRow('appended')}\n`));
  } finally {
    ctx.close();
  }
});
