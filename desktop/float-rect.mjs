// 160 高刚好容下简洁布局（标题栏 + 英雄读数 + 页脚），再小会挤掉读数行
export const FLOAT_MIN = { width: 260, height: 160 };
export const FLOAT_MAX = { width: 720, height: 680 };

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

// Untouched axes merge from the last rect we set, never from live OS bounds:
// Windows transparent frameless setBounds->getBounds roundtrips inflate height
// by 1px, so feeding live bounds back grows the window on every drag frame.
// `screen` (a work area {x,y,width,height}) clamps the merged rect on-screen:
// a position persisted while a second monitor was attached must not leave the
// float invisible after that monitor is gone.
export function applyFloatPatch(rect, patch, screen = null) {
  const next = { ...rect };
  if (Number.isFinite(patch.x)) next.x = Math.round(patch.x);
  if (Number.isFinite(patch.y)) next.y = Math.round(patch.y);
  if (Number.isFinite(patch.width)) next.width = clamp(Math.round(patch.width), FLOAT_MIN.width, FLOAT_MAX.width);
  if (Number.isFinite(patch.height)) next.height = clamp(Math.round(patch.height), FLOAT_MIN.height, FLOAT_MAX.height);
  if (screen && Number.isFinite(screen.width) && Number.isFinite(screen.height)) {
    const maxX = screen.x + Math.max(0, screen.width - next.width);
    const maxY = screen.y + Math.max(0, screen.height - next.height);
    next.x = clamp(next.x, screen.x, maxX);
    next.y = clamp(next.y, screen.y, maxY);
  }
  return next;
}