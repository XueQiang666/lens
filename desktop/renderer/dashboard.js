// lens dashboard renderer: zero-dependency vanilla JS + inline SVG charts.
// Talks only to the local serve process (/api/*, /snapshot, /events SSE).
// All dynamic strings go through esc(); only numbers, model names and ids
// are rendered — never message bodies.

let base = 'http://127.0.0.1:8787';
const $ = (id) => document.getElementById(id);

const state = {
  view: 'overview',
  gran: 'daily',
  metric: 'requests',
  filters: { range: '7d', source: '', model: '', quality: '' },
  drill: null,
  lastReport: null,
  streamEvents: [],
  streamKeys: new Set(),
  liveTimer: null,
};

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function fmtTokens(n) {
  const num = Number(n) || 0;
  if (num >= 1e8) return `${(num / 1e8).toFixed(2)}亿`;
  if (num >= 1e4) return `${(num / 1e4).toFixed(1)}万`;
  return String(Math.round(num));
}

function fmtInt(n) {
  return String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function fmtMs(n) {
  if (n === null || n === undefined) return '—';
  return n >= 1000 ? `${(n / 1000).toFixed(1)}s` : `${Math.round(n)}ms`;
}

function fmtTps(n) {
  if (n === null || n === undefined) return '—';
  return `${Number(n).toFixed(1)}`;
}

function pct(n) {
  if (n === null || n === undefined) return '—';
  return `${(Number(n) * 100).toFixed(1)}%`;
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

function sourceTag(r) {
  if (r.estimated_ratio === null || r.estimated_ratio === undefined) return '<span class="tag approx">未知</span>';
  return r.estimated_ratio > 0 ? '<span class="tag est">含估算</span>' : '<span class="tag rec">真实</span>';
}

async function api(path) {
  const res = await fetch(`${base}${path}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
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
  if (f.quality) params.set('quality', f.quality);
  for (const [k, v] of Object.entries(extra)) params.set(k, v);
  return params.toString();
}

function rangeLabel() {
  const f = state.filters;
  if (f.range === 'custom') return `${f.since || '…'} ~ ${f.until || '…'}`;
  return { today: '今天', '7d': '近 7 天', '30d': '近 30 天', all: '全部' }[f.range] || f.range;
}

// ---------- SVG charts ----------

function barChart(el, rows, { label, value, color = '#7fb4ff', fmt = fmtInt, height = 200 }) {
  if (!rows.length) { el.innerHTML = '<div class="empty">暂无数据</div>'; return; }
  const width = Math.max(el.clientWidth || 600, 320);
  const padL = 46, padR = 8, padT = 10, padB = 26;
  const plotW = width - padL - padR, plotH = height - padT - padB;
  const max = Math.max(...rows.map((r) => Number(value(r)) || 0), 1);
  const gap = Math.min(8, plotW / rows.length / 4);
  const barW = Math.max(2, (plotW - gap * (rows.length - 1)) / rows.length);
  const labelStep = Math.ceil(rows.length / Math.floor(plotW / 56));
  let svg = `<svg viewBox="0 0 ${width} ${height}" role="img">`;
  for (let g = 0; g <= 4; g += 1) {
    const y = padT + plotH - (plotH * g) / 4;
    const v = (max * g) / 4;
    svg += `<line x1="${padL}" y1="${y}" x2="${width - padR}" y2="${y}" stroke="#2c313c" stroke-width="1"/>`;
    svg += `<text x="${padL - 6}" y="${y + 4}" text-anchor="end" font-size="10" fill="#9aa3b2">${esc(fmt(v))}</text>`;
  }
  rows.forEach((r, i) => {
    const v = Number(value(r)) || 0;
    const h = (v / max) * plotH;
    const x = padL + i * (barW + gap);
    const y = padT + plotH - h;
    svg += `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(h, v > 0 ? 1 : 0).toFixed(1)}" rx="2" fill="${color}"><title>${esc(label(r))}: ${esc(fmt(v))}</title></rect>`;
    if (i % labelStep === 0) {
      const text = String(label(r));
      const short = /^\d{4}-\d{2}-\d{2}$/.test(text) ? text.slice(5) : text;
      svg += `<text x="${(x + barW / 2).toFixed(1)}" y="${height - 8}" text-anchor="middle" font-size="10" fill="#9aa3b2">${esc(short)}</text>`;
    }
  });
  svg += '</svg>';
  el.innerHTML = svg;
}

