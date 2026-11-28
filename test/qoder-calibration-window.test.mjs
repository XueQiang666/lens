import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { SAMPLE_WINDOW, recomputeCalibration } from '../src/qoder/calibration.mjs';
import { qoderAdapter } from '../src/adapters/qoder.mjs';
import { makeTempHome } from './helpers.mjs';

const REL = 'proj-a/sess-window.jsonl';

function jsonl(entries) {
  return `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`;
}

// One recorded user+assistant turn: the recorded usage feeds the factor, the
// text length feeds the estimate. Keeping both small keeps the fixture fast.
function turn(index) {
  return [
    { type: 'user', promptId: `p${index}`, timestamp: '2026-11-18T10:00:00.000Z', message: { content: `prompt ${index}` } },
    {
      type: 'assistant',
      uuid: `w${index}`,
      parentUuid: null,
      timestamp: '2026-11-18T10:00:01.000Z',
      message: {
        model: 'qfmodel',
        content: [{ type: 'text', text: `reply ${index} `.repeat(8) }],
        usage: { input_tokens: 100 + (index % 7), output_tokens: 20 + (index % 3) },
        stop_reason: 'stop',
      },
    },
  ];
}

function setupSession(dir, count) {
  const projectsDir = join(dir, 'projects');
  const full = join(projectsDir, REL);
  mkdirSync(dirname(full), { recursive: true });
  const entries = [];
  for (let i = 0; i < count; i += 1) entries.push(...turn(i));
  writeFileSync(full, jsonl(entries), 'utf8');
  return { projectsDir, full };
}

function appendTurns(full, from, count) {
  const entries = [];
  for (let i = from; i < from + count; i += 1) entries.push(...turn(i));
  writeFileSync(full, jsonl(entries), { flag: 'a' });
}

// D57: the buckets live in source_state.cursor, so every stored sample pair is
// paid for on every cursor read and write. The window keeps the cursor at a
// constant size while the factors stay exact, because the running sums
// (recIn/estIn) are O(1) and unaffected by trimming.
test('D57 the sample window keeps factors exact and bounds the stored pairs', () => {
  const records = [];
  for (let i = 0; i < 700; i += 1) {
    records.push({ model: 'm', tokensIn: 100 + (i % 7), tokensOut: 20 + (i % 3), tokensInEst: 50 + (i % 5), tokensOutEst: 10 });
  }
  const cal = recomputeCalibration(records);
  const recIn = records.reduce((sum, rec) => sum + rec.tokensIn, 0);
  const estIn = records.reduce((sum, rec) => sum + rec.tokensInEst, 0);

  // Factors and counts cover every record: trimming only drops pairs.
  assert.equal(cal.m.in, recIn / estIn);
  assert.equal(cal.m.inSamples, 700);
  assert.equal(cal.m.inEstSum, estIn);

  // Deviations come from the retained tail, not from the whole history.
  const tail = records.slice(-SAMPLE_WINDOW).map((rec) => [rec.tokensIn, rec.tokensInEst]);
  const factor = recIn / estIn;
  const devs = tail.map(([real, est]) => Math.abs(est * factor - real) / real).sort((a, b) => a - b);
  const rank = (p) => devs[Math.min(devs.length - 1, Math.ceil((p / 100) * devs.length) - 1)];
  const mean = devs.reduce((a, b) => a + b, 0) / devs.length;
  assert.ok(Math.abs(cal.m.inDev.mean - mean) < 1e-12, 'deviation mean follows the window');
  assert.ok(Math.abs(cal.m.inDev.p50 - rank(50)) < 1e-12);
  assert.ok(Math.abs(cal.m.inDev.p90 - rank(90)) < 1e-12);

  // The window must stay close to the full-sample answer on homogeneous data.
  const fullDevs = records.map((rec) => Math.abs(rec.tokensInEst * factor - rec.tokensIn) / rec.tokensIn).sort((a, b) => a - b);
  const fullMean = fullDevs.reduce((a, b) => a + b, 0) / fullDevs.length;
  assert.ok(Math.abs(cal.m.inDev.mean - fullMean) <= 0.05, `window mean ${cal.m.inDev.mean} vs full ${fullMean}`);
});

