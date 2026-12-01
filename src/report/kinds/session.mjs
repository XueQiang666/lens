import { buildActivityAggregates } from '../activity.mjs';
import { addCreditTotals, flagString } from '../context.mjs';
import { normalizeProjectKey } from '../project-key.mjs';
import { normalizeLimit, ratio } from '../stats.mjs';

export function build(ctx) {
  const { db, kind, range, clause, params, flags, config } = ctx;
  const sessionLimit = normalizeLimit(flagString(flags, 'limit'), 50);
  const usageRows = db.prepare(`SELECT source, session_id,
                COUNT(*) AS requests,
                COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens,
                COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
                COALESCE(SUM(total_tokens), 0) AS total_tokens,
                COALESCE(SUM(credits), 0) AS credits,
                MIN(ts_utc) AS first_ts,
                MAX(ts_utc) AS last_ts,
                COUNT(DISTINCT COALESCE(project_key, project_path)) AS project_count,
                COALESCE(MAX(project_key), MAX(project_path)) AS project_key,
                SUM(CASE WHEN token_quality = 'estimated' THEN 1 ELSE 0 END) AS estimated_requests
         FROM usage_event ${clause}
         GROUP BY source, session_id
         ORDER BY total_tokens DESC`).all(...params);
  const sortRows = (a, b) => b.total_tokens - a.total_tokens || String(a.session_id).localeCompare(String(b.session_id));
  const rows = [...usageRows, ...buildActivityAggregates(db, { flags, config, groupBy: 'session', limit: null })];
  addCreditTotals(db, rows, { flags, config, groupBy: 'source, session_id', keyFields: ['source', 'session_id'], limit: sessionLimit, sort: sortRows });
  const meta = db.prepare('SELECT source, session_id, title, project_key, project_path, agent_role, started_at, updated_at FROM session').all();
  const byKey = new Map(meta.map((row) => [JSON.stringify([row.source, row.session_id]), row]));
  for (const row of rows) {
    const stored = byKey.get(JSON.stringify([row.source, row.session_id])) ?? null;
    row.title = stored?.title ?? null;
    row.agent_role = stored?.agent_role ?? null;
    row.project_key = row.project_key ?? stored?.project_key ?? null;
    row.project_path = row.project_path ?? stored?.project_path ?? null;
    row.project_count ??= 0;
    row.estimated_requests ??= 0;
    const projectName = normalizeProjectKey(row.project_key, row.project_path);
    row.project_key = projectName;
    row.label = row.title || projectName || `${row.source}:${String(row.session_id).slice(0, 10)}`;
    row.estimated_ratio = row.activity_only ? 1 : ratio(row.estimated_requests, row.requests);
    row.duration_ms = row.first_ts && row.last_ts ? Date.parse(row.last_ts) - Date.parse(row.first_ts) : null;
  }
  const totalRequests = rows.reduce((a, row) => a + row.requests, 0);
  return {
    kind,
    range,
    rows,
    summary: {
      totalRequests,
      sessions: rows.length,
      activitySessions: rows.reduce((sum, row) => sum + (row.activity_only ? 1 : 0), 0),
      estimatedRequests: rows.reduce((a, row) => a + row.estimated_requests, 0),
      estimatedRatio: ratio(rows.reduce((a, row) => a + row.estimated_requests, 0), totalRequests),
      crossSourceTokenSum: null,
      note: '跨源 token 不直接加总；估算占比按请求数；豆包工作活动粗估 requests=0、非账单',
    },
  };
}
