// MCP Streamable-HTTP surface for the memory library, mounted on the local
// serve at /mcp (loopback only). The official SDK owns the protocol; this
// module owns session bookkeeping, tool schemas, per-call audit rows
// (client, tool, hashed args, latency — never the query text) and the
// Origin/Host checks the MCP spec recommends for local servers (DNS
// rebinding / malicious-page cross-origin POST).
import { createHash, randomUUID } from 'node:crypto';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

import { deleteMemory, getMemory, listMemory, saveFeedback, saveMemory, searchMemory, tagsForRows, updateMemory } from './store.mjs';
import { searchHybrid } from './search.mjs';
import { buildRecallContext } from './recall.mjs';
import { memoryStats } from './report.mjs';
import { buildQuery, buildReport, listDimensions } from '../report/engine.mjs';

const INSTRUCTIONS = [
  'lens memory center: the shared local memory for every editor on this machine.',
  'Search BEFORE answering questions about project history, past decisions, why something was decided, or what was done before — call memory_search first.',
  'Save durable knowledge the user states as a decision, preference, convention or fact worth remembering (memory_save): one fact per call, a short imperative title, the full context in body, tags for topics.',
  'Do not save transient chatter, secrets, tokens or credentials. Writes are injection-scanned; malicious or instruction-override content is rejected and reported back.',
  'When a memory turns out wrong or superseded, memory_update it; memory_delete only when truly obsolete.',
  'When retrieved memories clearly helped or misled the task, send memory_feedback with the queryId from that response — ratings feed a local read-only quality report only.',
  'usage_report / usage_query read the same local usage library as the dashboard: answer "how many tokens / how much did this project or model burn" with them instead of guessing; numbers carry per-source calibers (recorded vs estimated) and cross-source token sums are intentionally not provided.',
].join(' ');

const TRIM_FIELDS = ['id', 'title', 'body', 'kind', 'scope', 'project_key', 'session_id', 'tags', 'trust', 'status', 'pinned', 'access_count', 'via', 'score', 'updated_at', 'conflicted_with'];

function trimRow(row) {
  const out = {};
  for (const field of TRIM_FIELDS) {
    if (row[field] !== undefined) out[field] = row[field];
  }
  return out;
}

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

function clientNameOf(state) {
  return state?.client ?? 'unknown';
}

// 出入参明细（0.1.75 放开 M34 的“query text never lands”口径，库主拍板）：记忆库
// 本身就在本机存同类内容，调用审计面不再例外——但正文不重复占库：输出只记条目
// id/标题/总分，正文按 id 回库取。长入参截断，序列化超 16KB 整体降级为截断标记。
const CALL_DETAIL_MAX_BYTES = 16 * 1024;

function auditDetail(args, payload, error) {
  let input = args && typeof args === 'object' ? { ...args } : args ?? null;
  if (input && typeof input === 'object') {
    for (const key of ['body', 'query', 'q', 'note', 'markdown']) {
      if (typeof input[key] === 'string' && input[key].length > 4096) {
        input[key] = `${input[key].slice(0, 4096)}…[截断，全长 ${input[key].length} 字符]`;
      }
    }
  }
  let output = null;
  if (payload && typeof payload === 'object') {
    if (Array.isArray(payload.rows) && (payload.kind || payload.aggregate)) {
      // 用量工具（M38）：聚合报表/请求行——输出只留 kind + 行数 + 前 5 行样本
      output = { kind: payload.kind ?? 'query', rows: payload.rows.length, sample: payload.rows.slice(0, 5) };
    } else if (Array.isArray(payload.rows)) {
      output = { rows: payload.rows.map((row) => ({ id: row?.id, title: row?.title ?? null, score: row?.score?.total ?? null })) };
    } else if (Array.isArray(payload.items)) {
      output = { items: payload.items.map((row) => ({ id: row?.id, title: row?.title ?? null, score: row?.score?.total ?? null })) };
    } else if (payload.id !== undefined || payload.ok !== undefined || payload.stats !== undefined) {
      output = { id: payload.id ?? null, ok: payload.ok ?? null, deduped: payload.deduped ?? undefined, error: payload.error ?? undefined };
    }
  }
  const detail = JSON.stringify({ input, output, error: error ?? undefined });
  if (Buffer.byteLength(detail, 'utf8') > CALL_DETAIL_MAX_BYTES) {
    return JSON.stringify({ truncated: true, inputKeys: input && typeof input === 'object' ? Object.keys(input) : null });
  }
  return detail;
}

