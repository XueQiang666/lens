// MiniMax Code (MCode) adapter.
//
// Source layout (`~/.minimax/v2/sessions`):
//   <year>/<month>/<day>/<HH-mm-ss-mmm>-session_<base64url(sessionId)>/messages.jsonl
//
// Every model call is one JSONL record; assistant records carry the server
// usage:
//   {"message_id":"msg-…","turn_id":"turn_…","message":{"role":"assistant",
//    "api":"anthropic-messages","provider":"minimax","model":"MiniMax-M3.1-Flash",
//    "usage":{"input":32115,"output":345,"cacheRead":3840,"cacheWrite":0,
//             "totalTokens":36300,"cost":{…}},
//    "stopReason":"toolUse","timestamp":1788318810436,"responseId":"…"}}
//
// Caliber: `input` EXCLUDES cache. Verified on 2953/2953 records:
//   totalTokens = input + output + cacheRead + cacheWrite
// lens treats cache as part of the prompt, so the stored input is
// `input + cacheRead + cacheWrite` and the cached parts stay visible in their
// own columns (same normalization as dsh). `cost` is all zeros in this build —
// it is not a real price, so credits stay null instead of claiming zero spend.
//
// Timing: records carry only a completion timestamp; there is no duration or
// first-token marker, so timing stays `unknown` rather than approximated from
// neighbouring records.
//
// Project dimension: neither the record nor manifest.json names a workspace
// (the workspace only appears inside prompt text), so project_key stays null
// and the usage lands in "未归属" instead of guessing from message bodies.
//
// Privacy: the same JSONL holds full prompts, thinking and tool output. Only
// ids, model, usage and the timestamp are read; no content leaves this module.

import { promises as fs } from 'node:fs';
import path from 'node:path';

import { defineAdapter } from './base.mjs';

const SOURCE = 'minimax';
const SESSION_PREFIX = 'session_';

function toInt(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? Math.trunc(num) : null;
}

// Directory names are `<HH-mm-ss-mmm>-session_<base64url(sessionId)>`; decoding
// avoids reading manifest.json on every tick. Anything unexpected falls back to
// the manifest.
export function sessionIdFromDirName(name) {
  if (typeof name !== 'string') return null;
  const match = /(?:^|[-\s])session_([A-Za-z0-9_-]+)$/.exec(name);
  if (!match) return null;
  try {
    const decoded = Buffer.from(match[1], 'base64url').toString('utf8');
    return /^mvs_[0-9a-z]+$/i.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

async function readManifestSessionId(sessionDir) {
  try {
    const text = await fs.readFile(path.join(sessionDir, 'manifest.json'), 'utf8');
    const manifest = JSON.parse(text);
    return typeof manifest?.sessionId === 'string' && manifest.sessionId ? manifest.sessionId : null;
  } catch {
    return null;
  }
}

async function walkSessions(rootDir) {
  const files = [];

  async function walk(dir) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      if (!entry.isFile() || entry.name !== 'messages.jsonl') continue;
      let stat;
      try {
        stat = await fs.stat(full);
      } catch {
        continue;
      }
      files.push({ path: full, relPath: path.relative(rootDir, full).split(path.sep).join('/'), size: stat.size, mtimeMs: stat.mtimeMs });
    }
  }

  await walk(rootDir);
  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return files;
}

// Pure: turn one chunk of complete lines into usage records. `lineNo` is the
// file-wide ordinal so raw_ref points at the exact record for drill-down.
export function parseMiniMaxLines(text, { lineNo = 0 } = {}) {
  const events = [];
  let badLines = 0;
  let skipped = 0;
  let current = lineNo;

  for (const line of text.split('\n')) {
    if (!line) continue;
    current += 1;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      badLines += 1;
      continue;
    }
    const message = record?.message;
    const usage = message?.usage;
    if (!usage || message.role !== 'assistant') {
      skipped += 1;
      continue;
    }

    const input = toInt(usage.input) ?? 0;
    const cacheRead = toInt(usage.cacheRead) ?? 0;
    const cacheWrite = toInt(usage.cacheWrite) ?? 0;
    const output = toInt(usage.output);
    if (output === null) {
      badLines += 1;
      continue;
    }

    const timestamp = toInt(message.timestamp);
    events.push({
      messageId: record.message_id ?? null,
      turnId: record.turn_id ?? null,
      model: message.model ?? null,
      provider: message.provider ?? null,
      api: message.api ?? null,
      stopReason: message.stopReason ?? null,
      endedAt: timestamp !== null ? new Date(timestamp).toISOString() : null,
      input,
      cacheRead,
      cacheWrite,
      output,
      total: input + cacheRead + cacheWrite + output,
      lineNo: current,
    });
  }

  return { events, badLines, skipped, lineNo: current };
}

