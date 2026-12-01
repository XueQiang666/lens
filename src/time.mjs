const formatterCache = new Map();

export const MAX_RANGE_DAYS = 3650;

export class RangeInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RangeInputError';
  }
}

// Largest magnitude `Date` can represent, in ms (±275760-09-13). Anything
// outside makes `new Date(ms).toISOString()` throw a RangeError, which used to
// escape an adapter's per-line loop and stall that source forever (D46).
export const MAX_TIME_MS = 8_640_000_000_000_000;

export function isRepresentableMs(ms) {
  return Number.isFinite(ms) && Math.abs(ms) <= MAX_TIME_MS;
}

// Shared millisecond -> ISO conversion for adapters. Returns null for
// anything the Date range cannot hold so callers can count it as a bad line
// instead of letting a RangeError kill the whole read.
export function toIsoFromMs(ms) {
  return isRepresentableMs(ms) ? new Date(ms).toISOString() : null;
}

export function normalizeEpochMs(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  const integer = Math.trunc(number);
  if (!isRepresentableMs(integer)) return null;
  const magnitude = Math.abs(integer);
  const ms = magnitude >= 1e14 ? integer / 1000 : magnitude >= 1e9 && magnitude < 1e11 ? integer * 1000 : integer;
  return isRepresentableMs(ms) ? Math.trunc(ms) : null;
}

export function localDayKey(iso, timezone = 'Asia/Shanghai') {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  let formatter = formatterCache.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    formatterCache.set(timezone, formatter);
  }
  return formatter.format(date);
}

export function parseRange({ range = 'all', since = null, until = null, timezone = 'Asia/Shanghai', now = null } = {}) {
  try {
    if (since !== null || until !== null) {
      const sinceIso = since === null ? null : parseWall(since, timezone, 'start');
      const untilIso = until === null ? null : parseWall(until, timezone, 'end');
      if (sinceIso && untilIso && Date.parse(sinceIso) > Date.parse(untilIso)) {
        throw new RangeInputError('invalid range: since must not be after until');
      }
      return { label: 'custom', since: sinceIso, until: untilIso };
    }
    const current = now === null ? new Date() : new Date(now);
    if (Number.isNaN(current.getTime())) throw new RangeInputError(`invalid now value: ${String(now)}`);
    if (range === 'today') return { label: 'today', since: startOfLocalDay(current, timezone), until: null };
    if (range === 'all') return { label: 'all', since: null, until: null };
    if (typeof range !== 'string') throw new RangeInputError('invalid range: expected a string');
    const nd = /^([1-9]\d*)d$/.exec(range);
    if (nd) {
      const days = Number(nd[1]);
      if (!Number.isSafeInteger(days) || days > MAX_RANGE_DAYS) {
        throw new RangeInputError(`invalid range: ${range} (Nd must be an integer 1..${MAX_RANGE_DAYS})`);
      }
      return { label: `${days}d`, since: startOfLocalDay(shiftDays(current, -(days - 1), timezone), timezone), until: null };
    }
    throw new RangeInputError(`invalid range: ${range} (expected today|all|Nd with N an integer 1..${MAX_RANGE_DAYS}, or since/until)`);
  } catch (error) {
    if (error instanceof RangeInputError) throw error;
    throw new RangeInputError(`invalid range: ${String(error?.message ?? error)}`);
  }
}

