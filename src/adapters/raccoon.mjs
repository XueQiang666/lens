// Raccoon (商汤小浣熊 / office-raccoon) adapter.
//
// Source layout: ~/.office-raccoon/agent/sessions/<dirHash>/session.jsonl
// The directory name is a storage hash, NOT the session id — the real id comes
// from the first `session` record. Each request is one step:
//   step/start -> request/header (model) -> assistant/chunk* -> assistant/message
// The final assistant/message carries server-side `usage` with real token
// counts (recorded), while timing must be derived from step/start and chunk
// timestamps (approximate). Interrupted steps end with step/end but no usage
// record; they are counted explicitly instead of silently dropped.
//
// Privacy: the JSONL also contains full message bodies. Only usage, model,
// identifiers and timings are read here; content/thinking never leave this
// module.

import { promises as fs } from 'node:fs';
import path from 'node:path';

import { defineAdapter } from './base.mjs';

// v2 adds a per-step message ordinal to event ids: a step can carry several
// usage-bearing assistant/messages without explicit modelRound, and the old
// turn:step:round key collided, silently deduping away real calls.
const PARSER_VERSION = 2;

function toInt(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? Math.trunc(num) : null;
}

// Windows paths become the same D--workspace-lens style key WorkBuddy/fixture
// use for their projects, so all sources line up in the project dimension:
// every separator (backslash, forward slash, drive colon) becomes one dash.
export function projectKeyFromPath(value) {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.replace(/[\\/]+$/, '');
  if (trimmed === '') return null;
  return trimmed.replace(/\\/g, '-').replace(/\//g, '-').replace(/:/g, '-');
}

function usageOf(message) {
  const usage = message?.usage;
  if (!usage) return null;
  const prompt = toInt(usage.prompt_tokens);
  const completion = toInt(usage.completion_tokens);
  if (prompt === null || completion === null) return null;
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    // Recompute rather than trust the source total: the project rule is
    // total = input + output everywhere (source totals are only an audit aid).
    total_tokens: prompt + completion,
    source_total_tokens: toInt(usage.total_tokens),
  };
}

