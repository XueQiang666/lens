// DoubaoWork (豆包工作) visible-transcript activity adapter.
//
// The source has no request id, request timestamp, model or usage. It therefore
// emits session/agent activity rows, never usage_event records. Token counts are
// a full visible-transcript replay estimate, not a lower bound or a bill.
//
// Privacy: transcript bodies are parsed in memory and immediately discarded.
// The cursor stores byte offsets, a numeric partial-line length, file identity
// hashes and numeric aggregates only. A torn line is re-read from disk on the
// next tick; its body is never persisted in the cursor.

import { promises as fs } from 'node:fs';
import path from 'node:path';

import { defineAdapter } from './base.mjs';
import { createSnapshotGuard, inspectFile, readBoundaryAnchor, readFileSnapshot } from './file-state.mjs';
import { linePrefix, nextLineOffset, readLineAnchor } from './line-source.mjs';
import { estimateTokens, extractText } from '../qoder/estimate.mjs';

const SOURCE = 'doubaowork';
const PARSER_VERSION = 1;
const ESTIMATE_METHOD = 'doubao-visible-replay-v1';
const ROLES = new Set(['user', 'assistant', 'tool']);
const AGGREGATE_FIELDS = [
  'records_total',
  'user_records',
  'assistant_records',
  'tool_records',
  'visible_user_tokens',
  'visible_assistant_output_tokens',
  'visible_tool_result_tokens',
  'visible_input_replay_tokens',
  'visible_total_replay_tokens',
  'context',
];

export function defaultDoubaoWorkSessionsDir() {
  if (!process.env.LOCALAPPDATA) return null;
  return path.join(
    process.env.LOCALAPPDATA,
    'DoubaoWork',
    'User Data',
    'Default',
    '.doubaowork',
    'agent_mode',
    'workspace',
    '.sessions',
  );
}

function emptyAggregate() {
  return {
    records_total: 0,
    user_records: 0,
    assistant_records: 0,
    tool_records: 0,
    visible_user_tokens: 0,
    visible_assistant_output_tokens: 0,
    visible_tool_result_tokens: 0,
    visible_input_replay_tokens: 0,
    visible_total_replay_tokens: 0,
    context: 0,
  };
}

function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function restoreAggregate(value) {
  if (!value || typeof value !== 'object') return null;
  for (const field of AGGREGATE_FIELDS) {
    if (!isCount(value[field])) return null;
  }
  const aggregate = emptyAggregate();
  for (const field of AGGREGATE_FIELDS) aggregate[field] = value[field];
  aggregate.visible_total_replay_tokens = aggregate.visible_input_replay_tokens + aggregate.visible_assistant_output_tokens;
  return aggregate;
}

function nullableText(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

// Rebuild every cursor entry from an allowlist. In particular, never spread an
// incoming cursor object: a malformed/old cursor must not be able to echo body
// text into the next persisted cursor.
function restoreFileCursor(value) {
  if (!value || typeof value !== 'object') return null;
  if (!isCount(value.offset) || !isCount(value.size) || value.offset > value.size || !isCount(value.partial)) return null;
  if (typeof value.mtimeMs !== 'number' || !Number.isFinite(value.mtimeMs)) return null;
  const aggregate = restoreAggregate(value.aggregate);
  if (!aggregate) return null;
  return {
    offset: value.offset,
    size: value.size,
    mtimeMs: value.mtimeMs,
    partial: value.partial,
    aggregate,
    identity: nullableText(value.identity),
    head: nullableText(value.head),
    anchor: nullableText(value.anchor),
    agent_role: nullableText(value.agent_role),
    started_at: nullableText(value.started_at),
  };
}

function applyRecord(aggregate, record) {
  if (!record || typeof record !== 'object' || !ROLES.has(record.role)) return false;
  aggregate.records_total += 1;

  if (record.role === 'user' || record.role === 'tool') {
    const tokens = estimateTokens(extractText(record.content));
    aggregate.context += tokens;
    if (record.role === 'user') {
      aggregate.user_records += 1;
      aggregate.visible_user_tokens += tokens;
    } else {
      aggregate.tool_records += 1;
      aggregate.visible_tool_result_tokens += tokens;
    }
    return true;
  }

  const toolCalls = JSON.stringify(record.tool_calls ?? []);
  const output = estimateTokens(`${extractText(record.content)}\n${toolCalls}`);
  aggregate.assistant_records += 1;
  aggregate.visible_input_replay_tokens += aggregate.context;
  aggregate.visible_assistant_output_tokens += output;
  aggregate.context += output;
  aggregate.visible_total_replay_tokens = aggregate.visible_input_replay_tokens + aggregate.visible_assistant_output_tokens;
  return true;
}

function parseCompleteLines(text, aggregate) {
  let badLines = 0;
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      badLines += 1;
      continue;
    }
    if (!applyRecord(aggregate, record)) badLines += 1;
  }
  return badLines;
}

