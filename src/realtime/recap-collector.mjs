import { collectRecap } from '../recap/store.mjs';

export function createRecapCollector({
  db,
  config,
  intervalMs = 30000,
  initialDelayMs = 15000,
  onCommit = null,
  now = Date.now,
}) {
  let timer = null;
  let stopped = false;
  let ticking = false;
  let runs = 0;
  let lastRunAt = null;
  let lastStats = null;
  let lastError = null;

  async function collectOnce() {
    if (stopped || ticking) return null;
    ticking = true;
    lastRunAt = new Date(now()).toISOString();
    try {
      const source = config.sources?.qoder ?? {};
      const expandedEnabled = ['raccoon', 'dsh'].some((id) => config.sources?.[id]?.enabled !== false && config.sources?.[id]?.sessionsDir);
      if ((source.enabled === false || !source.projectsDir) && !expandedEnabled) {
        lastStats = null;
        lastError = null;
        return null;
      }
      lastStats = await collectRecap({
        db,
        projectsDir: source.enabled === false ? null : source.projectsDir,
        sources: config.sources ?? {},
        skillUsagePath: config.recap?.skillUsagePath ?? null,
        timezone: config.timezone ?? 'Asia/Shanghai',
        now: now(),
      });
      lastError = lastStats.lastError ?? null;
      runs += 1;
      onCommit?.(lastStats);
      return lastStats;
    } catch (error) {
      lastError = error?.message ?? String(error);
      return null;
    } finally {
      ticking = false;
    }
  }

  async function loop() {
    await collectOnce();
    if (!stopped) timer = setTimeout(loop, Math.max(1000, Number(intervalMs) || 30000));
  }

  return {
    start() {
      if (!timer && !stopped) timer = setTimeout(loop, Math.max(0, Number(initialDelayMs) || 0));
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
    collectOnce,
    get status() {
      return { ticking, runs, lastRunAt, lastError, lastStats, stopped, intervalMs, initialDelayMs };
    },
  };
}
