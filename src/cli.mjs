#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { databasePath, ensureDatabaseFile, loadConfig, saveAlertsConfig } from './config.mjs';
import {
  CURRENT_SCHEMA_VERSION,
  closeDatabase,
  listIndexes,
  listTables,
  openDatabase,
  schemaVersion,
} from './db/index.mjs';
import { resolveAdapters, listAdapters, getAdapter } from './adapters/index.mjs';
import { deleteEventsByRawRefPrefix, insertEvents, purgeRebuildEvents, upsertProject, upsertSession } from './store/events.mjs';
import { upsertCalibration } from './store/calibration.mjs';
import { RingBuffer } from './realtime/ring-buffer.mjs';
import { createCollector } from './realtime/collector.mjs';
import { createRealtimeServer } from './realtime/server.mjs';
import { buildQuery, buildReport, buildDigest, buildExportMeta } from './report/engine.mjs';
import { ALERT_DEFAULTS, alertThresholds } from './alerts/rules.mjs';
import { listAlerts } from './store/alerts.mjs';
import { loadSourceState, recentIngestRuns, recordIngestRun, saveSourceState } from './store/state.mjs';
import { DEFAULT_KEEP, listBackups, parseRetention, runBackup } from './store/backup.mjs';

const COMMANDS = ['init', 'ingest', 'query', 'report', 'digest', 'alerts', 'status', 'serve', 'backup', 'help'];

function parseArgs(argv) {
  const [command = 'help', ...rest] = argv;
  const flags = {};
  const positional = [];

  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = rest[index + 1];
      if (next === undefined || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        index += 1;
      }
    } else {
      positional.push(token);
    }
  }

  return { command, flags, positional };
}

function flagString(flags, key) {
  return typeof flags[key] === 'string' ? flags[key] : null;
}

function output(data, flags) {
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    return;
  }
  printText(data);
}

function printText(data, indent = 0) {
  const pad = ' '.repeat(indent);
  if (Array.isArray(data)) {
    if (data.length === 0) console.log(`${pad}(empty)`);
    for (const item of data) printText(item, indent);
    return;
  }
  if (data && typeof data === 'object') {
    for (const [key, value] of Object.entries(data)) {
      if (value && typeof value === 'object') {
        console.log(`${pad}${key}:`);
        printText(value, indent + 2);
      } else {
        console.log(`${pad}${key}: ${value ?? ''}`);
      }
    }
    return;
  }
  console.log(`${pad}${data ?? ''}`);
}

function withDatabase(flags, fn) {
  const config = loadConfig(flagString(flags, 'config'));
  const dbPath = ensureDatabaseFile(config, flagString(flags, 'db'));
  const db = openDatabase(dbPath);
  try {
    return fn(db, config, dbPath);
  } finally {
    closeDatabase(db);
  }
}

function deriveDimensions(db, events) {
  const sessions = new Map();
  const projects = new Map();

  for (const event of events) {
    const ts = event?.ts_utc ?? event?.ts ?? null;
    if (event?.session_id) {
      sessions.set(`${event.source}:${event.session_id}`, {
        source: event.source,
        session_id: event.session_id,
        project_key: event.project_key ?? null,
        project_path: event.project_path ?? null,
        agent_role: event.agent_role ?? null,
        started_at: ts,
        updated_at: ts,
      });
    }
    if (event?.project_key) {
      projects.set(event.project_key, {
        key: event.project_key,
        path: event.project_path ?? null,
        display_name: event.project_path ?? null,
      });
    }
  }

  for (const session of sessions.values()) upsertSession(db, session);
  for (const project of projects.values()) upsertProject(db, project);
}

function commandInit(flags) {
  return withDatabase(flags, (db, config, dbPath) => {
    output(
      {
        ok: true,
        dbPath,
        timezone: config.timezone,
        schemaVersion: schemaVersion(db),
        targetSchemaVersion: CURRENT_SCHEMA_VERSION,
        tables: listTables(db),
        indexes: listIndexes(db),
      },
      flags,
    );
  });
}

