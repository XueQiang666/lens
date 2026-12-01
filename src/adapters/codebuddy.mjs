// CodeBuddy IDE adapter.
//
// Source layout:
//   %LOCALAPPDATA%\CodeBuddyExtension\Logs\CodeBuddyIDE\<YYYY-MM-DD>\<workspace>__<hash>.log
//
// The extension writes one line per model step:
//   [BaseAgent:<agent>] [<requestId>] notifyStepEnd, step: N, requestId: ...,
//     messageId: ..., usage: {"inputTokens":..,"outputTokens":..,"totalTokens":..,
//     "cacheTokens":..,"cachedWriteTokens":..,"cachedMissTokens":..,"lastTokens":..,
//     "credit":..,"thinkingTokens":..}, isMaxTokenLimit: ...
//
// Sibling lines carry what the step line does not; they are folded into the
// per-file cursor so a tail read that starts mid-file still resolves:
//   requestId -> conversationId / agent / mode   `onAgentStart`
//   conversationId -> model                      `[ModelSelection]` (and AcpAgent)
//   step start time (duration = end - start)     `notifyStepStart`
//   finishReason                                 `streamText onStepFinish`
// Subagent runs (code-explorer / summary) log `notifyAgentStart` only, with no
// conversationId; they inherit the conversation of the request that is still
// open. The inference is counted in coverage instead of being silent.
//
// Caliber: measured rows satisfy cacheTokens + cachedMissTokens == inputTokens,
// so cache read is a subset of input and must not be counted twice;
// thinkingTokens is a subset of output. credit is a real number and stays a
// separate column — never converted to tokens or money.
//
// Timing: only the step window is measured (start line -> end line). There is
// no first-token marker, so ttft / generation_ms stay null and timing is labelled
// approx rather than pretending to be exact.
//
// Privacy: the same log carries prompt text (`onAgentStart: userInput=…`). Only
// ids, model, usage and timings are read; no text leaves this module.

import { existsSync } from 'node:fs';
import path from 'node:path';

import { defineChunkedAdapter, nextUpgradeVersion } from './base.mjs';
import { toInt } from './util.mjs';
import { walkFiles } from './walk.mjs';
import { linePrefix, nextLineOffset, readLineAnchor } from './line-source.mjs';
import { assertFileSnapshot, createSnapshotGuard, hasFileTracking, isReplacement, readBoundaryAnchor, readFileSnapshot } from './file-state.mjs';
import { wallTimeToUtc } from '../time.mjs';

// Same prefix shape as WorkBuddy logs: month/day are unpadded on single-digit
// days, so \d{1,2} instead of \d{2}.
const PREFIX_RE = /^\[(\d{4})\/(\d{1,2})\/(\d{1,2}) (\d{2}):(\d{2}):(\d{2})\.(\d{3})\]/;
// Bump whenever a change to the line grammar makes the parser ACCEPT lines the
// previous version REJECTED. The cursor advances past consumed lines regardless,
// so a rejected line is skipped forever unless a rescan re-reads it. v2 =
// PREFIX_RE accepts unpadded month/day: a step end on the 1st-9th used to yield
// tsUtc=null, normalize to ts_utc=null, get rejected by the store, and be lost
// while the cursor moved on. A cursor without this version forces one full
// rescan; re-emitted rows dedup on event_id, so the pass only fills holes.
const PARSER_VERSION = 2;
const AGENT_RE = /\[BaseAgent:([\w.\-]+)\]/;
const STEP_END_RE = /notifyStepEnd, step: (\d+), requestId: ([\w-]+), messageId: ([\w-]+), usage: (\{[^}]*\})/;
const STEP_START_RE = /notifyStepStart, step: (\d+), requestId: ([\w-]+), messageId: ([\w-]+)/;
// Greedy prefix so a prompt that happens to contain "agent=" cannot win: the
// match must still land on the trailing conversationId/requestId pair.
const AGENT_START_RE = /onAgentStart: .*agent=([\w.\-]+) mode=([\w.\-]+) conversationId=([0-9a-f]{32}) requestId=([0-9a-f]{32})\s*$/;
const AGENT_END_RE = /notifyAgentEnd/;
const MODEL_SELECTION_RE = /\[ModelSelection\] conversationId=([0-9a-f]{32}), mode=([\w.\-]+), modelId=([\w.\-]+)/;
const ACP_MODEL_RE = /\[AcpAgent:([0-9a-f]{32})\].*?modelId[:=] ?([\w.\-]+)/;
// Subagent runs (code-explorer / summary) have no conversation link, but the
// provider init right before each step names the model they actually used.
const PROVIDER_MODEL_RE = /\[BaseAgent:([\w.\-]+)\]\s+.*?ModelProvider initialized, modelId: ([\w.\-]+)/;
const FINISH_RE = /streamText onStepFinish, finishReason: ([\w-]+), msgId: ([\w-]+)/;

