// Project x source matrix: the analysis-layer view that answers "which repo
// burns the most money". Rows are projects (normalized across adapters), columns
// are editors, cells carry tokens / requests / credits, and the cost column is
// computed from the same price table and peak rule as the model cost view — the
// matrix never re-derives money from tokens by itself.
import { normalizeProjectKey, shortNameMerges } from './project-key.mjs';
import { addCreditUnit, creditView, mergeCreditUnits } from './credits.mjs';
import { effectivePrices, buildPriceIndex, resolvePrice } from '../pricing/store.mjs';
import { costForBucket } from '../pricing/cost.mjs';
import { resolveModelIdentity } from '../pricing/model-identity.mjs';
import {
  addAmount,
  amountsObject,
  currencySet as currenciesOf,
  mergeAmounts,
  round4,
  singleCurrencyAmount,
} from '../pricing/amounts.mjs';

const TOKEN_FIELDS = ['input_tokens', 'cache_read_tokens', 'cache_write_tokens', 'output_tokens', 'reasoning_tokens', 'total_tokens'];
// D64: peak_rule_groups / calendar_uncovered_groups are counters, not flags, so
// merging two project cells keeps "did any group guess a band" answerable.
const CELL_NUMBER_FIELDS = ['requests', ...TOKEN_FIELDS, 'credits', 'estimated_requests', 'priced_tokens', 'unpriced_tokens', 'peak_rule_groups', 'calendar_uncovered_groups'];

function emptyCell() {
  return {
    requests: 0,
    input_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    output_tokens: 0,
    reasoning_tokens: 0,
    total_tokens: 0,
    credits: 0,
    credits_by_unit: Object.create(null),
    estimated_requests: 0,
    priced_tokens: 0,
    unpriced_tokens: 0,
    peak_rule_groups: 0,
    calendar_uncovered_groups: 0,
    amountsByCurrency: new Map(),
    peakAmountsByCurrency: new Map(),
    offpeakAmountsByCurrency: new Map(),
  };
}

function addInto(target, row, amount, period, currency, fullyPriced = true, calendar = null) {
  target.requests += Number(row.requests) || 0;
  for (const field of TOKEN_FIELDS) target[field] += Number(row[field]) || 0;
  target.credits += Number(row.credits) || 0;
  addCreditUnit(target, row.credits, row.credit_unit);
  target.estimated_requests += Number(row.estimated_requests) || 0;
  if (calendar?.hasPeakRule) target.peak_rule_groups += 1;
  if (calendar?.hasPeakRule && !calendar.covered) target.calendar_uncovered_groups += 1;
  if (amount === null) {
    target.unpriced_tokens += Number(row.total_tokens) || 0;
    return;
  }
  if (fullyPriced) target.priced_tokens += Number(row.total_tokens) || 0;
  else target.unpriced_tokens += Number(row.total_tokens) || 0;
  addAmount(target.amountsByCurrency, currency, amount);
  if (period === 'peak') addAmount(target.peakAmountsByCurrency, currency, amount);
  else if (period === 'offpeak') addAmount(target.offpeakAmountsByCurrency, currency, amount);
}

function mergeCell(target, from) {
  for (const field of CELL_NUMBER_FIELDS) target[field] = (target[field] ?? 0) + (from[field] ?? 0);
  mergeCreditUnits(target, from);
  mergeAmounts(target.amountsByCurrency, from.amountsByCurrency);
  mergeAmounts(target.peakAmountsByCurrency, from.peakAmountsByCurrency);
  mergeAmounts(target.offpeakAmountsByCurrency, from.offpeakAmountsByCurrency);
}

