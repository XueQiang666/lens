// Shared report/query engine: pure functions over an open database handle.
// The CLI and the realtime HTTP API both call these, so the desktop UI and
// `lens report` can never drift apart. Output shapes are the stable JSON
// contract verified by scripts/verify-m7.mjs.

import { schemaVersion } from '../db/index.mjs';
import { summarize, ratio, weekStart, monthKey, normalizeLimit } from './stats.mjs';
import { buildActivityFilter } from './activity.mjs';
import { normalizeModelKey, resolveModelIdentity } from '../pricing/model-identity.mjs';
import { localDayKey } from '../time.mjs';
import { addCreditUnit, creditView, safeCreditUnitLabel } from './credits.mjs';
import { normalizeProjectKey } from './project-key.mjs';
import { addCreditTotals, buildCreditFilter, buildFilters, flagString } from './context.mjs';
import { getReportKind } from './kinds/index.mjs';
import { withReadSnapshot } from './snapshot.mjs';
import { HttpError } from '../http-error.mjs';

export { buildFilters };
export { normalizeProjectKey };
export { STATUS_SEMANTICS } from './kinds/status.mjs';

// Drill-down ordering: only these columns may reach the ORDER BY, so a query
// string can never smuggle SQL into it. NULLs are fine: SQLite sorts them last
// for DESC and first for ASC, which reads naturally for "biggest first".
const SORTABLE_COLUMNS = new Set([
  'ts_utc', 'total_tokens', 'input_tokens', 'cache_read_tokens', 'output_tokens',
  'reasoning_tokens', 'ttft_ms', 'duration_ms', 'output_tps', 'credits',
]);
const MAX_QUERY_ROWS = 10000;

export function buildQuery(db, { flags = {}, config }) {
  return withReadSnapshot(db, () => buildQueryUnlocked(db, { flags, config }));
}

function buildQueryUnlocked(db, { flags, config }) {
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


// `now` is an optional injection point for the fixed-window reports
// (weekhours/calendar): their window is computed from the clock, so tests pass
// a frozen instant instead of depending on the day they run.
export function buildReport(db, { kind = 'source', flags = {}, config, now = undefined }) {
  return withReadSnapshot(db, () => buildReportUnlocked(db, { kind, flags, config, now }));
}

function buildReportUnlocked(db, { kind = 'source', flags = {}, config, now = undefined }) {
  if (kind === 'activity') return getReportKind(kind).build({ db, flags, config });
  const filterOptions = kind === 'billing' ? { includeTime: false } : undefined;
  const filters = buildFilters(flags, config, db, filterOptions);
  const creditFilter = buildCreditFilter(flags, config, db, filterOptions);
  const handler = getReportKind(kind);
  if (!handler) throw new HttpError(400, 'unknown_report_kind', `unknown report kind: ${kind}`);
  return handler.build({ db, kind, flags, config, now, ...filters, creditFilter });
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
function exportFilters(flags) {
  const omitted = new Set(['json', 'out', 'format', 'rows', 'limit', 'kind']);
  return new URLSearchParams(Object.entries(flags)
    .filter(([key, value]) => !omitted.has(key) && typeof value === 'string')
    .sort(([a], [b]) => a.localeCompare(b))).toString();
}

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
      filters: exportFilters(flags),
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
    filters: exportFilters(flags),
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
  return withReadSnapshot(db, () => buildDigestUnlocked(db, { flags, config }));
}

function buildDigestUnlocked(db, { flags = {}, config }) {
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