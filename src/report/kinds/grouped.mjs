import { buildActivityAggregates } from '../activity.mjs';
import { addCreditTotals, flagString } from '../context.mjs';
import { ratio } from '../stats.mjs';

const GROUPS = { daily: 'ts_local_day', source: 'source', model: 'model_display, model_raw', agent: 'agent_role' };
const CREDIT_KEYS = { daily: ['ts_local_day'], source: ['source'], model: ['model_display', 'model_raw'], agent: ['agent_role'] };

export function build(ctx) {
  const { db, kind, range, clause, params, flags, config } = ctx;
  const groupBy = GROUPS[kind];
  const limit = Number(flagString(flags, 'limit') ?? 50);
  const usageRows = db.prepare(`SELECT ${groupBy},
              COUNT(*) AS requests,
              COALESCE(SUM(input_tokens), 0) AS input_tokens,
              COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
              COALESCE(SUM(output_tokens), 0) AS output_tokens,
              COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
              COALESCE(SUM(total_tokens), 0) AS total_tokens,
              COALESCE(SUM(credits), 0) AS credits,
              AVG(ttft_ms) AS avg_ttft_ms,
              AVG(duration_ms) AS avg_duration_ms,
              AVG(output_tps) AS avg_output_tps
       FROM usage_event ${clause}
       GROUP BY ${groupBy}
       ORDER BY total_tokens DESC`).all(...params);
  const activityRows = ['daily', 'source', 'agent'].includes(kind) ? buildActivityAggregates(db, { flags, config, groupBy: kind, limit: null }) : [];
  const sortRows = (a, b) => b.total_tokens - a.total_tokens || String(a.source ?? a.ts_local_day ?? a.agent_role ?? '').localeCompare(String(b.source ?? b.ts_local_day ?? b.agent_role ?? ''));
  const rows = [...usageRows, ...activityRows];
  addCreditTotals(db, rows, { flags, config, groupBy, keyFields: CREDIT_KEYS[kind], limit, sort: sortRows });
  let summary = null;
  if (kind === 'source') {
    const qualityBySource = db.prepare(`SELECT source, token_quality, COUNT(*) AS c FROM usage_event ${clause} GROUP BY source, token_quality`).all(...params);
    for (const row of rows) {
      const estimated = qualityBySource.filter((quality) => quality.source === row.source && quality.token_quality === 'estimated').reduce((a, quality) => a + quality.c, 0);
      row.estimated_ratio = row.activity_only ? 1 : ratio(estimated, row.requests);
    }
    const totalRequests = rows.reduce((a, row) => a + row.requests, 0);
    const estimatedRequests = qualityBySource.filter((quality) => quality.token_quality === 'estimated').reduce((a, quality) => a + quality.c, 0);
    summary = {
      totalRequests,
      estimatedRequests,
      estimatedRatio: ratio(estimatedRequests, totalRequests),
      activitySessions: rows.reduce((sum, row) => sum + (row.activity_sessions ?? 0), 0),
      activityRecords: rows.reduce((sum, row) => sum + (row.activity_only ? row.records_total : 0), 0),
      activityReplayTokens: rows.reduce((sum, row) => sum + (row.activity_only ? row.total_tokens : 0), 0),
      crossSourceTokenSum: null,
      note: '跨源 token 不直接加总；估算占比按请求数；豆包工作活动粗估 requests=0、非账单',
    };
  }
  return { kind, range, rows, summary };
}
