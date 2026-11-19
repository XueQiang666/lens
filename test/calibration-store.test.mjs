import assert from 'node:assert/strict';
import { test } from 'node:test';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { upsertCalibration } from '../src/store/calibration.mjs';
import { makeTempHome } from './helpers.mjs';

test('upsertCalibration persists factor, samples and deviation stats', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const written = upsertCalibration(
      db,
      {
        m: {
          in: 1.66, out: null,
          inSamples: 69, outSamples: 0,
          inEstSum: 7237986, outEstSum: 0,
          inDev: { mean: 0.037, p50: 0.022, p90: 0.116 },
          outDev: null,
        },
      },
      { version: 'qoder-m13' },
    );
    assert.equal(written, 1);
    const row = db.prepare("SELECT * FROM calibration WHERE model_raw = 'm' AND direction = 'in'").get();
    assert.equal(row.factor, 1.66);
    assert.equal(row.sample_count, 69);
    assert.equal(row.sample_tokens, 7237986);
    assert.equal(row.version, 'qoder-m13');
    assert.equal(row.dev_mean, 0.037);
    assert.equal(row.dev_p50, 0.022);
    assert.equal(row.dev_p90, 0.116);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM calibration WHERE direction = 'out'").get().c, 0);

    // Re-upsert replaces in place (same primary key), deviation may clear.
    upsertCalibration(db, { m: { in: 1.5, out: null, inSamples: 1, inEstSum: 10, inDev: null, outDev: null } }, { version: 'qoder-m13' });
    const updated = db.prepare("SELECT * FROM calibration WHERE model_raw = 'm' AND direction = 'in'").get();
    assert.equal(updated.factor, 1.5);
    assert.equal(updated.dev_mean, null);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM calibration').get().c, 1);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});