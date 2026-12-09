// CodeBuddy IDE adapter.
//
// Source layout (rewritten by CodeBuddy 3.10, 2026-12-05 onward):
//   ~/.codebuddy/projects/<encoded-workspace-dir>/<session-uuid>.jsonl
//
// Every record is one JSON line. A model step is a `function_call` record (a
// tool-calling turn) or a `message` record (the final answer or a
// reasoning-only turn), and the usage rides in its provider data:
//   providerData.stepSeq / conversationRequestId / messageId / model / rawUsage
//   providerData.usage     {inputTokens, outputTokens, totalTokens,
//                           inputTokensDetails:[{cached_tokens}],
//                           outputTokensDetails:[{reasoning_tokens}]}
//   providerData.rawUsage  {prompt_tokens, completion_tokens, prompt_cache_hit_tokens,
//                           prompt_cache_miss_tokens, cache_read_input_tokens,
//                           cache_creation_input_tokens, completion_thinking_tokens,
//                           credit, quota, model_calls:[{duration_ms,
//                           time_to_first_token_ms, finish_reason, model}]}
//
// Caliber (verified on the live 2026-12-09 session, 26/26 steps):
//   totalTokens == inputTokens + outputTokens; cached_tokens is a SUBSET of
//   input, so it stays in cache_read_tokens and is never added again; the
//   thinking tokens are a subset of output. credit is a real number, not a
//   price, so it stays its own column and is never converted to tokens or money.
//
// Legacy layout (until ~2026-12-02):
//   %LOCALAPPDATA%\CodeBuddyExtension\Logs\CodeBuddyIDE\<YYYY-MM-DD>\<workspace>__<hash>.log
// The new build still writes per-day UI logs to that tree, but no step markers
// there: measured 2026-12-09 — three files, 1.2 MB, zero `notifyStepStart` /
// `notifyStepEnd` / `[ModelSelection]` / `onStepFinish` lines. The tree was also
// cleaned wholesale on 2026-12-05. The legacy grammar below stays because it is
// unchanged for anyone whose build still writes those lines, and because it is
// pure (tests drive it with literal lines).
//   [BaseAgent:<agent>] [<requestId>] notifyStepEnd, step: N, requestId: ...,
//     messageId: ..., usage: {"inputTokens":..,...}, isMaxTokenLimit: ...
//   requestId -> conversationId `onAgentStart`; conversationId -> model
//     `[ModelSelection]`; step start `notifyStepStart`; finish `streamText
//     onStepFinish`. Subagent runs (code-explorer / summary) log
//     `notifyAgentStart` only and inherit the conversation of the still-open
//     request — counted in coverage instead of being silent.
//
// Project dimension: the session JSONL carries `cwd`; the legacy file name
// carries "<workspace>__<hash>". The encoded directory name is only a fallback
// (two-letter drive + dashes is ambiguous against a dash inside the path).
// `unknown-workspace` and a pure-timestamp playground dir are not projects and
// stay unassigned.
//
// Privacy: the JSONL holds full prompts, thinking and tool arguments. Only
// ids, model, usage, timings and the workspace path are read; no text leaves
// this module.

import { existsSync } from 'node:fs';
import path from 'node:path';

import { defineChunkedAdapter, needsParserUpgrade, nextUpgradeVersion } from './base.mjs';
import { toInt } from './util.mjs';
import { walkFiles } from './walk.mjs';
import { readLineTail } from './file-incremental/tail.mjs';
import { createSnapshotGuard, hasFileTracking, isReplacement, readBoundaryAnchor } from './file-state.mjs';
import { normalizeEpochMs, toIsoFromMs, wallTimeToUtc } from '../time.mjs';

