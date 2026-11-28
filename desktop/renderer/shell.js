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
    { id: 'sugar', label: '星糖', sw1: '#e94f86', sw2: '#2f8f76' },
    { id: 'forest', label: '森语', sw1: '#a8c878', sw2: '#56b486' },
  ];
  const animations = [
    { id: 'prism', label: '棱镜扫描' },
    { id: 'orbit', label: '双轨环绕' },
    { id: 'aperture', label: '光圈呼吸' },
  ];
  const sidebar = document.getElementById('sidebar');
  if (!sidebar) return;

  const brand = document.createElement('div');
  brand.className = 'brand';
  brand.dataset.brandAnimation = 'prism';
  brand.innerHTML = [
    '<svg viewBox="0 0 48 48" fill="none" aria-hidden="true">',
    '<defs>',
    '<linearGradient id="brand-spectrum" x1="5" y1="5" x2="43" y2="43" gradientUnits="userSpaceOnUse">',
    '<stop class="brand-stop-a" offset="0"/><stop class="brand-stop-b" offset=".38"/>',
    '<stop class="brand-stop-c" offset=".68"/><stop class="brand-stop-d" offset="1"/>',
    '</linearGradient>',
    '<radialGradient id="brand-glass" cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(20 19) rotate(48) scale(12)">',
    '<stop class="brand-core-fill" offset="0"/><stop class="brand-stop-b" offset=".58" stop-opacity=".08"/><stop class="brand-core-edge" offset="1"/>',
    '</radialGradient>',
    '<linearGradient id="brand-scan" x1="24" y1="24" x2="24" y2="5" gradientUnits="userSpaceOnUse">',
    '<stop class="brand-stop-b" offset="0" stop-opacity=".02"/><stop class="brand-stop-b" offset="1" stop-opacity=".34"/>',
    '</linearGradient>',
    '</defs>',
    '<circle class="brand-halo" cx="24" cy="24" r="22" fill="none" stroke="url(#brand-spectrum)" stroke-width=".55" opacity=".18"/>',
    '<circle class="brand-ticks" cx="24" cy="24" r="19.4" fill="none" stroke="url(#brand-spectrum)" stroke-width=".45" opacity=".28" stroke-dasharray="1 3"/>',
    '<circle class="brand-core-pulse" cx="24" cy="24" r="8.2" fill="url(#brand-glass)" stroke="url(#brand-spectrum)" stroke-width=".8"/>',
    '<circle cx="24" cy="24" r="2.1" fill="url(#brand-spectrum)" opacity=".92"/>',
    '<circle class="brand-glint" cx="21.1" cy="20.6" r="1.25" fill="#fff" opacity=".6"/>',
    '<g class="brand-mode brand-mode-prism">',
    '<g class="brand-rotor brand-rotor-outer"><circle cx="24" cy="24" r="18" stroke="url(#brand-spectrum)" stroke-width="1.15" stroke-linecap="round" stroke-dasharray="29 12 4 12"/><circle cx="24" cy="6" r="1.35" fill="url(#brand-spectrum)"/><path d="M24 3.4v2.2M44.6 24h-2.2M24 44.6v-2.2M3.4 24h2.2" stroke="url(#brand-spectrum)" stroke-width=".8" opacity=".72"/></g>',
    '<g class="brand-rotor brand-rotor-inner"><circle cx="24" cy="24" r="13.2" stroke="url(#brand-spectrum)" stroke-width=".75" stroke-linecap="round" stroke-dasharray="16 6 2 6" opacity=".88"/><circle cx="24" cy="10.8" r=".85" fill="url(#brand-spectrum)"/></g>',
    '<g class="brand-scanner"><path d="M24 24 24 6.2A17.8 17.8 0 0 1 36.6 13.1Z" fill="url(#brand-scan)"/><line x1="24" y1="24" x2="24" y2="7" stroke="url(#brand-spectrum)" stroke-width=".65" opacity=".75"/></g>',
    '</g>',
    '<g class="brand-mode brand-mode-orbit">',
    '<g class="brand-orbit brand-orbit-a"><ellipse cx="24" cy="24" rx="19" ry="12.5" transform="rotate(38 24 24)" stroke="url(#brand-spectrum)" stroke-width="1.05" stroke-dasharray="24 9 4 10"/><circle cx="40.2" cy="12.2" r="1.45" fill="url(#brand-spectrum)"/></g>',
    '<g class="brand-orbit brand-orbit-b"><ellipse cx="24" cy="24" rx="17" ry="10.2" transform="rotate(-42 24 24)" stroke="url(#brand-spectrum)" stroke-width=".8" stroke-dasharray="16 8 3 9" opacity=".78"/><circle cx="8.7" cy="34.7" r="1.1" fill="url(#brand-spectrum)"/></g>',
    '</g>',
    '<g class="brand-mode brand-mode-aperture">',
    '<g class="brand-rotor brand-rotor-outer"><circle cx="24" cy="24" r="18" stroke="url(#brand-spectrum)" stroke-width="1" stroke-dasharray="22 7 3 7"/><path d="M24 4.8v3.2M43.2 24h-3.2M24 43.2V40M4.8 24h3.2" stroke="url(#brand-spectrum)" stroke-width="1.1"/></g>',
    '<g class="brand-aperture"><path d="M24 14.5 31.7 18.1 31.7 25.5 24 29.1 16.3 25.5 16.3 18.1Z" fill="url(#brand-glass)" stroke="url(#brand-spectrum)" stroke-width=".85"/><path d="M24 14.5v5.2l7.7 3.6M31.7 25.5 24 22.3v6.8M24 29.1l-7.7-3.6M16.3 18.1 24 21.7" stroke="url(#brand-spectrum)" stroke-width=".55" opacity=".7"/></g>',
    '</g>',
    '</svg>',
    '<span class="brand-name-wrap"><span class="brand-name">lens</span>',
    `<span class="brand-sub">${current.label}</span></span>`,
  ].join('');

  const themeLauncher = document.createElement('button');
  themeLauncher.type = 'button';
  themeLauncher.id = 'open-theme';
  themeLauncher.className = 'side-action theme-launcher';
  themeLauncher.setAttribute('aria-haspopup', 'dialog');
  themeLauncher.setAttribute('aria-expanded', 'false');
  themeLauncher.setAttribute('aria-controls', 'theme-panel');
  themeLauncher.innerHTML = [
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">',
    '<circle cx="8" cy="8" r="5.6"/><circle cx="8" cy="8" r="2.2"/>',
    '<path d="M8 1.5v1.2M8 13.3v1.2M1.5 8h1.2M13.3 8h1.2M3.4 3.4l.9.9M11.7 11.7l.9.9M12.6 3.4l-.9.9M4.3 11.7l-.9.9"/>',
    '</svg><span class="theme-launcher-label">主题</span>',
  ].join('');

  const themePanel = document.createElement('div');
  themePanel.id = 'theme-panel';
  themePanel.className = 'theme-panel';
  themePanel.hidden = true;
  themePanel.setAttribute('role', 'dialog');
  themePanel.setAttribute('aria-label', '主题与透镜动画');
  themePanel.innerHTML = [
    '<div class="theme-panel-head"><div><strong>外观</strong><span>主题与透镜动画</span></div>',
    '<button class="theme-panel-close" type="button" aria-label="关闭">×</button></div>',
    '<div class="theme-panel-section"><div class="theme-panel-label">配色主题</div><div class="theme-options"></div></div>',
    '<div class="theme-panel-section"><div class="theme-panel-label">透镜动画</div><div class="animation-options"></div></div>',
    '<div class="theme-panel-foot">选择自动保存，无需重启</div>',
  ].join('');

  const themeOptions = themePanel.querySelector('.theme-options');
  for (const entry of themes) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'theme-option';
    button.dataset.theme = entry.id;
    button.setAttribute('aria-pressed', 'false');
    const swatch = document.createElement('span');
    swatch.className = 'theme-swatch';
    swatch.style.setProperty('--sw1', entry.sw1);
    swatch.style.setProperty('--sw2', entry.sw2);
    const name = document.createElement('span');
    name.textContent = entry.label;
    button.append(swatch, name);
    button.addEventListener('click', () => applyTheme(entry.id, true));
    themeOptions.appendChild(button);
  }

  const animationOptions = themePanel.querySelector('.animation-options');
  const animationIcons = {
    prism: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2"><circle cx="12" cy="12" r="8.5" stroke-dasharray="13 5 2 5"/><circle cx="12" cy="12" r="5.2" stroke-dasharray="7 3 1 3"/><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/></svg>',
    orbit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.1"><ellipse cx="12" cy="12" rx="9" ry="5.4" transform="rotate(35 12 12)"/><ellipse cx="12" cy="12" rx="8" ry="4.6" transform="rotate(-45 12 12)" opacity=".7"/><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/></svg>',
    aperture: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.1"><circle cx="12" cy="12" r="8.5" stroke-dasharray="10 4 2 4"/><path d="m12 7 4.3 2.5v5L12 17l-4.3-2.5v-5Z"/><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"/></svg>',
  };
  for (const entry of animations) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'animation-option';
    button.dataset.animation = entry.id;
    button.setAttribute('aria-pressed', 'false');
    const glyph = document.createElement('span');
    glyph.className = 'animation-glyph';
    glyph.innerHTML = animationIcons[entry.id];
    const name = document.createElement('span');
    name.textContent = entry.label;
    button.append(glyph, name);
    button.addEventListener('click', () => applyAnimation(entry.id, true));
    animationOptions.appendChild(button);
  }

  function readChoice(key, fallback) {
    try { return localStorage.getItem(key) || fallback; } catch { return fallback; }
  }

  function saveChoice(key, value) {
    try { localStorage.setItem(key, value); } catch { /* 无存储时忽略 */ }
  }

  function applyTheme(id, notify) {
    const theme = themes.find((entry) => entry.id === id) ? id : 'void';
    document.body.setAttribute('data-theme', theme);
    for (const button of themeOptions.children) {
      const active = button.dataset.theme === theme;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    }
    const label = themes.find((entry) => entry.id === theme).label;
    themeLauncher.querySelector('.theme-launcher-label').textContent = `主题 · ${label}`;
    if (!notify) return;
    saveChoice('lens-theme', theme);
    // One source of truth: the main window's choice is stored by the main
    // process (set-float-settings), and the float receives it over the same
    // broadcast. Both windows therefore always paint the same palette.
    window.lens?.setFloatSettings?.({ theme });
    window.dispatchEvent(new CustomEvent('lens:theme', { detail: { theme } }));
  }

  function applyAnimation(id, notify) {
    const animation = animations.find((entry) => entry.id === id) ? id : 'prism';
    brand.dataset.brandAnimation = animation;
    for (const button of animationOptions.children) {
      const active = button.dataset.animation === animation;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    }
    if (!notify) return;
    saveChoice('lens-brand-animation', animation);
    window.dispatchEvent(new CustomEvent('lens:brand-animation', { detail: { animation } }));
  }

  function setThemePanel(open) {
    themePanel.hidden = !open;
    themeLauncher.setAttribute('aria-expanded', String(open));
    themeLauncher.classList.toggle('active', open);
  }

  themeLauncher.addEventListener('click', () => setThemePanel(themePanel.hidden));
  themePanel.querySelector('.theme-panel-close').addEventListener('click', () => {
    setThemePanel(false);
    themeLauncher.focus();
  });
  document.addEventListener('click', (event) => {
    if (!themePanel.hidden && !themePanel.contains(event.target) && !themeLauncher.contains(event.target)) setThemePanel(false);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !themePanel.hidden) {
      setThemePanel(false);
      themeLauncher.focus();
    }
  });

  sidebar.prepend(brand);
  const sideFoot = sidebar.querySelector('.side-foot');
  if (sideFoot) sideFoot.append(themeLauncher, themePanel);
  else sidebar.append(themeLauncher, themePanel);

  applyTheme(readChoice('lens-theme', 'void'), false);
  applyAnimation(readChoice('lens-brand-animation', 'prism'), false);
  window.lensTheme = {
    get: () => document.body.getAttribute('data-theme') || 'void',
    set: (id) => applyTheme(id, true),
    // Startup sync: paint a stored theme without writing it back or firing the
    // theme event (the caller already holds the authoritative value).
    init: (id) => applyTheme(id, false),
    getAnimation: () => brand.dataset.brandAnimation || 'prism',
    setAnimation: (id) => applyAnimation(id, true),
  };
})();
