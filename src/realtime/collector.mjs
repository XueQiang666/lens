// Resident collector: polls every enabled adapter on a timer, writes new
// events to SQLite and pushes them to the ring buffer / SSE broadcast. Idle
// polling backs off; a failing source is isolated so the others keep running;
// cursors persist in source_state so a restart resumes without re-ingesting.

import { resolveAdapters } from '../adapters/index.mjs';
import { ingestSource } from '../store/ingest.mjs';
import { pruneIngestRuns } from '../store/state.mjs';
import { insertAlert } from '../store/alerts.mjs';
import { evaluateAlerts } from '../alerts/rules.mjs';
import { closeDatabase, openDatabase } from '../db/index.mjs';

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
  pruneEveryTicks = 720,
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
  let lastError = null;
  let lastSourceError = null;
  // Retention runs on a slow cadence (every N ticks), never per tick: pruning
  // is a windowed scan and the idle-CPU promise forbids per-tick table work.
  let ticksSincePrune = 0;

  async function tick() {
    if (stopped || ticking) return;
    ticking = true;
    lastTickAt = new Date().toISOString();
    ticks += 1;
    let totalNew = 0;
    const freshEvents = [];
    const sourceErrors = [];

    try {
      const targets = resolveAdapters(config, { only });
      for (const { adapter, config: sourceConfig } of targets) {
        const { run, insertedEvents } = await ingestSource(db, adapter, sourceConfig, {
          timezone: config.timezone,
          hooks: { ring, onCommit, onEvent: onEvents },
        });
        freshEvents.push(...insertedEvents);
        totalNew += run.rowsNew;
        if (run.error) sourceErrors.push(`${adapter.id}: ${run.error}`);
      }
      lastSourceError = sourceErrors.length ? sourceErrors.join(' | ') : null;
      if (lastSourceError) lastError = lastSourceError;

      if (totalNew > 0) {
        const drafts = evaluateAlerts(db, { config, newEvents: freshEvents, now: new Date().toISOString() });
        for (const draft of drafts) {
          const stored = insertAlert(db, draft);
          onAlert?.({ ...stored, muted: config.alerts?.muted === true });
        }
      }

      ticksSincePrune += 1;
      if (ticksSincePrune >= pruneEveryTicks) {
        ticksSincePrune = 0;
        pruneIngestRuns(db);
      }
    } catch (error) {
      lastError = String(error?.message ?? error);
      console.error(`[lens collector] tick failed: ${lastError}`);
    } finally {
      ticking = false;
      lastNew = totalNew;
      if (stopped) {
        if (ownsDb) closeDatabase(db);
        return;
      }
      timer = setTimeout(tick, totalNew > 0 ? activeMs : idleMs);
    }
  }

  return {
    start() {
      if (!timer && !stopped) void tick().catch((error) => console.error(`[lens collector] tick failed: ${String(error?.message ?? error)}`));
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
      return { ticking, ticks, lastNew, lastTickAt, lastError, lastSourceError, stopped, activeIntervalMs: activeMs, idleIntervalMs: idleMs };
    },
    get db() {
      return db;
    },
  };
}
