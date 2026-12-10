// MiniMax Code (MCode) adapter.
//
// Source layout (`<data parent>/.minimax/v2/sessions`, default `~/.minimax/v2/sessions`):
//   <year>/<month>/<day>/<HH-mm-ss-mmm>-session_<base64url(sessionId)>/messages.jsonl
//
// The data parent moves (see the app's own `localRuntimeDataParentDir`), so
// every parent it records is scanned; files outside the configured primary root
// get a namespaced relPath so cursors of the historical root stay put.
// MiniMax copies on a move instead of relocating, so the same session really
// exists under both parents (3253 of 3824 records on the author's machine).
// `event_id` is the source `message_id`, which is path-independent, so the
// overlap collapses to one row at insert time instead of double-counting.
//
// Every model call is one JSONL record; assistant records carry the server
// usage:
//   {"message_id":"msg-…","turn_id":"turn_…","message":{"role":"assistant",
//    "api":"anthropic-messages","provider":"minimax","model":"MiniMax-M3.1-Flash",
//    "usage":{"input":32115,"output":345,"cacheRead":3840,"cacheWrite":0,
//             "totalTokens":36300,"cost":{…}},
//    "stopReason":"toolUse","timestamp":1788318810436,"responseId":"…"}}
//
// Caliber: `input` EXCLUDES cache. Verified on 2953/2953 records:
//   totalTokens = input + output + cacheRead + cacheWrite
// lens treats cache as part of the prompt, so the stored input is
// `input + cacheRead + cacheWrite` and the cached parts stay visible in their
// own columns (same normalization as dsh). `cost` is all zeros in this build —
// it is not a real price, so credits stay null instead of claiming zero spend.
//
// Timing: records carry only a completion timestamp; there is no duration or
// first-token marker, so timing stays `unknown` rather than approximated from
// neighbouring records.
//
// Project dimension: neither the record nor manifest.json names a workspace
// (the workspace only appears inside prompt text), so project_key stays null
// and the usage lands in "未归属" instead of guessing from message bodies.
//
// Privacy: the same JSONL holds full prompts, thinking and tool output. Only
// ids, model, usage and the timestamp are read; no content leaves this module.

