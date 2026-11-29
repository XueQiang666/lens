// MCP 会话验收：空闲只标记不删（D18）、健康读取无副作用（D19）、真清理只关
// 一次（D20）、serve 重启后的旧 id 自描述且可自愈（D22）。
//
// 这里跑的是用量 MCP（src/mcp/usage.mjs）。会话表与工具面无关，同一套逻辑
// 曾经承载记忆工具；记忆中心删除后只保留 usage_report / usage_query。
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { openDatabase } from '../src/db/index.mjs';
import { closeAllMcpSessions, createUsageMcpHandler, validateMcpOrigin } from '../src/mcp/usage.mjs';
import { TEST_AUTH_TOKEN, authHeaders } from './helpers.mjs';

function makeHome() {
  const dir = mkdtempSync(join(tmpdir(), 'lens-mcp-session-'));
  return { dir, dbPath: join(dir, 'usage.db'), cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) };
}

// reapAfterMs 注入成极小值，让「空闲超阈」在测试里立即可达。
async function start({ reapAfterMs = 1000, reapIntervalMs = null } = {}) {
  const home = makeHome();
  const db = openDatabase(home.dbPath);
  const handler = createUsageMcpHandler({
    usageDb: db,
    usageConfig: { timezone: 'UTC' },
    authToken: TEST_AUTH_TOKEN,
    reapAfterMs,
    reapIntervalMs,
  });
  const server = createServer((req, res) => handler(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  return {
    home, db, server, url, handler,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      db.close();
      home.cleanup();
    },
  };
}

async function connect(url, name) {
  const client = new Client({ name, version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: authHeaders() } });
  await client.connect(transport);
  for (let i = 0; i < 50 && !transport.sessionId; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(transport.sessionId, 'session id assigned after connect');
  return { client, transport, sessionId: transport.sessionId };
}

function post(url, body, sessionId, { authorized = true } = {}) {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: target.hostname,
      port: target.port,
      path: '/mcp',
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(authorized ? authHeaders() : {}),
        ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
      },
    }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

const REPORT_CALL = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'usage_report', arguments: { kind: 'source' } } };

test('S06 MCP origin validation matches the strict loopback host and port policy', () => {
  const valid = { headers: { host: '127.0.0.1:8787', origin: 'http://127.0.0.1:8787' }, socket: { localPort: 8787 } };
  assert.equal(validateMcpOrigin(valid), true);
  assert.equal(validateMcpOrigin({ ...valid, headers: { ...valid.headers, origin: 'null' } }), false);
  assert.equal(validateMcpOrigin({ ...valid, headers: { ...valid.headers, origin: 'http://127.0.0.1:9999' } }), false);
  assert.equal(validateMcpOrigin({ ...valid, headers: { ...valid.headers, origin: 'ftp://127.0.0.1:8787' } }), false);
  assert.equal(validateMcpOrigin({ ...valid, headers: { ...valid.headers, host: '127.0.0.1:9999' } }), false);
  assert.equal(validateMcpOrigin({ ...valid, headers: { ...valid.headers, 'sec-fetch-site': 'cross-site' } }), false);
});

test('D35 MCP rejects tokenless requests and accepts the boot token', async () => {
  const ctx = await start();
  try {
    const denied = await post(ctx.url, REPORT_CALL, undefined, { authorized: false });
    assert.equal(denied.status, 401);
    const { client } = await connect(ctx.url, 'd35-authorized');
    const result = await client.callTool({ name: 'usage_report', arguments: { kind: 'source' } });
    assert.ok(result.content.length > 0);
    await client.close();
  } finally {
    await ctx.close();
  }
});

