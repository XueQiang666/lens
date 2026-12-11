// Collector status surface for the float panel: registry metadata + persisted
// source state + latest ingest run per source + in-store totals. Read-only;
// never touches the source data files.

import { homedir } from 'node:os';

import { getAdapter, listAdapters } from '../adapters/index.mjs';
import { recentIngestRuns } from '../store/state.mjs';
import { buildSourceStale } from './data-risk.mjs';

const PATH_KEYS = ['logsDir', 'dbPath', 'dbDir', 'projectsDir', 'sessionsDir', 'indexPath', 'archivedDir', 'dataDir'];

// discover()-level absence (product not installed / dir missing) is a normal
// "unavailable" state rather than a runtime failure; match the known reasons.
const UNAVAILABLE_RE = /not configured|not found|not readable|is not a directory|unavailable|no such file|ENOENT/i;
// A source directory that exists but holds no log files is "nothing to collect
// yet" — its own state so the panel does not call it unavailable. Must win over
// UNAVAILABLE_RE, which would otherwise match the trailing "not found".
const NO_LOGS_RE = /^no log files found$/i;

function displayPath(value) {
  if (typeof value !== 'string' || value === '') return null;
  const home = homedir();
  if (value === home) return '~';
  if (value.startsWith(`${home}\\`) || value.startsWith(`${home}/`)) return `~${value.slice(home.length)}`;
  return value;
}

function statusOf({ enabled, state, coverage }) {
  if (!enabled) return 'disabled';
  if (coverage?.outcome === 'partial' && (state?.last_error || coverage?.reason)) return 'partial';
  if (state?.last_error && NO_LOGS_RE.test(state.last_error)) return 'empty';
  if (coverage?.outcome === 'unavailable' || coverage?.outcome === 'empty') return 'unavailable';
  if (state?.last_error) return UNAVAILABLE_RE.test(state.last_error) ? 'unavailable' : 'error';
  // 采集本身是通的（last_ok_at 刚刷新），但覆盖不全：没有报错也要落到 partial，
  // 否则一个“成功但读数缺一块”的源会伪装成 ok（WorkBuddy 结算行缺席即此类）。
  if (coverage?.outcome === 'partial') return 'partial';
  if (state?.last_ok_at) return 'ok';
  return 'idle';
}

