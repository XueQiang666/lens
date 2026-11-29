import { localDayKey } from '../time.mjs';
import { normalizeLimit } from '../report/stats.mjs';

export function insertAlert(db, alert, { timezone = 'Asia/Shanghai' } = {}) {
  const day = alert.ts_local_day ?? localDayKey(alert.ts_utc, timezone);
  const values = [alert.ts_utc, day, alert.kind, alert.source ?? null, alert.value ?? null, alert.threshold ?? null, alert.message];
  let id;
  if (alert.kind === 'daily_budget' && alert.source) {
    const row = db.prepare(`INSERT INTO alert (ts_utc, ts_local_day, kind, source, value, threshold, message)
      SELECT ?, ?, ?, ?, ?, ?, ?
      WHERE NOT EXISTS (
        SELECT 1 FROM alert WHERE kind = 'daily_budget' AND source = ? AND ts_local_day = ?
      ) RETURNING id`).get(...values, alert.source, day);
    if (!row) return null;
    id = Number(row.id);
  } else {
    const result = db.prepare('INSERT INTO alert (ts_utc, ts_local_day, kind, source, value, threshold, message) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(...values);
    id = Number(result.lastInsertRowid);
  }
  return { ...alert, ts_local_day: day, id };
}

export function listAlerts(db, { kind = null, limit = 100, since = null } = {}) {
  const where = [];
  const params = [];
  if (kind) {
    where.push('kind = ?');
    params.push(kind);
  }
  if (since) {
    where.push('ts_utc >= ?');
    params.push(since);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const safeLimit = normalizeLimit(limit, 100, 1000);
  return db.prepare(`SELECT * FROM alert ${clause} ORDER BY id DESC LIMIT ?`).all(...params, safeLimit);
}

export function lastAlertAt(db, kind, source) {
  const row = db.prepare('SELECT MAX(ts_utc) AS m FROM alert WHERE kind = ? AND source = ?').get(kind, source);
  return row?.m ?? null;
}

export function alertExistsToday(db, kind, source, day) {
  const row = db.prepare('SELECT COUNT(*) AS c FROM alert WHERE kind = ? AND source = ? AND ts_local_day = ?').get(kind, source, day);
  return row.c > 0;
}