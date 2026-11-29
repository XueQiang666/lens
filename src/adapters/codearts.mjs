import { promises as fs } from 'node:fs';
import path from 'node:path';

import { defineAdapter } from './base.mjs';
import { wallTimeToUtc } from '../time.mjs';
import { assertFileSnapshot, createSnapshotGuard, hasFileTracking, inspectFile, isReplacement, readBoundaryAnchor, readFileSnapshot } from './file-state.mjs';

function toToken(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.trunc(num) : null;
}

function toIso(value, timezone) {
  if (typeof value !== 'string' || !value) return null;
  const wall = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?$/.exec(value);
  if (wall) {
    const parts = {
      year: Number(wall[1]), month: Number(wall[2]), day: Number(wall[3]),
      hour: Number(wall[4]), minute: Number(wall[5]), second: Number(wall[6]),
      millisecond: Number((wall[7] ?? '').padEnd(3, '0').slice(0, 3)),
    };
    const iso = wallTimeToUtc(parts, timezone);
    return Number.isFinite(Date.parse(iso)) ? iso : null;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function projectKeyFromPath(value) {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.replace(/[\\/]+$/, '');
  if (!trimmed) return null;
  return trimmed.replace(/\\/g, '-').replace(/\//g, '-').replace(/:/g, '-');
}

async function walkHistory(rootDir) {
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
      if (!entry.isFile() || entry.name !== 'history.jsonl') continue;
      const relPath = path.relative(rootDir, full).split(path.sep).join('/');
      try {
        files.push(await inspectFile(full, relPath));
      } catch {
        // A session can disappear between readdir and inspect; retry next tick.
      }
    }
  }
  await walk(rootDir);
  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return files;
}

async function readSessionMeta(file) {
  const sessionDir = path.dirname(file.path);
  let meta = {};
  try {
    meta = JSON.parse(await fs.readFile(path.join(sessionDir, 'meta.json'), 'utf8'));
  } catch {
    meta = {};
  }
  return {
    sessionId: typeof meta.session_id === 'string' && meta.session_id ? meta.session_id : path.basename(sessionDir),
    cwd: typeof meta.working_directory === 'string' && meta.working_directory ? meta.working_directory : null,
  };
}

export function parseCodeArtsLines(text, { lineNo = 0, timezone = 'Asia/Shanghai' } = {}) {
  const events = [];
  let badLines = 0;
  let skipped = 0;
  let assistantMessages = 0;
  let missingUsage = 0;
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
    if (record?.role !== 'Assistant') {
      skipped += 1;
      continue;
    }
    assistantMessages += 1;
    const usage = record.token_usage;
    if (!usage || typeof usage !== 'object') {
      missingUsage += 1;
      skipped += 1;
      continue;
    }
    const input = toToken(usage.prompt_tokens);
    const output = toToken(usage.completion_tokens);
    if (input === null || output === null) {
      badLines += 1;
      continue;
    }
    const modelRef = record.model_ref && typeof record.model_ref === 'object' ? record.model_ref : {};
    events.push({
      messageId: typeof record.id === 'string' && record.id ? record.id : null,
      model: typeof modelRef.model_id === 'string' && modelRef.model_id ? modelRef.model_id : null,
      providerId: typeof modelRef.provider_id === 'string' && modelRef.provider_id ? modelRef.provider_id : null,
      agent: typeof record.agent === 'string' && record.agent ? record.agent : null,
      endedAt: toIso(record.timestamp, timezone),
      finishReason: typeof record.finish_reason === 'string' && record.finish_reason ? record.finish_reason : null,
      synthetic: record.synthetic === true,
      input,
      output,
      cacheRead: toToken(usage.cached_tokens),
      reasoning: toToken(usage.reasoning_tokens),
      lineNo: current,
    });
  }

  return { events, badLines, skipped, lineNo: current, assistantMessages, missingUsage };
}

function statusOf(reason) {
  if (!reason) return 'unknown';
  if (['error', 'failed', 'failure'].includes(reason)) return 'error';
  if (['cancelled', 'canceled', 'aborted'].includes(reason)) return 'cancelled';
  if (['interrupted', 'interrupt'].includes(reason)) return 'interrupt';
  if (reason === 'content_filter') return 'content_filter';
  return 'completed';
}

export function normalizeCodeArts(raw) {
  const sessionId = raw.sessionId ?? null;
  return {
    source: 'codearts',
    event_id: raw.messageId || `${sessionId ?? 'session'}:${raw.lineNo}`,
    session_id: sessionId,
    project_key: projectKeyFromPath(raw.cwd),
    project_path: raw.cwd ?? null,
    agent_role: raw.agent ?? null,
    model_raw: raw.model ?? null,
    model_display: raw.model ?? null,
    provider: raw.providerId ?? 'codearts',
    ts_utc: raw.endedAt ?? null,
    input_tokens: raw.input,
    cache_read_tokens: raw.cacheRead,
    cache_write_tokens: null,
    output_tokens: raw.output,
    reasoning_tokens: raw.reasoning,
    text_output_tokens: null,
    think_output_tokens: null,
    total_tokens: raw.input + raw.output,
    token_quality: 'recorded',
    ttft_ms: null,
    text_ttft_ms: null,
    think_ttft_ms: null,
    sse_connect_ms: null,
    duration_ms: null,
    generation_ms: null,
    output_tps: null,
    timing_quality: 'unknown',
    credits: null,
    credit_unit: null,
    status: statusOf(raw.finishReason),
    stop_reason: raw.finishReason ?? null,
    raw_ref: `${raw.relPath ?? 'sessions'}:${raw.lineNo ?? 0}`,
  };
}

