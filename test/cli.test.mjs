import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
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
    assert.equal(payload.schemaVersion, 10);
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
    // D10: the fully idle second ingest is no longer recorded; the two runs
    // with activity (10 new, then 10 dup) are.
    assert.ok(statusOut.recentIngestRuns.length >= 2);
    assert.ok(statusOut.recentIngestRuns.every((r) => r.rows_new > 0 || r.rows_dup > 0 || r.rows_bad > 0 || r.error));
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

// Minimal RFC4180 single-line parser for export round-trip checks.
function parseCsvLine(line) {
  const cells = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i += 1; } else quoted = false;
      } else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { cells.push(cur); cur = ''; }
    else cur += ch;
  }
  cells.push(cur);
  return cells;
}

test('cli report --out writes csv with watermark comments and parseable rows', () => {
  const { dir, dbPath, env, cleanup } = makeTempHome();
  try {
    runCli(['init', '--json', '--db', dbPath], { env });
    runCli(['ingest', '--source', 'fixture', '--json', '--db', dbPath], { env });
    const out = join(dir, 'export', 'source.csv');
    const ack = JSON.parse(runCli(['report', 'source', '--out', out, '--json', '--db', dbPath], { env }).stdout);
    assert.equal(ack.ok, true);
    assert.equal(ack.path, out);
    assert.equal(ack.format, 'csv');
    assert.equal(ack.rows, 1);
    const text = readFileSync(out, 'utf8');
    const lines = text.split('\n');
    assert.ok(lines[0].startsWith('# lens export'), 'csv carries a watermark comment header');
    assert.ok(lines[0].includes('generated=') && lines[0].includes('schema=10') && lines[0].includes('dataThrough='));
    assert.ok(lines[1].startsWith('# caliber') && lines[1].includes('estimatedRatio='));
    const body = lines.filter((l) => l && !l.startsWith('#'));
    assert.ok(body[0].startsWith('source,requests'));
    assert.ok(body[1].startsWith('fixture,10'));
    assert.equal(ack.watermark.schemaVersion, 10);
    assert.equal(ack.watermark.dataThrough, '2026-11-18T00:09:00.000Z');
  } finally {
    cleanup();
  }
});

test('cli report --out writes markdown with watermark and flattened status columns', () => {
  const { dir, dbPath, env, cleanup } = makeTempHome();
  try {
    runCli(['init', '--json', '--db', dbPath], { env });
    runCli(['ingest', '--source', 'fixture', '--json', '--db', dbPath], { env });
    const db = openDatabase(dbPath);
    db.prepare("UPDATE usage_event SET status = 'interrupt' WHERE event_id = 'fixture-0'").run();
    closeDatabase(db);
    const out = join(dir, 'status.md');
    const ack = JSON.parse(runCli(['report', 'status', '--out', out, '--json', '--db', dbPath], { env }).stdout);
    assert.equal(ack.format, 'md');
    const text = readFileSync(out, 'utf8');
    assert.ok(text.includes('# report status'));
    assert.ok(text.includes('> lens export'), 'md carries the watermark block');
    assert.ok(text.includes('generated=') || text.includes('生成时刻'));
    assert.ok(text.includes('| semantics |'));
    assert.ok(text.includes('| fixture |'));
    assert.ok(text.includes('生成中途被打断'));
  } finally {
    cleanup();
  }
});

test('cli csv export escapes commas and quotes so values round-trip', () => {
  const { dir, dbPath, env, cleanup } = makeTempHome();
  try {
    runCli(['init', '--json', '--db', dbPath], { env });
    runCli(['ingest', '--source', 'fixture', '--json', '--db', dbPath], { env });
    const db = openDatabase(dbPath);
    db.prepare('UPDATE usage_event SET model_display = ? WHERE event_id = ?').run('a,"b" c', 'fixture-0');
    closeDatabase(db);
    const out = join(dir, 'model.csv');
    runCli(['report', 'model', '--out', out, '--json', '--db', dbPath], { env });
    const body = readFileSync(out, 'utf8').split('\n').filter((l) => l && !l.startsWith('#'));
    const rows = body.slice(1).map(parseCsvLine);
    assert.ok(rows.some((cells) => cells.includes('a,"b" c')), 'quoted comma value survives the round-trip');
  } finally {
    cleanup();
  }
});