// Same prefix shape as WorkBuddy logs: month/day are unpadded on single-digit
// days, so \d{1,2} instead of \d{2}.
const PREFIX_RE = /^\[(\d{4})\/(\d{1,2})\/(\d{1,2}) (\d{2}):(\d{2}):(\d{2})\.(\d{3})\]/;
// Bump whenever a change to the line grammar makes the parser ACCEPT lines the
// previous version REJECTED. The cursor advances past consumed lines regardless,
// so a rejected line is skipped forever unless a rescan re-reads it.
//   v2 = PREFIX_RE accepts unpadded month/day: a step end on the 1st-9th used to
//        yield tsUtc=null and be lost while the cursor moved on.
//   v3 = the session JSONL under ~/.codebuddy/projects is read at all. Cursors
//        written before this build hold no projects/ entry and a corpus that
//        switched layout mid-day holds rows the old build could not see for the
//        hours after the switch (2026-12-05), so one full pass re-reads
//        everything; re-emitted rows dedup on event_id and only holes fill.
const PARSER_VERSION = 3;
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

// JSONL records that carry usage. Anything else (session meta, snapshots, tool
// results, titles …) is skipped without being counted as a bad line.
const JSONL_RECORD_TYPES = new Set(['function_call', 'message']);
// The day the live log tree was cleaned while the JSONL kept growing: only a
// complete lease block that ends before it may be explained as "the other
// layout took over". See the legacy note in readIncremental.
const LEGACY_REPLACED_ON = '2026-12-05T00:00:00Z';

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

// The legacy file name is the only place the workspace appears there:
// "<workspace>__<hash>". "unknown-workspace" means the window had no folder,
// and a pure timestamp is the playground temp dir
// (C:\Users\<user>\CodeBuddy\<timestamp>): neither is a project, so both go to
// "unassigned" instead of inventing a row.
export function projectKeyFromLogName(relPath) {
  const base = path.posix.basename(relPath).replace(/\.log$/i, '');
  const separator = base.indexOf('__');
  const name = separator > 0 ? base.slice(0, separator) : base;
  if (!name || name === 'unknown-workspace') return null;
  if (/^\d{12,14}$/.test(name)) return null;
  return name;
}

// A session JSONL shares its id with the file name. Only used as a session
// fallback; the project comes from `cwd`, because the encoded directory name
// ("d-workspace-novel-store-短篇01") cannot be split back into a path.
export function sessionIdFromJsonlName(relPath) {
  const base = path.posix.basename(relPath.replaceAll('\\', '/')).replace(/\.jsonl$/i, '');
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(base) ? base.toLowerCase() : null;
}

// A session file's identity is its workspace, read once from the header record
// (or the first record that carries `cwd`).
function readSessionIdentity(relPath, text, prev) {
  if (prev?.sessionId || prev?.cwd) return { sessionId: prev?.sessionId ?? sessionIdFromJsonlName(relPath), cwd: prev?.cwd ?? null };
  let cwd = null;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line);
      if (typeof record?.cwd === 'string' && record.cwd) {
        cwd = record.cwd;
        break;
      }
    } catch {
      // A torn record is retried next tick; identity falls back to the file name.
    }
  }
  return { sessionId: sessionIdFromJsonlName(relPath), cwd };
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

function pickConversation(openRequests) {
  // Map preserves insertion order; the most recently opened request is the one
  // a subagent is nested in.
  const entries = Object.values(openRequests);
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i]?.conversationId) return entries[i].conversationId;
  }
  return null;
}

// Parse one complete chunk of legacy log lines and return usage records plus
// the next per-file state. Pure: no IO, so tests can drive it with literal lines.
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
      layout: 'legacy-log',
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

