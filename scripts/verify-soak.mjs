#!/usr/bin/env node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { defineAdapter } from '../src/adapters/base.mjs';
import { registerAdapter } from '../src/adapters/index.mjs';
import { openDatabase } from '../src/db/index.mjs';
import { createCollector } from '../src/realtime/collector.mjs';
import { RingBuffer } from '../src/realtime/ring-buffer.mjs';

const secondsIndex = process.argv.indexOf('--seconds');
const seconds = Number(secondsIndex >= 0 ? process.argv[secondsIndex + 1] : process.env.LENS_SOAK_SECONDS ?? 15);
if (!Number.isFinite(seconds) || seconds < 1 || seconds > 3600) throw new Error('seconds must be between 1 and 3600');
const home = mkdtempSync(join(tmpdir(), 'lens-soak-'));
const dbPath = join(home, 'lens.db');
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const rssMb = () => process.memoryUsage().rss / 1048576;

registerAdapter(defineAdapter({
  id: 'soak',
  chunked: false,
  label: 'Soak fixture',
  async discover() { return { available: true }; },
  async readIncremental(cursor = {}) {
    const count = Number(cursor.count ?? 0);
    const ts = new Date().toISOString();
    return {
      events: [{
        source: 'soak', event_id: `soak-${count}`, session_id: `soak-session-${count % 100}`,
        project_key: 'soak-project', model_raw: 'soak-model', model_display: 'Soak Model', provider: 'soak',
        ts_utc: ts, input_tokens: 100, cache_read_tokens: 20, cache_write_tokens: 0,
        output_tokens: 10, reasoning_tokens: 0, total_tokens: 110, token_quality: 'recorded',
        timing_quality: 'exact', status: 'completed', stop_reason: 'stop', raw_ref: `soak://${count}`,
      }],
      cursor: { count: count + 1 },
      filesScanned: 0,
      bytesRead: 0,
    };
  },
  normalize(event) { return event; },
}));

const fatal = [];
const onUncaught = (error) => fatal.push(`uncaught: ${String(error?.message ?? error)}`);
const onRejected = (error) => fatal.push(`unhandled: ${String(error?.message ?? error)}`);
process.on('uncaughtException', onUncaught);
process.on('unhandledRejection', onRejected);
let collector;
try {
  openDatabase(dbPath).close();
  collector = createCollector({
    config: { timezone: 'UTC', sources: { soak: { enabled: true } }, alerts: {} },
    dbPath,
    ring: new RingBuffer(200),
    activeIntervalMs: 10,
    idleIntervalMs: 10,
    pruneEveryTicks: 10,
  });
  const baselineRss = rssMb();
  const samples = [];
  collector.start();
  const started = Date.now();
  while (Date.now() - started < seconds * 1000) {
    await wait(250);
    samples.push(Number(rssMb().toFixed(1)));
  }
  collector.stop();
  const stopDeadline = Date.now() + 5000;
  while (collector.status.ticking && Date.now() < stopDeadline) await wait(10);
  const status = collector.status;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  let rows;
  let integrity;
  try {
    rows = db.prepare("SELECT COUNT(*) AS n FROM usage_event WHERE source='soak'").get().n;
    integrity = db.prepare('PRAGMA integrity_check').get().integrity_check;
  } finally {
    db.close();
  }
  const rssValues = samples.length ? samples : [baselineRss];
  const result = {
    ok: fatal.length === 0 && status.ticks >= 3 && rows === status.ticks && status.lastError === null && integrity === 'ok',
    seconds,
    ticks: status.ticks,
    rows,
    lastError: status.lastError,
    integrity,
    rss: {
      baselineMb: Number(baselineRss.toFixed(1)),
      minMb: Math.min(...rssValues),
      maxMb: Math.max(...rssValues),
      finalMb: Number(rssMb().toFixed(1)),
      growthMb: Number((rssMb() - baselineRss).toFixed(1)),
      samples: rssValues.length,
    },
    fatal,
    scope: 'short synthetic soak; not a 24-hour real-source stability claim',
  };
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
} finally {
  collector?.stop();
  process.removeListener('uncaughtException', onUncaught);
  process.removeListener('unhandledRejection', onRejected);
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
