import { localDowOf, localHourOf } from '../context.mjs';
import { ratio } from '../stats.mjs';

export function build(ctx) {
  const { db, kind, range, clause, params, config } = ctx;
  const events = db.prepare(`SELECT ts_utc, total_tokens, token_quality FROM usage_event ${clause}`).all(...params);
  const rows = [];
  for (let dow = 0; dow < 7; dow += 1) for (let hour = 0; hour < 24; hour += 1) rows.push({ dow, hour, requests: 0, total_tokens: 0, estimated_requests: 0 });
  for (const event of events) {
    const dow = localDowOf(event.ts_utc, config.timezone);
    const hour = localHourOf(event.ts_utc, config.timezone);
    if (dow === null || hour === null) continue;
    const cell = rows[dow * 24 + hour];
    cell.requests += 1;
    cell.total_tokens += event.total_tokens ?? 0;
    if (event.token_quality === 'estimated') cell.estimated_requests += 1;
  }
  const totalRequests = rows.reduce((a, cell) => a + cell.requests, 0);
  const peak = rows.reduce((a, cell) => (cell.requests > (a ? a.requests : 0) ? cell : a), null);
  return { kind, range, dowCount: 7, hourCount: 24, rows, summary: {
    totalRequests,
    activeCells: rows.filter((cell) => cell.requests > 0).length,
    peak: peak ? { dow: peak.dow, hour: peak.hour, requests: peak.requests } : null,
    estimatedRatio: ratio(rows.reduce((a, cell) => a + cell.estimated_requests, 0), totalRequests),
    crossSourceTokenSum: null,
    note: '跨源 token 不直接加总；估算占比见 estimatedRatio',
  } };
}