function auditCall(db, { client, tool, args, payload, resultCount, ok, startedAt, error = null }) {
  pruneMemoryCallsThrottled(db);
  try {
    db.prepare(
      'INSERT INTO memory_mcp_call(client, tool, query_id, query_hash, detail, result_count, latency_ms, ok, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      client,
      tool,
      payload?.queryId ?? null,
      createHash('sha256').update(JSON.stringify(args ?? {})).digest('hex'),
      auditDetail(args, payload, error),
      resultCount ?? null,
      Date.now() - startedAt,
      ok ? 1 : 0,
      new Date().toISOString(),
    );
  } catch {
    // auditing must never break the tool call
  }
}

// A-5（审计 2026-11-22）：调用明细（0.1.75 起带出入参，单行 ≤16KB）没有保留
// 策略的话会重演用量域 ingest_run 的教训（27.9 万行占库 32%）。策略：保留
// 最近 keepDays 天 + 窗外仍保最新 maxRows 行双保险（审计面留痕需求优先于
// 节省空间）。跟随 ingest_run 的 pruneIngestRuns 模式挂在写路径，按 UTC 日
// 节流——一天至多清一次，清理失败不影响调用本身。
const CALL_KEEP_DAYS = 30;
const CALL_MAX_ROWS = 10_000;

export function pruneMemoryCalls(db, { keepDays = CALL_KEEP_DAYS, maxRows = CALL_MAX_ROWS } = {}) {
  const cutoff = new Date(Date.now() - keepDays * 86400000).toISOString();
  return db.prepare(
    'DELETE FROM memory_mcp_call WHERE created_at < ? AND id NOT IN (SELECT id FROM memory_mcp_call ORDER BY id DESC LIMIT ?)',
  ).run(cutoff, maxRows).changes;
}

let callsPrunedOnDay = null;

function pruneMemoryCallsThrottled(db) {
  const day = new Date().toISOString().slice(0, 10);
  if (day === callsPrunedOnDay) return;
  callsPrunedOnDay = day;
  try {
    pruneMemoryCalls(db);
  } catch {
    // 清理失败不影响本次调用；明天再试
  }
}

// Wraps a tool handler with the audit row. state.client is captured from the
// initialize request's clientInfo (the SDK exposes no getter on this version).
function audited(db, toolName, state, handler, resultCountOf) {
  return async (args) => {
    const startedAt = Date.now();
    try {
      const result = await handler(args);
      let payload = null;
      try {
        payload = JSON.parse(result.content?.[0]?.text ?? 'null');
      } catch {
        payload = null;
      }
      auditCall(db, {
        client: clientNameOf(state),
        tool: toolName,
        args,
        payload,
        resultCount: resultCountOf(payload),
        ok: true,
        startedAt,
      });
      return result;
    } catch (error) {
      auditCall(db, { client: clientNameOf(state), tool: toolName, args, payload: null, resultCount: null, ok: false, startedAt, error: String(error?.message ?? error).slice(0, 500) });
      throw error;
    }
  };
}

const RESULT_COUNT = {
  memory_save: (payload) => (payload?.ok ? 1 : 0),
  memory_search: (payload) => payload?.rows?.length ?? 0,
  memory_context: (payload) => payload?.items?.length ?? 0,
  memory_feedback: (payload) => (payload?.ok ? 1 : 0),
  memory_get: (payload) => (payload?.id !== undefined ? 1 : 0),
  memory_update: (payload) => (payload?.ok ? 1 : 0),
  memory_delete: (payload) => (payload?.ok ? 1 : 0),
  memory_list: (payload) => payload?.rows?.length ?? 0,
  memory_stats: () => null,
  usage_report: (payload) => payload?.rows?.length ?? 0,
  usage_query: (payload) => payload?.rows?.length ?? 0,
};