import { promises as fs, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { defineAdapter } from './base.mjs';
import { toInt } from './util.mjs';
import { walkFiles } from './walk.mjs';
import { readLineTail } from './file-incremental/tail.mjs';
import { createSnapshotGuard, hasFileTracking, isReplacement, readBoundaryAnchor } from './file-state.mjs';
import { normalizeEpochMs, toIsoFromMs } from '../time.mjs';

const SOURCE = 'minimax';
const SESSION_PREFIX = 'session_';

// Directory names are `<HH-mm-ss-mmm>-session_<base64url(sessionId)>`; decoding
// avoids reading manifest.json on every tick. Anything unexpected falls back to
// the manifest.
export function sessionIdFromDirName(name) {
  if (typeof name !== 'string') return null;
  const match = /(?:^|[-\s])session_([A-Za-z0-9_-]+)$/.exec(name);
  if (!match) return null;
  try {
    const decoded = Buffer.from(match[1], 'base64url').toString('utf8');
    return /^mvs_[0-9a-z]+$/i.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

async function readManifestSessionId(sessionDir) {
  try {
    const text = await fs.readFile(path.join(sessionDir, 'manifest.json'), 'utf8');
    const manifest = JSON.parse(text);
    return typeof manifest?.sessionId === 'string' && manifest.sessionId ? manifest.sessionId : null;
  } catch {
    return null;
  }
}

async function walkSessions(rootDir) {
  return walkFiles(rootDir, { match: (name) => name === 'messages.jsonl' });
}

// MiniMax moves its runtime data and records where it moved to:
// `localRuntimeDataParentDir` is the parent it writes to now,
// `localRuntimePreviousDataParentDirs` the ones it moved away from. Sessions then
// live in more than one `<parent>/.minimax/v2/sessions`, and reading only the
// default root silently loses whichever side the app is not writing to today.
// Discovery happens here (package defaults) instead of inside the read path, so
// a run never touches an unrelated app profile.
const RUNTIME_CONFIG_RELATIVE = [
  'MiniMax/minimax-agent-cn-config.json',
  'MiniMax/minimax-agent-config.json',
];

function toNonEmptyStrings(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item.trim()) : [];
}

function runtimeDataParents(file) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
  const config = parsed?.config ?? {};
  const parents = [];
  if (typeof config.localRuntimeDataParentDir === 'string' && config.localRuntimeDataParentDir.trim()) {
    parents.push(config.localRuntimeDataParentDir.trim());
  }
  parents.push(...toNonEmptyStrings(config.localRuntimePreviousDataParentDirs));
  return parents.map((parent) => path.join(parent, '.minimax', 'v2', 'sessions'));
}

export function defaultMinimaxSessionsDirs({ appData = process.env.APPDATA || path.join(homedir(), 'AppData', 'Roaming') } = {}) {
  const sessionsDir = defaultSessionsRoot();
  const extraSessionsDirs = [];
  for (const rel of RUNTIME_CONFIG_RELATIVE) {
    for (const dir of runtimeDataParents(path.join(appData, rel))) {
      if (sameRoot(dir, sessionsDir)) continue;
      if (extraSessionsDirs.some((seen) => sameRoot(seen, dir))) continue;
      extraSessionsDirs.push(dir);
    }
  }
  return { sessionsDir, extraSessionsDirs };
}

export function defaultSessionsRoot() {
  return path.join(homedir(), '.minimax', 'v2', 'sessions');
}

function sameRoot(a, b) {
  return path.resolve(a).replace(/[\\/]+$/, '').toLowerCase() === path.resolve(b).replace(/[\\/]+$/, '').toLowerCase();
}

// Every configured root is scanned. The primary keeps its historical relPaths so
// cursor keys and raw_ref stay stable; any other root is namespaced by its data
// parent. The parents MiniMax recorded are only followed while the primary still
// is the built-in default: a configured `sessionsDir` means "read exactly here",
// and silently adding the live install would pull real sessions into a run that
// was pointed at a copy. `extraSessionsDirs` (any array) is the explicit way in.
export function resolveSessionRoots(sourceConfig = {}, { appData } = {}) {
  const primary = sourceConfig.sessionsDir || defaultSessionsRoot();
  const roots = [primary];
  if (Array.isArray(sourceConfig.extraSessionsDirs)) {
    roots.push(...toNonEmptyStrings(sourceConfig.extraSessionsDirs));
  } else if (sameRoot(primary, defaultSessionsRoot())) {
    roots.push(...defaultMinimaxSessionsDirs({ appData }).extraSessionsDirs);
  }
  const seen = new Set();
  const unique = [];
  for (const root of roots) {
    const key = path.resolve(root).replace(/[\\/]+$/, '').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(root);
  }
  return unique;
}

// The configured primary root keeps its historical relPaths so cursor keys and
// raw_ref stay stable; any other root is namespaced by its data parent.
export function rootTag(rootDir, primaryRoot) {
  if (!primaryRoot) return '';
  const resolved = path.resolve(rootDir);
  if (resolved.toLowerCase() === path.resolve(primaryRoot).toLowerCase()) return '';
  const marker = `${path.sep}.minimax${path.sep}`.toLowerCase();
  const at = resolved.toLowerCase().indexOf(marker);
  const base = at > 0 ? resolved.slice(0, at) : path.dirname(path.dirname(path.dirname(resolved)));
  const slug = base.replace(/^([A-Za-z]):/, '$1').replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '') || 'root';
  return `${slug}/`;
}

function displayRoot(dir) {
  const resolved = path.resolve(dir);
  const home = path.resolve(homedir());
  const shown = resolved.toLowerCase().startsWith(home.toLowerCase())
    ? `~${resolved.slice(home.length)}`
    : resolved;
  return shown.replace(/\\/g, '/');
}

