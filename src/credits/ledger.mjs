import { buildFilters } from '../report/engine.mjs';
import { addCreditUnit, creditView } from '../report/credits.mjs';
import { schemaVersion } from '../db/index.mjs';
import { withReadSnapshot } from '../report/snapshot.mjs';
import { localDayKey } from '../time.mjs';

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 10000;

export class CreditLedgerInputError extends Error {}

function flagString(flags, key) {
  return typeof flags?.[key] === 'string' ? flags[key] : null;
}

function pageLimit(value) {
  const limit = Number(value ?? DEFAULT_LIMIT);
  if (!Number.isSafeInteger(limit) || limit < 1) throw new CreditLedgerInputError('invalid limit');
  return Math.min(limit, MAX_LIMIT);
}

function decodeCursor(value) {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (!parsed || !Number.isSafeInteger(parsed.id) || parsed.id < 1 || typeof parsed.ts_utc !== 'string' || Number.isNaN(Date.parse(parsed.ts_utc))) throw new Error('bad cursor');
    return { id: parsed.id, ts_utc: parsed.ts_utc };
  } catch {
    throw new CreditLedgerInputError('invalid cursor');
  }
}

function encodeCursor(row) {
  return Buffer.from(JSON.stringify({ id: row.id, ts_utc: row.ts_utc }), 'utf8').toString('base64url');
}

