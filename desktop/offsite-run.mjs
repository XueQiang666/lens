import { spawn } from 'node:child_process';

// Build the CLI arguments for one offsite sync tick. Kept in a module so tests
// can assert the exact argument list without importing Electron.
export function buildOffsiteSyncArgs({ repo, branch = 'main', keep = 4, stagingDir }) {
  const args = ['backup', 'sync', '--json', '--repo', String(repo), '--branch', String(branch), '--keep', String(keep)];
  if (stagingDir) args.push('--staging', String(stagingDir));
  return args;
}

// The CLI prints the real error on the first line and the call stack below it.
// Taking only the tail dumped the frames (`at cli.mjs:1513:1 | ModuleJob.run`)
// and threw away the message, so a failed sync looked like a stack dump.
export function formatSyncFailure(stderr, stdout, code) {
  const text = String(stderr || stdout || '').trim();
  if (!text) return `backup sync exited with code ${code}`;
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const hasStack = lines.length > 1 && lines.slice(1).some((line) => /^at\s/.test(line));
  const picked = hasStack ? lines.slice(0, 4) : lines.slice(-3);
  return picked.join(' | ').slice(0, 1200);
}

// Run `backup sync --json` in a child Node process. The sync does VACUUM INTO,
// scrypt sealing and `git push` synchronously; running it inside Electron's
// main process froze the whole window while the network upload was in flight.
// The passphrase travels through the child environment, never argv.
export function runOffsiteSync({
  cliEntry,
  nodeBinary = process.execPath,
  args,
  passphrase,
  cwd = undefined,
  env = process.env,
  spawnImpl = spawn,
}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let child;
    try {
      child = spawnImpl(nodeBinary, [cliEntry, ...args], {
        cwd,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...env, ELECTRON_RUN_AS_NODE: '1', LENS_BACKUP_PASSPHRASE: String(passphrase ?? '') },
      });
    } catch (error) {
      finish({ ok: false, error: String(error?.message ?? error), code: error?.code ?? 'offsite_spawn_failed' });
      return;
    }
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => { stdout += chunk; });
    child.stderr?.on('data', (chunk) => { stderr += chunk; });
    child.once('error', (error) => {
      finish({ ok: false, error: String(error?.message ?? error), code: error?.code ?? 'offsite_spawn_failed' });
    });
    child.once('close', (code) => {
      if (code !== 0) {
        const raw = String(stderr || stdout || '').trim();
        finish({
          ok: false,
          error: formatSyncFailure(stderr, stdout, code),
          detail: raw.slice(0, 8000),
          code: 'offsite_sync_failed',
        });
        return;
      }
      try {
        finish({ ok: true, result: JSON.parse(stdout) });
      } catch (error) {
        finish({ ok: false, error: `无法解析同步输出：${String(error?.message ?? error)}`, code: 'offsite_sync_bad_output' });
      }
    });
  });
}