function identityOf(relPath) {
  const parts = relPath.split('/');
  if (parts.length !== 5 || parts[1] !== 'agents' || parts[3] !== 'system' || parts[4] !== 'trajectory.jsonl') return null;
  return { sessionId: parts[0], agentId: parts[2] };
}

async function readDir(dir, errors, relDir = '') {
  try {
    return await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return [];
    errors.push(`${relDir || '.'}: ${error?.message ?? error}`);
    return [];
  }
}

async function walkSessions(sessionsDir) {
  const files = [];
  const errors = [];
  const sessionEntries = await readDir(sessionsDir, errors);
  sessionEntries.sort((a, b) => a.name.localeCompare(b.name));

  for (const sessionEntry of sessionEntries) {
    if (!sessionEntry.isDirectory()) continue;
    const sessionDir = path.join(sessionsDir, sessionEntry.name);
    const agentsDir = path.join(sessionDir, 'agents');
    const agentEntries = await readDir(agentsDir, errors, `${sessionEntry.name}/agents`);
    agentEntries.sort((a, b) => a.name.localeCompare(b.name));
    for (const agentEntry of agentEntries) {
      if (!agentEntry.isDirectory()) continue;
      const systemDir = path.join(agentsDir, agentEntry.name, 'system');
      const systemEntries = await readDir(systemDir, errors, `${sessionEntry.name}/agents/${agentEntry.name}/system`);
      for (const entry of systemEntries) {
        if (!entry.isFile() || entry.name !== 'trajectory.jsonl') continue;
        const fullPath = path.join(systemDir, entry.name);
        const relPath = path.relative(sessionsDir, fullPath).split(path.sep).join('/');
        const identity = identityOf(relPath);
        if (!identity) continue;
        try {
          files.push({
            ...(await inspectFile(fullPath, relPath)),
            sessionId: identity.sessionId,
            agentId: identity.agentId,
            assignmentPath: path.join(systemDir, 'assignment.md'),
          });
        } catch (error) {
          // A session can disappear between readdir and inspect; retry next tick.
          errors.push(`${relPath}: ${error?.message ?? error}`);
        }
      }
    }
  }
  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return { files, errors };
}

