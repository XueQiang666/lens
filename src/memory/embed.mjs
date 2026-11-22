// OpenAI-compatible embedding client and the background backfill worker.
// The client never persists or logs the API key: remote credentials are read
// from the environment variable named by config.embedding.remoteKeyEnv at
// call time. Failures surface as typed EmbeddingError codes so callers can
// degrade to keyword search instead of crashing.

import { vecIndexAppendBatch } from './vec.mjs';

export class EmbeddingError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = 'EmbeddingError';
    this.code = code;
  }
}

const RETRYABLE_CODES = new Set(['unreachable', 'timeout', 'http_error']);

export function resolveEmbeddingConfig(embeddingConfig) {
  if (embeddingConfig.provider === 'remote') {
    const key = embeddingConfig.remoteKeyEnv ? process.env[embeddingConfig.remoteKeyEnv] : undefined;
    if (!key) throw new EmbeddingError('missing_api_key', `env ${embeddingConfig.remoteKeyEnv || '(unset)'} is not set`);
    return {
      baseUrl: String(embeddingConfig.remoteBaseUrl ?? '').replace(/\/+$/, ''),
      model: embeddingConfig.remoteModel,
      dim: embeddingConfig.remoteDim ?? null,
      headers: { authorization: `Bearer ${key}` },
    };
  }
  return {
    baseUrl: String(embeddingConfig.localBaseUrl ?? '').replace(/\/+$/, ''),
    model: embeddingConfig.localModel,
    dim: embeddingConfig.localDim ?? null,
    headers: {},
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function embedTexts(embeddingConfig, texts, {
  timeoutMs = 30000,
  retries = 2,
  retryBackoffMs = 200,
  expectedDim = null,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!Array.isArray(texts) || texts.length === 0) return { embeddings: [], dim: expectedDim ?? 0, model: null };
  const resolved = resolveEmbeddingConfig(embeddingConfig);
  const url = `${resolved.baseUrl}/embeddings`;

  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...resolved.headers },
        body: JSON.stringify({ model: resolved.model, input: texts }),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new EmbeddingError('http_error', `embedding endpoint returned ${response.status}`);
      }
      const payload = await response.json();
      const rows = payload?.data;
      if (!Array.isArray(rows) || rows.length !== texts.length) {
        throw new EmbeddingError('bad_response', 'embedding endpoint returned an unexpected payload');
      }
      const embeddings = rows
        .slice()
        .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
        .map((row) => Array.from(row.embedding, (value) => Number(value)));
      const dim = embeddings[0].length;
      if (embeddings.some((embedding) => embedding.length !== dim)) {
        throw new EmbeddingError('bad_response', 'embedding endpoint returned inconsistent dimensions');
      }
      const effectiveDim = expectedDim ?? resolved.dim;
      if (effectiveDim !== null && effectiveDim !== undefined && dim !== effectiveDim) {
        throw new EmbeddingError('dimension_mismatch', `expected ${effectiveDim}-dim vectors, got ${dim}`);
      }
      return { embeddings, dim, model: resolved.model };
    } catch (error) {
      if (error instanceof EmbeddingError && !RETRYABLE_CODES.has(error.code)) throw error;
      if (error?.name === 'AbortError') lastError = new EmbeddingError('timeout', `embedding request timed out after ${timeoutMs}ms`);
      else if (error instanceof EmbeddingError) lastError = error;
      else lastError = new EmbeddingError('unreachable', String(error?.cause?.message ?? error?.message ?? error));
      if (attempt < retries) await sleep(retryBackoffMs * 2 ** attempt);
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError;
}

export function embedInputFor(item) {
  return [item.title, item.body, Array.isArray(item.tags) ? item.tags.join(' ') : ''].filter(Boolean).join('\n');
}

function metaGet(db, key) {
  return db.prepare('SELECT value FROM memory_meta WHERE key = ?').get(key)?.value ?? null;
}

