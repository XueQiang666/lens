let lastEventTs = 0;
let throughMode = false;
// setThrough() owns the first ignore decision: before it runs, a float-settings
// apply must not send its own (startup would flash interactive then re-ignore).
let throughReady = false;
let collectorsMode = false;
let ignoreState = null;
let activeMode = null;
const $ = (id) => document.getElementById(id);

let alertCount = 0;
function setAlertBadge(n, title) {
  alertCount = n;
  const badge = $('alert-badge');
  badge.textContent = String(n);
  badge.hidden = n === 0;
  if (title) badge.title = `最近告警：${title} · 点击查看`;
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
}

// The float's copy of the reading formatter. The dashboard renders records with
// fmtInt and readings with this; both files must print the same shorthand for
// the same number, so a change here belongs in dashboard.js too (and the guard
// in test/dashboard.test.mjs compares the two).
function fmtInt(n) {
  return String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function fmtTokens(n) {
  const num = Number(n) || 0;
  const abs = Math.abs(num);
  if (abs >= 1e8) return `${(num / 1e8).toFixed(2)}亿`;
  if (abs >= 1e4) {
    // 99,999,999 rounds to 10000.0万 at one decimal; that is one 亿.
    if (Math.abs(Number((num / 1e4).toFixed(1))) >= 1e4) return `${(num / 1e8).toFixed(2)}亿`;
    return `${(num / 1e4).toFixed(1)}万`;
  }
  return fmtInt(num);
}

// Hero splits the shorthand into number and unit so the unit can stay one
// size step down and the number never wraps mid-value on a narrow dock strip.
function heroParts(value) {
  const text = fmtTokens(value);
  const match = /^(.+?)(亿|万)$/.exec(text);
  return match ? [match[1], match[2]] : [text, ''];
}

let heroNumEl = null;
let heroUnitEl = null;
function paintHeroValue(value) {
  if (!heroNumEl) {
    heroNumEl = document.querySelector('#th-value .th-num');
    heroUnitEl = document.querySelector('#th-value .th-unit');
  }
  const [num, unit] = heroParts(value);
  heroNumEl.textContent = num;
  if (heroUnitEl.textContent !== unit) heroUnitEl.textContent = unit;
}

function fmtMs(n) {
  if (n === null || n === undefined) return '—';
  return n >= 1000 ? `${(n / 1000).toFixed(1)}s` : `${Math.round(n)}ms`;
}

function fmtDuration(n) {
  if (n === null || n === undefined) return '未记录';
  return fmtMs(n);
}

const NUM_FMT = new Intl.NumberFormat('en-US');
const COL_STATE_TEXT = { ok: '正常', error: '错误', partial: '部分失败', unavailable: '不可用', empty: '未检测到日志', idle: '待采集', disabled: '已停用' };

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

function collectorCard(c) {
  const status = COL_STATE_TEXT[c.status] ? c.status : 'idle';
  const statusText = COL_STATE_TEXT[status];
  const name = esc(c.id);
  const label = esc(c.label || c.id);
  const path = c.path ? esc(c.path) : (c.enabled ? '未配置路径' : '未启用 · 不参与采集');
  const requests = NUM_FMT.format(Number(c.requests) || 0);
  const tokens = fmtTokens(c.totalTokens);
  const est = c.estimated ? ' <span class="est">(估)</span>' : '';
  const lastOk = fmtAgo(c.lastOkAt);
  const run = c.lastRun;
  const rowsNew = Number(run?.rowsNew) || 0;
  const rowsDup = Number(run?.rowsDup) || 0;
  const rowsBad = Number(run?.rowsBad) || 0;
  const files = Number(run?.filesScanned) || 0;
  const runTitle = run ? `最近一轮扫描 ${files} 个文件 · 新增 / 重复 / 坏行` : '尚未运行过采集';
  const scanned = Number(c.coverage?.databasesScanned) || 0;
  const total = Number(c.coverage?.databases) || 0;
  const coverage = c.coverage?.outcome === 'partial'
    ? (typeof c.coverage.databasesScanned === 'number' && typeof c.coverage.databases === 'number'
      ? ` · 库 ${scanned}/${total}`
      : ` · ${esc(c.coverageReason || c.coverage.reason || '覆盖不全')}`)
    : '';
  const metaLeft = run ? `${esc(lastOk)} · 新 ${rowsNew} / 重 ${rowsDup} / 坏 ${rowsBad}${coverage}` : `${esc(lastOk)} · 未运行`;
  const metaRight = `${requests} 条 · ${tokens}${est}`;
  const meta = c.enabled
    ? `<div class="col-meta"><span title="${esc(runTitle)}">${metaLeft}</span><span class="col-num">${metaRight}</span></div>`
    : '';
  const err = c.lastError ? `<div class="col-err">${esc(c.lastError)}</div>` : '';
  return `<div class="col-card ${status}">` +
    `<div class="col-top"><span class="col-dot" aria-hidden="true"></span><span class="col-name">${name}</span><span class="col-label">${label}</span><span class="col-state">${esc(statusText)}</span></div>` +
    `<div class="col-path" title="${path}">${path}</div>` +
    meta +
    err +
    '</div>';
}

function renderCollectors(data) {
  const list = Array.isArray(data.collectors) ? data.collectors : [];
  const sum = data.summary ?? {};
  const enabled = Number(sum.enabled) || 0;
  const total = Number(sum.total) || 0;
  const ok = Number(sum.ok) || 0;
  const errors = Number(sum.error) || 0;
  const partial = Number(sum.partial) || 0;
  const unavailable = Number(sum.unavailable) || 0;
  const empty = Number(sum.empty) || 0;
  const idle = Number(sum.idle) || 0;
  const collector = sum.collector ?? null;
  const live = collector?.ticking === true;
  const lastTickAt = collector?.lastTickAt ?? null;
  const parts = [`${enabled}/${total} 启用`, `${ok} 正常`];
  if (errors) parts.push(`${errors} 错误`);
  if (partial) parts.push(`${partial} 部分失败`);
  if (unavailable) parts.push(`${unavailable} 不可用`);
  if (empty) parts.push(`${empty} 未检测到日志`);
  if (idle) parts.push(`${idle} 待采集`);
  const summaryText = parts.join(' · ');
  const poll = live ? '采集中' : `上轮 ${fmtAgo(lastTickAt)}`;
  $('col-summary').innerHTML =
    `<span class="col-live${live ? ' on' : ''}" aria-hidden="true"></span>` +
    `<span class="col-sum-text">${esc(summaryText)}</span>` +
    `<span class="col-poll">${esc(poll)}</span>`;
  $('col-list').innerHTML = list.map(collectorCard).join('');
  // 采集器视图读的是采集器健康，但“面板本身还活着吗”仍由三态负责。
  paintStream();
}

function setCollectorsMode(on) {
  collectorsMode = Boolean(on);
  $('f-body').classList.toggle('col-mode', collectorsMode);
  $('collectors').hidden = !collectorsMode;
  const btn = $('btn-collectors');
  btn.classList.toggle('active', collectorsMode);
  btn.setAttribute('aria-checked', String(collectorsMode));
  btn.title = collectorsMode ? '采集器状态：开 · 点击返回读数' : '采集器状态';
  refresh();
}

// —— 模式弹层 ——
// 标题栏只留四枚按钮：模式 / 穿透 / 主界面 / 收起。三种展示模式与采集器入口
// 都在弹层里，两步内切换，不必打开主窗。
const MODES = new Set(['detailed', 'compact', 'dock']);
function setModeMenu(open) {
  const menu = $('mode-menu');
  const btn = $('btn-mode');
  const next = Boolean(open);
  menu.hidden = !next;
  btn.classList.toggle('active', next);
  btn.setAttribute('aria-expanded', String(next));
}
function paintModeMenu() {
  document.querySelectorAll('[data-mode]').forEach((item) => {
    item.setAttribute('aria-checked', String(item.dataset.mode === floatMode));
  });
}

// 今日总 token 英雄读数：数值变化时计数补间 + 辉光脉冲，gauge 宽度过渡 + 常驻扫光。
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
let heroRaw = 0;
let heroRaf = 0;
let heroTickTimer = 0;
let heroDeltaTimer = 0;

// 采样节拍与刷新频率解耦：数字按设置的节奏更新（1 秒档即每秒刷新），增量
// 徽标与心电图按固定 3 秒采样。绑在刷新上时，1 秒档没有新请求就每秒归零。
const BEAT_MS = 3000;
let beatTotal = 0;
let beatDay = null;
let beatAt = 0;

// 心电图：每个槽位代表一次 3 秒采样。峰高取该窗口增量的对数（百万级打满），
// 零增量画平线，负增量向下刺；跨日清空从头起跳。
const ECG_SLOTS = 14;
const ECG_W = 224;
const ECG_BASE = 28;
const ECG_SLOT = ECG_W / ECG_SLOTS;
const ecgBeats = new Array(ECG_SLOTS).fill(0);

function ecgAmp(delta) {
  const n = Math.abs(delta);
  if (!n) return 0;
  const a = Math.min(1, Math.log10(1 + n) / 6);
  return delta < 0 ? -a : a;
}

function ecgBeatPath(x0, amp) {
  const y = ECG_BASE;
  const xEnd = (x0 + ECG_SLOT).toFixed(1);
  if (!amp) return ` L ${xEnd} ${y}`;
  const dir = amp > 0 ? -1 : 1;
  const h = 4 + 16 * Math.abs(amp);
  const depth = dir < 0 ? h : Math.min(5, h * 0.35);
  const over = dir < 0 ? Math.min(3, h * 0.22) : 0;
  const x1 = (x0 + ECG_SLOT * 0.28).toFixed(1);
  const x2 = (x0 + ECG_SLOT * 0.34).toFixed(1);
  const x3 = (x0 + ECG_SLOT * 0.46).toFixed(1);
  const x4 = (x0 + ECG_SLOT * 0.58).toFixed(1);
  const x5 = (x0 + ECG_SLOT * 0.72).toFixed(1);
  const dipY = (y - dir * 1.5).toFixed(1);
  const peakY = (y + dir * depth).toFixed(1);
  const overY = (y - dir * over).toFixed(1);
  return ` L ${x1} ${y} L ${x2} ${dipY} L ${x3} ${peakY} L ${x4} ${overY} L ${x5} ${y} L ${xEnd} ${y}`;
}

function drawEcg() {
  let d = '';
  let pen = false;
  for (let i = 0; i < ECG_SLOTS; i++) {
    const amp = ecgBeats[i];
    const x0 = i * ECG_SLOT;
    if (amp === null) { pen = false; continue; }
    if (!pen) {
      const x = x0.toFixed(1);
      d += `M ${x} ${ECG_BASE}`;
      pen = true;
    }
    d += ecgBeatPath(x0, amp);
  }
  $('ecg-trace').setAttribute('d', d);
  const last = ecgBeats[ECG_SLOTS - 1];
  const head = $('ecg-head');
  head.setAttribute('opacity', last === null ? '0' : '1');
  if (last === null) return;
  const amp = last;
  const peakY = amp > 0
    ? ECG_BASE - (4 + 16 * amp)
    : amp < 0 ? ECG_BASE + Math.min(5, (4 + 16 * -amp) * 0.35) : ECG_BASE;
  head.setAttribute('cx', ((ECG_SLOTS - 1) * ECG_SLOT + ECG_SLOT * 0.46).toFixed(1));
  head.setAttribute('cy', peakY.toFixed(1));
  if (!reduceMotion) {
    head.classList.remove('beat');
    void head.getBoundingClientRect();
    head.classList.add('beat');
  }
}

function pushEcg(delta, reset) {
  if (reset) ecgBeats.fill(0);
  ecgBeats.shift();
  ecgBeats.push(ecgAmp(delta));
  drawEcg();
}

function paintDelta(delta) {
  const deltaEl = $('th-delta');
  const sign = delta < 0 ? '−' : '+';
  deltaEl.textContent = sign + fmtTokens(Math.abs(delta)).replace(/\.0(?=[万亿])/g, '');
  deltaEl.className = 'th-delta ' + (delta > 0 ? 'up' : (delta < 0 ? 'down' : 'zero'));
  if (delta > 0 && !reduceMotion) {
    deltaEl.classList.remove('pop');
    void deltaEl.offsetWidth;
    deltaEl.classList.add('pop');
    if (heroDeltaTimer) clearTimeout(heroDeltaTimer);
    heroDeltaTimer = setTimeout(() => deltaEl.classList.remove('pop'), 700);
  }
}

function setHero(total, input, output, requests, day = null) {
  const target = Number(total) || 0;
  const changed = target !== heroRaw;
  if (heroRaf) cancelAnimationFrame(heroRaf);
  heroRaf = 0;
  if (reduceMotion || !changed) {
    heroRaw = target;
    paintHeroValue(target);
  } else {
    const from = heroRaw;
    heroRaw = target;
    const t0 = performance.now();
    const dur = 700;
    const step = (t) => {
      const p = Math.min(1, (t - t0) / dur);
      const eased = 1 - Math.pow(1 - p, 4);
      paintHeroValue(from + (target - from) * eased);
      heroRaf = p < 1 ? requestAnimationFrame(step) : 0;
    };
    heroRaf = requestAnimationFrame(step);
  }
  const inTok = Number(input) || 0;
  const outTok = Number(output) || 0;
  const sum = inTok + outTok;
  const inPct = sum > 0 ? (inTok / sum) * 100 : 0;
  const inW = inPct.toFixed(1) + '%';
  const outW = (sum > 0 ? 100 - inPct : 0).toFixed(1) + '%';
  $('th-in').style.width = inW;
  $('th-out').style.width = outW;
  const reqText = (Number(requests) || 0).toLocaleString('en-US');
  $('th-sub').textContent = `入 ${fmtTokens(inTok)} · 出 ${fmtTokens(outTok)} · ${reqText}次`;
  // 增量徽标按固定 3 秒节拍采样：同日取窗口差值，跨日从 0 起算，首读记 +0。
  // 两次节拍之间的刷新只更新数字，徽标保持不变，1 秒档才不会每秒归零。
  // 断流时整段跳过：心电图与增量必须停住，不能继续“跑”出没有发生的增量。
  if (day !== null && streamPhase() === 'live') {
    const now = performance.now();
    if (beatDay === null || beatDay !== day) {
      beatDay = day;
      beatTotal = target;
      beatAt = now;
      pushEcg(0, true);
      paintDelta(0);
    } else if (now - beatAt >= BEAT_MS) {
      const delta = target - beatTotal;
      beatTotal = target;
      beatAt = now;
      pushEcg(delta, false);
      paintDelta(delta);
    }
  }
  if (changed && !reduceMotion) {
    const hero = $('today-hero');
    hero.classList.remove('tick');
    void hero.offsetWidth;
    hero.classList.add('tick');
    if (heroTickTimer) clearTimeout(heroTickTimer);
    // Long enough for the one-shot shimmer (1.4s) to finish before the class
    // (and with it the animation) is removed.
    heroTickTimer = setTimeout(() => hero.classList.remove('tick'), 1500);
  }
}

// 分源与活跃会话各只露 2 条：3 个来源×3 个会话时，默认 320×380 的首屏会多出
// 一行滚动。多出来的收进标题行右侧的「+N」，点开才铺满（展开态只在本次会话
// 有效，不写设置——那是临时查看，不是偏好）。
const LIST_CAP = 2;
const expanded = { sources: false, sessions: false };
let lastSnap = null;

function setMoreChip(kind, total) {
  const btn = document.querySelector(`[data-more="${kind}"]`);
  if (!btn) return;
  const open = expanded[kind];
  btn.hidden = total <= LIST_CAP;
  if (btn.hidden) return;
  btn.textContent = open ? '收起' : `+${total - LIST_CAP}`;
  btn.setAttribute('aria-expanded', String(open));
  btn.title = open ? '收起多余条目' : `还有 ${total - LIST_CAP} 条，点击展开`;
}

function srcRow(r) {
  const estTag = ['qoder', 'qoder-desktop'].includes(r.source) ? ' <span class="est">(估)</span>' : '';
  return `<div class="src-row"><span class="src-name">${esc(r.source)}${estTag}</span>`
    + `<span class="src-num">${fmtTokens(r.total_tokens)} · ${r.requests}次</span></div>`;
}

function sessRow(s) {
  return `<div class="sess-row">${esc(s.source)} · ${esc(s.project_key || String(s.session_id).slice(0, 8))} · ${s.requests}次 · ${fmtTokens(s.total_tokens)}</div>`;
}

function renderLists(snap) {
  const perSource = snap?.today?.perSource ?? [];
  const sources = expanded.sources ? perSource : perSource.slice(0, LIST_CAP);
  $('today').querySelector('.value').innerHTML = sources.length ? sources.map(srcRow).join('') : '—';
  setMoreChip('sources', perSource.length);

  const sessions = snap?.activeSessions ?? [];
  const shown = expanded.sessions ? sessions : sessions.slice(0, LIST_CAP);
  $('sessions').querySelector('.value').innerHTML = shown.length ? shown.map(sessRow).join('') : '无';
  setMoreChip('sessions', sessions.length);
}

function render(snap) {
  const now = Date.now();
  const lr = snap.lastRequest;
  const lastValue = $('last').querySelector('.value');
  if (lr && now - Date.parse(lr.ts_utc) < 5 * 60 * 1000) {
    lastEventTs = Date.parse(lr.ts_utc);
    const rate = lr.output_tps ? ` · ${lr.output_tps.toFixed(1)} t/s` : '';
    const est = lr.token_quality === 'estimated' ? ' <span class="est">(估)</span>' : '';
    const inTok = Number(lr.input_tokens) || 0;
    const outTok = Number(lr.output_tokens) || 0;
    const total = inTok + outTok;
    const gauge = total > 0
      ? `<div class="lr-gauge"><span class="seg in" style="width:${(inTok / total * 100).toFixed(1)}%"></span><span class="seg out" style="width:${(outTok / total * 100).toFixed(1)}%"></span></div>`
      : '';
    lastValue.innerHTML =
      `<div class="lr-model">${esc(lr.model_display || lr.model_raw || '—')}</div>` +
      `<div class="lr-metrics">首字 ${fmtMs(lr.ttft_ms)} · 时长 ${fmtDuration(lr.duration_ms)}${rate}</div>` +
      `<div class="lr-io">入 ${fmtTokens(inTok)} / 出 ${fmtTokens(outTok)}${est}</div>` +
      gauge;
  } else {
    lastValue.textContent = '—';
  }

  lastSnap = snap;
  renderLists(snap);

  const tt = snap.today?.total ?? null;
  setHero(tt?.total_tokens ?? 0, tt?.input_tokens ?? 0, tt?.output_tokens ?? 0, tt?.requests ?? 0, snap.today?.day ?? null);

  // “活跃 / 空闲”只是有没有新请求；链路是否可信由 paintStream 的三态决定。
  activeNow = Boolean(lastEventTs) && now - lastEventTs < 5000;
  paintStream();
  // 内容变了才可能装不下：一次渲染之后排一次高度复核。
  scheduleFit();
}

// Data plane: no sockets in the renderer, everything goes through the preload
// bridge (the main process owns the loopback connection).
async function request(path) {
  const res = await window.lens.api(path);
  if (!res?.ok) throw new Error(res?.error ?? `HTTP ${res?.status}`);
  return res.json;
}

// —— 断流三态 ——
// live：刚拉到读数且事件通道在；stale：读数可能过期（事件通道断了，或拉取迟到）；
// offline：明确拉不到。body[data-stream] 是唯一对外信号：状态点的颜色、读数的
// 透明度、最后更新时间都从它派生，三种展示模式共用同一套判定。
const link = { streamUp: false, lastOkAt: 0, lastFailAt: 0, lastDataAt: null };
let activeNow = false;

function streamPhase() {
  const now = Date.now();
  // 至少 8 秒、或两个半刷新周期：一次慢请求不该被当成断流，卡死的轮询必须被看见。
  const staleAfter = Math.max(8000, refreshMs * 2.5);
  if (link.lastFailAt > link.lastOkAt && !link.streamUp) return 'offline';
  if (!link.lastOkAt) return 'stale';
  if (now - link.lastOkAt > staleAfter) return 'stale';
  if (!link.streamUp || link.lastFailAt > link.lastOkAt) return 'stale';
  return 'live';
}

function fmtClock(iso) {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return '—';
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function fmtClockSec(iso) {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return '—';
  const d = new Date(at);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function paintStream() {
  const phase = streamPhase();
  if (document.body.dataset.stream !== phase) {
    // 回到 live 时重开一个心跳窗口：断流期间攒下的增量不该被算成“刚刚 3 秒涨的”。
    if (phase === 'live') beatDay = null;
    document.body.dataset.stream = phase;
  }
  const statusEl = $('status');
  const label = phase === 'offline'
    ? '离线'
    : phase === 'stale'
      ? (link.lastOkAt ? '滞后' : '连接中')
      : collectorsMode ? '在线' : (activeNow ? '活跃' : '空闲');
  if (statusEl.textContent !== label) statusEl.textContent = label;

  const timeEl = $('last-update');
  if (phase === 'live') {
    if (!timeEl.hidden) timeEl.hidden = true;
    return;
  }
  const text = link.lastDataAt ? `最后更新 ${fmtClock(link.lastDataAt)}` : '尚无数据';
  if (timeEl.textContent !== text) timeEl.textContent = text;
  if (timeEl.hidden) timeEl.hidden = false;
}

function markRefreshOk(snap) {
  link.lastOkAt = Date.now();
  if (snap?.generatedAt) link.lastDataAt = snap.generatedAt;
  // The footer always says when the numbers were taken — in live mode too, so
  // a 3-second poll still shows the snapshot's own timestamp rather than a
  // fresh-looking clock.
  const through = $('float-data-through');
  if (through && link.lastDataAt) through.textContent = `数据截至 ${fmtClockSec(link.lastDataAt)}`;
  paintStream();
}

function markRefreshFail() {
  link.lastFailAt = Date.now();
  paintStream();
}

async function refresh() {
  try {
    if (collectorsMode) {
      const data = await request('/api/collectors');
      renderCollectors(data);
      markRefreshOk(data);
      return;
    }
    const snap = await request('/snapshot');
    render(snap);
    markRefreshOk(snap);
  } catch {
    markRefreshFail();
  }
}

// 悬浮框偏好由设置页写入、主进程校验并广播：展示模式（详细 / 简洁）与
// 轮询节奏。简洁模式只留今日总 token 区块，隐藏最近请求 / 今日累计 / 活跃会话。
let floatMode = 'detailed';
// 吸附态是强制穿透的：窗口忽略鼠标，直到指针进入带内才临时收回。
let docked = false;
let refreshMs = 5000;
let refreshTimer = 0;

// 高度跟随内容：标题栏 + 已可见段落 + 页脚。宽度不动，位置不动。
let userSized = false;
let fitTimer = 0;

function desiredFloatHeight() {
  const header = $('f-drag');
  const body = $('f-body');
  const foot = document.querySelector('.f-foot');
  if (!header || !body || !foot) return null;
  const style = getComputedStyle(body);
  const gap = parseFloat(style.rowGap) || 0;
  const kids = [...body.children].filter((el) => el.offsetParent !== null);
  const content = kids.reduce((sum, el) => sum + el.offsetHeight, 0)
    + gap * Math.max(0, kids.length - 1)
    + (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
  // 12 = 浮窗四周 6px 透明留白（.float 的 margin）；+1 吸收亚像素舍入，
  // 否则内容恰好高 1px 时会出现无谓滚动条。
  return Math.round(12 + header.offsetHeight + content + foot.offsetHeight) + 1;
}

// 展示模式切换是显式动作（“只看英雄区”），照旧立刻重排。
function fitFloatHeight() {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const height = desiredFloatHeight();
    if (height === null) return;
    window.lens.setFloatBounds({ height });
    // Patches stream over a fire-and-forget channel; persist once it landed.
    window.setTimeout(() => window.lens.persistFloat(), 80);
  }));
}

// 内容变化（新请求、来源增减、展开/收起）后重排一次。防抖到一次刷新之内，
// 避免轮询期间反复改窗口高度；量到内容已经正好时一次都不发。
function scheduleFit() {
  if (fitTimer) clearTimeout(fitTimer);
  fitTimer = setTimeout(() => {
    fitTimer = 0;
    requestAnimationFrame(() => requestAnimationFrame(fitToContent));
  }, 160);
}

function fitToContent() {
  // 用户自己拖过缩放手柄：本会话不再替他改高度。吸附带尺寸由主进程锁定；
  // 采集器面板本身就是滚动列表，撑高窗口只会变成一屏卡片。
  if (docked || userSized || collectorsMode) return;
  const height = desiredFloatHeight();
  if (height === null) return;
  if (Math.abs(height - window.innerHeight) < 2) return;
  window.lens.setFloatBounds({ height });
}

// 吸附带可被拖宽拖窄：宽度两档降级，优先保住数字与入/出读数。
// 640 以下先让出心电图，520 以下再让出“穿透中”提示；明细最后以省略号兜底。
function applyDockWidth() {
  const width = window.innerWidth;
  document.body.classList.toggle('dock-mid', docked && width < 640);
  document.body.classList.toggle('dock-narrow', docked && width < 520);
}
window.addEventListener('resize', applyDockWidth);

function applyFloatSettings(next, fit = true) {
  if (!next || typeof next !== 'object') return;
  if (['void', 'abyss', 'ember', 'blueprint', 'sugar', 'forest'].includes(next.floatTheme)) {
    document.body.dataset.theme = next.floatTheme;
  }
  if (MODES.has(next.floatMode)) {
    const changed = floatMode !== next.floatMode;
    floatMode = next.floatMode;
    docked = floatMode === 'dock';
    paintModeMenu();
    document.body.classList.toggle('compact', floatMode === 'compact');
    document.body.classList.toggle('dock', docked);
    applyDockWidth();
    // 模式切换后主进程会自己定穿透值（吸附强制开、退出按保存的偏好），本地
    // 缓存必须作废重发：留着旧值会让下一次 applyIgnore() 被去重吃掉，窗口的
    // 真实穿透状态和渲染端认知从此对不上。
    if (changed) ignoreState = null;
    // 吸附默认整条穿透；退出后回到用户保存的穿透偏好。
    if (throughReady) applyIgnore(throughMode || docked);
    // Startup keeps the persisted size; only a live mode switch re-fits, so a
    // height the user dragged themselves is never trampled on launch. Docked
    // geometry is the main process' call (fixed strip), not a content fit.
    if (changed && fit && floatMode !== 'dock') fitFloatHeight();
  }
  const ms = Number(next.floatRefreshMs);
  if (ms > 0 && (ms !== refreshMs || !refreshTimer)) {
    refreshMs = ms;
    if (refreshTimer) clearInterval(refreshTimer);
    refreshTimer = setInterval(refresh, refreshMs);
  }
  // 背景透明只换面板填充（发丝线/角标保留）。可见度按百分比淡化背景遮罩，
  // 文字永不参与——旧实现给 #app 设 opacity，白字压白墙只有 1.06:1。
  if (typeof next.floatGlass === 'boolean') {
    document.body.classList.toggle('glass', next.floatGlass);
  }
  applyVisibility(Number(next.floatOpacity));
}

// 40–100% 线性映射到 0.70–0.92 的面板遮罩：0.70 是浅色主题（星糖）在深色壁纸
// 下仍能守住正文 4.5:1 的下限，滑杆到此为止，再低就只能牺牲可读性。
function applyVisibility(percent) {
  if (!(percent >= 40 && percent <= 100)) return;
  const alpha = 0.70 + 0.22 * ((percent - 40) / 60);
  document.documentElement.style.setProperty('--panel-alpha', alpha.toFixed(3));
}

// 点击穿透状态：徽标 + 按钮 + 面板描边同步。穿透为可选模式，默认关闭（可交互）。
// 吸附模式强制穿透，与保存的偏好无关，所以生效值统一走 applyIgnore()。
function setThrough(on) {
  throughMode = Boolean(on);
  document.body.classList.toggle('through', throughMode);
  $('through-badge').hidden = !throughMode;
  const btn = $('btn-through');
  btn.classList.toggle('active', throughMode);
  btn.setAttribute('aria-pressed', String(throughMode));
  btn.title = throughMode ? '点击穿透：开 · 点击关闭' : '点击穿透：关 · 点击开启';
  throughReady = true;
  applyIgnore(throughMode || docked);
}

// 穿透模式下转发 mousemove：悬停可交互区域时临时收回穿透，使按钮与拖动始终可达。
function applyIgnore(v) {
  if (ignoreState !== v) {
    ignoreState = v;
    window.lens.setFloatIgnore(v);
  }
}

// mouseleave 也会在指针其实还在窗口上时触发（收回穿透后系统会重新指向窗口），
// 所以离开前先拿真实光标位置核对，避免带子在指针底下反复抖动。
async function releaseDockPointer() {
  const [bounds, cursor] = await Promise.all([window.lens.getFloatBounds(), window.lens.getCursor()]);
  if (!bounds || !cursor) return;
  const inside = cursor.x >= bounds.x && cursor.y >= bounds.y
    && cursor.x < bounds.x + bounds.width && cursor.y < bounds.y + bounds.height;
  if (!inside) applyIgnore(true);
}

function setupButtons() {
  $('btn-dash').addEventListener('click', () => window.lens.openDashboard('main'));
  $('btn-hide').addEventListener('click', () => window.lens.hideFloat());
  $('btn-mode').addEventListener('click', async () => {
    // 吸附带只有 52px 高，弹层（约 130px）在里面必然被窗口裁掉。点「模式」的
    // 意图是换一种展示，所以先退出吸附、窗口恢复浮动尺寸，再把弹层打开——
    // 一次点击就回到可选的浮动态，用户不必先自己找出口。
    if (floatMode === 'dock') {
      const applied = await window.lens.setFloatSettings({ mode: 'detailed' });
      if (applied?.ok) {
        paintModeMenu();
        setModeMenu(true);
      }
      return;
    }
    setModeMenu($('mode-menu').hidden);
  });
  document.querySelectorAll('[data-mode]').forEach((item) => {
    item.addEventListener('click', async () => {
      setModeMenu(false);
      const applied = await window.lens.setFloatSettings({ mode: item.dataset.mode });
      if (applied?.ok) paintModeMenu();
    });
  });
  $('btn-collectors').addEventListener('click', () => {
    setModeMenu(false);
    setCollectorsMode(!collectorsMode);
  });
  // 点弹层外或按 Esc 都收起：菜单不该挡住读数，也不该把指针困在穿透带里。
  document.addEventListener('click', (e) => {
    if ($('mode-menu').hidden) return;
    if (e.target.closest('#mode-menu, #btn-mode')) return;
    setModeMenu(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('mode-menu').hidden) setModeMenu(false);
  });
  $('btn-through').addEventListener('click', async () => {
    setThrough(await window.lens.toggleClickThrough());
  });
  window.lens.onClickThroughChanged((v) => setThrough(v));
  document.querySelectorAll('[data-more]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const kind = btn.dataset.more;
      expanded[kind] = !expanded[kind];
      // 只重画两张列表：展开/收起不是一次新的读数，不该顺带触发心跳节拍。
      renderLists(lastSnap);
      scheduleFit();
    });
  });
  document.addEventListener('mousemove', (e) => {
    if (activeMode) return;
    // 吸附带整条都是交互面：指针一进来就收回穿透，按钮与读数区同时可用。
    if (docked) return applyIgnore(false);
    if (!throughMode) return;
    applyIgnore(!e.target.closest('#f-drag, [data-resize]'));
  });
  document.documentElement.addEventListener('mouseleave', () => {
    if (!docked || activeMode) return;
    void releaseDockPointer();
  });
}

