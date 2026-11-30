import { recentIngestRuns } from '../../store/state.mjs';
import { addCreditTotals } from '../context.mjs';

export function build(ctx) {
  const { db, kind, range, clause, params, flags, config } = ctx;
  const perSource = db.prepare(`SELECT source,
                COUNT(*) AS requests,
                COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens,
                COALESCE(SUM(total_tokens), 0) AS total_tokens,
                COALESCE(SUM(credits), 0) AS credits,
                MIN(ts_utc) AS first_ts,
                MAX(ts_utc) AS last_ts
         FROM usage_event ${clause}
         GROUP BY source
         ORDER BY requests DESC`).all(...params);
  addCreditTotals(db, perSource, { flags, config, groupBy: 'source', keyFields: ['source'] });
  const quality = db.prepare(`SELECT source, token_quality, timing_quality, COUNT(*) AS requests
         FROM usage_event ${clause}
         GROUP BY source, token_quality, timing_quality`).all(...params);
  return {
    kind,
    range,
    perSource,
    quality,
    calibration: db.prepare('SELECT * FROM calibration ORDER BY model_raw, direction').all(),
    estimatedModels: db.prepare(`SELECT model_raw, COUNT(*) AS requests
           FROM usage_event ${clause ? `${clause} AND` : 'WHERE'} token_quality = 'estimated'
           GROUP BY model_raw ORDER BY requests DESC`).all(...params),
    recentIngestRuns: recentIngestRuns(db, { limit: 5 }),
    sourceStates: db.prepare('SELECT * FROM source_state ORDER BY source').all(),
    coverage: db.prepare('SELECT source, coverage_json FROM source_state WHERE coverage_json IS NOT NULL ORDER BY source').all().map((row) => {
      try { return { source: row.source, ...JSON.parse(row.coverage_json) }; } catch { return { source: row.source }; }
    }),
  };
}