// One day file can hold several hundred steps; the maps only need to outlive a
// tick boundary (a line may be split between two reads), so they are capped.
const MAP_LIMIT = 400;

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

// The file name is the only place the workspace appears; "<workspace>__<hash>".
// "unknown-workspace" means the window had no folder, and a pure timestamp is
// the playground temp dir (C:\Users\<user>\CodeBuddy\<timestamp>): neither is a
// project, so both go to "unassigned" instead of inventing a row.
export function projectKeyFromLogName(relPath) {
  const base = path.posix.basename(relPath).replace(/\.log$/i, '');
  const separator = base.indexOf('__');
  const name = separator > 0 ? base.slice(0, separator) : base;
  if (!name || name === 'unknown-workspace') return null;
  if (/^\d{12,14}$/.test(name)) return null;
  return name;
}

function keepRecent(map, limit = MAP_LIMIT, pinnedKeys = []) {
  const keys = Object.keys(map);
  if (keys.length <= limit) return map;
  const pinned = new Set(pinnedKeys.filter((key) => Object.hasOwn(map, key)));
  for (let index = keys.length - 1; index >= 0 && pinned.size < limit; index -= 1) pinned.add(keys[index]);
  const next = {};
  for (const key of keys) {
    if (pinned.has(key)) next[key] = map[key];
  }
  return next;
}

function touch(map, key) {
  if (!Object.hasOwn(map, key)) return;
  const value = map[key];
  delete map[key];
  map[key] = value;
}

function cloneMap(value) {
  return value && typeof value === 'object' ? { ...value } : {};
}

async function walkLogs(rootDir) {
  return walkFiles(rootDir, { match: (name) => name.toLowerCase().endsWith('.log') });
}

function pickConversation(openRequests) {
  // Map preserves insertion order; the most recently opened request is the one
  // a subagent is nested in.
  const entries = Object.values(openRequests);
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i]?.conversationId) return entries[i].conversationId;
  }
  return null;
}

