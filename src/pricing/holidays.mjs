import { readFileSync } from 'node:fs';

// D65: the calendar carries two independent facts — which days are statutory
// holidays, and which weekend days the State Council turns into work days. A
// calendar that only knows the first one cannot answer the second, so its
// absence is reported instead of being read as "no makeup workdays".
export const HOLIDAY_CALENDAR_SCHEMA = 2;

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

const makeupWorkdays = new Set();
const warnings = [];
const declaredSchema = Number(calendar.schema ?? 1);
if (declaredSchema > HOLIDAY_CALENDAR_SCHEMA) {
  warnings.push(`holiday calendar schema ${declaredSchema} is newer than this build understands (${HOLIDAY_CALENDAR_SCHEMA}); makeup workdays are ignored`);
} else if (declaredSchema < HOLIDAY_CALENDAR_SCHEMA) {
  warnings.push(`holiday calendar schema ${declaredSchema} predates makeup workdays; weekend work days are treated as off-peak`);
}
if (declaredSchema <= HOLIDAY_CALENDAR_SCHEMA) {
  for (const day of calendar.makeupWorkdays ?? []) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
      warnings.push(`makeup workday "${day}" is not a YYYY-MM-DD date`);
      continue;
    }
    if (!years.has(day.slice(0, 4))) {
      warnings.push(`makeup workday ${day} falls outside every covered year`);
      continue;
    }
    if (dates.has(day)) {
      warnings.push(`makeup workday ${day} is also a published holiday; the holiday wins`);
      continue;
    }
    makeupWorkdays.add(day);
  }
}

export const HOLIDAY_CALENDAR_VERSION = calendar.version;
export const HOLIDAY_CALENDAR_TIMEZONE = calendar.timezone;
export const HOLIDAY_CALENDAR_WARNINGS = warnings;

export function holidayStatus(rule, localDate) {
  if (rule?.excludeHolidays === false) {
    return { isHoliday: false, isMakeupWorkday: false, covered: true, version: null };
  }
  const timezone = rule?.timezone ?? HOLIDAY_CALENDAR_TIMEZONE;
  if (!localDate || timezone !== HOLIDAY_CALENDAR_TIMEZONE || !years.has(localDate.slice(0, 4))) {
    return { isHoliday: false, isMakeupWorkday: false, covered: false, version: null };
  }
  const isHoliday = dates.has(localDate);
  return {
    isHoliday,
    isMakeupWorkday: !isHoliday && makeupWorkdays.has(localDate),
    covered: true,
    version: HOLIDAY_CALENDAR_VERSION,
  };
}
