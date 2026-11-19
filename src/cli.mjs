#!/usr/bin/env node
import { join } from 'node:path';

import { databasePath, ensureDatabaseFile, loadConfig } from './config.mjs';
import {
  CURRENT_SCHEMA_VERSION,
  closeDatabase,
  listIndexes,
  listTables,
  openDatabase,
  schemaVersion,
} from './db/index.mjs';
import { resolveAdapters, listAdapters } from './adapters/index.mjs';
import { deleteEventsByRawRefPrefix, insertEvents, purgeRebuildEvents, upsertProject, upsertSession } from './store/events.mjs';
import { upsertCalibration } from './store/calibration.mjs';
import { RingBuffer } from './realtime/ring-buffer.mjs';
import { createCollector } from './realtime/collector.mjs';
import { createRealtimeServer } from './realtime/server.mjs';
import { buildQuery, buildReport } from './report/engine.mjs';
import { loadSourceState, recentIngestRuns, recordIngestRun, saveSourceState } from './store/state.mjs';
import { DEFAULT_KEEP, listBackups, parseRetention, runBackup } from './store/backup.mjs';

const COMMANDS = ['init', 'ingest', 'query', 'report', 'status', 'serve', 'backup', 'help'];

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

function outputReport(data, flags) {
  if (flagString(flags, 'format') === 'md') {
    if (data.kind === 'status') {
      const columns = ['status', 'semantics', 'total', 'truncated', ...(data.sources ?? [])];
      const rows = (data.rows ?? []).map((row) => ({
        ...row,
        ...Object.fromEntries((data.sources ?? []).map((source) => [source, row.bySource?.[source] ?? 0])),
      }));
      process.stdout.write(`# report ${data.kind}\n\n${mdTable(rows, columns)}`);
      return;
    }
    const rows = data.rows ?? data.perSource ?? [];
    const columns = rows.length ? Object.keys(rows[0]) : [];
    process.stdout.write(`# report ${data.kind}\n\n${mdTable(rows, columns)}`);
    return;
  }
  output(data, flags);
}

function commandReport(flags, positional) {
  const kind = flagString(flags, 'kind') ?? positional[0] ?? 'source';
  return withDatabase(flags, (db, config) => {
    outputReport(buildReport(db, { kind, flags, config }), flags);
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
  report <kind>                grouped report (hourly|daily|weekly|monthly|source|model|project|session|agent|heatmap|composition|reconcile|latency|status)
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
