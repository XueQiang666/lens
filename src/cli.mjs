#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { userInfo } from 'node:os';

const PACKAGE_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

import { databasePath, ensureDatabaseFile, loadConfig, resolveDeviceId, saveAlertsConfig, saveBackupConfig } from './config.mjs';
import {
  CURRENT_SCHEMA_VERSION,
  closeDatabase,
  listIndexes,
  listTables,
  openDatabase,
  schemaVersion,
} from './db/index.mjs';
import { resolveAdapters, listAdapters, getAdapter } from './adapters/index.mjs';
import { defaultMiaoshouDbDir } from './adapters/miaoshou.mjs';
import { defaultDoubaoWorkSessionsDir } from './adapters/doubaowork.mjs';
import { defaultQoderCreditsDbPath } from './adapters/qoder-credits.mjs';
import { ingestSource } from './store/ingest.mjs';
import { RingBuffer, DEFAULT_RING_CAPACITY, MAX_RING_CAPACITY } from './realtime/ring-buffer.mjs';
import { createCollector, MIN_POLL_INTERVAL_MS, MAX_POLL_INTERVAL_MS } from './realtime/collector.mjs';
import { createRecapCollector } from './realtime/recap-collector.mjs';
import { createRealtimeServer } from './realtime/server.mjs';
import { createDataVersion, createResultCache } from './realtime/cache.mjs';
import { createSnapshotState } from './realtime/snapshot-state.mjs';
import { buildQuery, buildReport, buildDigest, buildExportMeta } from './report/engine.mjs';
import { buildProjectAudit } from './report/project-archive.mjs';
import { queryCreditLedgerAll, buildCreditExportMeta } from './credits/ledger.mjs';
import { ALERT_DEFAULTS, alertThresholds, assertAlertWindow } from './alerts/rules.mjs';
import { listAlerts } from './store/alerts.mjs';
import { recentIngestRuns, pruneIngestRuns } from './store/state.mjs';
import { BACKUP_PATTERN, DEFAULT_KEEP, listBackups, parseRetention, runBackup } from './store/backup.mjs';
import { restoreBackup } from './store/restore.mjs';
import { exportShard, importShard } from './store/shard.mjs';
import { resolvePassphrase, sealFile, unsealFile } from './store/offsite.mjs';
import { createGitRunner, ensureStagingRepo, normalizeSyncInterval, parseSyncInterval, pullOffsite, pushOffsite, resolveOffsiteSettings, statusOffsite, syncShards } from './store/offsite-sync.mjs';
import { DEFAULT_CATALOG_PATH, loadCatalog } from './pricing/catalog.mjs';
import { latestPriceSummary, seedCatalog, upsertPriceRow } from './pricing/store.mjs';
import { RECAP_DEFAULT_DAYS, extractSessions } from './recap/extract.mjs';
import { aggregateProjects, attachUsage, rankFiles, summarize, summarizeSources } from './recap/aggregate.mjs';
import { renderRecapMd } from './recap/render.mjs';
import { DEFAULT_OLLAMA_URL, DEFAULT_RECAP_MODEL, buildPolishMessages, buildPolishPrompt, polish, resolveLlmDestination } from './recap/llm.mjs';
import { collectRecap } from './recap/store.mjs';
import { queryRecap, assertRecapDays } from './recap/query.mjs';
import { listTodoAudit, transitionRecapTodo } from './recap/todo-state.mjs';
import { resolveConfigPath } from './config.mjs';
import { createBackupWorker } from './store/backup-worker.mjs';
import { createUsageMcpHandler, closeAllMcpSessions } from './mcp/usage.mjs';
import { runUsageMcpStdio } from './mcp/stdio.mjs';
import { createBootToken } from './realtime/http-auth.mjs';
import { acquireFileMutex } from './store/file-mutex.mjs';
import { clearServeAuth, writeServeAuth } from './realtime/auth-token.mjs';
import { createAccountService } from './accounts/service.mjs';
import { createCredentialStore } from './accounts/credential-store.mjs';
import { CliUsageError, parseArgs } from './cli-args.mjs';

// Flag parsing and the per-command flag surface live in cli-args.mjs; command
// execution and help are generated from the registry below.

function flagString(flags, key) {
  return typeof flags[key] === 'string' ? flags[key] : null;
}

// D52: numeric flags used to be bare `Number()` calls. `--interval abc` became
// NaN and reached setTimeout, which Node silently downgrades to 1 ms while
// printing TimeoutNaNWarning — a 1000x CPU regression on a resident service.
// `--buffer abc` became RingBuffer(NaN) whose `length > NaN` is always false, so
// the ring never evicted and grew without bound. Both now go through one parser:
// unparseable falls back to the default, out-of-range clamps to the boundary,
// and either way the operator gets one line on stderr instead of silence.
// Bounds come from the modules that own them (collector/ring-buffer), never from
// copies here, so the CLI path and the live setIntervals path cannot drift.
//
// `strict: true` is for values that must not be silently substituted — a port is
// an address, not a preference: clamping 99999 to 65535 would bind a port the
// operator never asked for, so out-of-range fails the command instead.
function numberFlag(flags, key, { min, max, fallback, strict = false, label = `--${key}` } = {}) {
  const raw = flags[key];
  if (raw === undefined || raw === null) return fallback;
  const value = Number(raw);
  if (typeof raw === 'boolean' || raw === '' || !Number.isFinite(value)) {
    if (strict) throw new Error(`${label} expects a number, got ${JSON.stringify(raw)}`);
    console.error(`note: ${label} expects a number, got ${JSON.stringify(raw)}; using ${fallback}.`);
    return fallback;
  }
  const truncated = Math.trunc(value);
  if (truncated < min || truncated > max) {
    if (strict) throw new Error(`${label} ${truncated} is outside ${min}..${max}`);
    const clamped = Math.min(Math.max(truncated, min), max);
    console.error(`note: ${label} ${truncated} is outside ${min}..${max}; using ${clamped}.`);
    return clamped;
  }
  return truncated;
}

// Config-file values need the same clamps but no flag note: a bad value in
// lens.config.json should degrade quietly to the default, not nag every start.
function numberFromConfig(value, fallback, { min, max }) {
  const number = Number(value);
  if (value === undefined || value === null || !Number.isFinite(number)) return fallback;
  return Math.min(Math.max(Math.trunc(number), min), max);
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
        priceSeed: seedPricesIfEmpty(db, flags),
      },
      flags,
    );
  });
}

// A fresh database gets the bundled catalog once, so the cost view works out of
// the box. Existing rows are never overwritten here — re-pricing is an explicit
// `lens price seed` / `lens price set`.
function seedPricesIfEmpty(db, flags) {
  if (flags['no-price-seed']) return { seeded: false, reason: 'skipped by --no-price-seed' };
  const existing = db.prepare('SELECT COUNT(*) AS c FROM model_price').get().c;
  if (existing > 0) return { seeded: false, reason: `model_price already has ${existing} rows` };
  try {
    const file = flagString(flags, 'price-catalog') ?? DEFAULT_CATALOG_PATH;
    const catalog = loadCatalog(file);
    return { seeded: true, file: String(file), ...seedCatalog(db, catalog) };
  } catch (error) {
    return { seeded: false, error: String(error?.message ?? error) };
  }
}

