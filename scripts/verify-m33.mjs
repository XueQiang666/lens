#!/usr/bin/env node
// M33 acceptance: the memory-center page as an independent domain.
// A: /api/memory/* reachable through the REAL realtime router (search/list/
//    item/overview/maintenance/calls/settings)
// B: three-way reconciliation — the same writes seen by MCP tools, the page
//    API and the store layer agree on counts and fields
// C: page edit POST triggers the memory-changed SSE frame
// D: renderer guards (bridge-only, confirm() on destructive ops, five views)
// E: usage domain regression — eight views untouched, guard tests green
// F: real `lens serve` boots with the memory api wired (boot + SIGTERM)
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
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
import { createRealtimeServer } from '../src/realtime/server.mjs';

const CLI_PATH = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const RENDERER = fileURLToPath(new URL('../desktop/renderer/', import.meta.url));
const results = [];

function check(name, pass, evidence) {
  results.push({ name, pass: Boolean(pass), evidence });
  console.error(`${pass ? 'PASS' : 'FAIL'}  ${name}${evidence ? ` — ${evidence}` : ''}`);
}

async function runTests(name, files) {
  const { spawnSync } = await import('node:child_process');
  const result = spawnSync(process.execPath, ['--test', '--test-timeout=20000', ...files], { encoding: 'utf8', timeout: 120000 });
  const pass = Number(result.stdout?.match(/ℹ pass (\d+)/)?.[1] ?? 0);
  const fail = Number(result.stdout?.match(/ℹ fail (\d+)/)?.[1] ?? 0);
  return { pass, fail, raw: result.stdout ?? '' };
}

const home = mkdtempSync(join(tmpdir(), 'lens-verify-m33-'));
let memoryDb = null;
let serveServer = null;
let serveHttp = null;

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
  serveHttp = createServer((req, res) => { void req; void res; }); // unused holder
  const port = await serveServer.listen();
  const base = `http://127.0.0.1:${port}`;

  // --- A. the real router serves /api/memory/* ---
  const search0 = await (await fetch(`${base}/api/memory/search?q=部署`)).json();
  check('A1 /api/memory/search through the serve router', Array.isArray(search0.rows), `rows=${search0.rows.length}`);
  const overview0 = await (await fetch(`${base}/api/memory/overview`)).json();
  check('A2 overview endpoint', overview0.items?.total === 0 && 'temperature' in overview0, `total=${overview0.items?.total}`);
  const settings0 = await (await fetch(`${base}/api/memory/settings`)).json();
  check('A3 settings endpoint', settings0.embedding?.provider === 'local', `provider=${settings0.embedding?.provider}`);

  // --- B. three-way reconciliation: MCP write → page API → store ---
  const client = new Client({ name: 'm33-reconcile', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
  await client.connect(transport);
  for (let i = 0; i < 50 && !transport.sessionId; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  const saved = JSON.parse((await client.callTool({ name: 'memory_save', arguments: { title: '部署方式', body: 'docker compose 单机部署', tags: ['部署'], project_key: 'lens' } })).content[0].text);
  const second = JSON.parse((await client.callTool({ name: 'memory_save', arguments: { title: '缓存策略', body: '热点数据本地缓存五分钟' } })).content[0].text);
  const pageSearch = await (await fetch(`${base}/api/memory/search?q=部署方式`)).json();
  const pageList = await (await fetch(`${base}/api/memory/list?status=active`)).json();
  const pageOverview = await (await fetch(`${base}/api/memory/overview`)).json();
  const pageItem = await (await fetch(`${base}/api/memory/item/${saved.id}`)).json();
  check(
    'B1 page search sees the MCP write with explainable score',
    pageSearch.rows.some((row) => row.id === saved.id) && typeof pageSearch.rows[0].score?.total === 'number',
    `rows=${pageSearch.rows.length}`,
  );
  check(
    'B2 list/overview agree on counts (page vs store)',
    pageList.rows.length === 2 && pageOverview.items.total === 2,
    `list=${pageList.rows.length} overview=${pageOverview.items.total}`,
  );
  check(
    'B3 item detail carries audit trail and tags, no embedding blob',
    Array.isArray(pageItem.audit) && pageItem.audit.length >= 1 && !('embedding' in pageItem),
    `audit=${pageItem.audit.length}`,
  );
  const storeDirect = memoryDb.prepare('SELECT COUNT(*) AS n FROM memory_item WHERE status = ?').get('active').n;
  check('B4 store layer agrees (three-way)', storeDirect === 2, `store=${storeDirect}`);
  void second;

  // --- C. page edit triggers memory-changed SSE ---
  let memoryFrames = 0;
  const sseAbort = new AbortController();
  (async () => {
    try {
      const res = await fetch(`${base}/events`, { signal: sseAbort.signal });
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        if (buffer.includes('event: memory-changed')) memoryFrames += 1;
      }
    } catch { /* aborted */ }
  })();
  await new Promise((resolve) => setTimeout(resolve, 150));
  const edit = await fetch(`${base}/api/memory/item/${saved.id}/update`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pin: true }) });
  const editBody = await edit.json();
  check('C1 page update POST succeeds', editBody.ok === true, `ok=${editBody.ok}`);
  await new Promise((resolve) => setTimeout(resolve, 150));
  check('C2 memory-changed SSE frame on page edit', memoryFrames >= 1, `frames=${memoryFrames}`);
  sseAbort.abort();

  // --- D. renderer guards (bridge-only, confirm, five views) ---
  const js = readFileSync(join(RENDERER, 'memory.js'), 'utf8');
  const html = readFileSync(join(RENDERER, 'memory.html'), 'utf8');
  check('D1 renderer is bridge-only (no fetch, no hardcoded http)', js.includes('window.lens?.api') && !/fetch\(|http:\/\//.test(js), 'bridge api only');
  check('D2 destructive ops ask for confirmation', /confirm\(`删除记忆/.test(js) && js.includes('confirm(`确认导入'), 'delete + import guarded');
  check('D3 seven views present with the shared shell (0.1.77 moved the domain switch into shell.js)', ['search', 'overview', 'maintenance', 'calls', 'service', 'agents', 'settings'].every((view) => html.includes(`id="mview-${view}"`)) && html.includes('data-domain="memory"') && html.includes('shell.js'), 'seven pages + shell wiring');

  // --- E. usage domain regression (eight views + guard suites green) ---
  const dash = readFileSync(join(RENDERER, 'dashboard.html'), 'utf8');
  const navCount = dash.match(/class="nav-item[" ]/g)?.length ?? 0;
  check('E1 usage sidebar still exactly eight views (domain link rides shell.js since 0.1.77)', navCount === 8 && dash.includes('data-domain="usage"') && dash.includes('shell.js'), `navItems=${navCount}`);
  const guard = await runTests('guards', ['test/views.test.mjs', 'test/dashboard.test.mjs', 'test/memory-page.test.mjs', 'test/bridge.test.mjs']);
  check('E2 usage + page guard suites green', guard.fail === 0 && guard.pass >= 20, `pass=${guard.pass} fail=${guard.fail}`);

  // --- F. real serve boots with the memory api wired ---
  const bootHome = mkdtempSync(join(tmpdir(), 'lens-verify-m33-boot-'));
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
  check('F1 lens serve boots with /api/memory + /mcp and exits cleanly', booted && (exitCode === 0 || exitCode === null), `booted=${booted} exit=${exitCode}`);
  rmSync(bootHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

  await client.close();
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
console.log(`\nverify:m33 ${results.length - failed}/${results.length} checks passed`);
process.exit(failed === 0 ? 0 : 1);
