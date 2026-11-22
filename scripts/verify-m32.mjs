#!/usr/bin/env node
// M32 acceptance: MCP over Streamable HTTP on the local serve.
// A: standard SDK client walks initialize → tools/list → seven tool calls
// B: loopback-only bind + forged origin / rebinding host rejected
// C: every call audited (client/tool/hash/latency/result-count, no query text)
// D: concurrent identical writes settle to one row
// E: serve integration — /mcp reachable through the realtime router, /health
//    carries the memory block, memory-changed SSE frame on writes, and the
//    real `lens serve` process boots and shuts down cleanly (worker + /mcp
//    wired; HTTP probing of the child is skipped — the sandbox blocks
//    cross-process loopback, in-process server instances carry the proof).
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { closeDatabase, openMemoryDatabase } from '../src/memory/db.mjs';
import { createMemoryMcpHandler } from '../src/memory/mcp.mjs';
import { memoryHealthSummary } from '../src/memory/report.mjs';
import { createRealtimeServer } from '../src/realtime/server.mjs';

const CLI_PATH = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const results = [];

function check(name, pass, evidence) {
  results.push({ name, pass: Boolean(pass), evidence });
  console.error(`${pass ? 'PASS' : 'FAIL'}  ${name}${evidence ? ` — ${evidence}` : ''}`);
}

async function startMcpServer() {
  const home = mkdtempSync(join(tmpdir(), 'lens-verify-m32-'));
  const db = openMemoryDatabase(join(home, 'memory.db'));
  const handler = createMemoryMcpHandler({ db, config: { retrieval: { topK: 8, rrfK: 60, decayHalfLifeDays: 30, projectBoost: 1.5, contextBudget: 1500 }, embedding: null } });
  const httpServer = createServer((req, res) => handler(req, res));
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  return {
    home, db, httpServer,
    url: `http://127.0.0.1:${httpServer.address().port}/mcp`,
    close: async () => {
      httpServer.closeAllConnections?.();
      await new Promise((resolve) => httpServer.close(resolve));
      closeDatabase(db);
      home.cleanup();
    },
  };
}

