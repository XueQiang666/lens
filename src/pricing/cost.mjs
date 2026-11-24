// One cost formula shared by the model cost report (M16) and the project
// attribution matrix (M17): the matrix must not grow its own arithmetic or the
// two views would disagree on the same tokens.
import { parsePeakRule, periodFor, unitPricesFor, bucketCost } from './peak.mjs';

// dow/hour come from SQLite strftime in the configured timezone. Without a
// peak rule (or without a trustworthy offset) everything is a flat rate.
export function costForBucket({ price, bucket, dow = null, hour = null, peakSplit = true }) {
  const rule = parsePeakRule(price);
  const period = rule && peakSplit && dow !== null && hour !== null ? periodFor(rule, dow, hour) : 'flat';
  const prices = unitPricesFor(price, period);
  const { amount, missing } = bucketCost(bucket, prices);
  return { amount, missing, period, prices, rule };
}

// Display-side price shape: base (off-peak / flat) rates plus the peak band, so
// tables can show both without knowing which band the first row fell into.
export function priceDisplay(price, { peakSplit = true } = {}) {
  const rule = parsePeakRule(price);
  const base = unitPricesFor(price, 'flat');
  return {
    currency: price.currency,
    unit: price.unit,
    input: base.base.input,
    output: base.base.output,
    cache_read: base.base.cacheRead ?? null,
    cache_write: base.base.cacheWrite ?? null,
    reasoning: base.reasoning ?? null,
    peak_priced: Boolean(rule) && peakSplit,
    peak: rule ? { peak: rule.peak, offpeak: rule.offpeak, note: rule.note ?? null } : null,
    version: price.version,
    fetched_at: price.fetched_at,
    source_url: price.source_url,
    confidence: price.confidence ?? 'official',
    is_manual: Boolean(price.is_manual),
    source: price.source || null,
    provider: price.provider || null,
    note: price.note ?? null,
  };
}
