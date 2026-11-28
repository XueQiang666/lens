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
  // D55: activity_session carries two unique indexes — PRIMARY KEY(source,
  // session_id, agent_id) and UNIQUE(source, raw_ref). INSERT OR IGNORE reports
  // changes === 0 for either of them, which the insert branch used to swallow:
  // the row vanished from the table and from every counter. This lookup tells
  // the two apart so a raw_ref collision can be resolved instead of dropped.
  const byRawRef = db.prepare(`SELECT source, session_id, agent_id, raw_ref FROM activity_session WHERE source = ? AND raw_ref = ?`);
  const updateColumns = ACTIVITY_COLUMNS.filter((column) => !['source', 'session_id', 'agent_id', 'ingested_at'].includes(column));
  const update = db.prepare(`UPDATE activity_session SET ${updateColumns.map((column) => `${column} = ?`).join(', ')}
    WHERE source = ? AND session_id = ? AND agent_id = ?`);
  // Re-keying moves a row onto a new (session_id, agent_id) while keeping the
  // same source file, so the caller keeps its raw_ref identity.
  const rekey = db.prepare(`UPDATE activity_session SET ${['session_id', 'agent_id', ...updateColumns].map((column) => `${column} = ?`).join(', ')}
    WHERE source = ? AND raw_ref = ?`);
  const result = { inserted: 0, updated: 0, duplicates: 0, bad: [], changedRows: [] };
  // D54: same shape as upsertCreditEvents — read (existing.get) then write. A
  // deferred BEGIN would pin a read snapshot and fail the write with
  // SQLITE_BUSY_SNAPSHOT under concurrency, bypassing busy_timeout.
  if (transaction) db.exec('BEGIN IMMEDIATE');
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
          continue;
        }
        // D55: the insert was ignored. Either the same source file is now
        // reporting a different (session_id, agent_id) — a renamed session or a
        // switched agent, which must move the row rather than drop it — or the
        // conflict is one we do not model, which must at least be reported.
        const clash = byRawRef.get(row.source, row.raw_ref);
        if (!clash) {
          result.bad.push({ session_id: row.session_id, agent_id: row.agent_id, reason: 'insert ignored by an unknown constraint' });
          continue;
        }
        const moved = rekey.run(row.session_id, row.agent_id, ...updateColumns.map((column) => row[column]), row.source, row.raw_ref);
        if (moved.changes > 0) {
          result.updated += 1;
          result.changedRows.push(row);
        } else {
          result.duplicates += 1;
        }
        continue;
      }
      const comparable = ACTIVITY_COLUMNS.filter((column) => !['ingested_at', 'updated_at'].includes(column));
      if (comparable.every((column) => (prior[column] ?? null) === (row[column] ?? null))) {
        result.duplicates += 1;
        continue;
      }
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
