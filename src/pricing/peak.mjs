// Peak/off-peak pricing. DeepSeek publishes two rates by Beijing wall clock:
// weekdays 09:00-12:00 and 14:00-18:00 are peak, everything else is off-peak.
// The split is applied per event hour, not to the daily total, so a range that
// straddles both windows is priced correctly.
const formatterCache = new Map();

function offsetHours(date, timezone) {
  let formatter = formatterCache.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
    formatterCache.set(timezone, formatter);
  }
  const parts = Object.fromEntries(formatter.formatToParts(date).map((part) => [part.type, part.value]));
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour) % 24,
    Number(parts.minute),
    Number(parts.second),
  );
  return Math.round((asUtc - date.getTime()) / 3600000);
}

// SQLite's strftime can only shift by a fixed offset. Asia/Shanghai has no DST,
// so the offset is constant; a DST timezone is reported as unsupported rather
// than silently priced against the wrong hour.
export function timezoneOffsetModifier(timezone = 'Asia/Shanghai') {
  try {
    const winter = offsetHours(new Date('2026-01-15T00:00:00Z'), timezone);
    const summer = offsetHours(new Date('2026-07-15T00:00:00Z'), timezone);
    if (winter !== summer) return null;
    return `${winter >= 0 ? '+' : '-'}${Math.abs(winter)} hours`;
  } catch {
    return null;
  }
}

export function parsePeakRule(row) {
  if (!row?.peak_rule_json) return null;
  try {
    const rule = JSON.parse(row.peak_rule_json);
    if (!rule?.peak || !rule?.offpeak) return null;
    return rule;
  } catch {
    return null;
  }
}

function hourOf(text) {
  const [hour, minute] = String(text).split(':').map(Number);
  return hour + (Number.isFinite(minute) ? minute / 60 : 0);
}

// dow follows SQLite strftime('%w'): 0=Sunday..6=Saturday.
export function periodFor(rule, dow, hour) {
  if (!rule) return 'flat';
  const weekday = rule.weekdays?.includes(Number(dow)) ?? true;
  if (!weekday) return 'offpeak';
  const windows = rule.windows ?? [];
  for (const [start, end] of windows) {
    if (Number(hour) >= hourOf(start) && Number(hour) < hourOf(end)) return 'peak';
  }
  return 'offpeak';
}

export function unitPricesFor(row, period) {
  const rule = parsePeakRule(row);
  if (rule && period !== 'flat') {
    const band = rule[period] ?? rule.offpeak;
    return {
      input: band.input,
      output: band.output,
      cacheRead: band.cacheRead ?? null,
      cacheWrite: band.cacheWrite ?? null,
      reasoning: band.reasoning ?? band.output ?? null,
      base: band,
    };
  }
  return {
    input: row.input_price,
    output: row.output_price,
    cacheRead: row.cache_read_price,
    cacheWrite: row.cache_write_price,
    reasoning: row.reasoning_price ?? row.output_price,
    base: { input: row.input_price, output: row.output_price, cacheRead: row.cache_read_price },
  };
}

// Cost of one token bucket. cache_read and cache_write are SUBSETS of input
// (minimax/dsh fold cacheWrite into input at ingest) and reasoning is a subset
// of output, so the fresh remainders are billed at the base rates and never
// double counted. A subset with no own rate falls back to its parent's rate
// (cacheWrite -> input, reasoning -> output) instead of reporting a missing
// price: the tokens ARE priced, just not differentially.
export function bucketCost({ inputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0, outputTokens = 0, reasoningTokens = 0 }, prices) {
  const input = Number(inputTokens) || 0;
  const cacheRead = Number(cacheReadTokens) || 0;
  const cacheWrite = Number(cacheWriteTokens) || 0;
  const output = Number(outputTokens) || 0;
  const reasoning = Number(reasoningTokens) || 0;
  const freshInput = Math.max(0, input - cacheRead - cacheWrite);
  const freshOutput = Math.max(0, output - reasoning);
  const perMillion = 1e6;
  const missing = [];
  const charge = (tokens, price, label) => {
    if (!tokens) return 0;
    if (!Number.isFinite(price)) {
      missing.push(label);
      return 0;
    }
    return (tokens / perMillion) * Number(price);
  };
  const cacheWriteRate = Number.isFinite(prices.cacheWrite) ? prices.cacheWrite : prices.input;
  const reasoningRate = Number.isFinite(prices.reasoning) ? prices.reasoning : prices.output;
  const amount =
    charge(freshInput, prices.input, 'input') +
    charge(cacheRead, prices.cacheRead, 'cacheRead') +
    charge(cacheWrite, cacheWriteRate, 'cacheWrite') +
    charge(freshOutput, prices.output, 'output') +
    charge(reasoning, reasoningRate, 'reasoning');
  return { amount, missing };
}
