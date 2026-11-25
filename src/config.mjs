import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { defaultMiaoshouDbDir } from './adapters/miaoshou.mjs';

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

// CodeBuddy IDE keeps its extension logs under LOCALAPPDATA on Windows; other
// platforms have no such root, so the source simply stays unavailable until a
// logsDir is configured rather than probing a wrong path.
function codebuddyLogsDir() {
  const base = process.env.LOCALAPPDATA;
  if (!base) return null;
  return join(base, 'CodeBuddyExtension', 'Logs', 'CodeBuddyIDE');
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
    // recap only talks to a loopback Ollama; the model name is machine-local.
    recap: {
      model: 'qwen3.5-9b-writer-tolerant:latest',
      baseUrl: 'http://127.0.0.1:11434',
      skillUsagePath: expand('~/.qoder-cn/skill-usage.json'),
    },
    sources: {
      fixture: { enabled: false },
      // Domestic build: the install this machine uses day to day.
      workbuddy: { enabled: true, logsDir: expand('~/.workbuddy/logs') },
      // International build: separate product data root, kept as its own source.
      'workbuddy-intl': { enabled: true, logsDir: expand('~/.workbuddy-ai/logs') },
      zcode: { enabled: true, dbPath: expand('~/.zcode/cli/db/db.sqlite') },
      qoder: { enabled: true, projectsDir: expand('~/.qoder-cn/projects') },
      'qoder-credits': { enabled: true, dbPath: null },
      'qoder-desktop': { enabled: true, projectsDir: expand('~/.qoder/projects') },
      raccoon: { enabled: true, sessionsDir: expand('~/.office-raccoon/agent/sessions') },
      dsh: { enabled: true, sessionsDir: expand('~/.dsh/sessions') },
      codebuddy: { enabled: true, logsDir: codebuddyLogsDir() },
      minimax: { enabled: true, sessionsDir: expand('~/.minimax/v2/sessions') },
      codearts: { enabled: true, sessionsDir: expand('~/.codearts/kernel/sessions') },
      miaoshou: { enabled: true, dbDir: defaultMiaoshouDbDir() },
      codex: {
        enabled: false,
        sessionsDir: expand('~/.codex/sessions'),
        archivedDir: expand('~/.codex/archived_sessions'),
      },
    },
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
  const base = defaultConfig();
  for (const file of configCandidates(explicitPath)) {
    if (!existsSync(file)) continue;
    const user = JSON.parse(readFileSync(file, 'utf8'));
    return mergeConfig(base, user);
  }
  return base;
}

// Runtime source toggles persist as a minimal override file so a restart keeps
// the user's choice; the atomic rename avoids a half-written config.
export function saveSourceEnabled(explicitPath, source, enabled) {
  const path = resolveConfigPath(explicitPath);
  const user = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
  const sources = { ...(user.sources ?? {}) };
  sources[source] = { ...(sources[source] ?? {}), enabled };
  user.sources = sources;
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.lens.config.tmp-${process.pid}`);
  writeFileSync(tmp, `${JSON.stringify(user, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
  return path;
}

// Alert thresholds and the mute flag persist the same way; per-source daily
// budgets merge key by key so setting one source never drops the others.
export function saveRealtimeConfig(explicitPath, patch) {
  const path = resolveConfigPath(explicitPath);
  const user = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
  user.realtime = { ...(user.realtime ?? {}), ...patch };
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.lens.config.tmp-${process.pid}`);
  writeFileSync(tmp, `${JSON.stringify(user, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
  return path;
}

export function saveModelMappings(explicitPath, mappings) {
  const path = resolveConfigPath(explicitPath);
  const user = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
  user.modelMappings = mappings;
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.lens.config.tmp-${process.pid}`);
  writeFileSync(tmp, `${JSON.stringify(user, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
  return path;
}

export function saveAlertsConfig(explicitPath, patch) {
  const path = resolveConfigPath(explicitPath);
  const user = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
  const alerts = { ...(user.alerts ?? {}), ...patch };
  if (patch.dailyTokenBudget) {
    alerts.dailyTokenBudget = { ...(user.alerts?.dailyTokenBudget ?? {}), ...patch.dailyTokenBudget };
  }
  user.alerts = alerts;
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.lens.config.tmp-${process.pid}`);
  writeFileSync(tmp, `${JSON.stringify(user, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
  return path;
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
