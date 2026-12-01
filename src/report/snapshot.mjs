// A report is several SELECTs over the live database. Autocommit gives each
// SELECT its own snapshot, so the collector can commit between the aggregate,
// detail, credit and watermark queries. One deferred read transaction pins all
// of them to the same state. Nested reports join the outer transaction (D139).
export function withReadSnapshot(db, fn) {
  if (db.isTransaction) return fn();
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}
