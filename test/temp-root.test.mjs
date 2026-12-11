import assert from 'node:assert/strict';
import { existsSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { TEMP_BASE, cleanupTempRoot, sweepTempRoots, tempRoot } from '../scripts/temp-root.mjs';

test('T1 tempRoot creates a directory under the repo-local .lens/tmp, never the system temp', () => {
  const dir = tempRoot('unit-a');
  assert.ok(dir.startsWith(TEMP_BASE), `expected ${dir} under ${TEMP_BASE}`);
  assert.ok(existsSync(dir));
  // 关键不变量：不再落到 C 盘的系统临时目录。
  assert.ok(!dir.toLowerCase().includes('appdata\\local\\temp'), `leaked to system temp: ${dir}`);
});

test('T2 repeated tags do not collide', () => {
  const a = tempRoot('unit-b');
  const b = tempRoot('unit-b');
  assert.notEqual(a, b);
  assert.ok(existsSync(a) && existsSync(b));
});

test('T3 unsafe tag characters are neutralized', () => {
  const dir = tempRoot('../evil:name');
  assert.ok(dir.startsWith(TEMP_BASE), dir);
  assert.ok(!dir.includes('..'), dir);
  assert.ok(existsSync(dir));
});

test('T4 sweep removes dead-process roots but keeps the live one', () => {
  // 造一个"已死进程"的根：pid 用一个几乎不可能存在的值。
  const dead = join(TEMP_BASE, 'lens-verify-999999-deadprobe');
  mkdirSync(dead, { recursive: true });
  writeFileSync(join(dead, 'marker.txt'), 'x');
  // 本进程自己的根必须保留。
  const mine = tempRoot('unit-live');

  const removed = sweepTempRoots();

  assert.ok(removed >= 1, `expected to remove the dead root, removed=${removed}`);
  assert.equal(existsSync(dead), false, 'dead-process root should be swept');
  assert.equal(existsSync(mine), true, 'the live process root must survive the sweep');
});

test('T5 sweep tolerates a missing temp base', () => {
  // 不建目录也不该抛错（首次 gate 前 .lens/tmp 可能不存在）。
  assert.doesNotThrow(() => sweepTempRoots());
});

test('T6 cleanupTempRoot reports success and leaves nothing behind', () => {
  tempRoot('unit-cleanup');
  assert.equal(cleanupTempRoot(), true);
  const leftovers = readdirSync(TEMP_BASE).filter((n) => n.startsWith(`lens-verify-${process.pid}-`));
  assert.deepEqual(leftovers, []);
});
