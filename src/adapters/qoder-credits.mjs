import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defineAdapter, needsParserUpgrade } from './base.mjs';
import { openReadOnlySource, describeBusyFailure, SOURCE_BUSY_TIMEOUT_MS, readSqliteIdentity, sqliteSourceRebuilt } from './sqlite-source.mjs';
import { normalizeEpochMs, toIsoFromMs } from '../time.mjs';

const APP_ID = 'com.qodercn.app.stable';
const OVERLAP_MS = 1000;
const SOURCE_LABEL = 'qoder-credits';
// Bump when normalizeTurn changes which turns or credit values this source
// emits. The cursor used to carry a hard-coded 1 that nothing ever read, so a
// parser change silently kept every historical row on the old shape.
const PARSER_VERSION = 1;
const PARSER_VERSION_FLOOR = 1;

export function defaultQoderCreditsDbPath() {
  if (process.platform === 'win32' && process.env.APPDATA) {
    return path.join(process.env.APPDATA, APP_ID, 'main.sqlite');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', APP_ID, 'main.sqlite');
  }
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(configHome, APP_ID, 'main.sqlite');
}

function projectKeyFromCwd(cwd) {
  if (!cwd) return null;
  return String(cwd)
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || null;
}

function openSource(dbPath) {
  const db = openReadOnlySource(dbPath, { label: SOURCE_LABEL });
  const columns = new Set(db.prepare('PRAGMA table_info(chat_session_messages)').all().map((row) => row.name));
  const required = ['session_id', 'message_id', 'turn_id', 'created_at', 'updated_at', 'turn_credits'];
  const missing = required.filter((column) => !columns.has(column));
  if (missing.length > 0) {
    db.close();
    throw new Error(`chat_session_messages missing columns: ${missing.join(', ')}`);
  }
  const sessionColumns = new Set(db.prepare('PRAGMA table_info(chat_sessions)').all().map((row) => row.name));
  // Attribution is optional. Discovery used to accept a missing/partial
  // chat_sessions table, then every read failed on the join (D133).
  const hasSessions = ['session_id', 'cwd', 'model'].every((column) => sessionColumns.has(column));
  return { db, hasSessions };
}

function turnSql(hasSessions, since) {
  const attribution = hasSessions ? 's.cwd AS cwd, s.model AS sessionModel' : 'NULL AS cwd, NULL AS sessionModel';
  const join = hasSessions ? 'LEFT JOIN chat_sessions s ON s.session_id = m.session_id' : '';
  const where = since === null ? '' : ' AND m.updated_at >= ?';
  return `SELECT m.session_id AS sessionId, m.turn_id AS turnId, m.message_id AS messageId,
                 m.created_at AS createdAt, m.updated_at AS updatedAt, m.turn_credits AS credits,
                 ${attribution}
            FROM chat_session_messages m
            ${join}
           WHERE m.turn_credits IS NOT NULL AND m.turn_id IS NOT NULL${where}
           ORDER BY m.updated_at`;
}

function normalizeTurn(raw) {
  const sessionId = raw.sessionId == null ? null : String(raw.sessionId);
  const turnId = raw.turnId == null ? null : String(raw.turnId);
  const createdAt = normalizeEpochMs(raw.createdAt);
  const credits = Number(raw.credits);
  if (!sessionId || !turnId || !Number.isFinite(createdAt) || createdAt <= 0 || !Number.isFinite(credits) || credits < 0) {
    return null;
  }
  // An out-of-range `created_at` used to throw from `toISOString()` inside the
  // read transaction and abort the whole source (D46). Treat it as an invalid
  // row so the caller can count it instead.
  const tsUtc = toIsoFromMs(createdAt);
  if (tsUtc === null) return null;
  const model = typeof raw.sessionModel === 'string' && raw.sessionModel && raw.sessionModel !== 'auto'
    ? raw.sessionModel
    : null;
  return {
    source: 'qoder',
    event_id: `turn:${sessionId}:${turnId}`,
    session_id: sessionId,
    turn_id: turnId,
    project_key: projectKeyFromCwd(raw.cwd),
    project_path: raw.cwd ?? null,
    model_raw: model,
    model_display: model,
    provider: 'qoder-cn',
    ts_utc: tsUtc,
    credits,
    credit_unit: 'qoder-credit',
    agent_role: 'turn',
    status: 'completed',
    token_quality: 'unknown',
    timing_quality: 'unknown',
    raw_ref: `main.sqlite:chat_session_messages:${raw.messageId ?? turnId}`,
  };
}

