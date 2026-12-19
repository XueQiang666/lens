// lens dashboard renderer: zero-dependency vanilla JS + inline SVG charts.
// Talks only to the local serve process (/api/*, /snapshot, /events SSE).
// All dynamic strings go through esc(); only numbers, model names and ids
// are rendered — never message bodies.

// Display-only: the actual data plane is the preload IPC bridge.
let bridgeLabel = 'IPC 桥';
const $ = (id) => document.getElementById(id);

const state = {
  view: 'overview',
  // Merged views keep their sub-face here so a restart lands on the same tab.
  timeTab: 'trend',
  distDim: 'source',
  qualityTab: 'status',
  gran: 'daily',
  metric: 'requests',
  filters: { range: '7d', source: '', model: '', project: '', status: '', quality: '' },
  mmMetric: 'total_tokens',
  matrixData: null,
  credits: null,
  creditsSeq: 0,
  creditUnit: '',
  creditSession: '',
  activitySnapshot: null,
  projectArchiveKey: '',
  recapData: null,
  todoFilters: { status: '', source: '', project: '' },
  todoAuditKey: '',
  restorePreview: null,
  restorePreviewToken: '',
  restoreSafetyPath: '',
  restoreCompleted: false,
  drill: null,
  alertsMuted: false,
  alertsNav: 0,
  lastReport: null,
  streamEvents: [],
  streamKeys: new Set(),
  refreshTimer: null,
  autoRefresh: { enabled: true, intervalMs: 5000 },
  viewSummary: '',
  recentFromDb: [],
  ovMetric: 'requests',
  rMetric: 'requests',
  filterTimer: null,
  recentTimer: null,
  enterTimer: null,
  lastStreamTop: null,
  tickToken: null,
  tickSkips: 0,
  dimSig: { source: null, model: null, project: null },
  // Selected cell per heat grid, keyed by grid id: three grids share one
  // keyboard contract, so they cannot share one selection slot.
  heatSel: {},
  colExpanded: new Set(),
  colPending: new Set(),
};

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

// ---------- global notices ----------
// Failed actions used to be written into #filter-note, which is hidden on the
// collector, settings and live views — a failure looked like a success. This
// host sits outside the filter bar: errors persist until dismissed, info
// confirms an action and clears itself.
const NOTICE_LIMIT = 4;
const noticeTimers = new Map();
let noticeSeq = 0;
let loadErrorNoticeId = null;

function dismissNotice(id) {
  const el = document.getElementById(id);
  const timer = noticeTimers.get(id);
  if (timer) clearTimeout(timer);
  noticeTimers.delete(id);
  if (!el || el.classList.contains('leaving')) return;
  el.classList.add('leaving');
  setTimeout(() => el.remove(), 180);
}

function scheduleDismiss(id, timeout) {
  const timer = noticeTimers.get(id);
  if (timer) clearTimeout(timer);
  if (timeout > 0) noticeTimers.set(id, setTimeout(() => dismissNotice(id), timeout));
  else noticeTimers.delete(id);
}

function notify(message, { level = 'info', timeout = 6000 } = {}) {
  const host = $('notices');
  const text = String(message ?? '').trim();
  if (!host || !text) return null;
  // A broken switch clicked twice must refresh the same line, not stack twins.
  for (const existing of host.querySelectorAll('.notice')) {
    if (existing.dataset.level === level && existing.querySelector('.notice-text')?.textContent === text) {
      scheduleDismiss(existing.id, level === 'error' ? 0 : timeout);
      return existing.id;
    }
  }
  const id = `notice-${++noticeSeq}`;
  const el = document.createElement('div');
  el.id = id;
  el.className = `notice ${level}`;
  el.dataset.level = level;
  const body = document.createElement('div');
  body.className = 'notice-text';
  body.textContent = text;
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'notice-close';
  close.setAttribute('aria-label', '关闭提示');
  close.textContent = '×';
  close.addEventListener('click', () => dismissNotice(id));
  el.append(body, close);
  host.append(el);
  // Errors are a contract ("stay until dismissed"): only info lines are
  // evicted when the stack grows, and never the one just added — otherwise a
  // stack full of errors would immediately eat the new confirmation.
  const items = [...host.querySelectorAll('.notice')];
  const infos = items.filter((item) => item.dataset.level !== 'error');
  const excess = items.length - NOTICE_LIMIT;
  const evictable = infos.slice(0, Math.max(0, infos.length - 1));
  for (const old of evictable.slice(0, Math.max(0, excess))) dismissNotice(old.id);
  scheduleDismiss(id, level === 'error' ? 0 : timeout);
  return id;
}

// Two shapes for the same quantity, deliberately not one formatter:
//   readings — hero, cards, chart axes, heatmap cells, the project matrix —
//   use 万/亿 so a glance reads at a distance (this function);
//   records — any table row that can be audited against the CSV — use fmtInt.
// Mixing them (a 1.2万 cell next to a 12,345 export) is the bug this split fixes.
function fmtTokens(n) {
  const num = Number(n) || 0;
  const abs = Math.abs(num);
  if (abs >= 1e8) return `${(num / 1e8).toFixed(2)}亿`;
  if (abs >= 1e4) {
    // One decimal can round 99,999,999 up to 10000.0万. That value is one 亿,
    // so the carry has to be promoted before it prints.
    if (Math.abs(Number((num / 1e4).toFixed(1))) >= 1e4) return `${(num / 1e8).toFixed(2)}亿`;
    return `${(num / 1e4).toFixed(1)}万`;
  }
  return fmtInt(num);
}

function fmtInt(n) {
  return String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function fmtCreditValue(value, byUnit = {}) {
  const parts = Object.entries(byUnit ?? {});
  if (parts.length) return parts.map(([unit, amount]) => `${unit} ${Number(amount).toLocaleString('en-US', { maximumFractionDigits: 4 })}`).join(' · ');
  if (value === null || value === undefined) return '—';
  const amount = Number(value);
  return Number.isFinite(amount) ? amount.toLocaleString('en-US', { maximumFractionDigits: 4 }) : String(value);
}

function fmtCredits(row) {
  const units = row?.credits_by_unit ?? (row?.credit_unit && row?.credits != null ? { [row.credit_unit]: row.credits } : {});
  return esc(fmtCreditValue(row?.credits, units));
}

function sumCreditUnits(rows) {
  const byUnit = new Map();
  for (const row of rows ?? []) {
    for (const [unit, amount] of Object.entries(row?.credits_by_unit ?? {})) byUnit.set(unit, (byUnit.get(unit) ?? 0) + Number(amount || 0));
  }
  const creditsByUnit = Object.fromEntries(byUnit);
  const units = [...byUnit.keys()];
  return { credits: units.length > 1 ? null : units.reduce((sum, unit) => sum + byUnit.get(unit), 0), credits_by_unit: creditsByUnit };
}

function fmtMoney(n, currency = 'CNY') {
  if (n === null || n === undefined) return '—';
  const value = Number(n);
  if (!Number.isFinite(value)) return '—';
  const symbol = currency === 'CNY' ? '¥' : currency === 'USD' ? '$' : '';
  const digits = Math.abs(value) >= 100 ? 0 : 2;
  return `${symbol}${value.toFixed(digits).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`;
}

function priceTag(confidence) {
  if (confidence === 'official') return '<span class="tag rec">官方</span>';
  if (confidence === 'assumed') return '<span class="tag est">假设</span>';
  return '';
}

// D64: null means the row carries no peak rule at all, so the question does not
// apply — rendering "已覆盖" there would claim a check that never ran.
function fmtCalendar(covered) {
  if (covered === null || covered === undefined) return '—';
  return covered ? '<span class="tag rec">已覆盖</span>' : '<span class="tag est">未覆盖（估）</span>';
}

function fmtMs(n) {
  if (n === null || n === undefined) return '—';
  return n >= 1000 ? `${(n / 1000).toFixed(1)}s` : `${Math.round(n)}ms`;
}

function fmtDuration(n) {
  if (n === null || n === undefined) return '未记录';
  return fmtMs(n);
}

function fmtDev(n) {
  if (n === null || n === undefined) return '未知';
  return pct(n);
}

function fmtFactor(n) {
  if (n === null || n === undefined) return '<span class="tag est">1 · 无样本</span>';
  return Number(n).toFixed(3);
}

function fmtTps(n) {
  if (n === null || n === undefined) return '—';
  return `${Number(n).toFixed(1)}`;
}

function fmtBytes(n) {
  const num = Number(n) || 0;
  if (num >= 1048576) return `${(num / 1048576).toFixed(1)}MB`;
  if (num >= 1024) return `${(num / 1024).toFixed(1)}KB`;
  return `${Math.round(num)}B`;
}

function fmtAgo(iso) {
  if (!iso) return '从未';
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}秒前`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}分钟前`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}小时前`;
  return `${Math.floor(h / 24)}天前`;
}

function pct(n) {
  if (n === null || n === undefined) return '—';
  return `${(Number(n) * 100).toFixed(1)}%`;
}

// Period-over-period delta for KPI cards. Deliberately neutral in color: for
// usage metrics "more" is not "better", so only direction and size are shown.
function cardDelta(cur, prev) {
  if (cur === null || cur === undefined || prev === null || prev === undefined) return '';
  const c = Number(cur);
  const p = Number(prev);
  if (!Number.isFinite(c) || !Number.isFinite(p)) return '';
  if (p === 0) return c === 0 ? '' : '较上期 新增';
  if (c === p) return '较上期 持平';
  const change = ((c - p) / p) * 100;
  return `较上期 ${change > 0 ? '▲' : '▼'} ${Math.abs(change).toFixed(1)}%`;
}

function fmtTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  const p = (x) => String(x).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function qualityTag(q) {
  if (q === 'estimated') return '<span class="tag est">估</span>';
  if (q === 'recorded') return '<span class="tag rec">真</span>';
  if (q === 'mixed') return '<span class="tag est">混</span>';
  return '';
}

function timingTag(q) {
  if (q === 'approx') return '<span class="tag approx">近似</span>';
  return '';
}

const SOURCE_LABELS = { workbuddy: 'WorkBuddy', 'workbuddy-intl': 'WorkBuddy 国际版', qoder: 'Qoder CN', 'qoder-credits': 'Qoder CN 轮次积分', 'qoder-desktop': 'Qoder Desktop', codebuddy: 'CodeBuddy', dsh: 'DSH', raccoon: '小浣熊', minimax: 'MiniMax Code', codearts: '华为码道', miaoshou: '美团妙手', doubaowork: '豆包工作 · 转录粗估', stepcode: 'Step Code', codex: 'Codex', 'claude-code': 'Claude Code', pi: 'Pi', 'pi-desktop': 'Pi Desktop' };
const STATUS_LABELS = { completed: '完成', error: '失败', interrupt: '中断', cancelled: '取消', manualStop: '手动停止', unknown: '未知' };
function statusLabel(id) {
  return STATUS_LABELS[id] ?? id;
}
function srcLabel(id) {
  return SOURCE_LABELS[id] ?? id;
}

function activityTag() {
  return '<span class="tag est">活动粗估</span>';
}

function requestCountCell(row) {
  return row.activity_only ? '<span class="tag est">活动</span>' : fmtInt(row.requests);
}

function sessionActivityTag(row) {
  return row.activity_only ? activityTag() : '';
}

function mixedActivityTag(row) {
  return row.activity_sessions > 0 ? '<span class="tag est">含活动粗估</span>' : '';
}

function sourceTag(r) {
  if (r.activity_only) return activityTag();
  if (r.estimated_ratio === null || r.estimated_ratio === undefined) return '<span class="tag approx">未知</span>';
  return r.estimated_ratio > 0 ? '<span class="tag est">含估算</span>' : '<span class="tag rec">真实</span>';
}

async function api(path, options) {
  const res = await window.lens.api(path, options);
  if (!res?.ok) {
    // Keep the status on the error. "The page will not load" has two very
    // different causes — the collector is not running, or it is running with a
    // build that predates a report the page asks for — and the notice has to
    // tell them apart instead of always blaming a stopped serve.
    const error = new Error(res?.error ?? `HTTP ${res?.status}`);
    error.status = Number(res?.status) || 0;
    throw error;
  }
  return res.json;
}

// Two shapes of "the page cannot load", which used to share one line:
//   status 0   — nothing is listening on the port, so serve is not running;
//   400 + unknown_report_kind — serve is up but its build is older than the
//   renderer, so a report kind the page asks for does not exist yet.
// The second one looks like the first in the UI unless the text says so, and
// the fix is different: start the collector vs restart the collector.
function describeLoadFailure(err) {
  const status = Number(err?.status) || 0;
  const detail = String(err?.message ?? err);
  if (status === 400 && detail.includes('unknown_report_kind')) {
    return `加载失败：${detail}（后台服务还是旧版本，不认识这个报表；请点「重启后台服务」）`;
  }
  if (status === 400) return `加载失败：${detail}（请求被后台服务拒绝）`;
  if (status === 401 || status === 403) return `加载失败：${detail}（后台服务凭据失效，请重启后台服务）`;
  if (status === 0) return `加载失败：${detail}（请确认 serve 已启动）`;
  return `加载失败：${detail}（HTTP ${status}）`;
}

function filterQuery(extra = {}) {
  const f = state.filters;
  const params = new URLSearchParams();
  if (f.range === 'custom') {
    if (f.since) params.set('since', f.since);
    if (f.until) params.set('until', f.until);
  } else {
    params.set('range', f.range);
  }
  if (f.source) params.set('source', f.source);
  if (f.model) params.set('model', f.model);
  if (f.project) params.set('project', f.project);
  if (f.status) params.set('status', f.status);
  if (f.quality) params.set('quality', f.quality);
  for (const [k, v] of Object.entries(extra)) params.set(k, v);
  return params.toString();
}

function rangeLabel() {
  const f = state.filters;
  if (f.range === 'custom') return `${f.since || '…'} ~ ${f.until || '…'}`;
  return { today: '今天', '7d': '近 7 天', '30d': '近 30 天', all: '全部' }[f.range] || f.range;
}

// ---------- charts (ECharts, vendored locally) ----------

// One theme object keeps every chart visually consistent; the series palette
// walks the spectral hues (lens = a lens splits light), amber is the instrument
// accent shared with the UI chrome.
const CHART_THEME = {
  text: '#e9edf6',
  muted: '#8b93a7',
  grid: 'rgba(150,165,200,0.08)',
  axis: 'rgba(150,165,200,0.20)',
  accent: '#f2b558',
  cyanBright: '#9defff',
  input: '#6fd6ff',
  output: '#63d3a6',
  est: '#b18cff',
  warn: '#f28b82',
  dataFont: 'JetBrains Mono, Cascadia Mono, Consolas, monospace',
  series: ['#6fd6ff', '#f2b558', '#63d3a6', '#b18cff', '#f28b82', '#7ee0d2', '#d9a9ff'],
  tooltipBg: '#131a2e',
  tooltipBorder: 'rgba(150,165,200,0.26)',
  tooltipShadow: 'rgba(0,0,0,0.5)',
  axisPointer: 'rgba(111,214,255,0.07)',
  barTop: 'rgba(111,214,255,0.95)',
  barBottom: 'rgba(111,214,255,0.18)',
  inputGlow: 'rgba(111,214,255,0.25)',
  outputGlow: 'rgba(99,211,166,0.25)',
  estGlow: 'rgba(177,140,255,0.25)',
  spectrumRgb: [[177, 140, 255], [111, 214, 255], [99, 211, 166], [255, 217, 122]],
};

function parseRgb(color) {
  if (!color) return null;
  if (color[0] === '#') {
    const raw = color.slice(1);
    const hex = raw.length === 3 ? raw.split('').map((c) => c + c).join('') : raw.slice(0, 6);
    const n = Number.parseInt(hex, 16);
    return Number.isFinite(n) ? [(n >> 16) & 255, (n >> 8) & 255, n & 255] : null;
  }
  const match = color.match(/rgba?\(([^)]+)\)/i);
  if (!match) return null;
  const parts = match[1].split(',').map((v) => Number.parseFloat(v));
  return parts.length >= 3 ? parts.slice(0, 3).map(Math.round) : null;
}

function withAlpha(color, alpha) {
  const rgb = parseRgb(color) || [111, 214, 255];
  return `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${alpha})`;
}

function cssColor(name, fallback) {
  const value = getComputedStyle(document.body).getPropertyValue(name).trim();
  return value || fallback;
}

// CSS 变量是主题的唯一来源；切换主题时重读一次，再重绘当前视图的图表。
function refreshChartTheme() {
  CHART_THEME.text = cssColor('--text', CHART_THEME.text);
  CHART_THEME.muted = cssColor('--muted', CHART_THEME.muted);
  CHART_THEME.grid = cssColor('--line', CHART_THEME.grid);
  CHART_THEME.axis = cssColor('--line-strong', CHART_THEME.axis);
  CHART_THEME.accent = cssColor('--accent', CHART_THEME.accent);
  CHART_THEME.cyanBright = cssColor('--cyan-bright', CHART_THEME.cyanBright);
  CHART_THEME.input = cssColor('--cyan', CHART_THEME.input);
  CHART_THEME.output = cssColor('--green', CHART_THEME.output);
  CHART_THEME.est = cssColor('--est', CHART_THEME.est);
  CHART_THEME.warn = cssColor('--warn', CHART_THEME.warn);
  CHART_THEME.tooltipBg = cssColor('--panel-2', CHART_THEME.tooltipBg);
  CHART_THEME.tooltipBorder = cssColor('--line-strong', CHART_THEME.tooltipBorder);
  CHART_THEME.series = [
    cssColor('--cyan', '#6fd6ff'),
    cssColor('--accent', '#f2b558'),
    cssColor('--green', '#63d3a6'),
    cssColor('--violet', '#b18cff'),
    cssColor('--warn', '#f28b82'),
    cssColor('--cyan-bright', '#9defff'),
    cssColor('--violet-2', '#d9a9ff'),
  ];
  const spectrum = ['--spec-a', '--spec-b', '--spec-c', '--spec-d']
    .map((name) => parseRgb(cssColor(name, '')))
    .filter(Boolean);
  if (spectrum.length === 4) CHART_THEME.spectrumRgb = spectrum;
  CHART_THEME.axisPointer = withAlpha(CHART_THEME.input, 0.07);
  CHART_THEME.barTop = withAlpha(CHART_THEME.input, 0.95);
  CHART_THEME.barBottom = withAlpha(CHART_THEME.input, 0.18);
  CHART_THEME.inputGlow = withAlpha(CHART_THEME.input, 0.25);
  CHART_THEME.outputGlow = withAlpha(CHART_THEME.output, 0.25);
  CHART_THEME.estGlow = withAlpha(CHART_THEME.est, 0.25);
  CHART_THEME.tooltipShadow = document.body.getAttribute('data-theme') === 'blueprint'
    ? 'rgba(28,52,88,0.16)'
    : 'rgba(0,0,0,0.5)';
}

const chartInstances = new Map();

function resizeChart(el) {
  const chart = chartInstances.get(el);
  if (!chart) return;
  const { clientWidth: width, clientHeight: height } = el;
  if (width > 0 && height > 0 && (chart.getWidth() !== width || chart.getHeight() !== height)) {
    chart.resize({ width, height });
  }
}

function chartOf(el) {
  if (typeof echarts === 'undefined') return null;
  let chart = chartInstances.get(el);
  if (!chart) {
    // zrender treats leftover markup inside the host as an existing layer and
    // then never creates its <canvas> (charts silently render nothing). Always
    // hand it an empty host.
    el.innerHTML = '';
    chart = echarts.init(el, null, { renderer: 'canvas' });
    // One click listener per instance; each renderer assigns chart.__onItem to
    // opt into drill-down (or null to stay inert).
    chart.on('click', (params) => {
      const cb = chart.__onItem;
      if (cb) cb(params);
    });
    chartInstances.set(el, chart);
  }
  resizeChart(el);
  return chart;
}

// Resize every live chart when the window changes; ECharts needs an explicit
// nudge because the canvas is created at a fixed pixel size. The calendar grid
// also switches between six months and three at a width breakpoint, and CSS
// cannot repaint a DOM grid by itself.
let calendarResizeTimer = null;
window.addEventListener('resize', () => {
  for (const el of chartInstances.keys()) resizeChart(el);
  if (!calendarRepaint) return;
  clearTimeout(calendarResizeTimer);
  calendarResizeTimer = setTimeout(() => {
    if (calendarRepaint) renderCalendarGrid(calendarRepaint.data, calendarRepaint.options);
  }, 150);
});

function baseTooltip() {
  return {
    trigger: 'axis',
    axisPointer: { type: 'shadow', shadowStyle: { color: CHART_THEME.axisPointer } },
    backgroundColor: CHART_THEME.tooltipBg,
    borderColor: CHART_THEME.tooltipBorder,
    borderRadius: 8,
    textStyle: { color: CHART_THEME.text, fontSize: 12, fontFamily: CHART_THEME.dataFont },
    extraCssText: `box-shadow: 0 10px 28px ${String(CHART_THEME.tooltipShadow)};`,
  };
}

function baseGrid() {
  return { left: 52, right: 18, top: 24, bottom: 30, containLabel: false };
}

function axisCommon() {
  return {
    axisLine: { lineStyle: { color: CHART_THEME.axis } },
    axisTick: { show: false },
    axisLabel: { color: CHART_THEME.muted, fontSize: 11, fontFamily: CHART_THEME.dataFont },
    splitLine: { lineStyle: { color: CHART_THEME.grid } },
  };
}

function showEmpty(el, text = '暂无数据') {
  // Drop the instance entirely: leaving a disposed/empty zrender dom behind is
  // exactly the state that later makes a fresh init skip canvas creation.
  const chart = chartInstances.get(el);
  if (chart) {
    chart.dispose();
    chartInstances.delete(el);
  }
  el.innerHTML = `<div class="empty">${esc(text)}</div>`;
}

// The prism walk follows the active theme's four spectrum stops.
function spectrumColor(t) {
  const stops = CHART_THEME.spectrumRgb;
  const clamped = Math.min(1, Math.max(0, t));
  const pos = clamped * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(pos));
  const f = pos - i;
  const mix = stops[i].map((c, j) => Math.round(c + (stops[i + 1][j] - c) * f));
  return { css: `rgb(${mix[0]},${mix[1]},${mix[2]})`, glow: `rgba(${mix[0]},${mix[1]},${mix[2]},0.4)` };
}

// Charts are not the only source of their information (every one has a table
// beside it), but a screen reader still needs a one-line summary instead of an
// unlabelled canvas.
function setChartLabel(el, name, rows, value, fmt = fmtInt, label = null) {
  const values = rows.map((row) => Number(value(row)) || 0);
  const total = values.reduce((a, b) => a + b, 0);
  let peak = -1;
  for (let i = 0; i < values.length; i++) if (peak < 0 || values[i] > values[peak]) peak = i;
  const peakText = peak >= 0 && label ? `，最高 ${label(rows[peak])} ${fmt(values[peak])}` : '';
  el.setAttribute('role', 'img');
  el.setAttribute('aria-label', `${name}：${rows.length} 项，合计 ${fmt(total)}${peakText}`);
}

function renderBarChart(el, rows, { label, value, fmt = fmtInt, seriesName = '', spectrum = false, onItem = null }) {
  if (!rows.length) return showEmpty(el);
  const chart = chartOf(el);
  if (!chart) return;
  setChartLabel(el, seriesName ? `${seriesName}趋势` : '趋势图', rows, value, fmt, label);
  chart.__onItem = onItem ? (params) => onItem(rows[params.dataIndex], params) : null;
  // Merge updates: notMerge would replay entry animations and dismiss open
  // tooltips on every auto-refresh tick.
  chart.setOption({
    animationDuration: 420,
    animationDurationUpdate: 320,
    animationEasingUpdate: 'quarticOut',
    animationEasing: 'quarticOut',
    grid: baseGrid(),
    tooltip: {
      ...baseTooltip(),
      valueFormatter: (v) => fmt(v),
    },
    xAxis: {
      type: 'category',
      data: rows.map((r) => String(label(r))),
      ...axisCommon(),
      splitLine: { show: false },
      axisLabel: {
        color: CHART_THEME.muted,
        fontSize: 10,
        fontFamily: CHART_THEME.dataFont,
        formatter: (v) => (String(v).length > 12 ? `${String(v).slice(0, 11)}…` : v),
      },
    },
    yAxis: { type: 'value', ...axisCommon(), axisLabel: { color: CHART_THEME.muted, fontSize: 10, fontFamily: CHART_THEME.dataFont, formatter: (v) => fmt(v) } },
    series: [
      {
        name: seriesName,
        type: 'bar',
        data: rows.map((r, i) => {
          const v = Number(value(r)) || 0;
          if (!spectrum) return v;
          const c = spectrumColor(rows.length > 1 ? i / (rows.length - 1) : 0.5);
          return { value: v, itemStyle: { color: c.css, shadowBlur: 8, shadowColor: c.glow, shadowOffsetY: 2 } };
        }),
        barMaxWidth: 24,
        itemStyle: {
          borderRadius: [4, 4, 0, 0],
          color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
            { offset: 0, color: CHART_THEME.barTop },
            { offset: 1, color: CHART_THEME.barBottom },
          ]),
          shadowBlur: 9,
          shadowColor: withAlpha(CHART_THEME.input, 0.30),
          shadowOffsetY: 2,
        },
        emphasis: { itemStyle: { color: CHART_THEME.cyanBright } },
      },
    ],
  });
}

function renderStackedChart(el, rows, { label, a, b, fmt = fmtTokens, seriesName = '输入 / 输出' }) {
  if (!rows.length) return showEmpty(el);
  const chart = chartOf(el);
  if (!chart) return;
  setChartLabel(el, `${seriesName}堆叠图`, rows, (r) => (Number(a(r)) || 0) + (Number(b(r)) || 0), fmt, label);
  chart.setOption({
    animationDuration: 420,
    animationDurationUpdate: 320,
    animationEasingUpdate: 'quarticOut',
    animationEasing: 'quarticOut',
    grid: { ...baseGrid(), bottom: 46 },
    tooltip: { ...baseTooltip(), valueFormatter: (v) => fmt(v) },
    legend: {
      top: 0,
      right: 0,
      itemWidth: 10,
      itemHeight: 10,
      icon: 'roundRect',
      textStyle: { color: CHART_THEME.muted, fontSize: 11 },
      data: ['输入', '输出'],
    },
    xAxis: {
      type: 'category',
      data: rows.map((r) => String(label(r))),
      ...axisCommon(),
      splitLine: { show: false },
      axisLabel: {
        color: CHART_THEME.muted,
        fontSize: 10,
        fontFamily: CHART_THEME.dataFont,
        interval: 0,
        rotate: rows.length > 6 ? 24 : 0,
        formatter: (v) => (String(v).length > 14 ? `${String(v).slice(0, 13)}…` : v),
      },
    },
    yAxis: { type: 'value', ...axisCommon(), axisLabel: { color: CHART_THEME.muted, fontSize: 10, fontFamily: CHART_THEME.dataFont, formatter: (v) => fmt(v) } },
    series: [
      { name: '输入', type: 'bar', stack: 'tok', data: rows.map((r) => Number(a(r)) || 0), barMaxWidth: 30, itemStyle: { color: CHART_THEME.input, borderRadius: [0, 0, 0, 0], shadowBlur: 7, shadowColor: CHART_THEME.inputGlow } },
      { name: '输出', type: 'bar', stack: 'tok', data: rows.map((r) => Number(b(r)) || 0), barMaxWidth: 30, itemStyle: { color: CHART_THEME.output, borderRadius: [4, 4, 0, 0], shadowBlur: 7, shadowColor: CHART_THEME.outputGlow } },
    ],
  });
}

function renderHBarChart(el, rows, { label, value, fmt = fmtInt, onItem = null, seriesName = '排名' }) {
  if (!rows.length) return showEmpty(el);
  const chart = chartOf(el);
  if (!chart) return;
  setChartLabel(el, `${seriesName}条形图`, rows, value, fmt, label);
  const ordered = [...rows].slice().reverse();
  // HBar renders bottom-up: dataIndex indexes `ordered`, not `rows`.
  chart.__onItem = onItem ? (params) => onItem(ordered[params.dataIndex], params) : null;
  chart.setOption({
    animationDuration: 420,
    animationDurationUpdate: 320,
    animationEasingUpdate: 'quarticOut',
    grid: { left: 8, right: 56, top: 10, bottom: 10, containLabel: true },
    tooltip: { ...baseTooltip(), axisPointer: { type: 'shadow' }, valueFormatter: (v) => fmt(v) },
    xAxis: { type: 'value', ...axisCommon(), axisLabel: { color: CHART_THEME.muted, fontSize: 10, fontFamily: CHART_THEME.dataFont, formatter: (v) => fmt(v) } },
    yAxis: { type: 'category', data: ordered.map((r) => String(label(r))), ...axisCommon(), splitLine: { show: false } },
    series: [
      {
        type: 'bar',
        data: ordered.map((r, i) => ({
          value: Number(value(r)) || 0,
          itemStyle: { color: CHART_THEME.series[(ordered.length - 1 - i) % CHART_THEME.series.length], borderRadius: [0, 4, 4, 0] },
        })),
        barMaxWidth: 18,
        label: { show: true, position: 'right', color: CHART_THEME.muted, fontSize: 10, formatter: (p) => fmt(p.value) },
      },
    ],
  });
}


// ---------- tables ----------

function table(el, columns, rows, { onRowClick = null, emptyText = '暂无数据', label = '' } = {}) {
  if (!rows.length) {
    const emptyHtml = `<div class="empty">${esc(emptyText)}</div>`;
    if (el._html === emptyHtml) return;
    el._html = emptyHtml;
    el.innerHTML = emptyHtml;
    return;
  }
  // Readable name without touching 30 call sites: the table sits under a panel
  // title that already names it ("按编辑器（来源）", "告警历史", …). An explicit
  // label still wins when a panel holds more than one table.
  const panelTitle = el.closest('.panel')?.querySelector('.panel-title')?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  const name = label || panelTitle || '数据表';
  const aria = name ? ` aria-label="${esc(name)}"` : '';
  let html = `<table${aria}><thead><tr>`;
  for (const col of columns) html += `<th scope="col">${esc(col.title)}</th>`;
  html += '</tr></thead><tbody>';
  rows.forEach((row, i) => {
    // A clickable row is a control: it must be reachable by Tab and answer
    // Enter/Space exactly like a click (the mouse path stays unchanged).
    const attrs = onRowClick ? ' class="clickable" tabindex="0" role="link"' : '';
    html += `<tr${attrs} data-idx="${i}">`;
    for (const col of columns) html += `<td>${col.render(row)}</td>`;
    html += '</tr>';
  });
  html += '</tbody></table>';
  // Auto-refresh repaints identical rows every tick; rebuilding then would drop
  // hover, selection and the horizontal scroll position under the user's cursor.
  if (el._html === html) return;
  el._html = html;
  const scrollLeft = el.scrollLeft;
  const scrollTop = el.scrollTop;
  el.innerHTML = html;
  el.scrollLeft = scrollLeft;
  el.scrollTop = scrollTop;
  if (onRowClick) {
    el.querySelectorAll('tr.clickable').forEach((tr) => {
      const open = () => onRowClick(rows[Number(tr.dataset.idx)]);
      tr.addEventListener('click', open);
      tr.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        open();
      });
    });
  }
}// ---------- metric cards (instrument tiles with count-up) ----------

const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
// Previous raw values per card key: a refresh animates only the numbers that
// actually changed, instead of replaying every card on each 5s auto-refresh.
const cardRaws = new Map();

function setCardValue(vEl, key, raw, fmt) {
  const prev = cardRaws.get(key);
  cardRaws.set(key, raw);
  const canAnimate = typeof raw === 'number' && typeof prev === 'number' && prev !== raw && !reduceMotion;
  if (vEl._raf) cancelAnimationFrame(vEl._raf);
  if (!canAnimate) {
    vEl.textContent = fmt(raw);
    return;
  }
  const from = prev;
  const t0 = performance.now();
  const dur = 480;
  const tick = (t) => {
    const p = Math.min(1, (t - t0) / dur);
    const eased = 1 - Math.pow(1 - p, 4);
    vEl.textContent = fmt(from + (raw - from) * eased);
    if (p < 1) vEl._raf = requestAnimationFrame(tick);
  };
  vEl._raf = requestAnimationFrame(tick);
}

// Cards are built with DOM APIs + textContent (no HTML interpolation): the
// labels and sub-lines are static app strings, values go through formatters.
function renderCards(host, cards, { tokenMode = false } = {}) {
  const frag = document.createDocumentFragment();
  for (const c of cards) {
    const el = document.createElement('div');
    el.className = 'card' + (tokenMode ? ' token-card' : '') + (c.cls ? ' ' + c.cls : '');
    const k = document.createElement('div');
    k.className = 'k';
    k.textContent = c.k;
    const v = document.createElement('div');
    v.className = 'v';
    const s = document.createElement('div');
    s.className = 's';
    s.textContent = c.s;
    el.append(k, v);
    if (c.unit) {
      const unit = document.createElement('div');
      unit.className = 'unit';
      unit.textContent = c.unit;
      el.append(unit);
    }
    el.append(s);
    if (c.d) {
      const d = document.createElement('div');
      d.className = 'd';
      d.textContent = c.d;
      el.append(d);
    }
    setCardValue(v, host.id + '|' + c.k, c.raw, c.fmt);
    frag.appendChild(el);
  }
  host.replaceChildren(frag);
}

// ---------- hero readout (spectrometer: big number + trend + prism gauge) ----------

const SVG_NS = 'http://www.w3.org/2000/svg';

// Sparkline of total tokens, drawn from the same rows the matching time chart
// uses. Pure DOM + numeric attributes: no string interpolation of row data.
function renderSparkline(svg, rows, maxPoints = 14) {
  svg.replaceChildren();
  const vals = rows.slice(-maxPoints).map((r) => Number(r.total_tokens) || 0);
  while (vals.length < 2) vals.unshift(0);
  const max = Math.max(...vals, 1);
  const W = 260; const H = 64; const pad = 4;
  const pts = vals.map((v, i) => [
    pad + (i / (vals.length - 1)) * (W - pad * 2),
    H - pad - (v / max) * (H - pad * 2 - 6),
  ]);
  const line = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`).join(' ');
  const lastX = pts[pts.length - 1][0].toFixed(1);
  const firstX = pts[0][0].toFixed(1);
  const area = document.createElementNS(SVG_NS, 'path');
  area.setAttribute('d', `${line} L${lastX} ${H - 1} L${firstX} ${H - 1} Z`);
  area.setAttribute('fill', 'url(#spark-fill)');
  const stroke = document.createElementNS(SVG_NS, 'path');
  stroke.setAttribute('d', line);
  stroke.setAttribute('fill', 'none');
  stroke.setAttribute('stroke', 'url(#spec)');
  stroke.setAttribute('stroke-width', '2');
  stroke.setAttribute('stroke-linejoin', 'round');
  stroke.setAttribute('stroke-linecap', 'round');
  const [ex, ey] = pts[pts.length - 1];
  const halo = document.createElementNS(SVG_NS, 'circle');
  halo.setAttribute('cx', ex.toFixed(1)); halo.setAttribute('cy', ey.toFixed(1));
  halo.setAttribute('r', '6'); halo.setAttribute('fill', withAlpha(CHART_THEME.accent, 0.22));
  const dot = document.createElementNS(SVG_NS, 'circle');
  dot.setAttribute('cx', ex.toFixed(1)); dot.setAttribute('cy', ey.toFixed(1));
  dot.setAttribute('r', '2.6'); dot.setAttribute('fill', CHART_THEME.accent);
  svg.append(area, stroke, halo, dot);
}

