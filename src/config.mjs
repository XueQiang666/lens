import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { defaultSourcesConfig } from './adapters/default-config.mjs';
import { writeAtomic } from './atomic-write.mjs';

const PATH_KEYS = new Set([
  'dataDir',
  'logsDir',
  'dbPath',
  'dbDir',
  'projectsDir',
  'sessionsDir',
  'archivedDir',
  'indexPath',
]);

function expand(value) {
  if (typeof value !== 'string') return value;
  if (value.startsWith('~')) return join(homedir(), value.slice(1));
  return value;
}

export function defaultConfig() {
  const home = expand(process.env.LENS_HOME || '~/.lens');
  return {
    dataDir: home,
    timezone: 'Asia/Shanghai',
    // Legacy display-name folding remains supported. New mappings can scope an
    // exact raw/display name to an editor/provider and carry a stable model ID.
    modelAliases: {},
    modelMappings: [],
    realtime: { port: 8787, activeIntervalMs: 1000, idleIntervalMs: 5000, recapInitialDelayMs: 15000, recapIntervalMs: 30000 },
    backup: {
      enabled: false,
      intervalHours: 24,
      keep: 7,
      // M61: encrypted snapshot mirror in a private Git repo. Off by default;
      // `backup sync --repo <url>` turns it on and persists the destination.
      // `intervalMinutes` is the desktop auto-sync cadence (0 = manual only).
      offsite: { enabled: false, repo: null, branch: 'main', keep: 4, shardsKeep: 14, stagingDir: null, passphraseFile: null, intervalMinutes: 0 },
    },
    // M58: stable per-machine identity for shard export. `local` is the value
    // stamped on rows this machine ingested, so an unassigned device can never
    // be mistaken for a peer.
    device: { id: null, name: null },
    // recap sends text only to loopback unless the operator explicitly opts in.
    recap: {
      model: 'qwen3.5-9b-writer-tolerant:latest',
      baseUrl: 'http://127.0.0.1:11434',
      allowRemote: false,
      skillUsagePath: expand('~/.qoder-cn/skill-usage.json'),
    },
    sources: defaultSourcesConfig(),
  };
}

function configCandidates(explicitPath) {
  const home = expand(process.env.LENS_HOME || '~/.lens');
  return [explicitPath, process.env.LENS_CONFIG, join(process.cwd(), 'lens.config.json'), join(home, 'lens.config.json')]
    .filter(Boolean)
    .map(expand);
}

// First existing candidate wins; with none present an explicit path is honored
// as the write target, otherwise the user-level file under the data home.
export function resolveConfigPath(explicitPath) {
  const candidates = configCandidates(explicitPath);
  const existing = candidates.find((candidate) => existsSync(candidate));
  if (existing) return existing;
  return explicitPath ? expand(explicitPath) : candidates[candidates.length - 1];
}

export function loadConfig(explicitPath) {
  const path = resolveConfigPath(explicitPath);
  const fileConfig = readConfigObject(path);
  const merged = mergeConfig(defaultConfig(), fileConfig);
  // Keep the hand-written source blocks next to the merged ones: a source may
  // need to tell "this file only set logsDir" from "the default sessionsDir was
  // merged in behind me" (CodeBuddy's legacy-only contract).
  const declared = {};
  for (const [key, value] of Object.entries(fileConfig?.sources ?? {})) {
    if (value && typeof value === 'object' && !Array.isArray(value)) declared[key] = { ...value };
  }
  Object.defineProperty(merged, 'declaredSources', { value: declared, enumerable: false, writable: false });
  return merged;
}

function readConfigObject(path) {
  if (!existsSync(path)) return {};
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('expected an object');
    return value;
  } catch (error) {
    throw new Error(`invalid config JSON: ${path}: ${String(error?.message ?? error)}`);
  }
}

const LOCK_SCHEMA = 'CREATE TABLE IF NOT EXISTS config_lock (id INTEGER PRIMARY KEY CHECK(id = 1))';
const LOCK_ATTEMPTS = 5;

// `busy_timeout` only governs SQLITE_BUSY. A write that loses the race while
// the lock file is still being created surfaces as SQLITE_READONLY, which the
// busy handler never sees — so a brand-new lock DB opened by several writers at
// once could fail outright instead of queueing (D38). Taking the lock first
// keeps schema creation inside the lock we already hold, and the bounded retry
// covers the first BEGIN on a file another process is still initialising.
function isLockRace(error) {
  // `errcode` may be an extended code, so compare the primary result only:
  // SQLITE_BUSY (5), SQLITE_LOCKED (6) and SQLITE_READONLY (8) are all "someone
  // else is writing this file right now" from the caller's point of view.
  const primary = (error?.errcode ?? 0) & 0xff;
  if (primary === 5 || primary === 6 || primary === 8) return true;
  return /readonly database|database is locked|database table is locked/i.test(String(error?.message ?? ''));
}

