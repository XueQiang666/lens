import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CLI_PATH = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));

export function makeTempHome() {
  const dir = mkdtempSync(join(tmpdir(), 'lens-test-'));
  return {
    dir,
    dbPath: join(dir, 'lens.db'),
    env: { LENS_HOME: dir },
    cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
  };
}

export function runCli(args, { env = {} } = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}
