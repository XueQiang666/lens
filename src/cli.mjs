#!/usr/bin/env node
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
import { deleteEventsByRawRefPrefix, insertEvents, upsertProject, upsertSession } from './store/events.mjs';
import { upsertCalibration } from './store/calibration.mjs';
import { RingBuffer } from './realtime/ring-buffer.mjs';
import { createCollector } from './realtime/collector.mjs';
import { createRealtimeServer } from './realtime/server.mjs';
import { summarize, ratio, weekStart, monthKey } from './report/stats.mjs';
import { loadSourceState, recentIngestRuns, recordIngestRun, saveSourceState } from './store/state.mjs';
import { parseRange } from './time.mjs';

const COMMANDS = ['init', 'ingest', 'query', 'report', 'status', 'serve', 'help'];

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

function buildFilters(flags, config) {
  const where = [];
  const params = [];

  const source = flagString(flags, 'source');
  if (source) {
    where.push('source = ?');
    params.push(source);
  }

  const model = flagString(flags, 'model');
  if (model) {
    where.push('(model_display = ? OR model_raw = ?)');
    params.push(model, model);
  }

  const project = flagString(flags, 'project');
  if (project) {
    where.push('project_key = ?');
    params.push(project);
  }

  const session = flagString(flags, 'session');
  if (session) {
    where.push('session_id = ?');
    params.push(session);
  }

  const agent = flagString(flags, 'agent');
  if (agent) {
    where.push('agent_role = ?');
    params.push(agent);
  }

  const status = flagString(flags, 'status');
  if (status) {
    where.push('status = ?');
    params.push(status);
  }

  const quality = flagString(flags, 'quality');
  if (quality) {
    where.push('token_quality = ?');
    params.push(quality);
  }

  const timingQuality = flagString(flags, 'timing-quality');
  if (timingQuality) {
    where.push('timing_quality = ?');
    params.push(timingQuality);
  }

  const range = parseRange({
    range: flagString(flags, 'range') ?? 'all',
    since: flagString(flags, 'since'),
    until: flagString(flags, 'until'),
    timezone: config.timezone,
  });

  if (range.since) {
    where.push('ts_utc >= ?');
    params.push(range.since);
  }
  if (range.until) {
    where.push('ts_utc <= ?');
    params.push(range.until);
  }

  return { clause: where.length ? `WHERE ${where.join(' AND ')}` : '', params, range };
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
      const result = await adapter.readIncremental(previous?.cursor ?? {}, sourceCfg, discovery);

      if (result?.rebuild) {
        run.rowsRemoved += db.prepare('DELETE FROM usage_event WHERE source = ?').run(adapter.id).changes;
        run.rebuild = true;
      } else {
        for (const relPath of result?.rotatedFiles ?? []) {
          run.rowsRemoved += deleteEventsByRawRefPrefix(db, adapter.id, `${relPath}:`);
        }
      }

      const events = (result?.events ?? [])
        .map((raw) => adapter.normalize(raw, sourceCfg))
        .filter(Boolean);

      const inserted = insertEvents(db, events, { timezone: config.timezone });
      run.rowsNew = inserted.inserted;
      run.rowsDup = inserted.duplicates;
      run.rowsBad = inserted.bad.length + Number(result?.badLines ?? 0);
      run.filesScanned = Number(result?.filesScanned ?? 0);
      run.bytesRead = Number(result?.bytesRead ?? 0);
      run.coverage = result?.coverage ?? null;
      run.rotatedFiles = result?.rotatedFiles ?? [];
      if (result?.calibration) {
        run.calibrationWritten = upsertCalibration(db, result.calibration, { version: `${adapter.id}-m3` });
      }

      deriveDimensions(db, events);
      saveSourceState(db, adapter.id, { cursor: result?.cursor ?? previous?.cursor ?? null });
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
    const { clause, params, range } = buildFilters(flags, config);
    const aggregate = db
      .prepare(
        `SELECT
           COUNT(*) AS requests,
           COALESCE(SUM(input_tokens), 0) AS input_tokens,
           COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
           COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
           COALESCE(SUM(output_tokens), 0) AS output_tokens,
           COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
           COALESCE(SUM(total_tokens), 0) AS total_tokens,
           COALESCE(SUM(credits), 0) AS credits,
           AVG(ttft_ms) AS avg_ttft_ms,
           AVG(duration_ms) AS avg_duration_ms,
           AVG(output_tps) AS avg_output_tps
         FROM usage_event ${clause}`,
      )
      .get(...params);

    let rows = null;
    if (flags.rows) {
      const limit = Number(flagString(flags, 'limit') ?? 20);
      rows = db
        .prepare(`SELECT * FROM usage_event ${clause} ORDER BY ts_utc DESC LIMIT ?`)
        .all(...params, limit);
    }

    output({ range, aggregate, rows }, flags);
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
    const { clause, params, range } = buildFilters(flags, config);

    if (kind === 'reconcile') {
      const perSource = db
        .prepare(
          `SELECT source,
                  COUNT(*) AS requests,
                  COALESCE(SUM(input_tokens), 0) AS input_tokens,
                  COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
                  COALESCE(SUM(output_tokens), 0) AS output_tokens,
                  COALESCE(SUM(total_tokens), 0) AS total_tokens,
                  COALESCE(SUM(credits), 0) AS credits,
                  MIN(ts_utc) AS first_ts,
                  MAX(ts_utc) AS last_ts
           FROM usage_event ${clause}
           GROUP BY source
           ORDER BY requests DESC`,
        )
        .all(...params);
      const quality = db
        .prepare(
          `SELECT source, token_quality, timing_quality, COUNT(*) AS requests
           FROM usage_event ${clause}
           GROUP BY source, token_quality, timing_quality`,
        )
        .all(...params);
      outputReport(
        {
          kind,
          range,
          perSource,
          quality,
          recentIngestRuns: recentIngestRuns(db, { limit: 5 }),
          sourceStates: db.prepare('SELECT * FROM source_state ORDER BY source').all(),
        },
        flags,
      );
      return;
    }

    if (kind === 'latency') {
      const events = db
        .prepare(`SELECT source, ttft_ms, output_tps, duration_ms, status, cache_read_tokens, input_tokens, token_quality FROM usage_event ${clause}`)
        .all(...params);
      const bySource = new Map();
      for (const row of events) {
        const g = bySource.get(row.source) ?? { source: row.source, ttft: [], tps: [], duration: [], requests: 0, errors: 0, cacheRead: 0, input: 0, estimated: 0 };
        g.requests += 1;
        g.ttft.push(row.ttft_ms);
        g.tps.push(row.output_tps);
        g.duration.push(row.duration_ms);
        if (row.status === 'error') g.errors += 1;
        g.cacheRead += row.cache_read_tokens ?? 0;
        g.input += row.input_tokens ?? 0;
        if (row.token_quality === 'estimated') g.estimated += 1;
        bySource.set(row.source, g);
      }
      const rows = [...bySource.values()]
        .map((g) => ({
          source: g.source,
          requests: g.requests,
          ttft: summarize(g.ttft),
          output_tps: summarize(g.tps),
          duration: summarize(g.duration),
          cache_hit_rate: ratio(g.cacheRead, g.input),
          error_rate: ratio(g.errors, g.requests),
          estimated_ratio: ratio(g.estimated, g.requests),
        }))
        .sort((a, b) => b.requests - a.requests);
      outputReport({ kind, range, rows }, flags);
      return;
    }

    if (kind === 'weekly' || kind === 'monthly') {
      const daily = db
        .prepare(
          `SELECT ts_local_day,
                  COUNT(*) AS requests,
                  COALESCE(SUM(input_tokens), 0) AS input_tokens,
                  COALESCE(SUM(output_tokens), 0) AS output_tokens,
                  COALESCE(SUM(total_tokens), 0) AS total_tokens,
                  COALESCE(SUM(credits), 0) AS credits
           FROM usage_event ${clause}
           GROUP BY ts_local_day`,
        )
        .all(...params);
      const buckets = new Map();
      for (const day of daily) {
        if (!day.ts_local_day) continue;
        const key = kind === 'weekly' ? weekStart(day.ts_local_day) : monthKey(day.ts_local_day);
        const b = buckets.get(key) ?? { period: key, requests: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, credits: 0 };
        b.requests += day.requests;
        b.input_tokens += day.input_tokens;
        b.output_tokens += day.output_tokens;
        b.total_tokens += day.total_tokens;
        b.credits += day.credits;
        buckets.set(key, b);
      }
      const rows = [...buckets.values()].sort((a, b) => a.period.localeCompare(b.period));
      outputReport({ kind, range, rows }, flags);
      return;
    }

    const groupBy = {
      daily: 'ts_local_day',
      source: 'source',
      model: 'model_display, model_raw',
      project: 'project_key',
      session: 'source, session_id',
      agent: 'agent_role',
    }[kind];

    if (!groupBy) throw new Error(`unknown report kind: ${kind}`);

    const limit = Number(flagString(flags, 'limit') ?? 50);
    const rows = db
      .prepare(
        `SELECT ${groupBy},
                COUNT(*) AS requests,
                COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens,
                COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
                COALESCE(SUM(total_tokens), 0) AS total_tokens,
                COALESCE(SUM(credits), 0) AS credits,
                AVG(ttft_ms) AS avg_ttft_ms,
                AVG(duration_ms) AS avg_duration_ms,
                AVG(output_tps) AS avg_output_tps
         FROM usage_event ${clause}
         GROUP BY ${groupBy}
         ORDER BY total_tokens DESC
         LIMIT ?`,
      )
      .all(...params, limit);

    let summary = null;
    if (kind === 'source') {
      const qualityBySource = db
        .prepare(`SELECT source, token_quality, COUNT(*) AS c FROM usage_event ${clause} GROUP BY source, token_quality`)
        .all(...params);
      for (const row of rows) {
        const est = qualityBySource.filter((q) => q.source === row.source && q.token_quality === 'estimated').reduce((a, q) => a + q.c, 0);
        row.estimated_ratio = ratio(est, row.requests);
      }
      const totalRequests = rows.reduce((a, r) => a + r.requests, 0);
      const estimatedRequests = qualityBySource.filter((q) => q.token_quality === 'estimated').reduce((a, q) => a + q.c, 0);
      summary = {
        totalRequests,
        estimatedRequests,
        estimatedRatio: ratio(estimatedRequests, totalRequests),
        crossSourceTokenSum: null,
        note: '跨源 token 不直接加总；估算占比见 estimatedRatio',
      };
    }

    outputReport({ kind, range, rows, summary }, flags);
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
  const server = createRealtimeServer({ dbPath, config, ring, port });
  const collector = createCollector({
    config,
    dbPath,
    ring,
    onEvents: (item) => server.broadcast(item),
    only: flagString(flags, 'source'),
    activeIntervalMs: Number(flagString(flags, 'interval') ?? 1000),
    idleIntervalMs: Number(flagString(flags, 'idle-interval') ?? 5000),
  });
  const actualPort = await server.listen();
  collector.start();
  output({ ok: true, port: actualPort, dbPath, endpoints: ['/events', '/snapshot', '/health'] }, flags);
  const shutdown = () => {
    collector.stop();
    server.close().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

function commandHelp() {
  console.log(`lens — cross-agent usage collector

Commands:
  init                         create or migrate the local database
  ingest [--source id]         run enabled adapters and write events
  query [filters]              aggregate usage events
  report <kind>                grouped report (daily|weekly|monthly|source|model|project|session|agent|reconcile|latency)
  status                       schema, adapters, event counts, ingest history
  serve [--port N]             resident collector + local HTTP/SSE realtime layer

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
