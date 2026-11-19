#!/usr/bin/env node
// M26 acceptance: WorkBuddy coverage baseline (time-boxed investigation).
//
// Conclusion under test: qua.enqueue is the earliest request-level marker the
// local logs carry, so it serves as the coverage denominator; start/end are
// subsets; missing ends attribute to process restart (later pid change in the
// same file), window edge (start on the file's last qua line) or rotation.
// All counts and attributions are recomputed here independently of the adapter.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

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

function* walkLogs(dir) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walkLogs(p);
    else if (e.isFile() && e.name.toLowerCase().endsWith('.log')) yield p;
  }
}

function payloadOf(line, marker) {
  const i = line.indexOf(marker);
  if (i < 0) return null;
  const s = line.indexOf('{', i + marker.length);
  if (s < 0) return null;
  try { return JSON.parse(line.slice(s).trim()); } catch { return null; }
}

// Independent per-file replay: unique ids per marker plus attribution evidence.
function scanRoot(root) {
  const enqueue = new Set();
  const start = new Set();
  const end = new Set();
  const attribution = { processRestart: [], windowEdge: [], noEndSamePid: [] };
  const otherQuaMarkers = new Set();
  let files = 0;
  for (const f of walkLogs(root)) {
    files += 1;
    const records = [];
    for (const line of readFileSync(f, 'utf8').split('\n')) {
      const m = line.match(/qua\.([a-zA-Z_]+):/);
      if (!m) continue;
      const kind = m[1];
      if (kind !== 'enqueue' && kind !== 'start' && kind !== 'end') {
        const p = payloadOf(line, `qua.${kind}:`);
        if (p && p.message_id) otherQuaMarkers.add(kind);
        continue;
      }
      const p = payloadOf(line, `qua.${kind}:`);
      if (!p) continue;
      const pid = (line.match(/\[pid=(\d+)\]/) || [])[1] ?? null;
      records.push({ kind, id: p.message_id || null, pid });
    }
    const fileStart = new Set();
    const fileEnd = new Set();
    records.forEach((r) => {
      if (!r.id) return;
      if (r.kind === 'enqueue') enqueue.add(r.id);
      if (r.kind === 'start') { start.add(r.id); fileStart.add(r.id); }
      if (r.kind === 'end') { end.add(r.id); fileEnd.add(r.id); }
    });
    // Per-file semantics, mirroring the adapter's per-file audit: a start
    // whose end is not in the SAME file is missing, classified by pid evidence.
    records.forEach((r, idx) => {
      if (r.kind !== 'start' || !r.id || fileEnd.has(r.id)) return;
      const later = records.slice(idx + 1);
      if (later.some((x) => x.pid && r.pid && x.pid !== r.pid)) attribution.processRestart.push(r.id);
      else if (later.length === 0) attribution.windowEdge.push(r.id);
      else attribution.noEndSamePid.push(r.id);
    });
  }
  for (const key of Object.keys(attribution)) attribution[key] = [...new Set(attribution[key])];
  // Missing is global (an end may land in another file); keep only attributions
  // for ids with no end anywhere, mirroring the adapter's totals semantics.
  const missingEndIds = [...start].filter((id) => !end.has(id));
  const missingSet = new Set(missingEndIds);
  for (const key of Object.keys(attribution)) attribution[key] = attribution[key].filter((id) => missingSet.has(id));
  return { files, enqueue, start, end, missingEndIds, endNoStartIds: [...end].filter((id) => !start.has(id)), attribution, otherQuaMarkers: [...otherQuaMarkers] };
}

const roots = {
  workbuddy: join(homedir(), '.workbuddy', 'logs'),
  'workbuddy-intl': join(homedir(), '.workbuddy-ai', 'logs'),
};

const scan = {};
const mtimesBefore = new Map();
for (const [source, root] of Object.entries(roots)) {
  scan[source] = scanRoot(root);
  for (const f of walkLogs(root)) mtimesBefore.set(f, statSync(f).mtimeMs);
}

// ---- temp ingestion of both sources ----
const liveHome = mkdtempSync(join(tmpdir(), 'lens-verify-m26-'));
const liveDb = join(liveHome, 'lens.db');
const env = { LENS_HOME: liveHome };
cli(['init', '--json', '--db', liveDb], env);
const ingests = {};
for (const source of Object.keys(roots)) {
  ingests[source] = cli(['ingest', '--source', source, '--json', '--db', liveDb], env);
}

// M26-1: three unique-id counts match the independent recount.
const countProblems = [];
for (const source of Object.keys(roots)) {
  const totals = ingests[source].runs[0].coverage?.totals;
  const s = scan[source];
  if (!totals || totals.enqueueUniqueIds !== s.enqueue.size || totals.startUniqueIds !== s.start.size || totals.endUniqueIds !== s.end.size) {
    countProblems.push({ source, lens: totals ? { e: totals.enqueueUniqueIds, s: totals.startUniqueIds, e2: totals.endUniqueIds } : null, independent: { e: s.enqueue.size, s: s.start.size, e2: s.end.size } });
  }
}
check('M26-1 enqueue/start/end unique counts match independent recount', countProblems.length === 0, {
  counts: Object.fromEntries(Object.entries(scan).map(([k, v]) => [k, { enqueue: v.enqueue.size, start: v.start.size, end: v.end.size }])), countProblems,
});