function displayCell(cell) {
  const credits = creditView(cell);
  return {
    requests: cell.requests,
    input_tokens: cell.input_tokens,
    cache_read_tokens: cell.cache_read_tokens,
    cache_write_tokens: cell.cache_write_tokens,
    output_tokens: cell.output_tokens,
    reasoning_tokens: cell.reasoning_tokens,
    total_tokens: cell.total_tokens,
    credits: credits.credits === null ? null : round4(credits.credits),
    credits_by_unit: Object.fromEntries(Object.entries(credits.credits_by_unit).map(([unit, amount]) => [unit, round4(amount)])),
    estimated_requests: cell.estimated_requests,
    estimated_amount: singleCurrencyAmount(currenciesOf(cell.amountsByCurrency), cell.amountsByCurrency),
    estimated_amounts_by_currency: amountsObject(cell.amountsByCurrency),
    priced_tokens: cell.priced_tokens,
    unpriced_tokens: cell.unpriced_tokens,
    partial: cell.unpriced_tokens > 0,
    peak_amount: singleCurrencyAmount(currenciesOf(cell.peakAmountsByCurrency), cell.peakAmountsByCurrency),
    peak_amounts_by_currency: amountsObject(cell.peakAmountsByCurrency),
    offpeak_amount: singleCurrencyAmount(currenciesOf(cell.offpeakAmountsByCurrency), cell.offpeakAmountsByCurrency),
    offpeak_amounts_by_currency: amountsObject(cell.offpeakAmountsByCurrency),
    // D64: null = no peak rule anywhere in this cell, so the question does not
    // apply; false = at least one group inside it priced a guessed band.
    peak_calendar_covered: cell.peak_rule_groups > 0 ? cell.calendar_uncovered_groups === 0 : null,
    peak_calendar_uncovered_groups: cell.calendar_uncovered_groups,
  };
}