async function commandIngest(flags) {
  const config = loadConfig(flagString(flags, 'config'));
  const dbPath = ensureDatabaseFile(config, flagString(flags, 'db'));
  const db = openDatabase(dbPath);
  const only = flagString(flags, 'source');
  const targets = resolveAdapters(config, { only, includeDisabled: Boolean(only) });
  const runs = [];

  for (const { adapter, config: sourceConfig } of targets) {
    const startedAt = new Date().toISOString();
    const run = {
      source: adapter.id,
      startedAt,
      finishedAt: null,
      filesScanned: 0,
      bytesRead: 0,
      rowsNew: 0,
      rowsDup: 0,
      rowsBad: 0,
      rowsRemoved: 0,
      rotatedFiles: [],
      rebuild: false,
      calibrationWritten: 0,
      coverage: null,
      error: null,
    };
    const previous = loadSourceState(db, adapter.id);
    const sourceCfg = { ...sourceConfig, timezone: config.timezone };

    try {
      const discovery = await adapter.discover(sourceCfg);
      if (discovery?.available === false) {
        run.error = discovery.reason ?? 'source unavailable';
        saveSourceState(db, adapter.id, { cursor: previous?.cursor ?? null, error: run.error });
        continue;
      }
      const result = await adapter.readIncremental(previous?.cursor ?? {}, sourceCfg, discovery);

      const events = (result?.events ?? [])
        .map((raw) => adapter.normalize(raw, sourceCfg))
        .filter(Boolean);

      let inserted;
      if (result?.rebuild) {
        db.exec('BEGIN');
        try {
          const removed = purgeRebuildEvents(db, adapter.id, result?.scannedFiles);
          inserted = insertEvents(db, events, { timezone: config.timezone, transaction: false });
          db.exec('COMMIT');
          run.rowsRemoved += removed;
          run.rebuild = true;
        } catch (error) {
          if (db.isTransaction) db.exec('ROLLBACK');
          throw error;
        }
      } else {
        for (const relPath of result?.rotatedFiles ?? []) {
          run.rowsRemoved += deleteEventsByRawRefPrefix(db, adapter.id, `${relPath}:`);
        }
        inserted = insertEvents(db, events, { timezone: config.timezone });
      }
      run.rowsNew = inserted.inserted;
      run.rowsDup = inserted.duplicates;
      run.rowsBad = inserted.bad.length + Number(result?.badLines ?? 0);
      run.filesScanned = Number(result?.filesScanned ?? 0);
      run.bytesRead = Number(result?.bytesRead ?? 0);
      run.coverage = result?.coverage ?? null;
      run.rotatedFiles = result?.rotatedFiles ?? [];
      if (result?.calibration) {
        run.calibrationWritten = upsertCalibration(db, result.calibration, { version: `${adapter.id}-m13` });
      }

      deriveDimensions(db, events);
      saveSourceState(db, adapter.id, { cursor: result?.cursor ?? previous?.cursor ?? null, coverage: result?.coverage ?? null });
    } catch (error) {
      run.error = String(error?.message ?? error);
      saveSourceState(db, adapter.id, { cursor: previous?.cursor ?? null, error });
    } finally {
      run.finishedAt = new Date().toISOString();
      recordIngestRun(db, run);
      runs.push(run);
    }
  }

  closeDatabase(db);

  const totals = runs.reduce(
    (acc, run) => ({
      rowsNew: acc.rowsNew + run.rowsNew,
      rowsDup: acc.rowsDup + run.rowsDup,
      rowsBad: acc.rowsBad + run.rowsBad,
    }),
    { rowsNew: 0, rowsDup: 0, rowsBad: 0 },
  );

  const summary = {
    ok: runs.every((run) => !run.error),
    dbPath,
    registeredAdapters: listAdapters(),
    targets: runs.map((run) => run.source),
    totals,
    runs,
  };

  output(summary, flags);
  if (!summary.ok) process.exitCode = 1;
  return summary;
}

function commandQuery(flags) {
  return withDatabase(flags, (db, config) => {
    output(buildQuery(db, { flags, config }), flags);
  });
}

function mdTable(rows, columns) {
  if (!rows.length) return '(empty)\n';
  const header = `| ${columns.join(' | ')} |`;
  const sep = `| ${columns.map(() => '---').join(' | ')} |`;
  const body = rows.map((row) => `| ${columns.map((c) => String(row[c] ?? '')).join(' | ')} |`).join('\n');
  return `${header}\n${sep}\n${body}\n`;
}

function csvCell(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

// One flattening rule for every kind: nested stat objects (latency summarize)
// become prefix_sub columns; the status matrix spreads bySource into bare
// source columns, matching the md export.
function csvRows(data) {
  if (data.kind === 'status') {
    const sources = data.sources ?? [];
    return (data.rows ?? []).map((row) => ({
      status: row.status,
      semantics: row.semantics,
      total: row.total,
      truncated: row.truncated,
      ...Object.fromEntries(sources.map((source) => [source, row.bySource?.[source] ?? 0])),
    }));
  }
  return (data.rows ?? data.perSource ?? []).map((row) => {
    const flat = {};
    for (const [key, value] of Object.entries(row)) {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        for (const [sub, subValue] of Object.entries(value)) flat[`${key}_${sub}`] = subValue;
      } else {
        flat[key] = value;
      }
    }
    return flat;
  });
}

