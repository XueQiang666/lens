// Vector index for the memory library. Primary path: sqlite-vec (vec0 virtual
// table, cosine metric, BigInt rowid aligned with memory_item.id) loaded via
// node:sqlite's loadExtension. When the extension cannot load (missing dll,
// exotic runtime) the same queries fall back to a pure-JS cosine scan over
// the memory_item.embedding BLOB column, which is always the source of truth.
// Both paths share one metric: similarity = 1 - cosine distance.

function metaGet(db, key) {
  return db.prepare('SELECT value FROM memory_meta WHERE key = ?').get(key)?.value ?? null;
}

function metaSet(db, key, value) {
  db.prepare(
    'INSERT INTO memory_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, String(value));
}

let vecModule = null;
let vecLoadAttempted = false;

export function tryLoadVec(db) {
  if (!vecLoadAttempted) {
    vecLoadAttempted = true;
    // Dynamic import keeps the pure-JS fallback viable without the package;
    // the rejection handler below is what makes a missing package degrade
    // instead of hanging the caller forever.
    vecModule = import('sqlite-vec').catch(() => null);
  }
  if (!vecModule) return Promise.resolve({ ok: false, reason: 'sqlite-vec not installed' });
  return vecModule.then((module) => {
    if (!module) return { ok: false, reason: 'sqlite-vec not installed' };
    try {
      module.load(db);
      const version = db.prepare('SELECT vec_version() AS v').get().v;
      return { ok: true, kind: 'sqlite-vec', version };
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error) };
    }
  });
}

export function resetVecCache() {
  vecModule = null;
  vecLoadAttempted = false;
}

// (Re)build the vec0 index when the extension is available and the model or
// dimension moved. Returns { active, rebuilt, version } — active=false means
// callers must use the cosine fallback.
//
// A-2（审计 2026-11-22）：索引生命周期从读路径挪到写侧——embed worker 每把一批
// 行置 ready 就增量插索引（vecIndexAppendBatch），这里只兜底：结构性失配（模型/
// 维度变了、表没了）立即重建；仅 count 失配（增量维护异常、手工改库）受节流，
// 最坏 30s 陈旧索引，换掉"背填期间每次搜索一次全量重建 + 跨进程 BUSY 面"。
const REBUILD_MIN_INTERVAL_MS = 30_000;

function vecTableExists(db) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'memory_vec'").get();
}

export async function ensureVecIndex(db, { model, dim } = {}) {
  const load = await tryLoadVec(db);
  if (!load.ok) {
    metaSet(db, 'vec_state', JSON.stringify({ active: false, reason: load.reason }));
    return { active: false, rebuilt: false, version: null, reason: load.reason };
  }
  if (!model || !dim) {
    const stored = metaGet(db, 'vec_state');
    const state = stored ? JSON.parse(stored) : {};
    return { active: state.active === true, rebuilt: false, version: load.version, reason: 'model/dim unknown yet' };
  }

  const stored = metaGet(db, 'vec_state');
  const state = stored ? JSON.parse(stored) : {};
  const readyCount = db.prepare(
    "SELECT COUNT(*) AS n FROM memory_item WHERE embedding_status = 'ready' AND embedding_model = ? AND embedding_dim = ?",
  ).get(model, dim).n;
  const structurallyStale = state.active !== true || state.model !== model || state.dim !== dim || !vecTableExists(db);
  const countStale = state.count !== readyCount;
  const throttleDue = (Date.now() - (state.lastRebuildAt ?? 0)) >= REBUILD_MIN_INTERVAL_MS;
  const needsRebuild = structurallyStale || (countStale && throttleDue);

  if (needsRebuild) {
    // DROP/CREATE/插数/记账整体进一个事务——旧实现 DROP/CREATE 裸在 BEGIN 外，
    // 插数一旦失败表已经没了，索引丢失面被放大。
    let inserted = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('DROP TABLE IF EXISTS memory_vec');
      db.exec(`CREATE VIRTUAL TABLE memory_vec USING vec0(embedding float[${dim}] distance_metric=cosine)`);
      const insert = db.prepare('INSERT INTO memory_vec(rowid, embedding) VALUES (?, ?)');
      const rows = db.prepare(
        'SELECT id, embedding FROM memory_item WHERE embedding_status = ? AND embedding_model = ? AND embedding_dim = ?',
      ).all('ready', model, dim);
      for (const row of rows) insert.run(BigInt(row.id), new Uint8Array(row.embedding).buffer);
      inserted = rows.length;
      metaSet(db, 'vec_state', JSON.stringify({ active: true, model, dim, count: inserted, lastRebuildAt: Date.now() }));
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return { active: true, rebuilt: true, version: load.version, count: inserted };
  }

  return { active: true, rebuilt: false, version: load.version, count: state.count };
}

