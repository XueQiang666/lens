import { DatabaseSync } from 'node:sqlite';

// D58: every upstream SQLite source is a live editor database that the editor
// itself writes to (checkpoint, migration, autosave). A read-only connection
// still takes a shared lock, so a plain open fails the very first SELECT with
// SQLITE_BUSY ("database is locked") while the editor holds a write
// transaction — the whole collection round is lost even though the editor would
// have released the lock milliseconds later.
//
// busy_timeout must be set before any statement touches the file: DatabaseSync's
// constructor does not take a lock, the first real statement does. Hence this
// helper exists — one place to open, one timeout constant, one error shape.
//
// The full identity/rebuild protocol extraction is A03 in R13; this card only
// unifies the open path.
export const SOURCE_BUSY_TIMEOUT_MS = 5000;

// One source label per adapter so a lock timeout in source_state.last_error
// says which editor to close instead of a bare "database is locked".
export function openReadOnlySource(dbPath, { label = 'sqlite source', busyTimeoutMs = SOURCE_BUSY_TIMEOUT_MS } = {}) {
  const timeout = Number.isFinite(busyTimeoutMs) && busyTimeoutMs >= 0 ? Math.trunc(busyTimeoutMs) : SOURCE_BUSY_TIMEOUT_MS;
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec(`PRAGMA busy_timeout = ${timeout}`);
    // The pragma is per connection and cheap to misapply (a bad value is
    // ignored silently). Read it back before the first locking statement so a
    // broken budget fails loudly here rather than as a mysterious instant BUSY.
    const applied = db.prepare('PRAGMA busy_timeout').get()?.timeout;
    if (applied !== timeout) {
      throw new Error(`busy_timeout did not apply (asked ${timeout}ms, got ${applied ?? 'nothing'})`);
    }
    // Take the read lock now, inside the budget. This is the one statement that
    // would otherwise fail ~20ms into the caller's read with a bare
    // "database is locked"; doing it here makes open() the single place that
    // either waits out the editor or reports which source timed out.
    db.prepare('SELECT count(*) AS c FROM sqlite_master').get();
    return db;
  } catch (error) {
    db?.close();
    throw describeBusyFailure(error, { label, timeout });
  }
}

// Wrap a SQLITE_BUSY raised by a statement that runs after open (the editor may
// hold the lock again later). Anything else passes through untouched so schema
// errors stay readable.
export function describeBusyFailure(error, { label = 'sqlite source', timeout = SOURCE_BUSY_TIMEOUT_MS } = {}) {
  if (!error || error.errcode !== 5) return error;
  const wrapped = new Error(`${label} is locked by another process: waited ${timeout}ms for the write transaction to finish (SQLITE_BUSY)`);
  wrapped.cause = error;
  wrapped.code = 'sqlite_source_busy';
  wrapped.source = label;
  wrapped.busyTimeoutMs = timeout;
  return wrapped;
}
