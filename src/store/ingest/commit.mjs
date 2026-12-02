// A17a: one commit unit for an ingest batch.
//
// The batch that must be durable together — rebuild/rotation purge, usage rows,
// credit rows, activity rows, dimensions and the cursor — runs inside a single
// transaction. File reads, parsing and hashing stay outside it; the transaction
// only touches the database.
//
// `deriveDimensions` is injected instead of imported so the store layer does not
// depend on the report layer, and so `ingest.mjs` stays the only owner of the
// dimension caliber.
import { deleteEventsByRawRefPrefix, insertEvents, purgeRebuildEvents } from '../events.mjs';
import { deleteCreditsByRawRefPrefix, purgeRebuildCredits, upsertCreditEvents } from '../credits.mjs';
import { deleteActivityByRawRefPrefix, purgeRebuildActivity, upsertActivitySessions } from '../activity.mjs';
import { saveSourceState } from '../state.mjs';

export function commitIngestBatch(db, bundle, { timezone = 'Asia/Shanghai', deriveDimensions } = {}) {
  if (!bundle?.source) throw new Error('commitIngestBatch requires bundle.source');
  if (typeof deriveDimensions !== 'function') throw new Error('commitIngestBatch requires deriveDimensions');

  const owns = !db.isTransaction;
  if (owns) db.exec('BEGIN IMMEDIATE');
  try {
    const source = bundle.source;
    const creditSource = bundle.creditSource ?? source;
    const events = bundle.events ?? [];
    const creditEvents = bundle.creditEvents ?? null;
    const activity = bundle.activity ?? null;
    const rotatedFiles = bundle.rotatedFiles ?? [];
    let removed = 0;

    // 1. Purge first: rebuild and rotation are the two ways a batch replaces
    // rows it wrote earlier, and both must roll back with the replacement.
    if (bundle.rebuild) {
      removed += purgeRebuildEvents(db, source, bundle.scannedFiles);
      if (creditEvents) removed += purgeRebuildCredits(db, creditSource, bundle.scannedFiles);
      if (activity) removed += purgeRebuildActivity(db, source, bundle.scannedFiles);
    } else if (rotatedFiles.length > 0) {
      for (const relPath of rotatedFiles) {
        removed += deleteEventsByRawRefPrefix(db, source, `${relPath}:`);
        // Unconditional: a tick that emits no credit rows must still clear the
        // ones the previous incarnation of this file wrote.
        removed += deleteCreditsByRawRefPrefix(db, creditSource, `${relPath}:`);
        if (activity) removed += deleteActivityByRawRefPrefix(db, source, `${relPath}:`);
      }
    }

    // 2. Rows. `transaction: false` keeps every helper inside this transaction.
    const inserted = insertEvents(db, events, { timezone, transaction: false });
    const credits = creditEvents ? upsertCreditEvents(db, creditEvents, { timezone, transaction: false }) : null;
    const activityResult = activity ? upsertActivitySessions(db, activity, { timezone, transaction: false }) : null;

    // The source snapshot is revalidated inside the transaction: a file that
    // moved between read and commit must roll the whole batch back (D25).
    bundle.validate?.();

    // 3. Dimensions derive from every normalized row, not only the inserted
    // ones: a previous dimension failure is repaired by the next duplicate pass.
    deriveDimensions(db, bundle.allNormalizedRows ?? [...events, ...(creditEvents ?? [])]);

    // 4. The cursor advances only if everything above survives the commit.
    // `bundle.error` carries adapter-reported degradation (a partially readable
    // source): the rows still commit, but `last_ok_at` must not advance.
    const committedCursor = bundle.nextCursor ?? null;
    saveSourceState(db, source, {
      cursor: committedCursor,
      coverage: bundle.coverage ?? null,
      error: bundle.error ?? null,
    });

    if (owns) db.exec('COMMIT');
    return { inserted, credits, activityResult, removed, committedCursor };
  } catch (error) {
    if (owns && db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}
