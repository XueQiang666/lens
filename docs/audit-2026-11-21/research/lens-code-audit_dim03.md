# lens 审计 · 维度 03：架构设计与可维护性

Route: C · 证据：代码直读 + 真实库统计 + grep 交叉验证

## 现状

分层清晰：adapters（只读源）→ store（归一化/游标）→ report/engine（共用报表）→ realtime（serve）→ desktop（Electron 客户端）。零第三方运行时依赖、node:sqlite WAL、渲染端零网络权限（IPC 桥）、24 个里程碑验收脚本独立复算。这些是实打实的优点，审计不掩盖。

## 发现

### F3.1（高）采集编排三处实现，口径修复需多处同步

- 位置：src/cli.mjs:233-340 commandIngest、src/realtime/collector.mjs:63-161 tick、src/recap/store.mjs:214-286 collectRecap。
- 机制：前两者逐字重复 ~80 行（rebuild 事务分支、rotatedFiles 清理、coverage/calibration 落库、saveSourceState、recordIngestRun、deriveDimensions）。deriveDimensions 本身也在 cli.mjs:106-134 与 collector.mjs:14-36 各一份。
- 后果：任何采集语义修复（如 F1.1 的游标状态、F1.6 的 total 守门）必须改两处且易漏；recap 又是第三套（无 rebuild 事务保护、无 rotated 清理——recap 源是 qoder transcript，轮转语义不同，但"读游标→读增量→入库→存游标"骨架仍重复）。
- 修复方向：抽 ingestSource(db, adapter, config, prev) 共享函数，cli/collector/recap 调用；deriveDimensions 移入 store/events.mjs。

### F3.2（中）适配器协议未强制"跨块状态续接"契约

- 位置：src/adapters/base.mjs:1-14 defineAdapter 只校验三方法存在。
- 机制：协议对游标内容零约束。dsh/codebuddy 自觉把跨块上下文写游标，raccoon 没有 → F1.1。协议注释与 conventions 记录了教训，但没有结构性强制（如要求 readIncremental 返回 resumeState、或提供共享的"未闭合 step 跟踪器"）。
- 后果：每个新适配器都要重新踩一遍"增量切割丢上下文"的坑。M4 Codex 适配器（待拍板）若照 raccoon 模式写会复现同类 bug。
- 修复方向：把 dsh parseState / codebuddy pendingSteps 提炼为共享 utility；defineAdapter 文档化游标契约；验收脚本增加"跨块请求不丢"通用断言。

### F3.3（中）ingest_run 无保留策略，审计表反成最大负担

- 位置：src/store/state.mjs:32-48 recordIngestRun（只插不删）；collector 每 tick 每源插一行。
- 真实库证据：2 天 219645 行（11-19: 108567，11-20: 111078），83.4% 是 rows_new=0 的空转行；ingest_run 表 16.0MB + idx_ingest_source_time 9.7MB = 25.7MB，占 80.7MB 库的 32%。usage_event 才 31MB/68699 行。
- 后果：库体积与备份时间被审计表主导；recentIngestRuns 查询随表增长变慢；VACUUM INTO 备份拷贝大量空转行。按当前增速（~11 万行/天）一个月 ~330 万行。
- 修复方向：空转 tick 不记 run（或聚合为心跳）；保留策略（如每源最近 N 条 + 有变更的全留）；或 ingest_run 按月分表/定期清理。backup 已有保留策略，ingest_run 没有。

### F3.4（中）workbuddy 游标 audit 数组 O(n²) 且每 tick 全量重写

- 位置：src/adapters/workbuddy.mjs:333/340/348 `audit.enqueueIds.includes(messageId)`（数组线性查重）；coverageTotals:189 `states.find(s=>s.startIds.includes(id))`。
- 真实库证据：workbuddy 游标 241.6KB（最大），每 tick JSON.stringify 全量写 source_state。
- 机制：每条 qua 行对三个数组做 includes（O(n)），n 随日志增长；一个月日志 ~3.6 万请求 → 每 tick 数万次线性扫描 + 241KB 序列化。M15 空闲 CPU<1% 承诺在日志变大后受压。
- 修复方向：audit 用 Set/对象键查重；游标只存增量摘要或分文件懒序列化。

### F3.5（中）serve 与 CLI 共享连接但无 busy_timeout

- 位置：src/db/index.mjs:4-11 openDatabase 无 PRAGMA busy_timeout；grep 全仓无匹配。
- 机制：WAL 允许读写并发，但写写冲突（serve collector 与 CLI ingest/price set/recap 同时写）立即抛 SQLITE_BUSY。node:sqlite 默认 busy_timeout=0。collector 的 catch 会记 error 下轮重试，但 CLI 命令直接失败。
- 后果：用户跑 `lens recap`（写 recap_*）时 serve 正在采集 → 偶发 database is locked。真实场景已具备（记忆中 serve 常驻 + 用户手动 CLI）。
- 修复方向：openDatabase 设 busy_timeout（如 5000ms）。

### F3.6（低）Electron SSE 重连不带 Last-Event-ID

- 位置：desktop/main.mjs:269 startAlertStream 的 http.get 无 Last-Event-ID 头；scheduleAlertRetry 5s 重连。
- 机制：serve 的 /events 支持 Last-Event-ID 补发（server.mjs:124-127），但桌面重连从不带 → serve 重启或断线期间的 usage/alert 帧丢失。悬浮框靠 /snapshot 轮询兜底今日读数，但告警徽标会漏。
- 修复方向：main 进程记录最后收到的 seq，重连时带 Last-Event-ID。

### F3.7（低）isTrustedSenderUrl 用 includes 而非锚定前缀

- 位置：desktop/ipc-bridge.mjs:124-128 `normalised.includes('/desktop/renderer/')`。
- 机制：任何 file:// URL 路径中含该子串即信任（如 file:///C:/evil/desktop/renderer/x.html）。渲染端零网络 + 只加载自家文件，实际攻击面极小；但守卫语义应是"自家 renderer 目录下的页面"，includes 比 startsWith(自家根) 宽。
- 修复方向：锚定到 app 根路径前缀。

### F3.8（低）POST body 上限在 'end' 才检查

- 位置：src/realtime/server.mjs:216-219/237-240/259-262，三个 POST handler 都是 `req.on('data',chunk=>body+=chunk)` 累积完再判 4096。
- 机制：恶意/异常客户端可流式发送超大 body，服务端全量累积后才拒绝 → 内存放大。回环绑定 + 渲染端桥已限 64KB，实际风险低，但 /report 页直接 fetch POST 不经桥。
- 修复方向：data 事件中累计超限即 destroy。

## 优点（应保留）

- 渲染端零网络 + IPC 白名单 + webSecurity:true 的安全 posture 完整且有静态审计测试。
- 成本/矩阵共用 costForBucket 单一公式，价目溯源字段齐全。
- 备份 VACUUM INTO + integrity_check + 同秒序号 + 保留策略，WAL 陷阱有对照实验。
- 24 个 verify 脚本独立复算（不导入被测函数），口径守护强。
- 迁移追加式、事务内、幂等。

## 置信度

F3.1/F3.2/F3.3/F3.4：高（代码 + 真实库体积/行数统计）。F3.5：中（机制确证，未构造并发冲突复现）。F3.6/F3.7/F3.8：中（代码直读）。