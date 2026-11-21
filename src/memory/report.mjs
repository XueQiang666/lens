// Memory-domain statistics. M32 ships the shape the memory_stats tool and
// the overview page need; M34 extends it with call analytics (client × tool
// × time, empty-result rate, latency percentiles, unmatched hashes) and the
// precision@k / MRR read-only report. All numbers derive from independent
// SQL so page / CLI / tool can be reconciled three ways.

export function memoryStats(db, { now = new Date().toISOString() } = {}) {
  const total = db.prepare('SELECT COUNT(*) AS n FROM memory_item').get().n;
  const byStatus = {};
  for (const row of db.prepare('SELECT status, COUNT(*) AS n FROM memory_item GROUP BY status').all()) {
    byStatus[row.status] = row.n;
  }
  const byTrust = {};
  for (const row of db.prepare('SELECT trust, COUNT(*) AS n FROM memory_item GROUP BY trust').all()) {
    byTrust[row.trust] = row.n;
  }
  const bySource = {};
  for (const row of db.prepare('SELECT source, COUNT(*) AS n FROM memory_item GROUP BY source').all()) {
    bySource[row.source] = row.n;
  }
  const byScope = {};
  for (const row of db.prepare('SELECT scope, COUNT(*) AS n FROM memory_item GROUP BY scope').all()) {
    byScope[row.scope] = row.n;
  }
  const conflicts = db.prepare(
    "SELECT COUNT(*) AS n FROM memory_item WHERE status = 'active' AND conflicted_with IS NOT NULL",
  ).get().n;
  const embedding = {};
  for (const row of db.prepare('SELECT embedding_status, COUNT(*) AS n FROM memory_item GROUP BY embedding_status').all()) {
    embedding[row.embedding_status] = row.n;
  }
  const lastWrite = db.prepare('SELECT MAX(updated_at) AS t FROM memory_item').get().t;
  const weekAgo = new Date(Date.parse(now) - 7 * 86400000).toISOString();
  const weeklyNew = db.prepare('SELECT COUNT(*) AS n FROM memory_item WHERE created_at >= ?').get(weekAgo).n;
  const mcpCalls = db.prepare('SELECT COUNT(*) AS n FROM memory_mcp_call').get().n;
  return {
    items: { total, byStatus, weeklyNew, lastWrite },
    byTrust,
    bySource,
    byScope,
    conflicts,
    embedding,
    mcpCalls,
  };
}

// Compact health block for the serve /health endpoint: library size, embed
// backlog and the last write, cheap enough to answer per health poll.
export function memoryHealthSummary(db) {
  try {
    const items = db.prepare('SELECT COUNT(*) AS n FROM memory_item').get().n;
    const pending = db.prepare("SELECT COUNT(*) AS n FROM memory_item WHERE embedding_status = 'pending'").get().n;
    const failed = db.prepare("SELECT COUNT(*) AS n FROM memory_item WHERE embedding_status = 'failed'").get().n;
    const lastWrite = db.prepare('SELECT MAX(updated_at) AS t FROM memory_item').get().t;
    return { items, pendingEmbeddings: pending, failedEmbeddings: failed, lastWrite };
  } catch (error) {
    return { error: String(error?.message ?? error) };
  }
}
