// dsh (deepseek harness) adapter.
//
// Source layout: ~/.dsh/sessions/--<encoded-cwd>--/<session-id>/session.v4.jsonl.zstd
//
// Two things make this source different from the others:
//
// 1. The session files are zstd **multi-frame** streams: every append gets its
//    own compressed frame, so a 9 MB session holds thousands of frames.
//    `zstdDecompressSync` on the whole buffer returns only the first frame, so
//    we split on the frame magic and decode each slice.
// 2. `usage.inputTokens` EXCLUDES cache. dsh defines
//    `totalTokens = inputTokens + cacheReadTokens + outputTokens` (verified on
//    1746/1746 records), while lens treats cache_read as a SUBSET of input.
//    Normalization therefore maps `input = uncached + cacheRead`.
//
// Privacy: the JSONL also holds full message content. Only usage, model,
// identifiers, timings and step boundaries are read here.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

import { defineAdapter } from './base.mjs';
import { projectKeyFromPath } from './raccoon.mjs';

const FRAME_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

// Bump when parse semantics change: cursors written by an older parser trigger
// a one-time full rebuild so history is re-emitted under the new caliber.
// v1 cursors carried only `files`; v2 adds the version and the rebuild contract
// (scannedFiles) that lets the store purge exactly what was re-read.
const PARSER_VERSION = 2;

function toInt(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? Math.trunc(num) : null;
}

// Byte offsets of every zstd frame start in a buffer.
export function splitFrames(buffer, from = 0) {
  const starts = [];
  let i = buffer.indexOf(FRAME_MAGIC, from);
  while (i !== -1) {
    starts.push(i);
    i = buffer.indexOf(FRAME_MAGIC, i + 4);
  }
  return starts;
}

// Decode every frame and concatenate. Frames that fail (a half-written tail)
// are skipped and counted so the caller can report them.
// Node exposes zstd from v23.8 / v22.15 onwards. On an older runtime the API is
// missing, and a per-frame catch would silently turn every frame into a
// "bad frame" — the source would just look empty. Fail loudly instead.
export function assertZstdAvailable() {
  if (typeof zlib.zstdDecompressSync !== 'function') {
    throw new Error(
      'dsh source needs Node with built-in zstd (zlib.zstdDecompressSync); ' +
        `current ${process.version} does not provide it. Upgrade Node to >= 22.15 (24.x recommended).`,
    );
  }
}

export function decodeFrames(buffer, { onBadFrame = null, starts = null } = {}) {
  assertZstdAvailable();
  const offsets = starts ?? splitFrames(buffer);
  let text = '';
  for (let n = 0; n < offsets.length; n += 1) {
    const from = offsets[n];
    const to = n + 1 < offsets.length ? offsets[n + 1] : buffer.length;
    try {
      text += zlib.zstdDecompressSync(buffer.subarray(from, to)).toString('utf8');
    } catch {
      onBadFrame?.();
    }
  }
  return text;
}

// Walk a decoded session and collect per-step facts. Pure: no file IO.
export function parseDshSession(input) {
  const records = typeof input === 'string' ? input.split('\n').filter((line) => line.trim() !== '') : (input ?? []);

  let session = null;
  const stepOrder = [];
  const stepState = new Map();
  const modelByTurn = new Map();
  let currentModel = null;
  let currentProvider = null;
  let badLines = 0;

  const stateOf = (turn, step) => {
    const key = `${turn}:${step}`;
    let state = stepState.get(key);
    if (!state) {
      state = { key, turn, step, startedAt: null, endedAt: null, usages: [] };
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
      session = { id: record.id ?? null, cwd: record.cwd ?? null, createdAt: toInt(record.createdAt) };
      continue;
    }
    if (record.type === 'model/selection') {
      currentModel = data.model ?? currentModel;
      currentProvider = data.provider ?? currentProvider;
      if (Number.isFinite(data.turn)) modelByTurn.set(data.turn, { model: currentModel, provider: currentProvider });
      continue;
    }

    if (!Number.isFinite(data.turn) || !Number.isFinite(data.step)) continue;
    const state = stateOf(data.turn, data.step);
    const turnModel = modelByTurn.get(data.turn) ?? { model: currentModel, provider: currentProvider };

    if (record.type === 'step/start') {
      if (time !== null) state.startedAt = time;
      continue;
    }
    if (record.type === 'assistant/message') {
      if (time !== null) state.endedAt = time;
      const usage = data.usage;
      if (usage && toInt(usage.inputTokens) !== null && toInt(usage.outputTokens) !== null) {
        state.usages.push({
          raw: {
            inputTokens: toInt(usage.inputTokens),
            outputTokens: toInt(usage.outputTokens),
            totalTokens: toInt(usage.totalTokens),
            cacheReadTokens: toInt(usage.cacheReadTokens) ?? 0,
            cacheWriteTokens: toInt(usage.cacheWriteTokens) ?? 0,
          },
          endedAt: time,
          model: data.message?.model ?? turnModel.model,
          provider: turnModel.provider,
        });
      }
      continue;
    }
    if (record.type === 'step/end') {
      if (state.endedAt === null && time !== null) state.endedAt = time;
    }
  }

  const requests = [];
  const skippedNoUsage = [];
  for (const key of stepOrder) {
    const state = stepState.get(key);
    if (state.usages.length === 0) {
      // A step that started but never produced usage is an interrupted step.
      if (state.startedAt !== null) skippedNoUsage.push(key);
      continue;
    }
    let previousEnd = state.startedAt;
    let ordinal = 0;
    for (const entry of state.usages) {
      ordinal += 1;
      const startFor = entry === state.usages[0] ? state.startedAt : previousEnd;
      const durationMs = entry.endedAt !== null && startFor !== null && entry.endedAt >= startFor ? entry.endedAt - startFor : null;
      requests.push({
        turn: state.turn,
        step: state.step,
        ordinal,
        model: entry.model,
        provider: entry.provider,
        raw: entry.raw,
        // lens caliber: input includes cache; total stays input + output.
        inputTokens: entry.raw.inputTokens + entry.raw.cacheReadTokens,
        cacheReadTokens: entry.raw.cacheReadTokens,
        cacheWriteTokens: entry.raw.cacheWriteTokens,
        outputTokens: entry.raw.outputTokens,
        totalTokens: entry.raw.inputTokens + entry.raw.cacheReadTokens + entry.raw.outputTokens,
        startedAt: startFor,
        endedAt: entry.endedAt,
        durationMs,
        // First-token latency is only meaningful for the first request of a step.
        ttftMs: entry === state.usages[0] ? durationMs : null,
      });
      if (entry.endedAt !== null) previousEnd = entry.endedAt;
    }
  }

  return {
    session,
    requests,
    steps: {
      total: stepOrder.length,
      withUsage: stepOrder.length - skippedNoUsage.length,
      skippedNoUsage,
    },
    badLines,
  };
}