export function buildMatrixReport(db, { clause, params, creditClause = clause, creditParams = params, range, config, flags = {} }) {
  const priceRows = effectivePrices(db);
  const index = buildPriceIndex(priceRows);
  const peakSplit = true;

  // Project x source x model x local hour: the hour bucket keeps peak pricing
  // exact, and model is needed because the price row is per model. Grouping
  // here (not per event) keeps a 60k-row database to a few thousand groups.
  const groups = [
    ...db
      .prepare(
        `SELECT project_key, project_path, source, provider,
                COALESCE(credit_unit, '') AS credit_unit,
                COALESCE(model_display, model_raw, '(未知)') AS model_name,
                model_raw, model_display,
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
                COALESCE(SUM(credits), 0) AS credits,
                SUM(CASE WHEN token_quality = 'estimated' THEN 1 ELSE 0 END) AS estimated_requests,
                MIN(ts_utc) AS first_ts,
                MAX(ts_utc) AS last_ts,
                json_group_array(DISTINCT session_id) AS session_ids
         FROM usage_event ${clause}
         GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11`,
      )
      .all(...params),
    ...db
      .prepare(
        `SELECT project_key, project_path, source, provider,
                COALESCE(credit_unit, '') AS credit_unit,
                COALESCE(model_display, model_raw, '(未知)') AS model_name,
                model_raw, model_display,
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
                COALESCE(SUM(credits), 0) AS credits,
                0 AS estimated_requests,
                MIN(ts_utc) AS first_ts,
                MAX(ts_utc) AS last_ts,
                json_group_array(DISTINCT session_id) AS session_ids
         FROM credit_event ${creditClause}
         GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11`,
      )
      .all(...creditParams),
  ];

  const projects = new Map();
  const unpricedModels = new Set();
  const missingFields = new Set();
  const priceVersions = new Set();
  const priceSources = new Set();
  const peakCalendarVersions = new Set();
  let peakCalendarUncovered = false;
  let hasPeakRule = false;
  const amountsByCurrency = new Map();
  const creditsByUnit = { credits_by_unit: Object.create(null) };
  const officialAmountsByCurrency = new Map();
  const assumedAmountsByCurrency = new Map();
  let priceFetchedAt = null;

  for (const group of groups) {
    const key = normalizeProjectKey(group.project_key, group.project_path) ?? '(未归属)';
    const acc = projects.get(key) ?? {
      project_key: key,
      total: emptyCell(),
      bySource: new Map(),
      paths: [],
      sources: new Set(),
      sessionIds: new Set(),
      first_ts: null,
      last_ts: null,
    };

    const cell = acc.bySource.get(group.source) ?? emptyCell();
    const identity = resolveModelIdentity(config, {
      source: group.source,
      provider: group.provider,
      modelRaw: group.model_raw,
      modelDisplay: group.model_display,
    });
    const price = resolvePrice(index, identity);
    let amount = null;
    let period = 'flat';
    let cost = null;
    if (price) {
      cost = costForBucket({
        price,
        bucket: {
          inputTokens: group.input_tokens,
          cacheReadTokens: group.cache_read_tokens,
          cacheWriteTokens: group.cache_write_tokens,
          outputTokens: group.output_tokens,
          reasoningTokens: group.reasoning_tokens,
        },
        timestamp: group.ts_utc,
        peakSplit,
      });
      amount = cost.amount;
      period = cost.period;
      for (const label of cost.missing) missingFields.add(label);
      if (cost.missing.length) unpricedModels.add(identity.display ?? group.model_name);
      if (cost.peakContext.calendarVersion) peakCalendarVersions.add(cost.peakContext.calendarVersion);
      if (!cost.peakContext.calendarCovered) peakCalendarUncovered = true;
      if (cost.rule) hasPeakRule = true;
      priceVersions.add(price.version);
      if (price.source_url) priceSources.add(price.source_url);
      if (!priceFetchedAt || String(price.fetched_at) > String(priceFetchedAt)) priceFetchedAt = price.fetched_at;
      addAmount(amountsByCurrency, price.currency, cost.amount);
      const confidenceAmounts = (price.confidence ?? 'official') === 'assumed'
        ? assumedAmountsByCurrency
        : officialAmountsByCurrency;
      addAmount(confidenceAmounts, price.currency, cost.amount);
    } else {
      unpricedModels.add(identity.display ?? group.model_name);
    }

    addInto(cell, group, amount, period, price?.currency, amount !== null && cost?.missing.length === 0, {
      hasPeakRule: Boolean(cost?.rule),
      covered: cost?.peakContext?.calendarCovered ?? true,
    });
    addInto(acc.total, group, amount, period, price?.currency, amount !== null && cost?.missing.length === 0, {
      hasPeakRule: Boolean(cost?.rule),
      covered: cost?.peakContext?.calendarCovered ?? true,
    });
    addCreditUnit(creditsByUnit, group.credits, group.credit_unit);
    acc.bySource.set(group.source, cell);

    acc.sources.add(group.source);
    // D14: unique session ids across sources/hours, not a sum of per-group counts.
    for (const id of group.session_ids ? JSON.parse(group.session_ids) : []) {
      if (id !== null && id !== undefined) acc.sessionIds.add(id);
    }
    if (group.project_path && !acc.paths.includes(group.project_path)) acc.paths.push(group.project_path);
    if (!acc.first_ts || group.first_ts < acc.first_ts) acc.first_ts = group.first_ts;
    if (!acc.last_ts || group.last_ts > acc.last_ts) acc.last_ts = group.last_ts;
    projects.set(key, acc);
  }

  // Same shared short-name merge rule as the project view and the drill-down
  // resolver (project-key.mjs, D03): one rule, three call sites, no drift.
  const shortToFull = shortNameMerges(projects.keys());
  for (const [shortName, fullKey] of shortToFull) {
    const from = projects.get(shortName);
    const to = projects.get(fullKey);
    if (!from || !to) continue;
    mergeCell(to.total, from.total);
    for (const [source, cell] of from.bySource) {
      mergeCell(to.bySource.get(source) ?? (to.bySource.set(source, emptyCell()), to.bySource.get(source)), cell);
    }
    for (const source of from.sources) to.sources.add(source);
    for (const id of from.sessionIds) to.sessionIds.add(id);
    for (const path of from.paths) if (!to.paths.includes(path)) to.paths.push(path);
    if (from.first_ts && (!to.first_ts || from.first_ts < to.first_ts)) to.first_ts = from.first_ts;
    if (from.last_ts && (!to.last_ts || from.last_ts > to.last_ts)) to.last_ts = from.last_ts;
    projects.delete(shortName);
  }

  const stored = db.prepare('SELECT key, path, display_name FROM project').all();
  const byKey = new Map(stored.map((row) => [normalizeProjectKey(row.key, row.path) ?? row.key, row]));

  const all = [...projects.values()].map((acc) => {
    const meta = byKey.get(acc.project_key) ?? null;
    const sources = [...acc.sources].sort();
    const bySource = {};
    for (const source of sources) bySource[source] = displayCell(acc.bySource.get(source));
    const { estimated_requests, ...total } = displayCell(acc.total);
    return {
      project_key: acc.project_key,
      display_name: meta?.display_name || acc.paths[0] || meta?.path || acc.project_key,
      path: acc.paths[0] ?? meta?.path ?? null,
      unassigned: acc.project_key === '(未归属)',
      ...total,
      sessions: acc.sessionIds.size,
      first_ts: acc.first_ts,
      last_ts: acc.last_ts,
      estimated_ratio: acc.total.requests ? acc.total.estimated_requests / acc.total.requests : null,
      sources,
      by_source: bySource,
    };
  });

  // Money first (that is the question), then tokens for the models we cannot
  // price yet. The unpriced tag stays visible so a zero column is not read as
  // "this repo is free".
  const sortAmount = (row) => row.estimated_amount ?? Math.max(0, ...Object.values(row.estimated_amounts_by_currency));
  all.sort((a, b) => (sortAmount(b) - sortAmount(a)) || (b.total_tokens - a.total_tokens));

  const limit = Number(flagString(flags, 'limit') ?? 50);
  let rows = all.slice(0, limit);
  const unassigned = all.find((row) => row.unassigned);
  if (unassigned && !rows.includes(unassigned)) rows = [...rows, unassigned];

  const summarySources = [...new Set(all.flatMap((row) => row.sources))].sort();
  const totalRequests = all.reduce((sum, row) => sum + row.requests, 0);
  const totalTokens = all.reduce((sum, row) => sum + row.total_tokens, 0);
  const pricedTokens = all.reduce((sum, row) => sum + row.priced_tokens, 0);
  const currencies = [...currenciesOf(amountsByCurrency)].sort();
  const estimatedAmount = singleCurrencyAmount(currenciesOf(amountsByCurrency), amountsByCurrency);
  const officialAmount = singleCurrencyAmount(currenciesOf(officialAmountsByCurrency), officialAmountsByCurrency);
  const assumedAmount = singleCurrencyAmount(currenciesOf(assumedAmountsByCurrency), assumedAmountsByCurrency);
  const summaryCredits = creditView(creditsByUnit);

  return {
    kind: 'matrix',
    range,
    sources: summarySources,
    rows,
    summary: {
      projects: all.filter((row) => !row.unassigned).length,
      unassignedRequests: all.filter((row) => row.unassigned).reduce((sum, row) => sum + row.requests, 0),
      totalRequests,
      totalTokens,
      credits: summaryCredits.credits === null ? null : round4(summaryCredits.credits),
      creditsByUnit: Object.fromEntries(Object.entries(summaryCredits.credits_by_unit).map(([unit, amount]) => [unit, round4(amount)])),
      estimatedAmount,
      estimatedAmountsByCurrency: amountsObject(amountsByCurrency),
      officialAmount,
      officialAmountsByCurrency: amountsObject(officialAmountsByCurrency),
      assumedAmount,
      assumedAmountsByCurrency: amountsObject(assumedAmountsByCurrency),
      currencies,
      currency: currencies.length === 1 ? currencies[0] : null,
      priceVersions: [...priceVersions].sort(),
      priceFetchedAt,
      priceSources: [...priceSources].sort(),
      unpricedModels: unpricedModels.size,
      unpricedModelNames: [...unpricedModels].sort().slice(0, 12),
      pricedTokenRatio: totalTokens ? pricedTokens / totalTokens : null,
      peakSplit: hasPeakRule,
      peakCalendarVersions: [...peakCalendarVersions].sort(),
      peakCalendarCovered: hasPeakRule ? !peakCalendarUncovered : null,
      peakCalendarUncoveredRows: all.filter((row) => row.peak_calendar_covered === false).length,
      missingPriceFields: [...missingFields],
      note: '成本列与模型成本视图同口径（价目表 + 峰谷逐小时 + cache/reasoning 子集不重复计费）；无价目模型只贡献 token 与“未定价”列，不计入金额；积分单列不折算，Qoder CN 新版按轮次实扣并入且不增加请求数；跨源 token 不直接加总；跨币种不提供单一合计',
    },
  };
}

function flagString(flags, key) {
  return typeof flags?.[key] === 'string' ? flags[key] : null;
}
