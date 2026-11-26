// Release identity for the About page. A packaged app carries desktop/build-info.json
// (written by scripts/build-info.mjs before packaging); a dev checkout falls back
// to package.json + the short git hash. Never invents a commit: unknown stays unknown.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CURRENT_SCHEMA_VERSION } from '../src/db/migrations.mjs';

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
      schemaVersion: Number.isSafeInteger(baked.schemaVersion) ? baked.schemaVersion : CURRENT_SCHEMA_VERSION,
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
  return { version: String(pkg.version ?? '0.0.0'), commit, builtAt: null, schemaVersion: CURRENT_SCHEMA_VERSION, source: 'dev' };
}

export function getAppInfo({ root = ROOT, packaged = false, electron = null, node = null, serveRuntime = null } = {}) {
  const info = loadBuildInfo(root, { packaged });
  // serve 的版本号来自 package.json（src/cli.mjs 的 PACKAGE_VERSION），所以
  // 「运行版本 vs 磁盘版本」的一致性比对也必须用 package.json——build-info.json
  // 是打包那一刻烘进去的，dev 检出里常年滞后（本机就停在 0.1.84），拿它比会
  // 报假警。这里单独给一个字段，不改 version 的既有语义（关于页仍显示发布标识）。
  const pkgVersion = (readJson(join(root, 'package.json')) ?? {}).version;
  return {
    ...info,
    sourceVersion: pkgVersion ? String(pkgVersion) : null,
    versionMatchesSource: info.version === String(pkgVersion ?? ''),
    packaged: Boolean(packaged),
    electron: electron ?? null,
    node: node ?? null,
    // M40：serve 托管运行时——安装版默认内置 runtime（ELECTRON_RUN_AS_NODE），
    // LENS_NODE 显式指定系统 node 时如实标注
    serveRuntime: serveRuntime ?? null,
  };
}
