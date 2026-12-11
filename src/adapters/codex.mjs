// Codex adapter.
//
// Source layout (~/.codex):
//   sessions/YYYY/MM/DD/rollout-<iso>-<uuid>.jsonl   // live sessions
//   archived_sessions/rollout-*.jsonl                // rotated ones
//
// One model call is one top-level `token_usage_record` line:
//   {"timestamp":"2026-12-11T08:10:30.215Z","type":"token_usage_record","payload":{
//     "session_id":"…","turn_id":"…","response_id":"resp_…",
//     "usage":{"input_tokens":32324,"cached_input_tokens":0,"cache_write_input_tokens":0,
//              "output_tokens":554,"reasoning_output_tokens":147,"total_tokens":32878}}}
//
// Caliber: `input_tokens` EXCLUDES cache — verified on live records
// (total_tokens = input + output). lens treats cache as part of the prompt, so
// the stored input is input + cached + cache_write (same normalization as
// dsh/stepcode) and the cached parts stay in their own columns.
//
// The older `event_msg/token_count` line repeats the same numbers cumulatively
// and is deliberately ignored: ingesting it would double count. Sessions
// archived before `token_usage_record` existed carry only that cumulative form
// and yield no usage rows — that is a quiet source, not an error.
//
// Model comes from the nearest `turn_context.payload.model`; timing anchors on
// `event_msg/task_started` (epoch seconds). ttft is the wait until the first
// assistant-side `response_item`, duration is the gap since the previous usage
// of the same turn. Both stay `approx`.
//
// Privacy: the JSONL also holds prompts, reasoning text and tool output. Only
// usage, model, ids and timestamps are read here.

import path from 'node:path';

import { defineChunkedAdapter, needsParserUpgrade, nextUpgradeVersion } from './base.mjs';
import { toToken } from './util.mjs';
import { walkFiles } from './walk.mjs';
import { readLineTail } from './file-incremental/tail.mjs';
import { createSnapshotGuard, hasFileTracking, isReplacement, readBoundaryAnchor } from './file-state.mjs';
import { projectKeyFromPath } from '../report/project-key.mjs';
import { normalizeEpochMs, toIsoFromMs } from '../time.mjs';

const SOURCE = 'codex';

// First grammar contract: a cursor without the field is current (floor 1).
const PARSER_VERSION = 1;
const STATE_VERSION = 1;

// A turn's timing state is only needed until its usage lands. Bounding the map
// keeps a month-long session from growing the cursor without limit.
const MAX_TRACKED_TURNS = 64;

const EMPTY_STATE = { version: STATE_VERSION, model: null, provider: null, sessionId: null, cwd: null, activeTurnId: null, turns: {} };

function emptyState() {
  return { ...EMPTY_STATE, turns: {} };
}

// The cursor round-trips through SQLite as plain JSON, so the resume state must
// be primitives and flat objects only.
function restoreState(value) {
  if (!value || typeof value !== 'object') return emptyState();
  const turns = {};
  for (const [key, turn] of Object.entries(value.turns ?? {})) {
    if (!turn || typeof turn !== 'object') continue;
    turns[key] = {
      model: typeof turn.model === 'string' ? turn.model : null,
      startedAtMs: toToken(turn.startedAtMs),
      firstOutputAtMs: toToken(turn.firstOutputAtMs),
      lastUsageAtMs: toToken(turn.lastUsageAtMs),
      emitted: toToken(turn.emitted) ?? 0,
    };
  }
  return {
    version: STATE_VERSION,
    model: typeof value.model === 'string' ? value.model : null,
    provider: typeof value.provider === 'string' ? value.provider : null,
    sessionId: typeof value.sessionId === 'string' ? value.sessionId : null,
    cwd: typeof value.cwd === 'string' && value.cwd ? value.cwd : null,
    activeTurnId: typeof value.activeTurnId === 'string' ? value.activeTurnId : null,
    turns,
  };
}

function touchTurn(state, turnId) {
  if (typeof turnId !== 'string' || turnId === '') return null;
  let turn = state.turns[turnId];
  if (!turn) {
    turn = { model: null, startedAtMs: null, firstOutputAtMs: null, lastUsageAtMs: null, emitted: 0 };
    state.turns[turnId] = turn;
    const keys = Object.keys(state.turns);
    if (keys.length > MAX_TRACKED_TURNS) {
      const victim = keys.find((key) => key !== turnId && key !== state.activeTurnId);
      if (victim) delete state.turns[victim];
    }
  }
  return turn;
}

