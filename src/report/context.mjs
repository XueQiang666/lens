import { buildModelFilter } from '../pricing/model-identity.mjs';
import { parseRange } from '../time.mjs';
import { addCreditUnit, creditView } from './credits.mjs';
import { normalizeProjectKey, shortNameMerges, canonicalProjectKey } from './project-key.mjs';

export function flagString(flags, key) {
  return typeof flags?.[key] === 'string' ? flags[key] : null;
}

export function buildFilters(flags, config, db = null, { includeTime = true } = {}) {
  const where = [];
  const params = [];
  const source = flagString(flags, 'source');
  if (source) {
    where.push('source = ?');
    params.push(source);
  }
  const model = flagString(flags, 'model');
  if (model) {
    const filter = buildModelFilter(config, model, { source, provider: flagString(flags, 'provider'), db });
    where.push(filter.sql);
    params.push(...filter.params);
  }
  const project = flagString(flags, 'project');
  if (project) {
    const refs = db ? rawProjectRefsFor(db, project) : null;
    if (refs && refs.length) {
      const named = [...new Set(refs.filter((ref) => ref.key !== null).map((ref) => ref.key))];
      const nullPaths = new Map();
      for (const ref of refs) {
        if (ref.key === null) nullPaths.set(ref.path === null ? '\u0000' : String(ref.path), ref.path);
      }
      const parts = [];
      if (named.length) {
        parts.push(`project_key IN (${named.map(() => '?').join(', ')})`);
        params.push(...named);
      }
      for (const path of nullPaths.values()) {
        if (path === null) {
          parts.push('(project_key IS NULL AND project_path IS NULL)');
        } else {
          parts.push('(project_key IS NULL AND project_path = ?)');
          params.push(path);
        }
      }
      where.push(parts.length ? `(${parts.join(' OR ')})` : '0');
    } else {
      where.push('project_key = ?');
      params.push(project);
    }
  }
  const session = flagString(flags, 'session');
  if (session) {
    where.push('session_id = ?');
    params.push(session);
  }
  const agent = flagString(flags, 'agent');
  if (agent) {
    where.push('agent_role = ?');
    params.push(agent);
  }
  const status = flagString(flags, 'status');
  if (status) {
    where.push('status = ?');
    params.push(status);
  }
  const stopReason = flagString(flags, 'stop-reason');
  if (stopReason) {
    where.push('stop_reason = ?');
    params.push(stopReason);
  }
  const quality = flagString(flags, 'quality');
  if (quality) {
    where.push('token_quality = ?');
    params.push(quality);
  }
  const timingQuality = flagString(flags, 'timing-quality');
  if (timingQuality) {
    where.push('timing_quality = ?');
    params.push(timingQuality);
  }
  const range = includeTime
    ? parseRange({
        range: flagString(flags, 'range') ?? 'all',
        since: flagString(flags, 'since'),
        until: flagString(flags, 'until'),
        timezone: config.timezone,
      })
    : { label: 'all', since: null, until: null };
  if (range.since) {
    where.push('ts_utc >= ?');
    params.push(range.since);
  }
  if (range.until) {
    where.push('ts_utc <= ?');
    params.push(range.until);
  }
  return { clause: where.length ? `WHERE ${where.join(' AND ')}` : '', params, range };
}

export function buildCreditFilter(flags, config, db, options) {
  if (flagString(flags, 'stop-reason')) return { clause: 'WHERE 0', params: [] };
  const creditFlags = { ...flags };
  delete creditFlags['stop-reason'];
  return buildFilters(creditFlags, config, db, options);
}

