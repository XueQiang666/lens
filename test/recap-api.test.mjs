import assert from 'node:assert/strict';
import http from 'node:http';
import { userInfo } from 'node:os';
import { test } from 'node:test';

import { RingBuffer } from '../src/realtime/ring-buffer.mjs';
import { createRealtimeServer } from '../src/realtime/server.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { TEST_AUTH_TOKEN, authHeaders, makeTempHome } from './helpers.mjs';

const TZ = 'Asia/Shanghai';

function get(port, path) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, headers: authHeaders() }, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
}

function post(port, path, payload) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const req = http.request({ host: '127.0.0.1', port, path, method: 'POST', headers: { ...authHeaders(), 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, (res) => {
      let text = '';
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function localDay(date) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date);
}

test('recap todo mutations persist through the API and stay consistent with project archives', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const now = Date.now();
  const iso = new Date(now - 600000).toISOString();
  const db = openDatabase(dbPath);
  db.prepare(`INSERT INTO recap_session(source,session_id,project_key,first_ts,last_ts,meta_json)
    VALUES ('dsh','d1','d-workspace-demo',?,?,'{}')`).run(iso, iso);
  db.prepare(`INSERT INTO recap_day(source,session_id,day_key,project_key,messages,tools,first_ts,last_ts)
    VALUES ('dsh','d1',?,'d-workspace-demo',1,1,?,?)`).run(localDay(new Date(now)), iso, iso);
  db.prepare(`INSERT INTO recap_todo(source,session_id,ts_utc,project_key,quote)
    VALUES ('dsh','d1',?,'d-workspace-demo','待办：API 验收')`).run(iso);
  closeDatabase(db);
  const server = createRealtimeServer({ authToken: TEST_AUTH_TOKEN, dbPath, config: { timezone: TZ }, ring: new RingBuffer(10), port: 0 });
  const port = await server.listen();
  try {
    const before = JSON.parse((await get(port, '/api/recap?days=7')).body);
    assert.equal(before.bySource[0].source, 'dsh');
    assert.equal(before.bySource[0].tokens, null);
    const todo = before.todos[0];
    const changed = await post(port, '/api/recap/todos', { todoKey: todo.key, action: 'confirm', expectedVersion: 0, operator: 'mio' });
    assert.equal(changed.status, 200, changed.body);
    assert.equal(JSON.parse(changed.body).todo.status, 'confirmed');
    const audit = JSON.parse((await get(port, `/api/recap/todos/audit?key=${todo.key}`)).body);
    assert.equal(audit.audit[0].operator, userInfo().username);
    const archive = JSON.parse((await get(port, '/api/projects?key=d-workspace-demo&range=7d')).body);
    assert.equal(archive.recap.summary.sessions, before.totals.sessions);
    assert.equal(archive.recap.summary.tools, before.totals.tools);
    assert.equal(archive.recap.todos[0].status, 'confirmed');
    const stale = await post(port, '/api/recap/todos', { todoKey: todo.key, action: 'confirm', expectedVersion: 0, operator: 'mio' });
    assert.equal(stale.status, 409);
  } finally {
    await server.close();
    cleanup();
  }
});

test('recap todo filters and today list keep actionable items separate from terminal states', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const now = Date.now();
  // "Today" is a local-day bucket, so now-10min falls out of it for the first
  // ten minutes after midnight. Anchor to today's local start instead (and never
  // into the future, which the window would exclude).
  const localDay = new Date(now).toLocaleDateString('en-CA', { timeZone: TZ });
  const dayStart = new Date(`${localDay}T00:00:00+08:00`).getTime();
  const todayIso = new Date(Math.min(now, dayStart + 60000)).toISOString();
  const oldIso = new Date(now - 86400000).toISOString();
  const db = openDatabase(dbPath);
  const insert = db.prepare(`INSERT INTO recap_todo(source,session_id,ts_utc,project_key,quote)
    VALUES (?,?,?,?,?)`);
  insert.run('dsh', 'today-candidate', todayIso, 'd-workspace-alpha', 'today candidate');
  insert.run('qoder', 'today-confirmed', todayIso, 'd-workspace-beta', 'today confirmed');
  insert.run('raccoon', 'old-candidate', oldIso, 'd-workspace-alpha', 'old candidate');
  insert.run('dsh', 'today-done', todayIso, 'd-workspace-beta', 'today done');
  closeDatabase(db);
  const server = createRealtimeServer({ authToken: TEST_AUTH_TOKEN, dbPath, config: { timezone: TZ }, ring: new RingBuffer(10), port: 0 });
  const port = await server.listen();
  try {
    const initial = JSON.parse((await get(port, '/api/recap?days=7')).body);
    assert.equal(initial.todos.length, 4);
    assert.equal(initial.todayTodos.length, 3);
    assert.deepEqual(initial.todoFacets.sources, ['dsh', 'qoder', 'raccoon']);
    assert.deepEqual(initial.todoFacets.projects, ['d-workspace-alpha', 'd-workspace-beta']);
    const confirmed = initial.todos.find((todo) => todo.sessionId === 'today-confirmed');
    const done = initial.todos.find((todo) => todo.sessionId === 'today-done');
    assert.equal((await post(port, '/api/recap/todos', { todoKey: confirmed.key, action: 'confirm', expectedVersion: 0 })).status, 200);
    assert.equal((await post(port, '/api/recap/todos', { todoKey: done.key, action: 'confirm', expectedVersion: 0 })).status, 200);
    assert.equal((await post(port, '/api/recap/todos', { todoKey: done.key, action: 'complete', expectedVersion: 1 })).status, 200);

    const today = JSON.parse((await get(port, '/api/recap?days=7')).body);
    assert.deepEqual(today.todayTodos.map((todo) => todo.sessionId).sort(), ['today-candidate', 'today-confirmed']);
    const filtered = JSON.parse((await get(port, '/api/recap?days=7&status=confirmed&source=qoder&project=d-workspace-beta')).body);
    assert.deepEqual(filtered.todos.map((todo) => todo.sessionId), ['today-confirmed']);
    assert.deepEqual(filtered.todayTodos.map((todo) => todo.sessionId), ['today-confirmed']);
    const doneOnly = JSON.parse((await get(port, '/api/recap?days=7&status=done')).body);
    assert.deepEqual(doneOnly.todos.map((todo) => todo.sessionId), ['today-done']);
    assert.deepEqual(doneOnly.todayTodos.map((todo) => todo.sessionId), ['today-done']);
    const invalid = await get(port, '/api/recap?days=7&status=unknown');
    assert.equal(invalid.status, 400);
  } finally {
    await server.close();
    cleanup();
  }
});

