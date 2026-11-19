import { promises as fs } from 'node:fs';
import path from 'node:path';

import { defineAdapter } from './base.mjs';
import { wallTimeToUtc } from '../time.mjs';

const END_MARKER = 'qua.end:';
const START_MARKER = 'qua.start:';
const PREFIX_RE = /^\[(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2}):(\d{2})\.(\d{3})\]/;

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

export const workbuddyAdapter = defineAdapter({
  id: 'workbuddy',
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
    let bytesRead = 0;
    let badLines = 0;
    let startLines = 0;
    let endLines = 0;

    for (const file of files) {
      const prev = prevFiles[file.relPath];
      const unchanged =
        prev && prev.size === file.size && prev.mtimeMs === file.mtimeMs && prev.offset === file.size;

      if (unchanged) {
        nextFiles[file.relPath] = { ...prev };
        continue;
      }

      let offset = prev?.offset ?? 0;
      let lineBase = prev?.lines ?? 0;
      if (prev && file.size < prev.offset) {
        rotatedFiles.push(file.relPath);
        offset = 0;
        lineBase = 0;
      }

      const length = file.size - offset;
      if (length <= 0) {
        nextFiles[file.relPath] = { offset: file.size, size: file.size, mtimeMs: file.mtimeMs, lines: lineBase };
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
          : { offset: 0, size: file.size, mtimeMs: file.mtimeMs, lines: 0 };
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
        if (!isEnd && !isStart) continue;

        const prefix = parsePrefix(line);
        const tsUtc = prefix ? wallTimeToUtc(prefix, timezone) : null;
        let payload = null;
        try {
          payload = extractPayload(line, isEnd ? END_MARKER : START_MARKER);
        } catch {
          if (isEnd) badLines += 1;
          continue;
        }
        if (!payload) {
          if (isEnd) badLines += 1;
          continue;
        }

        const messageId = payload.message_id || null;
        if (isStart) {
          startLines += 1;
          if (messageId) startIds.add(messageId);
        }
        if (isEnd) {
          endLines += 1;
          if (messageId) endIds.add(messageId);
          events.push({ payload, relPath: file.relPath, lineNo, tsUtc });
        }
      }

      nextFiles[file.relPath] = {
        offset: offset + consumedBytes,
        size: file.size,
        mtimeMs: file.mtimeMs,
        lines: lineNo,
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
        startLines,
        endLines,
        startUniqueIds: startIds.size,
        endUniqueIds: endIds.size,
        missingEndIds: [...startIds].filter((id) => !endIds.has(id)),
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
