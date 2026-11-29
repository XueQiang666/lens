import { ratio, summarize } from '../stats.mjs';

export function build(ctx) {
  const { db, kind, range, clause, params } = ctx;
  const events = db.prepare(`SELECT source, ttft_ms, output_tps, duration_ms, status, cache_read_tokens, input_tokens, token_quality FROM usage_event ${clause}`).all(...params);
  const bySource = new Map();
  for (const row of events) {
    const group = bySource.get(row.source) ?? { source: row.source, ttft: [], tps: [], duration: [], requests: 0, errors: 0, cacheRead: 0, input: 0, estimated: 0 };
    group.requests += 1;
    group.ttft.push(row.ttft_ms);
    group.tps.push(row.output_tps);
    group.duration.push(row.duration_ms);
    if (row.status === 'error') group.errors += 1;
    group.cacheRead += row.cache_read_tokens ?? 0;
    group.input += row.input_tokens ?? 0;
    if (row.token_quality === 'estimated') group.estimated += 1;
    bySource.set(row.source, group);
  }
  const rows = [...bySource.values()].map((group) => ({
    source: group.source,
    requests: group.requests,
    ttft: summarize(group.ttft),
    output_tps: summarize(group.tps),
    duration: summarize(group.duration),
    cache_hit_rate: ratio(group.cacheRead, group.input),
    error_rate: ratio(group.errors, group.requests),
    estimated_ratio: ratio(group.estimated, group.requests),
  })).sort((a, b) => b.requests - a.requests);
  return { kind, range, rows };
}
