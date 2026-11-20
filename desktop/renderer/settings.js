const $ = (id) => document.getElementById(id);

let updateState = { updateCheck: false, updateCheckUrl: '' };

function renderUpdateState() {
  $('update-check').checked = updateState.updateCheck === true;
  $('update-url').value = updateState.updateCheckUrl ?? '';
  $('update-url').disabled = updateState.updateCheck !== true;
  $('check-update').disabled = updateState.updateCheck !== true || !updateState.updateCheckUrl;
}

function setUpdateResult(text) {
  $('update-result').textContent = text;
}

async function loadAbout() {
  const info = await window.lens.getAppInfo();
  $('app-version').textContent = info.version ?? '—';
  $('app-commit').textContent = info.commit ?? '—';
  $('app-built').textContent = info.builtAt
    ? new Date(info.builtAt).toLocaleString()
    : (info.source === 'dev' ? '开发态（未打包）' : '—');
  $('app-runtime').textContent = [
    info.packaged ? '安装版' : '开发态',
    info.electron ? `Electron ${info.electron}` : null,
    info.node ? `Node ${info.node}` : null,
  ].filter(Boolean).join(' · ');

  // Snapshot comes over the same loopback bridge as every other read.
  const snap = await window.lens.api('/snapshot');
  const json = snap?.json ?? null;
  const through = json?.dataThrough ? String(json.dataThrough).replace('T', ' ').slice(0, 19) : '—';
  $('app-snapshot').textContent = json
    ? `数据截至 ${through} UTC · schema v${json.schemaVersion ?? '—'}`
    : 'serve 未连接，暂无快照';
}

async function main() {
  const settings = await window.lens.getSettings();
  $('autostart').checked = settings.autostart === true;
  $('clickthrough').checked = settings.clickThrough === true;
  $('port').textContent = await window.lens.getPort();

  // Collector restart lives in the main process (it verifies the listener is
  // `cli.mjs serve` before stopping it); this window only reports the outcome.
  $('restart-serve').addEventListener('click', async () => {
    const btn = $('restart-serve');
    const note = $('restart-note');
    if (!window.lens?.restartServe) {
      note.textContent = '当前版本不支持重启服务';
      return;
    }
    btn.disabled = true;
    note.textContent = '重启中，最多 20 秒…';
    try {
      const result = await window.lens.restartServe();
      if (result?.ok) {
        note.textContent = result.started ? '已启动' : '已重启';
        if (result.pid) note.textContent += ' · PID ' + String(result.pid);
        await loadAbout();
      } else {
        note.textContent = '失败：' + String(result?.error ?? '未知错误');
      }
    } finally {
      btn.disabled = false;
    }
  });

  $('autostart').addEventListener('change', async (event) => {
    const applied = await window.lens.setAutostart(event.target.checked);
    $('autostart').checked = applied;
  });
  $('clickthrough').addEventListener('change', async () => {
    const applied = await window.lens.toggleClickThrough();
    $('clickthrough').checked = applied;
  });

  await loadAbout();

  updateState = await window.lens.getUpdateSettings();
  renderUpdateState();
  if (updateState.updateCheck !== true) setUpdateResult('未开启：不发起网络请求');

  $('update-check').addEventListener('change', async (event) => {
    const result = await window.lens.setUpdateSettings({ updateCheck: event.target.checked });
    if (!result?.ok) {
      event.target.checked = updateState.updateCheck === true;
      setUpdateResult(result?.error ?? '保存失败');
      return;
    }
    updateState = { updateCheck: result.updateCheck, updateCheckUrl: result.updateCheckUrl };
    renderUpdateState();
    setUpdateResult(result.updateCheck ? '已开启：仅在点击“立即检查”时联网' : '已关闭：不发起网络请求');
  });

  $('update-url').addEventListener('change', async (event) => {
    const result = await window.lens.setUpdateSettings({ updateCheckUrl: event.target.value });
    if (!result?.ok) {
      event.target.value = updateState.updateCheckUrl ?? '';
      setUpdateResult(result?.error ?? '地址无效');
      return;
    }
    updateState = { updateCheck: result.updateCheck, updateCheckUrl: result.updateCheckUrl };
    renderUpdateState();
    setUpdateResult(result.updateCheckUrl ? '更新源已保存' : '更新源为空');
  });

  $('check-update').addEventListener('click', async () => {
    setUpdateResult('检查中…');
    $('check-update').disabled = true;
    try {
      const result = await window.lens.checkUpdate();
      if (result?.status === 'update') setUpdateResult(`发现新版本 ${result.latest}（当前 ${result.current}）`);
      else if (result?.status === 'current') setUpdateResult(`已是最新（${result.latest}）`);
      else if (result?.status === 'disabled') setUpdateResult('更新检查未开启');
      else setUpdateResult(`检查失败：${result?.error ?? '未知错误'}`);
    } finally {
      renderUpdateState();
    }
  });
}

main();
