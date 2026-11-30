#!/usr/bin/env node
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { appendFile, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { inspectFile, readFileSnapshot } from '../src/adapters/file-state.mjs';
import { qoderAdapter } from '../src/adapters/qoder.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { createSnapshotState } from '../src/realtime/snapshot-state.mjs';
import { localDayKey } from '../src/time.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const home = mkdtempSync(join(tmpdir(), 'lens-performance-'));
const FILE_MB = Number(process.env.LENS_PERF_FILE_MB ?? 64);
const QODER_ROWS = Number(process.env.LENS_PERF_QODER_ROWS ?? 10000);
const SNAPSHOT_EVENTS = Number(process.env.LENS_PERF_SNAPSHOT_EVENTS ?? 100000);
const rssMb = () => process.memoryUsage().rss / 1048576;
const elapsedMs = (started) => Number(process.hrtime.bigint() - started) / 1e6;

try {
  const largePath = join(home, 'large.log');
  const block = Buffer.alloc(4 * 1024 * 1024, 0x61);
  const handle = await open(largePath, 'w');
  try {
    for (let written = 0; written < FILE_MB * 1024 * 1024; written += block.length) await handle.write(block, 0, block.length, written);
  } finally {
    await handle.close();
  }
  const largeFile = await inspectFile(largePath, 'large.log');
  const rssBeforeRead = rssMb();
  const readStarted = process.hrtime.bigint();
  const snapshot = await readFileSnapshot(largeFile);
  const readMs = elapsedMs(readStarted);
  const readRssGrowthMb = rssMb() - rssBeforeRead;
  const d50 = {
    bytes: statSync(largePath).size,
    bytesRead: snapshot.bytesRead,
    readMs: Number(readMs.toFixed(1)),
    rssGrowthMb: Number(readRssGrowthMb.toFixed(1)),
    pass: snapshot.bytesRead === statSync(largePath).size && readRssGrowthMb < 512,
  };

  const projectsDir = join(home, 'projects');
  const rel = 'proj-perf/sess-perf.jsonl';
  const full = join(projectsDir, rel);
  mkdirSync(dirname(full), { recursive: true });
  const lines = [];
  for (let index = 0; index < QODER_ROWS; index += 1) {
    lines.push({ type: 'user', promptId: `h${index}`, timestamp: '2026-11-18T10:00:00.000Z', message: { content: `prompt ${index}` } });
    lines.push({ type: 'assistant', uuid: `h${index}`, parentUuid: null, timestamp: '2026-11-18T10:00:01.000Z', message: { model: 'qfmodel', content: [{ type: 'text', text: `reply ${index}` }], stop_reason: 'stop' } });
  }
  writeFileSync(full, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`, 'utf8');
  const config = { projectsDir };
  const fullStarted = process.hrtime.bigint();
  const first = await qoderAdapter.readIncremental({}, config, await qoderAdapter.discover(config));
  const fullMs = elapsedMs(fullStarted);
  const appendText = `${JSON.stringify({ type: 'user', promptId: 'tail', timestamp: '2026-11-18T11:00:00.000Z', message: { content: 'one more' } })}\n${JSON.stringify({ type: 'assistant', uuid: 'tail', parentUuid: null, timestamp: '2026-11-18T11:00:01.000Z', message: { model: 'qfmodel', content: [{ type: 'text', text: 'done' }], stop_reason: 'stop' } })}\n`;
  await appendFile(full, appendText, 'utf8');
  const deltaBytes = Buffer.byteLength(appendText);
  const deltaStarted = process.hrtime.bigint();
  const second = await qoderAdapter.readIncremental(first.cursor, config, await qoderAdapter.discover(config));
  const deltaMs = elapsedMs(deltaStarted);
  const d56 = {
    historyRecords: QODER_ROWS,
    historyBytes: statSync(full).size - deltaBytes,
    fullMs: Number(fullMs.toFixed(1)),
    deltaBytes: second.bytesRead,
    deltaMs: Number(deltaMs.toFixed(1)),
    rebuild: second.rebuild,
    events: second.events.length,
    pass: second.rebuild === false && second.bytesRead === deltaBytes && second.events.length === 1 && deltaMs < fullMs,
  };

  const db = openDatabase(':memory:');
  try {
    let now = Date.parse('2026-11-30T00:00:00.000Z');
    const state = createSnapshotState({ db, timezone: 'UTC', now: () => now });
    const rssBeforeEvents = rssMb();
    const eventsStarted = process.hrtime.bigint();
    let maxWindow = 0;
    for (let index = 0; index < SNAPSHOT_EVENTS; index += 1) {
      now += 1000;
      const ts = new Date(now).toISOString();
      state.apply({ source: 'soak', session_id: `session-${index % 100}`, project_key: 'perf', total_tokens: 100, ts_utc: ts, ts_local_day: localDayKey(ts, 'UTC') });
      maxWindow = Math.max(maxWindow, state.windowSize());
    }
    const eventsMs = elapsedMs(eventsStarted);
    const d67 = {
      events: SNAPSHOT_EVENTS,
      applyMs: Number(eventsMs.toFixed(1)),
      maxWindow,
      finalWindow: state.windowSize(),
      rssGrowthMb: Number((rssMb() - rssBeforeEvents).toFixed(1)),
      pass: maxWindow <= 512 && state.windowSize() <= 512,
    };
    const result = { ok: d50.pass && d56.pass && d67.pass, d50, d56, d67 };
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
  } finally {
    closeDatabase(db);
  }
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
