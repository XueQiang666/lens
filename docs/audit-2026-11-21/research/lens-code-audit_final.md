# lens 代码 Bug 与架构设计缺陷审计报告

审计日期：2026-11-21 · 路由：C（仅本仓库证据，无外部检索）
方法：通读 src 31 模块 + desktop 10 模块（含 2621 行 dashboard.js）+ pricing/docs/conventions；运行时实验 E1–E19（临时库/合成源驱动真实代码）；真实库 ~/.lens/lens.db 只读统计；npm test 基线。
验证：research-synthesis 验证器 full delivery，14 条 verified facts，0 gaps，4 维度。证据台账 lens-code-audit_evidence.json，原始实验输出 sources/read-*.json。

## Executive Summary

lens 的架构底子扎实：分层清晰、零运行时依赖、渲染端零网络 + IPC 白名单、成本单一公式、24 个独立复算验收脚本、WAL 备份有对照实验。这些优点真实存在，审计不掩盖。

但发现 **2 个高严重度数据丢失 bug（已运行时复现）**、**1 个测试失败根因**、**4 个口径一致性缺陷**、**5 个架构/资源问题**。核心结论：

1. **增量采集会静默丢请求**。raccoon 跨 chunk 请求丢失（E16）、dsh torn 帧补全后永久跳过（E8）——两者都是"增量读取切割点落在请求中间"的同一结构性问题，dsh/codebuddy 已自觉修复而 raccoon 遗漏。这不是孤立 bug，是适配器协议缺少"跨块状态续接"契约的后果。
2. **口径纪律"文档强、守门弱"**。total 复算、cache⊂input 等约定写在 conventions 里，但入库层与计价层不强制：total 透传（E4）、cacheWrite 设价即双计（E3b）、短名合并后下钻漏行（E2，真实库 3004 条受影响）、recap 窗口错位（E10）。验收脚本测各自口径，测不到层间组合。
3. **审计表反成资源负担**。ingest_run 无保留策略，2 天 22 万行（83.5% 空转），表+索引 25.8MB 占库 32%，超过业务数据增速。

npm test 267 项中唯一失败用例（dsh torn 帧）的根因是 Node v24.15.0 运行时行为变化（torn 帧解压返回空串不抛错），非测试写错，源码与测试均为已提交状态。

## Verified Findings（按严重度）

### 高 — 数据丢失（已复现，建议优先修）

**H1. raccoon 增量读取静默丢弃跨 chunk 请求**
- 位置：src/adapters/raccoon.mjs:167（`if (state.startedAt === null) continue;`）+ 423-450（tail 分支）。
- 机制：step/start 在上一块、usage 在下一块时，tail 块内新建 step 状态 startedAt=null，第 167 行直接跳过——不产出事件、不计 skippedNoUsage，游标 offset 照常推进，下一轮 unchanged 短路，请求永久丢失。
- 复现 E16：首轮 0 事件；追加 usage 后增量 events=0 但 coverage.requests=1（统计与事件背离）；强制重建 events=1。
- 影响：serve 1s/5s 轮询下，任何"step 开始与 usage 落盘分属两次读取"的请求都命中。真实库 raccoon 1788 行是重建后全量口径，增量期间新跨块请求不入库，reconcile 无法暴露（raccoon 无 enqueue/start/end 审计）。
- 修复：游标增加 per-file 未闭合 step 状态（照 dsh parseState 模式），升 parserVersion 触发重建回填。

**H2. dsh torn 帧补全后被永久跳过**
- 位置：src/adapters/dsh.mjs:457-470（按帧数续读）+ 502-509（frames 游标）。
- 机制：torn 帧本轮解码失败被跳过，但 `frames=splitFrames(buffer).length` 把 torn 帧计入游标；下轮该帧补全后 splitFrames 总数不变，startIndex 指向其后，补全内容永不解码。
- 复现 E8：torn 帧 badFrames=1 游标 frames=2；补全为完整帧后增量 events=0。
- 影响：dsh 每追加一批压缩成一帧，写入中途被读到是常态，丢整帧请求。coverage.badFrames 留痕但无自动补救。
- 修复：游标记"已成功解码帧数"或最后成功帧字节偏移，而非"看到的帧数"。

