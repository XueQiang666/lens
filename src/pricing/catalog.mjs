// Price catalog: a reviewable data file, not hard-coded prices. Every entry
// carries the official price version, the fetch instant and its source URL so
// a cost figure can always be traced back to "which list, from when".
import { readFileSync } from 'node:fs';

export const DEFAULT_CATALOG_PATH = new URL('../../pricing/catalog.json', import.meta.url);

export function loadCatalog(file = DEFAULT_CATALOG_PATH) {
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  return validateCatalog(raw);
}

function validClock(value) {
  const match = typeof value === 'string' ? /^(\d{2}):(\d{2})$/.exec(value) : null;
  if (!match) return false;
  return Number(match[1]) >= 0 && Number(match[1]) <= 23 && Number(match[2]) >= 0 && Number(match[2]) <= 59;
}

export function validatePeakRule(rule, label = 'peakRule') {
  const errors = [];
  if (rule.windows !== undefined) {
    if (!Array.isArray(rule.windows) || rule.windows.length === 0
      || rule.windows.some((window) => !Array.isArray(window) || window.length !== 2 || !validClock(window[0]) || !validClock(window[1]))) {
      errors.push(`${label}.windows must be [["HH:MM","HH:MM"], ...]`);
    }
  }
  if (rule.weekdays !== undefined
    && (!Array.isArray(rule.weekdays) || rule.weekdays.some((day) => !Number.isInteger(day) || day < 0 || day > 6))) {
    errors.push(`${label}.weekdays must list integers 0..6`);
  }
  return errors;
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
  const aliases = new Map();
  for (const [index, model] of (raw.models ?? []).entries()) {
    const at = `models[${index}]`;
    if (!model?.key) errors.push(`${at}.key is required`);
    if (seen.has(model?.key)) errors.push(`${at}.key duplicated: ${model.key}`);
    seen.add(model?.key);
    if (!Array.isArray(model?.keys) || model.keys.length === 0) errors.push(`${at}.keys must list at least one alias`);
    for (const alias of [model?.key, ...(Array.isArray(model?.keys) ? model.keys : [])]) {
      const normalized = typeof alias === 'string' ? alias.trim().toLowerCase() : '';
      if (!normalized) continue;
      const owner = aliases.get(normalized);
      if (owner && owner !== model.key) errors.push(`${at}.keys alias ${alias} is already owned by ${owner}`);
      else aliases.set(normalized, model.key);
    }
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
    if (model?.peakRule) errors.push(...validatePeakRule(model.peakRule, `${at}.peakRule`));
  }
  if (errors.length) throw new Error(`invalid price catalog: ${errors.join('; ')}`);
  return raw;
}
