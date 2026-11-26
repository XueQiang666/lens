// MCP Streamable-HTTP surface for the local usage library, mounted on the
// local serve at /mcp (loopback only). Read-only: usage_report / usage_query
// share the same engine, flags and values as `lens report`, `lens query` and
// the dashboard. The official SDK owns the protocol; this module owns session
// bookkeeping and the Origin/Host checks the MCP spec recommends for local
// servers (DNS rebinding / malicious-page cross-origin POST).
import { randomUUID } from 'node:crypto';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

import { buildQuery, buildReport, listDimensions } from '../report/engine.mjs';
import { requestAuthenticated } from '../realtime/http-auth.mjs';

const INSTRUCTIONS = [
  'lens usage: read-only token / cost / latency reports over this machine\'s local usage library.',
  'Use usage_report when the user asks how many tokens or how much money a project, model, editor or time range burned, or wants top project/model breakdowns.',
  'Use usage_query to inspect the individual requests behind a report number: tokens, latency, model, project, session, stop reason.',
  'Numbers carry per-source calibers (recorded vs estimated); cross-source token sums are intentionally not provided.',
].join(' ');

function jsonResult(payload) {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }] };
}

export function validateMcpOrigin(req) {
  const origin = req.headers.origin;
  if (origin && origin !== 'null') {
    try {
      const parsed = new URL(origin);
      if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') return false;
    } catch {
      return false;
    }
  }
  const host = req.headers.host;
  if (!host) return false;
  const hostname = host.split(':')[0];
  return hostname === '127.0.0.1' || hostname === 'localhost';
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1024 * 1024) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      data += chunk;
    });
    req.on('end', () => {
      if (!data) return resolve(null);
      try {
        resolve(JSON.parse(data));
      } catch {
        resolve(null);
      }
    });
    req.on('error', reject);
  });
}

export const REPORT_KINDS = ['hourly', 'daily', 'weekly', 'monthly', 'source', 'model', 'project', 'session', 'agent', 'reconcile', 'latency', 'heatmap', 'composition', 'status', 'cost', 'billing', 'matrix'];
export const SORTABLE_USAGE_COLUMNS = ['ts_utc', 'total_tokens', 'input_tokens', 'cache_read_tokens', 'output_tokens', 'reasoning_tokens', 'ttft_ms', 'duration_ms', 'output_tps', 'credits'];

// MCP 入参 → buildFilters/buildQuery 的 flags（flagString 只认字符串，snake_case
// 映射到 CLI 的 kebab-case 旗标；空值跳过以保持“未传 = 不过滤”）。
export function mapUsageFlags(args) {
  const flags = {};
  for (const [key, value] of Object.entries(args ?? {})) {
    if (value === undefined || value === null || value === '') continue;
    flags[key.replaceAll('_', '-')] = String(value);
  }
  return flags;
}

