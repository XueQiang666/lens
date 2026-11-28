import { localDayKey } from '../time.mjs';

const TEXT_FIELDS = [
  'session_id',
  'turn_id',
  'project_key',
  'project_path',
  'model_raw',
  'model_display',
  'provider',
  'credit_unit',
  'agent_role',
  'status',
  'token_quality',
  'timing_quality',
  'raw_ref',
];

function text(value) {
  if (value === null || value === undefined) return null;
  const result = String(value);
  return result.length > 0 ? result : null;
}

export function normalizeCreditEvent(raw, { timezone = 'Asia/Shanghai', ingestedAt = null } = {}) {
  const source = text(raw?.source);
  const eventId = text(raw?.event_id ?? raw?.eventId);
  const tsUtc = text(raw?.ts_utc ?? raw?.tsUtc ?? raw?.ts);
  const credits = Number(raw?.credits);
  const creditUnit = text(raw?.credit_unit ?? raw?.creditUnit);
  if (!source) return { ok: false, reason: 'missing source' };
  if (!eventId) return { ok: false, reason: 'missing event_id' };
  if (!tsUtc || Number.isNaN(Date.parse(tsUtc))) return { ok: false, reason: 'invalid ts_utc' };
  if (!Number.isFinite(credits) || credits < 0) return { ok: false, reason: 'invalid credits' };
  if (!creditUnit) return { ok: false, reason: 'missing credit_unit' };

  const now = ingestedAt ?? new Date().toISOString();
  const row = {
    source,
    event_id: eventId,
    ts_utc: new Date(tsUtc).toISOString(),
    ts_local_day: localDayKey(tsUtc, timezone),
    credits,
    credit_unit: creditUnit,
    token_quality: 'unknown',
    timing_quality: 'unknown',
    ingested_at: now,
    updated_at: now,
  };
  for (const field of TEXT_FIELDS) row[field] = text(raw[field]);
  row.token_quality = row.token_quality ?? 'unknown';
  row.timing_quality = row.timing_quality ?? 'unknown';
  return { ok: true, row };
}

export function purgeRebuildCredits(db, source, scannedFiles) {
  if (!Array.isArray(scannedFiles)) {
    return db.prepare('DELETE FROM credit_event WHERE source = ?').run(source).changes;
  }
  const statement = db.prepare('DELETE FROM credit_event WHERE source = ? AND instr(raw_ref, ?) = 1');
  let removed = 0;
  for (const prefix of scannedFiles) removed += statement.run(source, `${prefix}:`).changes;
  return removed;
}

// D59: rotation replaces one file's rows wholesale, so every table keyed by a
// `raw_ref` prefix has to be purged together. Credit rows are money — a turn
// that vanished upstream must stop billing in the same transaction that drops
// its usage row, or the credit total survives the rotation and double-counts.
export function deleteCreditsByRawRefPrefix(db, source, prefix) {
  return db
    .prepare('DELETE FROM credit_event WHERE source = ? AND instr(raw_ref, ?) = 1')
    .run(source, prefix).changes;
}

export function upsertCreditEvents(db, events, { timezone = 'Asia/Shanghai', transaction = true } = {}) {
  const ingestedAt = new Date().toISOString();
  const columns = [
    'source', 'event_id', 'session_id', 'turn_id', 'project_key', 'project_path',
    'model_raw', 'model_display', 'provider', 'ts_utc', 'ts_local_day', 'credits',
    'credit_unit', 'agent_role', 'status', 'token_quality', 'timing_quality',
    'raw_ref', 'ingested_at', 'updated_at',
  ];
  const placeholders = columns.map(() => '?').join(', ');
  const insert = db.prepare(
    `INSERT OR IGNORE INTO credit_event (${columns.join(', ')}) VALUES (${placeholders})`,
  );
  const existing = db.prepare(
    `SELECT id, credits, credit_unit, session_id, turn_id, project_key, project_path,
            model_raw, model_display, provider, ts_utc, ts_local_day, agent_role, status,
            token_quality, timing_quality, raw_ref
       FROM credit_event WHERE source = ? AND event_id = ?`,
  );
  const update = db.prepare(
    `UPDATE credit_event SET
       session_id = ?, turn_id = ?, project_key = ?, project_path = ?,
       model_raw = ?, model_display = ?, provider = ?, ts_utc = ?, ts_local_day = ?,
       credits = ?, credit_unit = ?, agent_role = ?, status = ?, token_quality = ?,
       timing_quality = ?, raw_ref = ?, updated_at = ?
       WHERE source = ? AND event_id = ?`,
  );
  const result = { inserted: 0, updated: 0, duplicates: 0, bad: [], changedEvents: [] };
  // D54: this batch reads (existing.get) before it writes. A deferred BEGIN
  // takes the read snapshot first, so any concurrent commit by another process
  // turns the later write into SQLITE_BUSY_SNAPSHOT, which the busy handler is
  // never consulted for — busy_timeout cannot save it. BEGIN IMMEDIATE takes
  // the write lock up front, so contention waits inside busy_timeout instead.
  if (transaction) db.exec('BEGIN IMMEDIATE');
  try {
    for (const event of events ?? []) {
      const normalized = normalizeCreditEvent(event, { timezone, ingestedAt });
      if (!normalized.ok) {
        result.bad.push({ event_id: event?.event_id ?? null, reason: normalized.reason });
        continue;
      }
      const row = normalized.row;
      const prior = existing.get(row.source, row.event_id);
      if (!prior) {
        const inserted = insert.run(...columns.map((column) => row[column]));
        if (inserted.changes > 0) {
          result.inserted += 1;
          result.changedEvents.push({ ...row, id: Number(inserted.lastInsertRowid) });
        }
        continue;
      }
      const comparable = [
        'credits', 'credit_unit', 'session_id', 'turn_id', 'project_key', 'project_path',
        'model_raw', 'model_display', 'provider', 'ts_utc', 'ts_local_day', 'agent_role', 'status',
        'token_quality', 'timing_quality', 'raw_ref',
      ];
      if (comparable.every((field) => (prior[field] ?? null) === (row[field] ?? null))) {
        result.duplicates += 1;
        continue;
      }
      const changed = update.run(
        row.session_id, row.turn_id, row.project_key, row.project_path,
        row.model_raw, row.model_display, row.provider, row.ts_utc, row.ts_local_day,
        row.credits, row.credit_unit, row.agent_role, row.status, row.token_quality,
        row.timing_quality, row.raw_ref, row.updated_at, row.source, row.event_id,
      );
      if (changed.changes > 0) {
        result.updated += 1;
        result.changedEvents.push({ ...row, id: prior.id ?? null });
      }
    }
    if (transaction) db.exec('COMMIT');
  } catch (error) {
    if (transaction) db.exec('ROLLBACK');
    throw error;
  }
  return result;
}
