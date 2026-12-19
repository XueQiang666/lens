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

// D52: one boundary set for every poll cadence. Two floors on purpose:
//   - MIN_POLL_INTERVAL_MS (100 ms) is the user-facing floor: `--interval`,
//     `--idle-interval` and the live setIntervals call never go below it,
//     because polling faster than the sources write only burns CPU.
//   - MIN_TIMER_INTERVAL_MS (1 ms) is the programmatic floor: the constructor
//     still accepts the small values tests use to exercise backoff, but never
//     arms a 0 ms timer (a NaN timeout is what Node silently downgrades to 1 ms
//     while printing TimeoutNaNWarning — D52).
export const MIN_POLL_INTERVAL_MS = 100;
export const MIN_TIMER_INTERVAL_MS = 1;
export const MAX_POLL_INTERVAL_MS = 60 * 60 * 1000;

export function normalizePollInterval(value, fallback, { min = MIN_TIMER_INTERVAL_MS } = {}) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < min) return fallback;
  return Math.min(Math.trunc(number), MAX_POLL_INTERVAL_MS);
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
  pruneEveryTicks = 720,
}) {
  // A shared connection (serve) keeps PRAGMA data_version quiet for our own
  // writes, so the version counter is driven by onCommit instead of polling.
  const db = dbOverride ?? openDatabase(dbPath);
  const ownsDb = !dbOverride;
  // D52: a NaN/0/negative cadence used to reach setTimeout, which Node quietly
  // downgrades to 1 ms (plus a TimeoutNaNWarning) — a 1000x CPU regression.
  let activeMs = normalizePollInterval(activeIntervalMs, 1000);
  let idleMs = normalizePollInterval(idleIntervalMs, 5000);
  let timer = null;
  let stopped = false;
  let lastNew = 0;
  let ticks = 0;
  let ticking = false;
  let lastTickAt = null;
  let lastError = null;
  let lastSourceError = null;
  // Transient per-tick progress for the first-run onboarding panel. In-memory
  // only (no DB write on the hot path) and null whenever no tick is running.
  let progress = null;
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
      const tickProgress = {
        startedAt: lastTickAt,
        sourcesTotal: targets.length,
        sourcesDone: 0,
        currentSource: targets[0]?.adapter.id ?? null,
        rowsNew: 0,
        bytesRead: 0,
        completed: [],
      };
      progress = tickProgress;
      for (const { adapter, config: sourceConfig } of targets) {
        tickProgress.currentSource = adapter.id;
        // One source throwing must not end the tick for the rest: the loop's
        // promise is isolation, and ingestSource normally reports failures on
        // the run instead of throwing (ROB-03).
        try {
          const { run, insertedEvents } = await ingestSource(db, adapter, sourceConfig, {
            timezone: config.timezone,
            hooks: { ring, onCommit, onEvent: onEvents, declaredSources: config.declaredSources },
            dbPath,
          });
          freshEvents.push(...insertedEvents);
          totalNew += run.rowsNew;
          tickProgress.sourcesDone += 1;
          tickProgress.rowsNew += Number(run.rowsNew) || 0;
          tickProgress.bytesRead += Number(run.bytesRead) || 0;
          tickProgress.completed.push({
            id: adapter.id,
            rowsNew: Number(run.rowsNew) || 0,
            bytesRead: Number(run.bytesRead) || 0,
            error: run.error ?? null,
          });
          if (run.error) sourceErrors.push(`${adapter.id}: ${run.error}`);
        } catch (error) {
          tickProgress.sourcesDone += 1;
          tickProgress.completed.push({
            id: adapter.id,
            rowsNew: 0,
            bytesRead: 0,
            error: String(error?.message ?? error),
          });
          sourceErrors.push(`${adapter.id}: ${String(error?.message ?? error)}`);
        }
      }
      lastSourceError = sourceErrors.length ? sourceErrors.join(' | ') : null;
      if (lastSourceError) lastError = lastSourceError;

      if (totalNew > 0) {
        const drafts = evaluateAlerts(db, { config, newEvents: freshEvents, now: new Date().toISOString() });
        for (const draft of drafts) {
          const stored = insertAlert(db, draft, { timezone: config.timezone });
          if (stored) onAlert?.({ ...stored, muted: config.alerts?.muted === true });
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
      progress = null;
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
      if (Number.isFinite(nextActive) && nextActive >= MIN_POLL_INTERVAL_MS) activeMs = Math.min(Math.trunc(nextActive), MAX_POLL_INTERVAL_MS);
      if (Number.isFinite(nextIdle) && nextIdle >= MIN_POLL_INTERVAL_MS) idleMs = Math.min(Math.trunc(nextIdle), MAX_POLL_INTERVAL_MS);
      if (timer && !stopped && !ticking) {
        clearTimeout(timer);
        timer = setTimeout(tick, lastNew > 0 ? activeMs : idleMs);
      }
      return { activeIntervalMs: activeMs, idleIntervalMs: idleMs };
    },
    get status() {
      const progressSnapshot = progress
        ? { ...progress, completed: progress.completed.map((item) => ({ ...item })) }
        : null;
      return { ticking, ticks, lastNew, lastTickAt, lastError, lastSourceError, stopped, activeIntervalMs: activeMs, idleIntervalMs: idleMs, progress: progressSnapshot };
    },
    get db() {
      return db;
    },
  };
}