function stackedBarChart(el, rows, { label, a, b, fmt = fmtTokens, height = 260 }) {
  if (!rows.length) { el.innerHTML = '<div class="empty">暂无数据</div>'; return; }
  const width = Math.max(el.clientWidth || 600, 320);
  const padL = 56, padR = 8, padT = 10, padB = 40;
  const plotW = width - padL - padR, plotH = height - padT - padB;
  const max = Math.max(...rows.map((r) => (Number(a(r)) || 0) + (Number(b(r)) || 0)), 1);
  const gap = Math.min(10, plotW / rows.length / 4);
  const barW = Math.max(4, (plotW - gap * (rows.length - 1)) / rows.length);
  let svg = `<svg viewBox="0 0 ${width} ${height}" role="img">`;
  for (let g = 0; g <= 4; g += 1) {
    const y = padT + plotH - (plotH * g) / 4;
    svg += `<line x1="${padL}" y1="${y}" x2="${width - padR}" y2="${y}" stroke="#2c313c"/>`;
    svg += `<text x="${padL - 6}" y="${y + 4}" text-anchor="end" font-size="10" fill="#9aa3b2">${esc(fmt((max * g) / 4))}</text>`;
  }
  rows.forEach((r, i) => {
    const va = Number(a(r)) || 0, vb = Number(b(r)) || 0;
    const ha = (va / max) * plotH, hb = (vb / max) * plotH;
    const x = padL + i * (barW + gap);
    svg += `<rect x="${x.toFixed(1)}" y="${(padT + plotH - ha).toFixed(1)}" width="${barW.toFixed(1)}" height="${ha.toFixed(1)}" fill="#7fb4ff"><title>${esc(label(r))} 输入: ${esc(fmt(va))}</title></rect>`;
    svg += `<rect x="${x.toFixed(1)}" y="${(padT + plotH - ha - hb).toFixed(1)}" width="${barW.toFixed(1)}" height="${hb.toFixed(1)}" fill="#63d3a6"><title>${esc(label(r))} 输出: ${esc(fmt(vb))}</title></rect>`;
    const text = String(label(r));
    svg += `<text x="${(x + barW / 2).toFixed(1)}" y="${height - 24}" text-anchor="middle" font-size="10" fill="#9aa3b2">${esc(text.length > 14 ? `${text.slice(0, 13)}…` : text)}</text>`;
  });
  svg += `<rect x="${padL}" y="${height - 12}" width="10" height="10" fill="#7fb4ff"/><text x="${padL + 14}" y="${height - 3}" font-size="10" fill="#9aa3b2">输入</text>`;
  svg += `<rect x="${padL + 50}" y="${height - 12}" width="10" height="10" fill="#63d3a6"/><text x="${padL + 64}" y="${height - 3}" font-size="10" fill="#9aa3b2">输出</text>`;
  svg += '</svg>';
  el.innerHTML = svg;
}