function renderHero({ totalTokens, inputTokens, outputTokens, hasCache, cacheHitRate, estRatio, dailyRows, trendRows, trendByHour }) {
  setCardValue($('ov-hero-value'), 'ov-hero|total', totalTokens, fmtTokens);
  const trendWindow = trendByHour ? '24 小时' : dailyRows.length + ' 天';
  $('ov-hero-sub').textContent = `${rangeLabel()} · ${trendWindow} · 估算占比 ${pct(estRatio)}`;
  $('ov-hero-trend-label').textContent = trendByHour ? 'Token Trend · 分时用量' : 'Token Trend · 每日总量';
  renderSparkline($('ov-hero-spark'), trendRows, trendByHour ? 24 : 14);
  const gauge = $('ov-hero-gauge');
  gauge.replaceChildren();
  const tot = inputTokens + outputTokens;
  const segIn = document.createElement('div');
  segIn.className = 'gauge-seg in';
  segIn.style.width = (tot ? (inputTokens / tot) * 100 : 0).toFixed(2) + '%';
  const segOut = document.createElement('div');
  segOut.className = 'gauge-seg out';
  segOut.style.width = (tot ? (outputTokens / tot) * 100 : 0).toFixed(2) + '%';
  gauge.append(segIn, segOut);
  const legend = $('ov-hero-legend');
  legend.replaceChildren();
  const items = [
    ['in', `输入 ${tot ? pct(inputTokens / tot) : '—'}`],
    ['out', `输出 ${tot ? pct(outputTokens / tot) : '—'}`],
  ];
  if (hasCache) items.push(['cache', `缓存命中 ${pct(cacheHitRate)}`]);
  for (const [cls, text] of items) {
    const span = document.createElement('span');
    span.className = 'li ' + cls;
    span.textContent = text;
    legend.appendChild(span);
  }
}

// ---------- views ----------

async function loadDimensions() {
  try {
    const dims = await api('/api/dimensions');
    // Rebuilding a <select> closes its open popup, so only touch the DOM when
    // the option list actually changed — and never while the user is inside it.
    const srcSig = JSON.stringify(dims.sources);
    const srcSel = $('f-source');
    if (srcSig !== state.dimSig.source && document.activeElement !== srcSel) {
      const keepSrc = state.filters.source;
      srcSel.innerHTML = '<option value="">全部</option>' + dims.sources.map((s) => `<option value="${esc(s)}">${esc(srcLabel(s))}</option>`).join('');
      srcSel.value = keepSrc;
      state.dimSig.source = srcSig;
    }
    const modelSig = JSON.stringify(dims.models.map((m) => [m.model_display || m.model_raw || '(未知)', m.requests]));
    const modelSel = $('f-model');
    if (modelSig !== state.dimSig.model && document.activeElement !== modelSel) {
      const keepModel = state.filters.model;
      modelSel.innerHTML = '<option value="">全部</option>' + dims.models.map((m) => {
        const name = m.model_display || m.model_raw || '(未知)';
        return `<option value="${esc(name)}">${esc(name)}（${fmtInt(m.requests)}）</option>`;
      }).join('');
      modelSel.value = keepModel;
      state.dimSig.model = modelSig;
    }
    const projSig = JSON.stringify(dims.projects ?? []);
    const projSel = $('f-project');
    if (projSel && projSig !== state.dimSig.project && document.activeElement !== projSel) {
      const keepProj = state.filters.project;
      projSel.innerHTML = '<option value="">全部</option>' + (dims.projects ?? []).map((p) => `<option value="${esc(p.key)}">${esc(p.label)}（${fmtInt(p.requests)}）</option>`).join('');
      projSel.value = keepProj;
      state.dimSig.project = projSig;
    }
  } catch {
    // serve not reachable yet; keep current options
  }
}

// ---------- in-app modal ----------
// Confirms and failures use an overlay inside the app. The native dialogs block
// the renderer, look foreign on Windows and cannot be styled or read reliably
// by the same theme; this one resolves a promise and keeps focus in the page.
let modalResolve = null;

function closeModal(result) {
  const host = $('modal');
  if (!host || host.hidden) return;
  host.hidden = true;
  const resolve = modalResolve;
  modalResolve = null;
  if (resolve) resolve(result);
}

function askModal({ title, body = '', confirmText = '确定', cancelText = '取消', danger = false, cancelable = true }) {
  return new Promise((resolve) => {
    if (modalResolve) closeModal(false);
    $('modal-title').textContent = title;
    $('modal-body').textContent = body;
    const ok = $('modal-ok');
    ok.textContent = confirmText;
    ok.classList.toggle('danger', danger);
    const cancel = $('modal-cancel');
    cancel.textContent = cancelText;
    cancel.hidden = !cancelable;
    $('modal').hidden = false;
    modalResolve = resolve;
    ok.focus();
  });
}

function wireModal() {
  $('modal-ok').addEventListener('click', () => closeModal(true));
  $('modal-cancel').addEventListener('click', () => closeModal(false));
  $('modal').addEventListener('click', (event) => {
    if (event.target === $('modal')) closeModal(false);
  });
  document.addEventListener('keydown', (event) => {
    if ($('modal').hidden) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeModal(false);
    }
  });
}

// ---------- first-run guide ----------
// First launch is a state machine derived from existing endpoints, not a static
// empty card: starting (serve not answering yet) -> importing (a collector tick
// is in flight, source-level progress) -> done (summary + issues + first-run
// tips) or none (nothing to collect). It never blocks the dashboard and can
// collapse into a thin strip while the first import runs.

const GUIDE_POLL_MS = 1000;
const GUIDE_NO_LOGS_RE = /no log files found/i;
const guideState = {
  mode: null,
  collapsed: false,
  dismissed: false,
  observedImport: false,
  snapshot: null,
  hasData: false,
  timer: null,
  busy: false,
};

function filtersNarrowed() {
  return ['source', 'model', 'project', 'status', 'quality'].some((key) => state.filters[key]);
}

// Pure state selection; extracted by tests. Inputs are the /api/collectors
// payload and whether the overview already has rows to show.
function guideModeFrom(snapshot, hasData, { observedImport = false, dismissed = false } = {}) {
  if (dismissed) return null;
  const summary = snapshot?.summary ?? {};
  const collectors = Array.isArray(snapshot?.collectors) ? snapshot.collectors : [];
  const collector = summary.collector ?? null;
  const enabledCount = Number(summary.enabled ?? collectors.filter((c) => c.enabled === true).length) || 0;
  const anyRun = collectors.some((c) => c.enabled === true && (
    Number(c.requests) > 0 || Number(c.activitySessions) > 0 || c.lastRun || c.lastOkAt
  ));
  if (collector?.ticking === true) return 'importing';
  if (collector && enabledCount > 0 && Number(collector.ticks ?? 0) === 0 && !anyRun) return 'importing';
  if (hasData) return observedImport ? 'done' : null;
  if (anyRun && (snapshot?.risks?.firstRun === true || observedImport)) return 'done';
  const hasLibraryData = Number(summary.requests) > 0
    || collectors.some((c) => c.enabled === true && (Number(c.requests) > 0 || Number(c.activitySessions) > 0));
  if (hasLibraryData) return observedImport ? 'done' : null;
  return 'none';
}

function gcEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined && text !== null) el.textContent = text;
  return el;
}

function gcButton(text, action, { primary = false, source = null, title = '' } = {}) {
  const btn = gcEl('button', primary ? 'ghost-btn active' : 'ghost-btn', text);
  btn.type = 'button';
  btn.dataset.guide = action;
  if (source) btn.dataset.source = source;
  if (title) btn.title = title;
  return btn;
}

function guideSourceLabel(id, snapshot) {
  const match = (snapshot?.collectors ?? []).find((c) => c.id === id);
  return match?.label || srcLabel(id) || id;
}

function stopGuidePoll() {
  if (guideState.timer !== null) {
    clearInterval(guideState.timer);
    guideState.timer = null;
  }
}

function ensureGuidePoll() {
  if (guideState.timer !== null) return;
  guideState.timer = setInterval(() => { void pollGuide(); }, GUIDE_POLL_MS);
}

function hideGuide() {
  stopGuidePoll();
  guideState.mode = null;
  guideState.snapshot = null;
  guideState.collapsed = false;
  const host = $('ov-guide');
  if (!host) return;
  host.hidden = true;
  host.replaceChildren();
  host.className = 'guide-card';
  host.removeAttribute('aria-busy');
  delete host.dataset.gcMode;
}

function renderStartingGuide(host) {
  host.className = 'guide-card gc-start';
  host.dataset.gcMode = 'starting';
  host.replaceChildren();
  const eyebrow = gcEl('div', 'gc-eyebrow', 'STARTING · 本机服务');
  const title = gcEl('h2', 'gc-title', '正在启动本机服务…');
  const desc = gcEl('p', 'gc-desc');
  desc.append('首次启动会在本机建立用量库并拉起常驻采集，');
  desc.append(gcEl('b', '', '通常不超过 3 秒'));
  desc.append('。连上后这里会自动切到导入进度，不需要手动刷新。');
  const track = gcEl('div', 'gc-indeterminate');
  track.setAttribute('aria-hidden', 'true');
  track.append(gcEl('span'));
  const meta = gcEl('div', 'gc-meta');
  const dot = gcEl('span', 'gc-dot');
  dot.setAttribute('aria-hidden', 'true');
  meta.append(dot, gcEl('span', '', `${bridgeLabel} · 正在连接`), gcEl('span', 'gc-sep', '·'), gcEl('span', '', '连上后自动继续'));
  host.append(eyebrow, title, desc, track, meta);
  host.hidden = false;
  host.setAttribute('aria-label', '服务启动中');
  host.removeAttribute('aria-busy');
}

function showStartingGuide() {
  if (guideState.dismissed || filtersNarrowed()) return false;
  const host = $('ov-guide');
  if (!host) return false;
  guideState.mode = 'starting';
  guideState.snapshot = null;
  renderStartingGuide(host);
  ensureGuidePoll();
  return true;
}

function buildImportingCard(host) {
  host.className = 'guide-card gc-import';
  host.dataset.gcMode = 'importing';
  host.replaceChildren();

  const top = gcEl('div', 'gc-top');
  const head = gcEl('div', 'gc-head');
  head.append(gcEl('div', 'gc-eyebrow', 'FIRST RUN · 首次建立本机用量库'));
  head.append(gcEl('h2', 'gc-title', '正在读取本机用量日志'));
  const desc = gcEl('p', 'gc-desc');
  desc.append('只读取日志里的模型与用量数字，');
  desc.append(gcEl('b', '', '不上传，也不保存对话正文'));
  desc.append('。可以先去忙别的，导入会自动完成。');
  head.append(desc);
  const actions = gcEl('div', 'gc-actions');
  actions.append(gcButton('后台导入', 'collapse'));
  top.append(head, actions);
  host.append(top);

  const prog = gcEl('div', 'gc-progress');
  const prow = gcEl('div', 'gc-prow');
  const count = gcEl('div', 'gc-count');
  count.dataset.gc = 'count';
  const total = gcEl('div', 'gc-total');
  total.dataset.gc = 'total';
  prow.append(count, total);
  const segbar = gcEl('div', 'gc-segbar');
  segbar.dataset.gc = 'segbar';
  segbar.setAttribute('role', 'progressbar');
  segbar.setAttribute('aria-label', '首次导入进度（按来源计）');
  segbar.setAttribute('aria-valuemin', '0');
  const legend = gcEl('div', 'gc-legend');
  for (const [cls, text] of [['done', '已导入'], ['empty', '无日志'], ['active', '读取中'], ['partial', '部分失败'], ['pending', '等待']]) {
    const item = gcEl('span', '');
    const mark = gcEl('i', `gc-lg ${cls}`);
    mark.setAttribute('aria-hidden', 'true');
    item.append(mark, text);
    legend.append(item);
  }
  const cur = gcEl('div', 'gc-cur');
  const curHead = gcEl('div', 'gc-cur-head');
  const curLabel = gcEl('span', 'gc-cur-label');
  curLabel.dataset.gc = 'cur';
  const curSub = gcEl('span', 'gc-cur-sub');
  curSub.dataset.gc = 'cursub';
  curHead.append(curLabel, curSub);
  const curTrack = gcEl('div', 'gc-cur-track');
  curTrack.dataset.gc = 'curtrack';
  curTrack.dataset.mode = 'source';
  cur.append(curHead, curTrack);
  prog.append(prow, segbar, legend, cur);
  host.append(prog);

  const srcWrap = gcEl('div', 'gc-src-wrap');
  const srcTitle = gcEl('div', 'gc-src-title', '来源明细');
  srcTitle.append(gcEl('span', 'gc-src-hint', '采集器按注册顺序串行读取，每完成一个推进一格'));
  const grid = gcEl('div', 'gc-src-grid');
  grid.dataset.gc = 'srcgrid';
  srcWrap.append(srcTitle, grid);
  host.append(srcWrap);
}

function buildImportStrip(host) {
  host.className = 'guide-card gc-strip';
  host.dataset.gcMode = 'importing';
  host.replaceChildren();
  const spin = gcEl('span', 'gc-spin');
  spin.setAttribute('aria-hidden', 'true');
  const text = gcEl('span', 'gc-strip-text');
  text.dataset.gc = 'striptext';
  const bar = gcEl('div', 'gc-strip-bar');
  bar.setAttribute('aria-hidden', 'true');
  const fill = gcEl('span', '');
  fill.dataset.gc = 'stripfill';
  bar.append(fill);
  host.append(spin, text, bar, gcButton('查看进度', 'expand'));
}

function updateImportingGuide(host, snapshot) {
  const collectors = Array.isArray(snapshot?.collectors) ? snapshot.collectors : [];
  const enabled = collectors.filter((c) => c.enabled === true);
  const progress = snapshot?.summary?.collector?.progress ?? null;
  const completed = new Map((progress?.completed ?? []).map((item) => [item.id, item]));
  const total = Math.max(Number(progress?.sourcesTotal ?? 0) || 0, enabled.length);
  const done = Number(progress?.sourcesDone ?? 0) || 0;
  const currentId = progress?.currentSource ?? null;
  const statusOf = (id) => {
    const run = completed.get(id);
    if (run) {
      if (!run.error) return 'done';
      return GUIDE_NO_LOGS_RE.test(String(run.error)) ? 'empty' : 'partial';
    }
    if (id === currentId) return 'active';
    return 'pending';
  };

  if (guideState.collapsed) {
    if (host.dataset.gcMode !== 'importing' || !host.classList.contains('gc-strip')) buildImportStrip(host);
    const text = host.querySelector('[data-gc="striptext"]');
    const curLabel = currentId ? guideSourceLabel(currentId, snapshot) : (done < total ? '等待来源' : '收尾');
    if (text) text.textContent = `正在导入 ${Math.min(done, total)} / ${total} · ${curLabel} · 已读 ${fmtBytes(progress?.bytesRead ?? 0)} · 入库 ${fmtInt(progress?.rowsNew ?? 0)} 条`;
    const fill = host.querySelector('[data-gc="stripfill"]');
    if (fill) fill.style.width = String(total > 0 ? Math.round((Math.min(done, total) / total) * 100) : 0) + '%';
    host.hidden = false;
    host.setAttribute('aria-label', '导入进度（已收起）');
    return;
  }

  if (host.dataset.gcMode !== 'importing' || host.classList.contains('gc-strip')) buildImportingCard(host);
  const segbar = host.querySelector('[data-gc="segbar"]');
  const statuses = enabled.map((c) => statusOf(c.id));
  if (segbar.children.length !== statuses.length) {
    segbar.replaceChildren();
    for (let i = 0; i < statuses.length; i += 1) segbar.append(gcEl('span', 'gc-seg pending'));
  }
  for (let i = 0; i < statuses.length; i += 1) {
    const seg = segbar.children[i];
    seg.className = `gc-seg ${statuses[i]}`;
    seg.title = enabled[i].label || enabled[i].id;
  }
  segbar.setAttribute('aria-valuemax', String(total || statuses.length));
  segbar.setAttribute('aria-valuenow', String(Math.min(done, total || statuses.length)));
  segbar.setAttribute('aria-valuetext', currentId
    ? `正在读取 ${guideSourceLabel(currentId, snapshot)}，已处理 ${Math.min(done, total)} / ${total} 个来源`
    : `已处理 ${Math.min(done, total)} / ${total} 个来源`);

  const count = host.querySelector('[data-gc="count"]');
  if (count) count.textContent = `已处理 ${Math.min(done, total)} / ${total} 个来源`;
  const totalEl = host.querySelector('[data-gc="total"]');
  if (totalEl) totalEl.textContent = `已入库 ${fmtInt(progress?.rowsNew ?? 0)} 条 · 已读 ${fmtBytes(progress?.bytesRead ?? 0)}`;
  const cur = host.querySelector('[data-gc="cur"]');
  if (cur) {
    if (currentId) cur.textContent = `正在读取 ${guideSourceLabel(currentId, snapshot)}…`;
    else if (done >= total) cur.textContent = '全部来源已处理';
    else cur.textContent = '等待来源开始…';
  }
  const curSub = host.querySelector('[data-gc="cursub"]');
  if (curSub) {
    if (!progress) curSub.textContent = '等待第一轮采集开始';
    else if (currentId) curSub.textContent = '当前来源扫描中 · 完成一个来源推进一格';
    else if (done >= total) curSub.textContent = '正在收尾…';
    else curSub.textContent = '准备读取下一个来源';
  }

  const grid = host.querySelector('[data-gc="srcgrid"]');
  if (grid) {
    const ids = enabled.map((c) => c.id);
    const sig = ids.join(',');
    if (grid.dataset.sig !== sig) {
      grid.dataset.sig = sig;
      grid.replaceChildren();
      for (const c of enabled) {
        const chip = gcEl('div', 'gc-chip is-pending');
        chip.dataset.source = c.id;
        const dot = gcEl('span', 'gc-chip-dot');
        dot.setAttribute('aria-hidden', 'true');
        chip.append(
          dot,
          gcEl('span', 'gc-chip-name', c.label || srcLabel(c.id) || c.id),
          gcEl('span', 'gc-chip-val', '等待'),
        );
        grid.append(chip);
      }
    }
    enabled.forEach((c, i) => {
      const chip = grid.children[i];
      if (!chip) return;
      const st = statuses[i];
      const run = completed.get(c.id);
      let text = '等待';
      if (st === 'done') text = run?.rowsNew ? `已导入 ${fmtInt(run.rowsNew)} 条` : '已处理';
      else if (st === 'empty') text = '未检测到日志';
      else if (st === 'partial') text = '失败';
      else if (st === 'active') text = '读取中…';
      chip.className = `gc-chip is-${st}`;
      const val = chip.querySelector('.gc-chip-val');
      if (val) val.textContent = text;
      chip.title = st === 'partial' && run?.error ? String(c.label || c.id) + ': ' + run.error : (c.label || c.id);
    });
  }
  host.hidden = false;
  host.setAttribute('aria-label', '首次导入中');
}

function renderDoneGuide(host, snapshot) {
  host.className = 'guide-card gc-done';
  host.dataset.gcMode = 'done';
  host.replaceChildren();
  const summary = snapshot?.summary ?? {};
  const collectors = Array.isArray(snapshot?.collectors) ? snapshot.collectors : [];
  const enabled = collectors.filter((c) => c.enabled === true);
  const rows = Number(summary.requests) || 0;
  const tokens = enabled.reduce((acc, c) => acc + (Number(c.totalTokens) || 0), 0);
  const withData = enabled.filter((c) => Number(c.requests) > 0 || Number(c.activitySessions) > 0 || Number(c.totalTokens) > 0).length;
  const partial = enabled.filter((c) => c.status === 'partial' || c.status === 'error');
  const missing = enabled.filter((c) => c.status === 'empty' || c.status === 'unavailable').length;
  const parts = [`已导入 ${fmtInt(rows)} 条请求`];
  if (tokens > 0) parts.push(`约 ${fmtTokens(tokens)} tokens`);
  parts.push(`${fmtInt(withData)} 个来源有数据`);
  if (partial.length) parts.push(`${fmtInt(partial.length)} 个需要处理`);
  if (missing) parts.push(`${fmtInt(missing)} 个未检测到日志或不可用`);

  const top = gcEl('div', 'gc-top');
  const head = gcEl('div', 'gc-head');
  head.append(
    gcEl('div', 'gc-eyebrow ok', 'FIRST RUN · 已完成'),
    gcEl('h2', 'gc-title', '本机用量库已建立'),
    gcEl('p', 'gc-desc', parts.join(' · ')),
  );
  const actions = gcEl('div', 'gc-actions');
  actions.append(gcButton('开始使用', 'dismiss', { primary: true }), gcButton('打开采集器', 'collectors'));
  top.append(head, actions);
  host.append(top);

  const todoRows = [];
  for (const c of partial.slice(0, 3)) {
    const row = gcEl('div', 'gc-todo-row warn');
    const ic = gcEl('span', 'gc-todo-ic', '!');
    ic.setAttribute('aria-hidden', 'true');
    const main = gcEl('div', 'gc-todo-main');
    main.append(gcEl('b', '', c.label || srcLabel(c.id) || c.id));
    const detail = c.status === 'error'
      ? (c.lastError || '采集失败')
      : (c.coverageDetail || c.coverageReason || c.lastError || '覆盖不全');
    main.append(gcEl('span', '', detail));
    row.append(ic, main, gcButton('查看', 'collectors'));
    todoRows.push(row);
  }
  if (partial.length > 3) {
    todoRows.push(gcEl('div', 'gc-todo-more', `另有 ${fmtInt(partial.length - 3)} 个来源需要处理，可在采集器页查看`));
  }
  const doubao = collectors.find((c) => c.id === 'doubaowork' && c.enabled !== true);
  if (doubao) {
    const row = gcEl('div', 'gc-todo-row');
    const ic = gcEl('span', 'gc-todo-ic', '+');
    ic.setAttribute('aria-hidden', 'true');
    const main = gcEl('div', 'gc-todo-main');
    main.append(
      gcEl('b', '', doubao.label || '豆包工作 · 转录粗估'),
      gcEl('span', '', '默认未启用 · 转录粗估口径，不计入请求 token'),
    );
    row.append(ic, main, gcButton('启用', 'enable-source', { source: 'doubaowork' }));
    todoRows.push(row);
  }
  if (todoRows.length) {
    const list = gcEl('div', 'gc-todo-list');
    list.append(...todoRows);
    host.append(list);
  }

  const tips = gcEl('div', 'gc-tips');
  const autoTip = gcEl('div', 'gc-tip');
  autoTip.dataset.gc = 'tip-autostart';
  const autoHead = gcEl('div', 'gc-tip-head');
  autoHead.append(gcEl('b', '', '开机自启'));
  const sw = gcEl('button', 'switch');
  sw.type = 'button';
  sw.setAttribute('role', 'switch');
  sw.setAttribute('aria-label', '开机自启');
  sw.setAttribute('aria-checked', 'false');
  sw.dataset.guide = 'autostart';
  sw.append(gcEl('span', 'knob'));
  autoHead.append(sw);
  const autoState = gcEl('div', 'gc-tip-state', '当前：关闭');
  autoState.dataset.gc = 'autostart-state';
  autoTip.append(
    autoHead,
    gcEl('p', '', '采集器默认关闭开机自启。编辑器日志会轮转清理，错过的历史补不回来，建议现在打开。'),
    autoState,
  );

  const backup = snapshot?.risks?.backup ?? {};
  const backupOn = backup.enabled === true;
  const backupTip = gcEl('div', `gc-tip${backupOn ? ' on' : ''}`);
  backupTip.dataset.gc = 'tip-backup';
  const backupHead = gcEl('div', 'gc-tip-head');
  backupHead.append(gcEl('b', '', '自动备份'));
  if (backupOn) {
    const stuck = gcButton('已开启', 'backup');
    stuck.disabled = true;
    backupHead.append(stuck);
  } else {
    backupHead.append(gcButton('一键开启', 'backup'));
  }
  const backupStateText = backupOn
    ? (Number(backup.snapshotCount) > 0
      ? `当前：已开启 · 最近快照 ${fmtTime(backup.latestSnapshotAt)}`
      : '当前：已开启 · 等待首份快照')
    : '当前：未开启';
  backupTip.append(
    backupHead,
    gcEl('p', '', '中心库误删或损坏时可用快照恢复；快照只留在本机备份目录。'),
    gcEl('div', 'gc-tip-state', backupStateText),
  );
  tips.append(autoTip, backupTip);
  host.append(tips);
  host.append(gcEl('div', 'gc-privacy', '数据只保存在本机 ~/.lens/lens.db，不联网、不上传。'));
  host.hidden = false;
  host.setAttribute('aria-label', '首次导入完成');

  // Mirror the real autostart setting without blocking the first paint.
  if (window.lens?.getSettings) {
    window.lens.getSettings().then((settings) => {
      if (!host.isConnected || host.dataset.gcMode !== 'done') return;
      const on = settings?.autostart === true;
      const liveSwitch = host.querySelector('[data-guide="autostart"]');
      const liveState = host.querySelector('[data-gc="autostart-state"]');
      if (liveSwitch) {
        liveSwitch.setAttribute('aria-checked', String(on));
        liveSwitch.classList.toggle('on', on);
      }
      if (liveState) liveState.textContent = on ? '当前：已开启 · 登录系统后自动后台采集' : '当前：关闭';
    }).catch(() => { /* settings unavailable: keep the default-off display */ });
  }
}

function renderNoneGuide(host, snapshot) {
  host.className = 'guide-card gc-none';
  host.dataset.gcMode = 'none';
  host.replaceChildren();
  const collectors = Array.isArray(snapshot?.collectors) ? snapshot.collectors : [];
  const enabled = collectors.filter((c) => c.enabled === true);
  const disabledHistory = collectors.filter((c) => c.enabled !== true && c.id !== 'fixture'
    && (Number(c.requests) > 0 || Number(c.activitySessions) > 0 || c.lastRun || c.lastOkAt));
  const title = enabled.length === 0 ? '尚未启用任何采集器' : '还没有采集到任何用量数据';
  const desc = enabled.length === 0
    ? 'lens 默认会启用本机能找到日志的来源；如果采集器都被停用了，可以在采集器页重新启用，启用后下一轮采集就会开始。'
    : '启用的采集器暂时没有找到可用日志。安装或登录对应编辑器并产生一次对话后，点「重新检测」即可；也可以到采集器页检查路径或启用其他来源。';
  const top = gcEl('div', 'gc-top');
  const head = gcEl('div', 'gc-head');
  head.append(
    gcEl('div', 'gc-eyebrow', 'FIRST RUN · 等待来源'),
    gcEl('h2', 'gc-title', title),
    gcEl('p', 'gc-desc', desc),
  );
  const actions = gcEl('div', 'gc-actions');
  actions.append(gcButton('重新检测', 'recheck'), gcButton('打开采集器', 'collectors', { primary: true }));
  top.append(head, actions);
  host.append(top);

  const rows = [];
  const enabledSample = enabled.slice(0, 3);
  for (const c of enabledSample) {
    const row = gcEl('div', 'gc-todo-row');
    const ic = gcEl('span', 'gc-todo-ic', '·');
    ic.setAttribute('aria-hidden', 'true');
    const main = gcEl('div', 'gc-todo-main');
    const statusText = c.status === 'error'
      ? '采集失败：' + (c.lastError || '未知错误')
      : c.status === 'empty'
        ? '未检测到日志'
        : c.status === 'unavailable'
          ? (c.lastError || '不可用')
          : '尚未运行';
    main.append(gcEl('b', '', c.label || srcLabel(c.id) || c.id), gcEl('span', '', statusText));
    row.append(ic, main);
    rows.push(row);
  }
  if (enabled.length > enabledSample.length) {
    rows.push(gcEl('div', 'gc-todo-more', `另有 ${fmtInt(enabled.length - enabledSample.length)} 个启用来源，可在采集器页查看`));
  }
  const disabledSample = disabledHistory.slice(0, 4);
  for (const c of disabledSample) {
    const row = gcEl('div', 'gc-todo-row');
    const ic = gcEl('span', 'gc-todo-ic', '+');
    ic.setAttribute('aria-hidden', 'true');
    const main = gcEl('div', 'gc-todo-main');
    main.append(
      gcEl('b', '', c.label || srcLabel(c.id) || c.id),
      gcEl('span', '', c.path ? String(c.path) + ' · 已停用' : '有采集记录，当前已停用'),
    );
    row.append(ic, main, gcButton('启用', 'enable-source', { source: c.id }));
    rows.push(row);
  }
  if (disabledHistory.length > disabledSample.length) {
    rows.push(gcEl('div', 'gc-todo-more', `另有 ${fmtInt(disabledHistory.length - disabledSample.length)} 个停用来源，可在采集器页查看`));
  }
  if (rows.length) {
    const list = gcEl('div', 'gc-todo-list');
    list.append(...rows);
    host.append(list);
  }
  host.hidden = false;
  host.setAttribute('aria-label', '等待来源');
}

function applyGuideSnapshot(snapshot, hasData) {
  guideState.snapshot = snapshot ?? null;
  guideState.hasData = Boolean(hasData);
  const previous = guideState.mode;
  const mode = guideModeFrom(snapshot, guideState.hasData, {
    observedImport: guideState.observedImport,
    dismissed: guideState.dismissed,
  });
  guideState.mode = mode;
  const host = $('ov-guide');
  if (!host) return { mode: null };
  if (!mode) {
    hideGuide();
    return { mode: null };
  }
  if (mode === 'importing') {
    if (previous !== 'importing') guideState.collapsed = false;
    guideState.observedImport = true;
  }
  if (mode === 'starting') renderStartingGuide(host);
  else if (mode === 'importing') updateImportingGuide(host, snapshot);
  else if (mode === 'done') renderDoneGuide(host, snapshot);
  else if (mode === 'none') renderNoneGuide(host, snapshot);
  if (mode === 'importing' || mode === 'starting') ensureGuidePoll();
  else stopGuidePoll();
  return { mode };
}

async function pollGuide() {
  if (guideState.busy) return;
  if (state.view !== 'overview') {
    stopGuidePoll();
    return;
  }
  guideState.busy = true;
  try {
    const snapshot = await api('/api/collectors');
    if (state.view !== 'overview') {
      stopGuidePoll();
      return;
    }
    const previous = guideState.mode;
    const result = applyGuideSnapshot(snapshot, guideState.hasData);
    if (previous === 'starting' || (previous === 'importing' && result.mode !== 'importing')) {
      stopGuidePoll();
      void refreshView();
    }
  } catch {
    // the service may still be coming up; keep the current card and retry
  } finally {
    guideState.busy = false;
  }
}

async function syncGuide(hasData) {
  if (guideState.dismissed) return null;
  // A returning user with rows on screen and no import observed yet has no
  // onboarding to show; skip the extra collectors fetch on every refresh.
  if (hasData && guideState.mode === null && !guideState.observedImport) return null;
  let snapshot;
  try {
    snapshot = await api('/api/collectors');
  } catch {
    return null;
  }
  return applyGuideSnapshot(snapshot, hasData);
}

// ---------- loading progress ----------
// A view switch or filter change is a real fetch; the bar covers it and stays
// up for at least 120ms so a cached response does not flash a stripe.
let progressDepth = 0;
let progressShownAt = 0;
let progressHideTimer = null;

function beginProgress() {
  progressDepth += 1;
  if (progressDepth > 1) return;
  const el = $('progress');
  if (!el) return;
  if (progressHideTimer) clearTimeout(progressHideTimer);
  progressHideTimer = null;
  el.hidden = false;
  el.classList.add('on');
  progressShownAt = performance.now();
  $('main')?.setAttribute('aria-busy', 'true');
}

