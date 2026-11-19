// Local-only HTTP + SSE surface for the realtime layer. Binds 127.0.0.1 so
// usage data never leaves the machine. /events streams new usage events and
// replays recent ones on reconnect via Last-Event-ID; /snapshot returns the
// live aggregate computed from SQLite.

import http from 'node:http';

import { closeDatabase, openDatabase } from '../db/index.mjs';
import { buildQuery, buildReport, listDimensions } from '../report/engine.mjs';
import { buildSnapshot } from './aggregate.mjs';
import { buildCollectors } from './collectors.mjs';

function sseFrame(item) {
  return `id: ${item.seq}\nevent: usage\ndata: ${JSON.stringify(item.event)}\n\n`;
}

export function createRealtimeServer({ dbPath, config, ring, port = 8787, replayLimit = 50, collector = null }) {
  const db = openDatabase(dbPath);
  const clients = new Set();
  let heartbeat = null;

  function broadcast(item) {
    const frame = sseFrame(item);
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
    } catch (error) {
      const message = String(error?.message ?? error);
      const badInput = message.startsWith('unknown report kind') || message.includes('Invalid time value') || message.includes('Invalid Date');
      return sendJson(res, { error: message }, badInput ? 400 : 500);
    }
    return sendJson(res, { error: 'not found' }, 404);
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/events') return handleEvents(req, res);
    if (url.pathname === '/snapshot') return sendJson(res, buildSnapshot(db, { timezone: config.timezone, ring }));
    if (url.pathname === '/health') return sendJson(res, { ok: true, lastSeq: ring.lastSeq, clients: clients.size });
    if (url.pathname.startsWith('/api/')) return handleApi(url, res);
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  return {
    broadcast,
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
