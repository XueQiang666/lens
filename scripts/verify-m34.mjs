#!/usr/bin/env node
// M34 acceptance: call analytics + feedback loop closed end to end.
// A: nine MCP tools — memory_context packs and audits query_id/detail,
//    memory_feedback records verdicts, unknown query ids are tool errors
// B: three-way reconciliation — page /api/memory/calls === callAnalytics(db)
//    === direct SQL aggregates (counts, empty rate, unmatched list)
// C: latency percentiles recomputed from raw rows (nearest-rank) agree
// D: precision@k / MRR recomputed from the seeded ranks agree (page + CLI eval)
// E: privacy — the empty-search marker never appears anywhere; unmatched
//    carries 64-hex hashes only
// F: renderer guards — calls view renders the M34 containers, no placeholder
// G: CLI `memory stats` agrees with the page on the same db
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { closeDatabase, openMemoryDatabase } from '../src/memory/db.mjs';
import { createMemoryMcpHandler } from '../src/memory/mcp.mjs';
import { createMemoryApiHandler } from '../src/memory/api.mjs';
import { memoryConfig } from '../src/memory/config.mjs';
import { callAnalytics } from '../src/memory/report.mjs';
import { createRealtimeServer } from '../src/realtime/server.mjs';

const CLI_PATH = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const RENDERER = fileURLToPath(new URL('../desktop/renderer/', import.meta.url));
const results = [];

function check(name, pass, evidence) {
  results.push({ name, pass: Boolean(pass), evidence });
  console.error(`${pass ? 'PASS' : 'FAIL'}  ${name}${evidence ? ` — ${evidence}` : ''}`);
}

function nearestRank(values, p) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

const home = mkdtempSync(join(tmpdir(), 'lens-verify-m34-'));
let memoryDb = null;
let serveServer = null;