// A-3（审计 2026-11-22）：MCP schema 用 snake_case（project_key/session_id/pin），
// store 层读 camelCase（projectKey/sessionId/pinned）。此前各 handler 手工解构：
// memory_search/context 映射了 project_key，memory_list 漏（M-1，过滤静默失效），
// memory_save 直传把 pin、project_key、session_id 一起丢（M-2/M-6，pin 直接打断
// 接力棒工作流）。参数边界收口成单一映射，新增带过滤/写入字段的 tool 直接过这里。
function mapMcpArgs(args = {}) {
  return {
    ...args,
    projectKey: args.projectKey ?? args.project_key,
    sessionId: args.sessionId ?? args.session_id,
    pinned: args.pinned ?? args.pin,
  };
}

const REPORT_KINDS = ['hourly', 'daily', 'weekly', 'monthly', 'source', 'model', 'project', 'session', 'agent', 'reconcile', 'latency', 'heatmap', 'composition', 'status', 'cost', 'billing', 'matrix'];
const SORTABLE_USAGE_COLUMNS = ['ts_utc', 'total_tokens', 'input_tokens', 'cache_read_tokens', 'output_tokens', 'reasoning_tokens', 'ttft_ms', 'duration_ms', 'output_tps', 'credits'];

// MCP 入参 → buildFilters/buildQuery 的 flags（flagString 只认字符串，snake_case
// 映射到 CLI 的 kebab-case 旗标；空值跳过以保持"未传 = 不过滤"）。
function mapUsageFlags(args) {
  const flags = {};
  for (const [key, value] of Object.entries(args ?? {})) {
    if (value === undefined || value === null || value === '') continue;
    flags[key.replaceAll('_', '-')] = String(value);
  }
  return flags;
}

