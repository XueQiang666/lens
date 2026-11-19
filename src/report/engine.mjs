// Shared report/query engine: pure functions over an open database handle.
// The CLI and the realtime HTTP API both call these, so the desktop UI and
// `lens report` can never drift apart. Output shapes are the stable JSON
// contract verified by scripts/verify-m7.mjs.

import { recentIngestRuns } from '../store/state.mjs';
import { summarize, ratio, weekStart, monthKey } from './stats.mjs';
import { parseRange } from '../time.mjs';

function flagString(flags, key) {
  return typeof flags?.[key] === 'string' ? flags[key] : null;
}

export function buildFilters(flags, config) {
  const where = [];
  const params = [];

  const source = flagString(flags, 'source');
  if (source) {
    where.push('source = ?');
    params.push(source);
  }

  const model = flagString(flags, 'model');
  if (model) {
    where.push('(model_display = ? OR model_raw = ?)');
    params.push(model, model);
  }

  const project = flagString(flags, 'project');
  if (project) {
    where.push('project_key = ?');
    params.push(project);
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

  const range = parseRange({
    range: flagString(flags, 'range') ?? 'all',
    since: flagString(flags, 'since'),
    until: flagString(flags, 'until'),
    timezone: config.timezone,
  });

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

export function buildQuery(db, { flags = {}, config }) {
  const { clause, params, range } = buildFilters(flags, config);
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
       FROM usage_event ${clause}`,
    )
    .get(...params);

  let rows = null;
  if (flags.rows) {
    const limit = Number(flagString(flags, 'limit') ?? 20);
    rows = db
      .prepare(`SELECT * FROM usage_event ${clause} ORDER BY ts_utc DESC LIMIT ?`)
      .all(...params, limit);
  }

  return { range, aggregate, rows };
}


// Local hour (0-23) for an instant in the reporting timezone. Intl handles
// arbitrary offsets including half-hour ones; SQL strftime can only do UTC.
function localHourOf(iso, timezone) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const formatter = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', hour12: false });
  const value = Number(formatter.format(date));
  return Number.isFinite(value) ? (value === 24 ? 0 : value) : null;
}

export function buildReport(db, { kind = 'source', flags = {}, config }) {
  const { clause, params, range } = buildFilters(flags, config);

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
      recentIngestRuns: recentIngestRuns(db, { limit: 5 }),
      sourceStates: db.prepare('SELECT * FROM source_state ORDER BY source').all(),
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
                COALESCE(SUM(credits), 0) AS credits
         FROM usage_event ${clause}
         GROUP BY ts_local_day`,
      )
      .all(...params);
    const buckets = new Map();
    for (const day of daily) {
      if (!day.ts_local_day) continue;
      const key = kind === 'weekly' ? weekStart(day.ts_local_day) : monthKey(day.ts_local_day);
      const b = buckets.get(key) ?? { period: key, requests: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, credits: 0 };
      b.requests += day.requests;
      b.input_tokens += day.input_tokens;
      b.output_tokens += day.output_tokens;
      b.total_tokens += day.total_tokens;
      b.credits += day.credits;
      buckets.set(key, b);
    }
    const rows = [...buckets.values()].sort((a, b) => a.period.localeCompare(b.period));
    return { kind, range, rows };
  }

  if (kind === 'hourly') {
    // One local day, 24 buckets, zero-filled. Group by the UTC hour first (a
    // cheap, exact SQL key) and then map each bucket to the local hour: doing
    // the timezone math in SQL would break for non-whole-hour offsets and DST.
    const events = db
      .prepare(
        `SELECT ts_utc, input_tokens, cache_read_tokens, output_tokens, reasoning_tokens,
                total_tokens, credits, token_quality
         FROM usage_event ${clause}`,
      )
      .all(...params);
    const buckets = Array.from({ length: 24 }, (_, hour) => ({
      hour,
      requests: 0,
      input_tokens: 0,
      cache_read_tokens: 0,
      output_tokens: 0,
      reasoning_tokens: 0,
      total_tokens: 0,
      credits: 0,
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
      b.credits += event.credits ?? 0;
      if (event.token_quality === 'estimated') b.estimated_requests += 1;
    }
    const totalRequests = buckets.reduce((a, b) => a + b.requests, 0);
    return {
      kind,
      range,
      hourCount: 24,
      rows: buckets,
      summary: {
        totalRequests,
        estimatedRequests: buckets.reduce((a, b) => a + b.estimated_requests, 0),
        estimatedRatio: ratio(buckets.reduce((a, b) => a + b.estimated_requests, 0), totalRequests),
        crossSourceTokenSum: null,
        note: '跨源 token 不直接加总；估算占比见 estimatedRatio',
      },
    };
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
  const rows = db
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
       ORDER BY total_tokens DESC
       LIMIT ?`,
    )
    .all(...params, limit);

  let summary = null;
  if (kind === 'source') {
    const qualityBySource = db
      .prepare(`SELECT source, token_quality, COUNT(*) AS c FROM usage_event ${clause} GROUP BY source, token_quality`)
      .all(...params);
    for (const row of rows) {
      const est = qualityBySource.filter((q) => q.source === row.source && q.token_quality === 'estimated').reduce((a, q) => a + q.c, 0);
      row.estimated_ratio = ratio(est, row.requests);
    }
    const totalRequests = rows.reduce((a, r) => a + r.requests, 0);
    const estimatedRequests = qualityBySource.filter((q) => q.token_quality === 'estimated').reduce((a, q) => a + q.c, 0);
    summary = {
      totalRequests,
      estimatedRequests,
      estimatedRatio: ratio(estimatedRequests, totalRequests),
      crossSourceTokenSum: null,
      note: '跨源 token 不直接加总；估算占比见 estimatedRatio',
    };
  }

  return { kind, range, rows, summary };
}

export function listDimensions(db) {
  const sources = db.prepare('SELECT DISTINCT source FROM usage_event ORDER BY source').all().map((r) => r.source);
  const models = db
    .prepare(
      `SELECT model_display, model_raw, COUNT(*) AS requests
       FROM usage_event
       GROUP BY model_display, model_raw
       ORDER BY requests DESC`,
    )
    .all();
  return { sources, models };
}