function commandPrice(flags, positional) {
  const sub = positional[0] ?? 'list';
  return withDatabase(flags, (db) => {
    if (sub === 'seed') {
      const file = flagString(flags, 'file') ?? DEFAULT_CATALOG_PATH;
      const catalog = loadCatalog(file);
      output({ ok: true, file: String(file), ...seedCatalog(db, catalog) }, flags);
      return;
    }
    if (sub === 'set') {
      const modelKey = positional[1];
      if (!modelKey) throw new Error('price set expects a model_key: lens price set <model_key> --input 2 --output 8 --version 2026.09.24');
      const numeric = (key) => {
        const raw = flagString(flags, key);
        if (raw === null) return null;
        const value = Number(raw);
        if (!Number.isFinite(value) || value < 0) throw new Error(`invalid --${key}: ${raw}`);
        return value;
      };
      const inputPrice = numeric('input');
      const outputPrice = numeric('output');
      if (inputPrice === null || outputPrice === null) throw new Error('price set requires --input and --output (price per 1M tokens)');
      const version = flagString(flags, 'version');
      if (!version) throw new Error('price set requires --version so every amount stays traceable to a price list');
      const confidence = flagString(flags, 'confidence') ?? 'official';
      if (!['official', 'assumed'].includes(confidence)) throw new Error('--confidence must be official|assumed');
      const aliases = flagString(flags, 'aliases');
      const source = (flagString(flags, 'source') ?? '').trim().toLowerCase();
      const provider = (flagString(flags, 'provider') ?? '').trim().toLowerCase();
      const action = upsertPriceRow(db, {
        modelKey,
        source,
        provider,
        isManual: true,
        currency: flagString(flags, 'currency') ?? 'CNY',
        unit: flagString(flags, 'unit') ?? '1M tokens',
        input: inputPrice,
        output: outputPrice,
        cacheRead: numeric('cache-read'),
        cacheWrite: numeric('cache-write'),
        reasoning: numeric('reasoning'),
        peakRuleJson: null,
        version,
        sourceUrl: flagString(flags, 'source-url') ?? null,
        fetchedAt: flagString(flags, 'fetched-at') ?? new Date().toISOString(),
        confidence,
        note: flagString(flags, 'note') ?? null,
        aliasesJson: aliases ? JSON.stringify(aliases.split(',').map((alias) => alias.trim()).filter(Boolean)) : null,
      });
      output({ ok: true, action, modelKey, source, provider, isManual: true, version, input: inputPrice, output: outputPrice, currency: flagString(flags, 'currency') ?? 'CNY' }, flags);
      return;
    }
    const prices = latestPriceSummary(db);
    const versions = [...new Set(prices.map((p) => p.version))];
    const currencies = [...new Set(prices.map((p) => p.currency).filter(Boolean))].sort();
    const units = [...new Set(prices.map((p) => p.unit).filter(Boolean))].sort();
    output(
      {
        count: prices.length,
        currency: currencies.length === 1 ? currencies[0] : null,
        currencies,
        unit: units.length === 1 ? units[0] : null,
        units,
        versions,
        note: prices.length ? '每模型×渠道取有效价目版本；手动价优先于自动价目；amount = 单价 × token 用量（单位见每行 unit）' : 'model_price 为空：先运行 lens price seed 载入内置价目表',
        prices,
      },
      flags,
    );
  });
}

async function commandIngest(flags) {
  const config = loadConfig(flagString(flags, 'config'));
  if (flags.rebuild && flagString(flags, 'source') !== 'raccoon') throw new Error('--rebuild currently requires --source raccoon');
  const dbPath = ensureDatabaseFile(config, flagString(flags, 'db'));
  const db = openDatabase(dbPath);
  const runs = [];
  try {
    const only = flagString(flags, 'source');
    const targets = resolveAdapters(config, { only, includeDisabled: Boolean(only) });
    for (const { adapter, config: sourceConfig } of targets) {
      const { run } = await ingestSource(db, adapter, sourceConfig, {
        timezone: config.timezone,
        forceRebuild: Boolean(flags.rebuild),
        dbPath,
        hooks: { declaredSources: config.declaredSources },
      });
      runs.push(run);
    }
    pruneIngestRuns(db);
  } finally {
    closeDatabase(db);
  }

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
  const header = `| ${columns.map(escapeMd).join(' | ')} |`;
  const sep = `| ${columns.map(() => '---').join(' | ')} |`;
  const body = rows.map((row) => `| ${columns.map((c) => escapeMd(String(row[c] ?? ''))).join(' | ')} |`).join('\n');
  return `${header}\n${sep}\n${body}\n`;
}

function csvCell(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  const safe = typeof value === 'string' && /^\s*[=+\-@]/.test(text) ? `'${text}` : text;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function flatReportRow(row) {
  const flat = {};
  for (const [key, value] of Object.entries(row)) {
    if (key === 'credits_by_unit') flat[key] = formatCreditUnits(value);
    else if (Array.isArray(value)) flat[key] = value.join('|');
    else if (value && typeof value === 'object') {
      for (const [sub, subValue] of Object.entries(value)) {
        if (subValue && typeof subValue === 'object') continue;
        flat[`${key}_${sub}`] = subValue;
      }
    } else flat[key] = value;
  }
  return flat;
}

// One flattening rule for every kind: nested stat objects (latency summarize)
// become prefix_sub columns; the status matrix spreads bySource into bare
// source columns, matching the md export.
function csvRows(data) {
  if (data.kind === 'matrix') {
    // Project x source spreads into bare source columns (like the status
    // matrix): requests / tokens / amount per editor, so the CSV stays a flat
    // rectangle instead of a nested object per cell.
    const sources = data.sources ?? [];
    return (data.rows ?? []).map((row) => {
      const flat = {
        project_key: row.project_key,
        display_name: row.display_name,
        unassigned: row.unassigned,
        requests: row.requests,
        total_tokens: row.total_tokens,
        estimated_amount: row.estimated_amount,
        credits: row.credits,
        credits_by_unit: formatCreditUnits(row.credits_by_unit),
        unpriced_tokens: row.unpriced_tokens,
      };
      for (const source of sources) {
        const cell = row.by_source?.[source];
        flat[`${source}_requests`] = cell?.requests ?? 0;
        flat[`${source}_tokens`] = cell?.total_tokens ?? 0;
        flat[`${source}_amount`] = cell?.estimated_amount ?? 0;
      }
      return flat;
    });
  }
  if (data.kind === 'billing') {
    return [
      ...(data.months ?? []).map(({ month, ...row }) => ({ period_type: 'month', period: month, ...row })),
      ...(data.years ?? []).map(({ year, ...row }) => ({ period_type: 'year', period: year, ...row })),
    ].map(flatReportRow);
  }
  if (data.kind === 'cost') {
    return (data.rows ?? []).map(flatReportRow);
  }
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
    `# lens export kind=${meta.kind} generated=${meta.generatedAt} window=${w.label} since=${w.since ?? ''} until=${w.until ?? ''} dataThrough=${meta.dataThrough ?? ''} schema=${meta.schemaVersion}${meta.filters ? ` filters=${meta.filters}` : ''}`,
    `# caliber recorded=${meta.quality.recorded} estimated=${meta.quality.estimated} mixed=${meta.quality.mixed} estimatedRatio=${meta.estimatedRatio ?? ''}${meta.incompleteRatio === undefined ? '' : ` incompleteRatio=${meta.incompleteRatio}`}`,
    `# note ${meta.note}`,
  ].join('\n');
}

function watermarkQuote(meta) {
  const w = meta.window;
  const span = w.since || w.until ? `（${w.since ?? '…'} → ${w.until ?? '…'}）` : '';
  return `> lens export · generated=${meta.generatedAt} · window=${w.label}${span} · dataThrough=${meta.dataThrough ?? '—'} · schema=${meta.schemaVersion}${meta.filters ? ` · filters=${meta.filters}` : ''}\n> caliber：recorded ${meta.quality.recorded} / estimated ${meta.quality.estimated} / mixed ${meta.quality.mixed} · estimatedRatio=${meta.estimatedRatio ?? '—'}${meta.incompleteRatio === undefined ? '' : ` · incompleteRatio=${meta.incompleteRatio}`} · ${meta.note}`;
}

function formatMoney(value, currency, amounts = {}) {
  if (value != null) return `${value}${currency ? ` ${currency}` : ''}`;
  const parts = Object.entries(amounts).map(([code, amount]) => `${amount} ${code}`);
  return parts.length ? parts.join(' / ') : '—';
}

