// Static contracts for tickets 06–11. Behavioural acceptance lives in
// scripts/verify-ui.mjs; these guards fail fast on the shape of the code that
// the CDP run then exercises.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { nearestWorkArea, onAnyDisplay, resolveMainBounds } from '../desktop/window-bounds.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts) => readFileSync(join(root, ...parts), 'utf8');
const main = read('desktop', 'main.mjs');
const preload = read('desktop', 'preload.cjs');
const settings = read('desktop', 'settings.mjs');
const floatHtml = read('desktop', 'renderer', 'index.html');
const floatJs = read('desktop', 'renderer', 'renderer.js');
const floatCss = read('desktop', 'renderer', 'style.css');
const dashHtml = read('desktop', 'renderer', 'dashboard.html');
const dashJs = read('desktop', 'renderer', 'dashboard.js');
const dashCss = read('desktop', 'renderer', 'dashboard.css');
const shellCss = read('desktop', 'renderer', 'shell.css');

test('06 the float switches modes from its own header and the alert badge jumps to alerts', () => {
  assert.match(floatHtml, /id="btn-mode"/);
  assert.match(floatHtml, /id="mode-menu"[^>]*role="menu"/);
  for (const mode of ['detailed', 'compact', 'dock']) {
    assert.match(floatHtml, new RegExp(`data-mode="${mode}"`));
  }
  // Collectors moved into the menu instead of taking the fourth button slot.
  const menuAt = floatHtml.indexOf('id="mode-menu"');
  assert.ok(floatHtml.indexOf('id="btn-collectors"') > menuAt);
  assert.equal((floatHtml.match(/class="f-btn"/g) ?? []).length, 4, 'header keeps exactly four buttons');
  assert.match(floatJs, /setModeMenu\(/);
  assert.match(floatJs, /openDashboard\('alerts'\)/);
  assert.match(floatJs, /ackAlerts/);
  assert.match(main, /\bhandle\('alerts-ack'/);
  assert.match(main, /if \(which === 'alerts'\)[\s\S]*?navigateMainWindow\('alerts'\)/);
  assert.match(main, /floatHideHintSeen/);
  assert.match(preload, /ackAlerts:/);
  assert.match(preload, /onAlertsUnread:/);
});

test('06 both windows read one unread counter from the main process', () => {
  assert.match(main, /function setAlertUnread\(value\)/);
  assert.match(main, /alertUnread \+ 1/);
  assert.match(main, /broadcastToWindows\('alerts-unread'/);
  assert.match(dashJs, /syncAlertsBadge/);
  assert.match(dashJs, /onAlertsUnread/);
  assert.ok(!/bumpAlertsNav/.test(dashJs), 'the dashboard no longer invents its own unread count');
});

test('07 startup shows only the float unless openMainOnStart is set', () => {
  assert.match(settings, /openMainOnStart: false/);
  assert.match(settings, /onboardingDone: false/);
  assert.match(settings, /mainBounds: null/);
  assert.match(main, /if \(settings\.openMainOnStart === true\) showMainWindow\(\)/);
  assert.ok(!/mainWin\.once\('ready-to-show', \(\) => mainWin\.show\(\)\)/.test(main), 'the dashboard must not auto-show');
  assert.match(main, /function showMainWindow\(\)/);
  assert.match(dashHtml, /id="open-main-on-start"/);
  assert.match(dashJs, /setOpenMainOnStart/);
});

test('07 first install opens a dedicated onboarding window, then reveals the main interface', () => {
  const onboardingHtml = read('desktop', 'renderer', 'onboarding.html');
  const onboardingJs = read('desktop', 'renderer', 'onboarding.js');
  const onboardingCss = read('desktop', 'renderer', 'onboarding.css');
  assert.match(main, /function createOnboardingWindow\(\)/);
  assert.match(main, /loadFile\(entry\)/);
  assert.match(main, /onboarding\.html/);
  assert.match(main, /const showOnboarding = settings\.onboardingDone !== true/);
  assert.match(main, /if \(showOnboarding\) \{\s*createOnboardingWindow\(\);/);
  assert.match(main, /function finishOnboarding\(\)[\s\S]*?settings\.onboardingDone = true[\s\S]*?createWindow\(\);\s*showMainWindow\(\);/);
  assert.match(main, /handle\('onboarding-status'/);
  assert.match(main, /handle\('onboarding-finish'/);
  assert.match(main, /onboardingWin\.on\('close'[\s\S]*?finishOnboarding\(\)/);
  assert.match(preload, /isOnboarding/);
  assert.match(preload, /onboardingStatus:/);
  assert.match(preload, /finishOnboarding:/);
  // Five visible steps with the settings and import surfaces the flow drives.
  for (const step of ['welcome', 'collectors', 'import', 'settings', 'done']) {
    assert.ok(onboardingHtml.includes(`data-step="${step}"`), `missing onboarding step ${step}`);
  }
  for (const id of ['ob-stepper', 'ob-collectors', 'ob-import-bar', 'ob-import-list', 'ob-autostart', 'ob-open-main', 'ob-update-check', 'ob-done-sources', 'ob-next', 'ob-back', 'ob-skip']) {
    assert.ok(onboardingHtml.includes(`id="${id}"`), `missing #${id}`);
  }
  assert.match(onboardingJs, /window\.lens\.api\('\/api\/collectors'/);
  assert.match(onboardingJs, /method: 'POST'/);
  assert.match(onboardingJs, /onboardingStatus\(\)/);
  assert.match(onboardingJs, /finishOnboarding\(prefsPayload\(\)\)/);
  assert.match(onboardingJs, /openMainOnStart: \$\('ob-open-main'\)\.checked === true/);
  assert.match(onboardingCss, /\.ob-source/);
  assert.match(onboardingCss, /\.ob-switch/);
});

test('07 the uninstaller stops the detached collector service and cleans autostart', () => {
  const pkg = JSON.parse(read('package.json'));
  const nsh = read('desktop', 'installer.nsh');
  assert.equal(pkg.build?.nsis?.include, 'desktop/installer.nsh');
  assert.match(nsh, /!macro customUnInstall/);
  assert.match(nsh, /!macro customInstall/);
  assert.match(nsh, /cli\\\.mjs\\s\+serve/);
  assert.match(nsh, /Stop-Process/);
  assert.match(nsh, /taskkill \/F \/T \/IM/);
  assert.match(nsh, /CurrentVersion\\Run/);
});

test('07 a window saved on a removed monitor falls back to a centred default', () => {
  const primary = { x: 0, y: 0, width: 1920, height: 1040 };
  const secondary = { x: 1920, y: 0, width: 1280, height: 1024 };
  const saved = { x: 2400, y: 120, width: 1000, height: 700 };
  assert.deepEqual(resolveMainBounds(saved, [primary, secondary], { width: 1200, height: 800 }), saved);
  const fallback = resolveMainBounds(saved, [primary], { width: 1200, height: 800 });
  assert.equal(fallback.width, 1200);
  assert.equal(fallback.x, 360, 'centred on the primary work area');
  assert.deepEqual(nearestWorkArea({ x: 2400, y: 100, width: 720, height: 52 }, [primary, secondary]), secondary);
  assert.equal(onAnyDisplay({ x: -400, y: -300, width: 200, height: 100 }, [primary]), false);
  assert.equal(onAnyDisplay({ x: 10, y: 10, width: 200, height: 100 }, [primary]), true);
});

test('07 the float clamps to the monitor it was left on', () => {
  assert.match(main, /nearestWorkArea\(/);
  assert.match(main, /function dockRect\(\)[\s\S]*?nearestWorkArea/);
  assert.match(main, /const bounds = applyFloatPatch\([\s\S]*?onAnyDisplay\(saved, screen\.getAllDisplays\(\)\) \? null : workArea/);
  assert.match(main, /settings\.mainBounds = w\.getBounds\(\)/);
});

test('08 nav highlights the drill source and the duplicate collectors entry is gone', () => {
  assert.ok(!dashHtml.includes('id="open-collectors"'));
  assert.match(dashJs, /const navView = state\.view === 'drill' \? \(state\.drill\?\.from \?\? 'dist'\) : state\.view/);
  assert.match(dashJs, /function renderDrillCrumb/);
  assert.match(dashHtml, /id="drill-crumb"/);
});

test('08 pane switches are tabs and metric switches are pressed toggles', () => {
  assert.match(dashHtml, /class="view-tabs dist-tabs" id="dist-dims" role="tablist"/);
  assert.ok(!/class="metric-switch" id="dist-dims"/.test(dashHtml));
  assert.match(dashJs, /function syncPressed\(\)/);
  assert.match(dashJs, /setAttribute\('aria-pressed'/);
  assert.match(dashHtml, /data-rmetric="requests" aria-pressed="true"/);
  assert.match(dashHtml, /data-mmmetric="total_tokens" aria-pressed="true"/);
  assert.match(dashHtml, /data-metric="requests" aria-pressed="true"/);
});

test('08 chart caliber sits in the filter bar and recent requests follow filters', () => {
  const bar = dashHtml.slice(dashHtml.indexOf('id="filterbar"'), dashHtml.indexOf('</header>'));
  assert.match(bar, /id="ov-chart-metric"/);
  assert.match(bar, /图表口径/);
  const overview = dashHtml.slice(dashHtml.indexOf('id="view-overview"'), dashHtml.indexOf('id="view-time"'));
  assert.ok(!overview.includes('data-ovmetric'), 'the caliber switch no longer lives inside the overview');
  assert.match(dashJs, /api\('\/api\/query\?' \+ q \+ '&rows=1&limit=12'\)/);
  assert.match(dashHtml, /最近 12 条 · 当前筛选/);
});

test('09 clickable rows are reachable by keyboard and headers are scoped', () => {
  assert.match(dashJs, /tabindex="0" role="link"/);
  assert.match(dashJs, /event\.key !== 'Enter' && event\.key !== ' '/);
  assert.match(dashJs, /<th scope="col">/);
  assert.match(dashJs, /aria-label="\$\{esc\(name\)\}"/);
  assert.match(dashJs, /setAttribute\('role', 'img'\)/);
  assert.match(dashCss, /tr\.clickable:focus-visible/);
});

test('09 the heatmap is one tab stop with arrow-key movement', () => {
  assert.match(dashJs, /c\.tabIndex = c === target \? 0 : -1/);
  assert.match(dashJs, /function wireHeatKeys/);
  assert.match(dashJs, /case 'ArrowLeft'/);
  assert.match(dashHtml, /id="rhythm-cell" role="status" aria-live="polite"/);
  assert.match(dashHtml, /id="rhythm-grid"[^>]*role="group"/);
});

test('09 light-theme faint text and switch tracks reach their contrast floors', () => {
  const rgb = (hex) => {
    const n = parseInt(hex.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  };
  const lum = (color) => {
    const [r, g, b] = color.map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a, b) => {
    const l1 = lum(rgb(a));
    const l2 = lum(rgb(b));
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };
  const sugarFaint = shellCss.match(/body\[data-theme="sugar"\] \{[\s\S]*?--faint: (#[0-9a-f]{6})/)[1];
  const forestFaint = shellCss.match(/body\[data-theme="forest"\] \{[\s\S]*?--faint: (#[0-9a-f]{6})/)[1];
  assert.ok(ratio(sugarFaint, '#fffaf4') >= 4.5, `sugar faint ${sugarFaint}`);
  assert.ok(ratio(forestFaint, '#0c1d16') >= 4.5, `forest faint ${forestFaint}`);
  assert.equal(sugarFaint, floatCss.match(/body\[data-theme="sugar"\] \{[\s\S]*?--faint: (#[0-9a-f]{6})/)[1]);
  assert.equal(forestFaint, floatCss.match(/body\[data-theme="forest"\] \{[\s\S]*?--faint: (#[0-9a-f]{6})/)[1]);
  assert.match(dashCss, /border: 1px solid color-mix\(in srgb, var\(--text-dim\) 78%, transparent\)/);
});

test('10 first run gets a guide covering starting, importing, done and empty states', () => {
  assert.match(dashHtml, /id="ov-guide"/);
  assert.match(dashJs, /function guideModeFrom\(snapshot, hasData/);
  assert.match(dashJs, /function applyGuideSnapshot\(snapshot, hasData\)/);
  assert.match(dashJs, /function filtersNarrowed\(\)/);
  assert.match(dashJs, /const hasData = totalReq > 0 \|\| totalTokens > 0 \|\| source\.rows\.length > 0;/);
  assert.match(dashJs, /if \(narrowed\) hideGuide\(\);\n  else await syncGuide\(hasData\);/);
  assert.match(dashJs, /return 'importing'/);
  assert.match(dashJs, /FIRST RUN · 首次建立本机用量库/);
  assert.match(dashJs, /gcButton\('后台导入', 'collapse'\)/);
  assert.match(dashJs, /首次导入进度（按来源计）/);
  assert.match(dashJs, /FIRST RUN · 已完成/);
  assert.match(dashJs, /gcButton\('开始使用', 'dismiss'/);
  assert.match(dashJs, /window\.lens\.setAutostart/);
  assert.match(dashJs, /gcButton\('重新检测', 'recheck'\)/);
  assert.match(dashJs, /还没有采集到任何用量数据/);
  assert.match(dashCss, /\.gc-seg\.active/);
  assert.match(dashCss, /\.guide-card\.gc-strip/);
});

test('10 switching views shows a progress bar and the data timestamp', () => {
  assert.match(dashHtml, /id="progress"/);
  assert.match(dashJs, /function beginProgress/);
  assert.match(dashJs, /Math\.max\(0, 120 - \(performance\.now\(\) - progressShownAt\)\)/);
  assert.match(dashJs, /setAttribute\('aria-busy', 'true'\)/);
  assert.match(dashJs, /setDataThrough/);
  assert.match(dashHtml, /id="data-through"/);
  assert.match(dashJs, /自动刷新已关闭 · 数据不会自己更新/);
  assert.match(dashCss, /\.filter-note\[data-auto="off"\] \{ color: var\(--warn\)/);
  assert.match(floatHtml, /id="float-data-through"/);
  assert.match(floatJs, /数据截至 \$\{fmtClockSec/);
});

// #app is a row: sidebar | content column. The footer used to sit beside both
// children, so it rendered as a full-height strip on the window's right edge.
test('10 the data timestamp is a footer row inside the content column', () => {
  const content = dashHtml.slice(dashHtml.indexOf('id="content"'), dashHtml.indexOf('id="modal"'));
  assert.ok(content.includes('id="main"'), 'the content column holds #main');
  assert.ok(content.includes('id="data-through"'), 'the content column holds the footer');
  assert.match(dashCss, /#app \{ display: flex; height: 100vh; \}/, '#app stays the sidebar row');
  assert.match(dashCss, /#content \{[^}]*flex: 1[^}]*flex-direction: column/);
});

test('11 no body text below 10px, and the dashboard uses exactly six sizes', () => {
  const sizes = [...floatCss.matchAll(/font-size:\s*([\d.]+)px/g)].map((m) => Number(m[1]));
  assert.ok(sizes.every((size) => size >= 10), `float sizes: ${[...new Set(sizes)].sort((a, b) => a - b)}`);
  const mainSizes = new Set([
    ...[...dashCss.matchAll(/font-size:\s*([\d.]+)px/g)].map((m) => m[1]),
    ...[...shellCss.matchAll(/font-size:\s*([\d.]+)px/g)].map((m) => m[1]),
  ]);
  assert.deepEqual([...mainSizes].sort((a, b) => Number(a) - Number(b)), ['11', '12', '13', '16', '24', '44']);
});

test('11 confirms and failures stay inside the app', () => {
  assert.ok(!/window\.confirm\(/.test(dashJs), 'no native confirm');
  assert.ok(!/(^|[^.\w])alert\(/.test(dashJs), 'no native alert');
  assert.match(dashHtml, /id="modal"/);
  assert.match(dashJs, /function askModal/);
  assert.match(dashJs, /title: '待办流转失败'/);
  assert.match(dashHtml, /role="dialog" aria-modal="true"/);
});

test('11 ambient animation is off until a value changes, and decor yields at narrow widths', () => {
  assert.match(floatCss, /\.iris \{[\s\S]*?\}/);
  assert.ok(!/\.iris \{[^}]*animation: spin/.test(floatCss), 'logo no longer spins forever');
  assert.match(floatCss, /\.th-sweep \{[\s\S]*?animation: none;/);
  assert.match(floatCss, /\.today-hero\.tick \.th-sweep \{ animation: th-sweep 1\.4s/);
  assert.match(dashCss, /\.hero::after \{[\s\S]*?animation: none;/);
  assert.match(floatCss, /@media \(max-width: 400px\)[\s\S]*?\.r-en \{ display: none; \}/);
  assert.match(floatJs, /lens\.floatHintSeen/);
});

test('06 the mode menu is anchored to the control cluster, not the header', () => {
  // Regression: .f-header must stay unpositioned. Docking absolutely positions
  // .f-controls at the strip's right edge; a positioned header re-anchors that
  // cluster to the shrink-to-fit header (~220px) and the buttons land mid-strip.
  const header = floatCss.match(/\.f-header \{([^}]*)\}/)?.[1] ?? '';
  assert.ok(!/position:\s*relative/.test(header), 'the header is not a containing block');
  assert.match(floatCss, /\.f-controls \{ position: relative;/, 'the cluster anchors its own menu');
  const controlsAt = floatHtml.indexOf('class="f-controls"');
  const menuAt = floatHtml.indexOf('id="mode-menu"');
  const headerEnd = floatHtml.indexOf('</header>');
  assert.ok(controlsAt >= 0 && menuAt > controlsAt && menuAt < headerEnd, 'the menu lives inside .f-controls');
});

test('06 the dock strip leaves for the menu it cannot fit', () => {
  assert.match(floatJs, /if \(floatMode === 'dock'\) \{[\s\S]{0,240}setFloatSettings\(\{ mode: 'detailed' \}\)/);
});

test('10 turning auto refresh off warns without waiting for a repaint', () => {
  assert.match(dashJs, /function paintScopeNote\(view\)/);
  const apply = dashJs.slice(dashJs.indexOf('function applyAutoRefresh'));
  assert.match(apply.slice(0, 900), /paintScopeNote\(state\.view\)/, 'the toggle repaints the warning itself');
});