export const codeartsAdapter = defineAdapter({
  id: 'codearts',
  chunked: false,
  label: '华为码道',

  async discover(sourceConfig = {}) {
    const sessionsDir = sourceConfig.sessionsDir;
    if (!sessionsDir) return { available: false, reason: 'sessionsDir not configured', files: [] };
    const files = await walkHistory(sessionsDir);
    return { available: files.length > 0, sessionsDir, files };
  },

  async readIncremental(cursor = {}, sourceConfig = {}, discovery = {}) {
    const files = discovery.files ?? (await walkHistory(sourceConfig.sessionsDir));
    const prevFiles = cursor?.files ?? {};
    const nextFiles = {};
    const events = [];
    const rotatedFiles = [];
    const errors = [];
    const snapshots = [];
    let bytesRead = 0;
    let badLines = 0;
    let skipped = 0;
    let assistantMessages = 0;
    let missingUsage = 0;

    for (const file of files) {
      const prev = prevFiles[file.relPath];
      let rotated = isReplacement(prev, file);
      if (!rotated && prev?.anchor && prev.offset > 0) {
        try {
          rotated = await readBoundaryAnchor(file.path, prev.offset) !== prev.anchor;
        } catch (error) {
          errors.push(`${file.relPath}: ${error?.message ?? error}`);
          nextFiles[file.relPath] = { ...prev };
          continue;
        }
      }
      const unchanged = hasFileTracking(prev) && !rotated && prev.head === file.head && prev.identity === file.identity
        && prev.size === file.size && prev.mtimeMs === file.mtimeMs && prev.ctimeMs === file.ctimeMs && prev.offset === file.size;
      if (unchanged) {
        nextFiles[file.relPath] = { ...prev };
        continue;
      }
      const offset = rotated ? 0 : (prev?.offset ?? 0);
      const baseState = rotated ? { lines: 0, sessionId: null, cwd: null } : (prev ?? { lines: 0 });
      let snapshot;
      try {
        snapshot = await readFileSnapshot(file, offset);
      } catch (error) {
        errors.push(`${file.relPath}: ${error?.message ?? error}`);
        nextFiles[file.relPath] = prev ? { ...prev } : { ...baseState, offset: 0, size: file.size, mtimeMs: file.mtimeMs, ctimeMs: file.ctimeMs, identity: file.identity, head: file.head, anchor: null };
        continue;
      }
      bytesRead += snapshot.bytesRead;
      const chunkText = snapshot.buffer.toString('utf8');
      const lastNewline = chunkText.lastIndexOf('\n');
      const consumable = lastNewline >= 0 ? chunkText.slice(0, lastNewline + 1) : '';
      const nextOffset = offset + Buffer.byteLength(consumable, 'utf8');
      let anchor;
      try {
        anchor = consumable ? await readBoundaryAnchor(file.path, nextOffset) : (rotated ? null : (prev?.anchor ?? null));
        assertFileSnapshot(file, snapshot);
        snapshots.push({ file, snapshot });
      } catch (error) {
        errors.push(`${file.relPath}: ${error?.message ?? error}`);
        nextFiles[file.relPath] = prev ? { ...prev } : { ...baseState, offset: 0, size: file.size, mtimeMs: file.mtimeMs, ctimeMs: file.ctimeMs, identity: file.identity, head: file.head, anchor: null };
        continue;
      }
      if (rotated) rotatedFiles.push(file.relPath);
      if (!consumable) {
        nextFiles[file.relPath] = {
          ...baseState, offset: nextOffset, size: snapshot.stat.size, mtimeMs: snapshot.stat.mtimeMs, ctimeMs: snapshot.stat.ctimeMs,
          identity: snapshot.identity, head: snapshot.head, anchor,
        };
        continue;
      }

      const identity = !rotated && prev?.sessionId
        ? { sessionId: prev.sessionId, cwd: prev.cwd ?? null }
        : await readSessionMeta(file);
      const parsed = parseCodeArtsLines(consumable, { lineNo: rotated ? 0 : (prev?.lines ?? 0), timezone: sourceConfig.timezone || 'Asia/Shanghai' });
      badLines += parsed.badLines;
      skipped += parsed.skipped;
      assistantMessages += parsed.assistantMessages;
      missingUsage += parsed.missingUsage;
      for (const event of parsed.events) events.push({ ...event, ...identity, relPath: file.relPath });
      nextFiles[file.relPath] = {
        offset: nextOffset,
        size: snapshot.stat.size,
        mtimeMs: snapshot.stat.mtimeMs,
        ctimeMs: snapshot.stat.ctimeMs,
        identity: snapshot.identity,
        head: snapshot.head,
        anchor,
        lines: parsed.lineNo,
        ...identity,
      };
    }

    return {
      events,
      cursor: { files: nextFiles },
      filesScanned: files.length,
      bytesRead,
      badLines,
      errors,
      guard: createSnapshotGuard(snapshots),
      rotatedFiles,
      coverage: {
        sessions: files.length,
        assistantMessages,
        requests: events.length,
        missingUsage,
        skipped,
      },
    };
  },

  normalize(raw) {
    return normalizeCodeArts(raw);
  },
});
