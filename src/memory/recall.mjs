// Recall context assembly: hybrid-search the library, then pack the top
// entries into a prompt-ready block under a token budget. Shared by the MCP
// memory_context tool (M34) and the `lens memory recall` CLI / SessionStart
// hook path.

import { searchHybrid } from './search.mjs';
import { buildMemoryFilter, tagsForRows } from './store.mjs';

// 开场注入语义下的置顶保底上限：接力棒约定每项目一条 pinned relay，加上全局置顶
// 条目，4 条足够；超出部分仍靠检索命中自然进入。
const PINNED_RECALL_LIMIT = 4;

// searchHybrid 的“置顶恒最前”只作用于 RRF 融合池内部——候选池由向量 Top-K 与
// FTS Top-K 组成，置顶条目若对查询既无关键词命中、向量相似度也不足（接力棒正文
// 是“焦点/下一步”流水，对 hook 的标准查询常属此类），根本进不了池子，置顶排序
// 对它形同虚设。开场注入是“续接上一场”语义而非相关性语义，scope 内的置顶活跃
// 条目在此并集补回、恒排最前；MCP memory_search 的纯相关性语义不受影响。
function pinnedRecallRows(db, filters) {
  const filter = buildMemoryFilter({ ...filters, includeArchived: false });
  filter.conditions.push('pinned = 1');
  return tagsForRows(db, db.prepare(
    `SELECT * FROM memory_item WHERE ${filter.conditions.join(' AND ')}
     ORDER BY updated_at DESC LIMIT ${PINNED_RECALL_LIMIT}`,
  ).all(...filter.params));
}

// 接力棒保鲜提示：开场注入在接力棒停更超过阈值（retrieval.relayStaleDays，默认 1 天）
// 时追加一行提醒，防“收尾续写”纪律断链后无人察觉——0.1.80 之前正是“写侧断链 +
// 读侧注入缺失”叠加才长期未被发现。独立于置顶并集的 LIMIT 查询（relay 被挤出注入
// 时提醒反而更要紧）；条目本身不计入 items。
function relayStaleHint(db, filters, { staleDays, now = Date.now() } = {}) {
  const relays = pinnedRecallRows(db, { ...filters, kind: 'relay' });
  if (relays.length === 0) return null;
  const thresholdDays = staleDays ?? 1;
  const stale = relays
    .map((row) => ({ row, ageDays: (now - Date.parse(row.updated_at)) / 86400000 }))
    .filter((entry) => Number.isFinite(entry.ageDays) && entry.ageDays > thresholdDays)
    .sort((a, b) => b.ageDays - a.ageDays);
  if (stale.length === 0) return null;
  const worst = stale[0];
  const days = Math.max(1, Math.floor(worst.ageDays));
  const last = new Date(worst.row.updated_at);
  const pad = (value) => String(value).padStart(2, '0');
  const lastLocal = `${last.getFullYear()}-${pad(last.getMonth() + 1)}-${pad(last.getDate())} ${pad(last.getHours())}:${pad(last.getMinutes())}`;
  const subject = stale.length === 1 ? '接力棒' : `${stale.length} 条接力棒中最旧一条`;
  return `（提醒：${subject}已 ${days} 天未更新（上次更新 ${lastLocal}）；本场收尾若有进展，请用 memory_update 续写接力棒）`;
}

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
  touch = true,
} = {}) {
  const retrieval = memoryConfigValue.retrieval ?? {};
  const budgetTokens = budget ?? retrieval.contextBudget ?? 1500;
  // recall 是会话开场注入语义：项目过滤默认并入全局条目（用户偏好/跨项目事实），
  // 纯项目范围的严格过滤由 memory_search 自行传参控制。
  // M-5（审计 2026-11-22）：limit 走 filters 进 searchHybrid（topK 读 filters.limit），
  // 放在 options 里会被静默忽略——CLI recall 与 MCP memory_context 都还没传，
  // 属潜伏雷，趁接口未暴露先修对。
  const recallFilters = { ...filters, includeGlobals: filters.includeGlobals ?? true };
  if (limit !== null && limit !== undefined) recallFilters.limit = limit;
  const result = await searchHybrid(db, query, retrieval, recallFilters, {
    fetchImpl,
    embeddingConfig,
    touch,
  });

  const lines = [];
  const items = [];
  let used = 0;
  let dropped = 0;
  // 置顶并集：置顶行在前（沿用其检索得分，若无则 via=pinned / score=null），
  // 其余按检索序补后；去重以置顶位为准。
  const byId = new Map(result.rows.map((row) => [row.id, row]));
  const pinnedRows = pinnedRecallRows(db, recallFilters);
  const seen = new Set();
  const merged = [];
  for (const pinned of pinnedRows) {
    merged.push(byId.get(pinned.id) ?? { ...pinned, via: 'pinned', score: null });
    seen.add(pinned.id);
  }
  for (const row of result.rows) {
    if (!seen.has(row.id)) merged.push(row);
  }
  for (const row of merged) {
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

  const staleHint = relayStaleHint(db, recallFilters, { staleDays: retrieval.relayStaleDays });
  if (staleHint) {
    lines.push(staleHint);
    used += estimateTokens(staleHint);
  }

  return {
    context: lines.join('\n'),
    used,
    budget: budgetTokens,
    items,
    dropped,
    pinned: pinnedRows.length,
    embedding: result.embedding,
  };
}
