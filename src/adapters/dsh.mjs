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

import { defineChunkedAdapter, needsParserUpgrade, nextUpgradeVersion } from './base.mjs';
import { MAX_SNAPSHOT_BYTES, assertFileSnapshot, createSnapshotGuard, hasFileTracking, inspectFile, isReplacement, readBoundaryAnchor, readFileSnapshot } from './file-state.mjs';
import { toInt } from './util.mjs';
import { projectKeyFromPath } from '../report/project-key.mjs';
import { toIsoFromMs } from '../time.mjs';

const FRAME_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

// Bump when parse semantics change: cursors written by an older parser trigger
// a one-time full rebuild so history is re-emitted under the new caliber.
// v1 cursors carried only `files`; v2 adds the version and the rebuild contract
// (scannedFiles) that lets the store purge exactly what was re-read.
// v3 stores the parse state per file (model selection + unfinished steps): the
// incremental read may cut between `step/start` and its usage, which used to
// erase the model and timing of every frame-crossing request.
// v4 also reads `request/header.config` as the model source: sessions that never
// wrote a `model/selection` used to land every request under a null model.
// v5 counts only successfully decoded frames in the cursor (a torn tail frame
// used to advance the resume index, so its completed content was skipped
// forever) and judges torn frames by structure, not by whether the runtime
// throws (Node >= 24.15 returns an empty buffer / silent prefix for torn input).
// v6 tracks step/start independently of its timestamp so coverage remains true
// for undated starts and does not count orphan step/end records.
// v7 reads the first stream block time: ttft is the wait from step start to
// that block and generation is the rest of the window. v6 stored the whole
// window as ttft, which made ttft and duration the same number.
// v8 rejects replayed streams whose block times collapse to the completion
// instant (one or two distinct values): they have no usable first-block anchor.
// v9 also rejects batch deliveries whose block times span under 10 ms; v10
// rejects any split implying a physically impossible output rate.
const PARSER_VERSION = 10;

// Record types that only make sense attached to a turn/step pair. A record of
// one of these kinds whose turn/step cannot be read is a lost record, not a
// benign turn-level event (D49).
const STEP_SCOPED_TYPES = new Set([
  'step/start',
  'step/end',
  'assistant/message',
  'assistant/chunk',
  'tool/call',
  'tool/result',
]);

const MAX_ZSTD_FRAMES = 100000;
export const MAX_ZSTD_DECODED_BYTES = 256 * 1024 * 1024;
// A streamed response cannot emit this many tokens per second. Records above
// it are batch deliveries: dsh rewrites the block times so the "generation"
// span says nothing about the real output speed. The observed ceiling across
// live sources is under 1300 t/s, so 5000 only catches the impossible.
const MAX_STREAM_TPS = 5000;

