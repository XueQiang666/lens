// Memory-domain statistics. M32 shipped the shape the memory_stats tool and
// the overview page need; M34 adds call analytics (client × tool × time,
// empty-result rate, latency percentiles, unmatched hashes) and the
// precision@k / MRR read-only report. All numbers derive from independent
// SQL/row scans so page / CLI / tool can be reconciled three ways.

import { NEAR_DUPLICATE_SIMILARITY } from './search.mjs';
import { localDayKey } from '../time.mjs';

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
  // 失败点名（前 3 条）：总览“嵌入健康”面板与服务状态页共用，让失败可定位
  embedding.failedItems = db.prepare(
    "SELECT id, title FROM memory_item WHERE embedding_status = 'failed' ORDER BY id LIMIT 3",
  ).all();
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
    // 失败不再只是个数字：点名前 3 条，服务状态页直接给出"哪条坏了"
    const failedItems = db.prepare(
      "SELECT id, title FROM memory_item WHERE embedding_status = 'failed' ORDER BY id LIMIT 3",
    ).all();
    const lastWrite = db.prepare('SELECT MAX(updated_at) AS t FROM memory_item').get().t;
    return { items, pendingEmbeddings: pending, failedEmbeddings: failed, failedItems, lastWrite };
  } catch (error) {
    return { error: String(error?.message ?? error) };
  }
}

// 编辑器名册的"最近活跃"段：MCP 会话清单只覆盖 10 分钟空闲剪枝窗——挂着但
// 暂时没调工具的常驻编辑器（如空闲的 ZCode）会从名单里消失。从调用审计回读
// 近 N 分钟有调用的编辑器补全名单（client 即 initialize clientInfo 的落库值）。
export function recentMcpClients(db, { minutes = 24 * 60, now = new Date() } = {}) {
  try {
    const cutoff = new Date(now.getTime() - minutes * 60000).toISOString();
    return db.prepare(
      'SELECT client, MAX(created_at) AS lastCallAt, COUNT(*) AS calls FROM memory_mcp_call WHERE created_at >= ? GROUP BY client ORDER BY lastCallAt DESC',
    ).all(cutoff);
  } catch {
    return [];
  }
}

// Nearest-rank percentile: sorted[ceil(p/100 × n) − 1]. The M34 acceptance
// demands independent recomputation, so the method is fixed and documented —
// any consumer can reproduce it from the raw rows.
export function percentile(values, p) {
  const sorted = (Array.isArray(values) ? values : [])
    .filter((value) => Number.isFinite(value))
    .sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

// Call analytics over the audit log: client × tool × day volumes, error and
// empty-result counts, latency percentiles, and the unmatched list (retrieval
// calls that ended ok with zero results). Unmatched rows carry the args hash —
// the query text is never stored anywhere, so it cannot leak here either.
// A-8（审计 2026-11-22）：byDay 与用量域对齐用报告时区的本地日期（原来是
// created_at.slice(0,10) 即 UTC 日期，跨时区对账时和其它看板差一天）。
export function callAnalytics(db, { days = 30, now = new Date(), timezone = 'Asia/Shanghai' } = {}) {
  const since = new Date(now.getTime() - days * 86400000).toISOString();
  const rows = db.prepare(
    'SELECT id, client, tool, query_hash, result_count, latency_ms, ok, created_at FROM memory_mcp_call WHERE created_at >= ? ORDER BY id',
  ).all(since);

  const byTool = {};
  const byClient = {};
  const matrix = {};
  const byDay = {};
  const latenciesAll = [];
  const latenciesByTool = {};
  const unmatched = [];
  let okCount = 0;
  let errors = 0;
  let retrievalCalls = 0;
  let emptyResults = 0;

  for (const row of rows) {
    const ok = Number(row.ok) === 1;
    const clientKey = row.client ?? 'unknown';
    if (ok) okCount += 1; else errors += 1;
    const toolStat = byTool[row.tool] ??= { calls: 0, errors: 0, empty: 0 };
    toolStat.calls += 1;
    if (!ok) toolStat.errors += 1;
    const clientStat = byClient[clientKey] ??= { calls: 0, errors: 0 };
    clientStat.calls += 1;
    if (!ok) clientStat.errors += 1;
    const mStat = matrix[`${clientKey}|${row.tool}`] ??= { client: clientKey, tool: row.tool, calls: 0, errors: 0, empty: 0, latencySum: 0 };
    mStat.calls += 1;
    if (!ok) mStat.errors += 1;
    const day = localDayKey(row.created_at, timezone) ?? String(row.created_at).slice(0, 10);
    const dayStat = byDay[day] ??= { calls: 0, errors: 0 };
    dayStat.calls += 1;
    if (!ok) dayStat.errors += 1;
    const latency = Number(row.latency_ms);
    if (ok && Number.isFinite(latency)) {
      latenciesAll.push(latency);
      (latenciesByTool[row.tool] ??= []).push(latency);
      mStat.latencySum += latency;
    }
    if (row.tool === 'memory_search' || row.tool === 'memory_context') {
      retrievalCalls += 1;
      if (ok && (row.result_count ?? 0) === 0) {
        emptyResults += 1;
        toolStat.empty += 1;
        mStat.empty += 1;
        unmatched.push({ id: row.id, client: clientKey, tool: row.tool, query_hash: row.query_hash, created_at: row.created_at });
      }
    }
  }

  const clientTool = Object.values(matrix).map(({ latencySum, ...rest }) => ({
    ...rest,
    avgLatency: rest.calls - rest.errors > 0 ? latencySum / (rest.calls - rest.errors) : null,
  }));
  const latencyByTool = {};
  for (const [tool, values] of Object.entries(latenciesByTool)) {
    latencyByTool[tool] = { p50: percentile(values, 50), p95: percentile(values, 95) };
  }
  return {
    window: { days, since },
    total: rows.length,
    ok: okCount,
    errors,
    byTool,
    byClient,
    clientTool,
    byDay: Object.entries(byDay)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([day, stat]) => ({ day, ...stat })),
    retrievalCalls,
    emptyResults,
    emptyRate: retrievalCalls > 0 ? emptyResults / retrievalCalls : 0,
    latency: { p50: percentile(latenciesAll, 50), p95: percentile(latenciesAll, 95), byTool: latencyByTool },
    unmatched,
  };
}

