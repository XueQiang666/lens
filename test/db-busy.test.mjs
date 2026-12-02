import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { closeDatabase, openDatabase, CURRENT_SCHEMA_VERSION } from '../src/db/index.mjs';
import { upsertActivitySessions } from '../src/store/activity.mjs';
import { upsertCreditEvents } from '../src/store/credits.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { makeTempHome } from './helpers.mjs';

const DB_INDEX = fileURLToPath(new URL('../src/db/index.mjs', import.meta.url));

// The holder reports when it actually committed, not when it was asked to. The
// old assertions bounded the waiter's total wait by wall clock, which silently
// measured the holder's timer scheduling too: under load the 600ms release slips
// and the waiter is blamed for a delay it did not cause.
function watchHolder(holder) {
  const state = { held: false, committedAt: null };
  holder.stdout.on('data', (chunk) => {
    const text = String(chunk);
    if (text.includes('held')) state.held = true;
    const stamp = /committed (\d+)/.exec(text);
    if (stamp) state.committedAt = Number(stamp[1]);
  });
  return state;
}

// The holder can exit while we are polling for its commit message; attaching an
// `exit` listener after that leaves the promise pending forever.
function waitForExit(holder) {
  if (holder.exitCode !== null || holder.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => holder.once('exit', resolve));
}