// Byte offsets of every zstd frame start in a buffer.
export function splitFrames(buffer, from = 0, { maxFrames = MAX_ZSTD_FRAMES } = {}) {
  const starts = [];
  let i = buffer.indexOf(FRAME_MAGIC, from);
  while (i !== -1) {
    starts.push(i);
    if (starts.length > maxFrames) throw new Error(`zstd frame limit exceeded (${maxFrames})`);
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

// A zstd frame's on-wire size, parsed from its headers; null when the buffer
// holds fewer bytes than the frame claims (a torn tail). The magic scan alone
// cannot tell a complete frame from a half-written one: Node's decompressor
// silently returns a prefix (or an empty buffer) for truncated input instead
// of throwing, so completeness must be judged from the frame structure.
// Layout: magic(4) + FHD(1) + [window(1)] + [dictId(0-4)] + [contentSize(0-8)]
// + blocks(3-byte header each) + [checksum(4)].
export function frameLength(buffer, from) {
  const b = buffer;
  if (from + 5 > b.length) return null;
  const fhd = b[from + 4];
  const singleSegment = Boolean(fhd & 0x20);
  const checksumFlag = Boolean(fhd & 0x04);
  const dictIdFlag = fhd & 0x03;
  const fcsFlag = (fhd >> 6) & 0x03;
  let pos = from + 5;
  if (!singleSegment) pos += 1; // window descriptor
  pos += [0, 1, 2, 4][dictIdFlag];
  let contentSizeBytes = [0, 2, 4, 8][fcsFlag];
  if (fcsFlag === 0 && singleSegment) contentSizeBytes = 1;
  pos += contentSizeBytes;
  if (pos > b.length) return null;
  // Walk the block chain: each 3-byte little-endian header carries last/type/size.
  for (;;) {
    if (pos + 3 > b.length) return null;
    const header = b[pos] | (b[pos + 1] << 8) | (b[pos + 2] << 16);
    pos += 3;
    const last = Boolean(header & 0x01);
    const type = (header >> 1) & 0x03;
    const size = header >> 3;
    if (type === 3) return null; // reserved block type: not a valid frame
    const blockBytes = type === 0 ? size : type === 1 ? 1 : size; // raw / RLE / compressed
    pos += blockBytes;
    if (pos > b.length) return null;
    if (last) break;
  }
  if (checksumFlag) pos += 4;
  return pos > b.length ? null : pos - from;
}

// Decode every frame and concatenate. Frames that fail (a half-written tail)
// are skipped and counted so the caller can report them. Returns the decoded
// text plus the index just past the last GOOD frame (`nextIndex`, an index into
// the offsets array, not a count): the cursor must resume after the last good
// frame even when a bad frame sits in the middle, never re-decoding good frames
// nor skipping a torn one whose completed content arrives in a later read.
export function decodeFrames(buffer, { onBadFrame = null, starts = null, maxDecodedBytes = MAX_ZSTD_DECODED_BYTES } = {}) {
  assertZstdAvailable();
  const offsets = starts ?? splitFrames(buffer);
  let text = '';
  let decodedBytes = 0;
  let decoded = 0;
  let nextIndex = 0;
  for (let n = 0; n < offsets.length; n += 1) {
    const from = offsets[n];
    const to = n + 1 < offsets.length ? offsets[n + 1] : buffer.length;
    // A structurally incomplete frame is torn even when the runtime would
    // return a silent prefix for it; never decode it or count it as good.
    const size = frameLength(buffer, from);
    if (size === null || from + size > to) {
      onBadFrame?.();
      continue;
    }
    try {
      const out = zlib.zstdDecompressSync(buffer.subarray(from, from + size));
      decodedBytes += out.length;
      if (decodedBytes > maxDecodedBytes) {
        throw new Error(`zstd decoded size limit exceeded (${maxDecodedBytes} bytes)`);
      }
      text += out.toString('utf8');
      decoded += 1;
      nextIndex = n + 1;
    } catch (error) {
      // A real decoder error is one bad frame; a size-limit breach must abort
      // the file instead of being swallowed as a bad frame (D152).
      if (/limit exceeded/.test(String(error?.message))) throw error;
      onBadFrame?.();
    }
  }
  return { text, decoded, nextIndex };
}

// Walk a decoded session and collect per-step facts. Pure: no file IO.
const PARSE_STATE_VERSION = 1;

// `assistant/message.data.stream` is a list of block/chunk events; the first
// entry's `time` / `time0` is when the model produced its first block. Only
// those timestamps are read — the delta payloads stay in the source file.
// Some dsh paths replay a response and rewrite every block time to the
// completion instant, or deliver a batch in one shot: their block times span
// only a millisecond or two even though hundreds of tokens arrived. Those
// records describe no stream, so the first block cannot split wait from
// generation. Genuine streams spread block times over tens of milliseconds at
// least (a real streamed response cannot finish 100+ tokens inside 10 ms).
function firstStreamTime(stream) {
  if (!Array.isArray(stream)) return null;
  const times = new Set();
  for (const entry of stream) {
    if (!entry || typeof entry !== 'object') continue;
    for (const value of [entry.time, entry.time0]) {
      if (Number.isFinite(value)) times.add(value);
    }
  }
  if (times.size < 3) return null;
  let first = null;
  let last = null;
  for (const value of times) {
    if (first === null || value < first) first = value;
    if (last === null || value > last) last = value;
  }
  if (last - first < 10) return null;
  return first;
}

function emptyParseState() {
  return { version: PARSE_STATE_VERSION, model: null, provider: null, modelByTurn: {}, steps: {} };
}

// The cursor round-trips through SQLite, so the resume state must be plain
// JSON: primitives, one object per turn, one entry per unfinished step.
function restoreParseState(value) {
  if (!value || typeof value !== 'object') return emptyParseState();
  const steps = {};
  for (const [key, step] of Object.entries(value.steps ?? {})) {
    if (!step || typeof step !== 'object') continue;
    steps[key] = {
      turn: toInt(step.turn),
      step: toInt(step.step),
      startedAt: toInt(step.startedAt),
      started: step.started ?? true,
      lastEnd: toInt(step.lastEnd),
      emitted: toInt(step.emitted) ?? 0,
    };
  }
  return {
    version: PARSE_STATE_VERSION,
    model: value.model ?? null,
    provider: value.provider ?? null,
    modelByTurn: value.modelByTurn && typeof value.modelByTurn === 'object' ? { ...value.modelByTurn } : {},
    steps,
  };
}

// `prevState` is the resume point of an incremental read. A zstd frame is the
// only safe cut, so `model/selection` and a step's `step/start` routinely land
// in an earlier frame than the usage that needs them; without this carry-over
// every increment started from an empty model and produced null ttft/duration.
export function parseDshSession(input, prevState = null) {
  const records = typeof input === 'string' ? input.split('\n').filter((line) => line.trim() !== '') : (input ?? []);
  const resume = restoreParseState(prevState);

  let session = null;
  let badLines = 0;
  const touched = new Map();
  const order = [];

  const touch = (turn, step) => {
    const key = `${turn}:${step}`;
    let stepState = touched.get(key);
    if (!stepState) {
      const saved = resume.steps[key];
      stepState = {
        key,
        turn,
        step,
        startedAt: saved?.startedAt ?? null,
        started: saved?.started ?? false,
        lastEnd: saved?.lastEnd ?? null,
        // Ordinals continue from the previous frame, so an event id never
        // restarts at 1 and collides with an already stored request.
        emitted: saved?.emitted ?? 0,
        endedAt: null,
        closed: false,
        usages: [],
      };
      touched.set(key, stepState);
      order.push(stepState);
    }
    return stepState;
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
      resume.model = data.model ?? resume.model;
      resume.provider = data.provider ?? resume.provider;
      const selectedTurn = toInt(data.turn);
      if (selectedTurn !== null) resume.modelByTurn[selectedTurn] = { model: resume.model, provider: resume.provider };
      continue;
    }
    if (record.type === 'request/header') {
      // Many sessions never write model/selection (it appears on a user switch);
      // the header carries the model actually dispatched, so it wins when both
      // exist. Without this every request of such a session had a null model.
      const config = data.header?.config;
      if (config?.model) resume.model = config.model;
      if (config?.provider) resume.provider = config.provider;
      const headerTurn = toInt(data.turn);
      if (headerTurn !== null) resume.modelByTurn[headerTurn] = { model: resume.model, provider: resume.provider };
      continue;
    }

    // `Number.isFinite` rejects numeric strings, so a runtime that serialized
    // turn/step as "1" made every such record vanish without a trace (D49).
    const turn = toInt(data.turn);
    const step = toInt(data.step);
    if (turn === null || step === null) {
      // Turn-level records (turn/start, turn/end) legitimately carry no step;
      // only a step-scoped record that cannot be placed is a bad line.
      if (STEP_SCOPED_TYPES.has(record.type)) badLines += 1;
      continue;
    }
    const stepState = touch(turn, step);
    const turnModel = resume.modelByTurn[turn] ?? { model: resume.model, provider: resume.provider };

    if (record.type === 'step/start') {
      stepState.started = true;
      if (time !== null) stepState.startedAt = time;
      continue;
    }
    if (record.type === 'assistant/message') {
      if (time !== null) stepState.endedAt = time;
      const usage = data.usage;
      if (usage && toInt(usage.inputTokens) !== null && toInt(usage.outputTokens) !== null) {
        stepState.usages.push({
          raw: {
            inputTokens: toInt(usage.inputTokens),
            outputTokens: toInt(usage.outputTokens),
            totalTokens: toInt(usage.totalTokens),
            cacheReadTokens: toInt(usage.cacheReadTokens) ?? 0,
            cacheWriteTokens: toInt(usage.cacheWriteTokens) ?? 0,
          },
          endedAt: time,
          firstChunkAt: firstStreamTime(data.stream),
          model: data.message?.model ?? turnModel.model,
          provider: turnModel.provider,
        });
      }
      continue;
    }
    if (record.type === 'step/end') {
      stepState.closed = true;
      if (stepState.endedAt === null && time !== null) stepState.endedAt = time;
    }
  }

  const requests = [];
  const skippedNoUsage = [];
  // Steps seen in an earlier frame stay in the cursor until they close, so a
  // step's start time and emitted count survive an arbitrary number of frames.
  const nextSteps = { ...resume.steps };
  let withUsage = 0;

  for (const stepState of order) {
    if (stepState.usages.length === 0) {
      // A step that started but never produced usage is an interrupted step.
      // One that already emitted requests is merely waiting for its step/end.
      if (stepState.started && stepState.emitted === 0) skippedNoUsage.push(stepState.key);
      if (stepState.closed) {
        delete nextSteps[stepState.key];
      } else {
        // Still open: keep the start time so the next frame can time its reply.
        nextSteps[stepState.key] = {
          turn: stepState.turn,
          step: stepState.step,
          startedAt: stepState.startedAt,
          started: stepState.started,
          lastEnd: stepState.lastEnd,
          emitted: stepState.emitted,
        };
      }
      continue;
    }

    if (stepState.started) withUsage += 1;
    let previousEnd = stepState.lastEnd ?? stepState.startedAt;
    let ordinal = stepState.emitted;
    for (const entry of stepState.usages) {
      ordinal += 1;
      const startFor = previousEnd;
      const durationMs = entry.endedAt !== null && startFor !== null && entry.endedAt >= startFor ? entry.endedAt - startFor : null;
      // The first stream block splits the window into wait + generation. A
      // block outside [start, end] means the anchors disagree; keep the whole
      // window as the lower bound instead of minting a fake split.
      const anchored =
        entry.firstChunkAt !== null &&
        startFor !== null &&
        entry.endedAt !== null &&
        entry.firstChunkAt >= startFor &&
        entry.firstChunkAt < entry.endedAt;
      const generationCandidate = anchored ? entry.endedAt - entry.firstChunkAt : null;
      // Batch deliveries pass the anchor checks but describe no stream; their
      // implied rate is physically impossible, so fall back to the whole window.
      const streamed =
        generationCandidate !== null &&
        generationCandidate > 0 &&
        (entry.raw.outputTokens * 1000) / generationCandidate <= MAX_STREAM_TPS;
      const generationMs = streamed ? generationCandidate : durationMs;
      requests.push({
        turn: stepState.turn,
        step: stepState.step,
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
        generationMs,
        // First-token latency is only meaningful for the first request of a step,
        // and the ordinal continues across frames, so this stays global.
        ttftMs: ordinal === 1 && streamed ? entry.firstChunkAt - startFor : null,
      });
      if (entry.endedAt !== null) previousEnd = entry.endedAt;
    }

    if (stepState.closed) {
      delete nextSteps[stepState.key];
    } else {
      nextSteps[stepState.key] = {
        turn: stepState.turn,
        step: stepState.step,
        startedAt: stepState.startedAt,
        started: stepState.started,
        lastEnd: previousEnd,
        emitted: ordinal,
      };
    }
  }

  return {
    session,
    requests,
    steps: {
      total: order.filter((stepState) => stepState.started).length,
      withUsage,
      skippedNoUsage,
    },
    badLines,
    state: {
      version: PARSE_STATE_VERSION,
      model: resume.model,
      provider: resume.provider,
      modelByTurn: resume.modelByTurn,
      steps: nextSteps,
    },
  };
}

export function normalizeDsh(request, { sessionId = null, cwd = null, relPath = null } = {}) {
  const sessionKey = sessionId ?? (relPath ? `file:${relPath}` : 'file:unknown');
  // A step can carry several usage-bearing messages; the ordinal keeps keys
  // unique without dragging timestamps into the id.
  const eventId = `${sessionKey}:${request.turn}:${request.step}:${request.ordinal ?? 1}`;
  // Generation excludes the first-block wait when the stream anchor exists;
  // without it the whole window is only a lower bound.
  const outputTps =
    request.generationMs !== null && request.generationMs > 0 && request.outputTokens !== null
      ? (request.outputTokens * 1000) / request.generationMs
      : request.durationMs !== null && request.durationMs > 0 && request.outputTokens !== null
        ? (request.outputTokens * 1000) / request.durationMs
        : null;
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
    ts_utc: request.endedAt !== null ? toIsoFromMs(request.endedAt) : null,
    input_tokens: request.inputTokens,
    cache_read_tokens: request.cacheReadTokens,
    cache_write_tokens: request.cacheWriteTokens,
    output_tokens: request.outputTokens,
    reasoning_tokens: null,
    total_tokens: request.totalTokens,
    token_quality: 'recorded',
    ttft_ms: request.ttftMs,
    duration_ms: request.durationMs,
    generation_ms: request.generationMs ?? null,
    output_tps: outputTps,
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
      try {
        // Keep zero-byte files: a truncated session still has to be reported as
        // rotated so its stale events are removed.
        files.push(await inspectFile(file, `${proj.name}/${sess.name}/session.v4.jsonl.zstd`));
      } catch {
        continue;
      }
    }
  }
  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return files;
}

