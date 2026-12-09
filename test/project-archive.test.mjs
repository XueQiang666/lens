import assert from 'node:assert/strict';
import http from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { buildProjectArchive, buildProjectAudit } from '../src/report/project-archive.mjs';
import { RingBuffer } from '../src/realtime/ring-buffer.mjs';
import { createRealtimeServer } from '../src/realtime/server.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { TEST_AUTH_TOKEN, authHeaders, makeTempHome, runCli } from './helpers.mjs';

const NOW = new Date('2026-11-27T12:00:00.000Z');
const TZ = 'Asia/Shanghai';

function seed(dbPath) {
  const db = openDatabase(dbPath);
  insertEvents(db, [
    { source: 'qoder', event_id: 'a1', session_id: 'usage-alpha', project_key: 'proj_d-workspace-alpha', project_path: 'D:\\workspace\\alpha', ts_utc: '2026-11-27T01:00:00.000Z', input_tokens: 100, output_tokens: 20, total_tokens: 120, credits: 2, credit_unit: 'qoder-credit' },
    { source: 'qoder', event_id: 'b1', session_id: 'usage-beta', project_key: 'd-workspace-beta', project_path: 'D:\\workspace\\beta', ts_utc: '2026-11-27T02:00:00.000Z', input_tokens: 50, output_tokens: 10, total_tokens: 60 },
  ], { timezone: TZ });
  db.prepare(`INSERT INTO credit_event
    (source,event_id,session_id,project_key,project_path,ts_utc,ts_local_day,credits,credit_unit,ingested_at,updated_at)
    VALUES ('qoder','turn-alpha','usage-alpha','proj_d-workspace-alpha','D:\\workspace\\alpha','2026-11-27T01:30:00.000Z','2026-11-27',3,'qoder-credit','2026-11-27T01:30:00.000Z','2026-11-27T01:30:00.000Z')`).run();
  const session = db.prepare(`INSERT INTO recap_session
    (source,session_id,project_key,project_path,model,first_ts,last_ts,meta_json)
    VALUES (?,?,?,?,?,?,?,?)`);
  const day = db.prepare(`INSERT INTO recap_day
    (source,session_id,day_key,project_key,messages,tools,tool_json,files_json,first_ts,last_ts)
    VALUES (?,?,?,?,?,?,?,?,?,?)`);
  session.run('qoder', 'recap-alpha', 'd-workspace-alpha', 'D:\\workspace\\alpha', 'dfmodel', '2026-11-27T01:00:00.000Z', '2026-11-27T01:20:00.000Z', '{"sessionId":"usage-alpha"}');
  day.run('qoder', 'recap-alpha', '2026-11-27', 'd-workspace-alpha', 4, 2, '{"Bash":1,"Edit":1}', '{"a.js":3}', '2026-11-27T01:00:00.000Z', '2026-11-27T01:20:00.000Z');
  session.run('qoder', 'recap-beta', 'beta', null, 'dfmodel', '2026-11-27T02:00:00.000Z', '2026-11-27T02:10:00.000Z', '{}');
  day.run('qoder', 'recap-beta', '2026-11-27', 'beta', 2, 1, '{"Edit":1}', '{}', '2026-11-27T02:00:00.000Z', '2026-11-27T02:10:00.000Z');
  session.run('qoder', 'recap-gamma', 'd-workspace-gamma', null, 'dfmodel', '2026-11-27T03:00:00.000Z', '2026-11-27T03:10:00.000Z', '{}');
  day.run('qoder', 'recap-gamma', '2026-11-27', 'd-workspace-gamma', 1, 0, '{}', '{}', '2026-11-27T03:00:00.000Z', '2026-11-27T03:10:00.000Z');
  db.prepare(`INSERT INTO recap_todo(source,session_id,ts_utc,project_key,quote)
    VALUES ('qoder','recap-alpha','2026-11-27T01:10:00.000Z','d-workspace-alpha','TODO verify release')`).run();
  closeDatabase(db);
}