export const qoderCreditsAdapter = defineAdapter({
  id: 'qoder-credits',
  creditSource: 'qoder',
  chunked: false,
  label: 'Qoder CN 轮次实扣积分',

  async discover(sourceConfig = {}) {
    const dbPath = sourceConfig.dbPath || defaultQoderCreditsDbPath();
    try {
      const stat = await fs.stat(dbPath);
      if (!stat.isFile()) return { available: false, reason: 'dbPath is not a file', dbPath };
      const { db } = openSource(dbPath);
      db.close();
      return { available: true, dbPath };
    } catch (error) {
      return {
        available: false,
        reason: error?.code === 'ENOENT' ? 'Qoder CN app database not found' : String(error?.message ?? error),
        dbPath,
      };
    }
  },

  async readIncremental(cursor = {}, sourceConfig = {}, discovery = {}) {
    const dbPath = discovery.dbPath || sourceConfig.dbPath || defaultQoderCreditsDbPath();
    const before = readSqliteIdentity(dbPath);
    const { db, hasSessions } = openSource(dbPath);
    try {
      const identity = readSqliteIdentity(dbPath);
      if (identity.file !== before.file) throw new Error('qoder-credits source database changed before read');
      db.exec('BEGIN');
      const previous = Number(cursor?.lastUpdatedAt) || 0;
      const stats = db.prepare('SELECT COUNT(*) AS rowCount, MAX(updated_at) AS maxUpdatedAt FROM chat_session_messages').get();
      const staleParser = needsParserUpgrade(cursor?.parserVersion, PARSER_VERSION, PARSER_VERSION_FLOOR);
      const rebuild = staleParser || sqliteSourceRebuilt(cursor?.sourceIdentity, identity, {
        watermark: previous,
        rowCount: stats.rowCount,
        maxUpdatedAt: stats.maxUpdatedAt ?? 0,
      });
      const since = !rebuild && previous > 0 ? Math.max(0, previous - OVERLAP_MS) : null;
      const rows = since === null
        ? db.prepare(turnSql(hasSessions, null)).all()
        : db.prepare(turnSql(hasSessions, since)).all(since);
      const after = readSqliteIdentity(dbPath);
      if (after.file !== identity.file || after.schemaCookie !== identity.schemaCookie
        || after.changeCounter !== identity.changeCounter || after.size !== identity.size) {
        throw new Error('qoder-credits source database changed during read');
      }
      const validCount = rows.filter((row) => normalizeTurn(row) !== null).length;
      const rowMax = rows.reduce((max, row) => Math.max(max, Number(row.updatedAt) || 0), 0);
      const maxUpdatedAt = rebuild ? rowMax : Math.max(previous, rowMax);
      const result = {
        creditEvents: rows,
        cursor: { lastUpdatedAt: maxUpdatedAt, sourceIdentity: { ...after, rowCount: stats.rowCount }, parserVersion: PARSER_VERSION },
        filesScanned: 1,
        bytesRead: 0,
        badLines: rows.length - validCount,
        rebuild,
        scannedFiles: rebuild ? ['main.sqlite:chat_session_messages'] : undefined,
        coverage: {
          rowsScanned: rows.length,
          turnsProduced: validCount,
          invalidRows: rows.length - validCount,
          incremental: since !== null,
          sourceRebuilt: rebuild,
        },
      };
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw describeBusyFailure(error, { label: SOURCE_LABEL, timeout: SOURCE_BUSY_TIMEOUT_MS });
    } finally {
      db.close();
    }
  },

  normalize(raw) {
    return normalizeTurn(raw);
  },
});