**H3. 项目短名合并后下钻漏行**
- 位置：src/report/engine.mjs:520-546 / matrix.mjs:158-178（展示层合并）vs engine.mjs:223-231 rawProjectKeysFor（下钻不合并）。
- 复现 E2：合并行 requests=2，下钻 totalRequests=1。
- 真实库影响面：keep-one-memory（1133）、lens（1015）、novel-selector（856），合计 3004 条请求下钻漏计；matrix 单元格下钻同样漏。
- 修复：rawProjectKeysFor 复用短名合并规则，或把合并下沉为展示/下钻共享函数。

### 中 — 口径与潜伏错误

**M1. dsh badFrames 计数失效（npm test 失败根因）**
- 位置：src/adapters/dsh.mjs:70-84 decodeFrames catch 分支。
- 复现 E19：Node v24.15.0 `zstdDecompressSync(magic+3字节)` 返回空串不抛错 → onBadFrame 不触发 → badFrames=0 → test/dsh.test.mjs:396 断言失败。
- 影响：torn 帧被静默当空帧，覆盖审计失真，与 H2 叠加丢帧无痕迹。
- 修复：对"输入非空但输出为空"的帧也计 badFrame（或校验帧尾 checksum）。

**M2. cacheWrite 计价双计潜伏**
- 位置：src/pricing/peak.mjs:102-121（freshInput=input−cacheRead，不减 cacheWrite）vs minimax.mjs:159 / dsh.mjs:269（input 已含 cacheWrite）。
- 复现 E3b：设 cacheWrite 价 2.6 后金额 0.1234 vs 正确 0.0554，虚高 123%。当前 catalog 无 cacheWrite 价故金额未错，但 `price set --cache-write` 即触发。
- 真实库：minimax 17 行 cacheWrite>0 合计 72404 token。
- 修复：freshInput 改 input−cacheRead−cacheWrite，同步 verify-m16/m17 复算。

**M3. recap --days N 成本窗口错位**
- 位置：src/cli.mjs:637（range=`${days}d`）vs src/time.mjs:28-31（parseRange 只认 today/7d/30d/all）。
- 复现 E10：days=14 落 all 分支，40 天前请求被算入。默认 7/30 恰好命中故正常。
- 修复：parseRange 支持任意 Nd，或 recap 用 since/until 显式传窗口。

**M4. /snapshot 午夜不滚动 day**
- 位置：src/realtime/snapshot-state.mjs:82-127（snapshot 不重算 day，day 仅 reload 固化）。
- 验证 E12：午夜后无新事件时 today.day 与 totals 停留昨日，第一条今日事件 apply 才修正。悬浮框"今日"读数与心电图跨日清空受影响。
- 修复：snapshot() 检查 localDayKey(now)!==day 则 reload。

**M5. total_tokens 透传 / 负数不拦截**
- 位置：src/store/events.mjs:116-118（仅 null 时复算）、59-63（只查 finite）。
- 复现 E4/E15：total=999 透传、input=-5 入库。偏离 conventions.md:39。真实库当前 0 行不一致（适配器自觉），属"约定靠自觉无守门"架构缺口。
- 修复：入库层强制 total=input+output、拦截负数。

**M6. CLI recap --days 边界未防护**
- 位置：src/recap/query.mjs:3-12 + cli.mjs:616（只校验 >0）。
- 复现 E17/E18：0.5 抛 TypeError，40000 超 SQLite 变量上限。server 侧 clamp 3650 但 CLI 无上限。
- 修复：统一整数 + 上限校验，queryRecap 防御空 dayKeys。

**M7. matrix/project 会话数跨源重复计数**
- 位置：engine.mjs:474/508、matrix.mjs:83/148（COUNT(DISTINCT) 按源分组后相加）。
- 复现 E11：同 session 跨源 sessions=2 真实 1。tokens/requests 不受影响。
- 修复：合并后对 session_id 去重计数。

### 架构与资源

**A1. 采集编排三处实现（高可维护性风险）**
- cli.commandIngest / collector.tick 逐字重复 ~80 行（rebuild 事务、rotated 清理、coverage/calibration、saveSourceState、recordIngestRun），deriveDimensions 各一份；recap 是第三套骨架。
- 后果：H1/M5 这类修复需多处同步易漏。修复：抽 ingestSource 共享函数。

**A2. 适配器协议未强制跨块状态契约（H1/H2 共同根因）**
- base.mjs defineAdapter 只校验三方法存在，游标内容零约束。dsh/codebuddy 自觉解决、raccoon 遗漏。待拍板的 M4 Codex 若照 raccoon 模式写会复现。
- 修复：提炼共享"未闭合请求跟踪器"+ 协议文档化 + 验收增加通用"跨块不丢"断言。

