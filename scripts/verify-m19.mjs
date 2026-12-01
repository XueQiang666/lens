#!/usr/bin/env node
// M19 acceptance: csv/md export with caliber + snapshot watermark, and the
// weekly digest. Counts are recomputed with independent read-only SQL; the
// CSV round-trip uses an independent RFC4180 parser. Exports land in a temp
// directory; the live database is only read.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { CLI_PATH } from './script-paths.mjs';
const liveDbPath = join(process.env.LENS_HOME || join(homedir(), '.lens'), 'lens.db');
const configPath = join(process.env.LENS_HOME || join(homedir(), '.lens'), 'lens.config.json');
const results = [];

function check(name, pass, evidence) {
  results.push({ name, pass: Boolean(pass), evidence });
}
function cli(args, db = liveDb) {
  const out = spawnSync(process.execPath, [CLI_PATH, ...args, '--db', db], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (out.status !== 0) throw new Error(out.stderr || out.stdout);
  return out.stdout;
}
const cliJson = (args, db) => JSON.parse(cli([...args, '--json'], db));

// Independent RFC4180 single-line parser.
function parseCsvLine(line) {
  const cells = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i += 1; } else quoted = false;
      } else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { cells.push(cur); cur = ''; }
    else cur += ch;
  }
  cells.push(cur);
  return cells;
}

// Current ISO week in Asia/Shanghai, computed independently of the engine.
const todayLocal = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const [ty, tm, td] = todayLocal.split('-').map(Number);
const monday = new Date(Date.UTC(ty, tm - 1, td));
monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
const weekStart = monday.toISOString().slice(0, 10);
const sunday = new Date(monday.getTime() + 6 * 86400000).toISOString().slice(0, 10);

const tmp = mkdtempSync(join(tmpdir(), 'lens-m19-'));
const liveDb = join(tmp, 'snapshot.db');
let sourceToCopy = liveDbPath;
// Live data changes while the collector runs, so it is opt-in for forensic
// audits. CI and release verification use a deterministic fixture (D168).
if (process.env.LENS_LIVE_VERIFY !== '1' || !existsSync(liveDbPath)) {
  // CI/new machine: build an isolated fixture instead of failing on a missing
  // personal database. The real ~/.lens db is still preferred when present.
  sourceToCopy = join(tmp, 'fixture.db');
  const env = { ...process.env, LENS_HOME: join(tmp, 'fixture-home') };
  for (const args of [['init', '--json', '--db', sourceToCopy], ['ingest', '--source', 'fixture', '--json', '--db', sourceToCopy]]) {
    const out = spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: 'utf8', env });
    if (out.status !== 0) throw new Error(out.stderr || out.stdout);
  }
}
const snapshotSource = new DatabaseSync(sourceToCopy, { readOnly: true });
snapshotSource.prepare('VACUUM INTO ?').run(liveDb);
snapshotSource.close();
const configMtimeBefore = existsSync(configPath) ? statSync(configPath).mtimeMs : null;
const db = new DatabaseSync(liveDb, { readOnly: true });
const sourceSql = db.prepare(`SELECT source, SUM(requests) requests, SUM(total_tokens) total_tokens FROM (
  SELECT source, COUNT(*) requests, COALESCE(SUM(total_tokens), 0) total_tokens FROM usage_event GROUP BY source
  UNION ALL
  SELECT source, 0 requests, 0 total_tokens FROM credit_event WHERE source NOT IN (SELECT source FROM usage_event) GROUP BY source
  UNION ALL
  SELECT source, 0 requests, 0 total_tokens FROM activity_session WHERE source NOT IN (SELECT source FROM usage_event) GROUP BY source
) GROUP BY source`).all();
const statusCount = db.prepare("SELECT COUNT(DISTINCT COALESCE(status, 'unknown')) c FROM usage_event").get().c;
const weekSql = db.prepare(`SELECT source, COUNT(*) requests,
  COALESCE(SUM(input_tokens), 0) input_tokens,
  COALESCE(SUM(output_tokens), 0) output_tokens,
  COALESCE(SUM(total_tokens), 0) total_tokens,
  COALESCE(SUM(credits), 0) + COALESCE((SELECT SUM(credits) FROM credit_event WHERE source=usage_event.source AND ts_local_day >= ? AND ts_local_day <= ?), 0) credits
  FROM usage_event WHERE ts_local_day >= ? AND ts_local_day <= ? GROUP BY source`).all(weekStart, sunday, weekStart, sunday);