test('cli digest --json summarizes the ISO week with per-source tokens and top projects', () => {
  const { dbPath, env, cleanup } = makeTempHome();
  try {
    runCli(['init', '--json', '--db', dbPath], { env });
    runCli(['ingest', '--source', 'fixture', '--json', '--db', dbPath], { env });
    const digest = JSON.parse(runCli(['digest', '--week', '2026-11-18', '--json', '--db', dbPath], { env }).stdout);
    assert.equal(digest.kind, 'digest');
    assert.equal(digest.period.start, '2026-11-16');
    assert.equal(digest.period.end, '2026-11-22');
    assert.equal(digest.perSource.length, 1);
    assert.equal(digest.perSource[0].source, 'fixture');
    assert.equal(digest.perSource[0].requests, 10);
    assert.equal(digest.perSource[0].total_tokens, 11765);
    assert.equal(digest.summary.totalRequests, 10);
    assert.equal(digest.summary.crossSourceTokenSum, null);
    assert.equal(digest.summary.creditsSum, null, 'credits stay per-source, never summed across products');
    assert.equal(digest.topProjects.length, 1);
    assert.equal(digest.topProjects[0].requests, 10);
    assert.equal(digest.watermark.dataThrough, '2026-11-18T00:09:00.000Z');
    assert.equal(digest.watermark.schemaVersion, 10);
  } finally {
    cleanup();
  }
});

test('cli digest defaults to the current week and writes markdown with watermark', () => {
  const { dir, dbPath, env, cleanup } = makeTempHome();
  try {
    runCli(['init', '--json', '--db', dbPath], { env });
    runCli(['ingest', '--source', 'fixture', '--json', '--db', dbPath], { env });
    const digest = JSON.parse(runCli(['digest', '--json', '--db', dbPath], { env }).stdout);
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    assert.ok(digest.period.start <= today && today <= digest.period.end, 'default week contains today');
    const startMs = Date.parse(`${digest.period.start}T00:00:00Z`);
    const endMs = Date.parse(`${digest.period.end}T00:00:00Z`);
    assert.equal((endMs - startMs) / 86400000, 6, 'ISO week is Monday through Sunday');
    assert.equal(new Date(`${digest.period.start}T00:00:00Z`).getUTCDay(), 1, 'week starts on Monday');
    const out = join(dir, 'digest.md');
    const ack = JSON.parse(runCli(['digest', '--week', '2026-11-18', '--out', out, '--json', '--db', dbPath], { env }).stdout);
    assert.equal(ack.ok, true);
    const text = readFileSync(out, 'utf8');
    assert.ok(text.includes('# lens digest'));
    assert.ok(text.includes('2026-11-16 ~ 2026-11-22'));
    assert.ok(text.includes('> lens export'));
    assert.ok(text.includes('Top 项目'));
  } finally {
    cleanup();
  }
});

