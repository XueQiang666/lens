export function upsertCalibration(db, calibration, { version }) {
  const computedAt = new Date().toISOString();
  const stmt = db.prepare(
    `INSERT OR REPLACE INTO calibration (model_raw, direction, factor, sample_count, sample_tokens, version, computed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  let written = 0;
  db.exec('BEGIN');
  try {
    for (const [model, cal] of Object.entries(calibration ?? {})) {
      if (cal.in !== null && cal.in !== undefined) {
        stmt.run(model, 'in', cal.in, cal.inSamples ?? 0, cal.inEstSum ?? 0, version, computedAt);
        written += 1;
      }
      if (cal.out !== null && cal.out !== undefined) {
        stmt.run(model, 'out', cal.out, cal.outSamples ?? 0, cal.outEstSum ?? 0, version, computedAt);
        written += 1;
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return written;
}