function get(port, path) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, headers: authHeaders() }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: text }));
    }).on('error', reject);
  });
}

test('project audit reconciles exact usage and recap keys without merging mismatches', () => {
  const { dbPath, env, cleanup } = makeTempHome();
  try {
    seed(dbPath);
    const db = openDatabase(dbPath, { readOnly: true });
    const audit = buildProjectAudit(db);
    closeDatabase(db);
    assert.deepEqual(audit.counts, {
      usage_only: 1, recap_only: 2, both: 1, unassigned_usage: false, unassigned_recap: false,
    });
    assert.deepEqual(audit.keys.both, ['d-workspace-alpha']);
    assert.deepEqual(audit.keys.usage_only, ['d-workspace-beta']);
    assert.deepEqual(audit.keys.recap_only, ['beta', 'd-workspace-gamma']);
    assert.equal(audit.memory.status, 'unavailable');

    const cli = runCli(['project', 'audit', '--json', '--db', dbPath], { env });
    assert.equal(cli.status, 0, cli.stderr);
    assert.deepEqual(JSON.parse(cli.stdout).counts, audit.counts);
  } finally {
    cleanup();
  }
});

test('project archive returns same-window usage, cost, sessions and recap facts', () => {
  const { dbPath, cleanup } = makeTempHome();
  try {
    seed(dbPath);
    const db = openDatabase(dbPath, { readOnly: true });
    const archive = buildProjectArchive(db, { projectKey: 'd-workspace-alpha', range: '7d', config: { timezone: TZ }, now: NOW });
    closeDatabase(db);
    assert.equal(archive.usage.status, 'available');
    assert.equal(archive.usage.project.requests, 1);
    assert.equal(archive.usage.project.total_tokens, 120);
    assert.equal(archive.usage.project.credits, 5);
    assert.equal(archive.usage.cost.totalRequests, 1);
    assert.equal(archive.usage.cost.realCredits, 5);
    assert.equal(archive.usage.recent_sessions.length, 1);
    assert.equal(archive.recap.status, 'available');
    assert.equal(archive.recap.summary.sessions, 1);
    assert.equal(archive.recap.summary.tools, 2);
    assert.equal(archive.recap.summary.edits, 1);
    assert.equal(archive.recap.project.edits, 1);
    assert.equal(archive.recap.todos.length, 1);
    assert.equal(archive.memory.status, 'unavailable');
  } finally {
    cleanup();
  }
});

test('project archive keeps mismatched keys and empty domains explicit', () => {
  const { dbPath, cleanup } = makeTempHome();
  try {
    seed(dbPath);
    const db = openDatabase(dbPath, { readOnly: true });
    const archive = buildProjectArchive(db, { projectKey: 'beta', range: '7d', config: { timezone: TZ }, now: NOW });
    closeDatabase(db);
    assert.equal(archive.usage.status, 'no_data');
    assert.equal(archive.recap.status, 'available');
    assert.equal(archive.recap.summary.sessions, 1);
    assert.equal(archive.memory.status, 'unavailable');
  } finally {
    cleanup();
  }
});

test('project archive honors historical custom windows instead of querying recent days', () => {
  const { dbPath, cleanup } = makeTempHome();
  try {
    seed(dbPath);
    const db = openDatabase(dbPath, { readOnly: true });
    const archive = buildProjectArchive(db, {
      projectKey: 'd-workspace-alpha', since: '2026-11-01', until: '2026-11-03',
      config: { timezone: TZ }, now: NOW,
    });
    closeDatabase(db);
    assert.equal(archive.window.since, '2026-10-31T16:00:00.000Z');
    assert.equal(archive.window.until, '2026-11-03T16:00:00.000Z');
    assert.equal(archive.usage.status, 'no_data');
    assert.equal(archive.recap.status, 'no_data');
  } finally {
    cleanup();
  }
});

