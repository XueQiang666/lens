#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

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
import { ingestSource } from './store/ingest.mjs';
import { RingBuffer } from './realtime/ring-buffer.mjs';
import { createCollector } from './realtime/collector.mjs';
import { createRealtimeServer } from './realtime/server.mjs';
import { createDataVersion, createResultCache } from './realtime/cache.mjs';
import { createSnapshotState } from './realtime/snapshot-state.mjs';
import { buildQuery, buildReport, buildDigest, buildExportMeta } from './report/engine.mjs';
import { ALERT_DEFAULTS, alertThresholds } from './alerts/rules.mjs';
import { listAlerts } from './store/alerts.mjs';
import { recentIngestRuns, pruneIngestRuns } from './store/state.mjs';
import { DEFAULT_KEEP, listBackups, parseRetention, runBackup } from './store/backup.mjs';
import { DEFAULT_CATALOG_PATH, loadCatalog } from './pricing/catalog.mjs';
import { latestPriceSummary, seedCatalog, upsertPriceRow } from './pricing/store.mjs';
import { RECAP_DEFAULT_DAYS, extractSessions } from './recap/extract.mjs';
import { aggregateProjects, attachUsage, rankFiles, summarize } from './recap/aggregate.mjs';
import { renderRecapMd } from './recap/render.mjs';
import { DEFAULT_OLLAMA_URL, DEFAULT_RECAP_MODEL, buildPolishMessages, buildPolishPrompt, polish } from './recap/llm.mjs';
import { collectRecap } from './recap/store.mjs';
import { queryRecap, assertRecapDays } from './recap/query.mjs';
import { resolveConfigPath } from './config.mjs';
import { memoryConfig } from './memory/config.mjs';
import { openMemoryDatabase, closeDatabase as closeMemoryDatabase } from './memory/db.mjs';
import { createEmbeddingWorker } from './memory/embed.mjs';
import { createCollectWorker, runMemoryCollect } from './memory/collect.mjs';
import { createBackupWorker } from './store/backup-worker.mjs';
import { createMemoryMcpHandler } from './memory/mcp.mjs';
import { createMemoryApiHandler } from './memory/api.mjs';
import { createAgentsService, AGENT_EDITORS } from './memory/agents.mjs';
import { memoryHealthSummary, recentMcpClients, callAnalytics, evalCandidates, feedbackReport, memoryStats } from './memory/report.mjs';
import {
  deleteMemory,
  exportMemory,
  getMemory,
  importMemory,
  listMemory,
  saveMemory,
  searchMemory,
  updateMemory,
} from './memory/store.mjs';
import { buildRecallContext } from './memory/recall.mjs';

const COMMANDS = ['init', 'ingest', 'query', 'report', 'digest', 'recap', 'alerts', 'price', 'status', 'serve', 'backup', 'memory', 'help'];

// 名册显示名：clientInfo 名各家自起（dsh 报 dsh-mcp-client、CodeBuddy 的 genie 报
// Copilot），对回编辑器注册表给页面人类可读名；对不上就显示原名。
function editorLabelForClient(client) {
  const name = String(client ?? '').toLowerCase();
  const editor = AGENT_EDITORS.find((entry) => entry.clients.includes(name) || entry.clients.some((expected) => name.includes(expected)));
  return editor ? editor.name : null;
}

