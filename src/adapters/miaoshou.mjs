import { promises as fs } from 'node:fs';
import { openSync, readSync, closeSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { defineAdapter } from './base.mjs';
import { openReadOnlySource, describeBusyFailure, SOURCE_BUSY_TIMEOUT_MS } from './sqlite-source.mjs';

const SOURCE = 'miaoshou';
const PARSER_VERSION = 1;
const OVERLAP_MS = 1000;
const DB_NAME_RE = /^conversation-.*\.db$/i;

export function defaultMiaoshouDbDir() {
  if (process.platform === 'win32' && process.env.APPDATA) {
    return path.join(process.env.APPDATA, 'catpaw-moon', 'conversation-appserver-v3');
  }
  return null;
}

function toToken(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.trunc(num) : null;
}

function toIso(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? new Date(num).toISOString() : null;
}

function projectKeyFromPath(value) {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.replace(/[\\/]+$/, '');
  if (!trimmed) return null;
  return trimmed.replace(/\\/g, '-').replace(/\//g, '-').replace(/:/g, '-');
}

function sourceIdentity(dbPath) {
  let fd;
  try {
    fd = openSync(dbPath, 'r');
    const header = Buffer.alloc(100);
    const read = readSync(fd, header, 0, header.length, 0);
    if (read < 100) return null;
    return {
      // Offset 24 is the file change counter, offset 40 the schema cookie and
      // offset 96 the SQLITE_VERSION_NUMBER of whoever wrote the file; reading
      // 96 here made every writer upgrade look like a schema change (D47).
      changeCounter: header.readUInt32BE(24),
      schemaCookie: header.readUInt32BE(40),
      head: header.toString('base64'),
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function openSource(dbPath) {
  // D58: miaoshou already waited 2000ms; it now shares the one source timeout
  // so all three upstream SQLite sources behave the same under an editor lock.
  const db = openReadOnlySource(dbPath, { label: SOURCE });
  try {
    const required = {
      chat_messages: ['conversation_id', 'seq', 'message_id', 'updated_at_ms', 'payload'],
      chat_conversations: ['conversation_id', 'workspace_id', 'parent_conversation_id'],
    };
    for (const [table, columns] of Object.entries(required)) {
      const present = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name));
      const missing = columns.filter((column) => !present.has(column));
      if (missing.length > 0) throw new Error(`${table} missing columns: ${missing.join(', ')}`);
    }
    return db;
  } catch (error) {
    db.close();
    throw describeBusyFailure(error, { label: SOURCE, timeout: SOURCE_BUSY_TIMEOUT_MS });
  }
}

function redactFailureText(value) {
  return String(value)
    .replace(/\bBearer\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n,;]+)/gi, 'Bearer [redacted]')
    .replace(/(["']?(?:authorization|token|password|secret|api[_-]?key)["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;]+)/gi,
      (_match, prefix, value) => {
        const quote = value[0] === '"' || value[0] === "'" ? value[0] : '';
        return `${prefix}${quote}[redacted]${quote}`;
      })
    .replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1[redacted]@')
    .replace(/([?&](?:authorization|token|password|secret|api[_-]?key)=)([^&#\s]+)/gi, '$1[redacted]')
    .slice(0, 300);
}

const failureFileKeys = new WeakMap();

function safeFailure(file, stage, error) {
  const reason = redactFailureText(error?.message ?? error ?? 'unknown error');
  const failure = { file: file == null ? null : redactFailureText(file), stage, reason };
  if (file != null) failureFileKeys.set(failure, file);
  return failure;
}

async function walkDatabases(rootDir) {
  let entries;
  try {
    entries = await fs.readdir(rootDir, { withFileTypes: true });
  } catch (error) {
    return { files: [], databases: 0, errors: [safeFailure(null, 'discover', error)] };
  }
  const files = [];
  const errors = [];
  let databases = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !DB_NAME_RE.test(entry.name)) continue;
    databases += 1;
    const dbPath = path.join(rootDir, entry.name);
    try {
      const stat = await fs.stat(dbPath);
      const identity = sourceIdentity(dbPath);
      const db = openSource(dbPath);
      db.close();
      files.push({
        path: dbPath,
        relPath: entry.name,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
        identity: `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`,
        changeCounter: identity?.changeCounter ?? null,
        schemaCookie: identity?.schemaCookie ?? null,
      });
    } catch (error) {
      errors.push(safeFailure(entry.name, 'discover', error));
    }
  }
  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return { files, databases, errors };
}

function workspaceMap(db) {
  const hasTable = db.prepare("SELECT name FROM sqlite_master WHERE type = ? AND name = ?").get('table', 'client_v3_dir_workspaces');
  if (!hasTable) return new Map();
  const map = new Map();
  for (const row of db.prepare('SELECT native_id, body FROM client_v3_dir_workspaces').all()) {
    try {
      const cwd = JSON.parse(row.body)?.value?.cwd;
      if (typeof cwd === 'string' && cwd) map.set(row.native_id, cwd);
    } catch {
      // A malformed directory entry only leaves its workspace unassigned.
    }
  }
  return map;
}

export function parseMiaoshouPayload(payload, context = {}) {
  const events = [];
  const starts = new Map();
  let badEvents = 0;
  let startedCount = 0;
  let completedCount = 0;

  for (const block of Array.isArray(payload?.blocks) ? payload.blocks : []) {
    const modelEvents = block?.value?.v2ModelEvents?.events;
    if (!Array.isArray(modelEvents)) continue;
    for (const event of modelEvents) {
      if (event?.eventType === 'conversation.model_request.started') {
        starts.set(event.eventId, event);
        startedCount += 1;
        continue;
      }
      if (event?.eventType !== 'conversation.model_request.completed') continue;
      completedCount += 1;
      const data = event.payload;
      const usage = data?.model_usage;
      // D60: a completed request that only recorded one side of the usage is
      // still a request that happened and cost input tokens. Dropping it zeroed
      // real spend; keeping it with a zero on the missing side plus `incomplete`
      // lets `token_quality` say "mixed" downstream. Only a record with neither
      // side is unreadable.
      const input = toToken(usage?.input_tokens);
      const output = toToken(usage?.output_tokens);
      if (input === null && output === null) {
        badEvents += 1;
        continue;
      }
      const incomplete = input === null || output === null;
      const cacheRead = toToken(usage.cache_read_input_tokens) ?? 0;
      const cacheWrite = toToken(usage.cache_creation_input_tokens) ?? 0;
      const start = starts.get(data.model_request_start_id);
      const startedAt = Number(start?.occurredAt);
      const endedAt = Number(event.occurredAt);
      const durationMs = Number.isFinite(startedAt) && Number.isFinite(endedAt) && endedAt >= startedAt
        ? endedAt - startedAt
        : null;
      events.push({
        eventId: typeof event.eventId === 'string' && event.eventId ? event.eventId : null,
        startId: typeof data.model_request_start_id === 'string' && data.model_request_start_id ? data.model_request_start_id : null,
        conversationId: context.conversationId ?? data.conversationId ?? null,
        messageId: context.messageId ?? data.messageId ?? null,
        seq: context.seq ?? null,
        relPath: context.relPath ?? null,
        cwd: context.cwd ?? null,
        parentConversationId: context.parentConversationId ?? null,
        model: typeof data.model === 'string' && data.model ? data.model : null,
        provider: typeof data.provider === 'string' && data.provider ? data.provider : null,
        endedAt: toIso(endedAt),
        durationMs,
        input: (input ?? 0) + cacheRead + cacheWrite,
        cacheRead,
        cacheWrite,
        output: output ?? 0,
        reasoning: toToken(usage.reasoning_tokens),
        isError: data.is_error === true,
        incomplete,
      });
    }
  }

  return { events, badEvents, startedCount, completedCount };
}

export function normalizeMiaoshou(raw) {
  const sessionId = raw.conversationId ?? null;
  const eventId = raw.eventId || `${sessionId ?? 'session'}:${raw.messageId ?? 'message'}:${raw.seq ?? 0}`;
  return {
    source: SOURCE,
    event_id: eventId,
    session_id: sessionId,
    project_key: projectKeyFromPath(raw.cwd),
    project_path: raw.cwd ?? null,
    agent_role: raw.parentConversationId ? 'subagent' : 'main',
    model_raw: raw.model ?? null,
    model_display: raw.model ?? null,
    provider: raw.provider ?? 'meituan',
    ts_utc: raw.endedAt ?? null,
    input_tokens: raw.input,
    cache_read_tokens: raw.cacheRead,
    cache_write_tokens: raw.cacheWrite,
    output_tokens: raw.output,
    reasoning_tokens: raw.reasoning,
    text_output_tokens: null,
    think_output_tokens: null,
    total_tokens: raw.input + raw.output,
    // D60: one side missing means the number is partly measured and partly a
    // zero placeholder, which is exactly what `mixed` means in CONTEXT.md.
    token_quality: raw.incomplete ? 'mixed' : 'recorded',
    ttft_ms: null,
    text_ttft_ms: null,
    think_ttft_ms: null,
    sse_connect_ms: null,
    duration_ms: raw.durationMs,
    generation_ms: null,
    output_tps: null,
    timing_quality: raw.durationMs === null ? 'unknown' : 'exact',
    credits: null,
    credit_unit: null,
    status: raw.isError ? 'error' : 'completed',
    stop_reason: null,
    raw_ref: `${raw.relPath ?? 'conversation.db'}:${eventId}`,
  };
}

export const miaoshouAdapter = defineAdapter({
  id: SOURCE,
  chunked: false,
  label: '美团妙手',

  async discover(sourceConfig = {}) {
    const dbDir = sourceConfig.dbDir || defaultMiaoshouDbDir();
    if (!dbDir) return { available: false, reason: 'dbDir not configured', files: [] };
    const { files, databases, errors } = await walkDatabases(dbDir);
    const outcome = files.length === 0 ? (errors.length ? 'unavailable' : 'empty') : (errors.length ? 'partial' : 'complete');
    return {
      available: files.length > 0,
      reason: files.length > 0 ? null : (errors[0]?.reason ?? 'no conversation databases found'),
      dbDir,
      files,
      errors,
      coverage: { databases, outcome, failedDatabases: errors.length, errors },
    };
  },

  async readIncremental(cursor = {}, sourceConfig = {}, discovery = {}) {
    let files = discovery.files;
    const errors = [...(discovery.errors ?? [])];
    if (!files) {
      const dbDir = sourceConfig.dbDir || defaultMiaoshouDbDir();
      const walked = dbDir ? await walkDatabases(dbDir) : { files: [], databases: 0, errors: [] };
      files = walked.files;
      errors.push(...walked.errors);
    }
    const databases = Number.isInteger(discovery.databases) ? discovery.databases : files.length + errors.length;
    const prevFiles = cursor?.files ?? {};
    const staleParser = cursor?.parserVersion !== undefined && cursor.parserVersion !== PARSER_VERSION;
    const nextFiles = {};
    const states = [];
    for (const file of files) {
      try {
        const stat = await fs.stat(file.path);
        const identity = sourceIdentity(file.path);
        const probe = openSource(file.path);
        let stats;
        try {
          stats = probe.prepare('SELECT COUNT(*) AS rowCount, MAX(updated_at_ms) AS maxUpdatedAt FROM chat_messages').get();
        } finally {
          probe.close();
        }
        const current = { ...file, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, identity: `${stat.dev}:${stat.ino}:${stat.birthtimeMs}` };
        const prev = prevFiles[file.relPath];
        const reset = prev && (
          prev.identity !== current.identity
          || (prev.changeCounter !== null && prev.changeCounter !== undefined && identity?.changeCounter < prev.changeCounter)
          || (prev.schemaCookie !== null && prev.schemaCookie !== undefined && identity?.schemaCookie !== prev.schemaCookie)
          || (Number(prev.rowCount) > 0 && Number(stats.rowCount) < Number(prev.rowCount))
          || (Number(prev.watermark) > 0 && Number(stats.maxUpdatedAt) < Number(prev.watermark))
        );
        states.push({ file: current, prev, identity, stats, reset: Boolean(reset) });
      } catch (error) {
        errors.push(safeFailure(file.relPath, 'probe', error));
        if (prevFiles[file.relPath]) nextFiles[file.relPath] = { ...prevFiles[file.relPath] };
      }
    }
    const rebuild = staleParser || states.some((state) => state.reset);
    const events = [];
    const scannedFiles = [];
    const rotatedFiles = [];
    const seen = new Set();
    let badLines = 0;
    let rowsScanned = 0;
    let startedEvents = 0;
    let completedEvents = 0;
    let duplicateEvents = 0;

    for (const { file, prev, identity, stats, reset } of states) {
      let db;
      try {
        db = openSource(file.path);
        const conversations = new Map(db.prepare('SELECT conversation_id, workspace_id, parent_conversation_id FROM chat_conversations').all()
          .map((row) => [row.conversation_id, row]));
        const workspaces = workspaceMap(db);
        const previousWatermark = Number(prev?.watermark) || 0;
        const since = !rebuild && previousWatermark > 0 ? Math.max(0, previousWatermark - OVERLAP_MS) : null;
        const rows = since === null
          ? db.prepare(`SELECT conversation_id, seq, message_id, updated_at_ms, payload FROM chat_messages
                        WHERE payload LIKE '%conversation.model_request.completed%'
                        ORDER BY updated_at_ms, conversation_id, seq`).all()
          : db.prepare(`SELECT conversation_id, seq, message_id, updated_at_ms, payload FROM chat_messages
                        WHERE updated_at_ms >= ? AND payload LIKE '%conversation.model_request.completed%'
                        ORDER BY updated_at_ms, conversation_id, seq`).all(since);
        rowsScanned += rows.length;
        let watermark = previousWatermark;
        for (const row of rows) {
          watermark = Math.max(watermark, Number(row.updated_at_ms) || 0);
          let payload;
          try {
            payload = JSON.parse(row.payload);
          } catch {
            badLines += 1;
            continue;
          }
          const conversation = conversations.get(row.conversation_id);
          const parsed = parseMiaoshouPayload(payload, {
            conversationId: row.conversation_id,
            messageId: row.message_id,
            seq: row.seq,
            relPath: file.relPath,
            cwd: workspaces.get(conversation?.workspace_id) ?? null,
            parentConversationId: conversation?.parent_conversation_id ?? null,
          });
          badLines += parsed.badEvents;
          startedEvents += parsed.startedCount;
          completedEvents += parsed.completedCount;
          for (const event of parsed.events) {
            const key = event.eventId || `${event.conversationId}:${event.messageId}:${event.seq}`;
            if (seen.has(key)) {
              duplicateEvents += 1;
              continue;
            }
            seen.add(key);
            events.push(event);
          }
        }
        nextFiles[file.relPath] = {
          watermark,
          rowCount: Number(stats.rowCount) || 0,
          changeCounter: identity?.changeCounter ?? null,
          schemaCookie: identity?.schemaCookie ?? null,
          identity: file.identity,
        };
        scannedFiles.push(file.relPath);
        if (reset || staleParser) rotatedFiles.push(file.relPath);
      } catch (error) {
        errors.push(safeFailure(file.relPath, 'read', error));
        if (prevFiles[file.relPath]) nextFiles[file.relPath] = { ...prevFiles[file.relPath] };
      } finally {
        db?.close();
      }
    }

    for (const error of errors) {
      const fileKey = failureFileKeys.get(error) ?? error.file;
      if (fileKey && prevFiles[fileKey] && !Object.hasOwn(nextFiles, fileKey)) {
        nextFiles[fileKey] = { ...prevFiles[fileKey] };
      }
    }
    const outcome = databases === 0 ? (errors.length ? 'unavailable' : 'empty')
      : scannedFiles.length === 0 ? 'unavailable'
        : errors.length ? 'partial' : 'complete';
    return {
      events,
      errors,
      cursor: { files: nextFiles, parserVersion: PARSER_VERSION },
      filesScanned: scannedFiles.length,
      bytesRead: 0,
      badLines,
      rotatedFiles,
      rebuild,
      scannedFiles,
      coverage: {
        databases,
        databasesScanned: scannedFiles.length,
        failedDatabases: errors.length,
        errors,
        outcome,
        complete: outcome === 'complete',
        rowsScanned,
        startedEvents,
        completedEvents,
        requestsProduced: events.length,
        invalidEvents: badLines,
        duplicateEvents,
        rebuiltDatabases: rebuild ? scannedFiles.length : 0,
      },
    };
  },

  normalize(raw) {
    return normalizeMiaoshou(raw);
  },
});
