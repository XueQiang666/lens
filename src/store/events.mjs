import { localDayKey } from '../time.mjs';
import { normalizeStopReason } from './stop-reason.mjs';

export const EVENT_COLUMNS = [
  'source',
  'event_id',
  'session_id',
  'turn_id',
  'project_key',
  'project_path',
  'agent_role',
  'model_raw',
  'model_display',
  'provider',
  'ts_utc',
  'ts_local_day',
  'input_tokens',
  'cache_read_tokens',
  'cache_write_tokens',
  'output_tokens',
  'reasoning_tokens',
  'text_output_tokens',
  'think_output_tokens',
  'total_tokens',
  'tokens_in_est',
  'tokens_out_est',
  'token_quality',
  'ttft_ms',
  'text_ttft_ms',
  'think_ttft_ms',
  'sse_connect_ms',
  'duration_ms',
  'generation_ms',
  'output_tps',
  'timing_quality',
  'chunk_stats_json',
  'credits',
  'credit_unit',
  'status',
  'stop_reason',
  'raw_ref',
  'ingested_at',
];

const INTEGER_COLUMNS = new Set([
  'input_tokens',
  'cache_read_tokens',
  'cache_write_tokens',
  'output_tokens',
  'reasoning_tokens',
  'text_output_tokens',
  'think_output_tokens',
  'total_tokens',
  'tokens_in_est',
  'tokens_out_est',
  'ttft_ms',
  'text_ttft_ms',
  'think_ttft_ms',
  'sse_connect_ms',
  'duration_ms',
  'generation_ms',
]);

// Counts and spans are physical quantities: a negative value is a source bug,
// not a measurement. Reject the row loudly instead of storing a fake number.
const NON_NEGATIVE_COLUMNS = INTEGER_COLUMNS;

function toInteger(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? Math.trunc(num) : null;
}

