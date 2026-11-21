import test from 'node:test';
import assert from 'node:assert/strict';

import { applyFloatPatch, FLOAT_MIN, FLOAT_MAX } from '../desktop/float-rect.mjs';

// Windows transparent frameless windows inflate height by 1px per
// setBounds->getBounds roundtrip; merging missing axes from live OS bounds
// therefore grew the float on every drag frame. Untouched axes must stay fixed.
test('move-style partial patches never resize the float', () => {
  let rect = { x: 100, y: 40, width: 320, height: 380 };
  for (let i = 0; i < 200; i++) rect = applyFloatPatch(rect, { x: rect.x + 1, y: rect.y + 1 });
  assert.equal(rect.width, 320);
  assert.equal(rect.height, 380);
  assert.equal(rect.x, 300);
  assert.equal(rect.y, 240);
});

test('edge-style partial patches keep the untouched axis fixed', () => {
  let rect = { x: 0, y: 0, width: 320, height: 380 };
  for (let i = 0; i < 100; i++) rect = applyFloatPatch(rect, { width: 320 + i });
  assert.equal(rect.height, 380);
  assert.equal(rect.width, 419);
});

test('size clamps to float min and max', () => {
  const base = { x: 0, y: 0, width: 320, height: 380 };
  assert.deepEqual(applyFloatPatch(base, { width: 10, height: 10 }), {
    ...base, width: FLOAT_MIN.width, height: FLOAT_MIN.height,
  });
  assert.deepEqual(applyFloatPatch(base, { width: 9999, height: 9999 }), {
    ...base, width: FLOAT_MAX.width, height: FLOAT_MAX.height,
  });
});

test('fractional values round and non-finite values are ignored', () => {
  const base = { x: 0, y: 0, width: 320, height: 380 };
  assert.deepEqual(applyFloatPatch(base, { x: 10.6, y: -4.2, width: NaN, height: undefined }), {
    x: 11, y: -4, width: 320, height: 380,
  });
});

// A position saved while a second monitor was attached (x beyond the primary
// width) must not leave the float invisible once that monitor is gone: with a
// screen work area the merged rect is clamped fully on-screen.
test('a persisted off-screen position is clamped back onto the work area', () => {
  const screen = { x: 0, y: 0, width: 1463, height: 823 };
  const saved = { x: 1674, y: -2, width: 374, height: 382 };
  const rect = applyFloatPatch({ width: 320, height: 380, x: 0, y: 0 }, saved, screen);
  assert.equal(rect.width, 374);
  assert.equal(rect.height, 382);
  assert.ok(rect.x + rect.width <= screen.x + screen.width, 'right edge on-screen');
  assert.ok(rect.x >= screen.x, 'left edge on-screen');
  assert.ok(rect.y >= screen.y, 'top edge on-screen');
  assert.ok(rect.y + rect.height <= screen.y + screen.height, 'bottom edge on-screen');
});

test('without a screen the legacy free-position behavior is unchanged', () => {
  const saved = { x: 1674, y: -2, width: 374, height: 382 };
  const rect = applyFloatPatch({ width: 320, height: 380, x: 0, y: 0 }, saved);
  assert.equal(rect.x, 1674);
  assert.equal(rect.y, -2);
});

test('drag patches with a screen stay within the work area', () => {
  const screen = { x: 0, y: 0, width: 1463, height: 823 };
  let rect = { x: 100, y: 40, width: 320, height: 380 };
  rect = applyFloatPatch(rect, { x: 5000, y: 5000 }, screen);
  assert.equal(rect.x, 1463 - 320);
  assert.equal(rect.y, 823 - 380);
  rect = applyFloatPatch(rect, { x: -500, y: -500 }, screen);
  assert.equal(rect.x, 0);
  assert.equal(rect.y, 0);
});