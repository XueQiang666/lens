// Step Code adapter.
//
// Source layout (`~/.stepcode/agent/sessions`):
//   <encoded-workspace-dir>/<ISO timestamp>_<sessionId>.jsonl
//
// The first record is the session header; every model call is one `message`
// record whose assistant message carries the server usage:
//   {"type":"session","version":3,"id":"01a23570-…","timestamp":"2026-12-02T06:28:23.722Z",
//    "cwd":"C:\\Users\\…\\StepCode\\tasks\\…"}
//   {"type":"message","id":"c55cd3fa","timestamp":"2026-12-02T06:28:27.488Z",
//    "message":{"role":"assistant","provider":"step-api","model":"step-5",
//      "usage":{"input":18193,"output":82,"cacheRead":0,"cacheWrite":0,
//               "reasoning":37,"totalTokens":18275,"cost":{…}},"stopReason":"toolUse"}}
//
// Caliber: `input` EXCLUDES cache — verified on the live session:
//   totalTokens = input + output + cacheRead + cacheWrite (11/11)
// lens treats cache as part of the prompt, so the stored input is
// `input + cacheRead + cacheWrite` and the cached parts stay visible in their
// own columns (same normalization as minimax/dsh). `reasoning` is a subset of
// `output` and is not added again. `cost` is all zeros in this build — it is
// not a real price, so credits stay null instead of claiming zero spend.
//
// Timing: the record-level `timestamp` is written at completion (the message's
// own `timestamp` is the request start); there is no duration or first-token
// marker, so timing stays `unknown` rather than approximated.
//
// Project dimension: the header `cwd` names the workspace, so project_key comes
// from it instead of guessing from prompt text. Session id comes from the
// header, falling back to the `<timestamp>_<uuid>.jsonl` file name.
//
// Privacy: the same JSONL holds full prompts, thinking and tool output. Only
// ids, model, usage, stop reason and timestamps are read; no content leaves
// this module.

import path from 'node:path';

import { defineAdapter } from './base.mjs';
import { toToken } from './util.mjs';
import { walkFiles } from './walk.mjs';
import { readLineTail } from './file-incremental/tail.mjs';
import { createSnapshotGuard, hasFileTracking, isReplacement, readBoundaryAnchor } from './file-state.mjs';
import { projectKeyFromPath } from '../report/project-key.mjs';
import { normalizeEpochMs, toIsoFromMs } from '../time.mjs';

const SOURCE = 'stepcode';

// Session files are `<ISO timestamp>_<uuid>.jsonl`; the header is preferred,
// this keeps a truncated or header-less file from landing in the wrong session.
export function sessionIdFromFileName(name) {
  if (typeof name !== 'string') return null;
  const match = /_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(name);
  return match ? match[1].toLowerCase() : null;
}

async function walkSessions(rootDir) {
  return walkFiles(rootDir, { match: (name) => name.endsWith('.jsonl') });
}

function isPresent(value) {
  return value !== null && value !== undefined && value !== '';
}

// Record-level timestamps are ISO strings written at completion; the message
// timestamp is a millisecond epoch at request start and only serves as a
// fallback. Out-of-range values must not escape as RangeError (D46).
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
  if (['error', 'failed', 'failure'].includes(reason)) return 'error';
  if (['aborted', 'cancelled', 'canceled'].includes(reason)) return 'cancelled';
  if (['interrupt', 'interrupted'].includes(reason)) return 'interrupt';
  return 'completed';
}

// Pure: turn one chunk of complete lines into usage records plus the session
// header when this chunk contains it. `lineNo` is the file-wide ordinal so
// raw_ref points at the exact record for drill-down.
export function parseStepCodeLines(text, { lineNo = 0 } = {}) {
  const events = [];
  let badLines = 0;
  let skipped = 0;
  let assistantMessages = 0;
  let missingUsage = 0;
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
    const message = record?.message;
    if (record?.type !== 'message' || message?.role !== 'assistant') {
      skipped += 1;
      continue;
    }
    assistantMessages += 1;
    const usage = message.usage;
    if (!usage || typeof usage !== 'object') {
      missingUsage += 1;
      skipped += 1;
      continue;
    }

    // D60: one missing side keeps the record (the turn really ran) with a zero
    // placeholder; only a usage block with neither side is unreadable.
    const rawInput = toToken(usage.input);
    const rawOutput = toToken(usage.output);
    if (rawInput === null && rawOutput === null) {
      badLines += 1;
      continue;
    }
    const cacheRead = toToken(usage.cacheRead) ?? 0;
    const cacheWrite = toToken(usage.cacheWrite) ?? 0;
    const input = rawInput ?? 0;
    const output = rawOutput ?? 0;
    const incomplete = rawInput === null || rawOutput === null;

    const endedAt = toIso(record.timestamp) ?? toIso(message.timestamp);
    if ((isPresent(record.timestamp) || isPresent(message.timestamp)) && endedAt === null) {
      badLines += 1;
      continue;
    }

    events.push({
      messageId: typeof message.responseId === 'string' && message.responseId ? message.responseId : null,
      recordId: typeof record.id === 'string' && record.id ? record.id : null,
      model: typeof message.model === 'string' && message.model ? message.model : null,
      provider: typeof message.provider === 'string' && message.provider ? message.provider : null,
      stopReason: typeof message.stopReason === 'string' && message.stopReason ? message.stopReason : null,
      endedAt,
      input,
      cacheRead,
      cacheWrite,
      output,
      reasoning: toToken(usage.reasoning),
      total: input + cacheRead + cacheWrite + output,
      lineNo: current,
      incomplete,
    });
  }

  return { events, session, badLines, skipped, lineNo: current, assistantMessages, missingUsage };
}

