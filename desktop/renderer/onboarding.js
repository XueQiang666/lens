// First-install guide window. Writes nothing itself: preferences travel in one
// onboarding-finish payload to the main process, collector toggles use the same
// loopback bridge as the dashboard, and every probe degrades to a retryable
// message so a slow serve startup never leaves the window stuck.

const STEPS = ['welcome', 'collectors', 'import', 'settings', 'done'];
const STEP_LABEL = {
  welcome: '开始配置',
  collectors: '下一步',
  import: '继续（后台导入）',
  settings: '下一步',
  done: '进入主界面',
};
const NO_LOGS_RE = /no log files found/i;
const IMPORT_POLL_MS = 800;
const COLLECTOR_RETRY_MS = 1200;

const $ = (id) => document.getElementById(id);

const state = {
  step: 0,
  settings: null,
  snapshot: null,
  collectorsError: false,
  colPending: new Set(),
  importDone: false,
  importError: false,
  importTimer: null,
  importBusy: false,
  collectorTimer: null,
  finishing: false,
};

const fmtInt = (value) => new Intl.NumberFormat('en-US').format(Number(value) || 0);
const fmtBytes = (value) => {
  let n = Number(value) || 0;
  if (n < 1024) return `${fmtInt(n)} B`;
  const units = ['KB', 'MB', 'GB'];
  let index = -1;
  do {
    n /= 1024;
    index += 1;
  } while (n >= 1024 && index < units.length - 1);
  return `${n.toFixed(n >= 100 ? 0 : 1)} ${units[index]}`;
};
const sourceLabel = (id, snapshot = state.snapshot) => {
  const found = (snapshot?.collectors ?? []).find((c) => c.id === id);
  return found?.label || id;
};