function serializeCsv(data) {
  const rows = csvRows(data);
  const columns = [];
  for (const row of rows) for (const key of Object.keys(row)) if (!columns.includes(key)) columns.push(key);
  const lines = [columns.map(csvCell).join(',')];
  for (const row of rows) lines.push(columns.map((column) => csvCell(row[column])).join(','));
  return `${lines.join('\n')}\n`;
}

function watermarkComments(meta) {
  const w = meta.window;
  return [
    `# lens export kind=${meta.kind} generated=${meta.generatedAt} window=${w.label} since=${w.since ?? ''} until=${w.until ?? ''} dataThrough=${meta.dataThrough ?? ''} schema=${meta.schemaVersion}`,
    `# caliber recorded=${meta.quality.recorded} estimated=${meta.quality.estimated} mixed=${meta.quality.mixed} estimatedRatio=${meta.estimatedRatio ?? ''}`,
    `# note ${meta.note}`,
  ].join('\n');
}

function watermarkQuote(meta) {
  const w = meta.window;
  const span = w.since || w.until ? `（${w.since ?? '…'} → ${w.until ?? '…'}）` : '';
  return `> lens export · generated=${meta.generatedAt} · window=${w.label}${span} · dataThrough=${meta.dataThrough ?? '—'} · schema=${meta.schemaVersion}\n> caliber：recorded ${meta.quality.recorded} / estimated ${meta.quality.estimated} / mixed ${meta.quality.mixed} · estimatedRatio=${meta.estimatedRatio ?? '—'} · ${meta.note}`;
}

function renderReportMd(data) {
  if (data.kind === 'status') {
    const columns = ['status', 'semantics', 'total', 'truncated', ...(data.sources ?? [])];
    const rows = (data.rows ?? []).map((row) => ({
      ...row,
      ...Object.fromEntries((data.sources ?? []).map((source) => [source, row.bySource?.[source] ?? 0])),
    }));
    return `# report ${data.kind}\n\n${mdTable(rows, columns)}`;
  }
  const rows = data.rows ?? data.perSource ?? [];
  const columns = rows.length ? Object.keys(rows[0]) : [];
  return `# report ${data.kind}\n\n${mdTable(rows, columns)}`;
}

function writeExport(text, outPath) {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, text, 'utf8');
  return resolve(outPath);
}

function outputReport(data, flags, db, config) {
  const out = flagString(flags, 'out');
  if (out) {
    const format = flagString(flags, 'format') ?? (out.toLowerCase().endsWith('.csv') ? 'csv' : 'md');
    const meta = buildExportMeta(db, { kind: data.kind, flags, config });
    const text = format === 'csv'
      ? `${watermarkComments(meta)}\n${serializeCsv(data)}`
      : renderReportMd(data).replace('\n\n', `\n\n${watermarkQuote(meta)}\n\n`);
    const path = writeExport(text, out);
    const rows = format === 'csv' ? csvRows(data) : (data.rows ?? data.perSource ?? []);
    output({ ok: true, path, format, rows: rows.length, watermark: meta }, flags);
    return;
  }
  if (flagString(flags, 'format') === 'md') {
    process.stdout.write(renderReportMd(data));
    return;
  }
  output(data, flags);
}

function commandReport(flags, positional) {
  const kind = flagString(flags, 'kind') ?? positional[0] ?? 'source';
  return withDatabase(flags, (db, config) => {
    outputReport(buildReport(db, { kind, flags, config }), flags, db, config);
  });
}

function renderDigestMd(digest) {
  const sourceRows = digest.perSource.map((r) => ({
    source: r.source, requests: r.requests, input_tokens: r.input_tokens, output_tokens: r.output_tokens,
    total_tokens: r.total_tokens, credits: r.credits, estimated_ratio: r.estimated_ratio,
  }));
  const projectRows = digest.topProjects.map((r) => ({
    project_key: r.project_key, display_name: r.display_name, requests: r.requests, total_tokens: r.total_tokens, sources: r.sources,
  }));
  return [
    `# lens digest · ${digest.period.label}`,
    '',
    watermarkQuote(digest.watermark),
    '',
    '## 按编辑器',
    '',
    mdTable(sourceRows, ['source', 'requests', 'input_tokens', 'output_tokens', 'total_tokens', 'credits', 'estimated_ratio']),
    '## Top 项目',
    '',
    mdTable(projectRows, ['project_key', 'display_name', 'requests', 'total_tokens', 'sources']),
    '## 汇总',
    '',
    `请求 ${digest.summary.totalRequests} · 估算占比 ${digest.summary.estimatedRatio ?? '—'} · ${digest.summary.note}`,
    '',
  ].join('\n');
}