function endProgress() {
  progressDepth = Math.max(0, progressDepth - 1);
  if (progressDepth > 0) return;
  const el = $('progress');
  if (!el) return;
  const wait = Math.max(0, 120 - (performance.now() - progressShownAt));
  if (progressHideTimer) clearTimeout(progressHideTimer);
  progressHideTimer = setTimeout(() => {
    progressHideTimer = null;
    el.classList.remove('on');
    el.hidden = true;
    $('main')?.removeAttribute('aria-busy');
  }, wait);
}

// "数据截至 HH:MM:SS" comes from the snapshot's own generatedAt, not the wall
// clock: a frozen poll must not look fresher than the numbers under it.
function fmtThrough(iso) {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return '—';
  const d = new Date(at);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function setDataThrough(iso) {
  const el = $('data-through');
  if (!el) return;
  el.textContent = iso ? `数据截至 ${fmtThrough(iso)}` : '数据截至 —';
  el.title = iso ? '快照生成时间（本机时区）' : '';
}

async function renderOverview() {
  const q = filterQuery();
  const trendByHour = state.filters.range === 'today';
  // The seven-day and calendar grids carry their own fixed windows, so they
  // take no filter query: a range chip must not move them.
  const [source, daily, latency, model, trendHourly, weekhours, calendar, recent, activity] = await Promise.all([
    api(`/api/report?kind=source&${q}`),
    api(`/api/report?kind=daily&${q}&limit=1000`),
    api(`/api/report?kind=latency&${q}`),
    api(`/api/report?kind=model&${q}&limit=1000`),
    trendByHour ? api(`/api/report?kind=hourly&${q}`) : null,
    api('/api/report?kind=weekhours'),
    api('/api/report?kind=calendar'),
    // Recent requests come from SQLite, not the in-process ring, so they
    // survive a serve restart (the ring only holds events it has seen). The
    // query carries the active filters: this table is "now", not "ever".
    api('/api/query?' + q + '&rows=1&limit=12'),
    api(`/api/report?kind=activity&${q}&limit=1`),
  ]);
  state.lastReport = { source, daily };
  const totalReq = source.summary?.totalRequests ?? 0;
  const estRatio = source.summary?.estimatedRatio;
  const creditTotals = sumCreditUnits(source.rows);
  const creditUnits = Object.keys(creditTotals.credits_by_unit);
  const usageRows = source.rows.filter((row) => !row.activity_only);
  // Activity replay estimates are their own data domain: they get a card of
  // their own so the number stays visible without entering request totals.
  const activitySessions = Number(source.summary?.activitySessions) || 0;
  const activityReplayTokens = Number(source.summary?.activityReplayTokens) || 0;

  // Activity replay estimates stay in the scope note, outside request totals.
  const sum = (field) => usageRows.reduce((a, r) => a + (Number(r[field]) || 0), 0);
  const totalTokens = sum('total_tokens');
  const inputTokens = sum('input_tokens');
  const outputTokens = sum('output_tokens');
  const cacheRead = sum('cache_read_tokens');
  const cacheWrite = sum('cache_write_tokens');
  // Cache is only meaningful where a source actually reports it: ZCode does,
  // the other three send null. Showing a 0 card would read as "no cache use".
  const hasCache = cacheRead > 0 || cacheWrite > 0;
  const cacheHitRate = inputTokens > 0 ? cacheRead / inputTokens : null;
  // Weight by the ttft sample count (avg only covers non-null samples), not
  // by all requests, so missing-ttft sources don't inflate the mean.
  const ttftSamples = latency.rows.reduce((a, r) => a + (r.ttft?.count ?? 0), 0);
  const avgTtft = ttftSamples
    ? latency.rows.reduce((a, r) => a + (r.ttft?.avg ?? 0) * (r.ttft?.count ?? 0), 0) / ttftSamples
    : null;
  // The equal-length window immediately before the current one, for card
  // deltas. "all" has no previous period, so deltas stay empty there.
  let prevAgg = null;
  let prevCreditTotals = null;
  const currentRange = source.range ?? {};
  if (currentRange.since) {
    const nowMs = Date.now();
    const sinceMs = Date.parse(currentRange.since);
    if (Number.isFinite(sinceMs) && nowMs > sinceMs) {
      const prevSince = new Date(2 * sinceMs - nowMs).toISOString();
      const prevUntil = new Date(sinceMs - 1).toISOString();
      try {
        const [prevData, prevSource] = await Promise.all([
          api(`/api/query?${filterQuery({ rows: 0, since: prevSince, until: prevUntil })}`),
          api(`/api/report?kind=source&${filterQuery({ since: prevSince, until: prevUntil })}&limit=1000`),
        ]);
        prevAgg = prevData.aggregate;
        prevCreditTotals = sumCreditUnits(prevSource.rows);
      } catch {
        prevAgg = null;
        prevCreditTotals = null;
      }
    }
  }
  const singleCreditUnit = creditUnits.length === 1 ? creditUnits[0] : '';
  const prevCreditUnits = Object.keys(prevCreditTotals?.credits_by_unit ?? {});
  const comparablePrevCredits = singleCreditUnit && prevCreditUnits.length === 1 && prevCreditUnits[0] === singleCreditUnit
    ? prevCreditTotals.credits
    : null;
  const cards = [
    { k: '请求数', raw: totalReq, fmt: fmtInt, s: rangeLabel(), d: cardDelta(totalReq, prevAgg?.requests) },
    { k: '编辑器数', raw: usageRows.length, fmt: fmtInt, s: '有数据的来源' },
    { k: '模型数', raw: model.rows.length, fmt: fmtInt, s: '有调用的模型' },
    { k: '估算占比', raw: estRatio, fmt: pct, s: '按请求数（Qoder 为估算）' },
    {
      k: '积分合计', raw: creditTotals.credits,
      fmt: () => singleCreditUnit ? fmtCreditValue(creditTotals.credits) : fmtCreditValue(creditTotals.credits, creditTotals.credits_by_unit),
      unit: singleCreditUnit, cls: 'credit-card' + (creditUnits.length > 1 ? ' mixed' : ''),
      s: `${rangeLabel()} · 不折算金额`, d: cardDelta(creditTotals.credits, comparablePrevCredits),
    },
    { k: '平均首字', raw: avgTtft, fmt: fmtMs, s: '按请求数加权', d: cardDelta(avgTtft, prevAgg?.avg_ttft_ms) },
    {
      k: '豆包粗估', raw: activityReplayTokens, cls: 'activity-card',
      fmt: (value) => activitySessions > 0 ? fmtTokens(value) : '—',
      s: activitySessions > 0 ? `${fmtInt(activitySessions)} 个会话 · 转录回放 · 非账单` : '当前筛选下无活动会话',
      d: activitySessions > 0 ? '不计入请求 token 与积分' : '',
    },
  ];
  renderCards($('ov-cards'), cards);

  const activityByDay = new Map((activity?.byDay ?? []).map((row) => [row.day, row]));
  const dailyRows = [...daily.rows].sort((a, b) => String(a.ts_local_day).localeCompare(String(b.ts_local_day))).map((row) => {
    const estimate = activityByDay.get(String(row.ts_local_day));
    if (!estimate) return row;
    return {
      ...row,
      input_tokens: Math.max(0, Number(row.input_tokens) - Number(estimate.visible_input_replay_tokens || 0)),
      output_tokens: Math.max(0, Number(row.output_tokens) - Number(estimate.visible_assistant_output_tokens || 0)),
      total_tokens: Math.max(0, Number(row.total_tokens) - Number(estimate.visible_total_replay_tokens || 0)),
    };
  });
  const trendRows = trendByHour ? (trendHourly?.rows ?? []) : dailyRows;
  renderHero({
    totalTokens,
    inputTokens,
    outputTokens,
    hasCache,
    cacheHitRate,
    estRatio,
    dailyRows,
    trendRows,
    trendByHour,
  });

  const tokenCards = [
    { k: '输入', raw: inputTokens, fmt: fmtTokens, s: inputTokens ? pct(inputTokens / (totalTokens || 1)) + ' 占比' : '无数据', d: cardDelta(inputTokens, prevAgg?.input_tokens) },
    { k: '输出', raw: outputTokens, fmt: fmtTokens, s: outputTokens ? pct(outputTokens / (totalTokens || 1)) + ' 占比' : '无数据', d: cardDelta(outputTokens, prevAgg?.output_tokens) },
  ];
  if (hasCache) {
    tokenCards.push({ k: '缓存读', raw: cacheRead, fmt: fmtTokens, s: '命中率 ' + pct(cacheHitRate) + '（占输入）', d: cardDelta(cacheRead, prevAgg?.cache_read_tokens) });
    if (cacheWrite > 0) tokenCards.push({ k: '缓存写', raw: cacheWrite, fmt: fmtTokens, s: '写入缓存的 token' });
  }
  renderCards($('ov-token-cards'), tokenCards, { tokenMode: true });
  const metric = state.ovMetric === 'total_tokens' ? 'total_tokens' : 'requests';
  const metricFmt = metric === 'requests' ? fmtInt : fmtTokens;
  const metricName = metric === 'requests' ? '请求数' : '总 token';
  const activeHours = trendByHour ? trendRows.filter((r) => r.requests > 0).length : 0;
  const peak = trendByHour ? trendRows.reduce((a, r) => (r.requests > (a?.requests ?? -1) ? r : a), null) : null;
  $('ov-trend-title').textContent = `${trendByHour ? '今日分时' : '每日'}${metricName}`;
  $('ov-trend-sub').textContent = trendByHour
    ? `${rangeLabel()} · ${activeHours} 个活跃时段${peak ? ` · 峰值 ${String(peak.hour).padStart(2, '0')} 时` : ''}`
    : `${rangeLabel()} · ${dailyRows.length} 天`;
  $('ov-source-sub').textContent = `按${metricName}`;
  renderBarChart($('ov-trend-chart'), trendRows, {
    label: (r) => trendByHour ? `${String(r.hour).padStart(2, '0')}:00` : r.ts_local_day,
    value: (r) => r[metric],
    fmt: metricFmt,
    seriesName: metricName,
    spectrum: trendByHour,
    onItem: (row) => {
      if (trendByHour) {
        const hour = Number(row.hour);
        const now = new Date();
        const since = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour).toISOString();
        const until = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour + 1).toISOString();
        openDrill({ since, until }, `${String(hour).padStart(2, '0')}:00 · 请求明细`);
      } else {
        const day = String(row.ts_local_day);
        openDrill({ since: day, until: day }, day + ' · 请求明细');
      }
    },
  });
  renderHBarChart($('ov-source-chart'), usageRows, {
    label: (r) => srcLabel(r.source),
    value: (r) => r[metric],
    fmt: metricFmt,
    seriesName: '编辑器',
    onItem: (row) => openDrill({ source: row.source }, `${esc(srcLabel(row.source))} · 请求明细`),
  });
  renderWeekHeatGrid(weekhours, {
    gridId: 'ov-heatmap-grid',
    subId: 'ov-heatmap-sub',
    peakId: 'ov-heatmap-peak',
    cellId: 'ov-heatmap-cell',
    metric,
  });

  // Credit panel: one row per source × credit unit. Units are never folded
  // into one number — Qoder points and CodeBuddy credits are not the same
  // currency, and the label says so whenever more than one unit is present.
  const creditRows = [];
  for (const row of usageRows) {
    const byUnit = row.credits_by_unit ?? {};
    const units = Object.keys(byUnit);
    if (units.length) {
      for (const unit of units) creditRows.push({ source: row.source, unit, amount: Number(byUnit[unit]) || 0 });
    } else if (Number(row.credits) > 0) {
      creditRows.push({ source: row.source, unit: row.credit_unit || '', amount: Number(row.credits) || 0 });
    }
  }
  creditRows.sort((a, b) => b.amount - a.amount);
  const creditUnitCount = new Set(creditRows.map((row) => row.unit)).size;
  const creditLabel = (row) => srcLabel(row.source) + (row.unit ? ' · ' + row.unit : '');
  $('ov-credit-sub').textContent = creditRows.length
    ? `${rangeLabel()} · ${creditUnitCount > 1 ? '按积分单位分列 · 不折算金额' : '不折算金额'}`
    : `${rangeLabel()} · 当前筛选下无积分记录`;
  // The bar labels already carry the unit, so there is no second table to read.
  renderHBarChart($('ov-credit-chart'), creditRows, {
    label: creditLabel,
    value: (row) => row.amount,
    fmt: (v) => fmtCreditValue(v),
    seriesName: '积分',
    onItem: (row) => openDrill({ source: row.source }, `${esc(srcLabel(row.source))} · 请求明细`),
  });

  // Calendar heat: fixed six-month window, always coloured by token volume so
  // the same day never changes meaning when the trend chip moves.
  renderCalendarGrid(calendar, {
    gridId: 'ov-calendar-grid',
    subId: 'ov-calendar-sub',
    peakId: 'ov-calendar-peak',
    cellId: 'ov-calendar-cell',
    metric: 'total_tokens',
  });

  const modelRows = [...model.rows].sort((a, b) => (Number(b[metric]) || 0) - (Number(a[metric]) || 0));
  const topModels = modelRows.slice(0, 8);
  $('ov-model-sub').textContent = `${rangeLabel()} · 按${metricName}${modelRows.length > topModels.length ? ` · Top ${topModels.length}` : ''}`;
  renderHBarChart($('ov-model-chart'), topModels, {
    label: (r) => r.model_display || r.model_raw || '(未知)',
    value: (r) => r[metric],
    fmt: metricFmt,
    seriesName: '模型',
    onItem: (row) => openDrill({ model: row.model_raw || row.model_display }, '模型 ' + (row.model_display || row.model_raw) + ' · 请求明细'),
  });
  state.recentFromDb = recent.rows ?? [];
  renderRecentRequests();
  // Empty library vs. empty filter: only the former gets the onboarding card.
  const narrowed = filtersNarrowed();
  const hasData = totalReq > 0 || totalTokens > 0 || source.rows.length > 0;
  if (narrowed) hideGuide();
  else await syncGuide(hasData);
  // The footer timestamp is the snapshot's own generatedAt; it may fail without
  // costing the report above it its paint.
  api('/snapshot')
    .then((snapshot) => setDataThrough(snapshot?.generatedAt))
    .catch(() => setDataThrough(null));
  const activityRecords = Number(source.summary?.activityRecords) || 0;
  if (activitySessions > 0) {
    const activityTokens = activityReplayTokens;
    const previous = state.activitySnapshot?.key === q ? state.activitySnapshot : null;
    const deltaRecords = previous ? activityRecords - previous.records : null;
    const deltaTokens = previous ? activityTokens - previous.tokens : null;
    const signedRecords = deltaRecords === null ? '首次快照' : `${deltaRecords > 0 ? '+' : deltaRecords < 0 ? '-' : '+'}${fmtInt(Math.abs(deltaRecords))} 条`;
    const signedTokens = deltaTokens === null ? '' : ` · ${deltaTokens > 0 ? '+' : deltaTokens < 0 ? '-' : '+'}${fmtTokens(Math.abs(deltaTokens))} token`;
    state.viewSummary = `豆包粗估 ${fmtInt(activitySessions)} 个会话代理 · 本次刷新 ${signedRecords}${signedTokens} · 不计入请求 token 与积分`;
    state.activitySnapshot = { key: q, records: activityRecords, tokens: activityTokens };
  } else {
    state.activitySnapshot = null;
  }
}

// Recent requests shown on the overview come from the same live buffer the
// live view uses, so the two never disagree.
function renderRecentRequests(extraRows = null) {
  // Prefer rows queried from SQLite (survives serve restarts); fall back to the
  // in-memory SSE stream when the query hasn't landed yet.
  const rows = extraRows ?? state.recentFromDb ?? [];
  table($('ov-recent'), [
    { title: '时间', render: (r) => esc(fmtTime(r.ts_utc)) },
    { title: '编辑器', render: (r) => esc(srcLabel(r.source)) },
    { title: '模型', render: (r) => `${esc(r.model_display || r.model_raw || '—')}${qualityTag(r.token_quality)}` },
    { title: '输入', render: (r) => fmtInt(r.input_tokens) },
    { title: '输出', render: (r) => fmtInt(r.output_tokens) },
    { title: '首字', render: (r) => fmtMs(r.ttft_ms) },
    { title: '时长', render: (r) => fmtDuration(r.duration_ms) },
    { title: '速率 t/s', render: (r) => fmtTps(r.output_tps) },
  ], rows, { emptyText: '暂无新请求（有人发请求后会即时出现在这里）' });
}

// Drill window for one time bucket, in local days: daily keys are the day
// itself, weekly keys are the Monday date, monthly keys are YYYY-MM.
function drillWindow(kind, key) {
  if (kind === 'monthly') {
    const [y, m] = key.split('-').map(Number);
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return { since: `${key}-01`, until: `${key}-${String(last).padStart(2, '0')}` };
  }
  if (kind === 'weekly') {
    const [y, m, d] = key.split('-').map(Number);
    const end = new Date(Date.UTC(y, m - 1, d + 6)).toISOString().slice(0, 10);
    return { since: key, until: end };
  }
  return { since: key, until: key };
}

// Time holds two faces: the trend line and the week×hour heatmap.
function renderTime() {
  return state.timeTab === 'rhythm' ? renderRhythm() : renderTimeTrend();
}

async function renderTimeTrend() {
  const kind = state.gran;
  const data = await api(`/api/report?kind=${kind}&${filterQuery()}&limit=1000`);
  const keyOf = kind === 'daily' ? (r) => r.ts_local_day : (r) => r.period;
  const rows = [...data.rows].sort((a, b) => String(keyOf(a)).localeCompare(String(keyOf(b))));
  const metric = state.metric;
  const fmt = metric === 'requests' ? fmtInt : metric === 'credits' ? fmtCreditValue : fmtTokens;
  const onItem = (row) => {
    if (row.activity_only) return;
    const key = String(keyOf(row));
    const span = drillWindow(kind, key);
    openDrill(span, `${key} · 请求明细`);
  };
  const mixedCredits = metric === 'credits' && rows.some((row) => row.credits === null);
  if (mixedCredits) $('time-chart').innerHTML = '<div class="empty">多单位积分不绘制单一合计，详见表格</div>';
  else renderBarChart($('time-chart'), rows, { label: keyOf, value: (r) => r[metric], fmt, seriesName: metric, onItem });
  table($('time-table'), [
    { title: kind === 'daily' ? '日期' : '周期', render: (r) => `${esc(keyOf(r))}${mixedActivityTag(r)}` },
    { title: '请求数', render: (r) => requestCountCell(r) },
    { title: '输入', render: (r) => fmtTokens(r.input_tokens) },
    { title: '输出', render: (r) => fmtTokens(r.output_tokens) },
    { title: '总 token', render: (r) => fmtTokens(r.total_tokens) },
    { title: '积分', render: (r) => fmtCredits(r) },
  ], rows);
}

async function renderSource() {
  const source = await api(`/api/report?kind=source&${filterQuery()}&limit=100`);
  table($('source-table'), [
    { title: '编辑器', render: (r) => `${esc(srcLabel(r.source))}${sourceTag(r)}` },
    { title: '请求数', render: (r) => fmtInt(r.requests) },
    { title: '输入', render: (r) => fmtInt(r.input_tokens) },
    { title: '缓存读', render: (r) => fmtInt(r.cache_read_tokens) },
    { title: '输出', render: (r) => fmtInt(r.output_tokens) },
    { title: '总 token', render: (r) => fmtInt(r.total_tokens) },
    { title: '积分', render: (r) => fmtCredits(r) },
    { title: '估算占比', render: (r) => pct(r.estimated_ratio) },
  ], source.rows, { onRowClick: (r) => { if (!r.activity_only) openDrill({ source: r.source }, '编辑器 ' + srcLabel(r.source) + ' · 请求明细'); } });
  renderHBarChart($('source-chart'), source.rows, { label: (r) => srcLabel(r.source), value: (r) => r.requests });
}

async function renderModel() {
  const data = await api(`/api/report?kind=model&${filterQuery()}&limit=100`);
  table($('model-table'), [
    { title: '模型', render: (r) => esc(r.model_display || r.model_raw || '(未知)') },
    { title: '请求数', render: (r) => fmtInt(r.requests) },
    { title: '输入', render: (r) => fmtInt(r.input_tokens) },
    { title: '缓存读', render: (r) => fmtInt(r.cache_read_tokens) },
    { title: '输出', render: (r) => fmtInt(r.output_tokens) },
    { title: '推理', render: (r) => fmtInt(r.reasoning_tokens) },
    { title: '总 token', render: (r) => fmtInt(r.total_tokens) },
    { title: '平均首字', render: (r) => fmtMs(r.avg_ttft_ms) },
    { title: '平均速率 t/s', render: (r) => fmtTps(r.avg_output_tps) },
  ], data.rows, { onRowClick: (r) => openDrill({ model: r.model_raw || r.model_display }, '模型 ' + (r.model_display || r.model_raw) + ' · 请求明细') });
  renderStackedChart($('model-chart'), data.rows.slice(0, 12), {
    label: (r) => r.model_display || r.model_raw || '(未知)',
    a: (r) => r.input_tokens,
    b: (r) => r.output_tokens,
  });
}

function creditCsv(rows, meta = {}) {
  const lines = [
    '# lens export kind=credits generated=' + String(meta.generatedAt ?? '') + ' filter=' + String(meta.filter ?? '') + ' dataThrough=' + String(meta.dataThrough ?? '') + ' schema=' + String(meta.schemaVersion ?? ''),
    '# caliber recorded=' + String(meta.entries ?? rows.length) + ' estimated=0 mixed=0 estimatedRatio=0',
    '# note Qoder CN 轮次实扣；仅 credit_event，不与请求积分合并，不增加请求数或 token；不跨单位加总',
    ['时间(UTC)', '编辑器', '事件 ID', '会话', '轮次', '项目', '模型', '积分', '积分单位', '记录类型', '状态'].join(','),
  ];
  for (const row of rows) {
    lines.push([
      row.ts_utc, srcLabel(row.source), row.event_id, row.session_id || '', row.turn_id || '',
      row.project_key || '', row.model_display || row.model_raw || '', row.credits, row.credit_unit,
      '轮次实扣', row.status || '',
    ].map(csvCell).join(','));
  }
  return lines.join('\n');
}

function renderCreditsTable(data) {
  table($('credits-table'), [
    { title: '时间', render: (row) => esc(fmtTime(row.ts_utc)) },
    { title: '编辑器', render: (row) => esc(srcLabel(row.source)) },
    { title: '模型', render: (row) => esc(row.model_display || row.model_raw || '—') },
    { title: '会话', render: (row) => esc(row.session_id ? String(row.session_id).slice(0, 16) : '—') },
    { title: '轮次', render: (row) => esc(row.turn_id || '—') },
    { title: '项目', render: (row) => esc(row.project_key || '—') },
    { title: '积分', render: (row) => fmtCredits(row) },
    { title: '状态', render: (row) => esc(row.status || '—') },
  ], data.rows ?? [], {
    emptyText: '尚无已采集的 Qoder CN 轮次积分',
    onRowClick: (row) => {
      $('credits-note').textContent = [
        '事件 ' + String(row.event_id ?? '—'),
        '会话 ' + String(row.session_id ?? '—'),
        '轮次 ' + String(row.turn_id ?? '—'),
        '项目路径 ' + String(row.project_path ?? '—'),
        '来源 credit_event',
      ].join(' · ');
    },
  });
}

function creditQuery(extra = {}) {
  const params = new URLSearchParams(filterQuery(extra));
  if (state.creditUnit) params.set('credit-unit', state.creditUnit);
  if (state.creditSession) params.set('session', state.creditSession);
  return params.toString();
}

async function renderCredits() {
  const seq = ++state.creditsSeq;
  const query = creditQuery({ rows: 1, limit: 100 });
  const data = await api(`/api/credits?${query}`);
  if (seq !== state.creditsSeq) return;
  state.credits = { ...data, rows: data.rows ?? [], query };
  const summary = data.summary;
  renderCards($('credits-cards'), [
    { k: '本期消费', raw: summary.credits, fmt: (value) => fmtCreditValue(value, summary.credits_by_unit), s: '按积分单位展示 · 不折算金额' },
    { k: '今日消费', raw: summary.today_credits, fmt: (value) => fmtCreditValue(value, summary.today_credits_by_unit), s: '本地自然日' },
    { k: '流水笔数', raw: summary.entries, fmt: fmtInt, s: `数据截至 ${fmtTime(data.coverage.dataThrough)}` },
  ]);
  renderCreditsTable(state.credits);
  $('credits-more').hidden = data.page?.has_more !== true;
  $('credits-export').disabled = state.credits.rows.length === 0;
  $('credits-note').textContent = '仅读取本地 credit_event；不与请求积分合并，不增加请求数或 token。账号余额与签到未接入。';
  state.viewSummary = `${fmtInt(summary.entries)} 笔轮次实扣 · 数据截至 ${fmtTime(data.coverage.dataThrough)}`;
}

async function loadMoreCredits() {
  const current = state.credits;
  if (!current?.page?.next_cursor) return;
  const button = $('credits-more');
  button.disabled = true;
  try {
    const data = await api('/api/credits?' + current.query + '&cursor=' + encodeURIComponent(current.page.next_cursor));
    if (state.credits !== current) return;
    const seen = new Set(current.rows.map((row) => row.ledger_id));
    current.rows.push(...(data.rows ?? []).filter((row) => !seen.has(row.ledger_id)));
    current.page = data.page;
    renderCreditsTable(current);
    button.hidden = current.page?.has_more !== true;
  } finally {
    button.disabled = false;
  }
}

async function fetchAllCredits(current) {
  const params = new URLSearchParams(current.query);
  params.set('rows', '1');
  params.set('limit', '10000');
  const first = await api('/api/credits?' + params.toString());
  const rows = [...(first.rows ?? [])];
  let page = first.page;
  const seenCursors = new Set();
  while (page?.next_cursor) {
    if (seenCursors.has(page.next_cursor)) throw new Error('积分导出分页游标重复');
    seenCursors.add(page.next_cursor);
    params.set('cursor', page.next_cursor);
    const next = await api('/api/credits?' + params.toString());
    rows.push(...(next.rows ?? []));
    page = next.page;
  }
  return { rows, summary: first.summary, coverage: first.coverage };
}

async function exportCredits() {
  const current = state.credits;
  if (!current?.summary?.entries) return;
  const button = $('credits-export');
  button.disabled = true;
  try {
    const exported = await fetchAllCredits(current);
    if (state.credits !== current) return;
    const csv = creditCsv(exported.rows, {
      generatedAt: new Date().toISOString(),
      filter: current.query,
      dataThrough: exported.coverage.dataThrough,
      entries: exported.summary.entries,
      schemaVersion: current.schemaVersion,
    });
    const result = await window.lens.exportCsv({ name: 'credits', csv });
    $('credits-note').textContent = result?.ok
      ? '已导出 ' + fmtInt(exported.rows.length) + ' 笔（当前筛选）→ ' + String(result.path)
      : '导出失败：' + (result?.error ?? '未知错误');
  } finally {
    button.disabled = false;
  }
}

async function renderCost() {
  const data = await api(`/api/report?kind=cost&${filterQuery()}&limit=200`);
  const s = data.summary;
  const currency = s.currency ?? 'CNY';
  renderCards($('cost-cards'), [
    { k: '估算金额', raw: s.estimatedAmount, fmt: (n) => fmtMoney(n, currency), s: `official ${fmtMoney(s.officialAmount, currency)} · assumed ${fmtMoney(s.assumedAmount, currency)}` },
    { k: '真实积分', raw: s.realCredits, fmt: () => fmtCreditValue(s.realCredits, s.creditsByUnit), s: '按积分单位展示，不折算金额' },
    { k: '已定价 token', raw: s.pricedTokenRatio, fmt: pct, s: `${fmtInt(s.pricedRequests)}/${fmtInt(s.totalRequests)} 次请求` },
    { k: '未定价模型', raw: s.unpricedModels, fmt: fmtInt, s: '不参与金额合计' },
  ]);
  // Plain locals first: the static audit only trusts esc()/fmt*/pct() and
  // local variables inside template interpolations.
  const currenciesText = s.currencies.length ? s.currencies.join(' / ') : '—';
  const versionsText = s.priceVersions.length ? s.priceVersions.join(', ') : '无价目';
  const fetchedText = s.priceFetchedAt ? String(s.priceFetchedAt).slice(0, 10) : '—';
  const sourcesText = s.priceSources.length ? s.priceSources.join(' ; ') : '—';
  const calendarText = s.peakCalendarVersions?.length ? s.peakCalendarVersions.join(', ') : '无';
  // D64: the summary flag only says "some row guessed". The row count is what
  // tells a reader how much of the table is an estimate.
  const calendarUncovered = !s.peakCalendarCovered && typeof s.peakCalendarUncoveredRows === 'number' && s.peakCalendarUncoveredRows > 0
    ? `，${fmtInt(s.peakCalendarUncoveredRows)} 行按平价估算`
    : '';
  const calendarNote = s.peakSplit ? ` · 峰谷日历 ${calendarText}${s.peakCalendarCovered ? '' : `（未覆盖全部日期${calendarUncovered}）`}` : '';
  $('cost-sub').textContent = `${rangeLabel()} · ${versionsText} · 抓取 ${fetchedText}`;
  $('cost-trace').textContent = `币种 ${currenciesText} · 价格版本 ${versionsText} · 抓取 ${fetchedText} · 来源 ${sourcesText}${calendarNote}`;

  table($('cost-table'), [
    { title: '模型', render: (r) => `${esc(r.model)}${r.priced ? '' : '<span class="tag bad">未定价</span>'}` },
    { title: '编辑器', render: (r) => esc(r.sources.map(srcLabel).join(' / ')) },
    { title: '请求', render: (r) => fmtInt(r.requests) },
    { title: '输入', render: (r) => fmtInt(r.input_tokens) },
    { title: '缓存读', render: (r) => fmtInt(r.cache_read_tokens) },
    { title: '输出', render: (r) => fmtInt(r.output_tokens) },
    {
      title: '估算金额',
      render: (r) => (r.priced
        ? `${fmtMoney(r.estimated_amount, r.price.currency)} <span class="tag est">估</span>${r.partial ? ' <span class="tag bad">部分定价</span>' : ''}`
        : '<span class="tag bad">—</span>'),
    },
    { title: '峰谷日历', render: (r) => fmtCalendar(r.peak_calendar_covered) },
    { title: '真实积分', render: (r) => fmtCredits(r) },
    {
      title: '单价 峰/谷（元/百万）',
      render: (r) => {
        if (!r.price) return '—';
        const peak = r.price.peak?.peak;
        const offpeak = r.price.peak?.offpeak;
        return peak
          ? `${String(peak.input)}/${String(peak.output)} · ${String(offpeak.input)}/${String(offpeak.output)}`
          : `${String(r.price.input)}/${String(r.price.output)}`;
      },
    },
    {
      title: '价格可信度',
      render: (r) => (r.price
        ? priceTag(r.price.confidence) + (r.price.version ? ' <span class="panel-sub">' + esc(r.price.version) + '</span>' : '')
        : '—'),
    },
  ], data.rows, {
    onRowClick: (r) => openDrill({ model: r.model }, '模型 ' + r.model + ' · 请求明细'),
    emptyText: '该筛选条件下没有请求',
  });

  table($('cost-unpriced'), [
    { title: '模型', render: (r) => esc(r.model) },
    { title: '编辑器', render: (r) => esc(r.sources.map(srcLabel).join(' / ')) },
    { title: '请求', render: (r) => fmtInt(r.requests) },
    { title: '总 token', render: (r) => fmtInt(r.total_tokens) },
  ], data.unpriced, { emptyText: '所有出现的模型都有定价' });

  state.viewSummary = `估算 ${fmtMoney(s.estimatedAmount, currency)} · 真实积分 ${fmtCreditValue(s.realCredits, s.creditsByUnit)} · 未定价 ${fmtInt(s.unpricedModels)} 个模型`;
}

// Billing fetch drops the top time-range filter (months are their own window)
// but keeps source/model/project/status. `_day` day-scopes the server cache
// key so the projection moves with the calendar even without fresh ingests.
function billingQuery() {
  const f = state.filters;
  const params = new URLSearchParams();
  if (f.source) params.set('source', f.source);
  if (f.model) params.set('model', f.model);
  if (f.project) params.set('project', f.project);
  if (f.status) params.set('status', f.status);
  params.set('_day', new Date().toLocaleDateString('en-CA'));
  return params.toString();
}

