// 记忆中心页：索引卡与藏书目录。数据一律走 window.lens.api（IPC 桥，
// 渲染端零直连）；SSE 用主进程扇出的 server-frame（event: memory-changed）。
// 破坏性操作（删除/导入/归档）一律 confirm() 二次确认。
const $ = (id) => document.getElementById(id);
const api = window.lens?.api;
const onServerFrame = window.lens?.onServerFrame;

const state = {
  view: 'search',
  lastSearch: [],
  selectedId: null,
  projects: [],
};

function conn(on, text) {
  $('mem-conn').classList.toggle('on', on);
  $('mem-conn-text').textContent = text;
}

async function call(path, options = {}) {
  try {
    const result = await api(path, options);
    conn(result.ok, result.ok ? 'serve 已连接' : 'serve 异常');
    return result;
  } catch (error) {
    conn(false, '桥不可用');
    return { ok: false, status: 0, json: null, error: String(error) };
  }
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

// 库内时间戳一律 UTC ISO；展示层换算到本机时区。此前是 raw slice——把 UTC
// 当本地时间上屏，与系统时钟差一个时区偏移（截图里"04:51"实际是 12:51）。
function fmtTime(ts) {
  if (!ts) return '—';
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return String(ts);
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function scoreText(row) {
  if (!row.score) return '';
  return `总分 ${row.score.total?.toFixed?.(4) ?? row.score.total}（向量 ${row.score.vector ?? '—'} · 关键词 ${row.score.fts ?? '—'}）`;
}

// ---------- 检索 ----------

// 项目下拉候选：活跃条目按 project_key 去重（overview 附带），条数多的在前。
// 过滤器手动改任意项都立即重查；文本片段走服务端 project_like 模糊匹配。
async function loadProjectOptions() {
  const result = await call('/api/memory/overview');
  const projects = result.json?.projects ?? [];
  state.projects = projects.map((p) => p.key);
  $('project-options').innerHTML = projects
    .map((p) => `<option value="${esc(p.key)}">${esc(p.key)}（${p.count}）</option>`)
    .join('');
}

async function runSearch() {
  const q = $('search-input').value.trim();
  const browse = !q;
  const params = new URLSearchParams();
  if (q) params.set('q', q);
  if ($('f-kind').value) params.set('kind', $('f-kind').value);
  if ($('f-scope').value) params.set('scope', $('f-scope').value);
  // 项目片段模糊化：唯一命中的片段在检索模式解析回完整键（检索端是精确过滤）；
  // 浏览模式直接走服务端 project_like 子串匹配。
  const projectRaw = $('f-project').value.trim();
  if (projectRaw) {
    const fragment = projectRaw.toLowerCase();
    const matches = state.projects.filter((key) => key.toLowerCase().includes(fragment));
    if (browse) params.set('project_like', projectRaw);
    else params.set('project', matches.length === 1 ? matches[0] : projectRaw);
  }
  if ($('f-trust').value) params.set('trust', $('f-trust').value);
  let result;
  if (browse) {
    // 浏览模式：空查询 = 最新记忆清单（置顶在前），接力棒与全库内容由此可看——
    // 旧版空查询直接打 search 返回空列表，页面除了调用分析什么都看不到。
    if ($('f-status').value === '1') params.set('status', 'all');
    params.set('limit', '100');
    result = await call(`/api/memory/list?${params}`);
  } else {
    if ($('f-status').value === '1') params.set('include_archived', '1');
    result = await call(`/api/memory/search?${params}`);
  }
  const rows = result.json?.rows ?? [];
  state.lastSearch = rows;
  state.selectedId = null;
  const list = $('search-list');
  if (rows.length === 0) {
    list.innerHTML = `<div class="empty-hint">${browse ? '库中没有匹配过滤的记忆。放宽过滤或输入关键词检索。' : '没有命中的记忆。试试更短的查询，或放宽过滤。'}</div>`;
    $('search-detail').innerHTML = '<div class="empty-hint">左侧选中条目后，这里展开正文、来源与操作。</div>';
    return;
  }
  list.innerHTML = rows.map((row) => `
    <div class="result-card" data-id="${row.id}">
      <div class="r-title">${esc(row.title || '(无标题)')}</div>
      <div class="r-meta">
        ${row.score
          ? `<span class="score-pill">${esc(scoreText(row))}</span><span>${esc(row.via === 'like' || row.via === 'fts' ? '关键词' : '混合')}</span>`
          : `<span class="score-pill">${esc(row.kind ?? '')}</span>`}
        <span>${esc(row.scope)}${row.project_key ? ` · ${esc(row.project_key)}` : ''}</span>
        <span>${esc(fmtTime(row.updated_at))}</span>
        ${row.pinned ? '<span>置顶</span>' : ''}
        ${Number(row.conflicted_with ?? 0) || row.conflicted_with?.length ? '<span style="color:var(--accent)">冲突</span>' : ''}
      </div>
    </div>`).join('');
  list.querySelectorAll('.result-card').forEach((card) => {
    card.addEventListener('click', () => showDetail(Number(card.dataset.id)));
  });
  // 过滤变化后旧选中项不在新列表里：详情面板回到占位提示，别再挂着上一轮的条目
  if (state.selectedId !== null && !rows.some((row) => row.id === state.selectedId)) {
    $('search-detail').innerHTML = '<div class="empty-hint">左侧选中条目后，这里展开正文、来源与操作。</div>';
  }
}

async function showDetail(id) {
  const result = await call(`/api/memory/item/${id}`);
  const row = result.json;
  if (!row || row.ok === false) return;
  state.selectedId = id;
  document.querySelectorAll('.result-card').forEach((card) => card.classList.toggle('selected', Number(card.dataset.id) === id));
  const s = row.score ?? {};
  const detail = $('search-detail');
  detail.innerHTML = `
    <div class="detail-head">
      <span class="detail-title">${esc(row.title || '(无标题)')}</span>
      <span class="score-pill">#${row.id}</span>
    </div>
    <div class="detail-meta">
      <span>${esc(row.kind)}</span><span>${esc(row.scope)}${row.project_key ? ` · ${esc(row.project_key)}` : ''}</span>
      <span>来源 ${esc(row.source)}</span><span>信任 ${esc(row.trust)}</span>
      <span>访问 ${row.access_count ?? 0} 次</span><span>写入 ${esc(fmtTime(row.updated_at))}</span>
      ${row.conflictDetails?.length ? `<span style="color:var(--accent)">与 ${esc(row.conflictDetails.map((c) => `#${c.id} ${c.title}`).join('、'))} 冲突</span>` : ''}
      ${row.superseded_by ? `<span style="color:var(--muted)">已被 #${row.superseded_by} 取代</span>` : ''}
    </div>
    <div class="detail-body">${esc(row.body)}</div>
    ${row.tags?.length ? `<div class="detail-meta">${row.tags.map((tag) => `<span>#${esc(tag)}</span>`).join('')}</div>` : ''}
    ${s.total !== undefined ? `<div class="score-breakdown">
      <span>总分 <b>${esc(String(s.total?.toFixed?.(4) ?? s.total))}</b></span>
      <span>向量 <b>${esc(String(s.vector ?? '—'))}</b></span>
      <span>关键词 <b>${esc(String(s.fts ?? '—'))}</b></span>
      <span>RRF <b>${esc(String(s.rrf?.toFixed?.(4) ?? '—'))}</b></span>
      <span>项目 <b>×${esc(String(s.project))}</b></span>
      <span>衰减 <b>×${esc(String(s.decay?.toFixed?.(3)))}</b></span>
      <span>热度 <b>×${esc(String(s.access?.toFixed?.(3)))}</b></span>
    </div>` : ''}
    ${row.audit?.length ? `<div class="score-breakdown">动作留痕：${row.audit.slice(0, 6).map((entry) => `<span>${esc(entry.action)} <b>${esc(fmtTime(entry.created_at))}</b></span>`).join('')}</div>` : ''}
    <div class="btn-row">
      <button class="btn" data-act="pin">${row.pinned ? '取消置顶' : '置顶'}</button>
      <button class="btn" data-act="archive">归档</button>
      <button class="btn" data-act="edit">编辑</button>
      <button class="btn danger" data-act="delete">删除</button>
    </div>
    <div id="edit-area"></div>`;
  detail.querySelectorAll('[data-act]').forEach((btn) => btn.addEventListener('click', () => itemAction(id, btn.dataset.act)));
}

async function itemAction(id, action) {
  if (action === 'delete') {
    if (!confirm(`删除记忆 #${id}？（软删，可在维护页恢复）`)) return;
    const result = await call(`/api/memory/item/${id}/delete`, { method: 'POST', body: {} });
    if (result.json?.ok) { runSearch(); $('search-detail').innerHTML = '<div class="empty-hint">已删除。</div>'; }
    return;
  }
  if (action === 'archive') {
    if (!confirm(`归档记忆 #${id}？（默认检索不再返回）`)) return;
    const result = await call(`/api/memory/item/${id}/archive`, { method: 'POST', body: {} });
    if (result.json?.ok) runSearch();
    return;
  }
  if (action === 'pin') {
    const row = state.lastSearch.find((entry) => entry.id === id);
    const pinned = Boolean(row?.pinned);
    await call(`/api/memory/item/${id}/update`, { method: 'POST', body: pinned ? { unpin: true } : { pin: true } });
    runSearch();
    return;
  }
  if (action === 'edit') {
    const row = state.lastSearch.find((entry) => entry.id === id);
    const area = $('edit-area');
    area.innerHTML = `
      <div class="form-row"><label>标题 <input id="edit-title" type="text" value="${esc(row?.title ?? '')}"></label></div>
      <div class="form-row"><textarea id="edit-body" rows="4" style="flex:1;background:var(--panel-2);color:var(--text);border:1px solid var(--line);border-radius:8px;padding:8px;font:inherit">${esc(row?.body ?? '')}</textarea></div>
      <div class="btn-row">
        <button class="btn primary" id="edit-save">保存修改</button>
        <button class="btn" id="edit-cancel">取消</button>
      </div>`;
    $('edit-save').addEventListener('click', async () => {
      const result = await call(`/api/memory/item/${id}/update`, {
        method: 'POST',
        body: { title: $('edit-title').value, body: $('edit-body').value },
      });
      const verdict = $('edit-area');
      if (result.json?.ok) { verdict.innerHTML = '<span class="check-result ok">已保存。</span>'; showDetail(id); }
      else if (result.json?.blocked) verdict.innerHTML = `<span class="check-result bad">注入扫描拒绝：${esc(result.json.threats?.map((t) => t.type).join('、'))}</span>`;
      else verdict.innerHTML = `<span class="check-result bad">保存失败：${esc(result.json?.error ?? result.error ?? '')}</span>`;
    });
    $('edit-cancel').addEventListener('click', () => { area.innerHTML = ''; });
  }
}

// ---------- 总览 ----------

async function loadOverview() {
  const result = await call('/api/memory/overview');
  const data = result.json;
  if (!data) return;
  const conflictCount = data.conflicts ?? 0;
  const failed = data.embedding?.failed ?? 0;
  const candidateCount = data.byStatus?.candidate ?? 0;
  $('overview-cards').innerHTML = `
    <div class="stat-card"><div class="s-value">${data.items.total}</div><div class="s-label">条目总数</div></div>
    <div class="stat-card"><div class="s-value">${data.items.weeklyNew}</div><div class="s-label">本周新增</div></div>
    <div class="stat-card ${candidateCount ? 'warn' : ''}"><div class="s-value">${candidateCount}</div><div class="s-label">待放行候选</div></div>
    <div class="stat-card ${conflictCount ? 'warn' : ''}"><div class="s-value">${conflictCount}</div><div class="s-label">待处理冲突</div></div>
    <div class="stat-card ${failed ? 'bad' : ''}"><div class="s-value">${failed}</div><div class="s-label">嵌入失败</div></div>`;
  const temp = data.temperature ?? {};
  const total = Math.max(1, temp.hot + temp.warm + temp.cold + temp.archived);
  const colors = {
    hot: 'var(--temp-hot)',
    warm: 'var(--temp-warm)',
    cold: 'var(--temp-cold)',
    archived: 'var(--temp-archived)',
  };
  $('temp-bar').innerHTML = ['hot', 'warm', 'cold', 'archived']
    .map((key) => `<span style="width:${((temp[key] ?? 0) / total) * 100}%;background:${colors[key]}"></span>`).join('');
  $('temp-legend').innerHTML = ['hot', 'warm', 'cold', 'archived']
    .map((key) => `<span><i style="background:${colors[key]}"></i>${{ hot: '热 ≤7天', warm: '温 ≤30天', cold: '冷 >30天', archived: '归档' }[key]} ${temp[key] ?? 0}</span>`).join('');
  const scopeProject = Object.entries(data.byScope ?? {});
  $('scope-project-dist').innerHTML = scopeProject.length
    ? `<table class="dist-table">${scopeProject.map(([scope, count]) => `<tr><td>${esc(scope)}</td><td>${count}</td></tr>`).join('')}</table>`
    : '<div class="empty-hint">暂无数据</div>';
  $('trust-dist').innerHTML = Object.entries(data.byTrust ?? {}).length
    ? `<table class="dist-table">${Object.entries(data.byTrust).map(([trust, count]) => `<tr><td>${esc(trust)}</td><td>${count}</td></tr>`).join('')}</table>`
    : '<div class="empty-hint">暂无数据</div>';
  const meta = data.embeddingMeta ?? {};
  const failedItems = data.embedding?.failedItems ?? [];
  $('embed-health').innerHTML = `
    <table class="dist-table">
      <tr><td>模型</td><td>${esc(meta.model ?? '未运行 worker')}</td></tr>
      <tr><td>维度</td><td>${meta.dim ?? '—'}</td></tr>
      <tr><td>待补向量</td><td>${data.embedding?.pending ?? 0}</td></tr>
      <tr><td>失败</td><td>${data.embedding?.failed ?? 0}${failedItems.length ? `（${failedItems.map((row) => `#${row.id} ${esc(row.title)}`).join('、')}）` : ''}</td></tr>
    </table>`;
  $('recent-writes').innerHTML = (data.recent ?? []).length
    ? data.recent.map((row) => `<div class="recent-row"><span>${esc(row.title || '(无标题)')}</span><span class="t">${esc(fmtTime(row.updated_at))}</span></div>`).join('')
    : '<div class="empty-hint">还没有写入。</div>';
}

// ---------- 维护 ----------

// M37 候选视图：自动沉淀条目（status=candidate，默认不进检索/注入面），人工
// 批量放行（trust 逐批可选，默认 reported）或拒绝（归档，可恢复）。
async function loadCandidates() {
  const result = await call('/api/memory/candidates');
  const data = result.json;
  if (!data) return;
  const rows = data.rows ?? [];
  $('candidates-list').innerHTML = rows.length
    ? rows.map((row) => `
      <div class="cand-row">
        <label class="cand-check"><input type="checkbox" class="cand-select" value="${row.id}"></label>
        <span class="cand-main" data-cand="${row.id}" title="点击展开/收起正文">
          <span class="cand-title">#${row.id} ${esc(row.title || '(无标题)')}</span>
          <span class="cand-badge">${esc(row.kind)}</span>
          <span class="cand-badge src">${esc(row.source)}</span>
          ${row.project_key ? `<span class="cand-badge proj">${esc(row.project_key)}</span>` : ''}
          <span class="t">${esc(fmtTime(row.updated_at))}</span>
        </span>
      </div>
      <pre class="cand-body hidden" data-cand-body="${row.id}">${esc(row.body)}</pre>`).join('')
    : '<div class="empty-hint">暂无候选——采集器每日自动跑一轮，也可点上方“立即采集一轮”。</div>';
  $('candidates-list').querySelectorAll('[data-cand]').forEach((el) => el.addEventListener('click', () => {
    document.querySelector(`[data-cand-body="${el.dataset.cand}"]`)?.classList.toggle('hidden');
  }));
}

async function loadCollectStatus() {
  const result = await call('/api/memory/collect');
  const data = result.json;
  if (!data) return;
  const sources = (data.sources ?? []).map((row) => {
    const stats = row.stats ?? {};
    const flag = row.lastError ? ' <span class="reject">有错误</span>' : '';
    return `${esc(row.source)}：${row.files} 文件 · 累计候选 ${stats.candidatesCreated ?? 0}${flag}`;
  });
  $('collect-status').innerHTML = `${data.config?.enabled ? `每日 ${esc(String(data.config.intervalHours ?? 24))}h` : '已停用'}${data.config?.llmEnabled ? ' · LLM 腿开' : ' · LLM 腿关'}${sources.length ? ` · ${sources.join(' · ')}` : ''}`;
}

function selectedCandidateIds() {
  return [...document.querySelectorAll('#candidates-list .cand-select:checked')].map((box) => Number(box.value));
}

async function loadMaintenance() {
  await Promise.all([loadCandidates(), loadCollectStatus(), loadMaintenanceRest()]);
}

async function loadMaintenanceRest() {
  const result = await call('/api/memory/maintenance');
  const data = result.json;
  if (!data) return;
  $('conflict-list').innerHTML = (data.conflicts ?? []).length
    ? data.conflicts.map((conflict) => `
      <div class="conflict-card">
        <div class="c-title">#${conflict.id} ${esc(conflict.title)}</div>
        <div class="c-with">与 ${esc(conflict.conflictedTitles.join('、'))} 冲突</div>
        <div class="btn-row">
          <button class="btn primary" data-cid="${conflict.id}" data-cact="keep">保留本条（清标记）</button>
          <button class="btn" data-cid="${conflict.id}" data-cact="supersede">本条取代对方（归档对方）</button>
        </div>
      </div>`).join('')
    : '<div class="empty-hint">没有待处置冲突。</div>';
  $('conflict-list').querySelectorAll('[data-cact]').forEach((btn) => btn.addEventListener('click', async () => {
    const id = Number(btn.dataset.cid);
    if (!confirm(`对记忆 #${id} 执行「${btn.dataset.cact === 'keep' ? '保留（清冲突标记）' : '取代（对方归档）'}」？`)) return;
    await call('/api/memory/conflict/resolve', { method: 'POST', body: { id, action: btn.dataset.cact } });
    loadMaintenance();
  }));
  $('archived-list').innerHTML = (data.archived ?? []).length
    ? data.archived.map((row) => `
      <div class="arch-row">
        <span>#${row.id} ${esc(row.title || '(无标题)')} <span class="t">${esc(fmtTime(row.updated_at))}</span></span>
        <span class="btn-row">
          <button class="btn" data-rid="${row.id}">恢复</button>
          <button class="btn danger" data-did="${row.id}">彻底删除</button>
        </span>
      </div>`).join('')
    : '<div class="empty-hint">归档区为空。</div>';
  $('archived-list').querySelectorAll('[data-rid]').forEach((btn) => btn.addEventListener('click', async () => {
    await call(`/api/memory/item/${btn.dataset.rid}/restore`, { method: 'POST', body: {} });
    loadMaintenance();
  }));
  $('archived-list').querySelectorAll('[data-did]').forEach((btn) => btn.addEventListener('click', async () => {
    if (!confirm(`彻底删除 #${btn.dataset.did}？（软删，数据保留在库中）`)) return;
    await call(`/api/memory/item/${btn.dataset.did}/delete`, { method: 'POST', body: {} });
    loadMaintenance();
  }));
  const logRows = (data.audit ?? []).map((entry) => `<div class="log-row"><span class="act">${esc(entry.action)}</span> #${entry.item_id ?? '—'} ${esc(entry.source ?? '')} ${esc(fmtTime(entry.created_at))} ${entry.threat_type ? `<span class="reject">${esc(entry.threat_type)}</span>` : ''}</div>`).join('');
  $('audit-log').innerHTML = logRows || '<div class="empty-hint">暂无审计记录。</div>';
  $('reject-log').innerHTML = (data.rejected ?? []).length
    ? data.rejected.map((entry) => `<div class="log-row"><span class="reject">${esc(entry.threat_type ?? 'reject')}</span> ${esc(entry.source ?? '')} ${esc(fmtTime(entry.created_at))}</div>`).join('')
    : '<div class="empty-hint">没有拦截记录。</div>';
}

// ---------- 调用分析（M34 完整统计） ----------

async function loadCalls() {
  const result = await call('/api/memory/calls');
  const data = result.json;
  if (!data) return;
  $('calls-total').textContent = String(data.total ?? 0);
  $('calls-empty-rate').textContent = `${Math.round((data.emptyRate ?? 0) * 100)}%`;
  $('calls-p50').textContent = data.latency?.p50 != null ? `${data.latency.p50}ms` : '—';
  $('calls-p95').textContent = data.latency?.p95 != null ? `${data.latency.p95}ms` : '—';

  $('calls-table').innerHTML = (data.byClientTool ?? []).length
    ? `<table class="dist-table"><tr><td><b>客户端</b></td><td><b>工具</b></td><td><b>次数</b></td><td><b>空结果</b></td><td><b>失败</b></td><td><b>平均延迟</b></td></tr>${data.byClientTool.map((row) => `<tr><td>${esc(row.client)}</td><td>${esc(row.tool)}</td><td>${row.calls}</td><td>${row.empty}</td><td>${row.errors}</td><td>${row.avgLatency == null ? '—' : `${row.avgLatency.toFixed(1)}ms`}</td></tr>`).join('')}</table>`
    : '<div class="empty-hint">还没有 MCP 调用。在各编辑器接入 lens-memory 后这里会出现数据。</div>';

  $('calls-days').innerHTML = (data.byDay ?? []).length
    ? `<table class="dist-table"><tr><td><b>日期</b></td><td><b>调用</b></td><td><b>失败</b></td></tr>${data.byDay.map((row) => `<tr><td>${esc(row.day)}</td><td>${row.calls}</td><td>${row.errors}</td></tr>`).join('')}</table>`
    : '<div class="empty-hint">暂无按日数据。</div>';

  $('calls-unmatched').innerHTML = (data.unmatched ?? []).length
    ? data.unmatched.map((row) => `<div class="log-row"><span class="act">${esc(row.tool)}</span> ${esc(row.client)} <span class="reject">${esc(String(row.query_hash ?? '')).slice(0, 16)}…</span> <span class="t">${esc(fmtTime(row.created_at))}</span></div>`).join('')
    : '<div class="empty-hint">没有空结果的检索调用。</div>';

  const fb = data.feedback ?? {};
  const pct = (value) => (value == null ? '—' : `${(value * 100).toFixed(1)}%`);
  $('calls-feedback').innerHTML = (fb.totals?.total ?? 0) > 0
    ? `<div class="mono-dim">反馈 ${fb.totals.total} 条：有用 ${fb.totals.helpful} / 无用 ${fb.totals.unhelpful}（条目级 ${fb.totals.itemLevel}，整查询 ${fb.totals.queryLevel}）<br>`
      + `有评分查询 ${fb.queries.rated} 条 — precision@k ${pct(fb.queries.precisionAtK)} · MRR ${pct(fb.queries.mrr)}<br>${esc(fb.note ?? '')}</div>`
      + `<div class="mono-dim">候选阈值（只报告）：${esc(JSON.stringify(data.candidates ?? {}))}</div>`
    : '<div class="empty-hint">还没有反馈。模型可对检索结果用 memory_feedback 按 queryId 回评。</div>';

  $('calls-recent').innerHTML = (data.recent ?? []).length
    ? `<table class="dist-table"><tr><td><b>时间</b></td><td><b>编辑器</b></td><td><b>工具</b></td><td><b>耗时</b></td><td><b>结果</b></td><td><b>状态</b></td><td><b>出入参</b></td></tr>${data.recent.map((row) => `
      <tr>
        <td>${esc(fmtTime(row.created_at))}</td>
        <td>${esc(row.client)}</td>
        <td>${esc(row.tool)}</td>
        <td>${row.latency_ms == null ? '—' : `${row.latency_ms}ms`}</td>
        <td>${row.result_count ?? '—'}</td>
        <td>${row.ok ? 'ok' : '<span style="color:var(--coral)">失败</span>'}</td>
        <td>${renderCallDetail(row.detail)}</td>
      </tr>`).join('')}</table>`
    : '<div class="empty-hint">暂无调用。</div>';
}

// 出入参单元格：明细展开为格式化 JSON；旧数据（0.1.75 前）无 input/output 时显示
// 遗留形态说明；still-null（stats 类）显示 —
function renderCallDetail(detail) {
  if (!detail) return '—';
  const view = detail.legacyIds
    ? { 说明: '0.1.75 之前的旧明细，只存了排名条目 id', ids: detail.legacyIds }
    : { 入参: detail.input ?? null, 出参: detail.output ?? null, ...(detail.error ? { 错误: detail.error } : {}) };
  const text = JSON.stringify(view, null, 2);
  return `<details class="call-io"><summary>展开</summary><pre>${esc(text)}</pre></details>`;
}

// ---------- 设置 ----------

async function loadSettings() {
  const result = await call('/api/memory/settings');
  const data = result.json;
  if (!data) return;
  const embedding = data.embedding ?? {};
  $('set-provider').value = embedding.provider ?? 'local';
  $('set-model').value = embedding.localModel ?? '';
  $('set-local-url').value = embedding.localBaseUrl ?? '';
  $('set-remote-url').value = embedding.remoteBaseUrl ?? '';
  $('set-remote-key-env').value = embedding.remoteKeyEnv ?? '';
  $('set-dim').value = embedding.localDim ?? '';
  toggleProviderFields();
  $('retrieval-params').textContent = JSON.stringify(data.retrieval ?? {}, null, 2);
  const runtime = data.runtime ?? {};
  $('retrieval-params').textContent += `\n运行时模型：${runtime.model ?? '—'}（维度 ${runtime.dim ?? '—'}）`;
}

function toggleProviderFields() {
  const remote = $('set-provider').value === 'remote';
  $('remote-fields').style.display = remote ? 'flex' : 'none';
  $('remote-warn').style.display = remote ? 'block' : 'none';
  $('local-fields').style.display = remote ? 'none' : 'flex';
}

async function saveSettings() {
  const provider = $('set-provider').value;
  const patch = {
    embedding: {
      provider,
      localModel: $('set-model').value.trim() || undefined,
      localBaseUrl: $('set-local-url').value.trim() || undefined,
      localDim: $('set-dim').value ? Number($('set-dim').value) : undefined,
      remoteBaseUrl: $('set-remote-url').value.trim() || undefined,
      remoteKeyEnv: $('set-remote-key-env').value.trim() || undefined,
    },
  };
  const result = await call('/api/memory/settings', { method: 'POST', body: patch });
  const verdict = $('embed-check-result');
  verdict.className = 'check-result';
  verdict.textContent = result.json?.ok ? `已写入 ${result.json.path}。${result.json.note ?? ''}` : `保存失败：${result.json?.error ?? result.error ?? ''}`;
  loadSettings();
}

async function checkEmbedding() {
  const verdict = $('embed-check-result');
  verdict.className = 'check-result';
  verdict.textContent = '测试中…';
  const result = await call('/api/memory/embedding-check', { method: 'POST', body: {} });
  if (result.json?.ok) {
    verdict.className = 'check-result ok';
    verdict.textContent = `连通：模型 ${result.json.model}，维度 ${result.json.dim}，延迟 ${result.json.latencyMs}ms`;
  } else {
    verdict.className = 'check-result bad';
    verdict.textContent = `失败：${result.json?.error ?? result.error ?? ''}`;
  }
}

async function doBackup() {
  const verdict = $('data-result');
  verdict.className = 'check-result';
  verdict.textContent = '备份中…';
  const result = await call('/api/memory/backup', { method: 'POST', body: {} });
  verdict.className = result.json?.ok ? 'check-result ok' : 'check-result bad';
  verdict.textContent = result.json?.ok ? `已备份到 ${result.json.path}（${result.json.bytes} 字节，integrity ${result.json.integrity}）` : `失败：${result.json?.error ?? result.error}`;
}

async function doExport() {
  const verdict = $('data-result');
  const result = await call('/api/memory/export', { method: 'POST', body: {} });
  verdict.className = result.json?.ok ? 'check-result ok' : 'check-result bad';
  verdict.textContent = result.json?.ok ? `已导出 ${result.json.items} 条到 ${result.json.out}` : `失败：${result.json?.error ?? result.error}`;
}

async function doImport(file) {
  if (!confirm(`确认导入 ${file.name}？（按内容哈希去重，重复条目会跳过）`)) return;
  const verdict = $('data-result');
  const result = await call('/api/memory/import', { method: 'POST', body: { file: file.name } });
  verdict.className = 'check-result';
  verdict.textContent = result.json?.ok
    ? `导入完成：新建 ${result.json.created}，去重 ${result.json.deduped}，拦截 ${result.json.blocked}，失败 ${result.json.failed}`
    : `失败：${result.json?.error ?? result.error}`;
  verdict.className += result.json?.ok ? ' ok' : ' bad';
}

// ---------- 服务状态（记忆插件服务 = lens serve + /mcp） ----------

function fmtDuration(seconds) {
  const total = Math.max(0, Math.floor(seconds ?? 0));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days > 0) return `${days}天 ${hours}小时`;
  if (hours > 0) return `${hours}小时 ${minutes}分`;
  if (minutes > 0) return `${minutes}分 ${total % 60}秒`;
  return `${total}秒`;
}

// 运行版本 vs 磁盘版本的一致性提示。
// - 磁盘版本来自主进程 `window.lens.getAppInfo()`（打包态读 build-info.json，
//   dev 态回退 package.json）；取不到就只显示运行版本，不做判断，绝不猜。
// - 只比对 version 串：打包态 build-info 里可能还是上一个 tag，这正是要暴露的。
async function renderVersionConsistency(runningVersion) {
  const card = $('svc-version-card');
  const label = $('svc-version-label');
  card.classList.remove('warn', 'bad');
  if (!runningVersion) {
    label.textContent = '运行版本';
    return;
  }
  let diskVersion = null;
  try {
    const info = await window.lens?.getAppInfo?.();
    // 优先 sourceVersion（package.json，与 serve 的版本来源一致）；
    // 老版本主进程可能没有该字段，退回 version 仍可工作。
    const candidate = info?.sourceVersion ?? info?.version ?? null;
    diskVersion = candidate ? String(candidate) : null;
  } catch { /* 非 Electron 环境（或 IPC 未就绪）：保持静默降级 */ }
  if (!diskVersion) {
    label.textContent = `运行版本 · 磁盘 ${'未知'}`;
    return;
  }
  if (diskVersion === runningVersion) {
    label.textContent = `运行版本 · 与磁盘一致（${diskVersion}）`;
    return;
  }
  // 不一致 = 进程启动后代码/版本变过，当前跑的还是旧逻辑
  card.classList.add('warn');
  label.textContent = `运行版本 · 磁盘已 ${diskVersion} → 需重启服务`;
}

async function loadService() {
  const result = await call('/health');
  const data = result.json;
  const service = data?.service ?? null;
  const memory = data?.memory ?? null;
  const online = Boolean(data?.ok);
  const stateCard = $('svc-state');
  stateCard.textContent = online ? '运行中' : '未响应';
  stateCard.parentElement.classList.toggle('warn', !online);
  $('svc-state-label').textContent = online ? `插件服务（lens serve）· boot ${data.bootId ?? '—'}` : '插件服务（lens serve）· 无响应';

  // 运行版本单独一张卡：serve 的版本是**进程启动时**读进的 package.json，
  // 改代码后不重启它不会变。所以这里同时取磁盘上的版本比对——不一致就标黄，
  // 提示重启，避免「以为改动生效了、其实还在跑旧进程」（D18 修复就踩过这个）。
  const runningVersion = online && service ? (service.version ?? null) : null;
  $('svc-version').textContent = runningVersion ? `v${runningVersion}` : '—';
  await renderVersionConsistency(runningVersion);

  $('svc-uptime').textContent = online && service ? fmtDuration(service.uptimeSeconds) : '—';
  $('svc-uptime-label').textContent = online && service ? `已运行 · PID ${service.pid ?? '—'}` : '已运行 · PID';
  $('svc-conn').textContent = online ? `${data.clients ?? 0} / ${memory?.mcpSessions ?? 0}` : '—';
  $('svc-embed').textContent = online ? `${memory?.pendingEmbeddings ?? 0} / ${memory?.failedEmbeddings ?? 0}` : '—';
  const failedNames = (memory?.failedItems ?? []).map((row) => `#${row.id} ${row.title}`).join('、');
  $('svc-library').innerHTML = online && memory
    ? `条目 ${memory.items ?? 0} · 待嵌入 ${memory.pendingEmbeddings ?? 0} · 失败 ${memory.failedEmbeddings ?? 0} · 最近写入 ${memory.lastWrite ? fmtTime(memory.lastWrite) : '—'} · 数据版本 ${data.dataVersion ?? '—'} · 事件序列 ${data.lastSeq ?? '—'}`
      + (failedNames ? `<br><span class="mono-dim">失败条目：${esc(failedNames)}——本地嵌入服务恢复后 worker 每 10 分钟自动重试，无需手工处理。</span>` : '')
    : '服务无响应：以下状态不可用；可用下方按钮拉起新进程。';

  // M39 定时备份：/health.backup（worker 状态；默认关，lens.config.json 开启）
  const backup = data?.backup ?? null;
  $('svc-backup').innerHTML = online
    ? (backup?.enabled
        ? `已开启 · 每 ${esc(String(backup.intervalHours ?? 24))}h · 保留 ${esc(String(backup.keep ?? 7))} 份 · 双库最近快照 ${backup.lastRunAt ? esc(fmtTime(backup.lastRunAt)) : '等待首轮'} · 累计 ${backup.totalRuns ?? 0} 轮${backup.lastError ? `<br><span class="reject">最近错误：${esc(backup.lastError)}</span>` : ''}${(backup.lastSnapshots ?? []).length ? `<br><span class="mono-dim">${backup.lastSnapshots.map((snap) => `${esc(snap.prefix)} ${(snap.bytes / 1048576).toFixed(1)}MB`).join(' · ')}</span>` : ''}`
        : '未开启（默认关）——在 lens.config.json 加 "backup": { "enabled": true, "intervalHours": 24, "keep": 7 } 即可，改完免重启生效。')
    : '—';

  // 已连接编辑器 = live MCP 会话 + 近 24h 调用过的编辑器合并。JSON 响应模式无
  // 持久流，会话 10 分钟空闲即被剪枝——只看 live 会把挂着没调工具的常驻编辑器
  // （如空闲的 zcode）漏成"没有会话"，用户看到的名单必须是"接入过且活着"的。
  const liveClients = online ? (memory?.mcpClients ?? []) : [];
  const liveNames = new Set(liveClients.map((row) => row.client));
  const idleClients = online
    ? (memory?.mcpRecent ?? [])
        .filter((row) => !liveNames.has(row.client))
        .map((row) => ({
          client: row.client,
          detail: `最近活跃 ${fmtDuration(Math.max(0, Math.round((Date.now() - Date.parse(row.lastCallAt)) / 1000)))}前 · 近24h ${row.calls} 次调用`,
        }))
    : [];
  const rosterRows = [
    ...liveClients.map((row) => ({
      client: row.client,
      status: row.idleSeconds < 60
        ? '<span style="color:var(--green)">在线</span>'
        : `<span style="color:var(--muted)">空闲 ${fmtDuration(row.idleSeconds)}</span>`,
      detail: `连接于 ${fmtTime(row.connectedAt)}`,
    })),
    ...idleClients.map((row) => ({
      client: row.client,
      status: '<span style="color:var(--muted)">最近活跃</span>',
      detail: row.detail,
    })),
  ];
  $('svc-clients').innerHTML = rosterRows.length
    ? `<table class="dist-table"><tr><td><b>编辑器</b></td><td><b>状态</b></td><td><b>说明</b></td></tr>${rosterRows.map((row) => `
        <tr><td>${esc(row.label ?? row.client)}</td><td>${row.status}</td><td>${esc(row.detail)}</td></tr>`).join('')}</table>`
    : '<div class="empty-hint">近 24 小时没有编辑器调用过记忆中心。接入方法见"智能体"页；接入后这里显示各编辑器的会话与最近活跃状态。</div>';
}

async function restartService() {
  const note = $('svc-restart-note');
  if (!window.lens?.restartServe) {
    note.className = 'check-result';
    note.textContent = '仅桌面端支持一键重启（需要主进程 serve-control）。';
    return;
  }
  if (!confirm(`确认重启记忆插件服务（lens serve）？重启期间各编辑器的 /mcp 连接会短暂中断。`)) return;
  note.className = 'check-result';
  note.textContent = '重启中…（停止旧进程 → 重建 → 等待健康检查）';
  const result = await window.lens.restartServe();
  note.className = `check-result ${result?.ok ? 'ok' : 'bad'}`;
  note.textContent = result?.ok
    ? `重启完成：新 PID ${result.pid ?? '—'}（${result.elapsedMs ?? '—'}ms，端口 ${result.port ?? '—'}）`
    : `重启失败：${result?.error ?? '未知错误'}`;
  await loadService();
}

// ---------- 智能体（编辑器接入三件套：mcpServers / 项目规则 / hook） ----------

const AGENT_TARGET_NAMES = { mcp: 'MCP 注册', rules: '项目规则', hook: '会话 Hook' };
const AGENT_HEALTH_TEXT = { online: '在线', configured: '已接入', unconfigured: '未接入' };
const AGENT_STATUS_TEXT = { applied: '已应用', 'not-applied': '未应用', 'missing-file': '文件未创建', 'parse-error': '解析失败' };

function agentTargetHtml(editorId, key, target, defaults) {
  let control = '';
  let field = '';
  if (key === 'mcp') {
    field = 'url';
    control = `<label class="target-field">URL <input class="target-input" data-field="url" type="text" value="${esc(target.url ?? defaults.url ?? '')}"></label>`;
  } else if (key === 'rules') {
    field = 'content';
    control = `<textarea class="target-textarea" data-field="content" rows="6" spellcheck="false">${esc(target.content ?? defaults.rules ?? '')}</textarea>`;
  } else {
    field = 'command';
    control = `<label class="target-field">命令 <input class="target-input mono" data-field="command" type="text" value="${esc(target.command ?? target.defaultCommand ?? defaults.hookCommand ?? '')}"></label>`;
  }
  return `
    <div class="agent-target" data-editor="${esc(editorId)}" data-target="${esc(key)}">
      <div class="target-head">
        <span class="target-name">${esc(AGENT_TARGET_NAMES[key] ?? key)}</span>
        <span class="status-pill ${esc(target.status)}">${esc(AGENT_STATUS_TEXT[target.status] ?? target.status)}</span>
        <span class="target-file">${esc(target.file)}</span>
        ${target.status === 'parse-error' ? `<span class="status-pill parse-error" title="${esc(target.error ?? '')}">写入已拒绝</span>` : ''}
      </div>
      ${control}
      <div class="btn-row">
        <button class="btn primary" data-act="apply">应用</button>
        <button class="btn danger" data-act="remove">移除</button>
        <span class="check-result target-result"></span>
      </div>
    </div>`;
}

function agentCardHtml(editor, defaults) {
  const session = editor.session;
  const sessionInfo = session
    ? `连接于 ${esc(fmtTime(session.connectedAt))} · 空闲 ${esc(fmtDuration(session.idleSeconds))}`
    : editor.lastCallAt ? `最近调用 ${esc(fmtTime(editor.lastCallAt))}` : '无会话记录';
  const targets = Object.entries(editor.targets ?? {})
    .map(([key, target]) => agentTargetHtml(editor.id, key, target, defaults))
    .join('');
  return `
    <div class="agent-card" data-editor="${esc(editor.id)}">
      <div class="agent-head">
        <span class="agent-name">${esc(editor.name)}</span>
        <span class="health-pill ${esc(editor.health)}">${esc(AGENT_HEALTH_TEXT[editor.health] ?? editor.health)}</span>
        <span class="agent-session">${sessionInfo}</span>
      </div>
      ${targets}
    </div>`;
}

async function loadAgents() {
  const result = await call('/api/memory/agents');
  const data = result.json;
  if (!data?.ok) {
    $('agents-list').innerHTML = `<div class="empty-hint">加载失败：${esc(data?.error ?? result.error ?? '')}</div>`;
    return;
  }
  const editors = data.editors ?? [];
  const defaults = data.defaults ?? {};
  $('ag-total').textContent = String(editors.length);
  $('ag-configured').textContent = String(editors.filter((entry) => entry.health !== 'unconfigured').length);
  $('ag-online').textContent = String(editors.filter((entry) => entry.health === 'online').length);
  $('ag-pending').textContent = String(editors.filter((entry) => entry.health === 'unconfigured').length);
  $('agents-list').innerHTML = editors.length
    ? editors.map((entry) => agentCardHtml(entry, defaults)).join('')
    : '<div class="empty-hint">没有可接入的编辑器。</div>';
}

async function agentApply(card, act) {
  const editor = card.dataset.editor;
  const target = card.dataset.target;
  const field = card.querySelector('[data-field]');
  const body = { editor, target, action: act };
  if (act === 'apply' && field) body[field.dataset.field] = field.value;
  const verdict = card.querySelector('.target-result');
  verdict.className = 'check-result';
  verdict.textContent = act === 'apply' ? '写入中…' : '移除中…';
  const result = await call('/api/memory/agents/apply', { method: 'POST', body });
  const payload = result.json ?? {};
  if (!payload.ok) {
    verdict.className = 'check-result bad';
    verdict.textContent = `失败：${payload.error ?? result.error ?? ''}`;
    return;
  }
  if (payload.note) {
    verdict.className = 'check-result';
    verdict.textContent = payload.note;
  }
  await loadAgents();
}

// ---------- 视图切换与 SSE ----------

function switchView(view) {
  state.view = view;
  document.querySelectorAll('#sidebar [data-view]').forEach((item) => item.classList.toggle('active', item.dataset.view === view));
  document.querySelectorAll('.mview').forEach((section) => section.classList.toggle('hidden', section.id !== `mview-${view}`));
  if (view === 'overview') loadOverview();
  if (view === 'maintenance') loadMaintenance();
  if (view === 'calls') loadCalls();
  if (view === 'agents') loadAgents();
  if (view === 'settings') loadSettings();
  if (view === 'service') loadService();
}

$('search-btn').addEventListener('click', runSearch);
$('search-input').addEventListener('keydown', (event) => { if (event.key === 'Enter') runSearch(); });
$('chip-relay').addEventListener('click', () => {
  $('search-input').value = '';
  $('f-kind').value = 'relay';
  runSearch();
});
// 过滤器变更即重查：下拉选择/状态切换立即生效，项目文本防抖 300ms 合并连续输入
for (const id of ['f-kind', 'f-scope', 'f-trust', 'f-status']) $(id).addEventListener('change', runSearch);
let projectDebounce = null;
$('f-project').addEventListener('input', () => {
  clearTimeout(projectDebounce);
  projectDebounce = setTimeout(runSearch, 300);
});
$('f-project').addEventListener('change', () => {
  clearTimeout(projectDebounce);
  runSearch();
});
$('set-provider').addEventListener('change', toggleProviderFields);
$('embed-check').addEventListener('click', checkEmbedding);
$('settings-save').addEventListener('click', saveSettings);
$('backup-btn').addEventListener('click', doBackup);
$('export-btn').addEventListener('click', doExport);
$('svc-restart').addEventListener('click', restartService);
$('svc-refresh').addEventListener('click', loadService);
$('ag-refresh').addEventListener('click', loadAgents);
// M37 候选处置：放行（含 trust 选择）；拒绝是破坏性操作（归档），二次确认；
// 手动采集按钮防重入（LLM 轮可能耗时数秒）。
$('candidates-release').addEventListener('click', async () => {
  const ids = selectedCandidateIds();
  if (ids.length === 0) return;
  const trust = $('candidates-trust').value || 'reported';
  const result = await call('/api/memory/candidates/release', { method: 'POST', body: { ids, trust } });
  if (result.json?.ok) loadMaintenance();
});
$('candidates-reject').addEventListener('click', async () => {
  const ids = selectedCandidateIds();
  if (ids.length === 0) return;
  if (!confirm(`拒绝所选 ${ids.length} 条候选？（归档，可恢复；同文不会再次自动沉淀）`)) return;
  const result = await call('/api/memory/candidates/reject', { method: 'POST', body: { ids } });
  if (result.json?.ok) loadMaintenance();
});
$('candidates-collect').addEventListener('click', async () => {
  const btn = $('candidates-collect');
  if (btn.disabled) return;
  btn.disabled = true;
  $('collect-status').textContent = '采集中…（本地 Ollama 判断，可能需要数秒）';
  const result = await call('/api/memory/collect/run', { method: 'POST', body: {} });
  btn.disabled = false;
  if (!result.json?.ok) $('collect-status').textContent = `采集失败：${result.json?.error ?? result.error ?? ''}`;
  await loadMaintenance();
});
$('agents-list').addEventListener('click', (event) => {
  const btn = event.target.closest('[data-act]');
  if (!btn) return;
  const card = btn.closest('.agent-target');
  if (!card) return;
  if (btn.dataset.act === 'remove') {
    const file = card.querySelector('.target-file')?.textContent ?? '';
    const name = AGENT_TARGET_NAMES[card.dataset.target] ?? card.dataset.target;
    if (!confirm(`从 ${file} 移除记忆中心的${name}配置？（只删除 lens 写入的块；写入过的文件此前都有自动备份）`)) return;
  }
  agentApply(card, btn.dataset.act);
});
$('import-file').addEventListener('change', (event) => {
  const file = event.target.files?.[0];
  if (file) doImport(file);
});
document.querySelectorAll('#sidebar [data-view]').forEach((item) => item.addEventListener('click', () => switchView(item.dataset.view)));

if (onServerFrame) {
  onServerFrame((frame) => {
    if (frame?.event !== 'memory-changed') return;
    conn(true, 'serve 已连接');
    if (state.view === 'search') { loadProjectOptions(); runSearch(); }
    else if (state.view === 'overview') loadOverview();
    else if (state.view === 'maintenance') loadMaintenance();
    else if (state.view === 'calls') loadCalls();
    else if (state.view === 'service') loadService();
  });
}

// 开场：浏览优先——空查询走 list 展示最新记忆与接力棒，输入关键词才切混合检索
loadProjectOptions();
runSearch();
