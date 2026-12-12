#!/usr/bin/env node
// M59 gate: import is additive and idempotent, same-key different-content is
// counted as a conflict without overwriting the local row, per-machine tables
// in a shard are reported and ignored, and --dry-run commits nothing.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const home = mkdtempSync(join(tmpdir(), 'lens-verify-m59-'));
const env = { ...process.env, LENS_HOME: home, LENS_CONFIG: join(home, 'lens.config.json') };
const results = [];

function check(name, pass, evidence = {}) {
  results.push({ name, pass: Boolean(pass), evidence });
}

function json(args) {
  const run = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024 });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  return JSON.parse(run.stdout);
}

function seed(path, prefix, count, tokens = 10) {
  const db = openDatabase(path);
  const insert = db.prepare(`INSERT INTO usage_event
    (source, event_id, session_id, project_key, ts_utc, ts_local_day, input_tokens, output_tokens, total_tokens, token_quality, timing_quality, ingested_at)
    VALUES ('qoder', ?, 's1', 'p1', '2026-12-01T00:00:00.000Z', '2026-12-01', ?, ?, ?, 'recorded', 'exact', '2026-12-11T00:00:00.000Z')`);
  for (let index = 0; index < count; index += 1) insert.run(`${prefix}-${index}`, tokens, tokens, tokens * 2);
  closeDatabase(db);
}

function countEvents(path, where = '1=1') {
  const db = openDatabase(path);
  try {
    return db.prepare(`SELECT COUNT(*) AS n FROM usage_event WHERE ${where}`).get().n;
  } finally {
    closeDatabase(db);
  }
}

try {
  const deviceA = join(home, 'a.db');
  const shardA = join(home, 'shard-a.db');
  seed(deviceA, 'm59', 3);
  json(['backup', 'export', '--json', '--db', deviceA, '--out', shardA, '--since', 'full', '--device', 'dev-a']);

  const deviceB = join(home, 'b.db');
  seed(deviceB, 'local', 0);
  const first = json(['backup', 'import', '--json', '--db', deviceB, '--from', shardA]);
  check('M59-1 first import inserts every fact', first.report.usage_event.inserted === 3 && first.report.usage_event.conflicts === 0, first.report.usage_event);

  const second = json(['backup', 'import', '--json', '--db', deviceB, '--from', shardA]);
  check('M59-2 second import is idempotent duplicates only', second.report.usage_event.inserted === 0 && second.report.usage_event.duplicates === 3, second.report.usage_event);
  check('M59-3 merged table still holds 3 rows', countEvents(deviceB) === 3);

  const deviceC = join(home, 'c.db');
  seed(deviceC, 'm59', 1, 999);
  const conflict = json(['backup', 'import', '--json', '--db', deviceC, '--from', shardA]);
  check('M59-4 same key different content becomes a conflict', conflict.report.usage_event.conflicts === 1 && conflict.report.usage_event.inserted === 2, conflict.report.usage_event);
  const localTokens = countEvents(deviceC, "event_id = 'm59-0' AND total_tokens = 1998");
  check('M59-5 conflict leaves the local row untouched', localTokens === 1);

  const shardTampered = join(home, 'shard-bad.db');
  json(['backup', 'export', '--json', '--db', deviceA, '--out', shardTampered, '--since', 'full', '--device', 'dev-a']);
  const tampered = openDatabase(shardTampered);
  tampered.prepare(`INSERT INTO source_state (source, cursor_json, updated_at) VALUES ('qoder', '{"bad":1}', '2026-12-11T00:00:00.000Z')`).run();
  closeDatabase(tampered);
  const deviceD = join(home, 'd.db');
  seed(deviceD, 'local', 0);
  const reported = json(['backup', 'import', '--json', '--db', deviceD, '--from', shardTampered]);
  const stateRows = (() => {
    const db = openDatabase(deviceD);
    try { return db.prepare('SELECT COUNT(*) AS n FROM source_state').get().n; } finally { closeDatabase(db); }
  })();
  check('M59-6 per-machine tables are reported and not merged', reported.forbidden.source_state === 1 && stateRows === 0, {
    forbidden: reported.forbidden,
    stateRows,
  });

  const deviceE = join(home, 'e.db');
  seed(deviceE, 'local', 0);
  const preview = json(['backup', 'import', '--json', '--db', deviceE, '--dry-run', '--from', shardA]);
  check('M59-7 dry-run reports the merge and writes nothing', preview.dryRun === true && preview.report.usage_event.inserted === 3 && countEvents(deviceE) === 0);
} catch (error) {
  check('M59 harness completed without throwing', false, { error: String(error?.stack ?? error) });
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

const failed = results.filter((result) => !result.pass);
console.log(JSON.stringify({ ok: failed.length === 0, results }, null, 2));
process.exitCode = failed.length === 0 ? 0 : 1;