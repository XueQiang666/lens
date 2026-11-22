// Release identity for the About page. A packaged app carries desktop/build-info.json
// (written by scripts/build-info.mjs before packaging); a dev checkout falls back
// to package.json + the short git hash. Never invents a commit: unknown stays unknown.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function loadBuildInfo(root = ROOT, { packaged = false } = {}) {
  const baked = readJson(join(root, 'desktop', 'build-info.json'));
  if (baked?.version) {
    return {
      version: String(baked.version),
      commit: String(baked.commit ?? 'unknown'),
      builtAt: baked.builtAt ?? null,
      source: 'build',
    };
  }
  const pkg = readJson(join(root, 'package.json')) ?? {};
  let commit = 'unknown';
  if (!packaged) {
    try {
      commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim() || 'unknown';
    } catch { /* no git in a packaged app: stay unknown rather than guess */ }
  }
  return { version: String(pkg.version ?? '0.0.0'), commit, builtAt: null, source: 'dev' };
}

export function getAppInfo({ root = ROOT, packaged = false, electron = null, node = null, serveRuntime = null } = {}) {
  const info = loadBuildInfo(root, { packaged });
  return {
    ...info,
    packaged: Boolean(packaged),
    electron: electron ?? null,
    node: node ?? null,
    // M40：serve 托管运行时——安装版默认内置 runtime（ELECTRON_RUN_AS_NODE），
    // LENS_NODE 显式指定系统 node 时如实标注
    serveRuntime: serveRuntime ?? null,
  };
}