async function collectSessionFiles(sourceConfig = {}) {
  const roots = resolveSessionRoots(sourceConfig);
  const files = [];
  for (const root of roots) {
    const tag = rootTag(root, roots[0]);
    for (const file of await walkSessions(root)) files.push({ ...file, relPath: `${tag}${file.relPath}` });
  }
  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return { roots, files };
}

// Pure: turn one chunk of complete lines into usage records. `lineNo` is the
// file-wide ordinal so raw_ref points at the exact record for drill-down.
export function parseMiniMaxLines(text, { lineNo = 0 } = {}) {
  const events = [];
  let badLines = 0;
  let skipped = 0;
  let current = lineNo;

  for (const line of text.split('\n')) {
    if (!line) continue;
    current += 1;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      badLines += 1;
      continue;
    }
    const message = record?.message;
    const usage = message?.usage;
    if (!usage || message.role !== 'assistant') {
      skipped += 1;
      continue;
    }

    // D60: one missing side keeps the record (the turn really ran) with a zero
    // placeholder; only a usage block with neither side is unreadable.
    const rawInput = toInt(usage.input);
    const cacheRead = toInt(usage.cacheRead) ?? 0;
    const cacheWrite = toInt(usage.cacheWrite) ?? 0;
    const rawOutput = toInt(usage.output);
    if (rawInput === null && rawOutput === null) {
      badLines += 1;
      continue;
    }
    const input = rawInput ?? 0;
    const output = rawOutput ?? 0;
    const incomplete = rawInput === null || rawOutput === null;

    // `toInt` only guarantees a finite integer; 1e300 and friends still make
    // `new Date(ms).toISOString()` throw, and that RangeError used to escape
    // this loop and leave the cursor stuck forever (D46).
    const timestamp = normalizeEpochMs(message.timestamp);
    const endedAt = timestamp !== null ? toIsoFromMs(timestamp) : null;
    if (message.timestamp !== null && message.timestamp !== undefined && message.timestamp !== '' && endedAt === null) {
      badLines += 1;
      continue;
    }

    try {
      events.push({
        messageId: record.message_id ?? null,
        turnId: record.turn_id ?? null,
        model: message.model ?? null,
        provider: message.provider ?? null,
        api: message.api ?? null,
        stopReason: message.stopReason ?? null,
        endedAt,
        input,
        cacheRead,
        cacheWrite,
        output,
        total: input + cacheRead + cacheWrite + output,
        lineNo: current,
        incomplete,
      });
    } catch {
      // A single malformed record must never abort the rest of the batch.
      badLines += 1;
    }
  }

  return { events, badLines, skipped, lineNo: current };
}

export function normalizeMiniMax(raw, { source = SOURCE } = {}) {
  const inputTokens = raw.input + raw.cacheRead + raw.cacheWrite;
  const eventId = raw.messageId || `${raw.sessionId ?? 'session'}:${raw.lineNo}`;

  return {
    source,
    event_id: eventId,
    session_id: raw.sessionId ?? null,
    // No workspace anywhere outside prompt text: honest null beats a fake key.
    project_key: null,
    project_path: null,
    agent_role: null,
    model_raw: raw.model ?? null,
    model_display: raw.model ?? null,
    provider: raw.provider ?? 'minimax',
    ts_utc: raw.endedAt ?? null,
    input_tokens: inputTokens,
    cache_read_tokens: raw.cacheRead,
    cache_write_tokens: raw.cacheWrite,
    output_tokens: raw.output,
    reasoning_tokens: null,
    text_output_tokens: null,
    think_output_tokens: null,
    total_tokens: inputTokens + raw.output,
    token_quality: raw.incomplete ? 'mixed' : 'recorded',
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
    status: raw.stopReason === 'aborted' ? 'aborted' : 'completed',
    stop_reason: raw.stopReason ?? null,
    raw_ref: `${raw.relPath ?? 'sessions'}:${raw.lineNo}`,
  };
}

