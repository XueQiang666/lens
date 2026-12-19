import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const desktopDir = fileURLToPath(new URL('../desktop', import.meta.url));

test('source labels include CodeArts and Miaoshou', () => {
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');
  assert.ok(js.includes("codearts: '华为码道'"));
  assert.ok(js.includes("miaoshou: '美团妙手'"));
});

test('main window renderer escapes dynamic strings and never renders message bodies', () => {
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');
  const html = readFileSync(join(desktopDir, 'renderer', 'dashboard.html'), 'utf8');
  assert.ok(js.includes('function esc('), 'dashboard must define an esc() helper');
  // Audit every template interpolation. Expressions that read object fields
  // (potential row data) must be wrapped in esc() or a numeric formatter;
  // only local geometry vars, numeric literals and whitelisted render helpers
  // may interpolate raw.
  const numericHelpers = /^(esc|fmt\w+|pct|qualityTag|timingTag|rangeLabel|filterQuery|p)\(/;
  const localVars = /^(i|idx|n|num|v|va|vb|h|w|x|y|g|max|width|height|barW|barH|rowH|gap|pad[LRBT]|plot[WH]|top|left|color|colors|kind|q|base|path|port|result\.port|title|state\.view|res\.status|err\.message|f\.(since|until)|dailyRows\.length|rows\.length|onRowClick|col\.render|it\.v|Math\.|Number\(|String\(|\()/;
  // it.v is pre-escaped at construction time in renderLiveStrip (esc() on the
  // model name, numeric formatters elsewhere); single-escape by design.
  // Ternaries whose branches are string literals only emit static markup.
  const literalTernary = /^[^?]*\?\s*'[^']*'\s*:\s*'[^']*'$/;
  const templates = js.match(/`[^`]*`/g) ?? [];
  for (const tpl of templates) {
    for (const m of tpl.matchAll(/\$\{([^}]*)\}/g)) {
      const body = m[1].trim();
      const readsField = /\w\.\w/.test(body.replace(/^(esc|fmt\w+|pct|qualityTag|timingTag|rangeLabel|filterQuery|p)\(/, ''));
      const safe = numericHelpers.test(body) || localVars.test(body) || literalTernary.test(body) || !readsField;
      assert.ok(safe, `unsafe template interpolation: \${${body}}`);
    }
  }
  assert.ok(!/message\.content|promptPreview|firstPrompt|toolUseResult|\.thinking/.test(js), 'no message body fields');
  assert.ok(html.includes('dashboard.js'));
  assert.ok(/connect-src 'none'/.test(html), 'CSP must allow no renderer connections (IPC bridge only)');
});

test('missing duration renders as 未记录 instead of a fake zero or dash', () => {
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');
  assert.match(js, /function fmtDuration\(n\)\s*{\s*if \(n === null \|\| n === undefined\) return '未记录';/, 'dashboard must define fmtDuration with explicit 未记录');
  const cols = [...js.matchAll(/title: '(时长[^']*)', render: \(r\) => (\w+)\(/g)];
  // Live strip, recent requests and the three latency percentiles. The old
  // per-source latency table folded into the quality · latency tab, so the
  // count dropped from six to five; every remaining duration column must still
  // route through fmtDuration.
  assert.ok(cols.length >= 5, 'duration columns must exist');
  for (const [, title, helper] of cols) {
    assert.equal(helper, 'fmtDuration', `${title} must render through fmtDuration`);
  }
  const float = readFileSync(join(desktopDir, 'renderer', 'renderer.js'), 'utf8');
  assert.match(float, /function fmtDuration\(n\)\s*{\s*if \(n === null \|\| n === undefined\) return '未记录';/, 'float box must define fmtDuration');
  assert.ok(/时长 \$\{fmtDuration\(lr\.duration_ms\)\}/.test(float), 'float box duration must use fmtDuration');
});

test('About panel unwraps the snapshot bridge envelope', async () => {
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');
  const source = js.match(/async function loadAboutPanel\(\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(source, 'loadAboutPanel must exist');
  const cells = new Map();
  const $ = (id) => {
    if (!cells.has(id)) cells.set(id, { textContent: '' });
    return cells.get(id);
  };
  const window = {
    lens: {
      getAppInfo: async () => ({ version: '0.1.104', commit: 'abc1234', builtAt: '2026-11-24T06:00:00.000Z', packaged: true, electron: '45.3.4', node: '24.22.1' }),
      api: async (path) => {
        assert.equal(path, '/snapshot');
        return { ok: true, status: 200, json: { dataThrough: '2026-11-20T05:00:00.000Z', schemaVersion: 13 } };
      },
    },
  };
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  await new AsyncFunction('window', '$', `${source}\nreturn loadAboutPanel();`)(window, $);
  assert.equal($('app-version').textContent, '0.1.104');
  assert.equal($('app-commit').textContent, 'abc1234');
  assert.equal($('app-snapshot').textContent, '数据截至 2026-11-20 05:00:00 UTC · schema v13');
});

test('caliber view exposes calibration factors, deviation intervals and unknown-deviation markers', () => {
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');
  const html = readFileSync(join(desktopDir, 'renderer', 'dashboard.html'), 'utf8');
  assert.ok(html.includes('id="cal-calibration"'), 'calibration table container must exist');
  assert.ok(/偏差未知/.test(html), 'panel note must state unknown deviation for unsampled models');
  assert.ok(/function fmtDev\(n\)/.test(js), 'fmtDev helper must exist');
  assert.ok(/无样本/.test(js), 'no-sample marker must exist');
  assert.ok(/data\.calibration/.test(js), 'renderCaliber must read calibration rows');
  assert.ok(/data\.estimatedModels/.test(js), 'renderCaliber must read estimated models');
  assert.ok(/table\(\$\('cal-calibration'\)/.test(js), 'calibration table must render into its container');
});

test('collectors management view exposes per-source switches wired to the toggle API', () => {
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');
  const html = readFileSync(join(desktopDir, 'renderer', 'dashboard.html'), 'utf8');
  const css = readFileSync(join(desktopDir, 'renderer', 'dashboard.css'), 'utf8');
  // One nav entry is the only way in: the old sidebar-footer duplicate is gone.
  assert.ok(!html.includes('id="open-collectors"'), 'no duplicate collectors entry in the sidebar footer');
  assert.ok(html.includes('data-view="collectors"'), 'nav entry for the management view');
  assert.ok(!js.includes("$('open-collectors')"), 'no handler for the removed duplicate entry');
  assert.ok(html.includes('id="view-collectors"'));
  assert.ok(html.includes('id="col-grid"'));
  assert.ok(html.includes('id="col-cards"'));
  assert.ok(html.includes('id="col-risks"'));
  assert.ok(js.includes('function renderRiskCards'));
  assert.ok(js.includes("'/api/backup'"));
  assert.ok(js.includes('collectors: renderCollectors'));
  assert.ok(js.includes("method: 'POST'"), 'switches must POST the toggle');
  assert.ok(js.includes('role="switch"'));
  assert.ok(js.includes('function toggleCollector'));
  assert.ok(js.includes('function toggleRuns'));
  assert.ok(js.includes("'/api/perf'"), 'collector view samples CPU from the perf endpoint');
  assert.ok(js.includes('CPU · 单核'), 'collector view shows the live CPU card');
  assert.ok(css.includes('.card.cpu-warn .v'), 'CPU warning tone is styled');
  assert.ok(css.includes('.switch.on'));
  assert.ok(css.includes('.mgr-card'));
  assert.ok(js.includes('const staleTag = stale ?'));
  assert.ok(css.includes('.mgr-card.stale::before'));
});

test('project archive view renders usage, recap and unavailable memory without direct network access', () => {
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');
  const html = readFileSync(join(desktopDir, 'renderer', 'dashboard.html'), 'utf8');
  const css = readFileSync(join(desktopDir, 'renderer', 'dashboard.css'), 'utf8');
  for (const id of ['view-projects', 'project-archive-select', 'project-archive-cards', 'project-usage-summary', 'project-cost-models', 'project-sessions', 'project-memory', 'project-recap-summary', 'project-todos']) {
    assert.ok(html.includes(`id="${id}"`), `missing project archive element ${id}`);
  }
  assert.ok(js.includes('async function renderProjectArchive'));
  assert.ok(js.includes("api('/api/projects')"));
  assert.ok(js.includes('function openProjectArchive'));
  assert.ok(js.includes('data-project-archive'));
  assert.ok(css.includes('.project-toolbar'));
  assert.ok(css.includes('.kv-grid'));
});

test('float collector summary includes partial failures', () => {
  const js = readFileSync(join(desktopDir, 'renderer', 'renderer.js'), 'utf8');
  const source = js.match(/function renderCollectors\(data\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(source, 'float renderCollectors must exist');
  const cells = new Map();
  const $ = (id) => {
    if (!cells.has(id)) cells.set(id, { innerHTML: '', textContent: '', className: '' });
    return cells.get(id);
  };
  const data = {
    collectors: [],
    summary: { enabled: 3, total: 3, ok: 0, error: 1, partial: 1, unavailable: 1, idle: 0 },
  };
  new Function('$', 'esc', 'fmtAgo', 'collectorCard', 'paintStream', 'data', `${source}\nrenderCollectors(data);`)(
    $, String, () => '从未', () => '', () => {}, data,
  );
  assert.match($('col-summary').innerHTML, /1 错误/);
  assert.match($('col-summary').innerHTML, /1 部分失败/);
  assert.match($('col-summary').innerHTML, /1 不可用/);
});

test('dashboard collector anomaly card includes partial failures', async () => {
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');
  const source = js.match(/async function renderCollectors\(\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(source, 'dashboard renderCollectors must exist');
  const data = {
    collectors: [],
    summary: { enabled: 3, total: 3, ok: 0, error: 1, partial: 1, unavailable: 1, idle: 0, stale: 0, requests: 0 },
  };
  const grid = { replaceChildren() {}, appendChild() {}, innerHTML: '' };
  const $ = (id) => (id === 'col-grid' ? grid : (id === 'collector-idle' ? null : {}));
  let cards = [];
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  await new AsyncFunction(
    'api', 'collectorCpu', 'renderCards', 'renderRiskCards', '$', 'fmtInt', 'fmtAgo', 'collectorRow',
    `let collectorsCache; let state = {}; ${source}\nreturn renderCollectors();`,
  )(
    async (path) => path === '/api/collectors' ? data : null,
    () => null,
    (_host, value) => { cards = value; },
    () => {},
    $, String, () => '从未', () => ({}),
  );
  const anomaly = cards.find((card) => card.k === '异常');
  assert.equal(anomaly.raw, 3);
  assert.equal(anomaly.s, '1 错误 · 1 部分失败 · 1 不可用');
});

test('settings exposes a working model-mapping and channel-pricing editor', () => {
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');
  const html = readFileSync(join(desktopDir, 'renderer', 'dashboard.html'), 'utf8');
  const css = readFileSync(join(desktopDir, 'renderer', 'dashboard.css'), 'utf8');
  for (const id of ['mapping-table', 'mapping-form', 'mapping-model', 'price-table', 'price-form', 'price-model', 'price-source', 'price-provider', 'price-currency', 'price-version']) {
    assert.ok(html.includes(`id="${id}"`), `missing pricing control ${id}`);
  }
  for (const endpoint of ['/api/pricing', '/api/model-mappings', '/api/prices', '/api/prices/delete']) {
    assert.ok(js.includes(endpoint), `settings must use ${endpoint}`);
  }
  assert.ok(js.includes('function renderPricingTables'));
  assert.ok(js.includes('function wirePricing'));
  assert.ok(js.includes('data-mapping-delete'));
  assert.ok(js.includes('data-price-delete'));
  assert.ok(css.includes('.pricing-form-grid'));

  const source = js.match(/function renderPricingTables\(\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(source);
  const cells = { 'mapping-table': {}, 'price-table': {} };
  const $ = (id) => cells[id];
  const table = (el, columns, rows) => { el.html = rows.map((row) => columns.map((column) => column.render(row))).flat().join('|'); };
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const pricingData = {
    mappings: [{ source: '<script>', raw: 'shared', model: 'vendor/model', name: 'Model' }],
    prices: [{ modelKey: 'vendor/model', source: 'raccoon', provider: '', currency: 'CNY', input: 2, output: 8, unit: '1M tokens', version: 'manual-ui', isManual: true }],
  };
  new Function('pricingData', 'table', '$', 'esc', `${source}\nrenderPricingTables();`)(pricingData, table, $, esc);
  assert.ok(!cells['mapping-table'].html.includes('<script>'));
  assert.ok(cells['mapping-table'].html.includes('&lt;script&gt;'));
  assert.ok(cells['mapping-table'].html.includes('data-mapping-edit="0"'));
  assert.ok(cells['price-table'].html.includes('data-price-delete="0"'));
});

test('credit displays keep mixed units explicit instead of formatting null as zero', () => {
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');
  assert.match(js, /function fmtCreditValue\(/);
  assert.match(js, /function fmtCredits\(/);
  assert.ok(js.includes('creditsByUnit'));
  assert.ok(js.includes('credits_by_unit'));
  assert.ok(js.includes('peakCalendarVersions'));
  assert.doesNotMatch(js, /真实积分 \$\{fmtInt\(s\.realCredits\)\}/);
  const source = js.match(/function fmtCreditValue[\s\S]*?(?=function fmtMoney)/)?.[0];
  assert.ok(source);
  const fmtInt = (value) => String(value);
  const esc = (value) => String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const html = new Function('fmtInt', 'esc', `${source}\nreturn fmtCredits({ credits: null, credits_by_unit: { '<img src=x>': 5 } });`)(fmtInt, esc);
  assert.equal(html.includes('<img'), false);
  assert.ok(html.includes('&lt;img src=x&gt;'));
  const single = new Function('fmtInt', 'esc', `${source}\nreturn fmtCredits({ credits: 12.5, credits_by_unit: { 'qoder-credit': 12.5 } });`)(fmtInt, esc);
  assert.equal(single, 'qoder-credit 12.5');
  assert.match(js, /metric === 'credits' \? fmtCreditValue/);
  const creditColumn = js.match(/\{ title: '积分', sort: 'credits', render: \(r\) => [^\n]+,/)?.[0];
  assert.ok(creditColumn);
  const fmtCredits = new Function('fmtCreditValue', 'esc', `${source}\nreturn fmtCredits;`)(new Function(`${source}\nreturn fmtCreditValue;`)(), (value) => value);
  const renderCredit = new Function('fmtCredits', `return (${creditColumn.replace(/,$/, '')}).render;`)(fmtCredits);
  assert.equal(renderCredit({ credits: 4.36, credit_unit: 'codebuddy-credit' }), 'codebuddy-credit 4.36');
  assert.equal(renderCredit({ credits: 0, credit_unit: 'qoder-credit' }), 'qoder-credit 0');
});

test('drill CSV keeps headers aligned and neutralizes formula prefixes', () => {
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');
  const source = js.match(/function csvCell[\s\S]*?(?=function renderDrillTable)/)?.[0];
  assert.ok(source);
  const csv = new Function('srcLabel', 'rows', `${source}\nreturn drillCsv(rows);`)((source) => source, [{
    ts_utc: '2026-11-20T10:00:00.000Z', source: '=cmd', model_display: 'Model', session_id: 's1',
    input_tokens: 100, cache_read_tokens: 20, output_tokens: 30, total_tokens: 150,
    ttft_ms: 40, duration_ms: 500, output_tps: 60, credits: 5,
    credit_unit: '@unit', status: 'completed', stop_reason: 'end_turn',
  }]);
  const lines = csv.split('\n');
  assert.equal(lines[0].split(',').length, 15);
  assert.ok(lines[0].includes('积分单位'));
  assert.ok(lines[1].includes("'=cmd"));
  assert.ok(lines[1].includes("'@unit"));
  assert.ok(lines[1].endsWith(',completed,end_turn'));
});

test('main window is a normal focusable window and the shell stays decoupled from the collector', () => {
  const main = readFileSync(join(desktopDir, 'main.mjs'), 'utf8');
  assert.ok(main.includes('createMainWindow'), 'main process must create the dashboard window');
  assert.ok(/dashboard\.html/.test(main));
  assert.ok(!/from\s+['"].*collector/.test(main), 'desktop must not import the collector');
  const preload = readFileSync(join(desktopDir, 'preload.cjs'), 'utf8');
  assert.ok(preload.includes('open-dashboard') || preload.includes('openDashboard'));
});

test('dashboard covers time/source/model dimensions and realtime view', () => {
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');
  const html = readFileSync(join(desktopDir, 'renderer', 'dashboard.html'), 'utf8');
  for (const kind of ['daily', 'weekly', 'monthly', 'source', 'model', 'latency']) {
    assert.ok(js.includes(`'${kind}'`) || js.includes(`"${kind}"`) || js.includes(`${kind}:`) || html.includes(`data-gran="${kind}"`) || html.includes(`data-view="${kind}"`), `missing report kind ${kind}`);
  }
  assert.ok(js.includes('/api/report'));
  assert.ok(js.includes('/api/query'));
  assert.ok(js.includes('/api/dimensions'));
  assert.ok(js.includes('/snapshot'));
  assert.ok(js.includes('onServerFrame'), 'live frames arrive over the preload bridge');
  for (const id of ['range', 'source', 'model']) {
    assert.ok(js.includes(id), `missing filter ${id}`);
  }
});
test('auto-refresh control defaults to checked every 5s and offers 30s/1min', () => {
  const html = readFileSync(join(desktopDir, 'renderer', 'dashboard.html'), 'utf8');
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');

  // The checkbox sits before the interval selector and starts checked.
  const toggle = html.match(/<input[^>]*id="f-autorefresh"[^>]*>/);
  assert.ok(toggle, 'auto-refresh checkbox must exist');
  assert.match(toggle[0], /checked/, 'auto-refresh must be checked by default');
  const toggleAt = html.indexOf('f-autorefresh');
  const selectAt = html.indexOf('f-interval');
  assert.ok(toggleAt >= 0 && selectAt > toggleAt, 'the checkbox must precede the interval selector');

  const selectStart = html.indexOf('<select id="f-interval"');
  const select = html.slice(selectStart, html.indexOf('</select>', selectStart));
  const options = [...select.matchAll(/<option value="(\d+)"([^>]*)>([^<]*)</g)];
  assert.deepEqual(options.map((o) => Number(o[1])), [1000, 5000, 30000, 60000, 300000], 'intervals: 1s, 5s, 30s, 1min, 5min');
  const defaultOption = options.find((o) => /selected/.test(o[2]));
  assert.equal(Number(defaultOption[1]), 5000, 'default interval must be 5s');

  // The renderer must drive the timer from those controls, not hardcode it.
  assert.ok(js.includes('f-autorefresh') && js.includes('f-interval'), 'renderer must read both controls');
  assert.match(js, /setInterval\(/, 'auto refresh must schedule a timer');
  assert.match(js, /\brefreshView\(\)/, 'auto refresh must re-render the current view');
  assert.match(js, /clearInterval\(/, 'the previous timer must be cleared when the setting changes');
});

test('charts render through the locally bundled ECharts build without remote loads', () => {
  const html = readFileSync(join(desktopDir, 'renderer', 'dashboard.html'), 'utf8');
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');
  const vendor = join(desktopDir, 'renderer', 'vendor', 'echarts.min.js');
  assert.ok(existsSync(vendor), 'ECharts must be vendored locally (no CDN in a private local app)');
  assert.ok(html.includes('vendor/echarts.min.js'), 'the page must load the vendored build');
  assert.ok(!/https?:\/\/cdn\.|unpkg|jsdelivr|cdnjs/.test(html), 'no CDN references allowed');
  // CSP allows no renderer sockets at all: the chart library needs no origin,
  // and every byte of data comes through the IPC bridge.
  assert.match(html, /connect-src 'none'/);
  // ECharts needs inline styles at runtime; scripts must still be self-only.
  assert.match(html, /style-src 'self' 'unsafe-inline'/);
  assert.ok(!/script-src[^;]*'unsafe-inline'/.test(html), 'inline scripts must stay forbidden');
  // The renderer uses ECharts rather than hand-drawn SVG for the main charts.
  assert.match(js, /echarts\.init/, 'renderer must initialize ECharts');
  for (const id of ['ov-trend-chart', 'ov-source-chart', 'time-chart', 'model-chart']) {
    assert.ok(html.includes(`id="${id}"`) || js.includes(`'${id}'`), `chart container ${id} must exist`);
  }
});

test('overview merges daily/hourly trend and fills the lower row with heatmap and model calls', () => {
  const html = readFileSync(join(desktopDir, 'renderer', 'dashboard.html'), 'utf8');
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');
  for (const id of ['ov-trend-chart', 'ov-heatmap-grid', 'ov-heatmap-cell', 'ov-model-chart', 'ov-recent']) {
    assert.ok(html.includes(`id="${id}"`), `overview must contain ${id}`);
  }
  assert.ok(!html.includes('id="ov-daily-chart"') && !html.includes('id="ov-hourly-chart"'), 'old split trend charts must be removed');
  assert.ok(!html.includes('今日实时') && !js.includes('renderLiveStrip'), 'the live overview strip must be removed');
  const cardsAt = html.indexOf('id="ov-token-cards"');
  const panelAt = html.indexOf('<div class="panel-row">', cardsAt);
  const titleAt = html.indexOf('id="ov-trend-title"');
  const chartAt = html.indexOf('id="ov-trend-chart"');
  assert.ok(cardsAt >= 0 && panelAt > cardsAt && titleAt > panelAt && chartAt > titleAt, 'cards sit above both chart panels');
  // Ticket 08 moved the caliber switch out of the overview into the filter bar.
  const bar = html.slice(html.indexOf('id="filterbar"'), html.indexOf('</header>'));
  const overview = html.slice(html.indexOf('id="view-overview"'), html.indexOf('id="view-time"'));
  assert.match(bar, /id="ov-chart-metric"[\s\S]*?图表口径/, 'chart caliber belongs to the filter bar and names its scope');
  assert.ok(!overview.includes('data-ovmetric'), 'overview no longer carries the caliber switch');
  assert.ok(js.includes("api('/api/report?kind=weekhours')"), 'the seven-day heat panel loads its own fixed window');
  assert.ok(js.includes("api('/api/report?kind=calendar')"), 'the calendar panel loads its own fixed window');
  assert.ok(!js.includes("api(`/api/report?kind=heatmap&${q}`)"), 'the overview no longer reuses the filtered weekday heatmap');
  assert.ok(js.includes('renderWeekHeatGrid(weekhours'), 'overview renders the seven-day heat grid from the fixed window report');
  assert.ok(js.includes('renderCalendarGrid(calendar'), 'overview renders the six-month calendar from the fixed window report');
  assert.ok(js.includes("renderHBarChart($('ov-credit-chart'), creditRows"), 'overview renders credit consumption as a bar chart');
  assert.ok(!html.includes('id="ov-credit-table"') && !js.includes("table($('ov-credit-table')"), 'the credit panel keeps one bar chart instead of repeating a detail table');
  assert.ok(js.includes("renderHBarChart($('ov-model-chart')"), 'overview model calls use the shared horizontal bar renderer');
  assert.ok(js.includes('const modelRows = [...model.rows].sort'), 'overview models must be sorted by the active metric');
  assert.match(js, /renderHBarChart\(\$\('ov-model-chart'\), topModels, \{[\s\S]*?value: \(r\) => r\[metric\]/, 'overview model calls must follow the requests/token metric switch');
  assert.ok(js.includes('按${metricName}'), 'overview model chart subtitle must name the active metric');
  assert.match(js, /openDrill\(\{ model: row\.model_raw \|\| row\.model_display \}/, 'overview model bars drill into model requests');
  assert.ok(js.includes('renderRecentRequests'), 'overview must render recent requests');
  assert.match(js, /padStart\(2, '0'\)/, 'hour labels are padded');
  assert.ok(js.includes("renderBarChart($('ov-trend-chart')"), 'merged trend uses the shared ECharts renderer');
  assert.match(js, /api\('\/api\/query\?' \+ q \+ '&rows=1&limit=12'\)/, 'recent requests come from a SQL query scoped by the active filters');
  assert.ok(js.includes('state.recentFromDb'), 'overview keeps the SQL-backed recent list');
});

test('the seven-day grid labels weekdays and the calendar shrinks to three months', async () => {
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');
  // Every weekday appears once in a seven-day window, so the row label needs
  // no date; the calendar still uses full dates in its tooltips.
  assert.match(js, /rowLabel: \(r\) => \(days\[r\] \? fmtWeekdayOf\(days\[r\]\)/, 'seven-day rows are labelled by weekday only');
  assert.match(js, /const NARROW_CALENDAR_COLUMNS = 13;/, 'three months is thirteen calendar columns');
  assert.match(js, /const NARROW_CALENDAR_WIDTH = 640;/, 'the narrow breakpoint is a panel width, not a window width');
  assert.ok(js.includes('窄窗显示最近 3 个月'), 'the subtitle says when it shows less than six months');
  assert.ok(js.includes('calendarRepaint'), 'a width change repaints the calendar without a refetch');
  assert.match(js, /signature: \[totalColumns, firstColumn,/, 'the repaint key carries the visible column slice');
});

test('overview keeps activity estimates out of request totals and lays out credit units separately', async () => {
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');
  const css = readFileSync(join(desktopDir, 'renderer', 'dashboard.css'), 'utf8');
  const renderOverviewSource = js.match(/async function renderOverview\(\) \{[\s\S]*?\n\}/)?.[0];
  const creditHelpers = js.match(/function fmtCreditValue[\s\S]*?(?=function fmtMoney)/)?.[0];
  const renderCardsSource = js.match(/function renderCards\(host, cards, \{ tokenMode = false \} = \{\}\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(renderOverviewSource && creditHelpers && renderCardsSource);
  const state = {
    filters: { range: 'today' }, ovMetric: 'requests', recentFromDb: [],
    activitySnapshot: null, lastReport: null, viewSummary: '',
  };
  const hosts = new Map();
  const $ = (id) => {
    if (!hosts.has(id)) hosts.set(id, { id, textContent: '', replaceChildren() {} });
    return hosts.get(id);
  };
  let hero = null;
  let sourceChartRows = null;
  let trendRows = null;
  let creditChartRows = null;
  const reports = {
    source: {
      range: { since: new Date(Date.now() - 60_000).toISOString() },
      rows: [
        { source: 'qoder', requests: 2, input_tokens: 800, output_tokens: 100, total_tokens: 900, credits: 12, credits_by_unit: { 'qoder-credit': 12 } },
        { source: 'doubaowork', requests: 0, input_tokens: 90, output_tokens: 10, total_tokens: 100, credits: 0, credits_by_unit: {}, activity_only: true, activity_sessions: 1, records_total: 3 },
      ],
      summary: { totalRequests: 2, estimatedRatio: 0, activitySessions: 1, activityRecords: 3, activityReplayTokens: 100 },
    },
    daily: { rows: [{ ts_local_day: '2026-11-27', requests: 2, input_tokens: 890, output_tokens: 110, total_tokens: 1000 }] },
    latency: { rows: [] },
    model: { rows: [] },
    hourly: { rows: [] },
    heatmap: { rows: [] },
    weekhours: { days: [], rows: [], summary: { totalRequests: 0, activeCells: 0 } },
    calendar: { columns: 0, rows: [], summary: { totalRequests: 0, activeDays: 0 } },
    activity: { byDay: [{ day: '2026-11-27', visible_input_replay_tokens: 90, visible_assistant_output_tokens: 10, visible_total_replay_tokens: 100 }] },
  };
  const api = async (path) => {
    const kind = path.match(/kind=([^&]+)/)?.[1];
    if (kind === 'source' && path.includes('since=')) {
      return { rows: [{ source: 'qoder', requests: 1, total_tokens: 450, credits: 10, credits_by_unit: { 'qoder-credit': 10 } }] };
    }
    if (kind) return reports[kind];
    return { rows: [], aggregate: { requests: 1, credits: 0 } };
  };
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const filterQuery = (extra = {}) => {
    const params = new URLSearchParams({ range: state.filters.range });
    for (const [key, value] of Object.entries(extra)) params.set(key, String(value));
    return params.toString();
  };
  const runOverview = await new AsyncFunction(
    'state', 'filterQuery', 'api', 'fmtInt', 'fmtTokens', 'fmtMs', 'pct', 'cardDelta',
    'rangeLabel', 'renderCards', 'renderHero', 'renderBarChart', 'renderHBarChart',
    'renderWeekHeatGrid', 'renderCalendarGrid', 'table', 'esc', 'renderRecentRequests',
    '$', 'srcLabel', 'openDrill', 'filtersNarrowed', 'syncGuide', 'setDataThrough',
    `${creditHelpers}\n${renderOverviewSource}\nreturn renderOverview;`,
  )(
    state, filterQuery, api, String, String, String, (n) => `${n}%`,
    (cur, prev) => prev === 0 ? (cur === 0 ? '' : '较上期 新增') : cur === prev ? '较上期 持平' : `较上期 ${cur > prev ? '▲' : '▼'} ${Math.abs(((cur - prev) / prev) * 100).toFixed(1)}%`,
    () => state.filters.range === 'today' ? '今天' : '近 7 天', (host, cards) => { host.cards = cards; }, (value) => { hero = value; },
    (host, rows) => { if (host.id === 'ov-trend-chart') trendRows = rows; },
    (host, rows) => {
      if (host.id === 'ov-source-chart') sourceChartRows = rows;
      if (host.id === 'ov-credit-chart') creditChartRows = rows;
    },
    () => {}, () => {}, () => {},
    (value) => String(value), () => {}, $, (id) => id, () => {},
    () => false, async () => null, () => {},
  );
  await runOverview();
  assert.equal(hero.totalTokens, 900, 'activity replay estimates must not inflate request tokens');
  assert.equal(hero.inputTokens, 800);
  assert.equal(hero.outputTokens, 100);
  assert.deepEqual(sourceChartRows.map((row) => row.source), ['qoder']);
  assert.deepEqual(creditChartRows.map((row) => [row.source, row.unit, row.amount]), [['qoder', 'qoder-credit', 12]], 'credit bars carry their unit instead of one merged total');
  const creditCard = $('ov-cards').cards.find((card) => card.k === '积分合计');
  assert.equal(creditCard.unit, 'qoder-credit');
  assert.equal(creditCard.s, '今天 · 不折算金额');
  assert.equal(creditCard.d, '较上期 ▲ 20.0%', 'credit deltas must include independent turn-credit events');
  const activityCard = $('ov-cards').cards.find((card) => card.k === '豆包粗估');
  assert.ok(activityCard, 'the overview must show the Doubao activity estimate as its own card');
  assert.equal(activityCard.raw, 100, 'the card reads the replay estimate from the source summary');
  assert.equal(activityCard.s, '1 个会话 · 转录回放 · 非账单');
  assert.equal(activityCard.d, '不计入请求 token 与积分');

  state.filters.range = '7d';
  await runOverview();
  assert.equal(trendRows[0].total_tokens, 900, 'daily request trends must exclude activity replay estimates');
  assert.equal(trendRows[0].input_tokens, 800);
  assert.equal(trendRows[0].output_tokens, 100);

  const rendered = [];
  const document = {
    createDocumentFragment: () => ({ children: [], appendChild(child) { this.children.push(child); } }),
    createElement: () => ({
      className: '', textContent: '', children: [],
      append(...children) { this.children.push(...children); },
    }),
  };
  const host = { id: 'ov-cards', replaceChildren(frag) { rendered.push(...frag.children); } };
  new Function('document', 'setCardValue', 'host', 'creditCard', `${renderCardsSource}\nrenderCards(host, [creditCard]);`)(
    document, (el, _key, raw, fmt) => { el.textContent = fmt(raw); }, host, creditCard,
  );
  const card = rendered[0];
  const value = card.children.find((el) => el.className === 'v');
  const unit = card.children.find((el) => el.className === 'unit');
  assert.equal(value.textContent, '12');
  assert.equal(unit.textContent, 'qoder-credit');
  assert.ok(css.includes('.card .unit'), 'credit unit needs its own readable style');
});

test('overview hero trend switches to filtered hourly buckets only for today', () => {
  const html = readFileSync(join(desktopDir, 'renderer', 'dashboard.html'), 'utf8');
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');
  assert.ok(html.includes('id="ov-hero-trend-label"'), 'hero trend label must be addressable');
  assert.match(js, /const trendByHour = state\.filters\.range === 'today';/, 'only the today preset selects hourly trend');
  assert.ok(js.includes("trendByHour ? api(`/api/report?kind=hourly&${q}`) : null"), 'today hero trend must use the active filters');
  assert.ok(js.includes('const trendRows = trendByHour ? (trendHourly?.rows ?? []) : dailyRows;'), 'non-today ranges keep daily rows');
  assert.ok(js.includes("renderSparkline($('ov-hero-spark'), trendRows, trendByHour ? 24 : 14)"), 'hourly trend keeps all 24 buckets');
  assert.ok(js.includes("'Token Trend · 分时用量' : 'Token Trend · 每日总量'"), 'trend label follows the selected granularity');
  assert.ok(!js.includes("api('/api/report?kind=hourly&range=today')"), 'the old independent hourly panel must be removed');
});

test('hourly report kind is documented and reachable from the CLI', () => {
  const cli = readFileSync(join(desktopDir, '..', 'src', 'cli.mjs'), 'utf8');
  assert.ok(/hourly/i.test(cli), 'CLI help must list the hourly report kind');
  const registry = readFileSync(join(desktopDir, '..', 'src', 'report', 'kinds', 'index.mjs'), 'utf8');
  assert.match(registry, /hourly,/, 'report registry includes hourly');
  const hourly = readFileSync(join(desktopDir, '..', 'src', 'report', 'kinds', 'hourly.mjs'), 'utf8');
  assert.match(hourly, /hourCount: 24/, 'hourly always returns 24 buckets');
});

test('project and session faces live inside the distribution page', () => {
  const html = readFileSync(join(desktopDir, 'renderer', 'dashboard.html'), 'utf8');
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');
  assert.ok(html.includes('data-view="dist"'), 'sidebar offers the distribution page');
  assert.ok(html.includes('id="view-dist"'));
  for (const view of ['project', 'session']) {
    assert.ok(html.includes(`data-distdim="${view}"`), `distribution chip for ${view}`);
    assert.ok(html.includes(`id="dist-pane-${view}"`), `${view} pane missing`);
    assert.ok(js.includes(`${view}: render`), `DIST_AXES must map ${view}`);
  }
  assert.ok(js.includes("kind=project"), 'project face uses the project report');
  assert.ok(js.includes("kind=session"), 'session face uses the session report');
  // Drill-down from these faces must offer the matching filters.
  assert.match(js, /openDrill\(\{ project: r\.project_key \}/, 'project rows drill by project key');
  assert.match(js, /openDrill\(\{ session: r\.session_id, source: r\.source \}/, 'session rows drill by session + source');
  // Back navigation must return to the view that opened the drill.
  assert.ok(js.includes('state.drill?.from'), 'drill remembers its origin view');
});

test('overview cards expose token totals and charts follow a metric switch', () => {
  const html = readFileSync(join(desktopDir, 'renderer', 'dashboard.html'), 'utf8');
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');

  // Token metrics must be first-class cards, not buried in a sub-line.
  for (const label of ['总 token', '输入', '输出']) {
    assert.ok(js.includes(`'${label}'`) || js.includes(`"${label}"`) || js.includes(`${label}`), `overview must show ${label}`);
  }
  // Cache is conditional: ZCode has it, the other sources do not.
  assert.ok(js.includes('cache_read_tokens'), 'overview must read cache tokens');
  assert.match(js, /hasCache|cacheOnly|showCache/i, 'cache card must be conditional on data being present');

  // A metric switch drives the overview charts (request count vs tokens).
  const switchIds = [...html.matchAll(/data-ovmetric="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(switchIds, ['requests', 'total_tokens'], 'overview metric switch: requests / total_tokens');
  assert.match(js, /state\.ovMetric/, 'overview keeps the selected metric in state');
});

test('filter changes trigger a query without pressing the apply button', () => {
  const html = readFileSync(join(desktopDir, 'renderer', 'dashboard.html'), 'utf8');
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');
  // Every filter control must auto-apply: range, source, model, quality, dates.
  for (const id of ['f-range', 'f-source', 'f-model', 'f-quality', 'f-since', 'f-until']) {
    assert.ok(html.includes(`id="${id}"`), `missing filter ${id}`);
  }
  assert.match(js, /addEventListener\('change'/, 'filters must listen for change events');
  // The explicit apply button is gone (filters now apply themselves).
  assert.ok(!html.includes('id="f-apply"'), 'the apply button should be removed');
  assert.ok(!js.includes("$('f-apply')"), 'renderer must not reference an apply button');
  // Debounce guards rapid typing in the date inputs.
  assert.match(js, /setTimeout\(/, 'filter changes should be debounced');
});

test('rhythm, agent, composition and caliber sit behind merged page faces', () => {
  const html = readFileSync(join(desktopDir, 'renderer', 'dashboard.html'), 'utf8');
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');
  // Rhythm is the second face of the time page.
  assert.ok(html.includes('data-ttab="rhythm"'), 'time page offers the rhythm tab');
  assert.ok(html.includes('id="tab-time-rhythm"'), 'rhythm pane missing');
  assert.ok(js.includes('time: renderTime'), 'RENDERERS must map time');
  assert.ok(js.includes('renderRhythm'), 'time dispatcher must reach renderRhythm');
  assert.ok(js.includes('kind=heatmap'), 'rhythm face uses the heatmap report');
  // Agent is a distribution dimension; composition rides with source/model.
  assert.ok(html.includes('data-distdim="agent"'), 'distribution chip for agent');
  assert.ok(html.includes('id="dist-pane-agent"'));
  assert.ok(js.includes('agent: renderAgent'), 'DIST_AXES must map agent');
  assert.ok(js.includes('kind=agent'), 'agent face uses the agent report');
  assert.ok(js.includes('kind=composition'), 'source/model faces embed the composition report');
  assert.ok(js.includes('renderComposition'), 'renderDist must reach renderComposition');
  // Caliber is the last face of the quality page.
  assert.ok(html.includes('data-qtab="caliber"'), 'quality page offers the caliber tab');
  assert.ok(html.includes('id="tab-quality-caliber"'));
  assert.ok(js.includes('caliber: renderCaliber'), 'QUALITY_FACES must map caliber');
  assert.ok(js.includes('kind=reconcile'), 'caliber face uses the reconcile report');
  // The heatmap is a real 7x24 grid with a metric switch and cell readout.
  for (const id of ['rhythm-grid', 'rhythm-cell', 'rhythm-dow-chart', 'rhythm-hour-chart']) {
    assert.ok(html.includes(`id="${id}"`), `rhythm must contain ${id}`);
  }
  const rmetrics = [...html.matchAll(/data-rmetric="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(rmetrics, ['requests', 'total_tokens'], 'rhythm metric switch');
  assert.match(js, /state\.rMetric/, 'rhythm keeps the selected metric in state');
  assert.match(js, /Math\.sqrt\(v \/ max\)/, 'heat intensity uses a sqrt scale');
  assert.ok(js.includes('selectHeatCell'), 'heat cells are clickable with a readout');
  // Drill-downs from the merged faces use existing engine filters.
  assert.match(js, /openDrill\(\{ agent: r\.agent_role \}/, 'agent rows drill by role');
  assert.match(js, /openDrill\(\{ source: r\.source, quality: r\.token_quality \}/, 'caliber rows drill by source + quality');
  // Composition must not double count: cache-read + fresh input + output.
  assert.ok(js.includes('fresh_input_tokens'), 'composition splits fresh input from cache read');
  for (const id of ['comp-source-bars', 'comp-table', 'comp-model-chart', 'cal-cards', 'cal-quality', 'cal-coverage', 'cal-runs', 'cal-states', 'agent-table', 'agent-chart', 'agent-stack']) {
    assert.ok(html.includes(`id="${id}"`), `missing container ${id}`);
  }
});

test('source labels cover both qoder builds and mark them estimated', () => {
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');
  assert.ok(js.includes("qoder: 'Qoder CN'"), 'CN label');
  assert.ok(js.includes("'qoder-desktop': 'Qoder Desktop'"), 'desktop label');
  assert.ok(js.includes("['qoder', 'qoder-desktop'].includes(r.source)"), 'dashboard est tag covers both');
  const floating = readFileSync(join(desktopDir, 'renderer', 'renderer.js'), 'utf8');
  assert.ok(floating.includes("['qoder', 'qoder-desktop'].includes(r.source)"), 'floating est tag covers both');
});

test('status face exposes the matrix, Chinese semantics, truncation panel and request drill-down', () => {
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');
  const html = readFileSync(join(desktopDir, 'renderer', 'dashboard.html'), 'utf8');
  assert.ok(html.includes('data-qtab="status"'), 'quality page offers the status tab');
  assert.ok(html.includes('id="tab-quality-status"'));
  assert.ok(js.includes('quality: renderQuality'), 'RENDERERS must map quality');
  assert.ok(js.includes('status: renderStatus'), 'QUALITY_FACES must map status');
  assert.ok(html.includes('id="status-matrix"'));
  assert.ok(html.includes('id="status-semantics"'));
  assert.ok(html.includes('id="status-truncated"'));
  assert.ok(js.includes('async function renderStatus'));
  assert.ok(/openDrill\(\{ status/.test(js) || /openDrill\(extra/.test(js), 'matrix cells drill down by status');
  assert.ok(js.includes("'stop-reason'"), 'truncation drill uses the stop-reason filter');
  assert.ok(/截断/.test(js), 'truncated requests carry a visible marker');
  assert.ok(js.includes("title: '停止原因'"), 'drill table shows stop_reason');
});

test('alerts face exposes history, thresholds, mute switch and nav badge', () => {
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');
  const html = readFileSync(join(desktopDir, 'renderer', 'dashboard.html'), 'utf8');
  assert.ok(html.includes('data-qtab="alerts"'), 'quality page offers the alerts tab');
  assert.ok(html.includes('id="tab-quality-alerts"'));
  // The unread badge moved onto the quality nav entry; it still steers the
  // landing face to the alerts tab while unread (see the nav click handler).
  assert.ok(html.includes('id="alerts-nav-badge"'));
  assert.match(html, /data-view="quality"[\s\S]{0,400}id="alerts-nav-badge"/, 'badge sits on the quality nav entry');
  assert.ok(html.includes('id="alerts-history"'));
  assert.ok(html.includes('id="alerts-thresholds"'));
  assert.ok(html.includes('id="alerts-mute"'));
  assert.ok(js.includes('alerts: renderAlerts'), 'QUALITY_FACES must map alerts');
  assert.ok(js.includes('async function renderAlerts'));
  assert.ok(js.includes("event === 'alert'"), 'alert frames refresh the view');
  assert.ok(js.includes("event === 'mute'"), 'mute frames sync the switch');
  assert.ok(js.includes('/api/alerts/mute'), 'mute switch posts to the API');
  // The alerts face keeps the full-width layout: no filter bar while it is up.
  assert.ok(js.includes('alertsFace'), 'syncNav must hide the filter bar on the alerts face');
});

test('D17-2 idle skip token includes the serve bootId, not lastSeq alone', () => {
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');
  // A serve restart resets lastSeq to 0 and it can climb back to the old value
  // within ~30s; without bootId in the token the dashboard would mis-skip
  // refreshes across the restart. The token must join bootId AND lastSeq.
  assert.match(js, /const next = `\$\{health\.bootId \?\? ''\}\|\$\{health\.lastSeq\}\|\$\{health\.dataVersion \?\? 0\}\|\$\{token\}`/, 'tickToken joins bootId|lastSeq|dataVersion|day');
  // The skip streak cap stays: out-of-band writes still surface within ~35s.
  assert.match(js, /state\.tickSkips < 6/, 'skip streak stays capped');
});

test('sidebar keeps eleven views and every merged face has a chip and a pane', () => {
  const html = readFileSync(join(desktopDir, 'renderer', 'dashboard.html'), 'utf8');
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');

  const views = [...html.matchAll(/class="nav-item[^"]*"\s+data-view="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(views, ['overview', 'time', 'recap', 'projects', 'dist', 'cost', 'billing', 'credits', 'quality', 'collectors', 'live'],
    'the sidebar keeps one entry per question, not per report kind');
  for (const old of ['source', 'model', 'agent', 'project', 'session', 'matrix', 'composition', 'latency', 'status', 'alerts', 'caliber', 'rhythm']) {
    assert.ok(!html.includes(`data-view="${old}"`), `old view ${old} must not return to the sidebar`);
    assert.ok(!html.includes(`id="view-${old}"`), `old section view-${old} must not return`);
  }

  assert.ok(!html.includes('id="view-activity"'), 'activity has no standalone view');
  assert.ok(!js.includes('renderActivity'), 'activity has no standalone renderer');
  assert.ok(js.includes('activity_only'), 'existing reports distinguish activity rows');
  assert.ok(js.includes('dataVersion'), 'activity writes invalidate idle report refreshes');

  for (const dim of ['source', 'model', 'agent', 'project', 'session', 'matrix']) {
    assert.ok(html.includes(`data-distdim="${dim}"`), `distribution chip ${dim}`);
    assert.ok(html.includes(`id="dist-pane-${dim}"`), `distribution pane ${dim}`);
  }
  for (const face of ['trend', 'rhythm']) {
    assert.ok(html.includes(`data-ttab="${face}"`), `time chip ${face}`);
    assert.ok(html.includes(`id="tab-time-${face}"`), `time pane ${face}`);
  }
  for (const face of ['status', 'latency', 'alerts', 'caliber']) {
    assert.ok(html.includes(`data-qtab="${face}"`), `quality chip ${face}`);
    assert.ok(html.includes(`id="tab-quality-${face}"`), `quality pane ${face}`);
  }

  // Old saved views (localStorage, tray intents) land on the merged pages.
  const legacy = ['source', 'model', 'agent', 'project', 'session', 'matrix', 'composition', 'rhythm', 'latency', 'status', 'alerts', 'caliber'];
  for (const old of legacy) {
    assert.match(js, new RegExp(`${old}: \\['(time|dist|quality)'`), `alias for ${old}`);
  }
  assert.ok(js.includes('function adoptView'), 'restore path resolves merged views');
  assert.ok(js.includes('function syncTabs'), 'chip state syncs on every nav change');
});

test('failed collector actions surface in a global notice region, not the hidden filter note', () => {
  const html = readFileSync(join(desktopDir, 'renderer', 'dashboard.html'), 'utf8');
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');
  assert.match(html, /id="notices"[^>]*role="status"[^>]*aria-live="polite"/, 'a live notice host must live outside the filter bar');
  assert.ok(js.includes('function notify('), 'dashboard must expose a global notice helper');
  assert.ok(js.includes('function dismissNotice('), 'errors must be dismissible by hand');

  const toggle = js.slice(js.indexOf('async function toggleCollector'), js.indexOf('async function enableBackup'));
  assert.ok(toggle.length > 0, 'toggleCollector must exist');
  assert.ok(!toggle.includes("$('filter-note')"), 'collector failures must not reach the hidden filter note');
  assert.ok(toggle.includes('notify('), 'collector failures must raise a notice');
  assert.ok(toggle.includes('markCollectorError'), 'collector failures must also mark the card in place');

  const backup = js.slice(js.indexOf('async function enableBackup'), js.indexOf('async function restartServe'));
  assert.ok(backup.length > 0, 'enableBackup must exist');
  assert.ok(!backup.includes("$('filter-note')"), 'backup failures must not reach the hidden filter note');
  assert.ok(backup.includes('notify('), 'backup failures must raise a notice');

  const idle = js.slice(js.indexOf("$('collector-idle').addEventListener"), js.indexOf("$('f-autorefresh').addEventListener"));
  assert.ok(idle.length > 0, 'collector interval handler must exist');
  assert.ok(!idle.includes("$('filter-note')"), 'interval failures must not reach the hidden filter note');
  assert.ok(idle.includes('notify('), 'interval failures must raise a notice');
});

test('load failures name their cause instead of always blaming a stopped serve', () => {
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');

  // api() must carry the HTTP status out of the bridge; without it every
  // failure looks identical and the notice can only guess.
  assert.match(js, /error\.status = Number\(res\?\.status\) \|\| 0;/, 'api() must attach the status to the error');
  const body = fnBody(js, 'describeLoadFailure');
  const describe = new Function(`${body}\nreturn describeLoadFailure;`)();

  const stale = describe(Object.assign(new Error('unknown_report_kind'), { status: 400 }));
  assert.match(stale, /旧版本/, 'a 400 unknown kind means the running build predates the page');
  assert.match(stale, /重启后台服务/, 'the fix is a restart, not a start');

  const refused = describe(Object.assign(new Error('bad_request'), { status: 400 }));
  assert.ok(!/旧版本/.test(refused), 'other 400s must not be blamed on an old build');

  const auth = describe(Object.assign(new Error('unauthorized'), { status: 401 }));
  assert.match(auth, /凭据失效/);

  const down = describe(Object.assign(new Error('connect ECONNREFUSED'), { status: 0 }));
  assert.match(down, /确认 serve 已启动/, 'a transport failure is the only case that means serve is not running');

  const other = describe(Object.assign(new Error('boom'), { status: 500 }));
  assert.match(other, /HTTP 500/);

  // The render path must route through the describer, not the old one-liner.
  assert.ok(js.includes('notify(describeLoadFailure(err)'), 'the load-failure notice must use the describer');
  assert.ok(!js.includes('（请确认 serve 已启动）`, { level: \'error\' }'), 'the old single-cause notice must be gone');
});

// ---------- ticket 03: exact records, abbreviated readings ----------

function fnBody(js, name) {
  const match = js.match(new RegExp(`(?:async )?function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`));
  assert.ok(match, `expected a ${name} function`);
  return match[0];
}

function loadFormatters(file) {
  const js = readFileSync(join(desktopDir, 'renderer', file), 'utf8');
  // Both files carry their own copy of the reading formatter; evaluate each so
  // the comparison below tests what the renderers actually run.
  return new Function(`${fnBody(js, 'fmtInt')}\n${fnBody(js, 'fmtTokens')}\nreturn { fmtInt, fmtTokens };`)();
}

test('readings abbreviate, records stay exact, and 万 carries into 亿', () => {
  const dash = loadFormatters('dashboard.js');
  const float = loadFormatters('renderer.js');

  assert.equal(dash.fmtInt(12345), '12,345', 'records group thousands');
  assert.equal(dash.fmtTokens(12345), '1.2万', 'readings still abbreviate');
  assert.equal(dash.fmtTokens(9999), '9,999', 'sub-万 readings group instead of dropping digits');
  assert.equal(dash.fmtTokens(0), '0');
  assert.equal(dash.fmtTokens(99_000_000), '9900.0万');
  assert.equal(dash.fmtTokens(99_999_999), '1.00亿', 'one decimal must never print 10000.0万');
  assert.equal(dash.fmtTokens(150_000_000), '1.50亿');

  for (const n of [0, 999, 9999, 12345, 99_000_000, 99_999_999, 150_000_000]) {
    assert.equal(float.fmtTokens(n), dash.fmtTokens(n), `float and dashboard readings disagree at ${n}`);
  }
});

test('record tables print exact integers while readings keep the shorthand', () => {
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');
  const detail = {
    renderRecentRequests: ['input_tokens', 'output_tokens'],
    renderSource: ['input_tokens', 'cache_read_tokens', 'output_tokens', 'total_tokens'],
    renderModel: ['input_tokens', 'cache_read_tokens', 'output_tokens', 'reasoning_tokens', 'total_tokens'],
    renderSession: ['input_tokens', 'output_tokens', 'total_tokens'],
    renderLive: ['input_tokens', 'output_tokens', 'total_tokens'],
    renderStream: ['input_tokens', 'output_tokens'],
  };
  for (const [fn, fields] of Object.entries(detail)) {
    const body = fnBody(js, fn);
    for (const field of fields) {
      assert.ok(body.includes(`fmtInt(r.${field})`), `${fn} must print ${field} exactly`);
      assert.ok(!body.includes(`fmtTokens(r.${field})`), `${fn} must not abbreviate ${field}`);
    }
  }

  const drill = js.slice(js.indexOf('const DRILL_COLUMNS'), js.indexOf('function csvCell'));
  for (const field of ['input_tokens', 'cache_read_tokens', 'output_tokens', 'total_tokens']) {
    assert.ok(drill.includes(`fmtInt(r.${field})`), `drill column ${field} must be exact`);
    assert.ok(!drill.includes(`fmtTokens(r.${field})`), `drill column ${field} must not abbreviate`);
  }
  assert.ok(!drill.includes('fmtTokens'), 'no drill column may abbreviate a token count');

  const summary = js.slice(js.indexOf("$('drill-summary').textContent"), js.indexOf("$('drill-more')"));
  assert.ok(summary.includes('fmtInt(agg.total_tokens)'), 'the summary above an exact table must be exact too');
});

test('CSV export keeps raw numbers, so a formatted table cannot leak into the file', () => {
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');
  const build = new Function('srcLabel', `${fnBody(js, 'csvCell')}\n${fnBody(js, 'drillCsv')}\nreturn drillCsv;`);
  const csv = build((id) => id)([{
    ts_utc: '2026-11-28T00:00:00.000Z', source: 'workbuddy', model_display: 'Fixture', session_id: 's1',
    input_tokens: 12345, cache_read_tokens: 0, output_tokens: 2345, total_tokens: 14690,
    ttft_ms: 800, duration_ms: 4000, output_tps: 1.2, credits: null, credit_unit: null,
    status: 'completed', stop_reason: 'end_turn',
  }]);
  assert.ok(csv.includes(',12345,0,2345,14690,'), 'token columns must stay machine-readable');
  assert.ok(!csv.includes('万') && !csv.includes('亿'), 'display shorthand must never reach the CSV');
  assert.ok(!csv.includes('12,345'), 'CSV must not inherit the display grouping');
});
