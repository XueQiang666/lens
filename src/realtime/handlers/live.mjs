import { renderReportPage } from '../report-page.mjs';
import { sseFrame } from '../sse-hub.mjs';
import { buildSourceStale } from '../data-risk.mjs';
import { sendJson } from '../http-router.mjs';

// The live surface: everything answered from in-memory state rather than a
// query — the event stream, the snapshot, /health, and the report page that
// consumes them. Keeping them together is what lets the facade stay a
// composition root: none of these touch SQLite directly.

export function createLiveHandlers({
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
}) {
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
    // The hub registers the close/error listeners that drop this client, so a
    // dead socket cannot linger in the broadcast set (D68).
    hub.add(res);
  }

  function handleReport(req, res) {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:; frame-ancestors 'none'",
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      // Read-only credential: the page may query reports, never mutate. Kept
      // apart from the boot token so an anonymous GET cannot mint write access.
      'Set-Cookie': `lens_report=${reportToken}; Path=/; HttpOnly; SameSite=Strict; Max-Age=3600`,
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
      clients: hub.clientCount,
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

  return {
    handleEvents,
    handleReport,
    handleSnapshot,
    handleHealth,
  };
}
