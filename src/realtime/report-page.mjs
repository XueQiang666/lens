// Read-only report page served at /report. Everything is inlined (no CDN, no
// external fonts) and the data comes from the same /api/report endpoints, so
// the page shares the versioned cache with the desktop client. The page only
// renders numbers and labels; it never receives message bodies.

const STYLE = `
:root { color-scheme: dark; --bg:#070a12; --panel:#0d1322; --line:#1c2740; --text:#e8eefc; --muted:#8494b4; --cyan:#6fd6ff; --amber:#f2b558; --green:#63d3a6; }
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--text); font:14px/1.5 system-ui, "Segoe UI", "Microsoft YaHei", sans-serif; }
header { position:sticky; top:0; z-index:2; display:flex; flex-wrap:wrap; gap:12px; align-items:center; justify-content:space-between; padding:14px 22px; background:rgba(7,10,18,.92); border-bottom:1px solid var(--line); backdrop-filter:blur(8px); }
.brand { display:flex; align-items:baseline; gap:10px; font-weight:600; letter-spacing:.4px; }
.brand i { width:8px; height:8px; border-radius:50%; background:var(--cyan); box-shadow:0 0 12px var(--cyan); align-self:center; }
.brand span { color:var(--muted); font-weight:400; font-size:12px; letter-spacing:1.2px; text-transform:uppercase; }
.controls { display:flex; flex-wrap:wrap; gap:10px; align-items:center; font-size:12px; color:var(--muted); }
select, button { background:var(--panel); color:var(--text); border:1px solid var(--line); border-radius:6px; padding:5px 10px; font:inherit; font-size:12px; }
button { cursor:pointer; }
button:hover, select:hover { border-color:var(--cyan); }
#status { min-width:130px; }
main { max-width:1120px; margin:0 auto; padding:20px 22px 48px; }
.cards { display:grid; grid-template-columns:repeat(auto-fit, minmax(160px, 1fr)); gap:12px; margin-bottom:22px; }
.card { background:var(--panel); border:1px solid var(--line); border-radius:10px; padding:14px 16px; }
.card .k { color:var(--muted); font-size:11px; letter-spacing:1px; text-transform:uppercase; }
.card .v { margin-top:6px; font-size:22px; font-variant-numeric:tabular-nums; }
section { margin-bottom:26px; }
h2 { font-size:13px; font-weight:600; letter-spacing:1px; color:var(--muted); text-transform:uppercase; margin:0 0 10px; }
.wrap { overflow:auto; border:1px solid var(--line); border-radius:10px; background:var(--panel); }
table { width:100%; border-collapse:collapse; font-size:13px; }
th, td { padding:8px 12px; border-bottom:1px solid rgba(28,39,64,.7); white-space:nowrap; }
th { position:sticky; top:0; background:#101828; color:var(--muted); font-weight:500; text-align:left; font-size:11px; letter-spacing:.6px; }
tr:last-child td { border-bottom:0; }
td.num { text-align:right; font-variant-numeric:tabular-nums; }
td .warn { color:var(--amber); }
td .ok { color:var(--green); }
.note { color:var(--muted); font-size:12px; margin:8px 2px 0; }
.error { color:var(--amber); }
.ops-head { display:flex; flex-wrap:wrap; align-items:center; gap:12px; margin:0 0 12px; }
.ops-head h2 { margin:0; }
.ops-controls { display:flex; align-items:center; gap:8px; margin-left:auto; font-size:12px; color:var(--muted); }
.ops-controls select { padding:4px 7px; font-size:12px; }
.st { display:inline-block; padding:1px 7px; border-radius:999px; font-size:11px; border:1px solid var(--line); color:var(--muted); }
.st-ok { color:var(--green); border-color:rgba(99,211,166,.45); }
.st-error { color:#f28b82; border-color:rgba(242,139,130,.45); }
.st-partial { color:var(--amber); border-color:rgba(242,181,88,.45); }
.st-unavailable { color:var(--amber); border-color:rgba(242,181,88,.45); }
.st-empty { color:var(--muted); border-color:rgba(139,147,167,.35); }
.v.warn-v { color:var(--amber); }
.v.hot-v { color:#f28b82; }
`;

