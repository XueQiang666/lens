// Billing report: monthly and yearly bills plus a current-month projection.
// Same pricing caliber as the cost report (逐请求按价目表估、真实积分单列、
// 未定价 token 不参与金额合计、模型别名同一套折叠), just folded by local
// calendar month instead of per-model rows. The projection is deliberately a
// pair of explainable run-rates, not a fitted model:
//   按当月节奏 = 当月至今日均 × 当月天数
//   按上月节奏 = 上月同期日均 × 当月天数
// `now` is injectable so tests pin the calendar day.
import { effectivePrices, buildPriceIndex, resolvePrice } from '../pricing/store.mjs';
import { timezoneOffsetModifier } from '../pricing/peak.mjs';
import { costForBucket } from '../pricing/cost.mjs';
import { localDayKey } from '../time.mjs';
import { canonicalModelName, modelAliasMap } from './model-alias.mjs';

function round4(value) {
  return Math.round(value * 10000) / 10000;
}

// GROUP BY month x model x source x dow x hour keeps peak/off-peak pricing
// exact per bucket (same shape as cost.mjs, plus the month column).
const BILLING_GROUP_SELECT = `SELECT substr(ts_local_day, 1, 7) AS month,
              COALESCE(model_display, model_raw, '(未知)') AS model_name,
              model_raw,
              model_display,
              source,
              COALESCE(credit_unit, '') AS credit_unit,
              CAST(strftime('%w', ts_utc, ?) AS INTEGER) AS dow,
              CAST(strftime('%H', ts_utc, ?) AS INTEGER) AS hour,
              COUNT(*) AS requests,
              COALESCE(SUM(input_tokens), 0) AS input_tokens,
              COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
              COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
              COALESCE(SUM(output_tokens), 0) AS output_tokens,
              COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
              COALESCE(SUM(total_tokens), 0) AS total_tokens,
              COALESCE(SUM(credits), 0) AS credits`;

function blankMonth(month) {
  return {
    month,
    requests: 0,
    input_tokens: 0,
    output_tokens: 0,
    total_tokens: 0,
    credits: 0,
    estimated_amount: 0,
    official_amount: 0,
    assumed_amount: 0,
    priced_tokens: 0,
  };
}

function daysInMonthKey(monthKey) {
  const [year, month] = monthKey.split('-').map(Number);
  return new Date(year, month, 0).getDate();
}

function previousMonthKey(monthKey) {
  const [year, month] = monthKey.split('-').map(Number);
  return month === 1 ? `${year - 1}-12` : `${year}-${String(month - 1).padStart(2, '0')}`;
}

