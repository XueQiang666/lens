// Local-only HTTP + SSE surface for the realtime layer. Binds 127.0.0.1 so
// usage data never leaves the machine. /events streams new usage events and
// replays recent ones on reconnect via Last-Event-ID; /snapshot returns the
// live aggregate computed from SQLite.
//
// This file is the composition root and nothing else: it reads its arguments,
// builds the pieces (snapshot state, cache, hub, mutations, handlers, router,
// lifecycle) and exposes the getters the CLI and the desktop app need. What a
// route *means* lives under handlers/.

import http from 'node:http';
import { dirname, join } from 'node:path';

import { closeDatabase, openDatabase } from '../db/index.mjs';
import { createDataVersion, createResultCache } from './cache.mjs';
import { createConfigMutations } from './config-mutations.mjs';
import { createBootToken, createReportToken } from './http-auth.mjs';
import { createHttpRouter } from './http-router.mjs';
import { createLifecycle } from './lifecycle.mjs';
import { createSnapshotState } from './snapshot-state.mjs';
import { createSseHub, sseFrame } from './sse-hub.mjs';
import { createRoutes } from './server/routes/index.mjs';
import { createCollectorStatsCache } from './collectors.mjs';
import { buildDataRisk } from './data-risk.mjs';
import { createLiveHandlers } from './handlers/live.mjs';
import { createReadApi } from './handlers/read-api.mjs';
import { createWriteHandlers } from './handlers/writes.mjs';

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
  const hub = createSseHub();
  const mutations = createConfigMutations({ config, configPath });
  // D17-2: a boot identity so clients can tell a serve restart (lastSeq resets
  // to 0) from a quiet stream, instead of mis-skipping refreshes for ~30s.
  const bootId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const bootToken = authToken ?? createBootToken();
  // Per-boot, in-memory only: the report page's read-only credential. Never
  // persisted, never equal to the boot token (SEC-01).
  const reportToken = createReportToken();

  // Other-process writes (CLI ingest, price set) show up in PRAGMA
  // data_version; reload the in-memory snapshot when that happens.
  function currentVersion() {
    const probe = version.probe();
    if (probe.changed) live.reload();
    return probe.version;
  }

  function broadcast(item) {
    hub.send(sseFrame(item));
  }

  function broadcastAlert(alert) {
    hub.send(`event: alert\ndata: ${JSON.stringify(alert)}\n\n`);
  }

  function broadcastMute(muted) {
    hub.send(`event: mute\ndata: ${JSON.stringify({ muted })}\n\n`);
  }

  const readApi = createReadApi({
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
  });

  const writes = createWriteHandlers({
    db,
    config,
    configPath,
    collector,
    mutations,
    accountService,
    // Every write that lands in SQLite invalidates both the version the
    // snapshot is keyed on and the serialised answers cached against it.
    onDataChanged: () => { version.bump(); results.clear(); },
    // A backup toggle changes what /health reports about data risk, which is
    // cached for five seconds on its own clock.
    onBackupConfigChanged: () => { riskCache.at = 0; },
    broadcastMute,
    backupRunNow,
    backupStatus,
  });

  const liveHandlers = createLiveHandlers({
    ring,
    hub,
    bootId,
    reportToken,
    live,
    version,
    results,
    db,
    config,
    mcpStatus,
    serviceInfo,
    backupStatus,
    recapCollector,
    currentVersion,
    currentDataRisk,
    replayLimit,
  });

  const routes = createRoutes({
    report: liveHandlers.handleReport,
    events: liveHandlers.handleEvents,
    snapshot: liveHandlers.handleSnapshot,
    health: liveHandlers.handleHealth,
    mcp: usageMcp,
    api: (req, res, url) => readApi.handleApi(url, res),
    modelMappings: writes.handleModelMappings,
    priceSave: writes.handlePriceSave,
    priceDelete: writes.handlePriceDelete,
    collectorToggle: writes.handleCollectorToggle,
    collectorInterval: writes.handleCollectorInterval,
    backupToggle: writes.handleBackupToggle,
    alertMute: writes.handleAlertMute,
    todoTransition: writes.handleTodoTransition,
    accountRevoke: writes.handleAccountRevoke,
  });

  // getPort is a thunk: with port 0 the real one only exists after listen().
  const handleRequest = createHttpRouter({
    routes,
    authToken: bootToken,
    reportToken,
    getPort: () => server.address()?.port ?? port,
  });
  const server = http.createServer(handleRequest);
  const lifecycle = createLifecycle({
    server,
    port,
    onBound: () => hub.startHeartbeat(),
    destroyStreams: () => hub.stop(),
    onClosed: () => { if (ownsDb) closeDatabase(db); },
  });

  return {
    broadcast,
    broadcastAlert,
    broadcastMute,
    listen: () => lifecycle.listen(),
    close: () => lifecycle.close(),
    get authToken() {
      return bootToken;
    },
    get bootId() {
      return bootId;
    },
    routes,
    get clientCount() {
      return hub.clientCount;
    },
    get port() {
      return server.address()?.port ?? port;
    },
  };
}
