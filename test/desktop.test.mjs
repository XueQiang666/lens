import assert from 'node:assert/strict';
import { test } from 'node:test';

import { loadSettings, saveSettings } from '../desktop/settings.mjs';
import { makeTempHome } from './helpers.mjs';

test('desktop settings default autostart off and persist across reload', () => {
  const { dir, cleanup } = makeTempHome();
  const prev = process.env.LENS_HOME;
  process.env.LENS_HOME = dir;
  try {
    const defaults = loadSettings();
    assert.equal(defaults.autostart, false);
    assert.equal(defaults.clickThrough, false);
    assert.equal(defaults.port, 8787);

    saveSettings({ ...defaults, autostart: true, clickThrough: true });
    const reloaded = loadSettings();
    assert.equal(reloaded.autostart, true);
    assert.equal(reloaded.clickThrough, true);
  } finally {
    if (prev === undefined) delete process.env.LENS_HOME;
    else process.env.LENS_HOME = prev;
    cleanup();
  }
});
