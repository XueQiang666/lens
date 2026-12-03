// Incremental session JSONL parser migrated from token-panel, with timing
// extensions: chainStartTs (first assistant fragment) and promptTs (the user
// prompt that triggered the chain) let lens derive approximate TTFT/duration.
//
// One API request is a chain of assistant entries (thinking / text / tool_use
// fragments linked by parentUuid). The tail carries message.usage (Qoder
// <=1.1.79) or at least a non-empty stop_reason (Qoder >=1.1.86, usage gone).
// The output estimate sums the whole chain; the input estimate is snapshotted
// before the chain's first fragment.

import { createHash } from 'node:crypto';

import { estimateTokens, extractText } from './estimate.mjs';

export function initialFileState() {
  return {
    offset: 0,
    ctxTokens: 0,
    pendingOut: 0,
    inputSnapshot: 0,
    lastAssistantUuid: null,
    lastPromptId: null,
    model: null,
    contextWindow: null,
    firstTs: null,
    lastTs: null,
    requests: 0,
    chainStartTs: null,
    lastPromptTs: null,
    promptTs: null,
    currentTurnId: null,
    chainOpen: false,
    skippedNoEnd: 0,
    // D61: lines this parser could not turn into a record. Cumulative per file
    // so a chunk that keeps failing is not forgotten; callers report the delta.
    badLines: 0,
    skipCompactSummary: false,
  };
}

function positiveOrNull(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function isToolResultLine(record) {
  return Boolean(record.toolUseResult) || Boolean(record.sourceToolAssistantUUID);
}

// D62: the fallback id must be a function of the line content, not of where the
// line happens to sit in the chunk. The old `${sessionId}:${offset}:${n}` form
// only varied by record index, so an upstream insert or delete shifted every
// later id, INSERT OR IGNORE stopped matching and the turn was billed twice.
function contentId(fileMeta, rawLine) {
  return createHash('sha256')
    .update(`${fileMeta.sessionId ?? ''}\u0000${rawLine}`)
    .digest('hex')
    .slice(0, 32);
}

export function parseSessionChunk(chunkText, prevState, fileMeta) {
  const state = { ...initialFileState(), ...prevState };
  const records = [];
  // Counted from the state so a chunk reports the file's cumulative bad lines.
  const badLinesBefore = state.badLines;

  let consumed = 0;
  let lineStart = 0;
  while (lineStart < chunkText.length) {
    const newlineIndex = chunkText.indexOf('\n', lineStart);
    if (newlineIndex === -1) break;
    const rawLine = chunkText.slice(lineStart, newlineIndex);
    lineStart = newlineIndex + 1;
    consumed = lineStart;
    const line = rawLine.trim();
    if (!line) continue;

    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      // D61: the line is already inside `consumed`, so the offset moves past it
      // and it is never retried. Count it instead of dropping it silently.
      state.badLines += 1;
      continue;
    }
    try {
      processEntry(entry, state, records, fileMeta, contentId(fileMeta, rawLine));
    } catch {
      // D61: schema drift on one line must not disappear without a trace.
      state.badLines += 1;
    }
  }

  state.offset = (prevState?.offset ?? 0) + Buffer.byteLength(chunkText.slice(0, consumed), 'utf8');
  return { records, state, badLines: state.badLines - badLinesBefore, badLinesTotal: state.badLines };
}