function hbarChart(el, rows, { label, value, fmt = fmtInt, height = 180 }) {
  if (!rows.length) { el.innerHTML = '<div class="empty">暂无数据</div>'; return; }
  const width = Math.max(el.clientWidth || 320, 240);
  const padL = 90, padR = 46, padT = 6, padB = 6;
  const rowH = Math.min(30, (height - padT - padB) / rows.length);
  const max = Math.max(...rows.map((r) => Number(value(r)) || 0), 1);
  const colors = ['#7fb4ff', '#63d3a6', '#e8b45a', '#c792ea', '#f28b82'];
  let svg = `<svg viewBox="0 0 ${width} ${padT + padB + rowH * rows.length}" role="img">`;
  rows.forEach((r, i) => {
    const v = Number(value(r)) || 0;
    const y = padT + i * rowH;
    const w = ((width - padL - padR) * v) / max;
    svg += `<text x="${padL - 8}" y="${y + rowH / 2 + 4}" text-anchor="end" font-size="11" fill="#e8eaf0">${esc(label(r))}</text>`;
    svg += `<rect x="${padL}" y="${y + 4}" width="${Math.max(w, v > 0 ? 2 : 0).toFixed(1)}" height="${rowH - 8}" rx="3" fill="${colors[i % colors.length]}"><title>${esc(label(r))}: ${esc(fmt(v))}</title></rect>`;
    svg += `<text x="${padL + w + 6}" y="${y + rowH / 2 + 4}" font-size="10" fill="#9aa3b2">${esc(fmt(v))}</text>`;
  });
  svg += '</svg>';
  el.innerHTML = svg;
}

// ---------- tables ----------

function table(el, columns, rows, { onRowClick = null, emptyText = '暂无数据' } = {}) {
  if (!rows.length) { el.innerHTML = `<div class="empty">${esc(emptyText)}</div>`; return; }
  let html = '<table><thead><tr>';
  for (const col of columns) html += `<th>${esc(col.title)}</th>`;
  html += '</tr></thead><tbody>';
  rows.forEach((row, i) => {
    html += `<tr${onRowClick ? ' class="clickable"' : ''} data-idx="${i}">`;
    for (const col of columns) html += `<td>${col.render(row)}</td>`;
    html += '</tr>';
  });
  html += '</tbody></table>';
  el.innerHTML = html;
  if (onRowClick) {
    el.querySelectorAll('tr.clickable').forEach((tr) => {
      tr.addEventListener('click', () => onRowClick(rows[Number(tr.dataset.idx)]));
    });
  }
}// ---------- views ----------

async function loadDimensions() {
  try {
    const dims = await api('/api/dimensions');
    const srcSel = $('f-source');
    const keepSrc = state.filters.source;
    srcSel.innerHTML = '<option value="">全部</option>' + dims.sources.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join('');
    srcSel.value = keepSrc;
    const modelSel = $('f-model');
    const keepModel = state.filters.model;
    modelSel.innerHTML = '<option value="">全部</option>' + dims.models.map((m) => {
      const name = m.model_display || m.model_raw || '(未知)';
      return `<option value="${esc(name)}">${esc(name)}（${fmtInt(m.requests)}）</option>`;
    }).join('');
    modelSel.value = keepModel;
  } catch {
    // serve not reachable yet; keep current options
  }
}

async function renderOverview() {
  const q = filterQuery();
  const [source, daily, latency, model] = await Promise.all([
    api(`/api/report?kind=source&${q}`),
    api(`/api/report?kind=daily&${q}&limit=1000`),
    api(`/api/report?kind=latency&${q}`),
    api(`/api/report?kind=model&${q}&limit=1000`),
  ]);
  state.lastReport = { source, daily };
  const totalReq = source.summary?.totalRequests ?? 0;
  const estRatio = source.summary?.estimatedRatio;
  const totalCredits = source.rows.reduce((a, r) => a + (r.credits || 0), 0);
  // Weight by the ttft sample count (avg only covers non-null samples), not
  // by all requests, so missing-ttft sources don't inflate the mean.
  const ttftSamples = latency.rows.reduce((a, r) => a + (r.ttft?.count ?? 0), 0);
  const avgTtft = ttftSamples
    ? latency.rows.reduce((a, r) => a + (r.ttft?.avg ?? 0) * (r.ttft?.count ?? 0), 0) / ttftSamples
    : null;
  const cards = [
    { k: '请求数', v: fmtInt(totalReq), s: rangeLabel() },
    { k: '编辑器数', v: String(source.rows.length), s: '有数据的来源' },
    { k: '模型数', v: String(model.rows.length), s: '有调用的模型' },
    { k: '估算占比', v: pct(estRatio), s: '按请求数（Qoder 为估算）' },
    { k: '积分合计', v: fmtInt(totalCredits), s: '真实积分，不折算金额' },
    { k: '平均首字', v: fmtMs(avgTtft), s: '按请求数加权' },
  ];
  $('ov-cards').innerHTML = cards.map((c) => `<div class="card"><div class="k">${esc(c.k)}</div><div class="v">${esc(c.v)}</div><div class="s">${esc(c.s)}</div></div>`).join('');
  const dailyRows = [...daily.rows].sort((a, b) => String(a.ts_local_day).localeCompare(String(b.ts_local_day)));
  $('ov-daily-sub').textContent = `${rangeLabel()} · ${dailyRows.length} 天`;
  barChart($('ov-daily-chart'), dailyRows, { label: (r) => r.ts_local_day, value: (r) => r.requests });
  hbarChart($('ov-source-chart'), source.rows, { label: (r) => r.source, value: (r) => r.requests });
  await renderLiveStrip();
}