// Parse one complete chunk and return usage records plus the next per-file
// state. Pure: no IO, so tests can drive it with literal lines.
export function parseCodeBuddyLines(text, state = {}, { timezone = 'Asia/Shanghai' } = {}) {
  const openRequests = cloneMap(state.requests);
  const conversations = cloneMap(state.conversations);
  const agentModels = cloneMap(state.agentModels);
  const pendingSteps = cloneMap(state.steps);
  const finishes = cloneMap(state.finishes);
  const events = [];
  let badLines = 0;
  let stepStarts = 0;
  let stepEnds = 0;
  let inferredConversation = 0;
  let unmappedConversation = 0;
  let lineNo = Number(state.lines ?? 0);

  for (const line of text.split('\n')) {
    if (!line) continue;
    lineNo += 1;
    const prefix = parsePrefix(line);
    const tsUtc = prefix ? wallTimeToUtc(prefix, timezone) : null;

    const agentMatch = AGENT_RE.exec(line);
    const agent = agentMatch ? agentMatch[1] : null;

    const startMatch = AGENT_START_RE.exec(line);
    if (startMatch) {
      const [, startAgent, mode, conversationId, requestId] = startMatch;
      openRequests[requestId] = { conversationId, agent: startAgent, mode };
      continue;
    }

    const selection = MODEL_SELECTION_RE.exec(line);
    if (selection) {
      const [, conversationId, mode, modelId] = selection;
      conversations[conversationId] = { model: modelId, mode };
      continue;
    }

    const acpModel = ACP_MODEL_RE.exec(line);
    if (acpModel) {
      const [, conversationId, modelId] = acpModel;
      conversations[conversationId] = { ...(conversations[conversationId] ?? {}), model: modelId };
      continue;
    }

    const providerModel = PROVIDER_MODEL_RE.exec(line);
    if (providerModel) {
      agentModels[providerModel[1]] = providerModel[2];
      continue;
    }

    const finish = FINISH_RE.exec(line);
    if (finish) {
      finishes[finish[2]] = finish[1];
      continue;
    }

    if (line.includes('notifyStepStart') && !STEP_START_RE.test(line)) {
      badLines += 1;
      continue;
    }
    const stepStart = STEP_START_RE.exec(line);
    if (stepStart) {
      stepStarts += 1;
      if (tsUtc) pendingSteps[`${stepStart[2]}:${stepStart[1]}`] = Date.parse(tsUtc);
      continue;
    }

    if (AGENT_END_RE.test(line)) {
      // Trailing bracket holds the requestId that just finished.
      const bracket = /\[([\w-]{20,})\]\s*notifyAgentEnd/.exec(line);
      if (bracket) delete openRequests[bracket[1]];
      continue;
    }

    if (line.includes('notifyStepEnd') && !STEP_END_RE.test(line)) {
      badLines += 1;
      continue;
    }
    const stepEnd = STEP_END_RE.exec(line);
    if (!stepEnd) continue;
    stepEnds += 1;

    let usage;
    try {
      usage = JSON.parse(stepEnd[4]);
    } catch {
      badLines += 1;
      continue;
    }
    if (!usage || typeof usage !== 'object') {
      badLines += 1;
      continue;
    }

    const [, step, requestId, messageId] = stepEnd;
    const request = openRequests[requestId] ?? null;
    if (request) touch(openRequests, requestId);
    let conversationId = request?.conversationId ?? null;
    let inferred = false;
    if (!conversationId) {
      conversationId = pickConversation(openRequests);
      if (conversationId) {
        inferred = true;
        inferredConversation += 1;
      } else {
        unmappedConversation += 1;
      }
    }
    const conversation = conversationId ? conversations[conversationId] : null;
    if (conversationId && conversation) touch(conversations, conversationId);
    const startedAt = pendingSteps[`${requestId}:${step}`] ?? null;
    if (startedAt !== null) touch(pendingSteps, `${requestId}:${step}`);
    delete pendingSteps[`${requestId}:${step}`];

    const endedAt = tsUtc ? Date.parse(tsUtc) : null;
    const durationMs = startedAt !== null && endedAt !== null && endedAt >= startedAt ? endedAt - startedAt : null;
    const finishReason = finishes[messageId] ?? null;
    if (finishReason) touch(finishes, messageId);
    if (finishReason) delete finishes[messageId];

    events.push({
      usage,
      step: Number(step),
      requestId,
      messageId,
      agent: agent ?? request?.agent ?? null,
      conversationId,
      conversationInferred: inferred,
      model: conversation?.model ?? (agent ? agentModels[agent] : null) ?? null,
      endedAt: tsUtc,
      durationMs,
      finishReason,
      contentFilter: /isContentFilter: true/.test(line),
      lineNo,
    });
  }

  const activeRequestIds = Object.keys(pendingSteps).map((key) => key.slice(0, key.lastIndexOf(':')));
  const activeConversationIds = activeRequestIds.map((id) => openRequests[id]?.conversationId).filter(Boolean);
  const activeAgents = activeRequestIds.map((id) => openRequests[id]?.agent).filter(Boolean);
  return {
    events,
    badLines,
    lineNo,
    coverage: { stepStarts, stepEnds, inferredConversation, unmappedConversation },
    state: {
      requests: keepRecent(openRequests, MAP_LIMIT, activeRequestIds),
      conversations: keepRecent(conversations, MAP_LIMIT, activeConversationIds),
      agentModels: keepRecent(agentModels, 50, activeAgents),
      steps: keepRecent(pendingSteps),
      finishes: keepRecent(finishes),
    },
  };
}