// Pure: turn one chunk of complete JSONL lines into usage records. Rows the
// producer wrote without usage (session meta, tool results, snapshots, titles)
// are skipped and counted; a record whose provider data is unreadable is a bad
// line so a shape change shows up instead of vanishing.
export function parseSessionRecords(text, { lineNo = 0 } = {}) {
  const events = [];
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
    if (!record || typeof record !== 'object') {
      badLines += 1;
      continue;
    }
    const provider = record.providerData ?? null;
    // Older builds wrote the usage under message.usage instead.
    const messageUsage = record.message?.usage && typeof record.message.usage === 'object' ? record.message.usage : null;
    const usage = provider?.usage ?? messageUsage;
    if (!usage || typeof usage !== 'object') {
      skipped += 1;
      continue;
    }
    // The two shapes disagree on where the totals live: provider.usage writes
    // inputTokens, message.usage writes input_tokens. Read one shape at a time
    // so a message record can never be reported as a zero-token request.
    const shaped = provider?.usage
      ? { input: provider.usage.inputTokens, output: provider.usage.outputTokens }
      : { input: messageUsage.input_tokens, output: messageUsage.output_tokens };
    if (!(Number(shaped.input) > 0) && !(Number(shaped.output) > 0)) {
      // A usage envelope with no token numbers is an older/partial record: it
      // must not become a zero row, and it is not a parse failure either.
      skipped += 1;
      continue;
    }
    if (!JSONL_RECORD_TYPES.has(record.type) && !provider?.messageId) {
      skipped += 1;
      continue;
    }
    const firstCall = provider?.rawUsage?.model_calls?.[0] ?? null;
    events.push({
      layout: 'session-jsonl',
      recordId: record.id ?? null,
      usage,
      rawUsage: provider?.rawUsage ?? null,
      step: toInt(provider?.stepSeq) ?? 0,
      requestId: provider?.conversationRequestId ?? null,
      messageId: provider?.messageId ?? record.id ?? null,
      agent: provider?.agent ?? null,
      conversationId: provider?.conversationRequestId ?? null,
      conversationInferred: false,
      model: provider?.model ?? null,
      cwd: typeof record.cwd === 'string' ? record.cwd : null,
      endedAt: toIsoFromMs(normalizeEpochMs(record.timestamp)),
      durationMs: toInt(firstCall?.duration_ms),
      ttftMs: toInt(firstCall?.time_to_first_token_ms),
      finishReason: firstCall?.finish_reason ?? null,
      lineNo: current,
    });
  }

  return { events, badLines, skipped, lineNo: current };
}

export function normalizeCodeBuddy(raw, { timezone = 'Asia/Shanghai', source = 'codebuddy' } = {}) {
  const usage = raw?.usage ?? {};
  const rawUsage = raw?.rawUsage ?? {};
  const jsonl = raw?.layout === 'session-jsonl';
  // Legacy usage carries cache as separate keys; the JSONL's input already
  // contains the cached share (measured: cached ⊆ prompt_tokens).
  const inputTokens = toInt(jsonl ? usage.inputTokens ?? rawUsage.prompt_tokens : usage.inputTokens);
  const outputTokens = toInt(jsonl ? usage.outputTokens ?? rawUsage.completion_tokens : usage.outputTokens);
  const cacheRead = toInt(
    jsonl ? usage.inputTokensDetails?.[0]?.cached_tokens ?? rawUsage.prompt_cache_hit_tokens : usage.cacheTokens,
  );
  const cacheWrite = toInt(jsonl ? rawUsage.prompt_cache_write_tokens ?? rawUsage.cache_creation_input_tokens : usage.cachedWriteTokens);
  const reasoning = toInt(jsonl ? usage.outputTokensDetails?.[0]?.reasoning_tokens : usage.thinkingTokens);
  const creditValue = usage.credit ?? rawUsage.credit;
  const hasCredit = creditValue !== null && creditValue !== undefined && creditValue !== '';
  const credit = hasCredit ? Number(creditValue) : NaN;
  // Project rule: total is always input + output; the source total is only an
  // audit aid and is deliberately not stored.
  const totalTokens = inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null;
  const eventId = raw?.messageId || `${raw?.requestId ?? 'request'}:${raw?.step ?? 0}`;
  const durationMs = raw?.durationMs ?? null;
  // The JSONL records the first-token wait itself, so its rate can be the
  // text-generation window; the legacy log has no such marker and keeps the
  // whole-step window as a lower bound (timing stays `approx`).
  const ttftMs = jsonl ? (raw?.ttftMs ?? null) : null;
  const generationMs = ttftMs !== null && durationMs !== null && durationMs > ttftMs ? durationMs - ttftMs : null;
  const outputTps =
    outputTokens !== null && durationMs !== null && durationMs > 0
      ? (outputTokens * 1000) / (generationMs ?? durationMs)
      : null;
  const projectKey = jsonl
    ? (raw?.cwd ?? raw?.cwdFromCursor ?? null)
    : projectKeyFromLogName(raw?.relPath ?? '');

  return {
    source,
    event_id: eventId,
    session_id: raw?.sessionId ?? raw?.conversationId ?? null,
    project_key: projectKey,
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
    ttft_ms: ttftMs,
    text_ttft_ms: null,
    think_ttft_ms: null,
    sse_connect_ms: null,
    duration_ms: durationMs,
    generation_ms: generationMs,
    output_tps: outputTps,
    timing_quality: jsonl && ttftMs !== null && durationMs !== null && generationMs !== null ? 'exact' : 'approx',
    credits: Number.isFinite(credit) ? credit : null,
    credit_unit: Number.isFinite(credit) ? 'codebuddy-credit' : null,
    status: raw?.contentFilter ? 'content_filter' : 'completed',
    stop_reason: raw?.finishReason ?? null,
    raw_ref: `${raw?.relPath ?? 'logs'}:${raw?.lineNo ?? 0}`,
  };
}

