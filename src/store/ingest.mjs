// Shared single-source ingest orchestration (D09): the CLI `ingest` command
// and the resident collector tick used to carry ~80 duplicated lines each
// (rebuild transaction, rotation purge, coverage/calibration, cursor save,
// run audit). One implementation, two callers; realtime side effects ride in
// as hooks so the CLI path stays side-effect free.
//
// A17a: the durable part of a tick — purge, rows, dimensions, cursor — is a
// single commit unit (`commitIngestBatch`). Everything below that point is a
// retriable side effect: delivery to the ring/SSE must never rewind the cursor.
import { recalibrateEvents, upsertProject, upsertSession } from './events.mjs';
import { loadSourceState, recordIngestRun, saveSourceState } from './state.mjs';
import { upsertCalibration } from './calibration.mjs';
import { acquireFileMutex } from './file-mutex.mjs';
import { commitIngestBatch } from './ingest/commit.mjs';
import { publishIngestBatch } from './ingest/publish.mjs';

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

// One string for the audit row: adapter-reported `{file, reason}` entries and
// post-commit `{stage, reason}` entries share the same rendering.
function formatRunErrors(errors) {
  return errors
    .map((error) => (typeof error === 'string' ? error : `${error.file ? `${error.file}: ` : ''}${error.reason}`))
    .join('; ');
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
  // Set once `commitIngestBatch` returns. Past that line the rows and cursor
  // are durable, so no later failure may rewind the cursor (ROB-02).
  let commitDone = false;
  let committedCursor = null;
  let postCommitFailures = 0;
  // A post-commit step is reported, never thrown: throwing would reach the
  // catch below and undo a cursor that already points past durable rows.
  const postCommit = (stage, step) => {
    try {
      return step();
    } catch (error) {
      postCommitFailures += 1;
      run.errors.push({ stage, reason: `${stage}: ${error?.message ?? error}` });
      return undefined;
    }
  };

  try {
    // The merged per-source block as the adapter sees it, next to the hand-written
    // one from the file (`loadConfig` keeps that on the config object): sources
    // with a default path merged in still can tell whether the operator asked for it.
    const declared = hooks.declaredSources?.[adapter.id];
    const sourceCfgForAdapter = declared === undefined ? sourceCfg : { ...sourceCfg, declared };
    const discovery = await adapter.discover(sourceCfgForAdapter);
    if (discovery?.available === false) {
      run.error = discovery.reason ?? 'source unavailable';
      run.coverage = discovery.coverage ?? null;
      run.errors = discovery.errors ?? [];
      saveSourceState(db, adapter.id, { cursor: previous?.cursor ?? null, coverage: run.coverage, error: run.error });
      return { run, insertedEvents };
    }
    const result = await adapter.readIncremental(previous?.cursor ?? {}, sourceCfgForAdapter, discovery);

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

    // Adapter-reported degradation (a partially readable source) is known
    // before the commit, so the batch can write it in the same transaction and
    // keep `last_ok_at` from advancing on a partial success (D39/D63).
    const seenErrors = new Set();
    const sourceErrors = [...(discovery?.errors ?? []), ...(result?.errors ?? [])].filter((error) => {
      const key = JSON.stringify(error);
      if (seenErrors.has(key)) return false;
      seenErrors.add(key);
      return true;
    });
    const formatSourceError = (error) => (typeof error === 'string' ? error : `${error.file ? `${error.file}: ` : ''}${error.reason}`);
    const sourceErrorText = sourceErrors.length ? sourceErrors.map(formatSourceError).join('; ') : null;

    // A17a: purge, rows, dimensions and the cursor commit together. A failure
    // anywhere in here rolls all of them back, so the next tick re-reads the
    // same bytes instead of resuming past rows that never landed.
    const batch = commitIngestBatch(db, {
      source: adapter.id,
      creditSource: adapter.creditSource ?? adapter.id,
      rebuild: Boolean(result?.rebuild),
      scannedFiles: result?.scannedFiles,
      rotatedFiles: result?.rotatedFiles ?? [],
      events,
      creditEvents,
      activity,
      allNormalizedRows: [...events, ...(creditEvents ?? [])],
      nextCursor: result?.cursor ?? previous?.cursor ?? null,
      coverage: result?.coverage ?? null,
      error: sourceErrorText,
      validate: result?.guard ? () => result.guard.validate() : null,
    }, { timezone, deriveDimensions });

    const { inserted, credits, activityResult } = batch;
    commitDone = true;
    committedCursor = batch.committedCursor;
    run.rowsRemoved += batch.removed;
    if (result?.rebuild) run.rebuild = true;
    run.rowsNew = inserted.inserted;
    run.rowsDup = inserted.duplicates;
    run.rowsBad = inserted.bad.length + Number(result?.badLines ?? 0);
    // Adapter-reported degradation belongs to the run even when a later
    // post-commit step also fails, so settle it before those steps run.
    run.errors = sourceErrors;
    if (sourceErrorText) run.error = sourceErrorText;
    // D56: a moved calibration factor reprices stored rows in place. Rows this
    // run just inserted already carry the new factor (the UPDATE recomputes
    // from tokens_*_est, so re-applying it is a no-op), and rows from other
    // sources or models are out of scope by the source/model predicate.
    if (Array.isArray(result?.recalibrate) && result.recalibrate.length > 0) {
      run.rowsRepriced = postCommit('recalibrate', () => recalibrateEvents(db, adapter.id, result.calibration ?? {}, { models: result.recalibrate })) ?? 0;
    }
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
    }
    run.filesScanned = Number(result?.filesScanned ?? 0);
    run.bytesRead = Number(result?.bytesRead ?? 0);
    run.coverage = result?.coverage ?? discovery?.coverage ?? null;
    run.rotatedFiles = result?.rotatedFiles ?? [];
    if (result?.calibration) {
      run.calibrationWritten = postCommit('calibration', () => upsertCalibration(db, result.calibration, { version: `${adapter.id}-m13` })) ?? 0;
    }

    const reset = Boolean(result?.rebuild) || (result?.rotatedFiles?.length ?? 0) > 0;
    // The rows and the cursor are committed at this point. Realtime delivery is
    // a retriable side effect, not part of that commit: letting it throw reached
    // the catch below and rewound the cursor even though the rows were durable
    // (D124). Report the failure by stage and keep the committed cursor.
    const publishFailures = publishIngestBatch(hooks, {
      inserted,
      credits,
      activityResult,
      calibrationWritten: run.calibrationWritten,
      rowsRepriced: run.rowsRepriced,
    }, { reset });
    if (publishFailures.length) {
      postCommitFailures += publishFailures.length;
      run.errors.push(...publishFailures);
    }
    if (postCommitFailures > 0) {
      // Persist the failure against the cursor that was already committed —
      // never the previous one, or the next tick would replay durable rows.
      run.error = formatRunErrors(run.errors);
      saveSourceState(db, adapter.id, { cursor: committedCursor, error: run.error });
    }
    insertedEvents = inserted.insertedEvents;
  } catch (error) {
    run.error = String(error?.message ?? error);
    // Before the commit a failure owns the cursor: those bytes were never
    // durable. After it, the cursor stays where the commit put it (ROB-02).
    saveSourceState(db, adapter.id, { cursor: commitDone ? committedCursor : (previous?.cursor ?? null), error });
  } finally {
    run.finishedAt = new Date().toISOString();
    try {
      recordIngestRun(db, run);
    } catch (error) {
      // The audit write must not abort the tick: the rows and cursor are
      // already durable, and one source's failure may not stop the others
      // (ROB-03).
      const reason = `recordIngestRun: ${error?.message ?? error}`;
      run.errors.push({ stage: 'audit', reason });
      if (!run.error) run.error = reason;
    }
    delete run.previousError;
  }
  return { run, insertedEvents };
}
