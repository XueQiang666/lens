import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, truncateSync, statSync, rmSync, readFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { estimateTokens } from '../src/qoder/estimate.mjs';
import { parseSessionChunk, initialFileState } from '../src/qoder/parse.mjs';
import { recomputeCalibration, calibratedEstimate } from '../src/qoder/calibration.mjs';
import { normalizeQoder, qoderAdapter, qoderDesktopAdapter } from '../src/adapters/qoder.mjs';
import { defaultConfig } from '../src/config.mjs';
import { listAdapters, resolveAdapters } from '../src/adapters/index.mjs';
import { resolveModelName } from '../src/qoder/models.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { makeTempHome, runCli } from './helpers.mjs';

const REL = 'proj-a/sess-1.jsonl';

function jsonl(entries) {
  return `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`;
}

function sampleEntries() {
  return [
    { type: 'runtime-config', model: 'qfmodel', contextWindow: 200000 },
    { type: 'user', uuid: 'user-turn-1', promptId: 'p1', timestamp: '2026-11-18T10:00:00.000Z', message: { content: 'hello world' } },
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

test('D15 an unreadable file is isolated: others ingest, cursor untouched, retried next round', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { projectsDir } = setupProjects(dir);
    // A second, healthy session file.
    const goodRel = 'proj-a/sess-2.jsonl';
    const goodFull = join(projectsDir, goodRel);
    writeFileSync(goodFull, jsonl(sampleEntries().map((e, i) => ({ ...e, uuid: e.uuid ? `b${i}` : e.uuid }))), 'utf8');
    const config = { projectsDir };
    const discovery = await qoderAdapter.discover(config);
    assert.equal(discovery.files.length, 2);

    // Make the first file unreadable by replacing it with a directory at the
    // same path after discovery (open/read fails with EISDIR/ENOENT).
    rmSync(join(projectsDir, REL));
    mkdirSync(join(projectsDir, REL), { recursive: true });

    const result = await qoderAdapter.readIncremental({}, config, discovery);
    assert.ok(result.events.length >= 1, 'the healthy file still produces events');
    assert.ok(result.events.every((e) => e.file === goodRel), 'no events from the unreadable file');
    assert.deepEqual(result.scannedFiles, [goodRel], 'the unreadable file is out of the purge scope');
    assert.ok(!(REL in result.cursor.files), 'no cursor entry for the unreadable file');
    assert.equal(result.coverage.unreadableFiles, 1, 'coverage reports the read failure');

    // Restore the file; the next round reads it (retry, not permanent skip).
    rmSync(join(projectsDir, REL), { recursive: true });
    writeFileSync(join(projectsDir, REL), jsonl(sampleEntries()), 'utf8');
    const second = await qoderAdapter.readIncremental(result.cursor, config, await qoderAdapter.discover(config));
    assert.ok(second.events.some((e) => e.file === REL), 'the restored file is read on the next round');
    assert.equal(second.coverage.unreadableFiles ?? 0, 0);
  } finally {
    cleanup();
  }
});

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
  assert.equal(rec.turnId, 'user-turn-1');
  assert.equal(state.requests, 1);
});

