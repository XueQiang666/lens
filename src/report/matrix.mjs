// Project x source matrix: the analysis-layer view that answers "which repo
// burns the most money". Rows are projects (normalized across adapters), columns
// are editors, cells carry tokens / requests / credits, and the cost column is
// computed from the same price table and peak rule as the model cost view — the
// matrix never re-derives money from tokens by itself.
import { normalizeProjectKey } from './project-key.mjs';
import { effectivePrices, buildPriceIndex, resolvePrice } from '../pricing/store.mjs';
import { timezoneOffsetModifier } from '../pricing/peak.mjs';
import { costForBucket } from '../pricing/cost.mjs';

const TOKEN_FIELDS = ['input_tokens', 'cache_read_tokens', 'cache_write_tokens', 'output_tokens', 'reasoning_tokens', 'total_tokens'];

function round4(value) {
  return Math.round(value * 10000) / 10000;
}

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
    estimated_requests: 0,
    estimated_amount: 0,
    priced_tokens: 0,
    unpriced_tokens: 0,
    peak_amount: 0,
    offpeak_amount: 0,
  };
}

function addInto(target, row, amount, period) {
  target.requests += Number(row.requests) || 0;
  for (const field of TOKEN_FIELDS) target[field] += Number(row[field]) || 0;
  target.credits += Number(row.credits) || 0;
  target.estimated_requests += Number(row.estimated_requests) || 0;
  if (amount === null) {
    target.unpriced_tokens += Number(row.total_tokens) || 0;
    return;
  }
  target.estimated_amount += amount;
  target.priced_tokens += Number(row.total_tokens) || 0;
  if (period === 'peak') target.peak_amount += amount;
  else if (period === 'offpeak') target.offpeak_amount += amount;
}

function mergeCell(target, from) {
  for (const field of Object.keys(emptyCell())) target[field] = (target[field] ?? 0) + (from[field] ?? 0);
}

