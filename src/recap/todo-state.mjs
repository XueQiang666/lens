import { createHash } from 'node:crypto';
import { HttpError } from '../http-error.mjs';

export const TODO_STATUSES = ['candidate', 'confirmed', 'done', 'ignored'];
const TRANSITIONS = {
  confirm: { from: ['candidate'], to: 'confirmed' },
  complete: { from: ['confirmed'], to: 'done' },
  ignore: { from: ['candidate', 'confirmed'], to: 'ignored' },
  reopen: { from: ['confirmed', 'done', 'ignored'], to: 'candidate' },
  undo: { from: ['confirmed', 'done', 'ignored'], to: null },
};

export function recapTodoKey(todo) {
  const rawTs = todo.ts_utc ?? todo.ts;
  const ts = rawTs instanceof Date ? rawTs.toISOString() : new Date(rawTs).toISOString();
  return createHash('sha256').update(JSON.stringify([
    todo.source, todo.session_id ?? todo.sessionId, ts, todo.text_hash ?? todo.textHash ?? todo.quote,
  ])).digest('hex');
}

function inputError(message, code = 'invalid_todo_action', status = 400) {
  return new HttpError(status, code, message);
}

function cleanText(value, fallback, max) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'string' || value.trim().length > max) throw inputError(`invalid ${fallback}`);
  return value.trim();
}

function assertTodoKey(todoKey) {
  if (typeof todoKey !== 'string' || !/^[a-f0-9]{64}$/.test(todoKey)) throw inputError('invalid todo key');
}

export function findTodoByKey(db, todoKey) {
  assertTodoKey(todoKey);
  const indexed = db.prepare('SELECT * FROM recap_todo WHERE todo_key = ?').get(todoKey);
  if (indexed) return indexed;
  for (const row of db.prepare('SELECT * FROM recap_todo WHERE todo_key IS NULL').all()) {
    if (recapTodoKey(row) === todoKey) return row;
  }
  throw inputError('todo candidate not found', 'todo_not_found', 404);
}

export function todoStateView(row) {
  if (!row) {
    return { status: 'candidate', previousStatus: null, version: 0, updatedAt: null, updatedBy: null };
  }
  return {
    status: row.status,
    previousStatus: row.previous_status,
    version: row.version,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
  };
}

export function decorateRecapTodos(db, todos) {
  const keyed = todos.map((todo) => {
    const key = recapTodoKey(todo);
    return { ...todo, id: todo.id ?? null, key };
  });
  const hasState = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recap_todo_state'").get();
  if (!hasState) return keyed.map((todo) => ({ ...todo, ...todoStateView(null) }));
  if (!keyed.length) return keyed;
  const keys = keyed.map((todo) => todo.key);
  const placeholders = keys.map(() => '?').join(',');
  const states = new Map(db.prepare(`SELECT * FROM recap_todo_state WHERE todo_key IN (${placeholders})`).all(...keys)
    .map((row) => [row.todo_key, row]));
  return keyed.map((todo) => ({ ...todo, ...todoStateView(states.get(todo.key)) }));
}

export function listTodoAudit(db, todoKey, limit = 100) {
  assertTodoKey(todoKey);
  const safeLimit = Number.isInteger(limit) ? Math.min(200, Math.max(1, limit)) : 100;
  return db.prepare(`SELECT audit_id AS id, todo_key AS key, from_status AS fromStatus, to_status AS toStatus,
      action, operator, note, created_at AS createdAt
    FROM recap_todo_audit WHERE todo_key = ? ORDER BY audit_id DESC LIMIT ?`).all(todoKey, safeLimit);
}

export function transitionRecapTodo(db, { todoKey, action, expectedVersion, operator = 'local-user', note = null, now = new Date().toISOString() } = {}) {
  const todo = findTodoByKey(db, todoKey);
  const rule = TRANSITIONS[action];
  if (!rule) throw inputError(`unknown todo action: ${action}`);
  if (!Number.isInteger(expectedVersion) || expectedVersion < 0) throw inputError('expectedVersion must be a non-negative integer');
  const actor = cleanText(operator, 'local-user', 80);
  const auditNote = note === null || note === '' ? null : cleanText(note, 'note', 200);
  const timestamp = new Date(now).toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    const existing = db.prepare('SELECT * FROM recap_todo_state WHERE todo_key = ?').get(todoKey);
    const current = todoStateView(existing);
    if (current.version !== expectedVersion) {
      throw inputError('todo changed in another window; refresh and retry', 'todo_version_conflict', 409);
    }
    if (!rule.from.includes(current.status)) {
      throw inputError(`cannot ${action} todo from ${current.status}`, 'invalid_todo_transition');
    }
    const lastAction = db.prepare('SELECT action FROM recap_todo_audit WHERE todo_key = ? ORDER BY audit_id DESC LIMIT 1').get(todoKey)?.action;
    if (action === 'undo' && lastAction === 'undo') {
      throw inputError('cannot undo todo twice in a row', 'invalid_todo_transition');
    }
    const toStatus = action === 'undo' ? (current.previousStatus ?? 'candidate') : rule.to;
    const previousStatus = current.status;
    const version = current.version + 1;
    db.prepare(`INSERT INTO recap_todo_state(todo_key,status,previous_status,version,updated_at,updated_by)
      VALUES (?,?,?,?,?,?)
      ON CONFLICT(todo_key) DO UPDATE SET status=excluded.status,previous_status=excluded.previous_status,
        version=excluded.version,updated_at=excluded.updated_at,updated_by=excluded.updated_by`)
      .run(todoKey, toStatus, previousStatus, version, timestamp, actor);
    db.prepare(`INSERT INTO recap_todo_audit(todo_key,from_status,to_status,action,operator,note,created_at)
      VALUES (?,?,?,?,?,?,?)`).run(todoKey, previousStatus, toStatus, action, actor, auditNote, timestamp);
    db.exec('COMMIT');
    return { key: todoKey, action, ...todoStateView({ status: toStatus, previous_status: previousStatus, version, updated_at: timestamp, updated_by: actor }) };
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}
