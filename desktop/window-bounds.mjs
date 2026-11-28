// Window geometry helpers. Pure so the monitor rules can be tested without
// spawning Electron: a saved rect is only reused while some display still
// intersects it, otherwise the window returns to its documented default.

export function intersectsArea(bounds, area) {
  if (!bounds || !area) return false;
  const right = bounds.x + bounds.width;
  const bottom = bounds.y + bounds.height;
  const areaRight = area.x + area.width;
  const areaBottom = area.y + area.height;
  return bounds.x < areaRight && right > area.x && bounds.y < areaBottom && bottom > area.y;
}

export function onAnyDisplay(bounds, displays = []) {
  return displays.some((display) => intersectsArea(bounds, display.workArea ?? display));
}

// `saved` is what the settings file carries; `displays` are Electron Display
// objects (or bare work areas). A rect that no longer touches a monitor — the
// second screen was unplugged — falls back to the default, centred on the
// primary work area, instead of opening off-screen.
export function resolveMainBounds(saved, displays, fallback = { width: 1200, height: 800 }) {
  const primary = displays[0]?.workArea ?? displays[0] ?? { x: 0, y: 0, width: 1920, height: 1080 };
  const centred = {
    width: fallback.width,
    height: fallback.height,
    x: primary.x + Math.max(0, Math.round((primary.width - fallback.width) / 2)),
    y: primary.y + Math.max(0, Math.round((primary.height - fallback.height) / 2)),
  };
  if (!saved || !onAnyDisplay(saved, displays)) return centred;
  return { x: saved.x, y: saved.y, width: saved.width, height: saved.height };
}

// Work area of the display the rect mostly sits on. Used for both the float and
// the dock strip so a window dragged to a second monitor clamps to that monitor
// and survives a restart there.
export function nearestWorkArea(rect, displays) {
  const list = (displays ?? []).map((d) => d.workArea ?? d).filter(Boolean);
  if (!list.length) return { x: 0, y: 0, width: 1920, height: 1080 };
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;
  let best = list[0];
  let bestDistance = Infinity;
  for (const area of list) {
    const ax = Math.max(area.x, Math.min(cx, area.x + area.width));
    const ay = Math.max(area.y, Math.min(cy, area.y + area.height));
    const distance = (cx - ax) ** 2 + (cy - ay) ** 2;
    if (distance < bestDistance) {
      best = area;
      bestDistance = distance;
    }
  }
  return best;
}
