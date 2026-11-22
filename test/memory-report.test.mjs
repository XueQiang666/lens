import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { closeDatabase, openMemoryDatabase } from '../src/memory/db.mjs';
import { callAnalytics, evalCandidates, feedbackReport, percentile } from '../src/memory/report.mjs';
import { saveMemory } from '../src/memory/store.mjs';
import { runCli } from './helpers.mjs';

function makeMemoryHome() {
  const dir = mkdtempSync(join(tmpdir(), 'lens-m34-'));
  return { dir, dbPath: join(dir, 'memory.db'), cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) };
}

function insertCall(db, { client, tool, queryId = null, hash = 'h', detail = null, resultCount = null, latency = null, ok = 1, createdAt }) {
  db.prepare(
    'INSERT INTO memory_mcp_call(client, tool, query_id, query_hash, detail, result_count, latency_ms, ok, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(client, tool, queryId, hash, detail, resultCount, latency, ok, createdAt);
}

test('report: percentile is nearest-rank over ok-call latencies', () => {
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([42], 95), 42);
  assert.equal(percentile([3, 1, 2], 50), 2, 'sorted [1,2,3], ceil(1.5)=2 -> index 1');
  assert.equal(percentile([3, 1, 2], 95), 3);
  assert.equal(percentile([5, 10, 30, 50], 50), 10, 'ceil(2)=2 -> index 1');
  assert.equal(percentile([5, 10, 30, 50], 95), 50, 'ceil(3.8)=4 -> index 3');
});

test('report: callAnalytics aggregates client × tool × day, empty rate, percentiles and unmatched hashes', () => {
  const home = makeMemoryHome();
  const db = openMemoryDatabase(home.dbPath);
  try {
    const now = Date.now();
    const today = new Date(now).toISOString();
    const hours25 = new Date(now - 25 * 3600000).toISOString();
    insertCall(db, { client: 'qoder', tool: 'memory_search', hash: 'a1', resultCount: 0, latency: 10, createdAt: today });
    insertCall(db, { client: 'qoder', tool: 'memory_search', hash: 'a2', resultCount: 2, latency: 30, createdAt: today });
    insertCall(db, { client: 'claude-code', tool: 'memory_save', hash: 'a3', resultCount: 1, latency: 5, createdAt: today });
    insertCall(db, { client: 'qoder', tool: 'memory_search', hash: 'a4', resultCount: null, latency: 40, ok: 0, createdAt: today });
    insertCall(db, { client: 'claude-code', tool: 'memory_context', queryId: 'ctx-1', detail: '[7]', resultCount: 1, latency: 50, createdAt: hours25 });

    const analytics = callAnalytics(db);
    assert.equal(analytics.total, 5);
    assert.equal(analytics.ok, 4);
    assert.equal(analytics.errors, 1);
    assert.equal(analytics.byTool.memory_search.calls, 3);
    assert.equal(analytics.byTool.memory_search.errors, 1);
    assert.equal(analytics.byTool.memory_search.empty, 1, 'errors are not empty results');
    assert.equal(analytics.byClient['qoder'].calls, 3);
    assert.equal(analytics.byClient['claude-code'].calls, 2);
    const qoderSearch = analytics.clientTool.find((row) => row.client === 'qoder' && row.tool === 'memory_search');
    assert.equal(qoderSearch.calls, 3);
    assert.equal(qoderSearch.avgLatency, 20, 'average over ok calls only: (10+30)/2');
    assert.equal(analytics.byDay.length, 2, 'today + 25h ago');
    assert.equal(analytics.retrievalCalls, 4, 'search + context are retrieval-shaped');
    assert.equal(analytics.emptyResults, 1);
    assert.equal(analytics.emptyRate, 0.25);
    assert.equal(analytics.latency.p50, 10, 'ok latencies [5,10,30,50] nearest-rank p50');
    assert.equal(analytics.latency.p95, 50);
    assert.deepEqual(analytics.latency.byTool.memory_search, { p50: 10, p95: 30 });
    assert.equal(analytics.unmatched.length, 1);
    const unmatched = analytics.unmatched[0];
    assert.equal(unmatched.query_hash, 'a1');
    assert.equal(unmatched.client, 'qoder');
    assert.deepEqual(Object.keys(unmatched).sort(), ['client', 'created_at', 'id', 'query_hash', 'tool'], 'hash only — the query text is never there');
    assert.match(unmatched.query_hash, /^[0-9a-f]{64}$|^[a-z0-9]{1,64}$/, 'unmatched carries the args hash');
  } finally {
    closeDatabase(db);
    home.cleanup();
  }
});