function escapeMd(value) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/[\\`*_{}[\]()#+\-.!|<>]/g, '\\$&');
}

function formatCreditUnits(byUnit = {}) {
  const parts = Object.entries(byUnit ?? {});
  return parts.length ? parts.map(([unit, amount]) => `${unit} ${amount}`).join(' | ') : '';
}

function formatCredits(value, byUnit = {}) {
  const parts = Object.entries(byUnit ?? {});
  if (parts.length) return parts.map(([unit, amount]) => `${unit} ${amount}`).join(' / ');
  return value === null || value === undefined ? '—' : String(value);
}

function renderReportMd(data) {
  // D64: the summary flag says "some row guessed"; only the row marker says
  // which. One formatter keeps CLI, matrix, cost and billing wording identical.
  const calendarCell = (covered) => (covered === null || covered === undefined ? '' : covered ? '已覆盖' : '未覆盖（估）');
  const calendarNote = (s) => {
    const versions = (s.peakCalendarVersions ?? []).join(', ') || '无';
    if (s.peakCalendarCovered === null || s.peakCalendarCovered === undefined) return `> 峰谷日历 ${versions}（无峰谷价目，不适用）`;
    const uncovered = s.peakCalendarUncoveredRows;
    const suffix = s.peakCalendarCovered
      ? ''
      : `（未覆盖全部日期${typeof uncovered === 'number' && uncovered > 0 ? `，${uncovered} 行按平价估算` : ''}）`;
    return `> 峰谷日历 ${versions}${suffix}`;
  };
  if (data.kind === 'matrix') {
    const s = data.summary;
    const sources = data.sources ?? [];
    const rows = (data.rows ?? []).map((row) => {
      const flat = { project: row.display_name + (row.unassigned ? '（未归属）' : '') };
      for (const source of sources) {
        const cell = row.by_source?.[source];
        flat[source] = cell && cell.total_tokens ? `${cell.total_tokens} (${cell.requests})` : '';
      }
      flat.total_tokens = row.total_tokens;
      flat.estimated_amount = formatMoney(row.estimated_amount, row.currencies?.length === 1 ? row.currencies[0] : null, row.estimated_amounts_by_currency);
      flat.peak_calendar = calendarCell(row.peak_calendar_covered);
      flat.credits = formatCredits(row.credits, row.credits_by_unit);
      flat.unpriced_tokens = row.unpriced_tokens;
      return flat;
    });
    const lines = [
      '# report matrix',
      '',
      `> 项目 × 来源 · 项目 ${s.projects} · 请求 ${s.totalRequests} · 估算金额 ${formatMoney(s.estimatedAmount, s.currency, s.estimatedAmountsByCurrency)}（official ${formatMoney(s.officialAmount, s.currency, s.officialAmountsByCurrency)} / assumed ${formatMoney(s.assumedAmount, s.currency, s.assumedAmountsByCurrency)}）· 真实积分 ${formatCredits(s.credits, s.creditsByUnit)}（不折算金额）`,
      `> 价格版本 ${s.priceVersions.join(', ') || '—'} · 抓取 ${s.priceFetchedAt ?? '—'} · 币种 ${(s.currencies ?? []).join('/') || '—'} · 未定价模型 ${s.unpricedModels}`,
      calendarNote(s),
      `> ${s.note}`,
      '',
      '## 项目 × 来源（总 token，括号内为请求数）',
      '',
      mdTable(rows, ['project', ...sources, 'total_tokens', 'estimated_amount', 'peak_calendar', 'credits', 'unpriced_tokens']),
    ];
    if ((s.unpricedModelNames ?? []).length) {
      lines.push('## 未定价模型', '', s.unpricedModelNames.join(' / '), '');
    }
    return lines.join('\n');
  }
  if (data.kind === 'cost') {
    const s = data.summary;
    const rows = (data.rows ?? []).map((row) => ({
      model: row.model,
      sources: row.sources.join('|'),
      requests: row.requests,
      input_tokens: row.input_tokens,
      cache_read_tokens: row.cache_read_tokens,
      output_tokens: row.output_tokens,
      credits: formatCredits(row.credits, row.credits_by_unit),
      estimated_amount: row.priced ? `${formatMoney(row.estimated_amount, row.currencies?.length === 1 ? row.currencies[0] : null, row.estimated_amounts_by_currency)}${row.partial ? '（部分定价）' : ''}` : '',
      peak_calendar: calendarCell(row.peak_calendar_covered),
      currency: (row.currencies ?? []).join('|'),
      price_version: row.price?.version ?? '',
      confidence: row.price?.confidence ?? '未定价',
    }));
    const unpriced = (data.unpriced ?? []).map((row) => ({
      model: row.model,
      requests: row.requests,
      total_tokens: row.total_tokens,
      sources: row.sources.join('|'),
    }));
    const lines = [
      `# report cost`,
      '',
      `> 估算金额合计 ${formatMoney(s.estimatedAmount, s.currency, s.estimatedAmountsByCurrency)}（official ${formatMoney(s.officialAmount, s.currency, s.officialAmountsByCurrency)} / assumed ${formatMoney(s.assumedAmount, s.currency, s.assumedAmountsByCurrency)}）· 真实积分 ${formatCredits(s.realCredits, s.creditsByUnit)}（不折算金额）`,
      `> 价格版本 ${s.priceVersions.join(', ') || '—'} · 抓取 ${s.priceFetchedAt ?? '—'} · 币种 ${s.currencies.join('/') || '—'} · 未定价模型 ${s.unpricedModels}`,
      `> 价格来源 ${s.priceSources.join(' ; ') || '—'}`,
      calendarNote(s),
      `> ${s.note}`,
      '',
      '## 按模型',
      '',
      mdTable(rows, ['model', 'sources', 'requests', 'input_tokens', 'cache_read_tokens', 'output_tokens', 'credits', 'estimated_amount', 'peak_calendar', 'currency', 'price_version', 'confidence']),
    ];
    if (unpriced.length) {
      lines.push('## 未定价模型', '', mdTable(unpriced, ['model', 'requests', 'total_tokens', 'sources']));
    }
    return lines.join('\n');
  }
  if (data.kind === 'billing') {
    const s = data.summary;
    const p = data.projection;
    const monthRows = (data.months ?? []).map((row) => ({
      month: row.month + (row.partial ? '（进行中）' : ''),
      requests: row.requests,
      total_tokens: row.total_tokens,
      estimated_amount: formatMoney(row.estimated_amount, row.currency, row.estimated_amounts_by_currency),
      official_amount: formatMoney(row.official_amount, row.currency, row.official_amounts_by_currency),
      assumed_amount: formatMoney(row.assumed_amount, row.currency, row.assumed_amounts_by_currency),
      credits: formatCredits(row.credits, row.credits_by_unit),
      peak_calendar: calendarCell(row.peak_calendar_covered),
      priced_token_ratio: row.priced_token_ratio == null ? '' : (row.priced_token_ratio * 100).toFixed(1) + '%',
    }));
    const yearRows = (data.years ?? []).map((row) => ({
      year: row.year,
      requests: row.requests,
      total_tokens: row.total_tokens,
      estimated_amount: formatMoney(row.estimated_amount, row.currency, row.estimated_amounts_by_currency),
      credits: formatCredits(row.credits, row.credits_by_unit),
      peak_calendar: calendarCell(row.peak_calendar_covered),
      priced_token_ratio: row.priced_token_ratio == null ? '' : (row.priced_token_ratio * 100).toFixed(1) + '%',
    }));
    const lines = [
      `# report billing`,
      '',
      `> 预测本月 ${formatMoney(p.projected, p.currency, p.projectedAmountsByCurrency)}（按当月节奏）· 按上月节奏 ${formatMoney(p.projectedByLastMonth, p.currency, p.projectedByLastMonthAmountsByCurrency)} · 本月至今 ${formatMoney(p.monthToDate, p.currency, p.monthToDateAmountsByCurrency)} · 上月同期 ${formatMoney(p.lastMonthSamePeriod, p.currency, p.lastMonthSamePeriodAmountsByCurrency)} · 环比 ${p.momRatio == null ? '—' : (p.momRatio >= 0 ? '+' : '') + (p.momRatio * 100).toFixed(1) + '%'}`,
      `> ${s.note}`,
      calendarNote(s),
      `> ${p.note}`,
      '',
      '## 月度账单',
      '',
      mdTable(monthRows, ['month', 'requests', 'total_tokens', 'estimated_amount', 'official_amount', 'assumed_amount', 'credits', 'peak_calendar', 'priced_token_ratio']),
      '',
      '## 年度账单',
      '',
      mdTable(yearRows, ['year', 'requests', 'total_tokens', 'estimated_amount', 'credits', 'peak_calendar', 'priced_token_ratio']),
    ];
    return lines.join('\n');
  }
  if (data.kind === 'status') {
    const columns = ['status', 'semantics', 'total', 'truncated', ...(data.sources ?? [])];
    const rows = (data.rows ?? []).map((row) => ({
      ...row,
      ...Object.fromEntries((data.sources ?? []).map((source) => [source, row.bySource?.[source] ?? 0])),
    }));
    return `# report ${data.kind}\n\n${mdTable(rows, columns)}`;
  }
  const rows = (data.rows ?? data.perSource ?? []).map((row) => {
    const displayed = {};
    for (const [key, value] of Object.entries(row)) {
      if (key === 'credits_by_unit') continue;
      displayed[key] = key === 'credits' ? formatCredits(value, row.credits_by_unit) : value;
    }
    return displayed;
  });
  const columns = rows.length ? Object.keys(rows[0]) : [];
  return `# report ${data.kind}\n\n${mdTable(rows, columns)}`;
}

