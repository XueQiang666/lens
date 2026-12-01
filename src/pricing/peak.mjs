// Peak/off-peak pricing. DeepSeek publishes two rates by Beijing wall clock:
// weekdays 09:00-12:00 and 14:00-18:00 are peak, everything else is off-peak.
// The split is applied per event hour, not to the daily total, so a range that
// straddles both windows is priced correctly.
const peakFormatterCache = new Map();
const DOW_INDEX = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export function peakContext(iso, timezone = 'Asia/Shanghai') {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) throw new Error('invalid peak timestamp');
  let formatter = peakFormatterCache.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone,
      year: 'numeric', month: '2-digit', day: '2-digit',
      weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
    });
    peakFormatterCache.set(timezone, formatter);
  }
  const parts = Object.fromEntries(formatter.formatToParts(date).map((part) => [part.type, part.value]));
  const localDate = `${parts.year}-${parts.month}-${parts.day}`;
  return {
    date: localDate,
    dow: DOW_INDEX[parts.weekday],
    hour: Number(parts.hour) % 24 + Number(parts.minute) / 60,
  };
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
// D65: a State Council makeup workday is a work day even when it falls on a
// weekend, so it has to win over the weekday list — otherwise the Saturday
// before a long holiday is billed at the off-peak band.
export function periodFor(rule, dow, hour, { makeupWorkday = false } = {}) {
  if (!rule) return 'flat';
  const weekday = makeupWorkday || (rule.weekdays?.includes(Number(dow)) ?? true);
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
  // Subsets can exceed their parent after a bad adapter or manual import. Clamp
  // what is billed to the parent and report the violation; silently clamping the
  // fresh remainder alone still charged more tokens than the request contained (D146).
  const invalidSubsets = [];
  const billedCacheRead = Math.min(cacheRead, input);
  if (billedCacheRead !== cacheRead) invalidSubsets.push('cacheRead');
  const billedCacheWrite = Math.min(cacheWrite, Math.max(0, input - billedCacheRead));
  if (billedCacheWrite !== cacheWrite) invalidSubsets.push('cacheWrite');
  const billedReasoning = Math.min(reasoning, output);
  if (billedReasoning !== reasoning) invalidSubsets.push('reasoning');
  const freshInput = Math.max(0, input - billedCacheRead - billedCacheWrite);
  const freshOutput = Math.max(0, output - billedReasoning);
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
  const cacheReadRate = Number.isFinite(prices.cacheRead) ? prices.cacheRead : prices.input;
  const cacheWriteRate = Number.isFinite(prices.cacheWrite) ? prices.cacheWrite : prices.input;
  const reasoningRate = Number.isFinite(prices.reasoning) ? prices.reasoning : prices.output;
  const amount =
    charge(freshInput, prices.input, 'input') +
    charge(billedCacheRead, cacheReadRate, 'cacheRead') +
    charge(billedCacheWrite, cacheWriteRate, 'cacheWrite') +
    charge(freshOutput, prices.output, 'output') +
    charge(billedReasoning, reasoningRate, 'reasoning');
  return { amount, missing, invalidSubsets };
}
