// M41 检索评估基线：标注集基准（labeled bench）。与 feedbackReport（用户回评驱动，
// M34）互补——这里吃"查询 × 期望命中"的标注集，跑真实检索管线（混合 / 纯关键词
// 两路），输出 Recall@k / MRR / 通道分布，只读不改排序与配置（只读评估纪律）。
// 命中判定：结果行 title 与期望标题精确相等（NFC + trim 归一），首个命中位次即 rank。
import { searchHybrid } from './search.mjs';

function normalizeTitle(value) {
  return String(value ?? '').normalize('NFC').trim();
}

function firstHitRank(rows, expects) {
  const wanted = new Set(expects.map(normalizeTitle));
  for (let index = 0; index < rows.length; index += 1) {
    if (wanted.has(normalizeTitle(rows[index].title))) return index + 1;
  }
  return null;
}

export function benchAggregate(results) {
  const total = results.length || 1;
  const hit = results.filter((row) => row.hybrid.rank !== null);
  const mrr = results.reduce((sum, row) => sum + (row.hybrid.rank ? 1 / row.hybrid.rank : 0), 0) / total;
  const keywordHit = results.filter((row) => row.keyword.rank !== null);
  const keywordMrr = results.reduce((sum, row) => sum + (row.keyword.rank ? 1 / row.keyword.rank : 0), 0) / total;
  const byClass = {};
  for (const row of results) {
    const bucket = byClass[row.class ?? 'unlabeled'] ??= { total: 0, hits: 0, ranks: [] };
    bucket.total += 1;
    if (row.hybrid.rank) { bucket.hits += 1; bucket.ranks.push(row.hybrid.rank); }
  }
  for (const bucket of Object.values(byClass)) {
    bucket.hitRate = bucket.hits / bucket.total;
    bucket.mrr = bucket.ranks.reduce((sum, rank) => sum + 1 / rank, 0) / bucket.total;
  }
  return {
    total: results.length,
    hitRate: hit.length / total,
    mrr,
    keyword: { hitRate: keywordHit.length / total, mrr: keywordMrr },
    byClass,
  };
}

export async function runBench(db, memoryConfigValue, { queries, topK = 8, fetchImpl = globalThis.fetch } = {}) {
  const retrieval = { ...(memoryConfigValue.retrieval ?? {}), topK };
  const embeddingConfig = memoryConfigValue.embedding ?? null;
  const results = [];
  for (const entry of queries) {
    const expect = Array.isArray(entry.expect) ? entry.expect : [entry.expect];
    // 混合路（向量 + FTS，向量不可达时自动降级——via 字段如实标注实际通道）
    const hybrid = await searchHybrid(db, entry.query, retrieval, { projectKey: entry.projectKey ?? undefined }, { fetchImpl, embeddingConfig });
    // 纯关键词路（embedding 关闭）——分通道基线
    const keyword = await searchHybrid(db, entry.query, retrieval, { projectKey: entry.projectKey ?? undefined }, { fetchImpl, embeddingConfig: null });
    results.push({
      class: entry.class ?? null,
      query: entry.query,
      expect,
      hybrid: {
        rank: firstHitRank(hybrid.rows, expect),
        via: hybrid.rows[0]?.via ?? null,
        vectorPath: hybrid.vectorPath ?? null,
        embedding: hybrid.embedding ?? null,
        rows: hybrid.rows.map((row) => ({ id: row.id, title: row.title, score: row.score?.total ?? null })),
      },
      keyword: {
        rank: firstHitRank(keyword.rows, expect),
        rows: keyword.rows.map((row) => ({ id: row.id, title: row.title })),
      },
      note: entry.note ?? null,
    });
  }
  return { results, aggregate: benchAggregate(results) };
}
