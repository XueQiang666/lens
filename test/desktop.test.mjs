import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { loadSettings, saveSettings } from '../desktop/settings.mjs';
import { makeTempHome } from './helpers.mjs';

const desktopDir = fileURLToPath(new URL('../desktop', import.meta.url));
const THEMES = ['void', 'abyss', 'ember', 'blueprint', 'sugar', 'forest'];

test('dashboard footer appearance panel exposes six themes and three letter-free lens animations', () => {
  const shellJs = readFileSync(join(desktopDir, 'renderer', 'shell.js'), 'utf8');
  const shellCss = readFileSync(join(desktopDir, 'renderer', 'shell.css'), 'utf8');
  assert.ok(shellJs.includes("themeLauncher.id = 'open-theme'"), 'footer must carry the appearance launcher');
  assert.ok(shellJs.includes("themePanel.id = 'theme-panel'"), 'appearance panel must exist');
  assert.ok(!shellJs.includes("themeSwitch.id = 'theme-switch'"), 'old top theme switch must be removed');
  assert.ok(!shellJs.includes('M7.6 15.6V8.4'), 'brand mark must not render the central M');
  for (const theme of THEMES) {
    assert.ok(shellJs.includes(`id: '${theme}'`), `missing theme ${theme}`);
    assert.ok(shellCss.includes(`body[data-theme="${theme}"]`), `missing dashboard CSS theme ${theme}`);
  }
  for (const animation of ['prism', 'orbit', 'aperture']) {
    assert.ok(shellJs.includes(`id: '${animation}'`), `missing animation ${animation}`);
    assert.ok(shellJs.includes(`brand-mode-${animation}`), `missing brand mode ${animation}`);
  }
  assert.ok(shellJs.includes("saveChoice('lens-theme', theme)"), 'theme choice must persist');
  assert.ok(shellJs.includes("saveChoice('lens-brand-animation', animation)"), 'animation choice must persist');
  assert.ok(shellJs.includes('setAnimation:'), 'renderer API must expose animation selection');
  for (const keyframe of ['brand-spin', 'brand-spin-reverse', 'brand-aperture-turn', 'brand-core-pulse']) {
    assert.ok(shellCss.includes(`@keyframes ${keyframe}`), `missing ${keyframe}`);
  }
  assert.match(shellCss, /\.brand\[data-brand-animation="prism"\]\s+\.brand-mode-prism/);
  assert.match(shellCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.brand\s+\*[^{]*\{[^}]*animation:\s*none\s*!important;/s, 'reduced-motion users must still be able to disable every brand animation');
});

test('desktop settings default autostart off and persist across reload', () => {
  const { dir, cleanup } = makeTempHome();
  const prev = process.env.LENS_HOME;
  process.env.LENS_HOME = dir;
  try {
    const defaults = loadSettings();
    assert.equal(defaults.autostart, false);
    assert.equal(defaults.clickThrough, false);
    assert.equal(defaults.port, 8787);
    assert.equal(defaults.onboardingDone, false, 'a first install starts with onboarding pending');
    assert.equal(defaults.openMainOnStart, false);

    saveSettings({ ...defaults, autostart: true, clickThrough: true, onboardingDone: true });
    const reloaded = loadSettings();
    assert.equal(reloaded.autostart, true);
    assert.equal(reloaded.clickThrough, true);
    assert.equal(reloaded.onboardingDone, true);
  } finally {
    if (prev === undefined) delete process.env.LENS_HOME;
    else process.env.LENS_HOME = prev;
    cleanup();
  }
});

test('S16 every renderer IPC channel is registered through the shared guard', () => {
  const main = readFileSync(join(desktopDir, 'main.mjs'), 'utf8');
  const preload = readFileSync(join(desktopDir, 'preload.cjs'), 'utf8');
  const registered = [...main.matchAll(/^\s*(?:handle|on)\('([^']+)'/gm)].map((match) => match[1]).sort();
  const exposed = [...preload.matchAll(/ipcRenderer\.(?:invoke|send)\('([^']+)'/g)].map((match) => match[1]).sort();
  assert.deepEqual(registered, exposed);
  assert.match(main, /function guard\(handler\)\s*\{\s*return \(event, \.\.\.args\) => trustedSender\(event\) \? handler\(event, \.\.\.args\)/);
  assert.match(main, /ipcMain\.handle\(channel, guard\(handler\)\)/);
  assert.match(main, /ipcMain\.on\(channel, guard\(handler\)\)/);
  assert.doesNotMatch(main, /ipcMain\.handle\('/);
  assert.doesNotMatch(main, /ipcMain\.on\('/);
});

test('S17 S18 desktop lock and navigation guards are installed before windows load', () => {
  const main = readFileSync(join(desktopDir, 'main.mjs'), 'utf8');
  assert.match(main, /app\.requestSingleInstanceLock\(\)/);
  assert.match(main, /app\.on\('second-instance'[\s\S]*?showMainWindow\(\)/);
  assert.ok(main.indexOf('app.requestSingleInstanceLock()') < main.indexOf('app.whenReady()'));
  assert.equal((main.match(/guardWindowNavigation\(/g) ?? []).length, 4);
  assert.match(main, /setWindowOpenHandler\(\(\) => \(\{ action: 'deny' \}\)\)/);
  assert.match(main, /will-navigate/);
  assert.ok(main.indexOf("guardWindowNavigation(win") < main.indexOf("win.loadFile"));
  assert.ok(main.indexOf("guardWindowNavigation(mainWin") < main.indexOf("mainWin.loadFile"));
  assert.ok(main.indexOf("guardWindowNavigation(onboardingWin") < main.indexOf("onboardingWin.loadFile"));
});

test('S19 desktop settings writes are atomic and keep the old file on rename failure', () => {
  const { dir, cleanup } = makeTempHome();
  const prev = process.env.LENS_HOME;
  process.env.LENS_HOME = dir;
  try {
    const file = join(dir, 'desktop-settings.json');
    writeFileSync(file, '{"port":8787}\n');
    assert.throws(() => saveSettings({ port: 9999 }, {
      renameImpl() { throw Object.assign(new Error('locked'), { code: 'EPERM' }); },
    }), /locked/);
    assert.equal(readFileSync(file, 'utf8'), '{"port":8787}\n');
    assert.deepEqual(readdirSync(dir).filter((name) => name.includes('.tmp-')), []);
  } finally {
    if (prev === undefined) delete process.env.LENS_HOME;
    else process.env.LENS_HOME = prev;
    cleanup();
  }
  const main = readFileSync(join(desktopDir, 'main.mjs'), 'utf8');
  assert.match(main, /function scheduleSettingsSave\(\)/);
  assert.match(main, /setTimeout\(flushSettings, 150\)/);
  assert.match(main, /before-quit[\s\S]*?flushSettings\(\)/);
});

test('restore preview wizard is wired through trusted main-process IPC', () => {
  const main = readFileSync(join(desktopDir, 'main.mjs'), 'utf8');
  const preload = readFileSync(join(desktopDir, 'preload.cjs'), 'utf8');
  const html = readFileSync(join(desktopDir, 'renderer', 'dashboard.html'), 'utf8');
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');
  assert.match(main, /handle\('restore-list'[\s\S]*?trustedSender\(event\)/);
  assert.match(main, /handle\('restore-preview'[\s\S]*?trustedSender\(event\)/);
  assert.match(main, /handle\('restore-apply'[\s\S]*?trustedSender\(event\)/);
  assert.match(main, /consumeRestorePreview\(/);
  assert.match(main, /previewToken: issueRestorePreview\(/);
  assert.match(main, /handle\('stop-serve'[\s\S]*?trustedSender\(event\)/);
  assert.match(preload, /listRestoreSnapshots/);
  assert.match(preload, /previewRestore/);
  assert.match(preload, /stopServe/);
  assert.match(preload, /applyRestore/);
  for (const id of ['restore-snapshot', 'restore-preview', 'restore-preview-note', 'restore-preview-details', 'restore-confirm', 'restore-stop', 'restore-apply', 'restore-restart', 'restore-rollback']) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
  }
  assert.match(js, /async function loadRestoreSnapshots/);
  assert.match(js, /async function previewSelectedRestore/);
  assert.match(js, /async function applySelectedRestore/);
  assert.match(js, /previewToken: state\.restorePreviewToken/);
  assert.match(js, /rollback\.disabled = !state\.restoreSafetyPath \|\| !confirm\?\.checked/);
  assert.match(js, /async function rollbackRestore/);
});

test('float display mode and refresh cadence persist behind closed value sets', () => {
  const { dir, cleanup } = makeTempHome();
  const prev = process.env.LENS_HOME;
  process.env.LENS_HOME = dir;
  try {
    const defaults = loadSettings();
    assert.equal(defaults.floatMode, 'detailed', 'detailed layout stays the default');
    assert.equal(defaults.floatRefreshMs, 3000, '3s cadence by default');
    assert.equal(defaults.floatGlass, false, 'opaque panel stays the default');
    assert.equal(defaults.floatOpacity, 100);
    assert.equal(defaults.floatTheme, 'void');
    saveSettings({ ...defaults, floatMode: 'compact', floatRefreshMs: 10000, floatGlass: true, floatOpacity: 60, floatTheme: 'ember' });
    const reloaded = loadSettings();
    assert.equal(reloaded.floatMode, 'compact');
    assert.equal(reloaded.floatRefreshMs, 10000);
    assert.equal(reloaded.floatGlass, true);
    assert.equal(reloaded.floatOpacity, 60);
    assert.equal(reloaded.floatTheme, 'ember');
  } finally {
    if (prev === undefined) delete process.env.LENS_HOME;
    else process.env.LENS_HOME = prev;
    cleanup();
  }

  // The renderer never invents values: main validates against closed sets and
  // the dashboard only offers the same choices.
  const main = readFileSync(join(desktopDir, 'main.mjs'), 'utf8');
  assert.match(main, /FLOAT_MODES = new Set\(\['detailed', 'compact', 'dock'\]\)/);
  assert.match(main, /FLOAT_THEMES = new Set\(\['void', 'abyss', 'ember', 'blueprint', 'sugar', 'forest'\]\)/);
  assert.match(main, /FLOAT_REFRESH_CHOICES = new Set\(\[1000, 3000, 5000, 10000\]\)/);
  assert.match(main, /'set-float-settings'/);
  assert.match(main, /float-settings-changed/);
  const preload = readFileSync(join(desktopDir, 'preload.cjs'), 'utf8');
  assert.match(preload, /setFloatSettings/);
  const html = readFileSync(join(desktopDir, 'renderer', 'dashboard.html'), 'utf8');
  for (const id of ['float-theme', 'float-mode', 'float-refresh', 'float-glass', 'float-opacity']) assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
  for (const theme of THEMES) assert.ok(html.includes(`data-float-theme="${theme}"`), `missing float theme ${theme}`);
  // 1s is offered for the float, the dashboard and the collector cadence; the
  // refresh defaults stay 3s / 5s.
  assert.equal((html.match(/<option value="1000">1 秒<\/option>/g) ?? []).length, 3);
  assert.match(html, /<option value="5000" selected>5 秒<\/option>/);
  assert.match(html, /data-floatmode="compact"/);
  assert.match(html, /data-floatmode="dock"/);
  assert.match(main, /function enterDock\(\)/);
  assert.match(main, /function leaveDock\(\)/);
  const floatJs = readFileSync(join(desktopDir, 'renderer', 'renderer.js'), 'utf8');
  assert.match(floatJs, /function applyFloatSettings/);
  assert.match(floatJs, /onFloatSettings/);
  assert.match(floatJs, /document\.body\.dataset\.theme = next\.floatTheme/);
  assert.match(floatJs, /\['void', 'abyss', 'ember', 'blueprint', 'sugar', 'forest'\]\.includes\(next\.floatTheme\)/);
  const css = readFileSync(join(desktopDir, 'renderer', 'style.css'), 'utf8');
  for (const theme of THEMES) assert.ok(css.includes(`body[data-theme="${theme}"]`), `missing float CSS theme ${theme}`);
  assert.match(css, /body\.compact .*readout.*display: none/);
  assert.match(css, /body\.dock #app \{ flex-direction: row/);
  assert.match(css, /body\.glass \.float \{/);
  assert.match(main, /可见度须在 40–100 之间/);
});

test('docked strip is pass-through until hovered and drags from the readout', () => {
  const main = readFileSync(join(desktopDir, 'main.mjs'), 'utf8');
  const js = readFileSync(join(desktopDir, 'renderer', 'renderer.js'), 'utf8');
  const html = readFileSync(join(desktopDir, 'renderer', 'index.html'), 'utf8');
  const css = readFileSync(join(desktopDir, 'renderer', 'style.css'), 'utf8');
  // Main: dock forces the ignore flag on, leaving restores the stored preference,
  // and the effective value is readable over IPC.
  assert.match(main, /function enterDock\(\)[\s\S]*?setFloatIgnore\(true, 'dock'\)/);
  assert.match(main, /function leaveDock\(\)[\s\S]*?setFloatIgnore\(settings\.clickThrough === true, 'leave-dock'\)/);
  assert.match(main, /function applyClickThrough[\s\S]*?if \(settings\.floatMode !== 'dock'\) setFloatIgnore/);
  assert.match(main, /'float-pointer-state'/);
  assert.match(readFileSync(join(desktopDir, 'preload.cjs'), 'utf8'), /getFloatPointerState/);
  // Renderer: dock ignores by default, any move over the strip reclaims the
  // pointer, and the readout is a drag surface in dock mode.
  assert.match(js, /applyIgnore\(throughMode \|\| docked\)/);
  assert.match(js, /if \(docked\) return applyIgnore\(false\)/);
  assert.match(js, /if \(floatMode !== 'dock'\) return;[\s\S]*?begin\(e, 'move'\)/);
  // The hint is visible in dock even though the detailed badge is hidden there.
  assert.ok(html.includes('id="dock-hint"'));
  assert.ok(css.includes('body.dock .dock-hint'));
  assert.match(css, /body\.dock #btn-through \{ display: none; \}/);
});

test('float shows live, stale and offline through one data-stream signal', () => {
  const js = readFileSync(join(desktopDir, 'renderer', 'renderer.js'), 'utf8');
  const html = readFileSync(join(desktopDir, 'renderer', 'index.html'), 'utf8');
  const css = readFileSync(join(desktopDir, 'renderer', 'style.css'), 'utf8');
  // One state machine owns the signal, and both the poll and the SSE feed it.
  assert.match(js, /function streamPhase\(\)[\s\S]*?'offline'[\s\S]*?'stale'[\s\S]*?'live'/);
  assert.match(js, /document\.body\.dataset\.stream = phase/);
  assert.match(js, /function markRefreshOk[\s\S]*?link\.lastOkAt = Date\.now\(\)/);
  assert.match(js, /function markRefreshFail[\s\S]*?link\.lastFailAt = Date\.now\(\)/);
  assert.match(js, /await request\('\/snapshot'\)[\s\S]*?markRefreshOk\(snap\)/);
  assert.match(js, /catch \{\n    markRefreshFail\(\);/, 'a failed poll must be reported as a state, not swallowed');
  // The last successful reading carries the clock the user sees.
  assert.ok(html.includes('id="last-update"'), 'the float needs a last-update slot');
  assert.match(js, /最后更新 \$\{fmtClock\(link\.lastDataAt\)\}/);
  assert.match(js, /if \(phase === 'live'\)[\s\S]*?timeEl\.hidden = true/, 'live hides the timestamp');
  // Blips must not freeze the heartbeat; the badge only advances on live data.
  assert.match(js, /if \(day !== null && streamPhase\(\) === 'live'\)/);
  assert.match(js, /if \(phase === 'live'\) beatDay = null/);
  // CSS derives dot colour, dimming and freeze from the same attribute.
  for (const phase of ['live', 'stale', 'offline']) {
    assert.ok(css.includes(`body[data-stream="${phase}"] .status`), `${phase} needs a status colour`);
  }
  assert.match(css, /body\[data-stream="(stale|offline)"\] #f-body \{ opacity: 0\.62/);
  assert.match(css, /body\[data-stream="offline"\] \.th-sweep[\s\S]*?animation: none/);
  // The dock keeps the dot and the timestamp instead of hiding the status.
  assert.ok(!/body\.dock \.status \{ display: none/.test(css), 'dock must not hide the link state');
  assert.match(css, /body\.dock \.status::before \{ width: 6px; height: 6px; \}/);
});

test('visibility fades the panel only, never the text', () => {
  const js = readFileSync(join(desktopDir, 'renderer', 'renderer.js'), 'utf8');
  const css = readFileSync(join(desktopDir, 'renderer', 'style.css'), 'utf8');
  assert.ok(!js.includes("getElementById('app').style.opacity"), 'the window must not be faded as a whole');
  assert.match(js, /function applyVisibility[\s\S]*?--panel-alpha/);
  // 0.70 is the floor: below it the light themes drop under 4.5:1 on a dark wallpaper.
  assert.match(js, /0\.70 \+ 0\.22 \* \(\(percent - 40\) \/ 60\)/);
  assert.match(css, /--panel-alpha: 0\.92/);
  assert.match(css, /--float-bg: linear-gradient\(160deg,[\s\S]*?calc\(var\(--panel-alpha\) \* 100%\)/);
  // Six themes share one derivation; a per-theme copy would silently ignore the slider.
  assert.equal((css.match(/--float-bg:/g) ?? []).length, 1, 'the panel fill must be defined once');
  assert.equal((css.match(/--glass-bg:/g) ?? []).length, 1, 'the glass fill must follow the same knob');
});

test('float height follows its content until the user resizes it', () => {
  const js = readFileSync(join(desktopDir, 'renderer', 'renderer.js'), 'utf8');
  const html = readFileSync(join(desktopDir, 'renderer', 'index.html'), 'utf8');
  const css = readFileSync(join(desktopDir, 'renderer', 'style.css'), 'utf8');

  // Cap two keeps the default 320×380 first screen scroll-free; the rest hides
  // behind the +N chip in the section header, which costs no extra row.
  assert.match(js, /const LIST_CAP = 2;/);
  assert.match(js, /expanded\.sources \? perSource : perSource\.slice\(0, LIST_CAP\)/);
  assert.match(js, /expanded\.sessions \? sessions : sessions\.slice\(0, LIST_CAP\)/);
  assert.equal((html.match(/class="r-more"/g) ?? []).length, 2, 'one chip per collapsible list');
  assert.match(js, /btn\.textContent = open \? '收起' : `\+\$\{total - LIST_CAP\}`/);

  // Expansion is a look, not a preference: nothing about it may reach settings.
  const toggle = js.slice(js.indexOf("document.querySelectorAll('[data-more]')"), js.indexOf("document.addEventListener('mousemove'"));
  assert.match(toggle, /expanded\[kind\] = !expanded\[kind\]/);
  assert.ok(!/persistFloat|setFloatSettings/.test(toggle), 'expanding a list must not write a preference');

  // A grip drag takes over the height for the rest of the session.
  assert.match(js, /if \(activeMode === 'resize'\) userSized = true;/);
  assert.match(js, /function fitToContent\(\)[\s\S]*?if \(docked \|\| userSized \|\| collectorsMode\) return;/);

  // The short-window rule is what keeps header + hero + footer whole at 160px.
  assert.match(css, /@media \(max-height: 220px\)[\s\S]*?\.today-hero \.r-label \{ display: none; \}/);
});

test('one theme setting drives both windows', () => {
  const main = readFileSync(join(desktopDir, 'main.mjs'), 'utf8');
  const dashboardJs = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');
  const shellJs = readFileSync(join(desktopDir, 'renderer', 'shell.js'), 'utf8');
  assert.match(main, /if \('theme' in patch\)[\s\S]*?settings\.floatTheme = patch\.theme/);
  assert.match(main, /floatTheme: FLOAT_THEMES\.has\(settings\.floatTheme\) \? settings\.floatTheme : 'void'/);
  // The shell is the single writer: choosing a theme stores it in the settings
  // file and the float receives the same value over the broadcast.
  assert.match(shellJs, /setFloatSettings\?\.\(\{ theme \}\)/);
  assert.match(dashboardJs, /window\.lensTheme\?\.set\(btn\.dataset\.floatTheme\)/);
  assert.match(dashboardJs, /lensTheme\.init\(bootSettings\.floatTheme\)/);
  // 森语 error colour must be identical in both windows.
  const shellCss = readFileSync(join(desktopDir, 'renderer', 'shell.css'), 'utf8');
  const floatCss = readFileSync(join(desktopDir, 'renderer', 'style.css'), 'utf8');
  const forestCoral = (css) => css.match(/body\[data-theme="forest"\][^{]*\{[^}]*--coral: (#[0-9a-f]{6})/)[1];
  assert.equal(forestCoral(shellCss), forestCoral(floatCss), 'forest error colour must match across windows');
});

test('float exposes a collectors button and panel wired to the status API', () => {
  const html = readFileSync(join(desktopDir, 'renderer', 'index.html'), 'utf8');
  const js = readFileSync(join(desktopDir, 'renderer', 'renderer.js'), 'utf8');
  const css = readFileSync(join(desktopDir, 'renderer', 'style.css'), 'utf8');
  assert.ok(html.includes('id="btn-collectors"'), 'collectors button must exist');
  assert.match(html, /<section id="collectors"[^>]*hidden/, 'panel starts hidden');
  assert.ok(html.includes('id="col-list"'));
  assert.ok(html.includes('id="col-summary"'));
  assert.ok(js.includes('/api/collectors'), 'panel must read the collectors endpoint');
  assert.ok(js.includes('function renderCollectors'));
  assert.ok(js.includes('function collectorCard'));
  assert.ok(js.includes('function setCollectorsMode'));
  assert.ok(js.includes("$('btn-collectors').addEventListener"), 'button must toggle the panel');
  assert.ok(js.includes('collectorsMode'), 'refresh must branch on panel mode');
  assert.ok(css.includes('.col-card'));
  assert.ok(css.includes('.f-body.col-mode .readout'), 'readouts hide while the panel is open');
});

test('float hero reads today total with animated spectrum readout', () => {
  const html = readFileSync(join(desktopDir, 'renderer', 'index.html'), 'utf8');
  const js = readFileSync(join(desktopDir, 'renderer', 'renderer.js'), 'utf8');
  const css = readFileSync(join(desktopDir, 'renderer', 'style.css'), 'utf8');
  assert.ok(html.includes('id="today-hero"'));
  assert.ok(html.includes('id="th-value"'));
  assert.ok(html.includes('id="th-in"') && html.includes('id="th-out"'));
  assert.ok(html.includes('id="th-sub"'));
  const heroAt = html.indexOf('id="today-hero"');
  const lastAt = html.indexOf('id="last"');
  assert.ok(heroAt >= 0 && heroAt < lastAt, 'hero must sit above the readouts');
  assert.ok(js.includes('function setHero'));
  assert.ok(js.includes('snap.today?.total'));
  assert.ok(js.includes('requestAnimationFrame'));
  assert.ok(js.includes("matchMedia('(prefers-reduced-motion: reduce)')"));
  assert.ok(css.includes('.th-value'));
  assert.ok(css.includes('.th-sweep'));
  assert.ok(css.includes('@keyframes th-hue'));
  assert.ok(html.includes('class="th-num"') && html.includes('class="th-unit"'), 'number and unit split so the unit can sit a size step down');
  assert.match(css, /\.th-value \{[^}]*white-space: nowrap/, 'hero number must never wrap mid-value on a narrow dock strip');
  assert.ok(css.includes('body.dock.dock-narrow .dock-hint'), 'narrow dock yields the pass-through hint');
  assert.ok(js.includes('function paintHeroValue'));
  assert.ok(js.includes('function applyDockWidth'));
  assert.ok(html.includes('id="th-delta"'), 'sampled delta badge beside the hero number');
  assert.ok(js.includes('beatDay !== day'), 'delta must compare within the same local day');
  assert.ok(js.includes('BEAT_MS'), 'delta and ECG sampling must not follow the refresh cadence');
  assert.ok(css.includes('.th-delta.up'));
  assert.ok(css.includes('.th-delta.zero'));
  assert.ok(css.includes('@keyframes th-pop'));
  assert.ok(css.includes('.f-body.col-mode .readout'), 'hero hides with readouts in collectors mode');
});

test('float renderer escapes dynamic strings and keeps the loopback-only CSP', () => {
  const js = readFileSync(join(desktopDir, 'renderer', 'renderer.js'), 'utf8');
  const html = readFileSync(join(desktopDir, 'renderer', 'index.html'), 'utf8');
  assert.ok(js.includes('function esc('), 'float must define an esc() helper');
  // Same audit as the dashboard: field reads must go through esc()/formatters;
  // r.requests / s.requests / lr.output_tps are SQL numbers, safe to interpolate.
  const numericHelpers = /^(esc|fmt\w+|pct|p)\(/;
  const localVars = /^(r\.requests|s\.requests|lr\.output_tps\.toFixed|Math\.|Number\(|String\(|\()/;
  const literalTernary = /^[^?]*\?\s*'[^']*'\s*:\s*'[^']*'$/;
  const templates = js.match(/`[^`]*`/g) ?? [];
  for (const tpl of templates) {
    for (const m of tpl.matchAll(/\$\{([^}]*)\}/g)) {
      const body = m[1].trim();
      const readsField = /\w\.\w/.test(body.replace(/^(esc|fmt\w+|pct)\(/, ''));
      const safe = numericHelpers.test(body) || localVars.test(body) || literalTernary.test(body) || !readsField;
      assert.ok(safe, `unsafe template interpolation: \${${body}}`);
    }
  }
  assert.ok(!/message\.content|promptPreview|firstPrompt|toolUseResult|\.thinking/.test(js), 'no message body fields');
  assert.ok(/connect-src 'none'/.test(html), 'CSP must allow no renderer connections (IPC bridge only)');
});

test('tray notifies alerts without dialogs and offers one-click mute', () => {
  const main = readFileSync(join(desktopDir, 'main.mjs'), 'utf8');
  assert.ok(main.includes('displayBalloon'), 'tray balloon is the non-interruptive channel');
  assert.ok(!/showMessageBox|dialog\.show/.test(main), 'no interruptive dialogs anywhere in main');
  assert.ok(main.includes("event === 'alert'") || main.includes("'alert'"), 'main parses alert SSE frames');
  assert.ok(main.includes('/api/alerts/mute'), 'tray mute posts to the API');
  assert.ok(main.includes('静音'), 'tray menu carries the mute toggle');
});

test('float shows an alert badge fed by the bridge and hides it when muted', () => {
  const html = readFileSync(join(desktopDir, 'renderer', 'index.html'), 'utf8');
  const js = readFileSync(join(desktopDir, 'renderer', 'renderer.js'), 'utf8');
  const css = readFileSync(join(desktopDir, 'renderer', 'style.css'), 'utf8');
  assert.ok(html.includes('id="alert-badge"'));
  assert.ok(js.includes('onServerFrame'), 'frames arrive over the preload bridge');
  assert.ok(js.includes("event === 'alert'"));
  assert.ok(js.includes("event === 'mute'"));
  assert.ok(css.includes('.alert-badge'));
});

test('renderers hold no network privileges: webSecurity restored, bridge only', () => {
  const main = readFileSync(join(desktopDir, 'main.mjs'), 'utf8');
  assert.ok(!/webSecurity:\s*false/.test(main), 'webSecurity:false must never come back');
  assert.ok((main.match(/webSecurity:\s*true/g) ?? []).length >= 2, 'both windows opt into webSecurity');

  const preload = readFileSync(join(desktopDir, 'preload.cjs'), 'utf8');
  for (const channel of ['api-request', 'stream-state']) {
    assert.ok(preload.includes(channel), `preload must expose ${channel}`);
  }

  for (const file of ['renderer.js', 'dashboard.js']) {
    const js = readFileSync(join(desktopDir, 'renderer', file), 'utf8');
    assert.ok(!/\bfetch\s*\(/.test(js), `${file} must not call fetch directly`);
    assert.ok(!/new\s+EventSource/.test(js), `${file} must not open SSE directly`);
    assert.ok(!/XMLHttpRequest/.test(js), `${file} must not use XMLHttpRequest`);
    assert.ok(!/https?:\/\/(127\.0\.0\.1|localhost)/.test(js), `${file} must not hardcode a loopback URL`);
    assert.ok(js.includes('window.lens.api'), `${file} must read through the bridge`);
  }
});
