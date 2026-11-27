#!/usr/bin/env node
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadConfig, databasePath } from '../src/config.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { buildReport } from '../src/report/engine.mjs';
import { buildProjectArchive, buildProjectAudit } from '../src/report/project-archive.mjs';
import { attachUsage, summarize } from '../src/recap/aggregate.mjs';
import { queryRecap } from '../src/recap/query.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { makeTempHome, runCli } from '../test/helpers.mjs';

const NOW = new Date('2026-11-27T12:00:00.000Z');
const TZ = 'Asia/Shanghai';
const results = [];
function check(name, pass, evidence = {}) { results.push({ name, pass: Boolean(pass), evidence }); }

function seed(dbPath) {
  const db = openDatabase(dbPath);
  insertEvents(db, [
    { source: 'qoder', event_id: 'a1', session_id: 'usage-alpha', project_key: 'proj_d-workspace-alpha', project_path: 'D:\\workspace\\alpha', ts_utc: '2026-11-27T01:00:00.000Z', input_tokens: 100, output_tokens: 20, total_tokens: 120, credits: 2, credit_unit: 'qoder-credit' },
    { source: 'qoder', event_id: 'b1', session_id: 'usage-beta', project_key: 'd-workspace-beta', project_path: 'D:\\workspace\\beta', ts_utc: '2026-11-27T02:00:00.000Z', input_tokens: 50, output_tokens: 10, total_tokens: 60 },
    { source: 'qoder', event_id: 'c1', session_id: 'usage-gamma', project_key: 'd-workspace-gamma', project_path: 'D:\\workspace\\gamma', ts_utc: '2026-11-27T03:00:00.000Z', input_tokens: 25, output_tokens: 5, total_tokens: 30 },
  ], { timezone: TZ });
  const session = db.prepare(`INSERT INTO recap_session(source,session_id,project_key,model,first_ts,last_ts,meta_json) VALUES (?,?,?,?,?,?,?)`);
  const day = db.prepare(`INSERT INTO recap_day(source,session_id,day_key,project_key,messages,tools,tool_json,files_json,first_ts,last_ts) VALUES (?,?,?,?,?,?,?,?,?,?)`);
  session.run('qoder', 'recap-alpha', 'd-workspace-alpha', 'dfmodel', '2026-11-27T01:00:00.000Z', '2026-11-27T01:20:00.000Z', '{"sessionId":"usage-alpha"}');
  day.run('qoder', 'recap-alpha', '2026-11-27', 'd-workspace-alpha', 4, 2, '{"Bash":1,"Edit":1}', '{"a.js":3}', '2026-11-27T01:00:00.000Z', '2026-11-27T01:20:00.000Z');
  session.run('qoder', 'recap-beta', 'beta', 'dfmodel', '2026-11-27T02:00:00.000Z', '2026-11-27T02:10:00.000Z', '{}');
  day.run('qoder', 'recap-beta', '2026-11-27', 'beta', 2, 1, '{"Edit":1}', '{}', '2026-11-27T02:00:00.000Z', '2026-11-27T02:10:00.000Z');
  session.run('qoder', 'recap-gamma', 'd-workspace-gamma', 'dfmodel', '2026-11-27T03:00:00.000Z', '2026-11-27T03:10:00.000Z', '{}');
  day.run('qoder', 'recap-gamma', '2026-11-27', 'd-workspace-gamma', 1, 0, '{}', '{}', '2026-11-27T03:00:00.000Z', '2026-11-27T03:10:00.000Z');
  db.prepare(`INSERT INTO recap_todo(source,session_id,ts_utc,project_key,quote) VALUES ('qoder','recap-alpha','2026-11-27T01:10:00.000Z','d-workspace-alpha','TODO verify release')`).run();
  closeDatabase(db);
}