async function renderBilling() {
  const data = await api(`/api/report?kind=billing&${billingQuery()}`);
  const p = data.projection;
  const currency = p.currency ?? 'CNY';
  const fmtBill = (n) => (n == null ? '—' : fmtMoney(n, currency));
  const momText = p.momRatio == null ? '环比 —' : `日均环比 ${p.momRatio >= 0 ? '+' : ''}${(p.momRatio * 100).toFixed(1)}%`;
  renderCards($('billing-cards'), [
    { k: '本月至今', raw: p.monthToDate, fmt: fmtBill, s: `${esc(p.month ?? '—')} · 截至 ${esc(p.today ?? '—')}` },
    { k: '本月预测 · 按当月节奏', raw: p.projected, fmt: fmtBill, s: p.projectedByLastMonth == null ? '上月无同期数据可对照' : `按上月节奏 ${fmtBill(p.projectedByLastMonth)}` },
    { k: '上月同期', raw: p.lastMonthSamePeriod, fmt: fmtBill, s: momText },
    { k: '上月整月', raw: p.lastMonth, fmt: fmtBill, s: p.projectedByLastMonth != null ? '对照参考' : '—' },
  ]);
  $('billing-sub').textContent = `预测 = 当月至今日均 × 当月天数（${currency}，估算口径）`;
  $('billing-projection-note').textContent = `${esc(p.note)}。两个节奏给出的是解释性区间而不是精确预言：当月节奏反映“照这几天这么用”，上月节奏反映“照上个月这么用”，哪边更接近取决于剩余天数的波动。`;

  const monthCell = (r) => `${esc(r.month)}${r.partial ? '<span class=”tag est”>进行中</span>' : ''}`;
  table($('billing-months'), [
    { title: '月份', render: monthCell },
    { title: '请求', render: (r) => fmtInt(r.requests) },
    { title: '总 token', render: (r) => fmtTokens(r.total_tokens) },
    { title: '估算金额', render: (r) => (r.estimated_amount ? `${fmtBill(r.estimated_amount)} <span class=”tag est”>估</span>${r.pricing_partial ? ' <span class=”tag bad”>部分定价</span>' : ''}` : '<span class=”tag bad”>—</span>') },
    { title: '官方价 / 假设价', render: (r) => (r.estimated_amount ? `${fmtBill(r.official_amount)} / ${fmtBill(r.assumed_amount)}` : '—') },
    { title: '真实积分', render: (r) => fmtCredits(r) },
    { title: '峰谷日历', render: (r) => fmtCalendar(r.peak_calendar_covered) },
    { title: '已定价 token', render: (r) => (r.priced_token_ratio == null ? '—' : pct(r.priced_token_ratio)) },
  ], data.months, { emptyText: '该筛选条件下没有请求' });
  table($('billing-years'), [
    { title: '年份', render: (r) => esc(r.year) },
    { title: '请求', render: (r) => fmtInt(r.requests) },
    { title: '总 token', render: (r) => fmtTokens(r.total_tokens) },
    { title: '估算金额', render: (r) => (r.estimated_amount ? `${fmtBill(r.estimated_amount)} <span class=”tag est”>估</span>${r.pricing_partial ? ' <span class=”tag bad”>部分定价</span>' : ''}` : '<span class=”tag bad”>—</span>') },
    { title: '真实积分', render: (r) => fmtCredits(r) },
    { title: '峰谷日历', render: (r) => fmtCalendar(r.peak_calendar_covered) },
    { title: '已定价 token', render: (r) => (r.priced_token_ratio == null ? '—' : pct(r.priced_token_ratio)) },
  ], data.years, { emptyText: '该筛选条件下没有请求' });

  const applied = [state.filters.source && srcLabel(state.filters.source), state.filters.model, state.filters.project && ('项目 ' + state.filters.project)].filter(Boolean);
  const projectedText = p.projected == null ? '—' : fmtBill(p.projected);
  const appliedText = applied.length ? '，其余筛选生效：' + applied.join(' / ') : '';
  const calendarText = data.summary.peakCalendarVersions?.length ? data.summary.peakCalendarVersions.join(', ') : '无';
  const calendarUncovered = !data.summary.peakCalendarCovered && typeof data.summary.peakCalendarUncoveredRows === 'number' && data.summary.peakCalendarUncoveredRows > 0
    ? `，${fmtInt(data.summary.peakCalendarUncoveredRows)} 行按平价估算`
    : '';
  const calendarNote = data.summary.peakCalendarCovered ? '' : `，节假日日历未覆盖全部日期${calendarUncovered}`;
  state.viewSummary = `账单窗口：全部自然月（顶部时间筛选不适用${appliedText}） · 本月预测 ${projectedText} · 峰谷日历 ${calendarText}${calendarNote}`;
}

async function renderProject() {
  const data = await api(`/api/report?kind=project&${filterQuery()}&limit=100`);
  table($('project-table'), [
    { title: '项目', render: (r) => `${esc(r.display_name)}${r.unassigned ? '<span class="tag approx">未归属</span>' : ''}` },
    { title: '档案', render: (r) => `<button class="ghost-btn" data-project-archive="${esc(r.project_key)}">打开</button>` },
    { title: '请求数', render: (r) => fmtInt(r.requests) },
    { title: '来源数', render: (r) => fmtInt(r.sources) },
    { title: '会话数', render: (r) => fmtInt(r.sessions) },
    { title: '输入', render: (r) => fmtInt(r.input_tokens) },
    { title: '输出', render: (r) => fmtInt(r.output_tokens) },
    { title: '总 token', render: (r) => fmtInt(r.total_tokens) },
    { title: '估算占比', render: (r) => pct(r.estimated_ratio) },
    { title: '最近活动', render: (r) => esc(fmtTime(r.last_ts)) },
  ], data.rows, {
    onRowClick: (r) => (r.unassigned
      ? null
      : openDrill({ project: r.project_key }, '项目 ' + r.display_name + ' · 请求明细')),
  });
  renderStackedChart($('project-chart'), data.rows.filter((r) => !r.unassigned).slice(0, 12), {
    label: (r) => r.display_name,
    a: (r) => r.input_tokens,
    b: (r) => r.output_tokens,
  });
  state.viewSummary = `${fmtInt(data.summary.projects)} 个项目 · 未归属 ${fmtInt(data.summary.unassignedRequests)} 次请求`;
}

function renderKvGrid(host, items) {
  host.replaceChildren();
  for (const item of items) {
    const cell = document.createElement('div');
    cell.className = 'kv-item';
    const key = document.createElement('div');
    key.className = 'k';
    key.textContent = item.k;
    const value = document.createElement('div');
    value.className = 'v';
    value.textContent = item.v;
    cell.append(key, value);
    host.appendChild(cell);
  }
}

function projectArchiveQuery() {
  const params = new URLSearchParams();
  if (state.filters.range === 'custom') {
    if (state.filters.since) params.set('since', state.filters.since);
    if (state.filters.until) params.set('until', state.filters.until);
  } else {
    params.set('range', !state.filters.range || state.filters.range === 'all' ? '3650d' : state.filters.range);
  }
  return params;
}

function openProjectArchive(projectKey) {
  if (!projectKey) return;
  state.projectArchiveKey = projectKey;
  state.view = 'projects';
  syncNav();
  refreshView();
}

async function renderProjectArchive() {
  const directory = await api('/api/projects');
  const projects = directory.projects ?? [];
  const select = $('project-archive-select');
  select.replaceChildren();
  if (!projects.length) {
    $('project-archive-cards').replaceChildren();
    $('project-usage-summary').replaceChildren();
    $('project-cost-models').replaceChildren();
    $('project-sessions').replaceChildren();
    $('project-recap-summary').replaceChildren();
    $('project-recap-sessions').replaceChildren();
    $('project-todos').replaceChildren();
    $('project-memory').textContent = '暂无可对账的项目键；先采集用量或运行 lens recap。';
    $('project-archive-note').textContent = '项目目录为空';
    state.viewSummary = '暂无可对账项目';
    return;
  }
  for (const project of projects) {
    const option = document.createElement('option');
    option.value = project.project_key;
    option.textContent = project.display_name + ' · ' + project.domains.join(' + ');
    select.appendChild(option);
  }
  if (!projects.some((project) => project.project_key === state.projectArchiveKey)) {
    state.projectArchiveKey = projects[0].project_key;
  }
  select.value = state.projectArchiveKey;
  const params = projectArchiveQuery();
  params.set('key', state.projectArchiveKey);
  const data = await api(`/api/projects?${params}`);
  const usage = data.usage ?? {};
  const cost = usage.cost ?? {};
  const recap = data.recap ?? {};
  const currency = cost.currency ?? 'CNY';
  renderCards($('project-archive-cards'), [
    { k: '用量请求', raw: usage.project?.requests ?? null, fmt: (value) => value == null ? '—' : fmtInt(value), s: usage.status === 'no_data' ? '该窗口无用量' : '真实请求口径' },
    { k: '估算金额', raw: cost.estimatedAmount ?? null, fmt: (value) => value == null ? '—' : fmtMoney(value, currency), s: `币种 ${currency} · 未定价 ${fmtInt(cost.unpricedModels)} 模型` },
    { k: '真实积分', raw: cost.realCredits ?? null, fmt: (value) => fmtCreditValue(value, cost.creditsByUnit), s: '按积分单位展示，不折算金额' },
    { k: '复盘会话', raw: recap.summary?.sessions ?? null, fmt: (value) => value == null ? '—' : fmtInt(value), s: recap.status === 'no_data' ? '该窗口无复盘' : 'Qoder CN / DSH / 小浣熊结构计数' },
    { k: '记忆', raw: '未接入', fmt: (value) => value, s: '旧记忆中心已移除' },
  ]);
  renderKvGrid($('project-usage-summary'), [
    { k: '总 token', v: usage.project ? fmtTokens(usage.project.total_tokens) : '—' },
    { k: '输入', v: usage.project ? fmtTokens(usage.project.input_tokens) : '—' },
    { k: '输出', v: usage.project ? fmtTokens(usage.project.output_tokens) : '—' },
    { k: '会话', v: usage.project ? fmtInt(usage.project.sessions) : '—' },
    { k: '来源', v: usage.project ? fmtInt(usage.project.sources) : '—' },
    { k: '最近活动', v: usage.project ? fmtTime(usage.project.last_ts) : '—' },
  ]);
  table($('project-cost-models'), [
    { title: '模型', render: (r) => esc(r.model) },
    { title: '请求', render: (r) => fmtInt(r.requests) },
    { title: '总 token', render: (r) => fmtInt(r.total_tokens) },
    { title: '估算金额', render: (r) => fmtMoney(r.estimated_amount, currency) },
    { title: '真实积分', render: (r) => fmtCredits(r) },
  ], cost.models ?? [], { emptyText: usage.status === 'no_data' ? '该窗口无用量成本数据' : '没有模型成本明细' });
  table($('project-sessions'), [
    { title: '会话', render: (r) => esc(r.label || r.session_id) },
    { title: '来源', render: (r) => esc(srcLabel(r.source)) },
    { title: '请求', render: (r) => fmtInt(r.requests) },
    { title: '总 token', render: (r) => fmtInt(r.total_tokens) },
    { title: '积分', render: (r) => fmtCredits(r) },
    { title: '最近活动', render: (r) => esc(fmtTime(r.last_ts)) },
  ], usage.recent_sessions ?? [], {
    emptyText: usage.status === 'no_data' ? '该窗口无用量会话' : '没有最近会话',
    onRowClick: (r) => openDrill({ project: data.project_key, session: r.session_id, source: r.source }, '项目档案 · 请求明细'),
  });
  $('project-memory').textContent = data.memory?.message ?? '记忆源未接入。';
  renderKvGrid($('project-recap-summary'), [
    { k: '会话', v: recap.status === 'no_data' ? '—' : fmtInt(recap.summary?.sessions) },
    { k: '真人消息', v: recap.status === 'no_data' ? '—' : fmtInt(recap.summary?.human) },
    { k: '工具调用', v: recap.status === 'no_data' ? '—' : fmtInt(recap.summary?.tools) },
    { k: '改动', v: recap.status === 'no_data' ? '—' : fmtInt(recap.project?.edits) },
    { k: '涉及文件', v: recap.status === 'no_data' ? '—' : fmtInt(recap.project?.files) },
    { k: '活跃天', v: recap.status === 'no_data' ? '—' : fmtInt(recap.summary?.days) },
  ]);
  table($('project-recap-sessions'), [
    { title: '会话', render: (r) => esc(r.display_session_id || r.session_id) },
    { title: '来源', render: (r) => esc(srcLabel(r.source)) },
    { title: '模型', render: (r) => esc(r.model ?? '—') },
    { title: '消息', render: (r) => fmtInt(r.messages) },
    { title: '工具', render: (r) => fmtInt(r.tools) },
    { title: '改动', render: (r) => fmtInt(r.edits) },
    { title: '最近活动', render: (r) => esc(fmtTime(r.last_ts)) },
  ], recap.sessions ?? [], { emptyText: recap.status === 'no_data' ? '该窗口无复盘会话' : '没有复盘会话' });
  table($('project-todos'), [
    { title: '候选', render: (r) => esc(r.quote) },
    { title: '状态', render: (r) => todoStatusTag(r.status) },
    { title: '来源', render: (r) => esc(srcLabel(r.source)) },
    { title: '时间', render: (r) => esc(fmtTime(r.ts)) },
    { title: '会话', render: (r) => esc(String(r.displaySessionId || r.sessionId || '').slice(0, 8)) },
  ], recap.todos ?? [], { emptyText: '该窗口没有待办候选' });
  const windowNote = state.filters.range === 'all' ? '全部映射为近 3650 天 · ' : '';
  $('project-archive-note').textContent = windowNote + String(data.window?.days ?? 0) + ' 天窗口 · 精确项目键对齐 · 记忆源未接入';
  state.viewSummary = data.project_key + ' · 用量 ' + (usage.status === 'available' ? '有数据' : '无数据')
    + ' · 复盘 ' + (recap.status === 'available' ? '有数据' : '无数据') + ' · 仅时间筛选';
}

async function renderMatrix() {
  const data = await api(`/api/report?kind=matrix&${filterQuery()}&limit=100`);
  state.matrixData = data;
  const s = data.summary;
  const currency = s.currency ?? 'CNY';
  renderCards($('matrix-cards'), [
    { k: '项目数', raw: s.projects, fmt: fmtInt, s: `未归属 ${fmtInt(s.unassignedRequests)} 次请求` },
    { k: '估算金额', raw: s.estimatedAmount, fmt: (n) => fmtMoney(n, currency), s: `official ${fmtMoney(s.officialAmount, currency)} · assumed ${fmtMoney(s.assumedAmount, currency)}` },
    { k: '真实积分', raw: s.credits, fmt: () => fmtCreditValue(s.credits, s.creditsByUnit), s: '按积分单位展示，不折算金额' },
    { k: '已定价 token', raw: s.pricedTokenRatio, fmt: pct, s: `${fmtInt(s.unpricedModels)} 个未定价模型` },
  ]);
  const versionsText = s.priceVersions?.length ? s.priceVersions.join(', ') : '—';
  const fetchedText = s.priceFetchedAt ? String(s.priceFetchedAt).slice(0, 10) : '—';
  const sourcesText = s.priceSources?.length ? s.priceSources.join(' ; ') : '—';
  const calendarText = s.peakCalendarVersions?.length ? s.peakCalendarVersions.join(', ') : '无';
  const calendarUncovered = !s.peakCalendarCovered && typeof s.peakCalendarUncoveredRows === 'number' && s.peakCalendarUncoveredRows > 0
    ? `，${fmtInt(s.peakCalendarUncoveredRows)} 行按平价估算`
    : '';
  const calendarNote = s.peakSplit ? ` · 峰谷日历 ${calendarText}${s.peakCalendarCovered ? '' : `（未覆盖全部日期${calendarUncovered}）`}` : '';
  $('matrix-sub').textContent = `${rangeLabel()} · ${fmtInt(s.projects)} 个项目 · ${fmtInt(data.sources.length)} 个编辑器`;
  $('matrix-trace').textContent = `币种 ${currency} · 价格版本 ${versionsText} · 抓取 ${fetchedText} · 来源 ${sourcesText}${calendarNote}`;
  renderMatrixTable(data);
  state.viewSummary = `项目 ${fmtInt(s.projects)} · 估算 ${fmtMoney(s.estimatedAmount, currency)} · 未定价 ${fmtInt(s.unpricedModels)} 个模型`;
}

// Heat table: the cell background is the value's share of its column maximum,
// so "which editor burns this repo" is readable without reading every number.
function renderMatrixTable(data) {
  const host = $('matrix-table');
  const sources = data.sources ?? [];
  const rows = data.rows ?? [];
  const metric = state.mmMetric ?? 'total_tokens';
  const currency = data.summary?.currency ?? 'CNY';
  const fmt = metric === 'requests' ? fmtInt : metric === 'estimated_amount' ? (value) => fmtMoney(value, currency) : fmtTokens;
  const maxBySource = new Map(sources.map((source) => [source, Math.max(0, ...rows.map((row) => Number(row.by_source?.[source]?.[metric]) || 0))]));

  let html = '<table><thead><tr><th>项目</th>';
  for (const source of sources) html += `<th>${esc(srcLabel(source))}</th>`;
  html += '<th>合计</th><th>估算金额</th><th>积分</th><th>未定价 token</th></tr></thead><tbody>';
  rows.forEach((row, index) => {
    const tag = row.unassigned ? '<span class="tag approx">未归属</span>' : '';
    const unpricedTag = row.unpriced_tokens ? '<span class="tag est">含未定价</span>' : '';
    html += `<tr class="clickable" data-idx="${index}"><td>${esc(row.display_name)}${tag}${unpricedTag}</td>`;
    for (const source of sources) {
      const cell = row.by_source?.[source];
      const value = Number(cell?.[metric]) || 0;
      const pricedTokens = Number(cell?.priced_tokens) || 0;
      if (!cell || !value) {
        html += `<td class="heat-td" data-source="${esc(source)}"><span class="heat-cell unpriced">—</span></td>`;
      } else if (metric === 'estimated_amount' && pricedTokens === 0) {
        html += `<td class="heat-td" data-source="${esc(source)}"><span class="heat-cell unpriced">未定价</span></td>`;
      } else {
        const max = maxBySource.get(source) || 0;
        const heat = max > 0 ? Math.min(1, value / max) : 0;
        const style = `--heat:${(heat * 0.55).toFixed(3)}`;
        html += `<td class="heat-td" data-source="${esc(source)}"><span class="heat-cell" style="${style}">${fmt(value)}</span></td>`;
      }
    }
    html += `<td>${fmtTokens(row.total_tokens)}</td><td>${fmtMoney(row.estimated_amount, currency)}${row.partial ? ' <span class="tag bad">部分定价</span>' : ''}${row.peak_calendar_covered === false ? ' <span class="tag est">峰谷未覆盖</span>' : ''}</td><td>${fmtCredits(row)}</td><td>${fmtTokens(row.unpriced_tokens)}</td></tr>`;
  });
  html += '</tbody></table>';
  const finalHtml = rows.length ? html : '<div class="empty">当前筛选下没有项目</div>';
  // Same guard as table(): an identical heat table must not steal hover, the
  // pending cell click or the horizontal scroll from the user's cursor.
  if (host._html === finalHtml) return;
  host._html = finalHtml;
  const scrollLeft = host.scrollLeft;
  const scrollTop = host.scrollTop;
  host.innerHTML = finalHtml;
  host.scrollLeft = scrollLeft;
  host.scrollTop = scrollTop;
  host.querySelectorAll('tr.clickable').forEach((tr) => {
    tr.addEventListener('click', (event) => {
      const row = rows[Number(tr.dataset.idx)];
      const td = event.target.closest('td[data-source]');
      if (td) {
        openDrill({ project: row.project_key, source: td.dataset.source }, `${esc(row.display_name)} · ${esc(srcLabel(td.dataset.source))} · 请求明细`);
      } else {
        openDrill({ project: row.project_key }, `${esc(row.display_name)} · 请求明细`);
      }
    });
  });
}

async function renderSession() {
  const data = await api(`/api/report?kind=session&${filterQuery()}&limit=100`);
  table($('session-table'), [
    { title: '会话', render: (r) => `${esc(r.label)}${sessionActivityTag(r)}<span class="panel-sub"> ${esc(String(r.session_id).slice(0, 10))}…</span>` },
    { title: '编辑器', render: (r) => esc(srcLabel(r.source)) },
    { title: '请求数', render: (r) => requestCountCell(r) },
    { title: '输入', render: (r) => fmtInt(r.input_tokens) },
    { title: '输出', render: (r) => fmtInt(r.output_tokens) },
    { title: '总 token', render: (r) => fmtInt(r.total_tokens) },
    { title: '估算占比', render: (r) => pct(r.estimated_ratio) },
    { title: '开始', render: (r) => esc(fmtTime(r.first_ts)) },
    { title: '跨度', render: (r) => fmtMs(r.duration_ms) },
  ], data.rows, {
    onRowClick: (r) => { if (!r.activity_only) openDrill({ session: r.session_id, source: r.source }, '会话 ' + r.label + ' · 请求明细'); },
  });
  renderStackedChart($('session-chart'), data.rows.slice(0, 12), {
    label: (r) => String(r.label),
    a: (r) => r.input_tokens,
    b: (r) => r.output_tokens,
  });
  state.viewSummary = `${fmtInt(data.summary.sessions)} 个会话 · ${fmtInt(data.summary.totalRequests)} 次请求${data.summary.activitySessions ? ` · 豆包活动 ${fmtInt(data.summary.activitySessions)}` : ''}`;
}

function rangeToDays(range) {
  if (range === 'today') return 1;
  if (range === '7d') return 7;
  if (range === '30d') return 30;
  if (range === 'custom' && state.filters.since) {
    const since = Date.parse(state.filters.since);
    const until = state.filters.until ? Date.parse(state.filters.until) : Date.now();
    if (Number.isFinite(since) && Number.isFinite(until) && until > since) {
      return Math.max(1, Math.ceil((until - since) / 86400000));
    }
  }
  return 3650;
}

function todoStatusTag(status) {
  const labels = { candidate: '候选', confirmed: '已确认', done: '已完成', ignored: '已忽略' };
  return `<span class="tag todo-${esc(status || 'candidate')}">${esc(labels[status] || status || '候选')}</span>`;
}

function todoActions(todo) {
  const actions = [];
  if (todo.status === 'candidate') actions.push(['confirm', '确认'], ['ignore', '忽略']);
  if (todo.status === 'confirmed') actions.push(['complete', '完成'], ['ignore', '忽略']);
  if (todo.status !== 'candidate') actions.push(['undo', '撤销']);
  if (todo.status === 'done' || todo.status === 'ignored') actions.push(['reopen', '恢复候选']);
  return actions.map(([action, label]) => `<button class="ghost-btn" data-todo-action="${action}" data-todo-key="${esc(todo.key)}" data-todo-version="${esc(todo.version)}">${label}</button>`).join(' ');
}

function todoColumns() {
  return [
    { title: '候选', render: (r) => esc(r.quote) },
    { title: '状态', render: (r) => todoStatusTag(r.status) },
    { title: '来源', render: (r) => esc(srcLabel(r.source)) },
    { title: '时间', render: (r) => esc(fmtTime(r.ts)) },
    { title: '项目', render: (r) => esc(r.project ?? '—') },
    { title: '操作', render: (r) => `<div class="todo-actions">${todoActions(r)}<button class="ghost-btn" data-todo-audit="${esc(r.key)}">审计</button></div>` },
  ];
}

function syncTodoFilterOptions(data) {
  const sources = data.todoFacets?.sources ?? (data.bySource ?? []).map((row) => row.source);
  const projects = data.todoFacets?.projects ?? (data.projects ?? []).map((row) => row.project);
  let changed = false;
  for (const [id, values, key] of [['recap-todo-source', sources, 'source'], ['recap-todo-project', projects, 'project']]) {
    const select = $(id);
    const current = state.todoFilters[key];
    const next = values.includes(current) ? current : '';
    if (next !== current) changed = true;
    state.todoFilters[key] = next;
    select.innerHTML = `<option value="">全部</option>` + values.map((value) => `<option value="${esc(value)}">${esc(key === 'source' ? srcLabel(value) : value)}</option>`).join('');
    select.value = next;
  }
  return changed;
}

async function renderTodoAudit() {
  if (!state.todoAuditKey) {
    $('recap-todo-audit').replaceChildren();
    return;
  }
  const data = await api(`/api/recap/todos/audit?key=${esc(encodeURIComponent(state.todoAuditKey))}`);
  table($('recap-todo-audit'), [
    { title: '审计', render: (r) => `${esc(r.fromStatus)} → ${esc(r.toStatus)}` },
    { title: '动作', render: (r) => esc(r.action) },
    { title: '操作人', render: (r) => esc(r.operator) },
    { title: '时间', render: (r) => esc(fmtTime(r.createdAt)) },
  ], data.audit, { emptyText: '暂无状态变更' });
}

async function transitionTodo(action, key, version) {
  await api('/api/recap/todos', {
    method: 'POST',
    body: { todoKey: key, action, expectedVersion: version, operator: 'desktop-local' },
  });
  state.todoAuditKey = key;
  await renderRecap();
}

async function renderRecap() {
  const days = rangeToDays(state.filters.range);
  const params = new URLSearchParams({ days: String(days) });
  for (const [key, value] of Object.entries(state.todoFilters)) if (value) params.set(key, value);
  const data = await api(`/api/recap?${params}`);
  state.recapData = data;
  if (syncTodoFilterOptions(data)) {
    await renderRecap();
    return;
  }
  const t = data.totals;
  const mainSessions = t.sessions - t.subagentSessions;
  renderCards($('recap-cards'), [
    { k: '会话', raw: t.sessions, fmt: fmtInt, s: `主 ${fmtInt(mainSessions)} · 子代理 ${fmtInt(t.subagentSessions)}` },
    { k: '真人消息', raw: t.human, fmt: fmtInt, s: `近 ${days} 天 · 分源可核` },
    { k: '工具调用', raw: t.tools, fmt: fmtInt, s: 'Bash / Edit / Read …' },
    { k: '活跃天', raw: t.days, fmt: fmtInt, s: '有输入或工具调用' },
    { k: '项目', raw: data.projects.length, fmt: fmtInt, s: '窗口内有活动' },
    { k: '数据截止', raw: data.dataThrough ? fmtTime(data.dataThrough) : '—', fmt: (v) => v, s: data.dataThrough ? '采集水位' : '先运行 lens recap' },
  ]);
  $('recap-today-count').textContent = `${fmtInt(data.todayTodos?.length ?? 0)} 条今天新增且仍可处理`;
  table($('recap-today-todos'), todoColumns(), data.todayTodos ?? [], { emptyText: '今天没有待处理的候选或已确认事项' });
  table($('recap-todos'), todoColumns(), data.todos, { emptyText: '当前筛选下没有待办' });
  table($('recap-sources'), [
    { title: '来源', render: (r) => esc(srcLabel(r.source)) },
    { title: '会话', render: (r) => fmtInt(r.sessions) },
    { title: '真人消息', render: (r) => fmtInt(r.human) },
    { title: '工具调用', render: (r) => fmtInt(r.tools) },
    { title: '改动', render: (r) => fmtInt(r.edits) },
    { title: 'token', render: (r) => r.source === 'qoder' ? fmtInt(r.tokens) : '—' },
    { title: '口径', render: (r) => r.source === 'qoder' ? '可关联用量' : '仅结构计数' },
  ], data.bySource ?? [], { emptyText: '窗口内没有复盘源' });
  table($('recap-projects'), [
    { title: '项目', render: (r) => esc(r.project) },
    { title: '档案', render: (r) => `<button class="ghost-btn" data-project-archive="${esc(r.project)}">打开</button>` },
    { title: '会话', render: (r) => fmtInt(r.sessions) },
    { title: '子代理', render: (r) => fmtInt(r.subagentSessions) },
    { title: '消息', render: (r) => fmtInt(r.human) },
    { title: '工具', render: (r) => fmtInt(r.tools) },
    { title: '改动', render: (r) => fmtInt(r.edits) },
    { title: '文件', render: (r) => fmtInt(r.files) },
    { title: 'token', render: (r) => fmtInt(r.tokens) },
    { title: '活跃天', render: (r) => fmtInt(r.days) },
  ], data.projects);
  table($('recap-sessions'), [
    { title: '最近活动', render: (r) => esc(fmtTime(r.last_ts)) },
    { title: '来源', render: (r) => esc(srcLabel(r.source)) },
    { title: '类型', render: (r) => (r.subagent ? '子代理' : '主') },
    { title: '项目', render: (r) => esc(r.project) },
    { title: '模型', render: (r) => esc(r.model ?? '—') },
    { title: '消息', render: (r) => fmtInt(r.messages) },
    { title: '工具', render: (r) => fmtInt(r.tools) },
    { title: 'token', render: (r) => r.source === 'qoder' ? fmtInt(r.tokens) : '—' },
    { title: '改动 Top3', render: (r) => esc((r.top_files || []).map((f) => f.file.split('/').slice(-2).join('/') + '×' + f.count).join(', ') || '—') },
  ], data.sessions.slice(0, 50), { emptyText: '窗口内没有会话；先运行 node src/cli.mjs recap 采集' });
  table($('recap-skills'), [
    { title: '技能', render: (r) => esc(r.skill) },
    { title: '次数', render: (r) => fmtInt(r.usageCount) },
    { title: '最近使用', render: (r) => esc(fmtTime(r.lastUsedAt)) },
  ], data.skills, { emptyText: '没有技能计数器快照' });
  state.viewSummary = `${fmtInt(t.human)} 条真人消息 · ${fmtInt(t.tools)} 次工具调用 · ${fmtInt(data.todos.length)} 条筛选待办 · 今日 ${fmtInt(data.todayTodos?.length ?? 0)} 条`;
  await renderTodoAudit();
}

async function renderLatency() {
  const data = await api(`/api/report?kind=latency&${filterQuery()}`);
  table($('latency-table'), [
    { title: '编辑器', render: (r) => esc(srcLabel(r.source)) },
    { title: '请求数', render: (r) => fmtInt(r.requests) },
    { title: '首字均值', render: (r) => fmtMs(r.ttft?.avg) },
    { title: '首字 P50', render: (r) => fmtMs(r.ttft?.p50) },
    { title: '首字 P90', render: (r) => fmtMs(r.ttft?.p90) },
    { title: '速率均值', render: (r) => fmtTps(r.output_tps?.avg) },
    { title: '速率 P50', render: (r) => fmtTps(r.output_tps?.p50) },
    { title: '速率 P90', render: (r) => fmtTps(r.output_tps?.p90) },
    { title: '时长均值', render: (r) => fmtDuration(r.duration?.avg) },
    { title: '时长 P50', render: (r) => fmtDuration(r.duration?.p50) },
    { title: '时长 P90', render: (r) => fmtDuration(r.duration?.p90) },
    { title: '缓存命中率', render: (r) => pct(r.cache_hit_rate) },
    { title: '错误率', render: (r) => pct(r.error_rate) },
    { title: '估算占比', render: (r) => pct(r.estimated_ratio) },
  ], data.rows);
}

async function renderStatus() {
  const data = await api(`/api/report?kind=status&${filterQuery()}`);
  const s = data.summary;
  $('status-summary').textContent = `${rangeLabel()} · ${fmtInt(s.totalRequests)} 次请求 · 非完成 ${fmtInt(s.nonCompleted)}（${pct(s.nonCompletedRatio)}）· max_tokens 截断 ${fmtInt(s.truncated)}`;
  const sources = data.sources ?? [];
  let html = '<table><thead><tr><th>状态</th>';
  for (const source of sources) html += `<th>${esc(srcLabel(source))}</th>`;
  html += '<th>合计</th><th>截断</th></tr></thead><tbody>';
  for (const row of data.rows ?? []) {
    const abnormal = row.status !== 'completed' && row.status !== 'unknown';
    const truncCell = row.truncated ? fmtInt(row.truncated) : '—';
    html += `<tr><td class="mcell clickable" data-status="${esc(row.status)}">${esc(row.status)}${abnormal ? '<span class="tag bad">异常</span>' : ''}</td>`;
    for (const source of sources) {
      const n = row.bySource?.[source] ?? 0;
      html += n > 0
        ? `<td class="mcell clickable" data-status="${esc(row.status)}" data-source="${esc(source)}">${fmtInt(n)}</td>`
        : '<td class="mzero">0</td>';
    }
    html += `<td>${fmtInt(row.total)}</td><td>${truncCell}</td></tr>`;
  }
  html += '</tbody></table>';
  const host = $('status-matrix');
  if (host._html !== html) {
    host._html = html;
    const scrollLeft = host.scrollLeft;
    const scrollTop = host.scrollTop;
    host.innerHTML = html;
    host.scrollLeft = scrollLeft;
    host.scrollTop = scrollTop;
    host.querySelectorAll('td.mcell').forEach((td) => {
      td.addEventListener('click', () => {
        const extra = { status: td.dataset.status };
        if (td.dataset.source) extra.source = td.dataset.source;
        const label = td.dataset.source ? `${esc(srcLabel(td.dataset.source))} · ` : '';
        openDrill(extra, `${label}${esc(td.dataset.status)} 请求`);
      });
    });
  }
  table($('status-semantics'), [
    { title: '状态', render: (r) => esc(r.status) },
    { title: '语义', render: (r) => esc(r.semantics) },
    { title: '请求数', render: (r) => fmtInt(r.total) },
  ], data.rows ?? []);
  table($('status-truncated'), [
    { title: '编辑器', render: (r) => esc(srcLabel(r.source)) },
    { title: '截断请求', render: (r) => fmtInt(r.requests) },
  ], data.truncatedBySource ?? [], {
    onRowClick: (r) => openDrill({ 'stop-reason': 'max_tokens', source: r.source }, `${esc(srcLabel(r.source))} · max_tokens 截断请求`),
    emptyText: '当前筛选下没有 max_tokens 截断',
  });
}

// ---------- alerts view ----------

const ALERT_KIND_LABELS = { daily_budget: '日预算', request_tokens: '单请求 token', ttft: '首字时延', error_rate: '错误率' };
const THRESHOLD_LABELS = {
  requestTokens: ['单请求 token 上限', '单条请求总 token 超过即告警'],
  ttftMs: ['首字时延上限', '首字耗时超过即告警'],
  errorRate: ['错误率上限', '最近窗口非完成占比超过即告警'],
  errorRateWindow: ['错误率窗口', '错误率统计的最近请求数'],
  errorRateMinSample: ['错误率最小样本', '窗口内不足此数不告警'],
  cooldownMinutes: ['冷却间隔', '同类同源告警的最小间隔（分钟）'],
};

function fmtAlertValue(r) {
  if (r.kind === 'error_rate') return pct(r.value);
  if (r.kind === 'ttft') return fmtMs(r.value);
  return fmtInt(r.value);
}

