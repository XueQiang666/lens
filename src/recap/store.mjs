import { readFileSync } from 'node:fs';

import { scanSessionFiles } from '../qoder/scan.mjs';
import { assertFileSnapshot, hasFileTracking, isReplacement, readBoundaryAnchor, readFileSnapshot, readPrefixDigest } from '../adapters/file-state.mjs';
import { loadSourceState, saveSourceState } from '../store/state.mjs';
import { normalizeProjectKey } from '../report/project-key.mjs';
import { localDayKey } from '../time.mjs';
import { EDIT_TOOLS, isSubagentPrompt, parseTranscriptRow, todoCandidate } from './parse.mjs';
import { collectExpandedRecap } from './expanded-store.mjs';
import { recapTodoKey } from './todo-state.mjs';

export const RECAP_SOURCE = 'qoder';
export const RECAP_STATE_SOURCE = 'recap';
const CURSOR_VERSION = 2;

function emptyCursor() {
  return { version: CURSOR_VERSION, files: {} };
}

function loadCursor(db) {
  const state = loadSourceState(db, RECAP_STATE_SOURCE);
  const cursor = state?.cursor;
  if (!cursor || cursor.version !== CURSOR_VERSION || typeof cursor.files !== 'object' || !cursor.files) {
    return { cursor: emptyCursor(), needsReset: Boolean(cursor) };
  }
  return { cursor, needsReset: false };
}

function migrateLegacyCursor(db, files) {
  if (loadSourceState(db, RECAP_STATE_SOURCE)?.cursor?.version === CURSOR_VERSION) return null;
  let began = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    began = true;
    const state = loadSourceState(db, RECAP_STATE_SOURCE);
    const old = state?.cursor;
    if (!old || old.version === CURSOR_VERSION) {
      db.exec('ROLLBACK');
      return null;
    }
    const report = { collisions: [], missingFiles: [], migratedSessions: 0, preservedSessions: [] };
    const currentPaths = new Set(files.map((file) => file.relPath));
    const entries = old.files && typeof old.files === 'object' ? Object.entries(old.files) : [];
    const groups = new Map();
    for (const [relPath, prev] of entries) {
      const sessionId = prev?.sessionId;
      if (!sessionId) continue;
      const group = groups.get(sessionId) ?? [];
      group.push(relPath);
      groups.set(sessionId, group);
    }
    const next = emptyCursor();
    const migratedIds = new Set();
    for (const [sessionId, relPaths] of groups) {
      if (relPaths.length > 1) {
        report.collisions.push({ sessionId, relPaths, preserved: true });
        report.preservedSessions.push(sessionId);
        db.prepare('UPDATE recap_session SET meta_json = ? WHERE source = ? AND session_id = ?')
          .run(JSON.stringify({ sessionId, legacyAmbiguous: true }), RECAP_SOURCE, sessionId);
        continue;
      }
      const relPath = relPaths[0];
      const prev = old.files[relPath];
      const nextId = `qoder:${relPath}`;
      const meta = JSON.stringify({ sessionId, relPath });
      for (const table of ['recap_day', 'recap_todo']) {
        db.prepare(`UPDATE ${table} SET session_id = ? WHERE source = ? AND session_id = ?`).run(nextId, RECAP_SOURCE, sessionId);
      }
      db.prepare('UPDATE recap_session SET session_id = ?, meta_json = ? WHERE source = ? AND session_id = ?')
        .run(nextId, meta, RECAP_SOURCE, sessionId);
      if (!currentPaths.has(relPath)) report.missingFiles.push(relPath);
      next.files[relPath] = { ...prev, sessionId: nextId, ...(currentPaths.has(relPath) ? { rebuild: true } : {}) };
      migratedIds.add(nextId);
      report.migratedSessions += 1;
    }
    const preservedIds = new Set(report.preservedSessions);
    const rows = db.prepare('SELECT session_id, meta_json FROM recap_session WHERE source = ?').all(RECAP_SOURCE);
    for (const row of rows) {
      if (migratedIds.has(row.session_id) || preservedIds.has(row.session_id)) continue;
      let meta = {};
      try { meta = JSON.parse(row.meta_json) ?? {}; } catch { /* keep legacy rows auditable */ }
      db.prepare('UPDATE recap_session SET meta_json = ? WHERE source = ? AND session_id = ?')
        .run(JSON.stringify({ ...meta, legacyAmbiguous: true }), RECAP_SOURCE, row.session_id);
      report.preservedSessions.push(row.session_id);
      preservedIds.add(row.session_id);
    }
    saveSourceState(db, RECAP_STATE_SOURCE, { cursor: next });
    db.exec('COMMIT');
    return report;
  } catch (error) {
    if (began) db.exec('ROLLBACK');
    throw error;
  }
}

