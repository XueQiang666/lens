import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const renderer = join(import.meta.dirname, '..', 'desktop', 'renderer');

test('memory page: seven views, six nav items, footer settings, domain switcher, no usage filter semantics', () => {
  const html = readFileSync(join(renderer, 'memory.html'), 'utf8');
  for (const view of ['search', 'overview', 'maintenance', 'calls', 'agents', 'settings', 'service']) {
    assert.ok(html.includes(`id="mview-${view}"`), `view ${view} present`);
  }
  assert.equal(html.match(/class="nav-item/g)?.length, 6, 'six main nav items; settings lives in the footer');
  assert.match(html, /class="sidebar-foot"[\s\S]*data-view="settings"/, 'settings sits in the sidebar footer');
  // 域切换由共享壳渲染：壳里有两条域链接，页面通过 shell.js/shell.css 接壳
  const shellJs = readFileSync(join(renderer, 'shell.js'), 'utf8');
  assert.ok(shellJs.includes('href = \'dashboard.html\'') || shellJs.includes("href: 'dashboard.html'"), 'shell switcher links the usage domain');
  assert.ok(shellJs.includes("href: 'memory.html'"), 'shell switcher links the memory domain');
  assert.ok(html.includes('http-equiv="Content-Security-Policy"'), 'CSP meta present');
  assert.ok(!html.includes('echarts'), 'no chart vendor in the memory domain');
  // 记忆域不出现用量过滤语义（模型/口径/自动刷新间隔）
  assert.ok(!/id="f-model"/.test(html), 'no model filter');
  assert.ok(!/自动刷新/.test(html), 'no auto-refresh interval control');
  // M34：调用分析完整统计容器（分位、未命中哈希、只读反馈评估）
  assert.ok(html.includes('id="calls-unmatched"') && html.includes('id="calls-feedback"') && html.includes('id="calls-days"'), 'M34 calls analytics containers present');
  assert.ok(!/随 M34 交付/.test(html), 'no milestone placeholder left on the page');
  // 服务状态视图：状态卡 + 重启按钮 + 已连接编辑器清单
  assert.ok(html.includes('id="svc-state"') && html.includes('id="svc-restart"') && html.includes('id="svc-restart-note"'), 'service view has status + restart containers');
  assert.ok(html.includes('id="svc-clients"'), 'service view lists the connected editors');
  // 智能体视图：编辑器清单容器 + 刷新按钮
  assert.ok(html.includes('id="agents-list"') && html.includes('id="ag-refresh"'), 'agents view has the editor list container and refresh');
  // 服务状态：运行版本单独成卡（不再挤在 uptime 副标题里）
  assert.ok(html.includes('id="svc-version"') && html.includes('id="svc-version-label"') && html.includes('id="svc-version-card"'),
    'service view exposes a dedicated running-version card');
});

test('memory page: js is bridge-only (zero direct connections) with confirm guards', () => {
  const js = readFileSync(join(renderer, 'memory.js'), 'utf8');
  assert.ok(js.includes('window.lens?.api'), 'uses the IPC bridge api');
  assert.ok(!/fetch\(/.test(js), 'no direct fetch in the renderer');
  assert.ok(!/http:\/\//.test(js), 'no hardcoded http endpoints in the renderer');
  assert.ok(!/echarts/.test(js), 'no chart dependency');
  // 破坏性操作二次确认
  const deleteGuard = js.match(/async function itemAction[\s\S]*?confirm\(`删除记忆/);
  assert.ok(deleteGuard, 'delete asks for confirmation');
  assert.ok(js.includes('confirm(`确认导入'), 'import asks for confirmation');
  assert.ok(js.includes('confirm(`确认重启'), 'service restart asks for confirmation');
  assert.ok(js.includes("call('/api/memory/agents'"), 'agents view reads the agents API through the bridge');
  assert.ok(js.includes('agentApply'), 'agents apply/remove wired');
  assert.ok(/confirm\(`从 \$\{file\} 移除/.test(js), 'agents removal asks for confirmation');
  assert.ok(js.includes('window.lens?.restartServe'), 'restart goes through the main-process serve-control IPC');
  assert.ok(js.includes("call('/health'") || js.includes('call("/health"'), 'service view reads /health through the bridge');
  assert.ok(js.includes('runSearch();'), 'search-first: the page opens on the search view');
  assert.ok(js.includes('mcpRecent'), 'service roster merges recent-call editors (live-only list misses idle editors)');
  // 版本一致性：运行版本来自 /health.service.version，磁盘版本来自主进程 app-info；
  // 不一致必须标黄提示重启（否则「改了代码以为生效、其实还在跑旧进程」）
  assert.ok(js.includes('renderVersionConsistency'), 'version consistency helper wired into loadService');
  assert.match(js, /window\.lens\?\.getAppInfo/, 'disk version comes from the main-process app-info IPC');
  // 比对口径必须是 package.json（与 serve 的 PACKAGE_VERSION 同源），
  // 不能用 build-info.json——那是打包时烘进去的，dev 检出里常年滞后
  assert.ok(js.includes('sourceVersion'), 'disk version uses sourceVersion (package.json), not the baked build-info');
  // 不一致分支：实现是「=== 相同则 return，之后的路径即不一致」，故按顺序检查
  const equalIdx = js.indexOf('diskVersion === runningVersion');
  const warnIdx = js.indexOf("card.classList.add('warn')", equalIdx);
  assert.ok(equalIdx >= 0 && warnIdx > equalIdx, 'mismatch marks the card as a warning');
  assert.ok(js.includes('需重启服务'), 'mismatch tells the user to restart');
  // uptime 副标题不再重复版本号（版本有独立卡片）
  assert.ok(js.indexOf('已运行 · PID ${service.pid ?? ') >= 0 && !js.includes('已运行 · PID ${service.pid ?? \'—\'} · v'),
    'uptime subtitle no longer duplicates the version');
  assert.ok(js.includes('failedItems'), 'failed embeddings are named, not just counted');
  // 库内时间戳是 UTC ISO，页面展示必须换本机时区——raw slice 会把 UTC 当本地时间
  assert.match(js, /function fmtTime\(ts\) \{[\s\S]*?new Date\(ts\)/, 'fmtTime converts UTC ISO to local wall clock');
  assert.ok(!/String\(ts\)\.replace\('T', ' '\)\.slice\(0, 19\)/.test(js), 'no raw UTC slicing left in the page');
});

test('memory page: css rides the shared shell for tokens, keeps content styles self-contained', () => {
  const css = readFileSync(join(renderer, 'memory.css'), 'utf8');
  const shellCss = readFileSync(join(renderer, 'shell.css'), 'utf8');
  assert.ok(!/@import/.test(css), 'no cross-file imports (independent css)');
  assert.ok(shellCss.includes('--spectrum'), 'the shared shell carries the design system palette');
  // token 与侧栏骨架归 shell；页面 css 不再重复定义 :root / #sidebar / #domain-switch
  assert.ok(!/:root\s*\{/.test(css), 'tokens live in shell.css only');
  assert.ok(!/#sidebar\s*\{/.test(css) && !/#domain-switch\s*\{/.test(css), 'sidebar skeleton lives in shell.css only');
});

test('shell: per-domain accent themes, dark scrollbars, both pages wired', () => {
  const shellCss = readFileSync(join(renderer, 'shell.css'), 'utf8');
  assert.ok(/body\[data-domain="usage"\]\s*\{[^}]*--accent/.test(shellCss), 'usage domain declares its own accent');
  assert.ok(/body\[data-domain="memory"\]\s*\{[^}]*--accent/.test(shellCss), 'memory domain declares its own accent');
  assert.ok(/::-webkit-scrollbar-thumb\s*\{/.test(shellCss), 'dark scrollbar thumbs are styled globally (no white slider)');
  assert.ok(/scrollbar-color:\s*var\(--scroll-thumb\)/.test(shellCss), 'Firefox scrollbar-color fallback present');
  for (const [page, domain] of [['memory.html', 'memory'], ['dashboard.html', 'usage']]) {
    const html = readFileSync(join(renderer, page), 'utf8');
    assert.match(html, new RegExp(`<body[^>]*data-domain="${domain}"`), `${page} carries its domain attribute`);
    assert.ok(/<link rel="stylesheet" href="shell\.css"/.test(html), `${page} loads the shared shell css first`);
    assert.ok(html.includes('<script src="shell.js"></script>'), `${page} loads the shell script`);
    assert.ok(!/class="brand"/.test(html), `${page} no longer duplicates the brand block`);
    assert.ok(!html.includes('id="domain-switch"'), `${page} no longer duplicates the domain switcher`);
  }
});

test('dashboard: nine usage views (billing added 0.1.88), switcher pinned to a row in the shell', () => {
  const html = readFileSync(join(renderer, 'dashboard.html'), 'utf8');
  const navItems = html.match(/class="nav-item[" ]/g)?.length ?? 0;
  assert.equal(navItems, 9, 'usage sidebar stays one entry per question, not per report kind');
  // 0.1.64 修复沿用：裸 nav 规则是 column + flex:1，会把切换器拉满侧栏高度——
  // #domain-switch 必须 pin 成 row（骨架归 shell.css 之后仍要保持）
  const shellCss = readFileSync(join(renderer, 'shell.css'), 'utf8');
  assert.ok(/#domain-switch\s*\{[^}]*flex-direction:\s*row/.test(shellCss), 'shell pins the switcher to a row');
  assert.ok(!html.includes('id="domain-switch" style='), 'switcher carries no inline styles');
});