export function normalizeDsh(request, { sessionId = null, cwd = null, relPath = null } = {}) {
  const sessionKey = sessionId ?? (relPath ? `file:${relPath}` : 'file:unknown');
  // A step can carry several usage-bearing messages; the ordinal keeps keys
  // unique without dragging timestamps into the id.
  const eventId = `${sessionKey}:${request.turn}:${request.step}:${request.ordinal ?? 1}`;
  return {
    source: 'dsh',
    event_id: eventId,
    session_id: sessionId,
    project_key: projectKeyFromPath(cwd),
    project_path: cwd,
    agent_role: 'main',
    model_raw: request.model,
    model_display: request.model,
    provider: request.provider,
    ts_utc: request.endedAt !== null ? new Date(request.endedAt).toISOString() : null,
    input_tokens: request.inputTokens,
    cache_read_tokens: request.cacheReadTokens,
    cache_write_tokens: request.cacheWriteTokens,
    output_tokens: request.outputTokens,
    reasoning_tokens: null,
    total_tokens: request.totalTokens,
    token_quality: 'recorded',
    ttft_ms: request.ttftMs,
    duration_ms: request.durationMs,
    timing_quality: 'approx',
    credits: null,
    status: 'completed',
    stop_reason: null,
    raw_ref: `${relPath ?? 'session.v4.jsonl.zstd'}:${eventId}`,
  };
}

