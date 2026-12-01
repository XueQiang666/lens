// Six-month calendar: Monday-first columns, one cell per local day. Fixed
// window — it answers "what did the last half year look like" and must not move
// when the filter bar changes, so nothing here reads request flags.
//
// Credits follow the same discipline as the hourly report: a credit_event whose
// (source, session, turn) was already billed through usage_event is skipped, so
// nothing is counted twice. Units are never cross-summed.

import { addCreditUnit, creditView } from '../credits.mjs';
import { localDayKey } from '../../time.mjs';
import { ratio } from '../stats.mjs';
import { calendarGrid, recentMonthsWindow } from '../fixed-window.mjs';

const MONTHS = 6;
const ROWS = 7;

export function build(ctx) {
  const { db, kind, config } = ctx;
  const window = recentMonthsWindow({ timezone: config.timezone, months: MONTHS, now: ctx.now });
  const grid = calendarGrid({ startDay: window.startDay, endDay: window.endDay });
  const inWindow = (day) => day >= window.startDay && day <= window.endDay;

  const cells = new Map();
  for (const day of grid.days) {
    cells.set(day, {
      day,
      in_window: inWindow(day),
      requests: 0,
      input_tokens: 0,
      output_tokens: 0,
      total_tokens: 0,
      credits: 0,
      credits_by_unit: Object.create(null),
      estimated_requests: 0,
    });
  }

  const events = db
    .prepare(`SELECT source, session_id, turn_id, ts_utc, input_tokens, output_tokens, total_tokens, credits, credit_unit, token_quality
              FROM usage_event WHERE ts_utc >= ? AND ts_utc <= ?`)
    .all(window.since, window.until);
  for (const event of events) {
    const cell = cells.get(localDayKey(event.ts_utc, config.timezone));
    if (!cell) continue;
    cell.requests += 1;
    cell.input_tokens += event.input_tokens ?? 0;
    cell.output_tokens += event.output_tokens ?? 0;
    cell.total_tokens += event.total_tokens ?? 0;
    if (event.token_quality === 'estimated') cell.estimated_requests += 1;
    if (event.credits) {
      cell.credits += event.credits;
      addCreditUnit(cell, event.credits, event.credit_unit);
    }
  }

  const creditEvents = db
    .prepare(`SELECT source, session_id, turn_id, ts_utc, credits, credit_unit FROM credit_event WHERE ts_utc >= ? AND ts_utc <= ?`)
    .all(window.since, window.until);
  const billedTurns = new Set(events
    .filter((event) => event.turn_id !== null && event.turn_id !== undefined)
    .map((event) => JSON.stringify([event.source, event.session_id, event.turn_id])));
  for (const event of creditEvents) {
    const cell = cells.get(localDayKey(event.ts_utc, config.timezone));
    if (!cell) continue;
    if (event.turn_id && billedTurns.has(JSON.stringify([event.source, event.session_id, event.turn_id]))) continue;
    cell.credits += event.credits ?? 0;
    addCreditUnit(cell, event.credits, event.credit_unit);
  }

  // Emit row-major (Monday..Sunday), one row per weekday, one entry per column,
  // so the renderer can walk `rows[dow * columns + column]` exactly like the
  // weekday heatmap walks its 7 x 24 grid.
  const rows = [];
  for (let dow = 0; dow < ROWS; dow += 1) {
    for (let column = 0; column < grid.columns; column += 1) {
      const day = grid.days[column * 7 + dow];
      const cell = day ? cells.get(day) : null;
      rows.push(cell ? { ...cell, dow, column, ...creditView(cell) } : { day: null, dow, column, in_window: false, requests: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, credits: 0, credits_by_unit: Object.create(null), estimated_requests: 0 });
    }
  }

  const real = [...cells.values()].filter((cell) => cell.in_window);
  const totalRequests = real.reduce((a, cell) => a + cell.requests, 0);
  const peak = real.reduce((a, cell) => (cell.requests > (a ? a.requests : 0) ? cell : a), null);
  return {
    kind,
    range: { label: 'fixed', since: window.since, until: window.until },
    rowCount: ROWS,
    columns: grid.columns,
    startDay: window.startDay,
    endDay: window.endDay,
    days: grid.days,
    rows,
    summary: {
      since: window.since,
      until: window.until,
      windowDays: real.length,
      windowMonths: MONTHS,
      totalRequests,
      activeDays: real.filter((cell) => cell.requests > 0).length,
      peak: peak ? { day: peak.day, requests: peak.requests } : null,
      estimatedRatio: ratio(real.reduce((a, cell) => a + cell.estimated_requests, 0), totalRequests),
      crossSourceTokenSum: null,
      fixed: true,
      note: '固定最近 6 个月，不随筛选变化；跨源 token 不直接加总；积分按单位分列不折算',
    },
  };
}