function commandDigest(flags) {
  return withDatabase(flags, (db, config) => {
    const digest = buildDigest(db, { flags, config });
    const out = flagString(flags, 'out');
    if (out) {
      const path = writeExport(renderDigestMd(digest), out);
      output({ ok: true, path, format: 'md', period: digest.period, watermark: digest.watermark }, flags);
      return;
    }
    if (flags.json) {
      output(digest, flags);
      return;
    }
    process.stdout.write(renderDigestMd(digest));
  });
}

const ALERT_NUMERIC_KEYS = new Set(['requestTokens', 'ttftMs', 'errorRate', 'errorRateWindow', 'errorRateMinSample', 'cooldownMinutes']);

function commandAlerts(flags, positional) {
  const sub = positional[0] ?? 'list';
  return withDatabase(flags, (db, config) => {
    if (sub === 'mute') {
      const value = positional[1];
      if (value !== 'on' && value !== 'off') throw new Error('alerts mute expects on|off');
      const muted = value === 'on';
      config.alerts = { ...(config.alerts ?? {}), muted };
      const path = saveAlertsConfig(flagString(flags, 'config'), { muted });
      output({ ok: true, muted, configPath: path }, flags);
      return;
    }
    if (sub === 'set') {
      const key = positional[1];
      const value = Number(positional[2]);
      if (!Number.isFinite(value) || value < 0) throw new Error(`invalid threshold value: ${positional[2]}`);
      let patch;
      if (key?.startsWith('dailyTokenBudget.')) {
        const source = key.slice('dailyTokenBudget.'.length);
        if (!getAdapter(source)) throw new Error(`unknown source: ${source}`);
        patch = { dailyTokenBudget: { [source]: value } };
      } else if (ALERT_NUMERIC_KEYS.has(key)) {
        if (key === 'errorRate' && value > 1) throw new Error('errorRate must be within 0..1');
        if (key !== 'errorRate' && key !== 'cooldownMinutes' && value === 0) throw new Error(`${key} must be positive`);
        patch = { [key]: value };
      } else {
        throw new Error(`unknown threshold key: ${key}`);
      }
      config.alerts = { ...(config.alerts ?? {}), ...patch };
      if (patch.dailyTokenBudget) {
        config.alerts.dailyTokenBudget = { ...(config.alerts.dailyTokenBudget ?? {}), ...patch.dailyTokenBudget };
      }
      const path = saveAlertsConfig(flagString(flags, 'config'), patch);
      output({ ok: true, key, value, configPath: path, thresholds: alertThresholds(config) }, flags);
      return;
    }
    const alerts = listAlerts(db, {
      kind: flagString(flags, 'kind'),
      limit: Number(flagString(flags, 'limit') ?? 100),
      since: flagString(flags, 'since'),
    });
    output({ muted: config.alerts?.muted === true, thresholds: alertThresholds(config), defaults: ALERT_DEFAULTS, alerts }, flags);
  });
}

function commandStatus(flags) {
  return withDatabase(flags, (db, config, dbPath) => {
    const totals = db.prepare('SELECT COUNT(*) AS events FROM usage_event').get();
    const bySource = db
      .prepare(
        `SELECT source, COUNT(*) AS requests, COALESCE(SUM(total_tokens), 0) AS total_tokens
         FROM usage_event GROUP BY source ORDER BY requests DESC`,
      )
      .all();

    output(
      {
        dbPath,
        timezone: config.timezone,
        schemaVersion: schemaVersion(db),
        targetSchemaVersion: CURRENT_SCHEMA_VERSION,
        tableCount: listTables(db).length,
        registeredAdapters: listAdapters(),
        events: totals.events,
        bySource,
        sourceStates: db.prepare('SELECT * FROM source_state ORDER BY source').all(),
        recentIngestRuns: recentIngestRuns(db, { limit: 5 }),
      },
      flags,
    );
  });
}

