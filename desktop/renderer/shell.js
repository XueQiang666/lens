// 共享壳（侧边栏公共区域）：品牌 + 主题由这里统一渲染，页面 HTML 只保留
// 自己的菜单项与脚注。同步加载：紧跟在 </aside> 之后引入，保证页面脚本运行时
// 壳已就位。
(function () {
  'use strict';
  const current = { label: '用量分析' };
  const themes = [
    { id: 'void', label: '深空', sw1: '#6fd6ff', sw2: '#b18cff' },
    { id: 'abyss', label: '深海', sw1: '#57e6d3', sw2: '#8da2ff' },
    { id: 'ember', label: '熔岩', sw1: '#ff9a76', sw2: '#d98cff' },
    { id: 'blueprint', label: '蓝图', sw1: '#1f6feb', sw2: '#6d4aff' },
  ];
  const sidebar = document.getElementById('sidebar');
  if (!sidebar) return;

  const brand = document.createElement('div');
  brand.className = 'brand';
  // 品牌环 + M：环缓慢旋转，M 保持静止；渐变由主题 token 驱动。
  brand.innerHTML = [
    '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true">',
    '<defs><linearGradient id="brand-spectrum" x1="0" y1="0" x2="24" y2="24">',
    '<stop class="brand-stop-a" offset="0"/><stop class="brand-stop-b" offset=".4"/>',
    '<stop class="brand-stop-c" offset=".7"/><stop class="brand-stop-d" offset="1"/>',
    '</linearGradient></defs>',
    '<circle class="brand-ring" cx="12" cy="12" r="10" stroke="url(#brand-spectrum)" stroke-width="1.5" stroke-linecap="round" stroke-dasharray="37 16"/>',
    '<path d="M7.6 15.6V8.4l4.4 3.4 4.4-3.4v7.2" stroke="url(#brand-spectrum)" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>',
    '</svg>',
    '<span class="brand-name-wrap"><span class="brand-name">lens</span>',
    `<span class="brand-sub">${current.label}</span></span>`,
  ].join('');

  const themeLabel = document.createElement('div');
  themeLabel.className = 'theme-label';
  themeLabel.textContent = '主题 THEME';
  const themeSwitch = document.createElement('div');
  themeSwitch.id = 'theme-switch';
  themeSwitch.setAttribute('role', 'group');
  themeSwitch.setAttribute('aria-label', '配色主题');
  for (const entry of themes) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'theme-btn';
    btn.dataset.theme = entry.id;
    btn.title = entry.label;
    const swatch = document.createElement('span');
    swatch.className = 'swatch';
    swatch.style.setProperty('--sw1', entry.sw1);
    swatch.style.setProperty('--sw2', entry.sw2);
    const name = document.createElement('span');
    name.className = 't-name';
    name.textContent = entry.label;
    btn.append(swatch, name);
    btn.addEventListener('click', () => applyTheme(entry.id, true));
    themeSwitch.appendChild(btn);
  }

  function applyTheme(id, notify) {
    const theme = themes.find((entry) => entry.id === id) ? id : 'void';
    document.body.setAttribute('data-theme', theme);
    for (const btn of themeSwitch.children) {
      const on = btn.dataset.theme === theme;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    if (!notify) return;
    try { localStorage.setItem('lens-theme', theme); } catch { /* 无存储时忽略 */ }
    window.dispatchEvent(new CustomEvent('lens:theme', { detail: { theme } }));
  }

  let savedTheme = 'void';
  try { savedTheme = localStorage.getItem('lens-theme') || 'void'; } catch { /* 无存储时忽略 */ }
  applyTheme(savedTheme, false);
  window.lensTheme = {
    get: () => document.body.getAttribute('data-theme') || 'void',
    set: (id) => applyTheme(id, true),
  };

  sidebar.prepend(brand);
  brand.insertAdjacentElement('afterend', themeSwitch);
  themeSwitch.insertAdjacentElement('beforebegin', themeLabel);
})();