// Read-only feedback evaluation. Item-level verdicts (item_id > 0) are joined
// against the rank-ordered detail ids of the audited call: precision@k is the
// helpful fraction of the returned set, MRR the reciprocal rank of the first
// helpful item. Whole-query verdicts (item_id = 0 sentinel) count toward the
// totals only. Nothing here writes, reorders or retunes — schedule card M34:
// 自动调参不做，候选阈值只报告.
export function feedbackReport(db) {
  const totals = { total: 0, helpful: 0, unhelpful: 0, itemLevel: 0, queryLevel: 0 };
  const verdictsByQuery = new Map();
  for (const row of db.prepare('SELECT query_id, item_id, verdict FROM memory_feedback ORDER BY id').all()) {
    totals.total += 1;
    if (row.verdict === 'helpful') totals.helpful += 1; else totals.unhelpful += 1;
    if (row.item_id > 0) {
      totals.itemLevel += 1;
      const perItem = verdictsByQuery.get(row.query_id) ?? new Map();
      perItem.set(row.item_id, row.verdict); // later rows overwrite: latest wins
      verdictsByQuery.set(row.query_id, perItem);
    } else {
      totals.queryLevel += 1;
    }
  }

  const details = new Map();
  for (const call of db.prepare('SELECT query_id, detail FROM memory_mcp_call WHERE query_id IS NOT NULL').all()) {
    details.set(call.query_id, call.detail);
  }
  const queries = [];
  for (const [queryId, perItem] of verdictsByQuery) {
    let ids = null;
    const detail = details.get(queryId);
    if (detail) {
      try {
        const parsed = JSON.parse(detail);
        if (Array.isArray(parsed)) {
          ids = parsed;
        } else if (parsed && typeof parsed === 'object') {
          // M-3（审计 2026-11-22）：0.1.75 起 detail 是 {input, output:{rows|items}}
          // 对象形态（出参按排名顺序带 id/标题/分），取 id 列与旧行为数组同义。
          // 只认旧形态会让 0.1.75 后的调用全部跳出，precision@k/MRR 恒 null。
          const rows = parsed.output?.rows ?? parsed.output?.items;
          if (Array.isArray(rows)) ids = rows.map((row) => row?.id).filter((id) => id !== null && id !== undefined);
        }
      } catch { ids = null; }
    }
    if (!Array.isArray(ids) || ids.length === 0) continue;
    let helpful = 0;
    let firstHelpfulRank = 0;
    ids.forEach((id, index) => {
      if (perItem.get(id) === 'helpful') {
        helpful += 1;
        if (firstHelpfulRank === 0) firstHelpfulRank = index + 1;
      }
    });
    queries.push({ queryId, k: ids.length, helpful, precision: helpful / ids.length, rr: firstHelpfulRank ? 1 / firstHelpfulRank : 0 });
  }
  const mean = (values) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null);
  return {
    totals,
    queries: {
      rated: queries.length,
      precisionAtK: mean(queries.map((query) => query.precision)),
      mrr: mean(queries.map((query) => query.rr)),
    },
    note: 'read-only report: feedback never reorders results or retunes thresholds',
  };
}

// Candidate retrieval thresholds echoed verbatim into the eval report — the
// card explicitly defers auto-tuning; the numbers just give the report a
// baseline to reason against.
export function evalCandidates(retrieval = {}) {
  return {
    topK: retrieval.topK ?? 8,
    rrfK: retrieval.rrfK ?? 60,
    projectBoost: retrieval.projectBoost ?? 1.5,
    decayHalfLifeDays: retrieval.decayHalfLifeDays ?? 30,
    nearDuplicateSimilarity: NEAR_DUPLICATE_SIMILARITY,
    contextBudget: retrieval.contextBudget ?? 1500,
    note: '候选阈值只报告，不自动调参',
  };
}
