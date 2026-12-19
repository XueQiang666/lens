// 复算命令：node docs/ui-preview/measure-onboarding-contrast.mjs
// 读取 docs/ui-preview/onboarding-import-progress.html 里的主题令牌，按 WCAG 2.1 计算稿内实际用到的文字配对。
import fs from 'node:fs';
const html = fs.readFileSync(new URL('./onboarding-import-progress.html', import.meta.url), 'utf8');
const themes = ['void', 'abyss', 'ember', 'blueprint', 'sugar', 'forest'];
function blockFor(theme) {
  const needle = theme === 'void' ? '.onb {\n    --font:' : '.onb[data-theme="' + theme + '"] {';
  const idx = html.indexOf(needle);
  if (idx < 0) return '';
  const open = html.indexOf('{', idx);
  const close = html.indexOf('}', open);
  return html.slice(open + 1, close);
}
function pick(body, key) {
  const m = body.match(new RegExp('--' + key + ':\s*([^;]+);'));
  return m ? m[1].trim() : '';
}
function resolve(body, key, baseBody) {
  const raw = pick(body, key) || pick(baseBody, key);
  const m = raw.match(/^var\((--[a-z0-9-]+)\)$/i);
  return m ? pick(body, m[1].slice(2)) || pick(baseBody, m[1].slice(2)) : raw;
}
function parseColor(s) {
  s = String(s).trim();
  if (s.startsWith('#')) {
    let hex = s.slice(1);
    if (hex.length === 3) hex = hex.split('').map((c) => c + c).join('');
    return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
  }
  const m = s.match(/rgba?\(([^)]+)\)/);
  return m ? m[1].split(',').slice(0, 3).map((x) => parseFloat(x)) : null;
}
function lum(rgb) {
  const [r, g, b] = rgb.map((v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function ratio(a, b) { const la = lum(a), lb = lum(b); return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05); }
const baseBody = blockFor('void');
const tokens = {
  text: 'text', muted: 'muted', faint: 'faint',
  'interactive-2': 'interactive-2', 'ok-text': 'ok-text', 'warn-text': 'warn-text'
};
let globalMin = Infinity;
const rows = [];
for (const t of themes) {
  const body = blockFor(t);
  const panel = parseColor(pick(body, 'panel'));
  if (!panel) { console.log(t, 'MISSING'); continue; }
  const vals = {};
  for (const [label, key] of Object.entries(tokens)) {
    const c = parseColor(resolve(body, key, baseBody));
    if (c) vals[label] = ratio(c, panel);
  }
  const minKey = Object.entries(vals).sort((a, b) => a[1] - b[1])[0];
  globalMin = Math.min(globalMin, minKey[1]);
  rows.push([t, minKey]);
  console.log(t.padEnd(10), Object.entries(vals).map(([k, v]) => k + '=' + v.toFixed(2)).join(' '), '| min ' + minKey[0] + '=' + minKey[1].toFixed(2));
}
console.log('GLOBAL MIN', globalMin.toFixed(2), '| 24 pairs:', rows.length * Object.keys(tokens).length);
