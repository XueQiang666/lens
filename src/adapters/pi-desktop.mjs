// Pi Desktop adapter.
//
// Source layout (`~/.pi-desktop/pi.sqlite`): the app's own SQLite database.
// `turns` has one row per conversation turn; `usage_json` holds the per-request
// breakdown:
//   {"inputTokens":69149,"outputTokens":17246,"cacheReadTokens":1556224,
//    "cacheWriteTokens":0,"reasoningTokens":0,"totalTokens":1572619,
//    "costStatus":"unknown",
//    "operations":[{"operationId":"…","providerId":"…","modelId":"…",
//      "inputTokens":7244,"outputTokens":342,"cacheReadTokens":0,
//      "cacheWriteTokens":0,"reasoningTokens":189,"totalTokens":7586,
//      "usageOrigin":"pi","costStatus":"unknown"}, …]}
//
// One model request is one element of `operations`, so each operation becomes
// a usage event keyed by `operationId`. A terminal turn without `operations`
// (older builds, malformed JSON, or an error row that only filled the summary
// columns) falls back to one event for the whole turn. Turns with no recorded
// tokens (e.g. an aborted turn) are skipped instead of inventing a zero row.
// Turns still running (`ended_at IS NULL`) are left for the next tick.
//
// Caliber: `inputTokens` EXCLUDES cache — verified on live rows:
//   totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens
// lens treats cache as part of the prompt, so the stored input is
// `input + cacheRead + cacheWrite` and the cached parts stay visible in their
// own columns (same normalization as stepcode/minimax/pi). `reasoningTokens`
// is a subset of output and is not added again. `costStatus` is `unknown`, so
// credits stay null; the pricing engine handles cost from the model name.
//
// Timing: `turns.started_at` / `ended_at` are turn-level millisecond stamps.
// A single-operation turn gets its measured duration (`timing_quality=exact`);
// a multi-operation turn has no per-request timestamps, so each operation
// carries the turn end as an approximate timestamp (`timing_quality=approx`)
// and no duration is attributed to it.
//
// Project dimension: `sessions.project_id -> projects.path` gives the workspace
// path when both tables exist; missing attribution tables degrade the source
// (discovery reports it) without dropping usage rows.
//
// Privacy: only ids, model/provider names, token counts, status and timestamps
// are read. `messages`, prompts and tool output are never selected.

import { existsSync } from 'node:fs';

import { defineAdapter, needsParserUpgrade } from './base.mjs';
import { toToken } from './util.mjs';
import { openReadOnlySource, describeBusyFailure, SOURCE_BUSY_TIMEOUT_MS, readSqliteIdentity, sqliteSourceRebuilt } from './sqlite-source.mjs';
import { projectKeyFromPath } from '../report/project-key.mjs';
import { toIsoFromMs } from '../time.mjs';

const SOURCE = 'pi-desktop';
const SOURCE_LABEL = 'pi-desktop';
const PARSER_VERSION = 1;
const PARSER_VERSION_FLOOR = 1;

function openReadOnly(dbPath) {
  return openReadOnlySource(dbPath, { label: SOURCE_LABEL });
}

function statusOf(status) {
  if (!status) return 'unknown';
  const value = String(status).toLowerCase();
  if (['error', 'failed', 'failure'].includes(value)) return 'error';
  if (['aborted', 'cancelled', 'canceled'].includes(value)) return 'cancelled';
  if (['interrupt', 'interrupted'].includes(value)) return 'interrupt';
  if (['completed', 'complete', 'success', 'succeeded', 'ok'].includes(value)) return 'completed';
  if (value === 'content_filter') return 'content_filter';
  return 'unknown';
}

function columnsOf(db, table) {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name));
  } catch {
    return new Set();
  }
}

// D63-style degradation: project attribution is optional, the usage rows are not.
function hasProjectJoin(db) {
  const session = columnsOf(db, 'sessions');
  const project = columnsOf(db, 'projects');
  return ['id', 'project_id'].every((column) => session.has(column))
    && ['id', 'path'].every((column) => project.has(column));
}

function selectSql(hasProject) {
  return hasProject
    ? 'SELECT t.*, s.project_id AS project_id, p.path AS project_path FROM turns t LEFT JOIN sessions s ON s.id = t.session_id LEFT JOIN projects p ON p.id = s.project_id'
    : 'SELECT t.*, NULL AS project_id, NULL AS project_path FROM turns t';
}

function parseUsageJson(value) {
  if (value === null || value === undefined || value === '') return { usage: null, bad: 0 };
  try {
    const parsed = JSON.parse(value);
    return { usage: parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null, bad: 0 };
  } catch {
    return { usage: null, bad: 1 };
  }
}

