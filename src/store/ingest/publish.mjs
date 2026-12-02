// A17a-4: post-commit delivery for an ingest batch.
//
// Realtime delivery (snapshot invalidation, ring push, per-event fan-out) runs
// after `commitIngestBatch` has made the rows and cursor durable. It is a
// retriable side effect: a failure here is reported by stage and never reaches
// the commit's catch, so the cursor cannot rewind past committed rows (D124).
export function publishIngestBatch(hooks = {}, committed = {}, { reset = false } = {}) {
  const failures = [];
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
      failures.push({ stage: 'onCommit', reason: `onCommit: ${error?.message ?? error}` });
    }
  }

  for (const row of insertedEvents) {
    let seq = null;
    try {
      seq = hooks.ring ? hooks.ring.push(row) : null;
    } catch (error) {
      failures.push({ stage: 'ring', reason: `ring: ${error?.message ?? error}` });
      break;
    }
    try {
      hooks.onEvent?.({ seq, event: row });
    } catch (error) {
      failures.push({ stage: 'onEvent', reason: `onEvent: ${error?.message ?? error}` });
      break;
    }
  }

  return failures;
}
