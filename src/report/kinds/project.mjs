import { addCreditUnit, creditView, mergeCreditUnits } from '../credits.mjs';
import { flagString } from '../context.mjs';
import { normalizeProjectKey, shortNameMerges } from '../project-key.mjs';
import { normalizeLimit, ratio } from '../stats.mjs';

export function build(ctx) {
  const { db, kind, range, clause, params, creditFilter, flags } = ctx;
  const raw = [
    ...db.prepare(`SELECT source, project_key, project_path,
                COUNT(*) AS requests,
                COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens,
                COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
                COALESCE(SUM(total_tokens), 0) AS total_tokens,
                COALESCE(SUM(credits), 0) AS credits,
                MIN(ts_utc) AS first_ts,
                MAX(ts_utc) AS last_ts,
                json_group_array(DISTINCT session_id) AS session_ids,
                SUM(CASE WHEN token_quality = 'estimated' THEN 1 ELSE 0 END) AS estimated_requests
         FROM usage_event ${clause}
         GROUP BY source, project_key, project_path`).all(...params),
    ...db.prepare(`SELECT source, project_key, project_path,
                0 AS requests, 0 AS input_tokens, 0 AS cache_read_tokens, 0 AS output_tokens,
                0 AS reasoning_tokens, 0 AS total_tokens, COALESCE(SUM(credits), 0) AS credits,
                MIN(ts_utc) AS first_ts, MAX(ts_utc) AS last_ts, '[]' AS session_ids, 0 AS estimated_requests
         FROM credit_event ${creditFilter.clause}
         GROUP BY source, project_key, project_path`).all(...creditFilter.params),
  ];
  const unitRows = [
    ...db.prepare(`SELECT source, project_key, project_path, COALESCE(credit_unit, '') AS credit_unit, COALESCE(SUM(credits), 0) AS credits
                     FROM usage_event ${clause} GROUP BY source, project_key, project_path, credit_unit`).all(...params),
    ...db.prepare(`SELECT source, project_key, project_path, COALESCE(credit_unit, '') AS credit_unit, COALESCE(SUM(credits), 0) AS credits
                     FROM credit_event ${creditFilter.clause} GROUP BY source, project_key, project_path, credit_unit`).all(...creditFilter.params),
  ];
  const unitsByRaw = new Map();
  for (const row of unitRows) {
    const key = normalizeProjectKey(row.project_key, row.project_path) ?? '(未归属)';
    const target = unitsByRaw.get(key) ?? { credits_by_unit: Object.create(null) };
    addCreditUnit(target, row.credits, row.credit_unit);
    unitsByRaw.set(key, target);
  }
  const merged = new Map();
  for (const row of raw) {
    const key = normalizeProjectKey(row.project_key, row.project_path) ?? '(未归属)';
    const acc = merged.get(key) ?? { project_key: key, requests: 0, input_tokens: 0, cache_read_tokens: 0, output_tokens: 0, reasoning_tokens: 0, total_tokens: 0, credits: 0, credits_by_unit: Object.create(null), estimated_requests: 0, sessionIds: new Set(), first_ts: null, last_ts: null, sources: new Set(), paths: [] };
    acc.requests += row.requests;
    acc.input_tokens += row.input_tokens;
    acc.cache_read_tokens += row.cache_read_tokens;
    acc.output_tokens += row.output_tokens;
    acc.reasoning_tokens += row.reasoning_tokens;
    acc.total_tokens += row.total_tokens;
    acc.credits += row.credits;
    acc.estimated_requests += row.estimated_requests;
    for (const id of row.session_ids ? JSON.parse(row.session_ids) : []) if (id !== null && id !== undefined) acc.sessionIds.add(id);
    acc.sources.add(row.source);
    if (row.project_path && !acc.paths.includes(row.project_path)) acc.paths.push(row.project_path);
    if (row.first_ts && (!acc.first_ts || row.first_ts < acc.first_ts)) acc.first_ts = row.first_ts;
    if (row.last_ts && (!acc.last_ts || row.last_ts > acc.last_ts)) acc.last_ts = row.last_ts;
    merged.set(key, acc);
  }
  for (const [key, acc] of merged) mergeCreditUnits(acc, unitsByRaw.get(key));
  const shortToFull = shortNameMerges(merged.keys());
  for (const [shortName, fullKey] of shortToFull) {
    if (!merged.has(shortName)) continue;
    const from = merged.get(shortName);
    const to = merged.get(fullKey);
    to.requests += from.requests;
    to.input_tokens += from.input_tokens;
    to.cache_read_tokens += from.cache_read_tokens;
    to.output_tokens += from.output_tokens;
    to.reasoning_tokens += from.reasoning_tokens;
    to.total_tokens += from.total_tokens;
    to.credits += from.credits;
    mergeCreditUnits(to, from);
    to.estimated_requests += from.estimated_requests;
    for (const id of from.sessionIds) to.sessionIds.add(id);
    for (const source of from.sources) to.sources.add(source);
    for (const path of from.paths) if (!to.paths.includes(path)) to.paths.push(path);
    if (from.first_ts && (!to.first_ts || from.first_ts < to.first_ts)) to.first_ts = from.first_ts;
    if (from.last_ts && (!to.last_ts || from.last_ts > to.last_ts)) to.last_ts = from.last_ts;
    merged.delete(shortName);
  }
  const stored = db.prepare('SELECT key, path, display_name FROM project').all();
  const byKey = new Map(stored.map((row) => [normalizeProjectKey(row.key, row.path) ?? row.key, row]));
  const limit = normalizeLimit(flagString(flags, 'limit'), 50);
  const rows = [...merged.values()].sort((a, b) => b.total_tokens - a.total_tokens).slice(0, limit).map((acc) => {
    const project = byKey.get(acc.project_key) ?? null;
    return {
      project_key: acc.project_key,
      display_name: project?.display_name || acc.paths[0] || project?.path || acc.project_key,
      path: acc.paths[0] ?? project?.path ?? null,
      requests: acc.requests,
      input_tokens: acc.input_tokens,
      cache_read_tokens: acc.cache_read_tokens,
      output_tokens: acc.output_tokens,
      reasoning_tokens: acc.reasoning_tokens,
      total_tokens: acc.total_tokens,
      credits: acc.credits,
      credits_by_unit: acc.credits_by_unit,
      sources: acc.sources.size,
      sessions: acc.sessionIds.size,
      first_ts: acc.first_ts,
      last_ts: acc.last_ts,
      unassigned: acc.project_key === '(未归属)',
      estimated_ratio: ratio(acc.estimated_requests, acc.requests),
      ...creditView(acc),
    };
  });
  const totalRequests = rows.reduce((a, row) => a + row.requests, 0);
  return { kind, range, rows, summary: {
    totalRequests,
    projects: rows.filter((row) => !row.unassigned).length,
    unassignedRequests: rows.filter((row) => row.unassigned).reduce((sum, row) => sum + row.requests, 0),
    estimatedRatio: ratio(rows.reduce((a, row) => a + row.estimated_requests, 0), totalRequests),
    crossSourceTokenSum: null,
    note: '跨源 token 不直接加总；估算占比见 estimatedRatio',
  } };
}
