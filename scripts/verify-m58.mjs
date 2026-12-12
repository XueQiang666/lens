#!/usr/bin/env node
// M58 gate: a shard carries facts and the device id, drops per-machine tables,
// is content-deterministic for unchanged data, and supports incremental export.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const home = mkdtempSync(join(tmpdir(), 'lens-verify-m58-'));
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

try {
  const dbPath = join(home, 'lens.db');
  const db = openDatabase(dbPath);
  const insert = db.prepare(`INSERT INTO usage_event
    (source, event_id, session_id, project_key, ts_utc, ts_local_day, input_tokens, output_tokens, total_tokens, token_quality, timing_quality, ingested_at)
    VALUES ('qoder', ?, 's1', 'p1', '2026-12-01T00:00:00.000Z', '2026-12-01', 10, 20, 30, 'recorded', 'exact', ?)`);
  for (let index = 0; index < 5; index += 1) insert.run(`m58-${index}`, '2026-12-11T00:00:00.000Z');
  db.prepare(`INSERT INTO source_state (source, cursor_json, updated_at) VALUES ('qoder', '{"offset":42}', '2026-12-11T00:00:00.000Z')`).run();
  closeDatabase(db);

  const first = json(['backup', 'export', '--json', '--out', join(home, 'shard-a.db'), '--since', 'full', '--device', 'dev-verify']);
  check('M58-1 export reports the row counts and device', first.ok === true && first.counts.usage_event === 5 && first.deviceId === 'dev-verify', {
    counts: first.counts,
  });

  const shard = openDatabase(join(home, 'shard-a.db'));
  const devices = shard.prepare('SELECT DISTINCT device_id FROM usage_event').all().map((row) => row.device_id);
  const sourceStateRows = shard.prepare('SELECT COUNT(*) AS n FROM source_state').get().n;
  const manifest = shard.prepare('SELECT device_id, content_sha256 FROM shard_manifest').get();
  closeDatabase(shard);
  check('M58-2 shard stamps the device id and drops source_state', devices.length === 1 && devices[0] === 'dev-verify' && sourceStateRows === 0, {
    devices,
    sourceStateRows,
  });
  check('M58-3 manifest records the device and a content digest', manifest.device_id === 'dev-verify' && /^[0-9a-f]{64}$/.test(manifest.content_sha256));

  const second = json(['backup', 'export', '--json', '--out', join(home, 'shard-b.db'), '--since', 'full', '--device', 'dev-verify']);
  check('M58-4 unchanged data exports the same content digest', second.contentSha256 === first.contentSha256);

  const db2 = openDatabase(dbPath);
  db2.prepare(`INSERT INTO usage_event
    (source, event_id, session_id, project_key, ts_utc, ts_local_day, input_tokens, output_tokens, total_tokens, token_quality, timing_quality, ingested_at)
    VALUES ('qoder', 'm58-new', 's1', 'p1', '2026-12-02T00:00:00.000Z', '2026-12-02', 1, 2, 3, 'recorded', 'exact', ?)`)
    .run(new Date(Date.now() + 60_000).toISOString());
  closeDatabase(db2);
  const incremental = json(['backup', 'export', '--json', '--out', join(home, 'shard-c.db'), '--since', 'auto', '--device', 'dev-verify']);
  check('M58-5 --since auto exports only the new watermark window', incremental.counts.usage_event === 1, { counts: incremental.counts, sinceAt: incremental.sinceAt });

  const devicesView = json(['backup', 'devices', '--json']);
  check('M58-6 devices view lists the export watermark', devicesView.state.some((item) => item.key === 'export:dev-verify'));
} catch (error) {
  check('M58 harness completed without throwing', false, { error: String(error?.stack ?? error) });
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

const failed = results.filter((result) => !result.pass);
console.log(JSON.stringify({ ok: failed.length === 0, results }, null, 2));
process.exitCode = failed.length === 0 ? 0 : 1;