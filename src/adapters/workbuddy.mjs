import { existsSync } from 'node:fs';
import path from 'node:path';

import { defineChunkedAdapter, needsParserUpgrade, nextUpgradeVersion } from './base.mjs';
import { toInt } from './util.mjs';
import { walkFiles } from './walk.mjs';
import { readLineTail } from './file-incremental/tail.mjs';
import { createSnapshotGuard, hasFileTracking, isReplacement, readBoundaryAnchor } from './file-state.mjs';
import { wallTimeToUtc } from '../time.mjs';

const END_MARKER = 'qua.end:';
const START_MARKER = 'qua.start:';
const ENQUEUE_MARKER = 'qua.enqueue:';
// The app bills each model request separately from its qua.end usage row: a
// `credit consumed` line carries the request's messageId and the credits it
// cost. The id matches the qua.end message_id 1:1 (verified on real logs: 996
// of 997 credit ids resolve to an ingested request), so the two can be joined
// by event_id without a turn table. The neighbouring `[CreditUsageSource]`
// line reports the same number twice (source=modelUsage and source=rawUsage),
// so it is deliberately ignored; `credit consumed` is emitted once per request.
const CREDIT_MARKER = 'credit consumed';
const CREDIT_UNIT = 'workbuddy-credit';
const CREDIT_FIELD_RE = {
  source: /(?:^|\s)source=([^\s]+)/,
  sessionId: /(?:^|\s)sessionId=([^\s]+)/,
  requestId: /(?:^|\s)requestId=([^\s]+)/,
  messageId: /(?:^|\s)messageId=([^\s]+)/,
  credit: /(?:^|\s)credit=(-?\d+(?:\.\d+)?)(?:\s|$)/,
};
// The app leaves month/day unpadded on single-digit days ("2026/12/1") while
// hour/minute/second stay two digits; a strict \d{2} here silently drops every
// line written on the 1st-9th of a month.
const PREFIX_RE = /^\[(\d{4})\/(\d{1,2})\/(\d{1,2}) (\d{2}):(\d{2}):(\d{2})\.(\d{3})\]/;
const PID_RE = /\[pid=(\d+)\]/;
// Bump when the coverage audit state shape changes: cursors written before the
// audit existed trigger a one-time full rescan so totals are not stuck at zero.
// v2 switches the id lists from arrays to Sets (O(1) dedup instead of O(n)
// includes per line, D13); v1 array cursors are upgraded in place on load, no
// rescan needed — the id content is identical.
const AUDIT_VERSION = 2;
// Bump whenever a change to the line grammar makes the parser ACCEPT lines the
// previous version REJECTED. The cursor advances past consumed lines no matter
// what the parser did with them, so a rejected line is skipped forever unless a
// rescan re-reads it. v2 = PREFIX_RE accepts unpadded month/day ("2026/12/1"):
// every line written on the 1st-9th used to parse to tsUtc=null, get rejected by
// normalizeEvent, and be lost while the cursor moved on. A v1 (or absent)
// parserVersion forces exactly one full rescan; the re-emitted rows dedup on
// event_id, so the pass only fills holes. v3 = `credit consumed` lines are read:
// until then the parser walked past them, so requests already ingested before
// this change would keep credits=null even though their billing line is still on
// disk. Same one-time rescan, same dedup.
const PARSER_VERSION = 3;

// Coverage note for a build that keeps writing usage but dropped the credit
// settlement lines (observed from 2026-12-05): the token side still ingests,
// the credit side is dark, and the surfaces must say so instead of showing 0.
const CREDIT_GAP_REASON = 'usage without settlement lines';
const CREDIT_GAP_DETAIL = '已读到 usage 请求但没有任何 credit consumed 结算行；该版本的 WorkBuddy 日志不再写结算，积分暂不可得';

