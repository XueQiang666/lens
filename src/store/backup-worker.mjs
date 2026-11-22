// M39 备份自动化：serve 内置定时快照 worker。默认关（enabled=false），显式开启
// 后按 memory.backup.intervalHours（默认 24）对 lens.db 与 memory.db 双库各出一份
// VACUUM INTO 快照，保留策略沿用 backup 的 keep（默认 7，只删自家前缀文件）。
//
// 心跳每 60s 重新读一次配置文件——开关/间隔/保留数改完即生效，无需重启 serve。
// 状态经 status() 暴露给 /health（服务状态页展示最近快照时间与错误）。
import { loadConfig } from '../config.mjs';
import { MEMORY_BACKUP_PATTERN, runBackup } from './backup.mjs';

export function createBackupWorker({ configPath, usageDbPath, memoryDbPath, dataDir, onState = null } = {}) {
  let timer = null;
  let bootTimer = null;
  let running = false;
  let lastRunAt = 0;
  const state = {
    enabled: false,
    lastRunAt: null,
    lastError: null,
    lastSnapshots: [],
    totalRuns: 0,
  };

  function readConfig() {
    try {
      const config = loadConfig(configPath ?? null);
      const block = config.backup ?? {};
      return {
        enabled: block.enabled === true,
        intervalHours: Math.max(1, Number(block.intervalHours ?? 24)),
        keep: block.keep == null ? 7 : Math.max(1, Number(block.keep)),
      };
    } catch (error) {
      return { enabled: false, intervalHours: 24, keep: 7, error: String(error?.message ?? error) };
    }
  }

  async function tick(force = false) {
    const cfg = readConfig();
    state.enabled = cfg.enabled;
    if (!cfg.enabled || running) return null;
    if (!force && Date.now() - lastRunAt < cfg.intervalHours * 3600000) return null;
    running = true;
    try {
      const backupsDir = `${(dataDir ?? '.').replaceAll('\\', '/')}/backups`;
      const snapshots = [];
      const errors = [];
      for (const target of [
        { prefix: 'lens', dbPath: usageDbPath, countQuery: 'usage_event' },
        { prefix: 'memory', dbPath: memoryDbPath, countQuery: null, pattern: MEMORY_BACKUP_PATTERN },
      ]) {
        if (!target.dbPath) continue;
        try {
          const result = runBackup({
            dbPath: target.dbPath,
            backupsDir,
            keep: cfg.keep,
            prefix: target.prefix,
            countQuery: target.countQuery,
          });
          snapshots.push({ prefix: target.prefix, path: result.path, bytes: result.bytes, integrity: result.integrity, kept: result.kept });
        } catch (error) {
          errors.push(`${target.prefix}: ${String(error?.message ?? error).slice(0, 160)}`);
        }
      }
      lastRunAt = Date.now();
      state.lastRunAt = new Date().toISOString();
      state.totalRuns += 1;
      state.lastSnapshots = snapshots;
      state.lastError = errors.length ? errors.join(' | ') : null;
      onState?.(state);
      return { ok: errors.length === 0, snapshots, errors };
    } catch (error) {
      state.lastError = String(error?.message ?? error).slice(0, 200);
      state.lastRunAt = new Date().toISOString();
      return { ok: false, error: state.lastError };
    } finally {
      running = false;
    }
  }

  return {
    start() {
      if (timer) return;
      // 开机 10s 后首查：开启状态下启动即补一份快照（增量语义天然幂等）
      bootTimer = setTimeout(() => { void tick(); }, 10000);
      timer = setInterval(() => { void tick(); }, 60000);
    },
    runNow: () => tick(true),
    status() {
      const cfg = readConfig();
      return { ...state, enabled: cfg.enabled, intervalHours: cfg.intervalHours, keep: cfg.keep };
    },
    stop() {
      if (bootTimer) clearTimeout(bootTimer);
      if (timer) clearInterval(timer);
      bootTimer = null;
      timer = null;
    },
  };
}
