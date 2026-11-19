import assert from 'node:assert/strict';
import { test } from 'node:test';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { makeTempHome, runCli } from './helpers.mjs';

test('cli init creates the database and reports schema', () => {
  const { dbPath, env, cleanup } = makeTempHome();
  try {
    const result = runCli(['init', '--json', '--db', dbPath], { env });
    assert.equal(result.status, 0, result.stderr);

    const payload = JSON.parse(result.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.schemaVersion, 5);
    assert.ok(payload.tables.includes('usage_event'));
    assert.ok(payload.indexes.some((index) => index.name === 'idx_event_source_ts'));
  } finally {
    cleanup();
  }
});

test('cli ingest is incremental and idempotent', () => {
  const { dbPath, env, cleanup } = makeTempHome();
  try {
    runCli(['init', '--json', '--db', dbPath], { env });

    const first = runCli(['ingest', '--source', 'fixture', '--json', '--db', dbPath], { env });
    assert.equal(first.status, 0, first.stderr);
    const firstOut = JSON.parse(first.stdout);
    assert.equal(firstOut.totals.rowsNew, 10);
    assert.equal(firstOut.runs[0].source, 'fixture');

    const second = runCli(['ingest', '--source', 'fixture', '--json', '--db', dbPath], { env });
    const secondOut = JSON.parse(second.stdout);
    assert.equal(secondOut.totals.rowsNew, 0);
    assert.equal(secondOut.totals.rowsDup, 0);

    const db = openDatabase(dbPath);
    db.prepare("DELETE FROM source_state WHERE source = 'fixture'").run();
    closeDatabase(db);

    const replay = runCli(['ingest', '--source', 'fixture', '--json', '--db', dbPath], { env });
    const replayOut = JSON.parse(replay.stdout);
    assert.equal(replayOut.totals.rowsNew, 0);
    assert.equal(replayOut.totals.rowsDup, 10);

    const status = runCli(['status', '--json', '--db', dbPath], { env });
    const statusOut = JSON.parse(status.stdout);
    assert.equal(statusOut.events, 10);
    assert.equal(statusOut.bySource[0].source, 'fixture');
    assert.ok(statusOut.recentIngestRuns.length >= 3);
  } finally {
    cleanup();
  }
});

test('cli query returns zero rows with exit code 0', () => {
  const { dbPath, env, cleanup } = makeTempHome();
  try {
    runCli(['init', '--json', '--db', dbPath], { env });
    const result = runCli(['query', '--source', 'no-such-source', '--json', '--db', dbPath], { env });

    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.aggregate.requests, 0);
    assert.equal(payload.rows, null);
  } finally {
    cleanup();
  }
});

test('cli report groups fixture events by source', () => {
  const { dbPath, env, cleanup } = makeTempHome();
  try {
    runCli(['init', '--json', '--db', dbPath], { env });
    runCli(['ingest', '--source', 'fixture', '--json', '--db', dbPath], { env });

    const result = runCli(['report', 'source', '--json', '--db', dbPath], { env });
    assert.equal(result.status, 0, result.stderr);

    const payload = JSON.parse(result.stdout);
    assert.equal(payload.kind, 'source');
    assert.equal(payload.rows.length, 1);
    assert.equal(payload.rows[0].source, 'fixture');
    assert.equal(payload.rows[0].requests, 10);
  } finally {
    cleanup();
  }
});
