// Claude Code adapter.
//
// Source layout (~/.claude):
//   projects/<encoded-cwd>/<session-uuid>.jsonl   // one transcript per session
//
// A transcript is a JSONL of conversation records; the ones that carry usage
// are `type: "assistant"`:
//   {"type":"assistant","sessionId":"…","cwd":"D:\\workspace\\x","isSidechain":false,
//    "timestamp":"2026-12-11T08:10:30.215Z","requestId":"req_…",
//    "message":{"id":"msg_…","model":"claude-sonnet-4-5-20250929",
//      "usage":{"input_tokens":3,"cache_creation_input_tokens":18860,
//               "cache_read_input_tokens":0,"output_tokens":42},
//      "stop_reason":"end_turn"}}
//
// One API response is written as SEVERAL assistant records (thinking, text,
// tool_use blocks), and every record repeats the same `message.id` and the
// same usage. Counting records would multiply the response; the message id is
// the event key and later records of the same response are skipped.
//
// Caliber: `input_tokens` EXCLUDES cache. lens treats cache as part of the
// prompt, so the stored input is input + cache_read + cache_creation (same
// normalization as codex/stepcode); the cached parts also stay in their own
// columns. There is no first-token or duration marker in the transcript, so
// timing stays `unknown` instead of being invented.
//
// `isSidechain: true` marks sub-agent requests; they ingest with
// agent_role=subagent so the agent dimension can separate them.
//
// Privacy: the same JSONL holds prompts, answers, thinking and tool output.
// Only ids, model, usage, stop reason and timestamps are read here.

import path from 'node:path';

import { defineAdapter, needsParserUpgrade, nextUpgradeVersion } from './base.mjs';
import { toToken } from './util.mjs';
import { walkFiles } from './walk.mjs';
import { scanLineFiles } from './file-incremental/scan-line-files.mjs';
import { projectKeyFromPath } from '../report/project-key.mjs';
import { normalizeEpochMs, toIsoFromMs } from '../time.mjs';

const SOURCE = 'claude-code';

// ARCH-02: the cursor carries a grammar version; a cursor without the field is
// current (first contract).
const PARSER_VERSION = 1;

async function walkTranscripts(rootDir) {
  return walkFiles(rootDir, { match: (name) => name.endsWith('.jsonl') });
}

function toMs(value) {
  if (typeof value === 'string' && value) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  return normalizeEpochMs(value);
}

// Pure: turn one chunk of complete lines into usage requests plus the session
// identity when this chunk contains it. One response = one request, keyed by
// `message.id`; the extra blocks of the same response are reported as skipped.
export function parseClaudeLines(text, { lineNo = 0 } = {}) {
  const requests = [];
  let badLines = 0;
  let skipped = 0;
  let current = lineNo;
  let sessionId = null;
  let cwd = null;
  const seen = new Set();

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
    if (!record || record.type !== 'assistant') {
      skipped += 1;
      continue;
    }
    if (typeof record.sessionId === 'string' && record.sessionId && !sessionId) sessionId = record.sessionId;
    if (typeof record.cwd === 'string' && record.cwd && !cwd) cwd = record.cwd;

    const message = record.message;
    const usage = message?.usage;
    if (!usage || typeof usage !== 'object') {
      // Assistant records without usage (e.g. an API error notice) carry no
      // numbers; they are not a parse failure.
      skipped += 1;
      continue;
    }
    const rawInput = toToken(usage.input_tokens);
    const rawOutput = toToken(usage.output_tokens);
    if (rawInput === null && rawOutput === null) {
      badLines += 1;
      continue;
    }
    const tsMs = toMs(record.timestamp);
    if (tsMs === null) {
      badLines += 1;
      continue;
    }
    const messageId = typeof message.id === 'string' && message.id ? message.id : null;
    const requestId = typeof record.requestId === 'string' && record.requestId ? record.requestId : null;
    const dedupeKey = messageId ?? requestId;
    if (dedupeKey !== null) {
      if (seen.has(dedupeKey)) {
        // The later content blocks of the same response repeat the same usage.
        skipped += 1;
        continue;
      }
      seen.add(dedupeKey);
    }

    const cached = toToken(usage.cache_read_input_tokens) ?? 0;
    const cacheWrite = toToken(usage.cache_creation_input_tokens) ?? 0;
    requests.push({
      messageId,
      requestId,
      sessionId: record.sessionId ?? null,
      cwd: record.cwd ?? null,
      model: typeof message.model === 'string' && message.model ? message.model : null,
      isSidechain: record.isSidechain === true,
      stopReason: typeof message.stop_reason === 'string' ? message.stop_reason : null,
      tsMs,
      input: rawInput ?? 0,
      cached,
      cacheWrite,
      output: rawOutput ?? 0,
      // thinking is a subset of output; the column just makes it visible.
      reasoning: toToken(usage.output_tokens_details?.thinking_tokens),
      incomplete: rawInput === null || rawOutput === null,
      lineNo: current,
    });
  }

  return {
    events: requests,
    session: sessionId || cwd ? { sessionId, cwd } : null,
    badLines,
    skipped,
    lineNo: current,
  };
}