export function addCreditTotals(db, rows, { flags, config, groupBy, keyFields, limit = null, sort = null }) {
  const { clause, params } = buildFilters(flags, config, db);
  const keyOf = (row) => JSON.stringify(keyFields.map((field) => row[field] ?? null));
  const byKey = new Map(rows.map((row) => [keyOf(row), row]));
  for (const row of rows) row.credits_by_unit = Object.create(null);
  const usageCredits = db
    .prepare(`SELECT ${groupBy}, COALESCE(credit_unit, '') AS credit_unit, COALESCE(SUM(credits), 0) AS credits
              FROM usage_event ${clause} GROUP BY ${groupBy}, credit_unit`)
    .all(...params);
  for (const credit of usageCredits) {
    const row = byKey.get(keyOf(credit));
    if (row) addCreditUnit(row, credit.credits, credit.credit_unit);
  }
  const { clause: creditClause, params: creditParams } = buildCreditFilter(flags, config, db);
  const credits = db
    .prepare(`SELECT ${groupBy}, COALESCE(credit_unit, '') AS credit_unit, COALESCE(SUM(credits), 0) AS credits,
                     MIN(ts_utc) AS first_ts, MAX(ts_utc) AS last_ts
              FROM credit_event ${creditClause} GROUP BY ${groupBy}, credit_unit`)
    .all(...creditParams);
  for (const credit of credits) {
    const key = keyOf(credit);
    const amount = Number(credit.credits) || 0;
    let row = byKey.get(key);
    if (!row) {
      row = {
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
        avg_ttft_ms: null,
        avg_duration_ms: null,
        avg_output_tps: null,
        first_ts: credit.first_ts,
        last_ts: credit.last_ts,
      };
      for (const field of keyFields) row[field] = credit[field] ?? null;
      rows.push(row);
      byKey.set(key, row);
    }
    addCreditUnit(row, amount, credit.credit_unit);
  }
  // Credit-only groups are appended above. Apply ordering and the row limit
  // only after that merge, or a limited report can grow past its limit (D135).
  if (sort) rows.sort(sort);
  if (limit !== null && limit !== undefined) {
    const cap = Number(limit);
    if (Number.isFinite(cap) && cap >= 0) rows.splice(Math.trunc(cap));
  }
  for (const row of rows) Object.assign(row, creditView(row));
}

const HOUR_FORMATTERS = new Map();
export function localHourOf(iso, timezone) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  let formatter = HOUR_FORMATTERS.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', hour12: false });
    HOUR_FORMATTERS.set(timezone, formatter);
  }
  const value = Number(formatter.format(date));
  return Number.isFinite(value) ? (value === 24 ? 0 : value) : null;
}

const DOW_INDEX = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
const DOW_FORMATTERS = new Map();
export function localDowOf(iso, timezone) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  let formatter = DOW_FORMATTERS.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, weekday: 'short' });
    DOW_FORMATTERS.set(timezone, formatter);
  }
  return DOW_INDEX[formatter.format(date)] ?? null;
}

function rawProjectRefsFor(db, normalizedKey) {
  const wanted = normalizedKey === '(未归属)' ? null : normalizedKey;
  const rows = db.prepare(`SELECT project_key, project_path FROM usage_event
    UNION SELECT project_key, project_path FROM credit_event`).all();
  // A null key is not an identity by itself: two sources can omit the key for
  // different directories. Normalize each (key, path) pair, never a Map keyed
  // only by project_key, or the last NULL path overwrites all the others (D134).
  const normalizedByRef = new Map();
  for (const row of rows) {
    const ref = JSON.stringify([row.project_key, row.project_path]);
    normalizedByRef.set(ref, normalizeProjectKey(row.project_key, row.project_path));
  }
  const merges = shortNameMerges([...normalizedByRef.values()].filter(Boolean));
  const refs = new Map();
  for (const row of rows) {
    const normalized = normalizedByRef.get(JSON.stringify([row.project_key, row.project_path]));
    const display = normalized === null ? null : canonicalProjectKey(normalized, merges);
    if (display !== wanted) continue;
    refs.set(JSON.stringify([row.project_key, row.project_path]), { key: row.project_key, path: row.project_path });
  }
  return [...refs.values()];
}