function toMs(value) {
  if (typeof value === 'string' && value) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  return normalizeEpochMs(value);
}

// Records that mean "the model produced output": the response stream itself.
// `message` is bidirectional (developer/user inputs share the type), so only
// the assistant role counts there.
function isOutputItem(payload) {
  if (!payload || typeof payload.type !== 'string') return false;
  if (payload.type === 'reasoning' || payload.type === 'function_call' || payload.type === 'custom_tool_call') return true;
  return payload.type === 'message' && payload.role === 'assistant';
}

// Pure: turn one chunk of complete lines into usage requests plus the session
// header when this chunk contains it. `prevState` is the resume point of an
// incremental read (model selection, open turn timing).
export function parseCodexLines(text, { lineNo = 0, prevState = null } = {}) {
  const state = restoreState(prevState);
  const requests = [];
  let badLines = 0;
  let skipped = 0;
  let current = lineNo;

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
    if (!record || typeof record.type !== 'string') {
      badLines += 1;
      continue;
    }
    const payload = record.payload ?? {};
    const tsMs = toMs(record.timestamp);

    if (record.type === 'session_meta') {
      // A file can carry several headers (continuations append one); the latest
      // one names where the session currently lives.
      state.sessionId = payload.session_id ?? payload.id ?? state.sessionId;
      state.cwd = payload.cwd ?? state.cwd;
      if (typeof payload.model_provider === 'string') state.provider = payload.model_provider;
      skipped += 1;
      continue;
    }

    if (record.type === 'turn_context') {
      const turnId = payload.turn_id ?? state.activeTurnId;
      if (typeof payload.model === 'string' && payload.model) {
        state.model = payload.model;
        const turn = touchTurn(state, turnId);
        if (turn) turn.model = payload.model;
      }
      if (typeof payload.cwd === 'string' && payload.cwd) state.cwd = payload.cwd;
      skipped += 1;
      continue;
    }

    if (record.type === 'event_msg') {
      const kind = payload.type;
      if (kind === 'task_started') {
        const turnId = payload.turn_id ?? payload.turn_attribution?.turn_id;
        const turn = touchTurn(state, turnId);
        if (turn) {
          const startedAt = normalizeEpochMs(payload.started_at) ?? tsMs;
          if (startedAt !== null) turn.startedAtMs = startedAt;
          if (typeof turnId === 'string' && turnId !== '') state.activeTurnId = turnId;
        }
        skipped += 1;
        continue;
      }
      if (kind === 'task_complete') {
        const turnId = payload.turn_id ?? payload.turn_attribution?.turn_id;
        if (typeof turnId === 'string' && turnId !== '') {
          delete state.turns[turnId];
          if (state.activeTurnId === turnId) state.activeTurnId = null;
        }
        skipped += 1;
        continue;
      }
      // token_count is the cumulative form of the same numbers; the per-call
      // token_usage_record below is the only usage source (M4).
      skipped += 1;
      continue;
    }

    if (record.type === 'response_item') {
      const turn = state.activeTurnId !== null ? state.turns[state.activeTurnId] : null;
      if (turn && turn.firstOutputAtMs === null && tsMs !== null && isOutputItem(payload)) {
        turn.firstOutputAtMs = tsMs;
      }
      skipped += 1;
      continue;
    }

    if (record.type !== 'token_usage_record') {
      skipped += 1;
      continue;
    }

    const usage = payload.usage;
    if (!usage || typeof usage !== 'object') {
      badLines += 1;
      continue;
    }
    const rawInput = toToken(usage.input_tokens);
    const rawOutput = toToken(usage.output_tokens);
    if (rawInput === null && rawOutput === null) {
      badLines += 1;
      continue;
    }
    if (tsMs === null) {
      badLines += 1;
      continue;
    }

    const turnId = payload.turn_id ?? payload.root_turn_id ?? state.activeTurnId ?? null;
    const turn = touchTurn(state, turnId);
    const cached = toToken(usage.cached_input_tokens) ?? 0;
    const cacheWrite = toToken(usage.cache_write_input_tokens) ?? 0;
    const input = rawInput ?? 0;
    const output = rawOutput ?? 0;

    const startedAt = turn?.startedAtMs ?? null;
    const firstOutput = turn?.firstOutputAtMs ?? null;
    const previousEnd = turn?.lastUsageAtMs ?? startedAt;
    const ttftMs =
      (turn?.emitted ?? 0) === 0 && firstOutput !== null && startedAt !== null && firstOutput >= startedAt && firstOutput <= tsMs
        ? firstOutput - startedAt
        : null;
    const durationMs = previousEnd !== null && tsMs >= previousEnd ? tsMs - previousEnd : null;

    requests.push({
      responseId: typeof payload.response_id === 'string' && payload.response_id ? payload.response_id : null,
      sessionId: payload.session_id ?? state.sessionId,
      turnId,
      model: turn?.model ?? state.model,
      provider: state.provider,
      tsMs,
      input,
      cached,
      cacheWrite,
      output,
      reasoning: toToken(usage.reasoning_output_tokens),
      incomplete: rawInput === null || rawOutput === null,
      ttftMs,
      durationMs,
      lineNo: current,
      cwd: state.cwd,
    });

    if (turn) {
      turn.emitted += 1;
      turn.lastUsageAtMs = tsMs;
    }
  }

  return {
    requests,
    badLines,
    skipped,
    lineNo: current,
    state: {
      version: STATE_VERSION,
      model: state.model,
      provider: state.provider,
      sessionId: state.sessionId,
      cwd: state.cwd,
      activeTurnId: state.activeTurnId,
      turns: state.turns,
    },
  };
}

