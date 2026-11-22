import { promises as fs } from 'node:fs';
import path from 'node:path';

import { defineAdapter } from './base.mjs';
import { wallTimeToUtc } from '../time.mjs';

const END_MARKER = 'qua.end:';
const START_MARKER = 'qua.start:';
const ENQUEUE_MARKER = 'qua.enqueue:';
const PREFIX_RE = /^\[(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2}):(\d{2})\.(\d{3})\]/;
const PID_RE = /\[pid=(\d+)\]/;
// Bump when the coverage audit state shape changes: cursors written before the
// audit existed trigger a one-time full rescan so totals are not stuck at zero.
// v2 switches the id lists from arrays to Sets (O(1) dedup instead of O(n)
// includes per line, D13); v1 array cursors are upgraded in place on load, no
// rescan needed — the id content is identical.
const AUDIT_VERSION = 2;

async function walkLogs(rootDir) {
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
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.log')) continue;
      let stat;
      try {
        stat = await fs.stat(full);
      } catch {
        continue;
      }
      const relPath = path.relative(rootDir, full).split(path.sep).join('/');
      files.push({ path: full, relPath, size: stat.size, mtimeMs: stat.mtimeMs });
    }
  }

  await walk(rootDir);
  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return files;
}

function parsePrefix(line) {
  const match = PREFIX_RE.exec(line);
  if (!match) return null;
  return {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
    hour: Number(match[4]),
    minute: Number(match[5]),
    second: Number(match[6]),
    millisecond: Number(match[7]),
  };
}

function extractPayload(line, marker) {
  const markerIndex = line.indexOf(marker);
  if (markerIndex < 0) return null;
  const start = line.indexOf('{', markerIndex + marker.length);
  if (start < 0) return null;
  return JSON.parse(line.slice(start).trim());
}

function projectKeyFromName(relPath) {
  const base = path.posix.basename(relPath).replace(/\.log$/i, '');
  const separator = base.indexOf('__');
  return separator > 0 ? base.slice(0, separator) : base;
}

function collectChunkStats(payload) {
  const stats = {};
  for (const [key, value] of Object.entries(payload)) {
    if (key.startsWith('interval_')) stats[key] = value;
  }
  return Object.keys(stats).length > 0 ? stats : null;
}

function toInt(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? Math.trunc(num) : null;
}

export function normalizeWorkBuddy(raw, { timezone = 'Asia/Shanghai', source = 'workbuddy' } = {}) {
  const payload = raw?.payload ?? raw ?? {};
  const relPath = raw?.relPath ?? '';
  const lineNo = raw?.lineNo ?? 0;

  const messageId = payload.message_id || null;
  const eventId =
    messageId ||
    (payload.conversation_request_id ? `${payload.conversation_request_id}:${lineNo}` : null) ||
    `${relPath}:${lineNo}`;

  const promptTokens = toInt(payload.prompt_tokens);
  const completionTokens = toInt(payload.completion_tokens);
  const totalCost = toInt(payload.total_cost_ms);
  const ttft = toInt(payload.ttft_ms);
  const generationMs = totalCost !== null && ttft !== null && totalCost >= ttft ? totalCost - ttft : null;
  const outputTps =
    completionTokens !== null && generationMs !== null && generationMs > 0
      ? (completionTokens * 1000) / generationMs
      : null;

  const finishFlag = payload.finish_flag || null;
  const status = payload.model_error ? 'error' : finishFlag === 'done' ? 'completed' : finishFlag || 'unknown';

  return {
    source,
    event_id: eventId,
    session_id: payload.conversation_id || null,
    project_key: projectKeyFromName(relPath),
    project_path: null,
    agent_role: payload.agent_name || 'main',
    model_raw: payload.model || null,
    model_display: payload.model || null,
    provider: 'workbuddy',
    ts_utc: raw?.tsUtc ?? null,
    input_tokens: promptTokens,
    cache_read_tokens: null,
    cache_write_tokens: null,
    output_tokens: completionTokens,
    reasoning_tokens: toInt(payload.think_total_tokens),
    text_output_tokens: toInt(payload.text_total_tokens),
    think_output_tokens: toInt(payload.think_total_tokens),
    total_tokens: toInt(payload.total_tokens),
    token_quality: 'recorded',
    ttft_ms: ttft,
    text_ttft_ms: toInt(payload.text_first_cost_ms),
    think_ttft_ms: toInt(payload.think_first_cost_ms),
    sse_connect_ms: toInt(payload.sse_connect_cost_ms),
    duration_ms: totalCost,
    generation_ms: generationMs,
    output_tps: outputTps,
    timing_quality: 'exact',
    chunk_stats_json: collectChunkStats(payload),
    credits: null,
    status,
    stop_reason: payload.finish_reason || null,
    raw_ref: `${relPath}:${lineNo}`,
  };
}