const EXPORT_SOURCE_FILE_KEYS = ['dbPath', 'indexPath'];
const EXPORT_SOURCE_DIR_KEYS = ['logsDir', 'dbDir', 'projectsDir', 'sessionsDir', 'archivedDir'];

function protectedExportPaths(flags, config, dbPath) {
  const protectedPaths = [];
  const add = (path, directory = false) => {
    if (typeof path === 'string' && path !== '') protectedPaths.push({ path: resolve(path), directory });
  };
  const addDatabase = (path) => {
    if (typeof path !== 'string' || path === '') return;
    add(path);
    add(`${path}-wal`);
    add(`${path}-shm`);
  };

  addDatabase(dbPath);
  add(resolveConfigPath(flagString(flags, 'config')));
  add(config.dataDir ? join(config.dataDir, 'backups') : null, true);
  add(config.recap?.skillUsagePath);
  for (const source of Object.values(config.sources ?? {})) {
    for (const key of EXPORT_SOURCE_FILE_KEYS) add(source[key]);
    for (const key of EXPORT_SOURCE_DIR_KEYS) add(source[key], true);
    if (source.dbPath) addDatabase(source.dbPath);
  }
  // These adapters have implicit defaults when their config path is null.
  addDatabase(defaultQoderCreditsDbPath());
  add(defaultMiaoshouDbDir(), true);
  add(defaultDoubaoWorkSessionsDir(), true);
  return protectedPaths;
}

function canonicalExportPath(path) {
  const absolute = resolve(path);
  const missing = [];
  let current = absolute;
  while (true) {
    try {
      const canonical = resolve(realpathSync(current), ...missing.splice(0).reverse());
      return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
      const parent = dirname(current);
      if (parent === current) return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
      missing.push(basename(current));
      current = parent;
    }
  }
}

function sameExportFile(left, right) {
  try {
    const a = statSync(left, { bigint: true });
    const b = statSync(right, { bigint: true });
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  }
}