// Only consume up to the last newline so a half-written tail is re-read next
// round. Offsets are byte offsets: multi-byte UTF-8 makes string indices
// useless for seeking.
function completeLines(buffer) {
  const index = buffer.lastIndexOf(0x0a);
  if (index < 0) return { lines: [], consumed: 0 };
  return { lines: buffer.subarray(0, index).toString('utf8').split('\n'), consumed: index + 1 };
}

function mergeCounts(base, extra) {
  const out = { ...(base ?? {}) };
  for (const [key, value] of Object.entries(extra ?? {})) out[key] = (out[key] ?? 0) + value;
  return out;
}

function clearSession(db, sessionId) {
  db.prepare('DELETE FROM recap_day WHERE source = ? AND session_id = ?').run(RECAP_SOURCE, sessionId);
  db.prepare('DELETE FROM recap_session WHERE source = ? AND session_id = ?').run(RECAP_SOURCE, sessionId);
  db.prepare('DELETE FROM recap_todo WHERE source = ? AND session_id = ?').run(RECAP_SOURCE, sessionId);
}

// Every stored row for this source plus the cursor that describes them, in one
// transaction: they have to be reset together or the rebuild doubles the counts
// (D71). Shared by `rescan` and by the unusable-cursor path.
function resetRecapRows(db, cursor) {
  let began = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    began = true;
    for (const table of ['recap_day', 'recap_session', 'recap_todo']) {
      db.prepare(`DELETE FROM ${table} WHERE source = ?`).run(RECAP_SOURCE);
    }
    saveSourceState(db, RECAP_STATE_SOURCE, { cursor });
    db.exec('COMMIT');
    return cursor;
  } catch (error) {
    if (began) db.exec('ROLLBACK');
    throw error;
  }
}

function isoOf(ts) {
  return new Date(ts).toISOString();
}