async function walkLogs(rootDir) {
  return walkFiles(rootDir, { match: (name) => name.toLowerCase().endsWith('.log') });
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

// `credit consumed` is a flat `key=value` tail, not JSON, so it is parsed field
// by field. A line that carries the marker but no usable credit number is
// reported as a bad line instead of being turned into a zero-credit row.
function parseCreditLine(line) {
  const fields = {};
  for (const [name, pattern] of Object.entries(CREDIT_FIELD_RE)) {
    const match = pattern.exec(line);
    fields[name] = match ? match[1] : null;
  }
  if (!fields.messageId) return null;
  // Number(null) is 0, so the raw match has to be checked before converting:
  // `credit=undefined` (the SessionManager line shape) must not bill zero.
  if (fields.credit === null) return null;
  const credit = Number(fields.credit);
  if (!Number.isFinite(credit) || credit < 0) return null;
  return {
    messageId: fields.messageId,
    sessionId: fields.sessionId,
    requestId: fields.requestId,
    source: fields.source,
    credit,
  };
}

function collectChunkStats(payload) {
  const stats = {};
  for (const [key, value] of Object.entries(payload)) {
    if (key.startsWith('interval_')) stats[key] = value;
  }
  return Object.keys(stats).length > 0 ? stats : null;
}

export function normalizeWorkBuddy(raw, { timezone = 'Asia/Shanghai', source = 'workbuddy' } = {}) {
  if (raw?.kind === 'credit') return normalizeWorkBuddyCredit(raw, { source });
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

// A credit line becomes its own credit_event row rather than a column on the
// usage row: the billing line is written after qua.end (median 13 lines later),
// so it usually lands in a later chunk than the request it pays for. Keying the
// credit row on the same messageId keeps the join explicit — credit_event
// (source, event_id) matches usage_event event_id — without rewriting an
// already-inserted usage row, and turn_id stays null because WorkBuddy bills per
// request, not per turn.
function normalizeWorkBuddyCredit(raw, { source = 'workbuddy' } = {}) {
  const relPath = raw?.relPath ?? '';
  const lineNo = raw?.lineNo ?? 0;
  return {
    source,
    event_id: raw.messageId,
    session_id: raw.sessionId ?? null,
    turn_id: null,
    project_key: projectKeyFromName(relPath),
    project_path: null,
    model_raw: null,
    model_display: null,
    provider: 'workbuddy',
    ts_utc: raw?.tsUtc ?? null,
    credits: raw.credit,
    credit_unit: CREDIT_UNIT,
    agent_role: 'request',
    status: raw?.source ? `credit:${raw.source}` : null,
    token_quality: 'unknown',
    timing_quality: 'unknown',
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

export const workbuddyAdapter = defineChunkedAdapter({
  id: 'workbuddy',
  chunked: true, // qua.start/end 与审计游标跨读取续接（请求标记跨 tick 落盘）
  label: 'WorkBuddy 国内版',

  async discover(sourceConfig = {}) {
    const logsDir = sourceConfig.logsDir;
    if (!logsDir) return { available: false, reason: 'logsDir not configured', files: [] };
    if (!existsSync(logsDir)) return { available: false, reason: 'logsDir not found', files: [] };
    const files = await walkLogs(logsDir);
    // A readable directory without logs is "nothing to collect yet", not a
    // failure; the status surface keeps it apart from a missing source.
    if (files.length === 0) return { available: false, reason: 'no log files found', files: [] };
    return { available: true, logsDir, files };
  },

  async readIncremental(cursor = {}, sourceConfig = {}, discovery = {}) {
    const timezone = sourceConfig.timezone || 'Asia/Shanghai';
    const files = discovery.files ?? (await walkLogs(sourceConfig.logsDir));
    const prevFiles = cursor?.files ?? {};
    const nextFiles = {};
    const events = [];
    const rotatedFiles = [];
    const replacementSet = new Set();
    const errors = [];
    const snapshots = [];
    const unreadable = new Set();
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
      if (rotated) replacementSet.add(file.relPath);
    }
    const startIds = new Set();
    const endIds = new Set();
    const enqueueIds = new Set();
    const creditEvents = [];
    const creditIds = new Set();
    let bytesRead = 0;
    let badLines = 0;
    let startLines = 0;
    let endLines = 0;
    let enqueueLines = 0;
    let creditLines = 0;
    const rotatedMissingIds = new Set(cursor?.rotatedMissingIds ?? []);
    // Only a pre-audit cursor (version 0) forces a rescan; a v1 array audit is
    // upgraded in place by cloneAudit, no rescan needed (D13).
    const staleAudit = (cursor?.auditVersion ?? 0) < 1;
    // A grammar change that widened what the parser accepts must re-read the
    // files once: lines the old parser rejected were skipped by the cursor.
    const staleParser = needsParserUpgrade(cursor?.parserVersion, PARSER_VERSION, 0);
    const rescan = staleAudit || staleParser;

    for (const file of files) {
      if (unreadable.has(file.relPath)) {
        nextFiles[file.relPath] = { ...prevFiles[file.relPath] };
        continue;
      }
      const prev = prevFiles[file.relPath];
      const rotated = replacementSet.has(file.relPath);
      const unchanged = !rescan && hasFileTracking(prev) && !rotated && prev.size === file.size && prev.mtimeMs === file.mtimeMs && prev.offset === file.size
        && prev.identity === file.identity && prev.head === file.head;

      if (unchanged) {
        nextFiles[file.relPath] = { ...prev };
        continue;
      }

      let offset = prev?.offset ?? 0;
      let lineBase = prev?.lines ?? 0;
      let audit = cloneAudit(prev?.audit);
      let lostStartIds = [];
      if (rotated) {
        const prevEnds = prev.audit?.endIds instanceof Set ? prev.audit.endIds : new Set(prev.audit?.endIds ?? []);
        const prevStarts = prev.audit?.startIds instanceof Set ? prev.audit.startIds : new Set(prev.audit?.startIds ?? []);
        lostStartIds = [...prevStarts].filter((id) => !prevEnds.has(id));
        offset = 0;
        lineBase = 0;
        audit = emptyAudit();
      } else if (rescan) {
        // One-time grammar upgrade: re-read the file from the top. Rows already
        // in the store dedup on event_id (INSERT OR IGNORE); only the holes the
        // old parser left are filled, so this is a repair pass, not a rebuild.
        offset = 0;
        lineBase = 0;
        audit = emptyAudit();
      }

      let tail;
      try {
        tail = await readLineTail(file, offset, { fallbackAnchor: rotated ? null : (prev?.anchor ?? null) });
      } catch (error) {
        errors.push(`${file.relPath}: ${error?.message ?? error}`);
        nextFiles[file.relPath] = prev ? { ...prev } : { offset: 0, size: file.size, mtimeMs: file.mtimeMs, lines: 0, audit: serializeAudit(emptyAudit()) };
        continue;
      }
      const { snapshot, consumable, nextOffset, anchor } = tail;
      bytesRead += tail.bytesRead;
      snapshots.push({ file, snapshot });
      if (rotated) {
        for (const id of lostStartIds) rotatedMissingIds.add(id);
        rotatedFiles.push(file.relPath);
      }
      const lines = consumable.length > 0 ? consumable.split('\n') : [];
      if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

      let lineNo = lineBase;
      for (const line of lines) {
        lineNo += 1;
        if (!line) continue;
        const isEnd = line.includes(END_MARKER);
        const isStart = line.includes(START_MARKER);
        const isEnqueue = !isEnd && !isStart && line.includes(ENQUEUE_MARKER);
        // Credit lines are billed per request and carry no qua marker, so they
        // are matched separately and never advance the qua audit sequence.
        const isCredit = !isEnd && !isStart && !isEnqueue && line.includes(CREDIT_MARKER);
        if (!isEnd && !isStart && !isEnqueue && !isCredit) continue;

        const prefix = parsePrefix(line);
        const tsUtc = prefix ? wallTimeToUtc(prefix, timezone) : null;

        if (isCredit) {
          const parsed = parseCreditLine(line);
          if (!parsed) {
            badLines += 1;
            continue;
          }
          if (creditIds.has(parsed.messageId)) continue;
          creditIds.add(parsed.messageId);
          creditLines += 1;
          creditEvents.push({ kind: 'credit', ...parsed, relPath: file.relPath, lineNo, tsUtc });
          continue;
        }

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
        offset: nextOffset,
        size: snapshot.stat.size,
        mtimeMs: snapshot.stat.mtimeMs,
        identity: snapshot.identity,
        head: snapshot.head,
        anchor,
        lines: lineNo,
        audit: serializeAudit(audit),
      };
    }

    const upgradeComplete = !rescan || (unreadable.size === 0 && errors.length === 0);
    // 结算行缺席不是“没问题”，是采集侧看不见积分（2026-12-05 起 credit
    // consumed 从日志里消失，而 usage 照旧）。有 usage 却一行 credit 都没有时
    // 明确标出来，否则总览/积分页只会安静地显示 0，看起来像用量真的没花钱。
    // 粘滞：一旦标过，后续“没有新行的安静 tick”（usage 只在历史文件里）不该
    // 把提示抹掉，否则每两分钟一次的轮询会让告警闪烁。
    const priorCreditGap = cursor?.coverage;
    const creditGap =
      creditLines === 0 && (events.length > 0 || (priorCreditGap?.outcome === 'partial' && priorCreditGap.reason === CREDIT_GAP_REASON))
        ? {
            outcome: 'partial',
            reason: CREDIT_GAP_REASON,
            detail: CREDIT_GAP_DETAIL,
          }
        : null;
    return {
      events,
      creditEvents,
      cursor: {
        files: nextFiles,
        rotatedMissingIds: [...rotatedMissingIds],
        auditVersion: nextUpgradeVersion(cursor?.auditVersion, AUDIT_VERSION, upgradeComplete),
        parserVersion: nextUpgradeVersion(cursor?.parserVersion, PARSER_VERSION, upgradeComplete),
        // Only the flag persists; dropping it on a quiet tick would make the
        // note flicker off between polls.
        ...(creditGap ? { coverage: { outcome: creditGap.outcome, reason: creditGap.reason } } : {}),
      },
      filesScanned: files.length,
      bytesRead,
      badLines,
      errors,
      guard: createSnapshotGuard(snapshots),
      rotatedFiles,
      coverage: {
        startLines,
        endLines,
        enqueueLines,
        creditLines,
        startUniqueIds: startIds.size,
        endUniqueIds: endIds.size,
        enqueueUniqueIds: enqueueIds.size,
        creditUniqueIds: creditIds.size,
        missingEndIds: [...startIds].filter((id) => !endIds.has(id)),
        totals: coverageTotals(nextFiles, rotatedMissingIds),
        ...(creditGap ?? {}),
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
export const workbuddyIntlAdapter = defineChunkedAdapter({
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
