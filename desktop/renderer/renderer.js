let base = 'http://127.0.0.1:8787';
let lastEventTs = 0;
let throughMode = false;
let ignoreState = null;
let activeMode = null;
const $ = (id) => document.getElementById(id);

function esc(value) {
  return String(value ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
}

function fmtTokens(n) {
  const num = Number(n) || 0;
  if (num >= 1e8) return `${(num / 1e8).toFixed(2)}亿`;
  if (num >= 1e4) return `${(num / 1e4).toFixed(1)}万`;
  return String(Math.round(num));
}

function fmtMs(n) {
  if (n === null || n === undefined) return '—';
  return n >= 1000 ? `${(n / 1000).toFixed(1)}s` : `${Math.round(n)}ms`;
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
      `<div class="lr-metrics">首字 ${fmtMs(lr.ttft_ms)} · 时长 ${fmtMs(lr.duration_ms)}${rate}</div>` +
      `<div class="lr-io">入 ${fmtTokens(inTok)} / 出 ${fmtTokens(outTok)}${est}</div>` +
      gauge;
  } else {
    lastValue.textContent = '—';
  }

  const perSource = snap.today?.perSource ?? [];
  $('today').querySelector('.value').innerHTML = perSource.length
    ? perSource.map((r) => {
        const estTag = ['qoder', 'qoder-desktop'].includes(r.source) ? ' <span class="est">(估)</span>' : '';
        return `<div class="src-row"><span class="src-name">${esc(r.source)}${estTag}</span><span class="src-num">${fmtTokens(r.total_tokens)} · ${r.requests}次</span></div>`;
      }).join('')
    : '—';

  const sessions = snap.activeSessions ?? [];
  $('sessions').querySelector('.value').innerHTML = sessions.length
    ? sessions.slice(0, 3).map((s) => `<div class="sess-row">${esc(s.source)} · ${esc(s.project_key || String(s.session_id).slice(0, 8))} · ${s.requests}次 · ${fmtTokens(s.total_tokens)}</div>`).join('')
    : '无';

  const statusEl = $('status');
  const active = lastEventTs && now - lastEventTs < 5000;
  statusEl.textContent = active ? '活跃' : '空闲';
  statusEl.className = 'status' + (active ? ' on' : '');
}

async function refresh() {
  try {
    const res = await fetch(`${base}/snapshot`);
    render(await res.json());
  } catch {
    const statusEl = $('status');
    statusEl.textContent = '重连中';
    statusEl.className = 'status bad';
  }
}

// 点击穿透状态：徽标 + 按钮 + 面板描边同步。穿透为可选模式，默认关闭（可交互）。
function setThrough(on) {
  throughMode = Boolean(on);
  document.body.classList.toggle('through', throughMode);
  $('through-badge').hidden = !throughMode;
  const btn = $('btn-through');
  btn.classList.toggle('active', throughMode);
  btn.setAttribute('aria-pressed', String(throughMode));
  btn.title = throughMode ? '点击穿透：开 · 点击关闭' : '点击穿透：关 · 点击开启';
  ignoreState = throughMode;
  window.lens.setFloatIgnore(throughMode);
}

// 穿透模式下转发 mousemove：悬停标题栏/手柄时临时收回穿透，使按钮与拖动始终可达。
function applyIgnore(v) {
  if (ignoreState !== v) {
    ignoreState = v;
    window.lens.setFloatIgnore(v);
  }
}

function setupButtons() {
  $('btn-dash').addEventListener('click', () => window.lens.openDashboard('main'));
  $('btn-hide').addEventListener('click', () => window.lens.hideFloat());
  $('btn-through').addEventListener('click', async () => {
    setThrough(await window.lens.toggleClickThrough());
  });
  window.lens.onClickThroughChanged((v) => setThrough(v));
  document.addEventListener('mousemove', (e) => {
    if (!throughMode || activeMode) return;
    applyIgnore(!e.target.closest('#f-drag, [data-resize]'));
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
    activeMode = null;
    start = null;
    window.lens.persistFloat();
  }
  async function begin(e, kind, d) {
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
  document.querySelectorAll('[data-resize]').forEach((el) => {
    el.addEventListener('mousedown', (e) => begin(e, 'resize', el.dataset.resize));
  });
}

async function main() {
  const settings = await window.lens.getSettings();
  setThrough(settings.clickThrough === true);
  setupButtons();
  setupControls();
  const port = await window.lens.getPort();
  base = `http://127.0.0.1:${port}`;
  await refresh();
  const es = new EventSource(`${base}/events`);
  es.addEventListener('usage', () => {
    lastEventTs = Date.now();
    refresh();
  });
  es.onopen = () => refresh();
  es.onerror = () => {
    const statusEl = $('status');
    statusEl.textContent = '重连中';
    statusEl.className = 'status bad';
  };
  setInterval(refresh, 5000);
}

main();