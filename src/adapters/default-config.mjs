import { homedir } from 'node:os';
import { join } from 'node:path';

import { defaultDoubaoWorkSessionsDir } from './doubaowork.mjs';
import { defaultMiaoshouDbDir } from './miaoshou.mjs';
import { defaultSessionsRoot } from './minimax.mjs';

function expand(value) {
  return value.startsWith('~') ? join(homedir(), value.slice(1)) : value;
}

// Source defaults live in the adapter layer, not in config.mjs. The config
// module now asks this registry for a shape instead of importing each concrete
// adapter (D18/A18).
export function defaultSourcesConfig() {
  const base = process.env.LOCALAPPDATA;
  return {
    fixture: { enabled: false },
    workbuddy: { enabled: true, logsDir: expand('~/.workbuddy/logs') },
    'workbuddy-intl': { enabled: true, logsDir: expand('~/.workbuddy-ai/logs') },
    zcode: { enabled: true, dbPath: expand('~/.zcode/cli/db/db.sqlite') },
    qoder: { enabled: true, projectsDir: expand('~/.qoder-cn/projects') },
    'qoder-credits': { enabled: true, dbPath: null },
    'qoder-desktop': { enabled: true, projectsDir: expand('~/.qoder/projects') },
    raccoon: { enabled: true, sessionsDir: expand('~/.office-raccoon/agent/sessions') },
    dsh: { enabled: true, sessionsDir: expand('~/.dsh/sessions') },
    // CodeBuddy 3.10 moved model steps out of the per-day UI logs into the
    // session journal; both are listed so an older install still collects.
    codebuddy: {
      enabled: true,
      sessionsDir: expand('~/.codebuddy/projects'),
      logsDir: base ? join(base, 'CodeBuddyExtension', 'Logs', 'CodeBuddyIDE') : null,
    },
    // MiniMax keeps its session journal under a data parent the app itself
    // records, and that parent moves. `extraSessionsDirs: null` means "follow the
    // parents MiniMax recorded"; a list pins the roots explicitly.
    minimax: { enabled: true, sessionsDir: defaultSessionsRoot(), extraSessionsDirs: null },
    codearts: { enabled: true, sessionsDir: expand('~/.codearts/kernel/sessions') },
    miaoshou: { enabled: true, dbDir: defaultMiaoshouDbDir() },
    doubaowork: { enabled: false, sessionsDir: defaultDoubaoWorkSessionsDir() },
    stepcode: { enabled: true, sessionsDir: expand('~/.stepcode/agent/sessions') },
    // Codex keeps live rollouts under sessions/ and rotated ones under
    // archived_sessions/; both hang off the data dir, so one root is enough.
    codex: { enabled: true, dataDir: expand('~/.codex') },
    // Claude Code keeps one transcript per session under projects/<encoded-cwd>.
    'claude-code': { enabled: true, projectsDir: expand('~/.claude/projects') },
    // Pi CLI saves one JSONL session tree per conversation under sessions/.
    pi: { enabled: true, sessionsDir: expand('~/.pi/agent/sessions') },
    // Pi Desktop records per-request usage in its own SQLite database.
    'pi-desktop': { enabled: true, dbPath: expand('~/.pi-desktop/pi.sqlite') },
  };
}