// D57 acceptance 1: the cursor must stop growing once the window is full, even
// though every tick keeps adding samples.
test('D57 the stored cursor stops growing once the window is full', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { projectsDir, full } = setupSession(dir, 600);
    const cfg = { projectsDir };
    const first = await qoderAdapter.readIncremental({}, cfg, await qoderAdapter.discover(cfg));
    const bucket = first.cursor.sums.qfmodel;
    assert.equal(bucket.pairsIn.length, SAMPLE_WINDOW, 'pairs are capped, not accumulated');
    assert.equal(bucket.inSamples, 600, 'the sample count still covers the whole history');
    const sizeAt600 = JSON.stringify(first.cursor).length;

    appendTurns(full, 600, 100);
    const second = await qoderAdapter.readIncremental(first.cursor, cfg, await qoderAdapter.discover(cfg));
    assert.equal(second.cursor.sums.qfmodel.pairsIn.length, SAMPLE_WINDOW);
    assert.equal(second.cursor.sums.qfmodel.inSamples, 700);
    const sizeAt700 = JSON.stringify(second.cursor).length;
    assert.ok(sizeAt700 - sizeAt600 < 200, `cursor grew from ${sizeAt600}B to ${sizeAt700}B`);

    // An unbounded array would have held 700 pairs; keep the intent explicit.
    assert.ok(second.cursor.sums.qfmodel.pairsIn.length < 700);
  } finally {
    cleanup();
  }
});

// D57 acceptance 3: the caller's previous cursor must survive a round intact.
// A shallow copy of sums shares the bucket objects, so the in-place push inside
// accumulateRecords used to rewrite the caller's data as well.
test('D57 a collection round does not rewrite the previous cursor', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { projectsDir, full } = setupSession(dir, 5);
    const cfg = { projectsDir };
    const first = await qoderAdapter.readIncremental({}, cfg, await qoderAdapter.discover(cfg));
    const frozen = JSON.stringify(first.cursor.sums);

    appendTurns(full, 5, 5);
    const second = await qoderAdapter.readIncremental(first.cursor, cfg, await qoderAdapter.discover(cfg));
    assert.equal(JSON.stringify(first.cursor.sums), frozen, 'the previous cursor is left untouched');
    assert.notEqual(JSON.stringify(second.cursor.sums), frozen, 'the new cursor carries the new samples');
  } finally {
    cleanup();
  }
});

// D57 acceptance 4: a cursor written before the window existed must be accepted
// and trimmed on the next write instead of forcing a rebuild.
test('D57 an oversized cursor from an older version is trimmed, not rebuilt', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { projectsDir, full } = setupSession(dir, 10);
    const cfg = { projectsDir };
    const first = await qoderAdapter.readIncremental({}, cfg, await qoderAdapter.discover(cfg));

    const legacy = JSON.parse(JSON.stringify(first.cursor));
    legacy.sums.qfmodel.pairsIn = Array.from({ length: 2000 }, (_, i) => [100 + i, 50]);
    const legacySize = JSON.stringify(legacy).length;

    appendTurns(full, 10, 1);
    const upgraded = await qoderAdapter.readIncremental(legacy, cfg, await qoderAdapter.discover(cfg));
    assert.equal(upgraded.rebuild, false, 'an oversized cursor is not a reason to replay');
    assert.equal(upgraded.cursor.sums.qfmodel.pairsIn.length, SAMPLE_WINDOW);
    assert.ok(JSON.stringify(upgraded.cursor).length < legacySize, 'the cursor shrank');
  } finally {
    cleanup();
  }
});
