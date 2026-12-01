// Price catalog: a reviewable data file, not hard-coded prices. Every entry
// carries the official price version, the fetch instant and its source URL so
// a cost figure can always be traced back to "which list, from when".
import { readFileSync } from 'node:fs';

export const DEFAULT_CATALOG_PATH = new URL('../../pricing/catalog.json', import.meta.url);

export function loadCatalog(file = DEFAULT_CATALOG_PATH) {
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  return validateCatalog(raw);
}

export function validateCatalog(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object') throw new Error('price catalog must be an object');
  if (typeof raw.currency !== 'string' || raw.currency.length !== 3) errors.push('currency must be a 3-letter code');
  if (typeof raw.unit !== 'string' || !raw.unit) errors.push('unit is required');
  if (typeof raw.version !== 'string' || !raw.version) errors.push('version is required');
  if (!raw.fetchedAt || Number.isNaN(Date.parse(raw.fetchedAt))) errors.push('fetchedAt must be an ISO timestamp');
  if (!Array.isArray(raw.models) || raw.models.length === 0) errors.push('models must be a non-empty array');

  const seen = new Set();
  for (const [index, model] of (raw.models ?? []).entries()) {
    const at = `models[${index}]`;
    if (!model?.key) errors.push(`${at}.key is required`);
    if (seen.has(model?.key)) errors.push(`${at}.key duplicated: ${model.key}`);
    seen.add(model?.key);
    if (!Array.isArray(model?.keys) || model.keys.length === 0) errors.push(`${at}.keys must list at least one alias`);
    const peak = model?.peak ?? model;
    const offpeak = model?.offpeak ?? model;
    for (const [label, price] of [['peak', peak], ['offpeak', offpeak]]) {
      if (!Number.isFinite(price?.input) || !Number.isFinite(price?.output)) {
        errors.push(`${at}.${label} needs numeric input/output price`);
      }
      for (const field of ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning']) {
        const value = price?.[field];
        if (value === null || value === undefined) continue;
        if (!Number.isFinite(value) || value < 0) {
          errors.push(`${at}.${label}.${field} must be a non-negative number`);
        }
      }
    }
    if (model?.confidence && !['official', 'assumed'].includes(model.confidence)) {
      errors.push(`${at}.confidence must be official|assumed`);
    }
  }
  if (errors.length) throw new Error(`invalid price catalog: ${errors.join('; ')}`);
  return raw;
}
