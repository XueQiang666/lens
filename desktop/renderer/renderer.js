let base = 'http://127.0.0.1:8787';
let lastEventTs = 0;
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
    const est = lr.token_quality === 'estimated' ? ' (估)' : '';
    lastValue.innerHTML =
      `<div>${esc(lr.model_display || lr.model_raw || '—')}</div>` +
      `<div>首字 ${fmtMs(lr.ttft_ms)} · 时长 ${fmtMs(lr.duration_ms)}${rate}</div>` +
      `<div>入 ${fmtTokens(lr.input_tokens)} / 出 ${fmtTokens(lr.output_tokens)}${est}</div>`;
  } else {
    lastValue.textContent = '—';
  }

  const perSource = snap.today?.perSource ?? [];
  $('today').querySelector('.value').innerHTML = perSource.length
    ? perSource.map((r) => `<div>${esc(r.source)}${['qoder', 'qoder-desktop'].includes(r.source) ? ' (估)' : ''}: ${fmtTokens(r.total_tokens)} · ${r.requests}次</div>`).join('')
    : '—';

  const sessions = snap.activeSessions ?? [];
  $('sessions').querySelector('.value').innerHTML = sessions.length
    ? sessions.slice(0, 3).map((s) => `<div>${esc(s.source)} · ${esc(s.project_key || String(s.session_id).slice(0, 8))} · ${s.requests}次 · ${fmtTokens(s.total_tokens)}</div>`).join('')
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

async function main() {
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
