// Collector status surface for the float panel: registry metadata + persisted
// source state + latest ingest run per source + in-store totals. Read-only;
// never touches the source data files.

import { homedir } from 'node:os';

import { getAdapter, listAdapters } from '../adapters/index.mjs';
import { recentIngestRuns } from '../store/state.mjs';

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

function statusOf({ enabled, state }) {
  if (!enabled) return 'disabled';
  if (state?.last_error) return UNAVAILABLE_RE.test(state.last_error) ? 'unavailable' : 'error';
  if (state?.last_ok_at) return 'ok';
  return 'idle';
}

function mapRun(run) {
  return {
    startedAt: run.started_at,
    finishedAt: run.finished_at,
    filesScanned: run.files_scanned,
    bytesRead: run.bytes_read,
    rowsNew: run.rows_new,
    rowsDup: run.rows_dup,
    rowsBad: run.rows_bad,
    error: run.error,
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

export function buildCollectors(db, { config, collector = null, stats = null }) {
  const states = new Map(db.prepare('SELECT * FROM source_state').all().map((row) => [row.source, row]));
  const sourceStats = stats ?? buildSourceStats(db);

  const collectors = listAdapters().map((id) => {
    const adapter = getAdapter(id);
    const cfg = config?.sources?.[id] ?? {};
    const enabled = cfg.enabled === true;
    const state = states.get(id) ?? null;
    const runs = recentIngestRuns(db, { limit: 5, source: id }).map(mapRun);
    const stat = sourceStats.get(id) ?? null;
    const pathKey = PATH_KEYS.find((key) => typeof cfg[key] === 'string' && cfg[key] !== '') ?? null;
    return {
      id,
      label: adapter?.label ?? id,
      enabled,
      status: statusOf({ enabled, state }),
      path: pathKey ? displayPath(cfg[pathKey]) : null,
      lastOkAt: state?.last_ok_at ?? null,
      lastError: state?.last_error ?? null,
      updatedAt: state?.updated_at ?? null,
      lastRun: runs[0] ?? null,
      recentRuns: runs,
      requests: stat?.requests ?? 0,
      totalTokens: stat?.total_tokens ?? 0,
      lastEventAt: stat?.last_ts ?? null,
      estimated: (stat?.estimated_requests ?? 0) > 0,
    };
  });

  // Enabled sources first (registry order preserved), disabled ones last.
  collectors.sort((a, b) => Number(b.enabled) - Number(a.enabled));

  const summary = {
    total: collectors.length,
    enabled: collectors.filter((c) => c.enabled).length,
    ok: collectors.filter((c) => c.status === 'ok').length,
    error: collectors.filter((c) => c.status === 'error').length,
    unavailable: collectors.filter((c) => c.status === 'unavailable').length,
    idle: collectors.filter((c) => c.status === 'idle').length,
    disabled: collectors.filter((c) => c.status === 'disabled').length,
    requests: collectors.reduce((sum, c) => sum + c.requests, 0),
    collector: collector?.status ?? null,
    generatedAt: new Date().toISOString(),
  };

  return { collectors, summary };
}