try {
  memoryDb = openMemoryDatabase(join(home, 'memory.db'));
  const memory = memoryConfig({ dataDir: home, memory: null });
  const memoryApi = createMemoryApiHandler({
    db: memoryDb,
    config: memory,
    configPath: join(home, 'lens.config.json'),
    dataDir: home,
    memoryDbPath: join(home, 'memory.db'),
    onWrite: (payload) => serveServer?.broadcastMemory(payload),
  });
  const memoryMcp = createMemoryMcpHandler({ db: memoryDb, config: memory, onWrite: (payload) => serveServer?.broadcastMemory(payload) });
  serveServer = createRealtimeServer({
    dbPath: join(home, 'usage.db'),
    config: { timezone: 'Asia/Shanghai', realtime: {}, sources: {} },
    ring: { since: () => [], lastSeq: 0 },
    port: 0,
    memoryMcp,
    memoryHealth: () => ({ items: 0, pendingEmbeddings: 0, failedEmbeddings: 0, lastWrite: null }),
    memoryApi,
  });
  const port = await serveServer.listen();
  const base = `http://127.0.0.1:${port}`;

  const client = new Client({ name: 'm34-verify', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
  await client.connect(transport);
  for (let i = 0; i < 50 && !transport.sessionId; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));

  const payloadOf = (result) => JSON.parse(result.content?.[0]?.text ?? 'null');

  // --- A. nine tools, context packs, feedback records ---
  const tools = (await client.listTools()).tools.map((tool) => tool.name).sort();
  check('A1 tools/list exposes exactly the nine memory tools on the memory-only handler (serve face with usage tools is verify:m38 D1)', JSON.stringify(tools) === JSON.stringify([
    'memory_context', 'memory_delete', 'memory_feedback', 'memory_get', 'memory_list', 'memory_save', 'memory_search', 'memory_stats', 'memory_update',
  ]), `tools=${tools.join(',')}`);

  await client.callTool({ name: 'memory_save', arguments: { title: '部署方式', body: 'docker compose 单机部署' } });
  await client.callTool({ name: 'memory_save', arguments: { title: '缓存策略', body: '热点数据本地缓存五分钟' } });
  await client.callTool({ name: 'memory_save', arguments: { title: '无关条目', body: '完全不同的另一段正文' } });

  const search1 = payloadOf(await client.callTool({ name: 'memory_search', arguments: { query: '部署' } }));
  const search2 = payloadOf(await client.callTool({ name: 'memory_search', arguments: { query: '缓存' } }));
  const emptySearch = payloadOf(await client.callTool({ name: 'memory_search', arguments: { query: '青霜暗号' } }));
  const context = payloadOf(await client.callTool({ name: 'memory_context', arguments: { query: '部署方式', budget: 400 } }));
  check('A2 memory_context packs a budgeted block with a feedback handle', typeof context.queryId === 'string' && Array.isArray(context.items) && context.items.length >= 1 && context.budget === 400 && context.context.includes('部署方式'), `items=${context.items?.length}`);

  const fb1 = payloadOf(await client.callTool({ name: 'memory_feedback', arguments: { query_id: search1.queryId, item_id: search1.rows[0].id, verdict: 'helpful' } }));
  const fb2 = search1.rows[1] ? payloadOf(await client.callTool({ name: 'memory_feedback', arguments: { query_id: search1.queryId, item_id: search1.rows[1].id, verdict: 'unhelpful' } })) : { ok: true, skipped: true };
  const fb3 = payloadOf(await client.callTool({ name: 'memory_feedback', arguments: { query_id: search2.queryId, verdict: 'unhelpful' } }));
  check('A3 memory_feedback records item-level and query-level verdicts', fb1.ok === true && fb3.ok === true && (search1.rows[1] ? fb2.ok === true : true), `fb1=${fb1.ok} fb3=${fb3.ok}`);
  const fbRows = memoryDb.prepare('SELECT item_id FROM memory_feedback WHERE query_id = ? AND verdict = ?').get(search2.queryId, 'unhelpful');
  check('A4 query-level verdict stored with the item_id 0 sentinel', fbRows?.item_id === 0, `item_id=${fbRows?.item_id}`);
  const unknownFeedback = await client.callTool({ name: 'memory_feedback', arguments: { query_id: 'not-a-real-query-id', verdict: 'helpful' } });
  check('A5 unknown query_id is a tool error, not a row', unknownFeedback.isError === true, `isError=${unknownFeedback.isError}`);

  const contextAudit = memoryDb.prepare("SELECT query_id, detail FROM memory_mcp_call WHERE tool = 'memory_context' ORDER BY id DESC LIMIT 1").get();
  // 0.1.75 口径：detail 是 {input, output} 对象（入参全量、出参 id/标题/分），不再是裸 id 数组
  const contextDetail = JSON.parse(contextAudit.detail ?? '{}');
  check('A6 context call audits query_id + rank-ordered detail ids (0.1.75 input/output shape)', contextAudit.query_id === context.queryId
    && contextDetail?.input?.query === '部署方式' && contextDetail?.input?.budget === 400
    && JSON.stringify(contextDetail?.output?.items?.map((item) => item.id)) === JSON.stringify(context.items.map((item) => item.id)),
    `detail=${contextAudit.detail}`);
  const search1Audit = memoryDb.prepare('SELECT detail FROM memory_mcp_call WHERE query_id = ?').get(search1.queryId);
  const search1Detail = JSON.parse(search1Audit.detail ?? '{}');
  check('A7 search audit detail matches the returned rank order (0.1.75 input/output shape)', search1Detail?.input?.query === '部署'
    && JSON.stringify(search1Detail?.output?.rows?.map((row) => row.id)) === JSON.stringify(search1.rows.map((row) => row.id)),
    `detail=${search1Audit.detail}`);

  // --- B. three-way reconciliation: page === analytics === SQL ---
  const pageCalls = await (await fetch(`${base}/api/memory/calls`)).json();
  const analytics = callAnalytics(memoryDb);
  const sqlTotal = memoryDb.prepare('SELECT COUNT(*) AS n FROM memory_mcp_call').get().n;
  const sqlUnmatched = memoryDb.prepare("SELECT COUNT(*) AS n FROM memory_mcp_call WHERE ok = 1 AND result_count = 0 AND tool IN ('memory_search','memory_context')").get().n;
  check(
    'B1 page totals === analytics === SQL (calls, empty, unmatched)',
    pageCalls.total === analytics.total && analytics.total === sqlTotal
      && pageCalls.emptyResults === analytics.emptyResults && analytics.emptyResults === sqlUnmatched
      && Math.abs(pageCalls.emptyRate - analytics.emptyRate) < 1e-12,
    `total=${pageCalls.total} empty=${pageCalls.emptyResults}`,
  );
  const sqlOk = memoryDb.prepare('SELECT latency_ms FROM memory_mcp_call WHERE ok = 1 AND latency_ms IS NOT NULL').all().map((row) => row.latency_ms);
  check(
    'B2 latency percentiles recomputed from raw rows (nearest-rank) agree with the page',
    pageCalls.latency.p50 === nearestRank(sqlOk, 50) && pageCalls.latency.p95 === nearestRank(sqlOk, 95),
    `p50=${pageCalls.latency.p50} p95=${pageCalls.latency.p95} n=${sqlOk.length}`,
  );
  check('B3 page byClientTool / byDay / unmatched shapes present', Array.isArray(pageCalls.byClientTool) && pageCalls.byClientTool.length >= 1 && Array.isArray(pageCalls.byDay) && pageCalls.byDay.length >= 1 && Array.isArray(pageCalls.unmatched), `clientTool=${pageCalls.byClientTool.length} days=${pageCalls.byDay.length}`);

  // --- D. precision@k / MRR recomputed from the seeded ranks ---
  const expected = { precisions: [], rrs: [] };
  const recordExpectation = (searchPayload, verdictByRank) => {
    const k = searchPayload.rows.length;
    if (!k) return;
    let helpful = 0;
    let firstHelpfulRank = 0;
    searchPayload.rows.forEach((row, index) => {
      if (verdictByRank.get(index) === 'helpful') {
        helpful += 1;
        if (!firstHelpfulRank) firstHelpfulRank = index + 1;
      }
    });
    expected.precisions.push(helpful / k);
    expected.rrs.push(firstHelpfulRank ? 1 / firstHelpfulRank : 0);
  };
  const verdicts1 = new Map([[0, 'helpful']]);
  if (search1.rows[1]) verdicts1.set(1, 'unhelpful');
  recordExpectation(search1, verdicts1);
  // search2: only a query-level verdict — no item-level, no ranked contribution
  const mean = (values) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null);
  const expectP = mean(expected.precisions);
  const expectMrr = mean(expected.rrs);
  check(
    'D1 page feedback precision@k + MRR match the recomputed ranks',
    pageCalls.feedback.queries.rated === 1 && Math.abs(pageCalls.feedback.queries.precisionAtK - expectP) < 1e-12 && Math.abs(pageCalls.feedback.queries.mrr - expectMrr) < 1e-12,
    `p@k=${pageCalls.feedback.queries.precisionAtK} mrr=${pageCalls.feedback.queries.mrr}`,
  );
  check('D2 query-level verdict counts in totals only', pageCalls.feedback.totals.total === 2 + (search1.rows[1] ? 1 : 0) && pageCalls.feedback.totals.queryLevel === 1 && pageCalls.feedback.totals.itemLevel === 1 + (search1.rows[1] ? 1 : 0), `total=${pageCalls.feedback.totals.total} queryLevel=${pageCalls.feedback.totals.queryLevel}`);

  // --- E. privacy: marker absent, hashes only ---
  const pageBlob = JSON.stringify(pageCalls);
  // 0.1.75 口径：查询入参全量记录（query text 落库是拍板行为）；隐私边界收敛到
  // “检索类调用的 output 不重复条目正文”——出参只带 id/标题/分，正文按 id 回库取。
  const auditOutputBlobs = [search1Audit, contextAudit].map((row) => JSON.stringify(JSON.parse(row.detail ?? '{}')?.output ?? {}));
  check('E1 audit records query inputs (0.1.75口径) while search/context outputs never duplicate item bodies', pageBlob.includes('青霜暗号') && pageBlob.includes('部署方式')
    && auditOutputBlobs.every((blob) => !blob.includes('docker compose 单机部署') && !blob.includes('热点数据本地缓存五分钟') && !blob.includes('完全不同的另一段正文')),
    'inputs recorded, outputs carry id/title/score only');
  check('E2 unmatched list carries 64-hex hashes only', pageCalls.unmatched.length >= 1 && pageCalls.unmatched.every((row) => /^[0-9a-f]{64}$/.test(row.query_hash) && !('query' in row)), `unmatched=${pageCalls.unmatched.length}`);

  // --- F. renderer guards ---
  const js = readFileSync(join(RENDERER, 'memory.js'), 'utf8');
  const html = readFileSync(join(RENDERER, 'memory.html'), 'utf8');
  check('F1 calls view renders the M34 containers', html.includes('id="calls-unmatched"') && html.includes('id="calls-feedback"') && html.includes('id="calls-days"') && js.includes('calls-unmatched') && js.includes('precisionAtK'), 'containers + render wiring');
  check('F2 no milestone placeholder left', !html.includes('随 M34 交付'), 'placeholder removed');

  // --- G. CLI stats + eval agree with the page on the same db ---
  const env = { LENS_HOME: home };
  const statsRun = spawnSync(process.execPath, [CLI_PATH, 'memory', 'stats', '--json'], { encoding: 'utf8', env: { ...process.env, ...env }, timeout: 30000 });
  check('G1 lens memory stats exits clean and parses', statsRun.status === 0, `exit=${statsRun.status} ${statsRun.stderr.slice(0, 120)}`);
  const stats = JSON.parse(statsRun.stdout);
  check(
    'G2 CLI stats agree with the page (total, emptyRate, p50, feedback)',
    stats.calls.total === pageCalls.total && Math.abs(stats.calls.emptyRate - pageCalls.emptyRate) < 1e-12 && stats.calls.latency.p50 === pageCalls.latency.p50 && Math.abs(stats.feedback.queries.precisionAtK - pageCalls.feedback.queries.precisionAtK) < 1e-12,
    `cli total=${stats.calls.total} p50=${stats.calls.latency.p50}`,
  );
  const callsBefore = memoryDb.prepare('SELECT COUNT(*) AS n FROM memory_mcp_call').get().n;
  const evalRun = spawnSync(process.execPath, [CLI_PATH, 'memory', 'eval', '--json'], { encoding: 'utf8', env: { ...process.env, ...env }, timeout: 30000 });
  check('G3 lens memory eval exits clean and parses', evalRun.status === 0, `exit=${evalRun.status} ${evalRun.stderr.slice(0, 120)}`);
  const evalReport = JSON.parse(evalRun.stdout);
  check(
    'G4 CLI eval matches the page report and echoes candidate thresholds read-only',
    Math.abs(evalReport.queries.mrr - pageCalls.feedback.queries.mrr) < 1e-12 && evalReport.candidates.rrfK === 60 && evalReport.note.includes('read-only'),
    `mrr=${evalReport.queries.mrr} rrfK=${evalReport.candidates.rrfK}`,
  );
  check('E3 CLI outputs carry no query text either', !statsRun.stdout.includes('青霜暗号') && !evalRun.stdout.includes('青霜暗号'), 'marker absent from stats + eval');

  const callsAfter = memoryDb.prepare('SELECT COUNT(*) AS n FROM memory_mcp_call').get().n;
  check('D3 eval wrote no new call rows', callsAfter === callsBefore, `before=${callsBefore} after=${callsAfter}`);

  await client.close();

  // --- H. real serve boots with the M34 wiring ---
  const bootHome = mkdtempSync(join(tmpdir(), 'lens-verify-m34-boot-'));
  const child = spawn(process.execPath, [CLI_PATH, 'serve', '--port', '0', '--memory-db', join(bootHome, 'memory.db')], {
    env: { ...process.env, LENS_HOME: bootHome, LENS_CONFIG: join(bootHome, 'lens.config.json') },
    stdio: 'ignore',
  });
  await new Promise((resolve) => setTimeout(resolve, 2500));
  const booted = child.exitCode === null;
  child.kill('SIGTERM');
  const exitCode = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve('timeout'), 6000);
    child.on('exit', (code) => { clearTimeout(timer); resolve(code); });
  });
  check('H1 lens serve boots with the M34 surface and exits cleanly', booted && (exitCode === 0 || exitCode === null), `booted=${booted} exit=${exitCode}`);
  rmSync(bootHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
} catch (error) {
  console.error('\nVERIFY ERROR (results so far):');
  console.error(error?.stack ?? String(error));
  process.exitCode = 1;
} finally {
  try { serveServer?.close(); } catch { /* already closed */ }
  try { memoryDb && closeDatabase(memoryDb); } catch { /* closed */ }
  try { rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* leftover ok */ }
}

let failed = 0;
for (const result of results) {
  if (!result.pass) failed += 1;
}
console.log(`\nverify:m34 ${results.length - failed}/${results.length} checks passed`);
process.exit(failed === 0 ? 0 : 1);