export function normalizeCodex(request, { source = SOURCE } = {}) {
  // The server response id is the natural key; a header-less record falls back
  // to the session + line so it still lands somewhere stable.
  const eventId = request.responseId ?? `${request.sessionId ?? 'session'}:${request.lineNo}`;
  const inputTokens = request.input + request.cached + request.cacheWrite;
  return {
    source,
    event_id: eventId,
    session_id: request.sessionId ?? null,
    turn_id: request.turnId ?? null,
    project_key: projectKeyFromPath(request.cwd),
    project_path: request.cwd ?? null,
    agent_role: null,
    model_raw: request.model ?? null,
    model_display: request.model ?? null,
    provider: request.provider ?? null,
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
    ttft_ms: request.ttftMs,
    text_ttft_ms: null,
    think_ttft_ms: null,
    sse_connect_ms: null,
    duration_ms: request.durationMs,
    generation_ms: null,
    output_tps: null,
    timing_quality: 'approx',
    credits: null,
    credit_unit: null,
    status: 'completed',
    stop_reason: null,
    raw_ref: `${request.relPath ?? 'sessions'}:${request.lineNo}`,
  };
}

async function walkRollouts(dataDir) {
  const files = [];
  const sessionsDir = path.join(dataDir, 'sessions');
  const archivedDir = path.join(dataDir, 'archived_sessions');
  const match = (name) => name.startsWith('rollout-') && name.endsWith('.jsonl');
  for (const file of await walkFiles(sessionsDir, { match })) {
    files.push({ ...file, relPath: `sessions/${file.relPath}` });
  }
  for (const file of await walkFiles(archivedDir, { match })) {
    files.push({ ...file, relPath: `archived_sessions/${file.relPath}` });
  }
  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return files;
}

