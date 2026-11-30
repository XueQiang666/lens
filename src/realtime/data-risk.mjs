import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { getAdapter, listAdapters } from '../adapters/index.mjs';
import { listBackups } from '../store/backup.mjs';

const DAY_MS = 86400000;
const SHORT_WINDOW_SOURCES = new Set(['workbuddy', 'workbuddy-intl', 'codebuddy']);

export function staleThresholdDays(source) {
  return SHORT_WINDOW_SOURCES.has(source) ? 3 : 7;
}

export function buildSourceStale(db, { config, now = Date.now() } = {}) {
  const states = new Map(db.prepare('SELECT source, last_ok_at FROM source_state').all().map((row) => [row.source, row.last_ok_at]));
  const stale = [];
  for (const id of listAdapters()) {
    if (config?.sources?.[id]?.enabled !== true) continue;
    const lastOkAt = states.get(id) ?? null;
    if (!lastOkAt) continue;
    const ageMs = Math.max(0, now - Date.parse(lastOkAt));
    const thresholdDays = staleThresholdDays(id);
    if (Number.isFinite(ageMs) && ageMs > thresholdDays * DAY_MS) {
      stale.push({
        id,
        label: getAdapter(id)?.label ?? id,
        lastOkAt,
        staleDays: Math.floor(ageMs / DAY_MS),
        thresholdDays,
      });
    }
  }
  return stale.sort((a, b) => b.staleDays - a.staleDays || a.id.localeCompare(b.id));
}

function earliestEvents(db) {
  const rows = db.prepare(`
    SELECT source, MIN(ts_utc) AS earliest FROM (
      SELECT source, ts_utc FROM usage_event
      UNION ALL SELECT source, ts_utc FROM credit_event
      UNION ALL SELECT source, started_at AS ts_utc FROM activity_session
    ) GROUP BY source
  `).all();
  return new Map(rows.map((row) => [row.source, row.earliest]));
}

export function buildDataRisk({ db = null, dbPath = null, config, configPath = null, backupsDir = null, now = Date.now() } = {}) {
  if (!db && !dbPath) throw new Error('buildDataRisk requires db or dbPath');
  const owned = !db;
  if (owned) db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const backupDir = backupsDir ?? join(config?.dataDir ?? '.', 'backups');
    const snapshots = listBackups({ backupsDir: backupDir });
    const configExists = Boolean(configPath && existsSync(configPath));
    const firstRun = !configExists && snapshots.length === 0;
    const backupEnabled = config?.backup?.enabled === true;
    const earliest = earliestEvents(db);
    const sources = listAdapters()
      .filter((id) => config?.sources?.[id]?.enabled === true)
      .map((id) => ({
        id,
        label: getAdapter(id)?.label ?? id,
        earliestEventAt: earliest.get(id) ?? null,
      }));
    return {
      firstRun,
      backup: {
        enabled: backupEnabled,
        snapshotCount: snapshots.length,
        latestSnapshotAt: snapshots[0]?.mtime ?? null,
        needsAttention: !backupEnabled || snapshots.length === 0,
      },
      sourceWindow: {
        limited: sources.length > 0,
        sources,
      },
      generatedAt: new Date(now).toISOString(),
    };
  } finally {
    if (owned) db.close();
  }
}
