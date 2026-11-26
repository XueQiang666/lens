import { localDayKey } from '../time.mjs';

export const ACTIVITY_COLUMNS = [
  'source', 'session_id', 'agent_id', 'agent_role', 'started_at', 'started_local_day',
  'records_total', 'user_records', 'assistant_records', 'tool_records',
  'visible_user_tokens', 'visible_assistant_output_tokens', 'visible_tool_result_tokens',
  'visible_input_replay_tokens', 'visible_total_replay_tokens', 'token_quality',
  'calibration_status', 'estimate_method', 'raw_ref', 'file_size', 'file_mtime_ms',
  'ingested_at', 'updated_at',
];

const COUNT_COLUMNS = [
  'records_total', 'user_records', 'assistant_records', 'tool_records',
  'visible_user_tokens', 'visible_assistant_output_tokens', 'visible_tool_result_tokens',
  'visible_input_replay_tokens', 'visible_total_replay_tokens', 'file_size',
];

function text(value) {
  if (value === null || value === undefined) return null;
  const result = String(value);
  return result.length ? result : null;
}

function integer(value) {
  if (value === null || value === undefined || value === '') return 0;
  const number = Number(value);
  return Number.isFinite(number) ? Math.trunc(number) : null;
}

export function normalizeActivitySession(raw, { timezone = 'Asia/Shanghai', ingestedAt = null } = {}) {
  const source = text(raw?.source);
  const sessionId = text(raw?.session_id);
  const agentId = text(raw?.agent_id);
  const rawRef = text(raw?.raw_ref);
  if (!source || !sessionId || !agentId || !rawRef) return { ok: false, reason: 'missing activity identity' };
  const startedAt = text(raw?.started_at);
  if (startedAt && Number.isNaN(Date.parse(startedAt))) return { ok: false, reason: 'invalid started_at' };

  const now = ingestedAt ?? new Date().toISOString();
  const row = {
    source,
    session_id: sessionId,
    agent_id: agentId,
    agent_role: text(raw?.agent_role),
    started_at: startedAt ? new Date(startedAt).toISOString() : null,
    started_local_day: startedAt ? localDayKey(startedAt, timezone) : null,
    token_quality: 'estimated',
    calibration_status: 'uncalibrated',
    estimate_method: text(raw?.estimate_method),
    raw_ref: rawRef,
    file_mtime_ms: raw?.file_mtime_ms == null ? null : Number(raw.file_mtime_ms),
    ingested_at: now,
    updated_at: now,
  };
  if (!row.estimate_method) return { ok: false, reason: 'missing estimate_method' };
  if (row.file_mtime_ms !== null && !Number.isFinite(row.file_mtime_ms)) return { ok: false, reason: 'invalid file_mtime_ms' };
  for (const column of COUNT_COLUMNS) {
    row[column] = integer(raw?.[column]);
    if (row[column] === null || row[column] < 0) return { ok: false, reason: `invalid ${column}` };
  }
  row.visible_total_replay_tokens = row.visible_input_replay_tokens + row.visible_assistant_output_tokens;
  return { ok: true, row };
}

export function upsertActivitySessions(db, rows, { timezone = 'Asia/Shanghai', transaction = true } = {}) {
  const now = new Date().toISOString();
  const placeholders = ACTIVITY_COLUMNS.map(() => '?').join(', ');
  const insert = db.prepare(`INSERT OR IGNORE INTO activity_session (${ACTIVITY_COLUMNS.join(', ')}) VALUES (${placeholders})`);
  const existing = db.prepare(`SELECT * FROM activity_session WHERE source = ? AND session_id = ? AND agent_id = ?`);
  const update = db.prepare(`UPDATE activity_session SET ${ACTIVITY_COLUMNS.filter((column) => !['source', 'session_id', 'agent_id', 'ingested_at'].includes(column)).map((column) => `${column} = ?`).join(', ')}
    WHERE source = ? AND session_id = ? AND agent_id = ?`);
  const result = { inserted: 0, updated: 0, duplicates: 0, bad: [], changedRows: [] };
  if (transaction) db.exec('BEGIN');
  try {
    for (const raw of rows ?? []) {
      const normalized = normalizeActivitySession(raw, { timezone, ingestedAt: now });
      if (!normalized.ok) {
        result.bad.push({ session_id: raw?.session_id ?? null, agent_id: raw?.agent_id ?? null, reason: normalized.reason });
        continue;
      }
      const row = normalized.row;
      const prior = existing.get(row.source, row.session_id, row.agent_id);
      if (!prior) {
        const inserted = insert.run(...ACTIVITY_COLUMNS.map((column) => row[column]));
        if (inserted.changes > 0) {
          result.inserted += 1;
          result.changedRows.push(row);
        }
        continue;
      }
      const comparable = ACTIVITY_COLUMNS.filter((column) => !['ingested_at', 'updated_at'].includes(column));
      if (comparable.every((column) => (prior[column] ?? null) === (row[column] ?? null))) {
        result.duplicates += 1;
        continue;
      }
      const updateColumns = ACTIVITY_COLUMNS.filter((column) => !['source', 'session_id', 'agent_id', 'ingested_at'].includes(column));
      const changed = update.run(...updateColumns.map((column) => row[column]), row.source, row.session_id, row.agent_id);
      if (changed.changes > 0) {
        result.updated += 1;
        result.changedRows.push(row);
      }
    }
    if (transaction) db.exec('COMMIT');
  } catch (error) {
    if (transaction) db.exec('ROLLBACK');
    throw error;
  }
  return result;
}

export function purgeRebuildActivity(db, source, scannedFiles) {
  if (!Array.isArray(scannedFiles)) return db.prepare('DELETE FROM activity_session WHERE source = ?').run(source).changes;
  const statement = db.prepare('DELETE FROM activity_session WHERE source = ? AND instr(raw_ref, ?) = 1');
  let removed = 0;
  for (const prefix of scannedFiles) removed += statement.run(source, `${prefix}:`).changes;
  return removed;
}

export function deleteActivityByRawRefPrefix(db, source, prefix) {
  return db.prepare('DELETE FROM activity_session WHERE source = ? AND instr(raw_ref, ?) = 1').run(source, prefix).changes;
}
