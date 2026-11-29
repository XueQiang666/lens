import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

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
  // Last dashboard geometry, restored only when it still overlaps a monitor.
  mainBounds: null,
  // One-time tray balloon after the first hide, so the float never seems lost.
  floatHideHintSeen: false,
};

export function loadSettings() {
  try {
    const parsed = JSON.parse(readFileSync(settingsFile(), 'utf8'));
    return { ...DEFAULT_SETTINGS, ...parsed };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings, {
  renameImpl = renameSync,
  unlinkImpl = unlinkSync,
  writeFileImpl = writeFileSync,
} = {}) {
  const file = settingsFile();
  mkdirSync(dirname(file), { recursive: true });
  const tmp = join(dirname(file), `.desktop-settings.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  try {
    writeFileImpl(tmp, `${JSON.stringify(settings, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    const fd = openSync(tmp, 'r+');
    try { fsyncSync(fd); } finally { closeSync(fd); }
    for (let attempt = 0; ; attempt += 1) {
      try {
        renameImpl(tmp, file);
        break;
      } catch (error) {
        if (error?.code !== 'EPERM' || attempt >= 5) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }
  } catch (error) {
    try { if (existsSync(tmp)) unlinkImpl(tmp); } catch { /* preserve the original write failure */ }
    throw error;
  }
}
