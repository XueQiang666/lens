# lens 代码与架构审计 · 文件分析

Route: C（File-only，仅本仓库代码/文档/真实库只读证据，无外部检索）
Time Check: 2026-11-21（会话日期；实验运行时刻见各实验输出）
Constraints: 只读源数据与真实库（~/.lens/lens.db 以 readOnly 打开）；临时实验库放系统临时目录；不修改任何 src/desktop/test 文件。

## 审计范围与方法

- 通读 src/ 全部 31 个 .mjs 模块、desktop/ 全部 10 个模块（含 2621 行 dashboard.js 与 546 行 renderer.js）、pricing/catalog.json、docs/01 口径文档、.keep-memory/conventions.md（项目约定）。
- 基线：`npm test` 267 项，266 过 1 败（test/dsh.test.mjs:378）。
- 运行时实验 E1–E18：临时库/合成源驱动真实模块代码，验证静态阅读发现的疑点；真实库只读查询验证存量数据影响面。
- 证据分级：代码直读（高）、运行时复现（高）、真实库统计（高）、推断未复现（中）。

## File Inventory（核心）

| 文件 | 行数 | 职责 | 审计结论摘要 |
|---|---|---|---|
| src/cli.mjs | 974 | 命令编排 | 与 collector 大段重复；recap --days 窗口错位（E10） |
| src/db/migrations.mjs | 281 | schema v1–v8 | 迁移纪律良好；usage_event 无 CHECK 约束 |
| src/db/index.mjs | 64 | 连接/迁移 | 无 busy_timeout；WAL 正确 |
| src/store/events.mjs | 249 | 归一化/入库 | total_tokens 不强制复算（E4）；负数不拦截（E15） |
| src/store/state.mjs | 64 | 游标/审计 | saveSourceState 的 COALESCE 语义使 cursor 无法显式清空 |
| src/adapters/raccoon.mjs | 483 | 小浣熊采集 | **跨 chunk 请求静默丢失（E16，高）** |
| src/adapters/dsh.mjs | 556 | dsh 多帧 zstd | **torn 帧补全后永久跳过（E8，高）**；badFrames 计数依赖解压抛错（E19） |
| src/adapters/workbuddy.mjs | 402 | 日志 tail | 游标 audit 数组 O(n²) includes；241KB 游标每 tick 全量重写 |
| src/adapters/qoder.mjs | 233 | JSONL 链估算 | 读失败无隔离（readChunk 抛错整源失败）；重建期双读 |
| src/adapters/codebuddy.mjs | 463 | 扩展日志 | MAP_LIMIT 截断可能丢上下文（设计取舍，已计数） |
| src/adapters/minimax.mjs | 301 | MCode JSONL | cacheWrite 折入 input 正确；与计价层组合有双计风险（E3b） |
| src/adapters/zcode.mjs | 126 | SQLite 只读 | 水位 >= 边界重读正确；无 rebuild 路径（源库重建时旧事件残留） |
| src/realtime/collector.mjs | 198 | 常驻采集 | 与 cli.commandIngest 重复 ~80 行；tick 内无 per-source 超时 |
| src/realtime/server.mjs | 346 | HTTP+SSE | POST body 上限在 end 才检查（内存放大）；/api/recap days 校验不完整（E17/E18） |
| src/realtime/snapshot-state.mjs | 130 | 内存快照 | **午夜不滚动 day（E12，中）** |
| src/realtime/cache.mjs | 77 | 版本缓存 | data_version 语义正确（E7）；key 规范化正确（E6） |
| src/report/engine.mjs | 907 | 报表引擎 | latency/heatmap/hourly 全量拉行到 JS；rawProjectKeysFor 全表 DISTINCT |
| src/report/matrix.mjs | 270 | 项目×来源 | sessions 跨源重复计数（E11）；短名合并后下钻漏行（E2） |
| src/pricing/peak.mjs | 122 | 峰谷计价 | cacheWrite 独立计费与"折入 input"口径冲突（E3b） |
| src/recap/store.mjs | 285 | recap 采集 | 每文件事务正确；applyRows 的 subagent 判定依赖首条干净消息 |
| src/recap/query.mjs | 121 | recap 读库 | days 非整数/超大未防护（E17/E18） |
| desktop/main.mjs | 545 | Electron 主进程 | SSE 无 Last-Event-ID 重连（重启丢帧）；window-all-closed 空转 |
| desktop/ipc-bridge.mjs | 128 | 回环桥 | 白名单/校验完整；isTrustedSenderUrl 用 includes 而非前缀锚定 |
| desktop/serve-control.mjs | 258 | 重启 serve | 杀进程守卫正确；netstat 解析健壮 |
| desktop/renderer/dashboard.js | 2621 | 主界面 | 转义纪律好；idleSkip 依赖 lastSeq 单调（重启归零会误判） |
| desktop/renderer/renderer.js | 546 | 悬浮框 | esc() 不转义单引号（属性用双引号包裹，实际安全） |

