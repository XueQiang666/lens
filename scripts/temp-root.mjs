/**
 * 验证脚本的临时目录统一工厂（收敛 55 处 `mkdtempSync(join(tmpdir(), 'lens-…'))`）。
 *
 * 为什么存在：此前每个 verify-*.mjs 各自在 `%TEMP%` 下建随机目录，清理靠各脚本自己
 * 的 finally。两类泄漏同时发生：
 *  1. 部分脚本压根不清理（verify-m11 的 finally 里只留一句 `Leftover temp dir is harmless.`）；
 *  2. 写了 `rmSync(dir, { force: true })` 但 SQLite 的 -wal/-shm 句柄未释放时静默失败，
 *     `force` 吞掉错误，目录残留。
 * 实测 `%TEMP%` 堆积 137 个 `lens-*` 目录、2.27 GB，把 C 盘吃掉——垃圾不是某个用例
 * 写的，是"清理那一步"写的。
 *
 * 口径（两层防线）：
 *  - 位置：根目录落在仓库内 `.lens/tmp/`（已在 .gitignore），不落 C 盘。即使清理失败，
 *    残留也在项目盘上，`rm -rf .lens` 一次带走，不再蚕食系统盘。
 *  - 时机：一个进程一个根 `lens-verify-<pid>`，进程退出整体删；删不掉时**不吞错**，
 *    留在 `.lens/tmp/` 里可见，并由 `sweepTempRoots()` 在下次 gate 开头统一清扫。
 *
 * 用法：`const dir = tempRoot('m11-live')`。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');

/** 所有验证脚本共用的临时根容器（仓库内，.gitignore 已忽略）。 */
export const TEMP_BASE = join(ROOT_DIR, '.lens', 'tmp');

/** 进程级唯一根目录名（含 pid，避免并发 gate 互相删除）。 */
const PROCESS_ROOT = `lens-verify-${process.pid}`;

let rootDir = null;

function ensureRoot() {
  if (rootDir !== null) return rootDir;
  mkdirSync(TEMP_BASE, { recursive: true });
  rootDir = mkdtempSync(join(TEMP_BASE, `${PROCESS_ROOT}-`));
  registerCleanup(rootDir);
  return rootDir;
}

/**
 * 拿一个验证脚本专用临时目录，挂在进程级根下。
 * @param {string} tag 用途标签，仅用于目录名可读性（不必唯一，重名会追加序号）。
 * @returns {string} 绝对路径
 */
export function tempRoot(tag = 'x') {
  const base = ensureRoot();
  const safe = String(tag)
    .replace(/[^a-zA-Z0-9._-]/g, '-')
    // 去掉点号：标签来自脚本作者，但 `.`/`..` 会让 join 逃出临时根，一律不容忍。
    .replace(/\./g, '-')
    .replace(/^-+|-+$/g, '') || 'x';
  let dir = join(base, safe);
  let n = 1;
  while (existsSync(dir)) dir = join(base, `${safe}-${n++}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * 立即清理本进程的根（正常收尾用）。**不吞错误**——删不掉必须可见，
 * 否则又退回"force 吞错、残留静默累积"的老路。
 * @returns {boolean} 是否已清空
 */
export function cleanupTempRoot() {
  if (rootDir === null || !existsSync(rootDir)) return true;
  rmSync(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  return !existsSync(rootDir);
}

/**
 * 扫掉 `.lens/tmp` 下历史残留（含已崩溃/强杀进程留下的根）。
 * 供 gate 开头与收尾调用；单个目录清不掉不阻断（可能有句柄占用），下一轮再清。
 *
 * 只清"进程已不存在"的根：另一个终端正在跑的 verify 脚本，其 pid 仍然存活，跳过它，
 * 避免 gate 与手动跑脚本互相删除。
 * @param {number} [keepPid] 额外保留该 pid 的根（一般不需要；process.pid 会被自动保留）
 * @returns {number} 清掉的目录数
 */
export function sweepTempRoots(keepPid = null) {
  if (!existsSync(TEMP_BASE)) return 0;
  let entries;
  try {
    entries = readdirSync(TEMP_BASE);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of entries) {
    if (!name.startsWith('lens-verify-')) continue;
    const match = /^lens-verify-(\d+)-/.exec(name);
    if (match) {
      const pid = Number(match[1]);
      if (pid === process.pid || pid === keepPid) continue;
      if (isAlive(pid)) continue; // 别的进程正在用，不动
    }
    try {
      rmSync(join(TEMP_BASE, name), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      removed += 1;
    } catch {
      // 句柄占用时留给下一轮
    }
  }
  return removed;
}

/** 进程是否还活着（Windows 与 POSIX 都适用）。 */
function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/** 进程退出兜底：正常 cleanup 未跑到时（断言失败/强杀）也清一次。 */
function registerCleanup(dir) {
  const once = () => {
    try {
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // 退出钩子里无法抛错（会污染退出码），尽力而为
    }
  };
  process.once('exit', once);
  process.once('SIGINT', once);
  process.once('SIGTERM', once);
}