async function renderLiveStrip() {
  try {
    const snap = await api('/snapshot');
    const t = snap.today?.total;
    const lr = snap.lastRequest;
    const items = [
      { k: '今日请求', v: fmtInt(t?.requests ?? 0) },
      { k: '今日 token（分源见实时页）', v: fmtTokens(t?.total_tokens ?? 0) },
      { k: '活跃会话', v: String(snap.activeSessions?.length ?? 0) },
      { k: '最近请求', v: lr ? `${esc(lr.model_display || lr.model_raw || '—')} · ${fmtTime(lr.ts_utc)}` : '—' },
    ];
    $('ov-live').innerHTML = items.map((it) => `<div class="item"><span class="k">${esc(it.k)}</span><span class="v">${it.v}</span></div>`).join('');
    $('ov-live-sub').textContent = `数据时刻 ${fmtTime(snap.generatedAt)}`;
    setConn(true);
  } catch {
    setConn(false);
  }
}

async function renderTime() {
  const kind = state.gran;
  const data = await api(`/api/report?kind=${kind}&${filterQuery()}&limit=1000`);
  const keyOf = kind === 'daily' ? (r) => r.ts_local_day : (r) => r.period;
  const rows = [...data.rows].sort((a, b) => String(keyOf(a)).localeCompare(String(keyOf(b))));
  const metric = state.metric;
  const fmt = metric === 'requests' ? fmtInt : metric === 'credits' ? fmtInt : fmtTokens;
  barChart($('time-chart'), rows, { label: keyOf, value: (r) => r[metric], fmt, height: 260 });
  table($('time-table'), [
    { title: kind === 'daily' ? '日期' : '周期', render: (r) => esc(keyOf(r)) },
    { title: '请求数', render: (r) => fmtInt(r.requests) },
    { title: '输入', render: (r) => fmtTokens(r.input_tokens) },
    { title: '输出', render: (r) => fmtTokens(r.output_tokens) },
    { title: '总 token', render: (r) => fmtTokens(r.total_tokens) },
    { title: '积分', render: (r) => fmtInt(r.credits) },
  ], rows);
}

async function renderSource() {
  const q = filterQuery();
  const [source, latency] = await Promise.all([
    api(`/api/report?kind=source&${q}&limit=100`),
    api(`/api/report?kind=latency&${q}`),
  ]);
  table($('source-table'), [
    { title: '编辑器', render: (r) => `${esc(r.source)}${sourceTag(r)}` },
    { title: '请求数', render: (r) => fmtInt(r.requests) },
    { title: '输入', render: (r) => fmtTokens(r.input_tokens) },
    { title: '缓存读', render: (r) => fmtTokens(r.cache_read_tokens) },
    { title: '输出', render: (r) => fmtTokens(r.output_tokens) },
    { title: '总 token', render: (r) => fmtTokens(r.total_tokens) },
    { title: '积分', render: (r) => fmtInt(r.credits) },
    { title: '估算占比', render: (r) => pct(r.estimated_ratio) },
  ], source.rows, { onRowClick: (r) => openDrill({ source: r.source }, '编辑器 ' + r.source + ' · 请求明细') });
  hbarChart($('source-chart'), source.rows, { label: (r) => r.source, value: (r) => r.requests });
  table($('source-latency'), [
    { title: '编辑器', render: (r) => esc(r.source) },
    { title: '首字均值', render: (r) => fmtMs(r.ttft?.avg) },
    { title: '首字 P50', render: (r) => fmtMs(r.ttft?.p50) },
    { title: '首字 P90', render: (r) => fmtMs(r.ttft?.p90) },
    { title: '速率均值 t/s', render: (r) => fmtTps(r.output_tps?.avg) },
    { title: '时长 P90', render: (r) => fmtMs(r.duration?.p90) },
    { title: '缓存命中率', render: (r) => pct(r.cache_hit_rate) },
    { title: '错误率', render: (r) => pct(r.error_rate) },
  ], latency.rows);
}