export const minimaxAdapter = defineAdapter({
  id: SOURCE,
  chunked: false, // 行原子记录 + offset tail，无跨块请求
  label: 'MiniMax Code',

  async discover(sourceConfig = {}) {
    const { roots, files } = await collectSessionFiles(sourceConfig);
    if (!roots.length) return { available: false, reason: 'sessionsDir not configured', files: [], roots: [] };
    return {
      available: files.length > 0,
      sessionsDir: roots[0],
      extraSessionsDirs: roots.slice(1),
      roots,
      files,
    };
  },

  async readIncremental(cursor = {}, sourceConfig = {}, discovery = {}) {
    let files = discovery.files;
    let roots = discovery.roots;
    if (!files) {
      const found = await collectSessionFiles(sourceConfig);
      files = found.files;
      roots = found.roots;
    }
    roots ??= resolveSessionRoots(sourceConfig);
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
    let bytesRead = 0;
    let badLines = 0;
    let linesScanned = 0;
    let skipped = 0;

    for (const file of files) {
      if (unreadable.has(file.relPath)) {
        nextFiles[file.relPath] = { ...prevFiles[file.relPath] };
        continue;
      }
      const prev = prevFiles[file.relPath];
      const rotated = replacementSet.has(file.relPath);
      const unchanged = hasFileTracking(prev) && !rotated && prev.size === file.size && prev.mtimeMs === file.mtimeMs && prev.offset === file.size
        && prev.identity === file.identity && prev.head === file.head;
      if (unchanged) {
        nextFiles[file.relPath] = { ...prev };
        continue;
      }

      const offset = rotated ? 0 : (prev?.offset ?? 0);
      const sessionDir = path.dirname(file.path);
      const dirName = path.basename(sessionDir);
      const sessionId = (rotated ? null : prev?.sessionId)
        ?? sessionIdFromDirName(dirName)
        ?? (await readManifestSessionId(sessionDir))
        ?? file.relPath;

      let tail;
      try {
        tail = await readLineTail(file, offset, { fallbackAnchor: rotated ? null : (prev?.anchor ?? null) });
      } catch (error) {
        errors.push(`${file.relPath}: ${error?.message ?? error}`);
        nextFiles[file.relPath] = prev ? { ...prev } : { offset: 0, size: file.size, mtimeMs: file.mtimeMs, lines: 0, sessionId };
        continue;
      }
      const { snapshot, consumable, nextOffset, anchor } = tail;
      bytesRead += tail.bytesRead;
      snapshots.push({ file, snapshot });
      if (rotated) rotatedFiles.push(file.relPath);
      if (consumable === '') {
        nextFiles[file.relPath] = {
          ...(prev ?? { lines: 0, sessionId }), lines: rotated ? 0 : (prev?.lines ?? 0),
          offset: nextOffset, size: snapshot.stat.size, mtimeMs: snapshot.stat.mtimeMs,
          identity: snapshot.identity, head: snapshot.head, anchor, sessionId,
        };
        continue;
      }

      const parsed = parseMiniMaxLines(consumable, { lineNo: rotated ? 0 : (prev?.lines ?? 0) });
      badLines += parsed.badLines;
      skipped += parsed.skipped;
      linesScanned += parsed.events.length;
      for (const event of parsed.events) events.push({ ...event, sessionId, relPath: file.relPath });

      nextFiles[file.relPath] = {
        offset: nextOffset,
        size: snapshot.stat.size,
        mtimeMs: snapshot.stat.mtimeMs,
        identity: snapshot.identity,
        head: snapshot.head,
        anchor,
        lines: parsed.lineNo,
        sessionId,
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
        requests: linesScanned,
        skipped,
        roots: (roots ?? []).map(displayRoot),
        ...(roots && roots.length > 1 ? { detail: `数据根 ${roots.length} 个：${roots.map(displayRoot).join(' · ')}` } : {}),
      },
    };
  },

  normalize(raw, sourceConfig = {}) {
    return normalizeMiniMax(raw, { source: sourceConfig.source ?? SOURCE });
  },
});
