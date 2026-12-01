import { promises as fs } from 'node:fs';

import { raccoonAdapter } from '../adapters/raccoon.mjs';
import { dshAdapter, decodeFrames, splitFrames } from '../adapters/dsh.mjs';
import { assertFileSnapshot, hasFileTracking, inspectFile, isReplacement, readBoundaryAnchor, readFileSnapshot, readPrefixDigest } from '../adapters/file-state.mjs';
import { normalizeProjectKey } from '../report/project-key.mjs';
import { loadSourceState, saveSourceState } from '../store/state.mjs';
import { localDayKey } from '../time.mjs';
import { parseSourceRecords } from './sources.mjs';
import { recapTodoKey } from './todo-state.mjs';

const CURSOR_VERSION = 1;

function emptyCursor() {
  return { version: CURSOR_VERSION, files: {} };
}

function loadCursor(db, source) {
  const cursor = loadSourceState(db, `recap:${source}`)?.cursor;
  return cursor?.version === CURSOR_VERSION && cursor.files && typeof cursor.files === 'object'
    ? cursor
    : emptyCursor();
}

function mergeCounts(base, extra) {
  const out = { ...(base ?? {}) };
  for (const [key, value] of Object.entries(extra ?? {})) out[key] = (out[key] ?? 0) + value;
  return out;
}

function clearSession(db, source, sessionId) {
  if (!sessionId) return;
  db.prepare('DELETE FROM recap_day WHERE source = ? AND session_id = ?').run(source, sessionId);
  db.prepare('DELETE FROM recap_session WHERE source = ? AND session_id = ?').run(source, sessionId);
  db.prepare('DELETE FROM recap_todo WHERE source = ? AND session_id = ?').run(source, sessionId);
}

function sameEntry(a, b) {
  if (!a || !b) return a === b;
  return a.offset === b.offset && a.frames === b.frames && a.sessionId === b.sessionId
    && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.identity === b.identity
    && a.head === b.head && a.anchor === b.anchor && a.prefixHash === b.prefixHash
    && a.prefixHashOffset === b.prefixHashOffset && a.prefixCheckedAt === b.prefixCheckedAt;
}

// Full SHA-256 over the consumed prefix is O(file) and used to run after every
// append. Small files keep exact checks; large files refresh the checkpoint at
// most every 4 MiB / 5 minutes, while head+anchor still guard every tick (D167).
const PREFIX_EXACT_BYTES = 1024 * 1024;
const PREFIX_RECHECK_BYTES = 4 * 1024 * 1024;
const PREFIX_RECHECK_MS = 5 * 60 * 1000;

