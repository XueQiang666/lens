// Billing report: monthly and yearly bills plus a current-month projection.
// Same pricing caliber as the cost report (逐请求按价目表估、真实积分单列、
// 未定价 token 不参与金额合计、模型别名同一套折叠), just folded by local
// calendar month instead of per-model rows. The projection is deliberately a
// pair of explainable run-rates, not a fitted model:
//   按当月节奏 = 当月至今日均 × 当月天数
//   按上月节奏 = 上月同期日均 × 当月天数
// `now` is injectable so tests pin the calendar day.
import { effectivePrices, buildPriceIndex, resolvePrice } from '../pricing/store.mjs';
import { costForBucket } from '../pricing/cost.mjs';
import { localDayKey } from '../time.mjs';
import { addCreditUnit, creditView, mergeCreditUnits } from './credits.mjs';
import { resolveModelIdentity } from '../pricing/model-identity.mjs';
import {
  addAmount,
  amountsObject,
  currencySet as currenciesOf,
  mergeAmounts,
  round4,
  scaleAmounts,
  singleCurrencyAmount,
} from '../pricing/amounts.mjs';

// GROUP BY month x model x source x UTC day/hour/minute keeps peak/off-peak
// pricing exact for each rule timezone, including fractional offsets.
const BILLING_GROUP_SELECT = `SELECT substr(ts_local_day, 1, 7) AS month,
              COALESCE(model_display, model_raw, '(未知)') AS model_name,
              model_raw,
              model_display,
              source,
              provider,
              COALESCE(credit_unit, '') AS credit_unit,
              substr(ts_utc, 1, 10) AS utc_day,
              CAST(strftime('%H', ts_utc) AS INTEGER) AS utc_hour,
              CAST(strftime('%M', ts_utc) AS INTEGER) AS utc_minute,
              MIN(ts_utc) AS ts_utc,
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
    credits_by_unit: Object.create(null),
    priced_tokens: 0,
    unpriced_tokens: 0,
    // D64: counters survive the month → year fold, so a year row can still say
    // whether any of its months priced a guessed band.
    peak_rule_groups: 0,
    calendar_uncovered_groups: 0,
    amountsByCurrency: new Map(),
    officialAmountsByCurrency: new Map(),
    assumedAmountsByCurrency: new Map(),
  };
}

function displayAmounts(row, partial = false) {
  const {
    amountsByCurrency,
    officialAmountsByCurrency,
    assumedAmountsByCurrency,
    peak_rule_groups: peakRuleGroups,
    calendar_uncovered_groups: calendarUncoveredGroups,
    ...rest
  } = row;
  const currencies = [...currenciesOf(amountsByCurrency)].sort();
  const credits = creditView(row);
  return {
    ...rest,
    // D64: null = this month/year has no peak rule at all, so the question does
    // not apply; false = at least one priced bucket guessed its band.
    peak_calendar_covered: peakRuleGroups > 0 ? calendarUncoveredGroups === 0 : null,
    peak_calendar_uncovered_groups: calendarUncoveredGroups ?? 0,
    credits: credits.credits === null ? null : round4(credits.credits),
    credits_by_unit: Object.fromEntries(Object.entries(credits.credits_by_unit).map(([unit, amount]) => [unit, round4(amount)])),
    estimated_amount: singleCurrencyAmount(currenciesOf(amountsByCurrency), amountsByCurrency),
    estimated_amounts_by_currency: amountsObject(amountsByCurrency),
    official_amount: singleCurrencyAmount(currenciesOf(officialAmountsByCurrency), officialAmountsByCurrency),
    official_amounts_by_currency: amountsObject(officialAmountsByCurrency),
    assumed_amount: singleCurrencyAmount(currenciesOf(assumedAmountsByCurrency), assumedAmountsByCurrency),
    assumed_amounts_by_currency: amountsObject(assumedAmountsByCurrency),
    currency: currencies.length === 1 ? currencies[0] : null,
    currencies,
    priced_token_ratio: row.total_tokens ? row.priced_tokens / row.total_tokens : null,
    pricing_partial: row.unpriced_tokens > 0,
    partial,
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

export function buildBillingReport(db, { clause, params, creditClause = clause, creditParams = params, range, config, flags = {}, now = null }) {
  const priceRows = effectivePrices(db);
  const index = buildPriceIndex(priceRows);
  const peakCalendarVersions = new Set();
  let peakCalendarUncovered = false;
  let hasPeakRule = false;

  // Price one grouped bucket and fold it into a month accumulator. Identity and
  // channel resolution are shared with the cost report and project matrix.
  const priceInto = (target, group) => {
    const identity = resolveModelIdentity(config, {
      source: group.source,
      provider: group.provider,
      modelRaw: group.model_raw,
      modelDisplay: group.model_display,
    });
    const price = resolvePrice(index, identity);
    target.requests += Number(group.requests) || 0;
    target.total_tokens += Number(group.total_tokens) || 0;
    target.input_tokens += Number(group.input_tokens) || 0;
    target.output_tokens += Number(group.output_tokens) || 0;
    target.credits += Number(group.credits) || 0;
    addCreditUnit(target, group.credits, group.credit_unit);
    if (!price) {
      target.unpriced_tokens += Number(group.total_tokens) || 0;
      return;
    }
    const cost = costForBucket({
      price,
      bucket: {
        inputTokens: group.input_tokens,
        cacheReadTokens: group.cache_read_tokens,
        cacheWriteTokens: group.cache_write_tokens,
        outputTokens: group.output_tokens,
        reasoningTokens: group.reasoning_tokens,
      },
      timestamp: group.ts_utc,
      peakSplit: true,
    });
    if (cost.missing.length) target.unpriced_tokens += Number(group.total_tokens) || 0;
    else target.priced_tokens += Number(group.total_tokens) || 0;
    if (cost.peakContext.calendarVersion) peakCalendarVersions.add(cost.peakContext.calendarVersion);
    if (cost.rule) {
      hasPeakRule = true;
      target.peak_rule_groups += 1;
      if (!cost.peakContext.calendarCovered) {
        peakCalendarUncovered = true;
        target.calendar_uncovered_groups += 1;
      }
    }
    addAmount(target.amountsByCurrency, price.currency, cost.amount);
    const confidenceAmounts = (price.confidence ?? 'official') === 'official'
      ? target.officialAmountsByCurrency
      : target.assumedAmountsByCurrency;
    addAmount(confidenceAmounts, price.currency, cost.amount);
  };

  const months = new Map();
  const groups = [
    ...db
      .prepare(`${BILLING_GROUP_SELECT} FROM usage_event ${clause} GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10`)
      .all(...params),
    ...db
      .prepare(
        `SELECT substr(ts_local_day, 1, 7) AS month,
                COALESCE(model_display, model_raw, '(未知)') AS model_name,
                model_raw, model_display, source, provider,
                COALESCE(credit_unit, '') AS credit_unit,
                substr(ts_utc, 1, 10) AS utc_day,
                CAST(strftime('%H', ts_utc) AS INTEGER) AS utc_hour,
                CAST(strftime('%M', ts_utc) AS INTEGER) AS utc_minute,
                MIN(ts_utc) AS ts_utc,
                0 AS requests, 0 AS input_tokens, 0 AS cache_read_tokens,
                0 AS cache_write_tokens, 0 AS output_tokens, 0 AS reasoning_tokens,
                0 AS total_tokens, COALESCE(SUM(credits), 0) AS credits
         FROM credit_event ${creditClause}
         GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10`,
      )
      .all(...creditParams),
  ];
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
    const periodGroups = [
      ...db
        .prepare(
          `${BILLING_GROUP_SELECT} FROM usage_event ${clause ? `${clause} AND` : 'WHERE'} substr(ts_local_day, 1, 7) = ? AND substr(ts_local_day, 9, 2) <= ?
           GROUP BY 2, 3, 4, 5, 6, 7, 8, 9, 10`,
        )
        .all(...params, prevKey, String(dayOfMonth).padStart(2, '0')),
      ...db
        .prepare(
          `SELECT substr(ts_local_day, 1, 7) AS month,
                  COALESCE(model_display, model_raw, '(未知)') AS model_name,
                  model_raw, model_display, source, provider,
                  COALESCE(credit_unit, '') AS credit_unit,
                  substr(ts_utc, 1, 10) AS utc_day,
                  CAST(strftime('%H', ts_utc) AS INTEGER) AS utc_hour,
                  CAST(strftime('%M', ts_utc) AS INTEGER) AS utc_minute,
                  MIN(ts_utc) AS ts_utc,
                  0 AS requests, 0 AS input_tokens, 0 AS cache_read_tokens,
                  0 AS cache_write_tokens, 0 AS output_tokens, 0 AS reasoning_tokens,
                  0 AS total_tokens, COALESCE(SUM(credits), 0) AS credits
           FROM credit_event ${creditClause ? `${creditClause} AND` : 'WHERE'} substr(ts_local_day, 1, 7) = ? AND substr(ts_local_day, 9, 2) <= ?
           GROUP BY 2, 3, 4, 5, 6, 7, 8, 9, 10`,
        )
        .all(...creditParams, prevKey, String(dayOfMonth).padStart(2, '0')),
    ];
    const bucket = blankMonth(prevKey);
    for (const group of periodGroups) priceInto(bucket, group);
    lastMonthSamePeriod = bucket;
  }

  const monthRows = [...months.values()]
    .map((row) => displayAmounts(row, row.month === currentMonth))
    .sort((a, b) => a.month.localeCompare(b.month));

  const yearMap = new Map();
  for (const row of months.values()) {
    const year = row.month.slice(0, 4);
    const bucket = yearMap.get(year) ?? {
      year,
      requests: 0,
      input_tokens: 0,
      output_tokens: 0,
      total_tokens: 0,
      credits: 0,
    credits_by_unit: Object.create(null),
      priced_tokens: 0,
      unpriced_tokens: 0,
      peak_rule_groups: 0,
      calendar_uncovered_groups: 0,
      amountsByCurrency: new Map(),
      officialAmountsByCurrency: new Map(),
      assumedAmountsByCurrency: new Map(),
    };
    for (const field of ['requests', 'input_tokens', 'output_tokens', 'total_tokens', 'credits', 'priced_tokens', 'unpriced_tokens', 'peak_rule_groups', 'calendar_uncovered_groups']) {
      bucket[field] += row[field];
    }
    mergeCreditUnits(bucket, row);
    mergeAmounts(bucket.amountsByCurrency, row.amountsByCurrency);
    mergeAmounts(bucket.officialAmountsByCurrency, row.officialAmountsByCurrency);
    mergeAmounts(bucket.assumedAmountsByCurrency, row.assumedAmountsByCurrency);
    yearMap.set(year, bucket);
  }
  const yearRows = [...yearMap.values()]
    .map((row) => displayAmounts(row))
    .sort((a, b) => a.year.localeCompare(b.year));

  // Projection: two run-rates over the pricing caliber, both explainable in
  // one line. Null when there is nothing to extrapolate from.
  const monthRow = currentMonth ? months.get(currentMonth) : null;
  const monthAmounts = monthRow?.amountsByCurrency ?? new Map();
  const monthCurrencies = currenciesOf(monthAmounts);
  const monthToDate = singleCurrencyAmount(monthCurrencies, monthAmounts);
  const lastMonthKey = currentMonth ? previousMonthKey(currentMonth) : null;
  const lastMonthAmounts = lastMonthKey ? months.get(lastMonthKey)?.amountsByCurrency ?? new Map() : new Map();
  const lastMonthTotal = lastMonthKey ? singleCurrencyAmount(currenciesOf(lastMonthAmounts), lastMonthAmounts) : null;
  const daysInCurrent = currentMonth ? daysInMonthKey(currentMonth) : null;
  const projectionFactor = dayOfMonth > 0 && daysInCurrent ? daysInCurrent / dayOfMonth : null;
  const projected = typeof monthToDate === 'number' && monthToDate > 0 && projectionFactor
    ? round4(monthToDate * projectionFactor)
    : null;
  const lastPeriodAmounts = lastMonthSamePeriod?.amountsByCurrency ?? new Map();
  const lastPeriodAmount = singleCurrencyAmount(currenciesOf(lastPeriodAmounts), lastPeriodAmounts);
  const projectedByLastMonth = lastPeriodAmount > 0 && projectionFactor
    ? round4(lastPeriodAmount * projectionFactor)
    : null;
  const momRatio = lastPeriodAmount > 0 && typeof monthToDate === 'number' && monthToDate > 0
    ? round4(monthToDate / lastPeriodAmount - 1)
    : null;

  const summaryCurrencies = [...new Set([...months.values()].flatMap((row) => [...row.amountsByCurrency.keys()]))].sort();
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
      monthToDateAmountsByCurrency: amountsObject(monthAmounts),
      projected,
      projectedAmountsByCurrency: projectionFactor ? amountsObject(scaleAmounts(monthAmounts, projectionFactor)) : {},
      projectedByLastMonth,
      projectedByLastMonthAmountsByCurrency: projectionFactor ? amountsObject(scaleAmounts(lastPeriodAmounts, projectionFactor)) : {},
      lastMonth: lastMonthTotal,
      lastMonthAmountsByCurrency: amountsObject(lastMonthAmounts),
      lastMonthSamePeriod: lastMonthSamePeriod ? lastPeriodAmount : null,
      lastMonthSamePeriodAmountsByCurrency: amountsObject(lastPeriodAmounts),
      momRatio,
      currency: summaryCurrencies.length === 1 ? summaryCurrencies[0] : null,
      currencies: summaryCurrencies,
      note: '预测 = 当月至今日均 × 当月天数（按上月节奏 = 上月同期日均 × 当月天数）；估算金额口径，未定价 token 不参与，进行中的月不含未来；跨币种不提供单一金额或比例',
    },
    summary: {
      currency: summaryCurrencies.length === 1 ? summaryCurrencies[0] : null,
      currencies: summaryCurrencies,
      peakCalendarVersions: [...peakCalendarVersions].sort(),
      peakCalendarCovered: hasPeakRule ? !peakCalendarUncovered : null,
      note: '账单按本地自然月聚合；金额=按价目表估算并标“估”，真实积分单列不折算，Qoder CN 新版按轮次实扣并入且不增加请求数；未定价 token 不参与金额合计；账单窗口不受顶部时间筛选影响，来源/模型/项目筛选生效；跨币种不提供单一合计',
    },
  };
}
