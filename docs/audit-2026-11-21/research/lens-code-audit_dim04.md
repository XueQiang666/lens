# lens 审计 · 维度 04：实时层、桌面端与边界防护

Route: C · 证据：代码直读 + 运行时复现（E5/E7/E12/E13/E17/E18）

## 现状

serve = 常驻 collector + 本地 HTTP/SSE（127.0.0.1）。/snapshot 走内存增量（snapshot-state），报表走版本缓存（cache.mjs，PRAGMA data_version 探测外部写）。桌面双窗（悬浮框 + 主界面）渲染端零网络，主进程单条 SSE 扇出 IPC。

## 发现

### F4.1（中）/snapshot 午夜不滚动 day — 已验证 E12/E5

- 位置：src/realtime/snapshot-state.mjs:22-52 reload（day 固化）、82-127 snapshot（不重算 day）、54-80 apply（仅 rowDay!==day 时 reload）。
- 机制：day 在 reload 时刻确定。午夜后若无新事件、无外部写、无重启，snapshot() 继续返回昨天的 day 标签与昨天的 totals。第一条今日事件到达时 apply 发现 rowDay!==day → reload 修正。
- 影响窗口：00:00 → 当日第一条新事件之间。悬浮框"今日"读数显示昨日累计且 day 标签为昨日；心电图跨日清空逻辑（renderer.js:260 beatDay!==day）也因此不触发。对夜猫子用户（0 点后还在看悬浮框但没发请求）可见。
- 修复方向：snapshot() 内检查 localDayKey(now)!==day 则 reload；或 collector 每个 idle tick 顺带检查跨日。

### F4.2（中）/api/recap days 校验不完整 — 已复现 E17/E18

- 位置：src/realtime/server.mjs:176 `Math.min(Math.max(Number(flags.days??7)||7,1),3650)` vs src/recap/query.mjs:3-12 recapDayKeys。
- 机制：
  - 非整数 days（如 0.5）：server 的 clamp 放行（0.5→1？不，Math.max(0.5,1)=1，所以 server 侧 0.5 被抬到 1）。但 CLI recap --days 0.5 直接进 queryRecap → recapDayKeys(0.5) 返回 []（循环 i=days-1=-0.5 不执行）→ boundsOf 读 dayKeys[0].split 抛 TypeError（E17）。CLI 只校验 days>0 不校验整数（cli.mjs:616-617）。
  - 超大 days：server clamp 到 3650，但 CLI --days 40000 无上限 → recapDayKeys 生成 4 万个键 → `IN (?,?,…)` 超 SQLite 变量上限抛错（E18）。
- 修复方向：CLI 与 server 统一校验整数 + 上限（如 3650）；queryRecap 对空 dayKeys 防御。

### F4.3（低）idleSkip 依赖 lastSeq 单调，serve 重启归零会误判

- 位置：desktop/renderer/dashboard.js:2567-2583 idleSkip（tickToken=lastSeq|date）。
- 机制：serve 重启后 ring.lastSeq 归零。若重启前 lastSeq=100、重启后=0，token 变化 → 触发刷新（正确）。但若重启后恰好又涨到旧值（如 100），token 相同 → 跳过刷新最多 6 个 tick（~30s），期间视图陈旧。概率低但存在。
- 对照：注释声称"skip streak capped 所以 out-of-band writes 35s 内浮现"，重启场景未覆盖。
- 修复方向：token 加入 serve 启动标识（/health 可暴露 startedAt 或 bootId）。

### F4.4（低）collector.setIntervals 重臂用 idleMs 而非当前节拍

- 位置：src/realtime/collector.mjs:185-188 `timer=setTimeout(tick, idleMs)`。
- 机制：改间隔时若正处于活跃节拍（上轮有新数据，本应 activeMs 后 tick），重臂统一用 idleMs → 活跃采集被拖慢一拍。影响轻微（下一轮 tick 后恢复 totalNew>0?activeMs:idleMs）。

### F4.5（低）shutdown 等 ticking 最多 3s 后强退

- 位置：src/cli.mjs:841-850 shutdown。
- 机制：SIGINT/SIGTERM 后等 collector.status.ticking 变 false，deadline 3s。若某源 readIncremental 卡住（大文件解码/网络盘），3s 后 server.close + process.exit(0) 可能在事务中途退出。WAL 保证崩溃一致性，但 in-flight 的 rebuild 事务（DELETE+INSERT）若未 COMMIT 会回滚 → 下轮重建，数据安全。属可接受取舍，记录备查。

### F4.6（信息）实时层核心机制验证通过

- E7：data_version 对自写不敏感、对外部写敏感 → 缓存失效链路正确。
- E6：canonicalQueryKey 参数顺序无关 → 缓存命中正确。
- E13：snapshot-state.apply 增量聚合与 reload 一致（activeSessions/today.total 正确）。
- E14：ring.since 对非数字 Last-Event-ID 返回全部（安全降级）。
- 这些是设计正确的部分，不应在修复其他问题时破坏。

## 受影响系统

悬浮框今日读数与心电图、/api/recap、CLI recap、主界面自动刷新。

## 置信度

F4.1：高（代码路径验证 + 静态断言）。F4.2：高（复现）。F4.3/F4.4/F4.5：中（代码直读，未构造时序复现）。