// A17a-4: post-commit delivery for an ingest batch.
//
// Realtime delivery (snapshot invalidation, ring push, per-event fan-out) runs
// after `commitIngestBatch` has made the rows and cursor durable. It is a
// retriable side effect: a failure here is reported by stage and never reaches
// the commit's catch, so the cursor cannot rewind past committed rows (D124).
export function publishIngestBatch(hooks = {}, committed = {}, { reset = false } = {}) {
  // One entry per stage, with a count. A broken sink used to add one failure
  // per event (or, worse, abort the loop); the run audit only needs to know
  // which stage broke and how much of the batch it swallowed.
  const failures = new Map();
  const record = (stage, error) => {
    const seen = failures.get(stage);
    if (seen) {
      seen.count += 1;
      return;
    }
    failures.set(stage, { stage, reason: `${stage}: ${error?.message ?? error}`, count: 1 });
  };

  const insertedEvents = committed.inserted?.insertedEvents ?? [];
  const changedCredits = committed.credits?.changedEvents ?? [];
  const activityEvents = committed.activityResult?.changedRows ?? [];

  const hasNews = (committed.inserted?.inserted ?? 0) > 0
    || changedCredits.length > 0
    || activityEvents.length > 0
    || reset
    || (committed.calibrationWritten ?? 0) > 0
    || (committed.rowsRepriced ?? 0) > 0;

  if (hooks.onCommit && hasNews) {
    try {
      hooks.onCommit({ events: insertedEvents, creditEvents: changedCredits, activityEvents, reset });
    } catch (error) {
      record('onCommit', error);
    }
  }

  for (const row of insertedEvents) {
    let seq = null;
    if (hooks.ring) {
      try {
        seq = hooks.ring.push(row);
      } catch (error) {
        // Dropping this row is the honest outcome; stopping the loop would
        // also drop every event after it, and the ring cannot backfill a gap
        // (ROB-01). No seq means no coherent SSE id, so skip the fan-out.
        record('ring', error);
        continue;
      }
    }
    try {
      hooks.onEvent?.({ seq, event: row });
    } catch (error) {
      record('onEvent', error);
    }
  }

  return [...failures.values()].map(({ stage, reason, count }) => (
    count > 1 ? { stage, reason: `${reason} (+${count - 1} more)` } : { stage, reason }
  ));
}