function applyRows(db, { rows, sessionId, displaySessionId, relPath, projectSlug, timezone, reset, stats }) {
  const existing = reset
    ? null
    : db.prepare('SELECT * FROM recap_session WHERE source = ? AND session_id = ?').get(RECAP_SOURCE, sessionId);
  const state = {
    projectPath: existing?.project_path ?? null,
    projectKey: existing?.project_key ?? normalizeProjectKey(projectSlug, null) ?? null,
    model: existing?.model ?? null,
    subagent: Boolean(existing?.subagent),
    firstTs: existing?.first_ts ?? null,
    lastTs: existing?.last_ts ?? null,
  };
  const days = new Map();
  const todos = [];
  let sawClean = Boolean(existing?.subagent);

  for (const line of rows) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      stats.rowsBad += 1;
      continue;
    }
    const event = parseTranscriptRow(row);
    if (event.kind === 'workspace') {
      state.projectPath ??= event.path;
      continue;
    }
    if (event.kind === 'runtime') {
      state.model = event.model;
      continue;
    }
    if (event.ts === null || event.ts === undefined) continue;
    const iso = isoOf(event.ts);
    if (!state.firstTs || iso < state.firstTs) state.firstTs = iso;
    if (!state.lastTs || iso > state.lastTs) state.lastTs = iso;
    const dayKey = localDayKey(iso, timezone);
    const bucket = days.get(dayKey) ?? { messages: 0, tools: 0, toolNames: {}, files: {}, firstTs: iso, lastTs: iso };
    if (iso < bucket.firstTs) bucket.firstTs = iso;
    if (iso > bucket.lastTs) bucket.lastTs = iso;

    if (event.kind === 'human') {
      bucket.messages += 1;
      if (event.clean) {
        if (!sawClean && event.text) {
          state.subagent = isSubagentPrompt(event.text);
          sawClean = true;
        }
        const todo = todoCandidate(event.text, event.ts, event.textHash);
        if (todo) todos.push(todo);
      }
    } else if (event.kind === 'tools') {
      for (const tool of event.tools) {
        bucket.tools += 1;
        bucket.toolNames[tool.name] = (bucket.toolNames[tool.name] ?? 0) + 1;
        if (tool.filePath && EDIT_TOOLS.has(tool.name)) {
          const rel = String(tool.filePath).replace(/^[A-Za-z]:[\\/]/, '').replace(/\\/g, '/');
          bucket.files[rel] = (bucket.files[rel] ?? 0) + 1;
        }
      }
    }
    days.set(dayKey, bucket);
  }

  db.prepare(
    `INSERT INTO recap_session(source, session_id, project_key, project_path, model, subagent, first_ts, last_ts, meta_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(source, session_id) DO UPDATE SET
       project_key = excluded.project_key,
       project_path = excluded.project_path,
       model = excluded.model,
       subagent = excluded.subagent,
       first_ts = excluded.first_ts,
       last_ts = excluded.last_ts`,
  ).run(
    RECAP_SOURCE, sessionId, state.projectKey, state.projectPath, state.model,
    state.subagent ? 1 : 0, state.firstTs, state.lastTs, JSON.stringify({ sessionId: displaySessionId, relPath }),
  );

  const selectDay = db.prepare('SELECT * FROM recap_day WHERE source = ? AND session_id = ? AND day_key = ?');
  const upsertDay = db.prepare(
    `INSERT INTO recap_day(source, session_id, day_key, project_key, messages, tools, tool_json, files_json, first_ts, last_ts)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(source, session_id, day_key) DO UPDATE SET
       project_key = excluded.project_key,
       messages = excluded.messages,
       tools = excluded.tools,
       tool_json = excluded.tool_json,
       files_json = excluded.files_json,
       first_ts = excluded.first_ts,
       last_ts = excluded.last_ts`,
  );
  for (const [dayKey, bucket] of days) {
    const current = selectDay.get(RECAP_SOURCE, sessionId, dayKey);
    const tools = mergeCounts(current?.tool_json ? JSON.parse(current.tool_json) : {}, bucket.toolNames);
    const files = mergeCounts(current?.files_json ? JSON.parse(current.files_json) : {}, bucket.files);
    const firstTs = current?.first_ts && current.first_ts < bucket.firstTs ? current.first_ts : bucket.firstTs;
    const lastTs = current?.last_ts && current.last_ts > bucket.lastTs ? current.last_ts : bucket.lastTs;
    upsertDay.run(
      RECAP_SOURCE, sessionId, dayKey, state.projectKey,
      (current?.messages ?? 0) + bucket.messages,
      (current?.tools ?? 0) + bucket.tools,
      JSON.stringify(tools), JSON.stringify(files), firstTs, lastTs,
    );
  }

  if (todos.length) {
    const insertTodo = db.prepare(
      `INSERT OR IGNORE INTO recap_todo(source, session_id, ts_utc, project_key, quote, text_hash, todo_key) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const todo of todos) {
      const ts = isoOf(todo.ts);
      insertTodo.run(RECAP_SOURCE, sessionId, ts, state.projectKey, todo.quote, todo.textHash,
        recapTodoKey({ source: RECAP_SOURCE, session_id: sessionId, ts_utc: ts, text_hash: todo.textHash }));
    }
  }
}

function collectSkills(db, skillUsagePath, now) {
  if (!skillUsagePath) return 0;
  let data;
  try {
    data = JSON.parse(readFileSync(skillUsagePath, 'utf8'));
  } catch {
    return 0;
  }
  const upsert = db.prepare(
    `INSERT INTO recap_skill(skill, usage_count, last_used_at, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(skill) DO UPDATE SET
       usage_count = excluded.usage_count,
       last_used_at = excluded.last_used_at,
       updated_at = excluded.updated_at`,
  );
  let count = 0;
  db.exec('BEGIN');
  try {
    for (const [skill, value] of Object.entries(data ?? {})) {
      const usedAt = Number.isFinite(value?.lastUsedAt) ? new Date(value.lastUsedAt).toISOString() : null;
      upsert.run(skill, Number(value?.usageCount ?? 0), usedAt, new Date(now).toISOString());
      count += 1;
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return count;
}

function sameCursorEntry(a, b) {
  if (!a || !b) return a === b;
  return a.offset === b.offset && a.sessionId === b.sessionId && a.size === b.size
    && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.identity === b.identity
    && a.head === b.head && a.anchor === b.anchor && a.prefixHash === b.prefixHash && a.rebuild === b.rebuild;
}

// Incremental collector: one transaction per file keeps the cursor and the
// rows it covers consistent. File identity, head and boundary anchors detect
// same-size and larger rewrites as well as truncation.
export async function collectRecap({
  db, projectsDir, skillUsagePath = null, timezone = 'Asia/Shanghai', rescan = false, now = Date.now(), sources = {},
}) {
  if (!projectsDir) {
    const stats = {
      filesSeen: 0, filesRead: 0, filesSkipped: 0, filesRebuilt: 0,
      bytesRead: 0, rowsBad: 0, sessions: 0, errors: 0, skills: 0,
      lastError: null, migration: null,
      expandedSources: await collectExpandedRecap(db, { sources, timezone, rescan }),
    };
    try {
      stats.skills = collectSkills(db, skillUsagePath, now);
    } catch (error) {
      stats.skills = 0;
      stats.skillError = String(error?.message ?? error);
      stats.errors += 1;
      stats.lastError ??= `skills: ${stats.skillError}`;
    }
    if (stats.expandedSources.lastError) stats.lastError = stats.expandedSources.lastError;
    return stats;
  }
  const files = await scanSessionFiles(projectsDir);
  let migration = null;
  let cursor;
  if (rescan) {
    cursor = resetRecapRows(db, emptyCursor());
  } else {
    migration = migrateLegacyCursor(db, files);
    const loaded = loadCursor(db);
    cursor = loaded.cursor;
    // D71: a cursor whose version no longer matches yields an empty file map, so
    // every session looked new and `reset` was true — but nothing cleared the
    // stored recap rows, and applyRows still added to whatever was there, which
    // doubled the counters. The rows belong to a caliber we can no longer
    // resume, so drop them exactly like a rescan does and rebuild from 0.
    // migrateLegacyCursor already upgraded v1 cursors in place; a needsReset that
    // survives it means the stored cursor is unusable, not migratable.
    if (loaded.needsReset) cursor = resetRecapRows(db, emptyCursor());
  }
  const stats = {
    filesSeen: files.length, filesRead: 0, filesSkipped: 0, filesRebuilt: 0,
    bytesRead: 0, rowsBad: 0, sessions: 0, errors: 0, skills: 0,
    lastError: null, migration,
  };

  for (const file of files) {
    let prev = cursor.files[file.relPath];
    let finished = false;
    for (let attempt = 0; attempt < 3 && !finished; attempt += 1) {
      let rebuild = prev?.rebuild === true || isReplacement(prev, file);
      if (!rebuild && prev?.anchor && prev.offset > 0) {
        try {
          rebuild = await readBoundaryAnchor(file.path, prev.offset) !== prev.anchor;
        } catch (error) {
          stats.errors += 1;
          stats.lastError = `${file.relPath}: ${error?.message}`;
          finished = true;
          break;
        }
      }
      if (!rebuild && prev?.prefixHash && prev.offset > 0 && file.size !== prev.size) {
        try {
          rebuild = await readPrefixDigest(file.path, prev.offset) !== prev.prefixHash;
        } catch (error) {
          stats.errors += 1;
          stats.lastError = `${file.relPath}: ${error?.message}`;
          finished = true;
          break;
        }
      }
      if (!rebuild && prev && file.size === prev.size
        && (file.mtimeMs !== prev.mtimeMs || file.ctimeMs !== prev.ctimeMs)) rebuild = true;
      const unchanged = hasFileTracking(prev) && file.size === prev.offset
        && file.identity === prev.identity && file.head === prev.head
        && file.mtimeMs === prev.mtimeMs && file.ctimeMs === prev.ctimeMs;
      if (!rebuild && unchanged) {
        stats.filesSkipped += 1;
        finished = true;
        break;
      }
      const offset = rebuild ? 0 : (prev?.offset ?? 0);
      let chunk;
      try {
        chunk = await readFileSnapshot(file, offset);
      } catch (error) {
        stats.errors += 1;
        stats.lastError = `${file.relPath}: ${error?.message}`;
        finished = true;
        break;
      }
      const { lines, consumed } = completeLines(chunk.buffer);
      if (!lines.length) {
        finished = true;
        break;
      }
      const nextOffset = offset + consumed;
      let anchor;
      let prefixHash;
      try {
        anchor = await readBoundaryAnchor(file.path, nextOffset);
        prefixHash = await readPrefixDigest(file.path, nextOffset);
        assertFileSnapshot(file, chunk);
      } catch (error) {
        stats.errors += 1;
        stats.lastError = `${file.relPath}: ${error?.message}`;
        finished = true;
        break;
      }
      let began = false;
      try {
        db.exec('BEGIN IMMEDIATE');
        began = true;
        const latest = loadCursor(db).cursor;
        const latestPrev = latest.files[file.relPath];
        if (!sameCursorEntry(prev, latestPrev)) {
          db.exec('ROLLBACK');
          prev = latestPrev;
          continue;
        }
        assertFileSnapshot(file, chunk);
        if (rebuild) {
          clearSession(db, file.recapSessionId);
          if (prev?.sessionId && prev.sessionId !== file.recapSessionId) clearSession(db, prev.sessionId);
        }
        applyRows(db, {
          rows: lines,
          sessionId: file.recapSessionId,
          displaySessionId: file.sessionId,
          relPath: file.relPath,
          projectSlug: file.project,
          timezone,
          reset: rebuild || !prev,
          stats,
        });
        latest.files[file.relPath] = {
          size: chunk.stat.size, offset: nextOffset, sessionId: file.recapSessionId,
          mtimeMs: chunk.stat.mtimeMs, ctimeMs: chunk.stat.ctimeMs, identity: chunk.identity,
          head: chunk.head, anchor, prefixHash,
        };
        saveSourceState(db, RECAP_STATE_SOURCE, { cursor: latest });
        db.exec('COMMIT');
        stats.filesRead += 1;
        if (rebuild) stats.filesRebuilt += 1;
        stats.bytesRead += consumed;
        stats.sessions += 1;
        finished = true;
      } catch (error) {
        if (began) db.exec('ROLLBACK');
        stats.errors += 1;
        stats.lastError = `${file.relPath}: ${error?.message}`;
        finished = true;
      }
    }
    if (!finished) {
      stats.errors += 1;
      stats.lastError = `${file.relPath}: cursor changed repeatedly during collection`;
    }
  }

  try {
    stats.skills = collectSkills(db, skillUsagePath, now);
  } catch (error) {
    // Skill usage is optional metadata. A bad lastUsedAt used to throw here and
    // prevent every expanded source in the same tick (D131).
    stats.skills = 0;
    stats.skillError = String(error?.message ?? error);
    stats.errors += 1;
    stats.lastError ??= `skills: ${stats.skillError}`;
  }
  stats.expandedSources = await collectExpandedRecap(db, { sources, timezone, rescan });
  if (stats.expandedSources.lastError) stats.lastError = stats.expandedSources.lastError;
  return stats;
}