// 无边框窗口的拖动移动 + 手柄缩放：光标取主进程 screen.getCursorScreenPoint() 原始值，
// 与 win.getBounds() 保持同口径（不做 screenToDipPoint 换算；DPI 虚拟化环境下两者同为物理像素），
// 避免渲染端 screenX 口径不同导致跳动；rAF 节流后发主进程（主进程权威 clamp 尺寸），结束时持久化位置尺寸。
function setupControls() {
  let start = null;
  let dir = '';
  let raf = 0;

  async function flush() {
    raf = 0;
    if (!start) return;
    const cur = await window.lens.getCursor();
    if (!cur || !start) return;
    const dx = cur.x - start.cx;
    const dy = cur.y - start.cy;
    if (activeMode === 'move') {
      window.lens.setFloatBounds({ x: start.x + dx, y: start.y + dy });
    } else {
      const b = {};
      if (dir.includes('e')) b.width = start.w + dx;
      if (dir.includes('s')) b.height = start.h + dy;
      window.lens.setFloatBounds(b);
    }
  }
  function onMove() {
    if (!start || raf) return;
    raf = requestAnimationFrame(flush);
  }
  async function onEnd() {
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onEnd);
    if (raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
    await flush();
    document.body.classList.remove('dragging', 'resizing');
    // 手柄拖过一次，高度就是用户的决定了：本次会话不再自动改（位置照旧）。
    if (activeMode === 'resize') userSized = true;
    activeMode = null;
    start = null;
    window.lens.persistFloat();
    // A drag can end with the pointer past the strip's bounds; the leave event
    // never came because the press kept the capture, so re-check on release.
    if (docked) void releaseDockPointer();
  }
  async function begin(e, kind, d) {
    // Docked strip keeps its locked size but can be slid around; the main
    // process snaps it back to the top edge when released near it.
    if (floatMode === 'dock' && kind !== 'move') return;
    if (e.button !== 0 || e.target.closest('[data-nodrag]')) return;
    e.preventDefault();
    const [b, cur] = await Promise.all([window.lens.getFloatBounds(), window.lens.getCursor()]);
    if (!b || !cur) return;
    activeMode = kind;
    dir = d || '';
    start = { cx: cur.x, cy: cur.y, x: b.x, y: b.y, w: b.width, h: b.height };
    document.body.classList.add(kind === 'move' ? 'dragging' : 'resizing');
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onEnd);
  }

  $('f-drag').addEventListener('mousedown', (e) => begin(e, 'move'));
  // 吸附带没有标题栏式的空白拖拽区：读数区整段也可拖动，按钮与控件簇
  // 用 [data-nodrag] 退出拖动。
  document.addEventListener('mousedown', (e) => {
    if (floatMode !== 'dock') return;
    if (e.target.closest('#f-drag, [data-resize], [data-nodrag]')) return;
    begin(e, 'move');
  });
  document.querySelectorAll('[data-resize]').forEach((el) => {
    el.addEventListener('mousedown', (e) => begin(e, 'resize', el.dataset.resize));
  });
}