test('a tool-result line keeps the turn id of the prompt that opened it', () => {
  const entries = [
    { type: 'user', uuid: 'turn-u1', promptId: 'p1', timestamp: '2026-12-03T07:22:21.000Z', message: { content: 'q' } },
    { type: 'assistant', uuid: 'a1', parentUuid: null, timestamp: '2026-12-03T07:24:05.000Z', message: { model: 'm', content: [{ type: 'tool_use', id: 't1', name: 'x', input: {} }], usage: { credits: 1 }, stop_reason: 'tool_use' } },
    { type: 'user', uuid: 'tool-u1', promptId: 'p1', sourceToolAssistantUUID: 'a1', toolUseResult: {}, timestamp: '2026-12-03T07:24:06.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'x' }] } },
    { type: 'assistant', uuid: 'a2', parentUuid: 'tool-u1', timestamp: '2026-12-03T07:24:13.000Z', message: { model: 'm', content: [{ type: 'text', text: 'done' }], usage: { credits: 2 }, stop_reason: 'end_turn' } },
  ];
  const { records } = parseSessionChunk(jsonl(entries), initialFileState(), { relPath: REL, sessionId: 'sess-1', project: 'proj-a' });
  assert.equal(records.length, 2);
  assert.equal(records[0].turnId, 'turn-u1', 'the request before the tool result belongs to the prompt turn');
  assert.equal(records[1].turnId, 'turn-u1', 'the request after the tool result still belongs to the same prompt turn');
});

test('a notification turn carries the ledger task-notification prefix', () => {
  const entries = [
    { type: 'user', uuid: 'n1', promptId: 'p1', timestamp: '2026-12-03T07:32:57.000Z', message: { content: '[SYSTEM NOTIFICATION - NOT USER INPUT]\nA background task finished.' } },
    { type: 'assistant', uuid: 'a1', parentUuid: null, timestamp: '2026-12-03T07:33:02.000Z', message: { model: 'm', content: [{ type: 'text', text: 'done' }], usage: { credits: 1 }, stop_reason: 'end_turn' } },
  ];
  const { records } = parseSessionChunk(jsonl(entries), initialFileState(), { relPath: REL, sessionId: 'sess-1', project: 'proj-a' });
  assert.equal(records.length, 1);
  assert.equal(records[0].turnId, 'task-notification:n1');
});

test('parseSessionChunk emits compact_boundary as a recorded sample and resets context', () => {
  const entries = [
    { type: 'runtime-config', model: 'qfmodel', contextWindow: 200000 },
    { type: 'user', uuid: 'user-turn-1', promptId: 'p1', timestamp: '2026-11-18T10:00:00.000Z', message: { content: 'hello world' } },
    { type: 'assistant', uuid: 'a1', parentUuid: null, timestamp: '2026-11-18T10:00:01.000Z', message: { model: 'qfmodel', content: [{ type: 'thinking', thinking: 'think' }] } },
    { type: 'system', subtype: 'compact_boundary', uuid: 'cb1', modelRequestIds: ['req1'], timestamp: '2026-11-18T10:00:05.000Z', isCompactSummary: true, content: 'compacted', compactUsage: { input_tokens: 10000, output_tokens: 500, cache_read_input_tokens: 9000, credits: 1.5 }, compactMetadata: { trigger: 'auto', preTokens: 11000, postTokens: 800, durationMs: 30000 } },
    { type: 'user', timestamp: '2026-11-18T10:00:06.000Z', isCompactSummary: true, message: { content: 'This session is being continued from a previous conversation. Summary of the conversation so far.' } },
    { type: 'user', promptId: 'p2', timestamp: '2026-11-18T10:00:07.000Z', message: { content: 'next question' } },
    { type: 'assistant', uuid: 'a2', parentUuid: null, timestamp: '2026-11-18T10:00:09.000Z', message: { model: 'qfmodel', content: [{ type: 'text', text: 'answer' }], stop_reason: 'end_turn' } },
  ];
  const { records, state } = parseSessionChunk(jsonl(entries), initialFileState(), { relPath: REL, sessionId: 'sess-1', project: 'proj-a' });

  assert.equal(records.length, 2);
  const compact = records[0];
  assert.equal(compact.kind, 'compact');
  assert.equal(compact.id, 'req1');
  assert.equal(compact.turnId, 'user-turn-1');
  assert.equal(compact.model, 'qfmodel');
  assert.equal(compact.tokensIn, 10000);
  assert.equal(compact.tokensOut, 500);
  assert.equal(compact.cacheRead, 9000);
  assert.equal(compact.credits, 1.5);
  assert.equal(compact.durationMs, 30000);
  assert.equal(compact.tokensInEst, estimateTokens('hello world') + estimateTokens('think'));
  assert.equal(compact.tokensOutEst, null);
  assert.equal(compact.stopReason, null);

  // Context resets to postTokens; the re-injected summary must not double-count.
  const chain = records[1];
  assert.equal(chain.id, 'a2');
  assert.equal(chain.tokensInEst, 800 + estimateTokens('next question'));
  assert.equal(state.ctxTokens, 800 + estimateTokens('next question') + estimateTokens('answer'));
});

test('compact_boundary without postTokens falls back to summary accumulation', () => {
  const summary = 'summary text of the previous conversation';
  const entries = [
    { type: 'runtime-config', model: 'qfmodel' },
    { type: 'user', promptId: 'p1', timestamp: '2026-11-18T10:00:00.000Z', message: { content: 'hello world' } },
    { type: 'system', subtype: 'compact_boundary', uuid: 'cb1', timestamp: '2026-11-18T10:00:05.000Z', compactUsage: { input_tokens: 10000, output_tokens: 500 }, compactMetadata: { trigger: 'auto' } },
    { type: 'user', timestamp: '2026-11-18T10:00:06.000Z', isCompactSummary: true, message: { content: summary } },
    { type: 'user', promptId: 'p2', timestamp: '2026-11-18T10:00:07.000Z', message: { content: 'next question' } },
    { type: 'assistant', uuid: 'a2', parentUuid: null, timestamp: '2026-11-18T10:00:09.000Z', message: { model: 'qfmodel', content: [{ type: 'text', text: 'answer' }], stop_reason: 'end_turn' } },
  ];
  const { records } = parseSessionChunk(jsonl(entries), initialFileState(), { relPath: REL, sessionId: 'sess-1', project: 'proj-a' });
  assert.equal(records.length, 2);
  assert.equal(records[0].id, 'cb1', 'falls back to entry uuid without modelRequestIds');
  assert.equal(records[1].tokensInEst, estimateTokens(summary) + estimateTokens('next question'));
});

test('normalizeQoder ingests compact requests under the recorded caliber', () => {
  const raw = {
    kind: 'compact', id: 'req1', file: REL, sessionId: 'sess-1', project: 'proj-a',
    ts: '2026-11-18T10:00:05.000Z', model: 'qfmodel',
    tokensIn: 10000, tokensOut: 500, cacheRead: 9000, credits: 1.5,
    durationMs: 30000, tokensInEst: 6000, tokensOutEst: null, stopReason: null,
  };
  const ev = normalizeQoder(raw);
  assert.equal(ev.input_tokens, 10000);
  assert.equal(ev.output_tokens, 500);
  assert.equal(ev.cache_read_tokens, 9000);
  assert.equal(ev.token_quality, 'recorded');
  assert.equal(ev.timing_quality, 'approx');
  assert.equal(ev.duration_ms, 30000);
  assert.equal(ev.ttft_ms, null);
  assert.equal(ev.credits, 1.5);
  assert.equal(ev.credit_unit, 'qoder-credit');
  assert.equal(ev.status, 'completed');
  assert.equal(ev.stop_reason, null);
  assert.equal(ev.raw_ref, `${REL}:req1`);
});

test('calibration reports deviation stats from sample pairs, null when under two samples', () => {
  const records = [
    { model: 'm', tokensIn: 10000, tokensOut: null, tokensInEst: 5000, tokensOutEst: null },
    { model: 'm', tokensIn: 12000, tokensOut: null, tokensInEst: 8000, tokensOutEst: null },
  ];
  const cal = recomputeCalibration(records);
  const factor = (10000 + 12000) / (5000 + 8000);
  assert.equal(cal.m.in, factor);
  const devs = [5000, 8000].map((est, i) => Math.abs(est * factor - records[i].tokensIn) / records[i].tokensIn).sort((a, b) => a - b);
  const mean = devs.reduce((a, b) => a + b, 0) / devs.length;
  assert.ok(Math.abs(cal.m.inDev.mean - mean) < 1e-12);
  assert.ok(Math.abs(cal.m.inDev.p50 - devs[Math.ceil(0.5 * devs.length) - 1]) < 1e-12);
  assert.ok(Math.abs(cal.m.inDev.p90 - devs[Math.ceil(0.9 * devs.length) - 1]) < 1e-12);
  assert.equal(cal.m.outDev, null);
  assert.equal(cal.m.out, null);

  const single = recomputeCalibration([records[0]]);
  assert.equal(single.m.inDev, null, 'one sample cannot yield a deviation distribution');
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
    id: 'a2', file: REL, sessionId: 'sess-1', turnId: 'user-turn-1', project: 'proj-a',
    ts: '2026-11-18T10:00:03.000Z', model: 'qfmodel', credits: 0.5,
    tokensInEst: 3, tokensOutEst: 3, calibratedIn: 3, calibratedOut: 3,
    stopReason: 'stop', chainStartTs: '2026-11-18T10:00:01.000Z', promptTs: '2026-11-18T10:00:00.000Z',
  };
  const event = normalizeQoder(raw);
  assert.equal(event.source, 'qoder');
  assert.equal(event.event_id, 'a2');
  assert.equal(event.turn_id, 'user-turn-1');
  assert.equal(event.input_tokens, 3);
  assert.equal(event.output_tokens, 3);
  assert.equal(event.token_quality, 'estimated');
  assert.equal(event.timing_quality, 'approx');
  assert.equal(event.ttft_ms, 1000);
  assert.equal(event.duration_ms, 2000);
  assert.equal(event.credits, 0.5);
  assert.equal(event.credit_unit, 'qoder-credit');
  assert.equal(event.model_display, 'Qwen3.8-Flash');
  assert.equal(event.raw_ref, `${REL}:a2`);
});

