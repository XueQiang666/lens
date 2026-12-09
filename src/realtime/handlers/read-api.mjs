import os from 'node:os';

import { buildQuery, buildReport, listDimensions } from '../../report/engine.mjs';
import { buildProjectArchive, buildProjectAudit } from '../../report/project-archive.mjs';
import { ALERT_DEFAULTS, alertThresholds } from '../../alerts/rules.mjs';
import { listAlerts } from '../../store/alerts.mjs';
import { latestPriceSummary } from '../../pricing/store.mjs';
import { assertRecapDays } from '../../recap/query.mjs';
import { listTodoAudit } from '../../recap/todo-state.mjs';
import { CreditLedgerInputError, queryCreditLedger } from '../../credits/ledger.mjs';
import { RangeInputError, localDayKey } from '../../time.mjs';
import { HttpError } from '../../http-error.mjs';
import { canonicalQueryKey } from '../cache.mjs';
import { buildCollectors } from '../collectors.mjs';
import { buildSourceStale } from '../data-risk.mjs';
import { errorCode, sendError, sendJson } from '../http-router.mjs';
import { buildRecapReport } from './recap-report.mjs';

// The read side: every GET /api/* route. They share one cache and one notion of
// "which data version am I answering for", so they are built together rather
// than each holding its own copy of the version probe.

export function createReadApi({
  db,
  config,
  configPath,
  clock,
  collector,
  collectorStats,
  accountService,
  currentVersion,
  currentDataRisk,
  results,
}) {
  // Read-only analysis API shared with the CLI engine. Query params use the
  // same flag names as the CLI (source/model/range/since/until/quality/...).
  function apiFlags(url) {
    const flags = {};
    for (const [key, value] of url.searchParams.entries()) {
      flags[key] = key === 'rows' ? value !== '0' && value !== 'false' : value;
    }
    return flags;
  }

  // Read-only report endpoints are cached per data version: an idle 1s refresh
  // re-serialises the previous answer instead of re-running the aggregates.
  function cachedJson(url, res, compute) {
    const key = canonicalQueryKey(url.pathname, url.searchParams);
    const current = currentVersion();
    const hit = results.get(key, current);
    if (hit.hit) return sendJson(res, hit.value);
    const value = compute();
    results.set(key, current, value);
    return sendJson(res, value);
  }

  // D69: "today" and "Nd" are resolved against the wall clock when the query
  // runs, but neither the cache key nor the data version carries a date — a
  // serve that is idle across local midnight would keep answering with
  // yesterday's window until some write bumps the version. Folding the local
  // day into the key retires yesterday's entry at the day boundary.
  function dayScopedUrl(url) {
    const scoped = new URL(url);
    scoped.searchParams.set('_day', localDayKey(new Date(clock()).toISOString(), config.timezone ?? 'Asia/Shanghai'));
    return scoped;
  }

  function relativeWindow(url) {
    const params = url.searchParams;
    if (params.has('since') || params.has('until')) return false;
    const range = params.get('range');
    return range !== null && /^(today|\d+d)$/.test(range);
  }

  function cachedWindowJson(url, res, compute) {
    return cachedJson(relativeWindow(url) ? dayScopedUrl(url) : url, res, compute);
  }

  function handleApi(url, res) {
    const flags = apiFlags(url);
    try {
      if (url.pathname === '/api/collectors') {
        // Cursors, ingest runs and risks stay live; the three full-table
        // aggregates share one TTL so an active collector's per-tick version
        // bump cannot force a rescan on every refresh (D70).
        const now = clock();
        const bundle = collectorStats.get(now);
        const stale = buildSourceStale(db, { config, now });
        const risks = currentDataRisk(now);
        return sendJson(res, buildCollectors(db, {
          config, collector, stats: bundle.sourceStats, states: bundle.states,
          activityStats: bundle.activityStats, now, stale, risks,
        }));
      }
      if (url.pathname === '/api/projects') {
        if (flags.audit === '1' || flags.audit === 'true') return sendJson(res, buildProjectAudit(db));
        if (typeof flags.key !== 'string' || !flags.key) return sendJson(res, { projects: buildProjectAudit(db).projects });
        return sendJson(res, buildProjectArchive(db, {
          projectKey: flags.key,
          range: typeof flags.range === 'string' ? flags.range : '7d',
          since: typeof flags.since === 'string' ? flags.since : null,
          until: typeof flags.until === 'string' ? flags.until : null,
          config,
          // Relative windows resolve against the injected clock, like every
          // other read route; falling back to the wall clock here made the
          // archive disagree with /api/report for the same serve process.
          now: new Date(clock()),
        }));
      }
      if (url.pathname === '/api/report') {
        const kind = typeof flags.kind === 'string' ? flags.kind : 'source';
        return cachedWindowJson(url, res, () => buildReport(db, { kind, flags, config }));
      }
      if (url.pathname === '/api/recap/todos/audit') {
        try {
          return sendJson(res, { audit: listTodoAudit(db, flags.key, Number(flags.limit ?? 100)) });
        } catch (error) {
          return sendError(res, error.code === 'todo_not_found' ? 404 : 400, errorCode(error, 'invalid_todo_request'), error);
        }
      }
      if (url.pathname === '/api/recap') {
        const days = assertRecapDays(Number(flags.days ?? 7));
        return cachedJson(dayScopedUrl(url), res, () => buildRecapReport(db, {
          days, config,
          todoFilters: { status: flags.status ?? '', source: flags.source ?? '', project: flags.project ?? '' },
        }));
      }
      if (url.pathname === '/api/query') return cachedWindowJson(url, res, () => buildQuery(db, { flags, config }));
      if (url.pathname === '/api/credits') return cachedWindowJson(url, res, () => queryCreditLedger(db, { flags, config }));
      if (url.pathname === '/api/accounts') return sendJson(res, { accounts: accountService?.list() ?? [] });
      if (url.pathname === '/api/dimensions') return cachedJson(url, res, () => listDimensions(db, config));
      if (url.pathname === '/api/pricing') {
        return sendJson(res, {
          mappings: config.modelMappings ?? [],
          prices: latestPriceSummary(db),
          sources: Object.keys(config.sources ?? {}).sort(),
          models: listDimensions(db, config).models.slice(0, 300),
          configPath,
        });
      }
      if (url.pathname === '/api/alerts') {
        return sendJson(res, {
          muted: config.alerts?.muted === true,
          thresholds: alertThresholds(config),
          defaults: ALERT_DEFAULTS,
          alerts: listAlerts(db, { kind: flags.kind ?? null, limit: Number(flags.limit ?? 200), since: flags.since ?? null }),
        });
      }
      if (url.pathname === '/api/perf') {
        const cpu = process.cpuUsage();
        const mem = process.memoryUsage();
        return sendJson(res, {
          cpu_user_us: cpu.user,
          cpu_system_us: cpu.system,
          rss_bytes: mem.rss,
          heap_used_bytes: mem.heapUsed,
          uptime_s: process.uptime(),
          timestamp_ms: Date.now(),
          cores: os.availableParallelism(),
          collector: collector?.status ?? null,
        });
      }
    } catch (error) {
      const badInput = error instanceof HttpError ? error.status < 500 : error instanceof RangeInputError || error instanceof CreditLedgerInputError || error.code === 'invalid_todo_action' || error.code === 'invalid_todo_transition';
      return sendError(res, error instanceof HttpError ? error.status : badInput ? 400 : 500, errorCode(error, badInput ? 'invalid_request' : 'internal_error'), error);
    }
    return sendJson(res, { error: 'not found' }, 404);
  }

  return { handleApi };
}
