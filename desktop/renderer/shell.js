// 共享壳（两域侧边栏公共区域）：品牌 + 域切换由这里统一渲染，页面 HTML 只保留
// 自己的菜单项与脚注。body[data-domain] 决定当前域（活动 tab 高亮、副标题、
// 配色 token 由 shell.css 按 data-domain 切换）。同步加载：紧跟在 </aside> 之后
// 引入，保证页面脚本运行时壳已就位。
(function () {
  'use strict';
  const domain = document.body.getAttribute('data-domain') === 'memory' ? 'memory' : 'usage';
  const domains = [
    { id: 'usage', href: 'dashboard.html', label: '用量分析' },
    { id: 'memory', href: 'memory.html', label: '记忆中心' },
  ];
  const themes = [
    { id: 'void', label: '深空', sw1: '#6fd6ff', sw2: '#b18cff' },
    { id: 'abyss', label: '深海', sw1: '#57e6d3', sw2: '#8da2ff' },
    { id: 'ember', label: '熔岩', sw1: '#ff9a76', sw2: '#d98cff' },
    { id: 'blueprint', label: '蓝图', sw1: '#1f6feb', sw2: '#6d4aff' },
  ];
  const current = domains.find((entry) => entry.id === domain) ?? domains[0];
  const sidebar = document.getElementById('sidebar');
  if (!sidebar) return;

  const brand = document.createElement('div');
  brand.className = 'brand';
  // 品牌环 + M：环缓慢旋转，M 保持静止；渐变由主题 token 驱动，两域各自换色。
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

  const switchNav = document.createElement('nav');
  switchNav.id = 'domain-switch';
  switchNav.setAttribute('aria-label', '域切换');
  for (const entry of domains) {
    const link = document.createElement('a');
    link.className = 'domain-link' + (entry.id === domain ? ' active' : '');
    link.href = entry.href;
    link.textContent = entry.label;
    switchNav.appendChild(link);
  }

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

  sidebar.prepend(brand, switchNav);
  switchNav.insertAdjacentElement('afterend', themeSwitch);
  themeSwitch.insertAdjacentElement('beforebegin', themeLabel);
})();