test('report: callAnalytics window filter drops rows older than the window', () => {
  const home = makeMemoryHome();
  const db = openMemoryDatabase(home.dbPath);
  try {
    insertCall(db, { client: 'qoder', tool: 'memory_search', hash: 'fresh', resultCount: 1, latency: 8, createdAt: new Date().toISOString() });
    insertCall(db, { client: 'qoder', tool: 'memory_search', hash: 'stale', resultCount: 1, latency: 99, createdAt: new Date(Date.now() - 40 * 86400000).toISOString() });
    const analytics = callAnalytics(db, { days: 30 });
    assert.equal(analytics.total, 1);
    assert.equal(analytics.latency.p50, 8);
  } finally {
    closeDatabase(db);
    home.cleanup();
  }
});

test('report: feedbackReport computes precision@k and MRR from rank-ordered details (latest verdict wins)', () => {
  const home = makeMemoryHome();
  const db = openMemoryDatabase(home.dbPath);
  try {
    insertCall(db, { client: 'c', tool: 'memory_search', queryId: 'qa', detail: '[3,7,9]', resultCount: 3, createdAt: new Date().toISOString() });
    insertCall(db, { client: 'c', tool: 'memory_search', queryId: 'qb', detail: '[1,2]', resultCount: 2, createdAt: new Date().toISOString() });
    insertCall(db, { client: 'c', tool: 'memory_search', queryId: 'qc', detail: null, resultCount: 1, createdAt: new Date().toISOString() });
    const now = new Date().toISOString();
    const fb = (queryId, itemId, verdict) => db.prepare('INSERT INTO memory_feedback(query_id, item_id, verdict, created_at) VALUES (?, ?, ?, ?)').run(queryId, itemId, verdict, now);
    fb('qa', 9, 'helpful');       // rank 3
    fb('qa', 3, 'unhelpful');     // rank 1
    fb('qb', 1, 'helpful');       // rank 1
    fb('qc', 4, 'helpful');       // call has no detail -> excluded from the ranked report
    fb('qa', 0, 'unhelpful');     // query-level verdict
    let report = feedbackReport(db);
    assert.deepEqual(report.totals, { total: 5, helpful: 3, unhelpful: 2, itemLevel: 4, queryLevel: 1 });
    assert.equal(report.queries.rated, 2, 'qc has no rank order, qa+qb only');
    assert.ok(Math.abs(report.queries.precisionAtK - (1 / 3 + 1 / 2) / 2) < 1e-12);
    assert.ok(Math.abs(report.queries.mrr - (1 / 3 + 1) / 2) < 1e-12, 'first helpful at rank 3 and rank 1');

    fb('qa', 9, 'unhelpful');     // latest verdict wins: qa helpful count drops to 0
    report = feedbackReport(db);
    assert.ok(Math.abs(report.queries.precisionAtK - 0.25) < 1e-12, '(0/3 + 1/2)/2');
    assert.ok(Math.abs(report.queries.mrr - 0.5) < 1e-12);
    assert.deepEqual(report.totals, { total: 6, helpful: 3, unhelpful: 3, itemLevel: 5, queryLevel: 1 });

    fb('qx', 5, 'helpful');       // query id unknown to the call log -> totals only
    report = feedbackReport(db);
    assert.equal(report.totals.total, 7);
    assert.equal(report.queries.rated, 2);

    const auditBefore = db.prepare('SELECT COUNT(*) AS n FROM memory_audit').get().n;
    const again = feedbackReport(db);
    assert.deepEqual(again, report, 'pure read: same db, same report');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_audit').get().n, auditBefore, 'the report writes nothing');
    assert.equal(report.note.includes('read-only'), true, 'report is explicitly read-only');
  } finally {
    closeDatabase(db);
    home.cleanup();
  }
});