test('normalizeQoder reports absent duration as null, not a fake zero', () => {
  const base = {
    id: 'a3', file: REL, sessionId: 'sess-1', project: 'proj-a',
    model: 'qfmodel', credits: null, tokensInEst: 3, tokensOutEst: 3,
    stopReason: 'end_turn', promptTs: '2026-11-18T10:00:00.000Z',
  };
  const sameTs = normalizeQoder({ ...base, ts: '2026-11-18T10:00:01.000Z', chainStartTs: '2026-11-18T10:00:01.000Z' });
  assert.equal(sameTs.duration_ms, null, 'single-message chain has no measured span');
  const inverted = normalizeQoder({ ...base, id: 'a4', ts: '2026-11-18T10:00:00.000Z', chainStartTs: '2026-11-18T10:00:01.000Z' });
  assert.equal(inverted.duration_ms, null, 'negative span is not a measurement');
  const spanning = normalizeQoder({ ...base, id: 'a5', ts: '2026-11-18T10:00:03.000Z', chainStartTs: '2026-11-18T10:00:01.000Z' });
  assert.equal(spanning.duration_ms, 2000);
});

test('D34 qoder keeps a failed rebuild pending until the same file is restored', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { projectsDir, full } = setupProjects(dir);
    const moved = join(dir, 'session.moved');
    const config = { projectsDir };
    const first = await qoderAdapter.readIncremental({}, config, await qoderAdapter.discover(config));
    const stale = { ...first.cursor, parserVersion: 2 };
    const discovery = await qoderAdapter.discover(config);
    renameSync(full, moved);

    const failed = await qoderAdapter.readIncremental(stale, config, discovery);
    assert.equal(failed.cursor.parserVersion, 2);
    assert.equal(failed.cursor.pendingRebuild, true);
    assert.deepEqual(failed.cursor.files[REL], first.cursor.files[REL]);

    renameSync(moved, full);
    const recovered = await qoderAdapter.readIncremental(failed.cursor, config, await qoderAdapter.discover(config));
    assert.equal(recovered.rebuild, true);
    assert.equal(recovered.cursor.pendingRebuild, false);
    assert.equal(recovered.events.length, 1);
  } finally {
    cleanup();
  }
});

test('D34 qoder detects an equal-size same-path replacement', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { projectsDir, full } = setupProjects(dir);
    const config = { projectsDir };
    const first = await qoderAdapter.readIncremental({}, config, await qoderAdapter.discover(config));
    writeFileSync(full, readFileSync(full, 'utf8').replaceAll('"stop_reason":"stop"', '"stop_reason":"halt"'), 'utf8');

    const replaced = await qoderAdapter.readIncremental(first.cursor, config, await qoderAdapter.discover(config));
    assert.deepEqual(replaced.rotatedFiles, [REL]);
    assert.ok(replaced.events.some((event) => event.id === 'a2' && event.stopReason === 'halt'));
  } finally {
    cleanup();
  }
});

test('D34 qoder detects a larger replacement with an unchanged head', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { projectsDir, full } = setupProjects(dir);
    const config = { projectsDir };
    const first = await qoderAdapter.readIncremental({}, config, await qoderAdapter.discover(config));
    writeFileSync(full, readFileSync(full, 'utf8').replaceAll('"stop_reason":"stop"', '"stop_reason":"end_turn"'), 'utf8');

    const replaced = await qoderAdapter.readIncremental(first.cursor, config, await qoderAdapter.discover(config));
    assert.deepEqual(replaced.rotatedFiles, [REL]);
    assert.ok(replaced.events.some((event) => event.id === 'a2' && event.stopReason === 'end_turn'));
  } finally {
    cleanup();
  }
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

const META = { relPath: REL, sessionId: 'sess-1', project: 'proj-a' };

function newFormatEntries() {
  return [
    { type: 'runtime-config', model: 'qmodel_latest_preview', contextWindow: 200000 },
    { type: 'user', promptId: 'p1', timestamp: '2026-11-19T10:00:00.000Z', message: { content: 'hello world' } },
    { type: 'assistant', uuid: 'n1', parentUuid: null, timestamp: '2026-11-19T10:00:01.000Z', message: { model: 'auto', content: [{ type: 'thinking', thinking: 'think' }] } },
    { type: 'assistant', uuid: 'n2', parentUuid: 'n1', timestamp: '2026-11-19T10:00:03.000Z', message: { model: 'auto', content: [{ type: 'text', text: 'answer' }], stop_reason: 'end_turn' } },
  ];
}

test('new format without usage emits estimate-only record at stop_reason tail', () => {
  const { records, state } = parseSessionChunk(jsonl(newFormatEntries()), initialFileState(), META);
  assert.equal(records.length, 1);
  const rec = records[0];
  assert.equal(rec.id, 'n2');
  assert.equal(rec.tokensIn, null);
  assert.equal(rec.tokensOut, null);
  assert.equal(rec.credits, null);
  assert.equal(rec.stopReason, 'end_turn');
  assert.equal(rec.model, 'qmodel_latest_preview');
  assert.equal(rec.tokensInEst, estimateTokens('hello world'));
  assert.equal(rec.tokensOutEst, estimateTokens('think') + estimateTokens('answer'));
  assert.equal(rec.chainStartTs, '2026-11-19T10:00:01.000Z');
  assert.equal(rec.promptTs, '2026-11-19T10:00:00.000Z');
  assert.equal(state.requests, 1);
  assert.equal(state.skippedNoEnd, 0);
});

