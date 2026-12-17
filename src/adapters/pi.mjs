// Pi coding agent adapter.
//
// Source layout (`~/.pi/agent/sessions`):
//   --<encoded-cwd>--/<timestamp>_<sessionId>.jsonl
//
// A session file is a JSONL tree: the first record is the session header
// (`type: "session"` with `version`, `id`, `cwd`), every later entry carries
// `id` / `parentId` and an ISO `timestamp` written at completion. Model usage
// lands on four entry shapes:
//   - `type: "message"`, `message.role: "assistant"` with `message.usage`
//     (one response per assistant message; `message.responseId` is the key)
//   - `type: "usage"` records (extension operations such as `cache_warm`)
//   - `type: "compaction"` / `type: "branch_summary"` with an optional `usage`
//     for the summary request
//   - `type: "message"`, `message.role: "toolResult"` with an optional nested
//     `usage` when the tool performed model work
//
// Caliber: `input` EXCLUDES cache — Pi writes
//   totalTokens = input + output + cacheRead + cacheWrite
// lens treats cache as part of the prompt, so the stored input is
// `input + cacheRead + cacheWrite` and the cached parts stay visible in their
// own columns (same normalization as stepcode/minimax). `reasoning` is already
// a subset of `output` and is kept visible without being added again. `cost`
// is the client's own estimate, not a recorded charge, so credits stay null.
//
// Timing: the entry timestamp is written at completion and the nested message
// timestamp is request start; there is no duration or first-token marker, so
// timing stays `unknown` rather than approximated.
//
// Privacy: the same JSONL holds full prompts, thinking and tool output. Only
// ids, model, provider, usage, stop reason and timestamps are read here; no
// content leaves this module.

import path from 'node:path';

import { defineAdapter, needsParserUpgrade, nextUpgradeVersion } from './base.mjs';
import { toToken } from './util.mjs';
import { walkFiles } from './walk.mjs';
import { scanLineFiles } from './file-incremental/scan-line-files.mjs';
import { projectKeyFromPath } from '../report/project-key.mjs';
import { normalizeEpochMs, toIsoFromMs } from '../time.mjs';

const SOURCE = 'pi';

const PARSER_VERSION = 1;

export function sessionIdFromFileName(name) {
  if (typeof name !== 'string') return null;
  const uuid = /_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(name);
  return uuid ? uuid[1].toLowerCase() : null;
}

async function walkSessions(rootDir) {
  return walkFiles(rootDir, { match: (name) => name.endsWith('.jsonl') });
}

function isPresent(value) {
  return value !== null && value !== undefined && value !== '';
}

function toIso(value) {
  if (typeof value === 'string' && value) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  const ms = normalizeEpochMs(value);
  return ms === null ? null : toIsoFromMs(ms);
}

function statusOf(reason) {
  if (!reason) return 'completed';
  const value = String(reason).toLowerCase();
  if (['error', 'failed', 'failure'].includes(value)) return 'error';
  if (['aborted', 'cancelled', 'canceled'].includes(value)) return 'cancelled';
  if (['interrupt', 'interrupted'].includes(value)) return 'interrupt';
  return 'completed';
}

function parseUsage(usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
  const rawInput = toToken(usage.input);
  const rawOutput = toToken(usage.output);
  if (rawInput === null && rawOutput === null) return null;
  const cacheRead = toToken(usage.cacheRead) ?? 0;
  const cacheWrite = toToken(usage.cacheWrite) ?? 0;
  const input = rawInput ?? 0;
  const output = rawOutput ?? 0;
  return {
    input,
    cacheRead,
    cacheWrite,
    output,
    reasoning: toToken(usage.reasoning),
    incomplete: rawInput === null || rawOutput === null,
  };
}

