import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { readServeAuth } from '../realtime/auth-token.mjs';
import { REPORT_KINDS, SORTABLE_USAGE_COLUMNS } from './usage.mjs';

export async function runUsageMcpStdio({ port, dataDir }) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid MCP port');
  const authenticatedFetch = async (input, init = {}) => {
    const auth = readServeAuth(dataDir, { port });
    if (!auth) throw new Error('lens serve credential missing; start lens serve first');
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${auth.token}`);
    return fetch(input, { ...init, headers });
  };
  const upstream = new Client({ name: 'lens-usage-upstream', version: '1.0.0' });
  const upstreamTransport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    fetch: authenticatedFetch,
  });
  await upstream.connect(upstreamTransport);

  const local = new McpServer({ name: 'lens-usage', version: '1.0.0' });
  local.registerTool('usage_report', {
    title: 'Query token usage reports',
    description: 'Aggregate token / cost / latency reports from the local usage library.',
    inputSchema: {
      kind: z.enum(REPORT_KINDS).optional(),
      range: z.string().max(16).optional(),
      source: z.string().max(40).optional(),
      model: z.string().max(120).optional(),
      project: z.string().max(200).optional(),
      session: z.string().max(200).optional(),
      agent: z.string().max(40).optional(),
      status: z.string().max(40).optional(),
      with_dimensions: z.boolean().optional(),
    },
  }, async (args) => upstream.callTool({ name: 'usage_report', arguments: args }));

  local.registerTool('usage_query', {
    title: 'Drill into usage request rows',
    description: 'Request-level drill-down over the local usage library.',
    inputSchema: {
      range: z.string().max(16).optional(),
      source: z.string().max(40).optional(),
      model: z.string().max(120).optional(),
      project: z.string().max(200).optional(),
      session: z.string().max(200).optional(),
      agent: z.string().max(40).optional(),
      status: z.string().max(40).optional(),
      stop_reason: z.string().max(60).optional(),
      quality: z.string().max(40).optional(),
      timing_quality: z.string().max(40).optional(),
      rows: z.boolean().optional(),
      limit: z.number().int().min(1).max(1000).optional(),
      sort: z.enum(SORTABLE_USAGE_COLUMNS).optional(),
      order: z.enum(['asc', 'desc']).optional(),
    },
  }, async (args) => upstream.callTool({ name: 'usage_query', arguments: args }));

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await local.close().catch(() => {});
    await upstream.close().catch(() => {});
  };
  const stdio = new StdioServerTransport();
  stdio.onclose = () => { void shutdown(); };
  process.once('SIGINT', () => { void shutdown(); });
  process.once('SIGTERM', () => { void shutdown(); });
  await local.connect(stdio);
}
