import { readFileSync } from 'node:fs';

const calendar = JSON.parse(readFileSync(new URL('../../pricing/holidays.json', import.meta.url), 'utf8'));
const dates = new Set();
const years = new Set();
for (const range of calendar.ranges) {
  const start = Date.parse(`${range.start}T00:00:00Z`);
  const end = Date.parse(`${range.end}T00:00:00Z`);
  for (let time = start; time <= end; time += 86400000) {
    const day = new Date(time).toISOString().slice(0, 10);
    dates.add(day);
    years.add(day.slice(0, 4));
  }
}

export const HOLIDAY_CALENDAR_VERSION = calendar.version;
export const HOLIDAY_CALENDAR_TIMEZONE = calendar.timezone;

export function holidayStatus(rule, localDate) {
  if (rule?.excludeHolidays === false) return { isHoliday: false, covered: true, version: null };
  const timezone = rule?.timezone ?? HOLIDAY_CALENDAR_TIMEZONE;
  if (!localDate || timezone !== HOLIDAY_CALENDAR_TIMEZONE || !years.has(localDate.slice(0, 4))) {
    return { isHoliday: false, covered: false, version: null };
  }
  return { isHoliday: dates.has(localDate), covered: true, version: HOLIDAY_CALENDAR_VERSION };
}