function domainFacts(db, key, now) {
  const window = queryRecap(db, { days: 7, timezone: TZ, now });
  attachUsage(db, window.sessions, { since: window.sinceMs, until: window.untilMs });
  const flags = { project: key, since: window.sinceIso, until: new Date(window.untilMs - 1).toISOString(), limit: 100 };
  const usage = buildReport(db, { kind: 'project', flags, config: { timezone: TZ } }).rows.find((row) => row.project_key === key) ?? null;
  const cost = buildReport(db, { kind: 'cost', flags, config: { timezone: TZ } }).summary;
  const sessions = buildReport(db, { kind: 'session', flags: { ...flags, limit: 8 }, config: { timezone: TZ } }).rows;
  const recapSessions = window.sessions.filter((session) => session.project === key);
  return {
    usage: usage ? { requests: usage.requests, total_tokens: usage.total_tokens, credits: usage.credits } : null,
    cost: { totalRequests: cost.totalRequests, realCredits: cost.realCredits },
    sessions: sessions.length,
    recap: summarize(recapSessions),
  };
}

const fixture = makeTempHome();
let sourceDb = null;
try {
  runCli(['init', '--json', '--db', fixture.dbPath], { env: fixture.env });
  seed(fixture.dbPath);
  const fixtureDb = openDatabase(fixture.dbPath, { readOnly: true });
  const audit = buildProjectAudit(fixtureDb);
  check('M46-1 exact-key audit separates usage-only, recap-only and both', audit.counts.usage_only === 1
    && audit.counts.recap_only === 1 && audit.counts.both === 2
    && audit.keys.recap_only[0] === 'beta' && audit.memory.status === 'unavailable', audit.counts);
  const alpha = buildProjectArchive(fixtureDb, { projectKey: 'd-workspace-alpha', range: '7d', config: { timezone: TZ }, now: NOW });
  check('M46-2 archive matches same-window usage, cost, session and recap facts', alpha.usage.project?.requests === 1
    && alpha.usage.project?.total_tokens === 120 && alpha.usage.cost.realCredits === 2
    && alpha.usage.recent_sessions.length === 1 && alpha.recap.summary.sessions === 1
    && alpha.recap.summary.tools === 2 && alpha.recap.todos.length === 1);
  const beta = buildProjectArchive(fixtureDb, { projectKey: 'beta', range: '7d', config: { timezone: TZ }, now: NOW });
  check('M46-3 mismatched keys and unavailable memory stay explicit', beta.usage.status === 'no_data'
    && beta.recap.status === 'available' && beta.memory.status === 'unavailable');
  closeDatabase(fixtureDb);
  const cli = runCli(['project', 'audit', '--json', '--db', fixture.dbPath], { env: fixture.env });
  check('M46-4 CLI project audit is machine-readable and recomputable', cli.status === 0
    && JSON.stringify(JSON.parse(cli.stdout).counts) === JSON.stringify(audit.counts));

  const config = loadConfig(null);
  const realPath = databasePath(config, null);
  const real = existsSync(realPath);
  sourceDb = real ? openDatabase(realPath, { readOnly: true }) : openDatabase(fixture.dbPath, { readOnly: true });
  const sourceAudit = buildProjectAudit(sourceDb);
  const keys = [...sourceAudit.keys.both, ...sourceAudit.keys.usage_only, ...sourceAudit.keys.recap_only].slice(0, 3);
  const comparisons = keys.map((key) => {
    const archive = buildProjectArchive(sourceDb, { projectKey: key, range: '7d', config, now: NOW });
    const facts = domainFacts(sourceDb, key, NOW);
    return {
      key,
      usage: JSON.stringify(archive.usage.project && {
        requests: archive.usage.project.requests,
        total_tokens: archive.usage.project.total_tokens,
        credits: archive.usage.project.credits,
      }) === JSON.stringify(facts.usage),
      cost: archive.usage.cost.totalRequests === facts.cost.totalRequests && archive.usage.cost.realCredits === facts.cost.realCredits,
      sessions: archive.usage.recent_sessions.length === facts.sessions,
      recap: archive.recap.summary.sessions === facts.recap.sessions && archive.recap.summary.tools === facts.recap.tools,
    };
  });
  check('M46-5 three real project archives match their domain pages in one snapshot', real === true
    && comparisons.length === 3 && comparisons.every((item) => item.usage && item.cost && item.sessions && item.recap), { real, comparisons });
} catch (error) {
  check('M46 harness completed without throwing', false, { error: String(error?.stack ?? error) });
} finally {
  if (sourceDb) closeDatabase(sourceDb);
  fixture.cleanup();
}

const failed = results.filter((result) => !result.pass);
console.log(JSON.stringify({ ok: failed.length === 0, results }, null, 2));
process.exitCode = failed.length === 0 ? 0 : 1;
