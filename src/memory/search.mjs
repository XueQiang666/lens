// Hybrid retrieval: vector Top-K + FTS Top-K fused by RRF, reranked by
// explainable factors (project boost × time decay × access heat, pinned
// always first), with near-duplicate suppression. Any embedding-stage failure
// (unreachable / timeout / dimension mismatch / missing key) degrades the
// whole pipeline to the keyword path with an explicit reason — the schedule
// card's acceptance demands the degradation be visible, never silent.

import { buildMemoryFilter, searchFtsTop, searchLikeTop, tagsForRows } from './store.mjs';
import { memoryProjectKey } from './project-key.mjs';
import { EmbeddingError, embedTexts, resolveEmbeddingConfig } from './embed.mjs';
import { cosineTopK, ensureVecIndex, loadVecCandidates, vecTopK } from './vec.mjs';

// Exported for the M34 eval report: candidate thresholds are echoed read-only,
// so the constant must stay single-sourced with the search itself.
export const NEAR_DUPLICATE_SIMILARITY = 0.97;

function metaGet(db, key) {
  return db.prepare('SELECT value FROM memory_meta WHERE key = ?').get(key)?.value ?? null;
}

function fetchRowsByIds(db, ids, filter) {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => '?').join(', ');
  const filterSql = filter.conditions.join(' AND ');
  return db.prepare(
    `SELECT * FROM memory_item WHERE id IN (${placeholders}) AND ${filterSql}`,
  ).all(...ids, ...filter.params);
}

function toVectorBuffer(vector) {
  return Buffer.from(new Float32Array(vector).buffer);
}

function rrfScore(position, rrfK) {
  return 1 / (rrfK + position);
}