function fmtAlertThreshold(r) {
  if (r.kind === 'error_rate') return pct(r.threshold);
  if (r.kind === 'ttft') return fmtMs(r.threshold);
  return fmtInt(r.threshold);
}

function fmtThresholdValue(r) {
  if (r.key === 'errorRate') return pct(r.value);
  if (r.key === 'ttftMs') return fmtMs(r.value);
  return fmtInt(r.value);
}

function syncAlertsMute() {
  const btn = $('alerts-mute');
  btn.classList.toggle('on', state.alertsMuted === true);
  btn.setAttribute('aria-checked', String(state.alertsMuted === true));
}

// Unread alerts are counted in the main process and broadcast to both windows;
// this renderer never invents its own number, so the float badge and the sidebar
// badge always agree.
function syncAlertsBadge(unread) {
  state.alertsNav = Math.max(0, Number(unread) || 0);
  const badge = $('alerts-nav-badge');
  badge.textContent = String(state.alertsNav);
  badge.hidden = state.alertsNav === 0;
}

function resetAlertsNav() {
  syncAlertsBadge(0);
  window.lens?.ackAlerts?.();
}

async function renderAlerts() {
  const data = await api('/api/alerts?limit=200');
  state.alertsMuted = data.muted === true;
  syncAlertsMute();
  const todayKey = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const todayCount = data.alerts.filter((a) => a.ts_local_day === todayKey).length;
  $('alerts-summary').textContent = `最近 ${fmtInt(data.alerts.length)} 条 · 今日 ${fmtInt(todayCount)} 条 · ${state.alertsMuted ? '通知已静音（历史照常记录）' : '通知开启'}`;
  table($('alerts-history'), [
    { title: '时间', render: (r) => esc(fmtTime(r.ts_utc)) },
    { title: '类型', render: (r) => esc(ALERT_KIND_LABELS[r.kind] ?? r.kind) },
    { title: '编辑器', render: (r) => esc(srcLabel(r.source)) },
    { title: '数值', render: (r) => fmtAlertValue(r) },
    { title: '阈值', render: (r) => fmtAlertThreshold(r) },
    { title: '说明', render: (r) => esc(r.message) },
  ], data.alerts ?? [], { emptyText: '暂无告警 · 阈值触发后在此留痕' });
  const rows = Object.entries(THRESHOLD_LABELS).map(([key, [label, desc]]) => ({
    key, label, desc, value: data.thresholds[key], def: data.defaults[key],
  }));
  for (const [source, budget] of Object.entries(data.thresholds.dailyTokenBudget ?? {})) {
    rows.push({ key: `dailyTokenBudget.${source}`, label: `日预算 · ${srcLabel(source)}`, desc: '该源今日总 token 超过即告警（每日一次）', value: budget, def: null });
  }
  table($('alerts-thresholds'), [
    { title: '阈值', render: (r) => esc(r.label) },
    { title: '当前值', render: (r) => fmtThresholdValue(r) },
    { title: '默认建议', render: (r) => esc(r.def === null ? '关闭' : r.def) },
    { title: '说明', render: (r) => esc(r.desc) },
  ], rows);
}

// ---------- rhythm / agent / composition / caliber views ----------

const DOW_LABELS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const ROLE_LABELS = {
  main: '主会话',
  main_turn: '主会话轮次',
  subagent: '子智能体',
  cli: '命令行',
  Explore: '探索代理',
  compact: '上下文压缩',
  session_title: '标题生成',
  unknown: '未提供',
};
function roleLabel(role) {
  return ROLE_LABELS[role] ?? '';
}

// Weekday and hour labels are formatters, not lookups, because the week grid
// labels its rows with real dates and the calendar grid labels its columns
// with month changes — three grids, one painting engine.
// The seven-day grid says only which weekday a row is: every weekday appears
// exactly once in a seven-day window, so a date next to it is noise. The
// calendar still needs full dates, so both formatters stay available.
function fmtWeekdayOf(day) {
  if (!day) return '';
  const parts = String(day).split('-');
  const utc = new Date(Date.UTC(Number(parts[0]) || 1970, (Number(parts[1]) || 1) - 1, Number(parts[2]) || 1));
  return DOW_LABELS[(utc.getUTCDay() + 6) % 7];
}

function fmtDayLabel(day) {
  if (!day) return '';
  const parts = String(day).split('-');
  const month = Number(parts[1]) || 0;
  const date = Number(parts[2]) || 0;
  const mm = String(month).padStart(2, '0');
  const dd = String(date).padStart(2, '0');
  return `${mm}-${dd} ${fmtWeekdayOf(day)}`;
}

function fmtHourOf(hour) {
  return String(hour).padStart(2, '0');
}

function readoutKey(row, col) {
  return `${row}:${col}`;
}

function rhythmReadout(dow, hour, cell) {
  const req = Number(cell?.requests) || 0;
  const tok = Number(cell?.total_tokens) || 0;
  const est = Number(cell?.estimated_requests) || 0;
  const dowLabel = DOW_LABELS[dow];
  const hourLabel = fmtHourOf(hour);
  return req
    ? `${dowLabel} ${hourLabel}:00–${hourLabel}:59 · ${fmtInt(req)} 次请求 · ${fmtTokens(tok)} · 估算占比 ${pct(req ? est / req : null)}`
    : `${dowLabel} ${hourLabel}:00 · 该时段无请求`;
}

function selectHeatCell(el, readoutId, gridId) {
  const row = Number(el.dataset.dow);
  const col = Number(el.dataset.hour);
  // Selection lives in state: a grid rebuild must re-apply it, not drop it.
  state.heatSel[gridId] = { row, col };
  const grid = el.closest('.heat-wrap');
  // Roving tabindex: the grid is one tab stop, so only the selected cell may
  // keep tabindex=0 after a move — otherwise Tab would wade through 168 cells.
  if (grid) grid.querySelectorAll('button.hcell.sel').forEach((n) => n.classList.remove('sel'));
  el.classList.add('sel');
  if (grid) {
    grid.querySelectorAll('button.hcell').forEach((c) => { c.tabIndex = c === el ? 0 : -1; });
    const readouts = grid._readouts;
    const text = readouts ? readouts.get(readoutKey(row, col)) : '';
    if (text) $(readoutId).textContent = text;
  }
}

// Arrow keys walk the grid one cell at a time and skip the calendar's padding
// cells, Home/End go to the ends of the row. The readout element is aria-live,
// so each move is announced without a second widget.
function nextHeatCell(grid, row, col, dRow, dCol) {
  const rows = Number(grid.dataset.rows) || 7;
  const cols = Number(grid.dataset.cols) || 24;
  let r = row;
  let c = col;
  for (let step = 0; step < rows * cols; step++) {
    r = (r + dRow + rows) % rows;
    c = (c + dCol + cols) % cols;
    const found = grid.querySelector(`button.hcell[data-dow="${r}"][data-hour="${c}"]`);
    if (found) return found;
  }
  return null;
}

function wireHeatKeys(grid) {
  if (grid._keyed) return;
  grid._keyed = true;
  grid.addEventListener('keydown', (event) => {
    const cell = event.target.closest('button.hcell');
    if (!cell) return;
    const row = Number(cell.dataset.dow);
    const col = Number(cell.dataset.hour);
    let next = null;
    switch (event.key) {
      case 'ArrowLeft': next = nextHeatCell(grid, row, col, 0, -1); break;
      case 'ArrowRight': next = nextHeatCell(grid, row, col, 0, 1); break;
      case 'ArrowUp': next = nextHeatCell(grid, row, col, -1, 0); break;
      case 'ArrowDown': next = nextHeatCell(grid, row, col, 1, 0); break;
      case 'Home':
      case 'End': {
        const inRow = [...grid.querySelectorAll(`button.hcell[data-dow="${row}"]`)];
        next = event.key === 'Home' ? inRow[0] : inRow[inRow.length - 1];
        break;
      }
      default: return;
    }
    if (!next) return;
    event.preventDefault();
    next.focus();
    next.click();
  });
}

// One painting engine for all three grids: they differ in row labels, column
// count and readout wording, not in how a cell is drawn, focused or announced.
function paintHeatGrid({
  gridId, cellId, rowCount, colCount, cells, metric, signature,
  rowLabel, headLabel, cellTitle, cellReadout, isPlaceholder = null, idleText,
}) {
  let max = 0;
  for (const c of cells) max = Math.max(max, Number(c?.[metric]) || 0);
  const grid = $(gridId);
  const sig = JSON.stringify([metric, rowCount, colCount, signature]);
  if (grid._sig === sig) return cells;
  grid._sig = sig;
  grid.dataset.metric = metric;
  grid.dataset.rows = String(rowCount);
  grid.dataset.cols = String(colCount);
  grid.style.setProperty('--heat-cols', String(colCount));
  grid._readouts = new Map();
  grid.replaceChildren();
  const head = document.createElement('div');
  head.className = 'heat-row heat-head';
  head.appendChild(document.createElement('span'));
  for (let c = 0; c < colCount; c++) {
    const s = document.createElement('span');
    s.textContent = headLabel(c);
    head.appendChild(s);
  }
  grid.appendChild(head);
  for (let r = 0; r < rowCount; r++) {
    const row = document.createElement('div');
    row.className = 'heat-row';
    const lab = document.createElement('span');
    lab.className = 'heat-dow';
    lab.textContent = rowLabel(r);
    row.appendChild(lab);
    for (let c = 0; c < colCount; c++) {
      const cell = cells[r * colCount + c];
      if (isPlaceholder && isPlaceholder(cell)) {
        // Padding before the window opens: a gap, not a zero-usage day.
        const gap = document.createElement('span');
        gap.className = 'hcell placeholder';
        gap.setAttribute('aria-hidden', 'true');
        row.appendChild(gap);
        continue;
      }
      const v = Number(cell?.[metric]) || 0;
      const el = document.createElement('button');
      el.type = 'button';
      el.className = 'hcell' + (v > 0 ? '' : ' zero');
      // sqrt scale: a few peak hours must not flatten every other cell to zero
      const t = max > 0 ? Math.sqrt(v / max) : 0;
      const color = spectrumColor(t);
      const css = color.css;
      const glow = color.glow;
      if (v > 0) {
        el.style.background = css;
        el.style.boxShadow = `0 0 ${(6 + t * 10).toFixed(1)}px ${glow}`;
      }
      const title = cellTitle(cell, r, c);
      el.title = title;
      el.setAttribute('aria-label', title);
      el.dataset.dow = String(r);
      el.dataset.hour = String(c);
      grid._readouts.set(readoutKey(r, c), cellReadout(cell, r, c));
      el.addEventListener('click', () => selectHeatCell(el, cellId, gridId));
      row.appendChild(el);
    }
    grid.appendChild(row);
  }
  // One tab stop for the whole grid, landing on the selected cell (or the
  // first real cell before any selection).
  const selected = state.heatSel[gridId];
  let target = null;
  if (selected) {
    const key = 'button.hcell[data-dow="' + selected.row + '"][data-hour="' + selected.col + '"]';
    target = grid.querySelector(key);
  }
  if (!target) target = grid.querySelector('button.hcell');
  grid.querySelectorAll('button.hcell').forEach((c) => { c.tabIndex = c === target ? 0 : -1; });
  if (target && selected) target.classList.add('sel');
  wireHeatKeys(grid);
  const readouts = grid._readouts;
  const text = selected && readouts ? readouts.get(readoutKey(selected.row, selected.col)) : '';
  $(cellId).textContent = text || idleText;
  return cells;
}

function renderHeatmapGrid(data, { gridId, subId, peakId, cellId, metric }) {
  const cells = data.rows ?? [];
  const painted = paintHeatGrid({
    gridId,
    cellId,
    rowCount: 7,
    colCount: 24,
    cells,
    metric,
    signature: [rangeLabel(), cells.map((c) => [Number(c?.requests) || 0, Number(c?.total_tokens) || 0, Number(c?.estimated_requests) || 0])],
    rowLabel: (r) => DOW_LABELS[r],
    headLabel: (c) => (c % 2 === 0 ? fmtHourOf(c) : ''),
    cellTitle: (cell, r, c) => {
      const hour = fmtHourOf(c);
      const req = Number(cell?.requests) || 0;
      const tok = Number(cell?.total_tokens) || 0;
      return `${DOW_LABELS[r]} ${hour}:00 · ${fmtInt(req)} 次请求 · ${fmtTokens(tok)}`;
    },
    cellReadout: (cell, r, c) => rhythmReadout(r, c, cell),
    idleText: '点击任意格子，查看该时段的请求与 token 读数',
  });
  const summary = data.summary ?? {};
  const totalRequests = Number(summary.totalRequests) || 0;
  const activeCells = Number(summary.activeCells) || 0;
  $(subId).textContent = `${rangeLabel()} · ${fmtInt(totalRequests)} 次请求 · ${fmtInt(activeCells)} 个活跃时段`;
  const peak = summary.peak;
  if (peak) {
    const peakDow = DOW_LABELS[peak.dow];
    const peakHour = fmtHourOf(peak.hour);
    const peakReq = Number(peak.requests) || 0;
    $(peakId).textContent = `峰值 ${peakDow} ${peakHour}:00 · ${fmtInt(peakReq)} 次`;
  } else {
    $(peakId).textContent = '当前筛选下无请求';
  }
  return painted;
}

// Fixed window: the last seven local days, whatever the filter bar says.
function renderWeekHeatGrid(data, { gridId, subId, peakId, cellId, metric }) {
  const cells = data.rows ?? [];
  const days = data.days ?? [];
  const painted = paintHeatGrid({
    gridId,
    cellId,
    rowCount: 7,
    colCount: 24,
    cells,
    metric,
    signature: [cells.map((c) => [Number(c?.requests) || 0, Number(c?.total_tokens) || 0, Number(c?.estimated_requests) || 0])],
    rowLabel: (r) => (days[r] ? fmtWeekdayOf(days[r]) : DOW_LABELS[r]),
    headLabel: (c) => (c % 2 === 0 ? fmtHourOf(c) : ''),
    cellTitle: (cell, r, c) => {
      const day = days[r] ? fmtWeekdayOf(days[r]) : DOW_LABELS[r];
      const hour = fmtHourOf(c);
      const req = Number(cell?.requests) || 0;
      const tok = Number(cell?.total_tokens) || 0;
      return `${day} ${hour}:00 · ${fmtInt(req)} 次请求 · ${fmtTokens(tok)}`;
    },
    cellReadout: (cell, r, c) => {
      const day = days[r] ? fmtWeekdayOf(days[r]) : DOW_LABELS[r];
      const hour = fmtHourOf(c);
      const req = Number(cell?.requests) || 0;
      const tok = Number(cell?.total_tokens) || 0;
      const est = Number(cell?.estimated_requests) || 0;
      return req
        ? `${day} ${hour}:00–${hour}:59 · ${fmtInt(req)} 次请求 · ${fmtTokens(tok)} · 估算占比 ${pct(est / req)}`
        : `${day} ${hour}:00 · 该时段无请求`;
    },
    idleText: '点击任意格子，查看该日该时段的请求与 token 读数',
  });
  const summary = data.summary ?? {};
  const totalRequests = Number(summary.totalRequests) || 0;
  const activeCells = Number(summary.activeCells) || 0;
  $(subId).textContent = `固定最近 7 天 · ${fmtInt(totalRequests)} 次请求 · ${fmtInt(activeCells)} 个活跃时段`;
  const peak = summary.peak;
  if (peak) {
    const peakDay = peak.day ? fmtWeekdayOf(peak.day) : DOW_LABELS[Number(peak.dow) || 0];
    const peakHour = fmtHourOf(peak.hour);
    const peakReq = Number(peak.requests) || 0;
    $(peakId).textContent = `峰值 ${peakDay} ${peakHour}:00 · ${fmtInt(peakReq)} 次`;
  } else {
    $(peakId).textContent = '最近 7 天没有请求';
  }
  return painted;
}

// Fixed window: six local months of calendar, Monday-first columns. When the
// panel is too narrow for twenty-seven readable columns we drop to the last
// three months; the report stays six months, this is a presentation choice.
const NARROW_CALENDAR_COLUMNS = 13;
const NARROW_CALENDAR_WIDTH = 640;
let calendarRepaint = null;
function renderCalendarGrid(data, { gridId, subId, peakId, cellId, metric }) {
  const allCells = data.rows ?? [];
  const rowCount = 7;
  const totalColumns = Number(data.columns) || Math.max(1, Math.ceil(allCells.length / rowCount));
  const width = $(gridId).clientWidth || 0;
  const narrow = width > 0 && width < NARROW_CALENDAR_WIDTH && totalColumns > NARROW_CALENDAR_COLUMNS;
  const colCount = narrow ? NARROW_CALENDAR_COLUMNS : totalColumns;
  const firstColumn = totalColumns - colCount;
  const cells = [];
  for (let r = 0; r < rowCount; r++) {
    for (let c = 0; c < colCount; c++) cells.push(allCells[r * totalColumns + firstColumn + c] ?? null);
  }
  const dayOfColumn = [];
  for (let c = 0; c < colCount; c++) {
    let day = null;
    for (let r = 0; r < rowCount; r++) {
      const cell = cells[r * colCount + c];
      if (cell && cell.day) { day = cell.day; break; }
    }
    dayOfColumn.push(day);
  }
  // A month label sits on the column where that month first appears.
  const monthOf = (day) => (day ? String(day).slice(0, 7) : '');
  const headLabel = (c) => {
    const day = dayOfColumn[c];
    if (!day) return '';
    const prev = c > 0 ? dayOfColumn[c - 1] : null;
    if (prev && monthOf(prev) === monthOf(day)) return '';
    return `${Number(String(day).slice(5, 7))}月`;
  };
  const painted = paintHeatGrid({
    gridId,
    cellId,
    rowCount,
    colCount,
    cells,
    metric,
    signature: [totalColumns, firstColumn, cells.map((c) => [Number(c?.requests) || 0, Number(c?.total_tokens) || 0, Number(c?.credits) || 0])],
    rowLabel: (r) => DOW_LABELS[r],
    headLabel,
    isPlaceholder: (cell) => !cell || cell.day === null || cell.in_window === false,
    cellTitle: (cell) => {
      const day = cell?.day ? fmtDayLabel(cell.day) : '窗口外';
      const req = Number(cell?.requests) || 0;
      const tok = Number(cell?.total_tokens) || 0;
      return `${day} · ${fmtInt(req)} 次请求 · ${fmtTokens(tok)}`;
    },
    cellReadout: (cell) => {
      const day = cell?.day ? fmtDayLabel(cell.day) : '窗口外';
      const req = Number(cell?.requests) || 0;
      const tok = Number(cell?.total_tokens) || 0;
      const inp = Number(cell?.input_tokens) || 0;
      const out = Number(cell?.output_tokens) || 0;
      const est = Number(cell?.estimated_requests) || 0;
      const credit = fmtCreditValue(cell?.credits ?? null, cell?.credits_by_unit ?? {});
      return `${day} · ${fmtInt(req)} 次请求 · 输入 ${fmtTokens(inp)} / 输出 ${fmtTokens(out)} / 合计 ${fmtTokens(tok)} · 估算占比 ${pct(req ? est / req : null)} · 积分 ${credit}`;
    },
    idleText: '悬停或点击任意格子，查看当天的请求、token 与积分读数',
  });
  // Totals describe what is on screen: in the narrow layout that is three
  // months, and quoting the six-month total beside it would not add up.
  let totalRequests = 0;
  let activeDays = 0;
  let peakCell = null;
  for (const cell of cells) {
    if (!cell || !cell.day) continue;
    const req = Number(cell.requests) || 0;
    totalRequests += req;
    if (req > 0) activeDays += 1;
    if (!peakCell || req > (Number(peakCell.requests) || 0)) peakCell = cell;
  }
  const windowLabel = narrow ? '固定最近 6 个月 · 窄窗显示最近 3 个月' : '固定最近 6 个月';
  $(subId).textContent = `${windowLabel} · ${fmtInt(totalRequests)} 次请求 · ${fmtInt(activeDays)} 个活跃日`;
  if (peakCell && Number(peakCell.requests) > 0) {
    const peakDay = fmtDayLabel(peakCell.day);
    const peakReq = Number(peakCell.requests) || 0;
    $(peakId).textContent = `峰值 ${peakDay} · ${fmtInt(peakReq)} 次`;
  } else {
    $(peakId).textContent = narrow ? '最近 3 个月没有请求' : '最近 6 个月没有请求';
  }
  // The resize handler repaints from this cache when the width crosses the
  // breakpoint; nothing else about the calendar depends on the viewport.
  calendarRepaint = { data, options: { gridId, subId, peakId, cellId, metric } };
  return painted;
}

async function renderRhythm() {
  const data = await api(`/api/report?kind=heatmap&${filterQuery()}`);
  const metric = state.rMetric === 'total_tokens' ? 'total_tokens' : 'requests';
  const fmt = metric === 'requests' ? fmtInt : fmtTokens;
  const cells = renderHeatmapGrid(data, {
    gridId: 'rhythm-grid',
    subId: 'rhythm-sub',
    peakId: 'rhythm-peak',
    cellId: 'rhythm-cell',
    metric,
  });
  const dowRows = DOW_LABELS.map((label, d) => ({
    label,
    v: cells.slice(d * 24, d * 24 + 24).reduce((a, c) => a + (Number(c[metric]) || 0), 0),
  }));
  const hourRows = Array.from({ length: 24 }, (_, h) => ({
    label: String(h).padStart(2, '0'),
    v: cells.reduce((a, c, idx) => (idx % 24 === h ? a + (Number(c[metric]) || 0) : a), 0),
  }));
  renderBarChart($('rhythm-dow-chart'), dowRows, { label: (r) => r.label, value: (r) => r.v, fmt, spectrum: true });
  renderBarChart($('rhythm-hour-chart'), hourRows, { label: (r) => r.label, value: (r) => r.v, fmt, spectrum: true });
  state.viewSummary = `${fmtInt(Number(data.summary?.activeCells) || 0)} 个活跃时段（周 × 时）`;
}

async function renderAgent() {
  const data = await api(`/api/report?kind=agent&${filterQuery()}&limit=100`);
  const rows = data.rows ?? [];
  const total = rows.reduce((a, r) => a + r.requests, 0);
  table($('agent-table'), [
    { title: '角色', render: (r) => `${esc(r.agent_role || '未提供')}${sessionActivityTag(r)}<span class="panel-sub"> ${esc(roleLabel(r.agent_role))}</span>` },
    { title: '请求数', render: (r) => requestCountCell(r) },
    { title: '占比', render: (r) => pct(total ? r.requests / total : null) },
    { title: '输入', render: (r) => fmtInt(r.input_tokens) },
    { title: '输出', render: (r) => fmtInt(r.output_tokens) },
    { title: '总 token', render: (r) => fmtInt(r.total_tokens) },
    { title: '首字均值', render: (r) => fmtMs(r.avg_ttft_ms) },
    { title: '速率均值 t/s', render: (r) => fmtTps(r.avg_output_tps) },
  ], rows, {
    onRowClick: (r) => { if (!r.activity_only) openDrill({ agent: r.agent_role }, '角色 ' + (r.agent_role || '未提供') + ' · 请求明细'); },
    emptyText: '当前筛选下没有角色数据',
  });
  renderHBarChart($('agent-chart'), rows, { label: (r) => r.agent_role || '未提供', value: (r) => r.requests });
  renderStackedChart($('agent-stack'), rows.slice(0, 12), {
    label: (r) => r.agent_role || '未提供',
    a: (r) => r.input_tokens,
    b: (r) => r.output_tokens,
  });
  state.viewSummary = `${fmtInt(rows.length)} 个角色 · ${fmtInt(total)} 次请求${rows.some((row) => row.activity_only) ? ' · 含豆包活动粗估·非账单' : ''}`;
}

function renderCompositionChart(el, rows) {
  if (!rows.length) return showEmpty(el);
  const chart = chartOf(el);
  if (!chart) return;
  chart.setOption({
    animationDuration: 420,
    animationDurationUpdate: 320,
    animationEasingUpdate: 'quarticOut',
    animationEasing: 'quarticOut',
    grid: { ...baseGrid(), bottom: 46, top: 30 },
    tooltip: { ...baseTooltip(), valueFormatter: (v) => fmtTokens(v) },
    legend: {
      top: 0,
      right: 0,
      itemWidth: 10,
      itemHeight: 10,
      icon: 'roundRect',
      textStyle: { color: CHART_THEME.muted, fontSize: 11 },
      data: ['缓存读', '新鲜输入', '输出'],
    },
    xAxis: {
      type: 'category',
      data: rows.map((r) => String(r.model_display || r.model_raw || '未知')),
      ...axisCommon(),
      splitLine: { show: false },
      axisLabel: {
        color: CHART_THEME.muted,
        fontSize: 10,
        fontFamily: CHART_THEME.dataFont,
        interval: 0,
        rotate: rows.length > 6 ? 24 : 0,
        formatter: (v) => (String(v).length > 14 ? `${String(v).slice(0, 13)}…` : v),
      },
    },
    yAxis: { type: 'value', ...axisCommon(), axisLabel: { color: CHART_THEME.muted, fontSize: 10, fontFamily: CHART_THEME.dataFont, formatter: (v) => fmtTokens(v) } },
    series: [
      { name: '缓存读', type: 'bar', stack: 'comp', data: rows.map((r) => Number(r.cache_read_tokens) || 0), barMaxWidth: 30, itemStyle: { color: CHART_THEME.est, shadowBlur: 7, shadowColor: CHART_THEME.estGlow } },
      { name: '新鲜输入', type: 'bar', stack: 'comp', data: rows.map((r) => Number(r.fresh_input_tokens) || 0), barMaxWidth: 30, itemStyle: { color: CHART_THEME.input, shadowBlur: 7, shadowColor: CHART_THEME.inputGlow } },
      { name: '输出', type: 'bar', stack: 'comp', data: rows.map((r) => Number(r.output_tokens) || 0), barMaxWidth: 30, itemStyle: { color: CHART_THEME.output, borderRadius: [4, 4, 0, 0], shadowBlur: 7, shadowColor: CHART_THEME.outputGlow } },
    ],
  });
}

async function renderComposition() {
  const data = await api(`/api/report?kind=composition&${filterQuery()}`);
  const bySource = data.bySource ?? [];
  const bars = $('comp-source-bars');
  bars.replaceChildren();
  for (const r of bySource) {
    const input = Number(r.input_tokens) || 0;
    const output = Number(r.output_tokens) || 0;
    const total = input + output;
    const cache = Number(r.cache_read_tokens) || 0;
    const fresh = Number(r.fresh_input_tokens) || 0;
    const row = document.createElement('div');
    row.className = 'comp-row';
    const lab = document.createElement('span');
    lab.className = 'comp-label';
    lab.textContent = srcLabel(r.source);
    const bar = document.createElement('div');
    bar.className = 'comp-bar';
    for (const [cls, v, name] of [['cache', cache, '缓存读'], ['in', fresh, '新鲜输入'], ['out', output, '输出']]) {
      const seg = document.createElement('span');
      seg.className = 'comp-seg ' + cls;
      const w = total ? (v / total) * 100 : 0;
      seg.style.width = w.toFixed(2) + '%';
      seg.title = `${name} ${fmtTokens(v)} · ${pct(total ? v / total : null)}`;
      bar.appendChild(seg);
    }
    const num = document.createElement('span');
    num.className = 'comp-num';
    num.textContent = fmtTokens(r.total_tokens);
    row.append(lab, bar, num);
    bars.appendChild(row);
  }
  if (!bySource.length) bars.innerHTML = '<div class="empty">暂无数据</div>';
  table($('comp-table'), [
    { title: '编辑器', render: (r) => `${esc(srcLabel(r.source))}${sourceTag(r)}` },
    { title: '请求数', render: (r) => requestCountCell(r) },
    { title: '输入', render: (r) => fmtInt(r.input_tokens) },
    { title: '缓存读', render: (r) => fmtInt(r.cache_read_tokens) },
    { title: '新鲜输入', render: (r) => fmtInt(r.fresh_input_tokens) },
    { title: '输出', render: (r) => fmtInt(r.output_tokens) },
    { title: '推理', render: (r) => fmtInt(r.reasoning_tokens) },
    { title: '缓存命中率', render: (r) => pct(r.cache_hit_rate) },
    { title: '推理占输出', render: (r) => pct(r.reasoning_ratio) },
    { title: '总 token', render: (r) => fmtInt(r.total_tokens) },
  ], bySource);
  renderCompositionChart($('comp-model-chart'), data.byModel ?? []);
  const summary = data.summary ?? {};
  state.viewSummary = `${fmtInt(bySource.length)} 个编辑器 · 模型 Top ${fmtInt(summary.models)}`;
}

async function renderCaliber() {
  const data = await api(`/api/report?kind=reconcile&${filterQuery()}`);
  const perSource = data.perSource ?? [];
  const quality = data.quality ?? [];
  const totalReq = perSource.reduce((a, r) => a + r.requests, 0);
  const sumQ = (tq, tim) => quality
    .filter((q) => (!tq || q.token_quality === tq) && (!tim || q.timing_quality === tim))
    .reduce((a, q) => a + q.requests, 0);
  const recorded = sumQ('recorded', null);
  const estimated = sumQ('estimated', null);
  const exact = sumQ(null, 'exact');
  renderCards($('cal-cards'), [
    { k: '请求数', raw: totalReq, fmt: fmtInt, s: rangeLabel() },
    { k: '真实口径', raw: totalReq ? recorded / totalReq : null, fmt: pct, s: `${fmtInt(recorded)} 次请求有真实用量` },
    { k: '估算口径', raw: totalReq ? estimated / totalReq : null, fmt: pct, s: `${fmtInt(estimated)} 次请求由链尾反推` },
    { k: '精确时序', raw: totalReq ? exact / totalReq : null, fmt: pct, s: '其余为近似时序' },
    { k: '采集来源', raw: perSource.length, fmt: fmtInt, s: '区间内有数据的编辑器' },
  ]);
  const bars = $('cal-coverage');
  bars.replaceChildren();
  for (const r of perSource) {
    const est = quality.filter((q) => q.source === r.source && q.token_quality === 'estimated').reduce((a, q) => a + q.requests, 0);
    const rec = Math.max(0, r.requests - est);
    const total = r.requests;
    const row = document.createElement('div');
    row.className = 'comp-row';
    const lab = document.createElement('span');
    lab.className = 'comp-label';
    lab.textContent = srcLabel(r.source);
    const bar = document.createElement('div');
    bar.className = 'comp-bar';
    for (const [cls, v, name] of [['out', rec, '真实'], ['cache', est, '估算']]) {
      const seg = document.createElement('span');
      seg.className = 'comp-seg ' + cls;
      const w = total ? (v / total) * 100 : 0;
      seg.style.width = w.toFixed(2) + '%';
      seg.title = `${name} ${fmtInt(v)} 次 · ${pct(total ? v / total : null)}`;
      bar.appendChild(seg);
    }
    const num = document.createElement('span');
    num.className = 'comp-num';
    num.textContent = fmtInt(r.requests);
    row.append(lab, bar, num);
    bars.appendChild(row);
  }
  if (!perSource.length) bars.innerHTML = '<div class="empty">暂无数据</div>';
  table($('cal-quality'), [
    { title: '编辑器', render: (r) => esc(srcLabel(r.source)) },
    { title: 'token 口径', render: (r) => qualityTag(r.token_quality) || esc(r.token_quality) },
    { title: '时序口径', render: (r) => (r.timing_quality === 'exact' ? '<span class="tag rec">精确</span>' : timingTag(r.timing_quality) || esc(r.timing_quality || '—')) },
    { title: '请求数', render: (r) => fmtInt(r.requests) },
    { title: '占比', render: (r) => pct(totalReq ? r.requests / totalReq : null) },
  ], quality, {
    onRowClick: (r) => openDrill({ source: r.source, quality: r.token_quality }, '口径 ' + srcLabel(r.source) + ' / ' + (r.token_quality || '未知') + ' · 请求明细'),
    emptyText: '当前筛选下没有口径数据',
  });
  const calRows = data.calibration ?? [];
  const calibratedModels = new Set(calRows.map((r) => r.model_raw));
  const unsampled = (data.estimatedModels ?? [])
    .filter((m) => !calibratedModels.has(m.model_raw))
    .map((m) => ({ model_raw: m.model_raw, direction: 'in', factor: null, sample_count: 0, dev_mean: null, dev_p50: null, dev_p90: null, version: null }));
  table($('cal-calibration'), [
    { title: '模型', render: (r) => esc(r.model_raw) },
    { title: '方向', render: (r) => (r.direction === 'in' ? '输入' : '输出') },
    { title: '因子', render: (r) => fmtFactor(r.factor) },
    { title: '样本数', render: (r) => fmtInt(r.sample_count) },
    { title: '偏差均值', render: (r) => fmtDev(r.dev_mean) },
    { title: '偏差 P50', render: (r) => fmtDev(r.dev_p50) },
    { title: '偏差 P90', render: (r) => fmtDev(r.dev_p90) },
    { title: '版本', render: (r) => esc(r.version ?? '—') },
  ], [...calRows, ...unsampled], { emptyText: '当前没有估算模型，也没有校准因子' });
  table($('cal-runs'), [
    { title: '来源', render: (r) => esc(srcLabel(r.source)) },
    { title: '开始', render: (r) => esc(fmtTime(r.started_at)) },
    { title: '文件', render: (r) => fmtInt(r.files_scanned) },
    { title: '新增', render: (r) => fmtInt(r.rows_new) },
    { title: '重复', render: (r) => fmtInt(r.rows_dup) },
    { title: '坏行', render: (r) => fmtInt(r.rows_bad) },
    { title: '结果', render: (r) => (r.error ? `<span class="cal-err">${esc(r.error)}${r.error_count > 1 ? ` ×${fmtInt(r.error_count)}` : ''}</span>` : '<span class="tag rec">ok</span>') },
  ], data.recentIngestRuns ?? [], { emptyText: '还没有采集运行记录' });
  table($('cal-states'), [
    { title: '来源', render: (r) => esc(srcLabel(r.source)) },
    { title: '最近成功', render: (r) => esc(fmtTime(r.last_ok_at)) },
    { title: '最近错误', render: (r) => (r.last_error ? `<span class="cal-err">${esc(r.last_error)}</span>` : '—') },
    { title: '更新', render: (r) => esc(fmtTime(r.updated_at)) },
  ], data.sourceStates ?? [], { emptyText: '还没有来源状态' });
  state.viewSummary = `${fmtInt(perSource.length)} 个来源 · 真实 ${pct(totalReq ? recorded / totalReq : null)}`;
}

