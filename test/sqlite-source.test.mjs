import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { qoderCreditsAdapter } from '../src/adapters/qoder-credits.mjs';
import { zcodeAdapter } from '../src/adapters/zcode.mjs';
import { makeTempHome } from './helpers.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

// D58: the two SQLite sources opened their upstream database with a bare
// `new DatabaseSync(path, { readOnly: true })`. A read-only connection still
// takes a shared lock, so while the editor holds a write transaction the first
// SELECT fails with SQLITE_BUSY ("database is locked") in ~20ms and the whole
// collection round is lost. miaoshou already set busy_timeout = 2000; the other
// two never did.

function zcodeSource(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, directory TEXT);
    CREATE TABLE model_usage (
      id TEXT PRIMARY KEY, logical_request_id TEXT, attempt_index INTEGER, session_id TEXT,
      query_source TEXT, provider_id TEXT, model_id TEXT, status TEXT,
      completed_at INTEGER, duration_ms INTEGER, time_to_first_token_ms INTEGER, finish_reason TEXT,
      input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER,
      cache_creation_input_tokens INTEGER, cache_read_input_tokens INTEGER, computed_total_tokens INTEGER
    );
    INSERT INTO session VALUES ('sess1', 'proj_a', 'D:\\workspace\\a');
    INSERT INTO model_usage (id, logical_request_id, attempt_index, session_id, query_source, provider_id,
      model_id, status, completed_at, duration_ms, time_to_first_token_ms, finish_reason,
      input_tokens, output_tokens, reasoning_tokens, cache_creation_input_tokens, cache_read_input_tokens,
      computed_total_tokens)
      VALUES ('usage_1', 'req1', 0, 'sess1', 'main_turn', 'account:test', 'GLM-5.3-Flash', 'completed',
        1000, 1000, 300, 'stop', 100, 20, 5, 0, 50, 120);
  `);
  db.close();
}

function qoderCreditsSource(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE chat_sessions (session_id TEXT PRIMARY KEY, cwd TEXT, model TEXT);
    CREATE TABLE chat_session_messages (
      session_id TEXT NOT NULL, message_id TEXT NOT NULL, turn_id TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, turn_credits REAL,
      payload_json TEXT NOT NULL
    );
    INSERT INTO chat_sessions VALUES ('session-1', 'D:\\workspace\\lens', 'dfmodel');
    INSERT INTO chat_session_messages VALUES ('session-1', 'assistant:turn-1', 'turn-1', 1763985600000, 1000, 12.34, 'body');
  `);
  db.close();
}

// A competing writer that holds an EXCLUSIVE transaction — the shape an editor
// takes while checkpointing or migrating its own database.
function holdExclusive(dbPath, holdMs) {
  const holder = spawn(process.execPath, ['-e', `
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(process.argv[1]);
    db.exec('BEGIN EXCLUSIVE');
    console.log('held');
    setTimeout(() => { db.exec('COMMIT'); db.close(); }, Number(process.argv[2]));
  `, dbPath, String(holdMs)], { stdio: ['ignore', 'pipe', 'inherit'] });
  return holder;
}

async function waitForHold(holder) {
  await new Promise((resolve, reject) => {
    holder.stdout.on('data', (chunk) => { if (String(chunk).includes('held')) resolve(); });
    holder.on('exit', (code) => reject(new Error(`holder exited early: ${code}`)));
    setTimeout(() => reject(new Error('holder never signalled')), 5000);
  });
}

// Let the holder commit and close on its own. Killing it mid-transaction leaves
// the -shm/-wal mappings alive for a moment and Windows then refuses to delete
// the temp directory (EPERM in cleanup), which would mask the real assertion.
async function releaseHold(holder) {
  if (holder.exitCode === null) {
    await Promise.race([
      new Promise((resolve) => holder.on('exit', resolve)),
      new Promise((resolve) => setTimeout(() => { holder.kill(); resolve(); }, 4000)),
    ]);
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
}

test('D58 zcode waits out an editor write lock instead of failing the round', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const dbPath = join(dir, 'zcode.sqlite');
    zcodeSource(dbPath);
    const holder = holdExclusive(dbPath, 700);
    try {
      await waitForHold(holder);
      const started = Date.now();
      const result = await zcodeAdapter.readIncremental({}, { dbPath }, await zcodeAdapter.discover({ dbPath }));
      const waited = Date.now() - started;
      assert.equal(result.events.length, 1, 'the read must land after the writer commits');
      assert.ok(waited >= 300, `expected to wait for the exclusive writer, waited ${waited}ms`);
    } finally {
      await releaseHold(holder);
    }
  } finally {
    cleanup();
  }
});

test('D58 qoder-credits waits out an editor write lock instead of failing the round', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const dbPath = join(dir, 'qoder.sqlite');
    qoderCreditsSource(dbPath);
    const holder = holdExclusive(dbPath, 700);
    try {
      await waitForHold(holder);
      const started = Date.now();
      const result = await qoderCreditsAdapter.readIncremental({}, { dbPath }, await qoderCreditsAdapter.discover({ dbPath }));
      const waited = Date.now() - started;
      assert.equal(result.creditEvents.length, 1, 'the read must land after the writer commits');
      assert.ok(waited >= 300, `expected to wait for the exclusive writer, waited ${waited}ms`);
    } finally {
      await releaseHold(holder);
    }
  } finally {
    cleanup();
  }
});

test('D58 an exhausted wait names the source and the timeout it used', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const dbPath = join(dir, 'zcode.sqlite');
    zcodeSource(dbPath);
    const { openReadOnlySource, SOURCE_BUSY_TIMEOUT_MS } = await import('../src/adapters/sqlite-source.mjs');
    assert.ok(SOURCE_BUSY_TIMEOUT_MS > 0, 'the shared constant must be a positive wait');
    const holder = holdExclusive(dbPath, 1200);
    try {
      await waitForHold(holder);
      assert.throws(
        () => openReadOnlySource(dbPath, { label: 'zcode', busyTimeoutMs: 120 }),
        (error) => {
          assert.match(error.message, /zcode/, 'the message must name the source');
          assert.match(error.message, /120/, 'the message must quote the timeout it waited');
          return true;
        },
      );
    } finally {
      await releaseHold(holder);
    }
  } finally {
    cleanup();
  }
});

test('D58 every SQLite source opens through the shared helper and keeps its timeout', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const dbPath = join(dir, 'zcode.sqlite');
    zcodeSource(dbPath);
    const { openReadOnlySource, SOURCE_BUSY_TIMEOUT_MS } = await import('../src/adapters/sqlite-source.mjs');
    const db = openReadOnlySource(dbPath, { label: 'zcode' });
    try {
      assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout, SOURCE_BUSY_TIMEOUT_MS);
      assert.throws(() => db.exec("INSERT INTO model_usage (id) VALUES ('x')"), /readonly|read-only|locked/i, 'the connection stays read-only');
    } finally {
      db.close();
    }

    // Structural guard: a new SQLite source must not open a bare connection.
    for (const relative of ['src/adapters/qoder-credits.mjs', 'src/adapters/zcode.mjs', 'src/adapters/miaoshou.mjs']) {
      const source = readFileSync(join(ROOT, relative), 'utf8');
      assert.match(source, /openReadOnlySource\(/, `${relative} must open through the shared helper`);
      assert.doesNotMatch(source, /new DatabaseSync\(/, `${relative} must not open a bare connection`);
    }
  } finally {
    cleanup();
  }
});