export function buildMatrixReport(db, { clause, params, range, config, flags = {} }) {
  const priceRows = effectivePrices(db);
  const index = buildPriceIndex(priceRows);
  const offsetModifier = timezoneOffsetModifier(config.timezone ?? 'Asia/Shanghai');
  const peakSplit = Boolean(offsetModifier);
  const modifier = offsetModifier ?? '+0 hours';

  // Project x source x model x local hour: the hour bucket keeps peak pricing
  // exact, and model is needed because the price row is per model. Grouping
  // here (not per event) keeps a 60k-row database to a few thousand groups.
  const groups = db
    .prepare(
      `SELECT project_key, project_path, source,
              COALESCE(model_display, model_raw, '(未知)') AS model_name,
              model_raw, model_display,
              CAST(strftime('%w', ts_utc, ?) AS INTEGER) AS dow,
              CAST(strftime('%H', ts_utc, ?) AS INTEGER) AS hour,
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
              COUNT(DISTINCT session_id) AS sessions
       FROM usage_event ${clause}
       GROUP BY 1, 2, 3, 4, 5, 6, 7, 8`,
    )
    .all(modifier, modifier, ...params);

  const projects = new Map();
  const unpricedModels = new Set();
  const missingFields = new Set();
  const priceVersions = new Set();
  const priceSources = new Set();
  const currencies = new Set();
  let priceFetchedAt = null;
  let officialAmount = 0;
  let assumedAmount = 0;

  for (const group of groups) {
    const key = normalizeProjectKey(group.project_key, group.project_path) ?? '(未归属)';
    const acc = projects.get(key) ?? {
      project_key: key,
      total: emptyCell(),
      bySource: new Map(),
      paths: [],
      sources: new Set(),
      sessions: 0,
      first_ts: null,
      last_ts: null,
    };

    const cell = acc.bySource.get(group.source) ?? emptyCell();
    const price = resolvePrice(index, { modelRaw: group.model_raw, modelDisplay: group.model_display });
    let amount = null;
    let period = 'flat';
    if (price) {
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
        peakSplit,
      });
      amount = cost.amount;
      period = cost.period;
      for (const label of cost.missing) missingFields.add(label);
      priceVersions.add(price.version);
      if (price.source_url) priceSources.add(price.source_url);
      if (price.currency) currencies.add(price.currency);
      if (!priceFetchedAt || String(price.fetched_at) > String(priceFetchedAt)) priceFetchedAt = price.fetched_at;
      if ((price.confidence ?? 'official') === 'assumed') assumedAmount += cost.amount;
      else officialAmount += cost.amount;
    } else {
      unpricedModels.add(group.model_name);
    }

    addInto(cell, group, amount, period);
    addInto(acc.total, group, amount, period);
    acc.bySource.set(group.source, cell);

    acc.sources.add(group.source);
    acc.sessions += Number(group.sessions) || 0;
    if (group.project_path && !acc.paths.includes(group.project_path)) acc.paths.push(group.project_path);
    if (!acc.first_ts || group.first_ts < acc.first_ts) acc.first_ts = group.first_ts;
    if (!acc.last_ts || group.last_ts > acc.last_ts) acc.last_ts = group.last_ts;
    projects.set(key, acc);
  }

  // Same short-name merge rule as the project report: workbuddy derives
  // "keep-one-memory" while other adapters keep the full path; merge only when
  // exactly one longer key ends with the short name.
  const shortToFull = new Map();
  for (const key of projects.keys()) {
    const holders = [...projects.keys()].filter((other) => other !== key && other.endsWith(`-${key}`));
    const looksLikeShortName = !/^[a-z]:-/.test(key) && holders.length <= 1;
    if (looksLikeShortName && holders.length === 1) shortToFull.set(key, holders[0]);
  }
  for (const [shortName, fullKey] of shortToFull) {
    const from = projects.get(shortName);
    const to = projects.get(fullKey);
    if (!from || !to) continue;
    mergeCell(to.total, from.total);
    for (const [source, cell] of from.bySource) {
      mergeCell(to.bySource.get(source) ?? (to.bySource.set(source, emptyCell()), to.bySource.get(source)), cell);
    }
    for (const source of from.sources) to.sources.add(source);
    to.sessions += from.sessions;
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
    for (const source of sources) {
      const cell = acc.bySource.get(source);
      bySource[source] = {
        ...cell,
        estimated_amount: round4(cell.estimated_amount),
        peak_amount: round4(cell.peak_amount),
        offpeak_amount: round4(cell.offpeak_amount),
      };
    }
    return {
      project_key: acc.project_key,
      display_name: meta?.display_name || acc.paths[0] || meta?.path || acc.project_key,
      path: acc.paths[0] ?? meta?.path ?? null,
      unassigned: acc.project_key === '(未归属)',
      requests: acc.total.requests,
      input_tokens: acc.total.input_tokens,
      cache_read_tokens: acc.total.cache_read_tokens,
      cache_write_tokens: acc.total.cache_write_tokens,
      output_tokens: acc.total.output_tokens,
      reasoning_tokens: acc.total.reasoning_tokens,
      total_tokens: acc.total.total_tokens,
      credits: round4(acc.total.credits),
      sessions: acc.sessions,
      first_ts: acc.first_ts,
      last_ts: acc.last_ts,
      estimated_ratio: acc.total.requests ? acc.total.estimated_requests / acc.total.requests : null,
      estimated_amount: round4(acc.total.estimated_amount),
      priced_tokens: acc.total.priced_tokens,
      unpriced_tokens: acc.total.unpriced_tokens,
      peak_amount: round4(acc.total.peak_amount),
      offpeak_amount: round4(acc.total.offpeak_amount),
      sources,
      by_source: bySource,
    };
  });

  // Money first (that is the question), then tokens for the models we cannot
  // price yet. The unpriced tag stays visible so a zero column is not read as
  // "this repo is free".
  all.sort((a, b) => (b.estimated_amount - a.estimated_amount) || (b.total_tokens - a.total_tokens));

  const limit = Number(flagString(flags, 'limit') ?? 50);
  let rows = all.slice(0, limit);
  const unassigned = all.find((row) => row.unassigned);
  if (unassigned && !rows.includes(unassigned)) rows = [...rows, unassigned];

  const summarySources = [...new Set(all.flatMap((row) => row.sources))].sort();
  const totalRequests = all.reduce((sum, row) => sum + row.requests, 0);
  const totalTokens = all.reduce((sum, row) => sum + row.total_tokens, 0);
  const pricedTokens = all.reduce((sum, row) => sum + row.priced_tokens, 0);
  const estimatedAmount = round4(all.reduce((sum, row) => sum + row.estimated_amount, 0));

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
      credits: round4(all.reduce((sum, row) => sum + row.credits, 0)),
      estimatedAmount,
      officialAmount: round4(officialAmount),
      assumedAmount: round4(assumedAmount),
      currencies: [...currencies],
      currency: currencies.size === 1 ? [...currencies][0] : null,
      priceVersions: [...priceVersions].sort(),
      priceFetchedAt,
      priceSources: [...priceSources].sort(),
      unpricedModels: unpricedModels.size,
      unpricedModelNames: [...unpricedModels].sort().slice(0, 12),
      pricedTokenRatio: totalTokens ? pricedTokens / totalTokens : null,
      peakSplit,
      missingPriceFields: [...missingFields],
      note: '成本列与模型成本视图同口径（价目表 + 峰谷逐小时 + cache/reasoning 子集不重复计费）；无价目模型只贡献 token 与“未定价”列，不计入金额；积分单列不折算；跨源 token 不直接加总',
    },
  };
}

function flagString(flags, key) {
  return typeof flags?.[key] === 'string' ? flags[key] : null;
}
