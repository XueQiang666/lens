// Shared single-source ingest orchestration (D09): the CLI `ingest` command
// and the resident collector tick used to carry ~80 duplicated lines each
// (rebuild transaction, rotation purge, coverage/calibration, cursor save,
// run audit). One implementation, two callers; realtime side effects ride in
// as hooks so the CLI path stays side-effect free.
import { deleteEventsByRawRefPrefix, insertEvents, purgeRebuildEvents, recalibrateEvents, upsertProject, upsertSession } from './events.mjs';
import { loadSourceState, recordIngestRun, saveSourceState } from './state.mjs';
import { upsertCalibration } from './calibration.mjs';
import { upsertCreditEvents, purgeRebuildCredits, deleteCreditsByRawRefPrefix } from './credits.mjs';
import { deleteActivityByRawRefPrefix, purgeRebuildActivity, upsertActivitySessions } from './activity.mjs';
import { acquireFileMutex } from './file-mutex.mjs';

// Session/project dimension upserts from normalized events. Single copy shared
// by the CLI and the collector (D09). Both callers pass the INSERTED rows only:
// a duplicate event was already dimensioned when it first landed, and the
// upserts are COALESCE-idempotent, so re-running them on duplicates adds no
// information. (The CLI historically passed all normalized events; aligning it
// to inserted-only removes a redundant write path without losing dimensions.)
export function deriveDimensions(db, events) {
  const sessions = new Map();
  const projects = new Map();
  for (const event of events) {
    const ts = event?.ts_utc ?? event?.ts ?? null;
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
      projects.set(event.project_key, {
        key: event.project_key,
        path: event.project_path ?? null,
        display_name: event.project_path ?? null,
      });
    }
  }
  for (const session of sessions.values()) upsertSession(db, session);
  for (const project of projects.values()) upsertProject(db, project);
}

// Run one adapter against the open db and return { run, insertedEvents }.
// `run` is the audit object (JSON-safe, what the CLI prints); insertedEvents
// stays separate so the CLI summary never serializes row payloads.
// hooks (all optional, collector-only):
//   onCommit({ events, reset }) — snapshot/cache invalidation after a commit
//   onEvent({ seq, event })     — per inserted row, after ring.push by caller
//   ring                        — RingBuffer; when present, inserted rows are
//                                 pushed and onEvent fires with the seq
function emptyIngestRun(source) {
  return {
    source,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    filesScanned: 0,
    bytesRead: 0,
    rowsNew: 0,
    rowsUpdated: 0,
    rowsDup: 0,
    rowsBad: 0,
    rowsRemoved: 0,
    activityNew: 0,
    activityUpdated: 0,
    activityDup: 0,
    activityBad: 0,
    rotatedFiles: [],
    rebuild: false,
    calibrationWritten: 0,
    rowsRepriced: 0,
    coverage: null,
    error: null,
    errors: [],
  };
}

export async function ingestSource(db, adapter, sourceConfig, { timezone = 'Asia/Shanghai', hooks = {}, forceRebuild = false, dbPath = null } = {}) {
  if (!dbPath) return ingestSourceUnlocked(db, adapter, sourceConfig, { timezone, hooks, forceRebuild });
  let release;
  try {
    release = acquireFileMutex(`${dbPath}.ingest.lock`, {
      code: 'ingest_in_progress',
      message: 'another ingest is already running for this database',
    });
  } catch (error) {
    const run = emptyIngestRun(adapter.id);
    run.error = error?.message ?? String(error);
    run.finishedAt = new Date().toISOString();
    return { run, insertedEvents: [] };
  }
  try {
    return await ingestSourceUnlocked(db, adapter, sourceConfig, { timezone, hooks, forceRebuild });
  } finally {
    release();
  }
}