function setStreamState(connected) {
  link.streamUp = connected === true;
  // 事件通道刚接上就补一次快照，别等下一个轮询周期。
  if (link.streamUp) refresh();
  paintStream();
}

async function main() {
  // 页脚的“拖动标题移动 · 拖右下角缩放”只在第一段使用期内提示一次：
  // 会用了就不该一直占着那行，把位置让给数据截至时间。
  try {
    if (localStorage.getItem('lens.floatHintSeen') === '1') $('float-hint').hidden = true;
    else localStorage.setItem('lens.floatHintSeen', '1');
  } catch { /* storage unavailable: keep the hint */ }
  const settings = await window.lens.getSettings();
  // Mode first: the through state depends on it (dock is always pass-through).
  applyFloatSettings(settings, false);
  setThrough(settings.clickThrough === true);
  window.lens.onFloatSettings?.((next) => applyFloatSettings(next));
  setupButtons();
  setupControls();
  // 三态每秒重算一次：卡死的请求不会有新结果，只有时钟能把“过期”暴露出来。
  paintStream();
  setInterval(paintStream, 1000);
  await refresh();
  paintModeMenu();
  window.lens.onServerFrame(({ event, data }) => {
    if (event === 'usage') {
      lastEventTs = Date.now();
      refresh();
    } else if (event === 'alert') {
      try {
        // 未读数由主进程统一计数并广播，两个窗口显示同一值；这里只补标题。
        const alert = JSON.parse(data);
        if (!alert.muted) setAlertBadge(alertCount, alert.message);
      } catch { /* malformed frame: ignore */ }
    } else if (event === 'mute') {
      try {
        if (JSON.parse(data).muted) setAlertBadge(0);
      } catch { /* malformed frame: ignore */ }
    }
  });
  // Process-wide unread count: the sidebar badge in the other window reads the
  // same broadcast, so 3 here can never be 0 there.
  window.lens.onAlertsUnread?.(({ unread }) => setAlertBadge(Number(unread) || 0));
  const unread = await window.lens.getAlertUnread?.();
  if (typeof unread === 'number') setAlertBadge(unread);
  window.lens.onStreamState(({ connected }) => setStreamState(connected));
  const stream = await window.lens.getStreamState();
  setStreamState(stream?.connected === true);
  $('alert-badge').addEventListener('click', async () => {
    setAlertBadge(0);
    await window.lens.ackAlerts?.();
    window.lens.openDashboard('alerts');
  });
}

main();