export function normalizeMiniMax(raw, { source = SOURCE } = {}) {
  const inputTokens = raw.input + raw.cacheRead + raw.cacheWrite;
  const eventId = raw.messageId || `${raw.sessionId ?? 'session'}:${raw.lineNo}`;

  return {
    source,
    event_id: eventId,
    session_id: raw.sessionId ?? null,
    // No workspace anywhere outside prompt text: honest null beats a fake key.
    project_key: null,
    project_path: null,
    agent_role: null,
    model_raw: raw.model ?? null,
    model_display: raw.model ?? null,
    provider: raw.provider ?? 'minimax',
    ts_utc: raw.endedAt ?? null,
    input_tokens: inputTokens,
    cache_read_tokens: raw.cacheRead,
    cache_write_tokens: raw.cacheWrite,
    output_tokens: raw.output,
    reasoning_tokens: null,
    text_output_tokens: null,
    think_output_tokens: null,
    total_tokens: inputTokens + raw.output,
    token_quality: 'recorded',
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
    status: raw.stopReason === 'aborted' ? 'aborted' : 'completed',
    stop_reason: raw.stopReason ?? null,
    raw_ref: `${raw.relPath ?? 'sessions'}:${raw.lineNo}`,
  };
}

export const minimaxAdapter = defineAdapter({
  id: SOURCE,
  chunked: false, // 行原子记录 + offset tail，无跨块请求
  label: 'MiniMax Code',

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
    let bytesRead = 0;
    let badLines = 0;
    let linesScanned = 0;
    let skipped = 0;

    for (const file of files) {
      const prev = prevFiles[file.relPath];
      const rotated = prev !== undefined && file.size < prev.offset;
      const unchanged = prev && !rotated && prev.size === file.size && prev.mtimeMs === file.mtimeMs && prev.offset === file.size;
      if (unchanged) {
        nextFiles[file.relPath] = { ...prev };
        continue;
      }

      const offset = rotated ? 0 : (prev?.offset ?? 0);
      if (rotated) rotatedFiles.push(file.relPath);

      const sessionDir = path.dirname(file.path);
      const dirName = path.basename(sessionDir);
      const sessionId = (rotated ? null : prev?.sessionId)
        ?? sessionIdFromDirName(dirName)
        ?? (await readManifestSessionId(sessionDir))
        ?? file.relPath;

      const length = file.size - offset;
      if (length <= 0) {
        nextFiles[file.relPath] = { offset: file.size, size: file.size, mtimeMs: file.mtimeMs, lines: prev?.lines ?? 0, sessionId };
        continue;
      }

      let chunkText = '';
      let handle;
      try {
        handle = await fs.open(file.path, 'r');
        const buffer = Buffer.alloc(length);
        const { bytesRead: read } = await handle.read(buffer, 0, length, offset);
        bytesRead += read;
        chunkText = buffer.subarray(0, read).toString('utf8');
      } catch {
        nextFiles[file.relPath] = prev ? { ...prev } : { offset: 0, size: file.size, mtimeMs: file.mtimeMs, lines: 0, sessionId };
        continue;
      } finally {
        await handle?.close().catch(() => {});
      }

      // Only complete lines move the cursor: MCode appends while we read, and a
      // torn tail must never be parsed as a record.
      const lastNewline = chunkText.lastIndexOf('\n');
      const consumable = lastNewline >= 0 ? chunkText.slice(0, lastNewline + 1) : '';
      if (consumable === '') {
        nextFiles[file.relPath] = { ...(prev ?? { lines: 0, sessionId }), offset, size: file.size, mtimeMs: file.mtimeMs, sessionId };
        continue;
      }

      const parsed = parseMiniMaxLines(consumable, { lineNo: rotated ? 0 : (prev?.lines ?? 0) });
      badLines += parsed.badLines;
      skipped += parsed.skipped;
      linesScanned += parsed.events.length;
      for (const event of parsed.events) {
        events.push({ ...event, sessionId, relPath: file.relPath });
      }

      nextFiles[file.relPath] = {
        offset: offset + Buffer.byteLength(consumable, 'utf8'),
        size: file.size,
        mtimeMs: file.mtimeMs,
        lines: parsed.lineNo,
        sessionId,
      };
    }

    return {
      events,
      cursor: { files: nextFiles },
      filesScanned: files.length,
      bytesRead,
      badLines,
      rotatedFiles,
      coverage: { sessions: files.length, requests: linesScanned, skipped },
    };
  },

  normalize(raw, sourceConfig = {}) {
    return normalizeMiniMax(raw, { source: sourceConfig.source ?? SOURCE });
  },
});
