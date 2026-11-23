// D18 / D19 / D20 验收（docs/12-mcp-session-defects.md）
//
// 三条同文件同函数，一次改完一起验：
//   D18 会话空闲超阈不能再被删：同一 session id 回来必须照样能用，且审计落行；
//   D19 GET /health 必须只读：连续读 N 次，会话数与 id 集合不变；
//   D20 真清理必须关 transport 且只关一次：不得悬挂、不得递归删除。
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { closeDatabase, openMemoryDatabase } from '../src/memory/db.mjs';
import { closeAllMcpSessions, createMemoryMcpHandler } from '../src/memory/mcp.mjs';

function makeHome() {
  const dir = mkdtempSync(join(tmpdir(), 'lens-d18-'));
  return { dir, dbPath: join(dir, 'memory.db'), cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) };
}

// reapAfterMs 注入成极小值，让「空闲超阈」在测试里立即可达
async function start({ reapAfterMs = 1000, reapIntervalMs = null } = {}) {
  const home = makeHome();
  const db = openMemoryDatabase(home.dbPath);
  const handler = createMemoryMcpHandler({
    db,
    config: { retrieval: { topK: 8, rrfK: 60, decayHalfLifeDays: 30, projectBoost: 1.5, contextBudget: 1500 }, embedding: null },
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
      closeDatabase(db);
      home.cleanup();
    },
  };
}

async function connect(url, name) {
  const client = new Client({ name, version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(url));
  await client.connect(transport);
  for (let i = 0; i < 50 && !transport.sessionId; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(transport.sessionId, 'session id assigned after connect');
  return { client, transport, sessionId: transport.sessionId };
}

function post(url, body, sessionId) {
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

test('D18: a session idle past the roster threshold keeps working on the same session id', async () => {
  const ctx = await start({ reapAfterMs: 60 });
  try {
    const { client, sessionId } = await connect(ctx.url, 'd18-session');
    await client.callTool({ name: 'memory_save', arguments: { body: 'D18 存活验证正文' } });

    // 越过名册阈值（等价于「空闲 10 分钟」在线上发生的事）
    await new Promise((resolve) => setTimeout(resolve, 180));

    // 名册侧：过期会话从展示名单里消失（展示语义保留）
    assert.equal(ctx.handler.sessionList().length, 0, 'stale session is hidden from the roster');
    // 但 Map 里还在——这是修复的关键：名册整洁不等于会话被删
    assert.equal(ctx.handler.sessionTotal(), 1, 'stale session is still alive in the map');

    // 请求侧：同一 session id 回来，必须照样能用
    const revived = await post(ctx.url, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'memory_list', arguments: { limit: 1 } } }, sessionId);
    assert.equal(revived.status, 200, `idle session must not 404: got ${revived.status} ${revived.text.slice(0, 120)}`);
    assert.match(revived.text, /result/, 'tool result returned on the revived session');

    // 回来之后重新出现在名册里（stale 已清除）
    assert.equal(ctx.handler.sessionList().length, 1, 'session reappears once it is active again');

    // 审计必须落行——早前失败调用不留痕，正是这个缺陷最难查的地方
    const rows = ctx.db.prepare("SELECT COUNT(*) AS n FROM memory_mcp_call WHERE client = 'd18-session'").get();
    assert.ok(rows.n >= 1, 'successful call is recorded in the audit table');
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
      const res = await post(ctx.url, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'memory_list', arguments: { limit: 1 } } }, session.sessionId);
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
      const req = httpRequest({ host: target.hostname, port: target.port, path: '/mcp', method: 'DELETE', headers: { 'mcp-session-id': 'ghost-session' } }, (response) => {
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
    const a = await connect(ctx.url, 'shutdown-a');
    const b = await connect(ctx.url, 'shutdown-b');
    assert.equal(ctx.handler.sessionTotal(), 2);
    const closed = await closeAllMcpSessions(ctx.handler);
    assert.equal(closed, 2, 'both live transports closed');
    assert.equal(ctx.handler.sessionTotal(), 0, 'map emptied after shutdown close');
  } finally {
    await ctx.close();
  }
});