function applyFacts(db, { source, sessionId, displaySessionId, relPath, facts, reset, timezone }) {
  const existing = reset ? null : db.prepare('SELECT * FROM recap_session WHERE source = ? AND session_id = ?').get(source, sessionId);
  const projectPath = existing?.project_path ?? facts.projectPath ?? null;
  const projectSlug = existing?.project_key ?? facts.projectSlug ?? normalizeProjectKey(projectPath, null);
  const projectKey = normalizeProjectKey(projectSlug, projectPath);
  const model = existing?.model ?? facts.model ?? null;
  const subagent = Boolean(existing?.subagent || facts.subagent);
  const firstTs = facts.firstTs === null ? existing?.first_ts ?? null : new Date(facts.firstTs).toISOString();
  const lastTs = facts.lastTs === null ? existing?.last_ts ?? null : new Date(facts.lastTs).toISOString();
  db.prepare(`INSERT INTO recap_session(source,session_id,project_key,project_path,model,subagent,first_ts,last_ts,meta_json)
    VALUES (?,?,?,?,?,?,?,?,?)
    ON CONFLICT(source,session_id) DO UPDATE SET project_key=excluded.project_key,
      project_path=excluded.project_path,model=excluded.model,subagent=excluded.subagent,
      first_ts=excluded.first_ts,last_ts=excluded.last_ts`)
    .run(source, sessionId, projectKey, projectPath, model, subagent ? 1 : 0, firstTs, lastTs,
      JSON.stringify({ sessionId: displaySessionId, relPath }));

  const days = new Map();
  for (const item of facts.human) {
    const iso = new Date(item.ts).toISOString();
    const key = localDayKey(iso, timezone);
    const day = days.get(key) ?? { messages: 0, tools: 0, toolNames: {}, files: {}, firstTs: iso, lastTs: iso };
    day.messages += 1;
    day.firstTs = iso < day.firstTs ? iso : day.firstTs;
    day.lastTs = iso > day.lastTs ? iso : day.lastTs;
    days.set(key, day);
  }
  for (const tool of facts.tools) {
    const iso = new Date(tool.ts ?? facts.lastTs).toISOString();
    const key = localDayKey(iso, timezone);
    const day = days.get(key) ?? { messages: 0, tools: 0, toolNames: {}, files: {}, firstTs: iso, lastTs: iso };
    day.tools += 1;
    day.toolNames[tool.name] = (day.toolNames[tool.name] ?? 0) + 1;
    if (tool.filePath) {
      const rel = String(tool.filePath).replace(/^[A-Za-z]:[\\/]/, '').replace(/\\/g, '/');
      day.files[rel] = (day.files[rel] ?? 0) + 1;
    }
    day.firstTs = iso < day.firstTs ? iso : day.firstTs;
    day.lastTs = iso > day.lastTs ? iso : day.lastTs;
    days.set(key, day);
  }
  const selectDay = db.prepare('SELECT * FROM recap_day WHERE source = ? AND session_id = ? AND day_key = ?');
  const upsertDay = db.prepare(`INSERT INTO recap_day(source,session_id,day_key,project_key,messages,tools,tool_json,files_json,first_ts,last_ts)
    VALUES (?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(source,session_id,day_key) DO UPDATE SET project_key=excluded.project_key,
      messages=excluded.messages,tools=excluded.tools,tool_json=excluded.tool_json,
      files_json=excluded.files_json,first_ts=excluded.first_ts,last_ts=excluded.last_ts`);
  for (const [dayKey, day] of days) {
    const current = selectDay.get(source, sessionId, dayKey);
    upsertDay.run(source, sessionId, dayKey, projectKey,
      (current?.messages ?? 0) + day.messages, (current?.tools ?? 0) + day.tools,
      JSON.stringify(mergeCounts(current?.tool_json ? JSON.parse(current.tool_json) : {}, day.toolNames)),
      JSON.stringify(mergeCounts(current?.files_json ? JSON.parse(current.files_json) : {}, day.files)),
      current?.first_ts && current.first_ts < day.firstTs ? current.first_ts : day.firstTs,
      current?.last_ts && current.last_ts > day.lastTs ? current.last_ts : day.lastTs);
  }
  const insertTodo = db.prepare('INSERT OR IGNORE INTO recap_todo(source,session_id,ts_utc,project_key,quote,text_hash,todo_key) VALUES (?,?,?,?,?,?,?)');
  for (const todo of facts.todos) {
    const ts = new Date(todo.ts).toISOString();
    insertTodo.run(source, sessionId, ts, projectKey, todo.quote, todo.textHash,
      recapTodoKey({ source, session_id: sessionId, ts_utc: ts, text_hash: todo.textHash }));
  }
}

async function readDsh(file, prev, rebuild) {
  const snapshot = await readFileSnapshot(file, 0);
  const buffer = snapshot.buffer;
  // Resume the magic scan at the first frame not fully consumed last tick.
  // Rescanning the whole 9 MB session on every append made long sessions
  // quadratic (D167); a torn tail keeps its own start so it is retried.
  const resumeByte = !rebuild && prev && Number.isFinite(prev.resumeByte) && prev.resumeByte <= buffer.length
    ? prev.resumeByte
    : 0;
  const offsets = splitFrames(buffer, resumeByte);
  const result = decodeFrames(buffer, { starts: offsets });
  const frames = (rebuild || !prev ? 0 : (prev.frames ?? 0)) + result.nextIndex;
  const consumedIndex = result.nextIndex;
  const resumeNext = offsets[consumedIndex] ?? buffer.length;
  let anchor = null;
  let prefixHash = null;
  if (consumedIndex > 0) {
    const boundary = offsets[consumedIndex - 1];
    const size = buffer.length - boundary;
    anchor = `${boundary}:${size}`;
  }
  return {
    text: result.text,
    frames,
    resumeByte: resumeNext,
    anchor,
    prefixHash,
    badFrames: offsets.length - result.decoded,
    snapshot,
  };
}

