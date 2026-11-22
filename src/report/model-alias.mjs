// Model alias mapping: editors report the same model under different strings
// (provider prefixes, channel suffixes, internal routing ids), which fragments
// the cost view into one row per spelling. A config map folds those variants
// onto one canonical name at query time — raw rows in the database stay
// untouched (只读采集纪律), and mapping asserts "same model, same price": a
// variant mapped onto a priced canonical inherits its price row, otherwise the
// folded row stays honestly 未定价. Keys match case-insensitively (the same
// reading as normalizePriceKey) so sloppy casing still folds.
import { normalizePriceKey } from '../pricing/store.mjs';

// normalized key → { canonical, raw }: canonical drives display and price
// lookup, raw keeps the original spelling for the filter's SQL IN list.
export function modelAliasMap(config) {
  const source = config?.modelAliases ?? {};
  const map = new Map();
  for (const [key, value] of Object.entries(source)) {
    const canonical = typeof value === 'string' ? value.trim() : '';
    const normalized = normalizePriceKey(key);
    if (!canonical || !normalized || normalizePriceKey(canonical) === normalized) continue;
    map.set(normalized, { canonical, raw: key.trim() });
  }
  return map;
}

// Canonical reading of one event: config key match on display first (what the
// source claims to show), then raw (what the API actually carried). No match
// falls back to the stored name untouched.
export function canonicalModelName(aliasMap, { modelDisplay = null, modelRaw = null, fallback = null }) {
  for (const candidate of [modelDisplay, modelRaw]) {
    const hit = aliasMap.get(normalizePriceKey(candidate));
    if (hit) return hit.canonical;
  }
  return fallback;
}

// Reverse expansion for the model filter: selecting a canonical name must land
// on every raw spelling mapped onto it (same drill-down contract as the
// project filter), plus the selected string itself for rows stored clean.
export function rawModelNamesFor(aliasMap, selected) {
  const wanted = normalizePriceKey(selected);
  const names = new Set([selected]);
  if (wanted) {
    for (const entry of aliasMap.values()) {
      if (normalizePriceKey(entry.canonical) === wanted) names.add(entry.raw);
    }
  }
  return [...names];
}
