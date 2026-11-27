// Collector status surface for the float panel: registry metadata + persisted
// source state + latest ingest run per source + in-store totals. Read-only;
// never touches the source data files.

import { homedir } from 'node:os';

import { getAdapter, listAdapters } from '../adapters/index.mjs';
import { recentIngestRuns } from '../store/state.mjs';
import { buildSourceStale } from './data-risk.mjs';

const PATH_KEYS = ['logsDir', 'dbPath', 'dbDir', 'projectsDir', 'sessionsDir', 'indexPath', 'archivedDir'];

// discover()-level absence (product not installed / dir missing) is a normal
// "unavailable" state rather than a runtime failure; match the known reasons.
const UNAVAILABLE_RE = /not configured|not found|not readable|is not a directory|unavailable|no such file|ENOENT/i;

function displayPath(value) {
  if (typeof value !== 'string' || value === '') return null;
  const home = homedir();
  if (value === home) return '~';
  if (value.startsWith(`${home}\\`) || value.startsWith(`${home}/`)) return `~${value.slice(home.length)}`;
  return value;
}

function statusOf({ enabled, state, coverage }) {
  if (!enabled) return 'disabled';
  if (coverage?.outcome === 'partial' && state?.last_error) return 'partial';
  if (coverage?.outcome === 'unavailable' || coverage?.outcome === 'empty') return 'unavailable';
  if (state?.last_error) return UNAVAILABLE_RE.test(state.last_error) ? 'unavailable' : 'error';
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

// Full-table aggregate; the server caches it per data version so the resident
// collectors view does not re-scan usage_event on every refresh.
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

export function buildCollectors(db, { config, collector = null, stats = null, now = Date.now(), stale = null, risks = null } = {}) {
  const states = new Map(db.prepare('SELECT * FROM source_state').all().map((row) => [row.source, row]));
  const sourceStats = stats ?? buildSourceStats(db);
  const staleList = stale ?? buildSourceStale(db, { config, now });
  const staleMap = new Map(staleList.map((item) => [item.id, item]));
  const activityStats = new Map(db
    .prepare(`SELECT source, COUNT(*) AS sessions, COALESCE(SUM(visible_total_replay_tokens), 0) AS replay_tokens,
                     MAX(started_at) AS last_started_at
              FROM activity_session GROUP BY source`)
    .all()
    .map((row) => [row.source, row]));

  const collectors = listAdapters().map((id) => {
    const adapter = getAdapter(id);
    const cfg = config?.sources?.[id] ?? {};
    const enabled = cfg.enabled === true;
    const state = states.get(id) ?? null;
    const coverage = safeParse(state?.coverage_json);
    const runs = recentIngestRuns(db, { limit: 5, source: id }).map(mapRun);
    const stat = sourceStats.get(id) ?? null;
    const activity = activityStats.get(id) ?? null;
    const pathKey = PATH_KEYS.find((key) => typeof cfg[key] === 'string' && cfg[key] !== '') ?? null;
    return {
      id,
      label: adapter?.label ?? id,
      enabled,
      status: statusOf({ enabled, state, coverage }),
      path: pathKey ? displayPath(cfg[pathKey]) : null,
      coverage,
      outcome: coverage?.outcome ?? null,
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
      activitySessions: activity?.sessions ?? 0,
      activityReplayTokens: activity?.replay_tokens ?? 0,
      activityLastAt: activity?.last_started_at ?? null,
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
    idle: collectors.filter((c) => c.status === 'idle').length,
    disabled: collectors.filter((c) => c.status === 'disabled').length,
    stale: collectors.filter((c) => c.stale).length,
    requests: collectors.reduce((sum, c) => sum + c.requests, 0),
    collector: collector?.status ?? null,
    generatedAt: new Date().toISOString(),
  };

  return { collectors, summary, risks };
}