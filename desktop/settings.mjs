import { mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { writeAtomic } from '../src/atomic-write.mjs';

function settingsFile() {
  const home = process.env.LENS_HOME || join(homedir(), '.lens');
  return join(home, 'desktop-settings.json');
}

// Network access is opt-in: update checks stay off (and the feed empty) until
// the user explicitly turns them on in the About panel.
export const DEFAULT_SETTINGS = {
  autostart: false,
  clickThrough: false,
  port: 8787,
  // A saved `port` predating this flag counts as explicit; a fresh install
  // follows lens.config realtime.port until the user overrides it (D161/A22).
  portExplicit: false,
  serveDb: null,
  serveConfig: null,
  updateCheck: false,
  updateCheckUrl: '',
  // Float preferences: 3s keeps the snapshot feeling live without the 1s
  // polling being wasteful; detailed keeps the old full layout. Glass mode
  // drops the near-opaque panel fill; opacity fades the whole float.
  floatMode: 'detailed',
  floatRefreshMs: 3000,
  floatGlass: false,
  floatOpacity: 100,
  floatTheme: 'void',
  // Cold start shows only the float; the dashboard window is created and
  // preheats its realtime link but stays hidden until asked for.
  openMainOnStart: false,
  // Dedicated first-install window: shown instead of the float until the user
  // finishes or skips the guided setup, then the main dashboard opens once.
  onboardingDone: false,
  // Last dashboard geometry, restored only when it still overlaps a monitor.
  mainBounds: null,
  // One-time tray balloon after the first hide, so the float never seems lost.
  floatHideHintSeen: false,
};

export function loadSettings() {
  try {
    const parsed = JSON.parse(readFileSync(settingsFile(), 'utf8'));
    const hasPort = Object.prototype.hasOwnProperty.call(parsed, 'port');
    return { ...DEFAULT_SETTINGS, ...parsed, portExplicit: parsed.portExplicit ?? hasPort };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings, options = {}) {
  const file = settingsFile();
  mkdirSync(dirname(file), { recursive: true });
  writeAtomic(file, `${JSON.stringify(settings, null, 2)}\n`, options);
}
