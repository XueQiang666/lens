// Cost report: "how much did this actually cost", with the caliber travelling
// alongside every number. Real credits stay credits (never converted to money),
// estimated amounts are always labelled 估, and every row carries the price
// version / fetch date / source URL it was computed from. Models with no price
// row are listed explicitly instead of being silently priced at zero.
import { effectivePrices, buildPriceIndex, resolvePrice } from '../pricing/store.mjs';
import { costForBucket, priceDisplay } from '../pricing/cost.mjs';
import { normalizeModelKey, resolveModelIdentity, modelIdentityRules } from '../pricing/model-identity.mjs';
import { addAmount, amountsObject, compareAmountRows, currencySet as currenciesOf, mergeAmounts, round4, singleCurrencyAmount } from '../pricing/amounts.mjs';
import { normalizeLimit } from './stats.mjs';
import { addCreditUnit, creditView } from './credits.mjs';

const TOKEN_FIELDS = [
  'input_tokens',
  'cache_read_tokens',
  'cache_write_tokens',
  'output_tokens',
  'reasoning_tokens',
  'total_tokens',
];

export function buildCostReport(db, { clause, params, creditClause = clause, creditParams = params, range, config, flags = {} }) {
  const priceRows = effectivePrices(db);
  const index = buildPriceIndex(priceRows);

  // Group by UTC day/hour/minute so each rule timezone and holiday date sees
  // an exact local bucket, including fractional-hour offsets and minute windows.
  const groups = [
    ...db
      .prepare(
        `SELECT COALESCE(model_display, model_raw, '(未知)') AS model_name,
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
                COALESCE(SUM(credits), 0) AS credits
         FROM usage_event ${clause}
         GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9`,
      )
      .all(...params),
    ...db
      .prepare(
        `SELECT COALESCE(model_display, model_raw, '(未知)') AS model_name,
                model_raw,
                model_display,
                source,
                provider,
                COALESCE(credit_unit, '') AS credit_unit,
                substr(ts_utc, 1, 10) AS utc_day,
                CAST(strftime('%H', ts_utc) AS INTEGER) AS utc_hour,
                CAST(strftime('%M', ts_utc) AS INTEGER) AS utc_minute,
                MIN(ts_utc) AS ts_utc,
                0 AS requests,
                0 AS input_tokens,
                0 AS cache_read_tokens,
                0 AS cache_write_tokens,
                0 AS output_tokens,
                0 AS reasoning_tokens,
                0 AS total_tokens,
                COALESCE(SUM(credits), 0) AS credits
         FROM credit_event ${creditClause}
         GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9`,
      )
      .all(...creditParams),
  ];

  const byModel = new Map();
  const missingFields = new Set();
  const creditsByUnit = { credits_by_unit: Object.create(null) };
  const creditsBySourceByUnit = Object.create(null);
  const peakCalendarVersions = new Set();
  let peakCalendarUncovered = false;
  const identityRules = modelIdentityRules(config);

  for (const group of groups) {
    const identity = resolveModelIdentity(config, {
      source: group.source,
      provider: group.provider,
      modelRaw: group.model_raw,
      modelDisplay: group.model_display,
    });
    const price = resolvePrice(index, identity);
    const key = `model:${normalizeModelKey(identity.modelKey) ?? group.model_name}`;
    let agg = byModel.get(key);
    if (!agg) {
      agg = {
        model: identity.display ?? group.model_name,
        model_key: price?.model_key ?? (identity.matched ? identity.modelKey : null),
        sources: new Set(),
        unpriced_sources: new Set(),
        requests: 0,
        priced_requests: 0,
        unpriced_requests: 0,
        input_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        output_tokens: 0,
        reasoning_tokens: 0,
        total_tokens: 0,
        priced_tokens: 0,
        unpriced_tokens: 0,
        credits: 0,
        credits_by_unit: Object.create(null),
        credit_units: new Set(),
        currencies: new Set(),
        amountsByCurrency: new Map(),
        officialByCurrency: new Map(),
        assumedByCurrency: new Map(),
        priced: Boolean(price),
        price: null,
        priceVariants: new Map(),
        // D64: coverage is tracked per model so a row can say "this number is
        // exact" or "this number guessed a band" without the reader having to
        // cross-reference a single report-wide flag.
        hasPeakRule: false,
        peakCalendarUncovered: false,
        periods: { peak_tokens: 0, offpeak_tokens: 0, peak_amount: 0, offpeak_amount: 0 },
        price_version: price?.version ?? null,
        price_fetched_at: price?.fetched_at ?? null,
        price_source_url: price?.source_url ?? null,
        price_confidence: price?.confidence ?? null,
        price_currency: price?.currency ?? null,
      };
      byModel.set(key, agg);
    }

    agg.sources.add(group.source);
    agg.requests += Number(group.requests) || 0;
    for (const field of TOKEN_FIELDS) agg[field] += Number(group[field]) || 0;
    agg.credits += Number(group.credits) || 0;
    addCreditUnit(agg, group.credits, group.credit_unit);
    addCreditUnit(creditsByUnit, group.credits, group.credit_unit);
    if (group.credits || group.credit_unit) {
      if (!creditsBySourceByUnit[group.source]) creditsBySourceByUnit[group.source] = { credits_by_unit: Object.create(null) };
      addCreditUnit(creditsBySourceByUnit[group.source], group.credits, group.credit_unit);
    }
    if (group.credit_unit) agg.credit_units.add(group.credit_unit);
    if (!price) {
      agg.unpriced_requests += Number(group.requests) || 0;
      agg.unpriced_tokens += Number(group.total_tokens) || 0;
      agg.unpriced_sources.add(group.source);
      continue;
    }
    agg.priced = true;

    const display = priceDisplay(price);
    const variantKey = JSON.stringify([price.model_key, price.version, price.source, price.provider, price.currency]);
    if (!agg.priceVariants.has(variantKey)) agg.priceVariants.set(variantKey, display);
    if (!agg.price) {
      agg.price = display;
      agg.model_key = price.model_key ?? agg.model_key;
      agg.price_version = price.version;
      agg.price_fetched_at = price.fetched_at;
      agg.price_source_url = price.source_url;
      agg.price_confidence = price.confidence ?? 'official';
      agg.price_currency = price.currency;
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
    for (const label of cost.missing) missingFields.add(label);
    if (cost.missing.length) {
      agg.unpriced_requests += Number(group.requests) || 0;
      agg.unpriced_tokens += Number(group.total_tokens) || 0;
      agg.unpriced_sources.add(group.source);
    } else {
      agg.priced_requests += Number(group.requests) || 0;
      agg.priced_tokens += Number(group.total_tokens) || 0;
    }
    if (cost.peakContext.calendarVersion) peakCalendarVersions.add(cost.peakContext.calendarVersion);
    if (cost.rule) agg.hasPeakRule = true;
    if (!cost.peakContext.calendarCovered) {
      peakCalendarUncovered = true;
      agg.peakCalendarUncovered = true;
    }
    if (cost.amount !== 0) agg.currencies.add(price.currency);
    addAmount(agg.amountsByCurrency, price.currency, cost.amount);
    const confidence = price.confidence ?? 'official';
    const confidenceAmounts = confidence === 'assumed' ? agg.assumedByCurrency : agg.officialByCurrency;
    addAmount(confidenceAmounts, price.currency, cost.amount);
    if (cost.period === 'peak') {
      agg.periods.peak_tokens += Number(group.total_tokens) || 0;
      agg.periods.peak_amount += cost.amount;
    } else if (cost.period === 'offpeak') {
      agg.periods.offpeak_tokens += Number(group.total_tokens) || 0;
      agg.periods.offpeak_amount += cost.amount;
    }
  }

  const limit = normalizeLimit(flagString(flags, 'limit'), 200);
  const rows = [...byModel.values()]
    .map((row) => {
      const {
        priceVariants,
        currencies: rowCurrencies,
        amountsByCurrency,
        officialByCurrency,
        assumedByCurrency,
        unpriced_sources,
        hasPeakRule,
        peakCalendarUncovered: rowCalendarUncovered,
        ...rest
      } = row;
      return {
        ...rest,
        ...creditView(rest),
        sources: [...row.sources].sort(),
        credit_units: [...row.credit_units].sort(),
        currencies: [...rowCurrencies].sort(),
        priced_tokens: row.priced_tokens,
        unpriced_tokens: row.unpriced_tokens,
        priced_requests: row.priced_requests,
        unpriced_requests: row.unpriced_requests,
        partial: row.unpriced_requests > 0,
        estimated_amount: singleCurrencyAmount(rowCurrencies, amountsByCurrency, null),
        estimated_amounts_by_currency: amountsObject(amountsByCurrency),
        price_mixed: priceVariants.size > 1,
        price_variants: [...priceVariants.values()],
        // D64: null means the row has no peak rule at all, so the question does
        // not apply; false means a band was guessed and the amount is soft.
        peak_calendar_covered: hasPeakRule ? !rowCalendarUncovered : null,
        periods: {
          peak_tokens: row.periods.peak_tokens,
          offpeak_tokens: row.periods.offpeak_tokens,
          peak_amount: row.priced && rowCurrencies.size === 1 ? round4(row.periods.peak_amount) : row.priced ? null : 0,
          offpeak_amount: row.priced && rowCurrencies.size === 1 ? round4(row.periods.offpeak_amount) : row.priced ? null : 0,
        },
      };
    })
    .sort((a, b) => {
      if (a.priced !== b.priced) return a.priced ? -1 : 1;
      if (a.priced) return compareAmountRows(a, b);
      return b.total_tokens - a.total_tokens;
    })
    .slice(0, limit);

  const all = [...byModel.values()];
  const pricedRows = all.filter((row) => row.priced_requests > 0);
  const amountRows = all.filter((row) => row.priced);
  const unpricedRows = all.filter((row) => row.unpriced_requests > 0);
  const totalTokens = all.reduce((sum, row) => sum + row.total_tokens, 0);
  const pricedTokens = pricedRows.reduce((sum, row) => sum + row.priced_tokens, 0);
  const unpricedTokens = unpricedRows.reduce((sum, row) => sum + row.unpriced_tokens, 0);
  const totalRequests = all.reduce((sum, row) => sum + row.requests, 0);
  const pricedRequests = pricedRows.reduce((sum, row) => sum + row.priced_requests, 0);
  const unpricedRequests = unpricedRows.reduce((sum, row) => sum + row.unpriced_requests, 0);

  const currencySet = new Set();
  const amountsByCurrency = new Map();
  const officialByCurrency = new Map();
  const assumedByCurrency = new Map();
  for (const row of amountRows) {
    for (const currency of row.currencies) currencySet.add(currency);
    mergeAmounts(amountsByCurrency, row.amountsByCurrency);
    mergeAmounts(officialByCurrency, row.officialByCurrency);
    mergeAmounts(assumedByCurrency, row.assumedByCurrency);
  }
  const currencies = [...currencySet].sort();
  const variants = amountRows.flatMap((row) => [...row.priceVariants.values()]);
  const versions = [...new Set(variants.map((price) => price.version).filter(Boolean))];
  const sources = [...new Set(variants.map((price) => price.source_url).filter(Boolean))];
  const fetchedAt = variants.map((price) => price.fetched_at).filter(Boolean).sort().at(-1) ?? null;
  const summaryCredits = creditView(creditsByUnit);
  const roundedCreditsByUnit = Object.fromEntries(Object.entries(creditsByUnit.credits_by_unit).map(([unit, amount]) => [unit, round4(amount)]));
  const roundedCreditsBySourceByUnit = Object.fromEntries(Object.entries(creditsBySourceByUnit).map(([source, units]) => [
    source,
    Object.fromEntries(Object.entries(units.credits_by_unit).map(([unit, amount]) => [unit, round4(amount)])),
  ]));
  const displayCreditsBySource = Object.fromEntries(Object.entries(roundedCreditsBySourceByUnit).map(([source, units]) => [
    source,
    creditView({ credits_by_unit: units }).credits,
  ]));

  return {
    kind: 'cost',
    range,
    rows,
    unpriced: unpricedRows
      .map((row) => ({
        model: row.model,
        requests: row.unpriced_requests,
        total_tokens: row.unpriced_tokens,
        sources: [...row.unpriced_sources].sort(),
      }))
      .sort((a, b) => b.total_tokens - a.total_tokens),
    summary: {
      currency: currencies.length === 1 ? currencies[0] : null,
      currencies,
      priceVersions: versions,
      priceFetchedAt: fetchedAt,
      priceSources: sources,
      estimatedAmount: singleCurrencyAmount(currencySet, amountsByCurrency),
      estimatedAmountsByCurrency: amountsObject(amountsByCurrency),
      officialAmount: singleCurrencyAmount(currenciesOf(officialByCurrency), officialByCurrency),
      assumedAmount: singleCurrencyAmount(currenciesOf(assumedByCurrency), assumedByCurrency),
      officialAmountsByCurrency: amountsObject(officialByCurrency),
      assumedAmountsByCurrency: amountsObject(assumedByCurrency),
      realCredits: summaryCredits.credits === null ? null : round4(summaryCredits.credits),
      creditsByUnit: roundedCreditsByUnit,
      creditsBySource: displayCreditsBySource,
      creditsBySourceByUnit: roundedCreditsBySourceByUnit,
      totalRequests,
      pricedRequests,
      unpricedRequests,
      unpricedTokens,
      unpricedModels: unpricedRows.length,
      pricedTokenRatio: totalTokens ? pricedTokens / totalTokens : null,
      peakSplit: variants.some((price) => price.peak_priced),
      peakCalendarVersions: [...peakCalendarVersions].sort(),
      peakCalendarCovered: variants.some((price) => price.peak_priced) ? !peakCalendarUncovered : null,
      peakCalendarUncoveredRows: amountRows.filter((row) => row.hasPeakRule && row.peakCalendarUncovered).length,
      missingPriceFields: [...missingFields],
      crossCurrencySum: null,
      note: '估算金额按价目表计并标“估”；真实积分只在有记录的来源单列，不折算成金额；Qoder CN 新版实扣积分来自本地轮次库，不增加请求数；跨源 token 不直接加总；未定价 token 不参与金额合计；跨币种不提供单一合计'
        + (identityRules.length ? `；模型映射 ${identityRules.length} 条生效（同名行是折叠后的口径）` : ''),
    },
  };
}

function flagString(flags, key) {
  return typeof flags?.[key] === 'string' ? flags[key] : null;
}
