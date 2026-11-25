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

// Idle ticks (no new/dup/bad rows, no removals, no error) are not recorded:
// source_state.last_ok_at already expresses "alive and current", and at a 1s
// cadence idle rows would outgrow the event table within days (D10).
export function recordIngestRun(db, run) {
  const activity = (run.rowsNew ?? 0) + (run.rowsUpdated ?? 0) + (run.rowsDup ?? 0) + (run.rowsBad ?? 0) + (run.rowsRemoved ?? 0);
  if (!run.error && activity === 0) return null;
  const result = db.prepare(
    `INSERT INTO ingest_run(source, started_at, finished_at, files_scanned, bytes_read, rows_new, rows_dup, rows_bad, error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    run.source,
    run.startedAt,
    run.finishedAt ?? null,
    run.filesScanned ?? 0,
    run.bytesRead ?? 0,
    run.rowsNew ?? 0,
    run.rowsDup ?? 0,
    run.rowsBad ?? 0,
    run.error ?? null,
  );
  return result.lastInsertRowid;
}

// Retention (D10): keep the newest `keep` runs per source PLUS every run that
// inserted new data or failed, however old. Duplicate-only runs count against
// the newest-N budget (they carry no new information). Rotation/rebuild runs
// that only removed rows are protected via rows_bad=0/rows_new=0 but are kept
// when within the newest-N window; a removal-only run older than the window is
// trimmed like other no-new-data runs (the removal itself is already reflected
// in the event table, and source_state carries the cursor). Only ingest_run
// rows are deleted.
export const RUN_KEEP_PER_SOURCE = 200;

export function pruneIngestRuns(db, { keep = RUN_KEEP_PER_SOURCE } = {}) {
  const result = db.prepare(
    `DELETE FROM ingest_run
     WHERE error IS NULL
       AND rows_new = 0 AND rows_bad = 0
       AND id NOT IN (
         SELECT id FROM (
           SELECT id, ROW_NUMBER() OVER (PARTITION BY source ORDER BY id DESC) AS rn
           FROM ingest_run
         ) WHERE rn <= ?
       )`,
  ).run(keep);
  return result.changes;
}

export function recentIngestRuns(db, { limit = 10, source = null } = {}) {
  const sql = source
    ? 'SELECT * FROM ingest_run WHERE source = ? ORDER BY id DESC LIMIT ?'
    : 'SELECT * FROM ingest_run ORDER BY id DESC LIMIT ?';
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