## Cross-File Mapping（关键交叉）

1. **采集三处实现**：cli.commandIngest / realtime/collector.tick / recap/store.collectRecap 各自实现"读游标→discover→readIncremental→normalize→insert→存游标→记 run"。前两者 ~80 行逐字重复（rebuild 分支、rotated 清理、coverage、calibration），任何口径修复必须三处同步——raccoon E16 这类 bug 正是"适配器协议没有强制跨块状态"的结构性后果。
2. **cache 子集口径**：conventions 规定 cache_read⊂input、reasoning⊂output；minimax/dsh 把 cacheWrite 也折入 input。但 pricing/peak.bucketCost 把 cacheWrite 当独立桶计费（freshInput=input−cacheRead，不减 cacheWrite），两层口径在 cacheWrite>0 时冲突（E3b 实证：同一 token 按 cacheWrite 价重计）。当前 catalog 无 cacheWrite 价所以未触发金额错误，但 `price set --cache-write` 一旦使用即双计。
3. **项目键双层**：normalizeProjectKey 在 engine/matrix/recap 三处使用；短名合并只在展示层做，buildFilters.rawProjectKeysFor 不做合并 → 下钻漏行（E2 实证：合并行显示 2 条，下钻只出 1 条）。真实库存在 3 对受影响项目（keep-one-memory/lens/novel-selector，合计 3004 条请求的归属键）。
4. **total_tokens 口径**：conventions 要求"一律按 input+output 复算"，但 normalizeEvent 只在 total 为 null 时复算，源给的值直接透传（E4：999 入库）。当前真实库 0 行不一致（各适配器自觉复算），属"约定靠自觉、无守门"的架构缺口。
5. **快照与真相源**：snapshot-state 内存增量 + data_version 探测外部写，设计正确（E7）；但 day 固化在 reload 时刻，午夜无事件时不滚动（E12）。

## Gaps（本次未覆盖）

- scripts/verify-*.mjs 24 个验收脚本未逐个通读（抽读 m11/m15 相关段）；其独立复算逻辑的正确性未审计。
- test/ 34 个测试文件未逐个通读；仅定位失败用例与 torn 覆盖缺口。
- Electron 真窗视觉/DPI/穿透手感未验证（M6 手工项，记忆中本就待做）。
- 打包产物 dist/ 与安装版行为未审计（M21 已有自动化验收）。
- 性能仅做静态复杂度分析与真实库体积统计，未做压测。

## Consolidated Themes

- T1 数据完整性：跨块/跨帧状态续接是适配器协议的系统性弱点（raccoon 丢失、dsh 跳过）。
- T2 口径一致性：约定写在文档/记忆里，但入库层与计价层缺少强制守门（total 透传、cacheWrite 双计、短名合并下钻）。
- T3 重复与漂移：采集编排三处实现、deriveDimensions 两处实现，修复需多处同步。
- T4 资源与规模：ingest_run 无保留策略（21.9 万行/2 天，16MB+9.7MB 索引）、workbuddy 游标 O(n²)、报表全量拉行。
- T5 边界防护：recap days、POST body、负数 token、SQL 变量上限等输入校验不完整。