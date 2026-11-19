// Incremental session JSONL parser migrated from token-panel, with timing
// extensions: chainStartTs (first assistant fragment) and promptTs (the user
// prompt that triggered the chain) let lens derive approximate TTFT/duration.
//
// One API request is a chain of assistant entries (thinking / text / tool_use
// fragments linked by parentUuid). The tail carries message.usage (Qoder
// <=1.1.79) or at least a non-empty stop_reason (Qoder >=1.1.86, usage gone).
// The output estimate sums the whole chain; the input estimate is snapshotted
// before the chain's first fragment.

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
    chainOpen: false,
    skippedNoEnd: 0,
  };
}

function positiveOrNull(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function isToolResultLine(record) {
  return Boolean(record.toolUseResult) || Boolean(record.sourceToolAssistantUUID);
}

export function parseSessionChunk(chunkText, prevState, fileMeta) {
  const state = { ...initialFileState(), ...prevState };
  const records = [];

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
      continue;
    }
    try {
      processEntry(entry, state, records, fileMeta);
    } catch {
      // tolerate per-line schema drift
    }
  }

  state.offset = (prevState?.offset ?? 0) + Buffer.byteLength(chunkText.slice(0, consumed), 'utf8');
  return { records, state };
}

function processEntry(entry, state, records, fileMeta) {
  const type = entry.type;

  if (type === 'runtime-config') {
    if (typeof entry.model === 'string' && entry.model) state.model = entry.model;
    if (Number.isFinite(entry.contextWindow)) state.contextWindow = entry.contextWindow;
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
    if (typeof entry.promptId === 'string' && entry.promptId) {
      state.lastPromptId = entry.promptId;
      state.lastPromptTs = ts;
    }
    if (!isToolResultLine(entry) || contentTokens > 0) {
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
    id: typeof entry.uuid === 'string' ? entry.uuid : `${fileMeta.sessionId}:${state.offset}:${records.length}`,
    file: fileMeta.relPath,
    sessionId: fileMeta.sessionId,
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