function emptyAudit() {
  return { enqueueIds: new Set(), startIds: new Set(), endIds: new Set(), startInfo: new Map(), pidChanges: [], lastQuaSeq: 0, quaSeq: 0 };
}

// The cursor round-trips through JSON, where Sets become arrays and Maps become
// objects. Restore them on load; a v1 array-based audit upgrades in place.
function cloneAudit(audit) {
  if (!audit) return emptyAudit();
  const toSet = (value) => value instanceof Set ? new Set(value) : new Set(value ?? []);
  const toMap = (value) => value instanceof Map ? new Map(value) : new Map(Object.entries(value ?? {}));
  return {
    enqueueIds: toSet(audit.enqueueIds),
    startIds: toSet(audit.startIds),
    endIds: toSet(audit.endIds),
    startInfo: toMap(audit.startInfo),
    pidChanges: (audit.pidChanges ?? []).map((c) => [...c]),
    lastQuaSeq: audit.lastQuaSeq ?? 0,
    quaSeq: audit.quaSeq ?? 0,
  };
}

// JSON-safe form for cursor persistence (Sets -> arrays, Map -> object).
function serializeAudit(audit) {
  return {
    enqueueIds: [...audit.enqueueIds],
    startIds: [...audit.startIds],
    endIds: [...audit.endIds],
    startInfo: Object.fromEntries(audit.startInfo),
    pidChanges: audit.pidChanges,
    lastQuaSeq: audit.lastQuaSeq,
    quaSeq: audit.quaSeq,
  };
}

// Cumulative coverage across all scanned files. qua.enqueue is the earliest
// request-level marker the log carries (SseMonitor enqueue precedes start;
// nothing earlier carries a message_id), so it serves as the denominator.
// Missing-end attribution: a later pid change in the same file proves the
// process restarted mid-request; a start on the file's last qua line may
// still be in flight (window edge); starts lost to rotation are kept apart.
// Coverage receives the SERIALIZED nextFiles (JSON-safe arrays/objects); the
// hot path iterates them directly and only the missing-end attribution
// converts to Sets/Maps, so a quiet tick allocates nothing extra.
function coverageTotals(filesState, rotatedMissingIds) {
  const enqueue = new Set();
  const start = new Set();
  const end = new Set();
  const attribution = { processRestart: [], windowEdge: [], noEndSamePid: [], rotated: [] };
  const states = Object.values(filesState).map((s) => s?.audit).filter(Boolean);
  // Global dedup walks the raw arrays/Sets directly — no per-file conversion
  // on the hot idle path (a quiet tick must stay cheap, D13).
  for (const a of states) {
    for (const id of a.enqueueIds ?? []) enqueue.add(id);
    for (const id of a.startIds ?? []) start.add(id);
    for (const id of a.endIds ?? []) end.add(id);
  }
  // Missing is a global property (an end may land in another file); the
  // attribution evidence stays per-file where the start was observed. Only
  // when something is missing do we pay for per-file Set/Map lookups (O(1)
  // per id instead of the pre-D13 find+includes quadratic scan).
  const missingEndIds = [...start].filter((id) => !end.has(id));
  if (missingEndIds.length > 0) {
    const indexed = states.map((a) => ({
      startIds: a.startIds instanceof Set ? a.startIds : new Set(a.startIds ?? []),
      endIds: a.endIds instanceof Set ? a.endIds : new Set(a.endIds ?? []),
      startInfo: a.startInfo instanceof Map ? a.startInfo : new Map(Object.entries(a.startInfo ?? {})),
      pidChanges: a.pidChanges ?? [],
      lastQuaSeq: a.lastQuaSeq ?? 0,
    }));
    for (const id of missingEndIds) {
      const a = indexed.find((s) => s.startIds.has(id) && !s.endIds.has(id));
      if (!a) continue;
      const info = a.startInfo.get(id);
      const laterChange = info ? a.pidChanges.find(([seq, pid]) => seq > info.seq && pid !== info.pid) : null;
      if (laterChange) attribution.processRestart.push(id);
      else if (info && info.seq === a.lastQuaSeq) attribution.windowEdge.push(id);
      else attribution.noEndSamePid.push(id);
    }
  }
  const rotatedSeen = new Set();
  for (const id of new Set(rotatedMissingIds)) {
    if (!end.has(id) && !rotatedSeen.has(id)) {
      rotatedSeen.add(id);
      attribution.rotated.push(id);
    }
  }
  return {
    enqueueUniqueIds: enqueue.size,
    startUniqueIds: start.size,
    endUniqueIds: end.size,
    missingEndIds,
    endNoStartIds: [...end].filter((id) => !start.has(id)),
    missingEndAttribution: attribution,
  };
}

