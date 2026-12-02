// M39 验收：备份自动化（09 卡）。serve 集成面断言：
// ① 默认关零 IO ② 开启后启动补跑单库快照（integrity ok）③ 保留策略只删自家
// ④ /health.backup 状态块。同秒不覆盖与 busy 兼容由 test/backup-worker.test.mjs 覆盖。
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { readServeAuth } from '../src/realtime/auth-token.mjs';

const CLI_PATH = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` — ${detail}`}`);
}

async function bootServe(home, { config }) {
  writeFileSync(join(home, 'lens.config.json'), JSON.stringify({ dataDir: home, timezone: 'Asia/Shanghai', sources: { fixture: { enabled: true } }, ...(config ?? {}) }));
  const init = spawnSyncBoot(['init', '--json'], home);
  if (init.status !== 0) throw new Error(`init failed: ${init.stderr?.slice(0, 200)}`);
  spawnSyncBoot(['ingest', '--source', 'fixture', '--json'], home);
  const child = spawn(process.execPath, [CLI_PATH, 'serve', '--port', '0', '--json'], {
    env: { ...process.env, LENS_HOME: home, LENS_CONFIG: join(home, 'lens.config.json') },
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
  // SEC-02: serve publishes the boot token to the local credential file rather
  // than stdout, and /health now needs it to answer with details.
  const token = port === null ? null : readServeAuth(home, { port })?.token ?? null;
  return { child, port, token };
}

function spawnSyncBoot(args, home) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: 'utf8',
    env: { ...process.env, LENS_HOME: home, LENS_CONFIG: join(home, 'lens.config.json') },
  });
}

async function shutdown(child) {
  child.kill('SIGTERM');
  await new Promise((resolve) => setTimeout(resolve, 800));
}

// SEC-02: an anonymous /health only returns `{ ok: true }`, so the acceptance
// script authenticates like every other local client.
async function fetchHealth(port, token) {
  const response = await fetch(`http://127.0.0.1:${port}/health`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  return response.json();
}

try {
  // --- ① 默认关：无 backup 块 → /health.backup.enabled=false，零备份 IO ---
  const homeA = mkdtempSync(join(tmpdir(), 'lens-m39-a-'));
  const serveA = await bootServe(homeA, { config: null });
  await new Promise((resolve) => setTimeout(resolve, 12000)); // 等 10s 启动 tick 过去
  const healthA = serveA.port ? await fetchHealth(serveA.port, serveA.token) : null;
  check('C1 default-off: /health reports disabled and no backups dir exists',
    healthA?.backup?.enabled === false && !existsSync(join(homeA, 'backups')),
    `enabled=${healthA?.backup?.enabled} dir=${existsSync(join(homeA, 'backups'))}`);
  await shutdown(serveA.child);
  rmSync(homeA, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

  // --- ②③④ 开启：keep=2 + 预置旧快照与无关文件 → 启动补跑单库、裁到 2、无关文件不碰 ---
  const homeB = mkdtempSync(join(tmpdir(), 'lens-m39-b-'));
  const backupsDir = join(homeB, 'backups');
  mkdirSync(backupsDir, { recursive: true });
  for (const name of ['lens-2026-01-01-000001.db', 'lens-2026-01-01-000002.db', 'lens-2026-01-01-000003.db']) {
    writeFileSync(join(backupsDir, name), 'old snapshot content');
  }
  writeFileSync(join(backupsDir, 'notes.txt'), 'not a snapshot');
  const serveB = await bootServe(homeB, { config: { backup: { enabled: true, intervalHours: 24, keep: 2 } } });
  await new Promise((resolve) => setTimeout(resolve, 12000)); // 等 10s 启动补跑
  const healthB = serveB.port ? await fetchHealth(serveB.port, serveB.token) : null;
  check('C2 /health.backup carries enabled + cadence + keep + lastRunAt',
    healthB?.backup?.enabled === true && healthB.backup.intervalHours === 24 && healthB.backup.keep === 2 && Boolean(healthB.backup.lastRunAt),
    JSON.stringify(healthB?.backup ?? null));
  const names = existsSync(backupsDir) ? readdirSync(backupsDir) : [];
  check('C3 boot round snapshots the usage db with integrity ok',
    healthB?.backup?.lastSnapshots?.length === 1 && healthB.backup.lastSnapshots.every((snap) => snap.integrity === 'ok')
    && names.some((n) => /^lens-\d{4}/.test(n)),
    `snapshots=${JSON.stringify(healthB?.backup?.lastSnapshots ?? null)}`);
  check('C4 retention prunes lens snapshots to keep=2 and never touches unrelated files',
    names.filter((n) => /^lens-/.test(n)).length === 2 && names.includes('notes.txt'),
    `lensCount=${names.filter((n) => /^lens-/.test(n)).length} notesSurvived=${names.includes('notes.txt')}`);
  check('C5 no error reported by the worker', healthB?.backup?.lastError == null, String(healthB?.backup?.lastError ?? ''));
  await shutdown(serveB.child);
  rmSync(homeB, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
} catch (error) {
  check('unexpected verifier crash', false, String(error?.stack ?? error));
}

const failed = checks.filter((entry) => !entry.ok);
console.log(`\nverify:m39 ${checks.length - failed.length}/${checks.length} checks passed`);
process.exit(failed.length > 0 ? 1 : 0);
