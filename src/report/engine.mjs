// Shared report/query engine: pure functions over an open database handle.
// The CLI and the realtime HTTP API both call these, so the desktop UI and
// `lens report` can never drift apart. Output shapes are the stable JSON
// contract verified by scripts/verify-m7.mjs.

import { recentIngestRuns } from '../store/state.mjs';
import { schemaVersion } from '../db/index.mjs';
import { summarize, ratio, weekStart, monthKey, normalizeLimit } from './stats.mjs';
import { buildCostReport } from './cost.mjs';
import { buildBillingReport } from './billing.mjs';
import { buildMatrixReport } from './matrix.mjs';
import { buildActivityAggregates, buildActivityFilter, buildActivityReport } from './activity.mjs';
import { buildModelFilter, normalizeModelKey, resolveModelIdentity } from '../pricing/model-identity.mjs';
import { parseRange, localDayKey } from '../time.mjs';
import { addCreditUnit, creditView, mergeCreditUnits, safeCreditUnitLabel } from './credits.mjs';

function flagString(flags, key) {
  return typeof flags?.[key] === 'string' ? flags[key] : null;
}

// Chinese semantics for the status vocabulary, grounded in what each adapter
// actually records: WorkBuddy passes finish_flag through (interrupt/manualStop)
// and maps model_error to error; ZCode carries cancelled/error from model_usage.
export const STATUS_SEMANTICS = Object.freeze({
  completed: '请求正常完成',
  error: '请求失败：源报告错误（WorkBuddy model_error / ZCode error 状态）',
  interrupt: '生成中途被打断：响应未完整结束（WorkBuddy finish_flag=interrupt）',
  cancelled: '请求被取消：含用户主动取消（ZCode status=cancelled），属浪费性消耗',
  manualStop: '用户手动停止整个任务（WorkBuddy finish_flag=manualStop）',
  unknown: '源未记录状态',
});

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
    // Reports show normalized project keys (drive case, proj_ prefix and short
    // names merged), while the column stores the raw adapter key. Match on the
    // normalized reading so a drill-down actually lands on the rows behind the
    // displayed project instead of matching only keys that happened to be clean.
    const rawKeys = db ? rawProjectKeysFor(db, project) : null;
    // Empty means the argument is already a raw key that does not normalize
    // (e.g. a date-shaped folder): fall back to an exact match instead of
    // returning nothing.
    if (rawKeys && rawKeys.length) {
      // NULL is a legitimate raw key for 未归属; `IN (NULL)` never matches NULL,
      // so the null case needs its own predicate.
      const named = rawKeys.filter((key) => key !== null);
      const parts = [];
      if (named.length) {
        parts.push(`project_key IN (${named.map(() => '?').join(', ')})`);
        params.push(...named);
      }
      if (rawKeys.includes(null)) parts.push('project_key IS NULL');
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

function buildCreditFilter(flags, config, db, options) {
  if (flagString(flags, 'stop-reason')) return { clause: 'WHERE 0', params: [] };
  const creditFlags = { ...flags };
  delete creditFlags['stop-reason'];
  return buildFilters(creditFlags, config, db, options);
}

function addCreditTotals(db, rows, { flags, config, groupBy, keyFields }) {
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
  for (const row of rows) Object.assign(row, creditView(row));
}

// Drill-down ordering: only these columns may reach the ORDER BY, so a query
// string can never smuggle SQL into it. NULLs are fine: SQLite sorts them last
// for DESC and first for ASC, which reads naturally for "biggest first".
const SORTABLE_COLUMNS = new Set([
  'ts_utc', 'total_tokens', 'input_tokens', 'cache_read_tokens', 'output_tokens',
  'reasoning_tokens', 'ttft_ms', 'duration_ms', 'output_tps', 'credits',
]);
const MAX_QUERY_ROWS = 10000;

export function buildQuery(db, { flags = {}, config }) {
  const { clause, params, range } = buildFilters(flags, config, db);
  // Free-text filter over the identifying columns the drill shows. The table
  // holds identifiers only — message bodies are never stored — so a LIKE over
  // these columns cannot leak content. %, _ and \ are escaped to stay literal.
  let queryClause = clause;
  let queryParams = params;
  const search = flagString(flags, 'search');
  if (search) {
    const term = `%${search.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
    const like = "LIKE ? ESCAPE '\\'";
    queryClause = `${clause ? `${clause} AND` : 'WHERE'} (source ${like} OR model_display ${like} OR model_raw ${like} OR session_id ${like} OR status ${like} OR stop_reason ${like})`;
    queryParams = [...params, term, term, term, term, term, term];
  }
  const aggregate = db
    .prepare(
      `SELECT
         COUNT(*) AS requests,
         COALESCE(SUM(input_tokens), 0) AS input_tokens,
         COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
         COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
         COALESCE(SUM(output_tokens), 0) AS output_tokens,
         COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
         COALESCE(SUM(total_tokens), 0) AS total_tokens,
         COALESCE(SUM(credits), 0) AS credits,
         AVG(ttft_ms) AS avg_ttft_ms,
         AVG(duration_ms) AS avg_duration_ms,
         AVG(output_tps) AS avg_output_tps
       FROM usage_event ${queryClause}`,
    )
    .get(...queryParams);
  aggregate.credits_by_unit = Object.create(null);
  const creditUnits = db
    .prepare(`SELECT COALESCE(credit_unit, '') AS credit_unit, COALESCE(SUM(credits), 0) AS credits
              FROM usage_event ${queryClause} GROUP BY credit_unit`)
    .all(...queryParams);
  for (const row of creditUnits) addCreditUnit(aggregate, row.credits, row.credit_unit);
  Object.assign(aggregate, creditView(aggregate));

  let rows = null;
  if (flags.rows) {
    const limit = normalizeLimit(flagString(flags, 'limit'), 20, MAX_QUERY_ROWS);
    const sort = SORTABLE_COLUMNS.has(flagString(flags, 'sort')) ? flagString(flags, 'sort') : 'ts_utc';
    const order = String(flagString(flags, 'order') ?? '').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    // rowid breaks ties so multi-page reads never reshuffle rows with equal keys.
    rows = db
      .prepare(`SELECT * FROM usage_event ${queryClause} ORDER BY ${sort} ${order}, rowid DESC LIMIT ?`)
      .all(...queryParams, limit);
  }

  return { range, aggregate, rows };
}


// Local hour (0-23) for an instant in the reporting timezone. Intl handles
// arbitrary offsets including half-hour ones; SQL strftime can only do UTC.
// Formatters are cached per timezone: constructing one per event made the
// heatmap report take seconds over a few weeks of data.
const HOUR_FORMATTERS = new Map();
function localHourOf(iso, timezone) {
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

// Monday-first weekday index (0-6) in the reporting timezone, same Intl
// discipline as localHourOf.
const DOW_INDEX = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
const DOW_FORMATTERS = new Map();
function localDowOf(iso, timezone) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  let formatter = DOW_FORMATTERS.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, weekday: 'short' });
    DOW_FORMATTERS.set(timezone, formatter);
  }
  return DOW_INDEX[formatter.format(date)] ?? null;
}


import { normalizeProjectKey, shortNameMerges, canonicalProjectKey } from './project-key.mjs';

export { normalizeProjectKey };

// A drill-down carries the normalized project key the table displayed, but the
// column stores adapter-specific raw keys. Resolve the normalized reading back
// to every raw key that maps onto it — INCLUDING short names that the display
// layer merged into a longer key (D03): a merged row must drill down to all of
// its requests, not just the full-path spelling. Unknown keys fall back to an
// exact match.
function rawProjectKeysFor(db, normalizedKey) {
  const wanted = normalizedKey === '(未归属)' ? null : normalizedKey;
  const rows = db.prepare(`SELECT project_key, project_path FROM usage_event
    UNION SELECT project_key, project_path FROM credit_event`).all();
  // Normalized reading per raw key, then the same short-name merge the project
  // view and matrix apply, so the resolver and the display never disagree.
  const normalizedOf = new Map();
  for (const row of rows) {
    normalizedOf.set(row.project_key, normalizeProjectKey(row.project_key, row.project_path));
  }
  const merges = shortNameMerges([...normalizedOf.values()].filter(Boolean));
  const keys = new Set();
  for (const row of rows) {
    const normalized = normalizedOf.get(row.project_key);
    const display = normalized === null ? null : canonicalProjectKey(normalized, merges);
    if (display === wanted) keys.add(row.project_key);
  }
  return [...keys];
}

export function buildReport(db, { kind = 'source', flags = {}, config }) {
  if (kind === 'activity') return buildActivityReport(db, { flags, config });
  const filterOptions = kind === 'billing' ? { includeTime: false } : undefined;
  const { clause, params, range } = buildFilters(flags, config, db, filterOptions);
  const creditFilter = buildCreditFilter(flags, config, db, filterOptions);

  if (kind === 'reconcile') {
    const perSource = db
      .prepare(
        `SELECT source,
                COUNT(*) AS requests,
                COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens,
                COALESCE(SUM(total_tokens), 0) AS total_tokens,
                COALESCE(SUM(credits), 0) AS credits,
                MIN(ts_utc) AS first_ts,
                MAX(ts_utc) AS last_ts
         FROM usage_event ${clause}
         GROUP BY source
         ORDER BY requests DESC`,
      )
      .all(...params);
    addCreditTotals(db, perSource, { flags, config, groupBy: 'source', keyFields: ['source'] });
    const quality = db
      .prepare(
        `SELECT source, token_quality, timing_quality, COUNT(*) AS requests
         FROM usage_event ${clause}
         GROUP BY source, token_quality, timing_quality`,
      )
      .all(...params);
    return {
      kind,
      range,
      perSource,
      quality,
      calibration: db.prepare('SELECT * FROM calibration ORDER BY model_raw, direction').all(),
      estimatedModels: db
        .prepare(
          `SELECT model_raw, COUNT(*) AS requests
           FROM usage_event WHERE token_quality = 'estimated'
           GROUP BY model_raw ORDER BY requests DESC`,
        )
        .all(),
      recentIngestRuns: recentIngestRuns(db, { limit: 5 }),
      sourceStates: db.prepare('SELECT * FROM source_state ORDER BY source').all(),
      coverage: db
        .prepare('SELECT source, coverage_json FROM source_state WHERE coverage_json IS NOT NULL ORDER BY source')
        .all()
        .map((row) => {
          try {
            return { source: row.source, ...JSON.parse(row.coverage_json) };
          } catch {
            return { source: row.source };
          }
        }),
    };
  }

  if (kind === 'latency') {
    const events = db
      .prepare(`SELECT source, ttft_ms, output_tps, duration_ms, status, cache_read_tokens, input_tokens, token_quality FROM usage_event ${clause}`)
      .all(...params);
    const bySource = new Map();
    for (const row of events) {
      const g = bySource.get(row.source) ?? { source: row.source, ttft: [], tps: [], duration: [], requests: 0, errors: 0, cacheRead: 0, input: 0, estimated: 0 };
      g.requests += 1;
      g.ttft.push(row.ttft_ms);
      g.tps.push(row.output_tps);
      g.duration.push(row.duration_ms);
      if (row.status === 'error') g.errors += 1;
      g.cacheRead += row.cache_read_tokens ?? 0;
      g.input += row.input_tokens ?? 0;
      if (row.token_quality === 'estimated') g.estimated += 1;
      bySource.set(row.source, g);
    }
    const rows = [...bySource.values()]
      .map((g) => ({
        source: g.source,
        requests: g.requests,
        ttft: summarize(g.ttft),
        output_tps: summarize(g.tps),
        duration: summarize(g.duration),
        cache_hit_rate: ratio(g.cacheRead, g.input),
        error_rate: ratio(g.errors, g.requests),
        estimated_ratio: ratio(g.estimated, g.requests),
      }))
      .sort((a, b) => b.requests - a.requests);
    return { kind, range, rows };
  }

  if (kind === 'weekly' || kind === 'monthly') {
    const daily = db
      .prepare(
        `SELECT ts_local_day,
                COUNT(*) AS requests,
                COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens,
                COALESCE(SUM(total_tokens), 0) AS total_tokens,
                COALESCE(SUM(credits), 0) AS credits,
                COALESCE(credit_unit, '') AS credit_unit
         FROM usage_event ${clause}
         GROUP BY ts_local_day, credit_unit`,
      )
      .all(...params);
    const activityDaily = buildActivityAggregates(db, { flags, config, groupBy: 'daily', limit: 1000 });
    const creditDaily = db
      .prepare(
        `SELECT ts_local_day, 0 AS requests, 0 AS input_tokens, 0 AS output_tokens,
                0 AS total_tokens, COALESCE(SUM(credits), 0) AS credits, COALESCE(credit_unit, '') AS credit_unit
         FROM credit_event ${creditFilter.clause} GROUP BY ts_local_day, credit_unit`,
      )
      .all(...creditFilter.params);
    const buckets = new Map();
    for (const day of [...daily, ...activityDaily, ...creditDaily]) {
      if (!day.ts_local_day) continue;
      const key = kind === 'weekly' ? weekStart(day.ts_local_day) : monthKey(day.ts_local_day);
      const b = buckets.get(key) ?? { period: key, requests: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, credits: 0, credits_by_unit: Object.create(null), activity_sessions: 0, activity_only: false, records_total: 0 };
      if (day.activity_only) {
        b.activity_only = true;
        b.activity_sessions += day.activity_sessions ?? 0;
        b.records_total += day.records_total ?? 0;
      } else if (day.requests > 0 || day.total_tokens > 0) {
        b.activity_only = false;
      }
      b.requests += day.requests;
      b.input_tokens += day.input_tokens;
      b.output_tokens += day.output_tokens;
      b.total_tokens += day.total_tokens;
      b.credits += day.credits;
      addCreditUnit(b, day.credits, day.credit_unit);
      buckets.set(key, b);
    }
    const rows = [...buckets.values()].sort((a, b) => a.period.localeCompare(b.period)).map((row) => ({ ...row, ...creditView(row) }));
    return { kind, range, rows };
  }

  if (kind === 'hourly') {
    // One local day, 24 buckets, zero-filled. Group by the UTC hour first (a
    // cheap, exact SQL key) and then map each bucket to the local hour: doing
    // the timezone math in SQL would break for non-whole-hour offsets and DST.
    const events = db
      .prepare(
        `SELECT source, session_id, turn_id, ts_utc, input_tokens, cache_read_tokens, output_tokens, reasoning_tokens,
                total_tokens, credits, credit_unit, token_quality
         FROM usage_event ${clause}`,
      )
      .all(...params);
    const creditEvents = db
      .prepare(`SELECT source, session_id, turn_id, ts_utc, credits, credit_unit FROM credit_event ${creditFilter.clause}`)
      .all(...creditFilter.params);
    const creditedTurns = new Set(creditEvents.filter((event) => event.turn_id !== null && event.turn_id !== undefined)
      .map((event) => JSON.stringify([event.source, event.session_id, event.turn_id])));
    const buckets = Array.from({ length: 24 }, (_, hour) => ({
      hour,
      requests: 0,
      input_tokens: 0,
      cache_read_tokens: 0,
      output_tokens: 0,
      reasoning_tokens: 0,
      total_tokens: 0,
      credits: 0,
      credits_by_unit: Object.create(null),
      estimated_requests: 0,
    }));
    for (const event of events) {
      const hour = localHourOf(event.ts_utc, config.timezone);
      if (hour === null) continue;
      const b = buckets[hour];
      b.requests += 1;
      b.input_tokens += event.input_tokens ?? 0;
      b.cache_read_tokens += event.cache_read_tokens ?? 0;
      b.output_tokens += event.output_tokens ?? 0;
      b.reasoning_tokens += event.reasoning_tokens ?? 0;
      b.total_tokens += event.total_tokens ?? 0;
      if (!event.turn_id || !creditedTurns.has(JSON.stringify([event.source, event.session_id, event.turn_id]))) {
        b.credits += event.credits ?? 0;
        addCreditUnit(b, event.credits, event.credit_unit);
      }
      if (event.token_quality === 'estimated') b.estimated_requests += 1;
    }
    for (const event of creditEvents) {
      const hour = localHourOf(event.ts_utc, config.timezone);
      if (hour !== null) {
        buckets[hour].credits += event.credits ?? 0;
        addCreditUnit(buckets[hour], event.credits, event.credit_unit);
      }
    }
    const totalRequests = buckets.reduce((a, b) => a + b.requests, 0);
    return {
      kind,
      range,
      hourCount: 24,
      rows: buckets.map((row) => ({ ...row, ...creditView(row) })),
      summary: {
        totalRequests,
        estimatedRequests: buckets.reduce((a, b) => a + b.estimated_requests, 0),
        estimatedRatio: ratio(buckets.reduce((a, b) => a + b.estimated_requests, 0), totalRequests),
        crossSourceTokenSum: null,
        note: '跨源 token 不直接加总；估算占比见 estimatedRatio',
      },
    };
  }

  if (kind === 'session') {
    // Sessions are the unit people actually reason about ("which conversation
    // cost that much"), so the report adds a readable label, the activity
    // window and a drill-down key on top of the plain aggregation.
    const sessionLimit = normalizeLimit(flagString(flags, 'limit'), 50);
    const usageRows = db
      .prepare(
        `SELECT source, session_id,
                COUNT(*) AS requests,
                COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens,
                COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
                COALESCE(SUM(total_tokens), 0) AS total_tokens,
                COALESCE(SUM(credits), 0) AS credits,
                MIN(ts_utc) AS first_ts,
                MAX(ts_utc) AS last_ts,
                COUNT(DISTINCT project_key) AS project_count,
                MAX(project_key) AS project_key,
                SUM(CASE WHEN token_quality = 'estimated' THEN 1 ELSE 0 END) AS estimated_requests
         FROM usage_event ${clause}
         GROUP BY source, session_id
         ORDER BY total_tokens DESC`,
      )
      .all(...params);
    const rows = [
      ...usageRows,
      ...buildActivityAggregates(db, { flags, config, groupBy: 'session', limit: null }),
    ].sort((a, b) => b.total_tokens - a.total_tokens || String(a.session_id).localeCompare(String(b.session_id))).slice(0, sessionLimit);
    addCreditTotals(db, rows, { flags, config, groupBy: 'source, session_id', keyFields: ['source', 'session_id'] });
    const meta = db
      .prepare('SELECT source, session_id, title, project_key, agent_role, started_at, updated_at FROM session')
      .all();
    const byKey = new Map(meta.map((m) => [JSON.stringify([m.source, m.session_id]), m]));
    for (const row of rows) {
      const m = byKey.get(JSON.stringify([row.source, row.session_id])) ?? null;
      row.title = m?.title ?? null;
      row.agent_role = m?.agent_role ?? null;
      row.project_key = row.project_key ?? m?.project_key ?? null;
      row.project_count ??= 0;
      row.estimated_requests ??= 0;
      // Normalize the project key so a session label matches the project view
      // (and so "proj_"/drive-case variants read the same everywhere).
      const projectName = normalizeProjectKey(row.project_key, null);
      // A stored title is the best label; otherwise the project name is still
      // far more readable than a raw UUID.
      row.label = row.title || projectName || `${row.source}:${String(row.session_id).slice(0, 10)}`;
      row.estimated_ratio = row.activity_only ? 1 : ratio(row.estimated_requests, row.requests);
      row.duration_ms = row.first_ts && row.last_ts ? Date.parse(row.last_ts) - Date.parse(row.first_ts) : null;
    }
    const totalRequests = rows.reduce((a, r) => a + r.requests, 0);
    return {
      kind,
      range,
      rows,
      summary: {
        totalRequests,
        sessions: rows.length,
        activitySessions: rows.reduce((sum, row) => sum + (row.activity_only ? 1 : 0), 0),
        estimatedRequests: rows.reduce((a, r) => a + r.estimated_requests, 0),
        estimatedRatio: ratio(rows.reduce((a, r) => a + r.estimated_requests, 0), totalRequests),
        crossSourceTokenSum: null,
        note: '跨源 token 不直接加总；估算占比按请求数；豆包工作活动粗估 requests=0、非账单',
      },
    };
  }

  if (kind === 'project') {
    // Group in SQL by raw key+path, then normalize in JS: SQL cannot express
    // the adapter-specific rewrites (proj_ prefix, drive-letter case).
    const raw = [
      ...db.prepare(
        `SELECT source, project_key, project_path,
                COUNT(*) AS requests,
                COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens,
                COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
                COALESCE(SUM(total_tokens), 0) AS total_tokens,
                COALESCE(SUM(credits), 0) AS credits,
                MIN(ts_utc) AS first_ts,
                MAX(ts_utc) AS last_ts,
                json_group_array(DISTINCT session_id) AS session_ids,
                SUM(CASE WHEN token_quality = 'estimated' THEN 1 ELSE 0 END) AS estimated_requests
         FROM usage_event ${clause}
         GROUP BY source, project_key, project_path`,
      ).all(...params),
      ...db.prepare(
        `SELECT source, project_key, project_path,
                0 AS requests, 0 AS input_tokens, 0 AS cache_read_tokens, 0 AS output_tokens,
                0 AS reasoning_tokens, 0 AS total_tokens, COALESCE(SUM(credits), 0) AS credits,
                MIN(ts_utc) AS first_ts, MAX(ts_utc) AS last_ts, '[]' AS session_ids, 0 AS estimated_requests
         FROM credit_event ${creditFilter.clause}
         GROUP BY source, project_key, project_path`,
      ).all(...creditFilter.params),
    ];

    const unitRows = [
      ...db.prepare(`SELECT source, project_key, project_path, COALESCE(credit_unit, '') AS credit_unit, COALESCE(SUM(credits), 0) AS credits
                     FROM usage_event ${clause} GROUP BY source, project_key, project_path, credit_unit`).all(...params),
      ...db.prepare(`SELECT source, project_key, project_path, COALESCE(credit_unit, '') AS credit_unit, COALESCE(SUM(credits), 0) AS credits
                     FROM credit_event ${creditFilter.clause} GROUP BY source, project_key, project_path, credit_unit`).all(...creditFilter.params),
    ];
    const unitsByRaw = new Map();
    for (const row of unitRows) {
      const key = normalizeProjectKey(row.project_key, row.project_path) ?? '(未归属)';
      const target = unitsByRaw.get(key) ?? { credits_by_unit: Object.create(null) };
      addCreditUnit(target, row.credits, row.credit_unit);
      unitsByRaw.set(key, target);
    }

    const merged = new Map();
    for (const row of raw) {
      const key = normalizeProjectKey(row.project_key, row.project_path) ?? '(未归属)';
      const acc = merged.get(key) ?? {
        project_key: key,
        requests: 0,
        input_tokens: 0,
        cache_read_tokens: 0,
        output_tokens: 0,
        reasoning_tokens: 0,
        total_tokens: 0,
        credits: 0,
        credits_by_unit: Object.create(null),
        estimated_requests: 0,
        sessionIds: new Set(),
        first_ts: null,
        last_ts: null,
        sources: new Set(),
        paths: [],
      };
      acc.requests += row.requests;
      acc.input_tokens += row.input_tokens;
      acc.cache_read_tokens += row.cache_read_tokens;
      acc.output_tokens += row.output_tokens;
      acc.reasoning_tokens += row.reasoning_tokens;
      acc.total_tokens += row.total_tokens;
      acc.credits += row.credits;
      acc.estimated_requests += row.estimated_requests;
      // D14: sessions are unique ids, not per-group counts — the same session
      // seen through two sources (or two spellings) must count once.
      for (const id of row.session_ids ? JSON.parse(row.session_ids) : []) {
        if (id !== null && id !== undefined) acc.sessionIds.add(id);
      }
      acc.sources.add(row.source);
      if (row.project_path && !acc.paths.includes(row.project_path)) acc.paths.push(row.project_path);
      if (row.first_ts && (!acc.first_ts || row.first_ts < acc.first_ts)) acc.first_ts = row.first_ts;
      if (row.last_ts && (!acc.last_ts || row.last_ts > acc.last_ts)) acc.last_ts = row.last_ts;
      merged.set(key, acc);
    }

    for (const [key, acc] of merged) mergeCreditUnits(acc, unitsByRaw.get(key));

    // Short-name merge uses the shared rule (project-key.mjs) so the display
    // and the drill-down resolver can never disagree (D03).
    const shortToFull = shortNameMerges(merged.keys());
    for (const [shortName, fullKey] of shortToFull) {
      if (!merged.has(shortName)) continue;
      const from = merged.get(shortName);
      const to = merged.get(fullKey);
      to.requests += from.requests;
      to.input_tokens += from.input_tokens;
      to.cache_read_tokens += from.cache_read_tokens;
      to.output_tokens += from.output_tokens;
      to.reasoning_tokens += from.reasoning_tokens;
      to.total_tokens += from.total_tokens;
      to.credits += from.credits;
      mergeCreditUnits(to, from);
      to.estimated_requests += from.estimated_requests;
      for (const id of from.sessionIds) to.sessionIds.add(id);
      for (const src of from.sources) to.sources.add(src);
      for (const p of from.paths) if (!to.paths.includes(p)) to.paths.push(p);
      if (from.first_ts && (!to.first_ts || from.first_ts < to.first_ts)) to.first_ts = from.first_ts;
      if (from.last_ts && (!to.last_ts || from.last_ts > to.last_ts)) to.last_ts = from.last_ts;
      merged.delete(shortName);
    }

    const stored = db.prepare('SELECT key, path, display_name FROM project').all();
    const byKey = new Map(stored.map((p) => [normalizeProjectKey(p.key, p.path) ?? p.key, p]));
    const limit = normalizeLimit(flagString(flags, 'limit'), 50);
    const rows = [...merged.values()]
      .sort((a, b) => b.total_tokens - a.total_tokens)
      .slice(0, limit)
      .map((acc) => {
        const p = byKey.get(acc.project_key) ?? null;
        return {
          project_key: acc.project_key,
          display_name: p?.display_name || acc.paths[0] || p?.path || acc.project_key,
          path: acc.paths[0] ?? p?.path ?? null,
          requests: acc.requests,
          input_tokens: acc.input_tokens,
          cache_read_tokens: acc.cache_read_tokens,
          output_tokens: acc.output_tokens,
          reasoning_tokens: acc.reasoning_tokens,
          total_tokens: acc.total_tokens,
          credits: acc.credits,
          credits_by_unit: acc.credits_by_unit,
          sources: acc.sources.size,
          sessions: acc.sessionIds.size,
          first_ts: acc.first_ts,
          last_ts: acc.last_ts,
          unassigned: acc.project_key === '(未归属)',
          estimated_ratio: ratio(acc.estimated_requests, acc.requests),
          ...creditView(acc),
        };
      });
    const totalRequests = rows.reduce((a, r) => a + r.requests, 0);
    return {
      kind,
      range,
      rows,
      summary: {
        totalRequests,
        projects: rows.filter((r) => !r.unassigned).length,
        unassignedRequests: rows.filter((r) => r.unassigned).reduce((a, r) => a + r.requests, 0),
        estimatedRatio: ratio(rows.reduce((a, r) => a + r.estimated_requests, 0), totalRequests),
        crossSourceTokenSum: null,
        note: '跨源 token 不直接加总；估算占比见 estimatedRatio',
      },
    };
  }

  if (kind === 'heatmap') {
    // Week rhythm: 7x24 local-time cells, zero-filled, Monday-first. Uses the
    // same Intl local mapping as hourly because strftime cannot express the
    // configured timezone offset.
    const events = db
      .prepare(`SELECT ts_utc, total_tokens, token_quality FROM usage_event ${clause}`)
      .all(...params);
    const rows = [];
    for (let dow = 0; dow < 7; dow++) {
      for (let hour = 0; hour < 24; hour++) {
        rows.push({ dow, hour, requests: 0, total_tokens: 0, estimated_requests: 0 });
      }
    }
    for (const event of events) {
      const dow = localDowOf(event.ts_utc, config.timezone);
      const hour = localHourOf(event.ts_utc, config.timezone);
      if (dow === null || hour === null) continue;
      const cell = rows[dow * 24 + hour];
      cell.requests += 1;
      cell.total_tokens += event.total_tokens ?? 0;
      if (event.token_quality === 'estimated') cell.estimated_requests += 1;
    }
    const totalRequests = rows.reduce((a, c) => a + c.requests, 0);
    const peak = rows.reduce((a, c) => (c.requests > (a ? a.requests : 0) ? c : a), null);
    return {
      kind,
      range,
      dowCount: 7,
      hourCount: 24,
      rows,
      summary: {
        totalRequests,
        activeCells: rows.filter((c) => c.requests > 0).length,
        peak: peak ? { dow: peak.dow, hour: peak.hour, requests: peak.requests } : null,
        estimatedRatio: ratio(rows.reduce((a, c) => a + c.estimated_requests, 0), totalRequests),
        crossSourceTokenSum: null,
        note: '跨源 token 不直接加总；估算占比见 estimatedRatio',
      },
    };
  }

  if (kind === 'composition') {
    // Where tokens go. cache_read is a subset of input and reasoning a subset
    // of output, so the three stack segments (cache-read / fresh input /
    // output) sum to input+output without double counting. Sources without
    // cache accounting show their whole input as fresh.
    const select = `SELECT COUNT(*) AS requests,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
        COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
        COALESCE(SUM(total_tokens), 0) AS total_tokens`;
    const decorate = (row) => ({
      ...row,
      fresh_input_tokens: Math.max(0, (row.input_tokens ?? 0) - (row.cache_read_tokens ?? 0)),
      cache_hit_rate: ratio(row.cache_read_tokens ?? 0, row.input_tokens ?? 0),
      reasoning_ratio: ratio(row.reasoning_tokens ?? 0, row.output_tokens ?? 0),
    });
    const bySource = [
      ...db.prepare(`${select}, source FROM usage_event ${clause} GROUP BY source ORDER BY total_tokens DESC`).all(...params).map(decorate),
      ...buildActivityAggregates(db, { flags, config, groupBy: 'source', limit: 100 }).map(decorate),
    ].sort((a, b) => b.total_tokens - a.total_tokens);
    const byModel = db
      .prepare(`${select}, model_display, model_raw FROM usage_event ${clause} GROUP BY model_display, model_raw ORDER BY total_tokens DESC LIMIT 12`)
      .all(...params)
      .map(decorate);
    return {
      kind,
      range,
      bySource,
      byModel,
      summary: {
        sources: bySource.length,
        models: byModel.length,
        cacheReadTotal: bySource.reduce((a, r) => a + r.cache_read_tokens, 0),
        reasoningTotal: bySource.reduce((a, r) => a + r.reasoning_tokens, 0),
        crossSourceTokenSum: null,
        note: '缓存读计入输入，推理计入输出；跨源 token 不直接加总',
      },
    };
  }

  if (kind === 'status') {
    // Operational signal matrix: status rows x source columns. Non-completed
    // rows sort first so failures/interruptions are seen immediately; the
    // max_tokens truncation count rides along because a truncated request can
    // still be "completed" and would otherwise hide inside the happy path.
    const cells = db
      .prepare(
        `SELECT COALESCE(status, 'unknown') AS status, source, COUNT(*) AS requests,
                SUM(CASE WHEN stop_reason = 'max_tokens' THEN 1 ELSE 0 END) AS truncated
         FROM usage_event ${clause}
         GROUP BY COALESCE(status, 'unknown'), source`,
      )
      .all(...params);
    const sourceTotals = new Map();
    const truncatedTotals = new Map();
    const byStatus = new Map();
    for (const cell of cells) {
      sourceTotals.set(cell.source, (sourceTotals.get(cell.source) ?? 0) + cell.requests);
      const row = byStatus.get(cell.status) ?? {
        status: cell.status,
        semantics: STATUS_SEMANTICS[cell.status] ?? '源自定义状态（未收录语义）',
        total: 0,
        truncated: 0,
        bySource: {},
      };
      row.total += cell.requests;
      row.truncated += cell.truncated;
      row.bySource[cell.source] = cell.requests;
      byStatus.set(cell.status, row);
      if (cell.truncated > 0) truncatedTotals.set(cell.source, (truncatedTotals.get(cell.source) ?? 0) + cell.truncated);
    }
    const sources = [...sourceTotals.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([source]) => source);
    const rows = [...byStatus.values()].sort(
      (a, b) => (a.status === 'completed' ? 1 : 0) - (b.status === 'completed' ? 1 : 0) || b.total - a.total || a.status.localeCompare(b.status),
    );
    const truncatedBySource = [...truncatedTotals.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([source, requests]) => ({ source, requests }));
    const totalRequests = rows.reduce((a, r) => a + r.total, 0);
    const nonCompleted = rows.filter((r) => r.status !== 'completed').reduce((a, r) => a + r.total, 0);
    return {
      kind,
      range,
      sources,
      rows,
      truncatedBySource,
      summary: {
        totalRequests,
        nonCompleted,
        nonCompletedRatio: ratio(nonCompleted, totalRequests),
        truncated: rows.reduce((a, r) => a + r.truncated, 0),
        crossSourceTokenSum: null,
        note: '状态语义见各行注释；截断＝stop_reason 为 max_tokens（输出触顶被截），可能发生在 completed 请求内',
      },
    };
  }

  if (kind === 'cost') {
    // Cost joins the price table to per-hour token buckets; the module owns the
    // peak/off-peak split and the price-provenance fields.
    return buildCostReport(db, { clause, params, creditClause: creditFilter.clause, creditParams: creditFilter.params, range, config, flags });
  }

  if (kind === 'billing') {
    return buildBillingReport(db, { clause, params, creditClause: creditFilter.clause, creditParams: creditFilter.params, range, config, flags });
  }

  if (kind === 'matrix') {
    // Project x source cross table with cost attribution; same price table and
    // peak rule as the cost report.
    return buildMatrixReport(db, { clause, params, creditClause: creditFilter.clause, creditParams: creditFilter.params, range, config, flags });
  }

  const groupBy = {
    daily: 'ts_local_day',
    source: 'source',
    model: 'model_display, model_raw',
    project: 'project_key',
    session: 'source, session_id',
    agent: 'agent_role',
  }[kind];

  if (!groupBy) throw new Error(`unknown report kind: ${kind}`);

  const limit = Number(flagString(flags, 'limit') ?? 50);
  const usageRows = db
    .prepare(
      `SELECT ${groupBy},
              COUNT(*) AS requests,
              COALESCE(SUM(input_tokens), 0) AS input_tokens,
              COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
              COALESCE(SUM(output_tokens), 0) AS output_tokens,
              COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
              COALESCE(SUM(total_tokens), 0) AS total_tokens,
              COALESCE(SUM(credits), 0) AS credits,
              AVG(ttft_ms) AS avg_ttft_ms,
              AVG(duration_ms) AS avg_duration_ms,
              AVG(output_tps) AS avg_output_tps
       FROM usage_event ${clause}
       GROUP BY ${groupBy}
       ORDER BY total_tokens DESC`,
    )
    .all(...params);
  const activityRows = ['daily', 'source', 'agent'].includes(kind)
    ? buildActivityAggregates(db, { flags, config, groupBy: kind, limit: null })
    : [];
  const rows = [...usageRows, ...activityRows]
    .sort((a, b) => b.total_tokens - a.total_tokens || String(a.source ?? a.ts_local_day ?? a.agent_role ?? '').localeCompare(String(b.source ?? b.ts_local_day ?? b.agent_role ?? '')))
    .slice(0, limit);

  const creditKeyFields = {
    daily: ['ts_local_day'],
    source: ['source'],
    model: ['model_display', 'model_raw'],
    project: ['project_key'],
    session: ['source', 'session_id'],
    agent: ['agent_role'],
  }[kind];
  addCreditTotals(db, rows, { flags, config, groupBy, keyFields: creditKeyFields });

  let summary = null;
  if (kind === 'source') {
    const qualityBySource = db
      .prepare(`SELECT source, token_quality, COUNT(*) AS c FROM usage_event ${clause} GROUP BY source, token_quality`)
      .all(...params);
    for (const row of rows) {
      const est = qualityBySource.filter((q) => q.source === row.source && q.token_quality === 'estimated').reduce((a, q) => a + q.c, 0);
      row.estimated_ratio = row.activity_only ? 1 : ratio(est, row.requests);
    }
    const totalRequests = rows.reduce((a, r) => a + r.requests, 0);
    const estimatedRequests = qualityBySource.filter((q) => q.token_quality === 'estimated').reduce((a, q) => a + q.c, 0);
    summary = {
      totalRequests,
      estimatedRequests,
      estimatedRatio: ratio(estimatedRequests, totalRequests),
      activitySessions: rows.reduce((sum, row) => sum + (row.activity_sessions ?? 0), 0),
      activityRecords: rows.reduce((sum, row) => sum + (row.activity_only ? row.records_total : 0), 0),
      activityReplayTokens: rows.reduce((sum, row) => sum + (row.activity_only ? row.total_tokens : 0), 0),
      crossSourceTokenSum: null,
      note: '跨源 token 不直接加总；估算占比按请求数；豆包工作活动粗估 requests=0、非账单',
    };
  }

  return { kind, range, rows, summary };
}

export function listDimensions(db, config = {}) {
  const sources = db.prepare('SELECT DISTINCT source FROM usage_event UNION SELECT DISTINCT source FROM activity_session ORDER BY source').all().map((r) => r.source);
  const modelRows = db
    .prepare(
      `SELECT source, provider, model_display, model_raw, COUNT(*) AS requests
       FROM usage_event
       GROUP BY source, provider, model_display, model_raw`,
    )
    .all();
  const byModel = new Map();
  for (const row of modelRows) {
    const identity = resolveModelIdentity(config, {
      source: row.source,
      provider: row.provider,
      modelRaw: row.model_raw,
      modelDisplay: row.model_display,
    });
    const key = normalizeModelKey(identity.modelKey) ?? normalizeModelKey(identity.display) ?? '(未知)';
    const acc = byModel.get(key) ?? {
      model_display: identity.display ?? '(未知)',
      model_raw: identity.raw,
      model_key: identity.modelKey,
      requests: 0,
    };
    acc.requests += Number(row.requests) || 0;
    byModel.set(key, acc);
  }
  const models = [...byModel.values()].sort((a, b) => b.requests - a.requests || String(a.model_display).localeCompare(String(b.model_display)));
  // Project options carry the normalized key (the same reading buildFilters
  // resolves back to raw keys), so the filter shows one row per repo even when
  // sources spell it differently. Unassigned rows have no key to filter on.
  const projectRows = db
    .prepare('SELECT project_key, COUNT(*) AS requests FROM usage_event WHERE project_key IS NOT NULL GROUP BY project_key')
    .all();
  const displayByKey = new Map();
  for (const stored of db.prepare('SELECT key, path, display_name FROM project').all()) {
    const key = normalizeProjectKey(stored.key, stored.path) ?? stored.key;
    if (!displayByKey.has(key) && stored.display_name) displayByKey.set(key, stored.display_name);
  }
  const byKey = new Map();
  for (const row of projectRows) {
    const key = normalizeProjectKey(row.project_key, null) ?? String(row.project_key);
    const acc = byKey.get(key) ?? { key, label: displayByKey.get(key) ?? key, requests: 0 };
    acc.requests += row.requests;
    byKey.set(key, acc);
  }
  const projects = [...byKey.values()].sort((a, b) => b.requests - a.requests).slice(0, 200);
  return { sources, models, projects };
}

// Watermark for exports: the caliber breakdown and the snapshot instant, so a
// file that leaves the machine still says what it is and when it was true.
export function buildExportMeta(db, { kind = 'source', flags = {}, config }) {
  if (kind === 'activity') {
    const { clause, params, range } = buildActivityFilter(flags, config);
    const stats = db.prepare(`SELECT COUNT(*) AS sessions, MAX(started_at) AS dataThrough FROM activity_session ${clause}`).get(...params);
    return {
      kind,
      generatedAt: new Date().toISOString(),
      schemaVersion: schemaVersion(db),
      window: { label: range.label, since: range.since, until: range.until },
      dataThrough: stats.dataThrough,
      quality: { recorded: 0, estimated: stats.sessions, mixed: 0 },
      creditUnits: [],
      estimatedRatio: ratio(stats.sessions, stats.sessions),
      note: '豆包工作会话活动统计；token 为可见转录全量回放粗估，按会话创建日归属，非请求数/积分/账单；dataThrough 为会话创建时间水位，不是采集水位',
    };
  }
  const filterOptions = kind === 'billing' ? { includeTime: false } : undefined;
  const { clause, params, range } = buildFilters(flags, config, db, filterOptions);
  const creditFilter = buildCreditFilter(flags, config, db, filterOptions);
  const qualityRows = db
    .prepare(`SELECT token_quality, COUNT(*) AS c FROM usage_event ${clause} GROUP BY token_quality`)
    .all(...params);
  const quality = { recorded: 0, estimated: 0, mixed: 0 };
  let total = 0;
  for (const row of qualityRows) {
    quality[row.token_quality] = (quality[row.token_quality] ?? 0) + row.c;
    total += row.c;
  }
  const usageThrough = db.prepare(`SELECT MAX(ts_utc) AS m FROM usage_event ${clause}`).get(...params).m;
  const creditThrough = db.prepare(`SELECT MAX(ts_utc) AS m FROM credit_event ${creditFilter.clause}`).get(...creditFilter.params).m;
  const activityKinds = ['daily', 'weekly', 'monthly', 'source', 'session', 'agent', 'composition'];
  let activityMeta = { sessions: 0, replay_tokens: 0, through: null };
  if (activityKinds.includes(kind)) {
    const activityFilter = buildActivityFilter(flags, config);
    activityMeta = db.prepare(`SELECT COUNT(*) AS sessions, COALESCE(SUM(visible_total_replay_tokens), 0) AS replay_tokens,
                                      MAX(started_at) AS through
                               FROM activity_session ${activityFilter.clause}`).get(...activityFilter.params);
  }
  const dataThrough = [usageThrough, creditThrough, activityMeta.through].filter(Boolean).sort().at(-1) ?? null;
  const creditUnits = [...new Set(db
    .prepare(`SELECT credit_unit FROM usage_event ${clause} UNION SELECT credit_unit FROM credit_event ${creditFilter.clause}`)
    .all(...params, ...creditFilter.params)
    .map((row) => row.credit_unit)
    .filter(Boolean))].sort();
  const activityNote = activityKinds.includes(kind)
    ? '；豆包工作活动粗估可并入 token 列，requests=0、estimated、非账单'
    : '';
  const note = (kind === 'billing'
    ? '账单窗口为全部自然月；顶部时间筛选不适用，其余筛选生效；跨源 token 不直接加总；积分按单位分列不折算；估算＝会话链尾部反推'
    : '跨源 token 不直接加总；积分按源单列不折算；估算＝会话链尾部反推') + activityNote;
  return {
    kind,
    generatedAt: new Date().toISOString(),
    schemaVersion: schemaVersion(db),
    window: { label: range.label, since: range.since, until: range.until },
    dataThrough,
    quality,
    activitySessions: activityMeta.sessions,
    activityReplayTokens: activityMeta.replay_tokens,
    creditUnits,
    estimatedRatio: ratio(quality.estimated, total),
    // D60: a row that only recorded one token side is neither a clean
    // measurement nor an estimate. Keeping its share separate lets a reader of
    // the export tell "we saw everything" from "we saw half of it".
    incompleteRatio: ratio(quality.mixed ?? 0, total),
    note: note + (creditUnits.length ? `；积分单位 ${creditUnits.map(safeCreditUnitLabel).join('/')}` : ''),
  };
}

// Weekly digest: one ISO week (Monday-first, local days), per-source tokens
// and credits plus the top projects. Tokens and credits never cross-sum into
// a single global number — the caliber discipline travels with the digest.
export function buildDigest(db, { flags = {}, config }) {
  const day = flagString(flags, 'week') ?? localDayKey(new Date().toISOString(), config.timezone);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(`${day}T00:00:00Z`))) {
    throw new Error(`Invalid week value: ${day}`);
  }
  const start = weekStart(day);
  const [y, m, d] = start.split('-').map(Number);
  const end = new Date(Date.UTC(y, m - 1, d + 6)).toISOString().slice(0, 10);
  const windowFlags = { ...flags, since: start, until: end };
  delete windowFlags.week;
  delete windowFlags.range;
  const { clause, params, range } = buildFilters(windowFlags, config, db);
  const perSource = db
    .prepare(
      `SELECT source,
              COUNT(*) AS requests,
              COALESCE(SUM(input_tokens), 0) AS input_tokens,
              COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
              COALESCE(SUM(output_tokens), 0) AS output_tokens,
              COALESCE(SUM(total_tokens), 0) AS total_tokens,
              COALESCE(SUM(credits), 0) AS credits,
              SUM(CASE WHEN token_quality = 'estimated' THEN 1 ELSE 0 END) AS estimated_requests
       FROM usage_event ${clause}
       GROUP BY source
       ORDER BY requests DESC`,
    )
    .all(...params);
  addCreditTotals(db, perSource, { flags: windowFlags, config, groupBy: 'source', keyFields: ['source'] });
  const topProjects = buildReport(db, { kind: 'project', flags: { ...windowFlags, limit: flagString(flags, 'limit') ?? '5' }, config }).rows;
  const totalRequests = perSource.reduce((a, r) => a + r.requests, 0);
  const estimatedRequests = perSource.reduce((a, r) => a + r.estimated_requests, 0);
  return {
    kind: 'digest',
    period: { start, end, label: `${start} ~ ${end}` },
    range,
    perSource: perSource.map((row) => ({ ...row, estimated_ratio: ratio(row.estimated_requests, row.requests) })),
    topProjects,
    summary: {
      totalRequests,
      estimatedRequests,
      estimatedRatio: ratio(estimatedRequests, totalRequests),
      crossSourceTokenSum: null,
      creditsSum: null,
      note: '跨源 token 不直接加总；积分按源单列不折算；Top 项目按总 token 排序（项目内跨源合并为既定口径）',
    },
    watermark: buildExportMeta(db, { kind: 'digest', flags: windowFlags, config }),
  };
}