async function walkLogs(rootDir) {
  return walkFiles(rootDir, { match: (name) => name.toLowerCase().endsWith('.log') });
}

async function walkSessions(rootDir) {
  return walkFiles(rootDir, { match: (name) => name.toLowerCase().endsWith('.jsonl') });
}

// Both the raw user file and the merged config reach this source block. The raw
// one is passed alongside the merged block as `declared` (loadConfig -> ingest),
// so "the file set logsDir but no sessionsDir" still means the legacy-only
// contract; without that hint (adapters called directly) the resolved value
// stands.
function explicitSessionsDir(sourceConfig = {}) {
  const declared = sourceConfig.declared;
  if (declared && typeof declared === 'object' && declared.logsDir !== undefined && declared.sessionsDir === undefined) return null;
  if (sourceConfig.logsDir !== undefined && sourceConfig.sessionsDir === undefined) return null;
  return sourceConfig.sessionsDir ?? null;
}

// The two layouts may be found independently: the journal survives the log tree
// being cleaned, and both being absent is the only hard absence. A configured
// directory that cannot be seen is reported per directory, not as one reason,
// so a missing journal next to an old tree still names what is missing.
async function discoverBoth(sourceConfig = {}) {
  // Session journals are opt-in through an explicit `sessionsDir`. The config
  // loader deep-merges this source's default block, so a file that only retargets
  // `logsDir` would otherwise also keep the machine's real `~/.codebuddy/projects`
  // and mix another corpus into the parse; only an explicit key turns them on.
  const sessionsDir = explicitSessionsDir(sourceConfig);
  const logsDir = sourceConfig.logsDir ?? null;
  const errors = [];
  const files = [];
  const legacyFiles = [];
  if (!sessionsDir && !logsDir) {
    return { available: false, reason: 'logsDir not configured', files: [], legacyFiles, errors };
  }
  if (sessionsDir) {
    if (!existsSync(sessionsDir)) {
      errors.push({ file: sessionsDir, reason: 'sessionsDir not found' });
    } else {
      for (const file of await walkSessions(sessionsDir)) files.push({ ...file, layout: 'session-jsonl' });
    }
  }
  if (logsDir) {
    if (!existsSync(logsDir)) {
      errors.push({ file: logsDir, reason: 'logsDir not found' });
    } else {
      for (const file of await walkLogs(logsDir)) {
        legacyFiles.push(file);
        files.push({ ...file, layout: 'legacy-log' });
      }
    }
  }
  // Same rule as WorkBuddy: an existing but empty corpus means no activity, not
  // that collection is broken.
  if (files.length === 0) return { available: false, reason: 'no log files found', files: [], legacyFiles, errors };
  return { available: true, logsDir, sessionsDir, files, legacyFiles, errors };
}

