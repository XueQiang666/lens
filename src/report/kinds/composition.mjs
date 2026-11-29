import { buildActivityAggregates } from '../activity.mjs';
import { ratio } from '../stats.mjs';

export function build(ctx) {
  const { db, kind, range, clause, params, flags, config } = ctx;
  const select = `SELECT COUNT(*) AS requests,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
        COALESCE(SUM(total_tokens), 0) AS total_tokens`;
  const decorate = (row) => ({ ...row, fresh_input_tokens: Math.max(0, (row.input_tokens ?? 0) - (row.cache_read_tokens ?? 0)), cache_hit_rate: ratio(row.cache_read_tokens ?? 0, row.input_tokens ?? 0), reasoning_ratio: ratio(row.reasoning_tokens ?? 0, row.output_tokens ?? 0) });
  const bySource = [
    ...db.prepare(`${select}, source FROM usage_event ${clause} GROUP BY source ORDER BY total_tokens DESC`).all(...params).map(decorate),
    ...buildActivityAggregates(db, { flags, config, groupBy: 'source', limit: 100 }).map(decorate),
  ].sort((a, b) => b.total_tokens - a.total_tokens);
  const byModel = db.prepare(`${select}, model_display, model_raw FROM usage_event ${clause} GROUP BY model_display, model_raw ORDER BY total_tokens DESC LIMIT 12`).all(...params).map(decorate);
  return { kind, range, bySource, byModel, summary: {
    sources: bySource.length,
    models: byModel.length,
    cacheReadTotal: bySource.reduce((a, row) => a + row.cache_read_tokens, 0),
    reasoningTotal: bySource.reduce((a, row) => a + row.reasoning_tokens, 0),
    crossSourceTokenSum: null,
    note: '缓存读计入输入，推理计入输出；跨源 token 不直接加总',
  } };
}
