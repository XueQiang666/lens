// 吸附状态收敛：要不要进入/退出吸附，只由「目标模式」和「当前是否真的吸附着」
// 两个事实决定，不由某一次点击的先后顺序决定。
//
// 旧实现拿 `preDockRect` 的真假当“是否已吸附”的替身，而 enterDock/leaveDock
// 自己又读写 preDockRect：两条入口（悬浮条的模式按钮、设置页的模式按钮）交错
// 时，第一次留下的 preDockRect 会让第二次判断失灵——已吸附却又进一次，把原始
// 矩形覆盖成吸附条尺寸；或已退出却因为残留的 preDockRect 永远不再进入。把判断
// 收进一个纯函数，并让调用方传入真实吸附态（而不是可被自身改写的中间量），
// 重复的同向请求自然变成空操作。
export const DOCK_TRANSITIONS = Object.freeze(['enter', 'leave', 'none']);

export function resolveDockTransition({ floatMode, docked } = {}) {
  const wantsDock = floatMode === 'dock';
  const held = docked === true;
  if (wantsDock === held) return 'none';
  return wantsDock ? 'enter' : 'leave';
}