export function normalizeClaudeCode(request, { source = SOURCE } = {}) {
  const inputTokens = request.input + request.cached + request.cacheWrite;
  return {
    source,
    event_id: request.messageId ?? request.requestId ?? `${request.sessionId ?? 'session'}:${request.lineNo}`,
    session_id: request.sessionId ?? null,
    turn_id: null,
    project_key: projectKeyFromPath(request.cwd),
    project_path: request.cwd ?? null,
    agent_role: request.isSidechain ? 'subagent' : 'main',
    model_raw: request.model,
    model_display: request.model,
    provider: null,
    ts_utc: toIsoFromMs(request.tsMs),
    input_tokens: inputTokens,
    cache_read_tokens: request.cached,
    cache_write_tokens: request.cacheWrite,
    output_tokens: request.output,
    reasoning_tokens: request.reasoning ?? null,
    text_output_tokens: null,
    think_output_tokens: null,
    total_tokens: inputTokens + request.output,
    token_quality: request.incomplete ? 'mixed' : 'recorded',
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
    status: 'completed',
    stop_reason: request.stopReason,
    raw_ref: `${request.relPath ?? 'projects'}:${request.lineNo}`,
  };
}

export const claudeCodeAdapter = defineAdapter({
  id: SOURCE,
  chunked: false, // 行原子记录；同一 message.id 的重复块由唯一键塌缩
  label: 'Claude Code',

  async discover(sourceConfig = {}) {
    const projectsDir = sourceConfig.projectsDir;
    if (!projectsDir) return { available: false, reason: 'projectsDir not configured', files: [] };
    const files = await walkTranscripts(projectsDir);
    if (files.length === 0) return { available: false, reason: 'no log files found', files: [] };
    return { available: true, projectsDir, files };
  },

  async readIncremental(cursor = {}, sourceConfig = {}, discovery = {}) {
    const files = discovery.files ?? (await walkTranscripts(sourceConfig.projectsDir));
    const staleParser = needsParserUpgrade(cursor?.parserVersion, PARSER_VERSION, 1);
    const scan = await scanLineFiles(files, cursor?.files ?? {}, {
      staleParser,
      parse: (text, { lineNo }) => parseClaudeLines(text, { lineNo }),
      readIdentity: (parsed, { file }) => ({
        sessionId: parsed.session?.sessionId ?? path.basename(file.relPath).replace(/\.jsonl$/i, ''),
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
        requests: scan.events.length,
        skipped: scan.skipped,
      },
    };
  },

  normalize(raw, sourceConfig = {}) {
    if (!raw) return null;
    // scanLineFiles already merged the resolved identity (sessionId/cwd) onto
    // the row, so the request carries everything normalization needs.
    return normalizeClaudeCode(raw, { source: sourceConfig.source ?? SOURCE });
  },
});
