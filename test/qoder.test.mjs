import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, truncateSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { estimateTokens } from '../src/qoder/estimate.mjs';
import { parseSessionChunk, initialFileState } from '../src/qoder/parse.mjs';
import { recomputeCalibration, calibratedEstimate } from '../src/qoder/calibration.mjs';
import { normalizeQoder, qoderAdapter } from '../src/adapters/qoder.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { makeTempHome } from './helpers.mjs';

const REL = 'proj-a/sess-1.jsonl';

function jsonl(entries) {
  return `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`;
}

function sampleEntries() {
  return [
    { type: 'runtime-config', model: 'qfmodel', contextWindow: 200000 },
    { type: 'user', promptId: 'p1', timestamp: '2026-11-18T10:00:00.000Z', message: { content: 'hello world' } },
    { type: 'assistant', uuid: 'a1', parentUuid: null, timestamp: '2026-11-18T10:00:01.000Z', message: { model: 'qfmodel', content: [{ type: 'thinking', thinking: 'think' }] } },
    { type: 'assistant', uuid: 'a2', parentUuid: 'a1', timestamp: '2026-11-18T10:00:03.000Z', message: { model: 'qfmodel', content: [{ type: 'text', text: 'answer' }], usage: { credits: 0.5 }, stop_reason: 'stop' } },
  ];
}

function setupProjects(dir) {
  const projectsDir = join(dir, 'projects');
  const full = join(projectsDir, REL);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, jsonl(sampleEntries()), 'utf8');
  return { projectsDir, full };
}

test('estimateTokens uses ASCII/4 and CJK/1.6', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens('中文'), 1);
  assert.ok(estimateTokens('中文中文中文中文') >= 4);
});

test('parseSessionChunk merges chain and snapshots input/output', () => {
  const { records, state } = parseSessionChunk(jsonl(sampleEntries()), initialFileState(), { relPath: REL, sessionId: 'sess-1', project: 'proj-a' });
  assert.equal(records.length, 1);
  const rec = records[0];
  assert.equal(rec.id, 'a2');
  assert.equal(rec.tokensInEst, estimateTokens('hello world'));
  assert.equal(rec.tokensOutEst, estimateTokens('think') + estimateTokens('answer'));
  assert.equal(rec.chainStartTs, '2026-11-18T10:00:01.000Z');
  assert.equal(rec.promptTs, '2026-11-18T10:00:00.000Z');
  assert.equal(rec.credits, 0.5);
  assert.equal(state.requests, 1);
});

test('recomputeCalibration learns bucket factors with thresholds', () => {
  const records = [
    { model: 'm', tokensIn: 10000, tokensOut: 900, tokensInEst: 5000, tokensOutEst: 600 },
    { model: 'm', tokensIn: null, tokensOut: null, tokensInEst: 99999, tokensOutEst: 99999 },
  ];
  const cal = recomputeCalibration(records);
  assert.equal(cal.m.in, 2);
  assert.equal(cal.m.out, 1.5);
  assert.equal(cal.m.inSamples, 1);
  const est = calibratedEstimate(cal, { model: 'm', tokensInEst: 100, tokensOutEst: 100 });
  assert.equal(est.tokensInEst, 200);
  assert.equal(est.tokensOutEst, 150);
});

test('normalizeQoder derives approximate timing and estimated tokens', () => {
  const raw = {
    id: 'a2', file: REL, sessionId: 'sess-1', project: 'proj-a',
    ts: '2026-11-18T10:00:03.000Z', model: 'qfmodel', credits: 0.5,
    tokensInEst: 3, tokensOutEst: 3, calibratedIn: 3, calibratedOut: 3,
    stopReason: 'stop', chainStartTs: '2026-11-18T10:00:01.000Z', promptTs: '2026-11-18T10:00:00.000Z',
  };
  const event = normalizeQoder(raw);
  assert.equal(event.source, 'qoder');
  assert.equal(event.event_id, 'a2');
  assert.equal(event.input_tokens, 3);
  assert.equal(event.output_tokens, 3);
  assert.equal(event.token_quality, 'estimated');
  assert.equal(event.timing_quality, 'approx');
  assert.equal(event.ttft_ms, 1000);
  assert.equal(event.duration_ms, 2000);
  assert.equal(event.credits, 0.5);
  assert.equal(event.credit_unit, 'qoder-credit');
  assert.equal(event.model_display, 'Qwen3.8-Flash');
  assert.equal(event.raw_ref, `${REL}#a2`);
});

test('qoder adapter incremental, idempotent and rotation rebuild', async () => {
  const { dir, dbPath: lensDbPath, cleanup } = makeTempHome();
  try {
    const { projectsDir, full } = setupProjects(dir);
    const cfg = { projectsDir };
    const discovery = await qoderAdapter.discover(cfg);
    assert.equal(discovery.available, true);

    const first = await qoderAdapter.readIncremental({}, cfg, discovery);
    assert.equal(first.events.length, 1);
    assert.equal(first.events[0].calibratedIn, estimateTokens('hello world'));

    const lensDb = openDatabase(lensDbPath);
    const ins1 = insertEvents(lensDb, first.events.map((raw) => qoderAdapter.normalize(raw)));
    assert.equal(ins1.inserted, 1);

    const second = await qoderAdapter.readIncremental(first.cursor, cfg, discovery);
    assert.equal(second.events.length, 0);
    assert.equal(second.rebuild, false);

    writeFileSync(full, jsonl([
      { type: 'user', promptId: 'p2', timestamp: '2026-11-18T11:00:00.000Z', message: { content: 'second prompt' } },
      { type: 'assistant', uuid: 'b1', parentUuid: null, timestamp: '2026-11-18T11:00:02.000Z', message: { model: 'qfmodel', content: [{ type: 'text', text: 'reply' }], usage: { credits: 0.2 }, stop_reason: 'stop' } },
    ]), { flag: 'a' });
    const discovery2 = await qoderAdapter.discover(cfg);
    const third = await qoderAdapter.readIncremental(second.cursor, cfg, discovery2);
    assert.equal(third.events.length, 1);
    assert.equal(third.events[0].id, 'b1');
    assert.equal(third.rebuild, false);
    const ins3 = insertEvents(lensDb, third.events.map((raw) => qoderAdapter.normalize(raw)));
    assert.equal(ins3.inserted, 1);

    const original = statSync(full).size;
    truncateSync(full, Math.floor(original / 2));
    const discovery3 = await qoderAdapter.discover(cfg);
    const fourth = await qoderAdapter.readIncremental(third.cursor, cfg, discovery3);
    assert.equal(fourth.rebuild, true);
    assert.ok(fourth.rotatedFiles.includes(REL));
    closeDatabase(lensDb);
  } finally {
    cleanup();
  }
});