async function collectSource(db, { source, sourceConfig, timezone, rescan, stats }) {
  if (sourceConfig?.enabled === false) return { status: 'disabled' };
  const adapter = source === 'dsh' ? dshAdapter : raccoonAdapter;
  const pathKey = source === 'dsh' ? 'sessionsDir' : 'sessionsDir';
  if (!sourceConfig?.[pathKey]) return { status: 'not_configured' };
  await fs.access(sourceConfig[pathKey], fs.constants.R_OK);
  await fs.readdir(sourceConfig[pathKey]);
  const discovery = await adapter.discover(sourceConfig);
  const discoveredFiles = discovery.files ?? [];
  const files = source === 'dsh'
    ? await Promise.all(discoveredFiles.map((file) => inspectFile(file.path, file.relPath)))
    : discoveredFiles;
  const cursor = rescan ? emptyCursor() : loadCursor(db, source);
  if (rescan) {
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const table of ['recap_day', 'recap_session', 'recap_todo']) {
        db.prepare(`DELETE FROM ${table} WHERE source = ?`).run(source);
      }
      saveSourceState(db, `recap:${source}`, { cursor });
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  const sourceStats = { status: files.length ? 'available' : 'empty', filesSeen: files.length, filesRead: 0, filesSkipped: 0, filesRebuilt: 0, filesIdle: 0, sessions: 0, badLines: 0, badFrames: 0 };
  for (const file of files) {
    let prev = cursor.files[file.relPath];
    let rebuild = rescan || prev?.rebuild === true || isReplacement(prev, file);
    if (!rebuild && prev && file.size === prev.size && (file.mtimeMs !== prev.mtimeMs || file.ctimeMs !== prev.ctimeMs)) rebuild = true;
    if (source === 'dsh' && prev && file.size < prev.size) rebuild = true;
    if (!rebuild && source === 'raccoon' && prev?.anchor && prev.offset > 0) {
      rebuild = await readBoundaryAnchor(file.path, prev.offset) !== prev.anchor;
    }
    if (!rebuild && source === 'raccoon' && prev?.prefixHash && prev.offset > 0 && file.size !== prev.size) {
      rebuild = await readPrefixDigest(file.path, prev.prefixHashOffset ?? prev.offset) !== prev.prefixHash;
    }
    // Compare against the recorded snapshot size, not the read offset: a file
    // whose tail holds no complete record leaves the offset behind the size (the
    // idle path below records the snapshot without consuming anything), and an
    // offset-based check would re-read that file on every tick (D72).
    const unchanged = hasFileTracking(prev) && file.size === (prev.size ?? prev.offset) && file.identity === prev.identity
      && file.head === prev.head && file.mtimeMs === prev.mtimeMs && file.ctimeMs === prev.ctimeMs;
    if (!rebuild && unchanged) {
      sourceStats.filesSkipped += 1;
      continue;
    }
    try {
      let text;
      let next;
      if (source === 'dsh') {
        const decoded = await readDsh(file, prev, rebuild);
        text = decoded.text;
        next = { offset: file.size, frames: decoded.frames, resumeByte: decoded.resumeByte, size: decoded.snapshot.stat.size, mtimeMs: decoded.snapshot.stat.mtimeMs, ctimeMs: decoded.snapshot.stat.ctimeMs, identity: decoded.snapshot.identity, head: decoded.snapshot.head, anchor: decoded.anchor, prefixHash: decoded.prefixHash };
        sourceStats.badFrames += decoded.badFrames;
      } else {
        const offset = rebuild ? 0 : (prev?.offset ?? 0);
        const snapshot = await readFileSnapshot(file, offset);
        const index = snapshot.buffer.lastIndexOf(0x0a);
        const consumed = index < 0 ? 0 : index + 1;
        text = snapshot.buffer.subarray(0, consumed).toString('utf8');
        const nextOffset = offset + consumed;
        const anchor = consumed ? await readBoundaryAnchor(file.path, nextOffset) : prev?.anchor ?? null;
        const now = Date.now();
        const previousHashOffset = prev?.prefixHashOffset ?? 0;
        const rehash = consumed > 0 && (!prev?.prefixHash
          || nextOffset <= PREFIX_EXACT_BYTES
          || nextOffset - previousHashOffset >= PREFIX_RECHECK_BYTES
          || now - (prev.prefixCheckedAt ?? 0) >= PREFIX_RECHECK_MS);
        const prefixHash = rehash
          ? await readPrefixDigest(file.path, nextOffset)
          : (prev?.prefixHash ?? null);
        const prefixHashOffset = rehash ? nextOffset : (prev?.prefixHashOffset ?? 0);
        const prefixCheckedAt = rehash ? now : (prev?.prefixCheckedAt ?? 0);
        assertFileSnapshot(file, snapshot);
        next = {
          offset: nextOffset, size: snapshot.stat.size, mtimeMs: snapshot.stat.mtimeMs,
          ctimeMs: snapshot.stat.ctimeMs, identity: snapshot.identity, head: snapshot.head,
          anchor, prefixHash, prefixHashOffset, prefixCheckedAt,
        };
      }
      // D72: a file whose new bytes hold no complete record still has to move
      // the cursor. Without this the entry kept its old offset/size, the
      // `unchanged` check above never matched, and every 30-second tick re-read
      // and re-decoded the whole file (a dsh session is decoded whole on every
      // read). Nothing is applied here — there are no facts to apply — but the
      // read position and the snapshot fingerprint are recorded so the next tick
      // can skip the file.
      if (!text) {
        let began = false;
        try {
          db.exec('BEGIN IMMEDIATE');
          began = true;
          const latest = loadCursor(db, source);
          const latestPrev = latest.files[file.relPath];
          if (!sameEntry(prev, latestPrev)) {
            db.exec('ROLLBACK');
            continue;
          }
          latest.files[file.relPath] = {
            ...next,
            sessionId: latestPrev?.sessionId ?? null,
            ...(latestPrev?.parseState ? { parseState: latestPrev.parseState } : {}),
          };
          saveSourceState(db, `recap:${source}`, { cursor: latest });
          db.exec('COMMIT');
          sourceStats.filesIdle += 1;
        } catch (error) {
          if (began) db.exec('ROLLBACK');
          throw error;
        }
        continue;
      }
      let began = false;
      try {
        db.exec('BEGIN IMMEDIATE');
        began = true;
        const latest = loadCursor(db, source);
        const latestPrev = latest.files[file.relPath];
        if (!sameEntry(prev, latestPrev)) {
          db.exec('ROLLBACK');
          prev = latestPrev;
          rebuild = true;
          continue;
        }
        const parsed = parseSourceRecords(source, text, rebuild || !prev ? null : latestPrev.parseState);
        const displaySessionId = parsed.sessionId ?? `${source}:${file.relPath}`;
        const sessionId = `${source}:${file.relPath}`;
        if (rebuild) clearSession(db, source, sessionId);
        const facts = parsed;
        applyFacts(db, { source, sessionId, displaySessionId, relPath: file.relPath, facts, reset: rebuild || !prev, timezone });
        latest.files[file.relPath] = {
          ...next, sessionId, parseState: {
            sessionId: parsed.sessionId, projectPath: parsed.projectPath, projectSlug: parsed.projectSlug,
            model: parsed.model, subagent: parsed.subagent,
          },
        };
        saveSourceState(db, `recap:${source}`, { cursor: latest });
        db.exec('COMMIT');
        sourceStats.filesRead += 1;
        if (rebuild) sourceStats.filesRebuilt += 1;
        sourceStats.sessions += 1;
        sourceStats.badLines += parsed.badLines;
      } catch (error) {
        if (began) db.exec('ROLLBACK');
        throw error;
      }
    } catch (error) {
      sourceStats.lastError = `${file.relPath}: ${error?.message ?? error}`;
      stats.lastError = sourceStats.lastError;
    }
  }
  return sourceStats;
}

export async function collectExpandedRecap(db, { sources = {}, timezone = 'Asia/Shanghai', rescan = false } = {}) {
  const stats = { lastError: null, sources: {} };
  for (const source of ['raccoon', 'dsh']) {
    try {
      stats.sources[source] = await collectSource(db, { source, sourceConfig: sources[source], timezone, rescan, stats });
    } catch (error) {
      stats.sources[source] = { status: 'error', error: error?.message ?? String(error) };
      stats.lastError ??= `${source}: ${error?.message ?? String(error)}`;
    }
  }
  return stats;
}