// ---------- collectors management view ----------

const COL_STATE = {
  ok: ['正常', 'rec'],
  error: ['错误', 'bad'],
  partial: ['部分失败', 'approx'],
  unavailable: ['不可用', 'approx'],
  empty: ['未检测到日志', 'est'],
  idle: ['待采集', 'est'],
  disabled: ['已停用', 'off'],
};
let collectorsCache = new Map();

const RUNS_COLUMNS = [
  { title: '开始', render: (r) => esc(fmtTime(r.startedAt)) },
  { title: '文件', render: (r) => fmtInt(r.filesScanned) },
  { title: '读取', render: (r) => fmtBytes(r.bytesRead) },
  { title: '新增', render: (r) => fmtInt(r.rowsNew) },
  { title: '重复', render: (r) => fmtInt(r.rowsDup) },
  { title: '坏行', render: (r) => fmtInt(r.rowsBad) },
  { title: '结果', render: (r) => (r.error ? `<span class="cal-err">${esc(r.error)}${r.errorCount > 1 ? ` ×${fmtInt(r.errorCount)}` : ''}</span>` : '<span class="tag rec">ok</span>') },
];
function fillRuns(host, source) {
  table(host, RUNS_COLUMNS, collectorsCache.get(source) ?? [], { emptyText: '还没有运行记录' });
}

function riskCard(title, text, tone, action = null) {
  const card = document.createElement('article');
  card.className = `risk-card ${tone}`;
  const head = document.createElement('div');
  head.className = 'risk-head';
  const dot = document.createElement('span');
  dot.className = 'risk-dot';
  dot.setAttribute('aria-hidden', 'true');
  const heading = document.createElement('strong');
  heading.textContent = title;
  head.append(dot, heading);
  const body = document.createElement('p');
  body.className = 'risk-text';
  body.textContent = text;
  card.append(head, body);
  if (action) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'ghost-btn risk-action';
    button.dataset.action = action;
    button.textContent = '立即备份';
    card.appendChild(button);
  }
  return card;
}

function renderRiskCards(risks) {
  const host = $('col-risks');
  if (!host) return;
  host.replaceChildren();
  if (!risks) return;
  const backup = risks.backup ?? {};
  const snapshotCount = Number(backup.snapshotCount) || 0;
  const backupReady = backup.enabled === true && snapshotCount > 0;
  const backupTitle = backup.enabled ? (backupReady ? '备份已开启' : '备份已开启 · 等待首份快照') : '备份未开启';
  const backupText = snapshotCount > 0
    ? `最近快照 ${fmtTime(backup.latestSnapshotAt)} · 共 ${fmtInt(snapshotCount)} 份`
    : '中心库没有自动快照；误删后历史无法恢复。';
  const backupCard = riskCard(backupTitle, backupText, backupReady ? 'success' : 'warning', 'backup');
  backupCard.querySelector('.risk-action').textContent = backupReady ? '立即备份' : '一键开启备份';
  if (risks.firstRun) {
    const tag = document.createElement('span');
    tag.className = 'tag bad';
    tag.textContent = '首启风险';
    backupCard.querySelector('.risk-head').appendChild(tag);
  }

  const window = risks.sourceWindow ?? {};
  const sources = Array.isArray(window.sources) ? window.sources : [];
  const sourceCard = riskCard(
    '源日志窗口有限',
    '已入库历史从各源最早事件开始；源清理后不会补采。',
    risks.firstRun ? 'warning' : 'info',
  );
  const list = document.createElement('div');
  list.className = 'risk-sources';
  for (const source of sources.slice(0, 4)) {
    const row = document.createElement('div');
    row.className = 'risk-source';
    const name = document.createElement('span');
    name.textContent = source.label || source.id;
    const at = document.createElement('span');
    at.textContent = source.earliestEventAt ? fmtTime(source.earliestEventAt) : '尚无入库';
    row.append(name, at);
    list.appendChild(row);
  }
  if (sources.length > 4) {
    const more = document.createElement('div');
    more.className = 'risk-more';
    more.textContent = `另有 ${fmtInt(sources.length - 4)} 个来源`;
    list.appendChild(more);
  }
  sourceCard.appendChild(list);
  host.append(backupCard, sourceCard);
}

async function loadRestoreSnapshots() {
  const select = $('restore-snapshot');
  const note = $('restore-preview-note');
  const button = $('restore-preview');
  if (!select || !window.lens?.listRestoreSnapshots) return;
  try {
    const result = await window.lens.listRestoreSnapshots();
    if (!result?.ok) throw new Error(result?.error ?? '无法读取快照');
    const snapshots = result.snapshots ?? [];
    const current = select.value;
    select.replaceChildren();
    if (!snapshots.length) {
      const option = document.createElement('option');
      option.value = '';
      option.textContent = '暂无快照';
      select.appendChild(option);
      button.disabled = true;
      note.textContent = '还没有可恢复快照';
      return;
    }
    for (const snapshot of snapshots) {
      const option = document.createElement('option');
      option.value = snapshot.path;
      option.textContent = `${esc(snapshot.name)} · ${fmtBytes(snapshot.bytes)} · ${fmtTime(snapshot.mtime)}`;
      select.appendChild(option);
    }
    button.disabled = false;
    select.value = snapshots.some((snapshot) => snapshot.path === current) ? current : snapshots[0].path;
  } catch (error) {
    button.disabled = true;
    note.textContent = `快照读取失败：${error?.message ?? error}`;
  }
}

// ---------- M61 cloud backup ----------
// The cadence is a closed list because the main process drives one timer; keep
// these labels in step with SYNC_INTERVALS in src/store/offsite-sync.mjs.
const OFFSITE_INTERVAL_LABELS = { 0: '关闭', 5: '每 5 分钟', 15: '每 15 分钟', 30: '每 30 分钟', 60: '每 1 小时', 1440: '每 1 天' };

function offsiteIntervalLabel(minutes) {
  return OFFSITE_INTERVAL_LABELS[Number(minutes) || 0] ?? '关闭';
}

async function loadOffsite(prefix = '') {
  const note = $('offsite-note');
  if (!note || !window.lens?.getOffsiteSettings) return;
  try {
    const result = await window.lens.getOffsiteSettings();
    if (!result?.ok) throw new Error(result?.error ?? '无法读取云端备份设置');
    const settings = result.settings ?? {};
    if ($('offsite-repo')) $('offsite-repo').value = settings.repo ?? '';
    if ($('offsite-branch')) $('offsite-branch').value = settings.branch ?? 'main';
    if ($('offsite-keep')) $('offsite-keep').value = String(settings.keep ?? 4);
    if ($('offsite-pass')) $('offsite-pass').value = settings.passphraseFile ?? '';
    if ($('offsite-interval')) $('offsite-interval').value = String(settings.intervalMinutes ?? 0);
    const status = offsiteStatusText(result.status, settings, result.autoSync);
    note.textContent = [prefix, status].filter(Boolean).join(' · ');
  } catch (error) {
    note.textContent = `云端设置读取失败：${error?.message ?? error}`;
  }
}

function offsiteStatusText(status, settings, autoSync) {
  const parts = [];
  if (!status) parts.push(settings?.repo ? '已配置私有仓，尚未同步' : '未配置云端备份');
  else if (!status.initialized) parts.push('尚未初始化（首次同步会创建 staging 仓）');
  else {
    const count = Array.isArray(status.snapshots) ? fmtInt(status.snapshots.length) : '0';
    parts.push(`最近 ${esc(status.lastCommit ?? '无提交')} · 远端 ${count} 份密文${esc(status.dirty ? ' · 工作树有未提交变更' : '')}`);
  }
  const minutes = autoSync?.intervalMinutes ?? settings?.intervalMinutes ?? 0;
  if (!minutes) parts.push('自动同步已关闭');
  else if (autoSync?.nextRunAt) parts.push(`自动同步 ${esc(offsiteIntervalLabel(minutes))}（下次 ${fmtTime(autoSync.nextRunAt)}）`);
  else parts.push(`自动同步 ${esc(offsiteIntervalLabel(minutes))}（客户端启动后计时）`);
  return parts.join(' · ');
}

async function saveOffsite(event) {
  const note = $('offsite-note');
  const button = event?.currentTarget ?? $('offsite-save');
  if (!window.lens?.saveOffsiteSettings) return;
  const newPassphrase = $('offsite-pass-new')?.value ?? '';
  button.disabled = true;
  note.textContent = '正在保存…';
  try {
    const result = await window.lens.saveOffsiteSettings({
      repo: $('offsite-repo')?.value ?? '',
      branch: $('offsite-branch')?.value ?? 'main',
      keep: Number($('offsite-keep')?.value) || 4,
      passphraseFile: $('offsite-pass')?.value ?? '',
      intervalMinutes: Number($('offsite-interval')?.value) || 0,
      passphrase: newPassphrase,
    });
    if (!result?.ok) throw new Error(result?.error ?? '保存失败');
    // The value went to the main process and the file; drop it from the page.
    if ($('offsite-pass-new')) $('offsite-pass-new').value = '';
    // Windows paths arrive with backslashes; esc() would double them on screen.
    const writtenFile = result.settings.passphraseFile ? String(result.settings.passphraseFile).replace(/\\/g, '/') : '';
    const wrote = newPassphrase.trim() !== '';
    note.textContent = `设置已保存 · ${esc(result.settings.repo)} · 自动同步${esc(offsiteIntervalLabel(result.settings.intervalMinutes))}`;
    await loadOffsite(wrote && writtenFile ? `口令已写入 ${esc(writtenFile)}` : '');
  } catch (error) {
    note.textContent = `保存失败：${error?.message ?? error}`;
  } finally {
    button.disabled = false;
  }
}

async function syncOffsite(event) {
  const note = $('offsite-note');
  const button = event?.currentTarget ?? $('offsite-sync');
  if (!window.lens?.syncOffsite) return;
  button.disabled = true;
  note.textContent = '正在生成快照、加密并推送（后台同步中，界面可继续使用）…';
  try {
    const result = await window.lens.syncOffsite();
    if (!result?.ok) throw new Error(result?.error ?? '同步失败');
    const { envelope, bytes, pruned, merge } = result.result ?? {};
    const merged = merge?.pulled?.imported ?? [];
    const mergedCount = merged.length;
    const added = merged.reduce((sum, item) => sum + (item.inserted ?? 0), 0);
    const conflicts = merged.reduce((sum, item) => sum + (item.conflicts ?? 0), 0);
    const conflictText = conflicts ? `，${fmtInt(conflicts)} 冲突` : '';
    const mergeNote = merge?.ok === false
      ? ` · 分片合并失败：${esc(String(merge.error ?? ''))}`
      : mergedCount
        ? ` · 合并 ${mergedCount} 份分片（+${fmtInt(added)} 行${conflictText}）`
        : ' · 无待合并分片';
    note.textContent = `已推送 ${envelope} · ${fmtBytes(bytes)}${pruned?.length ? ` · 清理 ${pruned.length} 份旧密文` : ''}${mergeNote}`;
    await loadRestoreSnapshots();
    await loadOffsite();
  } catch (error) {
    note.textContent = `同步失败：${error?.message ?? error}`;
  } finally {
    button.disabled = false;
  }
}

async function pullOffsiteSnapshots(event) {
  const note = $('offsite-note');
  const button = event?.currentTarget ?? $('offsite-pull');
  if (!window.lens?.pullOffsite) return;
  button.disabled = true;
  note.textContent = '正在拉取远端快照…';
  try {
    const result = await window.lens.pullOffsite();
    if (!result?.ok) throw new Error(result?.error ?? '拉取失败');
    const snapshots = result.snapshots ?? [];
    const select = $('offsite-snapshot');
    const download = $('offsite-download');
    select.replaceChildren();
    if (!snapshots.length) {
      const option = document.createElement('option');
      option.value = '';
      option.textContent = '远端还没有快照';
      select.appendChild(option);
      if (download) download.disabled = true;
    } else {
      for (const snapshot of snapshots) {
        const option = document.createElement('option');
        option.value = snapshot.file;
        option.dataset.sha = snapshot.plainSha256 ?? '';
        option.textContent = `${esc(snapshot.file.split('/').pop())} · ${fmtBytes(snapshot.bytes)} · ${fmtTime(snapshot.createdAt)}`;
        select.appendChild(option);
      }
      if (download) download.disabled = false;
    }
    note.textContent = `已拉取 ${fmtInt(snapshots.length)} 份远端快照`;
  } catch (error) {
    note.textContent = `拉取失败：${error?.message ?? error}`;
  } finally {
    button.disabled = false;
  }
}

async function downloadOffsiteSnapshot(event) {
  const note = $('offsite-note');
  const button = event?.currentTarget ?? $('offsite-download');
  const select = $('offsite-snapshot');
  const file = select?.value;
  if (!file || !window.lens?.downloadOffsiteSnapshot) return;
  button.disabled = true;
  note.textContent = '正在解密到本地备份目录…';
  try {
    const selected = select.options[select.selectedIndex];
    const result = await window.lens.downloadOffsiteSnapshot({ file, plainSha256: selected?.dataset?.sha || null });
    if (!result?.ok) throw new Error(result?.error ?? '下载失败');
    note.textContent = `已解密到 ${esc(result.path)}，可在上方恢复向导中检查并恢复`;
    await loadRestoreSnapshots();
  } catch (error) {
    note.textContent = `下载失败：${error?.message ?? error}`;
  } finally {
    button.disabled = false;
  }
}

// The main process owns the timer; this only renders what it reports, so a
// background push is visible without the user re-opening the panel.
function onOffsiteAutoSync(payload) {
  if (!payload || !$('offsite-note')) return;
  if (payload.skipped) {
    void loadOffsite('自动同步跳过：上一次同步还在进行');
    return;
  }
  let mergeText = '';
  if (payload.merge) {
    const pulled = Number(payload.merge.pulled) || 0;
    const added = Number(payload.merge.added) || 0;
    const conflicts = Number(payload.merge.conflicts) || 0;
    const conflictText = conflicts ? `，${fmtInt(conflicts)} 冲突` : '';
    mergeText = ` · 合并 ${fmtInt(pulled)} 份分片（+${fmtInt(added)} 行${conflictText}）`;
  }
  void loadOffsite(payload.ok
    ? `自动同步已推送 ${esc(payload.envelope ?? '')}${mergeText}`
    : `自动同步失败：${esc(payload.error ?? '未知错误')}`);
  if (payload.ok) void loadRestoreSnapshots();
}

function renderRestorePreview(preview) {
  const details = $('restore-preview-details');
  const note = $('restore-preview-note');
  const backup = preview.backup;
  const current = preview.current;
  renderKvGrid(details, [
    { k: '完整性', v: backup.integrity === 'ok' ? '通过' : '失败' },
    { k: '快照 schema', v: 'v' + fmtInt(backup.schemaVersion) + (backup.needsMigration ? ' · 恢复后需迁移' : '') },
    { k: '当前 schema', v: current ? 'v' + fmtInt(current.summary.schemaVersion) : '无当前库' },
    { k: '快照请求数', v: fmtInt(backup.summary.counts.usage_event) },
    { k: '当前请求数', v: current ? fmtInt(current.summary.counts.usage_event) : '—' },
    { k: '目标库', v: preview.target },
    { k: '服务状态', v: preview.serve?.running ? '运行中（预览不停止）' : '已停止' },
  ]);
  note.textContent = preview.canApply
    ? '预览完成；确认覆盖风险后可执行恢复。'
    : 'serve 正在运行；请先停止后台服务，再重新检查。';
}

function updateRestoreButtons() {
  const apply = $('restore-apply');
  const confirm = $('restore-confirm');
  if (apply && confirm) apply.disabled = !state.restorePreview?.canApply || !state.restorePreviewToken || !confirm.checked;
  const rollback = $('restore-rollback');
  const restart = $('restore-restart');
  if (rollback) {
    rollback.hidden = !state.restoreSafetyPath;
    rollback.disabled = !state.restoreSafetyPath || !confirm?.checked;
  }
  if (restart) restart.hidden = !state.restoreCompleted;
}

async function previewSelectedRestore() {
  const select = $('restore-snapshot');
  const button = $('restore-preview');
  const note = $('restore-preview-note');
  const details = $('restore-preview-details');
  const snapshotPath = select?.value;
  if (!snapshotPath || !window.lens?.previewRestore) return;
  button.disabled = true;
  note.textContent = '检查中…';
  details.replaceChildren();
  try {
    const result = await window.lens.previewRestore(snapshotPath);
    if (!result?.ok) throw new Error(result?.error ?? '预览失败');
    if ($('restore-snapshot').value !== snapshotPath) return;
    state.restorePreview = result.preview;
    state.restorePreviewToken = result.previewToken ?? '';
    state.restoreCompleted = false;
    renderRestorePreview(result.preview);
  } catch (error) {
    state.restorePreview = null;
    state.restorePreviewToken = '';
    note.textContent = `预览失败：${error?.message ?? error}`;
  } finally {
    button.disabled = false;
    updateRestoreButtons();
  }
}

async function stopServeForRestore() {
  const button = $('restore-stop');
  const note = $('restore-preview-note');
  if (!window.lens?.stopServe) return;
  button.disabled = true;
  note.textContent = '正在停止后台服务…';
  try {
    const result = await window.lens.stopServe();
    if (!result?.ok) throw new Error(result?.error ?? '停止服务失败');
    note.textContent = result.stopped ? '服务已停止，重新检查快照…' : '当前没有运行中的服务，重新检查快照…';
    await previewSelectedRestore();
  } catch (error) {
    note.textContent = `停止服务失败：${error?.message ?? error}`;
  } finally {
    button.disabled = false;
  }
}

async function applyRestoreSnapshot(snapshotPath) {
  const button = $('restore-apply');
  const note = $('restore-preview-note');
  const details = $('restore-preview-details');
  if (!window.lens?.applyRestore) return false;
  state.restoreCompleted = false;
  button.disabled = true;
  note.textContent = '正在恢复，请勿关闭窗口…';
  try {
    const result = await window.lens.applyRestore({ snapshotPath, previewToken: state.restorePreviewToken, confirm: true });
    if (!result?.ok) throw new Error(result?.error ?? '恢复失败');
    const applied = result.result;
    state.restoreSafetyPath = applied.safetyBackup ?? state.restoreSafetyPath;
    state.restorePreview = null;
    state.restorePreviewToken = '';
    state.restoreCompleted = true;
    renderKvGrid(details, [
      { k: '恢复结果', v: applied.verified ? '已复核' : '未复核' },
      { k: '目标库', v: applied.target },
      { k: '恢复后 schema', v: 'v' + fmtInt(applied.restored.summary.schemaVersion) },
      { k: '恢复后请求数', v: fmtInt(applied.restored.summary.counts.usage_event) },
      { k: '恢复前安全快照', v: state.restoreSafetyPath || '未创建' },
    ]);
    note.textContent = '恢复完成；后台服务仍停止，确认数据后可重新启动。';
    return true;
  } catch (error) {
    note.textContent = `恢复失败：${error?.message ?? error}`;
    return false;
  } finally {
    state.restorePreviewToken = '';
    button.disabled = false;
    updateRestoreButtons();
  }
}

async function applySelectedRestore() {
  const confirm = $('restore-confirm');
  const snapshotPath = $('restore-snapshot')?.value;
  if (!confirm?.checked || !state.restorePreview?.canApply || !state.restorePreviewToken || !snapshotPath) return;
  await applyRestoreSnapshot(snapshotPath);
}

async function rollbackRestore() {
  const confirm = $('restore-confirm');
  const note = $('restore-preview-note');
  const safetyPath = state.restoreSafetyPath;
  const button = $('restore-rollback');
  if (!safetyPath || !confirm?.checked || !window.lens?.stopServe || !window.lens?.previewRestore) return;
  button.disabled = true;
  note.textContent = '正在停止服务并检查恢复前快照…';
  try {
    const stopped = await window.lens.stopServe();
    if (!stopped?.ok) throw new Error(stopped?.error ?? '停止服务失败');
    const preview = await window.lens.previewRestore(safetyPath);
    if (!preview?.ok || !preview.preview?.canApply) throw new Error(preview?.error ?? '恢复前快照不可用');
    state.restorePreview = preview.preview;
    state.restorePreviewToken = preview.previewToken ?? '';
    renderRestorePreview(preview.preview);
    await applyRestoreSnapshot(safetyPath);
  } catch (error) {
    note.textContent = `回滚失败：${error?.message ?? error}`;
  } finally {
    button.disabled = false;
  }
}

function collectorRow(c, live) {
  const el = document.createElement('div');
  const status = COL_STATE[c.status] ? c.status : 'idle';
  const stateText = COL_STATE[status][0];
  const stateCls = COL_STATE[status][1];
  const name = esc(c.id);
  const label = esc(c.label || c.id);
  const path = c.path ? esc(c.path) : '未配置路径';
  const enabled = c.enabled === true;
  const lastOk = fmtAgo(c.lastOkAt);
  const run = c.lastRun;
  const rowsNew = Number(run?.rowsNew) || 0;
  const rowsDup = Number(run?.rowsDup) || 0;
  const rowsBad = Number(run?.rowsBad) || 0;
  const files = Number(run?.filesScanned) || 0;
  const bytes = fmtBytes(run?.bytesRead);
  const activityOnly = c.id === 'doubaowork';
  const requests = activityOnly ? fmtInt(c.activitySessions) : fmtInt(c.requests);
  const tokens = activityOnly ? fmtTokens(c.activityReplayTokens) : fmtTokens(c.totalTokens);
  const est = c.estimated ? ' <span class="tag est">估</span>' : '';
  const stale = c.stale === true;
  const staleTag = stale ? `<span class="tag bad">停滞 ${fmtInt(c.staleDays)}d</span>` : '';
  const lastEvent = activityOnly ? (c.activityLastAt ? fmtTime(c.activityLastAt) : '—') : (c.lastEventAt ? fmtTime(c.lastEventAt) : '—');
  const err = c.lastError ? `<div class="col-err">${esc(c.lastError)}</div>` : '';
  // 覆盖提示分两种：覆盖率型（miaoshou 的库扫描比）与说明型（采集通了但读数
  // 缺一块，例如 WorkBuddy 不再写结算行）。说明型必须写明原因，否则用户只看到
  // 状态变成“部分”却不知道哪一列是黑的。
  const cov = c.coverage;
  let coverage = '';
  if (cov?.outcome === 'partial') {
    if (typeof cov.databasesScanned === 'number' && typeof cov.databases === 'number') {
      coverage = ` · 库 ${fmtInt(cov.databasesScanned)}/${fmtInt(cov.databases)}`;
    }
    if (cov.reason || cov.detail) {
      const text = c.coverageDetail || cov.detail || c.coverageReason || cov.reason;
      const tag = c.coverageReason || cov.reason || '覆盖不全';
      coverage += ` · <span class="tag bad" title="${esc(text)}">${esc(tag)}</span>`;
    }
  }
  const runLine = run
    ? `${esc(lastOk)} · 新 ${fmtInt(rowsNew)} / 重 ${fmtInt(rowsDup)} / 坏 ${fmtInt(rowsBad)} · ${fmtInt(files)} 文件 · ${bytes}${coverage}`
    : `${esc(lastOk)} · 尚未运行`;
  const pulse = enabled && live ? ' live' : '';
  // Expansion and in-flight toggles live in state, so the every-tick rebuild
  // re-renders them instead of collapsing the panel or losing the busy switch.
  const open = state.colExpanded.has(c.id);
  const pending = state.colPending.has(c.id);
  const switchTitle = enabled ? '停用该采集器（数据与游标保留）' : '启用该采集器（下一轮从游标继续）';
  el.className = `mgr-card ${status}${enabled ? '' : ' off'}${stale ? ' stale' : ''}`;
  el.innerHTML =
    '<div class="mgr-top">' +
      `<span class="mgr-dot${pulse}" aria-hidden="true"></span>` +
      `<span class="mgr-name">${name}</span>` +
      `<span class="mgr-label">${label}</span>` +
      `<span class="tag ${stateCls}">${esc(stateText)}</span>` +
      staleTag +
      `<button class="switch${enabled ? ' on' : ''}" role="switch" aria-checked="${enabled}" data-source="${name}" title="${esc(switchTitle)}"${pending ? ' disabled' : ''}><span class="knob"></span></button>` +
    '</div>' +
    `<div class="mgr-path" title="${path}">${path}</div>` +
    `<div class="mgr-meta"><span>${runLine}</span><span class="mgr-num">${requests} ${activityOnly ? '会话代理' : '条'} · ${tokens}${activityOnly ? ' 回放' : ''}${est}</span></div>` +
    `<div class="mgr-meta sub"><span>${activityOnly ? '最近会话创建' : '末次事件'} ${esc(lastEvent)}</span><button class="ghost-btn mgr-expand" data-source="${name}">最近运行 ${open ? '▴' : '▾'}</button></div>` +
    err +
    `<div class="mgr-runs table-wrap compact${open ? '' : ' hidden'}" data-runs="${name}"></div>`;
  if (open) fillRuns(el.querySelector('.mgr-runs'), c.id);
  return el;
}

// Collector CPU is sampled between refreshes (same single-core reading as
// /api/perf and the /report page); the first refresh only establishes a base.
let lastCollectorPerf = null;
function collectorCpu(perf) {
  if (!perf || typeof perf.cpu_user_us !== 'number') return null;
  const cpu = perf.cpu_user_us + perf.cpu_system_us;
  const at = perf.timestamp_ms || Date.now();
  if (!lastCollectorPerf) {
    lastCollectorPerf = { cpu, at };
    return null;
  }
  const dt = at - lastCollectorPerf.at;
  if (dt <= 0) return null;
  const pct = ((cpu - lastCollectorPerf.cpu) / (dt * 1000)) * 100;
  lastCollectorPerf = { cpu, at };
  return pct;
}

async function renderCollectors() {
  const [data, perf] = await Promise.all([
    api('/api/collectors'),
    api('/api/perf').catch(() => null),
  ]);
  const list = data.collectors ?? [];
  const sum = data.summary ?? {};
  const live = sum.collector?.ticking === true;
  const ticks = Number(sum.collector?.ticks) || 0;
  const lastTickAt = sum.collector?.lastTickAt ?? null;
  const enabled = Number(sum.enabled) || 0;
  const total = Number(sum.total) || 0;
  const ok = Number(sum.ok) || 0;
  const errors = Number(sum.error) || 0;
  const partial = Number(sum.partial) || 0;
  const unavailable = Number(sum.unavailable) || 0;
  const idle = Number(sum.idle) || 0;
  const stale = Number(sum.stale) || 0;
  const requests = Number(sum.requests) || 0;
  const poll = live ? '采集中' : `上轮 ${fmtAgo(lastTickAt)}`;
  const cpuPct = collectorCpu(perf);
  renderRiskCards(data.risks);
  renderCards($('col-cards'), [
    { k: '启用采集器', raw: enabled, fmt: fmtInt, s: `共 ${fmtInt(total)} 个注册适配器` },
    { k: '正常', raw: ok, fmt: fmtInt, s: '最近一轮成功' },
    { k: '异常', raw: errors + partial + unavailable, fmt: fmtInt, s: `${fmtInt(errors)} 错误 · ${fmtInt(partial)} 部分失败 · ${fmtInt(unavailable)} 不可用` },
    { k: '待采集', raw: idle, fmt: fmtInt, s: '启用但尚未成功过' },
    { k: '停滞', raw: stale, fmt: fmtInt, s: '超过 3 / 7 天未成功', cls: stale > 0 ? 'cpu-warn' : '' },
    { k: '在库请求', raw: requests, fmt: fmtInt, s: '全部来源累计' },
    { k: '采集轮次', raw: ticks, fmt: fmtInt, s: poll },
    {
      k: 'CPU · 单核',
      raw: cpuPct,
      fmt: (value) => (typeof value === 'number' ? value.toFixed(2) + '%' : '采样中…'),
      s: '最近一个刷新窗口',
      cls: cpuPct == null ? '' : (cpuPct >= 10 ? 'cpu-hot' : (cpuPct >= 2 ? 'cpu-warn' : '')),
    },
  ]);
  collectorsCache = new Map(list.map((c) => [c.id, c.recentRuns ?? []]));
  const grid = $('col-grid');
  grid.replaceChildren();
  for (const c of list) grid.appendChild(collectorRow(c, live));
  if (!list.length) grid.innerHTML = '<div class="empty">没有注册适配器</div>';
  state.viewSummary = `${fmtInt(total)} 个采集器 · ${fmtInt(enabled)} 启用 · ${fmtInt(ok)} 正常${stale ? ` · ${fmtInt(stale)} 停滞` : ''}`;
  const idleSelect = $('collector-idle');
  if (idleSelect && document.activeElement !== idleSelect) {
    const idleNow = Number(sum.collector?.idleIntervalMs ?? 5000);
    if (![...idleSelect.options].some((option) => Number(option.value) === idleNow)) {
      const extra = document.createElement('option');
      extra.value = String(idleNow);
      extra.textContent = `${idleNow} 毫秒`;
      idleSelect.appendChild(extra);
    }
    idleSelect.value = String(idleNow);
  }
}

// Collector failures show up twice: a persistent notice (visible on every
// view, and the one screen readers announce) plus an inline line on the card
// the user actually clicked. The inline copy stays silent to avoid a double
// announcement; it reuses the same .col-err language as the server's lastError.
function markCollectorError(sw, message) {
  const card = sw.closest('.mgr-card');
  if (!card) return;
  let note = card.querySelector('.col-err');
  if (!note) {
    note = document.createElement('div');
    note.className = 'col-err';
    card.append(note);
  }
  note.textContent = message;
}

async function toggleCollector(sw) {
  const source = sw.dataset.source;
  const enabled = sw.getAttribute('aria-checked') !== 'true';
  const label = srcLabel(source);
  state.colPending.add(source);
  sw.disabled = true;
  try {
    await api('/api/collectors', { method: 'POST', body: { source, enabled } });
    await refreshView();
    notify(`${enabled ? '已启用' : '已停用'} ${label} 采集器`);
  } catch (err) {
    const message = `切换 ${label} 采集器失败：${err.message}`;
    notify(message, { level: 'error' });
    markCollectorError(sw, message);
  } finally {
    state.colPending.delete(source);
    // The grid may have been rebuilt mid-flight; reconcile the live switch.
    const live = [...document.querySelectorAll('.switch')].find((s) => s.dataset.source === source);
    if (live) live.disabled = false;
  }
}

async function enableBackup(button) {
  if (!button || button.disabled) return;
  const label = button.textContent;
  button.disabled = true;
  button.textContent = '处理中…';
  try {
    await api('/api/backup', { method: 'POST', body: { enabled: true } });
    await refreshView();
    notify('备份已开启');
  } catch (err) {
    notify(`备份开启失败：${err.message}`, { level: 'error' });
    button.disabled = false;
    button.textContent = label;
  }
}

// One-shot restart of the resident collector. The main process verifies the
// listener is really `cli.mjs serve` before stopping it; this function only
// renders the outcome. It stays usable while serve is down — that is precisely
// when the button is needed — so it never goes through api().
async function restartServe(btn = $('serve-restart'), note = $('serve-restart-note')) {
  if (!btn || !note) return;
  if (!window.lens?.restartServe) {
    note.textContent = '当前窗口不支持重启服务';
    return;
  }
  btn.disabled = true;
  note.textContent = '重启中，最多 20 秒…';
  try {
    const result = await window.lens.restartServe();
    if (result?.ok) {
      note.textContent = result.started ? '服务已启动' : '服务已重启';
      if (result.pid) note.textContent += ' · PID ' + String(result.pid);
      await refreshView();
    } else {
      note.textContent = '重启失败：' + String(result?.error ?? '未知错误');
    }
  } catch (err) {
    note.textContent = '重启失败：' + String(err?.message ?? err);
  } finally {
    btn.disabled = false;
    window.setTimeout(() => { note.textContent = ''; }, 12000);
  }
}

// ---------- 设置视图（原独立设置窗并入主界面，元素 id 沿用旧窗） ----------

let settingsWired = false;
let updatePanel = { updateCheck: false, updateCheckUrl: '', defaultFeedUrl: '', last: null, download: null };
let updateBusy = false;
const FLOAT_THEMES = ['void', 'abyss', 'ember', 'blueprint', 'sugar', 'forest'];
let selectedFloatTheme = null;

function setUpdatePanel(text) {
  $('update-result').textContent = text;
}

function fmtUpdateBytes(value) {
  const n = Number(value) || 0;
  return n >= 1024 * 1024 ? (n / 1024 / 1024).toFixed(1) + ' MB' : Math.round(n / 1024) + ' KB';
}