export const dshAdapter = defineChunkedAdapter({
  id: 'dsh',
  chunked: true, // 多帧 zstd + open step/model selection 续接（D02 同族，parseState 契约）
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
    const staleParser = needsParserUpgrade(cursor?.parserVersion, PARSER_VERSION, 1);
    const nextFiles = {};
    const events = [];
    const rotatedFiles = [];
    // Files we could not read are kept out of scannedFiles: purging them would
    // drop history the rebuild cannot re-emit in this pass. Without a cursor
    // entry the next run re-reads them whole and the unique key dedupes.
    const unreadable = new Set();
    const errors = [];
    const snapshots = [];
    let bytesRead = 0;
    let badFrames = 0;
    let badLines = 0;
    let stepsTotal = 0;
    let stepsWithUsage = 0;
    const skippedNoUsage = [];

    for (const file of files) {
      const prev = prevFiles[file.relPath];
      // One rotation rule for every source (ARCH-03). The inline copy here was
      // narrower: it required an equal size for a changed head and never saw a
      // truncation because dsh cursors have no line offset. `isReplacement`
      // now falls back to the tracked size, so both cases are covered.
      let rotated = isReplacement(prev, file);
      if (!rotated && prev?.anchor && (prev.anchorOffset ?? prev.size) > 0) {
        try {
          rotated = await readBoundaryAnchor(file.path, prev.anchorOffset ?? prev.size) !== prev.anchor;
        } catch (error) {
          errors.push(`${file.relPath}: ${error?.message ?? error}`);
          unreadable.add(file.relPath);
          if (prev && !staleParser) nextFiles[file.relPath] = { ...prev };
          continue;
        }
      }
      // Multi-frame files are decoded whole: the frame boundary is the only safe
      // resume unit, and per-file decode measured ~55 ms on a 9 MB session.
      if (prev && !rotated && !staleParser && hasFileTracking(prev) && prev.size === file.size && prev.mtimeMs === file.mtimeMs
        && prev.identity === file.identity && prev.head === file.head) {
        nextFiles[file.relPath] = { ...prev };
        continue;
      }
      if (rotated) rotatedFiles.push(file.relPath);

      // Frames are decoded whole, so the read is one Buffer: a runaway session
      // file would OOM the collector process instead of failing one source.
      // Report it per file and keep the old cursor so the tail is retried.
      if (file.size > MAX_SNAPSHOT_BYTES) {
        errors.push(`${file.relPath}: file_too_large: ${file.size} bytes exceeds the ${MAX_SNAPSHOT_BYTES} byte read limit`);
        unreadable.add(file.relPath);
        if (prev && !rotated && !staleParser) nextFiles[file.relPath] = { ...prev };
        continue;
      }

      let snapshot;
      try {
        snapshot = await readFileSnapshot(file, 0);
        if (snapshot.bytesRead > MAX_SNAPSHOT_BYTES) {
          errors.push(`${file.relPath}: file_too_large: ${snapshot.bytesRead} bytes exceeds the ${MAX_SNAPSHOT_BYTES} byte read limit`);
          unreadable.add(file.relPath);
          if (prev && !rotated && !staleParser) nextFiles[file.relPath] = { ...prev };
          continue;
        }
        bytesRead += snapshot.bytesRead;
      } catch (error) {
        errors.push(`${file.relPath}: ${error?.message ?? error}`);
        unreadable.add(file.relPath);
        // Incremental runs keep the old cursor so the tail is retried next
        // round; a rebuild must not, or the purged rows would never come back.
        if (prev && !rotated && !staleParser) nextFiles[file.relPath] = { ...prev };
        continue;
      }
      const buffer = snapshot.buffer;

      let offsets;
      let text = '';
      let resumeIndex = 0;
      try {
        offsets = splitFrames(buffer);
        if (rotated || staleParser || !prev) {
          const result = decodeFrames(buffer, { onBadFrame: () => { badFrames += 1; } });
          text = result.text;
          resumeIndex = result.nextIndex;
        } else {
          // Only decode frames that appeared after the last GOOD frame. The
          // cursor stores an offsets index (not a good-frame count), so a torn
          // tail stays in the resume window and a mid-file bad frame never makes
          // the next read re-decode already-consumed good frames.
          const startIndex = Math.min(prev.frames ?? 0, offsets.length);
          const result = decodeFrames(buffer, {
            starts: offsets.slice(startIndex),
            onBadFrame: () => { badFrames += 1; },
          });
          text = result.text;
          resumeIndex = startIndex + result.nextIndex;
        }
      } catch (error) {
        errors.push(`${file.relPath}: ${error?.message ?? error}`);
        unreadable.add(file.relPath);
        if (prev && !rotated && !staleParser) nextFiles[file.relPath] = { ...prev };
        continue;
      }

      // A whole-file decode that yields nothing from a non-empty file means
      // every frame was torn. Treat it like an unreadable file: purging it on
      // rebuild would drop real history that this pass cannot re-emit.
      if ((rotated || staleParser || !prev) && file.size > 0 && text.length === 0) {
        // Report it as well as skipping it: `unreadable` alone only keeps the
        // purge honest, while the source would still look healthy in the UI
        // (ROB-05).
        errors.push(`${file.relPath}: no decodable frames`);
        unreadable.add(file.relPath);
        continue;
      }

      // A whole-file decode starts from scratch; an incremental one resumes the
      // model selection and unfinished steps stored by the previous read.
      const resumeFrom = rotated || staleParser || !prev ? null : (prev.parseState ?? null);
      const parsed = parseDshSession(text, resumeFrom);
      badLines += parsed.badLines;
      stepsTotal += parsed.steps.total;
      stepsWithUsage += parsed.steps.withUsage;
      for (const key of parsed.steps.skippedNoUsage) skippedNoUsage.push(`${file.relPath}:${key}`);

      let anchor;
      const anchorOffset = offsets[resumeIndex] ?? snapshot.stat.size;
      try {
        anchor = await readBoundaryAnchor(file.path, anchorOffset);
        assertFileSnapshot(file, snapshot);
        snapshots.push({ file, snapshot });
      } catch (error) {
        errors.push(`${file.relPath}: ${error?.message ?? error}`);
        unreadable.add(file.relPath);
        if (prev && !rotated && !staleParser) nextFiles[file.relPath] = { ...prev };
        continue;
      }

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
          size: snapshot.stat.size,
          mtimeMs: snapshot.stat.mtimeMs,
          identity: snapshot.identity,
          head: snapshot.head,
          anchor,
          anchorOffset,
          frames: resumeIndex,
          sessionId: identity.id ?? null,
          cwd: identity.cwd ?? null,
          parseState: parsed.state,
        };
      } else {
        // No new content this tick: keep the previous resume index and parse
        // state untouched. Re-parsing empty text would prune open steps that
        // this read never touched, and resetting the index to 0 would re-decode
        // consumed frames on the next tick.
        nextFiles[file.relPath] = {
          size: snapshot.stat.size,
          mtimeMs: snapshot.stat.mtimeMs,
          identity: snapshot.identity,
          head: snapshot.head,
          anchor,
          anchorOffset,
          frames: prev?.frames ?? resumeIndex,
          sessionId: prev?.sessionId ?? null,
          cwd: prev?.cwd ?? null,
          parseState: prev?.parseState ?? parsed.state,
        };
      }
    }

    // A multi-frame file is decoded whole on rebuild, so the events above are
    // the complete history of every readable file. scannedFiles scopes the
    // purge to exactly those files: sessions deleted upstream keep their rows
    // (lens is an archive) and unreadable ones are retried instead of purged.
    const rebuild = files.length > 0 && (rotatedFiles.length > 0 || staleParser);
    const upgradeComplete = !staleParser || unreadable.size === 0;
    return {
      events,
      // ARCH-04: the read side treats a missing version as floor 1, so the
      // write side must record the same floor. Writing 0 made the same cursor
      // mean two different things depending on which side read it.
      cursor: { files: nextFiles, parserVersion: nextUpgradeVersion(cursor?.parserVersion, PARSER_VERSION, upgradeComplete, 1) },
      filesScanned: files.length,
      bytesRead,
      badLines,
      errors,
      guard: createSnapshotGuard(snapshots),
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