test('interrupted chain without stop_reason is skipped and counted', () => {
  const entries = [
    { type: 'user', promptId: 'p1', timestamp: '2026-11-19T10:00:00.000Z', message: { content: 'first' } },
    { type: 'assistant', uuid: 'x1', parentUuid: null, timestamp: '2026-11-19T10:00:01.000Z', message: { model: 'auto', content: [{ type: 'text', text: 'partial' }] } },
    { type: 'user', promptId: 'p2', timestamp: '2026-11-19T10:01:00.000Z', message: { content: 'second' } },
    { type: 'assistant', uuid: 'x2', parentUuid: null, timestamp: '2026-11-19T10:01:02.000Z', message: { model: 'auto', content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' } },
  ];
  const { records, state } = parseSessionChunk(jsonl(entries), initialFileState(), META);
  assert.equal(records.length, 1);
  assert.equal(records[0].id, 'x2');
  assert.equal(state.skippedNoEnd, 1);
});

test('old and new format chains coexist in one file', () => {
  const { records } = parseSessionChunk(jsonl([...sampleEntries(), ...newFormatEntries()]), initialFileState(), META);
  assert.equal(records.length, 2);
  assert.equal(records[0].id, 'a2');
  assert.equal(records[0].credits, 0.5);
  assert.equal(records[1].id, 'n2');
  assert.equal(records[1].credits, null);
});

test('new format chain split across chunks emits once at tail', () => {
  const entries = newFormatEntries();
  const first = parseSessionChunk(jsonl(entries.slice(0, 3)), initialFileState(), META);
  assert.equal(first.records.length, 0);
  const second = parseSessionChunk(jsonl(entries.slice(3)), first.state, META);
  assert.equal(second.records.length, 1);
  assert.equal(second.records[0].tokensOutEst, estimateTokens('think') + estimateTokens('answer'));
});

test('qoder-desktop normalize uses its own source and provider', () => {
  const raw = {
    id: 'n2', file: REL, sessionId: 'sess-1', project: 'proj-a',
    ts: '2026-11-19T10:00:03.000Z', model: 'qmodel_latest_preview', credits: null,
    tokensInEst: 3, tokensOutEst: 3, calibratedIn: 3, calibratedOut: 3,
    stopReason: 'end_turn', chainStartTs: '2026-11-19T10:00:01.000Z', promptTs: '2026-11-19T10:00:00.000Z',
  };
  const event = qoderDesktopAdapter.normalize(raw);
  assert.equal(event.source, 'qoder-desktop');
  assert.equal(event.provider, 'qoder-desktop');
  assert.equal(event.token_quality, 'estimated');
  assert.equal(event.credits, null);
  assert.equal(event.credit_unit, null);
  assert.equal(normalizeQoder(raw).source, 'qoder');
});

test('qoder-desktop adapter reads new format files end to end', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const projectsDir = join(dir, 'projects');
    const full = join(projectsDir, REL);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, jsonl(newFormatEntries()), 'utf8');
    const cfg = { projectsDir };
    const discovery = await qoderDesktopAdapter.discover(cfg);
    assert.equal(discovery.available, true);
    const first = await qoderDesktopAdapter.readIncremental({}, cfg, discovery);
    assert.equal(first.events.length, 1);
    assert.equal(first.coverage.estimatedOnlyRecords, 1);
    assert.equal(first.coverage.recordedRecords, 0);
    assert.equal(first.cursor.parserVersion, 5);
    const event = qoderDesktopAdapter.normalize(first.events[0]);
    assert.equal(event.source, 'qoder-desktop');
    assert.equal(event.input_tokens, estimateTokens('hello world'));
  } finally {
    cleanup();
  }
});

test('stale cursor without parserVersion triggers full rebuild', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { projectsDir } = setupProjects(dir);
    const cfg = { projectsDir };
    const discovery = await qoderAdapter.discover(cfg);
    const first = await qoderAdapter.readIncremental({}, cfg, discovery);
    assert.equal(first.rebuild, true);
    const staleCursor = { ...first.cursor };
    delete staleCursor.parserVersion;
    const second = await qoderAdapter.readIncremental(staleCursor, cfg, discovery);
    assert.equal(second.rebuild, true);
    assert.equal(second.events.length, 1);
    const third = await qoderAdapter.readIncremental(second.cursor, cfg, discovery);
    assert.equal(third.rebuild, false);
    assert.equal(third.events.length, 0);
  } finally {
    cleanup();
  }
});

test('coverage reports interrupted chains as skippedNoEnd delta', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const projectsDir = join(dir, 'projects');
    const full = join(projectsDir, REL);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, jsonl([
      { type: 'user', promptId: 'p1', timestamp: '2026-11-19T10:00:00.000Z', message: { content: 'first' } },
      { type: 'assistant', uuid: 'x1', parentUuid: null, timestamp: '2026-11-19T10:00:01.000Z', message: { model: 'auto', content: [{ type: 'text', text: 'partial' }] } },
    ]), 'utf8');
    const cfg = { projectsDir };
    const first = await qoderDesktopAdapter.readIncremental({}, cfg, await qoderDesktopAdapter.discover(cfg));
    assert.equal(first.events.length, 0);
    writeFileSync(full, jsonl([
      { type: 'user', promptId: 'p2', timestamp: '2026-11-19T10:01:00.000Z', message: { content: 'second' } },
      { type: 'assistant', uuid: 'x2', parentUuid: null, timestamp: '2026-11-19T10:01:02.000Z', message: { model: 'auto', content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' } },
    ]), { flag: 'a' });
    const second = await qoderDesktopAdapter.readIncremental(first.cursor, cfg, await qoderDesktopAdapter.discover(cfg));
    assert.equal(second.events.length, 1);
    assert.equal(second.coverage.skippedNoEnd, 1);
  } finally {
    cleanup();
  }
});

test('CJK session cursor offsets are byte-based and incremental reads stay idempotent', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const projectsDir = join(dir, 'projects');
    const rel = 'proj-cjk/sess-cjk.jsonl';
    const full = join(projectsDir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, jsonl([
      { type: 'runtime-config', model: 'qfmodel', contextWindow: 200000 },
      { type: 'user', promptId: 'p1', timestamp: '2026-11-19T10:00:00.000Z', message: { content: '你好，世界' } },
      { type: 'assistant', uuid: 'c1', parentUuid: null, timestamp: '2026-11-19T10:00:01.000Z', message: { model: 'qfmodel', content: [{ type: 'thinking', thinking: '思考过程' }] } },
      { type: 'assistant', uuid: 'c2', parentUuid: 'c1', timestamp: '2026-11-19T10:00:03.000Z', message: { model: 'qfmodel', content: [{ type: 'text', text: '回答内容' }], usage: { credits: 0.5 }, stop_reason: 'stop' } },
    ]), 'utf8');
    const cfg = { projectsDir };
    const discovery = await qoderAdapter.discover(cfg);
    assert.equal(discovery.available, true);

    const first = await qoderAdapter.readIncremental({}, cfg, discovery);
    assert.ok(first.events.length > 0);
    assert.equal(first.cursor.files[rel].offset, statSync(full).size);

    const second = await qoderAdapter.readIncremental(first.cursor, cfg, await qoderAdapter.discover(cfg));
    assert.equal(second.events.length, 0);
    assert.equal(second.rebuild, false);
  } finally {
    cleanup();
  }
});