function renderUpdatePanel() {
  $('update-check').checked = updatePanel.updateCheck === true;
  $('update-url').value = updatePanel.updateCheckUrl ?? '';
  $('update-url').disabled = updatePanel.updateCheck !== true;
  if (updatePanel.defaultFeedUrl) $('update-url').placeholder = '默认：' + updatePanel.defaultFeedUrl;
  $('check-update').disabled = updatePanel.updateCheck !== true;

  const last = updatePanel.last;
  const hasUpdate = last?.status === 'update' && Boolean(last.latest);
  $('update-actions').hidden = !hasUpdate;
  if (!hasUpdate) return;
  $('update-latest').textContent = '· ' + last.latest;
  const canDownload = Boolean(last.url && last.sha512);
  const downloaded = updatePanel.download && updatePanel.download.version === last.latest;
  $('download-update').hidden = Boolean(downloaded);
  $('download-update').disabled = updateBusy || !canDownload;
  $('install-update').hidden = !downloaded;
  $('install-update').disabled = updateBusy;
  const notes = last.notes ? String(last.notes) : '';
  $('update-notes').textContent = canDownload
    ? notes
    : [notes, '清单未提供下载地址或 sha512，只能提示版本号。'].filter(Boolean).join(' ');
}

function wireUpdatePanel() {
  $('update-check').addEventListener('change', async (event) => {
    const result = await window.lens.setUpdateSettings({ updateCheck: event.target.checked });
    if (!result?.ok) {
      event.target.checked = updatePanel.updateCheck === true;
      setUpdatePanel(result?.error ?? '保存失败');
      return;
    }
    updatePanel = { ...updatePanel, updateCheck: result.updateCheck, updateCheckUrl: result.updateCheckUrl };
    renderUpdatePanel();
    setUpdatePanel(result.updateCheck
      ? '已开启：启动后与每 6 小时检查一次'
      : '已关闭：不发起网络请求');
  });
  $('update-url').addEventListener('change', async (event) => {
    const result = await window.lens.setUpdateSettings({ updateCheckUrl: event.target.value });
    if (!result?.ok) {
      event.target.value = updatePanel.updateCheckUrl ?? '';
      setUpdatePanel(result?.error ?? '地址无效');
      return;
    }
    updatePanel = { ...updatePanel, updateCheck: result.updateCheck, updateCheckUrl: result.updateCheckUrl };
    renderUpdatePanel();
    setUpdatePanel(result.updateCheckUrl ? '更新源已保存' : '更新源为空');
  });
  $('check-update').addEventListener('click', async () => {
    setUpdatePanel('检查中…');
    $('check-update').disabled = true;
    try {
      const result = await window.lens.checkUpdate();
      if (result?.status === 'update') {
        updatePanel.last = result;
        setUpdatePanel('发现新版本 ' + result.latest + '（当前 ' + result.current + '）');
      } else if (result?.status === 'current') {
        updatePanel.last = result;
        setUpdatePanel('已是最新（' + result.latest + '）');
      } else if (result?.status === 'disabled') {
        setUpdatePanel('更新检查未开启');
      } else {
        setUpdatePanel('检查失败：' + String(result?.error ?? '未知错误'));
      }
    } finally {
      renderUpdatePanel();
    }
  });
  $('download-update').addEventListener('click', async () => {
    if (updateBusy) return;
    updateBusy = true;
    renderUpdatePanel();
    setUpdatePanel('开始下载…');
    try {
      const result = await window.lens.downloadUpdate();
      if (!result?.ok) {
        setUpdatePanel('下载失败：' + String(result?.error ?? '未知错误'));
        return;
      }
      updatePanel.download = { version: result.version, bytes: result.bytes };
      setUpdatePanel('下载完成（' + fmtUpdateBytes(result.bytes) + '），可安装');
    } finally {
      updateBusy = false;
      renderUpdatePanel();
    }
  });
  $('install-update').addEventListener('click', async () => {
    if (updateBusy) return;
    updateBusy = true;
    renderUpdatePanel();
    setUpdatePanel('正在启动安装程序，应用将退出…');
    try {
      const result = await window.lens.installUpdate();
      if (!result?.ok) {
        setUpdatePanel('安装失败：' + String(result?.error ?? '未知错误'));
        updateBusy = false;
        renderUpdatePanel();
      }
    } catch (error) {
      setUpdatePanel('安装失败：' + String(error?.message ?? error));
      updateBusy = false;
      renderUpdatePanel();
    }
  });
  window.lens.onUpdateAvailable?.(async (info) => {
    // The event only carries display fields; re-read the full state so the
    // download buttons know whether url/sha512 exist.
    try {
      updatePanel = await window.lens.getUpdateSettings();
    } catch {
      updatePanel = { ...updatePanel, last: { ...(updatePanel.last ?? {}), ...info, status: 'update' } };
    }
    setUpdatePanel('发现新版本 ' + info.latest + '（当前 ' + info.current + '）');
    renderUpdatePanel();
  });
  window.lens.onUpdateProgress?.((progress) => {
    if (!progress || !updateBusy) return;
    const percent = progress.percent != null ? progress.percent + '%' : '';
    const size = progress.total
      ? fmtUpdateBytes(progress.received) + ' / ' + fmtUpdateBytes(progress.total)
      : fmtUpdateBytes(progress.received);
    setUpdatePanel(['下载中', percent, size].filter(Boolean).join(' · '));
  });
}

async function loadAboutPanel() {
  const info = await window.lens.getAppInfo();
  $('app-version').textContent = info.version ?? '—';
  $('app-commit').textContent = info.commit ?? '—';
  $('app-built').textContent = info.builtAt
    ? new Date(info.builtAt).toLocaleString()
    : (info.source === 'dev' ? '开发态（未打包）' : '—');
  $('app-runtime').textContent = [
    info.packaged ? '安装版' : '开发态',
    info.electron ? 'Electron ' + info.electron : null,
    info.node ? 'Node ' + info.node : null,
    info.serveRuntime ?? null,
  ].filter(Boolean).join(' · ');
  const snap = await window.lens.api('/snapshot');
  const json = snap?.json ?? null;
  const through = json?.dataThrough ? String(json.dataThrough).replace('T', ' ').slice(0, 19) : '—';
  const schema = json?.schemaVersion ?? '—';
  $('app-snapshot').textContent = json
    ? '数据截至 ' + through + ' UTC · schema v' + schema
    : 'serve 未连接，暂无快照';
}

function renderFloatPanel(settings) {
  const theme = FLOAT_THEMES.includes(selectedFloatTheme)
    ? selectedFloatTheme
    : (FLOAT_THEMES.includes(settings.floatTheme) ? settings.floatTheme : 'void');
  document.querySelectorAll('[data-float-theme]').forEach((btn) => {
    const active = btn.dataset.floatTheme === theme;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
  const mode = ['compact', 'dock'].includes(settings.floatMode) ? settings.floatMode : 'detailed';
  document.querySelectorAll('[data-floatmode]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.floatmode === mode);
  });
  const ms = [1000, 3000, 5000, 10000].includes(Number(settings.floatRefreshMs)) ? String(settings.floatRefreshMs) : '3000';
  $('float-refresh').value = ms;
  $('float-glass').checked = settings.floatGlass === true;
  const opacity = Math.min(100, Math.max(40, Math.round(Number(settings.floatOpacity) || 100)));
  $('float-opacity').value = String(opacity);
  $('float-opacity-val').textContent = opacity + '%';
}

function wireSettings() {
  if (settingsWired) return;
  settingsWired = true;
  wireUpdatePanel();
  document.querySelectorAll('[data-float-theme]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      // Theme is shared by both windows: drive it through the shell so the
      // dashboard repaints too, then echo the authoritative value back.
      window.lensTheme?.set(btn.dataset.floatTheme);
      const settings = await window.lens.getSettings();
      selectedFloatTheme = settings.floatTheme;
      renderFloatPanel(settings);
    });
  });
  document.querySelectorAll('[data-floatmode]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const applied = await window.lens.setFloatSettings({ mode: btn.dataset.floatmode });
      if (!applied?.ok) return;
      document.querySelectorAll('[data-floatmode]').forEach((b) => {
        b.classList.toggle('active', b.dataset.floatmode === applied.floatMode);
      });
      // The click-through row mirrors the effective state of the new mode.
      renderClickThroughRow(await window.lens.getSettings());
    });
  });
  $('float-refresh').addEventListener('change', async (event) => {
    const applied = await window.lens.setFloatSettings({ refreshMs: Number(event.target.value) });
    if (applied?.ok) return;
    // Rejected value: fall back to what the main process still has persisted.
    const settings = await window.lens.getSettings();
    event.target.value = String(settings.floatRefreshMs ?? 3000);
  });
  $('float-glass').addEventListener('change', async (event) => {
    const applied = await window.lens.setFloatSettings({ glass: event.target.checked });
    if (!applied?.ok) event.target.checked = !event.target.checked;
  });
  const opacity = $('float-opacity');
  opacity.addEventListener('input', () => {
    $('float-opacity-val').textContent = opacity.value + '%';
  });
  opacity.addEventListener('change', async () => {
    const applied = await window.lens.setFloatSettings({ opacity: Number(opacity.value) });
    if (!applied?.ok) {
      const settings = await window.lens.getSettings();
      opacity.value = String(settings.floatOpacity ?? 100);
      $('float-opacity-val').textContent = opacity.value + '%';
    }
  });
  $('autostart').addEventListener('change', async (event) => {
    const applied = await window.lens.setAutostart(event.target.checked);
    $('autostart').checked = applied;
  });
  $('open-main-on-start').addEventListener('change', async (event) => {
    const applied = await window.lens.setOpenMainOnStart(event.target.checked);
    event.target.checked = applied === true;
    notify(applied ? '已保存：下次启动显示主界面' : '已保存：下次启动只开悬浮框');
  });
  // Pass-through lives in the main process (tray, float badge and this row all
  // share one path); the toggle returns the authoritative new state.
  $('clickthrough').addEventListener('change', async () => {
    $('clickthrough').checked = await window.lens.toggleClickThrough();
  });
  $('restart-serve').addEventListener('click', () => restartServe($('restart-serve'), $('restart-note')));
}

let pricingWired = false;
let pricingData = { mappings: [], prices: [], sources: [], models: [] };
let mappingEditIndex = -1;
let priceEditIndex = -1;

function setPricingStatus(text) {
  $('pricing-status').textContent = text;
}

async function pricingWrite(path, body) {
  const response = await window.lens.api(path, { method: 'POST', body });
  if (!response?.ok) throw new Error(response?.json?.error ?? response?.error ?? `HTTP ${response?.status}`);
  return response.json;
}

function manualPriceVersion() {
  return 'manual-' + new Date().toISOString().slice(0, 10);
}

function renderPricingTables() {
  const mappingRows = pricingData.mappings.map((mapping, index) => ({ ...mapping, _index: index }));
  const priceRows = pricingData.prices.map((price, index) => ({ ...price, _index: index }));
  table($('mapping-table'), [
    { title: '来源', render: (row) => esc(row.source || '全部') },
    { title: '供应商', render: (row) => esc(row.provider || '全部') },
    { title: '原始名', render: (row) => esc(row.raw || '—') },
    { title: '显示名', render: (row) => esc(row.display || '—') },
    { title: '实际模型', render: (row) => esc(row.model) },
    { title: '页面显示', render: (row) => esc(row.name || row.model) },
    { title: '操作', render: (row) => `<button class="ghost-btn" type="button" data-mapping-edit="${Number(row._index)}">修改</button> <button class="ghost-btn" type="button" data-mapping-delete="${Number(row._index)}">删除</button>` },
  ], mappingRows, { emptyText: '还没有模型映射，编辑器原始名会各自成行' });

  table($('price-table'), [
    { title: '实际模型', render: (row) => esc(row.modelKey) },
    { title: '渠道', render: (row) => `${esc(row.source || '全部')} / ${esc(row.provider || '全部')}` },
    { title: '币种', render: (row) => esc(row.currency) },
    { title: '输入 / 输出', render: (row) => `${esc(String(row.input))} / ${esc(String(row.output))} ${esc(row.unit)}` },
    { title: '版本', render: (row) => esc(row.version || '—') },
    { title: '来源', render: (row) => row.isManual ? '<span class="tag est">手工</span>' : '<span class="tag off">目录</span>' },
    { title: '操作', render: (row) => `<button class="ghost-btn" type="button" data-price-edit="${Number(row._index)}">改价</button>${row.isManual ? ` <button class="ghost-btn" type="button" data-price-delete="${Number(row._index)}">删除</button>` : ''}` },
  ], priceRows, { emptyText: '还没有价目，可运行 price seed 或直接新增手工价' });
}

async function loadPricingPanel() {
  const data = await api('/api/pricing');
  pricingData = {
    mappings: Array.isArray(data.mappings) ? data.mappings : [],
    prices: Array.isArray(data.prices) ? data.prices : [],
    sources: Array.isArray(data.sources) ? data.sources : [],
    models: Array.isArray(data.models) ? data.models : [],
  };
  $('pricing-sources').innerHTML = pricingData.sources.map((source) => `<option value="${esc(source)}"></option>`).join('');
  const modelOptions = new Map();
  for (const model of pricingData.models) {
    const key = model.model_key || model.model_display || model.model_raw;
    if (key && !modelOptions.has(key)) modelOptions.set(key, model.model_display || key);
  }
  $('pricing-models').innerHTML = [...modelOptions].map(([key, label]) => `<option value="${esc(key)}">${esc(label)}</option>`).join('');
  renderPricingTables();
  const mappingCount = pricingData.mappings.length;
  const priceCount = pricingData.prices.length;
  setPricingStatus(`${mappingCount} 条映射 · ${priceCount} 条有效价目`);
}

function openMappingForm(index = -1) {
  mappingEditIndex = index;
  const row = index >= 0 ? pricingData.mappings[index] : {};
  for (const [id, key] of [['source', 'source'], ['provider', 'provider'], ['raw', 'raw'], ['display', 'display'], ['model', 'model'], ['name', 'name']]) {
    $('mapping-' + id).value = row[key] ?? '';
  }
  $('mapping-form').classList.remove('hidden');
  $('mapping-raw').focus();
}

function closeMappingForm() {
  mappingEditIndex = -1;
  $('mapping-form').classList.add('hidden');
  $('mapping-form').reset();
}

function openPriceForm(index = -1) {
  priceEditIndex = index;
  const row = index >= 0 ? pricingData.prices[index] : {};
  const values = {
    model: row.modelKey ?? '',
    source: row.source ?? '',
    provider: row.provider ?? '',
    currency: row.currency ?? 'CNY',
    unit: row.unit ?? '1M tokens',
    version: row.isManual ? row.version ?? manualPriceVersion() : manualPriceVersion(),
    input: row.input ?? '',
    output: row.output ?? '',
    'cache-read': row.cacheRead ?? '',
    'cache-write': row.cacheWrite ?? '',
    reasoning: row.reasoning ?? '',
    confidence: row.confidence ?? 'official',
    note: row.note ?? '',
  };
  for (const [id, value] of Object.entries(values)) $('price-' + id).value = value;
  $('price-form').classList.remove('hidden');
  $('price-model').focus();
}

function closePriceForm() {
  priceEditIndex = -1;
  $('price-form').classList.add('hidden');
  $('price-form').reset();
}

function wirePricing() {
  if (pricingWired) return;
  pricingWired = true;
  $('mapping-add').addEventListener('click', () => openMappingForm());
  $('price-add').addEventListener('click', () => openPriceForm());
  document.querySelectorAll('[data-pricing-cancel]').forEach((button) => {
    button.addEventListener('click', () => {
      if (button.dataset.pricingCancel === 'mapping') closeMappingForm();
      else closePriceForm();
    });
  });
  $('mapping-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const mapping = {};
    for (const key of ['source', 'provider', 'raw', 'display', 'name', 'model']) {
      const value = $('mapping-' + key).value.trim();
      if (value) mapping[key] = value;
    }
    if (!mapping.raw && !mapping.display) return setPricingStatus('原始名与显示名至少填一个');
    if (!mapping.model) return setPricingStatus('请填写实际模型 ID');
    const mappings = pricingData.mappings.slice();
    if (mappingEditIndex >= 0) mappings[mappingEditIndex] = mapping;
    else mappings.push(mapping);
    try {
      await pricingWrite('/api/model-mappings', { mappings });
      closeMappingForm();
      await loadPricingPanel();
      state.dimSig.model = null;
      state.dimSig.source = null;
      await loadDimensions();
      setPricingStatus('模型映射已保存并立即生效');
    } catch (error) {
      setPricingStatus('保存失败：' + String(error?.message ?? error));
    }
  });
  $('price-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const numberValue = (id) => $('price-' + id).value === '' ? null : Number($('price-' + id).value);
    const price = {
      modelKey: $('price-model').value.trim(),
      source: $('price-source').value.trim(),
      provider: $('price-provider').value.trim(),
      currency: $('price-currency').value.trim().toUpperCase(),
      unit: $('price-unit').value.trim(),
      version: $('price-version').value.trim(),
      input: numberValue('input'),
      output: numberValue('output'),
      cacheRead: numberValue('cache-read'),
      cacheWrite: numberValue('cache-write'),
      reasoning: numberValue('reasoning'),
      confidence: $('price-confidence').value,
      note: $('price-note').value.trim(),
    };
    if (!price.modelKey || !price.currency || !price.unit || !price.version) return setPricingStatus('请填写模型、币种、单位与版本');
    if (!Number.isFinite(price.input) || !Number.isFinite(price.output) || price.input < 0 || price.output < 0) return setPricingStatus('输入与输出单价必须是非负数字');
    try {
      await pricingWrite('/api/prices', price);
      closePriceForm();
      await loadPricingPanel();
      setPricingStatus('手工定价已保存并立即生效');
    } catch (error) {
      setPricingStatus('保存失败：' + String(error?.message ?? error));
    }
  });
  $('mapping-table').addEventListener('click', async (event) => {
    const edit = event.target.closest('[data-mapping-edit]');
    const remove = event.target.closest('[data-mapping-delete]');
    if (edit) return openMappingForm(Number(edit.dataset.mappingEdit));
    if (!remove) return;
    const index = Number(remove.dataset.mappingDelete);
    const row = pricingData.mappings[index];
    if (!row) return;
    const confirmed = await askModal({
      title: '删除模型映射',
      body: '删除这条映射？原始用量数据不会改动。',
      confirmText: '删除',
      danger: true,
    });
    if (!confirmed) return;
    try {
      await pricingWrite('/api/model-mappings', { mappings: pricingData.mappings.filter((_item, at) => at !== index) });
      closeMappingForm();
      await loadPricingPanel();
      state.dimSig.model = null;
      state.dimSig.source = null;
      await loadDimensions();
      setPricingStatus('模型映射已删除');
    } catch (error) {
      setPricingStatus('删除失败：' + String(error?.message ?? error));
    }
  });
  $('price-table').addEventListener('click', async (event) => {
    const edit = event.target.closest('[data-price-edit]');
    const remove = event.target.closest('[data-price-delete]');
    if (edit) return openPriceForm(Number(edit.dataset.priceEdit));
    if (!remove) return;
    const row = pricingData.prices[Number(remove.dataset.priceDelete)];
    if (!row?.isManual) return;
    const confirmed = await askModal({
      title: '删除手工价',
      body: '删除后将恢复自动目录价或显示未定价。',
      confirmText: '删除',
      danger: true,
    });
    if (!confirmed) return;
    try {
      await pricingWrite('/api/prices/delete', {
        modelKey: row.modelKey, source: row.source, provider: row.provider, version: row.version,
      });
      closePriceForm();
      await loadPricingPanel();
      setPricingStatus('手工定价已删除');
    } catch (error) {
      setPricingStatus('删除失败：' + String(error?.message ?? error));
    }
  });
}

// 吸附模式强制穿透：开关显示生效值并暂时锁住，偏好本身没被改写，
// 退出吸附后原样恢复（描述里把会恢复成什么写清楚）。
function renderClickThroughRow(settings) {
  const docked = settings.floatMode === 'dock';
  const box = $('clickthrough');
  box.checked = docked || settings.clickThrough === true;
  box.disabled = docked;
  $('clickthrough-desc').textContent = docked
    ? `吸附模式强制穿透（鼠标移入吸附带即可操作）；退出吸附后恢复为「${settings.clickThrough === true ? '开' : '关'}」`
    : '悬浮框不接收鼠标事件；悬停标题栏仍可操作，托盘可关闭';
}

async function renderSettings() {
  const settings = await window.lens.getSettings();
  $('autostart').checked = settings.autostart === true;
  $('open-main-on-start').checked = settings.openMainOnStart === true;
  renderClickThroughRow(settings);
  $('port').textContent = String(await window.lens.getPort());
  renderFloatPanel(settings);
  try {
    await loadAboutPanel();
  } catch {
    $('app-snapshot').textContent = 'serve 未连接，暂无快照';
  }
  updatePanel = await window.lens.getUpdateSettings();
  renderUpdatePanel();
  if (updatePanel.updateCheck !== true) setUpdatePanel('未开启：不发起网络请求');
  else if (updatePanel.last?.status === 'update') {
    setUpdatePanel('发现新版本 ' + updatePanel.last.latest + '（当前 ' + updatePanel.last.current + '）');
  } else if (updatePanel.last?.status === 'current') {
    setUpdatePanel('已是最新（' + updatePanel.last.latest + '）');
  }
  wireSettings();
  wirePricing();
  try {
    await loadPricingPanel();
  } catch (error) {
    setPricingStatus('读取配置失败：' + String(error?.message ?? error));
  }
}

function toggleRuns(btn) {
  const source = btn.dataset.source;
  const host = btn.closest('.mgr-card').querySelector('.mgr-runs');
  const open = !state.colExpanded.has(source);
  if (open) state.colExpanded.add(source);
  else state.colExpanded.delete(source);
  host.classList.toggle('hidden', !open);
  btn.textContent = open ? '最近运行 ▴' : '最近运行 ▾';
  if (open) fillRuns(host, source);
}

// ---------- live view ----------

async function renderLive() {
  const snap = await api('/snapshot');
  // Pre-fill the stream with the recent window so the live view shows data
  // immediately, not only after the next SSE push.
  for (const e of snap.recentEvents ?? []) pushStream(e);
  const perSource = snap.today?.perSource ?? [];
  table($('live-today'), [
    { title: '编辑器', render: (r) => `${esc(srcLabel(r.source))}${['qoder', 'qoder-desktop'].includes(r.source) ? '<span class="tag est">估</span>' : ''}` },
    { title: '请求数', render: (r) => fmtInt(r.requests) },
    { title: '输入', render: (r) => fmtInt(r.input_tokens) },
    { title: '输出', render: (r) => fmtInt(r.output_tokens) },
    { title: '总 token', render: (r) => fmtInt(r.total_tokens) },
    { title: '积分', render: (r) => fmtCredits(r) },
  ], perSource, { emptyText: '今天还没有请求' });
  const sessions = snap.activeSessions ?? [];
  $('live-sessions').innerHTML = sessions.length
    ? sessions.map((s) => `<div class="card session-card"><div class="k">${esc(srcLabel(s.source))} · ${esc(s.project_key || String(s.session_id).slice(0, 10))}</div><div class="v session-v">${fmtInt(s.requests)} 次 · ${fmtTokens(s.total_tokens)}</div><div class="s">最近 ${esc(fmtTime(s.last_ts))}</div></div>`).join('')
    : '<div class="empty">最近 5 分钟无活跃会话</div>';
  renderStream();
  $('live-stream-sub').textContent = `今日 ${fmtInt(snap.today?.total?.requests ?? 0)} 次请求 · 数据时刻 ${fmtTime(snap.generatedAt)}`;
}

function streamKey(e) {
  // JSON array key: no separator collision even if ids contain ':' or '&'.
  return JSON.stringify([e.source, e.event_id]);
}

function pushStream(event) {
  const key = streamKey(event);
  if (state.streamKeys.has(key)) return;
  state.streamKeys.add(key);
  state.streamEvents.push(event);
  if (state.streamEvents.length > 300) {
    const dropped = state.streamEvents.splice(0, state.streamEvents.length - 300);
    for (const d of dropped) state.streamKeys.delete(streamKey(d));
  }
}

function renderStream() {
  const rows = state.streamEvents.slice(-100).reverse();
  table($('live-stream'), [
    { title: '时间', render: (r) => esc(fmtTime(r.ts_utc)) },
    { title: '编辑器', render: (r) => esc(srcLabel(r.source)) },
    { title: '模型', render: (r) => `${esc(r.model_display || r.model_raw || '—')}${qualityTag(r.token_quality)}${timingTag(r.timing_quality)}` },
    { title: '输入', render: (r) => fmtInt(r.input_tokens) },
    { title: '输出', render: (r) => fmtInt(r.output_tokens) },
    { title: '首字', render: (r) => fmtMs(r.ttft_ms) },
    { title: '时长', render: (r) => fmtDuration(r.duration_ms) },
    { title: '速率 t/s', render: (r) => fmtTps(r.output_tps) },
    { title: '状态', render: (r) => esc(r.status || '—') },
  ], rows, { emptyText: '等待新请求…（请求结束后秒级出现在这里）' });
  // Flash only when a genuinely new event landed on top, not on every redraw.
  const top = state.streamEvents[state.streamEvents.length - 1];
  const key = top ? streamKey(top) : null;
  if (key && key !== state.lastStreamTop) {
    const tr = $('live-stream').querySelector('tbody tr');
    if (tr) tr.classList.add('row-new');
  }
  state.lastStreamTop = key;
}

// ---------- drill-down ----------

const DRILL_PAGE = 100;
const DRILL_COLUMNS = [
  { title: '时间', sort: 'ts_utc', render: (r) => esc(fmtTime(r.ts_utc)) },
  { title: '编辑器', render: (r) => esc(srcLabel(r.source)) },
  { title: '模型', render: (r) => `${esc(r.model_display || r.model_raw || '—')}${qualityTag(r.token_quality)}${timingTag(r.timing_quality)}` },
  { title: '会话', render: (r) => esc(r.session_id ? String(r.session_id).slice(0, 12) : '—') },
  { title: '输入', sort: 'input_tokens', render: (r) => fmtInt(r.input_tokens) },
  { title: '缓存读', sort: 'cache_read_tokens', render: (r) => fmtInt(r.cache_read_tokens) },
  { title: '输出', sort: 'output_tokens', render: (r) => fmtInt(r.output_tokens) },
  { title: '总 token', sort: 'total_tokens', render: (r) => fmtInt(r.total_tokens) },
  { title: '首字', sort: 'ttft_ms', render: (r) => fmtMs(r.ttft_ms) },
  { title: '时长', sort: 'duration_ms', render: (r) => fmtDuration(r.duration_ms) },
  { title: '速率 t/s', sort: 'output_tps', render: (r) => fmtTps(r.output_tps) },
  { title: '积分', sort: 'credits', render: (r) => fmtCredits(r) },
  { title: '状态', render: (r) => esc(r.status || '—') },
  { title: '停止原因', render: (r) => `${esc(r.stop_reason || '—')}${r.stop_reason === 'max_tokens' ? '<span class="tag bad">截断</span>' : ''}` },
];

function csvCell(value) {
  const text = String(value ?? '');
  const safe = /^\s*[=+\-@]/.test(text) ? `'${text}` : text;
  return /[",\n\r]/.test(safe) ? '"' + safe.replace(/"/g, '""') + '"' : safe;
}

// Export carries raw values (ISO time, plain numbers), not the 万/亿 display
// strings, so the file stays machine-readable.
function drillCsv(rows) {
  const lines = [['时间(UTC)', '编辑器', '模型', '会话', '输入', '缓存读', '输出', '总 token', '首字 ms', '时长 ms', '速率 t/s', '积分', '积分单位', '状态', '停止原因'].join(',')];
  for (const r of rows) {
    lines.push([
      r.ts_utc, srcLabel(r.source), r.model_display || r.model_raw || '', r.session_id || '',
      r.input_tokens, r.cache_read_tokens, r.output_tokens, r.total_tokens,
      r.ttft_ms, r.duration_ms, r.output_tps, r.credits, r.credit_unit, r.status, r.stop_reason,
    ].map(csvCell).join(','));
  }
  return lines.join('\n');
}

function renderDrillTable() {
  const d = state.drill;
  let html = '<table aria-label="请求明细"><thead><tr>';
  for (const col of DRILL_COLUMNS) {
    const sorted = Boolean(col.sort) && d.sort === col.sort;
    const attrs = ' scope="col"' + (col.sort ? ' class="sortable' + (sorted ? ' sorted' : '') + '" data-sort="' + String(col.sort) + '"' : '');
    const arrow = sorted ? (d.order === 'asc' ? ' ▲' : ' ▼') : '';
    html += `<th${attrs}>${esc(col.title)}${arrow}</th>`;
  }
  html += '</tr></thead><tbody>';
  for (const row of d.rows) {
    html += '<tr>';
    for (const col of DRILL_COLUMNS) html += `<td>${col.render(row)}</td>`;
    html += '</tr>';
  }
  html += '</tbody></table>';
  const host = $('drill-table');
  if (!d.rows.length) {
    host.innerHTML = '<div class="empty">该筛选条件下没有请求</div>';
  } else {
    host.innerHTML = html;
    host.scrollLeft = 0;
    host.querySelectorAll('th.sortable').forEach((th) => {
      th.addEventListener('click', () => {
        const key = th.dataset.sort;
        if (state.drill.sort === key) state.drill.order = state.drill.order === 'asc' ? 'desc' : 'asc';
        else {
          state.drill.sort = key;
          state.drill.order = 'desc';
        }
        loadDrill();
      });
    });
  }
}

async function loadDrill() {
  const d = state.drill;
  if (!d) return;
  d.seq += 1;
  const seq = d.seq;
  const extra = { ...d.extra, rows: 1, limit: d.limit, sort: d.sort, order: d.order };
  if (d.search) extra.search = d.search;
  let data;
  try {
    data = await api(`/api/query?${filterQuery(extra)}`);
  } catch (err) {
    if (state.drill === d && d.seq === seq) $('drill-note').textContent = `加载失败：${err.message}`;
    return;
  }
  if (state.view !== 'drill' || state.drill !== d || d.seq !== seq) return;
  const agg = data.aggregate;
  d.rows = data.rows ?? [];
  d.total = agg.requests;
  const loadedNote = '已显示 ' + fmtInt(d.rows.length) + ' / ' + fmtInt(agg.requests) + ' 条';
  const searchNote = d.search ? ' · 筛选“' + d.search + '”' : '';
  $('drill-summary').textContent = `${rangeLabel()} · ${fmtInt(agg.requests)} 次请求 · 输入 ${fmtInt(agg.input_tokens)} / 输出 ${fmtInt(agg.output_tokens)} · 总 ${fmtInt(agg.total_tokens)} · 积分 ${fmtCreditValue(agg.credits, agg.credits_by_unit)} · ${loadedNote}${searchNote}`;
  $('drill-more').hidden = d.rows.length >= d.total;
  $('drill-note').textContent = '';
  renderDrillTable();
}

async function openDrill(extra, title, from = null) {
  state.drill = {
    extra, title, from: from ?? state.view,
    sort: 'ts_utc', order: 'desc', search: '', limit: DRILL_PAGE, rows: [], total: 0, seq: 0,
  };
  state.view = 'drill';
  syncNav();
  $('drill-title').textContent = title;
  $('drill-search').value = '';
  $('drill-note').textContent = '';
  await loadDrill();
}

async function exportDrill() {
  const d = state.drill;
  if (!d || !d.rows.length) return;
  const btn = $('drill-export');
  btn.disabled = true;
  try {
    const result = await window.lens.exportCsv({ name: 'drill', csv: drillCsv(d.rows) });
    $('drill-note').textContent = result?.ok
      ? '已导出 ' + fmtInt(d.rows.length) + ' 条（当前已加载范围）→ ' + result.path
      : '导出失败：' + (result?.error ?? '未知错误');
  } catch (err) {
    $('drill-note').textContent = '导出失败：' + err.message;
  } finally {
    btn.disabled = false;
  }
}

// ---------- UI state persistence ----------

// View, filters, metric switches and the refresh cadence survive a restart.
// localStorage keeps this renderer-only: no settings-file churn, no IPC, and
// it is scoped to the app's file:// origin.
const UI_KEY = 'lens.ui.v1';

// Older builds had one sidebar entry per report kind. A saved view (or a tray
// navigate intent) from those builds lands on the merged page with the face
// that used to be its own entry selected.
const VIEW_ALIASES = {
  source: ['dist', 'source'],
  model: ['dist', 'model'],
  agent: ['dist', 'agent'],
  project: ['dist', 'project'],
  session: ['dist', 'session'],
  matrix: ['dist', 'matrix'],
  composition: ['dist', 'source'],
  rhythm: ['time', 'rhythm'],
  latency: ['quality', 'latency'],
  status: ['quality', 'status'],
  alerts: ['quality', 'alerts'],
  caliber: ['quality', 'caliber'],
};

function applySubview(view, face) {
  if (view === 'time') state.timeTab = face;
  else if (view === 'dist') state.distDim = face;
  else if (view === 'quality') state.qualityTab = face;
}

function adoptView(name) {
  const alias = VIEW_ALIASES[name];
  const view = alias ? alias[0] : name;
  if (!$('view-' + view)) return false;
  state.view = view;
  if (alias) applySubview(view, alias[1]);
  return true;
}

function saveUiState() {
  if (state.view === 'drill') return;
  try {
    localStorage.setItem(UI_KEY, JSON.stringify({
      view: state.view,
      timeTab: state.timeTab,
      distDim: state.distDim,
      qualityTab: state.qualityTab,
      filters: state.filters,
      gran: state.gran,
      metric: state.metric,
      ovMetric: state.ovMetric,
      rMetric: state.rMetric,
      mmMetric: state.mmMetric,
      creditUnit: state.creditUnit,
      creditSession: state.creditSession,
      autoRefresh: { enabled: $('f-autorefresh').checked, interval: $('f-interval').value },
    }));
  } catch {
    // storage unavailable: keep running with in-memory defaults
  }
}

function restoreUiState() {
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem(UI_KEY) ?? 'null');
  } catch {
    saved = null;
  }
  if (!saved || typeof saved !== 'object') return;
  const f = saved.filters ?? {};
  const RANGES = ['today', '7d', '30d', 'all', 'custom'];
  const QUALITIES = ['', 'recorded', 'estimated', 'mixed'];
  state.filters.range = RANGES.includes(f.range) ? f.range : state.filters.range;
  state.filters.source = typeof f.source === 'string' ? f.source : '';
  state.filters.model = typeof f.model === 'string' ? f.model : '';
  state.filters.project = typeof f.project === 'string' ? f.project : '';
  state.filters.status = typeof f.status === 'string' ? f.status : '';
  state.filters.quality = QUALITIES.includes(f.quality) ? f.quality : '';
  state.filters.since = typeof f.since === 'string' ? f.since : null;
  state.filters.until = typeof f.until === 'string' ? f.until : null;
  state.creditUnit = typeof f.creditUnit === 'string' ? f.creditUnit : '';
  state.creditSession = typeof f.creditSession === 'string' ? f.creditSession : '';
  if ($('credits-unit')) $('credits-unit').value = state.creditUnit;
  if ($('credits-session')) $('credits-session').value = state.creditSession;
  $('f-range').value = state.filters.range;
  $('f-quality').value = state.filters.quality;
  if ($('f-status').querySelector('option[value="' + state.filters.status + '"]')) $('f-status').value = state.filters.status;
  if (state.filters.since) $('f-since').value = state.filters.since;
  if (state.filters.until) $('f-until').value = state.filters.until;
  const setGroup = (attr, value) => {
    const buttons = [...document.querySelectorAll('[data-' + attr + ']')];
    if (!buttons.some((b) => b.dataset[attr] === value)) return false;
    buttons.forEach((b) => b.classList.toggle('active', b.dataset[attr] === value));
    return true;
  };
  if (setGroup('gran', saved.gran)) state.gran = saved.gran;
  if (setGroup('metric', saved.metric)) state.metric = saved.metric;
  if (setGroup('ovmetric', saved.ovMetric)) state.ovMetric = saved.ovMetric;
  if (setGroup('rmetric', saved.rMetric)) state.rMetric = saved.rMetric;
  if (setGroup('mmmetric', saved.mmMetric)) state.mmMetric = saved.mmMetric;
  if (saved.autoRefresh && typeof saved.autoRefresh === 'object') {
    $('f-autorefresh').checked = saved.autoRefresh.enabled !== false;
    const interval = String(saved.autoRefresh.interval ?? '');
    if ($('f-interval').querySelector('option[value="' + interval + '"]')) $('f-interval').value = interval;
  }
  if (['trend', 'rhythm'].includes(saved.timeTab)) state.timeTab = saved.timeTab;
  if (Object.keys(DIST_AXES).includes(saved.distDim)) state.distDim = saved.distDim;
  if (Object.keys(QUALITY_FACES).includes(saved.qualityTab)) state.qualityTab = saved.qualityTab;
  if (typeof saved.view === 'string' && saved.view !== 'drill') adoptView(saved.view);
  syncPressed();
}