**A3. ingest_run 无保留策略**
- 真实库：2 天 220599 行（83.5% 空转），表 16.1MB + 索引 9.7MB = 25.8MB 占 80.7MB 库 32%；usage_event 才 31MB/68712 行。按 ~11 万行/天，一月 ~330 万行。
- 修复：空转不记或聚合心跳 + 保留策略（backup 已有，ingest_run 没有）。

**A4. workbuddy 游标 O(n²) 且每 tick 全量重写**
- audit.enqueueIds/startIds/endIds 用数组 includes 查重；真实库游标 241.6KB 最大。日志增长后压迫 M15 空闲 CPU<1% 承诺。
- 修复：Set/对象键查重，游标懒序列化。

**A5. openDatabase 无 busy_timeout**
- grep 全仓无匹配，node:sqlite 默认 0。serve 与 CLI（recap/price set/ingest）并发写抛 SQLITE_BUSY。机制确证未做并发复现（medium）。
- 修复：设 busy_timeout（如 5000ms）。

### 低 / 观察项

- L1. qoder readChunk 无 per-file 隔离，单文件读失败放大整源停摆（代码对照确证）。
- L2. zcode 无 rebuild/轮转路径，源库重建时水位失效旧事件残留。
- L3. Electron SSE 重连无 Last-Event-ID，serve 重启期间帧丢失（悬浮框靠轮询兜底，告警徽标会漏）。
- L4. idleSkip 依赖 lastSeq 单调，serve 重启归零再涨回旧值会误判跳过 ~30s。
- L5. latency/heatmap/hourly 全量拉行到 JS、rawProjectKeysFor 全表 DISTINCT（静态分析，未压测）。
- L6. isTrustedSenderUrl 用 includes 而非锚定前缀（攻击面极小）；POST body 上限在 end 才检查（回环+桥已限）。

## Conflict Zones

无来源冲突（单一仓库）。唯一"冲突"是 conventions.md:39 total 复算约定与 events.mjs 实际行为不一致（归 M5）。npm test 失败用例与源码均已提交（git log 确认），根因是 Node 运行时行为（M1），非本地改动或测试写错。

## Derived Insights

1. 适配器协议缺"跨块状态续接"契约是 H1/H2 共同根因——应修协议而非逐个打补丁（详见 insight 文档）。
2. 口径纪律"文档强守门弱"，关键不变量应下沉入库/计价层并增加层间组合验收。
3. "全量留痕"与"常驻高频"未做取舍，审计表体积超业务数据。
4. 实时层稳态机制正确（E6/E7/E13/E14 验证），缺陷集中在时间/重连/非法输入边界，修复成本低且不应触碰稳态。

## Method and Evidence Limits

- 证据分级：高=代码直读+运行时复现/真实库统计；中=机制确证未复现（A5/L1/L2/L3/L4）。
- 未覆盖：24 个 verify 脚本内部正确性、34 个 test 全量覆盖度、Electron 真窗视觉/DPI/穿透（M6 手工项本就待做）、打包产物、性能压测。
- 所有定量结论由程序计算并存 sources/read-*.json，文案数字与实验输出一致。
- 真实库只读打开，未修改任何源数据/业务库；临时实验库放系统临时目录由会话回收。

## 修复优先级建议

| 批次 | 项 | 理由 |
|---|---|---|
| P0 | H1 H2 M1 | 数据丢失 + 测试红灯，先止血；H1/H2 升 parserVersion 重建回填 |
| P1 | H3 M2 M3 | 口径错误影响报表可信度，H3 真实库 3004 条已受影响 |
| P2 | A1 A2 A3 A5 | 架构去重 + 协议契约 + 资源保留 + 并发守门，防复发 |
| P3 | M4 M5 M6 M7 A4 L* | 边界防护与打磨 |

每批修复后跑对应 verify 脚本 + 新增层间组合/跨块/边界用例；按项目约定整批修完统一验证，推送等用户明确指令。

## Sources

证据台账：research/lens-code-audit_evidence.json（14 条 verified）
原始实验输出：research/sources/read-{02,03,04,08,10,11,12,13,14,16,17,19}.json
维度文档：research/lens-code-audit_dim{01,02,03,04}.md
交叉验证：research/lens-code-audit_cross_verification.md · 洞察：research/lens-code-audit_insight.md
文件分析：research/lens-code-audit_file_analysis.md · 验证报告：research/qa/lens-code-audit_research_check.json
复现脚本：.box-agent-scratch/audit-captures.mjs（会话临时目录）