test('cli alerts lists history, sets thresholds and mutes with persistence', () => {
  const { dir, dbPath, env, cleanup } = makeTempHome();
  try {
    runCli(['init', '--json', '--db', dbPath], { env });
    runCli(['ingest', '--source', 'fixture', '--json', '--db', dbPath], { env });
    const set = runCli(['alerts', 'set', 'requestTokens', '50', '--json', '--db', dbPath], { env });
    assert.equal(set.status, 0, set.stderr);
    const budget = runCli(['alerts', 'set', 'dailyTokenBudget.qoder', '5000', '--json', '--db', dbPath], { env });
    assert.equal(budget.status, 0, budget.stderr);
    const mute = runCli(['alerts', 'mute', 'on', '--json', '--db', dbPath], { env });
    assert.equal(mute.status, 0, mute.stderr);
    const listed = JSON.parse(runCli(['alerts', '--json', '--db', dbPath], { env }).stdout);
    assert.equal(listed.muted, true);
    assert.equal(listed.thresholds.requestTokens, 50);
    assert.equal(listed.thresholds.dailyTokenBudget.qoder, 5000);
    assert.equal(listed.thresholds.ttftMs, 30000, 'unset keys keep defaults');
    assert.deepEqual(listed.alerts, []);
    const db = openDatabase(dbPath);
    db.prepare('INSERT INTO alert (ts_utc, ts_local_day, kind, source, value, threshold, message) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('2026-11-18T00:00:00.000Z', '2026-11-18', 'ttft', 'fixture', 1, 2, 'x');
    closeDatabase(db);
    const withHistory = JSON.parse(runCli(['alerts', '--json', '--db', dbPath], { env }).stdout);
    assert.equal(withHistory.alerts.length, 1);
    const bad = runCli(['alerts', 'set', 'bogus', '1', '--json', '--db', dbPath], { env });
    assert.notEqual(bad.status, 0, 'unknown threshold key rejected');
    const persisted = JSON.parse(readFileSync(join(dir, 'lens.config.json'), 'utf8'));
    assert.equal(persisted.alerts.muted, true);
    assert.equal(persisted.alerts.requestTokens, 50);
  } finally {
    cleanup();
  }
});

test('cli price set stores manual channel-scoped prices', () => {
  const { dbPath, env, cleanup } = makeTempHome();
  try {
    runCli(['init', '--json', '--db', dbPath], { env });
    const first = runCli([
      'price', 'set', 'qwen-max', '--input', '2', '--output', '8', '--version', 'manual-channel',
      '--source', 'raccoon', '--provider', 'Qoder CN', '--json', '--db', dbPath,
    ], { env });
    assert.equal(first.status, 0, first.stderr);
    const payload = JSON.parse(first.stdout);
    assert.equal(payload.source, 'raccoon');
    assert.equal(payload.provider, 'qoder cn');
    assert.equal(payload.isManual, true);

    const second = runCli([
      'price', 'set', 'qwen-max', '--input', '3', '--output', '9', '--version', 'manual-channel',
      '--source', 'qoder', '--currency', 'USD', '--json', '--db', dbPath,
    ], { env });
    assert.equal(second.status, 0, second.stderr);

    const db = openDatabase(dbPath);
    const rows = JSON.parse(JSON.stringify(db.prepare("SELECT source, provider, is_manual FROM model_price WHERE model_key = 'qwen-max' ORDER BY source").all()));
    closeDatabase(db);
    assert.deepEqual(rows, [
      { source: 'qoder', provider: '', is_manual: 1 },
      { source: 'raccoon', provider: 'qoder cn', is_manual: 1 },
    ]);

    const listed = JSON.parse(runCli(['price', 'list', '--json', '--db', dbPath], { env }).stdout);
    assert.equal(listed.prices.filter((row) => row.modelKey === 'qwen-max').length, 2);
    assert.equal(listed.currency, null);
    assert.deepEqual(listed.currencies, ['CNY', 'USD']);
    assert.equal(listed.unit, '1M tokens');
    assert.match(listed.note, /单位见每行 unit/);
  } finally {
    cleanup();
  }
});

test('cli accepts --key=value flag form', () => {
  // Generated hook commands (dsh) pass --hook-format=claude; the parser must
  // read the equals form identically to the spaced form.
  const { dir, dbPath, env, cleanup } = makeTempHome();
  try {
    const equals = runCli(['init', '--json', `--db=${dbPath}`], { env });
    assert.equal(equals.status, 0, equals.stderr);
    assert.equal(JSON.parse(equals.stdout).ok, true);
    assert.ok(existsSync(dbPath), 'equals-form value must reach --db');
    const spacedPath = join(dir, 'spaced.db');
    const spaced = runCli(['init', '--json', '--db', spacedPath], { env });
    assert.equal(spaced.status, 0, spaced.stderr);
    assert.ok(existsSync(spacedPath), 'spaced form unchanged');
  } finally {
    cleanup();
  }
});
