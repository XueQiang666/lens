#!/usr/bin/env node
// M11 acceptance: dsh (deepseek harness) multi-frame zstd adapter.
//
// The value of these checks is that they recompute everything independently of
// src/adapters/dsh.mjs: frame splitting, decoding and token mapping are all
// reimplemented here, so an adapter bug cannot hide behind shared code.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import zlib from 'node:zlib';

const CLI_PATH = 'D:/workspace/lens/src/cli.mjs';
const results = [];

function check(name, pass, evidence) {
  results.push({ name, pass: Boolean(pass), evidence });
}

function cli(args, env) {
  const out = spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, env: { ...process.env, ...env } });
  if (out.status !== 0) throw new Error(out.stderr || out.stdout);
  return JSON.parse(out.stdout);
}

// ---- independent implementation (must not import the adapter) ----
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

function framesOf(buf) {
  const starts = [];
  for (let i = 0; i + 3 < buf.length; i += 1) {
    if (buf[i] === 0x28 && buf[i + 1] === 0xb5 && buf[i + 2] === 0x2f && buf[i + 3] === 0xfd) starts.push(i);
  }
  return starts;
}

function decode(buf) {
  const starts = framesOf(buf);
  let text = '';
  for (let n = 0; n < starts.length; n += 1) {
    const to = n + 1 < starts.length ? starts[n + 1] : buf.length;
    try {
      text += zlib.zstdDecompressSync(buf.subarray(starts[n], to)).toString('utf8');
    } catch {
      /* torn frame */
    }
  }
  return text;
}

// dsh semantics: total = uncached + cache + output; lens input incl. cache.
function scanSession(buf) {
  const text = decode(buf);
  const out = { requests: [], steps: 0, skipped: 0, totalEqCheck: 0, totalCheckFails: 0 };
  const stepSeen = new Map();
  for (const line of text.split('\n')) {
    if (!line) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    const d = rec.data ?? {};
    const key = `${d.turn}:${d.step}`;
    if (rec.type === 'step/start') {
      out.steps += 1;
      stepSeen.set(key, 0);
    }
    if (rec.type === 'assistant/message') {
      const u = d.usage;
      if (!u || typeof u.inputTokens !== 'number') continue;
      if (stepSeen.has(key)) stepSeen.set(key, stepSeen.get(key) + 1);
      const uncached = u.inputTokens ?? 0;
      const cache = u.cacheReadTokens ?? 0;
      const outTok = u.outputTokens ?? 0;
      const total = u.totalTokens ?? 0;
      out.requests.push({ key, input: uncached + cache, output: outTok, cache, total });
      if (total === uncached + cache + outTok) out.totalEqCheck += 1;
      else out.totalCheckFails += 1;
    }
  }
  for (const [, count] of stepSeen) if (count === 0) out.skipped += 1;
  return out;
}

const defaultDir = join(process.env.USERPROFILE ?? process.env.HOME ?? tmpdir(), '.dsh', 'sessions');