async function ingestSourceUnlocked(db, adapter, sourceConfig, { timezone = 'Asia/Shanghai', hooks = {}, forceRebuild = false } = {}) {
  const run = emptyIngestRun(adapter.id);
  const previous = loadSourceState(db, adapter.id);
  run.previousError = previous?.last_error ?? null;
  const sourceCfg = { ...sourceConfig, timezone, forceRebuild };
  let insertedEvents = [];

  try {
    const discovery = await adapter.discover(sourceCfg);
    if (discovery?.available === false) {
      run.error = discovery.reason ?? 'source unavailable';
      run.coverage = discovery.coverage ?? null;
      run.errors = discovery.errors ?? [];
      saveSourceState(db, adapter.id, { cursor: previous?.cursor ?? null, coverage: run.coverage, error: run.error });
      return { run, insertedEvents };
    }
    const result = await adapter.readIncremental(previous?.cursor ?? {}, sourceCfg, discovery);
    const validateSnapshots = () => result?.guard?.validate();

    const events = (result?.events ?? [])
      .map((raw) => adapter.normalize(raw, sourceCfg))
      .filter(Boolean);

    const creditEvents = Array.isArray(result?.creditEvents)
      ? result.creditEvents
        .map((raw) => (typeof adapter.normalize === 'function' ? adapter.normalize(raw, sourceCfg) : raw))
        .filter(Boolean)
      : null;
    const activity = Array.isArray(result?.activity)
      ? result.activity
        .map((raw) => (typeof adapter.normalizeActivity === 'function' ? adapter.normalizeActivity(raw, sourceCfg) : raw))
        .filter(Boolean)
      : null;
    let inserted;
    let credits = null;
    let changedCredits = [];
    let activityResult = null;
    if (result?.rebuild) {
      db.exec('BEGIN');
      try {
        const removed = purgeRebuildEvents(db, adapter.id, result?.scannedFiles);
        run.rowsRemoved += removed;
        if (creditEvents) {
          run.rowsRemoved += purgeRebuildCredits(db, adapter.creditSource ?? adapter.id, result?.scannedFiles);
        }
        if (activity) run.rowsRemoved += purgeRebuildActivity(db, adapter.id, result?.scannedFiles);
        inserted = insertEvents(db, events, { timezone, transaction: false });
        if (creditEvents) credits = upsertCreditEvents(db, creditEvents, { timezone, transaction: false });
        if (activity) activityResult = upsertActivitySessions(db, activity, { timezone, transaction: false });
        validateSnapshots();
        db.exec('COMMIT');
        run.rebuild = true;
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        run.rowsRemoved = 0;
        throw error;
      }
    } else if ((result?.rotatedFiles?.length ?? 0) > 0) {
      db.exec('BEGIN');
      try {
        const creditSource = adapter.creditSource ?? adapter.id;
        for (const relPath of result.rotatedFiles) {
          run.rowsRemoved += deleteEventsByRawRefPrefix(db, adapter.id, `${relPath}:`);
          // Unconditional: a tick that emits no credit rows must still clear the
          // ones the previous incarnation of this file wrote.
          run.rowsRemoved += deleteCreditsByRawRefPrefix(db, creditSource, `${relPath}:`);
          if (activity) run.rowsRemoved += deleteActivityByRawRefPrefix(db, adapter.id, `${relPath}:`);
        }
        inserted = insertEvents(db, events, { timezone, transaction: false });
        if (creditEvents) credits = upsertCreditEvents(db, creditEvents, { timezone, transaction: false });
        if (activity) activityResult = upsertActivitySessions(db, activity, { timezone, transaction: false });
        validateSnapshots();
        db.exec('COMMIT');
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        run.rowsRemoved = 0;
        throw error;
      }
    } else {
      validateSnapshots();
      inserted = insertEvents(db, events, { timezone });
    }
    run.rowsNew = inserted.inserted;
    run.rowsDup = inserted.duplicates;
    run.rowsBad = inserted.bad.length + Number(result?.badLines ?? 0);
    // D56: a moved calibration factor reprices stored rows in place. Rows this
    // run just inserted already carry the new factor (the UPDATE recomputes
    // from tokens_*_est, so re-applying it is a no-op), and rows from other
    // sources or models are out of scope by the source/model predicate.
    if (Array.isArray(result?.recalibrate) && result.recalibrate.length > 0) {
      run.rowsRepriced = recalibrateEvents(db, adapter.id, result.calibration ?? {}, { models: result.recalibrate });
    }
    if (creditEvents && !credits) credits = upsertCreditEvents(db, creditEvents, { timezone });
    if (activity && !activityResult) activityResult = upsertActivitySessions(db, activity, { timezone });
    if (activityResult) {
      run.activityNew = activityResult.inserted;
      run.activityUpdated = activityResult.updated;
      run.activityDup = activityResult.duplicates;
      run.activityBad = activityResult.bad.length;
      run.rowsNew += activityResult.inserted;
      run.rowsUpdated += activityResult.updated;
      run.rowsDup += activityResult.duplicates;
      run.rowsBad += activityResult.bad.length;
    }
    if (credits) {
      run.rowsNew += credits.inserted;
      run.rowsUpdated += credits.updated;
      run.rowsDup += credits.duplicates;
      run.rowsBad += credits.bad.length;
      changedCredits = credits.changedEvents;
    }
    run.filesScanned = Number(result?.filesScanned ?? 0);
    run.bytesRead = Number(result?.bytesRead ?? 0);
    run.coverage = result?.coverage ?? discovery?.coverage ?? null;
    run.rotatedFiles = result?.rotatedFiles ?? [];
    const seenErrors = new Set();
    run.errors = [...(discovery?.errors ?? []), ...(result?.errors ?? [])].filter((error) => {
      const key = JSON.stringify(error);
      if (seenErrors.has(key)) return false;
      seenErrors.add(key);
      return true;
    });
    if (run.errors.length) run.error = run.errors.map((error) => typeof error === 'string' ? error : `${error.file ? `${error.file}: ` : ''}${error.reason}`).join('; ');
    if (result?.calibration) {
      run.calibrationWritten = upsertCalibration(db, result.calibration, { version: `${adapter.id}-m13` });
    }

    const reset = Boolean(result?.rebuild) || (result?.rotatedFiles?.length ?? 0) > 0;
    // The rows are committed at this point. Realtime delivery and dimension
    // upserts are retriable side effects, not part of that commit: letting them
    // throw reached the catch below and rewound the cursor even though the rows
    // were durable (D124). Record the failure, keep going, and derive from ALL
    // normalized rows so a previous dimension failure is repaired by the next
    // duplicate pass.
    const postCommitFailures = [];
    const recordPostCommitFailure = (stage, error) => {
      const reason = `${stage}: ${error?.message ?? error}`;
      postCommitFailures.push({ stage, reason });
    };
    if (hooks.onCommit && (inserted.inserted > 0 || changedCredits.length > 0 || (activityResult?.changedRows?.length ?? 0) > 0 || reset || run.calibrationWritten > 0 || run.rowsRepriced > 0)) {
      try {
        hooks.onCommit({ events: inserted.insertedEvents, creditEvents: changedCredits, activityEvents: activityResult?.changedRows ?? [], reset });
      } catch (error) {
        recordPostCommitFailure('onCommit', error);
      }
    }
    try {
      deriveDimensions(db, [...events, ...(creditEvents ?? [])]);
    } catch (error) {
      recordPostCommitFailure('deriveDimensions', error);
    }
    for (const row of inserted.insertedEvents) {
      try {
        const seq = hooks.ring ? hooks.ring.push(row) : null;
        hooks.onEvent?.({ seq, event: row });
      } catch (error) {
        recordPostCommitFailure('onEvent', error);
        break;
      }
    }
    if (postCommitFailures.length) {
      run.errors.push(...postCommitFailures);
      run.error = run.errors.map((error) => typeof error === 'string' ? error : `${error.file ? `${error.file}: ` : ''}${error.reason}`).join('; ');
    }
    saveSourceState(db, adapter.id, { cursor: result?.cursor ?? previous?.cursor ?? null, coverage: result?.coverage ?? null, error: run.error });
    insertedEvents = inserted.insertedEvents;
  } catch (error) {
    run.error = String(error?.message ?? error);
    saveSourceState(db, adapter.id, { cursor: previous?.cursor ?? null, error });
  } finally {
    run.finishedAt = new Date().toISOString();
    recordIngestRun(db, run);
    delete run.previousError;
  }
  return { run, insertedEvents };
}