async function commandServe(flags) {
  const config = loadConfig(flagString(flags, 'config'));
  const dbPath = ensureDatabaseFile(config, flagString(flags, 'db'));
  const port = Number(flagString(flags, 'port') ?? config.realtime?.port ?? 8787);
  const ring = new RingBuffer(Number(flagString(flags, 'buffer') ?? 500));
  // The collector's broadcast closure resolves `server` lazily; ticks only run
  // after collector.start(), which happens after the server is assigned.
  let server;
  const collector = createCollector({
    config,
    dbPath,
    ring,
    onEvents: (item) => server.broadcast(item),
    onAlert: (item) => server.broadcastAlert(item),
    only: flagString(flags, 'source'),
    activeIntervalMs: Number(flagString(flags, 'interval') ?? 1000),
    idleIntervalMs: Number(flagString(flags, 'idle-interval') ?? 5000),
  });
  server = createRealtimeServer({ dbPath, config, ring, port, collector, configPath: flagString(flags, 'config') });
  const actualPort = await server.listen();
  collector.start();
  output({ ok: true, port: actualPort, dbPath, endpoints: ['/events', '/snapshot', '/health', '/api/report', '/api/query', '/api/dimensions', '/api/collectors', '/api/perf'] }, flags);
  const shutdown = () => {
    collector.stop();
    server.close().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

function commandBackup(flags) {
  const config = loadConfig(flagString(flags, 'config'));
  const dbPath = databasePath(config, flagString(flags, 'db'));
  const backupsDir = flagString(flags, 'dir') ?? join(config.dataDir, 'backups');

  if (flags.list) {
    output({ ok: true, dir: backupsDir, backups: listBackups({ backupsDir }) }, flags);
    return;
  }

  let keep = DEFAULT_KEEP;
  if (flagString(flags, 'keep') !== null) {
    const parsed = parseRetention(flags.keep);
    if (parsed === null) throw new Error(`invalid --keep value: ${flags.keep} (expected N or Nd)`);
    keep = parsed;
  }

  const result = runBackup({ dbPath, backupsDir, keep });
  output({
    ok: true,
    path: result.path,
    bytes: result.bytes,
    rows: result.rows,
    integrity: result.integrity,
    kept: result.kept,
    keptLimit: keep,
    prunedCount: result.pruned.length,
    pruned: result.pruned,
    dir: result.dir,
  }, flags);
  if (!flags.json) {
    console.log(`backup written: ${result.path}`);
    console.log(`rows: ${result.rows} · ${(result.bytes / 1048576).toFixed(1)} MB · integrity: ${result.integrity} · kept ${result.kept}/${keep}`);
  }
}

function commandHelp() {
  console.log(`lens — cross-agent usage collector

Commands:
  init                         create or migrate the local database
  ingest [--source id]         run enabled adapters and write events
  query [filters]              aggregate usage events
  report <kind>                grouped report (hourly|daily|weekly|monthly|source|model|project|session|agent|heatmap|composition|reconcile|latency|status); --out <path> exports csv/md with caliber + snapshot watermark
  digest                       weekly digest (requests/tokens/credits/top projects); --week YYYY-MM-DD picks the ISO week (default: current); --out <path> writes md
  alerts [list|mute|set]       alert history + thresholds; mute on|off; set <key> <value> (requestTokens/ttftMs/errorRate/errorRateWindow/errorRateMinSample/cooldownMinutes/dailyTokenBudget.<source>)
  status                       schema, adapters, event counts, ingest history
  serve [--port N]             resident collector + local HTTP/SSE realtime layer
  backup [--keep N] [--list]    consistent snapshot (VACUUM INTO) + retention

Common flags:
  --json                       machine-readable output
  --db PATH                    override database path
  --config PATH                override config file
  --range today|7d|30d|all     time range (local timezone)
  --since DATE --until DATE    custom range
  --source|--model|--project|--session|--agent|--status   filters
  --quality|--timing-quality   filter by token/timing caliber
  --format md                  Markdown table output for report
  --rows --limit N             include event rows in query output
`);
}

async function main() {
  const { command, flags, positional } = parseArgs(process.argv.slice(2));

  switch (command) {
    case 'init':
      commandInit(flags);
      break;
    case 'ingest':
      await commandIngest(flags);
      break;
    case 'query':
      commandQuery(flags);
      break;
    case 'report':
      commandReport(flags, positional);
      break;
    case 'digest':
      commandDigest(flags);
      break;
    case 'alerts':
      commandAlerts(flags, positional);
      break;
    case 'status':
      commandStatus(flags);
      break;
    case 'serve':
      await commandServe(flags);
      break;
    case 'backup':
      commandBackup(flags);
      break;
    case 'help':
    case '--help':
    case '-h':
      commandHelp();
      break;
    default:
      console.error(`unknown command: ${command}`);
      commandHelp();
      process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error?.stack ?? String(error));
  process.exitCode = 1;
});

export { databasePath };