// Decide the one-line legacy note and carry it forward in the cursor.
//
// The live tree was cleaned on 2026-12-05 while the journal kept growing; the
// step lines before that cleanup were never offered to this build and nothing
// on disk can tell how many there were. A note is therefore only "explained"
// (legacyReplaced) when the keept block on the legacy side is BOTH complete
// (it held files, now holds none) and starts before the boundary; a block that
// straddles the boundary is `legacyReplacedBroken` — the numbers say "not
// collected", which is true, instead of claiming the switch accounts for all of
// it. Either flag, once observed, is sticky in the cursor: a later quiet tick
// must not erase a known gap, and re-ticking would not create one that was not
// already there when this build first saw the corpus.
function legacyNote(prevNote, { hadLegacyFiles, legacyFiles, earliestLegacyMtimeMs }) {
  if (prevNote?.replaced) return { replaced: true, since: prevNote.since ?? null, broken: prevNote.broken === true };
  if (!hadLegacyFiles || legacyFiles > 0) return { replaced: false, since: null, broken: false };
  const since = earliestLegacyMtimeMs === null ? null : new Date(earliestLegacyMtimeMs).toISOString();
  const explained = since === null || since <= LEGACY_REPLACED_ON;
  return { replaced: true, since, broken: !explained };
}