function acquireLockDb(path) {
  for (let attempt = 0; ; attempt += 1) {
    const lockDb = new DatabaseSync(`${path}.lock.sqlite`);
    try {
      lockDb.exec('PRAGMA busy_timeout = 5000');
      lockDb.exec('BEGIN IMMEDIATE');
      lockDb.exec(LOCK_SCHEMA);
      return lockDb;
    } catch (error) {
      lockDb.close();
      if (!isLockRace(error) || attempt >= LOCK_ATTEMPTS) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

function mutateConfig(explicitPath, mutate) {
  const path = resolveConfigPath(explicitPath);
  mkdirSync(dirname(path), { recursive: true });
  const lockDb = acquireLockDb(path);
  try {
    const user = readConfigObject(path);
    mutate(user);
    writeAtomic(path, `${JSON.stringify(user, null, 2)}\n`);
    lockDb.exec('COMMIT');
    return path;
  } catch (error) {
    if (lockDb.isTransaction) lockDb.exec('ROLLBACK');
    throw error;
  } finally {
    lockDb.close();
  }
}

export function saveSourceEnabled(explicitPath, source, enabled) {
  return mutateConfig(explicitPath, (user) => {
    const sources = { ...(user.sources ?? {}) };
    sources[source] = { ...(sources[source] ?? {}), enabled };
    user.sources = sources;
  });
}

export function saveRealtimeConfig(explicitPath, patch) {
  return mutateConfig(explicitPath, (user) => {
    user.realtime = { ...(user.realtime ?? {}), ...patch };
  });
}

export function saveModelMappings(explicitPath, mappings) {
  return mutateConfig(explicitPath, (user) => {
    user.modelMappings = mappings;
  });
}

export function saveBackupConfig(explicitPath, patch) {
  return mutateConfig(explicitPath, (user) => {
    user.backup = { ...(user.backup ?? {}), ...patch };
  });
}

// M58: device identity lives in the config file, not in the database, because
// `backup restore` replaces the database — the identity must survive that.
// Rows ingested on this machine carry 'local'; export maps that to this id, so
// 'local' never collides with a peer's device id.
export function resolveDeviceId(explicitPath, { create = false, name = null } = {}) {
  const path = resolveConfigPath(explicitPath);
  const user = readConfigObject(path);
  const current = user?.device;
  if (current && typeof current.id === 'string' && current.id.trim() !== '' && current.id.trim() !== 'local') {
    return {
      id: current.id.trim(),
      name: typeof current.name === 'string' ? current.name : null,
      configPath: path,
      created: false,
    };
  }
  if (!create) return { id: null, name: null, configPath: path, created: false };
  let host = null;
  try { host = hostname(); } catch { host = null; }
  const device = { id: randomUUID(), name: name ?? host };
  mutateConfig(explicitPath, (target) => {
    target.device = { ...(target.device ?? {}), ...device };
  });
  return { ...device, configPath: path, created: true };
}

export function saveAlertsConfig(explicitPath, patch) {
  return mutateConfig(explicitPath, (user) => {
    const alerts = { ...(user.alerts ?? {}), ...patch };
    if (patch.dailyTokenBudget) {
      alerts.dailyTokenBudget = { ...(user.alerts?.dailyTokenBudget ?? {}), ...patch.dailyTokenBudget };
    }
    user.alerts = alerts;
  });
}

function mergeConfig(base, override) {
  const out = { ...base };
  for (const [key, value] of Object.entries(override ?? {})) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      out[key] = mergeConfig(base[key] ?? {}, value);
    } else {
      out[key] = value;
    }
  }
  for (const key of Object.keys(out)) {
    if (PATH_KEYS.has(key)) out[key] = expand(out[key]);
  }
  return out;
}

export function databasePath(config, override) {
  if (override) return resolve(expand(override));
  return resolve(join(expand(config.dataDir), 'lens.db'));
}

export function ensureDatabaseFile(config, override) {
  const target = databasePath(config, override);
  mkdirSync(dirname(target), { recursive: true });
  return target;
}