export const workbuddyAdapter = defineAdapter({
  id: 'workbuddy',
  chunked: true, // qua.start/end 与审计游标跨读取续接（请求标记跨 tick 落盘）
  label: 'WorkBuddy 国内版',

  async discover(sourceConfig = {}) {
    const logsDir = sourceConfig.logsDir;
    if (!logsDir) return { available: false, reason: 'logsDir not configured', files: [] };
    const files = await walkLogs(logsDir);
    return { available: files.length > 0, logsDir, files };
  },

  async readIncremental(cursor = {}, sourceConfig = {}, discovery = {}) {
    const timezone = sourceConfig.timezone || 'Asia/Shanghai';
    const files = discovery.files ?? (await walkLogs(sourceConfig.logsDir));
    const prevFiles = cursor?.files ?? {};
    const nextFiles = {};
    const events = [];
    const rotatedFiles = [];
    const startIds = new Set();
    const endIds = new Set();
    const enqueueIds = new Set();
    let bytesRead = 0;
    let badLines = 0;
    let startLines = 0;
    let endLines = 0;
    let enqueueLines = 0;
    const rotatedMissingIds = new Set(cursor?.rotatedMissingIds ?? []);
    // Only a pre-audit cursor (version 0) forces a rescan; a v1 array audit is
    // upgraded in place by cloneAudit, no rescan needed (D13).
    const staleAudit = (cursor?.auditVersion ?? 0) < 1;

    for (const file of files) {
      const prev = prevFiles[file.relPath];
      const unchanged =
        !staleAudit && prev && prev.size === file.size && prev.mtimeMs === file.mtimeMs && prev.offset === file.size;

      if (unchanged) {
        nextFiles[file.relPath] = { ...prev };
        continue;
      }

      let offset = prev?.offset ?? 0;
      let lineBase = prev?.lines ?? 0;
      let audit = cloneAudit(prev?.audit);
      if (prev && file.size < prev.offset) {
        rotatedFiles.push(file.relPath);
        // Open starts lost to rotation keep their attribution across rescans.
        const prevEnds = prev.audit?.endIds instanceof Set ? prev.audit.endIds : new Set(prev.audit?.endIds ?? []);
        const prevStarts = prev.audit?.startIds instanceof Set ? prev.audit.startIds : new Set(prev.audit?.startIds ?? []);
        for (const id of prevStarts) {
          if (!prevEnds.has(id)) rotatedMissingIds.add(id);
        }
        offset = 0;
        lineBase = 0;
        audit = emptyAudit();
      } else if (staleAudit) {
        offset = 0;
        lineBase = 0;
        audit = emptyAudit();
      }

      const length = file.size - offset;
      if (length <= 0) {
        nextFiles[file.relPath] = { offset: file.size, size: file.size, mtimeMs: file.mtimeMs, lines: lineBase, audit: serializeAudit(audit) };
        continue;
      }

      let handle;
      let chunkText = '';
      try {
        handle = await fs.open(file.path, 'r');
        const buffer = Buffer.alloc(length);
        const { bytesRead: read } = await handle.read(buffer, 0, length, offset);
        bytesRead += read;
        chunkText = buffer.subarray(0, read).toString('utf8');
      } catch {
        nextFiles[file.relPath] = prev
          ? { ...prev }
          : { offset: 0, size: file.size, mtimeMs: file.mtimeMs, lines: 0, audit: serializeAudit(emptyAudit()) };
        continue;
      } finally {
        await handle?.close().catch(() => {});
      }

      const lastNewline = chunkText.lastIndexOf('\n');
      const consumable = lastNewline >= 0 ? chunkText.slice(0, lastNewline + 1) : '';
      const consumedBytes = Buffer.byteLength(consumable, 'utf8');
      const lines = consumable.length > 0 ? consumable.split('\n') : [];
      if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

      let lineNo = lineBase;
      for (const line of lines) {
        lineNo += 1;
        if (!line) continue;
        const isEnd = line.includes(END_MARKER);
        const isStart = line.includes(START_MARKER);
        const isEnqueue = !isEnd && !isStart && line.includes(ENQUEUE_MARKER);
        if (!isEnd && !isStart && !isEnqueue) continue;

        const prefix = parsePrefix(line);
        const tsUtc = prefix ? wallTimeToUtc(prefix, timezone) : null;
        const marker = isEnd ? END_MARKER : isStart ? START_MARKER : ENQUEUE_MARKER;
        let payload = null;
        try {
          payload = extractPayload(line, marker);
        } catch {
          if (isEnd) badLines += 1;
          continue;
        }
        if (!payload) {
          if (isEnd) badLines += 1;
          continue;
        }

        const messageId = payload.message_id || null;
        const pid = PID_RE.exec(line)?.[1] ?? null;
        audit.quaSeq += 1;
        const seq = audit.quaSeq;
        const lastChange = audit.pidChanges[audit.pidChanges.length - 1];
        if (pid && (!lastChange || lastChange[1] !== pid)) audit.pidChanges.push([seq, pid]);
        audit.lastQuaSeq = seq;

        if (isEnqueue) {
          enqueueLines += 1;
          if (messageId) {
            enqueueIds.add(messageId);
            audit.enqueueIds.add(messageId);
          }
        }
        if (isStart) {
          startLines += 1;
          if (messageId) {
            startIds.add(messageId);
            audit.startIds.add(messageId);
            audit.startInfo.set(messageId, { pid, seq });
          }
        }
        if (isEnd) {
          endLines += 1;
          if (messageId) {
            endIds.add(messageId);
            audit.endIds.add(messageId);
          }
          events.push({ payload, relPath: file.relPath, lineNo, tsUtc });
        }
      }

      nextFiles[file.relPath] = {
        offset: offset + consumedBytes,
        size: file.size,
        mtimeMs: file.mtimeMs,
        lines: lineNo,
        audit: serializeAudit(audit),
      };
    }

    return {
      events,
      cursor: { files: nextFiles, rotatedMissingIds: [...rotatedMissingIds], auditVersion: AUDIT_VERSION },
      filesScanned: files.length,
      bytesRead,
      badLines,
      rotatedFiles,
      coverage: {
        startLines,
        endLines,
        enqueueLines,
        startUniqueIds: startIds.size,
        endUniqueIds: endIds.size,
        enqueueUniqueIds: enqueueIds.size,
        missingEndIds: [...startIds].filter((id) => !endIds.has(id)),
        totals: coverageTotals(nextFiles, rotatedMissingIds),
      },
    };
  },

  normalize(raw, sourceConfig = {}) {
    return normalizeWorkBuddy(raw, { timezone: sourceConfig.timezone || 'Asia/Shanghai' });
  },
});

// WorkBuddy International writes to its own data root (~/.workbuddy-ai) and is
// a separate product install, not an older build of the domestic one. It runs
// through the same parser but stays a distinct source so usage never mixes.
export const workbuddyIntlAdapter = defineAdapter({
  id: 'workbuddy-intl',
  chunked: true, // 与国内版同骨架：qua 标记与审计游标跨读取续接
  label: 'WorkBuddy 国际版',
  discover: workbuddyAdapter.discover,
  readIncremental: workbuddyAdapter.readIncremental,
  normalize(raw, sourceConfig = {}) {
    return normalizeWorkBuddy(raw, {
      timezone: sourceConfig.timezone || 'Asia/Shanghai',
      source: 'workbuddy-intl',
    });
  },
});
