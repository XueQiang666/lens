import { existsSync } from 'node:fs';

import { defineAdapter, needsParserUpgrade } from './base.mjs';
import { toInt } from './util.mjs';
import { openReadOnlySource, describeBusyFailure, SOURCE_BUSY_TIMEOUT_MS, readSqliteIdentity, sqliteSourceRebuilt } from './sqlite-source.mjs';
import { toIsoFromMs } from '../time.mjs';

const SOURCE_LABEL = 'zcode';
// Bump when normalizeZCode changes which rows or values this source emits: the
// watermark alone cannot notice that, so every existing cursor has to re-read.
// A cursor written before the field existed is assumed to be at 1 — adopting the
// field is not a parser change, so it must not trigger a rescan.
const PARSER_VERSION = 1;
const PARSER_VERSION_FLOOR = 1;

function openReadOnly(dbPath) {
  return openReadOnlySource(dbPath, { label: SOURCE_LABEL });
}

export function normalizeZCode(row, { timezone = 'Asia/Shanghai' } = {}) {
  const completedAt = toInt(row?.completed_at);
  const tsUtc = completedAt !== null ? toIsoFromMs(completedAt) : null;
  const eventId = `${row.logical_request_id}:${toInt(row.attempt_index) ?? 0}`;

  const ttft = toInt(row.time_to_first_token_ms);
  const duration = toInt(row.duration_ms);
  const generationMs = duration !== null && ttft !== null && duration >= ttft ? duration - ttft : null;
  // D60: zcode used to store a bare null on the missing side, which reads the
  // same as "this source never has that column". A zero placeholder plus a
  // `mixed` caliber keeps the row comparable with miaoshou and minimax.
  const rawInput = toInt(row.input_tokens);
  const rawOutput = toInt(row.output_tokens);
  const incomplete = rawInput === null || rawOutput === null;
  const inputTokens = rawInput ?? 0;
  const outputTokens = rawOutput ?? 0;
  const computedTotal = toInt(row.computed_total_tokens);
  const totalTokens = computedTotal ?? inputTokens + outputTokens;
  const outputTps =
    rawOutput !== null && generationMs !== null && generationMs > 0
      ? (rawOutput * 1000) / generationMs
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
    input_tokens: inputTokens,
    cache_read_tokens: toInt(row.cache_read_input_tokens),
    cache_write_tokens: toInt(row.cache_creation_input_tokens),
    output_tokens: outputTokens,
    reasoning_tokens: toInt(row.reasoning_tokens),
    total_tokens: totalTokens,
    token_quality: incomplete ? 'mixed' : 'recorded',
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

// D63: `session` only carries project attribution. Discovery used to verify
// `model_usage` alone, so an upstream that dropped `session` looked healthy and
// then every read failed on the join — forever, because the cursor never moved.
// Attribution is optional; the usage rows are not.
function selectSql(hasSession) {
  return hasSession
    ? 'SELECT m.*, s.project_id AS project_id, s.directory AS directory FROM model_usage m LEFT JOIN session s ON m.session_id = s.id WHERE m.completed_at IS NOT NULL'
    : 'SELECT m.*, NULL AS project_id, NULL AS directory FROM model_usage m WHERE m.completed_at IS NOT NULL';
}

function hasSessionTable(db) {
  if (!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session'").get()) return false;
  const columns = new Set(db.prepare('PRAGMA table_info(session)').all().map((row) => row.name));
  // The table existing is not enough: the join needs all three columns (D133).
  return ['id', 'project_id', 'directory'].every((column) => columns.has(column));
}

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
      const hasSession = hasSessionTable(db);
      const count = db.prepare('SELECT COUNT(*) AS c FROM model_usage').get().c;
      // D17-1: a source-db identity (file change counter + schema cookie) lets
      // readIncremental detect an external rebuild and reset the watermark.
      const identity = readSqliteIdentity(dbPath);
      return {
        available: true,
        dbPath,
        count,
        hasSession,
        changeCounter: identity?.changeCounter ?? null,
        schemaCookie: identity?.schemaCookie ?? null,
        files: [],
        // D63: degraded, not unavailable — rows still flow, attribution is gone.
        errors: hasSession ? [] : [{ reason: 'session table missing: project attribution is unavailable', table: 'session' }],
      };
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
      const before = readSqliteIdentity(dbPath);
      db = openReadOnly(dbPath);
      const identity = readSqliteIdentity(dbPath);
      if (identity.file !== before.file) throw new Error('zcode source database changed before read');
      db.exec('BEGIN');
      nullCompleted = db.prepare('SELECT COUNT(*) AS c FROM model_usage WHERE completed_at IS NULL').get().c;

      // D17-1: if the source db was rebuilt externally (change counter moved
      // backwards or schema cookie changed), the old watermark is meaningless —
      // reset it and re-read from zero. zcode is a single-file source whose
      // entire history lives in this db, so a rebuild legitimately replaces ALL
      // prior zcode rows: scannedFiles=['model_usage'] scopes the purge to the
      // zcode raw_ref prefix (model_usage:<id>), and the re-read re-emits the
      // new db's full content. UNIQUE(source,event_id) dedups any overlap.
      const stats = db.prepare('SELECT COUNT(*) AS rowCount, MAX(completed_at) AS maxCompletedAt FROM model_usage').get();
      const prevIdentity = cursor?.sourceIdentity ?? null;
      // A parser upgrade and an external rebuild both invalidate the watermark,
      // so they share one branch. The version gate is what catches a change in
      // how rows are normalized — identity cannot see that.
      const staleParser = needsParserUpgrade(cursor?.parserVersion, PARSER_VERSION, PARSER_VERSION_FLOOR);
      if (staleParser || sqliteSourceRebuilt(prevIdentity, identity, {
        watermark,
        rowCount: stats.rowCount,
        maxUpdatedAt: stats.maxCompletedAt ?? 0,
      })) {
        sourceRebuilt = true;
        watermark = null;
        maxCompleted = 0;
      }

      // >= watermark re-reads the boundary millisecond; (source, event_id) uniqueness dedups it.
      // D63: the join is chosen from the live schema, not from discovery, so a
      // table that disappears between discover and read degrades instead of throwing.
      const base = selectSql(hasSessionTable(db));
      const sql = watermark !== null ? `${base} AND m.completed_at >= ? ORDER BY m.completed_at ASC, m.id ASC` : `${base} ORDER BY m.completed_at ASC, m.id ASC`;
      const rows = watermark !== null ? db.prepare(sql).all(watermark) : db.prepare(sql).all();
      rowsScanned = rows.length;
      for (const row of rows) {
        events.push(row);
        if (row.completed_at > maxCompleted) maxCompleted = row.completed_at;
      }
      const after = readSqliteIdentity(dbPath);
      if (after.file !== identity.file || after.schemaCookie !== identity.schemaCookie
        || after.changeCounter !== identity.changeCounter || after.size !== identity.size) {
        throw new Error('zcode source database changed during read');
      }
      const result = {
        events,
        cursor: {
          completedAtWatermark: maxCompleted || null,
          sourceIdentity: { ...after, rowCount: stats.rowCount },
          // Written directly, not through nextUpgradeVersion: this read is one
          // transaction, so there is no partial state to carry the old version
          // forward — a failure throws and no cursor is written at all.
          parserVersion: PARSER_VERSION,
        },
        rowsScanned,
        bytesRead: 0,
        badLines: 0,
        rotatedFiles: [],
        rebuild: sourceRebuilt,
        scannedFiles: sourceRebuilt ? ['model_usage'] : undefined,
        coverage: { nullCompleted, rowsScanned, sourceRebuilt },
      };
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db?.isTransaction) db.exec('ROLLBACK');
      throw describeBusyFailure(error, { label: SOURCE_LABEL, timeout: SOURCE_BUSY_TIMEOUT_MS });
    } finally {
      db?.close();
    }
  },

  normalize(raw, sourceConfig = {}) {
    return normalizeZCode(raw, { timezone: sourceConfig.timezone || 'Asia/Shanghai' });
  },
});
