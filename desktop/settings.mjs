import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

function settingsFile() {
  const home = process.env.LENS_HOME || join(homedir(), '.lens');
  return join(home, 'desktop-settings.json');
}

export function loadSettings() {
  try {
    const parsed = JSON.parse(readFileSync(settingsFile(), 'utf8'));
    return { autostart: false, clickThrough: false, port: 8787, ...parsed };
  } catch {
    return { autostart: false, clickThrough: false, port: 8787 };
  }
}

export function saveSettings(settings) {
  const file = settingsFile();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
}