const SCRIPT = `
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>\\x22\\x27]/g, function (c) {
      if (c === '&') return '&amp;';
      if (c === '<') return '&lt;';
      if (c === '>') return '&gt;';
      if (c === '"') return '&quot;';
      return '&#39;';
    });
  }
  function raw(value) { return { __lensRawHtml: value }; }
  function num(v) { return v == null ? '—' : Number(v).toLocaleString('zh-CN'); }
  function tok(v) {
    var n = Number(v) || 0;
    if (Math.abs(n) >= 1e8) return (n / 1e8).toFixed(2) + ' 亿';
    if (Math.abs(n) >= 1e4) return (n / 1e4).toFixed(1) + ' 万';
    return String(n);
  }
  function pct(v) { return v == null ? '—' : (Number(v) * 100).toFixed(1) + '%'; }
  function credits(v, units) {
    var parts = Object.keys(units || {});
    if (parts.length) return parts.map(function (unit) { return unit + ' ' + Number(units[unit]).toFixed(2); }).join(' / ');
    return v == null ? '—' : Number(v).toFixed(2);
  }
  function setStatus(text, bad) {
    var el = $('status');
    el.textContent = text;
    el.className = bad ? 'error' : '';
  }
  function get(path) {
    return fetch(path, { cache: 'no-store' }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    });
  }
  function post(path, body) {
    return fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then(function (res) {
      return res.json().then(function (data) {
        if (!res.ok) throw new Error(data && data.error ? data.error : 'HTTP ' + res.status);
        return data;
      });
    });
  }
  function fmtAgo(iso) {
    if (!iso) return '—';
    var seconds = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
    if (seconds < 60) return seconds + ' 秒前';
    if (seconds < 3600) return Math.round(seconds / 60) + ' 分钟前';
    return Math.round(seconds / 3600) + ' 小时前';
  }
  function statusBadge(status) {
    var labels = { ok: '正常', error: '异常', partial: '部分失败', unavailable: '不可用', empty: '未检测到日志', idle: '待采集', disabled: '停用' };
    var key = labels[status] ? status : 'idle';
    return raw('<span class="st st-' + key + '">' + esc(labels[status] || status) + '</span>');
  }
  var lastPerf = null;
  function cpuPercent(perf) {
    if (!perf || typeof perf.cpu_user_us !== 'number') return null;
    var cpu = perf.cpu_user_us + perf.cpu_system_us;
    var at = perf.timestamp_ms || Date.now();
    if (!lastPerf) { lastPerf = { cpu: cpu, at: at }; return null; }
    var dt = at - lastPerf.at;
    if (dt <= 0) return null;
    var pct = ((cpu - lastPerf.cpu) / (dt * 1000)) * 100;
    lastPerf = { cpu: cpu, at: at };
    return pct;
  }
  function table(el, head, rows) {
    var html = '<thead><tr>';
    for (var i = 0; i < head.length; i += 1) html += '<th>' + esc(head[i]) + '</th>';
    html += '</tr></thead><tbody>';
    for (var r = 0; r < rows.length; r += 1) {
      html += '<tr>';
      for (var c = 0; c < rows[r].length; c += 1) {
        var cell = rows[r][c];
        var content = cell && Object.hasOwn(cell, '__lensRawHtml') ? cell.__lensRawHtml : esc(cell);
        html += '<td' + (c ? ' class="num"' : '') + '>' + content + '</td>';
      }
      html += '</tr>';
    }
    if (!rows.length) html += '<tr><td colspan="' + head.length + '" class="num">该范围暂无数据</td></tr>';
    el.innerHTML = html + '</tbody>';
  }
  function render(source, model, project, cost) {
    var s = source.summary || {};
    var c = cost.summary || {};
    $('c-requests').textContent = num(s.totalRequests);
    $('c-est').textContent = pct(s.estimatedRatio);
    $('c-amount').textContent = c.estimatedAmount == null ? '—' : (c.currency || '') + ' ' + Number(c.estimatedAmount).toFixed(2);
    $('c-priced').textContent = pct(c.pricedTokenRatio);

    table($('t-source'), ['来源', '请求', '输入', '输出', '总 token', '积分', '估算占比'], (source.rows || []).map(function (r) {
      return [r.source, num(r.requests), tok(r.input_tokens), tok(r.output_tokens), tok(r.total_tokens), credits(r.credits, r.credits_by_unit), pct(r.estimated_ratio)];
    }));

    table($('t-model'), ['模型', '请求', '输入', '输出', '总 token', '首字均值'], (model.rows || []).map(function (r) {
      var name = r.model_display || r.model_raw || '（未记录）';
      return [name, num(r.requests), tok(r.input_tokens), tok(r.output_tokens), tok(r.total_tokens), r.avg_ttft_ms == null ? '—' : Math.round(r.avg_ttft_ms) + ' ms'];
    }));

    table($('t-project'), ['项目', '请求', '总 token', '来源数', '会话数'], (project.rows || []).map(function (r) {
      return [r.display_name || r.project_key || '（未归属）', num(r.requests), tok(r.total_tokens), num(r.sources), num(r.sessions)];
    }));

    table($('t-cost'), ['模型', '请求', '总 token', '估算金额', '可信度'], (cost.rows || []).map(function (r) {
      var amount = r.priced ? raw(Number(r.estimated_amount || 0).toFixed(2) + (r.partial ? ' <span class="warn">部分定价</span>' : '')) : raw('<span class="warn">未定价</span>');
      var conf = r.price && r.price.confidence ? r.price.confidence : '—';
      return [r.model || '（未记录）', num(r.requests), tok(r.total_tokens), amount, conf];
    }));

    var meta = [];
    if (c.note) meta.push(c.note);
    if (c.priceVersions && c.priceVersions.length) meta.push('价目版本 ' + c.priceVersions.join(' / '));
    if (c.priceFetchedAt) meta.push('抓取日 ' + c.priceFetchedAt);
    if (c.currencies && c.currencies.length) meta.push('币种 ' + c.currencies.join(' / '));
    if (c.unpricedModels) meta.push('未定价模型 ' + c.unpricedModels + ' 个（不参与金额合计）');
    $('cost-meta').textContent = meta.join(' · ');
  }
  function renderOps(data, perf) {
    var summary = data.summary || {};
    var status = summary.collector || {};
    $('c-ticks').textContent = num(status.ticks);
    $('c-last').textContent = status.lastTickAt ? fmtAgo(status.lastTickAt) : '—';
    var idle = Number(status.idleIntervalMs || 5000);
    $('c-idle').textContent = (idle / 1000) + ' 秒';
    var cpuEl = $('c-cpu');
    var pct = cpuPercent(perf);
    cpuEl.textContent = pct == null ? '采样中…' : pct.toFixed(2) + '%';
    cpuEl.className = 'v' + (pct == null ? '' : pct >= 10 ? ' hot-v' : pct >= 2 ? ' warn-v' : '');
    $('c-rss').textContent = perf && perf.rss_bytes ? (perf.rss_bytes / 1048576).toFixed(1) + ' MB' : '—';
    var select = $('collector-idle');
    if (select && document.activeElement !== select) {
      if (![...select.options].some(function (option) { return Number(option.value) === idle; })) {
        var extra = document.createElement('option');
        extra.value = String(idle);
        extra.textContent = (idle / 1000) + ' 秒';
        select.appendChild(extra);
      }
      select.value = String(idle);
    }
    table($('t-collector'), ['采集器', '状态', '上一轮', '在库请求', '最近事件', '完整度', '最近错误'], (data.collectors || []).map(function (row) {
      var run = row.lastRun || {};
      var delta = run.finishedAt
        ? '+' + num(run.rowsNew) + ' / 重 ' + num(run.rowsDup) + ' / 坏 ' + num(run.rowsBad)
        : '—';
      var coverage = row.coverage?.outcome === 'partial'
        ? num(row.coverage.databasesScanned) + '/' + num(row.coverage.databases) + ' 库'
        : '—';
      return [row.label || row.id, statusBadge(row.status), delta, num(row.requests), fmtAgo(row.lastEventAt), coverage, row.lastError || '—'];
    }));
  }
  function load() {
    var q = '&range=' + encodeURIComponent($('range').value);
    setStatus('加载中…');
    Promise.all([
      get('/api/collectors'),
      get('/api/perf'),
      get('/api/report?kind=source' + q),
      get('/api/report?kind=model' + q + '&limit=30'),
      get('/api/report?kind=project' + q + '&limit=30'),
      get('/api/report?kind=cost' + q + '&limit=30')
    ]).then(function (res) {
      renderOps(res[0], res[1]);
      render(res[2], res[3], res[4], res[5]);
      setStatus('更新于 ' + new Date().toLocaleTimeString('zh-CN'));
    }).catch(function (err) {
      setStatus('加载失败：' + err.message, true);
    });
  }
  $('collector-idle').addEventListener('change', function (event) {
    var select = event.target;
    var idleIntervalMs = Number(select.value);
    select.disabled = true;
    post('/api/collectors/interval', { idleIntervalMs: idleIntervalMs })
      .then(function () { load(); })
      .catch(function (err) { setStatus('保存失败：' + err.message, true); })
      .then(function () { select.disabled = false; });
  });
  $('reload').addEventListener('click', load);
  $('range').addEventListener('change', load);
  setInterval(function () { if ($('auto').checked) load(); }, 5000);
  load();
})();
`;