export async function searchHybrid(db, query, retrieval, filters = {}, {
  fetchImpl = globalThis.fetch,
  embeddingConfig = null,
  // Hook-driven recall runs inside editor sandboxes whose filesystem layer is
  // read-only (dsh rejects SQLite writes with "attempt to write a readonly
  // database"). Automatic session-start injection is not a user retrieval, so
  // it must not bump access heat — read-only callers opt out of touchRows.
  touch = true,
} = {}) {
  const raw = String(query ?? '').trim();
  const topK = filters.limit ?? retrieval.topK ?? 8;
  const rrfK = retrieval.rrfK ?? 60;
  // 项目键先归一化再进过滤与 boost，原始路径形态（hook 传入）才能对上存储键。
  const normalizedFilters = filters.projectKey
    ? { ...filters, projectKey: memoryProjectKey(filters.projectKey) ?? filters.projectKey }
    : filters;
  const filter = buildMemoryFilter({ ...normalizedFilters, includeArchived: normalizedFilters.includeArchived ?? false });
  if (!raw) return { rows: [], embedding: { used: false, reason: 'empty query' }, suppressed: 0 };

  const terms = raw.split(/\s+/).filter(Boolean);
  const longTerms = terms.filter((term) => [...term].length >= 3);
  const shortTerms = terms.filter((term) => [...term].length < 3);

  // --- embedding stage (query) ---
  let queryVector = null;
  let queryEmbedding = null;
  let embeddingInfo = { used: false, reason: null };
  if (embeddingConfig) {
    try {
      const resolved = resolveEmbeddingConfig(embeddingConfig);
      const storedDim = metaGet(db, 'embedding_dim');
      const result = await embedTexts(embeddingConfig, [raw], {
        retries: 0,
        fetchImpl,
        timeoutMs: embeddingConfig.timeoutMs ?? 30000,
        expectedDim: storedDim ? Number(storedDim) : (resolved.dim ?? null),
      });
      queryVector = result.embeddings[0];
      queryEmbedding = result;
      embeddingInfo.used = true;
    } catch (error) {
      embeddingInfo = { used: false, reason: error instanceof EmbeddingError ? error.code : 'unreachable' };
    }
  } else {
    embeddingInfo = { used: false, reason: 'embedding_not_configured' };
  }

  // --- FTS list (keyword leg) ---
  let ftsRows = [];
  if (longTerms.length > 0) {
    // A-8（审计 2026-11-22）：短词包含过滤发生在取数之后——有短词时加倍超取，
    // 降低 LIMIT 之内被过滤掉、满足条件的行留在外面的情况。
    const overfetch = shortTerms.length > 0 ? 4 : 2;
    ftsRows = searchFtsTop(db, longTerms, filter, topK * overfetch)
      .filter((row) => shortTerms.every((term) => `${row.title}\n${row.body}\n${row.tags}`.includes(term)));
  } else {
    ftsRows = searchLikeTop(db, terms, filter, topK * 2);
  }

  // --- vector list (semantic leg) ---
  let vecEntries = [];
  let vectorPath = null;
  if (queryVector) {
    const storedModel = metaGet(db, 'embedding_model');
    const storedDim = metaGet(db, 'embedding_dim');
    // A-2（审计 2026-11-22）：索引异常（重建撞上 BUSY 超时等瞬时故障）降级为
    // cosine 兜底，而不是让整次语义搜索报错。
    let index;
    try {
      index = await ensureVecIndex(db, { model: storedModel, dim: storedDim ? Number(storedDim) : null });
    } catch (error) {
      index = { active: false, reason: String(error?.message ?? error) };
    }
    vectorPath = index.active ? 'sqlite-vec' : 'cosine-fallback';
    if (index.active) {
      const knn = vecTopK(db, toVectorBuffer(queryVector), { k: topK });
      const fetched = fetchRowsByIds(db, knn.map((entry) => entry.id), filter);
      const byId = new Map(fetched.map((row) => [row.id, row]));
      vecEntries = knn.flatMap((entry) => (byId.has(entry.id) ? [{ row: byId.get(entry.id), similarity: entry.similarity }] : []));
    } else {
      const candidates = loadVecCandidates(db, { model: storedModel, dim: storedDim ? Number(storedDim) : null, conditions: filter.conditions, params: filter.params });
      const knn = cosineTopK(db, queryVector, { candidates, k: topK });
      const fetched = fetchRowsByIds(db, knn.map((entry) => entry.id), filter);
      const byId = new Map(fetched.map((row) => [row.id, row]));
      vecEntries = knn.flatMap((entry) => (byId.has(entry.id) ? [{ row: byId.get(entry.id), similarity: entry.similarity }] : []));
    }
    if (!embeddingInfo.used) embeddingInfo = { used: true, reason: null };
  }

  // --- RRF fusion + explainable rerank factors ---
  const fused = new Map();
  vecEntries.forEach((entry, index) => {
    const existing = fused.get(entry.row.id) ?? { row: entry.row, rrf: 0, vector: null, vecPosition: null, ftsPosition: null };
    existing.rrf += rrfScore(index + 1, rrfK);
    existing.vector = entry.similarity;
    existing.vecPosition = index + 1;
    fused.set(entry.row.id, existing);
  });
  ftsRows.forEach((row, index) => {
    const existing = fused.get(row.id) ?? { row, rrf: 0, vector: null, vecPosition: null, ftsPosition: null };
    existing.rrf += rrfScore(index + 1, rrfK);
    existing.ftsPosition = index + 1;
    fused.set(row.id, existing);
  });

  const now = Date.now();
  const halfLifeDays = retrieval.decayHalfLifeDays ?? 30;
  const projectBoost = retrieval.projectBoost ?? 1.5;
  // Access heat stays well below the RRF rank gap (~1.6% between adjacent
  // positions at k=60): log1p(2)×0.5% ≈ 0.6%, so a couple of accesses never
  // outrank a better match — only sustained popularity (dozens of hits) can
  // nudge one rank. Otherwise hot-but-irrelevant items win, as the verify
  // baseline caught on the first calibration.
  for (const entry of fused.values()) {
    const project = normalizedFilters.projectKey && entry.row.project_key === normalizedFilters.projectKey ? projectBoost : 1;
    const ageDays = Math.max(0, (now - Date.parse(entry.row.updated_at)) / 86400000);
    const decay = 0.5 ** (ageDays / halfLifeDays);
    const access = 1 + 0.005 * Math.log1p(entry.row.access_count ?? 0);
    entry.total = entry.rrf * project * decay * access;
    entry.factors = { project, decay, access };
  }

  const ordered = [...fused.values()].sort((a, b) => (b.row.pinned - a.row.pinned) || (b.total - a.total));

  // --- near-duplicate suppression (only when vectors are available) ---
  let suppressed = 0;
  const keptEntries = [];
  if (queryVector) {
    const vectorsById = new Map();
    for (const entry of ordered) {
      if (entry.row.embedding) {
        const floats = new Float32Array(entry.row.embedding.buffer, entry.row.embedding.byteOffset, entry.row.embedding.byteLength / 4);
        vectorsById.set(entry.row.id, Array.from(floats));
      }
    }
    for (const entry of ordered) {
      const vector = vectorsById.get(entry.row.id);
      const duplicateOf = vector && keptEntries.find((kept) => {
        const keptVector = vectorsById.get(kept.row.id);
        if (!keptVector) return false;
        let dot = 0;
        let na = 0;
        let nb = 0;
        for (let i = 0; i < vector.length; i += 1) {
          dot += vector[i] * keptVector[i];
          na += vector[i] * vector[i];
          nb += keptVector[i] * keptVector[i];
        }
        return (na && nb) ? dot / (Math.sqrt(na) * Math.sqrt(nb)) >= NEAR_DUPLICATE_SIMILARITY : false;
      });
      if (duplicateOf) {
        suppressed += 1;
        continue;
      }
      keptEntries.push(entry);
    }
  } else {
    keptEntries.push(...ordered);
  }

  const rows = tagsForRows(db, keptEntries.slice(0, topK).map((entry) => entry.row)).map((row) => {
    const entry = fused.get(row.id);
    return {
      ...row,
      via: embeddingInfo.used ? 'hybrid' : 'fts',
      score: {
        total: entry.total,
        rrf: entry.rrf,
        vector: entry.vector,
        fts: entry.ftsPosition ? rrfScore(entry.ftsPosition, rrfK) : 0,
        project: entry.factors.project,
        decay: entry.factors.decay,
        access: entry.factors.access,
      },
    };
  });

  if (touch) touchRows(db, rows);
  return { rows, embedding: embeddingInfo, vectorPath, suppressed };
}

function touchRows(db, rows) {
  if (rows.length === 0) return;
  const now = new Date().toISOString();
  const placeholders = rows.map(() => '?').join(', ');
  db.prepare(`UPDATE memory_item SET access_count = access_count + 1, last_access_at = ? WHERE id IN (${placeholders})`).run(now, ...rows.map((row) => row.id));
}