const weekTotal = db.prepare('SELECT COUNT(*) c FROM usage_event WHERE ts_local_day >= ? AND ts_local_day <= ?').get(weekStart, sunday).c;
const usageThrough = db.prepare('SELECT MAX(ts_utc) m FROM usage_event WHERE ts_local_day >= ? AND ts_local_day <= ?').get(weekStart, sunday).m;
const creditThrough = db.prepare('SELECT MAX(ts_utc) m FROM credit_event WHERE ts_local_day >= ? AND ts_local_day <= ?').get(weekStart, sunday).m;
const weekThrough = [usageThrough, creditThrough].filter(Boolean).sort().at(-1) ?? null;
const schemaSql = db.prepare('SELECT MAX(version) v FROM schema_version').get().v;
db.close();

try {
  // M19-1: csv export carries the watermark header and the right row count.
  const csvPath = join(tmp, 'source.csv');
  const ack = cliJson(['report', 'source', '--out', csvPath]);
  const csvText = readFileSync(csvPath, 'utf8');
  const csvLines = csvText.split('\n');
  const body = csvLines.filter((l) => l && !l.startsWith('#'));
  check('M19-1 csv export has watermark comments and one row per source', ack.ok && ack.format === 'csv'
    && csvLines[0].startsWith('# lens export') && csvLines[0].includes('generated=') && csvLines[0].includes(`schema=${schemaSql}`) && csvLines[0].includes('dataThrough=')
    && csvLines[1].startsWith('# caliber') && csvLines[1].includes('estimatedRatio=')
    && body.length - 1 === sourceSql.length, {
    rows: body.length - 1, sqlSources: sourceSql.length, header: csvLines[0].slice(0, 120),
  });

  // M19-2: csv cell values equal independent SQL.
  const header = parseCsvLine(body[0]);
  const reqIdx = header.indexOf('requests');
  const tokIdx = header.indexOf('total_tokens');
  const srcIdx = header.indexOf('source');
  const csvBySource = Object.fromEntries(body.slice(1).map((l) => { const c = parseCsvLine(l); return [c[srcIdx], c]; }));
  const valueMismatches = sourceSql.filter((r) => {
    const c = csvBySource[r.source];
    return !c || Number(c[reqIdx]) !== r.requests || Number(c[tokIdx]) !== r.total_tokens;
  }).map((r) => r.source);
  check('M19-2 csv requests/total_tokens match independent SQL per source', valueMismatches.length === 0 && Object.keys(csvBySource).length === sourceSql.length, {
    sources: Object.keys(csvBySource).length, mismatches: valueMismatches,
  });

  // M19-3: md export carries the watermark block and flattened status columns.
  const mdPath = join(tmp, 'status.md');
  cliJson(['report', 'status', '--out', mdPath]);
  const mdText = readFileSync(mdPath, 'utf8');
  const mdStatusRows = mdText.split('\n').filter((line) => line.startsWith('| ')
    && !line.startsWith('| status |') && !line.startsWith('| ---')).length;
  check('M19-3 md export has watermark block, semantics and flattened source columns', mdText.includes('# report status') && mdText.includes('> lens export')
    && mdText.includes('generated=') && mdText.includes('| semantics |')
    && mdStatusRows === statusCount, {
    watermark: mdText.includes('> lens export'), statusRows: mdStatusRows, sqlStatuses: statusCount,
  });

  // M19-4: commas/quotes/CJK survive the csv round-trip (temp fixture db).
  const escapeDb = join(tmp, 'escape.db');
  cli(['init'], escapeDb);
  cli(['ingest', '--source', 'fixture'], escapeDb);
  const tricky = 'a,"b" c，中文';
  const edb = new DatabaseSync(escapeDb);
  edb.prepare('UPDATE usage_event SET model_display = ? WHERE event_id = ?').run(tricky, 'fixture-0');
  edb.close();
  const escapeCsv = join(tmp, 'model.csv');
  cliJson(['report', 'model', '--out', escapeCsv], escapeDb);
  const escapeBody = readFileSync(escapeCsv, 'utf8').split('\n').filter((l) => l && !l.startsWith('#'));
  const escapeRows = escapeBody.slice(1).map(parseCsvLine);
  check('M19-4 csv escaping round-trips commas, quotes and CJK', escapeRows.some((cells) => cells.includes(tricky)), { tricky, matched: escapeRows.some((cells) => cells.includes(tricky)) });

  // M19-5: digest perSource equals independent SQL for the ISO week.
  const digest = cliJson(['digest', '--week', weekStart]);
  const digestBySource = Object.fromEntries(digest.perSource.map((r) => [r.source, r]));
  const weekMismatches = weekSql.filter((r) => {
    const d = digestBySource[r.source];
    return !d || d.requests !== r.requests || d.input_tokens !== r.input_tokens || d.output_tokens !== r.output_tokens || d.total_tokens !== r.total_tokens || d.credits !== r.credits;
  }).map((r) => r.source);
  check('M19-5 digest perSource matches independent week-window SQL', digest.period.start === weekStart && digest.period.end === sunday
    && weekMismatches.length === 0 && digest.perSource.length === weekSql.length && digest.summary.totalRequests === weekTotal, {
    period: digest.period, sources: digest.perSource.length, sqlSources: weekSql.length, total: digest.summary.totalRequests, sqlTotal: weekTotal, mismatches: weekMismatches,
  });

  // M19-6: top projects agree with the project report over the same window.
  const projectReport = cliJson(['report', 'project', '--since', weekStart, '--until', sunday, '--limit', '5']);
  const sameProjects = JSON.stringify(digest.topProjects) === JSON.stringify(projectReport.rows);
  const projectRequests = digest.topProjects.reduce((a, r) => a + r.requests, 0);
  check('M19-6 digest topProjects equal the project report for the same window', sameProjects && digest.topProjects.length <= 5 && projectRequests <= weekTotal, {
    topProjects: digest.topProjects.length, identical: sameProjects, projectRequests, weekTotal,
  });

  // M19-7: watermark facts are true (dataThrough / schema / generatedAt) and md digest carries them.
  const digestMdPath = join(tmp, 'digest.md');
  cliJson(['digest', '--week', weekStart, '--out', digestMdPath]);
  const digestMd = readFileSync(digestMdPath, 'utf8');
  const generatedDrift = Math.abs(Date.parse(digest.watermark.generatedAt) - Date.now());
  check('M19-7 watermark dataThrough/schema match SQL and digest md carries period + watermark', digest.watermark.dataThrough === weekThrough
    && Number(digest.watermark.schemaVersion) === Number(schemaSql) && generatedDrift < 60_000
    && digestMd.includes(`# lens digest · ${weekStart} ~ ${sunday}`) && digestMd.includes('> lens export') && digestMd.includes('Top 项目'), {
    dataThrough: digest.watermark.dataThrough, sqlThrough: weekThrough, schema: digest.watermark.schemaVersion, generatedDriftMs: generatedDrift,
    mdHeading: digestMd.includes(`# lens digest · ${weekStart} ~ ${sunday}`), mdWatermark: digestMd.includes('> lens export'), mdTop: digestMd.includes('Top 项目'),
  });

  // M19-8: no scheduling side effects; rerun deterministic; config untouched.
  const rerun = cliJson(['digest', '--week', weekStart]);
  const deterministic = JSON.stringify(rerun.perSource) === JSON.stringify(digest.perSource) && JSON.stringify(rerun.topProjects) === JSON.stringify(digest.topProjects);
  const configMtimeAfter = existsSync(configPath) ? statSync(configPath).mtimeMs : null;
  check('M19-8 digest is deterministic and leaves config/scheduling untouched', deterministic && configMtimeBefore === configMtimeAfter, {
    deterministic, configBefore: configMtimeBefore, configAfter: configMtimeAfter,
  });
} finally {
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

const failed = results.filter((r) => !r.pass);
process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, results }, null, 2)}\n`);
process.exit(failed.length === 0 ? 0 : 1);