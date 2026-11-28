import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CLI_PATH = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
export const TEST_AUTH_TOKEN = 'test-auth-token-0123456789abcdef0123456789abcdef';
export const authHeaders = (token = TEST_AUTH_TOKEN) => ({ Authorization: `Bearer ${token}` });

export function makeTempHome() {
  const dir = mkdtempSync(join(tmpdir(), 'lens-test-'));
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
