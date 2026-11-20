// Resident collector: polls every enabled adapter on a timer, writes new
// events to SQLite and pushes them to the ring buffer / SSE broadcast. Idle
// polling backs off; a failing source is isolated so the others keep running;
// cursors persist in source_state so a restart resumes without re-ingesting.

import { resolveAdapters } from '../adapters/index.mjs';
import { deleteEventsByRawRefPrefix, insertEvents, purgeRebuildEvents, upsertProject, upsertSession } from '../store/events.mjs';
import { loadSourceState, recordIngestRun, saveSourceState } from '../store/state.mjs';
import { upsertCalibration } from '../store/calibration.mjs';
import { insertAlert } from '../store/alerts.mjs';
import { evaluateAlerts } from '../alerts/rules.mjs';
import { closeDatabase, openDatabase } from '../db/index.mjs';

function deriveDimensions(db, events) {
  const sessions = new Map();
  const projects = new Map();
  for (const event of events) {
    const ts = event?.ts_utc ?? null;
    if (event?.session_id) {
      sessions.set(`${event.source}:${event.session_id}`, {
        source: event.source,
        session_id: event.session_id,
        project_key: event.project_key ?? null,
        project_path: event.project_path ?? null,
        agent_role: event.agent_role ?? null,
        started_at: ts,
        updated_at: ts,
      });
    }
    if (event?.project_key) {
      projects.set(event.project_key, { key: event.project_key, path: event.project_path ?? null, display_name: event.project_path ?? null });
    }
  }
  for (const session of sessions.values()) upsertSession(db, session);
  for (const project of projects.values()) upsertProject(db, project);
}

