// Local-only HTTP + SSE surface for the realtime layer. Binds 127.0.0.1 so
// usage data never leaves the machine. /events streams new usage events and
// replays recent ones on reconnect via Last-Event-ID; /snapshot returns the
// live aggregate computed from SQLite.

import http from 'node:http';
import os from 'node:os';

import { closeDatabase, openDatabase } from '../db/index.mjs';
import { getAdapter } from '../adapters/index.mjs';
import { saveSourceEnabled, saveAlertsConfig } from '../config.mjs';
import { buildQuery, buildReport, listDimensions } from '../report/engine.mjs';
import { ALERT_DEFAULTS, alertThresholds } from '../alerts/rules.mjs';
import { listAlerts } from '../store/alerts.mjs';
import { buildSnapshot } from './aggregate.mjs';
import { buildCollectors } from './collectors.mjs';

function sseFrame(item) {
  return `id: ${item.seq}\nevent: usage\ndata: ${JSON.stringify(item.event)}\n\n`;
}

export function createRealtimeServer({ dbPath, config, ring, port = 8787, replayLimit = 50, collector = null, configPath = null }) {
  const db = openDatabase(dbPath);
  const clients = new Set();
  let heartbeat = null;

  function broadcast(item) {
    const frame = sseFrame(item);
    for (const res of clients) res.write(frame);
  }

  function broadcastAlert(alert) {
    const frame = `event: alert\ndata: ${JSON.stringify(alert)}\n\n`;
    for (const res of clients) res.write(frame);
  }

  function broadcastMute(muted) {
    const frame = `event: mute\ndata: ${JSON.stringify({ muted })}\n\n`;
    for (const res of clients) res.write(frame);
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
    clients.add(res);
    req.on('close', () => clients.delete(res));
  }

  function sendJson(res, data, status = 200) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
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

  function handleApi(url, res) {
    const flags = apiFlags(url);
    try {
      if (url.pathname === '/api/collectors') return sendJson(res, buildCollectors(db, { config, collector }));
      if (url.pathname === '/api/report') {
        const kind = typeof flags.kind === 'string' ? flags.kind : 'source';
        return sendJson(res, buildReport(db, { kind, flags, config }));
      }
      if (url.pathname === '/api/query') return sendJson(res, buildQuery(db, { flags, config }));
      if (url.pathname === '/api/dimensions') return sendJson(res, listDimensions(db));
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
      const message = String(error?.message ?? error);
      const badInput = message.startsWith('unknown report kind') || message.includes('Invalid time value') || message.includes('Invalid Date');
      return sendJson(res, { error: message }, badInput ? 400 : 500);
    }
    return sendJson(res, { error: 'not found' }, 404);
  }

  // POST /api/collectors {source, enabled} is the only mutation on this
  // loopback-bound surface: source ids are whitelisted against the registry,
  // the flag flips in-memory config (next collector tick obeys it) and persists.
  function handleCollectorToggle(req, res) {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      try {
        if (body.length > 4096) return sendJson(res, { error: 'body too large' }, 413);
        const payload = JSON.parse(body || '{}');
        const source = typeof payload.source === 'string' ? payload.source : null;
        if (!source || !getAdapter(source)) return sendJson(res, { error: 'unknown collector' }, 404);
        if (typeof payload.enabled !== 'boolean') return sendJson(res, { error: 'enabled must be a boolean' }, 400);
        config.sources[source] = { ...(config.sources?.[source] ?? {}), enabled: payload.enabled };
        const path = saveSourceEnabled(configPath, source, payload.enabled);
        return sendJson(res, { ok: true, source, enabled: payload.enabled, configPath: path, ...buildCollectors(db, { config, collector }) });
      } catch (error) {
        return sendJson(res, { error: String(error?.message ?? error) }, 500);
      }
    });
  }

  // POST /api/alerts/mute {muted} silences tray/badge notifications without
  // touching history recording; the flip persists and broadcasts so every
  // connected window and the tray react immediately.
  function handleAlertMute(req, res) {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      try {
        if (body.length > 4096) return sendJson(res, { error: 'body too large' }, 413);
        const payload = JSON.parse(body || '{}');
        if (typeof payload.muted !== 'boolean') return sendJson(res, { error: 'muted must be a boolean' }, 400);
        config.alerts = { ...(config.alerts ?? {}), muted: payload.muted };
        const path = saveAlertsConfig(configPath, { muted: payload.muted });
        broadcastMute(payload.muted);
        return sendJson(res, { ok: true, muted: payload.muted, configPath: path });
      } catch (error) {
        return sendJson(res, { error: String(error?.message ?? error) }, 500);
      }
    });
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/events') return handleEvents(req, res);
    if (url.pathname === '/snapshot') return sendJson(res, buildSnapshot(db, { timezone: config.timezone, ring }));
    if (url.pathname === '/health') return sendJson(res, { ok: true, lastSeq: ring.lastSeq, clients: clients.size });
    if (url.pathname.startsWith('/api/')) {
      if (req.method === 'POST' && url.pathname === '/api/collectors') return handleCollectorToggle(req, res);
      if (req.method === 'POST' && url.pathname === '/api/alerts/mute') return handleAlertMute(req, res);
      if (req.method !== 'GET') return sendJson(res, { error: 'method not allowed' }, 405);
      return handleApi(url, res);
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  return {
    broadcast,
    broadcastAlert,
    broadcastMute,
    listen() {
      return new Promise((resolve) => {
        server.listen(port, '127.0.0.1', () => {
          heartbeat = setInterval(() => {
            for (const res of clients) res.write(': ping\n\n');
          }, 15000);
          resolve(server.address().port);
        });
      });
    },
    close() {
      return new Promise((resolve) => {
        if (heartbeat) clearInterval(heartbeat);
        for (const res of clients) res.end();
        clients.clear();
        server.close(() => {
          closeDatabase(db);
          resolve();
        });
      });
    },
    get clientCount() {
      return clients.size;
    },
    get port() {
      return server.address()?.port ?? port;
    },
  };
}
