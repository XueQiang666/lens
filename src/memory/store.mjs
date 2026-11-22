import { createHash } from 'node:crypto';

import { scanMemoryInjection } from './scan.mjs';
import { memoryProjectKey } from './project-key.mjs';

const MAX_BODY_BYTES = 64 * 1024;

export function normalizeBody(body) {
  return String(body ?? '').normalize('NFC').replace(/\r\n/g, '\n').trim();
}

export function contentHashOf(normalizedBody) {
  return createHash('sha256').update(normalizedBody, 'utf8').digest('hex');
}

function normalizeTags(tags) {
  const list = (Array.isArray(tags) ? tags : String(tags ?? '').split(','))
    .map((tag) => String(tag).trim().normalize('NFC'))
    .filter(Boolean);
  return [...new Set(list)];
}

function nowIso() {
  return new Date().toISOString();
}

// Multi-statement writes (insert + tags + conflict links + audit) must land
// atomically: a crash mid-way would otherwise leave tags/conflicts/audit out
// of sync with the row. BEGIN IMMEDIATE also serializes the dedup check
// against the active-hash unique index, so a racing identical write waits
// its turn and settles as a dedup instead of crashing on the constraint.
// L-1（审计 2026-11-22）：支持嵌套——外层组合调用（如 importMemory 的整体
// 事务）已开事务时，内层 saveMemory 直接并入；SQLite 不允许 BEGIN 嵌套，
// 原先一旦有人组合调用就炸。内层抛错由外层统一回滚，整体原子。
const transactionsActive = new WeakSet();

export function runInTransaction(db, fn) {
  if (transactionsActive.has(db)) return fn();
  transactionsActive.add(db);
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  } finally {
    transactionsActive.delete(db);
  }
}

function isUniqueViolation(error) {
  return /UNIQUE constraint failed/.test(String(error?.message ?? ''));
}