function registerTools(server, { usageDb, usageConfig }) {
  server.registerTool('usage_report', {
    title: 'Query token usage reports',
    description: 'Aggregate token / cost / latency reports from the local usage library — same engine and calibers as `lens report` and the dashboard. Use when the user asks how many tokens or money a project, model, editor or time range burned, or wants top project/model breakdowns. Numbers carry per-source calibers (recorded vs estimated); cross-source token sums are intentionally not provided.',
    inputSchema: {
      kind: z.enum(REPORT_KINDS).optional().describe('Report kind (default source)'),
      range: z.string().max(16).optional().describe('today | 7d | 30d | all | Nd (default all)'),
      source: z.string().max(40).optional().describe('Editor source id (zcode / dsh / raccoon / ...)'),
      model: z.string().max(120).optional().describe('Display or raw model name'),
      project: z.string().max(200).optional().describe('Normalized project key, e.g. d-workspace-lens'),
      session: z.string().max(200).optional(),
      agent: z.string().max(40).optional(),
      status: z.string().max(40).optional(),
      with_dimensions: z.boolean().optional().describe('Also include the dimension lists (editors / models / projects)'),
    },
  }, async (args) => {
    const flags = mapUsageFlags(args);
    const report = buildReport(usageDb, { kind: args.kind ?? 'source', flags, config: usageConfig });
    const payload = { ...report };
    if (args.with_dimensions) payload.dimensions = listDimensions(usageDb, usageConfig);
    return jsonResult(payload);
  });

  server.registerTool('usage_query', {
    title: 'Drill into usage request rows',
    description: 'Request-level drill-down over the local usage library — same engine as `lens query` and the dashboard drill-downs. Use to inspect the individual requests behind a report number: tokens, latency, model, project, session, stop reason.',
    inputSchema: {
      range: z.string().max(16).optional().describe('today | 7d | 30d | all | Nd (default all)'),
      source: z.string().max(40).optional(),
      model: z.string().max(120).optional(),
      project: z.string().max(200).optional().describe('Normalized project key'),
      session: z.string().max(200).optional(),
      agent: z.string().max(40).optional(),
      status: z.string().max(40).optional(),
      stop_reason: z.string().max(60).optional(),
      quality: z.string().max(40).optional().describe('token_quality filter (recorded / estimated / approx)'),
      timing_quality: z.string().max(40).optional(),
      rows: z.boolean().optional().describe('Include request rows (default true)'),
      limit: z.number().int().min(1).max(1000).optional().describe('Row cap (default 20, engine max 10000)'),
      sort: z.enum(SORTABLE_USAGE_COLUMNS).optional(),
      order: z.enum(['asc', 'desc']).optional(),
    },
  }, async (args) => {
    const flags = mapUsageFlags(args);
    if (args.rows !== false) flags.rows = '1';
    return jsonResult(buildQuery(usageDb, { flags, config: usageConfig }));
  });
}