export function buildBillingReport(db, { clause, params, range, config, flags = {}, now = null }) {
  const priceRows = effectivePrices(db);
  const index = buildPriceIndex(priceRows);
  const offsetModifier = timezoneOffsetModifier(config.timezone ?? 'Asia/Shanghai');
  const modifier = offsetModifier ?? '+0 hours';
  const aliases = modelAliasMap(config);
  const currencies = new Set();

  // Price one grouped bucket and fold it into a month accumulator. Price
  // resolution keeps raw precedence over the alias canonical (hard evidence
  // first), exactly like the cost report.
  const priceInto = (target, group) => {
    const canonical = aliases.size
      ? canonicalModelName(aliases, { modelDisplay: group.model_display, modelRaw: group.model_raw, fallback: null })
      : null;
    const price = resolvePrice(index, { modelRaw: group.model_raw, modelDisplay: canonical ?? group.model_display });
    target.requests += Number(group.requests) || 0;
    target.total_tokens += Number(group.total_tokens) || 0;
    target.input_tokens += Number(group.input_tokens) || 0;
    target.output_tokens += Number(group.output_tokens) || 0;
    target.credits += Number(group.credits) || 0;
    if (!price) return;
    currencies.add(price.currency);
    const cost = costForBucket({
      price,
      bucket: {
        inputTokens: group.input_tokens,
        cacheReadTokens: group.cache_read_tokens,
        cacheWriteTokens: group.cache_write_tokens,
        outputTokens: group.output_tokens,
        reasoningTokens: group.reasoning_tokens,
      },
      dow: group.dow,
      hour: group.hour,
      peakSplit: Boolean(offsetModifier),
    });
    target.priced_tokens += Number(group.total_tokens) || 0;
    target.estimated_amount += cost.amount;
    if ((price.confidence ?? 'official') === 'official') target.official_amount += cost.amount;
    else target.assumed_amount += cost.amount;
  };

  const months = new Map();
  const groups = db
    .prepare(`${BILLING_GROUP_SELECT} FROM usage_event ${clause} GROUP BY 1, 2, 3, 4, 5, 6, 7, 8`)
    .all(modifier, modifier, ...params);
  for (const group of groups) {
    if (!group.month) continue;
    priceInto(months.get(group.month) ?? months.set(group.month, blankMonth(group.month)).get(group.month), group);
  }

  // 上月同期 (days 1..today of the previous month) for the fair daily-rate
  // comparison: one extra grouped query with the month and day ceiling pinned.
  const today = localDayKey(now ?? new Date().toISOString(), config.timezone ?? 'Asia/Shanghai');
  const currentMonth = today?.slice(0, 7) ?? null;
  const dayOfMonth = today ? Number(today.slice(8, 10)) : 0;
  let lastMonthSamePeriod = null;
  if (currentMonth && dayOfMonth > 0) {
    const prevKey = previousMonthKey(currentMonth);
    const periodGroups = db
      .prepare(
        `${BILLING_GROUP_SELECT} FROM usage_event ${clause ? `${clause} AND` : 'WHERE'} substr(ts_local_day, 1, 7) = ? AND substr(ts_local_day, 9, 2) <= ?
         GROUP BY 2, 3, 4, 5, 6, 7, 8`,
      )
      .all(modifier, modifier, ...params, prevKey, String(dayOfMonth).padStart(2, '0'));
    const bucket = blankMonth(prevKey);
    for (const group of periodGroups) priceInto(bucket, group);
    lastMonthSamePeriod = bucket;
  }

  const monthRows = [...months.values()]
    .map((row) => ({
      ...row,
      estimated_amount: round4(row.estimated_amount),
      official_amount: round4(row.official_amount),
      assumed_amount: round4(row.assumed_amount),
      credits: round4(row.credits),
      priced_token_ratio: row.total_tokens ? row.priced_tokens / row.total_tokens : null,
      partial: row.month === currentMonth,
    }))
    .sort((a, b) => a.month.localeCompare(b.month));

  const yearMap = new Map();
  for (const row of monthRows) {
    const year = row.month.slice(0, 4);
    const bucket = yearMap.get(year) ?? { year, requests: 0, total_tokens: 0, estimated_amount: 0, official_amount: 0, assumed_amount: 0, credits: 0, priced_tokens: 0 };
    bucket.requests += row.requests;
    bucket.total_tokens += row.total_tokens;
    bucket.estimated_amount += row.estimated_amount;
    bucket.official_amount += row.official_amount;
    bucket.assumed_amount += row.assumed_amount;
    bucket.credits += row.credits;
    bucket.priced_tokens += row.priced_tokens;
    yearMap.set(year, bucket);
  }
  const yearRows = [...yearMap.values()]
    .map((row) => ({
      ...row,
      estimated_amount: round4(row.estimated_amount),
      official_amount: round4(row.official_amount),
      assumed_amount: round4(row.assumed_amount),
      credits: round4(row.credits),
      priced_token_ratio: row.total_tokens ? row.priced_tokens / row.total_tokens : null,
    }))
    .sort((a, b) => a.year.localeCompare(b.year));

  // Projection: two run-rates over the pricing caliber, both explainable in
  // one line. Null when there is nothing to extrapolate from.
  const monthRow = currentMonth ? months.get(currentMonth) : null;
  const monthToDate = monthRow ? round4(monthRow.estimated_amount) : 0;
  const lastMonthKey = currentMonth ? previousMonthKey(currentMonth) : null;
  const lastMonthTotal = lastMonthKey ? round4((months.get(lastMonthKey)?.estimated_amount ?? 0)) : null;
  const daysInCurrent = currentMonth ? daysInMonthKey(currentMonth) : null;
  const projected = monthToDate > 0 && daysInCurrent
    ? round4((monthToDate / dayOfMonth) * daysInCurrent)
    : null;
  const lastPeriodAmount = lastMonthSamePeriod?.estimated_amount ?? 0;
  const projectedByLastMonth = lastPeriodAmount > 0 && daysInCurrent
    ? round4((lastPeriodAmount / dayOfMonth) * daysInCurrent)
    : null;
  const momRatio = lastPeriodAmount > 0 && monthToDate > 0
    ? round4(monthToDate / lastPeriodAmount - 1)
    : null;

  const currencyList = [...currencies].filter(Boolean);
  return {
    kind: 'billing',
    range,
    months: monthRows,
    years: yearRows,
    projection: {
      today,
      month: currentMonth,
      dayOfMonth,
      daysInMonth: daysInCurrent,
      monthToDate,
      projected,
      projectedByLastMonth,
      lastMonth: lastMonthTotal,
      lastMonthSamePeriod: lastMonthSamePeriod ? round4(lastPeriodAmount) : null,
      momRatio,
      currency: currencyList.length === 1 ? currencyList[0] : null,
      note: '预测 = 当月至今日均 × 当月天数（按上月节奏 = 上月同期日均 × 当月天数）；估算金额口径，未定价 token 不参与，进行中的月不含未来',
    },
    summary: {
      currency: currencyList.length === 1 ? currencyList[0] : null,
      currencies: currencyList,
      note: '账单按本地自然月聚合；金额=按价目表估算并标“估”，真实积分单列不折算，未定价 token 不参与金额合计；账单窗口不受顶部时间筛选影响，来源/模型/项目筛选生效',
    },
  };
}
