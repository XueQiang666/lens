import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { DOCK_TRANSITIONS, resolveDockTransition } from '../desktop/dock-state.mjs';

const desktopDir = fileURLToPath(new URL('../desktop', import.meta.url));

// 吸附转换只认两个事实：目标模式、当前是否真的吸附着。任何一方缺失都当作
// “未吸附”，这样启动时（docked 初值 false）一定会进吸附，而不是停在中间态。
test('resolveDockTransition maps the two facts onto one action', () => {
  assert.deepEqual([...DOCK_TRANSITIONS], ['enter', 'leave', 'none']);
  assert.equal(resolveDockTransition({ floatMode: 'dock', docked: false }), 'enter');
  assert.equal(resolveDockTransition({ floatMode: 'detailed', docked: true }), 'leave');
  assert.equal(resolveDockTransition({ floatMode: 'dock', docked: true }), 'none');
  assert.equal(resolveDockTransition({ floatMode: 'detailed', docked: false }), 'none');
  assert.equal(resolveDockTransition({ floatMode: 'compact', docked: false }), 'none');
  assert.equal(resolveDockTransition({ floatMode: 'compact', docked: true }), 'leave');
});

// 重复的同向请求必须是空操作：UI-27 的偶发失败就是两次转换落在同一个事件
// 循环里，第二次把第一次留下的状态又推了一遍。
test('repeating the same request is a no-op', () => {
  let docked = false;
  const apply = (floatMode) => {
    const action = resolveDockTransition({ floatMode, docked });
    if (action === 'enter') docked = true;
    else if (action === 'leave') docked = false;
    return action;
  };
  assert.equal(apply('dock'), 'enter');
  assert.equal(apply('dock'), 'none');
  assert.equal(apply('dock'), 'none');
  assert.equal(apply('detailed'), 'leave');
  assert.equal(apply('detailed'), 'none');
  assert.equal(docked, false);
});

// 缺省入参（早期调用点还没传 docked）不能抛，也不能误判成“要退出”。
test('a missing argument never asks to leave', () => {
  assert.equal(resolveDockTransition(), 'none');
  assert.equal(resolveDockTransition({}), 'none');
  assert.equal(resolveDockTransition({ floatMode: 'dock' }), 'enter');
  assert.equal(resolveDockTransition({ docked: true }), 'leave');
  // 只认真正的 true：字符串、1 这类真值不算已吸附。
  assert.equal(resolveDockTransition({ floatMode: 'dock', docked: 'yes' }), 'enter');
});

// 主进程必须真的用上这套收敛规则，并且 enterDock/leaveDock 自身幂等：
// 只写测试不接线的话，竞态照旧。
test('main wires the transition helper and keeps both dock calls idempotent', () => {
  const main = readFileSync(`${desktopDir}/main.mjs`, 'utf8');
  assert.match(main, /import \{ resolveDockTransition \} from '\.\/dock-state\.mjs';/);
  assert.match(main, /resolveDockTransition\(\{ floatMode: settings\.floatMode, docked \}\)/);
  assert.match(main, /function enterDock\(\) \{\r?\n[\s\S]{0,200}?if \(docked\) return;/);
  assert.match(main, /function leaveDock\(\) \{\r?\n[\s\S]{0,200}?if \(!docked\) return;/);
  // 退出吸附后，迟到的 mouseleave 不能再把窗口设回穿透。
  assert.match(main, /on\('float-set-ignore'[\s\S]*?if \(value && !docked && settings\.clickThrough !== true\) return;/);
  // 外部读到的吸附态是窗口的真实状态，不是设置里的期望值。
  assert.match(main, /handle\('float-pointer-state', \(\) => \(\{\r?\n[\s\S]{0,200}?\r?\n  docked,/);
});