// Pure: turn one `turns` row into zero or more request events.
export function expandPiDesktopTurn(row) {
  const endedAt = toToken(row?.ended_at);
  const startedAt = toToken(row?.started_at);
  const events = [];
  if (endedAt === null) return { events, bad: 0, skipped: 1 };
  const status = statusOf(row?.status);
  const stopReason = row?.error_code ? String(row.error_code) : null;
  const durationMs = startedAt !== null && endedAt >= startedAt ? endedAt - startedAt : null;
  const timingQuality = durationMs === null ? 'unknown' : 'exact';
  const base = {
    sessionId: row?.session_id ?? null,
    cwd: row?.project_path ?? null,
    turnId: row?.id ?? null,
    endedAt,
    status,
    stopReason,
  };
  const { usage, bad } = parseUsageJson(row?.usage_json);
  const operations = Array.isArray(usage?.operations) ? usage.operations : [];

  if (operations.length > 0) {
    const multi = operations.length > 1;
    operations.forEach((operation, index) => {
      const rawInput = toToken(operation?.inputTokens);
      const rawOutput = toToken(operation?.outputTokens);
      if (rawInput === null && rawOutput === null) return;
      events.push({
        ...base,
        eventKind: 'operation',
        eventId: typeof operation?.operationId === 'string' && operation.operationId ? operation.operationId : null,
        operationIndex: index,
        model: operation?.modelId ?? row?.model_id ?? null,
        provider: operation?.providerId ?? row?.provider_id ?? null,
        input: rawInput ?? 0,
        cacheRead: toToken(operation?.cacheReadTokens) ?? 0,
        cacheWrite: toToken(operation?.cacheWriteTokens) ?? 0,
        output: rawOutput ?? 0,
        reasoning: toToken(operation?.reasoningTokens),
        incomplete: rawInput === null || rawOutput === null,
        durationMs: multi ? null : durationMs,
        timingQuality: multi ? 'approx' : timingQuality,
      });
    });
    return { events, bad, skipped: 0 };
  }

  const aggregate = usage ?? {};
  const rawInput = toToken(aggregate.inputTokens ?? row?.input_tokens);
  const rawOutput = toToken(aggregate.outputTokens ?? row?.output_tokens);
  const cacheRead = toToken(aggregate.cacheReadTokens) ?? 0;
  const cacheWrite = toToken(aggregate.cacheWriteTokens) ?? 0;
  if (rawInput === null && rawOutput === null) return { events, bad, skipped: 1 };
  if ((rawInput ?? 0) + (rawOutput ?? 0) + cacheRead + cacheWrite === 0) return { events, bad, skipped: 1 };

  events.push({
    ...base,
    eventKind: 'turn',
    eventId: typeof row?.id === 'string' && row.id ? row.id : null,
    operationIndex: 0,
    model: row?.model_id ?? null,
    provider: row?.provider_id ?? null,
    input: rawInput ?? 0,
    cacheRead,
    cacheWrite,
    output: rawOutput ?? 0,
    reasoning: toToken(aggregate.reasoningTokens),
    incomplete: rawInput === null || rawOutput === null,
    durationMs,
    timingQuality,
  });
  return { events, bad, skipped: 0 };
}

function rawRefOf(raw) {
  const turn = raw.turnId ?? 'turn';
  if (raw.eventKind === 'turn') return `turns:${turn}:turn`;
  const suffix = raw.eventId ?? `op${raw.operationIndex ?? 0}`;
  return `turns:${turn}:${suffix}`;
}

export function normalizePiDesktop(raw) {
  const inputTokens = raw.input + raw.cacheRead + raw.cacheWrite;
  const fallbackId = `${raw.turnId ?? 'turn'}:${raw.eventKind === 'turn' ? 'turn' : (raw.eventId ?? `op${raw.operationIndex ?? 0}`)}`;
  return {
    source: SOURCE,
    event_id: raw.eventId || fallbackId,
    session_id: raw.sessionId ?? null,
    turn_id: raw.turnId ?? null,
    project_key: projectKeyFromPath(raw.cwd),
    project_path: raw.cwd ?? null,
    agent_role: null,
    model_raw: raw.model ?? null,
    model_display: raw.model ?? null,
    provider: raw.provider ?? null,
    ts_utc: toIsoFromMs(raw.endedAt),
    input_tokens: inputTokens,
    cache_read_tokens: raw.cacheRead,
    cache_write_tokens: raw.cacheWrite,
    output_tokens: raw.output,
    reasoning_tokens: raw.reasoning ?? null,
    text_output_tokens: null,
    think_output_tokens: null,
    total_tokens: inputTokens + raw.output,
    token_quality: raw.incomplete ? 'mixed' : 'recorded',
    ttft_ms: null,
    text_ttft_ms: null,
    think_ttft_ms: null,
    sse_connect_ms: null,
    duration_ms: raw.durationMs ?? null,
    generation_ms: null,
    output_tps: null,
    timing_quality: raw.timingQuality ?? 'unknown',
    credits: null,
    credit_unit: null,
    status: raw.status ?? 'unknown',
    stop_reason: raw.stopReason ?? null,
    raw_ref: rawRefOf(raw),
  };
}

