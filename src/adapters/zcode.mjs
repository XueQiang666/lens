import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';

import { defineAdapter } from './base.mjs';

function openReadOnly(dbPath) {
  return new DatabaseSync(dbPath, { readOnly: true });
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
      return { available: true, dbPath, count, files: [] };
    } finally {
      db?.close();
    }
  },

  async readIncremental(cursor = {}, sourceConfig = {}) {
    const dbPath = sourceConfig.dbPath;
    const watermark = cursor?.completedAtWatermark ?? null;
    const events = [];
    let rowsScanned = 0;
    let nullCompleted = 0;
    let maxCompleted = watermark ?? 0;

    let db;
    try {
      db = openReadOnly(dbPath);
      nullCompleted = db.prepare('SELECT COUNT(*) AS c FROM model_usage WHERE completed_at IS NULL').get().c;

      // >= watermark re-reads the boundary millisecond; (source, event_id) uniqueness dedups it.
      const sql = watermark !== null ? `${SELECT_SQL} AND m.completed_at >= ? ORDER BY m.completed_at ASC, m.id ASC` : `${SELECT_SQL} ORDER BY m.completed_at ASC, m.id ASC`;
      const rows = watermark !== null ? db.prepare(sql).all(watermark) : db.prepare(sql).all();
      rowsScanned = rows.length;
      for (const row of rows) {
        events.push(row);
        if (row.completed_at > maxCompleted) maxCompleted = row.completed_at;
      }
    } finally {
      db?.close();
    }

    return {
      events,
      cursor: { completedAtWatermark: maxCompleted || null },
      rowsScanned,
      bytesRead: 0,
      badLines: 0,
      rotatedFiles: [],
      coverage: { nullCompleted, rowsScanned },
    };
  },

  normalize(raw, sourceConfig = {}) {
    return normalizeZCode(raw, { timezone: sourceConfig.timezone || 'Asia/Shanghai' });
  },
});