test('/api/recap serves the captured window with counts, todos and skills', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const now = Date.now();
  const firstIso = new Date(now - 3600000).toISOString();
  const lastIso = new Date(now - 600000).toISOString();
  const db = openDatabase(dbPath);
  db.prepare(
    `INSERT INTO recap_session(source, session_id, project_key, project_path, model, subagent, first_ts, last_ts, meta_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run('qoder', 's1', 'd-workspace-demo', 'D:\\workspace\\demo', 'model-a', 0, firstIso, lastIso, null);
  db.prepare(
    `INSERT INTO recap_day(source, session_id, day_key, project_key, messages, tools, tool_json, files_json, first_ts, last_ts)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run('qoder', 's1', localDay(new Date(now)), 'd-workspace-demo', 3, 4,
    JSON.stringify({ Edit: 2, Bash: 2 }), JSON.stringify({ 'workspace/demo/src/a.mjs': 1 }), firstIso, lastIso);
  db.prepare(
    'INSERT INTO recap_todo(source, session_id, ts_utc, project_key, quote) VALUES (?, ?, ?, ?, ?)',
  ).run('qoder', 's1', lastIso, 'd-workspace-demo', '先不做这个，下次再说');
  db.prepare(
    'INSERT INTO recap_skill(skill, usage_count, last_used_at, updated_at) VALUES (?, ?, ?, ?)',
  ).run('demo-skill', 3, lastIso, lastIso);
  closeDatabase(db);

  const server = createRealtimeServer({ authToken: TEST_AUTH_TOKEN, dbPath, config: { timezone: TZ }, ring: new RingBuffer(10), port: 0 });
  const port = await server.listen();
  try {
    const res = await get(port, '/api/recap?days=7');
    assert.equal(res.status, 200);
    const data = JSON.parse(res.body);
    assert.equal(data.kind, 'recap');
    assert.equal(data.days, 7);
    assert.equal(data.totals.sessions, 1);
    assert.equal(data.totals.human, 3);
    assert.equal(data.totals.tools, 4);
    assert.equal(data.projects[0].project, 'd-workspace-demo');
    assert.equal(data.todos.length, 1);
    assert.equal(data.todos[0].quote, '先不做这个，下次再说');
    assert.equal(data.skills[0].skill, 'demo-skill');
    assert.equal(data.sessions[0].messages, 3);
    assert.deepEqual(data.sessions[0].top_files[0], { file: 'workspace/demo/src/a.mjs', count: 1 });
    assert.ok(data.dataThrough, 'dataThrough reflects the capture watermark');

    const narrow = JSON.parse((await get(port, '/api/recap?days=1')).body);
    assert.equal(narrow.days, 1);
    assert.equal(narrow.window.keys.length, 1);

    // D12: invalid days are a 400, never a silent clamp or a 500 crash.
    for (const bad of ['0.5', '0', '-1', '40000', 'abc']) {
      const res = await get(port, `/api/recap?days=${bad}`);
      assert.equal(res.status, 400, `days=${bad} must be a 400`);
      assert.match(JSON.parse(res.body).error, /days/i);
    }
  } finally {
    await server.close();
    cleanup();
  }
});