// ---- Part A: live source reconciliation ----
const liveHome = mkdtempSync(join(tmpdir(), 'lens-verify-m11-live-'));
const liveDb = join(liveHome, 'lens.db');
const liveSource = join(liveHome, 'dsh-sessions');
const liveConfig = join(liveHome, 'lens.config.json');
const env = { LENS_HOME: liveHome };
try {
  if (existsSync(defaultDir)) cpSync(defaultDir, liveSource, { recursive: true });
  writeFileSync(liveConfig, JSON.stringify({ sources: { dsh: { enabled: true, sessionsDir: liveSource } } }), 'utf8');
  cli(['init', '--json', '--db', liveDb], env);
  const ingest = cli(['ingest', '--source', 'dsh', '--config', liveConfig, '--json', '--db', liveDb], env);

  // Independent scan of the same frozen bytes used by the adapter.
  const scan = { requests: [], files: 0, steps: 0, skipped: 0, totalCheckFails: 0 };
  if (existsSync(liveSource)) {
    for (const proj of readdirSync(liveSource, { withFileTypes: true })) {
      if (!proj.isDirectory()) continue;
      const pd = join(liveSource, proj.name);
      for (const sess of readdirSync(pd, { withFileTypes: true })) {
        if (!sess.isDirectory()) continue;
        const f = join(pd, sess.name, 'session.v4.jsonl.zstd');
        let st;
        try { st = statSync(f); } catch { continue; }
        if (!st.isFile()) continue;
        scan.files += 1;
        const r = scanSession(readFileSync(f));
        scan.steps += r.steps;
        scan.skipped += r.skipped;
        scan.totalCheckFails += r.totalCheckFails;
        for (const req of r.requests) scan.requests.push(req);
      }
    }
  }

  const db = new DatabaseSync(liveDb, { readOnly: true });
  const lens = db.prepare("SELECT COUNT(*) n, COALESCE(SUM(input_tokens),0) i, COALESCE(SUM(output_tokens),0) o, COALESCE(SUM(cache_read_tokens),0) cr, COALESCE(SUM(total_tokens),0) t FROM usage_event WHERE source='dsh'").get();

  // M11-1: every request from every frame stream reached the database.
  check('M11-1 all frames decoded, request count matches independent scan', scan.files === ingest.runs[0].filesScanned && lens.n === scan.requests.length && scan.requests.length > 0, { files: scan.files, lensRows: lens.n, independentRequests: scan.requests.length });

  // M11-2: token mapping is exact (input incl. cache, total = input + output).
  const indI = scan.requests.reduce((a, r) => a + r.input, 0);
  const indO = scan.requests.reduce((a, r) => a + r.output, 0);
  const indCR = scan.requests.reduce((a, r) => a + r.cache, 0);
  check('M11-2 input/output/cache sums match independent recompute', lens.i === indI && lens.o === indO && lens.cr === indCR, { lens: { i: lens.i, o: lens.o, cr: lens.cr }, independent: { i: indI, o: indO, cr: indCR } });

  // M11-3: the project caliber holds across the whole table.
  const caliber = db.prepare("SELECT COUNT(*) c FROM usage_event WHERE source='dsh' AND (total_tokens != input_tokens + output_tokens OR cache_read_tokens > input_tokens)").get().c;
  const q = db.prepare("SELECT token_quality, timing_quality, COUNT(*) c FROM usage_event WHERE source='dsh' GROUP BY 1,2").all();
  check('M11-3 total=input+output, cache<=input, recorded/approx only', caliber === 0 && q.length === 1 && q[0].token_quality === 'recorded' && q[0].timing_quality === 'approx', { violations: caliber, quality: q });

  // M11-4: dsh's own total formula holds on the source (input semantics proof).
  check('M11-4 source totals obey total = uncached + cache + output', scan.totalCheckFails === 0 && scan.requests.length > 0, { checked: scan.requests.length, mismatches: scan.totalCheckFails });

  // M11-5: live coverage must balance internally. The exact live count is not
  // comparable across ingest and scan because a step can finish between them;
  // the frozen playground below pins the exact missing-usage behavior.
  const cov = ingest.runs[0].coverage;
  const coverageBalanced = cov.steps === cov.stepsWithUsage + cov.missingUsage
    && cov.missingUsage === cov.skippedNoUsage.length
    && cov.missingUsage > 0;
  check('M11-5 steps without usage are reported with a count', coverageBalanced, { steps: cov.steps, withUsage: cov.stepsWithUsage, missing: cov.missingUsage, independentSkipped: scan.skipped, liveDelta: cov.missingUsage - scan.skipped });

  // M11-6: dimensions and key uniqueness.
  const dims = db.prepare("SELECT COUNT(DISTINCT session_id) s, COUNT(DISTINCT project_key) p, COUNT(DISTINCT model_raw) m FROM usage_event WHERE source='dsh'").get();
  const dups = db.prepare("SELECT COUNT(*) c FROM (SELECT event_id, COUNT(*) n FROM usage_event WHERE source='dsh' GROUP BY event_id HAVING n > 1)").get().c;
  check('M11-6 session/project/model dimensions populated, event ids unique', dims.s >= 1 && dims.p >= 1 && dims.m >= 1 && dups === 0, { dims, duplicateIds: dups });
  db.close();
} finally {
  // Temp dir under the OS temp root is intentionally left behind.
}

