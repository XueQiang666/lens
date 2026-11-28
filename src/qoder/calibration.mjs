// Calibration migrated from token-panel store.recomputeCalibration, extended
// with per-direction sample counts so lens can persist them. Bucket-level
// thresholds: estIn >= 2000 and estOut >= 500 (summed estimated tokens).

// D57: the buckets are serialized into source_state.cursor on every tick, so a
// raw pair list grows without bound — the live qoder cursor already reached
// 340KB with only 69 samples, and it is re-read and re-written each round.
// Factors and sample counts come from O(1) running sums, so only the pairs that
// feed deviation stats need storing; a fixed tail keeps the cursor constant
// while still describing recent behavior (the point of a deviation metric).
export const SAMPLE_WINDOW = 500;

function emptyBucket() {
  return { recIn: 0, estIn: 0, recOut: 0, estOut: 0, inSamples: 0, outSamples: 0, pairsIn: [], pairsOut: [] };
}

function pushPair(pairs, pair) {
  pairs.push(pair);
  // Trim on every push, so a cursor written by an older unbounded version is
  // repaired by the next round instead of demanding a rebuild.
  if (pairs.length > SAMPLE_WINDOW) pairs.splice(0, pairs.length - SAMPLE_WINDOW);
}

export function emptySums() {
  return {};
}

// D57: `{ ...prevSums }` copies the top level only, so accumulateRecords wrote
// into the caller's buckets. A caller that keeps the old cursor for a retry then
// saw its own samples double-counted. Buckets are cloned before mutation.
export function cloneSums(sums) {
  const copy = {};
  for (const [model, bucket] of Object.entries(sums ?? {})) {
    copy[model] = {
      ...bucket,
      pairsIn: [...(bucket.pairsIn ?? [])],
      pairsOut: [...(bucket.pairsOut ?? [])],
    };
  }
  return copy;
}

export function accumulateRecords(sums, records) {
  for (const rec of records) {
    if (rec.tokensIn === null && rec.tokensOut === null) continue;
    const bucket = sums[rec.model] ?? emptyBucket();
    if (rec.tokensIn !== null && rec.tokensInEst > 0) {
      bucket.recIn += rec.tokensIn;
      bucket.estIn += rec.tokensInEst;
      bucket.inSamples += 1;
      pushPair((bucket.pairsIn ??= []), [rec.tokensIn, rec.tokensInEst]);
    }
    if (rec.tokensOut !== null && rec.tokensOutEst > 0) {
      bucket.recOut += rec.tokensOut;
      bucket.estOut += rec.tokensOutEst;
      bucket.outSamples += 1;
      pushPair((bucket.pairsOut ??= []), [rec.tokensOut, rec.tokensOutEst]);
    }
    sums[rec.model] = bucket;
  }
  return sums;
}

// Deviation of calibrated estimates against recorded tokens, per sample.
// Fewer than two samples cannot yield a distribution (a single sample is
// fitted exactly by construction, so its "deviation" would be a fake 0).
function deviationStats(pairs, factor) {
  if (!Array.isArray(pairs) || pairs.length < 2 || !(factor > 0)) return null;
  const devs = pairs
    .filter(([real]) => real > 0)
    .map(([real, est]) => Math.abs(est * factor - real) / real)
    .sort((a, b) => a - b);
  if (devs.length < 2) return null;
  const mean = devs.reduce((a, b) => a + b, 0) / devs.length;
  const rank = (p) => devs[Math.min(devs.length - 1, Math.ceil((p / 100) * devs.length) - 1)];
  return { mean, p50: rank(50), p90: rank(90) };
}

export function factorsFromSums(sums) {
  const calibration = {};
  for (const [model, bucket] of Object.entries(sums)) {
    const factorIn = bucket.estIn >= 2000 && bucket.recIn > 0 ? bucket.recIn / bucket.estIn : null;
    const factorOut = bucket.estOut >= 500 && bucket.recOut > 0 ? bucket.recOut / bucket.estOut : null;
    if (factorIn !== null || factorOut !== null) {
      calibration[model] = {
        in: factorIn,
        out: factorOut,
        inSamples: bucket.inSamples,
        outSamples: bucket.outSamples,
        inEstSum: bucket.estIn,
        outEstSum: bucket.estOut,
        inDev: deviationStats(bucket.pairsIn, factorIn),
        outDev: deviationStats(bucket.pairsOut, factorOut),
      };
    }
  }
  return calibration;
}

export function recomputeCalibration(records) {
  return factorsFromSums(accumulateRecords(emptySums(), records));
}

export function factorFor(calibration, model, direction) {
  const value = Number(calibration?.[model]?.[direction] ?? 1);
  if (!Number.isFinite(value) || value <= 0) return 1;
  return Math.min(2, Math.max(0.5, value));
}

export function calibratedEstimate(calibration, record) {
  return {
    tokensInEst: Math.round(record.tokensInEst * factorFor(calibration, record.model, 'in')),
    tokensOutEst: Math.round(record.tokensOutEst * factorFor(calibration, record.model, 'out')),
  };
}
