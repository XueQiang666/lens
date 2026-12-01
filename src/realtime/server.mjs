// Local-only HTTP + SSE surface for the realtime layer. Binds 127.0.0.1 so
// usage data never leaves the machine. /events streams new usage events and
// replays recent ones on reconnect via Last-Event-ID; /snapshot returns the
// live aggregate computed from SQLite.

import http from 'node:http';
import os from 'node:os';
import { dirname, join } from 'node:path';

import { closeDatabase, openDatabase } from '../db/index.mjs';
import { getAdapter } from '../adapters/index.mjs';
import { saveSourceEnabled, saveAlertsConfig, saveRealtimeConfig, saveModelMappings, saveBackupConfig } from '../config.mjs';
import { latestPriceSummary, upsertPriceRow, deleteManualPrice } from '../pricing/store.mjs';
import { buildQuery, buildReport, listDimensions } from '../report/engine.mjs';
import { buildProjectArchive, buildProjectAudit } from '../report/project-archive.mjs';
import { ALERT_DEFAULTS, alertThresholds } from '../alerts/rules.mjs';
import { listAlerts } from '../store/alerts.mjs';
import { buildCollectors, createCollectorStatsCache } from './collectors.mjs';
import { buildDataRisk, buildSourceStale } from './data-risk.mjs';
import { canonicalQueryKey, createDataVersion, createResultCache } from './cache.mjs';
import { createSnapshotState } from './snapshot-state.mjs';
import { renderReportPage } from './report-page.mjs';
import { queryRecap, assertRecapDays } from '../recap/query.mjs';
import { listTodoAudit, TODO_STATUSES, transitionRecapTodo } from '../recap/todo-state.mjs';
import { queryCreditLedger, CreditLedgerInputError } from '../credits/ledger.mjs';
import { aggregateProjects, attachUsage, rankFiles, summarize, summarizeSources } from '../recap/aggregate.mjs';
import { RangeInputError, localDayKey } from '../time.mjs';
import { createBootToken, requestAuthenticated, trustedLoopbackSource } from './http-auth.mjs';
import { readBody as readRequestBody } from './body.mjs';
import { createRoutes } from './server/routes/index.mjs';
import { HttpError } from '../http-error.mjs';

function isoOrNull(ts) {
  return Number.isFinite(ts) ? new Date(ts).toISOString() : null;
}

// Read-only recap window for the client. Bodies are not stored, so the
// payload carries counts only; `dataThrough` tells the UI how fresh capture is.
function buildRecapReport(db, { days, config, todoFilters = {}, now = new Date() }) {
  const timezone = config.timezone ?? 'Asia/Shanghai';
  const window = queryRecap(db, { days, timezone, now });
  const status = typeof todoFilters.status === 'string' ? todoFilters.status : '';
  const source = typeof todoFilters.source === 'string' ? todoFilters.source : '';
  const project = typeof todoFilters.project === 'string' ? todoFilters.project : '';
  if (status && !TODO_STATUSES.includes(status)) throw new RangeInputError(`invalid todo status: ${status}`);
  const scopedTodos = window.todos.filter((todo) =>
    (!source || todo.source === source) && (!project || todo.project === project));
  const statusTodos = scopedTodos.filter((todo) => !status || todo.status === status);
  const todos = statusTodos;
  const todayKey = localDayKey(now.toISOString(), timezone);
  const todayTodos = statusTodos.filter((todo) =>
    localDayKey(new Date(todo.ts).toISOString(), timezone) === todayKey
    && (status ? true : ['candidate', 'confirmed'].includes(todo.status)));
  attachUsage(db, window.sessions, { since: window.sinceMs, until: window.untilMs });
  const totals = summarize(window.sessions);
  totals.days = window.activeDays;
  const projects = aggregateProjects(window.sessions);
  const files = rankFiles(window.sessions, 12);
  const latest = db.prepare('SELECT MAX(last_ts) AS ts FROM recap_day').get();
  const sessions = window.sessions.slice(0, 200).map((session) => ({
    session_id: session.sessionId,
    source: session.source,
    display_session_id: session.displaySessionId,
    project: session.project,
    subagent: session.subagent,
    model: session.model,
    messages: session.human.length,
    tools: session.tools,
    requests: session.requests,
    tokens: session.tokens,
    credits: session.credits,
    first_ts: isoOrNull(session.firstTs),
    last_ts: isoOrNull(session.lastTs),
    top_files: Object.entries(session.edits)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([file, count]) => ({ file, count })),
  }));
  return {
    kind: 'recap',
    days,
    window: { since: window.sinceIso, until: window.untilIso, keys: window.dayKeys },
    totals,
    bySource: summarizeSources(window.sessions),
    projects,
    files,
    todos,
    todayTodos,
    todoFilters: { status, source, project },
    todoFacets: {
      sources: [...new Set(window.todos.map((todo) => todo.source).filter(Boolean))].sort(),
      projects: [...new Set(window.todos.map((todo) => todo.project).filter(Boolean))].sort(),
    },
    skills: window.skills,
    sessions,
    dataThrough: latest?.ts ?? null,
  };
}