function parseAssignment(text) {
  // Only the metadata block is authoritative. Turn requirements appended below
  // may themselves contain lines such as "- Role:" or "- Created:".
  const beforeTurns = text.split(/^##\s/m, 1)[0];
  const header = beforeTurns.split(/\r?\n\s*\r?\n/, 1)[0];
  const role = header.match(/^\s*-\s*Role:\s*(.*?)\s*$/mi)?.[1] ?? null;
  const created = header.match(/^\s*-\s*Created:\s*(.*?)\s*$/mi)?.[1] ?? null;
  return {
    agent_role: role || null,
    started_at: created && Number.isFinite(Date.parse(created)) ? created : null,
  };
}

async function readAssignment(file, prev, errors) {
  try {
    const text = await fs.readFile(file.assignmentPath, 'utf8');
    return { ...parseAssignment(text), missing: false, failed: false };
  } catch (error) {
    if (error?.code === 'ENOENT') return { agent_role: null, started_at: null, missing: true, failed: false };
    errors.push(`${file.relPath}: assignment.md: ${error?.message ?? error}`);
    // Do not erase previously known metadata because of a transient read error.
    return {
      agent_role: prev?.agent_role ?? null,
      started_at: prev?.started_at ?? null,
      missing: false,
      failed: true,
    };
  }
}

function isObviousReplacement(prev, file) {
  if (!prev) return false;
  if (file.size < prev.size || file.size < prev.offset) return true;
  if (prev.identity && file.identity && prev.identity !== file.identity) return true;
  if (prev.head && file.head && prev.head !== file.head) return true;
  if (file.size === prev.size && file.mtimeMs !== prev.mtimeMs) return true;
  if ((!prev.identity || !prev.head) && (file.size !== prev.size || file.mtimeMs !== prev.mtimeMs)) return true;
  return false;
}

function activityRow(file, state, stat) {
  return {
    source: SOURCE,
    session_id: file.sessionId,
    agent_id: file.agentId,
    agent_role: state.agent_role,
    started_at: state.started_at,
    records_total: state.aggregate.records_total,
    user_records: state.aggregate.user_records,
    assistant_records: state.aggregate.assistant_records,
    tool_records: state.aggregate.tool_records,
    visible_user_tokens: state.aggregate.visible_user_tokens,
    visible_assistant_output_tokens: state.aggregate.visible_assistant_output_tokens,
    visible_tool_result_tokens: state.aggregate.visible_tool_result_tokens,
    visible_input_replay_tokens: state.aggregate.visible_input_replay_tokens,
    visible_total_replay_tokens: state.aggregate.visible_input_replay_tokens + state.aggregate.visible_assistant_output_tokens,
    token_quality: 'estimated',
    calibration_status: 'uncalibrated',
    estimate_method: ESTIMATE_METHOD,
    raw_ref: `${file.relPath}:activity`,
    file_size: stat.size,
    file_mtime_ms: stat.mtimeMs,
  };
}

function normalizeActivity(raw) {
  if (!raw || raw.source !== SOURCE) return null;
  return {
    source: SOURCE,
    session_id: nullableText(raw.session_id),
    agent_id: nullableText(raw.agent_id),
    agent_role: nullableText(raw.agent_role),
    started_at: nullableText(raw.started_at),
    records_total: raw.records_total,
    user_records: raw.user_records,
    assistant_records: raw.assistant_records,
    tool_records: raw.tool_records,
    visible_user_tokens: raw.visible_user_tokens,
    visible_assistant_output_tokens: raw.visible_assistant_output_tokens,
    visible_tool_result_tokens: raw.visible_tool_result_tokens,
    visible_input_replay_tokens: raw.visible_input_replay_tokens,
    visible_total_replay_tokens: raw.visible_input_replay_tokens + raw.visible_assistant_output_tokens,
    token_quality: 'estimated',
    calibration_status: 'uncalibrated',
    estimate_method: ESTIMATE_METHOD,
    raw_ref: nullableText(raw.raw_ref),
    file_size: raw.file_size,
    file_mtime_ms: raw.file_mtime_ms,
  };
}

export const doubaoWorkAdapter = defineAdapter({
  id: SOURCE,
  chunked: true,
  label: '豆包工作 · 转录粗估',

  async discover(sourceConfig = {}) {
    const sessionsDir = sourceConfig.sessionsDir || defaultDoubaoWorkSessionsDir();
    if (!sessionsDir) return { available: false, reason: 'sessionsDir not configured', files: [], errors: [] };
    try {
      const stat = await fs.stat(sessionsDir);
      if (!stat.isDirectory()) return { available: false, reason: 'sessionsDir is not a directory', files: [], errors: [] };
    } catch (error) {
      const reason = error?.code === 'ENOENT' ? 'sessionsDir not found' : 'sessionsDir not readable';
      return { available: false, reason, files: [], errors: [`${reason}: ${error?.message ?? error}`] };
    }
    const { files, errors } = await walkSessions(sessionsDir);
    return {
      available: true,
      reason: null,
      sessionsDir,
      files,
      errors,
      coverage: {
        files: files.length,
        sessions: new Set(files.map((file) => file.sessionId)).size,
        agents: files.length,
        complete: errors.length === 0,
        errors: errors.length,
      },
    };
  },

  async readIncremental(cursor = {}, sourceConfig = {}, discovery = {}) {
    const sessionsDir = sourceConfig.sessionsDir || defaultDoubaoWorkSessionsDir();
    const walked = discovery.files ? { files: discovery.files, errors: [] } : (sessionsDir ? await walkSessions(sessionsDir) : { files: [], errors: [] });
    const files = walked.files;
    const errors = [...(discovery.errors ?? []), ...walked.errors];
    const prevFiles = cursor?.files && typeof cursor.files === 'object' ? cursor.files : {};
    const hasCursor = Object.keys(prevFiles).length > 0;
    const staleParser = (hasCursor && cursor?.parserVersion !== PARSER_VERSION) || cursor?.pendingRebuild === true;
    const rebuild = staleParser || sourceConfig.forceRebuild === true;
    const nextFiles = {};
    const activity = [];
    const rotatedFiles = [];
    const scannedFiles = [];
    const snapshots = [];
    let bytesRead = 0;
    let badLines = 0;
    let unreadableFiles = 0;
    let assignmentErrors = 0;
    const metadataByFile = new Map();
    const mainStartedBySession = new Map();
    for (const file of files) {
      const prev = restoreFileCursor(prevFiles[file.relPath]);
      const beforeAssignmentErrors = errors.length;
      const metadata = await readAssignment(file, prev, errors);
      if (errors.length > beforeAssignmentErrors) assignmentErrors += 1;
      metadataByFile.set(file.relPath, metadata);
      if (metadata.agent_role === 'main' && metadata.started_at) mainStartedBySession.set(file.sessionId, metadata.started_at);
    }
    for (const [relPath, value] of Object.entries(prevFiles)) {
      const prev = restoreFileCursor(value);
      if (!prev || prev.agent_role !== 'main' || !prev.started_at) continue;
      const sessionId = relPath.split('/')[0];
      if (!mainStartedBySession.has(sessionId)) mainStartedBySession.set(sessionId, prev.started_at);
    }

    for (const file of files) {
      const prev = restoreFileCursor(prevFiles[file.relPath]);
      let replaced = Boolean(prev && !rebuild && isObviousReplacement(prev, file));
      let reset = rebuild || !prev || replaced;
      if (!reset && prev?.anchor && prev.offset > 0) {
        try {
          replaced = (await readBoundaryAnchor(file.path, prev.offset)) !== prev.anchor;
          reset = replaced;
        } catch (error) {
          errors.push(`${file.relPath}: ${error?.message ?? error}`);
          unreadableFiles += 1;
          if (prev) nextFiles[file.relPath] = prev;
          continue;
        }
      }

      const metadata = metadataByFile.get(file.relPath);
      const startedAt = mainStartedBySession.get(file.sessionId) ?? null;
      const metadataChanged = !prev || prev.agent_role !== metadata.agent_role || prev.started_at !== startedAt;
      const unchanged = !reset && prev.size === file.size && prev.mtimeMs === file.mtimeMs
        && prev.identity === file.identity && prev.head === file.head && prev.offset === file.size;

      if (unchanged) {
        const state = { ...prev, agent_role: metadata.agent_role, started_at: startedAt };
        nextFiles[file.relPath] = state;
        if (metadataChanged) activity.push(activityRow(file, state, file));
        continue;
      }

      const offset = reset ? 0 : prev.offset;
      let snapshot;
      try {
        snapshot = await readFileSnapshot(file, offset);
      } catch (error) {
        errors.push(`${file.relPath}: ${error?.message ?? error}`);
        unreadableFiles += 1;
        if (prev) nextFiles[file.relPath] = prev;
        continue;
      }
      bytesRead += snapshot.bytesRead;

      // A newline byte cannot occur inside a UTF-8 multibyte sequence, so the
      // last complete line is also a safe byte boundary for the next read.
      const prefix = linePrefix(snapshot.buffer);
      const completeBytes = prefix.bytes;
      const completeText = prefix.text;
      const nextOffset = nextLineOffset(offset, prefix);
      const aggregate = reset ? emptyAggregate() : restoreAggregate(prev.aggregate);
      badLines += parseCompleteLines(completeText, aggregate);

      let anchor;
      try {
        anchor = await readLineAnchor(file.path, nextOffset, { allowZero: true });
        snapshots.push({ file, snapshot });
      } catch (error) {
        errors.push(`${file.relPath}: ${error?.message ?? error}`);
        unreadableFiles += 1;
        if (prev) nextFiles[file.relPath] = prev;
        continue;
      }

      const state = {
        offset: nextOffset,
        size: snapshot.stat.size,
        mtimeMs: snapshot.stat.mtimeMs,
        // Numeric byte count only. The partial body remains in the read-only
        // source file and is re-read together with the next append.
        partial: snapshot.buffer.length - completeBytes,
        aggregate,
        identity: snapshot.identity,
        head: snapshot.head,
        anchor,
        agent_role: metadata.agent_role,
        started_at: startedAt,
      };
      nextFiles[file.relPath] = state;
      scannedFiles.push(file.relPath);
      if (replaced) rotatedFiles.push(file.relPath);
      activity.push(activityRow(file, state, snapshot.stat));
    }

    // Vanished files remain in the cursor (and in the activity table) as
    // history. Unreadable current files already retained their prior state.
    for (const [relPath, value] of Object.entries(prevFiles)) {
      if (Object.hasOwn(nextFiles, relPath)) continue;
      const prev = restoreFileCursor(value);
      if (prev) nextFiles[relPath] = prev;
    }

    const discoveryErrors = Number(discovery.errors?.length ?? 0) + walked.errors.length;
    const pendingRebuild = rebuild && (unreadableFiles > 0 || assignmentErrors > 0 || discoveryErrors > 0);
    const totals = emptyAggregate();
    for (const state of Object.values(nextFiles)) {
      for (const field of AGGREGATE_FIELDS) {
        if (field !== 'context') totals[field] += state.aggregate[field];
      }
    }

    return {
      events: [],
      activity,
      cursor: {
        files: nextFiles,
        parserVersion: pendingRebuild ? (cursor?.parserVersion ?? 0) : PARSER_VERSION,
        pendingRebuild,
      },
      filesScanned: files.length,
      bytesRead,
      badLines,
      errors,
      guard: createSnapshotGuard(snapshots),
      rotatedFiles,
      rebuild,
      scannedFiles,
      coverage: {
        filesScanned: files.length,
        filesRead: scannedFiles.length,
        sessions: new Set(files.map((file) => file.sessionId)).size,
        agents: files.length,
        activityRows: activity.length,
        recordsTotal: totals.records_total,
        assistantRecords: totals.assistant_records,
        visibleTotalReplayTokens: totals.visible_total_replay_tokens,
        badLines,
        rotatedFiles: rotatedFiles.length,
        rebuiltFiles: rebuild ? scannedFiles.length : 0,
        unreadableFiles,
        assignmentErrors,
        complete: unreadableFiles === 0 && assignmentErrors === 0 && walked.errors.length === 0 && (discovery.errors?.length ?? 0) === 0,
        estimateMethod: ESTIMATE_METHOD,
        tokenQuality: 'estimated',
        calibrationStatus: 'uncalibrated',
        nonBillable: true,
      },
    };
  },

  normalize() {
    // Deliberately no usage_event projection: this source is activity-only.
    return null;
  },

  normalizeActivity,
});

// Registry naming follows the source id; keep the brand-cased alias for direct
// adapter consumers as well.
export const doubaoworkAdapter = doubaoWorkAdapter;