export const codebuddyAdapter = defineChunkedAdapter({
  id: 'codebuddy',
  chunked: true, // legacy step 起止/模型/会话映射跨 tick 续接（M27 游标状态）
  label: 'CodeBuddy',

  async discover(sourceConfig = {}) {
    const discovery = await discoverBoth(sourceConfig);
    return { ...discovery, coverage: { errors: discovery.errors.length } };
  },

  async readIncremental(cursor = {}, sourceConfig = {}, discovery = {}) {
    const timezone = sourceConfig.timezone || 'Asia/Shanghai';
    const found = discovery.files ? discovery : await discoverBoth(sourceConfig);
    const files = found.files ?? [];
    const legacyFiles = found.legacyFiles ?? [];
    const prevFiles = cursor?.files ?? {};
    const nextFiles = {};
    const events = [];
    const rotatedFiles = [];
    const snapshots = [];
    // A grammar change that widened what the parser accepts must re-read the
    // files once: lines the old parser rejected were skipped by the cursor.
    const rescan = needsParserUpgrade(cursor?.parserVersion, PARSER_VERSION, 0);
    let upgradeIncomplete = false;
    let bytesRead = 0;
    const errors = [];
    let badLines = 0;
    let stepStarts = 0;
    let stepEnds = 0;
    let inferredConversation = 0;
    let unmappedConversation = 0;
    let sessionFilesScanned = 0;
    let legacyLogFilesScanned = 0;
    let sessionRecords = 0;
    let sessionRecordsWithUsage = 0;
    let earliestLegacyMtimeMs = null;
    let hadLegacyFiles = false;

    for (const relPath of Object.keys(prevFiles)) {
      if (relPath.includes('/projects/')) continue;
      hadLegacyFiles = true;
      const mtime = prevFiles[relPath]?.mtimeMs;
      if (Number.isFinite(mtime)) earliestLegacyMtimeMs = Math.min(earliestLegacyMtimeMs ?? Infinity, mtime);
    }
    for (const file of legacyFiles) {
      hadLegacyFiles = true;
      if (Number.isFinite(file.mtimeMs)) earliestLegacyMtimeMs = Math.min(earliestLegacyMtimeMs ?? Infinity, file.mtimeMs);
    }

    for (const file of files) {
      const layout = file.layout ?? 'legacy-log';
      if (layout === 'session-jsonl') sessionFilesScanned += 1;
      else legacyLogFilesScanned += 1;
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
          layout,
          offset: file.size,
          size: file.size,
          mtimeMs: file.mtimeMs,
          identity: file.identity,
          head: file.head,
          anchor: rotated ? null : (prev?.anchor ?? null),
          lines: prev?.lines ?? 0,
          sessionId: prev?.sessionId ?? null,
          cwd: prev?.cwd ?? null,
          requests: cloneMap(prev?.requests),
          conversations: cloneMap(prev?.conversations),
          agentModels: cloneMap(prev?.agentModels),
          steps: cloneMap(prev?.steps),
          finishes: cloneMap(prev?.finishes),
        };
        continue;
      }

      let tail;
      try {
        tail = await readLineTail(file, offset, { fallbackAnchor: rotated ? null : (prev?.anchor ?? null) });
      } catch (error) {
        if (rescan) upgradeIncomplete = true;
        errors.push(`${file.relPath}: ${error?.message ?? error}`);
        nextFiles[file.relPath] = prev ? { ...prev } : { offset: 0, size: 0, mtimeMs: 0, lines: 0 };
        continue;
      }
      const { snapshot, consumable, nextOffset, anchor } = tail;
      bytesRead += tail.bytesRead;
      snapshots.push({ file, snapshot });
      // Deleting the previous incarnation is only safe once the replacement has
      // actually been read and survived the snapshot guard. Reporting it before
      // the read made an unreadable rotation purge rows that could never be
      // re-inserted (D119).
      if (rotated) rotatedFiles.push(file.relPath);
      if (consumable === '') {
        nextFiles[file.relPath] = {
          ...(rotated || rescan ? { lines: 0 } : (prev ?? { lines: 0 })),
          layout,
          offset: nextOffset,
          size: snapshot.stat.size,
          mtimeMs: snapshot.stat.mtimeMs,
          identity: snapshot.identity,
          head: snapshot.head,
          anchor,
        };
        continue;
      }

      if (layout === 'session-jsonl') {
        const rewound = rotated || rescan;
        const identity = readSessionIdentity(file.relPath, consumable, rewound ? null : prev);
        const parsed = parseSessionRecords(consumable, { lineNo: rewound ? 0 : (prev?.lines ?? 0) });
        badLines += parsed.badLines;
        sessionRecords += parsed.events.length + parsed.skipped;
        sessionRecordsWithUsage += parsed.events.length;
        for (const event of parsed.events) {
          // A record's own `cwd` is the authority; the file-level one covers a
          // build that wrote the header without it.
          events.push({ ...event, cwd: event.cwd ?? identity.cwd, sessionId: identity.sessionId, relPath: file.relPath });
        }
        nextFiles[file.relPath] = {
          layout,
          offset: nextOffset,
          size: snapshot.stat.size,
          mtimeMs: snapshot.stat.mtimeMs,
          identity: snapshot.identity,
          head: snapshot.head,
          anchor,
          lines: parsed.lineNo,
          sessionId: identity.sessionId,
          cwd: identity.cwd,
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
        layout,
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
    const legacy = legacyNote(cursor?.legacy ?? null, {
      hadLegacyFiles,
      legacyFiles: legacyFiles.length,
      earliestLegacyMtimeMs,
    });
    return {
      events,
      errors,
      coverage: {
        stepStarts,
        stepEnds,
        requests: stepEnds,
        inferredConversation,
        unmappedConversation,
        missingUsage: Math.max(0, stepStarts - stepEnds),
        sessionFilesScanned,
        legacyLogFilesScanned,
        sessionRecords,
        sessionRecordsWithUsage,
        legacyReplacedSince: legacy.replaced ? legacy.since : null,
        legacyReplacedBroken: legacy.replaced ? legacy.broken : false,
      },
      cursor: {
        files: nextFiles,
        parserVersion: nextUpgradeVersion(cursor?.parserVersion, PARSER_VERSION, upgradeComplete),
        ...(legacy.replaced ? { legacy } : {}),
      },
      guard: createSnapshotGuard(snapshots),
      filesScanned: files.length,
      bytesRead,
      badLines,
      rotatedFiles,
    };
  },

  normalize(raw, sourceConfig = {}) {
    return normalizeCodeBuddy(raw, {
      timezone: sourceConfig.timezone || 'Asia/Shanghai',
      source: 'codebuddy',
    });
  },
});