export function normalizeCodeBuddy(raw, { timezone = 'Asia/Shanghai', source = 'codebuddy' } = {}) {
  const usage = raw?.usage ?? {};
  const inputTokens = toInt(usage.inputTokens);
  const outputTokens = toInt(usage.outputTokens);
  const cacheRead = toInt(usage.cacheTokens);
  const cacheWrite = toInt(usage.cachedWriteTokens);
  const reasoning = toInt(usage.thinkingTokens);
  const hasCredit = usage.credit !== null && usage.credit !== undefined && usage.credit !== '';
  const credit = hasCredit ? Number(usage.credit) : NaN;
  // Project rule: total is always input + output; the source total is only an
  // audit aid and is deliberately not stored.
  const totalTokens = inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null;
  const eventId = raw?.messageId || `${raw?.requestId ?? 'request'}:${raw?.step ?? 0}`;

  return {
    source,
    event_id: eventId,
    session_id: raw?.conversationId ?? null,
    project_key: projectKeyFromLogName(raw?.relPath ?? ''),
    project_path: null,
    agent_role: raw?.agent ?? 'main',
    model_raw: raw?.model ?? null,
    model_display: raw?.model ?? null,
    provider: 'codebuddy',
    ts_utc: raw?.endedAt ?? null,
    input_tokens: inputTokens,
    cache_read_tokens: cacheRead,
    cache_write_tokens: cacheWrite,
    output_tokens: outputTokens,
    reasoning_tokens: reasoning,
    text_output_tokens: null,
    think_output_tokens: null,
    total_tokens: totalTokens,
    token_quality: 'recorded',
    ttft_ms: null,
    text_ttft_ms: null,
    think_ttft_ms: null,
    sse_connect_ms: null,
    duration_ms: raw?.durationMs ?? null,
    generation_ms: null,
    output_tps: null,
    timing_quality: 'approx',
    credits: Number.isFinite(credit) ? credit : null,
    credit_unit: Number.isFinite(credit) ? 'codebuddy-credit' : null,
    status: raw?.contentFilter ? 'content_filter' : 'completed',
    stop_reason: raw?.finishReason ?? null,
    raw_ref: `${raw?.relPath ?? 'logs'}:${raw?.lineNo ?? 0}`,
  };
}

