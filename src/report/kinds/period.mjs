import { buildActivityAggregates } from '../activity.mjs';
import { addCreditUnit, creditView } from '../credits.mjs';
import { monthKey, weekStart } from '../stats.mjs';

export function build(ctx) {
  const { db, kind, range, clause, params, creditFilter, flags, config } = ctx;
  const daily = db.prepare(`SELECT ts_local_day,
                COUNT(*) AS requests,
                COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens,
                COALESCE(SUM(total_tokens), 0) AS total_tokens,
                COALESCE(SUM(credits), 0) AS credits,
                COALESCE(credit_unit, '') AS credit_unit
         FROM usage_event ${clause}
         GROUP BY ts_local_day, credit_unit`).all(...params);
  const activityDaily = buildActivityAggregates(db, { flags, config, groupBy: 'daily', limit: 1000 });
  const creditDaily = db.prepare(`SELECT ts_local_day, 0 AS requests, 0 AS input_tokens, 0 AS output_tokens,
                0 AS total_tokens, COALESCE(SUM(credits), 0) AS credits, COALESCE(credit_unit, '') AS credit_unit
         FROM credit_event ${creditFilter.clause} GROUP BY ts_local_day, credit_unit`).all(...creditFilter.params);
  const buckets = new Map();
  for (const day of [...daily, ...activityDaily, ...creditDaily]) {
    const key = day.ts_local_day
      ? (kind === 'weekly' ? weekStart(day.ts_local_day) : monthKey(day.ts_local_day))
      : 'unknown';
    const bucket = buckets.get(key) ?? { period: key, requests: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, credits: 0, credits_by_unit: Object.create(null), activity_sessions: 0, activity_only: false, records_total: 0 };
    if (day.activity_only) {
      bucket.activity_only = true;
      bucket.activity_sessions += day.activity_sessions ?? 0;
      bucket.records_total += day.records_total ?? 0;
    } else if (day.requests > 0 || day.total_tokens > 0) {
      bucket.activity_only = false;
    }
    bucket.requests += day.requests;
    bucket.input_tokens += day.input_tokens;
    bucket.output_tokens += day.output_tokens;
    bucket.total_tokens += day.total_tokens;
    bucket.credits += day.credits;
    addCreditUnit(bucket, day.credits, day.credit_unit);
    buckets.set(key, bucket);
  }
  const rows = [...buckets.values()].sort((a, b) => a.period.localeCompare(b.period)).map((row) => ({ ...row, ...creditView(row) }));
  return { kind, range, rows };
}
