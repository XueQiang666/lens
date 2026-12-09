#!/usr/bin/env node
// M27 acceptance: CodeBuddy IDE log adapter.
// Part A reconciles against the live extension logs (read-only, exact per-row
// check by message id so a growing source cannot fake a red), Part B drives a
// temp copy for incremental / torn line / rotation / privacy.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { mkdirSync, mkdtempSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';

const CLI_PATH = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const results = [];

function check(name, pass, evidence) {
  results.push({ name, pass: Boolean(pass), evidence });
}

function cli(args, env) {
  const result = spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, ...env },
  });
  if (result.status !== 0) throw new Error(`cli ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  return JSON.parse(result.stdout);
}

const STEP_END = /notifyStepEnd, step: (\d+), requestId: ([\w-]+), messageId: ([\w-]+), usage: (\{[^}]*\})/;

// Independent scan: only real usage lines (a timestamped BaseAgent line), not
// tool output that happens to quote one.
function scanSource(logsDir) {
  const rows = new Map();
  const files = [];
  let mtimeChanged = null;
  for (const day of fs.readdirSync(logsDir)) {
    const dir = join(logsDir, day);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const name of fs.readdirSync(dir)) {
      const file = join(dir, name);
      const before = statSync(file).mtimeMs;
      files.push(file);
      for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
        if (!line.includes('[BaseAgent:')) continue;
        const match = STEP_END.exec(line);
        if (!match) continue;
        let usage;
        try {
          usage = JSON.parse(match[4]);
        } catch {
          continue;
        }
        rows.set(match[3], {
          input: usage.inputTokens,
          output: usage.outputTokens,
          cache: usage.cacheTokens,
          credit: usage.credit,
          model: null,
        });
      }
      const after = statSync(file).mtimeMs;
      if (before !== after && mtimeChanged === null) mtimeChanged = file;
    }
  }
  return { rows, files, mtimeChanged };
}

const logsDir = process.env.LOCALAPPDATA
  ? join(process.env.LOCALAPPDATA, 'CodeBuddyExtension', 'Logs', 'CodeBuddyIDE')
  : null;

// ---- Part A: live source reconciliation ----
let liveSummary = null;
const liveHome = mkdtempSync(join(tmpdir(), 'lens-verify-m27-live-'));
const liveDb = join(liveHome, 'lens.db');
live: try {
  cli(['init', '--json', '--db', liveDb], { LENS_HOME: liveHome });
  const first = cli(['ingest', '--source', 'codebuddy', '--json', '--db', liveDb], { LENS_HOME: liveHome });
  const scan = scanSource(logsDir ?? '');
  const second = cli(['ingest', '--source', 'codebuddy', '--json', '--db', liveDb], { LENS_HOME: liveHome });

  const db = openDatabase(liveDb);
  try {
    const total = db.prepare("SELECT COUNT(1) c, COALESCE(SUM(input_tokens),0) i, COALESCE(SUM(output_tokens),0) o, COALESCE(SUM(credits),0) cr FROM usage_event WHERE source='codebuddy'").get();
    const missModel = db.prepare("SELECT COUNT(1) c FROM usage_event WHERE source='codebuddy' AND model_raw IS NULL").get().c;
    const badTotal = db.prepare("SELECT COUNT(1) c FROM usage_event WHERE source='codebuddy' AND total_tokens <> input_tokens + output_tokens").get().c;
    const cacheOver = db.prepare("SELECT COUNT(1) c FROM usage_event WHERE source='codebuddy' AND cache_read_tokens > input_tokens").get().c;
    const fakeProjects = db.prepare("SELECT project_key FROM usage_event WHERE source='codebuddy' AND (project_key = 'unknown-workspace' OR project_key GLOB '[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]*') GROUP BY project_key").all();
    const sessions = db.prepare("SELECT COUNT(DISTINCT session_id) c FROM usage_event WHERE source='codebuddy' AND session_id IS NOT NULL").get().c;

    liveSummary = { rows: total.c, input: total.i, output: total.o, credits: total.cr, missingModel: missModel, sessions };

    // CodeBuddy rotates its log directory every day, so a machine that has not
    // run the IDE since the last rotation holds files with no usage line at all.
    // Reconciling against those is vacuous, not red; the temp-copy half below
    // still proves the parser end to end (M1-A skips for the same reason).
    if (scan.rows.size === 0) {
      check('M27-1 live CodeBuddy logs are discovered and ingested', true, {
        skipped: true,
        reason: 'the live logs hold no usage line',
        filesScanned: first.runs[0].filesScanned,
        logsDir,
      });
      break live;
    }

    check('M27-1 live CodeBuddy logs are discovered and ingested', first.runs[0].filesScanned > 0 && total.c > 0, {
      filesScanned: first.runs[0].filesScanned,
      rowsNew: first.totals.rowsNew,
      rows: total.c,
    });

    // Exact per-row reconciliation on a bounded sample; the source appends while
    // this script runs, so the sample is checked id by id instead of by total.
    const sample = [...scan.rows.entries()].slice(0, 400);
    const stmt = db.prepare("SELECT input_tokens, output_tokens, cache_read_tokens, credits FROM usage_event WHERE source='codebuddy' AND event_id = ?");
    let mismatched = 0;
    const examples = [];
    for (const [id, expected] of sample) {
      const row = stmt.get(id);
      const same = row
        && row.input_tokens === expected.input
        && row.output_tokens === expected.output
        && row.cache_read_tokens === expected.cache
        && Math.abs((row.credits ?? 0) - (expected.credit ?? 0)) < 1e-9;
      if (!same) {
        mismatched += 1;
        if (examples.length < 3) examples.push({ id, expected, row: row ?? null });
      }
    }
    check('M27-2 sampled rows match the source token for token', sample.length > 0 && mismatched === 0, {
      sampled: sample.length,
      mismatched,
      examples,
    });

    check('M27-3 total is input+output and cache stays a subset of input', badTotal === 0 && cacheOver === 0, {
      badTotal,
      cacheReadOverInput: cacheOver,
    });

    check('M27-4 every step carries a model (provider-init fallback closes subagent gaps)', missModel === 0, {
      missingModel: missModel,
      sessions,
    });

    check('M27-5 fake workspaces never become projects', fakeProjects.length === 0, { fakeProjects });

    const mtimeBefore = scan.files.map((file) => [file, statSync(file).mtimeMs]);
    cli(['ingest', '--source', 'codebuddy', '--json', '--db', liveDb], { LENS_HOME: liveHome });
    const changed = mtimeBefore.filter(([file, mtime]) => statSync(file).mtimeMs !== mtime).map(([file]) => file);
    check('M27-6 source logs stay read-only (mtime unchanged by ingest)', changed.length === 0 && second.runs[0].error === null, {
      changed,
      secondRunError: second.runs[0].error,
    });
  } finally {
    closeDatabase(db);
  }
} catch (error) {
  check('M27-1 live CodeBuddy logs are discovered and ingested', false, { error: String(error?.message ?? error), logsDir });
  liveSummary = liveSummary ?? { error: String(error?.message ?? error) };
}

// ---- Part B: temp copy (incremental / torn line / rotation / privacy) ----
try {
  const playHome = mkdtempSync(join(tmpdir(), 'lens-verify-m27-play-'));
  const playLogs = join(playHome, 'logs', '2026-11-20');
  mkdirSync(playLogs, { recursive: true });
  const playDb = join(playHome, 'lens.db');
  const configFile = join(playHome, 'lens.config.json');
  writeFileSync(configFile, `${JSON.stringify({ sources: { codebuddy: { enabled: true, logsDir: join(playHome, 'logs') } } }, null, 2)}\n`, 'utf8');
  const env = { LENS_HOME: playHome };
  const file = join(playLogs, 'demo-workspace__abc.log');
  const CONV = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const REQ = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const M1 = 'cccccccccccccccccccccccccccccccc';
  const M2 = 'dddddddddddddddddddddddddddddddd';
  const marker = 'v27-secret-prompt-text';
  const line = (time, body) => `[${time}] [Info] ${body}`;
  const usage = (extra = {}) => JSON.stringify({
    inputTokens: 1000,
    outputTokens: 100,
    totalTokens: 1100,
    cacheTokens: 400,
    cachedWriteTokens: 0,
    cachedMissTokens: 600,
    lastTokens: 1100,
    credit: 1.5,
    thinkingTokens: 10,
    ...extra,
  });
  const stepLines = (timeStart, timeEnd, messageId, step) => [
    line(timeStart, `[BaseAgent:craft] [${REQ}]  notifyStepStart, step: ${step}, requestId: ${REQ}, messageId: ${messageId}`),
    line(timeEnd, `[BaseAgent:craft] [${REQ}]  notifyStepEnd, step: ${step}, requestId: ${REQ}, messageId: ${messageId}, usage: ${usage()}, isMaxTokenLimit: false, isMaxStepLimit: false, hasReactiveTool:false, isContentFilter: false`),
  ];

  writeFileSync(file, `${[
    line('2026/11/20 10:00:00.000', `[ModelSelection] conversationId=${CONV}, mode=craft, modelId=deepseek-v4.1-flash, source=user-selected`),
    line('2026/11/20 10:00:00.100', `[AgentReporter] [trace0000]  onAgentStart: userInput=${marker} agent=craft mode=craft conversationId=${CONV} requestId=${REQ}`),
    ...stepLines('2026/11/20 10:00:01.000', '2026/11/20 10:00:05.000', M1, 1),
  ].join('\n')}\n`, 'utf8');

  const a = cli(['ingest', '--source', 'codebuddy', '--json', '--config', configFile, '--db', playDb], env);
  const pdb = openDatabase(playDb);
  const row1 = pdb.prepare("SELECT input_tokens, output_tokens, cache_read_tokens, credits, model_raw, project_key, duration_ms FROM usage_event WHERE source='codebuddy'").get();
  pdb.close();
  check('M27-7 temp copy ingests one step with full caliber', a.totals.rowsNew === 1 && row1?.input_tokens === 1000 && row1?.output_tokens === 100 && row1?.cache_read_tokens === 400 && row1?.credits === 1.5 && row1?.model_raw === 'deepseek-v4.1-flash', {
    rowsNew: a.totals.rowsNew,
    row: row1,
    coverage: a.runs[0].coverage,
  });

  // Append a second step; the cursor must remember conversation + model.
  writeFileSync(file, `${stepLines('2026/11/20 10:00:06.000', '2026/11/20 10:00:09.000', M2, 2).join('\n')}\n`, { flag: 'a' });
  const b = cli(['ingest', '--source', 'codebuddy', '--json', '--config', configFile, '--db', playDb], env);
  const pdb2 = openDatabase(playDb);
  const row2 = pdb2.prepare("SELECT model_raw, duration_ms FROM usage_event WHERE source='codebuddy' AND event_id = ?").get(M2);
  pdb2.close();
  check('M27-8 incremental tail resolves model from the cursor', b.totals.rowsNew === 1 && row2?.model_raw === 'deepseek-v4.1-flash' && row2?.duration_ms === 3000, {
    rowsNew: b.totals.rowsNew,
    row2,
  });

  // Torn trailing line: a half-written notifyStepEnd must not be counted.
  writeFileSync(file, `[2026/11/20 10:00:10.000] [Info] [BaseAgent:craft] [${REQ}]  notifyStepEnd, step: 3, requestId: ${REQ}, messageId: eeeeeeee`, { flag: 'a' });
  const torn = cli(['ingest', '--source', 'codebuddy', '--json', '--config', configFile, '--db', playDb], env);
  check('M27-9 torn trailing line is retried, not swallowed', torn.totals.rowsNew === 0 && torn.runs[0].rowsBad === 0, {
    rowsNew: torn.totals.rowsNew,
    rowsBad: torn.runs[0].rowsBad,
  });

  // Privacy: the prompt text sits in the same log line but must never be stored.
  const pdb3 = openDatabase(playDb);
  const dump = JSON.stringify(pdb3.prepare("SELECT * FROM usage_event WHERE source='codebuddy'").all());
  const session = pdb3.prepare("SELECT COUNT(1) c FROM usage_event WHERE source='codebuddy' AND session_id = ?").get(CONV).c;
  pdb3.close();
  check('M27-10 prompt text never reaches the store', !dump.includes(marker) && session === 2, { sessionRows: session, leaked: dump.includes(marker) });

  // Rotation: the file shrinks; the reader rescans it and reports the rotation
  // instead of trusting the old offset.
  truncateSync(file, 20);
  const rotated = cli(['ingest', '--source', 'codebuddy', '--json', '--config', configFile, '--db', playDb], env);
  check('M27-11 shrunken file is reported as rotated', rotated.runs[0].rotatedFiles.length === 1, {
    rotatedFiles: rotated.runs[0].rotatedFiles,
  });
} catch (error) {
  check('M27-7 temp copy ingests one step with full caliber', false, { error: String(error?.message ?? error) });
}

const failed = results.filter((r) => !r.pass);
process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, live: liveSummary, results }, null, 2)}\n`);
process.exit(failed.length === 0 ? 0 : 1);