// reapAfterMs 只为验收可注入（默认 10 分钟）。它同时决定名册阈值，真清理窗口 = 6 倍。
export function createUsageMcpHandler({ usageDb, usageConfig, authToken = null, reapAfterMs = null, reapIntervalMs = null } = {}) {
  if (!usageDb) throw new TypeError('createUsageMcpHandler requires usageDb');
  if (!usageConfig) throw new TypeError('createUsageMcpHandler requires usageConfig');
  const sessions = new Map();

  // D22（2026-11-23）：会话表只活在进程内存里——serve 一重启，所有已建
  // session 立刻失效，客户端拿着旧 id 再调工具就拿到 404，SDK 把它表现为
  // `Session terminated`。与 D18 的「空闲误删」是两条路径：
  //   · D18：会话还在 Map 里，被 prune 误删 → 只标记不删；
  //   · D22：会话根本不在 Map 里（进程换过了）→ 客户端必须重新 initialize。
  // 404 响应体带 reset / retryable / nextAction，客户端和人都能看懂「重连即可」。
  const rejectStats = { total: 0, byClient: {}, lastAt: null, lastClient: null };
  let sessionResets = 0; // 本进程内「含旧 id 的调用被拒」次数（供 /health 读）

  function noteSessionRejected(client) {
    const name = String(client ?? 'unknown');
    rejectStats.total += 1;
    rejectStats.byClient[name] = (rejectStats.byClient[name] ?? 0) + 1;
    rejectStats.lastAt = new Date().toISOString();
    rejectStats.lastClient = name;
  }

  function buildSession() {
    const state = { client: 'unknown' };
    const server = new McpServer({ name: 'lens-usage', version: '0.1.0' }, { instructions: INSTRUCTIONS });
    registerTools(server, { usageDb, usageConfig });
    // markClosed 引用 transport，必须让 transport 先声明；两个回调都是延迟
    // 调用（构造期只登记、不执行），因此先声明再赋值是安全的。
    let session = null;
    let transport = null;
    const markClosed = () => {
      if (session) session.closed = true;
      const id = transport?.sessionId;
      if (id) sessions.delete(id);
    };
    transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: true,
      onsessioninitialized: (sessionId) => sessions.set(sessionId, session),
      // 关闭凭证只认一个：SDK 的 onsessionclosed、transport.onclose，以及
      // reap / shutdown 的主动 close 都从 markClosed() 收敛，避免悬挂。
      onsessionclosed: () => markClosed(),
    });
    session = { server, transport, state, connectedAt: Date.now(), lastSeenAt: Date.now(), stale: false, closed: false };
    transport.onclose = () => { markClosed(); };
    server.onerror = () => {};
    session.connected = server.connect(transport);
    return session;
  }

  // Live session bookkeeping for the service status view. JSON response mode
  // has no persistent stream, so a client that vanishes without the spec
  // DELETE never fires onclose — idle entries are marked stale and hidden
  // from the roster instead.
  //
  // D18/D19（2026-11-23）：这里刻意只标记、不删除。早前的实现是直接
  // sessions.delete(id)，而这个函数还被挂在 sessionCount / sessionList 上——
  // 也就是每次 GET /health 都顺手清理一遍，一个闲置 10 分钟的编辑器再调用
  // 任何工具就拿到 404 session not found（SDK 表现为 Session terminated）。
  // 现在名册整洁与会话存活解耦：标记只决定「是否出现在名册」，真清理交给
  // 下面的低频定时器（那里才动 transport.close()），GET 不再改变任何状态。
  const STALE_SESSION_MS = Number.isFinite(reapAfterMs) ? reapAfterMs : 10 * 60 * 1000;
  // 真清理窗口比名册阈值宽得多：会话即便在名册里“消失”了，只要它在真清理
  // 窗口内回来，仍然能在同一个 session id 上继续用（客户端零改动）。
  const REAP_SESSION_MS = STALE_SESSION_MS * 6;

  function isStale(session, now = Date.now()) {
    return now - (session.lastSeenAt ?? 0) > STALE_SESSION_MS;
  }

  // 只读：标记过期条目，绝不删除（D19）
  function markStaleSessions(now = Date.now()) {
    for (const session of sessions.values()) {
      if (session.stale) continue;
      if (isStale(session, now)) session.stale = true;
    }
  }

  // 真清理：跨过宽窗口的会话才 close，并确保 close 只发生一次（D20）
  async function reapExpiredSessions(now = Date.now()) {
    let closed = 0;
    for (const [, session] of [...sessions]) {
      if (now - (session.lastSeenAt ?? 0) <= REAP_SESSION_MS) continue;
      if (session.closed) continue;
      try {
        await session.transport.close();
      } catch { /* close 失败也要把条目摘掉，否则名册永远留着死会话 */ }
      if (!session.closed) {
        session.closed = true;
        const id = session.transport.sessionId;
        if (id) sessions.delete(id);
      }
      closed += 1;
    }
    return closed;
  }
  const handler = async function handleMcp(req, res) {
    if (authToken && !requestAuthenticated(req, authToken)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'unauthorized' }, id: null }));
      return;
    }
    if (!validateMcpOrigin(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32600, message: 'forbidden origin/host' }, id: null }));
      return;
    }

    try {
      if (req.method === 'DELETE') {
        const sessionId = req.headers['mcp-session-id'];
        const session = sessionId ? sessions.get(sessionId) : null;
        if (!session) {
          // 错误码 -32601 与 POST 分支的 -32000 不同源，不要合并（D18 快照证据注）
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32601, message: 'session not found' }, id: null }));
          return;
        }
        session.stale = false;
        session.lastSeenAt = Date.now();
        await session.transport.handleRequest(req, res);
        return;
      }

      if (req.method === 'GET') {
        // JSON response mode: no server-initiated SSE streams on this surface.
        res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'POST, DELETE' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'GET not supported (json mode)' }, id: null }));
        return;
      }

      if (req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'method not allowed' }, id: null }));
        return;
      }

      const body = await readBody(req);
      if (!body) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: 'parse error' }, id: null }));
        return;
      }

      const sessionId = req.headers['mcp-session-id'];
      let session = sessionId ? sessions.get(sessionId) : null;
      if (session) {
        // D18：会话只要还在真清理窗口内，客户端回来就继续可用。
        session.stale = false;
        session.lastSeenAt = Date.now();
      }
      if (!session && isInitializeRequest(body)) {
        session = buildSession();
        await session.connected;
        // capture the client identity for the session roster before any tool runs
        session.state.client = body.params?.clientInfo?.name ?? 'unknown';
        await session.transport.handleRequest(req, res, body);
        return;
      }
      if (!session) {
        // D22：会话表只在进程内存里，serve 一重启旧 id 就全部失配。错误体
        // 必须说清「不是配置坏了，重连即可」，客户端和人都看得懂。
        const client = sessionId ? 'unknown-session' : 'no-session';
        noteSessionRejected(client);
        if (sessionId) sessionResets += 1;
        const status = sessionId ? 404 : 400;
        const payload = sessionId
          ? {
              code: -32000,
              message: 'session not found: the usage service was restarted, so the session id the client is holding no longer exists — reconnect (re-initialize) to continue',
              data: { reset: true, retryable: true, nextAction: 'reinitialize', sessionId },
            }
          : { code: -32000, message: 'bad request: no valid session', data: { reset: true, retryable: true, nextAction: 'initialize' } };
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: payload, id: null }));
        return;
      }
      await session.transport.handleRequest(req, res, body);
    } catch (error) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
      }
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: String(error?.message ?? error) }, id: null }));
    }
  };
  // D19：以下两个读数函数是 GET /health 的数据源，只读——只标记 stale，
  // 绝不 delete，否则「看一眼健康面板」就等于「主动清理会话」。
  handler.sessionCount = () => {
    markStaleSessions();
    return [...sessions.values()].filter((session) => !session.stale).length;
  };
  handler.sessionTotal = () => sessions.size;
  handler.sessionList = () => {
    markStaleSessions();
    const now = Date.now();
    return [...sessions.values()]
      .filter((session) => !session.stale)
      .sort((a, b) => (a.connectedAt ?? 0) - (b.connectedAt ?? 0))
      .map((session) => ({
        client: session.state?.client ?? 'unknown',
        connectedAt: new Date(session.connectedAt ?? now).toISOString(),
        lastSeenAt: new Date(session.lastSeenAt ?? now).toISOString(),
        ageSeconds: Math.round((now - (session.connectedAt ?? now)) / 1000),
        idleSeconds: Math.round((now - (session.lastSeenAt ?? now)) / 1000),
      }));
  };
  // D20：真清理的唯一入口。低频、只在定时器里跑，不在 GET 路径上。
  handler.reapSessions = () => reapExpiredSessions();
  handler.sessionTransports = () => [...sessions.values()].map((session) => ({
    sessionId: session.transport.sessionId,
    stale: session.stale,
    closed: session.closed,
    transport: session.transport,
  }));
  handler.closeSessionTransports = async () => {
    let closed = 0;
    for (const [, session] of [...sessions]) {
      if (session.closed) continue;
      try {
        await session.transport.close();
        closed += 1;
      } catch { /* 关不掉也继续关下一条 */ }
      if (!session.closed) {
        session.closed = true;
        const id = session.transport.sessionId;
        if (id) sessions.delete(id);
      }
    }
    return closed;
  };
  if (Number.isFinite(reapIntervalMs) && reapIntervalMs > 0) {
    const timer = setInterval(() => { void reapExpiredSessions(); }, reapIntervalMs);
    timer.unref?.();
    handler.stopReaper = () => clearInterval(timer);
  }
  handler.sessionResets = () => ({
    observed: sessionResets,
    rejected: rejectStats.total,
    rejectedByClient: { ...rejectStats.byClient },
    lastRejectedAt: rejectStats.lastAt,
    lastRejectedClient: rejectStats.lastClient,
  });
  return handler;
}

export async function closeAllMcpSessions(handler) {
  // D20：shutdown 时真正关掉每条会话的 transport，避免服务优雅关闭时会话
  // 对象与它的 McpServer 一直悬挂。
  if (!handler?.closeSessionTransports) return 0;
  return handler.closeSessionTransports();
}
