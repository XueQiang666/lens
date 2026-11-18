#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { closeDatabase, listIndexes, listTables, openDatabase } from '../src/db/index.mjs';
import { EVENT_COLUMNS, insertEvents } from '../src/store/events.mjs';

const CLI_PATH = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const home = mkdtempSync(join(tmpdir(), 'lens-verify-m0-'));
const dbPath = join(home, 'lens.db');
const env = { ...process.env, LENS_HOME: home };
const results = [];

function check(name, pass, evidence) {
  results.push({ name, pass: Boolean(pass), evidence });
}

function cli(args) {
  const result = spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: 'utf8', env });
  if (result.status !== 0 && !args.includes('query')) {
    throw new Error(`cli ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return result;
}

try {
  const init = cli(['init', '--json', '--db', dbPath]);
  const initOut = JSON.parse(init.stdout);
  check(
    'M0-1 init creates schema, tables and indexes',
    init.status === 0 && initOut.schemaVersion === 1 && initOut.tables.length >= 8 && initOut.indexes.length >= 7,
    { exit: init.status, schemaVersion: initOut.schemaVersion, tables: initOut.tables, indexes: initOut.indexes.map((row) => row.name) },
  );

  const db = openDatabase(dbPath);
  const duplicate = {
    source: 'verify',
    event_id: 'duplicate-1',
    ts_utc: '2026-11-18T00:00:00.000Z',
    input_tokens: 10,
    output_tokens: 4,
    raw_ref: 'verify://duplicate-1',
  };
  const firstInsert = insertEvents(db, [duplicate]);
  const secondInsert = insertEvents(db, [duplicate]);
  const duplicateCount = db.prepare("SELECT COUNT(*) AS c FROM usage_event WHERE source = 'verify'").get().c;
  check(
    'M0-2 duplicate (source, event_id) is ignored',
    firstInsert.inserted === 1 && secondInsert.inserted === 0 && secondInsert.duplicates === 1 && duplicateCount === 1,
    { firstInsert, secondInsert, duplicateCount },
  );

  const columns = db.prepare('PRAGMA table_info(usage_event)').all().map((row) => row.name);
  const expectedColumns = new Set([...EVENT_COLUMNS, 'id']);
  const unexpectedColumns = columns.filter((column) => !expectedColumns.has(column));
  closeDatabase(db);

  const ingest1 = cli(['ingest', '--source', 'fixture', '--json', '--db', dbPath]);
  const ingest1Out = JSON.parse(ingest1.stdout);
  const ingest2 = cli(['ingest', '--source', 'fixture', '--json', '--db', dbPath]);
  const ingest2Out = JSON.parse(ingest2.stdout);
  check(
    'M0-3 repeated ingest adds zero rows',
    ingest1Out.totals.rowsNew === 10 && ingest2Out.totals.rowsNew === 0 && ingest2Out.totals.rowsDup === 0,
    { first: ingest1Out.totals, second: ingest2Out.totals },
  );

  const resetDb = openDatabase(dbPath);
  resetDb.prepare("DELETE FROM source_state WHERE source = 'fixture'").run();
  closeDatabase(resetDb);
  const replay = cli(['ingest', '--source', 'fixture', '--json', '--db', dbPath]);
  const replayOut = JSON.parse(replay.stdout);
  check(
    'M0-3b replay after cursor reset only reports duplicates',
    replayOut.totals.rowsNew === 0 && replayOut.totals.rowsDup === 10,
    replayOut.totals,
  );

  const query = cli(['query', '--source', 'no-such-source', '--json', '--db', dbPath]);
  const queryOut = JSON.parse(query.stdout);
  check(
    'M0-4 empty query exits 0 with zero requests',
    query.status === 0 && queryOut.aggregate.requests === 0,
    { exit: query.status, requests: queryOut.aggregate.requests },
  );

  const sampleDb = openDatabase(dbPath);
  const sample = sampleDb
    .prepare('SELECT event_id, source, raw_ref, token_quality, timing_quality FROM usage_event LIMIT 10')
    .all();
  const missingRawRef = sample.filter((row) => !row.raw_ref);
  check(
    'M0-5 sampled events carry raw_ref and no message bodies',
    sample.length === 10 && missingRawRef.length === 0 && unexpectedColumns.length === 0,
    { sampleCount: sample.length, missingRawRef: missingRawRef.length, unexpectedColumns, columns },
  );
  closeDatabase(sampleDb);
} finally {
  rmSync(home, { recursive: true, force: true });
}

const failed = results.filter((result) => !result.pass);
process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, results }, null, 2)}\n`);
process.exit(failed.length === 0 ? 0 : 1);