async function renderModel() {
  const data = await api(`/api/report?kind=model&${filterQuery()}&limit=100`);
  table($('model-table'), [
    { title: '模型', render: (r) => esc(r.model_display || r.model_raw || '(未知)') },
    { title: '请求数', render: (r) => fmtInt(r.requests) },
    { title: '输入', render: (r) => fmtTokens(r.input_tokens) },
    { title: '缓存读', render: (r) => fmtTokens(r.cache_read_tokens) },
    { title: '输出', render: (r) => fmtTokens(r.output_tokens) },
    { title: '推理', render: (r) => fmtTokens(r.reasoning_tokens) },
    { title: '总 token', render: (r) => fmtTokens(r.total_tokens) },
    { title: '平均首字', render: (r) => fmtMs(r.avg_ttft_ms) },
    { title: '平均速率 t/s', render: (r) => fmtTps(r.avg_output_tps) },
  ], data.rows, { onRowClick: (r) => openDrill({ model: r.model_raw || r.model_display }, '模型 ' + (r.model_display || r.model_raw) + ' · 请求明细') });
  stackedBarChart($('model-chart'), data.rows.slice(0, 12), {
    label: (r) => r.model_display || r.model_raw || '(未知)',
    a: (r) => r.input_tokens,
    b: (r) => r.output_tokens,
  });
}

async function renderLatency() {
  const data = await api(`/api/report?kind=latency&${filterQuery()}`);
  table($('latency-table'), [
    { title: '编辑器', render: (r) => esc(r.source) },
    { title: '请求数', render: (r) => fmtInt(r.requests) },
    { title: '首字均值', render: (r) => fmtMs(r.ttft?.avg) },
    { title: '首字 P50', render: (r) => fmtMs(r.ttft?.p50) },
    { title: '首字 P90', render: (r) => fmtMs(r.ttft?.p90) },
    { title: '速率均值', render: (r) => fmtTps(r.output_tps?.avg) },
    { title: '速率 P50', render: (r) => fmtTps(r.output_tps?.p50) },
    { title: '速率 P90', render: (r) => fmtTps(r.output_tps?.p90) },
    { title: '时长均值', render: (r) => fmtMs(r.duration?.avg) },
    { title: '时长 P50', render: (r) => fmtMs(r.duration?.p50) },
    { title: '时长 P90', render: (r) => fmtMs(r.duration?.p90) },
    { title: '缓存命中率', render: (r) => pct(r.cache_hit_rate) },
    { title: '错误率', render: (r) => pct(r.error_rate) },
    { title: '估算占比', render: (r) => pct(r.estimated_ratio) },
  ], data.rows);
}// ---------- live view ----------