test('project archive rejects an unbounded all window instead of silently truncating it', () => {
  const { dbPath, cleanup } = makeTempHome();
  const setup = openDatabase(dbPath);
  closeDatabase(setup);
  const db = openDatabase(dbPath, { readOnly: true });
  try {
    assert.throws(() => buildProjectArchive(db, { projectKey: 'd-workspace-alpha', range: 'all', config: { timezone: TZ }, now: NOW }),
      /does not support an unbounded window/);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('project archive resolves a window-local short key to the global directory key', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    insertEvents(db, [
      { source: 'qoder', event_id: 'old', session_id: 'old', project_key: 'd-workspace-beta', project_path: 'D:\\workspace\\beta', ts_utc: '2026-11-01T00:00:00.000Z', input_tokens: 1, output_tokens: 1 },
      { source: 'qoder', event_id: 'new', session_id: 'new', project_key: 'beta', project_path: 'D:\\workspace\\beta', ts_utc: '2026-11-27T00:00:00.000Z', input_tokens: 2, output_tokens: 1 },
    ], { timezone: TZ });
    const audit = buildProjectAudit(db);
    assert.deepEqual(audit.keys.usage_only, ['d-workspace-beta']);
    const archive = buildProjectArchive(db, { projectKey: 'd-workspace-beta', range: '7d', config: { timezone: TZ }, now: NOW });
    assert.equal(archive.usage.status, 'available');
    assert.equal(archive.usage.project.requests, 1);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('project audit uses recap project_path when the stored key is missing', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    db.prepare(`INSERT INTO recap_session(source,session_id,project_key,project_path,first_ts,last_ts,meta_json)
      VALUES ('qoder','path-only',NULL,'D:\\workspace\\pathonly','2026-11-27T00:00:00.000Z','2026-11-27T00:10:00.000Z','{}')`).run();
    db.prepare(`INSERT INTO recap_day(source,session_id,day_key,project_key,messages,tools,first_ts,last_ts)
      VALUES ('qoder','path-only','2026-11-27',NULL,1,0,'2026-11-27T00:00:00.000Z','2026-11-27T00:10:00.000Z')`).run();
    db.prepare(`INSERT INTO recap_todo(source,session_id,ts_utc,project_key,quote)
      VALUES ('qoder','path-only','2026-11-27T00:05:00.000Z',NULL,'TODO path-only project')`).run();
    const audit = buildProjectAudit(db);
    assert.deepEqual(audit.keys.recap_only, ['d-workspace-pathonly']);
    assert.equal(audit.counts.unassigned_recap, false);
    const archive = buildProjectArchive(db, { projectKey: 'd-workspace-pathonly', range: '7d', config: { timezone: TZ }, now: NOW });
    assert.equal(archive.recap.summary.sessions, 1);
    assert.equal(archive.recap.todos.length, 1);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('projects API serves audit, directory and archive through the authenticated bridge', async () => {
  const { dbPath, cleanup } = makeTempHome();
  seed(dbPath);
  const config = { timezone: TZ, sources: {} };
  // The seeded rows are pinned to 2026-11-27, so the serve clock has to be
  // pinned too: the archive route resolves its default "7d" window against it.
  const server = createRealtimeServer({ authToken: TEST_AUTH_TOKEN, dbPath, config, ring: new RingBuffer(10), port: 0, clock: () => NOW.getTime() });
  const port = await server.listen();
  try {
    const audit = JSON.parse((await get(port, '/api/projects?audit=1')).body);
    assert.equal(audit.counts.both, 1);
    const directory = JSON.parse((await get(port, '/api/projects')).body);
    assert.equal(directory.projects.length, 4);
    const archive = JSON.parse((await get(port, '/api/projects?key=d-workspace-alpha&range=7d')).body);
    assert.equal(archive.kind, 'project_archive');
    assert.equal(archive.usage.project.requests, 1);
    assert.equal(archive.recap.summary.sessions, 1);
  } finally {
    await server.close();
    cleanup();
  }
});
