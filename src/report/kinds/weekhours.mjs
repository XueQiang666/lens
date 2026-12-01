// "Last 7 days x 24 hours" — a fixed window, deliberately independent of the
// filter bar. The overview used to show weekday x hour, which collapses every
// Monday into one row; this answers "what did the last seven days look like,
// day by day".
//
// Each day is a local wall-clock day (00:00:00–23:59:59.999) so a 23:30 event
// stays on its own day instead of drifting with the UTC offset.

import { localHourOf } from '../context.mjs';
import { localDayKey } from '../../time.mjs';
import { ratio } from '../stats.mjs';
import { recentDaysWindow } from '../fixed-window.mjs';

const DAYS = 7;
const HOURS = 24;

export function build(ctx) {
  const { db, kind, config } = ctx;
  const window = recentDaysWindow({ timezone: config.timezone, days: DAYS, now: ctx.now });
  const dayIndex = new Map(window.dayKeys.map((day, index) => [day, index]));
  const rows = [];
  for (let index = 0; index < window.dayKeys.length; index += 1) {
    for (let hour = 0; hour < HOURS; hour += 1) {
      rows.push({ day: window.dayKeys[index], hour, requests: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, estimated_requests: 0 });
    }
  }
  const events = db
    .prepare(`SELECT ts_utc, input_tokens, output_tokens, total_tokens, token_quality
              FROM usage_event WHERE ts_utc >= ? AND ts_utc <= ?`)
    .all(window.since, window.until);
  for (const event of events) {
    const day = localDayKey(event.ts_utc, config.timezone);
    const index = dayIndex.get(day);
    const hour = localHourOf(event.ts_utc, config.timezone);
    if (index === undefined || hour === null) continue;
    const cell = rows[index * HOURS + hour];
    cell.requests += 1;
    cell.input_tokens += event.input_tokens ?? 0;
    cell.output_tokens += event.output_tokens ?? 0;
    cell.total_tokens += event.total_tokens ?? 0;
    if (event.token_quality === 'estimated') cell.estimated_requests += 1;
  }
  const totalRequests = rows.reduce((a, cell) => a + cell.requests, 0);
  const peak = rows.reduce((a, cell) => (cell.requests > (a ? a.requests : 0) ? cell : a), null);
  return {
    kind,
    range: { label: 'fixed', since: window.since, until: window.until },
    dayCount: window.dayKeys.length,
    hourCount: HOURS,
    days: window.dayKeys,
    rows,
    summary: {
      since: window.since,
      until: window.until,
      windowDays: window.dayKeys.length,
      totalRequests,
      activeCells: rows.filter((cell) => cell.requests > 0).length,
      peak: peak ? { day: peak.day, hour: peak.hour, requests: peak.requests } : null,
      estimatedRatio: ratio(rows.reduce((a, cell) => a + cell.estimated_requests, 0), totalRequests),
      crossSourceTokenSum: null,
      fixed: true,
      note: '固定最近 7 天，不随筛选变化；跨源 token 不直接加总',
    },
  };
}
