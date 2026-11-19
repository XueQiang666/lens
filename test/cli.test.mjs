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

test('cli report status emits the matrix as json and flattened markdown', () => {
  const { dbPath, env, cleanup } = makeTempHome();
  try {
    runCli(['init', '--json', '--db', dbPath], { env });
    runCli(['ingest', '--source', 'fixture', '--json', '--db', dbPath], { env });
    const db = openDatabase(dbPath);
    db.prepare("UPDATE usage_event SET status = 'interrupt' WHERE event_id = 'fixture-0'").run();
    db.prepare("UPDATE usage_event SET stop_reason = 'max_tokens' WHERE event_id = 'fixture-1'").run();
    closeDatabase(db);

    const json = JSON.parse(runCli(['report', 'status', '--json', '--db', dbPath], { env }).stdout);
    assert.equal(json.kind, 'status');
    assert.deepEqual(json.sources, ['fixture']);
    assert.equal(json.summary.nonCompleted, 1);
    assert.equal(json.summary.truncated, 1);
    const interrupt = json.rows.find((r) => r.status === 'interrupt');
    assert.equal(interrupt.total, 1);
    assert.ok(interrupt.semantics.includes('打断'));

    const md = runCli(['report', 'status', '--format', 'md', '--db', dbPath], { env }).stdout;
    assert.ok(md.includes('# report status'));
    assert.ok(md.includes('| semantics |'), 'md keeps the semantic note column');
    assert.ok(md.includes('| fixture |'), 'md flattens bySource into per-source columns');
    assert.ok(!md.includes('[object Object]'), 'no raw object leakage in md');
    assert.ok(md.includes('生成中途被打断'));
  } finally {
    cleanup();
  }
});
