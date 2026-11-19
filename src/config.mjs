import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const PATH_KEYS = new Set([
  'dataDir',
  'logsDir',
  'dbPath',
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
    realtime: { port: 8787 },
    sources: {
      fixture: { enabled: false },
      // Domestic build: the install this machine uses day to day.
      workbuddy: { enabled: true, logsDir: expand('~/.workbuddy/logs') },
      // International build: separate product data root, kept as its own source.
      'workbuddy-intl': { enabled: true, logsDir: expand('~/.workbuddy-ai/logs') },
      zcode: { enabled: true, dbPath: expand('~/.zcode/cli/db/db.sqlite') },
      qoder: { enabled: true, projectsDir: expand('~/.qoder-cn/projects') },
      'qoder-desktop': { enabled: true, projectsDir: expand('~/.qoder/projects') },
      raccoon: { enabled: true, sessionsDir: expand('~/.office-raccoon/agent/sessions') },
      dsh: { enabled: true, sessionsDir: expand('~/.dsh/sessions') },
      codex: {
        enabled: false,
        sessionsDir: expand('~/.codex/sessions'),
        archivedDir: expand('~/.codex/archived_sessions'),
      },
    },
  };
}

export function loadConfig(explicitPath) {
  const base = defaultConfig();
  const candidates = [explicitPath, process.env.LENS_CONFIG, join(process.cwd(), 'lens.config.json')].filter(Boolean);

  for (const candidate of candidates) {
    const file = expand(candidate);
    if (!existsSync(file)) continue;
    const user = JSON.parse(readFileSync(file, 'utf8'));
    return mergeConfig(base, user);
  }
  return base;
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