async function renderLive() {
  const snap = await api('/snapshot');
  // Pre-fill the stream with the recent window so the live view shows data
  // immediately, not only after the next SSE push.
  for (const e of snap.recentEvents ?? []) pushStream(e);
  const perSource = snap.today?.perSource ?? [];
  table($('live-today'), [
    { title: '编辑器', render: (r) => `${esc(r.source)}${r.source === 'qoder' ? '<span class="tag est">估</span>' : ''}` },
    { title: '请求数', render: (r) => fmtInt(r.requests) },
    { title: '输入', render: (r) => fmtTokens(r.input_tokens) },
    { title: '输出', render: (r) => fmtTokens(r.output_tokens) },
    { title: '总 token', render: (r) => fmtTokens(r.total_tokens) },
    { title: '积分', render: (r) => fmtInt(r.credits) },
  ], perSource, { emptyText: '今天还没有请求' });
  const sessions = snap.activeSessions ?? [];
  $('live-sessions').innerHTML = sessions.length
    ? sessions.map((s) => `<div class="card session-card"><div class="k">${esc(s.source)} · ${esc(s.project_key || String(s.session_id).slice(0, 10))}</div><div class="v session-v">${fmtInt(s.requests)} 次 · ${fmtTokens(s.total_tokens)}</div><div class="s">最近 ${esc(fmtTime(s.last_ts))}</div></div>`).join('')
    : '<div class="empty">最近 5 分钟无活跃会话</div>';
  renderStream();
  $('live-stream-sub').textContent = `今日 ${fmtInt(snap.today?.total?.requests ?? 0)} 次请求 · 数据时刻 ${fmtTime(snap.generatedAt)}`;
  setConn(true);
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
    { title: '编辑器', render: (r) => esc(r.source) },
    { title: '模型', render: (r) => `${esc(r.model_display || r.model_raw || '—')}${qualityTag(r.token_quality)}${timingTag(r.timing_quality)}` },
    { title: '输入', render: (r) => fmtTokens(r.input_tokens) },
    { title: '输出', render: (r) => fmtTokens(r.output_tokens) },
    { title: '首字', render: (r) => fmtMs(r.ttft_ms) },
    { title: '时长', render: (r) => fmtMs(r.duration_ms) },
    { title: '速率 t/s', render: (r) => fmtTps(r.output_tps) },
    { title: '状态', render: (r) => esc(r.status || '—') },
  ], rows, { emptyText: '等待新请求…（请求结束后秒级出现在这里）' });
}

// ---------- drill-down ----------

async function openDrill(extra, title) {
  state.drill = { extra, title };
  state.view = 'drill';
  syncNav();
  const data = await api(`/api/query?${filterQuery(extra)}&rows=1&limit=200`);
  $('drill-title').textContent = title;
  const agg = data.aggregate;
  $('drill-summary').textContent = `${rangeLabel()} · ${fmtInt(agg.requests)} 次请求 · 输入 ${fmtTokens(agg.input_tokens)} / 输出 ${fmtTokens(agg.output_tokens)} · 总 ${fmtTokens(agg.total_tokens)} · 积分 ${fmtInt(agg.credits)}（最多显示最近 200 条）`;
  table($('drill-table'), [
    { title: '时间', render: (r) => esc(fmtTime(r.ts_utc)) },
    { title: '编辑器', render: (r) => esc(r.source) },
    { title: '模型', render: (r) => `${esc(r.model_display || r.model_raw || '—')}${qualityTag(r.token_quality)}${timingTag(r.timing_quality)}` },
    { title: '会话', render: (r) => esc(r.session_id ? String(r.session_id).slice(0, 12) : '—') },
    { title: '输入', render: (r) => fmtTokens(r.input_tokens) },
    { title: '缓存读', render: (r) => fmtTokens(r.cache_read_tokens) },
    { title: '输出', render: (r) => fmtTokens(r.output_tokens) },
    { title: '总 token', render: (r) => fmtTokens(r.total_tokens) },
    { title: '首字', render: (r) => fmtMs(r.ttft_ms) },
    { title: '时长', render: (r) => fmtMs(r.duration_ms) },
    { title: '速率 t/s', render: (r) => fmtTps(r.output_tps) },
    { title: '积分', render: (r) => r.credits ? fmtInt(r.credits) : '—' },
    { title: '状态', render: (r) => esc(r.status || '—') },
  ], data.rows ?? [], { emptyText: '该筛选条件下没有请求' });
}

