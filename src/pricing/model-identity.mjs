export function normalizeModelKey(value) {
  const text = String(value ?? '').trim().toLowerCase();
  return text || null;
}

function clean(value) {
  const text = String(value ?? '').trim();
  return text || null;
}

export function modelIdentityRules(config) {
  const rules = [];
  for (const entry of Array.isArray(config?.modelMappings) ? config.modelMappings : []) {
    if (!entry || typeof entry !== 'object') continue;
    const raw = clean(entry.raw);
    const display = clean(entry.display);
    const model = clean(entry.model);
    if ((!raw && !display) || !model) continue;
    if (!clean(entry.name) && [raw, display].every((name) => !name || normalizeModelKey(name) === normalizeModelKey(model))) continue;
    rules.push({
      source: clean(entry.source),
      provider: clean(entry.provider),
      raw,
      display,
      model,
      name: clean(entry.name),
    });
  }
  for (const [key, value] of Object.entries(config?.modelAliases ?? {})) {
    const raw = clean(key);
    const model = typeof value === 'string' ? clean(value) : null;
    if (!raw || !model || normalizeModelKey(raw) === normalizeModelKey(model)) continue;
    rules.push({ source: null, provider: null, raw, display: raw, model, name: model, anyName: true });
  }
  return rules;
}

function matches(rule, event) {
  if (rule.anyName) {
    return normalizeModelKey(event.raw) === normalizeModelKey(rule.raw)
      || normalizeModelKey(event.display) === normalizeModelKey(rule.display);
  }
  for (const [field, value] of [['source', rule.source], ['provider', rule.provider], ['raw', rule.raw], ['display', rule.display]]) {
    if (value && normalizeModelKey(event[field]) !== normalizeModelKey(value)) return false;
  }
  return true;
}

function specificity(rule) {
  return (rule.source ? 8 : 0) + (rule.provider ? 4 : 0) + (rule.raw ? 2 : 0) + (rule.display ? 1 : 0);
}

// SQLite expression/parameter limits are far above this; 2000 dimensions is
// already an implausible alias fan-out. Fail loudly instead of building a
// pathological OR tree (S27).
const MAX_MODEL_FILTER_DIMENSIONS = 2000;

export function buildModelFilter(config, selected, { source = null, provider = null, db = null } = {}) {
  const wanted = normalizeModelKey(selected);
  const rules = modelIdentityRules(config);
  if (db && rules.length) {
    const dimensions = [
      ...db.prepare(
        `SELECT source, provider, model_raw, model_display
         FROM usage_event
         GROUP BY source, provider, model_raw, model_display`,
      ).all(),
      ...db.prepare(
        `SELECT source, provider, model_raw, model_display
         FROM credit_event
         GROUP BY source, provider, model_raw, model_display`,
      ).all(),
    ];
    const rows = [...new Map(dimensions.map((row) => [JSON.stringify([row.source, row.provider, row.model_raw, row.model_display]), row])).values()];
    const parts = [];
    const params = [];
    const seen = new Set();
    for (const row of rows) {
      if (source && normalizeModelKey(row.source) !== normalizeModelKey(source)) continue;
      if (provider && normalizeModelKey(row.provider) !== normalizeModelKey(provider)) continue;
      const identity = resolveModelIdentity(config, {
        source: row.source,
        provider: row.provider,
        modelRaw: row.model_raw,
        modelDisplay: row.model_display,
      });
      if (normalizeModelKey(identity.modelKey) !== wanted && normalizeModelKey(identity.display) !== wanted) continue;
      const conditions = [];
      const values = [];
      for (const field of ['source', 'provider', 'model_raw', 'model_display']) {
        if (row[field] === null) {
          conditions.push(`${field} IS NULL`);
        } else {
          conditions.push(`${field} = ? COLLATE NOCASE`);
          values.push(row[field]);
        }
      }
      const key = JSON.stringify([conditions, values]);
      if (seen.has(key)) continue;
      seen.add(key);
      parts.push(`(${conditions.join(' AND ')})`);
      params.push(...values);
    }
    if (parts.length > MAX_MODEL_FILTER_DIMENSIONS) {
      throw new Error(`model filter matches ${parts.length} dimensions; refusing to build a pathological predicate`);
    }
    return { sql: parts.length ? `(${parts.join(' OR ')})` : '0', params };
  }

  const globalNames = new Set([selected]);
  const scoped = [];
  for (const rule of rules) {
    if (normalizeModelKey(rule.model) !== wanted && normalizeModelKey(rule.name) !== wanted) continue;
    if (!rule.source && !rule.provider) {
      globalNames.add(rule.raw);
      globalNames.add(rule.display);
      continue;
    }
    if (source && rule.source && normalizeModelKey(source) !== normalizeModelKey(rule.source)) continue;
    if (provider && rule.provider && normalizeModelKey(provider) !== normalizeModelKey(rule.provider)) continue;
    scoped.push(rule);
  }

  const parts = [];
  const params = [];
  const names = [...globalNames].filter(Boolean);
  if (names.length === 1 && scoped.length === 0) {
    return { sql: '(model_display = ? OR model_raw = ?)', params: [names[0], names[0]] };
  }
  const placeholders = names.map(() => '?').join(', ');
  parts.push(`(model_display COLLATE NOCASE IN (${placeholders}) OR model_raw COLLATE NOCASE IN (${placeholders}))`);
  params.push(...names, ...names);

  for (const rule of scoped) {
    const conditions = [];
    if (rule.source) {
      conditions.push('source = ? COLLATE NOCASE');
      params.push(rule.source);
    }
    if (rule.provider) {
      conditions.push('provider = ? COLLATE NOCASE');
      params.push(rule.provider);
    }
    const ruleNames = [...new Set([rule.raw, rule.display].filter(Boolean))];
    const rulePlaceholders = ruleNames.map(() => '?').join(', ');
    conditions.push(`(model_display COLLATE NOCASE IN (${rulePlaceholders}) OR model_raw COLLATE NOCASE IN (${rulePlaceholders}))`);
    params.push(...ruleNames, ...ruleNames);
    parts.push(`(${conditions.join(' AND ')})`);
  }
  return { sql: `(${parts.join(' OR ')})`, params };
}

export function resolveModelIdentity(config, event = {}) {
  const raw = clean(event.modelRaw);
  const display = clean(event.modelDisplay);
  const source = clean(event.source);
  const provider = clean(event.provider);
  let selected = null;
  let selectedScore = -1;
  for (const rule of modelIdentityRules(config)) {
    if (!matches(rule, { source, provider, raw, display })) continue;
    const score = specificity(rule);
    if (score <= selectedScore) continue;
    selected = rule;
    selectedScore = score;
  }
  return {
    modelKey: selected?.model ?? display ?? raw,
    display: selected?.name ?? selected?.model ?? display ?? raw,
    raw,
    displayName: display,
    source,
    provider,
    matched: Boolean(selected),
  };
}