function toReal(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function toText(value) {
  if (value === null || value === undefined) return null;
  const text = String(value);
  return text.length > 0 ? text : null;
}

export function normalizeEvent(raw, { timezone = 'Asia/Shanghai', ingestedAt = null } = {}) {
  const source = toText(raw?.source);
  const eventId = toText(raw?.event_id ?? raw?.eventId);
  const tsUtc = toText(raw?.ts_utc ?? raw?.tsUtc ?? raw?.ts);

  if (!source) return { ok: false, reason: 'missing source' };
  if (!eventId) return { ok: false, reason: 'missing event_id' };
  if (!tsUtc) return { ok: false, reason: 'missing ts_utc' };
  if (Number.isNaN(Date.parse(tsUtc))) return { ok: false, reason: `invalid ts_utc: ${tsUtc}` };

  const row = {};
  for (const column of EVENT_COLUMNS) row[column] = null;

  row.source = source;
  row.event_id = eventId;
  row.ts_utc = new Date(tsUtc).toISOString();
  row.ts_local_day = localDayKey(row.ts_utc, timezone);
  row.ingested_at = ingestedAt ?? new Date().toISOString();

  for (const column of ['session_id', 'turn_id', 'project_key', 'project_path', 'agent_role', 'model_raw', 'model_display', 'provider', 'credit_unit', 'status', 'stop_reason', 'raw_ref', 'token_quality', 'timing_quality']) {
    const value = toText(raw[column]);
    if (value !== null) row[column] = value;
  }

  row.token_quality = row.token_quality ?? 'unknown';
  row.timing_quality = row.timing_quality ?? 'unknown';
  row.stop_reason = normalizeStopReason(row.stop_reason);

  for (const column of INTEGER_COLUMNS) row[column] = toInteger(raw[column]);

  for (const column of NON_NEGATIVE_COLUMNS) {
    if (row[column] !== null && row[column] < 0) {
      return { ok: false, reason: `negative ${column}: ${row[column]}` };
    }
  }

  const credits = toReal(raw.credits);
  if (credits !== null && credits < 0) return { ok: false, reason: `negative credits: ${credits}` };
  if (credits !== null) row.credits = credits;

  const outputTps = toReal(raw.output_tps);
  if (outputTps !== null && outputTps < 0) return { ok: false, reason: `negative output_tps: ${outputTps}` };
  if (outputTps !== null) row.output_tps = outputTps;
  else if (row.output_tokens !== null && row.generation_ms !== null && row.generation_ms > 0) {
    row.output_tps = (row.output_tokens * 1000) / row.generation_ms;
  }

  // Project caliber (conventions): total is ALWAYS input + output when both
  // sides are present — the source's own total is an audit aid, not a truth.
  // With either side null the source value (or null) is kept as before.
  if (row.input_tokens !== null && row.output_tokens !== null) {
    row.total_tokens = row.input_tokens + row.output_tokens;
  }

  if (raw.chunk_stats_json !== undefined && raw.chunk_stats_json !== null) {
    row.chunk_stats_json =
      typeof raw.chunk_stats_json === 'string' ? raw.chunk_stats_json : JSON.stringify(raw.chunk_stats_json);
  }

  return { ok: true, row };
}

export function insertEvents(db, events, { timezone = 'Asia/Shanghai', transaction = true } = {}) {
  const ingestedAt = new Date().toISOString();
  const placeholders = EVENT_COLUMNS.map(() => '?').join(', ');
  const statement = db.prepare(
    `INSERT OR IGNORE INTO usage_event (${EVENT_COLUMNS.join(', ')}) VALUES (${placeholders}) RETURNING id`,
  );

  const bad = [];
  const insertedIds = [];
  const insertedEvents = [];
  let inserted = 0;
  let duplicates = 0;

  if (transaction) db.exec('BEGIN');
  try {
    for (const event of events ?? []) {
      const normalized = normalizeEvent(event, { timezone, ingestedAt });
      if (!normalized.ok) {
        bad.push({ event_id: event?.event_id ?? null, reason: normalized.reason });
        continue;
      }
      const result = statement.run(...EVENT_COLUMNS.map((column) => normalized.row[column]));
      if (result.changes > 0) {
        inserted += 1;
        insertedIds.push(Number(result.lastInsertRowid));
      } else {
        duplicates += 1;
      }
    }
    for (let offset = 0; offset < insertedIds.length; offset += 500) {
      const ids = insertedIds.slice(offset, offset + 500);
      insertedEvents.push(...db.prepare(`SELECT * FROM usage_event WHERE id IN (${ids.map(() => '?').join(', ')}) ORDER BY id`).all(...ids));
    }
    if (transaction) db.exec('COMMIT');
  } catch (error) {
    if (transaction) db.exec('ROLLBACK');
    throw error;
  }

  return { inserted, duplicates, bad, insertedEvents };
}

// D56: apply a calibration factor to history without re-reading any source
// file. The raw estimate is stored beside the calibrated amount, so repricing
// is one UPDATE over the rows of the affected model. Token columns are absent
// from every trigger's UPDATE OF list, so the credit-dedup triggers stay quiet.
export function recalibrateEvents(db, source, calibration, { models = null, transaction = true } = {}) {
  const wanted = models ? new Set(models.filter((model) => typeof model === 'string' && model)) : null;
  if (wanted && wanted.size === 0) return 0;

  // Two statements on purpose: SQLite evaluates every SET expression against
  // the pre-update row, so a single statement cannot derive total_tokens from
  // the freshly repriced columns without repeating the CASE expression (and
  // its bind parameters) twice. The second statement sees the first one's
  // writes, which also mirrors normalizeEvent: total is only input + output
  // when both sides are present.
  const repriced = (column, estimate) =>
    `CASE WHEN ${estimate} IS NULL THEN ${column} ELSE MAX(0, CAST(ROUND(${estimate} * ?) AS INTEGER)) END`;
  const tokens = db.prepare(
    `UPDATE usage_event
        SET input_tokens = ${repriced('input_tokens', 'tokens_in_est')},
            output_tokens = ${repriced('output_tokens', 'tokens_out_est')}
      WHERE source = ? AND model_raw = ?`,
  );
  const totals = db.prepare(
    `UPDATE usage_event
        SET total_tokens = input_tokens + output_tokens
      WHERE source = ? AND model_raw = ? AND input_tokens IS NOT NULL AND output_tokens IS NOT NULL`,
  );

  const entries = Object.entries(calibration ?? {}).filter(([model, bucket]) => {
    if (wanted && !wanted.has(model)) return false;
    const inFactor = Number(bucket?.in ?? 1);
    const outFactor = Number(bucket?.out ?? 1);
    return Number.isFinite(inFactor) && Number.isFinite(outFactor) && (inFactor !== 1 || outFactor !== 1);
  });
  if (entries.length === 0) return 0;

  let changed = 0;
  if (transaction) db.exec('BEGIN');
  try {
    for (const [model, bucket] of entries) {
      const inFactor = Number(bucket?.in ?? 1);
      const outFactor = Number(bucket?.out ?? 1);
      const result = tokens.run(inFactor, outFactor, source, model);
      if (result.changes > 0) {
        totals.run(source, model);
        changed += result.changes;
      }
    }
    if (transaction) db.exec('COMMIT');
  } catch (error) {
    if (transaction) db.exec('ROLLBACK');
    throw error;
  }
  return changed;
}

export function upsertSession(db, session) {
  if (!session?.source || !session?.session_id) return false;
  db.prepare(
    `INSERT INTO session(source, session_id, project_key, project_path, title, agent_role, started_at, updated_at, meta_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(source, session_id) DO UPDATE SET
       project_key = COALESCE(excluded.project_key, session.project_key),
       project_path = COALESCE(excluded.project_path, session.project_path),
       title = COALESCE(excluded.title, session.title),
       agent_role = COALESCE(excluded.agent_role, session.agent_role),
       started_at = COALESCE(session.started_at, excluded.started_at),
       updated_at = COALESCE(excluded.updated_at, session.updated_at),
       meta_json = COALESCE(excluded.meta_json, session.meta_json)`,
  ).run(
    session.source,
    session.session_id,
    session.project_key ?? null,
    session.project_path ?? null,
    session.title ?? null,
    session.agent_role ?? null,
    session.started_at ?? null,
    session.updated_at ?? null,
    session.meta_json ? (typeof session.meta_json === 'string' ? session.meta_json : JSON.stringify(session.meta_json)) : null,
  );
  return true;
}

export function upsertProject(db, project) {
  if (!project?.key) return false;
  db.prepare(
    `INSERT INTO project(key, path, display_name, aliases_json)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       path = COALESCE(excluded.path, project.path),
       display_name = COALESCE(excluded.display_name, project.display_name),
       aliases_json = COALESCE(excluded.aliases_json, project.aliases_json)`,
  ).run(
    project.key,
    project.path ?? null,
    project.display_name ?? null,
    project.aliases_json ? (typeof project.aliases_json === 'string' ? project.aliases_json : JSON.stringify(project.aliases_json)) : null,
  );
  return true;
}

export function deleteEventsByRawRefPrefix(db, source, prefix) {
  // instr is code-point-safe; substr with a JS UTF-16 length breaks on non-BMP paths.
  const result = db
    .prepare('DELETE FROM usage_event WHERE source = ? AND instr(raw_ref, ?) = 1')
    .run(source, prefix);
  return result.changes;
}

// Rebuild purge scoped to files present in the current scan: history of files
// deleted upstream is retained (lens is an archive). The '#' branch covers
// legacy qoder raw_ref rows (`file#id`, written before 0.1.24) where id is a
// uuid or `sessionId:offset:n` — never containing '/'. It must not match rows
// of a DIFFERENT file whose name starts with `file#` (e.g. `file#bak.jsonl`):
// such remainders carry '/' (subdirectory) or `.jsonl:` / `.jsonl#` (the other
// file's name ending plus its separator), which genuine legacy ids lack.
// length(?) counts code points in SQLite, matching instr's code-point offsets.
// Adapters without scannedFiles keep the historical full-source purge.
export function purgeRebuildEvents(db, source, scannedFiles) {
  if (!Array.isArray(scannedFiles)) {
    return db.prepare('DELETE FROM usage_event WHERE source = ?').run(source).changes;
  }
  const statement = db.prepare(
    `DELETE FROM usage_event
     WHERE source = ?
       AND (instr(raw_ref, ?) = 1
         OR (instr(raw_ref, ?) = 1
           AND instr(substr(raw_ref, length(?) + 1), '/') = 0
           AND instr(substr(raw_ref, length(?) + 1), '.jsonl:') = 0
           AND instr(substr(raw_ref, length(?) + 1), '.jsonl#') = 0))`,
  );
  let removed = 0;
  for (const relPath of scannedFiles) {
    const legacyPrefix = `${relPath}#`;
    removed += statement.run(source, `${relPath}:`, legacyPrefix, legacyPrefix, legacyPrefix, legacyPrefix).changes;
  }
  return removed;
}