// Walk records of one session and collect per-step facts. Pure: no file IO, so
// tests can drive it with literals.
export function parseRaccoonSession(input) {
  const records =
    typeof input === 'string' ? input.split('\n').filter((line) => line.trim() !== '') : (input ?? []);

  let session = null;
  const stepOrder = [];
  const stepState = new Map();
  let badLines = 0;

  const stateOf = (turn, step) => {
    const key = `${turn}:${step}`;
    let state = stepState.get(key);
    if (!state) {
      state = { key, turn, step, model: null, provider: null, startedAt: null, firstChunkAt: null, endedAt: null, messages: [], messageWithoutUsage: false };
      stepState.set(key, state);
      stepOrder.push(key);
    }
    return state;
  };

  for (const raw of records) {
    let record;
    if (typeof raw === 'string') {
      try {
        record = JSON.parse(raw);
      } catch {
        badLines += 1;
        continue;
      }
    } else {
      record = raw;
    }
    if (!record || typeof record.type !== 'string') {
      badLines += 1;
      continue;
    }
    const data = record.data ?? {};
    const time = toInt(record.time);

    if (record.type === 'session') {
      session = {
        id: record.id ?? null,
        cwd: record.cwd ?? null,
        origin: record.origin ?? 'main',
        parentSession: record.parentSession ?? null,
      };
      continue;
    }

    if (!Number.isFinite(data.turn) || !Number.isFinite(data.step)) continue;
    const state = stateOf(data.turn, data.step);

    if (record.type === 'step/start') {
      if (time !== null) state.startedAt = time;
      continue;
    }
    if (record.type === 'request/header') {
      state.model = data.header?.config?.model ?? state.model;
      state.provider = data.header?.config?.provider ?? state.provider;
      continue;
    }
    if (record.type === 'assistant/chunk') {
      if (state.firstChunkAt === null && time !== null) state.firstChunkAt = time;
      continue;
    }
    if (record.type === 'assistant/message') {
      // request/header is the authoritative model name; message.model is a
      // fallback only (one step can carry several model rounds).
      if (state.model === null) state.model = data.message?.model ?? null;
      if (time !== null) state.endedAt = time;
      // A step may carry more than one assistant/message (model rounds or a
      // retry). Keep every usage-bearing one; dropping the later ones would
      // silently lose tokens.
      const usage = usageOf(data.message ?? null);
      if (usage) {
        state.messages.push({
          usage,
          modelRound: toInt(data.modelRound ?? null),
          endedAt: time,
          finishReason: data.message?.finish_reason ?? null,
        });
      } else if (state.messages.length === 0) {
        state.messageWithoutUsage = true;
      }
      continue;
    }
    if (record.type === 'step/end') {
      if (state.endedAt === null && time !== null) state.endedAt = time;
    }
  }

  const requests = [];
  const skippedNoUsage = [];
  let stepsWithUsage = 0;
  let requestCount = 0;
  for (const key of stepOrder) {
    const state = stepState.get(key);
    // A step that issued a request (header) or streamed chunks but never
    // produced a usage-bearing assistant/message is an interrupted step: report
    // it instead of silently dropping it.
    const issuedRequest = state.model !== null || state.firstChunkAt !== null || state.messageWithoutUsage;
    if (state.messages.length === 0) {
      if (issuedRequest) skippedNoUsage.push(key);
      continue;
    }
    stepsWithUsage += 1;
    requestCount += state.messages.length;
    if (state.startedAt === null) continue;
    const ttftMs = state.firstChunkAt !== null && state.firstChunkAt >= state.startedAt
      ? state.firstChunkAt - state.startedAt
      : null;
    let lastEnded = state.startedAt;
    state.messages.forEach((message, messageIndex) => {
      const durationMs = message.endedAt !== null && message.endedAt >= state.startedAt
        ? message.endedAt - state.startedAt
        : null;
      const generationMs = durationMs !== null && ttftMs !== null && durationMs >= ttftMs ? durationMs - ttftMs : null;
      const startForMessage = message.modelRound && message.modelRound > 1 ? lastEnded : state.startedAt;
      const messageDuration = message.endedAt !== null && message.endedAt >= startForMessage
        ? message.endedAt - startForMessage
        : durationMs;
      requests.push({
        turn: state.turn,
        step: state.step,
        modelRound: message.modelRound,
        // One step can carry several usage-bearing messages without explicit
        // modelRound (real calls, not retries); the ordinal keeps their ids
        // distinct so the store's dedup never swallows a real request.
        messageIndex,
        model: state.model,
        provider: state.provider,
        usage: message.usage,
        startedAt: state.startedAt,
        endedAt: message.endedAt,
        ttftMs: message.modelRound && message.modelRound > 1 ? null : ttftMs,
        durationMs: messageDuration,
        generationMs,
        finishReason: message.finishReason,
      });
      if (message.endedAt !== null) lastEnded = message.endedAt;
    });
  }

  return {
    session,
    requests,
    steps: {
      total: stepOrder.length,
      withUsage: stepsWithUsage,
      requests: requestCount,
      skippedNoUsage,
    },
    badLines,
  };
}

export function normalizeRaccoon(request, { sessionId = null, cwd = null, origin = 'main', parentSession = null, relPath = null } = {}) {
  const usage = request.usage;
  // Re-enforce the project caliber at the normalization boundary: total is
  // always input + output, whatever the caller passed in.
  const inputTokens = toInt(usage.prompt_tokens);
  const outputTokens = toInt(usage.completion_tokens);
  const totalTokens = inputTokens + outputTokens;
  const outputTps =
    request.generationMs !== null && request.generationMs > 0
      ? (outputTokens * 1000) / request.generationMs
      : null;
  // A tail read can legitimately lack the session header (cursor identity
  // unknown). Never emit "null:..." into the unique key: fall back to the
  // file-relative identity carried on raw_ref.
  const sessionKey = sessionId ?? (relPath ? `file:${relPath}` : 'file:unknown');
  const eventId = `${sessionKey}:${request.turn}:${request.step}:${request.modelRound ?? 0}:${request.messageIndex ?? 0}`;
  const tsUtc = request.endedAt !== null ? new Date(request.endedAt).toISOString() : null;

  return {
    source: 'raccoon',
    event_id: eventId,
    session_id: sessionId,
    project_key: projectKeyFromPath(cwd),
    project_path: cwd,
    agent_role: origin === 'subagent' ? 'subagent' : 'main',
    model_raw: request.model,
    model_display: request.model,
    provider: request.provider,
    ts_utc: tsUtc,
    input_tokens: inputTokens,
    cache_read_tokens: null,
    cache_write_tokens: null,
    output_tokens: outputTokens,
    reasoning_tokens: null,
    total_tokens: totalTokens,
    token_quality: 'recorded',
    ttft_ms: request.ttftMs,
    duration_ms: request.durationMs,
    generation_ms: request.generationMs,
    output_tps: outputTps,
    timing_quality: 'approx',
    credits: null,
    status: 'completed',
    stop_reason: request.finishReason,
    // raw_ref starts with the file relPath so rotation can delete that file's
    // stale events by prefix (same convention as workbuddy).
    raw_ref: `${relPath ?? 'sessions'}:${eventId}${parentSession ? `@parent:${parentSession}` : ''}`,
  };
}

