// Persistence for price rows. One row per model per price version; every known
// alias of that model (adapter raw ids, provider-prefixed names, display names)
// lives in aliases_json, so matching stays exact instead of fuzzy.
export function normalizePriceKey(value) {
  const text = String(value ?? '').trim().toLowerCase();
  return text || null;
}

export function parseAliases(row) {
  if (!row?.aliases_json) return [];
  try {
    const parsed = JSON.parse(row.aliases_json);
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

// Latest row per model_key wins: fetched_at first, then insertion order. Version
// strings are kept for display, never used for sorting (a re-fetch of the same
// list under a new version must supersede the old row).
export function effectivePrices(db) {
  const rows = db.prepare('SELECT * FROM model_price ORDER BY fetched_at DESC, id DESC').all();
  const byKey = new Map();
  for (const row of rows) if (!byKey.has(row.model_key)) byKey.set(row.model_key, row);
  return byKey;
}

export function buildPriceIndex(priceRows) {
  const index = new Map();
  for (const row of priceRows.values()) {
    const canonical = normalizePriceKey(row.model_key);
    if (canonical) index.set(canonical, row);
    for (const alias of parseAliases(row)) {
      const key = normalizePriceKey(alias);
      if (key && !index.has(key)) index.set(key, row);
    }
  }
  return index;
}

// Exact alias match only: raw id first, then display name. No prefix stripping
// or fuzzy similarity — a wrong price silently attached to the wrong model is
// worse than an explicit "未定价".
export function resolvePrice(index, { modelRaw = null, modelDisplay = null } = {}) {
  for (const candidate of [modelRaw, modelDisplay]) {
    const key = normalizePriceKey(candidate);
    if (key && index.has(key)) return index.get(key);
  }
  return null;
}

function basePrices(entry) {
  const offpeak = entry.offpeak ?? entry;
  return {
    input: offpeak.input,
    output: offpeak.output,
    cacheRead: offpeak.cacheRead ?? null,
    cacheWrite: offpeak.cacheWrite ?? null,
    reasoning: offpeak.reasoning ?? entry.reasoning ?? null,
  };
}

function peakRuleJson(entry) {
  if (!entry.peak && !entry.offpeak) return null;
  const rule = {
    timezone: entry.peakRule?.timezone ?? 'Asia/Shanghai',
    weekdays: entry.peakRule?.weekdays ?? [1, 2, 3, 4, 5],
    windows: entry.peakRule?.windows ?? [['09:00', '12:00'], ['14:00', '18:00']],
    peak: entry.peak ?? entry,
    offpeak: entry.offpeak ?? entry,
  };
  if (entry.peakRule?.note) rule.note = entry.peakRule.note;
  return JSON.stringify(rule);
}

export function upsertPriceRow(db, row) {
  const existing = db
    .prepare('SELECT id FROM model_price WHERE model_key = ? AND version = ?')
    .get(row.modelKey, row.version);
  db.prepare(
    `INSERT INTO model_price
       (model_key, currency, unit, input_price, output_price, cache_read_price, cache_write_price,
        reasoning_price, peak_rule_json, version, source_url, fetched_at, confidence, note, aliases_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(model_key, version) DO UPDATE SET
       currency = excluded.currency,
       unit = excluded.unit,
       input_price = excluded.input_price,
       output_price = excluded.output_price,
       cache_read_price = excluded.cache_read_price,
       cache_write_price = excluded.cache_write_price,
       reasoning_price = excluded.reasoning_price,
       peak_rule_json = excluded.peak_rule_json,
       source_url = excluded.source_url,
       fetched_at = excluded.fetched_at,
       confidence = excluded.confidence,
       note = excluded.note,
       aliases_json = excluded.aliases_json`,
  ).run(
    row.modelKey,
    row.currency,
    row.unit,
    row.input,
    row.output,
    row.cacheRead ?? null,
    row.cacheWrite ?? null,
    row.reasoning ?? null,
    row.peakRuleJson ?? null,
    row.version,
    row.sourceUrl ?? null,
    row.fetchedAt,
    row.confidence ?? 'official',
    row.note ?? null,
    row.aliasesJson ?? null,
  );
  return existing ? 'updated' : 'inserted';
}

// Seeding is idempotent: re-running the same catalog rewrites the same rows in
// place (same model_key + version), so counts never inflate and stale prices
// stay inspectable until a new version supersedes them.
export function seedCatalog(db, catalog) {
  const counts = { inserted: 0, updated: 0 };
  for (const entry of catalog.models) {
    const base = basePrices(entry);
    const result = upsertPriceRow(db, {
      modelKey: entry.key,
      currency: catalog.currency,
      unit: catalog.unit,
      input: base.input,
      output: base.output,
      cacheRead: base.cacheRead,
      cacheWrite: base.cacheWrite,
      reasoning: base.reasoning,
      peakRuleJson: peakRuleJson(entry),
      version: catalog.version,
      sourceUrl: entry.source ?? catalog.source ?? null,
      fetchedAt: catalog.fetchedAt,
      confidence: entry.confidence ?? 'official',
      note: entry.note ?? null,
      aliasesJson: JSON.stringify((entry.keys ?? []).filter((key) => key !== entry.key)),
    });
    counts[result] += 1;
  }
  return { version: catalog.version, currency: catalog.currency, unit: catalog.unit, models: catalog.models.length, ...counts };
}

export function latestPriceSummary(db) {
  const rows = [...effectivePrices(db).values()];
  return rows.map((row) => ({
    modelKey: row.model_key,
    currency: row.currency,
    unit: row.unit,
    input: row.input_price,
    output: row.output_price,
    cacheRead: row.cache_read_price,
    cacheWrite: row.cache_write_price,
    reasoning: row.reasoning_price,
    peakPriced: Boolean(row.peak_rule_json),
    version: row.version,
    fetchedAt: row.fetched_at,
    confidence: row.confidence,
    sourceUrl: row.source_url,
    note: row.note,
    aliases: parseAliases(row),
  }));
}
