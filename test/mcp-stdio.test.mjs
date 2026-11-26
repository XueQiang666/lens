import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { writeServeAuth } from '../src/realtime/auth-token.mjs';
import { RingBuffer } from '../src/realtime/ring-buffer.mjs';
import { createRealtimeServer } from '../src/realtime/server.mjs';
import { closeAllMcpSessions, createUsageMcpHandler } from '../src/mcp/usage.mjs';
import { CLI_PATH, TEST_AUTH_TOKEN, makeTempHome } from './helpers.mjs';

test('D35 documented stdio MCP proxy injects the rotating local credential', async () => {
  const home = makeTempHome();
  const db = openDatabase(home.dbPath);
  const config = { timezone: 'Asia/Shanghai', sources: {}, alerts: {} };
  const usageMcp = createUsageMcpHandler({ usageDb: db, usageConfig: config, authToken: TEST_AUTH_TOKEN });
  const server = createRealtimeServer({
    dbPath: home.dbPath, db, authToken: TEST_AUTH_TOKEN, config, usageMcp,
    ring: new RingBuffer(10), port: 0,
  });
  let client = null;
  try {
    const port = await server.listen();
    writeServeAuth(home.dir, { version: 1, port, token: TEST_AUTH_TOKEN, bootId: 'stdio-test', pid: process.pid });
    client = new Client({ name: 'stdio-test', version: '1.0.0' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [CLI_PATH, 'mcp', '--port', String(port)],
      env: { ...process.env, LENS_HOME: home.dir },
      stderr: 'pipe',
    });
    transport.stderr?.on('data', () => {});
    await client.connect(transport);
    const result = await client.callTool({ name: 'usage_report', arguments: { kind: 'source' } });
    assert.ok(result.content.length > 0);
    assert.match(result.content[0].text ?? '', /"kind":"source"/);
  } finally {
    await client?.close();
    await closeAllMcpSessions(usageMcp);
    await server.close();
    closeDatabase(db);
    home.cleanup();
  }
});
