const formatterCache = new Map();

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

export function parseRange({ range = 'all', since = null, until = null, timezone = 'Asia/Shanghai' } = {}) {
  const now = new Date();
  if (since || until) {
    return {
      label: 'custom',
      since: since ? parseWall(since, timezone, 'start') : null,
      until: until ? parseWall(until, timezone, 'end') : null,
    };
  }
  if (range === 'today') return { label: 'today', since: startOfLocalDay(now, timezone), until: null };
  if (range === 'all') return { label: 'all', since: null, until: null };
  // Any positive integer Nd: the last N local days (today included), same
  // semantics as the historical 7d/30d enums. recap --days and CLI report
  // both rely on this; an unknown value is an error, never a silent "all".
  const nd = /^(\d+)d$/.exec(range);
  if (nd) {
    const days = Number(nd[1]);
    if (days >= 1) {
      return { label: `${days}d`, since: startOfLocalDay(shiftDays(now, -(days - 1)), timezone), until: null };
    }
  }
  throw new Error(`invalid range: ${range} (expected today|all|Nd with N a positive integer, or since/until)`);
}

// Date-only bounds are wall-clock days in the reporting timezone: a bare
// "2026-11-18" means local midnight (start) or local 23:59:59.999 (end),
// not UTC midnight. Full timestamps keep their own offset.
function parseWall(value, timezone, edge) {
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.exec(value);
  if (dateOnly) {
    const [year, month, day] = value.split('-').map(Number);
    const parts = edge === 'end'
      ? { year, month, day, hour: 23, minute: 59, second: 59, millisecond: 999 }
      : { year, month, day };
    return wallTimeToUtc(parts, timezone);
  }
  const timeNoZone = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.exec(value);
  if (timeNoZone) {
    const [datePart, timePart] = value.split('T');
    const [year, month, day] = datePart.split('-').map(Number);
    const [hour, minute, second] = timePart.split(':').map(Number);
    return wallTimeToUtc({ year, month, day, hour, minute, second: second ?? 0 }, timezone);
  }
  return new Date(value).toISOString();
}

function startOfLocalDay(date, timezone) {
  const day = localDayKey(date.toISOString(), timezone);
  if (!day) return null;
  const parts = day.split('-').map(Number);
  const utcMs = Date.UTC(parts[0], parts[1] - 1, parts[2], 0, 0, 0);
  const offsetMs = localOffsetMs(new Date(utcMs), timezone);
  return new Date(utcMs - offsetMs).toISOString();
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

function shiftDays(date, days) {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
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
