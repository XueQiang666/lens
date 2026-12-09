// `DatabaseSync.isTransaction` arrived in Node v22.16.0. Every nested-transaction
// guard in the codebase reads it (`withReadSnapshot`, the rollback paths in
// restore/config/pricing, ...), and on an older runtime the property is simply
// absent: the guard silently reads as false, a nested report re-enters BEGIN and
// SQLite rejects it with "cannot start a transaction within a transaction". The
// resulting failures surface far from the cause, so check the runtime once, at
// the first connection, and say what is actually wrong.

const MIN_NODE = '22.16';

export function assertSqliteRuntime(db) {
  if (typeof db?.isTransaction !== 'boolean') {
    throw new Error(
      'node:sqlite here does not expose DatabaseSync.isTransaction; ' +
        `current ${process.version} does not provide it. Upgrade Node to >= ${MIN_NODE} (24.x recommended).`,
    );
  }
  return db;
}