function parseArgs(argv) {
  const [command = 'help', ...rest] = argv;
  const flags = {};
  const positional = [];

  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (token.startsWith('--')) {
      // `--key=value` is accepted alongside `--key value`; generated hook
      // commands (dsh) use the equals form and the parser must read the same
      // shape the generators write.
      const eq = token.indexOf('=');
      if (eq !== -1) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
        continue;
      }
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
      const action = upsertPriceRow(db, {
        modelKey,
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
      output({ ok: true, action, modelKey, version, input: inputPrice, output: outputPrice, currency: flagString(flags, 'currency') ?? 'CNY' }, flags);
      return;
    }
    const prices = latestPriceSummary(db);
    const versions = [...new Set(prices.map((p) => p.version))];
    output(
      {
        count: prices.length,
        currency: prices[0]?.currency ?? null,
        unit: prices[0]?.unit ?? null,
        versions,
        note: prices.length ? '每模型取最近一次抓取的价目版本；amount = 元/百万 token' : 'model_price 为空：先运行 lens price seed 载入内置价目表',
        prices,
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
    const { run } = await ingestSource(db, adapter, sourceConfig, { timezone: config.timezone });
    runs.push(run);
  }

  // Retention (D10): the CLI ingest is an explicit user action, a natural
  // point to trim surplus duplicate-only history without a background job.
  pruneIngestRuns(db);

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
  if (data.kind === 'cost') {
    // Arrays (sources / credit units) are joined rather than dumped as
    // comma-joined arrays, which would make each cell quote-escape its own
    // delimiter; the nested price / periods objects flatten by the shared rule.
    return (data.rows ?? []).map((row) => {
      const flat = {};
      for (const [key, value] of Object.entries(row)) {
        if (Array.isArray(value)) flat[key] = value.join('|');
        else if (value && typeof value === 'object') {
          for (const [sub, subValue] of Object.entries(value)) {
            if (subValue && typeof subValue === 'object') continue;
            flat[`${key}_${sub}`] = subValue;
          }
        } else flat[key] = value;
      }
      return flat;
    });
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
      flat.estimated_amount = row.estimated_amount;
      flat.credits = row.credits;
      flat.unpriced_tokens = row.unpriced_tokens;
      return flat;
    });
    const lines = [
      '# report matrix',
      '',
      `> 项目 × 来源 · 项目 ${s.projects} · 请求 ${s.totalRequests} · 估算金额 ${s.estimatedAmount} ${s.currency ?? ''}（official ${s.officialAmount} / assumed ${s.assumedAmount}）· 真实积分 ${s.credits}（不折算金额）`,
      `> 价格版本 ${s.priceVersions.join(', ') || '—'} · 抓取 ${s.priceFetchedAt ?? '—'} · 币种 ${(s.currencies ?? []).join('/') || '—'} · 未定价模型 ${s.unpricedModels}`,
      `> ${s.note}`,
      '',
      '## 项目 × 来源（总 token，括号内为请求数）',
      '',
      mdTable(rows, ['project', ...sources, 'total_tokens', 'estimated_amount', 'credits', 'unpriced_tokens']),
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
      credits: row.credits,
      estimated_amount: row.estimated_amount ?? '',
      currency: row.price?.currency ?? '',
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
      `> 估算金额合计 ${s.estimatedAmount} ${s.currency ?? ''}（official ${s.officialAmount} / assumed ${s.assumedAmount}）· 真实积分 ${s.realCredits}（不折算金额）`,
      `> 价格版本 ${s.priceVersions.join(', ') || '—'} · 抓取 ${s.priceFetchedAt ?? '—'} · 币种 ${s.currencies.join('/') || '—'} · 未定价模型 ${s.unpricedModels}`,
      `> 价格来源 ${s.priceSources.join(' ; ') || '—'}`,
      `> ${s.note}`,
      '',
      '## 按模型',
      '',
      mdTable(rows, ['model', 'sources', 'requests', 'input_tokens', 'cache_read_tokens', 'output_tokens', 'credits', 'estimated_amount', 'currency', 'price_version', 'confidence']),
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
      estimated_amount: row.estimated_amount || '',
      official_amount: row.official_amount || '',
      assumed_amount: row.assumed_amount || '',
      credits: row.credits || '',
      priced_token_ratio: row.priced_token_ratio == null ? '' : (row.priced_token_ratio * 100).toFixed(1) + '%',
    }));
    const yearRows = (data.years ?? []).map((row) => ({
      year: row.year,
      requests: row.requests,
      total_tokens: row.total_tokens,
      estimated_amount: row.estimated_amount || '',
      credits: row.credits || '',
      priced_token_ratio: row.priced_token_ratio == null ? '' : (row.priced_token_ratio * 100).toFixed(1) + '%',
    }));
    const lines = [
      `# report billing`,
      '',
      `> 预测本月 ${p.projected ?? '—'} ${p.currency ?? ''}（按当月节奏）· 按上月节奏 ${p.projectedByLastMonth ?? '—'} · 本月至今 ${p.monthToDate} · 上月同期 ${p.lastMonthSamePeriod ?? '—'} · 环比 ${p.momRatio == null ? '—' : (p.momRatio >= 0 ? '+' : '') + (p.momRatio * 100).toFixed(1) + '%'}`,
      `> ${s.note}`,
      `> ${p.note}`,
      '',
      '## 月度账单',
      '',
      mdTable(monthRows, ['month', 'requests', 'total_tokens', 'estimated_amount', 'official_amount', 'assumed_amount', 'credits', 'priced_token_ratio']),
      '',
      '## 年度账单',
      '',
      mdTable(yearRows, ['year', 'requests', 'total_tokens', 'estimated_amount', 'credits', 'priced_token_ratio']),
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

async function commandRecap(flags) {
  const days = Number(flagString(flags, 'days') ?? RECAP_DEFAULT_DAYS);
  assertRecapDays(days);
  const config = loadConfig(flagString(flags, 'config'));
  const timezone = config.timezone ?? 'Asia/Shanghai';
  const now = Date.now();
  const projectsDir = config.sources?.qoder?.projectsDir ?? null;
  const skillUsagePath = config.recap?.skillUsagePath ?? null;
  const mode = flags['no-collect'] ? 'read' : 'store';

  const db = openDatabase(ensureDatabaseFile(config, flagString(flags, 'db')));
  let cost;
  let collected = null;
  let window;
  try {
    if (!flags['no-collect']) {
      collected = await collectRecap({
        db, projectsDir, skillUsagePath, timezone, rescan: Boolean(flags.rescan), now,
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
    sessions: window.sessions, projects, files, todos: window.todos, totals, cost,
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
      const result = await polish({ model, baseUrl, system: prompt.system, prompt: prompt.user });
      polished = result.text;
      llmInfo = {
        requested: true, ok: true, model, promptChars: prompt.promptChars,
        elapsedMs: result.elapsedMs, stats: result.stats,
        messages: built.count, truncated: built.truncated,
      };
    } catch (error) {
      llmError = error.message;
    }
  }

  const md = renderRecapMd({ ...base, polished, llm: llmInfo, llmError });
  const summary = {
    ok: true,
    days,
    mode,
    collected,
    totals,
    projects: projects.length,
    todos: window.todos.length,
    skills: window.skills.length,
    llm: llmInfo ?? { requested: Boolean(flags.llm), ok: Boolean(flags.llm) ? false : null, error: llmError },
  };
  const out = flagString(flags, 'out');
  if (out) {
    const path = writeExport(md, out);
    output({ ...summary, path, format: 'md' }, flags);
    return;
  }
  if (flags.json) {
    output({
      ...summary,
      projects,
      files,
      todos: window.todos,
      sessions: window.sessions.map((session) => ({
        session_id: session.sessionId,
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
  const config = loadConfig(flagString(flags, 'config'));
  const dbPath = ensureDatabaseFile(config, flagString(flags, 'db'));
  const port = Number(flagString(flags, 'port') ?? config.realtime?.port ?? 8787);
  const ring = new RingBuffer(Number(flagString(flags, 'buffer') ?? 500));
  // One connection serves collector and HTTP so the collector's own commits do
  // not look like external writes; PRAGMA data_version then only moves for
  // another process (CLI ingest, price set), which forces a snapshot reload.
  const db = openDatabase(dbPath);
  // The memory library is a second, independent connection: /mcp, the embed
  // worker and /health all read it; its schema/migrations are separate.
  const memory = memoryConfig(config);
  const memoryDbPath = flagString(flags, 'memory-db') ? resolve(flagString(flags, 'memory-db')) : memory.dbPath;
  mkdirSync(dirname(memoryDbPath), { recursive: true });
  const memoryDb = openMemoryDatabase(memoryDbPath);
  const memoryWorker = createEmbeddingWorker(memoryDb, memory.embedding, { intervalMs: 5000 });
  // 服务状态视图：进程块 + 活跃 MCP 会话数（best-effort，transports 关闭自清）
  const memoryMcpHandler = createMemoryMcpHandler({
    db: memoryDb,
    config: memory,
    // M38 用量工具面：usage_report/usage_query 与 /api/report、CLI 同引擎同参同值
    usageDb: db,
    usageConfig: config,
    onWrite: (payload) => server.broadcastMemory(payload),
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
    onCommit: ({ events, reset }) => {
      if (reset) snapshotState.reload();
      else for (const event of events) snapshotState.apply(event);
      dataVersion.bump();
    },
    only: flagString(flags, 'source'),
    activeIntervalMs: Number(flagString(flags, 'interval') ?? config.realtime?.activeIntervalMs ?? 1000),
    idleIntervalMs: Number(flagString(flags, 'idle-interval') ?? config.realtime?.idleIntervalMs ?? 5000),
  });
  server = createRealtimeServer({
    dbPath,
    db,
    config,
    ring,
    port,
    collector,
    configPath: flagString(flags, 'config'),
    snapshotState,
    dataVersion,
    cache,
    memoryMcp: memoryMcpHandler,
    memoryHealth: () => ({
      ...memoryHealthSummary(memoryDb),
      mcpSessions: memoryMcpHandler.sessionCount?.() ?? null,
      mcpClients: memoryMcpHandler.sessionList?.()?.map((row) => ({ ...row, label: editorLabelForClient(row.client) })) ?? null,
      // 名册补全：live 会话只有 10 分钟空闲窗，挂着没调工具的常驻编辑器会从
      // 名单消失——近 24h 调用审计回读一段，页面把两段合并展示
      mcpRecent: recentMcpClients(memoryDb).map((row) => ({ ...row, label: editorLabelForClient(row.client) })),
    }),
    serviceInfo,
    // M39 定时备份状态进 /health（worker 在 listen 之后创建，闭包惰性取）
    backupStatus: () => backupWorker?.status() ?? null,
    memoryApi: createMemoryApiHandler({
      db: memoryDb,
      config: memory,
      configPath: resolveConfigPath(flagString(flags, 'config')),
      dataDir: config.dataDir,
      memoryDbPath: memoryDbPath,
      onWrite: (payload) => server.broadcastMemory(payload),
      // 智能体页：编辑器接入面（配置写入 + 会话/调用历史对回健康度）
      agents: createAgentsService({
        dataDir: config.dataDir,
        defaultUrl: `http://127.0.0.1:${port}/mcp`,
        // 本机 lens 入口：zcode 钩子默认命令用它起进程（lens 未必在 PATH 上）
        cliEntry: fileURLToPath(import.meta.url),
        // M40：hook 运行器垫片需要内置 runtime 路径（serve-control 注入）
        runtimeExe: process.env.LENS_RUNTIME_EXE ?? null,
        sessions: () => memoryMcpHandler.sessionList?.() ?? [],
        callHistory: () => {
          try {
            return memoryDb.prepare('SELECT client, MAX(created_at) AS lastCallAt FROM memory_mcp_call GROUP BY client').all();
          } catch {
            return [];
          }
        },
      }),
    }),
  });
  const actualPort = await server.listen();
  collector.start();
  memoryWorker.start();
  // M37 记忆自动沉淀 worker：默认每日一轮（memory.collect.*），候选走人工放行
  const collectWorker = createCollectWorker(memoryDb, memory, {
    onWrite: (payload) => server.broadcastMemory(payload),
  });
  collectWorker.start();
  // M39 备份自动化：默认关（backup.enabled），开启后双库定时快照，配置热生效
  backupWorker = createBackupWorker({
    configPath: resolveConfigPath(flagString(flags, 'config')),
    usageDbPath: dbPath,
    memoryDbPath,
    dataDir: config.dataDir,
  });
  backupWorker.start();
  output({ ok: true, port: actualPort, dbPath, memoryDb: memoryDbPath, endpoints: ['/events', '/snapshot', '/health', '/mcp', '/api/report', '/api/query', '/api/dimensions', '/api/collectors', '/api/perf'] }, flags);
  const shutdown = async () => {
    backupWorker.stop();
    collectWorker.stop();
    memoryWorker.stop();
    collector.stop();
    // Let an in-flight tick finish before the shared connection closes.
    const deadline = Date.now() + 3000;
    while (collector.status.ticking && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await server.close();
    closeMemoryDatabase(memoryDb);
    process.exit(0);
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

const MEMORY_SUBCOMMANDS = ['add', 'search', 'list', 'get', 'update', 'delete', 'recall', 'export', 'import', 'stats', 'eval', 'collect'];

async function withMemoryDb(flags, fn) {
  const config = loadConfig(flagString(flags, 'config'));
  const memory = memoryConfig(config);
  const override = flagString(flags, 'db');
  const dbPath = override ? resolve(override) : memory.dbPath;
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = openMemoryDatabase(dbPath);
  try {
    // await inside the try: an async callback keeps the db open until it is
    // done, instead of the finally closing it under the pending promise.
    return await fn(db, memory);
  } finally {
    closeDatabase(db);
  }
}

function memorySaveInput(flags) {
  const trust = flagString(flags, 'trust');
  return {
    kind: flagString(flags, 'kind') ?? 'note',
    scope: flagString(flags, 'scope') ?? 'global',
    projectKey: flagString(flags, 'project'),
    sessionId: flagString(flags, 'session'),
    title: flagString(flags, 'title') ?? '',
    body: flagString(flags, 'body') ?? '',
    source: flagString(flags, 'source') ?? 'manual',
    trust: trust ?? undefined,
    tags: flagString(flags, 'tags') ?? [],
    pinned: flags.pin === true,
  };
}

async function commandMemory(flags, positional) {
  const [sub, second] = positional;
  if (!MEMORY_SUBCOMMANDS.includes(sub)) {
    console.error('usage: lens memory <add|search|list|get|update|delete|recall|export|import|stats|eval> [args]');
    process.exitCode = 1;
    return;
  }
  return withMemoryDb(flags, async (db, memory) => {
    if (sub === 'add') {
      const input = memorySaveInput(flags);
      if (!input.body) {
        output({ ok: false, error: 'body is required (--body)' }, flags);
        process.exitCode = 1;
        return;
      }
      const result = saveMemory(db, input, { force: flags.force === true });
      output(result, flags);
      if (!result.ok) process.exitCode = 1;
      return;
    }
    if (sub === 'search') {
      const query = second ?? flagString(flags, 'q') ?? '';
      const rows = searchMemory(db, query, {
        scope: flagString(flags, 'scope'),
        projectKey: flagString(flags, 'project'),
        sessionId: flagString(flags, 'session'),
        kind: flagString(flags, 'kind'),
        trust: flagString(flags, 'trust'),
        limit: Number(flagString(flags, 'limit') ?? 20),
        includeArchived: flags['include-archived'] === true,
      });
      output(rows, flags);
      return;
    }
    if (sub === 'list') {
      const rows = listMemory(db, {
        status: flagString(flags, 'status') ?? 'active',
        scope: flagString(flags, 'scope'),
        projectKey: flagString(flags, 'project'),
        sessionId: flagString(flags, 'session'),
        source: flagString(flags, 'source'),
        kind: flagString(flags, 'kind'),
        tag: flagString(flags, 'tag'),
        limit: Number(flagString(flags, 'limit') ?? 50),
      });
      output(rows, flags);
      return;
    }
    if (sub === 'get') {
      const row = second === undefined ? null : getMemory(db, Number(second));
      if (!row) {
        output({ ok: false, error: 'not found' }, flags);
        process.exitCode = 1;
        return;
      }
      output(row, flags);
      return;
    }
    if (sub === 'update') {
      if (second === undefined) {
        output({ ok: false, error: 'item id required' }, flags);
        process.exitCode = 1;
        return;
      }
      const patch = {};
      if (flagString(flags, 'title') !== null) patch.title = flagString(flags, 'title');
      if (flagString(flags, 'body') !== null) patch.body = flagString(flags, 'body');
      if (flagString(flags, 'tags') !== null) patch.tags = flagString(flags, 'tags');
      if (flagString(flags, 'trust') !== null) patch.trust = flagString(flags, 'trust');
      if (flags.pin === true) patch.pin = true;
      if (flags.unpin === true) patch.unpin = true;
      const result = updateMemory(db, Number(second), patch, { force: flags.force === true });
      output(result, flags);
      if (!result.ok) process.exitCode = 1;
      return;
    }
    if (sub === 'delete') {
      if (second === undefined) {
        output({ ok: false, error: 'item id required' }, flags);
        process.exitCode = 1;
        return;
      }
      const result = deleteMemory(db, Number(second));
      output(result, flags);
      if (!result.ok) process.exitCode = 1;
      return;
    }
    if (sub === 'recall') {
      const query = second ?? flagString(flags, 'q') ?? '';
      // --project-env <NAME>：项目目录由宿主注入为环境变量（CodeBuddy 的 genie
      // 就是这样做的）——命令里不带 shell 变量，避开 cmd/PowerShell 展开差异。
      const projectEnv = flagString(flags, 'project-env');
      const projectKey = flagString(flags, 'project') ?? (projectEnv ? process.env[projectEnv] : undefined);
      const result = await buildRecallContext(db, query, memory, {
        budget: flagString(flags, 'budget') ? Number(flagString(flags, 'budget')) : undefined,
        filters: {
          scope: flagString(flags, 'scope'),
          projectKey,
          sessionId: flagString(flags, 'session'),
          kind: flagString(flags, 'kind'),
          trust: flagString(flags, 'trust'),
          includeArchived: flags['include-archived'] === true,
        },
      }, { fetchImpl: globalThis.fetch, embeddingConfig: memory.embedding, touch: flags.hook !== true });
      if (flags.hook) {
        // 编辑器 SessionStart 钩子的消费形态（--hook-format 分路）：
        // zcode（默认）——严格 JSON 只认顶层 additionalContext，纯文本被判失败丢弃；
        // claude——Claude Code 语义（dsh 钩子桥同此口径，kom boot 同形态 2026-11-18
        // 桌面版实测注入成立）：{continue, hookSpecificOutput.additionalContext}
        const payload = result.context || '';
        const shape = flagString(flags, 'hook-format') ?? 'zcode';
        const output = shape === 'claude'
          ? { continue: true, hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: payload } }
          : { additionalContext: payload };
        console.log(JSON.stringify(output));
        return;
      }
      if (flags.json) {
        output(result, flags);
        return;
      }
      console.log(result.context || '(no relevant memories)');
      console.log(`\n[${result.items.length} items, ${result.used}/${result.budget} tokens${result.dropped ? `, ${result.dropped} dropped` : ''}${result.embedding.used ? '' : `, keyword-only (${result.embedding.reason})`}]`);
      return;
    }
    if (sub === 'export') {
      const payload = exportMemory(db);
      const out = flagString(flags, 'out');
      if (out) {
        mkdirSync(dirname(resolve(out)), { recursive: true });
        writeFileSync(resolve(out), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
        output({ ok: true, out: resolve(out), items: payload.items.length }, flags);
        return;
      }
      output(payload, flags);
      return;
    }
    if (sub === 'stats') {
      // M34: library stats + call analytics + feedback totals in one payload;
      // page / CLI / SQL stay reconcilable because all three read callAnalytics.
      output({ ...memoryStats(db), calls: callAnalytics(db), feedback: feedbackReport(db) }, flags);
      return;
    }
    if (sub === 'eval') {
      // Read-only quality report: precision@k / MRR over item-level feedback,
      // plus the candidate retrieval thresholds (reported, never tuned).
      // --bench <file>（M41）：标注集基准——查询 × 期望命中跑真实管线（混合 +
      // 纯关键词两路），R@k / MRR / 通道分布输出；只读，不改排序与配置。
      const benchFile = flagString(flags, 'bench');
      if (benchFile) {
        const { runBench } = await import('./memory/eval-bench.mjs');
        const set = JSON.parse(readFileSync(resolve(benchFile), 'utf8'));
        const bench = await runBench(db, memory, {
          queries: set.queries ?? [],
          topK: flagString(flags, 'topk') ? Number(flagString(flags, 'topk')) : 8,
        });
        output({
          ok: true,
          items: db.prepare("SELECT COUNT(*) AS n FROM memory_item WHERE status = 'active'").get().n,
          snapshotAt: new Date().toISOString(),
          ...bench,
        }, flags);
        return;
      }
      output({ ...feedbackReport(db), candidates: evalCandidates(memory.retrieval) }, flags);
      return;
    }
    if (sub === 'collect') {
      // M37：手动跑一轮会话沉淀（serve 常驻 worker 的同款逻辑，--json 出计数）
      const summary = await runMemoryCollect(db, memory, { fetchImpl: globalThis.fetch });
      output({ ok: true, ...summary }, flags);
      return;
    }
    // import
    const file = flagString(flags, 'file');
    if (!file) {
      output({ ok: false, error: '--file PATH is required' }, flags);
      process.exitCode = 1;
      return;
    }
    const payload = JSON.parse(readFileSync(resolve(file), 'utf8'));
    const result = importMemory(db, payload, { force: flags.force === true });
    output(result, flags);
    if (result.blocked > 0 || result.failed > 0) process.exitCode = 1;
  });
}

function commandHelp() {
  console.log(`lens — cross-agent usage collector

Commands:
  init                         create or migrate the local database
  ingest [--source id]         run enabled adapters and write events
  query [filters]              aggregate usage events
  report <kind>                grouped report (hourly|daily|weekly|monthly|source|model|project|session|agent|heatmap|composition|reconcile|latency|status|cost|billing|matrix); --out <path> exports csv/md with caliber + snapshot watermark; --project accepts the normalized key shown in reports (drill-down matches raw adapter keys)
  digest                       weekly digest (requests/tokens/credits/top projects); --week YYYY-MM-DD picks the ISO week (default: current); --out <path> writes md
  recap [--days N]             capture Qoder transcripts into recap_* (incremental; --rescan rebuilds, --no-collect reads only) then render a work skeleton; --out <path> writes md; --llm adds a local Ollama narration (bodies read on the fly, never stored)
  alerts [list|mute|set]       alert history + thresholds; mute on|off; set <key> <value> (requestTokens/ttftMs/errorRate/errorRateWindow/errorRateMinSample/cooldownMinutes/dailyTokenBudget.<source>)
  price [list|seed|set]        price table: list effective rows; seed the bundled catalog (pricing/catalog.json); set <model_key> --input N --output N --version V [--cache-read N --cache-write N --reasoning N --currency CNY --confidence official|assumed --source-url URL --aliases a,b --note text]
  status                       schema, adapters, event counts, ingest history
  serve [--port N]             resident collector + local HTTP/SSE realtime layer
  backup [--keep N] [--list]    consistent snapshot (VACUUM INTO) + retention
  memory <sub>                  local memory library: add|search|list|get|update|delete|recall|export|import|stats|eval|collect
                                collect                       run one session auto-capture round now (serve worker runs it daily; candidates await manual release)
                                add --title T --body B [--kind note --scope global|project|session --project K --session ID --source manual --trust trusted|reported|untrusted --tags a,b --pin --force]
                                search <query> [--scope|--project|--session|--kind|--trust|--limit N --include-archived] (trigram FTS, 2-char terms fall back to LIKE)
                                list [--status active|archived|all --tag T --limit N]; get <id>; update <id> [--title|--body|--tags|--trust --pin --unpin --force]; delete <id>
                                recall <query> [--budget N] [--hook] — hybrid (vector+FTS, RRF) context block under a token budget; --hook prints the editor-hook JSON shape ({"additionalContext": ...}); needs the embedding service configured
                                export [--out PATH]; import --file PATH [--force]
                                stats [--json] — library stats + M34 call analytics (client×tool×day, empty rate, latency percentiles, unmatched hashes)
                                eval [--json] — read-only feedback report: precision@k, MRR, candidate thresholds (never auto-tuned); --bench <file> runs a labeled query set ({"queries":[{query,expect:[titles],class}]}) through the real pipeline for R@k / MRR

Common flags:
  --json                       machine-readable output
  --db PATH                    override database path
  --config PATH                override config file
  --range today|7d|30d|all     time range (local timezone); any Nd (e.g. 14d) = last N local days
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
    case 'recap':
      await commandRecap(flags);
      break;
    case 'alerts':
      commandAlerts(flags, positional);
      break;
    case 'price':
      commandPrice(flags, positional);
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
    case 'memory':
      await commandMemory(flags, positional);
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