function registerTools(server, { db, config, onWrite, state, usageDb = null, usageConfig = null }) {
  const retrieval = config?.retrieval ?? {};
  const tool = (name, spec, handler) => server.registerTool(name, spec, audited(db, name, state, handler, RESULT_COUNT[name]));

  tool('memory_save', {
    title: 'Save a memory',
    description: 'Store one durable fact (decision, preference, convention, project fact). One fact per call.',
    inputSchema: {
      title: z.string().max(200).optional().describe('Short imperative title, e.g. "deploy: docker compose"'),
      body: z.string().min(1).max(60000).describe('The fact with enough context to stand alone'),
      kind: z.string().max(50).optional(),
      scope: z.enum(['global', 'project', 'session']).optional(),
      project_key: z.string().max(200).optional(),
      session_id: z.string().max(200).optional(),
      tags: z.array(z.string().max(50)).max(10).optional(),
      pin: z.boolean().optional(),
    },
  }, async (args) => {
    const result = saveMemory(db, { ...mapMcpArgs(args), source: 'mcp' });
    if (result.ok) onWrite?.({ action: 'save', id: result.id });
    return jsonResult(result);
  });

  tool('memory_search', {
    title: 'Search memories',
    description: 'Hybrid (vector + keyword) search over the shared local memory. Use BEFORE answering anything about project history, past decisions or prior work.',
    inputSchema: {
      query: z.string().min(1).max(2000).describe('Natural language query'),
      scope: z.enum(['global', 'project', 'session']).optional(),
      project_key: z.string().max(200).optional(),
      limit: z.number().int().min(1).max(20).optional(),
    },
  }, async (args) => {
    const { query, scope, project_key: projectKey, limit } = args;
    const queryId = randomUUID();
    if (config?.embedding) {
      const hybrid = await searchHybrid(db, query, retrieval, { scope, projectKey, limit: limit ?? retrieval.topK ?? 8 }, { embeddingConfig: config.embedding });
      return jsonResult({ queryId, rows: hybrid.rows.map(trimRow), embedding: hybrid.embedding });
    }
    // A-8（审计 2026-11-22）：无 embedding 回退路径并入 store.searchMemory——
    // access touch 与混合路径对齐（原实现手工重组了 searchMemory 的 FTS/like
    // 逻辑，漏了 touchAccess），语义单点，不再两处漂移。
    const rows = searchMemory(db, query, { scope, projectKey, limit: limit ?? retrieval.topK ?? 8 });
    return jsonResult({ queryId, rows: tagsForRows(db, rows).map(trimRow), embedding: { used: false, reason: 'embedding_not_configured' } });
  });

  tool('memory_context', {
    title: 'Recall a context block',
    description: 'Hybrid-recall a prompt-ready memory context under a token budget. Use at session start or before tasks that touch project history, instead of hand-assembling search results.',
    inputSchema: {
      query: z.string().min(1).max(2000).describe('Natural language query'),
      scope: z.enum(['global', 'project', 'session']).optional(),
      project_key: z.string().max(200).optional(),
      budget: z.number().int().min(100).max(8000).optional().describe('Token budget for the packed block (default from config)'),
    },
  }, async (args) => {
    const { query, scope, project_key: projectKey, budget } = args;
    const queryId = randomUUID();
    const result = await buildRecallContext(db, query, config, {
      budget,
      filters: { scope, projectKey },
    }, { embeddingConfig: config?.embedding ?? null });
    return jsonResult({ queryId, ...result });
  });

  tool('memory_feedback', {
    title: 'Rate retrieval results',
    description: 'Rate the results of an earlier memory_search / memory_context call by its queryId. Pass item_id for one returned entry, or omit it for a whole-query verdict. Ratings feed a local read-only quality report (precision@k / MRR); they never reorder or retune anything.',
    inputSchema: {
      query_id: z.string().min(8).max(64).describe('The queryId returned by memory_search / memory_context'),
      item_id: z.number().int().optional().describe('Rate one returned item; omit for a whole-query verdict'),
      verdict: z.enum(['helpful', 'unhelpful']),
      note: z.string().max(500).optional(),
    },
  }, async ({ query_id: queryId, item_id: itemId, verdict, note }) => {
    const known = db.prepare('SELECT 1 FROM memory_mcp_call WHERE query_id = ?').get(queryId);
    if (!known) throw new Error('unknown query_id: not issued by this memory server');
    return jsonResult(saveFeedback(db, { queryId, itemId: itemId ?? 0, verdict, note: note ?? null }));
  });

  tool('memory_get', {
    title: 'Get one memory',
    description: 'Fetch a single memory by id: full body, tags, conflict links, access record.',
    inputSchema: { id: z.number().int() },
  }, async ({ id }) => {
    const row = getMemory(db, id);
    return jsonResult(row ? trimRow(row) : { ok: false, error: 'not found' });
  });

  tool('memory_update', {
    title: 'Update a memory',
    description: 'Edit title/body/tags/trust or pin/unpin. Injection scan applies to new body text.',
    inputSchema: {
      id: z.number().int(),
      title: z.string().max(200).optional(),
      body: z.string().max(60000).optional(),
      tags: z.array(z.string().max(50)).max(10).optional(),
      trust: z.enum(['trusted', 'reported', 'untrusted']).optional(),
      pin: z.boolean().optional(),
      unpin: z.boolean().optional(),
    },
  }, async (args) => {
    const result = updateMemory(db, args.id, args);
    if (result.ok) onWrite?.({ action: 'update', id: args.id });
    return jsonResult(result);
  });

  tool('memory_delete', {
    title: 'Delete a memory',
    description: 'Soft-delete one memory by id (restorable from the maintenance page).',
    inputSchema: { id: z.number().int() },
  }, async ({ id }) => {
    const result = deleteMemory(db, id);
    if (result.ok) onWrite?.({ action: 'delete', id });
    return jsonResult(result);
  });

  tool('memory_list', {
    title: 'List memories',
    description: 'Browse memories by status/scope/project/tag (pinned first, newest first).',
    inputSchema: {
      status: z.enum(['active', 'archived', 'all']).optional(),
      scope: z.enum(['global', 'project', 'session']).optional(),
      project_key: z.string().max(200).optional(),
      tag: z.string().max(50).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    },
  }, async (args) => {
    const rows = listMemory(db, mapMcpArgs(args));
    return jsonResult({ rows: rows.map(trimRow) });
  });

  tool('memory_stats', {
    title: 'Memory stats',
    description: 'Library size, trust/source distribution, embedding health, conflict count, call volume.',
    inputSchema: {},
  }, async () => jsonResult(memoryStats(db)));

  // M38 用量工具面：与 /api/report、/api/query、CLI report/query 同引擎同参同值，
  // 只读（用量域无 MCP 写路径）；usageDb 未接（独立记忆库部署）时不注册。
  if (usageDb && usageConfig) {
    tool('usage_report', {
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
      if (args.with_dimensions) payload.dimensions = listDimensions(usageDb);
      return jsonResult(payload);
    });

    tool('usage_query', {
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
}

// reapAfterMs 只为验收可注入（默认 10 分钟）。它同时决定名册阈值，真清理窗口 = 6 倍。
export function createMemoryMcpHandler({ db, config, onWrite = null, usageDb = null, usageConfig = null, reapAfterMs = null, reapIntervalMs = null } = {}) {
  const sessions = new Map();

  function buildSession() {
    const state = { client: 'unknown' };
    const server = new McpServer({ name: 'lens-memory', version: '0.1.0' }, { instructions: INSTRUCTIONS });
    registerTools(server, { db, config, onWrite, state, usageDb, usageConfig });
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
      // reap / shutdown 的主动 close 都从 markClosed() 收敛，避免
      // 「两处删除逻辑各说各话」——那正是 D20 要消除的悬挂来源。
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
  // D18/D19（2026-11-23）：这里刻意**只标记、不删除**。早前的实现是直接
  // sessions.delete(id)，而这个函数还被挂在 sessionCount / sessionList 上——
  // 也就是每次 GET /health 都顺手清理一遍，一个闲置 10 分钟的编辑器再调用
  // 任何工具就拿到 404 session not found（SDK 表现为 Session terminated），
  // 且失败的调用不进 memory_mcp_call，事后完全查不到。
  // 现在名册整洁与会话存活解耦：标记只决定「是否出现在名册」，真清理交给
  // 下面的低频定时器（那里才动 transport.close()），GET 不再改变任何状态。
  const STALE_SESSION_MS = Number.isFinite(reapAfterMs) ? reapAfterMs : 10 * 60 * 1000;
  // 真清理窗口比名册阈值宽得多：会话即便在名册里"消失"了，只要它在真清理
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
      // transport.close() 正常会触发 onclose（那里已置 closed 并摘 Map）；
      // 若 close 抛错或 SDK 没回调，这里兜底补一次，保证既可计数又不悬挂。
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
        // D18：会话只要还在真清理窗口内，客户端回来就继续可用——这里清掉
        // stale 标记并刷新活跃时间，客户端不需要任何重连逻辑。
        session.stale = false;
        session.lastSeenAt = Date.now();
      }
      if (!session && isInitializeRequest(body)) {
        session = buildSession();
        await session.connected;
        // capture the client identity for the audit rows before any tool runs
        session.state.client = body.params?.clientInfo?.name ?? 'unknown';
        await session.transport.handleRequest(req, res, body);
        return;
      }
      if (!session) {
        // an explicit but unknown session id is a 404; a bare call is a 400
        const status = sessionId ? 404 : 400;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: sessionId ? 'session not found' : 'bad request: no valid session' }, id: null }));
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
  // D19：以下两个读数函数是 GET /health 的数据源，**只读**——只标记 stale，
  // 绝不 delete，否则「看一眼健康面板」就等于「主动清理会话」。
  // 语义写清（避免页面读数漂移）：sessionCount / sessionList 报的是
  // 「名册内会话（未超空闲阈值）」；Map 的实际大小另见 sessionTotal。
  handler.sessionCount = () => {
    markStaleSessions();
    return [...sessions.values()].filter((session) => !session.stale).length;
  };
  handler.sessionTotal = () => sessions.size;
  // Per-editor connection roster for the service status view: identity from
  // initialize clientInfo, connection age and last activity.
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
  // 清理前必须 close transport，否则会话对象与它的 McpServer 会一直悬挂。
  handler.reapSessions = () => reapExpiredSessions();
  // 验收用只读观测口：拿到 Map 里的服务端会话（含 transport），供 spy 计数。
  // 不暴露给 /health 或任何网络面，只在同进程内被测试与 shutdown 使用。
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
  return handler;
}

export async function closeAllMcpSessions(handler) {
  // D20：shutdown 时真正关掉每条会话的 transport。早前这里是空实现，靠
  // http server 断连接兜底——服务优雅关闭时并不保证 onclose 会跑，会话
  // 对象与它的 McpServer 就一直悬挂着。
  if (!handler?.closeSessionTransports) return 0;
  return handler.closeSessionTransports();
}