export function renderReportPage() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>lens · 报表</title>
<style>${STYLE}</style>
</head>
<body>
<header>
  <div class="brand"><i></i>lens <span>本地报表</span></div>
  <div class="controls">
    <select id="range" aria-label="时间范围">
      <option value="today">今日</option>
      <option value="7d" selected>近 7 天</option>
      <option value="30d">近 30 天</option>
      <option value="all">全部</option>
    </select>
    <label><input type="checkbox" id="auto" checked /> 自动刷新 · 5 秒</label>
    <button type="button" id="reload">刷新</button>
    <span id="status">加载中…</span>
  </div>
</header>
<main>
  <section>
    <div class="ops-head">
      <h2>采集器</h2>
      <div class="ops-controls">
        <label for="collector-idle">空闲采集</label>
        <select id="collector-idle" title="没有新数据时的轮询间隔；改完立即生效并写入配置">
          <option value="1000">1 秒</option>
          <option value="2000">2 秒</option>
          <option value="5000">5 秒</option>
          <option value="10000">10 秒</option>
        </select>
      </div>
    </div>
    <div class="cards">
      <div class="card"><div class="k">采集轮次</div><div class="v" id="c-ticks">—</div></div>
      <div class="card"><div class="k">上轮</div><div class="v" id="c-last">—</div></div>
      <div class="card"><div class="k">空闲间隔</div><div class="v" id="c-idle">—</div></div>
      <div class="card"><div class="k">CPU · 单核</div><div class="v" id="c-cpu">采样中…</div></div>
      <div class="card"><div class="k">内存</div><div class="v" id="c-rss">—</div></div>
    </div>
    <div class="wrap"><table id="t-collector"></table></div>
    <p class="note">CPU 为最近一个刷新周期的单核占用；调整空闲间隔后等一个周期即可看到变化。7 源实测：1 秒档约 12%，2 秒档约 7%，5 秒档约 6%（随源数据量与系统负载波动）。</p>
  </section>
  <section class="cards">
    <div class="card"><div class="k">请求</div><div class="v" id="c-requests">—</div></div>
    <div class="card"><div class="k">估算占比</div><div class="v" id="c-est">—</div></div>
    <div class="card"><div class="k">估算金额</div><div class="v" id="c-amount">—</div></div>
    <div class="card"><div class="k">已定价 token</div><div class="v" id="c-priced">—</div></div>
  </section>
  <section>
    <h2>按来源</h2>
    <div class="wrap"><table id="t-source"></table></div>
    <p class="note">跨源 token 不直接加总；标记 estimated 的源为估算口径。</p>
  </section>
  <section>
    <h2>按模型</h2>
    <div class="wrap"><table id="t-model"></table></div>
  </section>
  <section>
    <h2>按项目</h2>
    <div class="wrap"><table id="t-project"></table></div>
    <p class="note">项目键已跨源归一化；无工作区记录的请求计入“未归属”。</p>
  </section>
  <section>
    <h2>成本</h2>
    <div class="wrap"><table id="t-cost"></table></div>
    <p class="note" id="cost-meta"></p>
  </section>
</main>
<script>${SCRIPT}</script>
</body>
</html>`;
}