// ---------- plumbing ----------

function setConn(ok) {
  const el = $('conn');
  el.textContent = ok ? '已连接采集器' : '采集器未连接（先运行 serve）';
  el.className = ok ? 'conn ok' : 'conn bad';
}

function syncNav() {
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === state.view);
  });
  document.querySelectorAll('.view').forEach((sec) => {
    sec.classList.toggle('hidden', sec.id !== `view-${state.view}`);
  });
  $('filterbar').classList.toggle('hidden', state.view === 'live');
}

const RENDERERS = {
  overview: renderOverview,
  time: renderTime,
  source: renderSource,
  model: renderModel,
  latency: renderLatency,
  live: renderLive,
};

async function refreshView() {
  const fn = RENDERERS[state.view];
  if (!fn) return;
  try {
    await fn();
    if (state.view !== 'live') setConn(true);
    $('filter-note').textContent = state.view === 'live' ? '' : `当前筛选：${rangeLabel()}${state.filters.source ? ` · ${state.filters.source}` : ''}${state.filters.model ? ` · ${state.filters.model}` : ''}`;
  } catch (err) {
    setConn(false);
    $('filter-note').textContent = `加载失败：${err.message}（请确认 serve 已启动）`;
  }
}

function readFilters() {
  state.filters.range = $('f-range').value;
  state.filters.source = $('f-source').value;
  state.filters.model = $('f-model').value;
  state.filters.quality = $('f-quality').value;
  state.filters.since = $('f-since').value || null;
  state.filters.until = $('f-until').value || null;
  const custom = state.filters.range === 'custom';
  $('custom-since').classList.toggle('hidden', !custom);
  $('custom-until').classList.toggle('hidden', !custom);
}

function connectStream() {
  const es = new EventSource(`${base}/events`);
  es.addEventListener('usage', (msg) => {
    try {
      const event = JSON.parse(msg.data);
      pushStream(event);
      if (state.view === 'live') renderStream();
      if (state.view === 'overview') renderLiveStrip();
    } catch {
      // ignore malformed frames
    }
  });
  es.onopen = () => setConn(true);
  es.onerror = () => setConn(false);
}

async function resolveBase() {
  // Electron: the preload bridge knows the configured port.
  try {
    const port = await window.lens.getPort();
    return `http://127.0.0.1:${port}`;
  } catch {
    // Plain-browser context (e.g. visual QA behind a same-origin proxy):
    // use relative URLs when served over http(s); fall back to the default port.
    if (location.protocol === 'http:' || location.protocol === 'https:') return '';
    return 'http://127.0.0.1:8787';
  }
}

async function main() {
  base = await resolveBase();
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.view = btn.dataset.view;
      syncNav();
      refreshView();
    });
  });
  document.querySelectorAll('.gran-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.gran = btn.dataset.gran;
      document.querySelectorAll('.gran-btn').forEach((b) => b.classList.toggle('active', b === btn));
      refreshView();
    });
  });
  document.querySelectorAll('.metric-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.metric = btn.dataset.metric;
      document.querySelectorAll('.metric-btn').forEach((b) => b.classList.toggle('active', b === btn));
      refreshView();
    });
  });
  $('f-range').addEventListener('change', () => { readFilters(); });
  $('f-apply').addEventListener('click', () => { readFilters(); refreshView(); });
  $('drill-back').addEventListener('click', () => {
    state.view = state.drill?.extra?.model ? 'model' : 'source';
    state.drill = null;
    syncNav();
    refreshView();
  });
  $('open-settings').addEventListener('click', () => window.lens?.openSettings?.());
  $('open-float').addEventListener('click', () => window.lens?.openDashboard?.('float'));
  await loadDimensions();
  readFilters();
  syncNav();
  await refreshView();
  connectStream();
  state.liveTimer = setInterval(() => {
    if (state.view === 'live' || state.view === 'overview') refreshView();
    loadDimensions();
  }, 5000);
  window.addEventListener('resize', () => { if (RENDERERS[state.view]) refreshView(); });
}

main();