export function extractSessionEvents(records) {
  const parsed = parseDshSession(records);
  if (!parsed.session) return [];
  return parsed.requests.map((request) =>
    normalizeDsh(request, {
      sessionId: parsed.session.id,
      cwd: parsed.session.cwd,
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
  for (const proj of entries) {
    if (!proj.isDirectory()) continue;
    const projDir = path.join(rootDir, proj.name);
    let sessions;
    try {
      sessions = await fs.readdir(projDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const sess of sessions) {
      if (!sess.isDirectory()) continue;
      const file = path.join(projDir, sess.name, 'session.v4.jsonl.zstd');
      let stat;
      try {
        stat = await fs.stat(file);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      // Keep zero-byte files: a truncated session still has to be reported as
      // rotated so its stale events are removed.
      files.push({
        path: file,
        relPath: `${proj.name}/${sess.name}/session.v4.jsonl.zstd`,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      });
    }
  }
  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return files;
}

export const dshAdapter = defineAdapter({
  id: 'dsh',
  label: 'DSH',

  async discover(sourceConfig = {}) {
    const sessionsDir = sourceConfig.sessionsDir;
    if (!sessionsDir) return { available: false, reason: 'sessionsDir not configured', files: [] };
    assertZstdAvailable();
    const files = await walkSessions(sessionsDir);
    return { available: files.length > 0, sessionsDir, files };
  },

  async readIncremental(cursor = {}, sourceConfig = {}, discovery = {}) {
    const files = discovery.files ?? (await walkSessions(sourceConfig.sessionsDir));
    const prevFiles = cursor?.files ?? {};
    // v1 cursors have no parserVersion. A cold start under a new parser version
    // also rebuilds, so a freshly created database never mixes calibers.
    const staleParser = (cursor?.parserVersion ?? 1) < PARSER_VERSION;
    const nextFiles = {};
    const events = [];
    const rotatedFiles = [];
    // Files we could not read are kept out of scannedFiles: purging them would
    // drop history the rebuild cannot re-emit in this pass. Without a cursor
    // entry the next run re-reads them whole and the unique key dedupes.
    const unreadable = new Set();
    let bytesRead = 0;
    let badFrames = 0;
    let badLines = 0;
    let stepsTotal = 0;
    let stepsWithUsage = 0;
    const skippedNoUsage = [];

    for (const file of files) {
      const prev = prevFiles[file.relPath];
      const rotated = prev !== undefined && (file.size < prev.size || file.size === 0);
      // Multi-frame files are decoded whole: the frame boundary is the only safe
      // resume unit, and per-file decode measured ~55 ms on a 9 MB session.
      if (prev && !rotated && !staleParser && prev.size === file.size && prev.mtimeMs === file.mtimeMs) {
        nextFiles[file.relPath] = { ...prev };
        continue;
      }
      if (rotated) rotatedFiles.push(file.relPath);

      let buffer;
      try {
        buffer = await fs.readFile(file.path);
        bytesRead += buffer.length;
      } catch {
        unreadable.add(file.relPath);
        // Incremental runs keep the old cursor so the tail is retried next
        // round; a rebuild must not, or the purged rows would never come back.
        if (prev && !rotated && !staleParser) nextFiles[file.relPath] = { ...prev };
        continue;
      }

      const frames = splitFrames(buffer).length;
      let text = '';
      if (rotated || staleParser || !prev) {
        text = decodeFrames(buffer, { onBadFrame: () => { badFrames += 1; } });
      } else {
        // Only decode frames that appeared after the last read. Frames are
        // contiguous, so decoding the tail is enough to pick up new records.
        const offsets = splitFrames(buffer);
        const startIndex = Math.min(prev.frames ?? 0, offsets.length);
        text = decodeFrames(buffer, {
          starts: offsets.slice(startIndex),
          onBadFrame: () => { badFrames += 1; },
        });
      }

      // A whole-file decode that yields nothing from a non-empty file means
      // every frame was torn. Treat it like an unreadable file: purging it on
      // rebuild would drop real history that this pass cannot re-emit.
      if ((rotated || staleParser || !prev) && file.size > 0 && text.length === 0) {
        unreadable.add(file.relPath);
        continue;
      }

      const parsed = parseDshSession(text);
      badLines += parsed.badLines;
      stepsTotal += parsed.steps.total;
      stepsWithUsage += parsed.steps.withUsage;
      for (const key of parsed.steps.skippedNoUsage) skippedNoUsage.push(`${file.relPath}:${key}`);

      if (parsed.session || (rotated ? true : text.length > 0)) {
        // A whole-file decode carries the session header, but a session file
        // without one must fall back to the cached identity rather than drop
        // to the `file:` key (which would mint a second set of event ids).
        const identity = parsed.session ?? (rotated || staleParser || !prev
          ? {}
          : {
              id: prev.sessionId ?? null,
              cwd: prev.cwd ?? null,
            });
        for (const request of parsed.requests) {
          events.push({ request, session: identity, relPath: file.relPath });
        }
        nextFiles[file.relPath] = {
          size: file.size,
          mtimeMs: file.mtimeMs,
          frames,
          sessionId: identity.id ?? null,
          cwd: identity.cwd ?? null,
        };
      } else {
        nextFiles[file.relPath] = {
          size: file.size,
          mtimeMs: file.mtimeMs,
          frames,
          sessionId: prev?.sessionId ?? null,
          cwd: prev?.cwd ?? null,
        };
      }
    }

    // A multi-frame file is decoded whole on rebuild, so the events above are
    // the complete history of every readable file. scannedFiles scopes the
    // purge to exactly those files: sessions deleted upstream keep their rows
    // (lens is an archive) and unreadable ones are retried instead of purged.
    const rebuild = files.length > 0 && (rotatedFiles.length > 0 || staleParser);
    return {
      events,
      cursor: { files: nextFiles, parserVersion: PARSER_VERSION },
      filesScanned: files.length,
      bytesRead,
      badLines,
      rotatedFiles,
      rebuild,
      scannedFiles: files.map((file) => file.relPath).filter((relPath) => !unreadable.has(relPath)),
      coverage: {
        steps: stepsTotal,
        stepsWithUsage,
        skippedNoUsage,
        missingUsage: stepsTotal - stepsWithUsage,
        badFrames,
        rebuild,
      },
    };
  },

  normalize(raw, sourceConfig = {}) {
    if (!raw?.request) return null;
    const session = raw.session ?? {};
    return normalizeDsh(raw.request, {
      sessionId: session.id ?? null,
      cwd: session.cwd ?? null,
      relPath: raw.relPath ?? null,
    });
  },
});