export const piDesktopAdapter = defineAdapter({
  id: SOURCE,
  chunked: false, // 整库水位读取，一行 turn 的 operations 原子落盘
  label: 'Pi Desktop',

  async discover(sourceConfig = {}) {
    const dbPath = sourceConfig.dbPath;
    if (!dbPath || !existsSync(dbPath)) {
      return { available: false, reason: 'dbPath not found', dbPath, files: [] };
    }
    let db;
    try {
      db = openReadOnly(dbPath);
      const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'turns'").get();
      if (!table) return { available: false, reason: 'turns table missing', dbPath, files: [] };
      const columns = columnsOf(db, 'turns');
      const required = ['id', 'session_id', 'input_tokens', 'output_tokens', 'usage_json', 'started_at', 'ended_at'];
      const missing = required.filter((column) => !columns.has(column));
      if (missing.length > 0) {
        return { available: false, reason: `turns missing columns: ${missing.join(', ')}`, dbPath, files: [] };
      }
      const hasProject = hasProjectJoin(db);
      const count = db.prepare('SELECT COUNT(*) AS c FROM turns').get().c;
      const identity = readSqliteIdentity(dbPath);
      return {
        available: true,
        dbPath,
        count,
        hasProject,
        changeCounter: identity?.changeCounter ?? null,
        schemaCookie: identity?.schemaCookie ?? null,
        files: [],
        errors: hasProject ? [] : [{ reason: 'sessions/projects tables missing: project attribution is unavailable', table: 'projects' }],
      };
    } finally {
      db?.close();
    }
  },

  async readIncremental(cursor = {}, sourceConfig = {}, discovery = {}) {
    const dbPath = sourceConfig.dbPath;
    let watermark = cursor?.endedAtWatermark ?? null;
    const events = [];
    let rowsScanned = 0;
    let nullEnded = 0;
    let emptyTurns = 0;
    let badLines = 0;
    let maxEnded = watermark ?? 0;
    let sourceRebuilt = false;

    let db;
    try {
      const before = readSqliteIdentity(dbPath);
      db = openReadOnly(dbPath);
      const identity = readSqliteIdentity(dbPath);
      if (identity.file !== before.file) throw new Error('pi-desktop source database changed before read');
      db.exec('BEGIN');
      const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'turns'").get();
      if (!table) throw new Error('turns table missing');
      nullEnded = db.prepare('SELECT COUNT(*) AS c FROM turns WHERE ended_at IS NULL').get().c;
      const stats = db.prepare('SELECT COUNT(*) AS rowCount, MAX(ended_at) AS maxEndedAt FROM turns WHERE ended_at IS NOT NULL').get();
      const prevIdentity = cursor?.sourceIdentity ?? null;
      const staleParser = needsParserUpgrade(cursor?.parserVersion, PARSER_VERSION, PARSER_VERSION_FLOOR);
      if (staleParser || sqliteSourceRebuilt(prevIdentity, identity, {
        watermark,
        rowCount: stats.rowCount,
        maxUpdatedAt: stats.maxEndedAt ?? 0,
      })) {
        sourceRebuilt = true;
        watermark = null;
        maxEnded = 0;
      }

      // >= watermark re-reads the boundary millisecond; (source, event_id) uniqueness dedups it.
      const base = selectSql(hasProjectJoin(db));
      const where = ' WHERE t.ended_at IS NOT NULL';
      const order = ' ORDER BY t.ended_at ASC, t.id ASC';
      const sql = watermark !== null
        ? `${base}${where} AND t.ended_at >= ?${order}`
        : `${base}${where}${order}`;
      const rows = watermark !== null ? db.prepare(sql).all(watermark) : db.prepare(sql).all();
      rowsScanned = rows.length;
      for (const row of rows) {
        const endedAt = toToken(row.ended_at);
        if (endedAt !== null && endedAt > maxEnded) maxEnded = endedAt;
        const expanded = expandPiDesktopTurn(row);
        badLines += expanded.bad;
        emptyTurns += expanded.skipped;
        for (const event of expanded.events) events.push(event);
      }
      const after = readSqliteIdentity(dbPath);
      if (after.file !== identity.file || after.schemaCookie !== identity.schemaCookie
        || after.changeCounter !== identity.changeCounter || after.size !== identity.size) {
        throw new Error('pi-desktop source database changed during read');
      }
      const result = {
        events,
        cursor: {
          endedAtWatermark: maxEnded || null,
          sourceIdentity: { ...after, rowCount: stats.rowCount },
          parserVersion: PARSER_VERSION,
        },
        rowsScanned,
        bytesRead: 0,
        badLines,
        rotatedFiles: [],
        rebuild: sourceRebuilt,
        scannedFiles: sourceRebuilt ? ['turns'] : undefined,
        coverage: {
          turns: stats.rowCount,
          nullEnded,
          rowsScanned,
          requestsProduced: events.length,
          emptyTurns,
          invalidUsage: badLines,
          sourceRebuilt,
        },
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

  normalize(raw) {
    return normalizePiDesktop(raw);
  },
});
