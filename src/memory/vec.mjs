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
  const tableExists = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'memory_vec'").get();
  const readyCount = db.prepare(
    "SELECT COUNT(*) AS n FROM memory_item WHERE embedding_status = 'ready' AND embedding_model = ? AND embedding_dim = ?",
  ).get(model, dim).n;
  const needsRebuild = state.active !== true || state.model !== model || state.dim !== dim || state.count !== readyCount;

  if (needsRebuild) {
    db.exec('DROP TABLE IF EXISTS memory_vec');
    db.exec(`CREATE VIRTUAL TABLE memory_vec USING vec0(embedding float[${dim}] distance_metric=cosine)`);
    const insert = db.prepare('INSERT INTO memory_vec(rowid, embedding) VALUES (?, ?)');
    const rows = db.prepare(
      'SELECT id, embedding FROM memory_item WHERE embedding_status = ? AND embedding_model = ? AND embedding_dim = ?',
    ).all('ready', model, dim);
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of rows) insert.run(BigInt(row.id), new Uint8Array(row.embedding).buffer);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    metaSet(db, 'vec_state', JSON.stringify({ active: true, model, dim, count: rows.length }));
    return { active: true, rebuilt: true, version: load.version, count: rows.length };
  }

  return { active: true, rebuilt: false, version: load.version, count: state.count };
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

export function vecDelete(db, id) {
  db.prepare('DELETE FROM memory_vec WHERE rowid = ?').run(BigInt(id));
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
