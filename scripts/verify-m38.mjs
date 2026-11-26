// M38 验收：用量 MCP 工具面 + A-6 适配器契约收尾（09 卡）。独立复算纪律：
// MCP 工具值 vs CLI 报表 vs 引擎直出三方对齐；fixture 夹具隔离，不碰真实源。
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { defineAdapter } from '../src/adapters/base.mjs';
import { getAdapter } from '../src/adapters/index.mjs';
import { buildQuery, buildReport } from '../src/report/engine.mjs';
import { openDatabase } from '../src/db/index.mjs';
import { readServeAuth } from '../src/realtime/auth-token.mjs';

const CLI_PATH = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` — ${detail}`}`);
}

function cliJson(args, env) {
  const run = spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
  if (run.status !== 0) throw new Error(`cli ${args.join(' ')} exited ${run.status}: ${run.stderr.slice(0, 200)}`);
  return JSON.parse(run.stdout);
}

const ALL_IDS = ['fixture', 'workbuddy', 'workbuddy-intl', 'zcode', 'qoder', 'qoder-desktop', 'raccoon', 'dsh', 'codebuddy', 'minimax'];
const CHUNKED_TRUE = ['dsh', 'raccoon', 'codebuddy', 'workbuddy', 'workbuddy-intl'];
const CHUNKED_FALSE = ['zcode', 'minimax', 'fixture', 'qoder', 'qoder-desktop'];

try {
  // --- A. A-6：chunked 声明强制（全部注册适配器显式回答跨块问题） ---
  const adapters = ALL_IDS.map((id) => getAdapter(id));
  check('A1 all 10 registry adapters declare chunked explicitly', adapters.every((adapter) => adapter && typeof adapter.chunked === 'boolean'), `missing=${adapters.filter((a) => !a || typeof a.chunked !== 'boolean').map((a) => a?.id ?? 'null').join(',')}`);
  check('A2 chunked flags split as designed (parseState family true, line-atomic false)',
    CHUNKED_TRUE.every((id) => getAdapter(id)?.chunked === true) && CHUNKED_FALSE.every((id) => getAdapter(id)?.chunked === false), 'declaration mismatch');
  check('A3 defineAdapter rejects a missing chunked declaration (startup-time enforcement)', (() => {
    try {
      defineAdapter({ id: 'no-declaration', discover: () => {}, readIncremental: () => {}, normalize: (x) => x });
      return false;
    } catch (error) {
      return String(error.message).includes('chunked');
    }
  })(), 'missing chunked did not throw');

  // --- B. 契约断言接线（raccoon/dsh 测试引用通用跨块断言） ---
  const raccoonTest = readFileSync(new URL('../test/raccoon.test.mjs', import.meta.url), 'utf8');
  const dshTest = readFileSync(new URL('../test/dsh.test.mjs', import.meta.url), 'utf8');
  check('B1 chunked parseState adapters wire assertCrossChunkContinuity in their tests', raccoonTest.includes('assertCrossChunkContinuity') && dshTest.includes('assertCrossChunkContinuity'), 'conformance assertion not wired');

  // --- C. 三方同值：fixture ingest → CLI vs 引擎直出 → serve + MCP ---
  const home = mkdtempSync(join(tmpdir(), 'lens-m38-verify-'));
  const env = { LENS_HOME: home, LENS_CONFIG: join(home, 'lens.config.json') };
  writeFileSync(join(home, 'lens.config.json'), JSON.stringify({ dataDir: home, timezone: 'Asia/Shanghai', sources: { fixture: { enabled: true } } }));
  cliJson(['init', '--json'], env);
  cliJson(['ingest', '--source', 'fixture', '--json'], env);
  const cliReport = cliJson(['report', 'source', '--range', 'all', '--json'], env);
  const cliQuery = cliJson(['query', '--range', 'all', '--rows', '--limit', '5', '--json'], env);

  const directDb = openDatabase(join(home, 'lens.db'));
  const directReport = buildReport(directDb, { kind: 'source', flags: { range: 'all' }, config: { timezone: 'Asia/Shanghai' } });
  const directQuery = buildQuery(directDb, { flags: { range: 'all', rows: '1', limit: '5' }, config: { timezone: 'Asia/Shanghai' } });
  const plain = (value) => JSON.parse(JSON.stringify(value));
  check('C1 CLI report rows === engine rows', JSON.stringify(cliReport.rows) === JSON.stringify(plain(directReport.rows)), 'drift between CLI and engine');
  check('C2 CLI query rows === engine rows', JSON.stringify((cliQuery.rows ?? []).slice(0, 5)) === JSON.stringify(plain((directQuery.rows ?? []).slice(0, 5))), 'drift between CLI and engine');

  const child = spawn(process.execPath, [CLI_PATH, 'serve', '--port', '0', '--json'], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  let port = null;
  for (let i = 0; i < 100 && port === null; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const match = stdout.match(/"port":\s*(\d+)/);
    if (match) port = Number(match[1]);
  }
  check('C3 serve booted with the fixture usage db', port !== null && child.exitCode === null, `port=${port}`);

  if (port) {
    const auth = readServeAuth(home, { port });
    assert.ok(auth?.token, 'serve auth token was not written');
    const client = new Client({ name: 'verify-m38', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${auth.token}` } },
    });
    await client.connect(transport);
    for (let i = 0; i < 50 && !transport.sessionId; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));

    const tools = (await client.listTools()).tools.map((tool) => tool.name).sort();
    check('D1 tool face is exactly usage_report + usage_query', JSON.stringify(tools) === JSON.stringify([
      'usage_query', 'usage_report',
    ]), `tools=${tools.join(',')}`);

    const payload = (result) => JSON.parse(result.content?.[0]?.text ?? 'null');
    const mcpReport = payload(await client.callTool({ name: 'usage_report', arguments: { kind: 'source', range: 'all' } }));
    check('D2 MCP usage_report rows === CLI report rows', JSON.stringify(mcpReport.rows) === JSON.stringify(cliReport.rows), 'MCP vs CLI drift');
    const mcpQuery = payload(await client.callTool({ name: 'usage_query', arguments: { range: 'all', limit: 5 } }));
    check('D3 MCP usage_query rows === CLI query rows', JSON.stringify((mcpQuery.rows ?? []).slice(0, 5)) === JSON.stringify((cliQuery.rows ?? []).slice(0, 5)), 'MCP vs CLI drift');

    await client.close();
  }
  child.kill('SIGTERM');
  await new Promise((resolve) => setTimeout(resolve, 800));
  directDb.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
} catch (error) {
  check('unexpected verifier crash', false, String(error?.stack ?? error));
}

const failed = checks.filter((entry) => !entry.ok);
console.log(`\nverify:m38 ${checks.length - failed.length}/${checks.length} checks passed`);
process.exit(failed.length > 0 ? 1 : 0);