function creditFilter(flags, config, db) {
  const supported = { ...flags };
  const stopReason = flagString(flags, 'stop-reason');
  const quality = flagString(flags, 'quality');
  const timingQuality = flagString(flags, 'timing-quality');
  delete supported['stop-reason'];
  delete supported.quality;
  delete supported['timing-quality'];
  if (stopReason || (quality && quality !== 'recorded') || (timingQuality && timingQuality !== 'unknown')) {
    const filter = buildFilters(supported, config, null);
    return { ...filter, clause: 'WHERE 0', params: [] };
  }
  const filter = buildFilters(supported, config, db);
  const unit = flagString(flags, 'credit-unit');
  if (unit) {
    filter.clause += `${filter.clause ? ' AND' : ' WHERE'} credit_unit = ?`;
    filter.params.push(unit);
  }
  const turn = flagString(flags, 'turn');
  if (turn) {
    filter.clause += `${filter.clause ? ' AND' : ' WHERE'} turn_id = ?`;
    filter.params.push(turn);
  }
  const search = flagString(flags, 'search')?.trim();
  if (search) {
    const term = `%${search.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
    const like = "LIKE ? ESCAPE '\\'";
    filter.clause += `${filter.clause ? ' AND' : ' WHERE'} (event_id ${like} OR session_id ${like} OR turn_id ${like} OR model_display ${like} OR model_raw ${like} OR project_key ${like})`;
    filter.params.push(...Array(6).fill(term));
  }
  return filter;
}

function ledgerStats(db, filter, config) {
  const totals = db.prepare(`SELECT credit_unit, COALESCE(SUM(credits), 0) AS credits FROM credit_event ${filter.clause} GROUP BY credit_unit`).all(...filter.params);
  const target = { credits_by_unit: Object.create(null) };
  for (const row of totals) addCreditUnit(target, row.credits, row.credit_unit);
  const view = creditView(target);
  const today = localDayKey(new Date().toISOString(), config.timezone ?? 'Asia/Shanghai');
  const todayTarget = { credits_by_unit: Object.create(null) };
  const todayRows = db.prepare(`SELECT credit_unit, COALESCE(SUM(credits), 0) AS credits FROM credit_event ${filter.clause}${filter.clause ? ' AND' : ' WHERE'} ts_local_day = ? GROUP BY credit_unit`).all(...filter.params, today);
  for (const row of todayRows) addCreditUnit(todayTarget, row.credits, row.credit_unit);
  const count = db.prepare(`SELECT COUNT(*) AS entries FROM credit_event ${filter.clause}`).get(...filter.params).entries;
  const dataThrough = db.prepare(`SELECT MAX(ts_utc) AS dataThrough FROM credit_event ${filter.clause}`).get(...filter.params).dataThrough;
  const sources = db.prepare(`SELECT DISTINCT source FROM credit_event ${filter.clause} ORDER BY source`).all(...filter.params).map((row) => row.source);
  return {
    summary: {
      entries: count,
      requests: 0,
      credits: view.credits,
      credits_by_unit: view.credits_by_unit,
      today_credits: creditView(todayTarget).credits,
      today_credits_by_unit: creditView(todayTarget).credits_by_unit,
    },
    dataThrough,
    sources,
  };
}

export function queryCreditLedger(db, { flags = {}, config = {} } = {}) {
  return withReadSnapshot(db, () => queryCreditLedgerUnlocked(db, { flags, config }));
}

function queryCreditLedgerUnlocked(db, { flags = {}, config = {} } = {}) {
  const filter = creditFilter(flags, config, db);
  const { summary, dataThrough, sources } = ledgerStats(db, filter, config);
  const result = {
    kind: 'credits',
    schemaVersion: schemaVersion(db),
    range: filter.range,
    summary,
    coverage: {
      dataThrough,
      sources,
      note: '仅统计 credit_event 轮次实扣；不与 usage_event.credits 合并，不增加请求数或 token',
    },
    rows: null,
    page: null,
  };
  if (!flags.rows) return result;

  const limit = pageLimit(flagString(flags, 'limit') ?? DEFAULT_LIMIT);
  const after = decodeCursor(flagString(flags, 'cursor'));
  const pageClause = after === null ? filter.clause : `${filter.clause}${filter.clause ? ' AND' : ' WHERE'} (ts_utc < ? OR (ts_utc = ? AND id < ?))`;
  const pageParams = after === null ? filter.params : [...filter.params, after.ts_utc, after.ts_utc, after.id];
  const fetched = db.prepare(`SELECT * FROM credit_event ${pageClause} ORDER BY ts_utc DESC, id DESC LIMIT ?`).all(...pageParams, limit + 1);
  const hasMore = fetched.length > limit;
  const rows = fetched.slice(0, limit).map((row) => ({
    ...row,
    ledger_id: `credit:${row.source}:${row.event_id}`,
    entry_kind: 'turn',
    direction: 'debit',
    provenance: 'credit_event',
    quality: 'recorded',
  }));
  result.rows = rows;
  result.page = {
    limit,
    has_more: hasMore,
    next_cursor: hasMore && rows.length ? encodeCursor(rows.at(-1)) : null,
  };
  return result;
}

export function queryCreditLedgerAll(db, { flags = {}, config = {} } = {}) {
  return withReadSnapshot(db, () => {
    const first = queryCreditLedger(db, { flags: { ...flags, rows: true, limit: '10000' }, config });
    const rows = [...(first.rows ?? [])];
    let page = first.page;
    const seenCursors = new Set();
    while (page?.next_cursor) {
      if (seenCursors.has(page.next_cursor)) throw new Error('credit ledger cursor repeated');
      seenCursors.add(page.next_cursor);
      const next = queryCreditLedger(db, { flags: { ...flags, rows: true, limit: '10000', cursor: page.next_cursor }, config });
      rows.push(...(next.rows ?? []));
      page = next.page;
    }
    return {
      ...first,
      rows,
      page: { limit: 10000, has_more: false, next_cursor: null },
      exportMeta: buildCreditExportMeta(db, { flags, config }),
    };
  });
}

export function buildCreditExportMeta(db, { flags = {}, config = {} } = {}) {
  const filter = creditFilter(flags, config, db);
  const { summary, dataThrough } = ledgerStats(db, filter, config);
  const params = new URLSearchParams();
  for (const key of ['range', 'since', 'until', 'source', 'model', 'project', 'session', 'credit-unit', 'turn', 'status', 'quality', 'timing-quality', 'search']) {
    const value = flagString(flags, key);
    if (value) params.set(key, value);
  }
  return {
    kind: 'credits',
    generatedAt: new Date().toISOString(),
    schemaVersion: schemaVersion(db),
    window: { label: filter.range.label, since: filter.range.since, until: filter.range.until },
    dataThrough,
    quality: { recorded: summary.entries, estimated: 0, mixed: 0 },
    creditUnits: Object.keys(summary.credits_by_unit),
    filters: params.toString(),
    estimatedRatio: 0,
    note: 'Qoder CN 轮次实扣积分；仅 credit_event，不与请求积分合并，不增加请求数或 token',
  };
}