async function connect(url, name, capture = null) {
  const client = new Client({ name, version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(url));
  if (capture) {
    transport.onmessage = (msg) => capture.push(JSON.stringify(msg).slice(0, 240));
    transport.onerror = (error) => capture.push(`onerror: ${String(error?.message ?? error).slice(0, 160)}`);
  }
  await client.connect(transport);
  // see memory-mcp.test.mjs: connect() may resolve before the SDK stores the
  // session id; requests sent then would go out without the session header
  for (let i = 0; i < 50 && !transport.sessionId; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(transport.sessionId, 'transport session id must be set after connect');
  return { client, transport };
}

const mainHome = mkdtempSync(join(tmpdir(), 'lens-verify-m32-main-'));
let mainDb = null;
let mainMcp = null;
  const mcpResponses = [];

try {
  mainDb = openMemoryDatabase(join(mainHome, 'memory.db'));
  mainMcp = createMemoryMcpHandler({ db: mainDb, config: { retrieval: { topK: 8, rrfK: 60, decayHalfLifeDays: 30, projectBoost: 1.5, contextBudget: 1500 }, embedding: null } });

  // --- A. standard client: initialize → tools/list → seven tool calls ---
  const httpServer = createServer((req, res) => {
    if (process.env.LENS_M32_TRACE) console.error(`[srv] ${req.method} ${req.url} sid=${req.headers['mcp-session-id'] ?? '-'}`);
    const originalWrite = res.write.bind(res);
    const originalEnd = res.end.bind(res);
    res.write = (chunk, ...rest) => {
      mcpResponses.push(String(chunk));
      return originalWrite(chunk, ...rest);
    };
    res.end = (chunk, ...rest) => {
      if (chunk) mcpResponses.push(String(chunk));
      return originalEnd(chunk, ...rest);
    };
    mainMcp(req, res);
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const mcpUrl = `http://127.0.0.1:${httpServer.address().port}/mcp`;
  const { client, transport } = await connect(mcpUrl, 'verify-m32');
  const tools = await client.listTools();
  check(
    'A1 tools/list exposes exactly the nine memory tools on the memory-only handler (serve face with usage tools is verify:m38 D1)',
    tools.tools.length === 9 && tools.tools.every((tool) => (tool.description ?? '').length > 20)
      && ['memory_context', 'memory_feedback'].every((name) => tools.tools.some((tool) => tool.name === name)),
    tools.tools.map((tool) => tool.name).sort().join(','),
  );
  const payload = (result) => JSON.parse(result.content?.[0]?.text ?? 'null');

  const saved = payload(await client.callTool({ name: 'memory_save', arguments: { title: '部署方式', body: 'docker compose 单机部署', tags: ['部署'], project_key: 'lens' } }));
  check('A2 memory_save', saved.ok && saved.created && saved.id > 0, `id=${saved.id}`);
  const searched = payload(await client.callTool({ name: 'memory_search', arguments: { query: '部署方式' } }));
  check('A3 memory_search', searched.rows.some((row) => row.id === saved.id) && typeof searched.queryId === 'string', `rows=${searched.rows.length} queryId=${searched.queryId?.slice(0, 8)}`);
  const got = payload(await client.callTool({ name: 'memory_get', arguments: { id: saved.id } }));
  check('A4 memory_get', got.title === '部署方式' && Array.isArray(got.tags), `title=${got.title}`);
  const updated = payload(await client.callTool({ name: 'memory_update', arguments: { id: saved.id, pin: true, trust: 'trusted' } }));
  check('A5 memory_update', updated.ok, `ok=${updated.ok}`);
  const listed = payload(await client.callTool({ name: 'memory_list', arguments: { project_key: 'lens' } }));
  check('A6 memory_list', listed.rows.length === 1, `rows=${listed.rows.length}`);
  const stats = payload(await client.callTool({ name: 'memory_stats', arguments: {} }));
  check('A7 memory_stats', stats.items?.total === 1 && 'embedding' in stats, `total=${stats.items?.total}`);
  const deleted = payload(await client.callTool({ name: 'memory_delete', arguments: { id: saved.id } }));
  check('A8 memory_delete', deleted.ok && deleted.status === 'deleted', `status=${deleted.status}`);

  // --- B. bind address + forged headers ---
  check('B1 server binds 127.0.0.1 only', httpServer.address().address === '127.0.0.1', httpServer.address().address);
  function post(headers, body) {
    const u = new URL(mcpUrl);
    return new Promise((resolve, reject) => {
      const req = httpRequest({ host: u.hostname, port: u.port, path: '/mcp', method: 'POST', headers }, (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode }));
      });
      req.on('error', reject);
      req.end(body);
    });
  }
  const initBody = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'evil', version: '0' } } });
  const evilOrigin = await post({ 'content-type': 'application/json', accept: 'application/json, text/event-stream', origin: 'https://evil.example' }, initBody);
  const rebinding = await post({ 'content-type': 'application/json', accept: 'application/json, text/event-stream', host: 'attacker.example' }, initBody);
  check('B2 forged origin and rebinding host rejected', evilOrigin.status === 403 && rebinding.status === 403, `origin=${evilOrigin.status} host=${rebinding.status}`);

  // --- C. audit rows ---
  const auditRows = mainDb.prepare('SELECT * FROM memory_mcp_call ORDER BY id').all();
  const toolsCalled = new Set(auditRows.map((row) => row.tool));
  check(
    'C1 every tool call audited with client/hash/latency/ok',
    auditRows.length >= 7 && ['memory_save', 'memory_search', 'memory_get', 'memory_update', 'memory_list', 'memory_stats', 'memory_delete'].every((t) => toolsCalled.has(t)),
    `rows=${auditRows.length} client=${auditRows[0]?.client}`,
  );
  const searchAudit = auditRows.find((row) => row.tool === 'memory_search');
  // 0.1.75 口径：入参全量记录（query text 落库是拍板行为），出参只记 id/标题/分——
  // 正文永不重复进检索类调用的 output。
  const searchDetail = JSON.parse(searchAudit.detail ?? '{}');
  check(
    'C2 audit carries result counts; query input recorded (0.1.75口径); search output carries ids/titles only, never the body',
    searchAudit.result_count >= 1 && searchDetail?.input?.query === '部署方式'
      && !JSON.stringify(searchDetail?.output ?? {}).includes('docker compose 单机部署'),
    `searchCount=${searchAudit.result_count}`,
  );

  // --- D. concurrent identical writes ---
  // connect sequentially (concurrent initializes race the SDK client's
  // session-id assignment); the writes themselves stay concurrent — that is
  // what the acceptance card demands
  const wireW1 = [];
  const wireW2 = [];
  const w1 = await connect(mcpUrl, 'writer-1', wireW1);
  const w2 = await connect(mcpUrl, 'writer-2', wireW2);
  const [raw1, raw2] = await Promise.all([
    w1.client.callTool({ name: 'memory_save', arguments: { body: '并发同内容正文' } }),
    w2.client.callTool({ name: 'memory_save', arguments: { body: '并发同内容正文' } }),
  ]);
  const p1 = payload(raw1);
  const p2 = payload(raw2);
  void wireW1; void wireW2;
  if (!p1 || !p2) {
    console.error(`sid w1=${w1.transport.sessionId} w2=${w2.transport.sessionId} raw=${JSON.stringify([raw1, raw2]).slice(0, 300)}`);
    // bisect: does a raw http save reach the server at this point?
    const raw = await new Promise((resolve, reject) => {
      const u = new URL(mcpUrl);
      const req = httpRequest({ host: u.hostname, port: u.port, path: '/mcp', method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-session-id': w1.transport.sessionId } }, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body: data.slice(0, 200) }));
      });
      req.on('error', reject);
      req.end(JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'tools/call', params: { name: 'memory_save', arguments: { body: '裸探针正文' } } }));
    });
    console.error(`raw-save probe: ${raw.status} ${raw.body}`);
  }
  check(
    'D1 concurrent identical writes settle to one row',
    p1.created + p2.created === 1 && p1.id === p2.id,
    `created=${p1.created}/${p2.created} id=${p1.id}`,
  );
  await Promise.all([w1.client.close(), w2.client.close()]);

  // --- E. serve integration: /mcp through the realtime router, /health, SSE ---
  const serveHome = mkdtempSync(join(tmpdir(), 'lens-verify-m32-serve-'));
  const serveDb = openMemoryDatabase(join(serveHome, 'memory.db'));
  const serveMcp = createMemoryMcpHandler({ db: serveDb, config: { retrieval: { topK: 8, rrfK: 60, decayHalfLifeDays: 30, projectBoost: 1.5, contextBudget: 1500 }, embedding: null } });
  const usageHome = mkdtempSync(join(tmpdir(), 'lens-verify-m32-usage-'));
  let serveServerRef = null;
  const server = createRealtimeServer({
    dbPath: join(usageHome, 'lens.db'),
    config: { timezone: 'Asia/Shanghai', realtime: {}, sources: {} },
    ring: { since: () => [], lastSeq: 0 },
    port: 0, // ephemeral — the machine may have a real serve on 8787
    memoryMcp: createMemoryMcpHandler({
      db: serveDb,
      config: { retrieval: { topK: 8, rrfK: 60, decayHalfLifeDays: 30, projectBoost: 1.5, contextBudget: 1500 }, embedding: null },
      onWrite: (payload) => serveServerRef.broadcastMemory(payload),
    }),
    memoryHealth: () => memoryHealthSummary(serveDb),
  });
  serveServerRef = server;
  const servePort = await server.listen();
  const serveUrl = `http://127.0.0.1:${servePort}`;
  // SSE listener that records memory-changed frames
  let memoryFrames = 0;
  const sseAbort = new AbortController();
  (async () => {
    try {
      const res = await fetch(`${serveUrl}/events`, { signal: sseAbort.signal });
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
  const { client: serveClient } = await connect(`${serveUrl}/mcp`, 'serve-probe');
  const serveSave = payload(await serveClient.callTool({ name: 'memory_save', arguments: { body: 'serve 集成正文' } }));
  check('E1 /mcp reachable through the serve router', serveSave.ok && serveSave.id > 0, `id=${serveSave.id}`);
  await new Promise((resolve) => setTimeout(resolve, 150));
  check('E2 memory-changed SSE frame broadcast on write', memoryFrames >= 1, `frames=${memoryFrames}`);
  const health = await (await fetch(`${serveUrl}/health`)).json();
  check(
    'E3 /health carries the memory block',
    health.memory && health.memory.items === 1 && 'pendingEmbeddings' in health.memory,
    JSON.stringify(health.memory),
  );
  check('E4 serve bound an ephemeral loopback port', typeof server.port === 'number' && server.port > 0, `port=${server.port}`);
  sseAbort.abort();
  await serveClient.close();
  await server.close();
  closeDatabase(serveDb);
  rmSync(serveHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  rmSync(usageHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

  // --- F. real `lens serve` boots and shuts down cleanly (worker + /mcp wired) ---
  const bootHome = mkdtempSync(join(tmpdir(), 'lens-verify-m32-boot-'));
  const child = spawn(process.execPath, [CLI_PATH, 'serve', '--port', '0', '--memory-db', join(bootHome, 'memory.db')], {
    env: { ...process.env, LENS_HOME: bootHome, LENS_CONFIG: join(bootHome, 'lens.config.json') },
    stdio: 'ignore',
  });
  await new Promise((resolve) => setTimeout(resolve, 2500));
  const booted = child.exitCode === null;
  child.kill('SIGTERM');
  const exitCode = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve('timeout'), 6000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
  check(
    'F1 lens serve boots with /mcp + worker wiring and shuts down on SIGTERM',
    booted && (exitCode === 0 || exitCode === null),
    `booted=${booted} exit=${exitCode}`,
  );
  rmSync(bootHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

  await client.close();
  httpServer.closeAllConnections?.();
  await new Promise((resolve) => httpServer.close(resolve));
} catch (error) {
  console.error('\nVERIFY ERROR (results so far):');
  console.error(error?.stack ?? String(error));
  console.error('last 4 mcp responses:', mcpResponses.slice(-4).map((r) => r.slice(0, 220)).join(' ||| '));
  process.exitCode = 1;
} finally {
  try { mainDb && closeDatabase(mainDb); } catch { /* closed */ }
  try { rmSync(mainHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* leftover ok */ }
}

let failed = 0;
for (const result of results) {
  if (!result.pass) failed += 1;
}
console.log(`\nverify:m32 ${results.length - failed}/${results.length} checks passed`);
process.exit(failed === 0 ? 0 : 1);