test('report: evalCandidates echoes retrieval thresholds for the read-only report', () => {
  const defaults = evalCandidates({});
  assert.deepEqual(defaults, {
    topK: 8,
    rrfK: 60,
    projectBoost: 1.5,
    decayHalfLifeDays: 30,
    nearDuplicateSimilarity: 0.97,
    contextBudget: 1500,
    note: '候选阈值只报告，不自动调参',
  });
  assert.equal(evalCandidates({ rrfK: 40, topK: 5 }).rrfK, 40);
  assert.equal(evalCandidates({ rrfK: 40, topK: 5 }).topK, 5);
});

test('cli memory stats/eval: json output matches the same db the page reads', () => {
  const home = makeMemoryHome();
  try {
    const db = openMemoryDatabase(home.dbPath); // memoryConfig dbPath = LENS_HOME/memory.db
    saveMemory(db, { title: '统计样本', body: '统计与评估共用正文样本' });
    insertCall(db, { client: 'cli-probe', tool: 'memory_search', queryId: 'qs', detail: '[1]', resultCount: 1, latency: 20, createdAt: new Date().toISOString() });
    db.prepare('INSERT INTO memory_feedback(query_id, item_id, verdict, created_at) VALUES (?, ?, ?, ?)').run('qs', 1, 'helpful', new Date().toISOString());
    const auditBefore = db.prepare('SELECT COUNT(*) AS n FROM memory_audit').get().n; // saveMemory itself audits
    closeDatabase(db);

    const env = { LENS_HOME: home.dir };
    const statsResult = runCli(['memory', 'stats', '--json'], { env });
    assert.equal(statsResult.status, 0, statsResult.stderr);
    const stats = JSON.parse(statsResult.stdout);
    assert.equal(stats.items.total, 1);
    assert.equal(stats.calls.total, 1, 'stats includes the M34 call analytics');
    assert.equal(stats.calls.latency.p50, 20);
    assert.equal(stats.feedback.queries.precisionAtK, 1, 'single helpful top-1 query');

    const evalResult = runCli(['memory', 'eval', '--json'], { env });
    assert.equal(evalResult.status, 0, evalResult.stderr);
    const evalReport = JSON.parse(evalResult.stdout);
    assert.equal(evalReport.queries.mrr, 1);
    assert.equal(evalReport.candidates.rrfK, 60, 'candidate thresholds reported, never tuned');
    assert.ok(evalReport.note.includes('read-only'));

    const reopened = openMemoryDatabase(home.dbPath);
    try {
      assert.equal(reopened.prepare('SELECT COUNT(*) AS n FROM memory_mcp_call').get().n, 1, 'eval wrote no new call rows');
      assert.equal(reopened.prepare('SELECT COUNT(*) AS n FROM memory_audit').get().n, auditBefore, 'eval wrote no audit rows');
    } finally {
      closeDatabase(reopened);
    }
  } finally {
    home.cleanup();
  }
});

test('report: feedbackReport reads the 0.1.75 object detail form — output.rows ids in rank order (M-3)', () => {
  const home = makeMemoryHome();
  const db = openMemoryDatabase(home.dbPath);
  try {
    const now = new Date().toISOString();
    // 0.1.75 形态：detail 是 {input, output:{rows}} 对象（mcp.mjs auditDetail）
    insertCall(db, {
      client: 'c', tool: 'memory_search', queryId: 'q75',
      detail: JSON.stringify({ input: { query: '部署' }, output: { rows: [{ id: 5 }, { id: 2 }, { id: 9 }] } }),
      resultCount: 3, createdAt: now,
    });
    const fb = (queryId, itemId, verdict) => db.prepare('INSERT INTO memory_feedback(query_id, item_id, verdict, created_at) VALUES (?, ?, ?, ?)').run(queryId, itemId, verdict, now);
    fb('q75', 2, 'helpful');    // rank 2
    fb('q75', 5, 'unhelpful');  // rank 1

    const report = feedbackReport(db);
    assert.equal(report.queries.rated, 1, 'object-form detail must count as a rated query (was: rated=0 for all 0.1.75 calls)');
    assert.ok(Math.abs(report.queries.precisionAtK - 1 / 3) < 1e-12);
    assert.ok(Math.abs(report.queries.mrr - 1 / 2) < 1e-12, 'first helpful at rank 2');
  } finally {
    closeDatabase(db);
    home.cleanup();
  }
});
