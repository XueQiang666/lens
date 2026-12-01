// Fixed reporting windows: "the last N local days" and "the last N calendar
// months". These panels exist precisely because they do NOT follow the filter
// bar, so the window is computed here from the clock and the configured
// timezone only — never from request flags.
//
// Day bounds are local wall-clock days (00:00:00 through 23:59:59.999), which
// is what `parseRange` already means for a bare `YYYY-MM-DD`.

import { localDayKey, parseRange } from '../time.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;

export function shiftDayKey(day, delta) {
  const [year, month, date] = day.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, date + delta)).toISOString().slice(0, 10);
}

export function dayKeysBetween(firstDay, lastDay) {
  const keys = [];
  for (let day = firstDay; day <= lastDay; day = shiftDayKey(day, 1)) keys.push(day);
  return keys;
}

function startOfDayIso(day, timezone) {
  return parseRange({ since: day, timezone }).since;
}

// `days` local days ending today: index 0 is the oldest, the last one is today.
export function recentDaysWindow({ now = new Date(), timezone, days }) {
  const until = now.toISOString();
  const todayKey = localDayKey(until, timezone);
  if (!todayKey) throw new Error(`invalid timezone: ${timezone}`);
  const startDay = shiftDayKey(todayKey, -(days - 1));
  return {
    since: startOfDayIso(startDay, timezone),
    until,
    startDay,
    endDay: todayKey,
    dayKeys: dayKeysBetween(startDay, todayKey),
  };
}

// `months` calendar months including the current one, starting on the 1st.
export function recentMonthsWindow({ now = new Date(), timezone, months }) {
  const until = now.toISOString();
  const todayKey = localDayKey(until, timezone);
  if (!todayKey) throw new Error(`invalid timezone: ${timezone}`);
  const [year, month] = todayKey.split('-').map(Number);
  const monthIndex = year * 12 + (month - 1) - (months - 1);
  const startDay = `${String(Math.floor(monthIndex / 12)).padStart(4, '0')}-${String((monthIndex % 12) + 1).padStart(2, '0')}-01`;
  return {
    since: startOfDayIso(startDay, timezone),
    until,
    startDay,
    endDay: todayKey,
  };
}

// Monday-first column grid covering [startDay, endDay]: the first column is the
// week containing startDay, the last is the week containing endDay. Cells before
// startDay or after endDay are padding, so the caller can mark them as
// placeholders instead of pretending those days had no usage.
export function calendarGrid({ startDay, endDay }) {
  const firstColumn = weekStartDay(startDay);
  const lastColumnEnd = shiftDayKey(weekStartDay(endDay), 6);
  const days = dayKeysBetween(firstColumn, lastColumnEnd);
  const columns = Math.ceil(days.length / 7);
  return { firstColumn, lastColumnEnd, columns, days };
}

export function weekStartDay(day) {
  const [year, month, date] = day.split('-').map(Number);
  const value = new Date(Date.UTC(year, month - 1, date));
  const dow = (value.getUTCDay() + 6) % 7; // Monday = 0
  return new Date(value.getTime() - dow * DAY_MS).toISOString().slice(0, 10);
}