export function normalizeStepCode(raw, { source = SOURCE } = {}) {
  const inputTokens = raw.input + raw.cacheRead + raw.cacheWrite;
  // `responseId` embeds the session id, so it is globally unique on its own.
  // The short record id is not: prefix it with the session before falling back.
  const eventId = raw.messageId
    ? raw.messageId
    : `${raw.sessionId ?? 'session'}:${raw.recordId ?? raw.lineNo}`;

  return {
    source,
    event_id: eventId,
    session_id: raw.sessionId ?? null,
    project_key: projectKeyFromPath(raw.cwd),
    project_path: raw.cwd ?? null,
    agent_role: null,
    model_raw: raw.model ?? null,
    model_display: raw.model ?? null,
    provider: raw.provider ?? 'step',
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

export const stepcodeAdapter = defineAdapter({
  id: SOURCE,
  chunked: false, // 行原子记录 + offset tail，无跨块请求
  label: 'Step Code',

  async discover(sourceConfig = {}) {
    const sessionsDir = sourceConfig.sessionsDir;
    if (!sessionsDir) return { available: false, reason: 'sessionsDir not configured', files: [] };
    const files = await walkSessions(sessionsDir);
    return { available: files.length > 0, sessionsDir, files };
  },

  async readIncremental(cursor = {}, sourceConfig = {}, discovery = {}) {
    const files = discovery.files ?? (await walkSessions(sourceConfig.sessionsDir));
    const prevFiles = cursor?.files ?? {};
    const nextFiles = {};
    const events = [];
    const rotatedFiles = [];
    const errors = [];
    const snapshots = [];
    let bytesRead = 0;
    let badLines = 0;
    let skipped = 0;
    let assistantMessages = 0;
    let missingUsage = 0;

    for (const file of files) {
      const prev = prevFiles[file.relPath];
      let rotated = isReplacement(prev, file);
      if (!rotated && prev?.anchor && prev.offset > 0) {
        try {
          rotated = await readBoundaryAnchor(file.path, prev.offset) !== prev.anchor;
        } catch (error) {
          errors.push(`${file.relPath}: ${error?.message ?? error}`);
          nextFiles[file.relPath] = { ...prev };
          continue;
        }
      }
      const unchanged = hasFileTracking(prev) && !rotated && prev.head === file.head && prev.identity === file.identity
        && prev.size === file.size && prev.mtimeMs === file.mtimeMs && prev.ctimeMs === file.ctimeMs && prev.offset === file.size;
      if (unchanged) {
        nextFiles[file.relPath] = { ...prev };
        continue;
      }
      const offset = rotated ? 0 : (prev?.offset ?? 0);
      const baseState = rotated ? { lines: 0, sessionId: null, cwd: null } : (prev ?? { lines: 0 });
      let tail;
      try {
        tail = await readLineTail(file, offset, { fallbackAnchor: rotated ? null : (prev?.anchor ?? null) });
      } catch (error) {
        errors.push(`${file.relPath}: ${error?.message ?? error}`);
        nextFiles[file.relPath] = prev ? { ...prev } : { ...baseState, offset: 0, size: file.size, mtimeMs: file.mtimeMs, ctimeMs: file.ctimeMs, identity: file.identity, head: file.head, anchor: null };
        continue;
      }
      const { snapshot, consumable, nextOffset, anchor } = tail;
      bytesRead += tail.bytesRead;
      snapshots.push({ file, snapshot });
      if (rotated) rotatedFiles.push(file.relPath);
      if (!consumable) {
        nextFiles[file.relPath] = {
          ...baseState, offset: nextOffset, size: snapshot.stat.size, mtimeMs: snapshot.stat.mtimeMs, ctimeMs: snapshot.stat.ctimeMs,
          identity: snapshot.identity, head: snapshot.head, anchor,
        };
        continue;
      }

      const parsed = parseStepCodeLines(consumable, { lineNo: rotated ? 0 : (prev?.lines ?? 0) });
      badLines += parsed.badLines;
      skipped += parsed.skipped;
      assistantMessages += parsed.assistantMessages;
      missingUsage += parsed.missingUsage;
      // A rotation reads from offset 0, so the session header — the only source
      // of `cwd` — is inside this chunk. Discarding it here used to leave the
      // cursor's `cwd` null and, because every later append reuses the cursor
      // identity, the whole file lost its project for good (DATA-01). When the
      // header is genuinely gone (truncated head) the filename still carries the
      // session id, and `cwd` stays null rather than guessing.
      const identity = !rotated && prev?.sessionId
        ? { sessionId: prev.sessionId, cwd: prev.cwd ?? null }
        : {
          sessionId: parsed.session?.sessionId
            ?? sessionIdFromFileName(path.basename(file.relPath))
            ?? file.relPath,
          cwd: parsed.session?.cwd ?? null,
        };
      for (const event of parsed.events) events.push({ ...event, ...identity, relPath: file.relPath });
      nextFiles[file.relPath] = {
        offset: nextOffset,
        size: snapshot.stat.size,
        mtimeMs: snapshot.stat.mtimeMs,
        ctimeMs: snapshot.stat.ctimeMs,
        identity: snapshot.identity,
        head: snapshot.head,
        anchor,
        lines: parsed.lineNo,
        ...identity,
      };
    }

    return {
      events,
      cursor: { files: nextFiles },
      filesScanned: files.length,
      bytesRead,
      badLines,
      errors,
      guard: createSnapshotGuard(snapshots),
      rotatedFiles,
      coverage: {
        sessions: files.length,
        assistantMessages,
        requests: events.length,
        missingUsage,
        skipped,
      },
    };
  },

  normalize(raw, sourceConfig = {}) {
    return normalizeStepCode(raw, { source: sourceConfig.source ?? SOURCE });
  },
});
