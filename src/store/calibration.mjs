export function upsertCalibration(db, calibration, { version }) {
  const computedAt = new Date().toISOString();
  const stmt = db.prepare(
    `INSERT OR REPLACE INTO calibration (model_raw, direction, factor, sample_count, sample_tokens, version, computed_at, dev_mean, dev_p50, dev_p90)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  let written = 0;
  const ownsTransaction = !db.isTransaction;
  if (ownsTransaction) db.exec('BEGIN');
  try {
    for (const [model, cal] of Object.entries(calibration ?? {})) {
      if (cal.in !== null && cal.in !== undefined) {
        stmt.run(model, 'in', cal.in, cal.inSamples ?? 0, cal.inEstSum ?? 0, version, computedAt, cal.inDev?.mean ?? null, cal.inDev?.p50 ?? null, cal.inDev?.p90 ?? null);
        written += 1;
      }
      if (cal.out !== null && cal.out !== undefined) {
        stmt.run(model, 'out', cal.out, cal.outSamples ?? 0, cal.outEstSum ?? 0, version, computedAt, cal.outDev?.mean ?? null, cal.outDev?.p50 ?? null, cal.outDev?.p90 ?? null);
        written += 1;
      }
    }
    if (ownsTransaction) db.exec('COMMIT');
  } catch (error) {
    if (ownsTransaction && db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
  return written;
}
