import { addCreditUnit, creditView } from '../credits.mjs';
import { localHourOf } from '../context.mjs';
import { ratio } from '../stats.mjs';

export function build(ctx) {
  const { db, kind, range, clause, params, creditFilter, config } = ctx;
  const events = db.prepare(`SELECT source, session_id, turn_id, ts_utc, input_tokens, cache_read_tokens, output_tokens, reasoning_tokens,
                total_tokens, credits, credit_unit, token_quality
         FROM usage_event ${clause}`).all(...params);
  const creditEvents = db.prepare(`SELECT source, session_id, turn_id, ts_utc, credits, credit_unit FROM credit_event ${creditFilter.clause}`).all(...creditFilter.params);
  const creditedTurns = new Set(creditEvents.filter((event) => event.turn_id !== null && event.turn_id !== undefined).map((event) => JSON.stringify([event.source, event.session_id, event.turn_id])));
  const buckets = Array.from({ length: 24 }, (_, hour) => ({ hour, requests: 0, input_tokens: 0, cache_read_tokens: 0, output_tokens: 0, reasoning_tokens: 0, total_tokens: 0, credits: 0, credits_by_unit: Object.create(null), estimated_requests: 0 }));
  for (const event of events) {
    const hour = localHourOf(event.ts_utc, config.timezone);
    if (hour === null) continue;
    const bucket = buckets[hour];
    bucket.requests += 1;
    bucket.input_tokens += event.input_tokens ?? 0;
    bucket.cache_read_tokens += event.cache_read_tokens ?? 0;
    bucket.output_tokens += event.output_tokens ?? 0;
    bucket.reasoning_tokens += event.reasoning_tokens ?? 0;
    bucket.total_tokens += event.total_tokens ?? 0;
    if (!event.turn_id || !creditedTurns.has(JSON.stringify([event.source, event.session_id, event.turn_id]))) {
      bucket.credits += event.credits ?? 0;
      addCreditUnit(bucket, event.credits, event.credit_unit);
    }
    if (event.token_quality === 'estimated') bucket.estimated_requests += 1;
  }
  for (const event of creditEvents) {
    const hour = localHourOf(event.ts_utc, config.timezone);
    if (hour !== null) {
      buckets[hour].credits += event.credits ?? 0;
      addCreditUnit(buckets[hour], event.credits, event.credit_unit);
    }
  }
  const totalRequests = buckets.reduce((a, b) => a + b.requests, 0);
  return {
    kind,
    range,
    hourCount: 24,
    rows: buckets.map((row) => ({ ...row, ...creditView(row) })),
    summary: {
      totalRequests,
      estimatedRequests: buckets.reduce((a, b) => a + b.estimated_requests, 0),
      estimatedRatio: ratio(buckets.reduce((a, b) => a + b.estimated_requests, 0), totalRequests),
      crossSourceTokenSum: null,
      note: '跨源 token 不直接加总；估算占比见 estimatedRatio',
    },
  };
}