// Pure: turn one chunk of complete lines into usage records plus the session
// header when this chunk contains it. `lineNo` is the file-wide ordinal so
// raw_ref points at the exact record for drill-down.
export function parsePiLines(text, { lineNo = 0 } = {}) {
  const events = [];
  let badLines = 0;
  let skipped = 0;
  let assistantMessages = 0;
  let missingUsage = 0;
  let usageEntries = 0;
  let current = lineNo;
  let session = null;

  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    current += 1;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      badLines += 1;
      continue;
    }
    if (record?.type === 'session') {
      if (!session) {
        session = {
          sessionId: typeof record.id === 'string' && record.id ? record.id : null,
          cwd: typeof record.cwd === 'string' && record.cwd ? record.cwd : null,
        };
      }
      skipped += 1;
      continue;
    }

    const info = {
      entryId: typeof record?.id === 'string' && record.id ? record.id : null,
      lineNo: current,
      messageId: null,
      agentRole: null,
      model: null,
      provider: null,
      stopReason: null,
    };

    if (record?.type === 'message') {
      const message = record.message;
      if (message?.role === 'assistant') {
        assistantMessages += 1;
        const usage = message.usage;
        if (!usage || typeof usage !== 'object') {
          missingUsage += 1;
          skipped += 1;
          continue;
        }
        const parsed = parseUsage(usage);
        if (!parsed) {
          badLines += 1;
          continue;
        }
        const endedAt = toIso(record.timestamp) ?? toIso(message.timestamp);
        if ((isPresent(record.timestamp) || isPresent(message.timestamp)) && endedAt === null) {
          badLines += 1;
          continue;
        }
        events.push({
          ...info,
          messageId: typeof message.responseId === 'string' && message.responseId ? message.responseId : null,
          model: typeof message.model === 'string' && message.model ? message.model : null,
          provider: typeof message.provider === 'string' && message.provider ? message.provider : null,
          stopReason: typeof message.stopReason === 'string' && message.stopReason ? message.stopReason : null,
          endedAt,
          ...parsed,
        });
        continue;
      }
      if (message?.role === 'toolResult' && message.usage && typeof message.usage === 'object') {
        const parsed = parseUsage(message.usage);
        if (!parsed) {
          badLines += 1;
          continue;
        }
        const endedAt = toIso(record.timestamp) ?? toIso(message.timestamp);
        if ((isPresent(record.timestamp) || isPresent(message.timestamp)) && endedAt === null) {
          badLines += 1;
          continue;
        }
        usageEntries += 1;
        events.push({
          ...info,
          // Tool results carry no model/provider of their own; the nested usage
          // is real model work, so keep it visible under its own role instead
          // of attributing it to the main model.
          agentRole: 'tool',
          endedAt,
          ...parsed,
        });
        continue;
      }
      skipped += 1;
      continue;
    }

    if (record?.type === 'usage') {
      const parsed = parseUsage(record.usage);
      if (!parsed) {
        badLines += 1;
        continue;
      }
      const endedAt = toIso(record.timestamp);
      if (isPresent(record.timestamp) && endedAt === null) {
        badLines += 1;
        continue;
      }
      usageEntries += 1;
      events.push({
        ...info,
        model: typeof record.model === 'string' && record.model ? record.model : null,
        provider: typeof record.provider === 'string' && record.provider ? record.provider : null,
        endedAt,
        ...parsed,
      });
      continue;
    }

    if (record?.type === 'compaction' || record?.type === 'branch_summary') {
      if (!record.usage || typeof record.usage !== 'object') {
        skipped += 1;
        continue;
      }
      const parsed = parseUsage(record.usage);
      if (!parsed) {
        badLines += 1;
        continue;
      }
      const endedAt = toIso(record.timestamp);
      if (isPresent(record.timestamp) && endedAt === null) {
        badLines += 1;
        continue;
      }
      usageEntries += 1;
      events.push({ ...info, endedAt, ...parsed });
      continue;
    }

    skipped += 1;
  }

  return { events, session, badLines, skipped, lineNo: current, assistantMessages, missingUsage, usageEntries };
}

export function normalizePi(raw, { source = SOURCE } = {}) {
  const inputTokens = raw.input + raw.cacheRead + raw.cacheWrite;
  const eventId = raw.messageId || `${raw.sessionId ?? 'session'}:${raw.entryId ?? raw.lineNo}`;
  return {
    source,
    event_id: eventId,
    session_id: raw.sessionId ?? null,
    project_key: projectKeyFromPath(raw.cwd),
    project_path: raw.cwd ?? null,
    agent_role: raw.agentRole ?? null,
    model_raw: raw.model ?? null,
    model_display: raw.model ?? null,
    provider: raw.provider ?? null,
    ts_utc: raw.endedAt ?? null,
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
    duration_ms: null,
    generation_ms: null,
    output_tps: null,
    timing_quality: 'unknown',
    credits: null,
    credit_unit: null,
    status: statusOf(raw.stopReason),
    stop_reason: raw.stopReason ?? null,
    raw_ref: `${raw.relPath ?? 'sessions'}:${raw.lineNo}`,
  };
}

export const piAdapter = defineAdapter({
  id: SOURCE,
  chunked: false, // 行原子记录 + offset tail，无跨块请求
  label: 'Pi',

  async discover(sourceConfig = {}) {
    const sessionsDir = sourceConfig.sessionsDir;
    if (!sessionsDir) return { available: false, reason: 'sessionsDir not configured', files: [] };
    const files = await walkSessions(sessionsDir);
    if (files.length === 0) return { available: false, reason: 'no log files found', files: [] };
    return { available: true, sessionsDir, files };
  },

  async readIncremental(cursor = {}, sourceConfig = {}, discovery = {}) {
    const files = discovery.files ?? (await walkSessions(sourceConfig.sessionsDir));
    const staleParser = needsParserUpgrade(cursor?.parserVersion, PARSER_VERSION, 1);
    const scan = await scanLineFiles(files, cursor?.files ?? {}, {
      staleParser,
      parse: (text, { lineNo }) => parsePiLines(text, { lineNo }),
      readIdentity: (parsed, { file }) => ({
        sessionId: parsed.session?.sessionId
          ?? sessionIdFromFileName(path.basename(file.relPath))
          ?? path.basename(file.relPath).replace(/\.jsonl$/i, ''),
        cwd: parsed.session?.cwd ?? null,
      }),
    });
    const upgradeComplete = !staleParser || (files.length > 0 && scan.unreadable.size === 0);
    const rebuild = staleParser && files.length > 0;
    return {
      events: scan.events,
      cursor: { files: scan.nextFiles, parserVersion: nextUpgradeVersion(cursor?.parserVersion, PARSER_VERSION, upgradeComplete, 1) },
      filesScanned: files.length,
      bytesRead: scan.bytesRead,
      badLines: scan.badLines,
      errors: scan.errors,
      guard: scan.guard,
      rotatedFiles: scan.rotatedFiles,
      rebuild,
      scannedFiles: rebuild ? files.map((file) => file.relPath).filter((relPath) => !scan.unreadable.has(relPath)) : undefined,
      coverage: {
        sessions: files.length,
        assistantMessages: scan.assistantMessages,
        requests: scan.events.length,
        missingUsage: scan.missingUsage,
        skipped: scan.skipped,
      },
    };
  },

  normalize(raw, sourceConfig = {}) {
    if (!raw) return null;
    return normalizePi(raw, { source: sourceConfig.source ?? SOURCE });
  },
});