function safeParse(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function mapRun(run) {
  return {
    startedAt: run.started_at,
    finishedAt: run.finished_at,
    filesScanned: run.files_scanned,
    bytesRead: run.bytes_read,
    rowsNew: run.rows_new,
    rowsUpdated: run.rows_updated ?? 0,
    rowsDup: run.rows_dup,
    rowsBad: run.rows_bad,
    rowsRemoved: run.rows_removed ?? 0,
    error: run.error,
    errorCount: run.error_count ?? 1,
    errorFingerprint: run.error_fingerprint ?? null,
    active: run.active === 1,
    stateTransition: run.state_transition === 1,
  };
}

// Full-table aggregate; the server caches it (see SOURCE_STATS_TTL_MS) so the
// resident collectors view does not re-scan usage_event on every refresh.
// D70: an active collector commits at least once per tick, and every commit
// bumps the data version, so a version-keyed cache was invalidated about once a
// second — the resident collectors view then re-ran three full-table aggregates
// (usage_event, source_state, activity_session) on every refresh. These numbers
// only feed a status panel, so a short TTL is the right freshness bound; the
// version stays out of the key on purpose.
export const SOURCE_STATS_TTL_MS = 5000;

export function buildSourceStats(db) {
  return new Map(
    db
      .prepare(
        `SELECT source, COUNT(*) AS requests, COALESCE(SUM(total_tokens), 0) AS total_tokens,
                MAX(ts_utc) AS last_ts,
                SUM(CASE WHEN token_quality = 'estimated' THEN 1 ELSE 0 END) AS estimated_requests
         FROM usage_event GROUP BY source`,
      )
      .all()
      .map((row) => [row.source, row]),
  );
}

function buildSourceStates(db) {
  return new Map(db.prepare('SELECT * FROM source_state').all().map((row) => [row.source, row]));
}

function buildActivityStats(db) {
  return new Map(db
    .prepare(`SELECT source, COUNT(*) AS sessions, COALESCE(SUM(visible_total_replay_tokens), 0) AS replay_tokens,
                     MAX(started_at) AS last_started_at
              FROM activity_session GROUP BY source`)
    .all()
    .map((row) => [row.source, row]));
}

// One TTL-guarded bundle of the three full-table aggregates, so a refresh costs
// at most one scan per TTL window instead of three scans per request (D70).
export function createCollectorStatsCache({ db, ttlMs = SOURCE_STATS_TTL_MS, clock = Date.now } = {}) {
  let at = 0;
  let value = null;
  const counters = { scans: 0, hits: 0 };
  return {
    get(now = clock()) {
      if (value && now - at < ttlMs) {
        counters.hits += 1;
        return value;
      }
      at = now;
      counters.scans += 1;
      value = {
        sourceStats: buildSourceStats(db),
        states: buildSourceStates(db),
        activityStats: buildActivityStats(db),
      };
      return value;
    },
    invalidate() {
      at = 0;
      value = null;
    },
    get stats() {
      return { ...counters };
    },
  };
}

export function buildCollectors(db, { config, collector = null, stats = null, states = null, activityStats = null, now = Date.now(), stale = null, risks = null } = {}) {
  const sourceStates = states ?? buildSourceStates(db);
  const sourceStats = stats ?? buildSourceStats(db);
  const staleList = stale ?? buildSourceStale(db, { config, now });
  const staleMap = new Map(staleList.map((item) => [item.id, item]));
  const activity = activityStats ?? buildActivityStats(db);

  const collectors = listAdapters().map((id) => {
    const adapter = getAdapter(id);
    const cfg = config?.sources?.[id] ?? {};
    const enabled = cfg.enabled === true;
    const state = sourceStates.get(id) ?? null;
    const coverage = safeParse(state?.coverage_json);
    const runs = recentIngestRuns(db, { limit: 5, source: id }).map(mapRun);
    const stat = sourceStats.get(id) ?? null;
    const activityRow = activity.get(id) ?? null;
    const pathKey = PATH_KEYS.find((key) => typeof cfg[key] === 'string' && cfg[key] !== '') ?? null;
    return {
      id,
      label: adapter?.label ?? id,
      enabled,
      status: statusOf({ enabled, state, coverage }),
      path: pathKey ? displayPath(cfg[pathKey]) : null,
      coverage,
      outcome: coverage?.outcome ?? null,
      coverageReason: coverage?.reason ?? null,
      coverageDetail: coverage?.detail ?? null,
      lastOkAt: state?.last_ok_at ?? null,
      stale: staleMap.has(id),
      staleDays: staleMap.get(id)?.staleDays ?? null,
      staleThresholdDays: staleMap.get(id)?.thresholdDays ?? null,
      lastError: state?.last_error ?? null,
      updatedAt: state?.updated_at ?? null,
      lastRun: runs[0] ?? null,
      recentRuns: runs,
      requests: stat?.requests ?? 0,
      totalTokens: stat?.total_tokens ?? 0,
      lastEventAt: stat?.last_ts ?? null,
      activitySessions: activityRow?.sessions ?? 0,
      activityReplayTokens: activityRow?.replay_tokens ?? 0,
      activityLastAt: activityRow?.last_started_at ?? null,
      estimated: id === 'doubaowork' || (stat?.estimated_requests ?? 0) > 0,
    };
  });

  // Enabled sources first (registry order preserved), disabled ones last.
  collectors.sort((a, b) => Number(b.enabled) - Number(a.enabled));

  const summary = {
    total: collectors.length,
    enabled: collectors.filter((c) => c.enabled).length,
    ok: collectors.filter((c) => c.status === 'ok').length,
    error: collectors.filter((c) => c.status === 'error').length,
    partial: collectors.filter((c) => c.status === 'partial').length,
    unavailable: collectors.filter((c) => c.status === 'unavailable').length,
    empty: collectors.filter((c) => c.status === 'empty').length,
    idle: collectors.filter((c) => c.status === 'idle').length,
    disabled: collectors.filter((c) => c.status === 'disabled').length,
    stale: collectors.filter((c) => c.stale).length,
    requests: collectors.reduce((sum, c) => sum + c.requests, 0),
    collector: collector?.status ?? null,
    generatedAt: new Date().toISOString(),
  };

  return { collectors, summary, risks };
}