function isWithinExportDirectory(path, directory) {
  const rel = relative(directory, path);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

const SAFETY_BACKUP_PATTERN = /^lens-pre-restore-\d{4}-\d{2}-\d{2}-\d{6}(?:-\d+)?\.db$/;

function assertSafeExportPath(outPath, protectedPaths) {
  const target = resolve(outPath);
  // Snapshot names are protected by shape as well as directory: --dir can point
  // the backup command at any folder, and that folder is not known here (D122).
  const name = basename(target);
  if (BACKUP_PATTERN.test(name) || SAFETY_BACKUP_PATTERN.test(name)) {
    throw new Error(`拒绝导出到受保护路径：${target}（与备份快照命名冲突）`);
  }
  const canonicalTarget = canonicalExportPath(target);
  for (const entry of protectedPaths) {
    const canonicalProtected = canonicalExportPath(entry.path);
    const conflict = entry.directory
      ? isWithinExportDirectory(canonicalTarget, canonicalProtected)
      : canonicalTarget === canonicalProtected;
    if (conflict || (!entry.directory && sameExportFile(target, entry.path))) {
      throw new Error(`拒绝导出到受保护路径：${target}（与 ${entry.path} 冲突）`);
    }
  }
}

function writeExport(text, outPath, protectedPaths = []) {
  const target = resolve(outPath);
  assertSafeExportPath(target, protectedPaths);
  const temporary = join(dirname(target), `.${basename(target)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(temporary, text, { encoding: 'utf8', flag: 'wx' });
    renameSync(temporary, target);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // The temporary file may not exist when directory creation or opening fails.
    }
    throw new Error(`导出失败：${target}：${error?.message ?? String(error)}`, { cause: error });
  }
  return target;
}

function outputReport(data, flags, db, config) {
  const out = flagString(flags, 'out');
  if (out) {
    const format = flagString(flags, 'format') ?? (out.toLowerCase().endsWith('.csv') ? 'csv' : 'md');
    const meta = data.kind === 'credits'
      ? (data.exportMeta ?? buildCreditExportMeta(db, { flags, config }))
      : buildExportMeta(db, { kind: data.kind, flags, config });
    const text = format === 'csv'
      ? `${watermarkComments(meta)}\n${serializeCsv(data)}`
      : renderReportMd(data).replace('\n\n', `\n\n${watermarkQuote(meta)}\n\n`);
    const path = writeExport(text, out, protectedExportPaths(flags, config, databasePath(config, flagString(flags, 'db'))));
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
    const data = kind === 'credits'
      ? queryCreditLedgerAll(db, { flags: { ...flags, rows: flags.rows === undefined ? true : flags.rows }, config })
      : buildReport(db, { kind, flags, config });
    outputReport(data, flags, db, config);
  });
}

function renderDigestMd(digest) {
  const sourceRows = digest.perSource.map((r) => ({
    source: r.source, requests: r.requests, input_tokens: r.input_tokens, output_tokens: r.output_tokens,
    total_tokens: r.total_tokens, credits: formatCredits(r.credits, r.credits_by_unit), estimated_ratio: r.estimated_ratio,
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
  return withDatabase(flags, (db, config, dbPath) => {
    const digest = buildDigest(db, { flags, config });
    const out = flagString(flags, 'out');
    if (out) {
      const path = writeExport(renderDigestMd(digest), out, protectedExportPaths(flags, config, dbPath));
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

async function commandRecap(flags, positional = []) {
  if (positional[0] === 'todo') {
    return withDatabase(flags, (db) => {
      if (positional[1] === 'audit') return output({ audit: listTodoAudit(db, positional[2]) }, flags);
      const todo = transitionRecapTodo(db, {
        todoKey: positional[1], action: positional[2], expectedVersion: Number(positional[3]),
        operator: flagString(flags, 'actor') ?? userInfo().username, note: flagString(flags, 'note'),
      });
      output({ ok: true, todo }, flags);
    });
  }
  const days = Number(flagString(flags, 'days') ?? RECAP_DEFAULT_DAYS);
  assertRecapDays(days);
  const config = loadConfig(flagString(flags, 'config'));
  const timezone = config.timezone ?? 'Asia/Shanghai';
  const now = Date.now();
  const projectsDir = config.sources?.qoder?.projectsDir ?? null;
  const skillUsagePath = config.recap?.skillUsagePath ?? null;
  const mode = flags['no-collect'] ? 'read' : 'store';

  const dbPath = ensureDatabaseFile(config, flagString(flags, 'db'));
  const db = openDatabase(dbPath);
  let cost;
  let collected = null;
  let window;
  try {
    if (!flags['no-collect']) {
      collected = await collectRecap({
        db, projectsDir, skillUsagePath, timezone, rescan: Boolean(flags.rescan), now,
        sources: config.sources ?? {},
      });
    }
    window = queryRecap(db, { days, timezone, now: new Date(now) });
    attachUsage(db, window.sessions, { since: window.sinceMs, until: window.untilMs });
    cost = buildReport(db, { kind: 'cost', flags: { range: `${days}d` }, config });
  } finally {
    closeDatabase(db);
  }

  const projects = aggregateProjects(window.sessions);
  const files = rankFiles(window.sessions);
  const totals = summarize(window.sessions);
  totals.days = window.activeDays;
  const base = {
    days, since: window.sinceMs, until: now, generatedAt: now, timezone,
    sessions: window.sessions, projects, files, todos: window.todos, totals, bySource: summarizeSources(window.sessions), cost,
    skills: window.skills, collected, mode, badLines: collected?.rowsBad ?? 0,
  };

  let polished = null;
  let llmInfo = null;
  let llmError = null;
  if (flags.llm) {
    if (!projectsDir) throw new Error('qoder projectsDir is not configured');
    const recapConfig = config.recap ?? {};
    const model = flagString(flags, 'model') ?? recapConfig.model ?? DEFAULT_RECAP_MODEL;
    const baseUrl = flagString(flags, 'ollama') ?? recapConfig.baseUrl ?? DEFAULT_OLLAMA_URL;
    // Bodies are read on the fly for narration only; nothing is persisted.
    const extracted = await extractSessions({ projectsDir, since: window.sinceMs, until: now });
    const built = buildPolishMessages(extracted.sessions);
    const prompt = buildPolishPrompt({ skeletonMd: renderRecapMd(base), messages: built.messages });
    try {
      const destination = resolveLlmDestination(baseUrl, {
        allowRemote: flags['allow-remote-llm'] === true || recapConfig.allowRemote === true,
      });
      if (!destination.loopback) console.error(`warning: recap --llm will send session text to ${destination.origin}`);
      const result = await polish({ model, baseUrl, destination, system: prompt.system, prompt: prompt.user });
      polished = result.text;
      llmInfo = {
        requested: true, ok: true, model, destination: result.destination, promptChars: prompt.promptChars,
        elapsedMs: result.elapsedMs, stats: result.stats,
        messages: built.count, truncated: built.truncated,
      };
    } catch (error) {
      llmError = error.message;
    }
  }

  const md = renderRecapMd({ ...base, polished, llm: llmInfo, llmError });
  const summary = {
    ok: !llmError,
    days,
    mode,
    collected,
    totals,
    projects: projects.length,
    todos: window.todos.length,
    skills: window.skills.length,
    llm: llmInfo ?? { requested: Boolean(flags.llm), ok: Boolean(flags.llm) ? false : null, error: llmError },
  };
  if (llmError) process.exitCode = 1;
  const out = flagString(flags, 'out');
  if (out) {
    const path = writeExport(md, out, protectedExportPaths(flags, config, dbPath));
    output({ ...summary, path, format: 'md' }, flags);
    return;
  }
  if (flags.json) {
    output({
      ...summary,
      projects,
      files,
      bySource: base.bySource,
      todos: window.todos,
      sessions: window.sessions.map((session) => ({
        session_id: session.sessionId,
        source: session.source,
        display_session_id: session.displaySessionId,
        project: session.project,
        subagent: session.subagent,
        model: session.model,
        human: session.human.length,
        tools: session.tools,
        requests: session.requests,
        tokens: session.tokens,
        credits: session.credits,
        first_ts: Number.isFinite(session.firstTs) ? new Date(session.firstTs).toISOString() : null,
        last_ts: Number.isFinite(session.lastTs) ? new Date(session.lastTs).toISOString() : null,
      })),
    }, flags);
    return;
  }
  process.stdout.write(md);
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
        if (key === 'errorRateWindow' || key === 'errorRateMinSample') assertAlertWindow(value, key);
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
      limit: numberFlag(flags, 'limit', { min: 1, max: 1000, fallback: 100 }),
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
  // H-1（审计 2026-11-22）：常驻 serve 的进程级错误兜底。单请求异常若未被各
  // handler 接住，Node 默认（unhandled-rejections=throw）会直接终止进程——用量
  // 监控、SSE 与 MCP 一起下线。对常驻监控服务，记录后继续跑比干净退出重要；
  // 只装在 serve 命令里，其他 CLI 子命令仍然快速失败。
  process.on('unhandledRejection', (reason) => {
    console.error(`[lens serve] unhandled rejection: ${String(reason?.stack ?? reason)}`);
  });
  process.on('uncaughtException', (error) => {
    console.error(`[lens serve] uncaught exception: ${String(error?.stack ?? error)}`);
  });
  const configPath = resolveConfigPath(flagString(flags, 'config'));
  const config = loadConfig(configPath);
  const dbPath = ensureDatabaseFile(config, flagString(flags, 'db'));
  const releaseServeLock = acquireFileMutex(`${dbPath}.serve.lock`, {
    code: 'serve_or_restore_active',
    message: 'another lens serve or a restore already owns this database',
  });
  const port = numberFlag(flags, 'port', { min: 0, max: 65535, strict: true, fallback: numberFromConfig(config.realtime?.port, 8787, { min: 0, max: 65535 }) });
  const bootToken = createBootToken();
  // One connection serves collector and HTTP so the collector's own commits do
  // not look like external writes; PRAGMA data_version then only moves for
  // another process (CLI ingest, price set), which forces a snapshot reload.
  const db = openDatabase(dbPath);
  const ring = new RingBuffer(
    numberFlag(flags, 'buffer', { min: 1, max: MAX_RING_CAPACITY, fallback: DEFAULT_RING_CAPACITY }),
    { startSeq: db.prepare('SELECT COALESCE(MAX(id), 0) AS seq FROM usage_event').get().seq },
  );
  // MCP surface: usage_report / usage_query, read-only, over the same usage
  // database as /api/report and the CLI. Session bookkeeping lives in-process.
  const usageMcpHandler = createUsageMcpHandler({
    usageDb: db,
    usageConfig: config,
    authToken: bootToken,
    // D18/D20：真清理只由这个定时器发起（名册阈值 10 分钟，真清理 60 分钟）。
    // 刻意不挂在 /health 上——GET 必须是只读的。unref 让它不拖住进程退出。
    reapIntervalMs: 5 * 60 * 1000,
  });
  const bootStartedAtMs = Date.now();
  const serviceInfo = () => ({
    pid: process.pid,
    startedAt: new Date(bootStartedAtMs).toISOString(),
    uptimeSeconds: Math.round((Date.now() - bootStartedAtMs) / 1000),
    version: PACKAGE_VERSION,
  });
  const snapshotState = createSnapshotState({ db, timezone: config.timezone });
  const dataVersion = createDataVersion({ db });
  const cache = createResultCache();
  // The collector's broadcast closure resolves `server` lazily; ticks only run
  // after collector.start(), which happens after the server is assigned.
  let server;
  let backupWorker = null; // M39：listen 后创建，/health 闭包惰性取状态
  const collector = createCollector({
    config,
    dbPath,
    db,
    ring,
    onEvents: (item) => server.broadcast(item),
    onAlert: (item) => server.broadcastAlert(item),
    onCommit: ({ events, creditEvents, reset }) => {
      if (reset || creditEvents?.length) snapshotState.reload();
      else for (const event of events) snapshotState.apply(event);
      dataVersion.bump();
    },
    only: flagString(flags, 'source'),
    activeIntervalMs: numberFlag(flags, 'interval', { min: MIN_POLL_INTERVAL_MS, max: MAX_POLL_INTERVAL_MS, fallback: numberFromConfig(config.realtime?.activeIntervalMs, 1000, { min: MIN_POLL_INTERVAL_MS, max: MAX_POLL_INTERVAL_MS }) }),
    idleIntervalMs: numberFlag(flags, 'idle-interval', { min: MIN_POLL_INTERVAL_MS, max: MAX_POLL_INTERVAL_MS, fallback: numberFromConfig(config.realtime?.idleIntervalMs, 5000, { min: MIN_POLL_INTERVAL_MS, max: MAX_POLL_INTERVAL_MS }) }),
  });
  const recapCollector = createRecapCollector({
    db,
    config,
    initialDelayMs: numberFromConfig(config.realtime?.recapInitialDelayMs, 15000, { min: MIN_POLL_INTERVAL_MS, max: MAX_POLL_INTERVAL_MS }),
    intervalMs: numberFromConfig(config.realtime?.recapIntervalMs, 30000, { min: MIN_POLL_INTERVAL_MS, max: MAX_POLL_INTERVAL_MS }),
    onCommit: () => dataVersion.bump(),
  });
  const accountService = createAccountService({ db, credentialStore: createCredentialStore() });
  server = createRealtimeServer({
    dbPath,
    db,
    config,
    ring,
    port,
    collector,
    recapCollector,
    configPath,
    snapshotState,
    dataVersion,
    cache,
    usageMcp: usageMcpHandler,
    authToken: bootToken,
    accountService,
    mcpStatus: () => ({
      sessions: usageMcpHandler.sessionCount?.() ?? null,
      sessionTotal: usageMcpHandler.sessionTotal?.() ?? null,
      sessionResets: usageMcpHandler.sessionResets?.() ?? null,
    }),
    serviceInfo,
    // M39 定时备份状态进 /health（worker 在 listen 之后创建，闭包惰性取）
    backupStatus: () => backupWorker?.status() ?? null,
    backupRunNow: () => backupWorker?.runNow() ?? null,
  });
  const actualPort = await server.listen();
  try {
    writeServeAuth(config.dataDir, {
      version: 1, port: actualPort, token: bootToken, bootId: server.bootId,
      pid: process.pid, dbPath, createdAt: new Date().toISOString(),
    });
  } catch (error) {
    await server.close();
    throw error;
  }
  collector.start();
  recapCollector.start();
  // M39 备份自动化：默认关（backup.enabled），开启后定时快照，配置热生效
  backupWorker = createBackupWorker({
    configPath: resolveConfigPath(flagString(flags, 'config')),
    usageDbPath: dbPath,
    dataDir: config.dataDir,
  });
  backupWorker.start();
  output({ ok: true, port: actualPort, dbPath, endpoints: ['/events', '/snapshot', '/health', '/mcp', '/api/report', '/api/query', '/api/credits', '/api/accounts', '/api/dimensions', '/api/collectors', '/api/perf'] }, flags);
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      backupWorker.stop();
      collector.stop();
      recapCollector.stop();
      // Let an in-flight tick finish before the shared connection closes.
      const deadline = Date.now() + 3000;
      while ((collector.status.ticking || recapCollector.status.ticking) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await closeAllMcpSessions(usageMcpHandler);
      await server.close();
      clearServeAuth(config.dataDir, bootToken);
      process.exitCode = 0;
    } catch (error) {
      console.error(`[lens serve] shutdown failed: ${String(error?.message ?? error)}`);
      process.exitCode = 1;
    } finally {
      releaseServeLock();
    }
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function commandBackup(flags, positional) {
  const config = loadConfig(flagString(flags, 'config'));
  const dbPath = databasePath(config, flagString(flags, 'db'));
  const backupsDir = flagString(flags, 'dir') ?? join(config.dataDir, 'backups');
  const subcommand = positional[0] ?? null;

  // Fail closed: a misspelled subcommand and a dry-run request used to fall
  // through to the ordinary branch and perform a real backup (D117/D118).
  if (positional.length > 1) throw new Error(`backup accepts at most one subcommand, got: ${positional.join(' ')}`);
  const subcommands = new Set([null, 'restore', 'export', 'import', 'seal', 'unseal', 'verify', 'devices', 'sync', 'pull', 'remote']);
  if (!subcommands.has(subcommand)) throw new Error(`unknown backup subcommand: ${subcommand}`);
  if (subcommand === null && flags['dry-run'] === true) {
    throw new Error('backup --dry-run is only valid with backup restore|import; the database is not modified.');
  }
  if (subcommand === null && flagString(flags, 'from') !== null) {
    throw new Error('backup --from is only valid with backup restore|import');
  }

  if (subcommand === 'restore') {
    const from = flagString(flags, 'from');
    if (!from) throw new Error('backup restore requires --from <snapshot>');
    // Anything that is neither `--apply` nor `--apply=true|false` would fall
    // through the `=== true` test and restore nothing while exiting 0 — the one
    // failure direction that must never be silent (D53). That case is now a parse
    // error in cli-args.mjs, so `flags.apply` is only ever a real boolean here and
    // there is no second truthiness rule to keep in sync.
    if (flags.apply === true && flags['dry-run'] === true) throw new Error('backup restore accepts either --dry-run or --apply');
    // `--apply=false` is an explicit request for a dry-run, so say so instead of
    // looking identical to a real restore that did nothing (D53).
    if (flags.apply === false && !flags.json) {
      console.error('note: --apply=false requests a dry-run; the database is not modified. Pass --apply to restore.');
    }
    const result = await restoreBackup({
      backupPath: resolve(from),
      dbPath,
      backupsDir,
      dataDir: config.dataDir,
      apply: flags.apply === true,
    });
    output(result, flags);
    return;
  }

  if (subcommand === 'export') {
    const out = flagString(flags, 'out');
    if (!out) throw new Error('backup export requires --out <shard.db>');
    const since = flagString(flags, 'since') ?? 'auto';
    if (!['auto', 'full'].includes(since)) throw new Error(`invalid --since value: ${since} (expected auto|full)`);
    const device = resolveDeviceId(flags.config, { create: true });
    const result = exportShard({
      dbPath,
      outPath: resolve(out),
      deviceId: flagString(flags, 'device') ?? device.id,
      deviceName: device.name,
      since,
    });
    output(result, flags);
    if (!flags.json) {
      console.log(`shard written: ${result.outPath} · ${(result.bytes / 1048576).toFixed(2)} MB · device ${result.deviceId} · sha256 ${result.sha256.slice(0, 12)}…`);
    }
    return;
  }

  if (subcommand === 'import') {
    const from = flagString(flags, 'from');
    if (!from) throw new Error('backup import requires --from <shard.db>');
    const result = importShard({ dbPath, shardPath: resolve(from), dryRun: flags['dry-run'] === true });
    output(result, flags);
    if (!flags.json) {
      const totals = { inserted: 0, duplicates: 0, conflicts: 0, updated: 0, skipped: 0 };
      for (const counts of Object.values(result.report)) {
        for (const key of Object.keys(totals)) totals[key] += counts[key] ?? 0;
      }
      console.log(`shard ${result.dryRun ? 'previewed (rolled back)' : 'merged'}: device ${result.manifest.device_id} · +${totals.inserted} rows · ${totals.duplicates} duplicates · ${totals.conflicts} conflicts`);
      if (Object.keys(result.forbidden).length > 0) {
        console.error(`warning: shard carried per-machine tables (ignored): ${JSON.stringify(result.forbidden)}`);
      }
    }
    return;
  }

  if (subcommand === 'seal') {
    const input = flagString(flags, 'in');
    const out = flagString(flags, 'out');
    if (!input) throw new Error('backup seal requires --in <snapshot|shard>');
    if (!out) throw new Error('backup seal requires --out <file.enc>');
    const passphrase = resolvePassphrase({ passphraseFile: flagString(flags, 'passphrase-file') });
    const result = sealFile({ input: resolve(input), output: resolve(out), passphrase });
    output({ ok: true, mode: 'seal', input: resolve(input), output: resolve(out), ...result }, flags);
    if (!flags.json) {
      console.log(`sealed: ${resolve(out)} · ${(result.bytes / 1048576).toFixed(2)} MB · plaintext sha256 ${result.plainSha256.slice(0, 12)}…`);
    }
    return;
  }

  if (subcommand === 'unseal' || subcommand === 'verify') {
    const input = flagString(flags, 'in');
    if (!input) throw new Error(`backup ${subcommand} requires --in <file.enc>`);
    const passphrase = resolvePassphrase({ passphraseFile: flagString(flags, 'passphrase-file') });
    const expect = flagString(flags, 'expect');
    if (subcommand === 'verify') {
      if (!expect) throw new Error('backup verify requires --expect <sha256>');
      const temp = join(config.dataDir, `.unseal-verify-${process.pid}.db`);
      try {
        const result = unsealFile({ input: resolve(input), output: temp, passphrase, expectSha256: expect });
        output({ ok: true, mode: 'verify', input: resolve(input), ...result }, flags);
      } finally {
        try { unlinkSync(temp); } catch { /* already removed */ }
      }
      return;
    }
    const out = flagString(flags, 'out');
    if (!out) throw new Error('backup unseal requires --out <file.db>');
    const result = unsealFile({ input: resolve(input), output: resolve(out), passphrase, expectSha256: expect });
    output({ ok: true, mode: 'unseal', input: resolve(input), output: resolve(out), ...result }, flags);
    if (!flags.json) console.log(`unsealed: ${resolve(out)} · plaintext sha256 ${result.plainSha256.slice(0, 12)}…`);
    return;
  }

  if (subcommand === 'devices') {
    const db = openDatabase(dbPath);
    try {
      const rows = db.prepare('SELECT key, value_json, updated_at FROM merge_state ORDER BY key').all();
      const device = resolveDeviceId(flags.config, { create: false });
      const state = rows.map((row) => ({ key: row.key, updated_at: row.updated_at, value: JSON.parse(row.value_json ?? 'null') }));
      output({ ok: true, device, state }, flags);
      if (!flags.json) {
        console.log(`device: ${device.id ?? '(not assigned yet; run backup export)'}${device.name ? ` (${device.name})` : ''}`);
        for (const item of state) console.log(`  ${item.key} · ${item.updated_at}`);
      }
    } finally {
      closeDatabase(db);
    }
    return;
  }

  // M61: encrypted snapshot mirror in a private Git repo (Gitee / GitHub /
  // any HTTPS or SSH remote). Settings persist under backup.offsite so a
  // second run is just `backup sync`.
  if (subcommand === 'sync' || subcommand === 'pull' || subcommand === 'remote') {
    const saved = config.backup?.offsite ?? {};
    const offsiteSettings = resolveOffsiteSettings(config);
    const repoFlag = flagString(flags, 'repo');
    const branchFlag = flagString(flags, 'branch');
    const stagingFlag = flagString(flags, 'staging');
    const keepFlag = flagString(flags, 'keep');
    const intervalFlag = flagString(flags, 'interval');
    const repo = repoFlag ?? saved.repo ?? null;
    const branch = branchFlag ?? saved.branch ?? 'main';
    const stagingDir = stagingFlag ? resolve(stagingFlag) : offsiteSettings.stagingDir;
    let offsiteKeep = Number.isSafeInteger(saved.keep) && saved.keep > 0 ? saved.keep : 4;
    if (keepFlag !== null) {
      const parsed = parseRetention(keepFlag);
      if (parsed === null) throw new Error(`invalid --keep value: ${keepFlag} (expected N or Nd)`);
      // Zero would delete the envelope that was just published: the remote
      // mirror always keeps at least the latest snapshot.
      if (parsed < 1) throw new Error('backup sync --keep must be at least 1');
      offsiteKeep = parsed;
    }
    // The desktop client is what actually schedules, but the cadence lives in the
    // shared config so it can be set (or switched off) from a headless machine.
    let offsiteInterval = normalizeSyncInterval(saved.intervalMinutes);
    if (intervalFlag !== null) {
      const parsed = parseSyncInterval(intervalFlag);
      if (parsed === null) {
        throw new Error(`invalid --interval value: ${intervalFlag} (expected 5|15|30|60|1440, 30m/1h/1d, or off)`);
      }
      offsiteInterval = parsed;
    }

    if (subcommand === 'remote') {
      const status = statusOffsite({ stagingDir, repo, branch });
      output({ ok: true, mode: 'remote', ...status, intervalMinutes: offsiteInterval }, flags);
      if (!flags.json) {
        console.log(`repo: ${status.remote ?? repo ?? '(unset)'} · branch: ${branch} · staging: ${stagingDir}`);
        console.log(`auto-sync: ${offsiteInterval > 0 ? `every ${offsiteInterval} min (set by the desktop client)` : 'off'}`);
        console.log(status.initialized
          ? `initialized · last: ${status.lastCommit ?? '(no commits)'}${status.dirty ? ' · working tree dirty' : ''}`
          : 'not initialized yet (run backup sync or backup pull)');
        console.log(`snapshots: ${status.snapshots.length}`);
        for (const item of status.snapshots.slice(0, 10)) {
          console.log(`  ${item.file} · ${(item.bytes / 1048576).toFixed(2)} MB · ${item.createdAt}`);
        }
        const shards = status.shards ?? [];
        console.log(`shards: ${shards.length}`);
        for (const item of shards.slice(-10)) {
          console.log(`  ${item.file} · ${(item.bytes / 1048576).toFixed(2)} MB · ${item.createdAt}`);
        }
      }
      return;
    }

    if (subcommand === 'pull') {
      if (!repo) throw new Error('backup pull requires --repo <url> (or backup.offsite.repo in config)');
      // A fresh machine has no staging repo: initialise it and attach the remote,
      // then fetch. The envelopes stay encrypted on disk.
      if (!existsSync(join(stagingDir, '.git'))) {
        ensureStagingRepo({ stagingDir, repo, branch, git: createGitRunner() });
      }
      const snapshots = pullOffsite({ stagingDir, branch });
      if (repoFlag || branchFlag || stagingFlag || intervalFlag !== null) {
        saveBackupConfig(flags.config, {
          offsite: { ...saved, enabled: true, repo, branch, keep: offsiteKeep, stagingDir: stagingFlag ? resolve(stagingFlag) : (saved.stagingDir ?? null), intervalMinutes: offsiteInterval },
        });
      }
      output({ ok: true, mode: 'pull', repo, branch, stagingDir, snapshots }, flags);
      if (!flags.json) {
        console.log(`pulled ${snapshots.length} snapshot(s) into ${stagingDir}`);
        for (const item of snapshots.slice(0, 10)) {
          console.log(`  ${item.file} · ${(item.bytes / 1048576).toFixed(2)} MB · ${item.createdAt}`);
        }
      }
      return;
    }

    if (!repo) {
      throw new Error('backup sync requires --repo <gitee|github private repo url> (or backup.offsite.repo in config)');
    }
    if (flags['dry-run'] === true) {
      // Validate the toolchain and destination without touching history.
      createGitRunner()(process.cwd(), ['--version']);
      output({ ok: true, mode: 'sync', dryRun: true, repo, branch, stagingDir }, flags);
      if (!flags.json) console.log(`would snapshot ${dbPath} → ${stagingDir} and push to ${repo} (${branch})`);
      return;
    }
    const device = resolveDeviceId(flags.config, { create: true });
    const passphrase = resolvePassphrase({ passphraseFile: flagString(flags, 'passphrase-file') });
    const result = pushOffsite({
      dbPath,
      backupsDir,
      stagingDir,
      repo,
      branch,
      deviceId: device.id,
      deviceName: device.name,
      keep: offsiteKeep,
      passphrase,
    });
    saveBackupConfig(flags.config, {
      offsite: { ...saved, enabled: true, repo, branch, keep: offsiteKeep, shardsKeep: offsiteSettings.shardsKeep, stagingDir: stagingFlag ? resolve(stagingFlag) : (saved.stagingDir ?? null), intervalMinutes: offsiteInterval },
    });
    const merge = syncShards({
      dbPath,
      stagingDir,
      repo,
      branch,
      deviceId: device.id,
      deviceName: device.name,
      passphrase,
      keep: offsiteSettings.shardsKeep,
    });
    output({ ...result, merge }, flags);
    if (!flags.json) {
      console.log(`pushed ${result.envelope} · ${(result.bytes / 1048576).toFixed(2)} MB · device ${device.id} → ${repo} (${branch})`);
      if (result.pruned.length > 0) console.log(`pruned ${result.pruned.length} older envelope(s); remote keeps ${offsiteKeep}`);
      const added = merge.pulled.imported.reduce((sum, item) => sum + item.inserted, 0);
      const conflicts = merge.pulled.imported.reduce((sum, item) => sum + item.conflicts, 0);
      console.log(`merged ${merge.pulled.imported.length} peer shard(s) (+${added} rows${conflicts ? `, ${conflicts} conflicts` : ''}) · pushed ${merge.pushed.envelope}${merge.pushed.full ? ' (full)' : ''}`);
      if (merge.pulled.gaps.length > 0) console.log(`warning: ${merge.pulled.gaps.length} shard gap(s); waiting for a peer full shard to backfill`);
    }
    return;
  }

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

function commandProject(flags, positional) {
  if (positional[0] !== 'audit') throw new Error('project expects audit');
  return withDatabase(flags, (db) => output(buildProjectAudit(db), flags));
}

function commandMcp(flags) {
  const config = loadConfig(flagString(flags, 'config'));
  const port = numberFlag(flags, 'port', { min: 0, max: 65535, strict: true, fallback: numberFromConfig(config.realtime?.port, 8787, { min: 0, max: 65535 }) });
  return runUsageMcpStdio({ port, dataDir: config.dataDir });
}

async function commandAccounts(flags, positional) {
  const sub = positional[0] ?? 'list';
  const config = loadConfig(flagString(flags, 'config'));
  const dbPath = ensureDatabaseFile(config, flagString(flags, 'db'));
  const db = openDatabase(dbPath);
  try {
    const service = createAccountService({ db, credentialStore: createCredentialStore() });
    if (sub === 'list') {
      const accounts = service.list();
      const out = flagString(flags, 'out');
      if (out) {
        const rows = accounts.map(({ account_id, source, alias, status, created_at, updated_at, last_success_at }) => ({
          account_id, source, alias, status, created_at, updated_at, last_success_at,
        }));
        const path = writeExport(serializeCsv({ rows }), out, protectedExportPaths(flags, config, dbPath));
        output({ ok: true, path, format: 'csv', rows: rows.length }, flags);
        return;
      }
      output({ accounts }, flags);
      return;
    }
    if (sub === 'revoke') {
      const accountId = positional[1];
      if (!accountId || flags.confirm !== true) throw new Error('accounts revoke requires <account-id> --confirm');
      const account = await service.revoke(accountId);
      output({ ok: true, account }, flags);
      return;
    }
    throw new Error('accounts expects list|revoke');
  } finally {
    closeDatabase(db);
  }
}

const commandRegistry = new Map([
  ['init', { help: 'create or migrate the local database', run: commandInit }],
  ['ingest', { help: 'run enabled adapters and write events; --source id selects one; --rebuild requires --source and forces a full recovery rescan', run: commandIngest }],
  ['query', { help: 'aggregate usage events with filters', run: commandQuery }],
  ['report', { help: 'grouped report (hourly|daily|weekly|monthly|source|model|project|session|agent|heatmap|composition|reconcile|latency|status|cost|billing|matrix|activity|credits); credits is Qoder CN turn-level actual charges from credit_event, not requests/tokens; activity is DoubaoWork session-level visible-transcript replay estimation, not requests/credits/billing; --out exports csv/md with caliber + snapshot watermark; --project accepts the normalized key shown in reports', run: commandReport }],
  ['digest', { help: 'weekly digest (requests/tokens/credits/top projects); --week YYYY-MM-DD picks the ISO week; --out writes md', run: commandDigest }],
  ['recap', { help: 'capture Qoder transcripts into recap_* (incremental; --rescan rebuilds, --no-collect reads only) then render a work skeleton; --out writes md; --llm adds opt-in Ollama narration', run: commandRecap }],
  ['alerts', { help: 'alert history + thresholds; mute on|off; set <key> <value> (requestTokens/ttftMs/errorRate/errorRateWindow/errorRateMinSample/cooldownMinutes/dailyTokenBudget.<source>)', run: commandAlerts }],
  ['price', { help: 'price table: list effective rows; seed the bundled catalog; set <model_key> --input N --output N --version V with optional cache/reasoning/currency/confidence/source-url/aliases/note', run: commandPrice }],
  ['accounts', { help: 'list sanitized local accounts; revoke <account-id> --confirm deletes its OS credential', run: commandAccounts }],
  ['project', { help: 'audit reconciles exact project keys across usage and recap; memory source is reported unavailable', run: commandProject }],
  ['status', { help: 'schema, adapters, event counts, ingest history', run: commandStatus }],
  ['serve', { help: 'resident collector + local HTTP/SSE realtime layer (--port N)', run: commandServe }],
  ['mcp', { help: 'stdio MCP proxy; reads the local serve credential and injects Authorization (--port N)', run: commandMcp }],
  ['backup', { help: 'snapshot backup/restore; export --out shard.db [--since auto|full] [--device id]; import --from shard.db [--dry-run]; seal --in FILE --out FILE.enc (AES-256-GCM); unseal/verify; devices lists merge watermarks; sync --repo URL [--branch main] [--staging DIR] mirrors encrypted snapshots to a private Gitee/GitHub repo; pull fetches them; remote shows sync status', run: commandBackup }],
  ['help', { help: 'show this help', run: commandHelp }],
]);

function commandHelp() {
  const rows = [...commandRegistry.entries()].map(([name, entry]) => `  ${name.padEnd(28)}${entry.help}`);
  console.log(`lens — cross-agent usage collector

Commands:
${rows.join('\n')}

Common flags:
  --json                       machine-readable output
  --db PATH                    override database path
  --config PATH                override config file
  --range today|7d|30d|all     time range (local timezone); any Nd 1..3650 = last N local days
  --since DATE --until DATE    custom range
  --source|--model|--project|--session|--agent|--status   filters
  --quality|--timing-quality   filter by token/timing caliber
  --format md                  Markdown table output for report
  --rows --limit N             include event rows in query output
`);
}

async function main() {
  const { command, flags, positional } = parseArgs(process.argv.slice(2));
  if (flags.help || ['help', '--help', '-h'].includes(command)) {
    commandHelp();
    return;
  }
  flags.config = resolveConfigPath(flagString(flags, 'config'));
  const entry = commandRegistry.get(command);
  if (!entry) {
    console.error(`unknown command: ${command}`);
    commandHelp();
    process.exitCode = 1;
    return;
  }
  await entry.run(flags, positional);
}

main().catch((error) => {
  // A usage error is the operator's typo, not a crash: one line, no stack, and a
  // non-zero exit so scripts and the desktop shell see the failure (D102).
  if (error instanceof CliUsageError) {
    console.error(error.message);
    process.exitCode = 1;
    return;
  }
  console.error(error?.stack ?? String(error));
  process.exitCode = 1;
});

export { databasePath };