// A-2 写侧增量维护：worker 批次 ready 后调用。索引未激活或 model/dim 不匹配时
// 跳过（读路径的结构重建兜底）；逐行先查 rowid（与并发重建竞态时防重复插入）；
// 插入失败把 state 置回 inactive——下次搜索走 cosine 兜底并按节流重建，自愈。
export function vecIndexAppendBatch(db, entries, { model, dim } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return 0;
  const stored = metaGet(db, 'vec_state');
  const state = stored ? JSON.parse(stored) : {};
  if (state.active !== true || state.model !== model || String(state.dim) !== String(dim) || !vecTableExists(db)) return 0;
  const exists = db.prepare('SELECT 1 FROM memory_vec WHERE rowid = ?');
  const insert = db.prepare('INSERT INTO memory_vec(rowid, embedding) VALUES (?, ?)');
  let inserted = 0;
  try {
    for (const entry of entries) {
      if (exists.get(BigInt(entry.id))) continue;
      insert.run(BigInt(entry.id), Buffer.from(new Float32Array(entry.vector).buffer));
      inserted += 1;
    }
  } catch (error) {
    metaSet(db, 'vec_state', JSON.stringify({ ...state, active: false, reason: String(error?.message ?? error) }));
    return inserted;
  }
  if (inserted > 0) metaSet(db, 'vec_state', JSON.stringify({ ...state, count: (state.count ?? 0) + inserted }));
  return inserted;
}

// KNN over the vec0 table. The status/trust filters are applied by the caller
// on the returned ids (vec0 cannot join), so callers overfetch.
export function vecTopK(db, queryBuffer, { k = 8, overfetch = 3 } = {}) {
  const rows = db.prepare(
    'SELECT rowid, distance FROM memory_vec WHERE embedding MATCH ? AND k = ?',
  ).all(queryBuffer, Math.max(k * overfetch, k));
  return rows.map((row) => ({ id: Number(row.rowid), distance: row.distance, similarity: 1 - row.distance }));
}

export function vecInsert(db, id, vector) {
  db.prepare('INSERT INTO memory_vec(rowid, embedding) VALUES (?, ?)').run(BigInt(id), Buffer.from(new Float32Array(vector).buffer));
}

export function cosineSimilarity(a, b) {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

// Pure-JS fallback scan. `candidates` is [{id, vector(float array)}] already
// filtered by the caller; returns the same shape as vecTopK.
export function cosineTopK(db, queryVector, { candidates, k = 8 }) {
  void db;
  const scored = candidates
    .map((candidate) => ({ id: candidate.id, similarity: cosineSimilarity(queryVector, candidate.vector), distance: 1 - cosineSimilarity(queryVector, candidate.vector) }))
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, k);
  return scored;
}

// Load candidate vectors for the fallback path (ready rows with model/dim).
// Vectors come back as zero-copy Float32Array views over the BLOBs — the
// 10k×256 fallback gate (p95 < 100ms) has no room for per-query typed-array
// copying.
export function loadVecCandidates(db, { model, dim, conditions = [], params = [] } = {}) {
  const where = ["embedding_status = 'ready'", 'embedding_model = ?', 'embedding_dim = ?', 'embedding IS NOT NULL'];
  const allParams = [model, dim];
  for (const condition of conditions) {
    where.push(condition);
  }
  const rows = db.prepare(
    `SELECT id, embedding FROM memory_item WHERE ${where.join(' AND ')}`,
  ).all(...allParams, ...params);
  return rows.map((row) => ({
    id: Number(row.id),
    vector: new Float32Array(row.embedding.buffer, row.embedding.byteOffset, row.embedding.byteLength / 4),
  }));
}