export function createCollector({
  config,
  dbPath,
  db: dbOverride = null,
  ring,
  onEvents = null,
  onAlert = null,
  onCommit = null,
  only = null,
  activeIntervalMs = 1000,
  idleIntervalMs = 5000,
}) {
  // A shared connection (serve) keeps PRAGMA data_version quiet for our own
  // writes, so the version counter is driven by onCommit instead of polling.
  const db = dbOverride ?? openDatabase(dbPath);
  const ownsDb = !dbOverride;
  let activeMs = activeIntervalMs;
  let idleMs = idleIntervalMs;
  let timer = null;
  let stopped = false;
  let lastNew = 0;
  let ticks = 0;
  let ticking = false;
  let lastTickAt = null;

  async function tick() {
    if (stopped) return;
    ticking = true;
    lastTickAt = new Date().toISOString();
    ticks += 1;
    const targets = resolveAdapters(config, { only });
    let totalNew = 0;
    const freshEvents = [];

    for (const { adapter, config: sourceConfig } of targets) {
      const sourceCfg = { ...sourceConfig, timezone: config.timezone };
      const run = {
        source: adapter.id, startedAt: new Date().toISOString(), finishedAt: null,
        filesScanned: 0, bytesRead: 0, rowsNew: 0, rowsDup: 0, rowsBad: 0, rowsRemoved: 0,
        rotatedFiles: [], rebuild: false, calibrationWritten: 0, coverage: null, error: null,
      };
      const previous = loadSourceState(db, adapter.id);
      try {
        const discovery = await adapter.discover(sourceCfg);
        if (discovery?.available === false) {
          run.error = discovery.reason ?? 'source unavailable';
          saveSourceState(db, adapter.id, { cursor: previous?.cursor ?? null, error: run.error });
          continue;
        }
        const result = await adapter.readIncremental(previous?.cursor ?? {}, sourceCfg, discovery);

        const events = (result?.events ?? []).map((raw) => adapter.normalize(raw, sourceCfg)).filter(Boolean);

        let inserted;
        if (result?.rebuild) {
          db.exec('BEGIN');
          try {
            const removed = purgeRebuildEvents(db, adapter.id, result?.scannedFiles);
            inserted = insertEvents(db, events, { timezone: config.timezone, transaction: false });
            db.exec('COMMIT');
            run.rowsRemoved += removed;
            run.rebuild = true;
          } catch (error) {
            if (db.isTransaction) db.exec('ROLLBACK');
            throw error;
          }
        } else {
          for (const relPath of result?.rotatedFiles ?? []) {
            run.rowsRemoved += deleteEventsByRawRefPrefix(db, adapter.id, `${relPath}:`);
          }
          inserted = insertEvents(db, events, { timezone: config.timezone });
        }
        run.rowsNew = inserted.inserted;
        run.rowsDup = inserted.duplicates;
        run.rowsBad = inserted.bad.length + Number(result?.badLines ?? 0);
        run.filesScanned = Number(result?.filesScanned ?? 0);
        run.bytesRead = Number(result?.bytesRead ?? 0);
        run.coverage = result?.coverage ?? null;
        run.rotatedFiles = result?.rotatedFiles ?? [];
        if (result?.calibration) {
          run.calibrationWritten = upsertCalibration(db, result.calibration, { version: `${adapter.id}-m13` });
        }

        const reset = Boolean(result?.rebuild) || (result?.rotatedFiles?.length ?? 0) > 0;
        // Calibration writes change reconcile reports without adding events.
        if (onCommit && (inserted.inserted > 0 || reset || run.calibrationWritten > 0)) {
          onCommit({ events: inserted.insertedEvents, reset });
        }
        deriveDimensions(db, inserted.insertedEvents);
        for (const row of inserted.insertedEvents) {
          const seq = ring.push(row);
          onEvents?.({ seq, event: row });
        }
        freshEvents.push(...inserted.insertedEvents);
        totalNew += inserted.inserted;
        saveSourceState(db, adapter.id, { cursor: result?.cursor ?? previous?.cursor ?? null, coverage: result?.coverage ?? null });
      } catch (error) {
        run.error = String(error?.message ?? error);
        saveSourceState(db, adapter.id, { cursor: previous?.cursor ?? null, error });
      } finally {
        run.finishedAt = new Date().toISOString();
        recordIngestRun(db, run);
      }
    }

    // Alert evaluation runs only when something new arrived, so idle ticks
    // stay cheap (the M15 idle-CPU promise). History is always recorded; the
    // muted flag rides along so notification consumers can silence themselves.
    if (totalNew > 0) {
      const drafts = evaluateAlerts(db, { config, newEvents: freshEvents, now: new Date().toISOString() });
      for (const draft of drafts) {
        const stored = insertAlert(db, draft);
        onAlert?.({ ...stored, muted: config.alerts?.muted === true });
      }
    }

    ticking = false;
    lastNew = totalNew;
    if (stopped) {
      if (ownsDb) closeDatabase(db);
      return;
    }
    timer = setTimeout(tick, totalNew > 0 ? activeMs : idleMs);
  }

  return {
    start() {
      if (!timer && !stopped) tick();
    },
    stop() {
      if (stopped) return;
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      if (!ticking && ownsDb) closeDatabase(db);
    },
    get lastNew() {
      return lastNew;
    },
    get ticks() {
      return ticks;
    },
    // Client-side cadence changes take effect immediately: re-arm the pending
    // tick so the next poll uses the new interval instead of the old one.
    setIntervals({ activeIntervalMs: nextActive = null, idleIntervalMs: nextIdle = null } = {}) {
      if (Number.isFinite(nextActive) && nextActive >= 100) activeMs = nextActive;
      if (Number.isFinite(nextIdle) && nextIdle >= 100) idleMs = nextIdle;
      if (timer && !stopped && !ticking) {
        clearTimeout(timer);
        timer = setTimeout(tick, idleMs);
      }
      return { activeIntervalMs: activeMs, idleIntervalMs: idleMs };
    },
    get status() {
      return { ticking, ticks, lastNew, lastTickAt, stopped, activeIntervalMs: activeMs, idleIntervalMs: idleMs };
    },
    get db() {
      return db;
    },
  };
}