export function extractSessionEvents(records) {
  const parsed = parseRaccoonSession(records);
  if (!parsed.session) return [];
  return parsed.requests.map((request) =>
    normalizeRaccoon(request, {
      sessionId: parsed.session.id,
      cwd: parsed.session.cwd,
      origin: parsed.session.origin,
      parentSession: parsed.session.parentSession,
      relPath: null,
    }),
  );
}

async function walkSessions(rootDir) {
  const files = [];
  let entries;
  try {
    entries = await fs.readdir(rootDir, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const full = path.join(rootDir, entry.name, 'session.jsonl');
    let stat;
    try {
      stat = await fs.stat(full);
    } catch {
      continue;
    }
    // Keep zero-byte files: a truncated session still has to be reported as
    // rotated so its stale events get deleted (skipping it would leave them).
    if (!stat.isFile()) continue;
    files.push({ path: full, relPath: `${entry.name}/session.jsonl`, size: stat.size, mtimeMs: stat.mtimeMs });
  }
  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return files;
}

export const raccoonAdapter = defineAdapter({
  id: 'raccoon',
  label: '小浣熊',

  async discover(sourceConfig = {}) {
    const sessionsDir = sourceConfig.sessionsDir;
    if (!sessionsDir) return { available: false, reason: 'sessionsDir not configured', files: [] };
    const files = await walkSessions(sessionsDir);
    return { available: files.length > 0, sessionsDir, files };
  },

  async readIncremental(cursor = {}, sourceConfig = {}, discovery = {}) {
    const files = discovery.files ?? (await walkSessions(sourceConfig.sessionsDir));
    const prevFiles = cursor?.files ?? {};
    // v2: event ids carry a per-step message ordinal (several real calls can
    // share turn:step without modelRound); older cursors force a full rebuild
    // so history is re-emitted under the new keys.
    const staleParser = (cursor?.parserVersion ?? 1) < PARSER_VERSION;
    const nextFiles = {};
    const events = [];
    const rotatedFiles = [];
    let bytesRead = 0;
    let badLines = 0;
    let stepsTotal = 0;
    let stepsWithUsage = 0;
    let requestsTotal = 0;
    const skippedNoUsage = [];

    for (const file of files) {
      const prev = prevFiles[file.relPath];
      const rotated = prev !== undefined && file.size < prev.offset;
      // `size === -1` means the last read stopped inside a partially written
      // line: the remaining bytes are not a valid record boundary, so re-read
      // the whole file (duplicate events are dropped by the unique key).
      const partial = prev !== undefined && prev.size === -1;
      const offset = rotated || partial || staleParser ? 0 : (prev?.offset ?? 0);
      if (rotated) rotatedFiles.push(file.relPath);
      if (prev && !rotated && !partial && !staleParser && prev.size === file.size && prev.mtimeMs === file.mtimeMs) {
        nextFiles[file.relPath] = { ...prev };
        continue;
      }

      let text = '';
      if (offset === 0) {
        try {
          text = await fs.readFile(file.path, 'utf8');
          bytesRead += Buffer.byteLength(text, 'utf8');
        } catch {
          nextFiles[file.relPath] = prev ? { ...prev } : { offset: 0, size: file.size, mtimeMs: file.mtimeMs };
          continue;
        }
      } else {
        const length = file.size - offset;
        if (length <= 0) {
          nextFiles[file.relPath] = { offset: file.size, size: file.size, mtimeMs: file.mtimeMs };
          continue;
        }
        let handle;
        try {
          handle = await fs.open(file.path, 'r');
          const buffer = Buffer.alloc(length);
          const { bytesRead: read } = await handle.read(buffer, 0, length, offset);
          bytesRead += read;
          text = buffer.subarray(0, read).toString('utf8');
        } catch {
          nextFiles[file.relPath] = { ...prev };
          continue;
        } finally {
          await handle?.close().catch(() => {});
        }
      }

      // Only consume complete lines; a partially written trailing line stays
      // for the next tick (the app appends while we read).
      const lastNewline = text.lastIndexOf('\n');
      const consumable = lastNewline >= 0 ? text.slice(0, lastNewline + 1) : '';
      const consumedBytes = Buffer.byteLength(consumable, 'utf8');

      // Nothing complete to consume yet (a fresh file still being written):
      // keep a cursor entry that explicitly does not claim the size, so the
      // next tick re-reads the whole file instead of treating it as unchanged.
      if (consumable === '') {
        nextFiles[file.relPath] = {
          offset,
          size: -1,
          mtimeMs: file.mtimeMs,
          sessionId: prev?.sessionId ?? null,
          cwd: prev?.cwd ?? null,
          origin: prev?.origin ?? 'main',
          parentSession: prev?.parentSession ?? null,
        };
        continue;
      }

      if (offset === 0) {
        const parsed = parseRaccoonSession(consumable);
        badLines += parsed.badLines;
        stepsTotal += parsed.steps.total;
        stepsWithUsage += parsed.steps.withUsage;
        requestsTotal += parsed.steps.requests;
        for (const key of parsed.steps.skippedNoUsage) skippedNoUsage.push(`${file.relPath}:${key}`);
        const identity = parsed.session ?? {};
        for (const request of parsed.requests) {
          events.push({ request, session: identity, relPath: file.relPath });
        }
        nextFiles[file.relPath] = {
          offset: offset + consumedBytes,
          // Claim the whole size only when the offset actually reached it: a
          // partially written trailing line must be re-read next tick, or the
          // equal size+mtime shortcut above would skip it forever.
          size: offset + consumedBytes === file.size ? file.size : -1,
          mtimeMs: file.mtimeMs,
          sessionId: identity.id ?? null,
          cwd: identity.cwd ?? null,
          origin: identity.origin ?? 'main',
          parentSession: identity.parentSession ?? null,
        };
      } else {
        // Incremental tail: the session header is not in this chunk, so the
        // identity comes from the previous cursor entry.
        const parsed = parseRaccoonSession(consumable);
        badLines += parsed.badLines;
        stepsTotal += parsed.steps.total;
        stepsWithUsage += parsed.steps.withUsage;
        requestsTotal += parsed.steps.requests;
        for (const key of parsed.steps.skippedNoUsage) skippedNoUsage.push(`${file.relPath}:${key}`);
        const identity = {
          id: prev?.sessionId ?? null,
          cwd: prev?.cwd ?? null,
          origin: prev?.origin ?? 'main',
          parentSession: prev?.parentSession ?? null,
        };
        for (const request of parsed.requests) events.push({ request, session: identity, relPath: file.relPath });
        nextFiles[file.relPath] = {
          offset: offset + consumedBytes,
          // Same rule as the full-read branch: only claim the full size when
          // the offset reached it, so a torn trailing line is retried.
          size: offset + consumedBytes === file.size ? file.size : -1,
          mtimeMs: file.mtimeMs,
          sessionId: identity.id ?? null,
          cwd: identity.cwd ?? null,
          origin: identity.origin ?? 'main',
          parentSession: identity.parentSession ?? null,
        };
      }
    }

    const rebuild = files.length > 0 && (rotatedFiles.length > 0 || staleParser);
    return {
      events,
      cursor: { files: nextFiles, parserVersion: PARSER_VERSION },
      filesScanned: files.length,
      bytesRead,
      badLines,
      rotatedFiles,
      rebuild,
      scannedFiles: files.map((file) => file.relPath),
      coverage: {
        steps: stepsTotal,
        stepsWithUsage,
        requests: requestsTotal,
        skippedNoUsage,
        missingUsage: stepsTotal - stepsWithUsage,
      },
    };
  },

  normalize(raw, sourceConfig = {}) {
    if (!raw?.request) return null;
    const session = raw.session ?? {};
    return normalizeRaccoon(raw.request, {
      sessionId: session.id ?? null,
      cwd: session.cwd ?? null,
      origin: session.origin ?? 'main',
      parentSession: session.parentSession ?? null,
      relPath: raw.relPath ?? null,
    });
  },
});