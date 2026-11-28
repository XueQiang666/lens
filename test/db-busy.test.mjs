import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { closeDatabase, openDatabase, CURRENT_SCHEMA_VERSION } from '../src/db/index.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { makeTempHome } from './helpers.mjs';

const DB_INDEX = fileURLToPath(new URL('../src/db/index.mjs', import.meta.url));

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
    setTimeout(() => { db.exec('COMMIT'); db.close(); }, 600);
  `, dbPath], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await new Promise((resolve, reject) => {
      holder.stdout.on('data', (chunk) => { if (String(chunk).includes('held')) resolve(); });
      holder.on('exit', (code) => reject(new Error(`holder exited early: ${code}`)));
      setTimeout(() => reject(new Error('holder never signalled')), 5000);
    });
    const started = Date.now();
    const db = openDatabase(dbPath);
    try {
      const result = insertEvents(db, [{ source: 'fixture', event_id: 'waiter', ts_utc: '2026-11-21T00:00:01.000Z', input_tokens: 1, output_tokens: 1 }]);
      const waited = Date.now() - started;
      assert.equal(result.inserted, 1, 'the waiting writer must succeed, not throw SQLITE_BUSY');
      assert.ok(waited >= 300, `expected to actually wait for the holder, waited ${waited}ms`);
      assert.ok(waited < 5000, 'must finish inside the busy_timeout window');
    } finally {
      closeDatabase(db);
    }
    await new Promise((resolve) => holder.on('exit', resolve));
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