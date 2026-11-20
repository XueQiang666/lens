// Cost report: "how much did this actually cost", with the caliber travelling
// alongside every number. Real credits stay credits (never converted to money),
// estimated amounts are always labelled 估, and every row carries the price
// version / fetch date / source URL it was computed from. Models with no price
// row are listed explicitly instead of being silently priced at zero.
import { effectivePrices, buildPriceIndex, resolvePrice } from '../pricing/store.mjs';
import { timezoneOffsetModifier, parsePeakRule, periodFor, unitPricesFor, bucketCost } from '../pricing/peak.mjs';

const TOKEN_FIELDS = [
  'input_tokens',
  'cache_read_tokens',
  'cache_write_tokens',
  'output_tokens',
  'reasoning_tokens',
  'total_tokens',
];

function round4(value) {
  return Math.round(value * 10000) / 10000;
}

export function buildCostReport(db, { clause, params, range, config, flags = {} }) {
  const priceRows = effectivePrices(db);
  const index = buildPriceIndex(priceRows);
  const offsetModifier = timezoneOffsetModifier(config.timezone ?? 'Asia/Shanghai');
  const modifier = offsetModifier ?? '+0 hours';

  // Group by model x source x local weekday/hour: the hour bucket is what makes
  // peak/off-peak pricing exact for a range that spans both windows. ~ models x
  // 7 x 24 rows at most, far cheaper than pulling every event into JS.
  const groups = db
    .prepare(
      `SELECT COALESCE(model_display, model_raw, '(未知)') AS model_name,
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
              COALESCE(SUM(credits), 0) AS credits
       FROM usage_event ${clause}
       GROUP BY 1, 2, 3, 4, 5, 6, 7`,
    )
    .all(modifier, modifier, ...params);

  const byModel = new Map();
  const missingFields = new Set();
  const creditsBySource = {};

  for (const group of groups) {
    const price = resolvePrice(index, { modelRaw: group.model_raw, modelDisplay: group.model_display });
    const key = price ? `priced:${price.model_key}` : `unpriced:${group.model_name}`;
    let agg = byModel.get(key);
    if (!agg) {
      agg = {
        model: group.model_name,
        model_key: price?.model_key ?? null,
        sources: new Set(),
        requests: 0,
        input_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        output_tokens: 0,
        reasoning_tokens: 0,
        total_tokens: 0,
        credits: 0,
        credit_units: new Set(),
        estimated_amount: 0,
        priced: Boolean(price),
        price: null,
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
    if (group.credits) creditsBySource[group.source] = round4((creditsBySource[group.source] ?? 0) + Number(group.credits));
    if (group.credit_unit) agg.credit_units.add(group.credit_unit);

    if (!price) continue;

    const rule = parsePeakRule(price);
    const period = rule && offsetModifier ? periodFor(rule, group.dow, group.hour) : 'flat';
    const prices = unitPricesFor(price, period);
    const cost = bucketCost(
      {
        inputTokens: group.input_tokens,
        cacheReadTokens: group.cache_read_tokens,
        cacheWriteTokens: group.cache_write_tokens,
        outputTokens: group.output_tokens,
        reasoningTokens: group.reasoning_tokens,
      },
      prices,
    );
    for (const label of cost.missing) missingFields.add(label);
    agg.estimated_amount += cost.amount;
    if (period === 'peak') {
      agg.periods.peak_tokens += Number(group.total_tokens) || 0;
      agg.periods.peak_amount += cost.amount;
    } else if (period === 'offpeak') {
      agg.periods.offpeak_tokens += Number(group.total_tokens) || 0;
      agg.periods.offpeak_amount += cost.amount;
    }
    if (!agg.price) {
      // Display values come from the base (off-peak / flat) columns; the peak
      // band is carried separately so the table can show both without guessing
      // which band the first group happened to fall into.
      const base = unitPricesFor(price, 'flat');
      agg.price = {
        currency: price.currency,
        unit: price.unit,
        input: base.base.input,
        output: base.base.output,
        cache_read: base.base.cacheRead ?? null,
        cache_write: base.base.cacheWrite ?? null,
        reasoning: base.reasoning ?? null,
        peak_priced: Boolean(rule) && Boolean(offsetModifier),
        peak: rule ? { peak: rule.peak, offpeak: rule.offpeak, note: rule.note ?? null } : null,
        version: price.version,
        fetched_at: price.fetched_at,
        source_url: price.source_url,
        confidence: price.confidence ?? 'official',
        note: price.note ?? null,
      };
    }
  }

  const limit = Number(flagString(flags, 'limit') ?? 200);
  const rows = [...byModel.values()]
    .map((row) => ({
      ...row,
      sources: [...row.sources].sort(),
      credit_units: [...row.credit_units].sort(),
      estimated_amount: row.priced ? round4(row.estimated_amount) : null,
      periods: {
        peak_tokens: row.periods.peak_tokens,
        offpeak_tokens: row.periods.offpeak_tokens,
        peak_amount: row.priced ? round4(row.periods.peak_amount) : 0,
        offpeak_amount: row.priced ? round4(row.periods.offpeak_amount) : 0,
      },
    }))
    .sort((a, b) => {
      if (a.priced !== b.priced) return a.priced ? -1 : 1;
      if (a.priced) return (b.estimated_amount ?? 0) - (a.estimated_amount ?? 0);
      return b.total_tokens - a.total_tokens;
    })
    .slice(0, limit);

  const all = [...byModel.values()];
  const pricedRows = all.filter((row) => row.priced);
  const unpricedRows = all.filter((row) => !row.priced);
  const totalTokens = all.reduce((sum, row) => sum + row.total_tokens, 0);
  const pricedTokens = pricedRows.reduce((sum, row) => sum + row.total_tokens, 0);
  const totalRequests = all.reduce((sum, row) => sum + row.requests, 0);
  const pricedRequests = pricedRows.reduce((sum, row) => sum + row.requests, 0);

  const amountOf = (confidence) =>
    round4(pricedRows.filter((row) => (row.price?.confidence ?? 'official') === confidence).reduce((sum, row) => sum + row.estimated_amount, 0));

  const currencies = [...new Set(pricedRows.map((row) => row.price?.currency).filter(Boolean))];
  const versions = [...new Set(pricedRows.map((row) => row.price?.version).filter(Boolean))];
  const sources = [...new Set(pricedRows.map((row) => row.price?.source_url).filter(Boolean))];
  const fetchedAt = pricedRows
    .map((row) => row.price?.fetched_at)
    .filter(Boolean)
    .sort()
    .at(-1) ?? null;

  return {
    kind: 'cost',
    range,
    rows,
    unpriced: unpricedRows
      .map((row) => ({
        model: row.model,
        requests: row.requests,
        total_tokens: row.total_tokens,
        sources: [...row.sources].sort(),
      }))
      .sort((a, b) => b.total_tokens - a.total_tokens),
    summary: {
      currency: currencies.length === 1 ? currencies[0] : null,
      currencies,
      priceVersions: versions,
      priceFetchedAt: fetchedAt,
      priceSources: sources,
      estimatedAmount: round4(pricedRows.reduce((sum, row) => sum + row.estimated_amount, 0)),
      officialAmount: amountOf('official'),
      assumedAmount: amountOf('assumed'),
      realCredits: round4(all.reduce((sum, row) => sum + row.credits, 0)),
      creditsBySource,
      totalRequests,
      pricedRequests,
      unpricedRequests: totalRequests - pricedRequests,
      unpricedModels: unpricedRows.length,
      pricedTokenRatio: totalTokens ? pricedTokens / totalTokens : null,
      peakSplit: Boolean(offsetModifier) && pricedRows.some((row) => row.price?.peak_priced),
      missingPriceFields: [...missingFields],
      crossCurrencySum: null,
      note: '估算金额按价目表计并标“估”；真实积分只在有记录的来源（Qoder 系）单列，不折算成金额；跨源 token 不直接加总；未定价模型不参与金额合计',
    },
  };
}

function flagString(flags, key) {
  return typeof flags?.[key] === 'string' ? flags[key] : null;
}
