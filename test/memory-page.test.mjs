import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const renderer = join(import.meta.dirname, '..', 'desktop', 'renderer');

test('memory page: seven views, seven nav items, domain switcher, no usage filter semantics', () => {
  const html = readFileSync(join(renderer, 'memory.html'), 'utf8');
  for (const view of ['search', 'overview', 'maintenance', 'calls', 'agents', 'settings', 'service']) {
    assert.ok(html.includes(`id="mview-${view}"`), `view ${view} present`);
  }
  assert.equal(html.match(/class="nav-item/g)?.length, 7, 'exactly seven nav items');
  assert.ok(html.includes('href="dashboard.html"') && html.includes('href="memory.html"'), 'domain switcher links both domains');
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
});

test('memory page: css is self-contained with its own design variables', () => {
  const css = readFileSync(join(renderer, 'memory.css'), 'utf8');
  assert.ok(css.includes(':root'), 'defines its own variables');
  assert.ok(!/@import/.test(css), 'no cross-file imports (independent css)');
  assert.ok(css.includes('--spectrum'), 'shares the design system palette');
});

test('dashboard: domain switcher added, eight usage views untouched', () => {
  const html = readFileSync(join(renderer, 'dashboard.html'), 'utf8');
  assert.ok(html.includes('href="memory.html"'), 'dashboard links to the memory domain');
  assert.ok(html.includes('href="dashboard.html"'), 'dashboard self-link present');
  const navItems = html.match(/class="nav-item[" ]/g)?.length ?? 0;
  assert.equal(navItems, 8, 'usage sidebar still has exactly eight views (0.1.59 contract)');
  // 0.1.64 修复：裸 nav 规则是 column + flex:1，内联样式压不过它会把切换器
  // 拉满侧栏高度——样式必须落在 #domain-switch 规则里，行内样式禁用
  const css = readFileSync(join(renderer, 'dashboard.css'), 'utf8');
  assert.ok(/#domain-switch\s*\{[^}]*flex-direction:\s*row/.test(css), 'dashboard.css pins the switcher to a row');
  assert.ok(!html.includes('id="domain-switch" style='), 'switcher carries no inline styles');
});
