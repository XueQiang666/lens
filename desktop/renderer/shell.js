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
  const current = domains.find((entry) => entry.id === domain) ?? domains[0];
  const sidebar = document.getElementById('sidebar');
  if (!sidebar) return;

  const brand = document.createElement('div');
  brand.className = 'brand';
  // 单一品牌标（渐变 M）+ 按域副标题；渐变 defs 内联自包含，不依赖页面里的
  // 任何渐变 id（dashboard 的 #spec 归图表用）。
  brand.innerHTML = [
    '<svg viewBox="0 0 24 24" fill="none" stroke="url(#brand-spectrum)" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">',
    '<defs><linearGradient id="brand-spectrum" x1="0" y1="0" x2="24" y2="24">',
    '<stop offset="0" stop-color="#b18cff"/><stop offset=".4" stop-color="#6fd6ff"/>',
    '<stop offset=".7" stop-color="#63d3a6"/><stop offset="1" stop-color="#ffd97a"/>',
    '</linearGradient></defs>',
    '<rect x="3" y="3" width="18" height="18" rx="4"/>',
    '<path d="M7 15.5V8.5l5 4 5-4v7"/>',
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

  sidebar.prepend(brand, switchNav);
})();
