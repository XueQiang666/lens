import { DatabaseSync } from 'node:sqlite';
import { existsSync, openSync, readSync, closeSync } from 'node:fs';

import { defineAdapter } from './base.mjs';

function openReadOnly(dbPath) {
  return new DatabaseSync(dbPath, { readOnly: true });
}

// D17-1: the SQLite file header's change counter (bytes 24-27, big-endian) and
// schema cookie (bytes 96-99) identify the source db instance. PRAGMA
// change_counter is not exposed by node:sqlite, so read the header directly.
// A rebuild resets the counter; an append advances it. Only the first 100 bytes
// are read (the header), never the whole database file.
function sourceIdentity(dbPath) {
  let fd;
  try {
    fd = openSync(dbPath, 'r');
    const header = Buffer.alloc(100);
    const read = readSync(fd, header, 0, 100, 0);
    if (read < 100) return null;
    const changeCounter = header.readUInt32BE(24);
    const schemaCookie = header.readUInt32BE(96);
    return { changeCounter, schemaCookie };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function toInt(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? Math.trunc(num) : null;
}

export function normalizeZCode(row, { timezone = 'Asia/Shanghai' } = {}) {
  const completedAt = toInt(row?.completed_at);
  const tsUtc = completedAt !== null ? new Date(completedAt).toISOString() : null;
  const eventId = `${row.logical_request_id}:${toInt(row.attempt_index) ?? 0}`;

  const ttft = toInt(row.time_to_first_token_ms);
  const duration = toInt(row.duration_ms);
  const generationMs = duration !== null && ttft !== null && duration >= ttft ? duration - ttft : null;
  const outputTokens = toInt(row.output_tokens);
  const outputTps =
    outputTokens !== null && generationMs !== null && generationMs > 0
      ? (outputTokens * 1000) / generationMs
      : null;

  return {
    source: 'zcode',
    event_id: eventId,
    session_id: row.session_id || null,
    project_key: row.project_id || null,
    project_path: row.directory || null,
    agent_role: row.query_source || null,
    model_raw: row.model_id || null,
    model_display: row.model_id || null,
    provider: row.provider_id || null,
    ts_utc: tsUtc,
    input_tokens: toInt(row.input_tokens),
    cache_read_tokens: toInt(row.cache_read_input_tokens),
    cache_write_tokens: toInt(row.cache_creation_input_tokens),
    output_tokens: outputTokens,
    reasoning_tokens: toInt(row.reasoning_tokens),
    total_tokens: toInt(row.computed_total_tokens),
    token_quality: 'recorded',
    ttft_ms: ttft,
    duration_ms: duration,
    generation_ms: generationMs,
    output_tps: outputTps,
    timing_quality: 'exact',
    credits: null,
    status: row.status || 'unknown',
    stop_reason: row.finish_reason || null,
    raw_ref: `model_usage:${row.id}`,
  };
}

const SELECT_SQL = `
  SELECT m.*, s.project_id AS project_id, s.directory AS directory
  FROM model_usage m
  LEFT JOIN session s ON m.session_id = s.id
  WHERE m.completed_at IS NOT NULL`;

export const zcodeAdapter = defineAdapter({
  id: 'zcode',
  chunked: false, // 整库水位读取，请求记录原子
  label: 'ZCode CLI',

  async discover(sourceConfig = {}) {
    const dbPath = sourceConfig.dbPath;
    if (!dbPath || !existsSync(dbPath)) {
      return { available: false, reason: 'dbPath not found', dbPath, files: [] };
    }
    let db;
    try {
      db = openReadOnly(dbPath);
      const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'model_usage'").get();
      if (!table) return { available: false, reason: 'model_usage table missing', dbPath, files: [] };
      const count = db.prepare('SELECT COUNT(*) AS c FROM model_usage').get().c;
      // D17-1: a source-db identity (file change counter + schema cookie) lets
      // readIncremental detect an external rebuild and reset the watermark.
      const identity = sourceIdentity(dbPath);
      return { available: true, dbPath, count, changeCounter: identity?.changeCounter ?? null, schemaCookie: identity?.schemaCookie ?? null, files: [] };
    } finally {
      db?.close();
    }
  },

  async readIncremental(cursor = {}, sourceConfig = {}, discovery = {}) {
    const dbPath = sourceConfig.dbPath;
    let watermark = cursor?.completedAtWatermark ?? null;
    const events = [];
    let rowsScanned = 0;
    let nullCompleted = 0;
    let maxCompleted = watermark ?? 0;
    let sourceRebuilt = false;

    let db;
    try {
      db = openReadOnly(dbPath);
      nullCompleted = db.prepare('SELECT COUNT(*) AS c FROM model_usage WHERE completed_at IS NULL').get().c;

      // D17-1: if the source db was rebuilt externally (change counter moved
      // backwards or schema cookie changed), the old watermark is meaningless —
      // reset it and re-read from zero. zcode is a single-file source whose
      // entire history lives in this db, so a rebuild legitimately replaces ALL
      // prior zcode rows: scannedFiles=['model_usage'] scopes the purge to the
      // zcode raw_ref prefix (model_usage:<id>), and the re-read re-emits the
      // new db's full content. UNIQUE(source,event_id) dedups any overlap.
      const identity = sourceIdentity(dbPath);
      const changeCounter = discovery?.changeCounter ?? identity?.changeCounter ?? null;
      const schemaCookie = discovery?.schemaCookie ?? identity?.schemaCookie ?? null;
      const prevIdentity = cursor?.sourceIdentity ?? null;
      if (prevIdentity && changeCounter !== null && prevIdentity.changeCounter !== null) {
        const counterRegressed = changeCounter < prevIdentity.changeCounter;
        const schemaChanged = schemaCookie !== null && prevIdentity.schemaCookie !== null && schemaCookie !== prevIdentity.schemaCookie;
        if (counterRegressed || schemaChanged) {
          sourceRebuilt = true;
          watermark = null;
          maxCompleted = 0;
        }
      }

      // >= watermark re-reads the boundary millisecond; (source, event_id) uniqueness dedups it.
      const sql = watermark !== null ? `${SELECT_SQL} AND m.completed_at >= ? ORDER BY m.completed_at ASC, m.id ASC` : `${SELECT_SQL} ORDER BY m.completed_at ASC, m.id ASC`;
      const rows = watermark !== null ? db.prepare(sql).all(watermark) : db.prepare(sql).all();
      rowsScanned = rows.length;
      for (const row of rows) {
        events.push(row);
        if (row.completed_at > maxCompleted) maxCompleted = row.completed_at;
      }
      return {
        events,
        cursor: {
          completedAtWatermark: maxCompleted || null,
          sourceIdentity: { changeCounter, schemaCookie },
        },
        rowsScanned,
        bytesRead: 0,
        badLines: 0,
        rotatedFiles: [],
        rebuild: sourceRebuilt,
        // A rebuild re-reads the whole single-file source; scope the purge to
        // the zcode raw_ref prefix so stale rows from the old db are replaced.
        scannedFiles: sourceRebuilt ? ['model_usage'] : undefined,
        coverage: { nullCompleted, rowsScanned, sourceRebuilt },
      };
    } finally {
      db?.close();
    }
  },

  normalize(raw, sourceConfig = {}) {
    return normalizeZCode(raw, { timezone: sourceConfig.timezone || 'Asia/Shanghai' });
  },
});