function recordAudit(db, { action, itemId = null, source = null, hash = null, threatType = null, detail = {}, now }) {
  db.prepare(
    'INSERT INTO memory_audit(action, item_id, source, content_hash, threat_type, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(action, itemId, source, hash, threatType, JSON.stringify(detail), now ?? nowIso());
}

function fetchTags(db, itemId) {
  return db.prepare('SELECT tag FROM memory_tag WHERE item_id = ? ORDER BY tag').all(itemId).map((row) => row.tag);
}

// Exported for the hybrid pipeline (search.mjs) which assembles its own rows.
export function tagsForRows(db, rows) {
  if (rows.length === 0) return rows;
  const placeholders = rows.map(() => '?').join(', ');
  const grouped = new Map(rows.map((row) => [row.id, []]));
  for (const row of db.prepare(`SELECT item_id, tag FROM memory_tag WHERE item_id IN (${placeholders}) ORDER BY tag`).all(...rows.map((r) => r.id))) {
    grouped.get(row.item_id)?.push(row.tag);
  }
  return rows.map((row) => ({ ...row, tags: grouped.get(row.id) ?? [] }));
}

function touchAccess(db, ids, now) {
  if (ids.length === 0) return;
  const placeholders = ids.map(() => '?').join(', ');
  db.prepare(`UPDATE memory_item SET access_count = access_count + 1, last_access_at = ? WHERE id IN (${placeholders})`).run(now, ...ids);
}

// 去重面 = 活跃 + 候选（M37）：候选条目参与同一 content_hash 唯一语义——重复采集
// / 手写撞车都不能在候选层再开一行，放行后也不会出现"同文两行"。归档/软删不挡路
// （既有语义：软删后重新写入新建行）。
function isDuplicateOfOpen(db, hash, excludeId = null) {
  const row = excludeId === null
    ? db.prepare("SELECT id FROM memory_item WHERE content_hash = ? AND status IN ('active', 'candidate')").get(hash)
    : db.prepare("SELECT id FROM memory_item WHERE content_hash = ? AND status IN ('active', 'candidate') AND id != ?").get(hash, excludeId);
  return row ? Number(row.id) : null;
}

function findConflicts(db, { scope, projectKey, title, hash, excludeId = null }) {
  if (!title) return [];
  const rows = excludeId === null
    ? db.prepare(
        "SELECT id FROM memory_item WHERE status = 'active' AND scope = ? AND project_key IS ? AND title = ? AND content_hash != ?",
      ).all(scope, projectKey, title, hash)
    : db.prepare(
        "SELECT id FROM memory_item WHERE status = 'active' AND scope = ? AND project_key IS ? AND title = ? AND content_hash != ? AND id != ?",
      ).all(scope, projectKey, title, hash, excludeId);
  return rows.map((row) => Number(row.id));
}

function linkConflicts(db, itemId, conflictIds, { source, hash, now }) {
  if (conflictIds.length === 0) return;
  const placeholders = conflictIds.map(() => '?').join(', ');
  for (const row of db.prepare(`SELECT id, conflicted_with FROM memory_item WHERE id IN (${placeholders})`).all(...conflictIds)) {
    const existing = row.conflicted_with ? JSON.parse(row.conflicted_with) : [];
    if (!existing.includes(itemId)) {
      db.prepare('UPDATE memory_item SET conflicted_with = ? WHERE id = ?').run(JSON.stringify([...existing, itemId]), row.id);
    }
  }
  db.prepare('UPDATE memory_item SET conflicted_with = ? WHERE id = ?').run(JSON.stringify(conflictIds), itemId);
  recordAudit(db, { action: 'conflict', itemId, source, hash, detail: { with: conflictIds }, now });
}

function syncTags(db, itemId, tags) {
  db.prepare('DELETE FROM memory_tag WHERE item_id = ?').run(itemId);
  const insert = db.prepare('INSERT OR IGNORE INTO memory_tag(item_id, tag) VALUES (?, ?)');
  for (const tag of tags) insert.run(itemId, tag);
}

function dedupedOutcome(db, { hash, source, threats, force, now, raced = false }) {
  const winnerId = isDuplicateOfActive(db, hash);
  if (winnerId !== null) {
    recordAudit(db, {
      action: 'save',
      itemId: winnerId,
      source,
      hash,
      detail: { created: false, deduped: true, ...(raced ? { raced: true } : {}), ...(force ? { forced: true, threats } : {}) },
      now,
    });
  }
  return winnerId;
}

// status/createdAt/updatedAt 由 importMemory（备份还原语义）传入：归档状态与
// 原始时间戳原样带回，缺省时保持旧行为（active + 导入时刻）。手动路径不传。
// embeddingStatus（M37）：候选条目传 'deferred'——嵌入 worker 只扫 pending，
// 未放行的候选不做无用向量计算，放行时置回 pending。
export function saveMemory(db, input = {}, { force = false, now = nowIso(), status = 'active', createdAt = null, updatedAt = null, embeddingStatus = 'pending' } = {}) {
  const kind = input.kind ?? 'note';
  const scope = input.scope ?? 'global';
  // 写入口统一归一化项目键：MCP/CLI/导入各路传入形态不一（原始路径、短名），
  // 存储侧只有一个口径，读取侧过滤才对得齐（见 memory-project-key 单测）。
  const projectKey = memoryProjectKey(input.projectKey);
  const sessionId = input.sessionId ?? null;
  const title = String(input.title ?? '').normalize('NFC').trim();
  const body = String(input.body ?? '');
  const source = input.source ?? 'manual';
  const trust = input.trust ?? (source === 'mcp' ? 'reported' : 'trusted');
  const tags = normalizeTags(input.tags);
  const pinned = input.pinned ? 1 : 0;

  if (Buffer.byteLength(normalizeBody(body), 'utf8') > MAX_BODY_BYTES) {
    return { ok: false, error: 'body exceeds the 64KB limit' };
  }

  const verdict = scanMemoryInjection({ title, body, tags });
  const threats = verdict.blocked ? verdict.threats : [];
  if (verdict.blocked && !force) {
    recordAudit(db, { action: 'reject', source, threatType: threats[0].type, detail: { threats }, now });
    return { ok: false, blocked: true, threats };
  }

  const normalized = normalizeBody(body);
  const hash = contentHashOf(normalized);

  try {
    return runInTransaction(db, () => {
      const duplicateId = isDuplicateOfOpen(db, hash);
      if (duplicateId !== null) {
        recordAudit(db, {
          action: 'save',
          itemId: duplicateId,
          source,
          hash,
          detail: { created: false, deduped: true, ...(force ? { forced: true, threats } : {}) },
          now,
        });
        return { ok: true, id: duplicateId, created: false, deduped: true, conflicts: [] };
      }

      // 归档导入是历史条目，不参与冲突标记（linkConflicts 会写到对侧活跃条目，
      // 污染冲突视图）；候选与活跃导入都扫描。
      const conflictIds = status === 'archived' ? [] : findConflicts(db, { scope, projectKey, title, hash });
      const info = db.prepare(
        'INSERT INTO memory_item(kind, scope, project_key, session_id, title, body, source, trust, content_hash, status, conflicted_with, pinned, created_at, updated_at, tags, embedding_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        kind, scope, projectKey, sessionId, title, normalized, source, trust, hash,
        status, conflictIds.length ? JSON.stringify(conflictIds) : null, pinned,
        createdAt ?? now, updatedAt ?? now, tags.join(' '), embeddingStatus,
      );
      const id = Number(info.lastInsertRowid);
      syncTags(db, id, tags);
      linkConflicts(db, id, conflictIds, { source, hash, now });
      recordAudit(db, {
        action: 'save',
        itemId: id,
        source,
        hash,
        detail: { created: true, ...(force ? { forced: true, threats } : {}), ...(conflictIds.length ? { conflicts: conflictIds } : {}) },
        now,
      });
      return { ok: true, id, created: true, deduped: false, conflicts: conflictIds };
    });
  } catch (error) {
    // Only reachable if a writer bypassed the store and committed the same
    // hash between our BEGIN IMMEDIATE and the insert; the unique index
    // already picked a winner, so settle as a dedup instead of a stack trace.
    if (!isUniqueViolation(error)) throw error;
    const winnerId = dedupedOutcome(db, { hash, source, threats, force, now, raced: true });
    if (winnerId === null) throw error;
    return { ok: true, id: winnerId, created: false, deduped: true, conflicts: [] };
  }
}

export function getMemory(db, id) {
  const row = db.prepare('SELECT * FROM memory_item WHERE id = ?').get(id);
  if (!row) return null;
  return { ...row, tags: fetchTags(db, row.id) };
}

export function listMemory(db, { status = 'active', scope, projectKey, projectLike, sessionId, source, kind, tag, limit = 50, offset = 0 } = {}) {
  const conditions = [];
  const params = [];
  if (status !== 'all') {
    conditions.push('status = ?');
    params.push(status);
  }
  if (scope) { conditions.push('scope = ?'); params.push(scope); }
  // 项目模糊过滤（浏览模式）：手输片段（如 "len"）也能命中 d-workspace-lens。
  // 模糊优先于精确键（互斥，同传按模糊走）——页面下拉选全名时两者等价。
  if (projectLike) {
    conditions.push("project_key LIKE '%' || ? || '%'");
    params.push(escapeLike(String(projectLike).toLowerCase()));
  } else if (projectKey) {
    conditions.push('project_key = ?');
    params.push(memoryProjectKey(projectKey) ?? projectKey);
  }
  if (sessionId) { conditions.push('session_id = ?'); params.push(sessionId); }
  if (source) { conditions.push('source = ?'); params.push(source); }
  if (kind) { conditions.push('kind = ?'); params.push(kind); }
  if (tag) {
    conditions.push('EXISTS (SELECT 1 FROM memory_tag t WHERE t.item_id = memory_item.id AND t.tag = ?)');
    params.push(tag);
  }
  const sql = `SELECT * FROM memory_item ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''} ORDER BY pinned DESC, updated_at DESC, id DESC LIMIT ? OFFSET ?`;
  const rows = db.prepare(sql).all(...params, limit, offset);
  return tagsForRows(db, rows);
}

export function updateMemory(db, id, patch = {}, { force = false, now = nowIso() } = {}) {
  const row = db.prepare('SELECT * FROM memory_item WHERE id = ?').get(id);
  if (!row) return { ok: false, error: 'not found' };

  const currentTags = fetchTags(db, row.id);
  const next = {
    title: patch.title !== undefined ? String(patch.title).normalize('NFC').trim() : row.title,
    body: patch.body !== undefined ? String(patch.body) : row.body,
    kind: patch.kind ?? row.kind,
    scope: patch.scope ?? row.scope,
    // M-4（审计 2026-11-22）：update 侧与 save 侧（store.mjs saveMemory）同走
    // memoryProjectKey 归一——否则页面更新传原始路径后，条目从项目视图消失。
    // null/空串保持清空语义（memoryProjectKey 归 null）。
    projectKey: patch.projectKey !== undefined ? memoryProjectKey(patch.projectKey) : row.project_key,
    sessionId: patch.sessionId !== undefined ? patch.sessionId : row.session_id,
    trust: patch.trust ?? row.trust,
    tags: patch.tags !== undefined ? normalizeTags(patch.tags) : currentTags,
    pinned: patch.pin ? 1 : patch.unpin ? 0 : row.pinned,
  };

  if (Buffer.byteLength(normalizeBody(next.body), 'utf8') > MAX_BODY_BYTES) {
    return { ok: false, error: 'body exceeds the 64KB limit' };
  }

  const contentChanged = next.title !== row.title || next.body !== row.body || next.tags.join(' ') !== row.tags;
  const verdict = scanMemoryInjection({ title: next.title, body: next.body, tags: next.tags });
  const threats = verdict.blocked ? verdict.threats : [];
  if (verdict.blocked && !force) {
    recordAudit(db, { action: 'reject', itemId: row.id, source: row.source, threatType: threats[0].type, detail: { threats }, now });
    return { ok: false, blocked: true, threats };
  }

  const normalized = normalizeBody(next.body);
  const hash = contentHashOf(normalized);

  return runInTransaction(db, () => {
    if (patch.body !== undefined) {
      const duplicateId = isDuplicateOfOpen(db, hash, row.id);
      if (duplicateId !== null) {
        return { ok: false, error: 'update would duplicate an existing item', duplicateOf: duplicateId };
      }
    }

    const conflictIds = findConflicts(db, {
      scope: next.scope,
      projectKey: next.projectKey,
      title: next.title,
      hash,
      excludeId: row.id,
    });

    // H-2（审计 2026-11-22）：worker 只重嵌 pending 行，编辑内容后若保持 ready，
    // 旧向量会永久参与向量召回与近重去重（NEAR_DUPLICATE_SIMILARITY 用的是陈旧
    // 向量）。内容实际变更（title/body/tags，与 embedInputFor 的输入一致）时置回
    // pending 并清空向量——近重去重要求两侧都有向量，清空即让它在重嵌完成前跳过。
    const invalidateEmbedding = contentChanged;
    db.prepare(
      'UPDATE memory_item SET kind = ?, scope = ?, project_key = ?, session_id = ?, title = ?, body = ?, trust = ?, content_hash = ?, pinned = ?, updated_at = ?, tags = ?, embedding_status = ?, embedding = ?, embedding_attempts = ? WHERE id = ?',
    ).run(
      next.kind, next.scope, next.projectKey, next.sessionId, next.title, normalized, next.trust, hash, next.pinned, now, next.tags.join(' '),
      invalidateEmbedding ? 'pending' : row.embedding_status,
      invalidateEmbedding ? null : row.embedding,
      invalidateEmbedding ? 0 : row.embedding_attempts,
      row.id,
    );
    syncTags(db, row.id, next.tags);
    linkConflicts(db, row.id, conflictIds, { source: row.source, hash, now });

    recordAudit(db, {
      action: 'update',
      itemId: row.id,
      source: row.source,
      hash,
      detail: {
        patched: Object.keys(patch).filter((key) => patch[key] !== undefined && key !== 'pin' && key !== 'unpin'),
        ...(contentChanged ? { contentChanged: true } : {}),
        ...(force && threats.length ? { forced: true, threats } : {}),
      },
      now,
    });
    if (patch.pin) recordAudit(db, { action: 'pin', itemId: row.id, source: row.source, now });
    if (patch.unpin) recordAudit(db, { action: 'unpin', itemId: row.id, source: row.source, now });
    return { ok: true, id: row.id, conflicts: conflictIds };
  });
}

export function archiveMemory(db, id, { now = nowIso() } = {}) {
  const row = db.prepare('SELECT * FROM memory_item WHERE id = ?').get(id);
  if (!row) return { ok: false, error: 'not found' };
  return runInTransaction(db, () => {
    db.prepare("UPDATE memory_item SET status = 'archived', updated_at = ? WHERE id = ?").run(now, id);
    // 归档即冲突处置完成（07 卡“保留（清标记）”）：把本条从对侧 conflicted_with 引用里摘掉，
    // 否则对侧永远挂着指向已归档条目的冲突标记，处置闭环走不完。
    for (const otherId of row.conflicted_with ? JSON.parse(row.conflicted_with) : []) {
      const other = db.prepare('SELECT id, conflicted_with FROM memory_item WHERE id = ?').get(otherId);
      if (!other) continue;
      const rest = (other.conflicted_with ? JSON.parse(other.conflicted_with) : []).filter((x) => x !== Number(id));
      db.prepare('UPDATE memory_item SET conflicted_with = ? WHERE id = ?').run(rest.length ? JSON.stringify(rest) : null, other.id);
    }
    recordAudit(db, { action: 'archive', itemId: id, source: row.source, hash: row.content_hash, now });
    return { ok: true, id, status: 'archived' };
  });
}

export function restoreMemory(db, id, { now = nowIso() } = {}) {
  const row = db.prepare('SELECT * FROM memory_item WHERE id = ?').get(id);
  if (!row) return { ok: false, error: 'not found' };
  return runInTransaction(db, () => {
    const duplicateId = isDuplicateOfOpen(db, row.content_hash, id);
    if (duplicateId !== null) {
      return { ok: false, error: 'an active item with the same content exists', duplicateOf: duplicateId };
    }
    db.prepare("UPDATE memory_item SET status = 'active', updated_at = ? WHERE id = ?").run(now, id);
    recordAudit(db, { action: 'restore', itemId: id, source: row.source, hash: row.content_hash, now });
    return { ok: true, id, status: 'active' };
  });
}

export function deleteMemory(db, id, { now = nowIso() } = {}) {
  const row = db.prepare('SELECT * FROM memory_item WHERE id = ?').get(id);
  if (!row) return { ok: false, error: 'not found' };
  return runInTransaction(db, () => {
    db.prepare("UPDATE memory_item SET status = 'deleted', updated_at = ? WHERE id = ?").run(now, id);
    recordAudit(db, { action: 'delete', itemId: id, source: row.source, hash: row.content_hash, now });
    return { ok: true, id, status: 'deleted' };
  });
}

// M37 候选放行：candidate → active（trust 逐条可选，默认 reported——07 卡信任模型：
// 自动采集条目默认 reported，人工放行即人工确认动作本身，可在此一步升 trusted）。
// 放行即开始参与检索/注入，embedding 置回 pending 交 worker 补向量。
export function releaseCandidates(db, ids, { trust = 'reported', now = nowIso() } = {}) {
  const list = [...new Set((Array.isArray(ids) ? ids : [ids]).map((value) => Number(value)).filter(Number.isFinite))];
  if (list.length === 0) return { ok: false, error: 'no ids' };
  if (trust !== 'reported' && trust !== 'trusted') return { ok: false, error: 'trust must be reported or trusted' };
  return runInTransaction(db, () => {
    const released = [];
    const settled = [];
    for (const id of list) {
      const row = db.prepare("SELECT id, source, content_hash FROM memory_item WHERE id = ? AND status = 'candidate'").get(id);
      if (!row) continue;
      const duplicateId = isDuplicateOfOpen(db, row.content_hash, id);
      if (duplicateId !== null) {
        // 放行撞同文活跃条目：候选归档（不复活、不撞唯一索引），审计留去向
        db.prepare("UPDATE memory_item SET status = 'archived', updated_at = ? WHERE id = ?").run(now, id);
        recordAudit(db, { action: 'release', itemId: id, source: row.source, hash: row.content_hash, detail: { duplicateOf: duplicateId, settledAs: 'archived' }, now });
        settled.push(id);
        continue;
      }
      db.prepare("UPDATE memory_item SET status = 'active', trust = ?, embedding_status = 'pending', updated_at = ? WHERE id = ?").run(trust, now, id);
      recordAudit(db, { action: 'release', itemId: id, source: row.source, hash: row.content_hash, detail: { trust }, now });
      released.push(id);
    }
    return { ok: true, released, settled, requested: list.length };
  });
}

function escapeLike(term) {
  return term.replace(/[\\%_]/g, (char) => `\\${char}`);
}

// Shared filter builder for search paths (status + scope/project/session/
// kind/trust). Exported for the hybrid pipeline in search.mjs.
// includeCandidates（M37）：默认排除候选（未放行条目不进检索/注入面），
// 显式传入才可见——维护页之外没有消费方。
export function buildMemoryFilter(filters = {}) {
  const conditions = [filters.includeArchived
    ? "status IN ('active', 'archived')"
    : filters.includeCandidates
      ? "status IN ('active', 'candidate')"
      : "status = 'active'"];
  const params = [];
  if (filters.scope) { conditions.push('scope = ?'); params.push(filters.scope); }
  if (filters.projectKey) {
    const projectKey = memoryProjectKey(filters.projectKey) ?? String(filters.projectKey);
    // includeGlobals（recall 语义）：项目过滤是"本项目 + 全局"而不是"仅本项目"，
    // 否则 SessionStart hook 带 --project 时用户级偏好永远进不了开场注入。
    if (filters.includeGlobals) {
      conditions.push('(project_key IS ? OR project_key IS NULL)');
      params.push(projectKey);
    } else {
      conditions.push('project_key IS ?');
      params.push(projectKey);
    }
  }
  if (filters.sessionId) { conditions.push('session_id = ?'); params.push(filters.sessionId); }
  if (filters.kind) { conditions.push('kind = ?'); params.push(filters.kind); }
  if (filters.trust) { conditions.push('trust = ?'); params.push(filters.trust); }
  return { conditions, params };
}

// FTS-ranked rows for ≥3-character terms (no LIKE fallback, no access touch —
// both callers layer their own policies on top).
export function searchFtsTop(db, longTerms, filter, limit) {
  if (!longTerms || longTerms.length === 0) return [];
  const match = longTerms.map((term) => `"${term.replace(/"/g, '""')}"`).join(' ');
  const filterSql = filter.conditions.join(' AND ');
  return db.prepare(
    `SELECT memory_item.* FROM memory_fts
     JOIN memory_item ON memory_item.id = memory_fts.rowid
     WHERE memory_fts MATCH ? AND ${filterSql}
     ORDER BY memory_item.pinned DESC, rank
     LIMIT ?`,
  ).all(match, ...filter.params, limit);
}

export function searchLikeTop(db, terms, filter, limit) {
  const clauses = terms.map(() => "(title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\')").join(' AND ');
  const likeParams = terms.flatMap((term) => [`%${escapeLike(term)}%`, `%${escapeLike(term)}%`, `%${escapeLike(term)}%`]);
  const filterSql = filter.conditions.join(' AND ');
  return db.prepare(
    `SELECT * FROM memory_item WHERE ${filterSql} AND ${clauses}
     ORDER BY pinned DESC, CASE WHEN title LIKE ? ESCAPE '\\' THEN 0 ELSE 1 END, updated_at DESC, id DESC
     LIMIT ?`,
  ).all(...filter.params, ...likeParams, `%${escapeLike(terms[0] ?? '')}%`, limit);
}

export function searchMemory(db, query, {
  scope, projectKey, sessionId, kind, trust, limit = 20,
  includeArchived = false, includeCandidates = false,
} = {}) {
  const raw = String(query ?? '').trim();
  if (!raw) return [];
  const now = nowIso();
  const terms = raw.split(/\s+/).filter(Boolean);
  const longTerms = terms.filter((term) => [...term].length >= 3);
  const shortTerms = terms.filter((term) => [...term].length < 3);
  const filter = buildMemoryFilter({ scope, projectKey, sessionId, kind, trust, includeArchived, includeCandidates });

  let rows;
  let via;
  if (longTerms.length === 0) {
    rows = searchLikeTop(db, terms, filter, limit);
    via = 'like';
  } else {
    rows = searchFtsTop(db, longTerms, filter, limit)
      .filter((row) => shortTerms.every((term) => `${row.title}\n${row.body}\n${row.tags}`.includes(term)));
    via = 'fts';
    if (rows.length === 0 && shortTerms.length === 0) {
      rows = searchLikeTop(db, terms, filter, limit);
      via = 'like';
    }
  }

  touchAccess(db, rows.map((row) => row.id), now);
  return rows.map((row) => ({ ...row, via }));
}

export function listMemoryAudit(db, { limit = 100 } = {}) {
  return db.prepare('SELECT * FROM memory_audit ORDER BY id DESC LIMIT ?').all(limit);
}

// Feedback rows feed the M34 read-only quality report only. item_id 0 is the
// documented sentinel for a whole-query verdict (real ids start at 1); the
// caller (MCP memory_feedback) validates that query_id was issued by this
// server before reaching here.
export function saveFeedback(db, { queryId, itemId = 0, verdict, note = null }) {
  if (verdict !== 'helpful' && verdict !== 'unhelpful') {
    return { ok: false, error: 'verdict must be helpful or unhelpful' };
  }
  const info = db.prepare(
    'INSERT INTO memory_feedback(query_id, item_id, verdict, note, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(queryId, itemId, verdict, note, nowIso());
  return { ok: true, id: Number(info.lastInsertRowid) };
}

export function exportMemory(db, { now = nowIso() } = {}) {
  const rows = db.prepare("SELECT * FROM memory_item WHERE status IN ('active', 'archived') ORDER BY id").all();
  return {
    exportedAt: now,
    items: tagsForRows(db, rows).map((row) => ({
      kind: row.kind,
      scope: row.scope,
      projectKey: row.project_key,
      sessionId: row.session_id,
      title: row.title,
      body: row.body,
      source: row.source,
      trust: row.trust,
      pinned: Boolean(row.pinned),
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      tags: row.tags,
    })),
  };
}

export function importMemory(db, payload, { force = false, now = nowIso() } = {}) {
  const items = Array.isArray(payload?.items) ? payload.items : [];
  const counts = { total: items.length, created: 0, deduped: 0, blocked: 0, failed: 0 };
  // L-1（审计 2026-11-22）：整体事务——崩溃半途不留残局。逐条 saveMemory 的
  // 内层事务并入这里（runInTransaction 支持嵌套），任一条失败整体回滚。
  return runInTransaction(db, () => {
    for (const item of items) {
      const result = saveMemory(db, {
        kind: item.kind ?? 'note',
        scope: item.scope ?? 'global',
        projectKey: item.projectKey ?? null,
        sessionId: item.sessionId ?? null,
        title: item.title ?? '',
        body: item.body ?? '',
        source: item.source ?? 'manual',
        trust: item.trust ?? undefined,
        tags: item.tags ?? [],
        pinned: item.pinned ?? false,
      }, {
        force,
        // L-1 保真：归档状态与创建/更新时间原样带回（export→import 是备份还原，
        // 不是"复制成新条目"）；导出缺字段时回退到导入时刻。
        status: item.status === 'archived' ? 'archived' : 'active',
        createdAt: item.createdAt ?? now,
        updatedAt: item.updatedAt ?? now,
      });
      if (result.ok) {
        if (result.created) counts.created += 1;
        else counts.deduped += 1;
      } else if (result.blocked) counts.blocked += 1;
      else counts.failed += 1;
    }
    return { ok: true, ...counts };
  });
}