// Date-only bounds are wall-clock days in the reporting timezone: a bare
// "2026-11-18" means local midnight (start) or local 23:59:59.999 (end),
// not UTC midnight. Full timestamps keep their own offset.
function validCalendarDate(year, month, day) {
  if (year < 1000 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function validTime(hour, minute, second) {
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 && second >= 0 && second <= 59;
}

function wallMatches(iso, expected, timezone) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
  const actual = Object.fromEntries(formatter.formatToParts(new Date(iso)).map((part) => [part.type, part.value]));
  return Number(actual.year) === expected.year && Number(actual.month) === expected.month
    && Number(actual.day) === expected.day && Number(actual.hour) === (expected.hour ?? 0)
    && Number(actual.minute) === (expected.minute ?? 0) && Number(actual.second) === (expected.second ?? 0);
}

function parseWall(value, timezone, edge) {
  if (typeof value !== 'string') throw new RangeInputError('invalid range: since/until must be strings');
  const prefix = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!prefix || !validCalendarDate(Number(prefix[1]), Number(prefix[2]), Number(prefix[3]))) {
    throw new RangeInputError(`invalid range: ${value}`);
  }
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.exec(value);
  if (dateOnly) {
    const [year, month, day] = value.split('-').map(Number);
    let iso;
    if (edge === 'end') {
      const next = new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
      iso = new Date(Date.parse(startOfDayKey(next, timezone)) - 1).toISOString();
    } else {
      const parts = { year, month, day };
      iso = startOfDayKey(value, timezone);
      if (!wallMatches(iso, parts, timezone)) throw new RangeInputError(`invalid range: ${value}`);
    }
    if (localDayKey(iso, timezone) !== value) throw new RangeInputError(`invalid range: ${value}`);
    return iso;
  }
  const timeNoZone = /^\d{4}-\d{2}-\d{2}T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (timeNoZone) {
    const [year, month, day] = prefix.slice(1).map(Number);
    const hour = Number(timeNoZone[1]);
    const minute = Number(timeNoZone[2]);
    const second = Number(timeNoZone[3] ?? 0);
    if (!validTime(hour, minute, second)) throw new RangeInputError(`invalid range: ${value}`);
    const parts = { year, month, day, hour, minute, second };
    const iso = wallTimeToUtc(parts, timezone);
    if (!wallMatches(iso, parts, timezone)) throw new RangeInputError(`invalid range: ${value}`);
    return iso;
  }
  const zoned = /^\d{4}-\d{2}-\d{2}T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!zoned || !validTime(Number(zoned[1]), Number(zoned[2]), Number(zoned[3] ?? 0))) {
    throw new RangeInputError(`invalid range: ${value}`);
  }
  if (zoned[4] !== 'Z') {
    const [offsetHour, offsetMinute] = zoned[4].slice(1).split(':').map(Number);
    if (offsetHour > 23 || offsetMinute > 59) throw new RangeInputError(`invalid range: ${value}`);
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new RangeInputError(`invalid range: ${value}`);
  return date.toISOString();
}

function startOfDayKey(day, timezone) {
  const parts = day.split('-').map(Number);
  const wallAsUtc = Date.UTC(parts[0], parts[1] - 1, parts[2], 0, 0, 0);
  let utcMs = wallAsUtc;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const corrected = wallAsUtc - localOffsetMs(new Date(utcMs), timezone);
    // A skipped midnight resolves to the first instant that still belongs to the requested day.
    if (localDayKey(new Date(corrected).toISOString(), timezone) === day) return new Date(corrected).toISOString();
    if (corrected === utcMs) break;
    utcMs = corrected;
  }
  return new Date(utcMs).toISOString();
}

export function startOfLocalDay(date, timezone) {
  const day = localDayKey(date.toISOString(), timezone);
  if (!day) return null;
  return startOfDayKey(day, timezone);
}

function localOffsetMs(date, timezone) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(formatter.formatToParts(date).map((part) => [part.type, part.value]));
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour) % 24,
    Number(parts.minute),
    Number(parts.second),
  );
  return asUtc - date.getTime();
}

function shiftDays(date, days, timezone) {
  // "N local days" is a calendar subtraction, not N x 24h: on a DST fall-back
  // day the fixed-millisecond form lands on the same local day (D149). Noon UTC
  // of the target date is unambiguous in every supported zone.
  const key = localDayKey(date.toISOString(), timezone);
  if (!key) return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
  const [year, month, day] = key.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days, 12));
}

export function wallTimeToUtc(parts, timezone = 'Asia/Shanghai') {
  const ms = parts.millisecond ?? 0;
  const guess = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour ?? 0,
    parts.minute ?? 0,
    parts.second ?? 0,
    ms,
  );
  // The Intl formatter drops milliseconds; compute the offset on the whole
  // second so sub-second inputs round-trip exactly.
  const offset = localOffsetMs(new Date(guess - ms), timezone);
  return new Date(guess - offset).toISOString();
}