function sseFrame(item) {
  return `id: ${item.seq}\nevent: usage\ndata: ${JSON.stringify(item.event)}\n\n`;
}

// D68: an SSE client that stops reading would otherwise let the kernel-visible
// write buffer grow without bound, and a socket that dies mid-stream would
// throw EPIPE straight out of the broadcast loop. One cap and one error
// listener per client keeps both failures local to the client that caused them.
export const MAX_CLIENT_BUFFER_BYTES = 1024 * 1024;

export function createClientSet({ maxBufferBytes = MAX_CLIENT_BUFFER_BYTES } = {}) {
  const clients = new Set();
  function forget(res) {
    clients.delete(res);
    return false;
  }
  return {
    get size() {
      return clients.size;
    },
    has(res) {
      return clients.has(res);
    },
    delete(res) {
      return clients.delete(res);
    },
    add(res) {
      clients.add(res);
      res.on('error', () => forget(res));
      res.on('close', () => forget(res));
      return res;
    },
    // Returns the number of clients that actually received the frame.
    send(frame) {
      let sent = 0;
      for (const res of clients) {
        if (res.destroyed || res.writableEnded) {
          forget(res);
          continue;
        }
        if (res.writableLength > maxBufferBytes) {
          // The client is not draining. Drop it rather than buffer the whole
          // stream for a reader that may never come back; it reconnects with
          // Last-Event-ID and replays from the ring.
          forget(res);
          res.destroy();
          continue;
        }
        res.write(frame);
        sent += 1;
      }
      return sent;
    },
    endAll() {
      for (const res of clients) {
        try { res.end(); } catch { /* already gone */ }
        // A reader that stopped draining never finishes the graceful end, and
        // server.close() then waits forever. Destroy after end; the ring already
        // gives reconnecting clients Last-Event-ID replay (D154).
        try { res.destroy(); } catch { /* already gone */ }
      }
      clients.clear();
    },
  };
}