test('ingest skips unavailable source, preserving history and cursor', () => {
  const { dir, dbPath, env, cleanup } = makeTempHome();
  try {
    const { projectsDir } = setupProjects(dir);
    const configPath = join(dir, 'lens.config.json');
    writeFileSync(configPath, JSON.stringify({ sources: { qoder: { enabled: true, projectsDir } } }), 'utf8');
    const args = ['ingest', '--source', 'qoder', '--json', '--db', dbPath, '--config', configPath];

    const init = runCli(['init', '--json', '--db', dbPath, '--config', configPath], { env });
    assert.equal(init.status, 0, init.stderr);
    const first = runCli(args, { env });
    assert.equal(first.status, 0, first.stderr);
    assert.equal(JSON.parse(first.stdout).runs[0].rowsNew, 1);

    // Simulate a cursor written by an older parser (no parserVersion) so the
    // stale-parser rebuild path is armed when the source becomes unavailable.
    const db = openDatabase(dbPath);
    const row = db.prepare('SELECT cursor_json FROM source_state WHERE source = ?').get('qoder');
    const staleCursor = JSON.parse(row.cursor_json);
    delete staleCursor.parserVersion;
    db.prepare('UPDATE source_state SET cursor_json = ? WHERE source = ?').run(JSON.stringify(staleCursor), 'qoder');
    closeDatabase(db);

    writeFileSync(configPath, JSON.stringify({ sources: { qoder: { enabled: true, projectsDir: join(dir, 'nonexistent') } } }), 'utf8');
    const second = runCli(args, { env });
    const run = JSON.parse(second.stdout).runs[0];
    assert.ok(run.error, 'unavailable source must report an error');
    assert.equal(run.rowsRemoved, 0);
    assert.equal(run.rebuild, false);

    const check = openDatabase(dbPath);
    const count = check.prepare("SELECT COUNT(*) AS n FROM usage_event WHERE source = 'qoder'").get().n;
    const preserved = check.prepare('SELECT cursor_json FROM source_state WHERE source = ?').get('qoder');
    closeDatabase(check);
    assert.equal(count, 1);
    assert.deepEqual(JSON.parse(preserved.cursor_json), staleCursor);
  } finally {
    cleanup();
  }
});

test('qoder-desktop is configured, registered and resolvable', () => {
  const cfg = defaultConfig();
  assert.equal(cfg.sources['qoder-desktop'].enabled, true);
  assert.match(cfg.sources['qoder-desktop'].projectsDir, /\.qoder[\\/]projects$/);
  assert.ok(listAdapters().includes('qoder-desktop'));
  // 0.1.151 removed the codex placeholder because no adapter existed; it is a
  // real source now, so the default config must list it AND resolve.
  assert.equal(cfg.sources.codex.enabled, true);
  assert.ok(listAdapters().includes('codex'));
  const ids = resolveAdapters(cfg).map((t) => t.adapter.id);
  assert.ok(ids.includes('qoder-desktop'));
  assert.ok(ids.includes('qoder'));
  assert.deepEqual(ids, listAdapters().filter((id) => cfg.sources[id]?.enabled));
});

test('model resolution keeps working for known keys', () => {
  assert.equal(resolveModelName('dfmodel'), 'DeepSeek-V4-Flash');
  assert.equal(resolveModelName(''), 'unknown');
});