// M26-2: enqueue is a superset denominator (start ⊆ enqueue, end ⊆ enqueue).
const subsetProblems = [];
for (const [source, s] of Object.entries(scan)) {
  const startOut = [...s.start].filter((id) => !s.enqueue.has(id));
  const endOut = [...s.end].filter((id) => !s.enqueue.has(id));
  if (startOut.length || endOut.length) subsetProblems.push({ source, startOut: startOut.slice(0, 5), endOut: endOut.slice(0, 5) });
}
check('M26-2 enqueue is the superset denominator (start/end ⊆ enqueue)', subsetProblems.length === 0, { subsetProblems });

// M26-3: missing-end attribution matches independent pid/window evidence.
const attrProblems = [];
for (const source of Object.keys(roots)) {
  const totals = ingests[source].runs[0].coverage?.totals;
  const s = scan[source];
  const lensAttr = totals?.missingEndAttribution ?? {};
  for (const key of ['processRestart', 'windowEdge', 'noEndSamePid']) {
    const lens = [...(lensAttr[key] ?? [])].sort();
    const ind = [...s.attribution[key]].sort();
    if (JSON.stringify(lens) !== JSON.stringify(ind)) attrProblems.push({ source, key, lens: lens.slice(0, 5), independent: ind.slice(0, 5) });
  }
  const lensMissing = [...(totals?.missingEndIds ?? [])].sort();
  const indMissing = [...s.missingEndIds].sort();
  if (JSON.stringify(lensMissing) !== JSON.stringify(indMissing)) attrProblems.push({ source, key: 'missingEndIds', lens: lensMissing.slice(0, 5), independent: indMissing.slice(0, 5) });
}
check('M26-3 missing-end attribution matches independent evidence', attrProblems.length === 0, {
  attribution: Object.fromEntries(Object.entries(scan).map(([k, v]) => [k, { missing: v.missingEndIds.length, processRestart: v.attribution.processRestart.length, windowEdge: v.attribution.windowEdge.length, noEndSamePid: v.attribution.noEndSamePid.length }])), attrProblems,
});

// M26-4: reconcile report carries the persisted coverage snapshot.
const reconcile = cli(['report', 'reconcile', '--range', 'all', '--json', '--db', liveDb], env);
const db = new DatabaseSync(liveDb, { readOnly: true });
const snapshotProblems = [];
for (const source of Object.keys(roots)) {
  const row = db.prepare('SELECT coverage_json FROM source_state WHERE source = ?').get(source);
  const persisted = row?.coverage_json ? JSON.parse(row.coverage_json) : null;
  const reported = (reconcile.coverage ?? []).find((c) => c.source === source);
  if (!persisted || !reported || JSON.stringify(reported.totals) !== JSON.stringify(persisted.totals)) {
    snapshotProblems.push({ source, persisted: Boolean(persisted), reported: Boolean(reported) });
  }
}
check('M26-4 reconcile reports the persisted coverage snapshot', snapshotProblems.length === 0 && (reconcile.coverage ?? []).length >= 2, { sources: (reconcile.coverage ?? []).map((c) => c.source), snapshotProblems });

// M26-5: ends without start are still covered by the enqueue denominator.
const endNoStartProblems = [];
for (const [source, s] of Object.entries(scan)) {
  const uncovered = s.endNoStartIds.filter((id) => !s.enqueue.has(id));
  const totals = ingests[source].runs[0].coverage?.totals;
  if (uncovered.length || JSON.stringify([...(totals?.endNoStartIds ?? [])].sort()) !== JSON.stringify([...s.endNoStartIds].sort())) {
    endNoStartProblems.push({ source, uncovered, lens: totals?.endNoStartIds, independent: s.endNoStartIds });
  }
}
check('M26-5 endNoStart ids reported and covered by enqueue', endNoStartProblems.length === 0, {
  endNoStart: Object.fromEntries(Object.entries(scan).map(([k, v]) => [k, v.endNoStartIds.length])), endNoStartProblems,
});
db.close();

// M26-6: source logs untouched.
let mtimeChanged = 0;
for (const [f, before] of mtimesBefore) {
  try { if (statSync(f).mtimeMs !== before) mtimeChanged += 1; } catch { mtimeChanged += 1; }
}
check('M26-6 source log mtimes unchanged (read-only investigation)', mtimeChanged === 0 && mtimesBefore.size > 0, { files: mtimesBefore.size, changed: mtimeChanged });

// M26-7: rerun idempotent, totals stable.
const reruns = {};
for (const source of Object.keys(roots)) {
  reruns[source] = cli(['ingest', '--source', source, '--json', '--db', liveDb], env);
}
const stable = Object.keys(roots).every((source) => {
  const a = ingests[source].runs[0].coverage.totals;
  const b = reruns[source].runs[0].coverage.totals;
  return reruns[source].totals.rowsNew === 0 && JSON.stringify(a) === JSON.stringify(b);
});
check('M26-7 second ingest idempotent with stable totals', stable, { rowsNew: Object.fromEntries(Object.entries(reruns).map(([s, r]) => [s, r.totals.rowsNew])) });

// M26-8: no earlier request-level marker exists — conclusion freeze evidence.
const otherMarkers = Object.fromEntries(Object.entries(scan).map(([k, v]) => [k, v.otherQuaMarkers]));
const noEarlier = Object.values(otherMarkers).every((list) => list.length === 0);
check('M26-8 no other qua marker carries message_id (enqueue is the earliest baseline)', noEarlier, {
  otherQuaMarkersWithMessageId: otherMarkers,
  conclusion: 'qua.enqueue 即本地可得最早请求级基准；start/end 均为其子集；缺 end 归因＝进程重启（同文件后续 pid 变化）/ 窗口边缘（文件末条 qua）/ 轮转丢失',
});

const failed = results.filter((r) => !r.pass);
process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, results }, null, 2)}\n`);
process.exit(failed.length === 0 ? 0 : 1);