export const codexAdapter = defineChunkedAdapter({
  id: SOURCE,
  chunked: true, // task_started 与 turn_context 跨块续接（timing/model 挂在 open turn 上）
  label: 'Codex',

  async discover(sourceConfig = {}) {
    const dataDir = sourceConfig.dataDir;
    if (!dataDir) return { available: false, reason: 'dataDir not configured', files: [] };
    const files = await walkRollouts(dataDir);
    if (files.length === 0) return { available: false, reason: 'no log files found', files: [] };
    return { available: true, dataDir, files };
  },

  async readIncremental(cursor = {}, sourceConfig = {}, discovery = {}) {
    const files = discovery.files ?? (await walkRollouts(sourceConfig.dataDir));
    const prevFiles = cursor?.files ?? {};
    const staleParser = needsParserUpgrade(cursor?.parserVersion, PARSER_VERSION, 1);
    const nextFiles = {};
    const events = [];
    const rotatedFiles = [];
    const errors = [];
    const snapshots = [];
    const unreadable = new Set();
    let bytesRead = 0;
    let badLines = 0;
    let requestsTotal = 0;

    for (const file of files) {
      const prev = prevFiles[file.relPath];
      let rotated = isReplacement(prev, file);
      if (!rotated && prev?.anchor && prev.offset > 0) {
        try {
          rotated = await readBoundaryAnchor(file.path, prev.offset) !== prev.anchor;
        } catch (error) {
          errors.push(`${file.relPath}: ${error?.message ?? error}`);
          unreadable.add(file.relPath);
        }
      }
      if (unreadable.has(file.relPath)) {
        if (prev) nextFiles[file.relPath] = { ...prev };
        continue;
      }
      // `size === -1` means the last read stopped inside a partially written
      // line: not a record boundary, so re-read the whole file (the unique
      // key drops duplicates).
      const partial = prev !== undefined && prev.size === -1;
      const rewind = rotated || staleParser || partial;
      if (hasFileTracking(prev) && !rewind && prev.size === file.size && prev.mtimeMs === file.mtimeMs
        && prev.identity === file.identity && prev.head === file.head) {
        nextFiles[file.relPath] = { ...prev };
        continue;
      }

      let tail;
      try {
        tail = await readLineTail(file, rewind ? 0 : (prev?.offset ?? 0), {
          fallbackAnchor: rewind ? null : (prev?.anchor ?? null),
        });
      } catch (error) {
        errors.push(`${file.relPath}: ${error?.message ?? error}`);
        unreadable.add(file.relPath);
        if (prev) nextFiles[file.relPath] = { ...prev };
        else nextFiles[file.relPath] = { offset: 0, size: file.size, mtimeMs: file.mtimeMs };
        continue;
      }
      const { snapshot, consumable, nextOffset, anchor } = tail;
      bytesRead += tail.bytesRead;
      snapshots.push({ file, snapshot });
      const nextState = (base) => ({
        offset: nextOffset,
        size: nextOffset === snapshot.stat.size ? snapshot.stat.size : -1,
        mtimeMs: snapshot.stat.mtimeMs,
        identity: snapshot.identity,
        head: snapshot.head,
        anchor,
        sessionId: base.sessionId ?? null,
        cwd: base.cwd ?? null,
        parseState: base.parseState ?? emptyState(),
      });

      if (!consumable) {
        // A rotated file that is empty right now must still report the
        // replacement, and its stale continuation state must not survive.
        if (rotated) rotatedFiles.push(file.relPath);
        nextFiles[file.relPath] = nextState(rotated ? {} : (prev ?? {}));
        continue;
      }
      if (rotated) rotatedFiles.push(file.relPath);

      // A rewind reads from zero, so the header is inside this chunk and the
      // previous continuation state no longer applies.
      const parsed = parseCodexLines(consumable, {
        lineNo: rewind ? 0 : (prev?.lines ?? 0),
        prevState: rewind ? null : (prev?.parseState ?? null),
      });
      badLines += parsed.badLines;
      requestsTotal += parsed.requests.length;
      const identity = {
        sessionId: parsed.state.sessionId ?? prev?.sessionId ?? null,
        cwd: parsed.state.cwd ?? prev?.cwd ?? null,
      };
      for (const request of parsed.requests) {
        events.push({ request, identity, relPath: file.relPath });
      }
      nextFiles[file.relPath] = {
        ...nextState({ ...identity, parseState: parsed.state }),
        lines: parsed.lineNo,
        ...identity,
      };
    }

    const rebuild = staleParser && files.length > 0;
    const upgradeComplete = !staleParser || (files.length > 0 && unreadable.size === 0);
    return {
      events,
      cursor: {
        files: nextFiles,
        parserVersion: nextUpgradeVersion(cursor?.parserVersion, PARSER_VERSION, upgradeComplete, 1),
      },
      filesScanned: files.length,
      bytesRead,
      badLines,
      errors,
      guard: createSnapshotGuard(snapshots),
      rotatedFiles,
      rebuild,
      scannedFiles: rebuild ? files.map((file) => file.relPath).filter((relPath) => !unreadable.has(relPath)) : undefined,
      coverage: {
        sessions: files.length,
        requests: requestsTotal,
      },
    };
  },

  normalize(raw, sourceConfig = {}) {
    if (!raw?.request) return null;
    const session = raw.identity ?? {};
    return normalizeCodex(
      {
        ...raw.request,
        sessionId: raw.request.sessionId ?? session.sessionId ?? null,
        cwd: raw.request.cwd ?? session.cwd ?? null,
        relPath: raw.relPath ?? null,
      },
      { source: sourceConfig.source ?? SOURCE },
    );
  },
});
