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