test('model catalogs merge across CN and Desktop with CN precedence', () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const appdata = join(dir, 'appdata');
    const home = join(dir, 'home');
    const catalogDir = (appId) => {
      if (process.platform === 'win32') return join(appdata, appId, 'dynamic-text');
      if (process.platform === 'darwin') return join(home, 'Library', 'Application Support', appId, 'dynamic-text');
      return join(home, '.config', appId, 'dynamic-text');
    };
    const cnFile = join(catalogDir('com.qodercn.app.stable'), 'qoder.v1.json');
    const desktopFile = join(catalogDir('com.qoder.app.stable'), 'qoder.v1.json');
    mkdirSync(dirname(cnFile), { recursive: true });
    mkdirSync(dirname(desktopFile), { recursive: true });
    writeFileSync(cnFile, JSON.stringify({ data: { zh: { 'model.dfmodel.label': 'CN-DF', 'model.gm51model.label': 'CN-GM' } } }), 'utf8');
    writeFileSync(desktopFile, JSON.stringify({ data: { zh: { 'model.dfmodel.label': 'Desktop-DF', 'model.lite.label': '轻量' } } }), 'utf8');

    const modelsUrl = new URL('../src/qoder/models.mjs', import.meta.url).href;
    const script = `
      import { resolveModelName } from ${JSON.stringify(modelsUrl)};
      console.log(JSON.stringify({
        dfmodel: resolveModelName('dfmodel'),
        gm51model: resolveModelName('gm51model'),
        lite: resolveModelName('lite'),
      }));
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      env: { ...process.env, APPDATA: appdata, USERPROFILE: home, HOME: home, QODER_HOME: join(home, '.qoder-cn') },
    });
    assert.equal(result.status, 0, result.stderr);
    const labels = JSON.parse(result.stdout);
    assert.equal(labels.dfmodel, 'CN-DF', 'CN catalog wins shared keys');
    assert.equal(labels.gm51model, 'CN-GM');
    assert.equal(labels.lite, '轻量', 'Desktop-only keys must resolve, not fall back to raw key');
  } finally {
    cleanup();
  }
});

test('adapter reports scannedFiles for scoped rebuild purge', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { projectsDir } = setupProjects(dir);
    const cfg = { projectsDir };
    const discovery = await qoderAdapter.discover(cfg);
    const result = await qoderAdapter.readIncremental({}, cfg, discovery);
    assert.deepEqual(result.scannedFiles, [REL]);
  } finally {
    cleanup();
  }
});

test('rebuild keeps history of vanished files and refreshes present files (legacy # raw_ref compatible)', () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  try {
    const projectsDir = join(dir, 'projects');
    const fileA = join(projectsDir, 'proj-a', 'sess-a.jsonl');
    const fileB = join(projectsDir, 'proj-a', 'sess-b.jsonl');
    mkdirSync(dirname(fileA), { recursive: true });
    const entry = (uuid) => [
      { type: 'user', promptId: 'p1', timestamp: '2026-11-19T10:00:00.000Z', message: { content: 'hello' } },
      { type: 'assistant', uuid, parentUuid: null, timestamp: '2026-11-19T10:00:02.000Z', message: { model: 'qfmodel', content: [{ type: 'text', text: 'ok' }], stop_reason: 'stop' } },
    ];
    writeFileSync(fileA, jsonl(entry('uuid-a')), 'utf8');
    writeFileSync(fileB, jsonl(entry('uuid-b')), 'utf8');
    const configPath = join(dir, 'lens.config.json');
    writeFileSync(configPath, JSON.stringify({ sources: { qoder: { enabled: true, projectsDir } } }), 'utf8');
    const args = ['ingest', '--source', 'qoder', '--json', '--db', dbPath, '--config', configPath];
    const env = { LENS_HOME: dir };
    runCli(['init', '--json', '--db', dbPath, '--config', configPath], { env });
    runCli(args, { env });

    // simulate pre-0.1.24 rows: raw_ref used '#' separator
    let db = openDatabase(dbPath);
    db.prepare("UPDATE usage_event SET raw_ref = replace(raw_ref, ':', '#') WHERE source = 'qoder'").run();
    closeDatabase(db);

    // file A vanishes upstream; cursor goes stale -> rebuild
    rmSync(fileA);
    db = openDatabase(dbPath);
    const state = db.prepare("SELECT cursor_json FROM source_state WHERE source = 'qoder'").get();
    const cursor = JSON.parse(state.cursor_json);
    delete cursor.parserVersion;
    db.prepare("UPDATE source_state SET cursor_json = ? WHERE source = 'qoder'").run(JSON.stringify(cursor));
    closeDatabase(db);

    const third = runCli(args, { env });
    assert.equal(third.status, 0, third.stderr);
    const run = JSON.parse(third.stdout).runs[0];
    db = openDatabase(dbPath);
    const rows = db.prepare("SELECT event_id, raw_ref FROM usage_event WHERE source = 'qoder' ORDER BY event_id").all();
    closeDatabase(db);
    assert.equal(run.rebuild, true);
    assert.equal(run.rowsRemoved, 1, 'only present file B legacy row purged');
    assert.equal(rows.length, 2, 'vanished file A history retained');
    const a = rows.find((r) => r.event_id === 'uuid-a');
    const b = rows.find((r) => r.event_id === 'uuid-b');
    assert.ok(a.raw_ref.includes('#'), 'vanished row keeps frozen legacy raw_ref');
    assert.equal(b.raw_ref, 'proj-a/sess-b.jsonl:uuid-b', 'present file re-ingested with aligned separator');
  } finally {
    cleanup();
  }
});

test('qoder discover treats an empty existing dir as available', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const projectsDir = join(dir, 'projects');
    mkdirSync(projectsDir, { recursive: true });
    const discovery = await qoderAdapter.discover({ projectsDir });
    assert.equal(discovery.available, true);
    assert.deepEqual(discovery.files, []);
    const missing = await qoderAdapter.discover({ projectsDir: join(dir, 'nope') });
    assert.equal(missing.available, false);
  } finally {
    cleanup();
  }
});

test('ingest against an empty dir succeeds with zero rows and no error', () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  try {
    const projectsDir = join(dir, 'projects');
    mkdirSync(projectsDir, { recursive: true });
    const configPath = join(dir, 'lens.config.json');
    writeFileSync(configPath, JSON.stringify({ sources: { qoder: { enabled: true, projectsDir } } }), 'utf8');
    const env = { LENS_HOME: dir };
    runCli(['init', '--json', '--db', dbPath, '--config', configPath], { env });
    const result = runCli(['ingest', '--source', 'qoder', '--json', '--db', dbPath, '--config', configPath], { env });
    assert.equal(result.status, 0, result.stderr);
    const run = JSON.parse(result.stdout).runs[0];
    assert.equal(run.error, null);
    assert.equal(run.rowsNew, 0);
    assert.equal(run.rowsRemoved, 0);
  } finally {
    cleanup();
  }
});

test('vanished then restored file does not double calibration sums', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { projectsDir, full } = setupProjects(dir);
    const cfg = { projectsDir };
    const first = await qoderAdapter.readIncremental({}, cfg, await qoderAdapter.discover(cfg));
    // force a recorded sample so sums are non-empty: append a real-usage tail
    writeFileSync(full, jsonl([
      { type: 'user', promptId: 'p9', timestamp: '2026-11-18T12:00:00.000Z', message: { content: 'x'.repeat(8000) } },
      { type: 'assistant', uuid: 'r1', parentUuid: null, timestamp: '2026-11-18T12:00:02.000Z', message: { model: 'qfmodel', content: [{ type: 'text', text: 'y'.repeat(2000) }], usage: { input_tokens: 5000, output_tokens: 1500 }, stop_reason: 'stop' } },
    ]), { flag: 'a' });
    const second = await qoderAdapter.readIncremental(first.cursor, cfg, await qoderAdapter.discover(cfg));
    const sumsBefore = JSON.stringify(second.cursor.sums);
    const backup = readFileSync(full);
    rmSync(full);
    const empty = await qoderAdapter.readIncremental(second.cursor, cfg, await qoderAdapter.discover(cfg));
    assert.equal(empty.rebuild, false);
    assert.equal(empty.events.length, 0);
    assert.ok(empty.cursor.files[REL], 'vanished file keeps frozen cursor entry');
    assert.equal(JSON.stringify(empty.cursor.sums), sumsBefore, 'sums retained on empty scan');
    writeFileSync(full, backup);
    const back = await qoderAdapter.readIncremental(empty.cursor, cfg, await qoderAdapter.discover(cfg));
    assert.equal(back.rebuild, true, 'a new file identity forces a safe rebuild even when bytes look identical');
    assert.equal(back.events.length, 2, 'the restored file is replayed under the new identity');
    assert.equal(JSON.stringify(back.cursor.sums), sumsBefore, 'rebuild recomputes rather than double-counting calibration samples');
  } finally {
    cleanup();
  }
});

test('discover reports distinct reasons for missing, unreadable-kind and file paths', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const missing = await qoderAdapter.discover({ projectsDir: join(dir, 'nope') });
    assert.equal(missing.available, false);
    assert.equal(missing.reason, 'projectsDir not found');
    const filePath = join(dir, 'afile');
    writeFileSync(filePath, 'x', 'utf8');
    const notDir = await qoderAdapter.discover({ projectsDir: filePath });
    assert.equal(notDir.available, false);
    assert.equal(notDir.reason, 'projectsDir is not a directory');
    const noCfg = await qoderAdapter.discover({});
    assert.equal(noCfg.reason, 'projectsDir not configured');
  } finally {
    cleanup();
  }
});

test('stale parser with empty scan does not wipe calibration state', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { projectsDir, full } = setupProjects(dir);
    const cfg = { projectsDir };
    const first = await qoderAdapter.readIncremental({}, cfg, await qoderAdapter.discover(cfg));
    rmSync(full);
    const stale = { ...first.cursor };
    delete stale.parserVersion;
    const run = await qoderAdapter.readIncremental(stale, cfg, await qoderAdapter.discover(cfg));
    assert.equal(run.rebuild, false);
    assert.deepEqual(run.cursor.sums, first.cursor.sums);
    assert.deepEqual(run.cursor.calibration, first.cursor.calibration);
    assert.equal(run.cursor.parserVersion, 1, 'an empty scan must not prematurely complete a stale parser migration');
  } finally {
    cleanup();
  }
});

test('rebuild bytesRead adds incremental delta and full re-read', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { projectsDir, full } = setupProjects(dir);
    const cfg = { projectsDir };
    const first = await qoderAdapter.readIncremental({}, cfg, await qoderAdapter.discover(cfg));
    // Take the stale cursor BEFORE appending so the rebuild-triggering run
    // still has un-consumed incremental bytes: delta + full re-read.
    const stale = { ...first.cursor };
    delete stale.parserVersion;
    const appendText = jsonl([
      { type: 'user', promptId: 'p2', timestamp: '2026-11-18T11:00:00.000Z', message: { content: 'more' } },
      { type: 'assistant', uuid: 'b1', parentUuid: null, timestamp: '2026-11-18T11:00:02.000Z', message: { model: 'qfmodel', content: [{ type: 'text', text: 'reply' }], stop_reason: 'stop' } },
    ]);
    writeFileSync(full, appendText, { flag: 'a' });
    const delta = Buffer.byteLength(appendText, 'utf8');
    const rebuilt = await qoderAdapter.readIncremental(stale, cfg, await qoderAdapter.discover(cfg));
    assert.equal(rebuilt.rebuild, true);
    assert.equal(rebuilt.bytesRead, delta + statSync(full).size);
  } finally {
    cleanup();
  }
});

test('rebuild run accounts bytesRead for the full re-read', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { projectsDir, full } = setupProjects(dir);
    const cfg = { projectsDir };
    const discovery = await qoderAdapter.discover(cfg);
    const first = await qoderAdapter.readIncremental({}, cfg, discovery);
    const stale = { ...first.cursor };
    delete stale.parserVersion;
    const rebuilt = await qoderAdapter.readIncremental(stale, cfg, discovery);
    assert.equal(rebuilt.rebuild, true);
    assert.equal(rebuilt.bytesRead, statSync(full).size);
  } finally {
    cleanup();
  }
});

// D56: a moved calibration factor used to be a rebuild trigger, so every run
// that learned a new factor re-read every file from offset 0 (O(n^2) over the
// history). Appending must now cost only the appended bytes.
test('D56 appending 100 records parses each one once instead of replaying the file', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { projectsDir, full } = setupProjects(dir);
    const cfg = { projectsDir };
    let cursor = (await qoderAdapter.readIncremental({}, cfg, await qoderAdapter.discover(cfg))).cursor;

    let totalBytes = 0;
    for (let i = 0; i < 100; i += 1) {
      const appendText = jsonl([
        { type: 'user', promptId: `q${i}`, timestamp: `2026-11-19T10:00:${String(i % 60).padStart(2, '0')}.000Z`, message: { content: `prompt ${i}` } },
        { type: 'assistant', uuid: `u${i}`, parentUuid: null, timestamp: `2026-11-19T10:00:${String(i % 60).padStart(2, '0')}.500Z`, message: { model: 'qfmodel', content: [{ type: 'text', text: `reply ${i}` }], stop_reason: 'stop' } },
      ]);
      writeFileSync(full, appendText, { flag: 'a' });
      const delta = Buffer.byteLength(appendText, 'utf8');
      totalBytes += delta;
      const run = await qoderAdapter.readIncremental(cursor, cfg, await qoderAdapter.discover(cfg));
      assert.equal(run.rebuild, false, `append ${i} must not rebuild`);
      assert.equal(run.bytesRead, delta, `append ${i} must read only its own bytes`);
      assert.equal(run.events.length, 1, `append ${i} emits exactly one record`);
      cursor = run.cursor;
    }
    assert.ok(totalBytes > 0);
  } finally {
    cleanup();
  }
});

// D56: repricing must land on the same numbers a full rebuild would produce,
// otherwise "one UPDATE instead of a re-read" would quietly change history.
test('D56 a factor change reprices stored rows exactly like a rebuild would', async () => {
  const { dir, dbPath: lensDbPath, cleanup } = makeTempHome();
  try {
    const { projectsDir, full } = setupProjects(dir);
    const cfg = { projectsDir };
    const { ingestSource } = await import('../src/store/ingest.mjs');
    const readCalibration = () => {
      const raw = lensDb.prepare("SELECT cursor_json FROM source_state WHERE source = 'qoder'").get();
      return JSON.parse(raw.cursor_json).calibration.qfmodel;
    };

    // Seed one recorded sample so the adapter learns a factor from the very
    // first tick: the estimate is derived from the text, the recorded usage
    // only feeds the factor.
    writeFileSync(full, jsonl([
      { type: 'user', promptId: 'p1', timestamp: '2026-11-18T12:00:00.000Z', message: { content: 'x'.repeat(8000) } },
      { type: 'assistant', uuid: 'r1', parentUuid: null, timestamp: '2026-11-18T12:00:02.000Z', message: { model: 'qfmodel', content: [{ type: 'text', text: 'y'.repeat(2000) }], usage: { input_tokens: 3000, output_tokens: 750 }, stop_reason: 'stop' } },
    ]), { flag: 'a' });

    const lensDb = openDatabase(lensDbPath);
    try {
      const first = await ingestSource(lensDb, qoderAdapter, cfg);
      // The fixture's own a2 record plus the appended r1 sample.
      assert.equal(first.run.rowsNew, 2);
      const seeded = lensDb.prepare("SELECT input_tokens, output_tokens, tokens_in_est, tokens_out_est FROM usage_event WHERE event_id = 'r1'").get();
      assert.ok(seeded.tokens_in_est > 0, 'the raw estimate is persisted');
      assert.ok(seeded.tokens_out_est > 0);
      const before = readCalibration();
      assert.equal(seeded.input_tokens, Math.round(seeded.tokens_in_est * before.in));
      assert.equal(seeded.output_tokens, Math.round(seeded.tokens_out_est * before.out));

      // A second, differently calibrated sample moves both factors.
      writeFileSync(full, jsonl([
        { type: 'user', promptId: 'p2', timestamp: '2026-11-18T13:00:00.000Z', message: { content: 'x'.repeat(4000) } },
        { type: 'assistant', uuid: 'r2', parentUuid: null, timestamp: '2026-11-18T13:00:02.000Z', message: { model: 'qfmodel', content: [{ type: 'text', text: 'y'.repeat(1000) }], usage: { input_tokens: 2000, output_tokens: 250 }, stop_reason: 'stop' } },
      ]), { flag: 'a' });

      const second = await ingestSource(lensDb, qoderAdapter, cfg);
      assert.equal(second.run.rebuild, false, 'a factor change must not force a rebuild');
      const after = readCalibration();
      assert.notEqual(`${after.in}/${after.out}`, `${before.in}/${before.out}`, 'the second sample must move the factors');
      assert.ok(second.run.rowsRepriced >= 1, 'history is repriced in place');
      const repriced = lensDb.prepare("SELECT input_tokens, output_tokens, total_tokens FROM usage_event WHERE event_id = 'r1'").get();
      assert.equal(repriced.input_tokens, Math.round(seeded.tokens_in_est * after.in));
      assert.equal(repriced.output_tokens, Math.round(seeded.tokens_out_est * after.out));
      assert.equal(repriced.total_tokens, repriced.input_tokens + repriced.output_tokens);

      // The same history through a full rebuild must agree row for row. Qoder
      // has no forceRebuild switch (only raccoon does), so arm the rebuild the
      // way a parser upgrade would: drop parserVersion from the stored cursor.
      const staleCursor = lensDb.prepare("SELECT cursor_json FROM source_state WHERE source = 'qoder'").get();
      const staleParsed = JSON.parse(staleCursor.cursor_json);
      delete staleParsed.parserVersion;
      lensDb.prepare("UPDATE source_state SET cursor_json = ? WHERE source = 'qoder'").run(JSON.stringify(staleParsed));
      const rebuilt = await ingestSource(lensDb, qoderAdapter, cfg);
      assert.equal(rebuilt.run.rebuild, true);
      const afterRebuild = lensDb.prepare("SELECT input_tokens, output_tokens, total_tokens FROM usage_event WHERE event_id = 'r1'").get();
      assert.deepEqual(afterRebuild, repriced, 'repricing and rebuilding must agree');
    } finally {
      closeDatabase(lensDb);
    }
  } finally {
    cleanup();
  }
});

test('D56 rotation and a parser upgrade still rebuild instead of repricing', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { projectsDir, full } = setupProjects(dir);
    const cfg = { projectsDir };
    const first = await qoderAdapter.readIncremental({}, cfg, await qoderAdapter.discover(cfg));

    const stale = { ...first.cursor };
    delete stale.parserVersion;
    const upgraded = await qoderAdapter.readIncremental(stale, cfg, await qoderAdapter.discover(cfg));
    assert.equal(upgraded.rebuild, true, 'a parser upgrade still replays');
    assert.equal(upgraded.recalibrate, null, 'a rebuild rewrites rows itself');

    const rotated = await qoderAdapter.readIncremental(upgraded.cursor, cfg, await qoderAdapter.discover(cfg));
    assert.equal(rotated.rebuild, false);
    truncateSync(full, Math.floor(statSync(full).size / 2));
    const truncated = await qoderAdapter.readIncremental(rotated.cursor, cfg, await qoderAdapter.discover(cfg));
    assert.equal(truncated.rebuild, true, 'a rotation still replays');
    assert.equal(truncated.recalibrate, null);
  } finally {
    cleanup();
  }
});

// D56 acceptance 4: the cost of one incremental tick must track the appended
// bytes, not the size of the history.
test('D56 a 10k-record history stays O(delta) per incremental tick', async (t) => {
  const { dir, cleanup } = makeTempHome();
  try {
    const projectsDir = join(dir, 'projects');
    const full = join(projectsDir, REL);
    mkdirSync(dirname(full), { recursive: true });
    const lines = [];
    for (let i = 0; i < 10000; i += 1) {
      lines.push({ type: 'user', promptId: `h${i}`, timestamp: '2026-11-18T10:00:00.000Z', message: { content: `prompt ${i}` } });
      lines.push({ type: 'assistant', uuid: `h${i}`, parentUuid: null, timestamp: '2026-11-18T10:00:01.000Z', message: { model: 'qfmodel', content: [{ type: 'text', text: `reply ${i}` }], stop_reason: 'stop' } });
    }
    writeFileSync(full, jsonl(lines), 'utf8');
    const cfg = { projectsDir };
    const size = statSync(full).size;

    const startedFull = process.hrtime.bigint();
    const first = await qoderAdapter.readIncremental({}, cfg, await qoderAdapter.discover(cfg));
    const fullMs = Number(process.hrtime.bigint() - startedFull) / 1e6;
    // An empty cursor is also a stale parser (v1 < v4), so the first pass reads
    // incrementally and then replays: the baseline is deliberately expensive.
    assert.equal(first.rebuild, true);
    assert.equal(first.bytesRead, size * 2);

    const appendText = jsonl([
      { type: 'user', promptId: 'tail', timestamp: '2026-11-18T11:00:00.000Z', message: { content: 'one more' } },
      { type: 'assistant', uuid: 'tail', parentUuid: null, timestamp: '2026-11-18T11:00:01.000Z', message: { model: 'qfmodel', content: [{ type: 'text', text: 'done' }], stop_reason: 'stop' } },
    ]);
    writeFileSync(full, appendText, { flag: 'a' });
    const delta = Buffer.byteLength(appendText, 'utf8');

    const started = process.hrtime.bigint();
    const second = await qoderAdapter.readIncremental(first.cursor, cfg, await qoderAdapter.discover(cfg));
    const incrementalMs = Number(process.hrtime.bigint() - started) / 1e6;

    assert.equal(second.rebuild, false);
    assert.equal(second.bytesRead, delta, 'one tick reads only the appended bytes');
    assert.equal(second.events.length, 1);
    t.diagnostic(`full replay ${fullMs.toFixed(1)}ms over ${size}B; incremental ${incrementalMs.toFixed(1)}ms over ${delta}B`);
  } finally {
    cleanup();
  }
});
