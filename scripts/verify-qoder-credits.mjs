#!/usr/bin/env node
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { defaultQoderCreditsDbPath } from '../src/adapters/qoder-credits.mjs';
import { CLI_PATH, runCli } from '../test/helpers.mjs';

const home = mkdtempSync(join(tmpdir(), 'lens-verify-qoder-credits-'));
const dbPath = join(home, 'lens.db');
const configPath = join(home, 'lens.config.json');
const sourcePath = defaultQoderCreditsDbPath();
const env = { LENS_HOME: home };
const results = [];

function check(name, pass, evidence) {
  results.push({ name, pass: Boolean(pass), evidence });
}

try {
  const before = statSync(sourcePath);
  const source = new DatabaseSync(sourcePath, { readOnly: true });
  const expected = source.prepare(
    `SELECT COUNT(*) AS turns, ROUND(SUM(turn_credits), 4) AS credits,
            SUM(CASE WHEN turn_credits = 0 THEN 1 ELSE 0 END) AS zeroTurns
       FROM chat_session_messages
      WHERE turn_credits IS NOT NULL AND turn_id IS NOT NULL`,
  ).get();
  source.close();

  writeFileSync(configPath, JSON.stringify({
    sources: { 'qoder-credits': { enabled: true, dbPath: sourcePath } },
  }), 'utf8');
  const init = runCli(['init', '--json', '--db', dbPath, '--config', configPath], { env });
  assert.equal(init.status, 0, init.stderr || init.stdout);
  const first = JSON.parse(runCli(['ingest', '--source', 'qoder-credits', '--json', '--db', dbPath, '--config', configPath], { env }).stdout);
  const second = JSON.parse(runCli(['ingest', '--source', 'qoder-credits', '--json', '--db', dbPath, '--config', configPath], { env }).stdout);

  const lens = new DatabaseSync(dbPath, { readOnly: true });
  const actual = lens.prepare(
    `SELECT COUNT(*) AS turns, ROUND(SUM(credits), 4) AS credits,
            SUM(CASE WHEN credits = 0 THEN 1 ELSE 0 END) AS zeroTurns
       FROM credit_event WHERE source = 'qoder'`,
  ).get();
  const requestCount = lens.prepare("SELECT COUNT(*) AS n FROM usage_event WHERE source = 'qoder'").get().n;
  const forbidden = lens.prepare('PRAGMA table_info(credit_event)').all()
    .map((row) => row.name).filter((name) => /payload|content|message_body|prompt|response/i.test(name));
  lens.close();

  const cost = JSON.parse(runCli(['report', 'cost', '--range', 'all', '--json', '--db', dbPath, '--config', configPath], { env }).stdout);
  const after = statSync(sourcePath);

  check('Qoder CN turn count matches source database', actual.turns === expected.turns, { expected, actual });
  check('Qoder CN charged credits match source database', actual.credits === expected.credits, { expected, actual });
  check('zero-credit turns are preserved', actual.zeroTurns === expected.zeroTurns, { expected, actual });
  check('second ingest is idempotent', second.totals.rowsNew === 0 && second.runs[0].error === null, second);
  check('credit sync does not create request rows', requestCount === 0 && cost.summary.totalRequests === 0, { requestCount, totalRequests: cost.summary.totalRequests });
  check('cost report includes real turn credits', cost.summary.realCredits === expected.credits, { expected: expected.credits, actual: cost.summary.realCredits });
  check('credit table stores no message body columns', forbidden.length === 0, { forbidden });
  check('Qoder CN source database stays untouched', before.size === after.size && before.mtimeMs === after.mtimeMs, {
    before: { size: before.size, mtimeMs: before.mtimeMs },
    after: { size: after.size, mtimeMs: after.mtimeMs },
  });

  const failed = results.filter((result) => !result.pass);
  console.log(JSON.stringify({ ok: failed.length === 0, sourcePath, firstTotals: first.totals, results }, null, 2));
  process.exitCode = failed.length === 0 ? 0 : 1;
} catch (error) {
  console.error(JSON.stringify({ ok: false, sourcePath, error: String(error?.message ?? error), results }, null, 2));
  process.exitCode = 1;
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
