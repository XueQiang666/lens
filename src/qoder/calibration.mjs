// Calibration migrated from token-panel store.recomputeCalibration, extended
// with per-direction sample counts so lens can persist them. Bucket-level
// thresholds: estIn >= 2000 and estOut >= 500 (summed estimated tokens).

export function emptySums() {
  return {};
}

export function accumulateRecords(sums, records) {
  for (const rec of records) {
    if (rec.tokensIn === null && rec.tokensOut === null) continue;
    const bucket = sums[rec.model] ?? { recIn: 0, estIn: 0, recOut: 0, estOut: 0, inSamples: 0, outSamples: 0, pairsIn: [], pairsOut: [] };
    if (rec.tokensIn !== null && rec.tokensInEst > 0) {
      bucket.recIn += rec.tokensIn;
      bucket.estIn += rec.tokensInEst;
      bucket.inSamples += 1;
      (bucket.pairsIn ??= []).push([rec.tokensIn, rec.tokensInEst]);
    }
    if (rec.tokensOut !== null && rec.tokensOutEst > 0) {
      bucket.recOut += rec.tokensOut;
      bucket.estOut += rec.tokensOutEst;
      bucket.outSamples += 1;
      (bucket.pairsOut ??= []).push([rec.tokensOut, rec.tokensOutEst]);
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