export function createRealtimeServer({
  dbPath,
  db: dbOverride = null,
  config,
  ring,
  port = 8787,
  replayLimit = 50,
  collector = null,
  recapCollector = null,
  configPath = null,
  snapshotState = null,
  dataVersion = null,
  cache = null,
  // MCP surface: the /mcp handler over the usage library and a /health
  // session-status closure; both absent → usage-only server without MCP.
  usageMcp = null,
  mcpStatus = null,
  // 服务状态视图：pid / startedAt / uptime / version，由 CLI 接线注入
  //（server.mjs 不直接摸 package.json，测试可注入桩）
  serviceInfo = null,
  // M39 定时备份：worker 状态闭包（enabled / lastRunAt / lastError / 快照数）
  backupStatus = null,
  backupRunNow = null,
  authToken = null,
  accountService = null,
  // D69: relative windows ("today", "7d") resolve against the wall clock, so
  // the day they belong to has to be part of the cache key. Tests pin it.
  clock = Date.now,
}) {
  const db = dbOverride ?? openDatabase(dbPath);
  const ownsDb = !dbOverride;
  const live = snapshotState ?? createSnapshotState({ db, timezone: config.timezone });
  const version = dataVersion ?? createDataVersion({ db });
  const results = cache ?? createResultCache();
  const collectorStats = createCollectorStatsCache({ db, clock });
  const riskCache = { at: 0, value: null };
  const currentDataRisk = (now = Date.now()) => {
    if (riskCache.value && now - riskCache.at < 5000) return riskCache.value;
    riskCache.at = now;
    try {
      riskCache.value = buildDataRisk({ db, dbPath, config, configPath, backupsDir: join(config.dataDir ?? dirname(dbPath), 'backups'), now });
    } catch {
      riskCache.value = {
        firstRun: false,
        backup: {
          enabled: config?.backup?.enabled === true,
          snapshotCount: 0,
          latestSnapshotAt: null,
          needsAttention: true,
        },
        sourceWindow: { limited: false, sources: [] },
        generatedAt: new Date(now).toISOString(),
        error: 'data_risk_unavailable',
      };
    }
    return riskCache.value;
  };
  const clients = createClientSet();
  let heartbeat = null;
  // D17-2: a boot identity so clients can tell a serve restart (lastSeq resets
  // to 0) from a quiet stream, instead of mis-skipping refreshes for ~30s.
  const bootId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const bootToken = authToken ?? createBootToken();

  // Other-process writes (CLI ingest, price set) show up in PRAGMA
  // data_version; reload the in-memory snapshot when that happens.
  function currentVersion() {
    const probe = version.probe();
    if (probe.changed) live.reload();
    return probe.version;
  }

  function broadcast(item) {
    clients.send(sseFrame(item));
  }

  function broadcastAlert(alert) {
    clients.send(`event: alert\ndata: ${JSON.stringify(alert)}\n\n`);
  }

  function broadcastMute(muted) {
    clients.send(`event: mute\ndata: ${JSON.stringify({ muted })}\n\n`);
  }

  function handleEvents(req, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 2000\n\n');
    const lastId = req.headers['last-event-id'];
    if (lastId !== undefined) {
      for (const item of ring.since(lastId).slice(-replayLimit)) res.write(sseFrame(item));
    }
    // createClientSet registers the close/error listeners that drop this
    // client, so a dead socket cannot linger in the broadcast set (D68).
    clients.add(res);
  }

  function sendJson(res, data, status = 200) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  }

  function errorCode(error, fallback) {
    if (error instanceof HttpError) return error.code;
    if (error instanceof SyntaxError) return 'invalid_json';
    if (error instanceof RangeInputError) return 'invalid_range';
    if (typeof error?.code === 'string' && /^[a-z0-9_.:-]{1,120}$/.test(error.code)) return error.code;
    return fallback;
  }

  function sendError(res, status, code, error = null) {
    if (error && status >= 500) console.error(`[lens serve] request failed: ${String(error?.message ?? error)}`);
    return sendJson(res, { error: code }, status);
  }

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

  // D17-5: cap the body while streaming, not after 'end' — a malicious or
  // broken client must not make the server buffer an unbounded payload first.
  function readBody(req, res, onParsed, maxBytes = 4096) {
    readRequestBody(req, { maxBytes }).then((payload) => {
      try {
        const result = onParsed(payload);
        if (result && typeof result.catch === 'function') {
          result.catch((error) => sendError(res, error instanceof HttpError ? error.status : 500, errorCode(error, 'internal_error'), error));
        }
      } catch (error) {
        sendError(res, error instanceof HttpError ? error.status : 500, errorCode(error, 'internal_error'), error);
      }
    }).catch((error) => sendError(res, error instanceof HttpError ? error.status : 500, errorCode(error, 'internal_error'), error));
  }

  function requireJson(req, res) {
    const contentType = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/json') {
      sendError(res, 415, 'invalid_content_type');
      return false;
    }
    return true;
  }

  function mappingText(value, label, required = false) {
    if (value === undefined || value === null || value === '') {
      if (required) throw new Error(`${label} is required`);
      return null;
    }
    if (typeof value !== 'string' || value.trim().length > 200) throw new Error(`${label} must be a short string`);
    return value.trim();
  }

  function normalizeMappings(value) {
    if (!Array.isArray(value) || value.length > 200) throw new Error('mappings must be an array of at most 200 entries');
    return value.map((entry, index) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`mappings[${index}] must be an object`);
      const mapping = {};
      for (const field of ['source', 'provider', 'raw', 'display', 'name']) {
        const text = mappingText(entry[field], field);
        if (text) mapping[field] = text;
      }
      const model = mappingText(entry.model, 'model', true);
      if (!mapping.raw && !mapping.display) throw new Error(`mappings[${index}] needs raw or display`);
      return { ...mapping, model };
    });
  }

  function handleModelMappings(req, res) {
    readBody(req, res, (payload) => {
      try {
        const mappings = normalizeMappings(payload.mappings);
        const path = saveModelMappings(configPath, mappings);
        config.modelMappings = mappings;
        version.bump();
        results.clear();
        return sendJson(res, { ok: true, mappings, configPath: path });
      } catch (error) {
        return sendError(res, 400, 'invalid_model_mapping', error);
      }
    }, 64 * 1024);
  }

  function priceNumber(value, label, required = false) {
    if (value === undefined || value === null || value === '') {
      if (required) throw new Error(`${label} is required`);
      return null;
    }
    const number = Number(value);
    if (!Number.isFinite(number) || number < 0) throw new Error(`${label} must be a non-negative number`);
    return number;
  }

  function handlePriceSave(req, res) {
    readBody(req, res, (payload) => {
      let row;
      try {
        const modelKey = mappingText(payload.modelKey, 'modelKey', true);
        const priceVersion = mappingText(payload.version, 'version', true);
        const currency = mappingText(payload.currency, 'currency', true)?.toUpperCase();
        const unit = mappingText(payload.unit, 'unit', true);
        const confidence = mappingText(payload.confidence, 'confidence') ?? 'official';
        if (!/^[A-Z]{3}$/.test(currency)) throw new Error('currency must be a 3-letter code');
        if (unit !== '1M tokens') throw new Error('unit must be 1M tokens');
        if (!['official', 'assumed'].includes(confidence)) throw new Error('confidence must be official|assumed');
        row = {
          modelKey,
          source: mappingText(payload.source, 'source'),
          provider: mappingText(payload.provider, 'provider'),
          currency,
          unit,
          input: priceNumber(payload.input, 'input', true),
          output: priceNumber(payload.output, 'output', true),
          cacheRead: priceNumber(payload.cacheRead, 'cacheRead'),
          cacheWrite: priceNumber(payload.cacheWrite, 'cacheWrite'),
          reasoning: priceNumber(payload.reasoning, 'reasoning'),
          version: priceVersion,
          fetchedAt: new Date().toISOString(),
          confidence,
          note: mappingText(payload.note, 'note'),
          isManual: true,
        };
      } catch (error) {
        return sendError(res, 400, 'invalid_price_request', error);
      }
      try {
        const action = upsertPriceRow(db, row);
        version.bump();
        results.clear();
        return sendJson(res, { ok: true, action, price: latestPriceSummary(db).find((item) =>
          item.modelKey === row.modelKey.toLowerCase()
          && item.source === (row.source ?? '').toLowerCase()
          && item.provider === (row.provider ?? '').toLowerCase()
          && item.version === row.version) });
      } catch (error) {
        return sendError(res, 500, 'internal_error', error);
      }
    });
  }

  function handlePriceDelete(req, res) {
    readBody(req, res, (payload) => {
      try {
        const modelKey = mappingText(payload.modelKey, 'modelKey', true);
        const priceVersion = mappingText(payload.version, 'version', true);
        const deleted = deleteManualPrice(db, {
          modelKey,
          source: mappingText(payload.source, 'source'),
          provider: mappingText(payload.provider, 'provider'),
          version: priceVersion,
        });
        if (!deleted) return sendJson(res, { error: 'manual price not found' }, 404);
        version.bump();
        results.clear();
        return sendJson(res, { ok: true, deleted });
      } catch (error) {
        return sendError(res, 400, 'invalid_price_request', error);
      }
    });
  }

  // Collector, model-mapping, price and alert mutations all stay on this
  // loopback-bound surface; source ids are checked against the registry.
  function handleCollectorToggle(req, res) {
    readBody(req, res, (payload) => {
      const source = typeof payload.source === 'string' ? payload.source : null;
      if (!source || !getAdapter(source)) return sendJson(res, { error: 'unknown collector' }, 404);
      if (typeof payload.enabled !== 'boolean') return sendJson(res, { error: 'enabled must be a boolean' }, 400);
      // Persist first: mutating the in-memory config before a failed write made
      // the UI report success until the next restart reverted it (D155).
      const path = saveSourceEnabled(configPath, source, payload.enabled);
      config.sources[source] = { ...(config.sources?.[source] ?? {}), enabled: payload.enabled };
      return sendJson(res, { ok: true, source, enabled: payload.enabled, configPath: path, ...buildCollectors(db, { config, collector }) });
    });
  }

  // The idle poll cadence is a resident-process setting; changing it re-arms
  // the collector immediately, so no restart is needed.
  const IDLE_CHOICES = new Set([1000, 2000, 5000, 10000]);
  function handleCollectorInterval(req, res) {
    readBody(req, res, (payload) => {
      const idleIntervalMs = Number(payload.idleIntervalMs);
      if (!IDLE_CHOICES.has(idleIntervalMs)) return sendJson(res, { error: 'unsupported idleIntervalMs' }, 400);
      const path = saveRealtimeConfig(configPath, { idleIntervalMs });
      config.realtime = { ...(config.realtime ?? {}), idleIntervalMs };
      collector?.setIntervals?.({ idleIntervalMs });
      return sendJson(res, { ok: true, idleIntervalMs, configPath: path });
    });
  }

  function handleBackupToggle(req, res) {
    readBody(req, res, async (payload) => {
      if (typeof payload.enabled !== 'boolean') return sendJson(res, { error: 'enabled must be a boolean' }, 400);
      const path = saveBackupConfig(configPath, { enabled: payload.enabled });
      config.backup = { ...(config.backup ?? {}), enabled: payload.enabled };
      const snapshot = payload.enabled && backupRunNow ? await backupRunNow() : null;
      riskCache.at = 0;
      return sendJson(res, { ok: true, enabled: payload.enabled, configPath: path, snapshot, backup: backupStatus ? backupStatus() : null });
    });
  }

  // POST /api/alerts/mute {muted} silences tray/badge notifications without
  // touching history recording; the flip persists and broadcasts so every
  // connected window and the tray react immediately.
  function handleAlertMute(req, res) {
    readBody(req, res, (payload) => {
      if (typeof payload.muted !== 'boolean') return sendJson(res, { error: 'muted must be a boolean' }, 400);
      const path = saveAlertsConfig(configPath, { muted: payload.muted });
      config.alerts = { ...(config.alerts ?? {}), muted: payload.muted };
      broadcastMute(payload.muted);
      return sendJson(res, { ok: true, muted: payload.muted, configPath: path });
    });
  }

  function handleTodoTransition(req, res) {
    readBody(req, res, (payload) => {
      try {
        const todo = transitionRecapTodo(db, {
          todoKey: payload.todoKey,
          action: payload.action,
          expectedVersion: payload.expectedVersion,
          operator: os.userInfo().username,
          note: payload.note,
        });
        version.bump();
        results.clear();
        return sendJson(res, { ok: true, todo });
      } catch (error) {
        return sendError(res, error instanceof HttpError ? error.status : 400, errorCode(error, 'invalid_todo_request'), error);
      }
    });
  }

  function handleAccountRevoke(req, res) {
    readBody(req, res, async (payload) => {
      if (payload?.confirm !== true || typeof payload.accountId !== 'string' || !payload.accountId) {
        return sendJson(res, { error: 'account revoke requires accountId and confirm=true' }, 400);
      }
      if (!accountService) return sendJson(res, { error: 'account service unavailable' }, 503);
      try {
        const account = await accountService.revoke(payload.accountId);
        version.bump();
        results.clear();
        return sendJson(res, { ok: true, account });
      } catch (error) {
        const code = error instanceof HttpError ? error.code : 'account_revoke_failed';
        const status = error instanceof HttpError ? error.status : 500;
        return sendError(res, status, code, error);
      }
    });
  }

  function handleReport(req, res) {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:; frame-ancestors 'none'",
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Set-Cookie': `lens_auth=${bootToken}; Path=/; HttpOnly; SameSite=Strict; Max-Age=3600`,
    });
    res.end(renderReportPage());
  }

  function handleSnapshot(req, res) {
    currentVersion();
    return sendJson(res, live.snapshot(ring));
  }

  function handleHealth(req, res) {
    const now = Date.now();
    return sendJson(res, {
      ok: true,
      bootId,
      lastSeq: ring.lastSeq,
      ringTruncated: ring.truncated,
      firstSeq: ring.firstSeq,
      clients: clients.size,
      dataVersion: version.version,
      cache: results.stats,
      mcp: mcpStatus ? mcpStatus() : null,
      service: serviceInfo ? serviceInfo() : null,
      backup: backupStatus ? backupStatus() : null,
      recapCollector: recapCollector?.status ?? null,
      sourceStale: buildSourceStale(db, { config, now }),
      dataRisk: currentDataRisk(now),
    });
  }

  const routes = createRoutes({
    report: handleReport,
    events: handleEvents,
    snapshot: handleSnapshot,
    health: handleHealth,
    mcp: usageMcp,
    api: (req, res, url) => handleApi(url, res),
    modelMappings: handleModelMappings,
    priceSave: handlePriceSave,
    priceDelete: handlePriceDelete,
    collectorToggle: handleCollectorToggle,
    collectorInterval: handleCollectorInterval,
    backupToggle: handleBackupToggle,
    alertMute: handleAlertMute,
    todoTransition: handleTodoTransition,
    accountRevoke: handleAccountRevoke,
  });

  const server = http.createServer(async (req, res) => {
    try {
      const actualPort = server.address()?.port ?? port;
      if (!trustedLoopbackSource(req, actualPort)) return sendJson(res, { error: 'untrusted origin' }, 403);
      const publicRoute = req.url === '/health' || req.url === '/report';
      if (!publicRoute && !requestAuthenticated(req, bootToken)) return sendJson(res, { error: 'unauthorized' }, 401);
      let url;
      try {
        url = new URL(req.url, 'http://127.0.0.1');
      } catch {
        return sendJson(res, { error: 'invalid_url' }, 400);
      }
      const route = routes.find((entry) => entry.path === url.pathname && (entry.method === '*' || entry.method === req.method));
      if (url.pathname.startsWith('/api/')) {
        if (req.method === 'POST') {
          if (!requireJson(req, res)) return;
          if (!route) return sendJson(res, { error: 'method_not_allowed' }, 405);
        } else if (req.method !== 'GET') {
          return sendJson(res, { error: 'method not allowed' }, 405);
        }
        if (!route) return sendJson(res, { error: 'not found' }, 404);
        return await route.handler(req, res, url);
      }
      if (route && (!route.optional || route.handler)) return await route.handler(req, res, url);
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    } catch (error) {
      if (res.headersSent) return res.destroy();
      return sendError(res, error instanceof HttpError ? error.status : 500, errorCode(error, 'internal_error'), error);
    }
  });

  return {
    broadcast,
    broadcastAlert,
    broadcastMute,
    listen() {
      return new Promise((resolve, reject) => {
        const onError = (error) => {
          server.off('listening', onListening);
          reject(error);
        };
        const onListening = () => {
          server.off('error', onError);
          heartbeat = setInterval(() => {
            // The same guarded send drops sockets that died since the last
            // frame instead of writing a ping into a closed stream (D68).
            clients.send(': ping\n\n');
          }, 15000);
          resolve(server.address().port);
        };
        server.once('error', onError);
        server.once('listening', onListening);
        try {
          server.listen(port, '127.0.0.1');
        } catch (error) {
          server.off('error', onError);
          server.off('listening', onListening);
          reject(error);
        }
      });
    },
    close() {
      return new Promise((resolve) => {
        if (heartbeat) clearInterval(heartbeat);
        clients.endAll();
        server.close(() => {
          if (ownsDb) closeDatabase(db);
          resolve();
        });
      });
    },
    get authToken() {
      return bootToken;
    },
    get bootId() {
      return bootId;
    },
    routes,
    get clientCount() {
      return clients.size;
    },
    get port() {
      return server.address()?.port ?? port;
    },
  };
}
