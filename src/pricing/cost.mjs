// One cost formula shared by the model cost report (M16) and the project
// attribution matrix (M17): the matrix must not grow its own arithmetic or the
// two views would disagree on the same tokens.
import { parsePeakRule, periodFor, unitPricesFor, bucketCost, peakContext } from './peak.mjs';
import { holidayStatus } from './holidays.mjs';

// The UTC day/hour/minute bucket is interpreted in each price rule's own
// timezone. Holiday calendars are applied only when their coverage is known.
export function costForBucket({ price, bucket, timestamp = null, dow = null, hour = null, peakSplit = true }) {
  const rule = parsePeakRule(price);
  let context = { date: null, dow, hour };
  let timezoneSupported = true;
  if (rule && timestamp) {
    try {
      context = peakContext(timestamp, rule.timezone ?? 'Asia/Shanghai');
    } catch {
      timezoneSupported = false;
    }
  }
  const holiday = rule ? holidayStatus(rule, context.date) : { isHoliday: false, isMakeupWorkday: false, covered: true, version: null };
  // D64: an uncovered date (unknown year, or a rule in a timezone the calendar
  // cannot describe) must not be guessed into a peak or off-peak band. Without
  // the holiday calendar we cannot tell a statutory holiday from a work day, so
  // the row is priced at the flat base rate and the gap is reported instead.
  const canSplit = Boolean(rule && peakSplit && timezoneSupported && holiday.covered && context.dow !== null && context.hour !== null);
  const period = canSplit
    ? (holiday.isHoliday ? 'offpeak' : periodFor(rule, context.dow, context.hour, { makeupWorkday: holiday.isMakeupWorkday }))
    : 'flat';
  const prices = unitPricesFor(price, period);
  const { amount, missing, invalidSubsets } = bucketCost(bucket, prices);
  return {
    amount,
    missing,
    invalidSubsets,
    period,
    prices,
    rule,
    peakContext: {
      timezone: rule?.timezone ?? 'Asia/Shanghai',
      date: context.date,
      dow: context.dow,
      hour: context.hour,
      timezoneSupported,
      calendarCovered: holiday.covered,
      calendarVersion: holiday.version,
      isHoliday: holiday.isHoliday,
      isMakeupWorkday: holiday.isMakeupWorkday,
    },
  };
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
    peak_priced: Boolean(rule),
    peak: rule ? { peak: rule.peak, offpeak: rule.offpeak, timezone: rule.timezone ?? 'Asia/Shanghai', excludeHolidays: rule.excludeHolidays !== false, note: rule.note ?? null } : null,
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
