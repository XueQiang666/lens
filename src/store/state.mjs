import { createHash } from 'node:crypto';

export function loadSourceState(db, source) {
  const row = db.prepare('SELECT * FROM source_state WHERE source = ?').get(source);
  if (!row) return null;
  return {
    source: row.source,
    cursor: row.cursor_json ? safeParse(row.cursor_json) : null,
    coverage: row.coverage_json ? safeParse(row.coverage_json) : null,
    lastOkAt: row.last_ok_at,
    lastError: row.last_error,
    updatedAt: row.updated_at,
  };
}

export function saveSourceState(db, source, { cursor = null, error = null, coverage = null } = {}) {
  const now = new Date().toISOString();
  const cursorJson = cursor === null || cursor === undefined ? null : JSON.stringify(cursor);
  const coverageJson = coverage === null || coverage === undefined ? null : JSON.stringify(coverage);
  const errorText = error === null || error === undefined ? null : String(error?.message ?? error);

  db.prepare(
    `INSERT INTO source_state(source, cursor_json, coverage_json, last_ok_at, last_error, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(source) DO UPDATE SET
       cursor_json = COALESCE(excluded.cursor_json, source_state.cursor_json),
       coverage_json = COALESCE(excluded.coverage_json, source_state.coverage_json),
       last_ok_at = CASE WHEN excluded.last_error IS NULL THEN excluded.updated_at ELSE source_state.last_ok_at END,
       last_error = excluded.last_error,
       updated_at = excluded.updated_at`,
  ).run(source, cursorJson, coverageJson, errorText ? null : now, errorText, now);
}

function errorFingerprint(error) {
  const normalized = String(error)
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/g, '<time>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/\bpid\s*[:=]\s*\d+\b/gi, 'pid=<pid>');
  return createHash('sha256').update(normalized).digest('hex');
}

export function recordIngestRun(db, run) {
  const activity = (run.rowsNew ?? 0) + (run.rowsUpdated ?? 0) + (run.rowsDup ?? 0) + (run.rowsBad ?? 0) + (run.rowsRemoved ?? 0);
  const meaningful = (run.rowsNew ?? 0) + (run.rowsUpdated ?? 0) + (run.rowsBad ?? 0) + (run.rowsRemoved ?? 0);
  const error = run.error == null ? null : String(run.error);
  const fingerprint = error ? errorFingerprint(error) : null;
  const finishedAt = run.finishedAt ?? new Date().toISOString();
  const ownsTransaction = !db.isTransaction;
  if (ownsTransaction) db.exec('BEGIN IMMEDIATE');
  try {
    const active = db.prepare('SELECT * FROM ingest_run WHERE source = ? AND active = 1 AND error IS NOT NULL').all(run.source);
    if (!error && activity === 0 && !run.previousError && active.length === 0) {
      if (ownsTransaction) db.exec('ROLLBACK');
      return null;
    }
    if (error) {
      const same = active.find((row) => row.error_fingerprint === fingerprint);
      if (same && meaningful === 0) {
        db.prepare('UPDATE ingest_run SET finished_at = ?, error = ?, error_count = error_count + 1 WHERE id = ?')
          .run(finishedAt, error, same.id);
        if (ownsTransaction) db.exec('COMMIT');
        return same.id;
      }
    }
    if (active.length) db.prepare('UPDATE ingest_run SET active = 0 WHERE source = ? AND active = 1').run(run.source);
    const result = db.prepare(
      `INSERT INTO ingest_run(source, started_at, finished_at, files_scanned, bytes_read, rows_new, rows_dup, rows_bad, rows_removed,
                              error, error_fingerprint, error_count, active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    ).run(
      run.source, run.startedAt, finishedAt, run.filesScanned ?? 0, run.bytesRead ?? 0,
      run.rowsNew ?? 0, run.rowsDup ?? 0, run.rowsBad ?? 0, run.rowsRemoved ?? 0,
      error, fingerprint, error ? 1 : 0,
    );
    if (ownsTransaction) db.exec('COMMIT');
    return result.lastInsertRowid;
  } catch (recordError) {
    if (ownsTransaction) db.exec('ROLLBACK');
    throw recordError;
  }
}

// D40: a hard per-source cap supersedes D10's permanent error retention.
// Repeated idle failures are aggregated before they reach this table.
export const RUN_KEEP_PER_SOURCE = 200;

export function pruneIngestRuns(db, { keep = RUN_KEEP_PER_SOURCE } = {}) {
  if (!Number.isSafeInteger(keep) || keep < 0) throw new Error('ingest run keep must be a non-negative safe integer');
  const cap = Math.min(keep, RUN_KEEP_PER_SOURCE);
  const result = db.prepare(
    `DELETE FROM ingest_run WHERE id IN (
       SELECT id FROM (
         SELECT id, ROW_NUMBER() OVER (
           PARTITION BY source ORDER BY COALESCE(finished_at, started_at) DESC, id DESC
         ) AS rn FROM ingest_run
       ) WHERE rn > ?
     )`,
  ).run(cap);
  return result.changes;
}

export function recentIngestRuns(db, { limit = 10, source = null } = {}) {
  const order = 'ORDER BY COALESCE(finished_at, started_at) DESC, id DESC';
  const sql = source
    ? `SELECT * FROM ingest_run WHERE source = ? ${order} LIMIT ?`
    : `SELECT * FROM ingest_run ${order} LIMIT ?`;
  const params = source ? [source, limit] : [limit];
  return db.prepare(sql).all(...params);
}

function safeParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
