import { promises as fs } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

import { defineAdapter } from './base.mjs';

function toToken(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.trunc(num) : null;
}

function toIso(value) {
  if (typeof value !== 'string' || !value) return null;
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
      try {
        const stat = await fs.stat(full);
        let head = null;
        let handle;
        try {
          handle = await fs.open(full, 'r');
          const buffer = Buffer.alloc(256);
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
          head = buffer.subarray(0, bytesRead).toString('base64');
        } catch {
          // A session can disappear between stat and read; retry next tick.
        } finally {
          await handle?.close().catch(() => {});
        }
        files.push({
          path: full,
          relPath: path.relative(rootDir, full).split(path.sep).join('/'),
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          ctimeMs: stat.ctimeMs,
          identity: `${stat.dev}:${stat.ino}`,
          head,
        });
      } catch {
        // A session can disappear between readdir and stat; retry next tick.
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

async function readAnchor(filePath, offset) {
  if (!offset) return null;
  let handle;
  try {
    handle = await fs.open(filePath, 'r');
    const hash = createHash('sha256');
    let position = 0;
    while (position < offset) {
      const length = Math.min(1024 * 1024, offset - position);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, position);
      if (!bytesRead) return null;
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    return hash.digest('base64');
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export function parseCodeArtsLines(text, { lineNo = 0 } = {}) {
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
      endedAt: toIso(record.timestamp),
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
    let bytesRead = 0;
    let badLines = 0;
    let skipped = 0;
    let assistantMessages = 0;
    let missingUsage = 0;

    for (const file of files) {
      const prev = prevFiles[file.relPath];
      let rotated = prev !== undefined && (file.size < prev.offset || prev.head !== file.head || prev.identity !== file.identity);
      const unchanged = prev && !rotated && prev.head === file.head && prev.identity === file.identity
        && prev.size === file.size && prev.mtimeMs === file.mtimeMs && prev.ctimeMs === file.ctimeMs && prev.offset === file.size;
      if (unchanged) {
        nextFiles[file.relPath] = { ...prev };
        continue;
      }
      let anchor = prev?.anchor ?? null;
      if (!rotated && prev?.offset > 0) {
        anchor = await readAnchor(file.path, prev.offset);
        if (anchor !== prev.anchor) rotated = true;
      }

      if (rotated) anchor = null;
      const offset = rotated ? 0 : (prev?.offset ?? 0);
      if (rotated) rotatedFiles.push(file.relPath);
      const baseState = rotated ? { lines: 0, sessionId: null, cwd: null } : (prev ?? { lines: 0 });
      const length = file.size - offset;
      if (length <= 0) {
        nextFiles[file.relPath] = {
          ...baseState, offset: file.size, size: file.size, mtimeMs: file.mtimeMs, ctimeMs: file.ctimeMs,
          identity: file.identity, head: file.head, anchor: await readAnchor(file.path, file.size),
        };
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
        continue;
      } finally {
        await handle?.close().catch(() => {});
      }

      const lastNewline = chunkText.lastIndexOf('\n');
      const consumable = lastNewline >= 0 ? chunkText.slice(0, lastNewline + 1) : '';
      if (!consumable) {
        nextFiles[file.relPath] = {
          ...baseState, offset, size: file.size, mtimeMs: file.mtimeMs, ctimeMs: file.ctimeMs,
          identity: file.identity, head: file.head, anchor,
        };
        continue;
      }

      const identity = !rotated && prev?.sessionId
        ? { sessionId: prev.sessionId, cwd: prev.cwd ?? null }
        : await readSessionMeta(file);
      const parsed = parseCodeArtsLines(consumable, { lineNo: rotated ? 0 : (prev?.lines ?? 0) });
      badLines += parsed.badLines;
      skipped += parsed.skipped;
      assistantMessages += parsed.assistantMessages;
      missingUsage += parsed.missingUsage;
      for (const event of parsed.events) {
        events.push({ ...event, ...identity, relPath: file.relPath });
      }
      const nextOffset = offset + Buffer.byteLength(consumable, 'utf8');
      nextFiles[file.relPath] = {
        offset: nextOffset,
        size: file.size,
        mtimeMs: file.mtimeMs,
        ctimeMs: file.ctimeMs,
        identity: file.identity,
        head: file.head,
        anchor: await readAnchor(file.path, nextOffset),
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
