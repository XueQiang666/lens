// M40 验收：安装版免系统 Node（09 卡）。
// ① 核心：Electron 自带 runtime（ELECTRON_RUN_AS_NODE=1）+ 剥离 PATH 的环境下
//    真起 `lens serve` 且 /health ok——双击安装即全功能的直接证明；
// ② hook 垫片：系统 node 缺失假设下（nodeAvailable=false 注入）生成 lens-node
//    垫片并真实执行一条 CLI 命令；系统 node 在场时维持 node 形态零迁移；
// ③ dev 态不回退（verify:m6/m21 在常规回归里跑）。
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createAgentsService } from '../src/memory/agents.mjs';
import { closeDatabase, openMemoryDatabase } from '../src/memory/db.mjs';

const CLI_PATH = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` — ${detail}`}`);
}

// electron 二进制（dev 安装的 node_modules/electron/dist/electron.exe）
function electronBinary() {
  try {
    const pathTxt = spawnSync(process.execPath, ['-e', "console.log(require('electron'))"], {
      encoding: 'utf8',
      cwd: ROOT,
    });
    const candidate = pathTxt.stdout.trim();
    return candidate && existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

// 剥离 PATH 的环境：模拟"系统里没有 node"
function strippedEnv(home, extra = {}) {
  const env = {
    LENS_HOME: home,
    LENS_CONFIG: join(home, 'lens.config.json'),
    SystemRoot: process.env.SystemRoot ?? 'C:\\Windows',
    windir: process.env.windir ?? 'C:\\Windows',
    USERPROFILE: process.env.USERPROFILE ?? home,
    ComSpec: process.env.ComSpec ?? 'C:\\Windows\\system32\\cmd.exe',
    ...extra,
  };
  return env;
}

async function fetchHealth(port) {
  const response = await fetch(`http://127.0.0.1:${port}/health`);
  return response.json();
}

try {
  // --- ① 内置 runtime + 无 PATH 环境真起 serve ---
  const electron = electronBinary();
  check('A1 dev electron binary resolvable', Boolean(electron), 'node_modules/electron not found');
  if (electron) {
    const home = mkdtempSync(join(tmpdir(), 'lens-m40-'));
    writeFileSync(join(home, 'lens.config.json'), JSON.stringify({ dataDir: home, timezone: 'Asia/Shanghai', sources: {} }));
    spawnSync(electron, [CLI_PATH, 'init', '--json'], { env: { ...strippedEnv(home), ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8' });
    const child = spawn(electron, [CLI_PATH, 'serve', '--port', '0', '--json'], {
      env: strippedEnv(home, { ELECTRON_RUN_AS_NODE: '1' }),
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
    const health = port ? await fetchHealth(port) : null;
    check('A2 serve boots via bundled runtime with PATH stripped (no system node)',
      port !== null && health?.ok === true, `port=${port} health=${health ? 'ok' : 'none'}`);
    child.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 800));
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }

  // --- ② hook 运行器三级回退 ---
  const home = mkdtempSync(join(tmpdir(), 'lens-m40-shim-'));
  const memoryDb = openMemoryDatabase(join(home, 'memory.db'));
  try {
    const runtimeExe = electron ?? process.execPath;
    const agents = createAgentsService({
      homeDir: home,
      dataDir: join(home, '.lens'),
      cliEntry: CLI_PATH,
      runtimeExe,
      nodeAvailable: false, // 系统节点缺失假设
    });
    const editors = agents.listEditors();
    const zcode = editors.find((editor) => editor.id === 'zcode');
    const defaultCommand = zcode?.targets?.hook?.defaultCommand ?? '';
    const shimCmd = join(home, '.lens', 'bin', process.platform === 'win32' ? 'lens-node.cmd' : 'lens-node.sh');
    check('B1 shim written and hook command points at it',
      existsSync(shimCmd) && defaultCommand.includes('lens-node'), `cmd=${defaultCommand.slice(0, 80)}`);
    const shimContent = readShim(shimCmd);
    check('B2 shim sets ELECTRON_RUN_AS_NODE=1 and targets the bundled runtime',
      shimContent.includes('ELECTRON_RUN_AS_NODE=1') && shimContent.includes(runtimeExe.slice(0, 20)), shimContent.slice(0, 80));
    // 真实执行垫片：跑一条 CLI（memory stats --json），证明 shim→runtime→CLI 闭环
    // （win32 的 .cmd 必须经 cmd /c 执行——Node ≥18.20 裸 spawn .cmd 会 EINVAL）
    const run = process.platform === 'win32'
      ? spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/c', shimCmd, CLI_PATH, 'memory', 'stats', '--json'], { encoding: 'utf8', timeout: 30000 })
      : spawnSync(shimCmd, [CLI_PATH, 'memory', 'stats', '--json'], { encoding: 'utf8', timeout: 30000 });
    check('B3 shim executes the CLI end-to-end', run.status === 0 && JSON.parse(run.stdout).ok !== false, run.stderr?.slice(0, 120));

    // 系统 node 在场 → node 形态零迁移
    const agentsNode = createAgentsService({
      homeDir: join(home, 'alt'),
      dataDir: join(home, '.lens'),
      cliEntry: CLI_PATH,
      runtimeExe,
      nodeAvailable: true,
    });
    const zcodeNode = agentsNode.listEditors().find((editor) => editor.id === 'zcode');
    const nodeCommand = zcodeNode?.targets?.hook?.defaultCommand ?? '';
    check('B4 system-node form unchanged (zero migration for existing users)', nodeCommand.startsWith(`node "${CLI_PATH}"`), nodeCommand.slice(0, 60));
  } finally {
    closeDatabase(memoryDb);
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
} catch (error) {
  check('unexpected verifier crash', false, String(error?.stack ?? error));
}

function readShim(path) {
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

const failed = checks.filter((entry) => !entry.ok);
console.log(`\nverify:m40 ${checks.length - failed.length}/${checks.length} checks passed`);
process.exit(failed.length > 0 ? 1 : 0);
