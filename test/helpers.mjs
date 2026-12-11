import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { tempRoot } from '../scripts/temp-root.mjs';

export const CLI_PATH = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
export const TEST_AUTH_TOKEN = 'test-auth-token-0123456789abcdef0123456789abcdef';
export const authHeaders = (token = TEST_AUTH_TOKEN) => ({ Authorization: `Bearer ${token}` });

// 临时家目录落在仓库内 .lens/tmp（不占 C 盘），进程退出由 temp-root 统一清。
export function makeTempHome() {
  const dir = tempRoot('test-home');
  return {
    dir,
    dbPath: join(dir, 'lens.db'),
    env: { LENS_HOME: dir },
    cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
  };
}

export function runCli(args, { env = {}, timeout } = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    ...(timeout ? { timeout, killSignal: 'SIGTERM' } : {}),
  });
}

// stop() defers the DB close while a tick is in flight; cleanup must wait for
// it or Windows rmSync hits EPERM on the still-open WAL files.
export async function stopCollector(collector) {
  if (!collector) return;
  collector.stop();
  for (let i = 0; i < 40 && collector.status.ticking; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