function metaSet(db, key, value, now) {
  db.prepare(
    'INSERT INTO memory_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, String(value));
  void now;
}

// Persisted so the recall-time dimension check survives process restarts even
// when the config leaves the dimension unset.
function learnDim(db, resolved, dim, now) {
  if (resolved.dim === null || resolved.dim === undefined) metaSet(db, 'embedding_dim', dim, now);
}

function expectedDimFor(db, resolved) {
  if (resolved.dim !== null && resolved.dim !== undefined) return resolved.dim;
  const learned = metaGet(db, 'embedding_dim');
  return learned ? Number(learned) : null;
}

// A model (or dimension) change invalidates every stored vector: reset ready
// rows to pending so the worker re-embeds the whole library, and let the vec
// index rebuild from the new vectors (vec.mjs watches the same meta keys).
export function ensureEmbeddingVersion(db, resolved, { now = new Date().toISOString() } = {}) {
  const currentModel = metaGet(db, 'embedding_model');
  const currentDim = metaGet(db, 'embedding_dim');
  const targetDim = resolved.dim !== null && resolved.dim !== undefined ? String(resolved.dim) : currentDim;
  if (currentModel !== resolved.model || (targetDim !== null && currentDim !== targetDim)) {
    db.prepare("UPDATE memory_item SET embedding_status = 'pending', embedding_attempts = 0 WHERE embedding_status = 'ready'").run();
    metaSet(db, 'embedding_model', resolved.model, now);
    if (targetDim !== null) metaSet(db, 'embedding_dim', targetDim, now);
  }
  if (currentModel === null) metaSet(db, 'embedding_model', resolved.model, now);
}

const MAX_ATTEMPTS = 3;

export function createEmbeddingWorker(db, embeddingConfig, {
  intervalMs = 2000,
  batchSize = 16,
  timeoutMs = 30000,
  retries = 2,
  retryBackoffMs = 200,
  fetchImpl = globalThis.fetch,
  now = () => new Date().toISOString(),
} = {}) {
  let timer = null;
  let running = false;
  let stopped = true;

  const resolved = () => resolveEmbeddingConfig(embeddingConfig);

  // 自愈：failed 行（MAX_ATTEMPTS 用尽）定期拉回 pending——本地嵌入服务短暂
  // 不可达（Ollama 重启/过载，如 kom 迁移当晚那条接力棒）不该把向量永久判死。
  // 10 分钟一档、每档最多 8 行限流：端点持续不可用时不会死循环打服务；
  // missing_api_key / dimension_mismatch 这类快速失败重试代价可忽略。
  const FAILED_RETRY_INTERVAL_MS = 10 * 60 * 1000;
  const FAILED_RETRY_BATCH = 8;
  let lastFailedRetryAt = 0;

  async function runOnce() {
    const target = resolved();
    ensureEmbeddingVersion(db, target, { now: now() });
    const expectedDim = expectedDimFor(db, target);
    const rows = db.prepare(
      "SELECT id, title, body, tags FROM memory_item WHERE embedding_status = 'pending' ORDER BY id LIMIT ?",
    ).all(batchSize);
    if (rows.length === 0) {
      if (Date.now() - lastFailedRetryAt >= FAILED_RETRY_INTERVAL_MS) {
        lastFailedRetryAt = Date.now();
        const reset = db.prepare(
          "UPDATE memory_item SET embedding_status = 'pending', embedding_attempts = 0 WHERE embedding_status = 'failed' AND id IN (SELECT id FROM memory_item WHERE embedding_status = 'failed' ORDER BY id LIMIT ?)",
        ).run(FAILED_RETRY_BATCH);
        if (reset.changes > 0) return { processed: 0, ready: 0, failed: 0, error: null, retried: reset.changes };
      }
      return { processed: 0, ready: 0, failed: 0, error: null };
    }

    let result;
    try {
      result = await embedTexts(embeddingConfig, rows.map((row) => embedInputFor(row)), {
        timeoutMs,
        retries,
        retryBackoffMs,
        expectedDim,
        fetchImpl,
      });
    } catch (error) {
      const code = error instanceof EmbeddingError ? error.code : 'unreachable';
      if (code === 'dimension_mismatch' || code === 'missing_api_key') {
        // Non-retryable: no amount of backoff fixes a wrong dimension or a
        // missing key. Record the real attempt count and go straight to failed.
        for (const row of rows) {
          const attempts = db.prepare('SELECT embedding_attempts FROM memory_item WHERE id = ?').get(row.id).embedding_attempts + 1;
          db.prepare("UPDATE memory_item SET embedding_status = 'failed', embedding_attempts = ?, embedding_model = ? WHERE id = ?")
            .run(attempts, target.model, row.id);
        }
        return { processed: rows.length, ready: 0, failed: rows.length, error: { code, message: error.message } };
      }
      for (const row of rows) {
        const attempts = db.prepare('SELECT embedding_attempts FROM memory_item WHERE id = ?').get(row.id).embedding_attempts + 1;
        const status = attempts >= MAX_ATTEMPTS ? 'failed' : 'pending';
        db.prepare('UPDATE memory_item SET embedding_status = ?, embedding_attempts = ?, embedding_model = ? WHERE id = ?')
          .run(status, attempts, target.model, row.id);
      }
      return { processed: rows.length, ready: 0, failed: 0, error: { code, message: error.message } };
    }

    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      const vector = result.embeddings[index];
      db.prepare(
        "UPDATE memory_item SET embedding_status = 'ready', embedding_attempts = 0, embedding_model = ?, embedding_dim = ?, embedding = ? WHERE id = ?",
      ).run(result.model, result.dim, Buffer.from(new Float32Array(vector).buffer), row.id);
    }
    // A-2（审计 2026-11-22）：向量索引的维护在写侧——批次 ready 后增量插索引，
    // 读路径不再靠 count 失配触发全量重建（背填期间每次搜索都是一次重建）。
    vecIndexAppendBatch(
      db,
      rows.map((row, index) => ({ id: row.id, vector: result.embeddings[index] })),
      { model: result.model, dim: result.dim },
    );
    learnDim(db, target, result.dim, now());
    return { processed: rows.length, ready: rows.length, failed: 0, error: null };
  }

  async function drain() {
    // One attempt per pending batch per drain call; stop when a pass makes no
    // progress (persistent failure) so callers pace retries via backoff
    // instead of this loop hammering a dead endpoint.
    const totals = { ready: 0, failed: 0, pending: 0, errors: [] };
    for (;;) {
      const step = await runOnce();
      totals.ready += step.ready;
      totals.failed += step.failed;
      if (step.error) totals.errors.push(step.error);
      if (step.processed === 0 || step.ready === 0) break;
    }
    totals.pending = db.prepare("SELECT COUNT(*) AS n FROM memory_item WHERE embedding_status = 'pending'").get().n;
    return totals;
  }

  function tick() {
    if (stopped) return;
    runOnce()
      .catch(() => {})
      .finally(() => {
        if (!stopped) timer = setTimeout(tick, intervalMs);
      });
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      running = true;
      tick();
    },
    stop() {
      stopped = true;
      running = false;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
    isRunning: () => running,
    runOnce,
    drain,
  };
}
