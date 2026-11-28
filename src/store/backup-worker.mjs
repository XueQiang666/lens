// M39 备份自动化：serve 内置定时快照 worker。默认关（enabled=false），显式开启
// 后按 backup.intervalHours（默认 24）对 lens.db 出一份 VACUUM INTO 快照，
// 保留策略沿用 backup 的 keep（默认 7，只删自家前缀文件）。
//
// 心跳每 60s 重新读一次配置文件——开关/间隔/保留数改完即生效，无需重启 serve。
// 状态经 status() 暴露给 /health（服务状态页展示最近快照时间与错误）。
import { loadConfig } from '../config.mjs';
import { DEFAULT_KEEP, parseRetention, runBackup } from './backup.mjs';

const DEFAULT_INTERVAL_HOURS = 24;

// `Number('24h')`, `Number(null)` and `Number(undefined)` are NaN, and
// `Math.max(1, NaN)` is NaN too — the old clamp let a NaN interval through, the
// throttle comparison was always false, and the worker vacuumed the whole
// database on every 60s tick (D51). Anything that is not a positive finite
// number falls back to the documented default and reports why.
function parseIntervalHours(value) {
  const hours = Number(value);
  if (Number.isFinite(hours) && hours > 0) return { hours, error: null };
  return {
    hours: DEFAULT_INTERVAL_HOURS,
    error: `invalid backup.intervalHours value: ${JSON.stringify(value)} (expected a positive number of hours); using ${DEFAULT_INTERVAL_HOURS}`,
  };
}

export function createBackupWorker({ configPath, usageDbPath, dataDir, onState = null } = {}) {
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
    warning: null,
  };

  function readConfig() {
    try {
      const config = loadConfig(configPath ?? null);
      const block = config.backup ?? {};
      const rawKeep = block.keep ?? DEFAULT_KEEP;
      const keep = parseRetention(rawKeep);
      // `undefined` means "not configured" and is not a problem. Anything else
      // — including an explicit null or a string like "24h" — has to survive
      // parseIntervalHours, otherwise it silently becomes NaN (D51).
      const rawInterval = block.intervalHours;
      const interval = rawInterval === undefined
        ? { hours: DEFAULT_INTERVAL_HOURS, error: null }
        : parseIntervalHours(rawInterval);
      const keepError = keep === null
        ? `invalid backup.keep value: ${JSON.stringify(rawKeep)} (expected a non-negative safe integer N or Nd)`
        : null;
      return {
        enabled: block.enabled === true,
        intervalHours: interval.hours,
        keep,
        // A broken `keep` makes the run unsafe to attempt; a broken interval
        // only costs us the throttle, so it degrades to a warning (D51).
        error: keepError,
        warning: interval.error,
      };
    } catch (error) {
      return {
        enabled: false,
        intervalHours: DEFAULT_INTERVAL_HOURS,
        keep: DEFAULT_KEEP,
        error: String(error?.message ?? error),
        warning: null,
      };
    }
  }

  async function tick(force = false) {
    const cfg = readConfig();
    state.enabled = cfg.enabled;
    if (cfg.error) {
      state.lastError = cfg.error;
      onState?.(state);
      return { ok: false, error: cfg.error, snapshots: [], errors: [cfg.error] };
    }
    if (cfg.warning) state.warning = cfg.warning;
    else state.warning = null;
    if (!cfg.enabled || running) return null;
    if (!force && Date.now() - lastRunAt < cfg.intervalHours * 3600000) return null;
    running = true;
    try {
      const backupsDir = `${(dataDir ?? '.').replaceAll('\\', '/')}/backups`;
      const snapshots = [];
      const errors = [];
      try {
        const result = runBackup({
          dbPath: usageDbPath,
          backupsDir,
          keep: cfg.keep,
          prefix: 'lens',
          countQuery: 'usage_event',
        });
        snapshots.push({ prefix: 'lens', path: result.path, bytes: result.bytes, integrity: result.integrity, kept: result.kept });
      } catch (error) {
        errors.push(`lens: ${String(error?.message ?? error).slice(0, 160)}`);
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
      return {
        ...state,
        enabled: cfg.enabled,
        intervalHours: cfg.intervalHours,
        keep: cfg.keep,
        error: cfg.error ?? null,
        warning: cfg.warning ?? null,
        lastError: cfg.error ?? state.lastError,
      };
    },
    stop() {
      if (bootTimer) clearTimeout(bootTimer);
      if (timer) clearInterval(timer);
      bootTimer = null;
      timer = null;
    },
  };
}