async function waitForHold(holder, state) {
  const deadline = Date.now() + 10000;
  while (!state.held && Date.now() < deadline) {
    if (holder.exitCode !== null) throw new Error(`holder exited early: ${holder.exitCode}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  if (!state.held) throw new Error('holder never signalled');
}

// What the waiter owes: it unblocked promptly once the writer committed, rather
// than sitting out its own busy_timeout. Anything larger means the lock was not
// actually handed over in time.
//
// `finishedAt` is taken before waiting for the holder's message: the pipe
// delivers it only when the event loop turns, and that delay must not be
// counted against the waiter.
async function assertReleasedPromptly(state) {
  const finishedAt = Date.now();
  const deadline = finishedAt + 3000;
  while (state.committedAt === null && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.notEqual(state.committedAt, null, 'the holder must report its commit time');
  const afterCommit = finishedAt - state.committedAt;
  assert.ok(afterCommit < 2000, `the waiter only unblocked ${afterCommit}ms after the holder committed`);
}

// D11: a writer connection must wait for a competing writer instead of
// throwing SQLITE_BUSY immediately. A child process holds a write transaction
// for ~600ms; the parent's insert must land inside the busy_timeout window.
test('D11 a second writer waits out a held transaction instead of failing with SQLITE_BUSY', async () => {
  const { dbPath, cleanup } = makeTempHome();
  // Create the real schema first so the holder can lock a genuine table.
  const setup = openDatabase(dbPath);
  closeDatabase(setup);
  const holder = spawn(process.execPath, ['-e', `
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(process.argv[1]);
    db.exec('BEGIN IMMEDIATE');
    db.prepare("INSERT INTO usage_event(source,event_id,ts_utc,ingested_at) VALUES('hold','h1','2026-11-21T00:00:00.000Z','2026-11-21T00:00:00.000Z')").run();
    console.log('held');
    setTimeout(() => { console.log('committed ' + Date.now()); db.exec('COMMIT'); db.close(); }, 600);
  `, dbPath], { stdio: ['ignore', 'pipe', 'inherit'] });
  const holderState = watchHolder(holder);
  try {
    await waitForHold(holder, holderState);
    const started = Date.now();
    const db = openDatabase(dbPath);
    try {
      const result = insertEvents(db, [{ source: 'fixture', event_id: 'waiter', ts_utc: '2026-11-21T00:00:01.000Z', input_tokens: 1, output_tokens: 1 }]);
      const waited = Date.now() - started;
      assert.equal(result.inserted, 1, 'the waiting writer must succeed, not throw SQLITE_BUSY');
      assert.ok(waited >= 300, `expected to actually wait for the holder, waited ${waited}ms`);
      await assertReleasedPromptly(holderState);
    } finally {
      closeDatabase(db);
    }
    await waitForExit(holder);
  } finally {
    holder.kill();
    cleanup();
  }
});

test('D11 write connections carry a busy_timeout pragma', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const timeout = db.prepare('PRAGMA busy_timeout').get().timeout;
    assert.ok(timeout >= 5000, `write connection busy_timeout should be >= 5000ms, got ${timeout}`);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

// D54: read-then-write batches used to start with a deferred BEGIN. The read
// pinned a snapshot; once a competing process committed, the pending write was
// rejected with SQLITE_BUSY_SNAPSHOT — a code the busy handler is never asked
// about, so busy_timeout could not rescue the batch and the whole run rolled
// back. BEGIN IMMEDIATE takes the write lock up front, so the same contention
// waits inside busy_timeout and then reads fresh data.
const activityRow = (overrides = {}) => ({
  source: 'doubaowork',
  session_id: 'session-1',
  agent_id: 'agent-1',
  agent_role: 'main',
  started_at: '2026-11-24T01:02:03.000Z',
  records_total: 3,
  user_records: 1,
  assistant_records: 1,
  tool_records: 1,
  visible_user_tokens: 10,
  visible_assistant_output_tokens: 20,
  visible_tool_result_tokens: 30,
  visible_input_replay_tokens: 40,
  estimate_method: 'doubao-visible-replay-v1',
  raw_ref: 'session-1/agents/agent-1/system/trajectory.jsonl:activity',
  file_size: 123,
  file_mtime_ms: 456,
  ...overrides,
});

const creditRow = (overrides = {}) => ({
  source: 'qoder',
  event_id: 'turn-1',
  ts_utc: '2026-11-21T00:00:00.000Z',
  credits: 4,
  credit_unit: 'qoder-credit',
  session_id: 'session-1',
  turn_id: 'turn-1',
  ...overrides,
});

function holdWriteTransaction(dbPath, statements) {
  const holder = spawn(process.execPath, ['-e', `
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(process.argv[1]);
    db.exec('BEGIN IMMEDIATE');
    ${statements}
    console.log('held');
    setTimeout(() => { console.log('committed ' + Date.now()); db.exec('COMMIT'); db.close(); }, 600);
  `, dbPath], { stdio: ['ignore', 'pipe', 'inherit'] });
  return holder;
}

test('D54 an activity upsert that reads before writing waits out a competing writer', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const setup = openDatabase(dbPath);
  try {
    upsertActivitySessions(setup, [activityRow()]);
  } finally {
    closeDatabase(setup);
  }
  const holder = holdWriteTransaction(dbPath, `
    db.prepare("INSERT INTO usage_event(source,event_id,ts_utc,ingested_at) VALUES('hold','h1','2026-11-21T00:00:00.000Z','2026-11-21T00:00:00.000Z')").run();
  `);
  const holderState = watchHolder(holder);
  try {
    await waitForHold(holder, holderState);
    const started = Date.now();
    const db = openDatabase(dbPath);
    try {
      // The batch needs both a read (the first row already exists) and a write
      // (it changed, and the second row is new) — the exact shape that used to
      // die with BUSY_SNAPSHOT.
      const result = upsertActivitySessions(db, [
        activityRow({ visible_assistant_output_tokens: 25 }),
        activityRow({ session_id: 'session-2', agent_id: 'agent-2', raw_ref: 'session-2/agents/agent-2/system/trajectory.jsonl:activity' }),
      ]);
      const waited = Date.now() - started;
      assert.equal(result.updated, 1, 'the changed row must update instead of rolling the batch back');
      assert.equal(result.inserted, 1, 'the new row must insert');
      assert.equal(result.bad.length, 0, `no row may be silently dropped, got ${JSON.stringify(result.bad)}`);
      assert.ok(waited >= 300, `expected to block on the write lock for the holder, waited ${waited}ms`);
      await assertReleasedPromptly(holderState);
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM activity_session').get().c, 2);
      assert.equal(db.prepare('SELECT visible_assistant_output_tokens AS v FROM activity_session WHERE session_id = ?').get('session-1').v, 25);
    } finally {
      closeDatabase(db);
    }
    await waitForExit(holder);
  } finally {
    holder.kill();
    cleanup();
  }
});

test('D54 a credit upsert that reads before writing waits out a competing writer', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const setup = openDatabase(dbPath);
  try {
    upsertCreditEvents(setup, [creditRow()]);
  } finally {
    closeDatabase(setup);
  }
  const holder = holdWriteTransaction(dbPath, `
    db.prepare("INSERT INTO usage_event(source,event_id,ts_utc,ingested_at) VALUES('hold','h2','2026-11-21T00:00:00.000Z','2026-11-21T00:00:00.000Z')").run();
  `);
  const holderState = watchHolder(holder);
  try {
    await waitForHold(holder, holderState);
    const started = Date.now();
    const db = openDatabase(dbPath);
    try {
      const result = upsertCreditEvents(db, [
        creditRow({ credits: 9 }),
        creditRow({ event_id: 'turn-2', turn_id: 'turn-2' }),
      ]);
      const waited = Date.now() - started;
      assert.equal(result.updated, 1, 'the changed credit row must update, not roll back');
      assert.equal(result.inserted, 1);
      assert.equal(result.bad.length, 0);
      assert.ok(waited >= 300, `expected to block on the write lock for the holder, waited ${waited}ms`);
      await assertReleasedPromptly(holderState);
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM credit_event').get().c, 2);
      assert.equal(db.prepare("SELECT credits AS c FROM credit_event WHERE event_id = 'turn-1'").get().c, 9);
    } finally {
      closeDatabase(db);
    }
    await waitForExit(holder);
  } finally {
    holder.kill();
    cleanup();
  }
});

test('two processes can migrate a new database concurrently without duplicate or partial schema', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const script = `
    import { openDatabase, closeDatabase, schemaVersion } from ${JSON.stringify(new URL('../src/db/index.mjs', import.meta.url).href)};
    const db = openDatabase(process.argv[1]);
    console.log(JSON.stringify({ version: schemaVersion(db), rows: db.prepare('SELECT COUNT(*) AS n FROM schema_version').get().n }));
    closeDatabase(db);
  `;
  const children = [0, 1].map(() => spawn(process.execPath, ['--input-type=module', '-e', script, dbPath], { stdio: ['ignore', 'pipe', 'pipe'] }));
  try {
    const outputs = await Promise.all(children.map((child) => new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.on('error', reject);
      child.on('exit', (code) => code === 0 ? resolve(JSON.parse(stdout.trim())) : reject(new Error(stderr || `exit ${code}`)));
    })));
    assert.deepEqual(outputs, [{ version: CURRENT_SCHEMA_VERSION, rows: CURRENT_SCHEMA_VERSION }, { version: CURRENT_SCHEMA_VERSION, rows: CURRENT_SCHEMA_VERSION }]);
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill();
    cleanup();
  }
});