test('D18: a session idle past the roster threshold keeps working on the same session id', async () => {
  const ctx = await start({ reapAfterMs: 60 });
  try {
    const { client, sessionId } = await connect(ctx.url, 'd18-session');
    await client.callTool({ name: 'usage_report', arguments: { kind: 'source' } });

    // 越过名册阈值（等价于「空闲 10 分钟」在线上发生的事）
    await new Promise((resolve) => setTimeout(resolve, 180));

    // 名册侧：过期会话从展示名单里消失（展示语义保留）
    assert.equal(ctx.handler.sessionList().length, 0, 'stale session is hidden from the roster');
    // 但 Map 里还在——这是修复的关键：名册整洁不等于会话被删
    assert.equal(ctx.handler.sessionTotal(), 1, 'stale session is still alive in the map');

    // 请求侧：同一 session id 回来，必须照样能用
    const revived = await post(ctx.url, REPORT_CALL, sessionId);
    assert.equal(revived.status, 200, `idle session must not 404: got ${revived.status} ${revived.text.slice(0, 120)}`);
    assert.match(revived.text, /result/, 'tool result returned on the revived session');

    // 回来之后重新出现在名册里（stale 已清除）
    assert.equal(ctx.handler.sessionList().length, 1, 'session reappears once it is active again');
  } finally {
    await ctx.close();
  }
});

test('D19: reading /health repeatedly never changes session state (GET must be side-effect free)', async () => {
  const ctx = await start({ reapAfterMs: 60 });
  try {
    const a = await connect(ctx.url, 'd19-a');
    const b = await connect(ctx.url, 'd19-b');
    const idsBefore = [a.sessionId, b.sessionId];
    const totalBefore = ctx.handler.sessionTotal();

    // 越过阈值，让「如果还是老实现，这里就会开始删」
    await new Promise((resolve) => setTimeout(resolve, 180));

    // 反复读健康数据源（线上是 GET /health → sessionCount + sessionList）
    for (let i = 0; i < 20; i += 1) {
      ctx.handler.sessionCount();
      ctx.handler.sessionList();
    }

    assert.equal(ctx.handler.sessionTotal(), totalBefore, '20 reads must not delete any session');
    // 两个会话都还能用（真删的话这里会 404）
    for (const session of [a, b]) {
      const res = await post(ctx.url, REPORT_CALL, session.sessionId);
      assert.equal(res.status, 200, `session must survive repeated health reads: got ${res.status}`);
    }
    assert.deepEqual([a.sessionId, b.sessionId], idsBefore, 'session ids unchanged by health reads');

    // 名册隐藏语义不回退——必须再等越过阈值：上面的 post 已把 lastSeenAt 刷新了
    await new Promise((resolve) => setTimeout(resolve, 180));
    assert.equal(ctx.handler.sessionList().length, 0, 'roster still hides stale sessions');
    // 但隐藏不等于删除
    assert.equal(ctx.handler.sessionTotal(), totalBefore, 'hidden sessions are still alive');
  } finally {
    await ctx.close();
  }
});

test('D20: real reaping closes the transport exactly once and drops the map entry', async () => {
  const ctx = await start({ reapAfterMs: 60 });
  try {
    const a = await connect(ctx.url, 'd20-a');
    // spy 必须包服务端那条会话的 transport（reap 关的是它），不是客户端对象
    const serverSession = ctx.handler.sessionTransports().find((entry) => entry.sessionId === a.sessionId);
    assert.ok(serverSession, 'server-side session is observable through the handler');
    const closeCalls = [];
    const originalClose = serverSession.transport.close.bind(serverSession.transport);
    serverSession.transport.close = async () => {
      closeCalls.push(Date.now());
      return originalClose();
    };

    // 越过真清理窗口（REAP = 6 × 阈值）
    await new Promise((resolve) => setTimeout(resolve, 60 * 6 + 120));

    const closed = await ctx.handler.reapSessions();
    assert.ok(closed >= 1, 'reaper closes at least the expired session');
    assert.equal(closeCalls.length, 1, 'transport.close() runs exactly once (no double-close)');
    assert.equal(ctx.handler.sessionTotal(), 0, 'map entry dropped after close');

    // 再跑一次清理不应重复关闭（已 closed 的跳过）
    await ctx.handler.reapSessions();
    assert.equal(closeCalls.length, 1, 'second reap does not close an already-closed session');
  } finally {
    await ctx.close();
  }
});

