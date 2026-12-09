// Persistence for price rows. One row per model per price version; every known
// alias of that model (adapter raw ids, provider-prefixed names, display names)
// lives in aliases_json, so matching stays exact instead of fuzzy.
import { normalizeModelKey } from './model-identity.mjs';
import { validatePeakRule } from './catalog.mjs';

export function parseAliases(row) {
  if (!row?.aliases_json) return [];
  try {
    const parsed = JSON.parse(row.aliases_json);
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

// Latest row per model/channel wins, except a manual row always outranks a
// catalog row in the same scope. Version strings remain provenance, not sort
// keys, so re-fetching the same list still supersedes the previous snapshot.
export function effectivePrices(db) {
  const rows = db.prepare('SELECT * FROM model_price').all();
  // ISO offsets are not lexicographically ordered ("10:00+08:00" is 02:00Z).
  const instant = (value) => {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
  };
  rows.sort((a, b) => instant(b.fetched_at) - instant(a.fetched_at) || Number(b.id) - Number(a.id));
  const byScope = new Map();
  for (const row of rows) {
    const key = JSON.stringify([
      normalizeModelKey(row.model_key),
      normalizeModelKey(row.source),
      normalizeModelKey(row.provider),
    ]);
    const existing = byScope.get(key);
    if (!existing || Number(row.is_manual) > Number(existing.is_manual)) byScope.set(key, row);
  }
  return byScope;
}

export function buildPriceIndex(priceRows) {
  const rows = priceRows instanceof Map ? priceRows.values() : priceRows;
  return [...rows].map((row) => {
    const keys = new Set();
    for (const value of [row.model_key, ...parseAliases(row)]) {
      const key = normalizeModelKey(value);
      if (key) keys.add(key);
    }
    return { row, keys };
  });
}

function scopeMatches(row, { source = null, provider = null } = {}) {
  const wantedSource = normalizeModelKey(source);
  const wantedProvider = normalizeModelKey(provider);
  if (row.source && normalizeModelKey(row.source) !== wantedSource) return false;
  if (row.provider && normalizeModelKey(row.provider) !== wantedProvider) return false;
  return true;
}

function scopeRank(row) {
  return (row.source ? 2 : 0) + (row.provider ? 1 : 0);
}

function isNewer(candidate, current) {
  if (!current) return true;
  const candidateMs = Date.parse(candidate.fetched_at);
  const currentMs = Date.parse(current.fetched_at);
  const left = Number.isFinite(candidateMs) ? candidateMs : Number.NEGATIVE_INFINITY;
  const right = Number.isFinite(currentMs) ? currentMs : Number.NEGATIVE_INFINITY;
  if (left !== right) return left > right;
  return Number(candidate.id) > Number(current.id);
}

// Exact, case-insensitive matches only. A mapped canonical model is preferred
// as a name, while source/provider specificity decides which channel rate applies.
// Manual priority is evaluated before scope and recency so automatic refreshes
// can never silently replace a user correction.
export function resolvePrice(index, identity = {}) {
  // `resolveModelIdentity` reports the raw/display names as `raw`/`displayName`;
  // older call sites hand in `modelRaw`/`modelDisplay`. Accept either spelling so
  // an unmapped model can still match a price row keyed by its raw name.
  const raw = identity.raw ?? identity.modelRaw;
  const display = identity.displayName ?? identity.modelDisplay;
  const names = identity.matched
    ? [identity.modelKey]
    : [identity.modelKey, raw, display];
  const normalizedNames = names.map(normalizeModelKey).filter(Boolean);
  let selected = null;
  let selectedRank = null;
  for (const entry of index) {
    const { row } = entry;
    if (!scopeMatches(row, identity)) continue;
    const nameRank = normalizedNames.findIndex((name) => entry.keys.has(name));
    if (nameRank === -1) continue;
    const rank = [
      Number(row.is_manual) ? 1 : 0,
      scopeRank(row),
      -nameRank,
    ];
    if (!selectedRank || rank[0] > selectedRank[0]
      || (rank[0] === selectedRank[0] && rank[1] > selectedRank[1])
      || (rank[0] === selectedRank[0] && rank[1] === selectedRank[1] && rank[2] > selectedRank[2])
      || (rank[0] === selectedRank[0] && rank[1] === selectedRank[1] && rank[2] === selectedRank[2] && isNewer(row, selected))) {
      selected = row;
      selectedRank = rank;
    }
  }
  return selected;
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
    excludeHolidays: entry.peakRule?.excludeHolidays ?? true,
    weekdays: entry.peakRule?.weekdays ?? [1, 2, 3, 4, 5],
    windows: entry.peakRule?.windows ?? [['09:00', '12:00'], ['14:00', '18:00']],
    peak: entry.peak ?? entry,
    offpeak: entry.offpeak ?? entry,
  };
  if (entry.peakRule?.note) rule.note = entry.peakRule.note;
  const ruleErrors = validatePeakRule(rule, 'peakRule');
  if (ruleErrors.length) throw new Error(`invalid peak rule: ${ruleErrors.join('; ')}`);
  return JSON.stringify(rule);
}

function assertNonNegativePrice(value, label) {
  // A missing side is an explicit partial price (D27), not an invalid one.
  if (value === null || value === undefined) return;
  if (!Number.isFinite(value) || value < 0) throw new Error(`${label} must be a non-negative number`);
}

export function upsertPriceRow(db, row) {
  const modelKey = normalizeModelKey(row.modelKey);
  if (!modelKey) throw new Error('modelKey is required');
  if (row.unit !== '1M tokens') throw new Error('unit must be 1M tokens');
  if (row.fetchedAt !== undefined && row.fetchedAt !== null && Number.isNaN(Date.parse(row.fetchedAt))) {
    throw new Error('fetchedAt must be a valid ISO timestamp');
  }
  assertNonNegativePrice(row.input, 'input price');
  assertNonNegativePrice(row.output, 'output price');
  for (const [label, value] of [['cacheRead price', row.cacheRead], ['cacheWrite price', row.cacheWrite], ['reasoning price', row.reasoning]]) {
    if (value !== null && value !== undefined) assertNonNegativePrice(value, label);
  }
  const source = normalizeModelKey(row.source) ?? '';
  const provider = normalizeModelKey(row.provider) ?? '';
  const existing = db
    .prepare('SELECT id, is_manual FROM model_price WHERE model_key = ? AND version = ? AND source = ? AND provider = ?')
    .get(modelKey, row.version, source, provider);
  if (existing?.is_manual && !row.isManual) return 'skipped-manual';
  db.prepare(
    `INSERT INTO model_price
       (model_key, source, provider, is_manual, currency, unit, input_price, output_price, cache_read_price, cache_write_price,
        reasoning_price, peak_rule_json, version, source_url, fetched_at, confidence, note, aliases_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(model_key, version, source, provider) DO UPDATE SET
       is_manual = excluded.is_manual,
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
    modelKey,
    source,
    provider,
    row.isManual ? 1 : 0,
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

export function deleteManualPrice(db, { modelKey, source = '', provider = '', version } = {}) {
  const result = db.prepare(
    `DELETE FROM model_price
     WHERE model_key = ? AND source = ? AND provider = ? AND version = ? AND is_manual = 1`,
  ).run(
    normalizeModelKey(modelKey),
    normalizeModelKey(source) ?? '',
    normalizeModelKey(provider) ?? '',
    String(version ?? ''),
  );
  return Number(result.changes) || 0;
}

// Seeding is idempotent: re-running the same catalog rewrites the same rows in
// place (same model_key + version), so counts never inflate and stale prices
// stay inspectable until a new version supersedes them.
export function seedCatalog(db, catalog) {
  const counts = { inserted: 0, updated: 0, skippedManual: 0 };
  const ownsTransaction = !db.isTransaction;
  if (ownsTransaction) db.exec('BEGIN IMMEDIATE');
  try {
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
      if (result === 'inserted' || result === 'updated') counts[result] += 1;
      else if (result === 'skipped-manual') counts.skippedManual += 1;
    }
    if (ownsTransaction) db.exec('COMMIT');
  } catch (error) {
    if (ownsTransaction && db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
  return { version: catalog.version, currency: catalog.currency, unit: catalog.unit, models: catalog.models.length, ...counts };
}

export function latestPriceSummary(db) {
  const rows = [...effectivePrices(db).values()];
  return rows.map((row) => ({
    modelKey: row.model_key,
    source: row.source,
    provider: row.provider,
    isManual: Boolean(row.is_manual),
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
