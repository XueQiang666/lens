import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { queryRecap } from '../src/recap/query.mjs';
import { listTodoAudit, recapTodoKey, transitionRecapTodo } from '../src/recap/todo-state.mjs';

const ISO = '2026-11-27T02:00:00.000Z';

function seed(db) {
  db.prepare(`INSERT INTO recap_session(source,session_id,project_key,first_ts,last_ts,meta_json)
    VALUES ('raccoon','r1','d-workspace-alpha',?,?, '{}')`).run(ISO, ISO);
  db.prepare(`INSERT INTO recap_day(source,session_id,day_key,project_key,messages,tools,first_ts,last_ts)
    VALUES ('raccoon','r1','2026-11-27','d-workspace-alpha',1,0,?,?)`).run(ISO, ISO);
  db.prepare(`INSERT INTO recap_todo(source,session_id,ts_utc,project_key,quote)
    VALUES ('raccoon','r1',?,'d-workspace-alpha','待办：验证发布')`).run(ISO);
  const row = db.prepare('SELECT * FROM recap_todo').get();
  return { row, key: recapTodoKey(row) };
}

test('todo workflow persists four states, audits actors and supports undo across restart', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lens-todo-state-'));
  const dbPath = path.join(root, 'lens.db');
  let db = openDatabase(dbPath);
  let seeded;
  try {
    seeded = seed(db);
    let state = transitionRecapTodo(db, { todoKey: seeded.key, action: 'confirm', expectedVersion: 0, operator: 'mio', now: '2026-11-27T03:00:00.000Z' });
    assert.equal(state.status, 'confirmed');
    state = transitionRecapTodo(db, { todoKey: seeded.key, action: 'complete', expectedVersion: 1, operator: 'mio', now: '2026-11-27T03:01:00.000Z' });
    assert.equal(state.status, 'done');
    state = transitionRecapTodo(db, { todoKey: seeded.key, action: 'undo', expectedVersion: 2, operator: 'mio' });
    assert.equal(state.status, 'confirmed');
    state = transitionRecapTodo(db, { todoKey: seeded.key, action: 'ignore', expectedVersion: 3, operator: 'mio' });
    assert.equal(state.status, 'ignored');
    state = transitionRecapTodo(db, { todoKey: seeded.key, action: 'reopen', expectedVersion: 4, operator: 'mio' });
    assert.equal(state.status, 'candidate');
    assert.equal(listTodoAudit(db, seeded.key).length, 5);
    assert.ok(listTodoAudit(db, seeded.key).every((entry) => entry.operator === 'mio' && entry.createdAt));
    closeDatabase(db);
    db = openDatabase(dbPath);
    const window = queryRecap(db, { days: 1, timezone: 'Asia/Shanghai', now: new Date('2026-11-27T12:00:00.000Z') });
    assert.equal(window.todos[0].status, 'candidate');
    assert.equal(window.todos[0].version, 5);
    assert.equal(window.todos[0].key, seeded.key);
    db.prepare('DELETE FROM recap_todo').run();
    assert.equal(listTodoAudit(db, seeded.key).length, 5);
  } finally {
    closeDatabase(db);
    rmSync(root, { recursive: true, force: true });
  }
});

test('read-only legacy recap databases decorate todos as candidates without the v17 tables', () => {
  const db = openDatabase(':memory:');
  try {
    seed(db);
    db.exec('DROP TABLE recap_todo_state; DROP TABLE recap_todo_audit;');
    const window = queryRecap(db, { days: 1, timezone: 'Asia/Shanghai', now: new Date('2026-11-27T12:00:00.000Z') });
    assert.equal(window.todos[0].status, 'candidate');
    assert.equal(window.todos[0].version, 0);
  } finally {
    closeDatabase(db);
  }
});

test('todo workflow rejects illegal transitions and stale versions without writing audit', () => {
  const db = openDatabase(':memory:');
  try {
    const { key } = seed(db);
    assert.throws(() => transitionRecapTodo(db, { todoKey: key, action: 'complete', expectedVersion: 0 }), /cannot complete/);
    transitionRecapTodo(db, { todoKey: key, action: 'confirm', expectedVersion: 0 });
    assert.throws(() => transitionRecapTodo(db, { todoKey: key, action: 'confirm', expectedVersion: 0 }), (error) => error.code === 'todo_version_conflict');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM recap_todo_audit').get().n, 1);
    transitionRecapTodo(db, { todoKey: key, action: 'complete', expectedVersion: 1 });
    const auditsBefore = db.prepare('SELECT COUNT(*) AS n FROM recap_todo_audit').get().n;
    transitionRecapTodo(db, { todoKey: key, action: 'undo', expectedVersion: 2 });
    const afterUndo = db.prepare('SELECT * FROM recap_todo_state').get();
    assert.throws(() => transitionRecapTodo(db, { todoKey: key, action: 'undo', expectedVersion: 3 }), /cannot undo todo twice/);
    assert.deepEqual(db.prepare('SELECT * FROM recap_todo_state').get(), afterUndo);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM recap_todo_audit').get().n, auditsBefore + 1);
    assert.equal(afterUndo.status, 'confirmed');
  } finally {
    closeDatabase(db);
  }
});
