// Recall context assembly: hybrid-search the library, then pack the top
// entries into a prompt-ready block under a token budget. Shared by the MCP
// memory_context tool (M34) and the `lens memory recall` CLI / SessionStart
// hook path.

import { searchHybrid } from './search.mjs';

// Cheap, calibration-free estimate: CJK-heavy text runs roughly one token per
// character, latin prose closer to one per four; 0.6 per char sits between
// the two without pulling in a tokenizer.
export function estimateTokens(text) {
  return Math.ceil(String(text ?? '').length * 0.6);
}

export async function buildRecallContext(db, query, memoryConfigValue, {
  budget = null,
  filters = {},
  limit = null,
} = {}, {
  fetchImpl = globalThis.fetch,
  embeddingConfig = memoryConfigValue.embedding,
} = {}) {
  const retrieval = memoryConfigValue.retrieval ?? {};
  const budgetTokens = budget ?? retrieval.contextBudget ?? 1500;
  // recall 是会话开场注入语义：项目过滤默认并入全局条目（用户偏好/跨项目事实），
  // 纯项目范围的严格过滤由 memory_search 自行传参控制。
  const recallFilters = { ...filters, includeGlobals: filters.includeGlobals ?? true };
  const result = await searchHybrid(db, query, retrieval, recallFilters, {
    limit: limit ?? retrieval.topK ?? 8,
    fetchImpl,
    embeddingConfig,
  });

  const lines = [];
  const items = [];
  let used = 0;
  let dropped = 0;
  for (const row of result.rows) {
    const tags = Array.isArray(row.tags) ? row.tags : [];
    const block = `- ${row.title}${tags.length ? ` [${tags.join(', ')}]` : ''}\n${row.body}`;
    const tokens = estimateTokens(block);
    if (used + tokens > budgetTokens) {
      dropped += 1;
      continue;
    }
    lines.push(block);
    used += tokens;
    items.push({ id: row.id, title: row.title, tokens, score: row.score?.total ?? null });
  }

  return {
    context: lines.join('\n'),
    used,
    budget: budgetTokens,
    items,
    dropped,
    embedding: result.embedding,
  };
}