function setNote(text = '', error = false) {
  const el = $('ob-foot-note');
  el.textContent = text;
  el.classList.toggle('error', Boolean(error));
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function setPill(pillId, dotId, statusId, kind, text) {
  const pill = $(pillId);
  pill.classList.toggle('ready', kind === 'ready');
  pill.classList.toggle('error', kind === 'error');
  $(statusId).textContent = text;
}

function enabledCollectors(snapshot = state.snapshot) {
  return (snapshot?.collectors ?? []).filter((c) => c.enabled === true);
}

function updateCollectorSummary() {
  const snapshot = state.snapshot;
  $('ob-enabled-count').textContent = String(enabledCollectors(snapshot).length);
  if (!snapshot) return;
  const total = Number(snapshot.summary?.total ?? (snapshot.collectors ?? []).length);
  $('ob-collectors-note').textContent = `共 ${total} 个可用来源；停用只影响后续轮询，已入库数据与游标会保留。`;
}

function renderCollectors() {
  const host = $('ob-collectors');
  updateCollectorSummary();
  if (!state.snapshot) {
    host.replaceChildren();
    const loading = el('div', 'ob-loading');
    loading.append(el('span', 'ob-spinner'), document.createTextNode(
      state.collectorsError ? '本机采集服务尚未就绪，正在自动重试…' : '正在读取来源列表…',
    ));
    host.append(loading);
    return;
  }
  const list = state.snapshot.collectors ?? [];
  host.replaceChildren();
  for (const c of list) {
    const row = el('div', `ob-source${c.enabled ? ' on' : ''}`);
    const main = el('div', 'ob-source-main');
    const name = el('div', 'ob-source-name');
    name.append(el('span', 'ob-source-label', c.label || c.id), el('span', 'ob-source-id', c.id));
    main.append(name, el('div', 'ob-source-path', c.path || '未配置本机路径'));

    const pause = state.colPending.has(c.id);
    const input = el('input', 'ob-switch');
    input.type = 'checkbox';
    input.setAttribute('role', 'switch');
    input.checked = c.enabled === true;
    input.disabled = pause;
    input.dataset.source = c.id;
    input.setAttribute('aria-label', `启用 ${c.label || c.id} 采集器`);
    input.addEventListener('change', () => { void toggleSource(c, input); });

    let stateText = '';
    let stateClass = 'ob-source-state';
    const requests = Number(c.requests) || 0;
    if (c.status === 'partial' || c.status === 'error') {
      stateText = c.lastError ? '需要处理' : '部分可用';
      stateClass += ' partial';
    } else if (requests > 0) {
      stateText = `${fmtInt(requests)} 条`;
      stateClass += ' ok';
    } else if (c.status === 'ok') {
      stateText = '已就绪';
      stateClass += ' ok';
    }
    row.append(main, el('span', stateClass, stateText), input);
    host.append(row);
  }
  if (!list.length) host.append(el('div', 'ob-loading', '没有注册任何采集来源。'));
}

async function toggleSource(collector, input) {
  const next = input.checked;
  state.colPending.add(collector.id);
  input.disabled = true;
  setNote('');
  try {
    const res = await window.lens.api('/api/collectors', { method: 'POST', body: { source: collector.id, enabled: next } });
    if (!res?.ok) throw new Error(res?.json?.error ?? res?.error ?? `HTTP ${res?.status ?? 0}`);
    if (Array.isArray(res.json?.collectors)) {
      state.snapshot = { ...state.snapshot, ...res.json };
      state.collectorsError = false;
      setPill('ob-serve-pill', 'ob-serve-dot', 'ob-serve-status', 'ready', '本机采集服务运行中');
    }
  } catch (error) {
    input.checked = !next;
    setNote(`切换 ${collector.label || collector.id} 失败：${String(error?.message ?? error)}`, true);
  } finally {
    state.colPending.delete(collector.id);
    renderCollectors();
  }
}

async function fetchCollectors() {
  const res = await window.lens.api('/api/collectors').catch(() => null);
  if (res?.ok && Array.isArray(res.json?.collectors)) {
    state.snapshot = res.json;
    state.collectorsError = false;
    return true;
  }
  state.collectorsError = true;
  return false;
}

async function ensureCollectorsLoaded() {
  if (state.collectorTimer) return;
  const ok = await fetchCollectors();
  if (STEPS[state.step] !== 'collectors') {
    if (ok) updateCollectorSummary();
    return;
  }
  setPill(
    'ob-serve-pill', 'ob-serve-dot', 'ob-serve-status',
    ok ? 'ready' : 'error',
    ok ? '本机采集服务运行中' : '本机服务尚未就绪，自动重试中',
  );
  renderCollectors();
  if (!ok) state.collectorTimer = setTimeout(() => { state.collectorTimer = null; void ensureCollectorsLoaded(); }, COLLECTOR_RETRY_MS);
}

function stopImportPoll() {
  if (state.importTimer !== null) {
    clearInterval(state.importTimer);
    state.importTimer = null;
  }
}

function importProgress(snapshot) {
  const summary = snapshot?.summary ?? {};
  const collector = summary.collector ?? null;
  const progress = collector?.progress ?? null;
  const enabled = enabledCollectors(snapshot);
  const ticking = collector?.ticking === true;
  const ticks = Number(collector?.ticks) || 0;
  const done = enabled.length === 0 || (ticks > 0 && !ticking);
  return { summary, collector, progress, enabled, ticking, ticks, done };
}

function importStatusOf(collector, progress, ticking) {
  const completed = progress?.completed ?? [];
  const run = completed.find((item) => item.id === collector.id);
  if (run) {
    if (!run.error) return { status: 'done', text: run.rowsNew ? `已导入 ${fmtInt(run.rowsNew)} 条` : '已处理' };
    return { status: NO_LOGS_RE.test(String(run.error)) ? 'empty' : 'partial', text: NO_LOGS_RE.test(String(run.error)) ? '未检测到日志' : '失败' };
  }
  if (ticking && progress?.currentSource === collector.id) return { status: 'active', text: '读取中…' };
  if (!ticking && collector.lastRun) {
    const rows = Number(collector.lastRun.rowsNew) || 0;
    if (collector.lastRun.error) {
      return { status: NO_LOGS_RE.test(String(collector.lastRun.error)) ? 'empty' : 'partial', text: NO_LOGS_RE.test(String(collector.lastRun.error)) ? '未检测到日志' : '失败' };
    }
    return { status: 'done', text: rows ? `已导入 ${fmtInt(rows)} 条` : '已处理' };
  }
  if (!ticking && collector.status === 'ok') return { status: 'done', text: '已处理' };
  if (!ticking && collector.status === 'empty') return { status: 'empty', text: '未检测到日志' };
  return { status: 'pending', text: '等待' };
}

function renderImport(snapshot, failed) {
  const pillState = failed ? 'error' : 'ready';
  setPill(
    'ob-import-pill', 'ob-import-dot', 'ob-import-state', pillState,
    failed ? '等待本机服务响应…' : (snapshot?.summary?.collector?.ticking ? '正在采集' : '采集服务运行中'),
  );
  if (!snapshot) return;
  const { summary, progress, enabled, ticking, ticks, done } = importProgress(snapshot);
  if (done && !state.importDone) state.importDone = true;

  const total = Math.max(Number(progress?.sourcesTotal ?? 0) || 0, enabled.length);
  const processed = done && !progress ? total : Math.min(Number(progress?.sourcesDone ?? 0) || 0, total || 0);
  const rows = Number(progress?.rowsNew ?? summary.requests) || 0;
  const bytes = Number(progress?.bytesRead) || 0;
  const pct = total > 0 ? Math.round((processed / total) * 100) : (done ? 100 : 0);

  $('ob-import-count').textContent = done
    ? (enabled.length === 0 ? '没有已启用的采集来源' : '首轮导入完成')
    : (progress ? `已处理 ${processed} / ${total} 个来源` : '等待首轮采集开始…');
  $('ob-import-sub').textContent = done
    ? `已入库 ${fmtInt(rows)} 条 · 共 ${fmtInt(enabled.length)} 个来源`
    : `已入库 ${fmtInt(rows)} 条${progress ? ` · 已读 ${fmtBytes(bytes)}` : ''}`;
  $('ob-import-meta').textContent = `采集轮次 ${fmtInt(ticks)}${ticking ? ' · 进行中' : ''}`;
  $('ob-import-fill').style.width = `${pct}%`;
  const bar = $('ob-import-bar');
  bar.setAttribute('aria-valuenow', String(pct));
  bar.setAttribute('aria-valuetext', `已处理 ${processed} / ${total} 个来源`);
  $('ob-import-current').textContent = done
    ? (enabled.length === 0 ? '可在完成引导后从主界面「采集器」启用来源' : '全部已启用来源处理完毕，后续由后台采集器持续增量更新')
    : (progress?.currentSource ? `正在读取 ${sourceLabel(progress.currentSource, snapshot)}…` : (ticking ? '正在扫描来源…' : '等待首轮采集开始…'));

  const list = $('ob-import-list');
  list.replaceChildren();
  for (const c of enabled) {
    const { status, text } = importStatusOf(c, progress, ticking);
    const chip = el('div', `ob-prog-chip ${status}`);
    chip.append(el('span', 'ob-prog-dot'), el('span', 'ob-prog-name', c.label || c.id), el('span', 'ob-prog-val', text));
    list.append(chip);
  }

  const banner = $('ob-import-result');
  if (done) {
    banner.hidden = false;
    banner.replaceChildren();
    if (enabled.length === 0) {
      banner.append('没有启用的采集来源。你仍然可以进入主界面，在「采集器」页随时启用。');
    } else {
      const withData = enabled.filter((c) => Number(c.requests) > 0 || Number(c.activitySessions) > 0 || Number(c.totalTokens) > 0).length;
      const partial = enabled.filter((c) => c.status === 'partial' || c.status === 'error').length;
      const strong = el('b', '', `首轮导入完成：已入库 ${fmtInt(rows)} 条请求`);
      banner.append(strong, document.createTextNode(
        `，${fmtInt(withData)} 个来源有数据${partial ? `，${fmtInt(partial)} 个来源需要处理（可稍后在采集器页查看）` : ''}。`,
      ));
    }
  } else {
    banner.hidden = true;
  }
  updateNextLabel();
}

async function pollImport() {
  if (state.importBusy) return;
  if (STEPS[state.step] !== 'import') {
    stopImportPoll();
    return;
  }
  state.importBusy = true;
  try {
    const res = await window.lens.api('/api/collectors').catch(() => null);
    if (STEPS[state.step] !== 'import') return;
    if (res?.ok && Array.isArray(res.json?.collectors)) {
      state.snapshot = res.json;
      state.importError = false;
      renderImport(res.json, false);
      if (importProgress(res.json).done) stopImportPoll();
    } else {
      state.importError = true;
      renderImport(state.snapshot, true);
    }
  } finally {
    state.importBusy = false;
  }
}

function startImportPoll() {
  setNote('');
  if (!state.importTimer) state.importTimer = setInterval(() => { void pollImport(); }, IMPORT_POLL_MS);
  void pollImport();
}

function renderDone() {
  const snapshot = state.snapshot;
  const enabled = enabledCollectors(snapshot);
  const summary = snapshot?.summary ?? {};
  const rows = Number(summary.requests ?? enabled.reduce((sum, c) => sum + (Number(c.requests) || 0), 0)) || 0;
  const hasSnapshot = Boolean(snapshot);
  $('ob-done-sources').textContent = hasSnapshot ? `${fmtInt(enabled.length)} 个` : '—';
  $('ob-done-sources-sub').textContent = hasSnapshot
    ? (enabled.length ? enabled.map((c) => c.label || c.id).slice(0, 3).join(' · ') + (enabled.length > 3 ? ` 等 ${enabled.length} 个` : '') : '未启用来源，可稍后开启')
    : '后台读取中';
  $('ob-done-rows').textContent = hasSnapshot ? fmtInt(rows) : '—';
  $('ob-done-rows-sub').textContent = state.importDone
    ? '已入库请求数'
    : (hasSnapshot ? '后台导入中，完成后可在主界面查看' : '正在后台导入');
  const prefs = [
    `开机自启 ${ $('ob-autostart').checked ? '开' : '关' }`,
    `启动主界面 ${ $('ob-open-main').checked ? '开' : '关' }`,
    `更新检查 ${ $('ob-update-check').checked ? '开' : '关' }`,
  ];
  $('ob-done-prefs').textContent = prefs.join(' · ');
}

function prefsPayload() {
  return {
    autostart: $('ob-autostart').checked === true,
    openMainOnStart: $('ob-open-main').checked === true,
    updateCheck: $('ob-update-check').checked === true,
  };
}

function finish() {
  if (state.finishing) return;
  state.finishing = true;
  stopImportPoll();
  if (state.collectorTimer) {
    clearTimeout(state.collectorTimer);
    state.collectorTimer = null;
  }
  try {
    void window.lens.finishOnboarding(prefsPayload());
  } catch (error) {
    state.finishing = false;
    setNote(`无法完成引导：${String(error?.message ?? error)}`, true);
  }
}

function updateNextLabel() {
  const step = STEPS[state.step];
  const next = $('ob-next');
  if (step === 'import') {
    const snapshot = state.snapshot;
    const done = state.importDone || !snapshot || importProgress(snapshot).done;
    next.textContent = done ? '下一步' : STEP_LABEL.import;
  } else {
    next.textContent = STEP_LABEL[step] || '下一步';
  }
  next.disabled = state.finishing;
}

function renderStep() {
  const step = STEPS[state.step];
  for (const section of document.querySelectorAll('.ob-panel')) {
    section.hidden = section.dataset.step !== step;
  }
  for (const item of document.querySelectorAll('#ob-stepper li')) {
    const index = STEPS.indexOf(item.dataset.step);
    item.classList.toggle('active', index === state.step);
    item.classList.toggle('done', index < state.step);
    if (index === state.step) item.setAttribute('aria-current', 'step');
    else item.removeAttribute('aria-current');
  }
  $('ob-progress-fill').style.width = `${Math.round(((state.step + 1) / STEPS.length) * 100)}%`;
  $('ob-back').disabled = state.step === 0 || state.finishing;
  $('ob-body').scrollTop = 0;
  if (step !== 'import') stopImportPoll();
  if (step === 'collectors') {
    renderCollectors();
    void ensureCollectorsLoaded();
  }
  if (step === 'import') startImportPoll();
  if (step === 'done') renderDone();
  updateNextLabel();
}

function goTo(index) {
  const next = Math.max(0, Math.min(STEPS.length - 1, index));
  if (next === state.step) {
    renderStep();
    return;
  }
  if (STEPS[state.step] === 'import' && STEPS[next] === 'collectors') {
    // Going back to change sources starts a fresh progress pass on return.
    state.importDone = false;
    state.importError = false;
  }
  state.step = next;
  setNote('');
  renderStep();
}

function wire() {
  $('ob-back').addEventListener('click', () => goTo(state.step - 1));
  $('ob-next').addEventListener('click', () => {
    if (state.step >= STEPS.length - 1) {
      finish();
      return;
    }
    goTo(state.step + 1);
  });
  $('ob-skip').addEventListener('click', () => finish());
  for (const item of document.querySelectorAll('#ob-stepper li')) {
    item.addEventListener('click', () => {
      const index = STEPS.indexOf(item.dataset.step);
      if (index >= 0 && index < state.step) goTo(index);
    });
  }
  for (const id of ['ob-autostart', 'ob-open-main', 'ob-update-check']) {
    $(id).addEventListener('change', () => {
      if (STEPS[state.step] === 'done') renderDone();
      setNote('');
    });
  }
}

async function init() {
  wire();
  try {
    const [settings, status] = await Promise.all([
      window.lens.getSettings(),
      window.lens.onboardingStatus().catch(() => null),
    ]);
    state.settings = settings ?? {};
    if (status?.port) $('ob-port').textContent = String(status.port);
    $('ob-autostart').checked = state.settings.autostart === true;
    // A fresh install defaults to revealing the main window on completion so
    // the guided setup never ends on an empty desktop with only a tray icon.
    $('ob-open-main').checked = state.settings.onboardingDone !== true || state.settings.openMainOnStart === true;
    $('ob-update-check').checked = state.settings.updateCheck === true;
  } catch (error) {
    setNote(`无法读取桌面设置：${String(error?.message ?? error)}`, true);
  }
  renderStep();
}

void init();