function processEntry(entry, state, records, fileMeta, lineId) {
  const type = entry.type;

  if (type === 'runtime-config') {
    if (typeof entry.model === 'string' && entry.model) state.model = entry.model;
    if (Number.isFinite(entry.contextWindow)) state.contextWindow = entry.contextWindow;
    return;
  }

  if (type === 'system') {
    if (entry.subtype === 'compact_boundary' && entry.compactUsage && typeof entry.compactUsage === 'object') {
      processCompactBoundary(entry, state, records, fileMeta, lineId);
    }
    return;
  }

  if (type !== 'assistant' && type !== 'user') return;

  const message = entry.message;
  if (!message || typeof message !== 'object') return;

  const contentText = extractText(message.content);
  const contentTokens = estimateTokens(contentText);
  const ts = typeof entry.timestamp === 'string' ? entry.timestamp : null;
  if (ts) {
    if (!state.firstTs) state.firstTs = ts;
    state.lastTs = ts;
  }

  if (type === 'user') {
    const toolResult = isToolResultLine(entry);
    if (typeof entry.promptId === 'string' && entry.promptId) {
      state.lastPromptId = entry.promptId;
      state.lastPromptTs = ts;
      // Tool-result lines carry the promptId of the user prompt that opened
      // the turn. Advancing currentTurnId on them split one user turn into a
      // "turn" per tool call, so credit_event's per-turn charge could only
      // dedup the last request of each turn (V02).
      if (!toolResult) {
        const id = typeof entry.uuid === 'string' && entry.uuid ? entry.uuid : null;
        // The ledger names a notification-triggered turn `task-notification:<uuid>`;
        // the JSONL keeps the bare uuid. Mirror the prefix or the charge never matches.
        state.currentTurnId = id && contentText.startsWith('[SYSTEM NOTIFICATION') ? `task-notification:${id}` : id;
      }
    }
    if (state.skipCompactSummary) {
      state.skipCompactSummary = false;
      // The re-injected summary is already counted in postTokens.
      if (entry.isCompactSummary) return;
    }
    if (!toolResult || contentTokens > 0) {
      state.ctxTokens += contentTokens;
    }
    return;
  }

  // assistant fragment chain
  const continuesChain = entry.parentUuid && entry.parentUuid === state.lastAssistantUuid;
  if (!continuesChain) {
    if (state.chainOpen) state.skippedNoEnd += 1;
    state.pendingOut = 0;
    state.inputSnapshot = state.ctxTokens;
    state.chainStartTs = ts;
    state.promptTs = state.lastPromptTs;
  }
  state.pendingOut += contentTokens;
  state.ctxTokens += contentTokens;
  state.lastAssistantUuid = entry.uuid ?? null;
  state.chainOpen = true;

  const usage = message.usage && typeof message.usage === 'object' ? message.usage : null;
  const stopReason = typeof message.stop_reason === 'string' && message.stop_reason ? message.stop_reason : null;
  // Qoder 1.1.86+ drops message.usage; a non-empty stop_reason still marks
  // the chain tail, so emit an estimate-only record instead of losing it.
  if (!usage && !stopReason) return;
  const u = usage ?? {};

  const tokensIn = positiveOrNull(u.input_tokens);
  const tokensOut = positiveOrNull(u.output_tokens);
  const hasRecordedTokens = tokensIn !== null || tokensOut !== null;
  const messageModel = typeof message.model === 'string' && message.model ? message.model : null;

  records.push({
    id: typeof entry.uuid === 'string' && entry.uuid ? entry.uuid : lineId,
    file: fileMeta.relPath,
    sessionId: fileMeta.sessionId,
    turnId: state.currentTurnId,
    project: fileMeta.project,
    ts,
    model: (messageModel && messageModel !== 'auto' ? messageModel : null) || state.model || messageModel || 'unknown',
    credits: Number.isFinite(u.credits) ? u.credits : null,
    originalCredits: Number.isFinite(u.original_credits) ? u.original_credits : null,
    billable: u.billable !== false,
    tokensIn: hasRecordedTokens ? tokensIn : null,
    tokensOut: hasRecordedTokens ? tokensOut : null,
    cacheRead: positiveOrNull(u.cache_read_input_tokens),
    cacheCreate: positiveOrNull(u.cache_creation_input_tokens),
    tokensInEst: state.inputSnapshot ?? state.ctxTokens - state.pendingOut,
    tokensOutEst: state.pendingOut,
    ctxRatio: Number.isFinite(u.context_usage_ratio) ? u.context_usage_ratio : null,
    stopReason,
    promptId: state.lastPromptId,
    chainStartTs: state.chainStartTs,
    promptTs: state.promptTs,
  });
  state.requests += 1;
  state.pendingOut = 0;
  state.chainOpen = false;
}

// Compaction is a real model request whose usage the log records verbatim, and
// it resets the conversation context to postTokens. Without the reset the
// estimator would keep accumulating text the model no longer sees.
function processCompactBoundary(entry, state, records, fileMeta, lineId) {
  const cu = entry.compactUsage;
  const meta = entry.compactMetadata && typeof entry.compactMetadata === 'object' ? entry.compactMetadata : {};
  const ts = typeof entry.timestamp === 'string' ? entry.timestamp : null;
  if (ts) {
    if (!state.firstTs) state.firstTs = ts;
    state.lastTs = ts;
  }
  const requestId = Array.isArray(entry.modelRequestIds) && typeof entry.modelRequestIds[0] === 'string' && entry.modelRequestIds[0]
    ? entry.modelRequestIds[0]
    : null;
  records.push({
    kind: 'compact',
    id: requestId ?? (typeof entry.uuid === 'string' && entry.uuid ? entry.uuid : lineId),
    file: fileMeta.relPath,
    sessionId: fileMeta.sessionId,
    turnId: state.currentTurnId,
    project: fileMeta.project,
    ts,
    model: state.model || 'unknown',
    credits: Number.isFinite(cu.credits) ? cu.credits : null,
    originalCredits: Number.isFinite(cu.original_credits) ? cu.original_credits : null,
    billable: cu.billable !== false,
    tokensIn: positiveOrNull(cu.input_tokens),
    tokensOut: positiveOrNull(cu.output_tokens),
    cacheRead: positiveOrNull(cu.cache_read_input_tokens),
    cacheCreate: positiveOrNull(cu.cache_creation_input_tokens),
    tokensInEst: state.ctxTokens,
    tokensOutEst: null,
    ctxRatio: Number.isFinite(cu.context_usage_ratio) ? cu.context_usage_ratio : null,
    stopReason: null,
    promptId: null,
    chainStartTs: null,
    promptTs: null,
    durationMs: Number.isFinite(meta.durationMs) ? meta.durationMs : null,
  });
  state.requests += 1;
  const postTokens = Number(meta.postTokens);
  if (Number.isFinite(postTokens) && postTokens >= 0) {
    state.ctxTokens = postTokens;
    state.skipCompactSummary = true;
  } else {
    state.ctxTokens = 0;
  }
}