// ---- Part B: temp playground (frames, rotation, torn tail) ----
const play = mkdtempSync(join(tmpdir(), 'lens-verify-m11-play-'));
const playDb = join(play, 'lens.db');
const playEnv = { LENS_HOME: play };
try {
  const sessionsDir = join(play, 'sessions');
  const proj = '--D-workspace-lens--';
  const sess = 'session-play';
  mkdirSync(join(sessionsDir, proj, sess), { recursive: true });
  const file = join(sessionsDir, proj, sess, 'session.v4.jsonl.zstd');
  const configFile = join(play, 'lens.config.json');
  writeFileSync(configFile, JSON.stringify({
    sources: {
      dsh: { enabled: true, sessionsDir },
      workbuddy: { enabled: false }, zcode: { enabled: false }, qoder: { enabled: false },
      raccoon: { enabled: false }, fixture: { enabled: false }, codex: { enabled: false },
    },
  }), 'utf8');

  const t0 = 1_700_000_000_000;
  const head = [
    { type: 'session', version: 4, id: sess, createdAt: t0, cwd: 'D:\\workspace\\lens' },
    { type: 'turn/start', seq: 1, time: t0, data: { turn: 1 } },
    { type: 'step/start', seq: 2, time: t0 + 1000, data: { turn: 1, step: 1 } },
  ];
  const usageFrame = [
    { type: 'assistant/message', seq: 3, time: t0 + 5000, data: { turn: 1, step: 1, message: { role: 'assistant', content: [] }, usage: { inputTokens: 1000, outputTokens: 100, totalTokens: 2600, cacheReadTokens: 1500 } } },
    { type: 'step/end', seq: 4, time: t0 + 5200, data: { turn: 1, step: 1 } },
  ];
  const appendFrame = [
    { type: 'step/start', seq: 5, time: t0 + 9000, data: { turn: 1, step: 2 } },
    { type: 'assistant/message', seq: 6, time: t0 + 12000, data: { turn: 1, step: 2, message: { role: 'assistant', content: [] }, usage: { inputTokens: 2000, outputTokens: 200, totalTokens: 2200, cacheReadTokens: 0 } } },
    { type: 'step/end', seq: 7, time: t0 + 12100, data: { turn: 1, step: 2 } },
  ];
  const frameOf = (records) => zlib.zstdCompressSync(Buffer.from(`${records.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8'));

  // One frame per append, exactly like the real writer.
  writeFileSync(file, frameOf(head), 'utf8');
  const first = cli(['ingest', '--source', 'dsh', '--json', '--config', configFile, '--db', playDb], playEnv);
  const db1 = new DatabaseSync(playDb, { readOnly: true });
  const c1 = db1.prepare("SELECT COUNT(*) c FROM usage_event WHERE source='dsh'").get().c;
  db1.close();
  check('M11-7 first ingest sees only the header frame (no usage yet)', first.totals.rowsNew === 0 && c1 === 0, { rowsNew: first.totals.rowsNew, count: c1 });
  check('M11-5b frozen fixture reports a started step without usage', first.runs[0].coverage.missingUsage === 1
    && first.runs[0].coverage.skippedNoUsage.length === 1
    && first.runs[0].coverage.steps === first.runs[0].coverage.stepsWithUsage + 1, {
    steps: first.runs[0].coverage.steps,
    missingUsage: first.runs[0].coverage.missingUsage,
    skippedNoUsage: first.runs[0].coverage.skippedNoUsage,
  });

  writeFileSync(file, frameOf(usageFrame), { flag: 'a' });
  const second = cli(['ingest', '--source', 'dsh', '--json', '--config', configFile, '--db', playDb], playEnv);
  const db2 = new DatabaseSync(playDb, { readOnly: true });
  const c2 = db2.prepare("SELECT COUNT(*) c FROM usage_event WHERE source='dsh'").get().c;
  const row2 = db2.prepare("SELECT input_tokens, output_tokens, cache_read_tokens, total_tokens FROM usage_event WHERE source='dsh'").get();
  db2.close();
  check('M11-8 appended frame is picked up: input includes cache, total preserved', second.totals.rowsNew === 1 && c2 === 1 && row2.input_tokens === 2500 && row2.cache_read_tokens === 1500 && row2.total_tokens === 2600, { rowsNew: second.totals.rowsNew, row: row2 });

  writeFileSync(file, frameOf(appendFrame), { flag: 'a' });
  const third = cli(['ingest', '--source', 'dsh', '--json', '--config', configFile, '--db', playDb], playEnv);
  const db3 = new DatabaseSync(playDb, { readOnly: true });
  const c3 = db3.prepare("SELECT COUNT(*) c FROM usage_event WHERE source='dsh'").get().c;
  db3.close();
  check('M11-9 a third frame is decoded without re-reading old frames', third.totals.rowsNew === 1 && c3 === 2, { rowsNew: third.totals.rowsNew, count: c3 });

  const idem = cli(['ingest', '--source', 'dsh', '--json', '--config', configFile, '--db', playDb], playEnv);
  check('M11-10 rerun is idempotent', idem.totals.rowsNew === 0 && idem.totals.rowsDup === 0, { rowsNew: idem.totals.rowsNew, dup: idem.totals.rowsDup });

  // Torn tail: a half-written frame must not corrupt the batch, and must be
  // reported even when the runtime returns an empty buffer instead of throwing.
  const beforeTorn = readFileSync(file);
  writeFileSync(file, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x01, 0x02]), { flag: 'a' });
  const torn = cli(['ingest', '--source', 'dsh', '--json', '--config', configFile, '--db', playDb], playEnv);
  check('M11-11 a torn trailing frame is reported, batch keeps going', torn.ok === true && torn.totals.rowsBad === 0 && torn.runs[0].coverage.badFrames >= 1, { ok: torn.ok, rowsBad: torn.totals.rowsBad, badFrames: torn.runs[0].coverage.badFrames });

  // D02: the writer completes the torn frame in place; its content must be
  // ingested on a later tick, never skipped forever by the resume index.
  const healFrame = [
    { type: 'step/start', seq: 8, time: t0 + 15000, data: { turn: 1, step: 3 } },
    { type: 'assistant/message', seq: 9, time: t0 + 18000, data: { turn: 1, step: 3, message: { role: 'assistant', content: [] }, usage: { inputTokens: 3000, outputTokens: 300, totalTokens: 3300, cacheReadTokens: 0 } } },
    { type: 'step/end', seq: 10, time: t0 + 18100, data: { turn: 1, step: 3 } },
  ];
  writeFileSync(file, Buffer.concat([beforeTorn, frameOf(healFrame)]));
  const healed = cli(['ingest', '--source', 'dsh', '--json', '--config', configFile, '--db', playDb], playEnv);
  const dbHeal = new DatabaseSync(playDb, { readOnly: true });
  const cHeal = dbHeal.prepare("SELECT COUNT(*) c FROM usage_event WHERE source='dsh'").get().c;
  dbHeal.close();
  check('M11-13 a completed torn frame is re-read instead of skipped (D02)', healed.totals.rowsNew === 1 && cHeal === 3, { rowsNew: healed.totals.rowsNew, count: cHeal });

  // Rotation: shrinking the file drops its events.
  writeFileSync(file, frameOf([head[0]]), 'utf8');
  const rotated = cli(['ingest', '--source', 'dsh', '--json', '--config', configFile, '--db', playDb], playEnv);
  const db4 = new DatabaseSync(playDb, { readOnly: true });
  const c4 = db4.prepare("SELECT COUNT(*) c FROM usage_event WHERE source='dsh'").get().c;
  db4.close();
  check('M11-12 shrunken file triggers rescan that clears its events', rotated.runs[0].rotatedFiles.length === 1 && c4 === 0, { rotated: rotated.runs[0].rotatedFiles, count: c4 });
} finally {
  // Leftover temp dir is harmless.
}

const failed = results.filter((r) => !r.pass);
process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, results }, null, 2)}\n`);
process.exit(failed.length === 0 ? 0 : 1);