export const codebuddyAdapter = defineChunkedAdapter({
  id: 'codebuddy',
  chunked: true, // step 起止/模型/会话映射跨 tick 续接（M27 游标状态）
  label: 'CodeBuddy',

  async discover(sourceConfig = {}) {
    const logsDir = sourceConfig.logsDir;
    if (!logsDir) return { available: false, reason: 'logsDir not configured', files: [] };
    if (!existsSync(logsDir)) return { available: false, reason: 'logsDir not found', files: [] };
    const files = await walkLogs(logsDir);
    // Same rule as WorkBuddy: an existing but empty log directory means the
    // source has no activity, not that collection is broken.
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
    const snapshots = [];
    // A grammar change that widened what the parser accepts must re-read the
    // files once: lines the old parser rejected were skipped by the cursor.
    const rescan = (cursor?.parserVersion ?? 0) < PARSER_VERSION;
    let upgradeIncomplete = false;
    let bytesRead = 0;
    const errors = [];
    let badLines = 0;
    let stepStarts = 0;
    let stepEnds = 0;
    let inferredConversation = 0;
    let unmappedConversation = 0;

    for (const file of files) {
      const prev = prevFiles[file.relPath];
      let rotated = isReplacement(prev, file);
      if (!rotated && prev?.anchor && prev.offset > 0) {
        try {
          rotated = await readBoundaryAnchor(file.path, prev.offset) !== prev.anchor;
        } catch (error) {
          if (rescan) upgradeIncomplete = true;
          errors.push(`${file.relPath}: ${error?.message ?? error}`);
          nextFiles[file.relPath] = prev ? { ...prev } : { offset: 0, size: 0, mtimeMs: 0, lines: 0 };
          continue;
        }
      }
      const unchanged = !rescan && hasFileTracking(prev) && !rotated && prev.head === file.head && prev.identity === file.identity
        && prev.size === file.size && prev.mtimeMs === file.mtimeMs && prev.offset === file.size;
      if (unchanged) {
        nextFiles[file.relPath] = { ...prev };
        continue;
      }

      // One-time grammar upgrade: re-read from the top. Rows already in the
      // store dedup on event_id, so only the holes are filled.
      const offset = rotated || rescan ? 0 : (prev?.offset ?? 0);

      const length = file.size - offset;
      if (length <= 0) {
        // A zero-byte replacement has no content to read, but its emptiness is
        // itself the successful result: the old incarnation's rows must go.
        if (rotated) rotatedFiles.push(file.relPath);
        nextFiles[file.relPath] = {
          offset: file.size,
          size: file.size,
          mtimeMs: file.mtimeMs,
          identity: file.identity,
          head: file.head,
          anchor: rotated ? null : (prev?.anchor ?? null),
          lines: prev?.lines ?? 0,
          requests: cloneMap(prev?.requests),
          conversations: cloneMap(prev?.conversations),
          agentModels: cloneMap(prev?.agentModels),
          steps: cloneMap(prev?.steps),
          finishes: cloneMap(prev?.finishes),
        };
        continue;
      }

      let snapshot;
      try {
        snapshot = await readFileSnapshot(file, offset);
      } catch (error) {
        if (rescan) upgradeIncomplete = true;
        errors.push(`${file.relPath}: ${error?.message ?? error}`);
        nextFiles[file.relPath] = prev ? { ...prev } : { offset: 0, size: 0, mtimeMs: 0, lines: 0 };
        continue;
      }
      bytesRead += snapshot.bytesRead;
      const chunkText = snapshot.buffer.toString('utf8');

      // Only complete lines are consumed; a trailing partial line stays at the
      // cursor offset and is retried next tick (the app appends while we read).
      const prefix = linePrefix(chunkText);
      const consumable = prefix.text;
      const nextOffset = nextLineOffset(offset, prefix);
      let anchor;
      try {
        anchor = await readLineAnchor(file.path, nextOffset, { fallback: rotated ? null : (prev?.anchor ?? null) });
        assertFileSnapshot(file, snapshot);
        snapshots.push({ file, snapshot });
      } catch (error) {
        if (rescan) upgradeIncomplete = true;
        errors.push(`${file.relPath}: ${error?.message ?? error}`);
        nextFiles[file.relPath] = prev ? { ...prev } : { offset: 0, size: 0, mtimeMs: 0, lines: 0 };
        continue;
      }
      // Deleting the previous incarnation is only safe once the replacement has
      // actually been read and survived the snapshot guard. Reporting it before
      // the read made an unreadable rotation purge rows that could never be
      // re-inserted (D119).
      if (rotated) rotatedFiles.push(file.relPath);
      if (consumable === '') {
        nextFiles[file.relPath] = {
          ...(rotated || rescan ? { lines: 0 } : (prev ?? { lines: 0 })),
          offset: nextOffset,
          size: snapshot.stat.size,
          mtimeMs: snapshot.stat.mtimeMs,
          identity: snapshot.identity,
          head: snapshot.head,
          anchor,
        };
        continue;
      }

      const baseState = rotated || rescan ? {} : (prev ?? {});
      const parsed = parseCodeBuddyLines(consumable, baseState, { timezone });
      badLines += parsed.badLines;
      stepStarts += parsed.coverage.stepStarts;
      stepEnds += parsed.coverage.stepEnds;
      inferredConversation += parsed.coverage.inferredConversation;
      unmappedConversation += parsed.coverage.unmappedConversation;
      for (const event of parsed.events) events.push({ ...event, relPath: file.relPath });

      nextFiles[file.relPath] = {
        offset: nextOffset,
        size: snapshot.stat.size,
        mtimeMs: snapshot.stat.mtimeMs,
        identity: snapshot.identity,
        head: snapshot.head,
        anchor,
        lines: parsed.lineNo,
        ...parsed.state,
      };
    }

    const upgradeComplete = !rescan || !upgradeIncomplete;
    return {
      events,
      errors,
      cursor: { files: nextFiles, parserVersion: nextUpgradeVersion(cursor?.parserVersion, PARSER_VERSION, upgradeComplete) },
      guard: createSnapshotGuard(snapshots),
      filesScanned: files.length,
      bytesRead,
      badLines,
      rotatedFiles,
      coverage: {
        stepStarts,
        stepEnds,
        requests: stepEnds,
        inferredConversation,
        unmappedConversation,
        missingUsage: Math.max(0, stepStarts - stepEnds),
      },
    };
  },

  normalize(raw, sourceConfig = {}) {
    return normalizeCodeBuddy(raw, {
      timezone: sourceConfig.timezone || 'Asia/Shanghai',
      source: 'codebuddy',
    });
  },
});