test('D20: DELETE still reaps and keeps its own error code for unknown sessions', async () => {
  const ctx = await start({ reapAfterMs: 60 });
  try {
    const a = await connect(ctx.url, 'd20-delete');
    await a.transport.terminateSession();
    for (let i = 0; i < 20 && ctx.handler.sessionTotal() > 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(ctx.handler.sessionTotal(), 0, 'DELETE-terminated session is reaped');

    // DELETE 的未知会话错误码是 -32601（与 POST 的 -32000 不同源，不得混同）
    const target = new URL(ctx.url);
    const res = await new Promise((resolve, reject) => {
      const req = httpRequest({ host: target.hostname, port: target.port, path: '/mcp', method: 'DELETE', headers: { 'mcp-session-id': 'ghost-session', ...authHeaders() } }, (response) => {
        let text = '';
        response.on('data', (chunk) => { text += chunk; });
        response.on('end', () => resolve({ status: response.statusCode, text }));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(res.status, 404, 'unknown session DELETE is a 404');
    assert.match(res.text, /-32601/, 'DELETE keeps error code -32601');
  } finally {
    await ctx.close();
  }
});

test('D20: closeAllMcpSessions closes every live transport on shutdown', async () => {
  const ctx = await start({ reapAfterMs: 60 });
  try {
    await connect(ctx.url, 'shutdown-a');
    await connect(ctx.url, 'shutdown-b');
    assert.equal(ctx.handler.sessionTotal(), 2);
    const closed = await closeAllMcpSessions(ctx.handler);
    assert.equal(closed, 2, 'both live transports closed');
    assert.equal(ctx.handler.sessionTotal(), 0, 'map emptied after shutdown close');
  } finally {
    await ctx.close();
  }
});

// D22（2026-11-23）：会话表只在进程内存里，serve 重启后旧 session id 全部失配。
// 客户端拿着旧 id 调工具会拿到 404（SDK 表现为 Session terminated）。两条
// 行为必须锁住：① 404 要带「重置/重连」语义，不能只是一句 session not found；
// ② 旧 id 重新 initialize 能自愈（服务端本来就有这个能力，别被后续改动破坏）。
test('D22: stale session id after a restart is self-describing and recoverable', async () => {
  const ctx = await start({ reapAfterMs: 60 });
  try {
    // 模拟「serve 重启过」：这个 id 从未在本进程里建立
    const staleId = '11111111-2222-4333-8444-555555555555';

    const rejected = await post(ctx.url, { ...REPORT_CALL, id: 9 }, staleId);
    assert.equal(rejected.status, 404, 'unknown session stays a 404');
    // 错误码不得改变（D18 已确立 -32000；DELETE 分支的 -32601 另测）
    assert.match(rejected.text, /-32000/, 'POST keeps error code -32000');
    // ② 必须自带重连语义，客户端与人都不该只看到一句 session not found
    assert.match(rejected.text, /"reset":true/, '404 tells the client this is resettable');
    assert.match(rejected.text, /reinitialize/, '404 names the next action');
    assert.match(rejected.text, /restart/i, '404 explains the usual cause (serve restart)');

    // 观测口给 /health 用：计数可读、按被拒客户端归并
    const stats = ctx.handler.sessionResets();
    assert.equal(stats.observed, 1, 'one stale-id rejection observed');
    assert.equal(stats.rejected, 1, 'rejection counter incremented');
    assert.equal(stats.rejectedByClient['unknown-session'], 1, 'rejection is bucketed by placeholder client');
    assert.ok(stats.lastRejectedAt, 'last rejection timestamp recorded');

    // ③ 自愈：带旧 id 重新 initialize 仍应成功（那个 id 会被忽略），随后能用
    const reinit = await post(ctx.url, {
      jsonrpc: '2.0', id: 10, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'd22-reinit', version: '0' } },
    }, staleId);
    assert.equal(reinit.status, 200, `re-initialize with a stale id must recover: got ${reinit.status} ${reinit.text.slice(0, 120)}`);

    // 裸调用（无 session id）是 400，且同样带初始化语义
    const bare = await post(ctx.url, { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'usage_report', arguments: {} } });
    assert.equal(bare.status, 400, 'no session id on a non-initialize request is a 400');
    assert.match(bare.text, /"reset":true/, 'bare 400 also carries reset semantics');
    assert.match(bare.text, /initialize/, 'bare 400 names the next action');
  } finally {
    await ctx.close();
  }
});
