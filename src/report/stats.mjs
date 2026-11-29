// Report statistics computed in JS from the filtered event rows so the same
// numbers can be independently recomputed for verification. Percentiles use
// the nearest-rank method on the sorted finite values.

export function normalizeLimit(value, fallback = 50, max = 1000) {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(1, Math.trunc(number)));
}

export function percentile(values, p) {
  const nums = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const rank = Math.ceil((p / 100) * nums.length);
  return nums[Math.min(Math.max(rank - 1, 0), nums.length - 1)];
}

export function summarize(values) {
  const nums = values.filter((v) => Number.isFinite(v));
  if (nums.length === 0) return { count: 0, avg: null, p50: null, p90: null };
  const avg = nums.reduce((a, b) => a + b, 0) / nums.length;
  return { count: nums.length, avg, p50: percentile(nums, 50), p90: percentile(nums, 90) };
}

export function ratio(numerator, denominator) {
  if (!Number.isFinite(denominator) || denominator === 0) return null;
  return numerator / denominator;
}

export function weekStart(localDay) {
  // localDay is YYYY-MM-DD in the reporting timezone; return the Monday date.
  const [y, m, d] = localDay.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  const dow = (date.getUTCDay() + 6) % 7; // Monday = 0
  date.setUTCDate(date.getUTCDate() - dow);
  return date.toISOString().slice(0, 10);
}

export function monthKey(localDay) {
  return localDay.slice(0, 7);
}