// ---------- plumbing ----------

function setConn(ok) {
  const el = $('conn');
  el.textContent = ok ? '已连接采集器' : '采集器未连接 · 点击重试';
  el.className = ok ? 'conn ok' : 'conn bad';
  el.title = ok ? '' : '重新查询当前视图；实时流由主进程自动重连';
  if (ok) el.removeAttribute('role');
  else el.setAttribute('role', 'button');
}

// serve 掉线后除了等自动轮询，给用户一条立即重试的入口：重拉维度再刷新
// 当前视图，成功与否都由 setConn 如实回报。
async function retryConnection() {
  $('conn').textContent = '正在重新查询…';
  try {
    await loadDimensions();
    readFilters();
    await refreshView();
  } finally {
    // refreshView reports its own failure in the notice host; the label here
    // follows the SSE stream only, so a retry can never leave it stuck.
    const stream = await window.lens.getStreamState().catch(() => null);
    setConn(stream?.connected === true);
  }
}

// Pane switches are tabs (underline, aria-selected); metric switches are
// independent toggles (pills, aria-pressed). Keeping the two states in separate
// helpers stops a chip class from implying the wrong control type.
function syncPressed() {
  // Compare through dataset instead of building `[data-x="value"]` selectors:
  // a saved setting is untrusted input, and interpolating it into a selector
  // both escapes the string and invites a thrown SyntaxError on odd values.
  const mark = (selector, key, value) => {
    document.querySelectorAll(selector).forEach((btn) => {
      btn.setAttribute('aria-pressed', String(value != null && btn.dataset[key] === value));
    });
  };
  mark('[data-metric]', 'metric', state.metric);
  mark('[data-rmetric]', 'rmetric', state.rMetric);
  mark('[data-ovmetric]', 'ovmetric', state.ovMetric);
  mark('[data-mmmetric]', 'mmmetric', state.mmMetric);
  mark('.gran-btn', 'gran', state.gran);
}

const VIEW_LABELS = {
  overview: '总览', time: '时间', dist: '分布', quality: '质量', cost: '成本',
  billing: '账单', credits: '积分', recap: '复盘', projects: '项目档案',
  collectors: '采集器', live: '实时',
};
const FACE_LABELS = {
  source: '编辑器', model: '模型', agent: '角色', project: '项目', session: '会话',
  matrix: '项目 × 编辑器', trend: '趋势', rhythm: '节奏', status: '状态',
  latency: '时延', alerts: '告警', caliber: '口径',
};

// The trail is derived, never stored: leaving the drill returns to the same
// face it was opened from, so the crumb and the nav highlight must both read
// from `drill.from` plus that view's current face.
function drillTrail() {
  const from = state.drill?.from ?? 'dist';
  const parts = [VIEW_LABELS[from] ?? from];
  if (from === 'dist') parts.push(FACE_LABELS[state.distDim] ?? '分布');
  else if (from === 'quality') parts.push(FACE_LABELS[state.qualityTab] ?? '状态');
  else if (from === 'time') parts.push(FACE_LABELS[state.timeTab] ?? '趋势');
  parts.push('请求明细');
  return parts;
}

function renderDrillCrumb() {
  const host = $('drill-crumb');
  if (!host) return;
  const parts = drillTrail();
  host.replaceChildren();
  parts.forEach((part, i) => {
    if (i) {
      const sep = document.createElement('span');
      sep.className = 'crumb-sep';
      sep.setAttribute('aria-hidden', 'true');
      sep.textContent = '›';
      host.append(sep);
    }
    const span = document.createElement('span');
    span.textContent = part;
    if (i === parts.length - 1) span.setAttribute('aria-current', 'page');
    host.append(span);
  });
  host.setAttribute('aria-label', parts.join(' › '));
}

function syncTabs() {
  document.querySelectorAll('[data-ttab]').forEach((btn) => {
    const on = btn.dataset.ttab === state.timeTab;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-selected', String(on));
  });
  $('tab-time-trend').classList.toggle('hidden', state.timeTab !== 'trend');
  $('tab-time-rhythm').classList.toggle('hidden', state.timeTab !== 'rhythm');
  document.querySelectorAll('[data-distdim]').forEach((btn) => {
    const on = btn.dataset.distdim === state.distDim;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-selected', String(on));
  });
  document.querySelectorAll('.dist-pane').forEach((pane) => {
    pane.classList.toggle('hidden', pane.id !== 'dist-pane-' + state.distDim);
  });
  document.querySelectorAll('[data-qtab]').forEach((btn) => {
    const on = btn.dataset.qtab === state.qualityTab;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-selected', String(on));
  });
  for (const face of ['status', 'latency', 'alerts', 'caliber']) {
    $('tab-quality-' + face).classList.toggle('hidden', state.qualityTab !== face);
  }
}

function syncNav() {
  // A drill-down is a sub-page of the view it came from: that sidebar entry
  // stays lit instead of every entry going dark.
  const navView = state.view === 'drill' ? (state.drill?.from ?? 'dist') : state.view;
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === navView);
  });
  $('open-settings').classList.toggle('active', state.view === 'settings');
  syncTabs();
  syncPressed();
  if (state.view === 'drill') renderDrillCrumb();
  let shown = null;
  document.querySelectorAll('.view').forEach((sec) => {
    const show = sec.id === `view-${state.view}`;
    sec.classList.toggle('hidden', !show);
    if (show) shown = sec;
  });
  // The alerts face keeps its own full-width layout: no filter bar there.
  const alertsFace = state.view === 'quality' && state.qualityTab === 'alerts';
  $('filterbar').classList.toggle('hidden', state.view === 'live' || state.view === 'collectors' || state.view === 'settings' || alertsFace);
  if (alertsFace) resetAlertsNav();
  if (shown) {
    for (const el of chartInstances.keys()) {
      if (shown.contains(el)) resizeChart(el);
    }
  }
  // Entrance choreography plays on view switches only (not on data refresh):
  // restart the animation even when the section was already visible, then drop
  // the class so cards rebuilt by auto-refresh don't replay the stagger.
  if (shown && !reduceMotion) {
    shown.classList.remove('view-enter');
    void shown.offsetWidth;
    shown.classList.add('view-enter');
    if (state.enterTimer !== null) clearTimeout(state.enterTimer);
    state.enterTimer = setTimeout(() => {
      shown.classList.remove('view-enter');
      state.enterTimer = null;
    }, 800);
  }
  saveUiState();
}

// Merged faces: one sidebar entry, several reports behind a chip row. The
// chips only swap panes; data still comes from the same per-kind endpoints.
const DIST_AXES = {
  source: renderSource,
  model: renderModel,
  agent: renderAgent,
  project: renderProject,
  session: renderSession,
  matrix: renderMatrix,
};

async function renderDist() {
  const face = DIST_AXES[state.distDim] ?? renderSource;
  await face();
  // Composition blocks live inside the source and model faces.
  if (state.distDim === 'source' || state.distDim === 'model') await renderComposition();
}

const QUALITY_FACES = {
  status: renderStatus,
  latency: renderLatency,
  alerts: renderAlerts,
  caliber: renderCaliber,
};

function renderQuality() {
  return (QUALITY_FACES[state.qualityTab] ?? renderStatus)();
}

const RENDERERS = {
  overview: renderOverview,
  time: renderTime,
  recap: renderRecap,
  projects: renderProjectArchive,
  dist: renderDist,
  cost: renderCost,
  billing: renderBilling,
  credits: renderCredits,
  quality: renderQuality,
  collectors: renderCollectors,
  live: renderLive,
  settings: renderSettings,
};

// The filter note is the scope line under the filter bar. Auto-refresh being
// off is a warning, not a neutral state: the numbers under it will not move on
// their own, so the prefix is part of the note itself. Both refreshView() and
// the toggle call this — flipping the switch has to warn immediately, and with
// the timer off there is no later repaint to fall back on.
function paintScopeNote(view) {
  const stale = $('f-autorefresh').checked ? '' : '自动刷新已关闭 · 数据不会自己更新 · ';
  if (stale) $('filter-note').dataset.auto = 'off';
  else delete $('filter-note').dataset.auto;
  if (view === 'live' || view === 'settings') {
    $('filter-note').textContent = stale;
  } else if (view === 'collectors' || view === 'billing' || view === 'projects') {
    $('filter-note').textContent = stale + state.viewSummary;
  } else {
    const bits = [rangeLabel()];
    if (state.filters.source) bits.push(srcLabel(state.filters.source));
    if (state.filters.model) bits.push(state.filters.model);
    if (state.filters.project) bits.push('项目 ' + state.filters.project);
    if (state.filters.status) bits.push('状态 ' + statusLabel(state.filters.status));
    const filterText = '当前筛选：' + bits.join(' · ');
    // Renderers may contribute a one-line summary (counts for the active view).
    $('filter-note').textContent = stale + (state.viewSummary ? `${filterText} · ${state.viewSummary}` : filterText);
  }
}

let lensWindowVisible = false;
let refreshGeneration = 0;
let refreshInFlightKey = null;

// Sub-tabs (quality faces, time faces, dist dimensions) fetch their own data.
// Leaving them out of the in-flight key made a quick tab switch ride on the
// previous face's request and paint the new face empty (M18-8).
function subviewKey(view) {
  if (view === 'quality') return state.qualityTab;
  if (view === 'time') return state.timeTab;
  if (view === 'dist') return state.distDim;
  return '';
}

async function refreshView() {
  const view = state.view;
  const fn = RENDERERS[view];
  if (!fn) return;
  const key = view + '|' + subviewKey(view) + '|' + JSON.stringify(state.filters);
  if (refreshInFlightKey === key) return;
  refreshInFlightKey = key;
  const generation = ++refreshGeneration;
  state.viewSummary = '';
  beginProgress();
  try {
    await fn();
    if (view === 'collectors') {
      void loadRestoreSnapshots();
      void loadOffsite();
    }
    // A fetch that was in flight when the user switched views or filters must
    // not paint its stale summary/conn state over the now-active view (D157).
    if (state.view !== view || generation !== refreshGeneration) return;
    if (loadErrorNoticeId) {
      dismissNotice(loadErrorNoticeId);
      loadErrorNoticeId = null;
    }
    paintScopeNote(view);
  } catch (err) {
    if (state.view !== view || generation !== refreshGeneration) return;
    // A failed refresh is a report-load failure, not a dead collector: the
    // SSE stream (and the conn indicator) stays green while serve answers.
    // Mixing the two turned one 10s timeout into a permanent "采集器未连接".
    const coldStart = view === 'overview' && !state.lastReport && !filtersNarrowed() && (Number(err?.status) || 0) === 0;
    if (coldStart && showStartingGuide()) {
      if (loadErrorNoticeId) {
        dismissNotice(loadErrorNoticeId);
        loadErrorNoticeId = null;
      }
    } else {
      loadErrorNoticeId = notify(describeLoadFailure(err), { level: 'error' });
    }
  } finally {
    // A failed request must not leave a key behind for the rest of the session.
    if (generation === refreshGeneration) refreshInFlightKey = null;
    endProgress();
  }
}

function readFilters() {
  state.filters.range = $('f-range').value;
  state.filters.source = $('f-source').value;
  state.filters.model = $('f-model').value;
  state.filters.project = $('f-project').value;
  state.filters.status = $('f-status').value;
  state.filters.quality = $('f-quality').value;
  state.filters.since = $('f-since').value || null;
  state.filters.until = $('f-until').value || null;
  const custom = state.filters.range === 'custom';
  $('custom-since').classList.toggle('hidden', !custom);
  $('custom-until').classList.toggle('hidden', !custom);
}

function connectStream() {
  // The main process owns the single loopback SSE connection and fans frames
  // out over the preload bridge; the renderer has no network access of its own.
  window.lens.onServerFrame(({ event, data }) => {
    if (event === 'usage') {
      try {
        const item = JSON.parse(data);
        pushStream(item);
        if (state.view === 'live') renderStream();
        if (state.view === 'overview') {
          // "最近 12 条" is scoped to the active filters, so a new frame cannot
          // simply be pushed on top: re-query (debounced) instead of letting an
          // out-of-scope row appear in a filtered table.
          if (state.recentTimer !== null) clearTimeout(state.recentTimer);
          state.recentTimer = setTimeout(() => {
            state.recentTimer = null;
            if (state.view !== 'overview') return;
            api('/api/query?' + filterQuery() + '&rows=1&limit=12')
              .then((data) => {
                state.recentFromDb = data.rows ?? [];
                renderRecentRequests();
              })
              .catch(() => { /* next refresh retries */ });
          }, 300);
        }
      } catch {
        // ignore malformed frames
      }
    } else if (event === 'alert') {
      try {
        const alert = JSON.parse(data);
        // The count itself arrives over `alerts-unread`; only the local alerts
        // table needs a repaint here.
        if (alert.muted) return;
        if (state.view === 'quality' && state.qualityTab === 'alerts') renderAlerts();
      } catch {
        // ignore malformed frames
      }
    } else if (event === 'mute') {
      try {
        state.alertsMuted = JSON.parse(data).muted === true;
        syncAlertsMute();
        if (state.alertsMuted) resetAlertsNav();
      } catch {
        // ignore malformed frames
      }
    }
  });
  window.lens.onAlertsUnread?.(({ unread }) => {
    syncAlertsBadge(unread);
    // A muted/unread-cleared frame should also clear the tab hint.
    if (state.alertsNav > 0 && state.view === 'quality' && state.qualityTab === 'alerts') resetAlertsNav();
  });
  window.lens.onStreamState(({ connected }) => setConn(connected));
  window.lens.getStreamState().then((s) => setConn(s?.connected === true));
  window.lens.getAlertUnread?.().then((unread) => syncAlertsBadge(unread));
}

async function resolveBridgeLabel() {
  // Footer provenance only. The real data plane is the preload bridge; a plain
  // browser without it renders the shell but cannot load data (by design).
  try {
    const port = await window.lens.getPort();
    return `IPC 桥 · 127.0.0.1:${port}`;
  } catch {
    return 'IPC 桥不可用';
  }
}

function startClock() {
  const el = $('clock');
  const p = (x) => String(x).padStart(2, '0');
  const tick = () => {
    const d = new Date();
    el.textContent = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  };
  tick();
  setInterval(tick, 1000);
}

async function main() {
  bridgeLabel = await resolveBridgeLabel();
  startClock();
  wireModal();
  document.querySelectorAll('.nav-item').forEach((btn) => {
    // The label collapses to an icon under 900px; title/aria-label keep it
    // identifiable without widening the rail.
    const label = btn.querySelector('span')?.textContent;
    if (label) {
      btn.title = label;
      btn.setAttribute('aria-label', label);
    }
    btn.addEventListener('click', () => {
      state.view = btn.dataset.view;
      // An unread alert badge steers the quality landing face to the alerts tab.
      if (state.view === 'quality' && state.alertsNav > 0) state.qualityTab = 'alerts';
      syncNav();
      refreshView();
    });
  });
  // Merged-page faces. Switching a chip swaps panes and refetches the one face.
  document.querySelectorAll('[data-ttab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.timeTab = btn.dataset.ttab;
      syncNav();
      refreshView();
    });
  });
  document.querySelectorAll('[data-distdim]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.distDim = btn.dataset.distdim;
      syncNav();
      refreshView();
    });
  });
  document.querySelectorAll('[data-qtab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.qualityTab = btn.dataset.qtab;
      syncNav();
      refreshView();
    });
  });
  const conn = $('conn');
  conn.addEventListener('click', () => {
    if (conn.classList.contains('bad')) retryConnection();
  });
  conn.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && conn.classList.contains('bad')) {
      e.preventDefault();
      retryConnection();
    }
  });
  document.querySelectorAll('.gran-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.gran = btn.dataset.gran;
      document.querySelectorAll('.gran-btn').forEach((b) => b.classList.toggle('active', b === btn));
      syncPressed();
      saveUiState();
      refreshView();
    });
  });
  document.querySelectorAll('.metric-btn').forEach((btn) => {
    // Three independent switches share the .metric-btn style: the time view's
    // metric, the overview's request/token choice and the rhythm heatmap's.
    // The settings view's float-mode pair is wired separately.
    btn.addEventListener('click', () => {
      if (btn.dataset.floatmode) return;
      // The distribution chips carry .metric-btn for the shared look but are
      // wired above; the generic switch must not clobber state.metric.
      if (btn.dataset.distdim) return;
      if (btn.dataset.rmetric) {
        state.rMetric = btn.dataset.rmetric;
        document.querySelectorAll('[data-rmetric]').forEach((b) => b.classList.toggle('active', b === btn));
      } else if (btn.dataset.ovmetric) {
        state.ovMetric = btn.dataset.ovmetric;
        document.querySelectorAll('[data-ovmetric]').forEach((b) => b.classList.toggle('active', b === btn));
      } else if (btn.dataset.mmmetric) {
        // The matrix switch only changes the rendered cells: no refetch, the
        // report already carries tokens, requests and amounts for every cell.
        state.mmMetric = btn.dataset.mmmetric;
        document.querySelectorAll('[data-mmmetric]').forEach((b) => b.classList.toggle('active', b === btn));
        syncPressed();
        if (state.matrixData) renderMatrixTable(state.matrixData);
        return;
      } else {
        state.metric = btn.dataset.metric;
        document.querySelectorAll('[data-metric]').forEach((b) => b.classList.toggle('active', b === btn));
      }
      saveUiState();
      refreshView();
    });
  });
  // Filters apply themselves: changing any control (or typing a custom date)
  // re-queries immediately, debounced so a calendar picker does not fire a
  // burst of requests. There is no apply button by design.
  const applyFiltersSoon = () => {
    readFilters();
    if (state.view === 'credits') {
      state.credits = null;
      state.creditsSeq += 1;
    }
    saveUiState();
    if (state.filterTimer !== null) clearTimeout(state.filterTimer);
    state.filterTimer = setTimeout(() => {
      state.filterTimer = null;
      refreshView();
    }, 220);
  };
  for (const id of ['f-range', 'f-source', 'f-model', 'f-project', 'f-status', 'f-quality', 'f-since', 'f-until', 'credits-unit', 'credits-session']) {
    const el = $(id);
    if (!el) continue;
    const apply = () => {
      if (id === 'credits-unit' || id === 'credits-session') {
        state.credits = null;
        state.creditsSeq += 1;
      }
      if (id === 'credits-unit') state.creditUnit = el.value.trim();
      else if (id === 'credits-session') state.creditSession = el.value.trim();
      applyFiltersSoon();
    };
    el.addEventListener('change', apply);
    if (el.tagName === 'INPUT') el.addEventListener('input', apply);
  }
  $('drill-back').addEventListener('click', () => {
    state.view = state.drill?.from ?? 'dist';
    state.drill = null;
    syncNav();
    refreshView();
  });
  let drillSearchTimer = null;
  $('drill-search').addEventListener('input', () => {
    if (drillSearchTimer !== null) clearTimeout(drillSearchTimer);
    drillSearchTimer = setTimeout(() => {
      drillSearchTimer = null;
      if (!state.drill) return;
      state.drill.search = $('drill-search').value.trim();
      state.drill.limit = DRILL_PAGE;
      loadDrill();
    }, 250);
  });
  $('drill-more').addEventListener('click', () => {
    if (!state.drill) return;
    state.drill.limit += DRILL_PAGE;
    loadDrill();
  });
  $('drill-export').addEventListener('click', exportDrill);
  $('credits-export').addEventListener('click', exportCredits);
  $('credits-more').addEventListener('click', loadMoreCredits);
  $('alerts-mute').addEventListener('click', async () => {
    const btn = $('alerts-mute');
    btn.disabled = true;
    try {
      // The SSE mute frame syncs every window; refresh locally as a fallback.
      const data = await api('/api/alerts/mute', { method: 'POST', body: { muted: !state.alertsMuted } });
      state.alertsMuted = data.muted === true;
      syncAlertsMute();
      if (state.alertsMuted) resetAlertsNav();
    } catch {
      // leave the switch as-is; the next render reconciles
    } finally {
      btn.disabled = false;
    }
  });
  // Settings is a view of this window now; the same handler still answers the
  // tray and the float, which route through the main process' navigate event.
  const openSettings = () => {
    state.view = 'settings';
    syncNav();
    refreshView();
  };
  $('open-settings').addEventListener('click', openSettings);
  window.lens?.onNavigate?.((view) => {
    if (!view || !adoptView(view)) return;
    syncNav();
    refreshView();
  });
  $('open-float').addEventListener('click', () => window.lens?.openDashboard?.('float'));
  $('ov-guide').addEventListener('click', async (event) => {
    const action = event.target.closest('[data-guide]');
    if (!action) return;
    const kind = action.dataset.guide;
    if (kind === 'collectors') {
      state.view = 'collectors';
      syncNav();
      refreshView();
      return;
    }
    if (kind === 'collapse') {
      guideState.collapsed = true;
      if (guideState.snapshot) applyGuideSnapshot(guideState.snapshot, guideState.hasData);
      return;
    }
    if (kind === 'expand') {
      guideState.collapsed = false;
      if (guideState.snapshot) applyGuideSnapshot(guideState.snapshot, guideState.hasData);
      return;
    }
    if (kind === 'dismiss') {
      guideState.dismissed = true;
      hideGuide();
      return;
    }
    if (kind === 'recheck') {
      await refreshView();
      return;
    }
    if (kind === 'backup') {
      await enableBackup(action);
      return;
    }
    if (kind === 'autostart') {
      if (!window.lens?.setAutostart) return;
      action.disabled = true;
      try {
        const applied = await window.lens.setAutostart(action.getAttribute('aria-checked') !== 'true');
        const on = applied === true;
        action.setAttribute('aria-checked', String(on));
        action.classList.toggle('on', on);
        const stateEl = action.closest('.gc-tip')?.querySelector('[data-gc="autostart-state"]');
        if (stateEl) stateEl.textContent = on ? '当前：已开启 · 登录系统后自动后台采集' : '当前：关闭';
      } catch (err) {
        notify(`开机自启设置失败：${String(err?.message ?? err)}`, { level: 'error' });
      } finally {
        action.disabled = false;
      }
      return;
    }
    if (kind === 'enable-source') {
      const source = action.dataset.source;
      if (!source || action.disabled) return;
      action.disabled = true;
      try {
        await api('/api/collectors', { method: 'POST', body: { source, enabled: true } });
        notify(`已启用 ${srcLabel(source)} 采集器`);
        await refreshView();
        // A newly enabled source waits for the collector's next tick; refresh a
        // few times soon so the import card picks it up when it starts.
        for (const delay of [1200, 3000, 5500]) {
          setTimeout(() => {
            if (state.view === 'overview') void refreshView();
          }, delay);
        }
      } catch (err) {
        notify(`启用 ${srcLabel(source)} 采集器失败：${String(err?.message ?? err)}`, { level: 'error' });
        action.disabled = false;
      }
      return;
    }
  });
  $('col-risks').addEventListener('click', (e) => {
    const action = e.target.closest('[data-action="backup"]');
    if (action) enableBackup(action);
  });
  $('restore-preview').addEventListener('click', previewSelectedRestore);
  $('restore-stop').addEventListener('click', stopServeForRestore);
  $('restore-apply').addEventListener('click', applySelectedRestore);
  $('restore-rollback').addEventListener('click', rollbackRestore);
  $('restore-restart').addEventListener('click', () => restartServe($('restore-restart'), $('restore-preview-note')));
  $('restore-confirm').addEventListener('change', updateRestoreButtons);
  $('offsite-save')?.addEventListener('click', saveOffsite);
  $('offsite-sync')?.addEventListener('click', syncOffsite);
  $('offsite-pull')?.addEventListener('click', pullOffsiteSnapshots);
  $('offsite-download')?.addEventListener('click', downloadOffsiteSnapshot);
  window.lens?.onOffsiteAutoSync?.((payload) => onOffsiteAutoSync(payload));
  $('restore-snapshot').addEventListener('change', () => {
    state.restorePreview = null;
    state.restorePreviewToken = '';
    $('restore-confirm').checked = false;
    $('restore-preview-details').replaceChildren();
    $('restore-preview-note').textContent = '';
    updateRestoreButtons();
  });
  const openArchiveFromClick = (event) => {
    const button = event.target.closest('[data-project-archive]');
    if (!button) return false;
    event.preventDefault();
    event.stopPropagation();
    openProjectArchive(button.dataset.projectArchive);
    return true;
  };
  $('project-table').addEventListener('click', openArchiveFromClick);
  $('recap-projects').addEventListener('click', openArchiveFromClick);
  const handleTodoTableClick = async (event) => {
    const audit = event.target.closest('[data-todo-audit]');
    if (audit) {
      state.todoAuditKey = audit.dataset.todoAudit;
      await renderTodoAudit();
      return;
    }
    const button = event.target.closest('[data-todo-action]');
    if (!button) return;
    button.disabled = true;
    try {
      await transitionTodo(button.dataset.todoAction, button.dataset.todoKey, Number(button.dataset.todoVersion));
    } catch (error) {
      await askModal({ title: '待办流转失败', body: String(error?.message ?? error), confirmText: '知道了', cancelable: false });
      button.disabled = false;
    }
  };
  $('recap-todos').addEventListener('click', handleTodoTableClick);
  $('recap-today-todos').addEventListener('click', handleTodoTableClick);
  for (const [id, key] of [['recap-todo-status', 'status'], ['recap-todo-source', 'source'], ['recap-todo-project', 'project']]) {
    $(id).addEventListener('change', (event) => {
      state.todoFilters[key] = event.target.value;
      renderRecap();
    });
  }
  $('project-archive-select').addEventListener('change', (event) => {
    state.projectArchiveKey = event.target.value;
    refreshView();
  });
  $('col-grid').addEventListener('click', (e) => {
    const sw = e.target.closest('.switch');
    if (sw) return toggleCollector(sw);
    const ex = e.target.closest('.mgr-expand');
    if (ex) toggleRuns(ex);
  });
  $('serve-restart').addEventListener('click', restartServe);
  restoreUiState();
  // View titles are real headings, not styled divs: screen readers get a
  // document outline (h2 per panel) without changing the visual language.
  document.querySelectorAll('.view .panel-title').forEach((title) => {
    title.setAttribute('role', 'heading');
    title.setAttribute('aria-level', '2');
  });
  refreshChartTheme();
  window.addEventListener('lens:theme', () => {
    refreshChartTheme();
    if (state.view !== 'settings' && state.view !== 'drill') refreshView();
  });
  // The settings file is the one theme source: adopt it here so a theme picked
  // in the float panel is already in force when the dashboard opens.
  const bootSettings = await window.lens.getSettings();
  if (FLOAT_THEMES.includes(bootSettings?.floatTheme) && window.lensTheme?.get() !== bootSettings.floatTheme) {
    window.lensTheme.init(bootSettings.floatTheme);
    refreshChartTheme();
  }
  // A tray/float settings click may have landed before this window wired its
  // navigate listener; claim the parked intent so the first paint shows it.
  const pendingView = await window.lens.takeNavigate?.();
  if (pendingView) adoptView(pendingView);
  await loadDimensions();
  readFilters();
  syncNav();
  await refreshView();
  connectStream();
  $('collector-idle').addEventListener('change', async (event) => {
    const idleIntervalMs = Number(event.target.value);
    const intervalLabel = event.target.selectedOptions?.[0]?.textContent ?? `${idleIntervalMs}ms`;
    event.target.disabled = true;
    try {
      await api('/api/collectors/interval', { method: 'POST', body: { idleIntervalMs } });
      await refreshView();
      notify(`空闲采集间隔已保存为 ${intervalLabel}`);
    } catch (err) {
      notify(`采集间隔保存失败：${err.message}`, { level: 'error' });
    } finally {
      event.target.disabled = false;
    }
  });
  $('f-autorefresh').addEventListener('change', () => applyAutoRefresh());
  $('f-interval').addEventListener('change', () => applyAutoRefresh());
  applyAutoRefresh();
}

// Views whose data moves without new usage events: ingest runs and cursors
// (collectors, caliber), the sliding 5-minute session window (live), and the
// price table behind money reports (cost, matrix). They always refresh.
const ALWAYS_REFRESH = new Set(['live', 'collectors', 'caliber', 'cost', 'matrix']);

// Idle ticks cost seven queries and a full repaint for nothing. /health joins
// the usage stream sequence with the report data version, so activity-only
// writes also invalidate reports. The skip streak is capped so out-of-band
// writes surface within ~35s.
async function idleSkip() {
  if (ALWAYS_REFRESH.has(state.view)) return false;
  const token = `${new Date().toDateString()}`;
  try {
    const health = await api('/health');
    const next = `${health.bootId ?? ''}|${health.lastSeq}|${health.dataVersion ?? 0}|${token}`;
    if (next === state.tickToken && state.tickSkips < 6) {
      state.tickSkips += 1;
      return true;
    }
    state.tickToken = next;
    state.tickSkips = 0;
  } catch {
    // serve unreachable: fall through so refreshView surfaces the error
  }
  return false;
}

// Automatic refresh: one timer for the active view. Re-created whenever the
// checkbox or the interval changes, so switching 5s -> 30s never leaves the
// old fast timer running. When disabled the page only updates on user actions
// (nav, filters, apply) plus the SSE stream on the live view.
function applyAutoRefresh() {
  const enabled = $('f-autorefresh').checked;
  const intervalMs = Number($('f-interval').value) || 5000;
  $('f-interval').disabled = !enabled;
  saveUiState();

  if (state.refreshTimer !== null) {
    clearInterval(state.refreshTimer);
    state.refreshTimer = null;
  }
  // Warn (or un-warn) on the spot: when the timer stops, nothing else will
  // repaint this note, and a stale warning would be as wrong as none at all.
  paintScopeNote(state.view);
  if (!enabled) return;
  state.refreshTimer = setInterval(async () => {
    // A drill-down is a frozen slice of one filter at one moment; refreshing it
    // under the user's cursor would be disorienting. Settings has no data feed,
    // and a repaint there would clobber a half-typed update URL.
    if (state.view === 'drill' || state.view === 'settings') return;
    // The dashboard is created hidden at cold start. Chromium can still report
    // document.visible for a show:false window, so main also sends an explicit
    // visibility state (D158).
    if (document.hidden || !lensWindowVisible) return;
    // Dimensions reconcile even on skipped ticks: a select rebuild deferred
    // while focused must still land once the user leaves it.
    if (await idleSkip()) {
      loadDimensions();
      return;
    }
    refreshView();
    loadDimensions();
  }, intervalMs);
}

window.lens?.onWindowVisibility?.((visible) => {
  lensWindowVisible = visible === true;
  if (lensWindowVisible) refreshView();
});
main();
