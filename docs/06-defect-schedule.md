# 缺陷清单与修复排期：全库审计落地（D01 起）

> 状态：D01–D17 已完成（0.1.54–0.1.58，2026-11-21；D17-3 报表拉行重构按“先压测再动”约定缓做），D18–D22 已完成（0.1.96–0.1.99，2026-11-23），D23–D41 已全部完成（0.1.112–0.1.117）。2026-11-26 对 0.1.117 复审新增 D42–D45 修复排期（R6，已完成 0.1.118）。**2026-12-01 对 0.1.161 全库复审新增 D117–D174、S24–S28、A16–A22，见第十节；R15 的 D117/D118/D119/D122 已完成（0.1.162），R16 的 D120/D121/D123/D124/D128/D129/D134/D135/D141 已完成（0.1.163），R17 的 D125/D126/D136–D150 已完成（0.1.164），R18 的 D130–D133/D151–D155/D162–D166 已完成（0.1.165），R19 的 D127/D156–D161 已完成（0.1.166）；R20（0.1.167）与 D167 前缀哈希检查点、S25–S28 风险收敛（0.1.168）已完成；A17a（0.1.169）已完成 ingest 提交单元，A16/A17b 按迁移计划待续。** 2026-12-02：A16（0.1.172）与 A17b（0.1.173）均已收口，迁移计划四个阶段全部完成。** 本文按 04 排期卡格式整理为项目缺陷文档，验收标准可独立复算。历史基线数字为 2026-11-21 只读快照（真实库 `~/.lens/lens.db`），会随使用漂移，验收时以同一时刻复算值为准，不硬编码本文数字。版本纪律 patch-only、push 须明确指令。

## 一、总原则

1. **先止血，后打磨。** 数据丢失类（D01/D02）与测试红灯（D04）优先；口径类次之；架构去重与边界防护随批顺手。
2. **修复必须带回归证据。** 每项缺陷的验收标准即回归测试；跨块/跨帧/边界用例补进对应 verify 脚本，独立复算不导入被测函数（沿用 24 个 verify 脚本纪律）。
3. **口径变更走重建回填。** 解析语义变更升 parserVersion 触发全量重建（raccoon v2→v3、dsh v4→v5），历史按新口径重发；入库层守门变更（D05）评估是否需迁移回填。
4. **层间组合要有验收。** 本次审计的核心教训：单层各自正确、组合偏离约定（cacheWrite 双计、短名合并下钻漏行）。新增验收覆盖"设 cacheWrite 价后金额不双计""合并行与下钻行数一致"等组合断言。
5. **实时层稳态机制不动。** 缓存失效链路（data_version）、参数规范化 key、快照增量聚合已验证正确（审计 E6/E7/E13/E14），修复只碰边界，不重构稳态。
6. **整批修完统一验证。** 多笔修复期间不逐笔跑全量验收，整批完成后统一跑 npm test + 受影响 verify 脚本（沿用 2026-10-07 工作流约定）。

## 二、缺陷总表

| 代码 | 缺陷 | 泳道 | 严重度 | 人日 | 含缓冲 | 批次 | 依赖 | 证据 |
|---|---|---|---:|---:|---:|---|---|---|
| D01 | raccoon 跨 chunk 请求静默丢失 | 数据可信 | 高 | 0.5 | 0.58 | P0 | 无 | E16 复现 |
| D02 | dsh torn 帧补全后永久跳过 | 数据可信 | 高 | 0.5 | 0.58 | P0 | 无 | E8 复现 |
| D03 | 项目短名合并后下钻漏行 | 成本与价值 | 高 | 0.5 | 0.58 | P1 | 无 | E2 复现 + 真实库 3004 条 |
| D04 | dsh badFrames 计数失效（npm test 红灯） | 数据可信 | 中 | 0.25 | 0.29 | P0 | 与 D02 同文件串行 | E19 复现 |
| D05 | total_tokens 透传 / 负数不拦截 | 数据可信 | 中 | 0.25 | 0.29 | P1 | 无 | E4/E15 复现 |
| D06 | cacheWrite 计价双计潜伏 | 成本与价值 | 中 | 0.5 | 0.58 | P1 | 无 | E3b 复现（虚高 123%） |
| D07 | recap --days N 成本窗口错位 | 产品化 | 中 | 0.25 | 0.29 | P1 | 无 | E10 复现 |
| D08 | /snapshot 午夜不滚动 day | 观测与告警 | 中 | 0.25 | 0.29 | P2 | 无 | E12 验证 |
| D09 | 采集编排三处重复 | 工程硬化 | 中 | 1 | 1.15 | P2 | D01/D02/D05 先修再抽共享 | 代码比对 |
| D10 | ingest_run 无保留策略 | 工程硬化 | 中 | 0.5 | 0.58 | P2 | 无 | 真实库 24.9 万行、表+索引占库 34.5% |
| D11 | openDatabase 无 busy_timeout | 工程硬化 | 中 | 0.1 | 0.12 | P2 | 无 | grep 确证（未并发复现） |
| D12 | CLI recap --days 边界未防护 | 产品化 | 中 | 0.1 | 0.12 | P2 | 无 | E17/E18 复现 |
| D13 | workbuddy 游标 O(n²) 全量重写 | 工程硬化 | 中 | 0.5 | 0.58 | P3 | 无 | 代码 + 游标 241.6KB |
| D14 | matrix/project 会话数跨源重复计数 | 成本与价值 | 低 | 0.25 | 0.29 | P3 | 无 | E11 复现（真实库当前 0 例） |
| D15 | qoder 读失败无 per-file 隔离 | 数据可信 | 低 | 0.25 | 0.29 | P3 | 无 | 代码对照确证 |
| D16 | Electron SSE 重连无 Last-Event-ID | 观测与告警 | 低 | 0.25 | 0.29 | P3 | 无 | 代码直读 |
| D17 | 低危观察项打包（zcode 重建 / idleSkip / 报表拉行 / 桥语义 / POST 上限） | 工程硬化 | 低 | 0.5 | 0.58 | P3 | 无 | 静态分析为主 |

> 编号续接：D18–D21（MCP 会话空闲即删、`/health` 写副作用、prune 不关 transport、Claude Code 钩子命令不可执行）
> 与 D22（重启清空 MCP 会话表、客户端拿旧 id 无路可走）原登记于 `docs/12-mcp-session-defects.md`；该文档随记忆中心移除，已于 2026-11-24 归档至 `lens-archive/2026-11-24-memory-removal/code/docs/`。上述缺陷不在本卡批次内。
> D18–D20 已修（0.1.96）、D21 已修（0.1.98）、D22 已修（0.1.99），2026-11-23 同日收口。
> 2026-11-25 复审编号从 D23 续接；新增缺陷总表、逐卡验收与 R0–R5 批次见第七节，不与以上历史工时重复计算。

以上 D01–D17 合计 6.45 人日，含 15% 缓冲 7.48 人日（逐项按 04 同款十进制四舍五入到分位后求和）。P0 = 1.25 人日（1.45 含缓冲）；P1 = 1.5 人日（1.74）；P2 = 1.95 人日（2.26）；P3 = 1.75 人日（2.03）。

> 编号说明：D04 严重度为中但列 P0——它是当前唯一测试红灯，且与 D02 同文件（decodeFrames），一并修避免两次动同一函数。P0 三项在"数据可信"泳道内串行（D01 与 D02/D04 文件面不相交，可并行）。

## 三、逐缺陷范围与验收

### D01 raccoon 跨 chunk 请求静默丢失

- 泳道：数据可信；严重度：高；批次 P0；0.5 人日。
- 快照证据（E16，合成源驱动真实适配器）：首轮读入 session + step/start + request/header（0 事件）；追加 assistant/message(usage) + step/end 后增量 events=0，但 coverage.requests=1、stepsWithUsage=1（统计与事件背离）；强制重建 events=1，证明数据在源里但增量丢失。
- 位置与机制：`src/adapters/raccoon.mjs:167`（`if (state.startedAt === null) continue;`）+ 423-450 tail 分支。step/start 在上一块、usage 在下一块时，tail 块内新建 step 状态 startedAt=null，请求被跳过且不进 skippedNoUsage；游标 offset 照常推进，下轮 unchanged 短路，永久丢失。serve 1s/5s 轮询下"step 开始与 usage 落盘分属两次读取"是常态场景。
- 范围与理由：raccoon 是日常主力源之一（真实库 1788 行为重建后全量口径），增量期间新跨块请求不入库且 reconcile 无法暴露（raccoon 无 enqueue/start/end 审计）。dsh v3 与 codebuddy 已用游标状态解决同类问题，raccoon 漏套同一模式。
- 验收标准：
  1. 游标持久化 per-file 未闭合 step 状态（startedAt / firstChunkAt / model / provider / 已发消息 ordinal），照 dsh parseState 模式；跨块请求的模型与时长完整
  2. 新增回归：构造"step/start 在首块、usage 在尾块"的两段读取，事件数与整文件重读一致（独立复算）
  3. parserVersion 2→3 触发全量重建回填；重建后真实库行数与独立扫源复算一致，源 mtime 不变
  4. coverage 的 requests 计数与产出事件数勾稽（背离即报）
- 备注：与 D09 的关系——先按现结构修 D01，D09 抽共享函数时把该修复一并带入 cli/collector 两路；不阻塞。

### D02 dsh torn 帧补全后永久跳过

- 泳道：数据可信；严重度：高；批次 P0；0.5 人日。
- 快照证据（E8）：首帧正常（1 事件）；追加 magic+3 字节 torn 帧 → badFrames=1、游标 frames=2；把 torn 替换为完整第二帧（含 1 条请求）→ 增量 events=0。
- 位置与机制：`src/adapters/dsh.mjs:457-470`（增量按 `prev.frames` 续读）+ 502-509（`frames = splitFrames(buffer).length` 把 torn 帧计入游标）。帧补全后 splitFrames 总数不变，续读起点指向其后，补全内容永不解码。dsh 每追加一批压缩成一帧，写入中途被读到是常态，丢整帧请求。
- 范围与理由：与 D01 同根因（增量切割点落在数据中间），但 dsh 的游标把"看到的帧数"当"读到的帧数"。coverage.badFrames 留痕但无自动补救。
- 验收标准：
  1. 游标改记"已成功解码帧数"（或最后成功帧的字节偏移），torn 帧不计入续读起点
  2. 新增回归：torn 帧 → 补全 → 增量必须采到补全内容（独立复算帧切分）
  3. parserVersion 4→5 触发全量重建回填；重建后真实库与独立扫源复算一致，源 mtime 不变
  4. verify:m11 增补 torn-补全用例；既有 12 项不回退
- 备注：与 D04 同文件（decodeFrames 及其调用方），同一批内串行修改。

### D03 项目短名合并后下钻漏行

- 泳道：成本与价值；严重度：高；批次 P1；0.5 人日。**2026-11-21 完成（0.1.55）：shortNameMerges 下沉 project-key.mjs 三处同源，真实库三对键下钻差额归零（5767/5512/32908），verify:m17 增 M17-9 逐项目含单元格断言。**
- 快照证据（E2 + 真实库 2026-11-21 只读复算）：合成库合并行 requests=2、下钻 totalRequests=1。真实库三对键：d-workspace-keep-one-memory 合并 5519 / 下钻 4386（漏 1133）；d-workspace-lens 5233 / 4218（漏 1015）；d-workspace-novel-selector 32908 / 32052（漏 856）；合计漏 3004 条。
- 位置与机制：`src/report/engine.mjs:520-546` 与 `src/report/matrix.mjs:158-178` 在展示层做短名合并（`lens`→`d-workspace-lens`），但 `engine.mjs:223-231` rawProjectKeysFor 下钻反查不做合并，短名原始键的行丢失。matrix 单元格下钻（project+source）同样漏。
- 范围与理由：下钻是 M17 验收过的核心交互（0.1.42 修过 proj_/盘符变体落空），短名合并是 0.1.15 引入的展示规则——两层规则不一致属回归缺口，真实库已受影响。
- 验收标准：
  1. 短名合并规则下沉为共享函数（engine 与 matrix 与下钻三处同源），或 rawProjectKeysFor 复用合并对
  2. 新增组合验收：同一快照下"合并行 requests == 下钻 totalRequests"逐项目断言（含 matrix 单元格 project+source 组合）
  3. verify:m17 增补该断言；既有八项不回退；真实库三对键下钻差额归零（以验收时刻复算为准）
- 备注：不改展示键与存储键分离的既定架构（conventions 2026-11-20），只让下钻解析认识合并规则。

### D04 dsh badFrames 计数失效（npm test 唯一红灯）

- 泳道：数据可信；严重度：中；批次 P0；0.25 人日。
- 快照证据（E19）：Node v24.15.0 `zstdDecompressSync(Buffer[28 b5 2f fd 00 01 02])` 不抛错、返回长度 0 → onBadFrame 不触发 → badFrames=0 → `test/dsh.test.mjs:396` 断言 badFrames>0 失败。npm test 267 项 266 过 1 败；源码与测试均为已提交状态（非本地改动引入）。
- 位置与机制：`src/adapters/dsh.mjs:70-84` decodeFrames 只在解压抛错时计 badFrame；运行时对 torn 帧返回空串的行为使计数失效，torn 帧被静默当空帧，与 D02 叠加时丢帧无痕迹。
- 范围与理由：覆盖审计失真；测试红灯必须归零。全帧 torn 的兜底（475 行 text.length===0 判 unreadable）仍有效，修的是计数口径。
- 验收标准：
  1. "输入非空但解码输出为空"的帧计 badFrame（或校验 zstd 帧尾 checksum，二选一以实测为准）
  2. `test/dsh.test.mjs:378` 用例转绿；npm test 267 项全绿
  3. 正常空帧（合法压缩的空内容）不误计——用真实源帧验证边界
- 备注：CHANGELOG 0.1.53 记"全量 267 项全绿"与当前红灯并存，说明是运行时行为差异（Node 版本相关）；修复后在 CHANGELOG 注明根因，不改历史条目。

### D05 total_tokens 透传 / 负数不拦截

- 泳道：数据可信；严重度：中；批次 P1；0.25 人日。**2026-11-21 完成（0.1.55）：normalizeEvent 强制 total=input+output（两列非 null）、负数 token/时长/积分/速率计坏行拒收；真实库 0 行不一致 0 负数；npm test 与 m0/m1 不回退。**
- 快照证据（E4/E15）：源给 total=999（input=100, output=10）原样入库；input=-5 也入库。真实库当前 0 行 total≠input+output（各适配器自觉复算），属"约定靠自觉、入库层无守门"。
- 位置与机制：`src/store/events.mjs:116-118` 仅 total 为 null 时复算；59-63 toInteger 只查 finite 不查负。conventions.md:39 明文"total_tokens 一律按 input+output 复算"。
- 范围与理由：未来新适配器（如待拍板的 Codex）或源格式漂移时口径失守无告警。把约定变成入库层强制不变量。
- 验收标准：
  1. input 与 output 均非 null 时 total 一律复算（源值仅作审计对照，可入 chunk_stats_json 或弃用，拍板后定）；任一为 null 时保留现行为
  2. 负数 token/时长计坏行（rows_bad）不入库，显式报告
  3. 新增单测：透传值被纠正、负数被拒；全量 npm test 与 verify:m0/m1 不回退
  4. 真实库迁移评估：当前 0 行不一致则无需回填，验收脚本断言全库 total=input+output（两列非 null 的行）
- 备注：workbuddy 透传 payload.total_tokens 是唯一现行透传源，实测与复算一致；修改后其 rows_dup/rows_new 口径不变。

### D06 cacheWrite 计价双计潜伏

- 泳道：成本与价值；严重度：中；批次 P1；0.5 人日。**2026-11-21 完成（0.1.55）：freshInput 减 cacheWrite、无独立价回落 input 价不报缺价；真实库 cost 合计 37617.3666 修复前后逐分守恒（HEAD 基线对照）；verify:m16 增 M16-9、m16/m17 复算公式同步；conventions 补记、04 受阻解除。**
- 快照证据（E3/E3b）：minimax 入库 input=26151 已含 cacheWrite=26151；无 cacheWrite 价时金额 0.0554（恰好正确，但 missingPriceFields 误报 cacheWrite 缺价）；设 cacheWrite 价 2.6 后金额 0.1234，虚高 123%。真实库 minimax 17 行 cacheWrite>0 合计 72404 token；当前 catalog 无 cacheWrite 价故金额未错。
- 位置与机制：`src/pricing/peak.mjs:102-121` bucketCost 的 freshInput=input−cacheRead（不减 cacheWrite），cacheWrite 另桶独立计费；而 minimax.mjs:159 / dsh.mjs:269 入库 input 已折入 cacheWrite。两层口径组合即双计。
- 范围与理由：`price set --cache-write` 是 CLI 帮助的合法操作，用户一设价即触发；04 排期"受阻：缓存写成本口径"的前提（所有源 cache_write 均 0/null）已被 M28 打破（minimax 有真实 cacheWrite），该项应解除受阻并先修口径。
- 验收标准：
  1. freshInput = input − cacheRead − cacheWrite（与入库"cacheWrite⊂input"口径对齐）；cacheWrite 桶只计差价（有独立价按独立价，无价回落 input 价，不报缺价）
  2. 新增组合验收：设 cacheWrite 价前后，同一 token 桶金额只按一种口径计（独立复算断言不双计）；verify:m16/m17 同步更新复算公式
  3. 真实库 cost/matrix 合计在修复前后逐分对比：当前无 cacheWrite 价，金额应不变（证明修复不扰动现行数字）
  4. conventions 补记 cacheWrite⊂input 的计价规则；04"受阻"条目更新为已解除
- 备注：reasoning⊂output 的现行处理正确，不动。

### D07 recap --days N 成本窗口错位

- 泳道：产品化；严重度：中；批次 P1；0.25 人日。**2026-11-21 完成（0.1.55）：parseRange 支持任意正整数 Nd、非法 range 抛错（API 返 400）；recap --days 14 成本窗口正确（请求 1 不含 40 天前）；CLI 帮助更新、recap --days 限正整数。**
- 快照证据（E10）：40 天前 + 今天各 1 条，`recap --days 14` 的 cost totalRequests=2（期望 1）；parseRange('14d') 返回 label=all、since=null。默认 7/30 恰好命中枚举故平时正常。
- 位置与机制：`src/cli.mjs:637` 用 `range:${days}d` 传给 buildReport，而 `src/time.mjs:28-31` parseRange 只认 today/7d/30d/all，其余静默落 all。
- 范围与理由：recap 骨架的"全源成本"行与标题窗口不符，属静默口径错误（比报错更危险）。
- 验收标准：
  1. parseRange 支持任意正整数 Nd（本地日起点，与 7d/30d 同语义），或 recap 改用 queryRecap 已算出的 since/until 显式传窗（二选一，倾向前者：CLI report 也受益）
  2. 新增回归：days=14 时窗口外事件不计入 cost；days=7/30 行为不变
  3. 非法 range 值不再静默落 all（显式报错或文档化 fallback，拍板后定）
- 备注：与 D12 同属 recap 输入面，可同批顺手。

### D08 /snapshot 午夜不滚动 day

- 泳道：观测与告警；严重度：中；批次 P2；0.25 人日。**2026-11-21 完成（0.1.57）：snapshot 注入 now 时钟、每读检查跨日 reload；注入时钟跨日回归（day/totals 归零）；m5 全绿、稳态不回退。**
- 快照证据（E12/E5）：snapshot() 不重算 day（day 仅 reload 时固化）；午夜后无新事件、无外部写、无重启时，today.day 与 totals 停留昨日，第一条今日事件 apply 才触发 reload 修正。悬浮框"今日"读数与心电图跨日清空（renderer.js beatDay 比较）受影响。
- 位置与机制：`src/realtime/snapshot-state.mjs:22-52`（reload 固化 day）、82-127（snapshot 不检查跨日）、54-80（apply 仅 rowDay!==day 时 reload）。
- 范围与理由：影响窗口是 00:00 → 当日第一条新事件之间，对夜间观察场景可见；M29 内存化快照引入的边界缺口。
- 验收标准：
  1. snapshot() 内检查 localDayKey(now)!==day 则 reload（或 collector idle tick 顺带检查，二选一以开销最小为准）
  2. 新增回归：fake 时钟或注入 now 驱动跨日，无新事件时 snapshot 的 day/totals 正确归零重算
  3. 稳态不回退：E13 类增量聚合一致性断言保留；verify:m5/m15 全绿，空闲 CPU 承诺不回退
- 备注：不动 data_version 缓存链路（已验证正确）。

### D09 采集编排三处重复

- 泳道：工程硬化；严重度：中；批次 P2；1 人日。**2026-11-21 完成（0.1.57）：ingestSource 共享编排 + deriveDimensions 入 store 单份，cli/collector 调用 hooks 保持实时行为；CLI/ingestSource/真实 collector 三路逐行一致回归；recap 不强并。**
- 快照证据（代码比对）：`src/cli.mjs:233-340` commandIngest 与 `src/realtime/collector.mjs:63-161` tick 逐字重复约 80 行（rebuild 事务分支、rotatedFiles 清理、coverage/calibration 落库、saveSourceState、recordIngestRun）；deriveDimensions 在 cli.mjs:106-134 与 collector.mjs:14-36 各一份；recap/store.mjs 是第三套骨架。
- 范围与理由：D01/D05 类修复须两处同步易漏，是本次数据丢失 bug 的结构性温床。先修 P0/P1 再抽共享，避免重构与修复互相干扰。
- 验收标准：
  1. 抽 ingestSource(db, adapter, sourceCfg, prev, hooks) 共享函数，cli/collector 调用；deriveDimensions 移入 store 层单份
  2. onCommit/onEvents/onAlert 钩子保持 collector 现有行为（ring/SSE/快照 bump 不变）
  3. 全量 npm test + verify:m0/m1/m5/m9/m11/m27/m28 全绿；CLI 与 serve 对同一临时源产出逐行一致
  4. recap 骨架不强并（事务/轮转语义不同），只复用 normalize/insert 层
- 备注：纯重构不改口径；与 D01/D02 的游标新字段一并带入共享路径。

### D10 ingest_run 无保留策略

- 泳道：工程硬化；严重度：中；批次 P2；0.5 人日。**2026-11-21 完成（0.1.57）：空转不记 run + pruneIngestRuns 每源 newest-200 + 有新增/坏行/错误全留；真实库首清 279589→7714 行、dbstat 34.3MB→1.1MB；清理后 0 新增空转、recentRuns 不回退。**
- 快照证据（真实库 2026-11-21 只读，数字漂移中）：ingest_run 248751 行（84.1% 空转），表 18.1MB + idx_ingest_source_time 11.0MB = 29.1MB，占库页面总量 84.3MB 的 34.5%；usage_event 31.0MB——审计表与业务表几乎等重。增速约 11 万行/天，一月约 330 万行。
- 位置与机制：`src/store/state.mjs:32-48` recordIngestRun 只插不删；collector 每 tick 每源一行。backup 有保留策略，ingest_run 没有。
- 范围与理由：库体积、备份时间、recentIngestRuns 查询都被空转行主导；违背 M15 资源承诺的精神。
- 验收标准：
  1. 空转 tick（rows_new/dup/bad 全 0 且无 error）不记 run 或聚合为心跳（拍板后定；倾向不记，状态已由 source_state.last_ok_at 表达）
  2. 保留策略：每源最近 N 条 + 有变更/有错误的 run 全留（N 默认值拍板，建议 200）；清理只删自家表行，不碰其他表
  3. 新增验收：连续空转采集后 ingest_run 行数不增长；有变更时 run 完整可查；清理幂等
  4. 真实库首次清理后 dbstat 复算：ingest_run 占用显著下降（以验收时刻为准）；/api/collectors 与口径视图的 recentRuns 展示不回退
- 备注：清理属中心库自身维护，不违反"源数据只读"护栏；首次清理量大会短暂持锁，与 D11 同批修。

### D11 openDatabase 无 busy_timeout

- 泳道：工程硬化；严重度：中；批次 P2；0.1 人日。**2026-11-21 完成（0.1.57）：写连接 busy_timeout=5000；并发回归（持事务 600ms 第二连接超时内成功）；m10 全绿。**
- 快照证据：grep 全仓无 busy_timeout/busyTimeout；node:sqlite 默认 0。serve 常驻写 + 用户手动 CLI（recap/price set/ingest/backup）并发写即抛 SQLITE_BUSY。机制确证，未构造并发复现（medium 置信度）。
- 位置与机制：`src/db/index.mjs:4-11` openDatabase 只设 WAL。
- 验收标准：
  1. 写连接设 PRAGMA busy_timeout（建议 5000ms；只读连接可不设）
  2. 新增并发回归：两连接同时写（一个持事务 sleep），第二个在超时内成功而非立即抛错
  3. verify:m10 备份路径不回退（VACUUM INTO 与 busy_timeout 兼容）
- 备注：一行改动 + 一个回归，随 P2 顺手。

### D12 CLI recap --days 边界未防护

- 泳道：产品化；严重度：中；批次 P2；0.1 人日。**2026-11-21 完成（0.1.57）：assertRecapDays 单一校验源四处同源；CLI exit 1 / API 400；0.5/0/-1/40000/非数字边界单测全绿。**
- 快照证据（E17/E18）：`--days 0.5` → recapDayKeys(0.5)=[] → boundsOf 读 dayKeys[0].split 抛 TypeError；`--days 40000` → IN 占位符超 SQLite 变量上限抛 too many SQL variables。server 侧 clamp 1–3650 但 CLI 只校验 >0。
- 位置与机制：`src/cli.mjs:616-617`（只校验正数）+ `src/recap/query.mjs:3-12`（无整数/上限/空数组防御）。
- 验收标准：
  1. CLI 与 server 统一校验：正整数且 ≤3650，非法值显式报错（退出码 1 / HTTP 400）
  2. queryRecap 对空 dayKeys 防御（返回空窗口而非抛 TypeError）
  3. 新增边界单测：0.5 / 0 / -1 / 40000 / 非数字全部被拒或安全降级
- 备注：与 D07 同批同文件面。

### D13 workbuddy 游标 O(n²) 全量重写

- 泳道：工程硬化；严重度：中；批次 P3；0.5 人日。**2026-11-21 完成（0.1.58）：audit Set/Map 化 + auditVersion 2（v1 就地升级不重扫）；coverageTotals 热路径免转换、仅 missing-end 时索引。3 万请求 + 3k 缺失 end 重压 fixture：空闲 tick ~121–203ms→~21ms，覆盖计数与归因前后逐项一致；m26 独立复算 8/8 不回退。**
- 快照证据：audit.enqueueIds/startIds/endIds 用数组 includes 查重（`src/adapters/workbuddy.mjs:333/340/348`），coverageTotals:189 再套 find+includes；真实库 workbuddy 游标 241.6KB（十源最大），每 tick JSON.stringify 全量重写 source_state。
- 范围与理由：日志保留约一个月（约 3.6 万请求），n 增长后每 tick 数万次线性扫描 + 大 JSON 序列化，压迫 M15 空闲 CPU<1% 承诺。
- 验收标准：
  1. 查重改 Set/对象键（游标序列化格式兼容或升 auditVersion 触发重扫，二选一以不丢覆盖审计为准）
  2. 覆盖三计数与归因结果在改造前后逐 id 一致（verify:m26 独立复算不回退）
  3. 性能证据：合成 3 万请求日志下每 tick 耗时对比（改造前/后），空闲 CPU 复测 <1%
- 备注：rotatedMissingIds 的 includes 同理顺手改。

### D14 matrix/project 会话数跨源重复计数

- 泳道：成本与价值；严重度：低；批次 P3；0.25 人日。**2026-11-21 完成（0.1.58）：json_group_array(DISTINCT) + JS Set 跨源/短名合并去重，requests/tokens 不变；跨源同 id 回归 sessions=1，M17-10 增断言，m17 10/10。**
- 快照证据（E11）：同 session_id 跨源 a/b 各 1 条，matrix sessions=2（真实唯一 1）。真实库当前跨源同 id 为 0 例（2026-11-21 复算），属潜伏口径错误；qoder 系两源共用 uuid 空间，未来可能命中。
- 位置与机制：`engine.mjs:474/508`、`matrix.mjs:83/148` COUNT(DISTINCT session_id) 按 source×project 分组后相加。
- 验收标准：
  1. 合并后对 session_id 去重计数（SQL 外层 COUNT(DISTINCT) 或 JS Set，以与现分组结构最小改动为准）
  2. 新增回归：跨源同 id 场景 sessions=1；单源场景数字不变
  3. verify:m17 会话数断言同步；requests/tokens 不受影响
- 备注：短名合并路径的 sessions 相加同理。

### D15 qoder 读失败无 per-file 隔离

- 泳道：数据可信；严重度：低；批次 P3；0.25 人日。**2026-11-21 完成（0.1.58）：增量/rebuild 两路 try/catch 隔离，失败文件不进 scannedFiles/游标（rebuild 删冻结条目下轮整读），coverage.unreadableFiles 计数；故障注入回归绿，m3 11/11、qoder-desktop 16/16 不回退。**
- 快照证据（代码对照）：`src/adapters/qoder.mjs:160/177` readChunk 无 try/catch；dsh.mjs:445-455 与 raccoon.mjs:350-356 均有隔离。单文件读失败（权限/占用/瞬时 IO）→ 整源 readIncremental 抛出 → 游标不推进、整源停摆到下轮。
- 验收标准：
  1. 照 dsh unreadable 集合模式隔离读失败文件：失败文件不进 scannedFiles、不写游标、下轮重试；其余文件正常入库
  2. 新增故障注入回归：一文件不可读时其余文件事件照常产出，coverage 显式计读失败
  3. verify:m3 / verify:qoder-desktop 不回退
- 备注：重建路径（177 行）同样加隔离，避免 purge 掉补不回的文件（沿用 dsh 教训）。

### D16 Electron SSE 重连无 Last-Event-ID

- 泳道：观测与告警；严重度：低；批次 P3；0.25 人日。**2026-11-21 完成（0.1.58）：主进程记录 usage seq 重连带 Last-Event-ID；根因修在 RingBuffer.since——超前于本 boot 的 id 判为重启前旧 id 回放全量（否则 serve 重启后重连饿死），客户端纯 max。真实 ring stub 回归：补发恰好一次、重启后新帧可达；m6/m20 clients=1 口径不变。**
- 快照证据（代码直读）：`desktop/main.mjs:269` startAlertStream 的 http.get 无 Last-Event-ID 头；serve `/events` 支持补发（server.mjs:124-127）但桌面不用。serve 重启或断线期间 usage/alert 帧丢失；悬浮框今日读数靠 /snapshot 轮询兜底，告警徽标会漏。
- 验收标准：
  1. 主进程记录最后收到的 usage seq，重连时带 Last-Event-ID；ring 容量外的缺口由 /snapshot 预填兜底（现行机制）
  2. 新增回归（stub SSE 源）：断线重连后补发帧恰好一次、不重复（渲染端 streamKeys 去重已有）
  3. verify:m6/m20 的 clients=1 口径不变（仍是主进程单连接）
- 备注：alert 帧无 seq，重连缺口靠 /api/alerts 拉取兜底（renderAlerts 已有），不新增协议。

### D17 低危观察项打包

- 泳道：工程硬化；严重度：低；批次 P3；0.5 人日（整包）。**2026-11-21 完成 1/2/4/5（0.1.58）：zcode header 身份检测重建+purge 限定前缀；/health bootId + idleSkip tickToken 纳入；isTrustedSenderUrl 锚定 renderer 根；POST 流式 413。各项聚焦回归绿，m20 静态审计 10/10 不回退。第 3 项（报表拉行重构）按"先压测再动"约定缓做。**
- 内容（各项独立可拆，拍板后可单独降级不做）：
  1. zcode 无 rebuild/轮转路径：源库被外部重建时水位失效、旧事件残留。加源库身份检测（如 file header change counter 或 mtime+size 突变）触发水位重置与按 raw_ref 清理。
  2. idleSkip 依赖 lastSeq 单调：serve 重启归零再涨回旧值会误判跳过约 30s。/health 暴露 bootId（或 startedAt），tickToken 纳入。
  3. latency/heatmap/hourly 全量拉行到 JS、rawProjectKeysFor 全表 DISTINCT：range=all 时 6.8 万行线性放大。改 SQL 聚合/限定列（先压测再动，无实测证据不重构）。
  4. isTrustedSenderUrl 用 includes 而非锚定前缀：改 startsWith(自家 renderer 根)。攻击面极小，属语义收紧。
  5. POST body 上限在 'end' 才检查：data 事件累计超限即 destroy。回环+桥已限 64KB，属纵深防御。
- 验收标准：每项一个聚焦回归；3/4/5 不改变现有白名单与 CSP 口径（verify:m20 静态审计不回退）；1/2 补边界用例。
- 备注：本包是"观察项"性质，若工期紧张可整包缓做，不阻塞 P0–P2。

## 四、批次与开工建议

| 批次 | 内容 | 人日（含缓冲） | 理由 |
|---|---|---:|---|
| P0 止血 | D01 + D02 + D04 | 1.25（1.45） | 数据丢失 + 测试红灯；D01 与 D02/D04 文件面不相交可并行，D02/D04 同文件串行 |
| P1 口径 | D03 + D05 + D06 + D07 | 1.5（1.74） | 报表可信度；D03 真实库已受影响；D06 解除 04"缓存写受阻"前提 |
| P2 架构与边界 | D09 + D10 + D11 + D08 + D12 | 1.95（2.26） | 去重防复发 + 资源保留 + 并发守门 + 时间/输入边界 |
| P3 打磨 | D13 + D14 + D15 + D16 + D17 | 1.75（2.03） | 性能与低危观察项，可整批或拆散随批顺手 |

- 每批完成：npm test 全绿 + 受影响 verify 脚本全绿 + 新增回归用例；整批统一验证（不逐笔跑全量）。
- 版本：每批一个 patch（0.1.54 起），CHANGELOG 记缺陷编号与根因；D01/D02 的 parserVersion 升级在 CHANGELOG 显式标注"触发全量重建"。
- 提交：英文 conventional commit（fix/refactor），按缺陷分组；push 等明确指令。
- 记忆层：每批收尾 kom log 更新焦点；本文落地后在 04 排期"可选与受阻"更新缓存写条目状态。

## 五、护栏（沿用 04 第六节，修复期间不破）

- 采集只读：不写/不迁移/不删除任何源数据文件，采集前后 mtime 不变（D01/D02 重建回填同样只读源）
- 隐私最小化：不存消息正文/密钥/完整提示词（D13 游标改造不得把正文带入游标）
- 回环绑定：serve 仅 127.0.0.1，CSP connect-src 'none'（D16/D17 不放宽）
- 口径不混：真实/估算/近似/积分分列，跨源 token 不直接加总（D05/D06 是强化不是放宽）
- 版本纪律：只自裁升 patch，minor/major 与 push 须明确指令
- 本地自包含：禁 CDN/远程加载

## 六、证据与复算

- 审计证据链：`docs/audit-2026-11-21/research/`（final 报告 + dim01–04 + evidence.json 14 条 verified + sources/read-*.json 原始实验输出 + qa 验证报告 full）。
- 复现脚本：会话临时目录 `.box-agent-scratch/audit-captures.mjs`（E1–E19 驱动真实模块代码）；本文快照数字以 2026-11-21 只读复算为准，验收时同一时刻重算，不硬编码。
- 置信度分级：高 = 运行时复现/真实库统计（D01–D08、D10、D12–D14）；中 = 机制确证未复现（D11、D15、D16）；低/观察 = 静态分析（D17 之 3）。
- 未覆盖项（审计缺口，修复时不得声称已验证）：24 个 verify 脚本内部正确性、Electron 真窗视觉/DPI、打包产物、性能压测。

## 七、2026-11-25 全库复审修复排期（D23–D41）

> 基线：`master@1240f1a`，`package.json` 版本 0.1.111，工作树干净。四路完整阅读采集/入库、报表/定价、服务/桌面、数据库/复盘及对应测试，再由两个独立验证者反证。本轮为源码优先审查，未运行项目测试、真实采集或浏览器利用；标准库语义探针只核验 URL 归一化、`slice(NaN)` 与日期溢出，不导入项目代码。实施前若 HEAD 或相关文件变化，必须先重锚证据。

### 7.1 优先级与执行原则

1. **P0**：静默丢数据或核心监控永久停摆；先修，未通过回归不得进入其他批次。
2. **P1**：核心数据、金额、积分、账单或安全边界错误；按数据安全、口径、复盘、安全边界顺序推进。
3. **P2**：输入边界、资源增长、配置并发与纵深防御；不阻塞 P0/P1，但不得在修复中扩大问题。
4. **先红后绿**：每卡先在沙箱临时库/临时源目录建立失败回归，再改实现；禁止直接改真实 `~/.lens` 或编辑器源库。
5. **同卡闭环**：实现、单元测试、独立验收、CLI/API/UI 受影响契约一次完成；不只修存储层而留下展示层旧口径。
6. **批次提交**：每批针对性验证通过后统一跑 `npm test` 与受影响 verify；提交信息按 D 编号分组。版本在执行时按当时 patch 号递增，不在本文预占版本号；push 仍等明确指令。

### 7.2 新增缺陷总表

| 代码 | 缺陷 | 泳道 | 严重度 | 人日 | 含缓冲 | 批次 | 依赖 | 当前证据 |
|---|---|---|---:|---:|---:|---|---|---|
| D23 | raccoon 轮转重建误删未重读文件 | 数据可信 | P0 | 0.5 | 0.58 | R0 | 无 | 405 单测＋M0/M5/M9/M15/M18 |
| D24 | 采集 tick 异常后永久停摆 | 观测与告警 | P0 | 0.5 | 0.58 | R0 | 无 | 405 单测＋M0/M5/M9/M15/M18 |
| D25 | 轮转先删后读且删除/重插不原子 | 数据可信 | P1 | 1 | 1.15 | R1 | D23 | R1 回归＋M0/M1/M9/M28/CA |
| D26 | 非法备份保留值删光快照 | 数据可信 | P1 | 0.25 | 0.29 | R1 | 无 | R1 回归＋M10/M39 |
| D27 | 缓存读缺价按 0 计却显示已定价 | 成本与价值 | P1 | 0.25 | 0.29 | R2 | 无 | 计价与覆盖率双路径确认 |
| D28 | 不同积分单位跨源直接相加 | 成本与价值 | P1 | 0.5 | 0.58 | R2 | 无 | 三处汇总确认 |
| D29 | 峰谷规则时区与节假日口径失效 | 成本与价值 | P1 | 0.5 | 0.58 | R2 | D27 | 价目元数据与实现不一致 |
| D30 | 账单受时间筛选却声明不受影响 | 成本与价值 | P1 | 0.25 | 0.29 | R2 | 无 | engine/billing 契约冲突 |
| D31 | CLI 与 serve 并发复盘双计 | 数据可信 | P1 | 0.5 | 0.58 | R3 | D32 | 游标读—写竞态确认 |
| D32 | 复盘同名会话合并与轮转识别不可靠 | 数据可信 | P1 | 1 | 1.15 | R3 | 无 | 会话主键与游标字段确认 |
| D33 | SQLite 来源换库后旧水位漏采 | 数据可信 | P1 | 0.5 | 0.58 | R1 | 无 | R1 回归＋M2/Qoder 积分 |
| D34 | 等长或增大同路径重写漏读 | 数据可信 | P1 | 1 | 1.15 | R1 | D25 | R1 回归＋M1/M3/M9/M28/CA |
| D35 | 回环 HTTP 接口缺少统一来源校验 | 安全边界 | P1（中危） | 1 | 1.15 | R4 | 无 | 路由与信任边界确认 |
| D36 | 超大 Nd 静默退化为全量查询 | 产品化 | P2 | 0.25 | 0.29 | R4 | 无 | 日期溢出语义探针 |
| D37 | 导出路径可覆盖活跃数据库 | 数据可信 | P2 | 0.25 | 0.29 | R1 | 无 | R1 回归＋M19 |
| D38 | 配置跨进程读改写丢更新 | 工程硬化 | P2 | 0.5 | 0.58 | R4 | 无 | 四个保存函数同形 |
| D39 | 妙手部分库失败被吞掉 | 观测与告警 | P2 | 0.25 | 0.29 | R5 | 无 | discover/read 错误丢弃 |
| D40 | ingest_run 错误审计无限增长 | 工程硬化 | P2 | 0.25 | 0.29 | R5 | 无 | 保留条件永久排除 error |
| D41 | IPC 编码点段绕过路由白名单 | 安全边界 | P2（低危） | 0.25 | 0.29 | R4 | D35 | URL 归一化语义探针 |

合计 **19 卡、9.5 人日、含逐卡 15% 缓冲 10.98 人日**。缓冲按每卡四舍五入到分位后相加，不对总工时一次性四舍五入。V01–V06 待验证候选不计入上述工时。D23/D24 已完成并提交（0.1.112）；D25/D26/D33/D34/D37 已完成（0.1.113）；D27–D41 已完成（0.1.114–0.1.117）。

### 7.3 批次与开工顺序

| 批次 | 内容 | 人日（含缓冲） | 出口条件 |
|---|---|---:|---|
| R0 止血 | D23 + D24 | 1.0（1.16） | 重建不再误删；注入异常后下一轮仍运行 |
| R1 数据安全 | D25 + D26 + D33 + D34 + D37 | 3.0（3.46） | 替换原子、换库可识别、备份不会误删、导出不伤库 |
| R2 成本口径 | D27 + D28 + D29 + D30 | 1.5（1.74） | 成本、积分、峰谷、账单四处契约一致 |
| R3 复盘可靠性 | D32 → D31 | 1.5（1.73） | 会话不串号；双进程采集不重复计数 |
| R4 安全与输入边界 | D35 + D36 + D38 + D41 | 2.0（2.31） | 回环鉴权、范围输入、配置并发、桥白名单闭环 |
| R5 可观测与资源 | D39 + D40 | 0.5（0.58） | 部分失败可见；错误历史有界且保留状态变化 |

依赖检查：D25 依赖 D23；D29 依赖 D27；D31 依赖 D32；D34 依赖 D25；D41 依赖 D35。其余卡片可独立开始。同一批次内遇到共享文件按依赖顺序串行，不并发改同一函数。

### 7.4 逐缺陷范围与验收

#### D23：raccoon 轮转重建误删未重读文件

- 状态：已完成（0.1.112，待发布）。
- 泳道：数据可信；严重度：P0；批次：R0；依赖：无。
- 现状：`src/adapters/raccoon.mjs:438-441` 在非轮转文件未变时跳过，却在 `:563` 将全部文件列入 `scannedFiles`；`src/store/ingest.mjs:89-95` 与 `src/store/events.mjs:245-263` 删除全部 scannedFiles 旧事件，只插回本轮重读文件。任一文件轮转即可让其他会话历史静默消失。
- 范围：修正 raccoon 增量/重建分支，补审计字段；若历史键或解析语义不变，不升 parserVersion。提供受控全量重建路径，让仍存在于源目录的历史可回填。
- 验收标准：
  1. 构造 A 轮转、B 未变的两文件夹具，重建后 A、B 事件集合与整文件独立重扫一致。
  2. 构造 B 读取失败，B 旧事件必须保留且不进入本轮清理集合；下轮恢复后只补差额。
  3. `scannedFiles` 的每个文件都必须在本轮成功完成全量读取并建立新游标。
  4. 源文件 mtime 不变；`rowsRemoved`、重建前后事件数与 coverage 可勾稽。

#### D24：采集 tick 异常后永久停摆

- 状态：已完成（0.1.112，待发布）。
- 泳道：观测与告警；严重度：P0；批次：R0；依赖：无。
- 现状：`src/realtime/collector.mjs:42-87` 无 `try/finally`；`src/cli.mjs:703-715` 接受小数 `errorRateWindow`，进入 `src/alerts/rules.mjs:75` 的 SQL `LIMIT` 后可抛错。异常后 `ticking=true` 且不再排下一轮，全局异常兜底只打印日志。
- 范围：校验告警数值；为 tick 建异常边界和 finally 调度；补停止/在途 tick 生命周期测试。
- 验收标准：
  1. `errorRateWindow`、`errorRateMinSample` 只接受约定范围内的正整数；0.5、负数、NaN、Infinity、超大数据全部拒绝。
  2. 分别注入 adapter、告警计算、告警写入、prune、onAlert 回调异常，下一轮仍按 active/idle 间隔运行。
  3. 异常时状态可观测，`ticking` 最终为 false；不重复并发 tick。
  4. stop 在 tick 中途调用时，等在途结束再关库，不出现写已关闭连接。

#### D25：轮转先删后读且删除/重插不原子

- 状态：已完成（0.1.113）。
- 泳道：数据可信；严重度：P1；批次：R1；依赖：D23。
- 现状：WorkBuddy、MiniMax、raccoon、CodeArts 均先登记 `rotatedFiles` 再读文件；打开失败后仍可能返回轮转集合。`src/store/ingest.mjs:102-105` 先提交删除，再独立插入，读失败或进程退出会丢历史。
- 范围：统一“轮转替换提交”契约；清理与重插共用事务；只有成功读取的文件才允许替换。保留 dsh/qoder 已有的 unreadable 隔离原则。
- 验收标准：
  1. 四类适配器各构造“检测到轮转后打开失败”，旧事件与旧游标保持不变，run 显式报告失败。
  2. 插入阶段注入异常，删除全部回滚，不出现只删不插的中间状态。
  3. 文件在读取后、提交前消失或替换，按一致快照读取；无法证明一致性时拒绝替换。
  4. 进程在事务提交前终止，重启后旧数据仍可读；提交后重启，新数据完整。

#### D26：非法备份保留值删光快照

- 状态：已完成（0.1.113）。
- 泳道：数据可信；严重度：P1；批次：R1；依赖：无。
- 现状：`src/store/backup-worker.mjs:30` 将非法 `keep` 转成 `NaN`；`src/store/backup.mjs:78` 的 `slice(NaN)` 从 0 开始删除，包含刚生成的快照。
- 范围：worker 与 CLI 共用保留数解析；非法值禁用本次备份并暴露错误，不进入 prune。
- 验收标准：
  1. `"x"`、空串、负数、小数、NaN、Infinity、超安全整数均拒绝或明确归一，绝不产生 `NaN`。
  2. 非法保留值下已有快照字节数不变，本次不生成“成功后立即删除”的快照。
  3. 合法 0 仍保持“删除全部 Lens 快照”的既有显式语义；无关文件不动。
  4. `/health` 或 CLI 能指出非法配置字段与原因。

#### D27：缓存读缺价按 0 计却显示已定价

- 状态：已完成（0.1.114）。
- 泳道：成本与价值；严重度：P1；批次：R2；依赖：无。
- 现状：`src/pricing/peak.mjs:115-131` 对 cacheRead 缺价记 0；`src/report/cost.mjs:134-142` 仍把全部 token 计入 priced。手工价只填 input/output 即可触发。
- 范围：采用“cacheRead 无独立价时回落 input 价”的既定子集策略；同步 cost、matrix、billing 的 missing/priced 统计与测试。
- 验收标准：
  1. input 100 万、cacheRead 90 万、input 单价 2 元、无 cacheRead 价时，金额为 2 元而非 0.2 元。
  2. cacheRead 有独立价时按独立价计，不与 input 双计。
  3. `pricedTokenRatio`、`missingPriceFields`、partial 标记在三种价格组合下一致。
  4. 内置 catalog 与现有手工价回归金额不回退。
- 落地：cost/matrix/billing 共用缺价回落；只有全部 token 子集有价才计入完全定价，部分缺价保留已知金额并标记 partial。

#### D28：不同积分单位跨源直接相加

- 状态：已完成（0.1.114）。
- 泳道：成本与价值；严重度：P1；批次：R2；依赖：无。
- 现状：`src/report/cost.mjs:276`、`src/report/matrix.mjs:295`、`src/report/billing.mjs:114` 忽略 `credit_unit` 直接累加。
- 范围：API 增加按单位分桶结果；只有一个单位时保留标量合计，多单位时标量为 null；CLI/MD/CSV/UI 同步展示。
- 验收标准：
  1. qoder-credit 10 与 codebuddy-credit 20 不同时显示无单位的 30。
  2. 单单位场景标量值与旧值一致；纯积分行仍保留 0 请求/0 token。
  3. 导出水印与字段说明明确单位；前端不把 null 格式化为 0。
  4. cost、matrix、billing 对同一快照的分单位结果一致。
- 落地：纯积分项目纳入项目与矩阵；项目筛选并查 usage/credit；单单位也显示单位标签；动态单位键使用无原型对象，CLI/桌面 CSV 防公式前缀，Markdown 清除控制字符。

#### D29：峰谷规则时区与节假日口径失效

- 状态：已完成（0.1.114）。
- 泳道：成本与价值；严重度：P1；批次：R2；依赖：D27。
- 现状：`pricing/catalog.json:28-32` 指定 Asia/Shanghai 与不含法定节假日；`src/pricing/peak.mjs:65-73` 只按星期/小时，`src/report/cost.mjs:24,39-40` 使用报表时区。
- 范围：按每条 peakRule 的 timezone 分桶；引入可评审节假日数据；无法覆盖的年份明确标注估算限制。
- 验收标准：
  1. 同一时刻切换报表 timezone，DeepSeek 峰谷判定不因报表时区改变。
  2. 2026-10-01 北京 10:00 按价目表“不含法定节假日”归 offpeak，不按周四高峰计。
  3. 工作日 09:00/12:00、14:00/18:00 边界逐分钟测试，区间仍为左闭右开。
  4. 无节假日数据或其他规则时区不静默套用；输出标注实际采用的日历版本。
- 落地：`pricing/holidays.json` 收录 2026 年法定节假日及调休；`excludeHolidays` 默认开启，仅 Asia/Shanghai 且发布年份内判定假日，其他时区或年份返回未覆盖。日历来源：[国务院办公厅 2026 年部分节假日安排](https://www.scanju.gov.cn/gongkai/show/a1d717b45ce2a1665171c75d924488a5.html)。

#### D30：账单受时间筛选却声明不受影响

- 状态：已完成（0.1.114）。
- 泳道：成本与价值；严重度：P1；批次：R2；依赖：无。
- 现状：`src/report/engine.mjs:810-817` 传含时间 clause，`src/report/billing.mjs:143-159` 执行过滤，`:286` 却声明不受顶部时间筛选影响。桌面只是主动去掉 range。
- 范围：billing 统一忽略时间范围；source/model/project/status 等维度过滤保留。CLI/API 对冲突参数给明确行为说明。
- 验收标准：
  1. 10 月、11 月各 100 元，11 月传 `range=7d` 仍返回两个月完整账单。
  2. 上月同期、当月预测、环比使用相同完整月度口径。
  3. source/model/project/status 过滤仍逐项生效。
  4. CLI JSON、MD、CSV 与 API metadata 的 range/note 不互相矛盾。
- 落地：engine 对 billing 使用 `includeTime:false`，usage/credit 共用维度过滤；导出水印同步为 all；CSV 以 `period_type=month/year` 和 `period` 展平两类账单。

#### D31：CLI 与 serve 并发复盘双计

- 状态：已完成（0.1.115）。
- 泳道：数据可信；严重度：P1；批次：R3；依赖：D32。
- 现状：`src/recap/store.mjs:232-260` 在循环外读游标，`:145-169` 按存量累加；两个进程读到同一旧 offset 后串行提交会重复计数。循环末尾无条件保存整个游标还会覆盖对方进度。
- 范围：事务内重读并 CAS 校验游标，或跨进程采集锁；每文件提交只发布本文件变化，不整对象覆盖。
- 验收标准：
  1. 两个进程同时采集同一 100 行夹具，最终 messages/tools/files 与单进程独立扫源一致。
  2. 两者读取不同文件时仍都能完整入库，不因全局锁产生丢批。
  3. 注入提交前竞争，失败方重读最新游标且不重复累加。
  4. busy_timeout 只作为等待机制，不作为正确性依据。
- 落地：每文件事务内重读并比较完整游标条目，竞争时回滚重试；提交只合并当前文件，删除循环末尾的整游标覆盖。双连接与双进程回归均通过。

#### D32：复盘同名会话合并与轮转识别不可靠

- 状态：已完成（0.1.115）。
- 泳道：数据可信；严重度：P1；批次：R3；依赖：无。
- 现状：`src/qoder/scan.mjs:43` 仅用文件名作 sessionId；`src/recap/store.mjs:55-68,130-169` 按 sessionId 合并/删除；`:240-271` 仅以 size 判重建，同大小替换直接跳过，增大替换拼接旧尾。
- 范围：以 relPath 或稳定全局会话 ID 作为复盘文件身份；新增文件身份与边界锚点；按 expand–migrate–contract 处理历史主键。已碰撞历史提供显式 rescan，不在迁移中猜分界。
- 验收标准：
  1. 不同目录同名会话各自计数，项目、模型、待办与文件编辑不互相覆盖。
  2. 同大小替换和增大替换均从 0 重扫，并只清理该文件旧数据。
  3. 正常 append 保持增量，不重复累计；半行尾部下轮重读。
  4. 迁移可重复执行；旧库升级后行数与显式 rescan 结果一致，无法可靠回填的碰撞数据明确列出。
- 落地：`qoder:<relPath>` 作为唯一 `session_id`，basename 仅作 `display_session_id`；v1 迁移保留唯一历史，碰撞行标记 `legacyAmbiguous` 并退出统计，`migration` 报告列出碰撞/缺失文件。替换检测采用身份、头/尾锚点、mtime/ctime 与完整旧前缀 SHA-256；正常 append 仍只解析新增行，但会重读旧前缀做完整性校验。

#### D33：SQLite 来源换库后旧水位漏采

- 状态：已完成（0.1.113）。
- 泳道：数据可信；严重度：P1；批次：R1；依赖：无。
- 现状：`src/adapters/qoder-credits.mjs:98-123` 只有 updated_at 水位；同路径换为最大时间更低的库会查询为空。`src/adapters/zcode.mjs:134-136` 优先采用 discover 阶段身份，存在读窗口竞态。
- 范围：读取连接内获取一致身份；为 credit_event 增加与 usage_event 对等的重建清理；discover 只做可用性探测，不作为身份真源。
- 验收标准：
  1. 水位 10000 后替换为最大 updated_at 2000 的新库，新库全部轮次被采集，旧库残留积分被清理。
  2. discover 与 read 之间替换文件，读取身份与查询结果来自同一快照。
  3. 正常 append 不触发全量重建；同毫秒/重叠边界靠唯一键去重。
  4. usage 与 credit 重建在同一事务内完成，失败整体回滚。

#### D34：等长或增大同路径重写漏读

- 状态：已完成（0.1.113）。
- 泳道：数据可信；严重度：P1；批次：R1；依赖：D25。
- 现状：WorkBuddy、MiniMax、raccoon、Qoder 主要用 `size < offset` 判轮转；新文件增长到旧 offset 以上后会从旧位置续读，新前缀漏掉、旧后缀保留。
- 范围：复用 D25 的替换提交契约，增加文件身份、头锚点与旧 offset 边界锚点；正常 append 不承担全历史哈希成本。
- 验收标准：
  1. 分别构造等长、更大、更小的同路径替换，三类均从 0 重扫并替换旧事件。
  2. 替换文件头与旧文件相同但 offset 边界内容不同，仍能识别。
  3. 正常 append 只读新增字节，游标与事件幂等。
  4. 源文件只读；新增锚点不包含正文、提示词或密钥。

#### D35：回环 HTTP 接口缺少统一来源校验

- 状态：已完成（0.1.116）。
- 泳道：安全边界；严重度：P1（中危）；批次：R4；依赖：无。
- 现状：`src/realtime/server.mjs:261-269` 仅保护定价写接口；`:392-473` 的读取与 collectors/interval/mute 写接口未统一校验。DNS rebinding 或跨源简单 POST 在浏览器策略允许时可读敏感标识或改变监控配置。
- 范围：所有非静态路由统一 Host/Origin/Sec-Fetch-Site 校验；引入每 boot 随机 token，由桌面主进程安全传递；MCP 接入同步升级，token 不进 URL、日志和导出文件。
- 验收标准：
  1. 恶意 Host、跨源 Origin、`Sec-Fetch-Site: cross-site` 的 GET 与 text/plain POST 全部拒绝。
  2. 无 token 的本机请求不能读取 query/recap/snapshot 或修改 collectors/mute。
  3. 桌面悬浮框、设置页、独立 report 与 MCP 的已授权路径功能不回退。
  4. token 轮换后旧 token 失效；错误日志不回显 token。
  5. 在隔离 loopback 环境完成 DNS rebinding 场景验证，不以静态扫描代替利用验证。
- 落地：路由入口先做来源守卫；受保护路由以 timing-safe Bearer 或 HttpOnly Cookie 校验 boot token。`/health` 保持公开但不含 token；`/report` 下发同源 Cookie；桌面从 `serve-auth.json` 动态读取，`lens mcp` stdio 代理为编辑器注入 Header。真实 Electron/CDP 将 `evil.example` 映射至 loopback 并观测 403。

#### D36：超大 Nd 静默退化为全量查询

- 状态：已完成（0.1.116）。
- 泳道：产品化；严重度：P2；批次：R4；依赖：无。
- 现状：`src/time.mjs:33-38` 接受任意数字串，`startOfLocalDay` 在日期溢出后返回 null，`since=null` 等价于 all。
- 范围：Nd 限制为安全整数且不超过统一上限；转换结果必须有效；CLI/API 返回明确错误。
- 验收标准：
  1. `999999999999999999999d`、超大安全整数、前导零异常值不再静默变 all。
  2. 合法 1d/7d/30d/3650d 边界保持本地自然日语义。
  3. CLI 非零退出，API 400，错误信息包含 range。
  4. 非法 since/until 与非法 Nd 使用同一错误分类。
- 落地：`RangeInputError` 统一承载 Nd、日期、顺序、时区与 DST 空档错误；无时区墙钟时间转换后回读本地分量，避免不存在的本地时间被归一化。

#### D37：导出路径可覆盖活跃数据库

- 状态：已完成（0.1.113）。
- 泳道：数据可信；严重度：P2；批次：R1；依赖：无。
- 现状：`src/cli.mjs:508-522` 直接 `writeFileSync`，report/digest/recap 的 `--out` 可与活跃 `--db` 同路径，截断 SQLite 主文件。
- 范围：解析路径别名并拒绝数据库、WAL/SHM、配置与采集源路径；导出先写临时文件再原子替换。
- 验收标准：
  1. `--out` 等于 `--db` 的相对/绝对/大小写/链接别名均拒绝，数据库完整性不变。
  2. `--out` 指向 db-wal/db-shm 或配置文件时拒绝。
  3. 合法导出在写入失败时不留半文件，不破坏已有同名导出。
  4. CLI 返回可读错误且非零退出。

#### D38：配置跨进程读改写丢更新

- 状态：已完成（0.1.116）。
- 泳道：工程硬化；严重度：P2；批次：R4；依赖：无。
- 现状：`src/config.mjs:102-151` 四个保存函数均为跨进程“读—改—rename”；并发修改不同字段时后写覆盖先写。
- 范围：集中配置写入路径，加跨进程锁或 CAS 重试；锁内重读、合并、原子写。
- 验收标准：
  1. 两个进程同时修改 source enabled 与 alert muted，最终配置同时包含两笔更新。
  2. 修改不同 source、不同模型映射与 realtime 字段不互相覆盖。
  3. 进程在锁持有期间退出后，锁可恢复且不永久卡死。
  4. 半写配置不会被当成完整配置发布；损坏文件保留可诊断信息。
- 落地：`mutateConfig` 用 `lens.config.json.lock.sqlite` 的 `BEGIN IMMEDIATE` 作跨进程写锁，锁内重读合并并原子 rename；SQLite 在进程退出后释放 OS 锁，坏 JSON 在写临时文件前拒绝并保留原字节。
- 补充（0.1.170）：锁自身有竞态。`CREATE TABLE IF NOT EXISTS config_lock` 原先在 `BEGIN IMMEDIATE` 之前执行，建表自成一个写事务，不在随后那把锁的保护范围内；多进程同时初始化锁库时 `busy_timeout` 只管 SQLITE_BUSY、管不到 SQLITE_READONLY，输掉竞争的一方直接抛错而不是排队。改为先取锁再建表，并对 SQLITE_BUSY/LOCKED/READONLY 按主结果码做 5 次 20ms 有界重试；SQLITE_CANTOPEN 这类硬失败不重试，原样抛出。

#### D39：妙手部分库失败被吞掉

- 状态：已完成（0.1.117）。
- 泳道：观测与告警；严重度：P2；批次：R5；依赖：无。
- 现状：`src/adapters/miaoshou.mjs:235-241` 的 discover errors 在至少一个健康库存在时被丢弃；`:275,349` 的探测/读取异常静默 continue，run 仍可能无 error 并更新 last_ok_at。
- 范围：保留健康库结果，同时把失败库、错误原因和扫描完整度纳入 run/coverage/health；区分“部分成功”与“完整成功”。
- 验收标准：
  1. 两库中一库锁死或 schema 漂移，健康库事件照常入库，失败库显式可见。
  2. 部分成功不把 last_ok_at 标记为完整成功；恢复后状态转换可追踪。
  3. 全部库失败时 source 状态为不可用，不静默显示正常。
  4. 错误文本不含消息正文或凭据。
- 落地：失败统一为 `{file,stage,reason}` 并脱敏；coverage 记录库总数、已扫描数、失败数与 outcome。部分成功保留健康库结果和坏库旧游标，但不推进完整成功时间；collectors/桌面/报表页显示部分失败、完整度和最近错误。

#### D40：ingest_run 错误审计无限增长

- 状态：已完成（0.1.117）。
- 泳道：工程硬化；严重度：P2；批次：R5；依赖：无。
- 现状：`src/store/ingest.mjs:76-80,142-147` 每轮失败都写 run；`src/store/state.mjs:65-76` 的保留条件永久排除 error。5 秒轮询下单一错误源每天约新增 1.7 万行。
- 范围：以错误指纹聚合重复失败，保留最近错误、状态转换与有意义的数据变更；同一指纹只保留 1 条活动聚合记录，每源硬上限 200 条。取代 D10“所有 error 永久全留”的旧策略。
- 验收标准：
  1. 同一不可用源连续 24 小时只更新同一指纹的计数与末次时间，不新增约 1.7 万行；每源不超过 200 条。
  2. 错误内容变化、从成功到失败、从失败到恢复均保留记录。
  3. 有新数据/坏行/删除的 run 仍按 D10 规则保留。
  4. 清理幂等，不影响 usage_event、credit_event 与 source_state。
- 落地：schema v11 增加 `error_fingerprint/error_count/active/rows_removed` 与活动指纹唯一索引；事务内聚合同指纹零活动错误，变化/恢复/复发留痕，新增/更新/坏行/删除绕过聚合。每源硬上限 200 优先于 D10 的永久错误保留，超限汰旧；`keep` 最大钳制到 200。

#### D41：IPC 编码点段绕过路由白名单

- 状态：已完成（0.1.116）。
- 泳道：安全边界；严重度：P2（低危）；批次：R4；依赖：D35。
- 现状：`desktop/ipc-bridge.mjs:34-46` 只拒绝字面 `..`；`/api/%2e%2e/events` 经 `src/realtime/server.mjs:432-445` 的 URL 归一化命中 `/events`，越过桥的 `/api` 边界。
- 范围：桥先解码并标准化路径，再执行白名单；拒绝编码点段、编码斜杠、反斜杠与双重编码。
- 验收标准：
  1. `/api/%2e%2e/events`、大小写变体、双重编码、编码斜杠全部拒绝。
  2. 合法 `/api/report?kind=cost` 等现有路径不受影响。
  3. 白名单判断与最终转发路径一致，不存在“校验一套、归一化另一套”。
  4. 回归测试覆盖 GET 与 POST，不依赖真实 Electron 窗口。
- 落地：桥接层对 pathname 做最多三轮解码，任何路径编码变化、点段、反斜杠或坏编码均拒绝，再验白名单并转发规范 pathname＋原 query。

### 7.5 待验证候选（不占 D 编号、不计入工时）

| 编号 | 待核实问题 | 当前证据 | 验证通过后的处置 |
|---|---|---|---|
| V01 | Qoder transcript 请求积分与新版轮次实扣是否重叠 | **已裁决（2026-11-27，M49）**：稳定键为 transcript 用户入口 UUID；真实库 6 笔重叠、共 20.108594 积分 | 已实现“轮次实扣优先、请求积分仅补缺”：schema v14–v15 `turn_id` / `credits_excluded` + 触发器；parserVersion v4 重建历史；证据 `docs/audit-2026-11-27-qoder-v01.json`，验收 `npm run verify:qoder-v01` |
| V02 | 双进程首次迁移是否竞态 | `src/db/index.mjs:24-40` 在事务前读版本，未用 BEGIN IMMEDIATE 后重读 | 若复现，补迁移串行化卡片 |
| V03 | serve-control 进程身份是否误判 | `desktop/serve-control.mjs:50-52` 用命令行子串，`:227-249` 沿用参数 | 解析 argv、核验 CLI 路径与进程创建时间；未证明越权前按功能安全候选处理 |
| V04 | CodeArts 全前缀哈希是否随会话增长失控 | `src/adapters/codearts.mjs:247-250,301-309` 每次追加重哈希旧前缀 | 长会话压测；超空闲 CPU/延迟预算再改增量锚点 |
| V05 | 更新清单响应无字节上限 | `desktop/update-check.mjs:54-61` 直接 response.json() | 用户显式启用且恶意源可达时验证；通过后加流式 64KB 上限 |
| V06 | “仅回环 Ollama”与自定义 baseUrl 契约冲突 | `src/cli.mjs:627-634`、`src/recap/llm.mjs:68-80` 允许任意 HTTP 地址 | 拍板“禁止非回环”或“显式远程模式＋数据外发确认”，再决定是否排卡 |

### 7.6 本轮护栏、证据与缺口

- 采集只读：不写、不迁移、不删除 WorkBuddy、ZCode、Qoder、CodeBuddy、MiniMax、CodeArts、Miaoshou 等源文件；临时夹具与真实源分离。
- 隐私最小化：中心库不新增消息正文、完整提示词或密钥；复盘待办引文仍不超过 60 字；错误与日志不记录 token。
- 回环与零直连：serve 仍只绑 127.0.0.1；renderer 仍零网络权限；D35 不放宽 CSP，D41 不增加 renderer socket 能力。
- 口径不混：recorded/estimated/mixed、token/积分/金额、cache 子集、跨币种与跨积分单位继续分列。
- 数据恢复：D23/D25/D32/D33 涉及清理或主键迁移，必须先备份临时库并在验收中证明可重复执行；不在真实库上做首次试验。
- 本轮未覆盖：真实源故障注入、双进程 Windows 竞态、DNS rebinding 浏览器利用、Electron 真窗/DPI、打包产物、依赖漏洞云扫与性能压测。以上均不得在其他卡片通过后被默认视为已验证。

## 八、2026-11-26 0.1.117 复审修复排期（D42–D45）

> 基线：审查 `46c4484...HEAD`，HEAD 为 `cdaf22c`，代码版本 0.1.117。复审运行 `npm test` 490/490、`verify:miaoshou` 12/12、M8 9/9、M15 8/8、M20 13/13，均通过；随后通过临时库复现确认仍存在迁移状态、审计硬上限、错误脱敏、部分失败汇总与测试覆盖缺陷。全绿测试不作为本轮收口证据。

### 8.1 新增缺陷总表

| 代码 | 缺陷 | 泳道 | 严重度 | 人日 | 含缓冲 | 批次 | 依赖 | 当前证据 |
|---|---|---|---:|---:|---:|---|---|---|
| D42 | v11 迁移把历史错误标为活动且审计字段不足 | 数据可信 | P2 | 0.25 | 0.29 | R6 | 无 | v10→v11 临时库复现：旧错误 `active=1、error_fingerprint=NULL` |
| D43 | 200 条硬上限非持续生效且 meaningful 记录被普通记录挤出 | 工程硬化 | P2 | 0.5 | 0.58 | R6 | D42 | 201 次写入后未清理即为 201 条；现有测试未断言 meaningful 保留 |
| D44 | 妙手失败库文件名与带引号凭据脱敏不完整 | 安全边界 | P2 | 0.25 | 0.29 | R6 | 无 | `conversation-api_key=sk-secret.db` 原样进入错误对象与审计 |
| D45 | 部分失败未计入悬浮框与管理页异常汇总 | 观测与告警 | P2 | 0.25 | 0.29 | R6 | 无 | API 有 `summary.partial`，两处 renderer 均未读取 |

合计 **4 卡、1.25 人日、含逐卡 15% 缓冲 1.45 人日**。

### 8.2 批次与开工顺序

| 批次 | 内容 | 人日（含缓冲） | 出口条件 |
|---|---|---:|---|
| R6 复审收口 | D42 → D43 → D44 + D45 | 1.25（1.45） | 旧库迁移安全；审计提交后始终不超过 200；错误无可识别凭据；部分失败在单卡与汇总一致 |

D42/D43 共享迁移与 `src/store/state.mjs`，必须串行；D44 与 D45 文件面不相交，可在 D42/D43 完成后并行。每张卡必须先补失败回归，再改实现。

### 8.3 逐缺陷范围与验收

#### D42：v11 迁移把历史错误标为活动且审计字段不足

- 状态：已完成（0.1.118）。
- 泳道：数据可信；严重度：P2；批次：R6；依赖：无。
- 现状：`src/db/migrations.mjs:378-380` 将 `active` 默认设为 1，只把成功行置 0；历史错误行因此全部成为活动错误。`src/store/state.mjs:51,65` 下次写入会加载并批量反激活这些历史行。审计表也未保存 `rows_updated` 与显式状态转换标记，无法按 D40 原意区分 meaningful 与普通重复记录。
- 范围：v11 已发布，禁止原地修改；追加 v12 修正迁移，区分历史错误与当前活动错误，并补齐保留策略所需审计字段。
- 验收标准：
  1. 构造 v11 库，包含旧成功、旧错误和新格式活动错误；应用 v12 后，旧错误全部 `active=0`，带非空指纹的当前活动错误保持原状。
  2. 新库依次运行 v1–v12，schema 版本、索引与字段默认值正确，重复打开幂等。
  3. v12 增加 `rows_updated INTEGER NOT NULL DEFAULT 0` 与 `state_transition INTEGER NOT NULL DEFAULT 0`；历史行默认值为 0，不回填猜测值。
  4. 旧错误迁移后首次新失败只新增一条活动聚合，不批量更新历史错误；临时库准备 1 万条历史错误时，首次写入仍只操作当前源。
  5. 迁移只在临时库或真实库副本上演练，不改任何采集源文件。
- 落地：追加 v12，历史无指纹错误置 inactive，新增 `rows_updated/state_transition`；万条旧错误迁移、同源首次写入与业务表不变回归通过。

#### D43：200 条硬上限非持续生效且 meaningful 记录被普通记录挤出

- 状态：已完成（0.1.118）；D40 验收口径同步修订。
- 泳道：工程硬化；严重度：P2；批次：R6；依赖：D42。
- 现状：`src/store/state.mjs:87-98` 只在显式清理时按时间汰旧；`src/realtime/collector.mjs:70-74` 每 720 tick 才调用一次。`recordIngestRun` 提交后不保证每源不超过 200。`test/ingest-retention.test.mjs:145-155` 只验清理后的数量，未验 `rowsNew=9` 是否被后续重复记录挤掉。
- 范围：把每源 200 条作为每次提交后的持久化不变量；在同一事务内完成插入/聚合与按源清理。保留优先级改为：当前活动错误 > 状态转换或 meaningful 数据变更 > duplicate-only；同级按时间从新到旧。定期全表清理保留为旧库兜底。
- D40 落地修订：
  1. “每源硬上限 200 条”优先于 D10 的永久保留策略，任何 committed 写入后都不得超过 200。
  2. D40.3 的“有新数据/坏行/删除的 run 仍按 D10 规则保留”修订为“在 200 条保留窗口内，meaningful run 优先于 duplicate-only；不承诺永久全留”。
  3. D40.2 的“状态转换均保留”修订为“最近 200 条内保留状态转换，当前活动错误不因普通记录插入被淘汰；更早转换允许按硬上限汰旧”。
  4. meaningful 包括 `rows_new/rows_updated/rows_bad/rows_removed` 任一大于 0，或 `state_transition=1`；`rows_dup` 单独不构成 meaningful。
- 验收标准：
  1. 同一源连续写入 201 条 duplicate-only，第 201 次提交后立即为 200 条，不依赖 collector 周期清理。
  2. 1 条 meaningful 加 300 条 duplicate-only 后，meaningful 仍在；duplicate-only 超过预算时先淘汰最旧重复记录。
  3. 当前活动错误始终保留；错误变化、成功转失败、失败转恢复在最近 200 条内可追踪，`state_transition` 标记正确。
  4. meaningful 自身超过 200 条时，按同级时间顺序汰旧，文档与 API 不声称永久完整审计。
  5. `keep` 大于 200 仍被钳制；重复清理幂等；`usage_event`、`credit_event`、`source_state` 的内容与行数均不变。
  6. 24 小时增长用加速时钟或至少 1 万轮相同错误验证：活动聚合只有 1 行，`error_count` 与末次时间递增，不新增约 1.7 万行。
- 落地：`recordIngestRun` 在事务内按源清理；保留优先级为活动错误 > meaningful/state_transition > duplicate-only，同级按时间汰旧；1 万轮聚合、活动错误保护与 meaningful 超限回归通过。

#### D44：妙手失败库文件名与带引号凭据脱敏不完整

- 状态：已完成（0.1.118）。
- 泳道：安全边界；严重度：P2；批次：R6；依赖：无。
- 现状：`src/adapters/miaoshou.mjs:78-84` 只处理 `reason`，`file` 原样返回；现有正则无法匹配 `"api_key": "sk-secret"`。`src/store/ingest.mjs:159` 会把文件名拼进 `run.error`，进而写入 `source_state` 与 `ingest_run`。
- 范围：统一脱敏 `{file,stage,reason}`；正常库文件名仍可读，敏感键值、Bearer、URL 用户信息与查询凭据不得原样落库或展示。
- 验收标准：
  1. 文件名 `conversation-api_key=sk-secret.db` 显示为脱敏名，`run.error`、`coverage.errors`、`source_state.last_error` 与 `ingest_run.error` 均不含原秘密。
  2. reason 中未加引号与加双引号/单引号的 `api_key`、`token`、`password`、`secret`、`authorization` 全部脱敏。
  3. Bearer 值、URL 中 `user:pass@` 与敏感查询参数全部脱敏；普通 `conversation-bad.db` 与 schema 缺失列错误保持可诊断。
  4. 错误文本仍包含失败阶段、脱敏库名与原因，不影响 D39 的部分失败定位。
  5. 源数据库保持只读，测试使用临时夹具。
- 落地：`file/reason` 统一脱敏，内部 WeakMap 保留原始游标键；discover/probe/read、带空格引号值、Bearer、URL 凭据与坏库游标恢复回归通过。

#### D45：部分失败未计入悬浮框与管理页异常汇总

- 状态：已完成（0.1.118）。
- 泳道：观测与告警；严重度：P2；批次：R6；依赖：无。
- 现状：`src/realtime/collectors.mjs:106-114` 已输出 `summary.partial`，但 `desktop/renderer/renderer.js:87-103` 的汇总和 `desktop/renderer/dashboard.js:1872-1897` 的异常卡只统计 `error/unavailable`。单卡为“部分失败”时，顶部仍可能显示零异常。
- 范围：让 API、悬浮框汇总、管理页异常卡与单卡状态一致；独立报表页已有逐行 partial 展示，不重复改口径。
- 验收标准：
  1. 一个启用源为 partial、其余正常时，`summary.partial=1`；悬浮框汇总显示“1 部分失败”。
  2. 管理页“异常”卡数量为 `error + partial + unavailable`，副文案分别列出三类数量。
  3. partial 单卡仍显示库扫描完整度与最近错误，不把部分成功计为正常。
  4. 全成功、全失败、空结果与 disabled 源混合时汇总不重复计数。
  5. 新增 API 契约断言与 renderer 展示断言；M20 真窗回归覆盖 partial 夹具，不以静态字符串存在代替行为验证。
- 落地：悬浮框汇总与管理页异常卡计入 partial；M20 使用真实 healthy/bad 妙手库验证汇总、单卡“库 1/2”与最近错误。

### 8.4 统一测试与发布门禁

- 先红后绿：D42 迁移、D43 提交后硬上限与保留优先级、D44 文件名/引号脱敏、D45 partial 汇总必须先各有一条失败回归。
- 迁移演练：在 v11 临时副本上准备成功、错误、活动错误与 1 万条历史错误，运行 v12 后校验状态、索引、首次写入耗时与其他表内容不变。
- 故障注入：D44 同时覆盖 discover/probe/read 三阶段；read 测试必须让 probe 成功、真正读取查询失败，不能继续只触发 probe catch。
- 完整回归：整批完成后运行 `npm test`、`npm run verify:miaoshou`、`npm run verify:m8`、`npm run verify:m15`、`npm run verify:m20`；schema 升版后同步相关快照与版本断言。
- 隐私与只读：错误、日志、API、桌面与报表页均不得出现秘密或正文；采集源 mtime 不变。
- 出口：D42–D45 全部验收通过，独立复审无阻塞，方可将 R6 标记完成并升 patch；push 仍须明确指令。

## 九、2026-11-28 全库审查修复排期（D46–D116、A01–A15、S01–S23）

> 基线：审查对象 `D:\workspace\lens` v0.1.131，HEAD `67d9e21`（工作区干净）。证据为 `docs/audit-2026-11-28-full.md`（1316 行，108 项），该文件为不可变审查快照，本节的编号与它一一对应。本轮**未运行**任何真实采集源、未改动业务代码，全部结论来自源码定位与本地 `node -e` 复现。

### 9.1 编号续接与本轮口径

- **编号续接**：审查报告初稿把代码缺陷编成 D01–D71，与本章一至八节已关闭的 D01–D45 冲突。按本文件既有约定，已把报告全量平移 +45 后定稿为 **D46–D116**（70 个编号，136 处引用），本文件与报告现在使用同一套编号，不再存在两套 D01。
- **D73 为空档**：D73 对应报告初稿的 D28，该编号在报告总表中从未出现（初稿自身的编号空档）。此处显式留空，不复用，避免与已发布的审查快照对不上。同理 D105 之后的编号为三位数，是本文件首次进入三位数区间，检索时用 `\bD\d{2,3}\b` 而非 `\bD\d{2}\b`。
- **三类编号各司其职**：`D` 为可独立复现的代码缺陷，`S` 为安全问题，`A` 为架构缺陷。架构项不进严重度排序表，因为它们全部是结构性成因而非独立故障点；它们与 D/S 是因果交叉关系（如 A03 直接产出 D58，A04 直接产出 D48 与 D50）。
- **严重度与优先级不必一致**：严重度描述“坏了多严重”，优先级描述“多急”。本轮 P0 八项全部是 High，但 High 不等于 P0——例如 S09 凭据自锁死是 High 却排在 P1，因为要连续 92 次删除失败才触发。
- **工时**：按人日估，逐卡加 15% 缓冲后四舍五入到分位再相加，不对总数一次性取整（沿用本章既有口径）。本轮合计 **108 卡、49.5 人日、含缓冲 56.89 人日**。
- **本轮口径修订**：本章七、八节把“每轮复审新增卡片”限制在个位数。本轮是首次全库审查，108 项一次性进账，因此拆成 R7–R14 八个批次，而不是并入 R6。R6 已随 0.1.118 收口，不再追加内容。

### 9.2 分批缺陷总表

批次按“先止血、再正确性、再一致性、最后结构”排列。同一批次内按依赖顺序列出，**没有声明依赖的卡片默认文件面不相交，可并行**。

#### 9.2.1 R7 — P0 止血（8 卡）

| 代码 | 缺陷 | 泳道 | 严重度 | 人日 | 含缓冲 | 依赖 |
|---|---|---|---|---:|---:|---|
| D53 | backup restore --apply=true 静默降级为 dry-run，退出码 0 | 数据可信 | High | 0.5 | 0.57 | 无 |
| D46 | MiniMax 越界时间戳抛 RangeError，整源永久停摆 | 数据可信 | High | 0.5 | 0.57 | 无 |
| D47 | SQLite 源把库版本号当 schema cookie（读 96 应为 40） | 数据可信 | High | 0.25 | 0.29 | 无 |
| D48 | CodeBuddy 轮转判定缺文件身份，历史静默丢失 | 数据可信 | High | 1 | 1.15 | 无 |
| D49 | dsh / raccoon 类型硬判静默丢整条记录且不记账 | 数据可信 | High | 0.25 | 0.29 | 无 |
| D50 | 三处无上限整文件读入内存 | 工程硬化 | High | 1.5 | 1.73 | 无 |
| D51 | intervalHours 为 NaN 时每 60 秒做一次全库 VACUUM INTO | 工程硬化 | High | 0.25 | 0.29 | 无 |
| D52 | serve --interval / --buffer 无校验，NaN 直入定时器与缓冲区 | 工程硬化 | High | 0.5 | 0.57 | 无 |

小计 **8 卡、4.75 人日、含缓冲 5.46 人日**。

#### 9.2.2 R8 — P1 正确性（20 卡）

| 代码 | 缺陷 | 泳道 | 严重度 | 人日 | 含缓冲 | 依赖 |
|---|---|---|---|---:|---:|---|
| D54 | 延迟事务先读后写，busy_timeout 对 BUSY_SNAPSHOT 无效 | 数据可信 | High | 0.5 | 0.57 | 无 |
| D55 | activity 第二个唯一索引导致静默丢行 | 数据可信 | High | 0.5 | 0.57 | D54 |
| D56 | Qoder 校准因子每变必全量重建，O(n²) | 成本与价值 | High | 1 | 1.15 | 无 |
| D57 | Qoder cursor 里存无界样本数组 | 成本与价值 | High | 0.5 | 0.57 | D56 |
| D58 | 两个 SQLite 源未设 busy_timeout | 工程硬化 | High | 0.25 | 0.29 | 无 |
| D59 | 轮转分支不清 credit_event，重复计费 | 成本与价值 | High | 0.25 | 0.29 | 无 |
| D60 | 妙手单侧 usage 整条丢弃，已消耗 input 归零 | 数据可信 | High | 0.25 | 0.29 | 无 |
| D61 | Qoder 畸形行永久静默丢弃，badLines 恒 0 | 数据可信 | High | 0.25 | 0.29 | 无 |
| D62 | Qoder 兜底 event_id 依赖块内偏移，插入一行即重复计费 | 成本与价值 | High | 0.25 | 0.29 | D56 |
| D63 | ZCode 查询依赖 session 表但 discover 不校验 | 数据可信 | High | 0.25 | 0.29 | 无 |
| D64 | 假日日历只覆盖 2026，其余年份静默按工作日计价 | 成本与价值 | High | 1 | 1.15 | 无 |
| D65 | 无调休补班日数据，调休周六被判低谷 | 成本与价值 | High | 0.5 | 0.57 | D64 |
| D66 | 布尔 flag 吞掉位置参数；--json=false 仍为真 | 产品化 | High | 1 | 1.15 | 无 |
| D67 | 快照窗口只在读取时裁剪，无轮询即无界增长 | 工程硬化 | High | 0.5 | 0.57 | 无 |
| D83 | DST 时区日切错一天、date-only 上界越界 | 数据可信 | High | 0.5 | 0.57 | 无 |
| S01 | /report 免鉴权下发凭据 cookie，且缺 frame-ancestors | 安全边界 | High | 0.5 | 0.57 | 无 |
| S02 | 请求体按字符数限长，逐块 toString 破坏多字节 | 安全边界 | High | 0.25 | 0.29 | 无 |
| S03 | 畸形 req.url 使 new URL 抛错，请求回调无异常边界 | 安全边界 | High | 0.25 | 0.29 | S02 |
| S09 | 凭据 stale 列表无写入上限，可自锁死且无法 revoke | 安全边界 | High | 0.5 | 0.57 | 无 |
| S12 | 声明 CASCADE 但全库未开 PRAGMA foreign_keys | 安全边界 | High | 0.5 | 0.57 | 无 |

小计 **20 卡、9.5 人日、含缓冲 10.9 人日**。

#### 9.2.3 R9 — P2 采集与存储一致性（17 卡）

| 代码 | 缺陷 | 泳道 | 严重度 | 人日 | 含缓冲 | 依赖 |
|---|---|---|---|---:|---:|---|
| D69 | /api/report?range=today 跨日不失效 | 数据可信 | Medium | 0.25 | 0.29 | 无 |
| D71 | 复盘重建路径不清旧行，计数翻倍 | 数据可信 | Medium | 0.5 | 0.57 | 无 |
| D72 | 空解码文本不推进游标，每 30 秒重读整文件 | 工程硬化 | Medium | 0.25 | 0.29 | 无 |
| D77 | 触发器改写 credits 后回读为 NULL | 数据可信 | Medium | 0.5 | 0.57 | 无 |
| D78 | needsMigration 算出后从不使用 | 工程硬化 | Medium | 0.25 | 0.29 | 无 |
| D80 | 迁移跳过判定与必检表清单过窄 | 工程硬化 | Medium | 0.25 | 0.29 | 无 |
| D82 | 无时区时间按进程本地时区解释 | 数据可信 | Medium | 0.25 | 0.29 | 无 |
| D84 | 快照失败无退让，活跃文件可能永久卡住 | 数据可信 | Medium | 0.5 | 0.57 | 无 |
| D85 | 中间态 map 按插入序截断，时长/模型归属降级 | 数据可信 | Medium | 0.5 | 0.57 | 无 |
| D86 | unchanged 判定缺 offset === size，尾行永久丢失 | 数据可信 | Medium | 0.25 | 0.29 | 无 |
| D87 | 根层跳过名单失效 | 工程硬化 | Medium | 0.25 | 0.29 | 无 |
| D88 | 时间单位无校验，秒级时间戳落到 1970 | 数据可信 | Medium | 0.25 | 0.29 | 无 |
| D98 | ingest 无 try/finally，异常时连接泄漏 | 工程硬化 | Medium | 0.25 | 0.29 | 无 |
| D103 | 配置读写可能指向不同文件 | 工程硬化 | Medium | 0.5 | 0.57 | 无 |
| D104 | 损坏配置抛裸 SyntaxError，不含路径 | 工程硬化 | Medium | 0.25 | 0.29 | 无 |
| D105 | 淘汰无 truncated 标记；重启后全量重放产生重复 seq | 工程硬化 | Medium | 0.5 | 0.57 | 无 |
| D106 | 每条插入后再 SELECT * 全行回读（N+1） | 工程硬化 | Medium | 0.5 | 0.57 | 无 |

小计 **17 卡、6 人日、含缓冲 6.89 人日**。

#### 9.2.4 R10 — P2 报表口径与 CLI（12 卡）

| 代码 | 缺陷 | 泳道 | 严重度 | 人日 | 含缓冲 | 依赖 |
|---|---|---|---|---:|---:|---|
| D75 | TODO 规则过宽，引文截断导致去重碰撞 | 产品化 | Medium | 0.5 | 0.57 | 无 |
| D89 | 零金额币种污染币种集合，单币种合计变 null | 成本与价值 | Medium | 0.25 | 0.29 | 无 |
| D90 | 二次截断丢行，top-N 不是真 top-N | 成本与价值 | Medium | 0.5 | 0.57 | 无 |
| D91 | limit 未校验，-1/NaN 直传 SQL | 产品化 | Medium | 0.25 | 0.29 | 无 |
| D92 | 多币种金额排序量纲混算 | 成本与价值 | Medium | 0.25 | 0.29 | 无 |
| D93 | project-key 归一化与短名合并误合并 | 成本与价值 | Medium | 0.5 | 0.57 | 无 |
| D94 | session 元信息键用 : 拼接，与同文件键策略冲突 | 成本与价值 | Medium | 0.25 | 0.29 | 无 |
| D95 | usage_event.credits 与 credit_event.credits 可能双计 | 成本与价值 | Medium | 0.5 | 0.57 | 无 |
| D99 | alerts --limit 无校验 | 产品化 | Medium | 0.25 | 0.29 | 无 |
| D100 | shutdown 用 process.exit(0) 且无 once 守卫 | 工程硬化 | Medium | 0.25 | 0.29 | 无 |
| D101 | recap --llm 失败仍退出 0 | 产品化 | Medium | 0.25 | 0.29 | 无 |
| D102 | 未知参数静默忽略 | 产品化 | Medium | 0.5 | 0.57 | D66 |

小计 **12 卡、4.25 人日、含缓冲 4.88 人日**。

#### 9.2.5 R11 — P2 实时稳态与告警（4 卡）

| 代码 | 缺陷 | 泳道 | 严重度 | 人日 | 含缓冲 | 依赖 |
|---|---|---|---|---:|---:|---|
| D68 | SSE 广播无 error 监听、无背压 | 工程硬化 | Medium | 0.5 | 0.57 | 无 |
| D70 | 全表聚合被每秒版本 bump 打穿 | 工程硬化 | Medium | 0.5 | 0.57 | 无 |
| D74 | 错误率规则把“无状态”当失败 | 观测与告警 | Medium | 0.25 | 0.29 | 无 |
| D81 | 告警日界用进程时区，且先 COUNT 再插有 TOCTOU | 观测与告警 | Medium | 0.5 | 0.57 | 无 |

小计 **4 卡、1.75 人日、含缓冲 2 人日**。

#### 9.2.6 R12 — P2 安全边界与桌面端（15 卡）

| 代码 | 缺陷 | 泳道 | 严重度 | 人日 | 含缓冲 | 依赖 |
|---|---|---|---|---:|---:|---|
| D76 | pruneBackups 的 unlink 无 try/catch | 工程硬化 | Medium | 0.25 | 0.29 | 无 |
| D79 | CLI 恢复路径无目录白名单 | 安全边界 | Medium | 0.25 | 0.29 | 无 |
| S04 | JSON 解析失败统一 500 并回显解析器原文 | 安全边界 | Medium | 0.25 | 0.29 | S02 |
| S05 | 500 响应普遍回显内部 error.message | 安全边界 | Medium | 0.5 | 0.57 | S04 |
| S06 | MCP origin 校验接受 null，不校验端口与协议 | 安全边界 | Medium | 0.25 | 0.29 | 无 |
| S07 | 六个变更端点不校验 Content-Type | 安全边界 | Medium | 0.25 | 0.29 | 无 |
| S08 | powershell.exe 用相对名启动 | 安全边界 | Medium | 0.25 | 0.29 | 无 |
| S10 | tombstone 重置路径存在崩溃孤儿窗口 | 安全边界 | Medium | 0.5 | 0.57 | 无 |
| S11 | 脱敏模块未接线，且键名覆盖有洞 | 安全边界 | Medium | 0.5 | 0.57 | 无 |
| S14 | LLM 出口无白名单、无脱敏，文档宣称仅回环 | 安全边界 | Medium | 0.5 | 0.57 | 无 |
| S15 | recap Markdown 未转义插值 | 安全边界 | Medium | 0.25 | 0.29 | 无 |
| S16 | 20 处 IPC 无 sender 校验 | 安全边界 | Medium | 0.5 | 0.57 | 无 |
| S17 | 无单实例锁 | 安全边界 | Medium | 0.25 | 0.29 | 无 |
| S18 | 未拦截导航与新窗口 | 安全边界 | Medium | 0.25 | 0.29 | 无 |
| S19 | 设置直写文件，无 tmp+rename、无锁、无 mode | 安全边界 | Medium | 0.5 | 0.57 | 无 |

小计 **15 卡、5.25 人日、含缓冲 6.03 人日**。

#### 9.2.7 R13 — P2 架构重构（11 卡）

| 代码 | 缺陷 | 泳道 | 严重度 | 人日 | 含缓冲 | 依赖 |
|---|---|---|---|---:|---:|---|
| A01 | engine.mjs 单函数 653 行装 14 类报表 | 工程硬化 | High | 2 | 2.3 | 无 |
| A02 | 同一套九列 GROUP BY 在四个文件里各写一遍 | 工程硬化 | High | 1 | 1.15 | A01 |
| A03 | 工具函数与 IO 骨架大量重复 | 工程硬化 | High | 3 | 3.45 | 无 |
| A04 | 轮转/游标逻辑分裂两套 | 工程硬化 | High | 1 | 1.15 | A03 |
| A05 | server.mjs 单文件 659 行职责过载 | 工程硬化 | Medium | 1.5 | 1.73 | A06 |
| A06 | 错误分类靠消息前缀匹配 | 工程硬化 | Medium | 1 | 1.15 | 无 |
| A07 | readBody 双实现语义分裂 | 工程硬化 | Medium | 0.5 | 0.57 | S02 |
| A10 | 命令注册三处维护，COMMANDS 零引用 | 工程硬化 | Medium | 0.5 | 0.57 | D66 |
| A11 | 两套配置持久化，正确性不同 | 工程硬化 | Medium | 0.5 | 0.57 | S19 |
| A14 | 事件插入后逐条回读（N+1） | 工程硬化 | Medium | 0.5 | 0.57 | D106 |
| A15 | 无跨进程互斥，ticking 只是进程内单飞 | 工程硬化 | Medium | 1 | 1.15 | D54 |

小计 **11 卡、12.5 人日、含缓冲 14.36 人日**。

#### 9.2.8 R14 — P3 顺手（21 卡）

| 代码 | 缺陷 | 泳道 | 严重度 | 人日 | 含缓冲 | 依赖 |
|---|---|---|---|---:|---:|---|
| D96 | PRAGMA 失败时把基线清空，漏一次失效通知 | 工程硬化 | Low | 0.25 | 0.29 | 无 |
| D97 | 无条件 BEGIN/ROLLBACK，不检查 db.isTransaction | 工程硬化 | Low | 0.25 | 0.29 | 无 |
| D107 | 输出 limit+1 行，破坏分页契约 | 成本与价值 | Low | 0.25 | 0.29 | D91 |
| D108 | estimatedModels 不套时间过滤，口径不一致 | 成本与价值 | Low | 0.25 | 0.29 | 无 |
| D109 | Markdown 导出未转义竖线 | 产品化 | Low | 0.25 | 0.29 | 无 |
| D110 | 引用 meta.filters，该字段从不返回 | 产品化 | Low | 0.25 | 0.29 | 无 |
| D111 | 未定价时 peak_amount 返回 0 而非 null | 成本与价值 | Low | 0.25 | 0.29 | 无 |
| D112 | 重挂 pending 定时器固定用 idleMs | 工程硬化 | Low | 0.25 | 0.29 | 无 |
| D113 | 未来时间戳得负 age，永不判 stale | 数据可信 | Low | 0.25 | 0.29 | 无 |
| D114 | includes(“子代理”) 使会话被整体误标 | 产品化 | Low | 0.25 | 0.29 | 无 |
| D115 | undo 可连续执行，状态机允许来回翻转 | 产品化 | Low | 0.25 | 0.29 | 无 |
| D116 | findTodoByKey 全表扫描并逐行算 sha256 | 工程硬化 | Low | 0.25 | 0.29 | 无 |
| S13 | 查表未做 own-property 校验 | 安全边界 | Low | 0.25 | 0.29 | 无 |
| S20 | chmod 0o600 在 Windows 不映射 ACL | 安全边界 | Low | 0.25 | 0.29 | 无 |
| S21 | 状态码靠消息字符串匹配 | 安全边界 | Low | 0.25 | 0.29 | A06 |
| S22 | table() 不转义，依赖调用方隐式契约 | 安全边界 | Low | 0.25 | 0.29 | 无 |
| S23 | 妙手正则先跑全串再截断 | 安全边界 | Low | 0.25 | 0.29 | 无 |
| A08 | 跨适配器 import 造成耦合 | 工程硬化 | Low | 0.25 | 0.29 | A03 |
| A09 | base.mjs 的 chunked 只是声明 | 工程硬化 | Low | 0.5 | 0.57 | 无 |
| A12 | countQuery 模板拼进 SQL | 工程硬化 | Low | 0.25 | 0.29 | 无 |
| A13 | 注册表重复 id 静默覆盖，未知 source 静默跳过 | 工程硬化 | Low | 0.25 | 0.29 | 无 |

小计 **21 卡、5.5 人日、含缓冲 6.37 人日**。

合计 **108 卡、49.5 人日、含逐卡 15% 缓冲 56.89 人日**。

### 9.3 批次与开工顺序

| 批次 | 内容 | 卡数 | 人日（含缓冲） | 出口条件 |
|---|---|---:|---:|---|
| R7 | P0 止血：静默丢数据与资源失控 | 8 | 4.75（5.46） | 八个 P0 各有先红后绿的回归；`npm test` 全绿；真实源在临时副本上零丢失 |
| R8 | P1 正确性：数据、金额、积分、安全边界 | 20 | 9.5（10.90） | 积分与金额口径可复算；DST 与假日日历有实测断言；`/report` 无点击劫持面 |
| R9 | P2 采集与存储一致性 | 17 | 6.0（6.89） | 每个适配器都有“坏行必记账”契约测试；迁移与恢复路径幂等 |
| R10 | P2 报表口径与 CLI | 12 | 4.25（4.88） | top-N 是真 top-N；`--limit`/`--json` 边界有断言；退出码语义正确 |
| R11 | P2 实时稳态与告警 | 4 | 1.75（2.00） | 长跑 24 小时内存平稳；告警不因“无状态”误报 |
| R12 | P2 安全边界与桌面端 | 15 | 5.25（6.03） | 错误响应不含内部细节；IPC 统一守卫；设置写入原子 |
| R13 | P2 架构重构 | 11 | 12.5（14.36） | 三个抽取（adapters/util、report/buckets、server/routes）落地且行为不变 |
| R14 | P3 顺手 | 21 | 5.5（6.37） | 无新增依赖；纯卫生改动，不夹带行为变更 |

合计 **108 卡、49.5 人日、含缓冲 56.89 人日**。

**串行约束**（其余可并行）：

1. R7 全部完成后才进入 R8。理由：P0 里有五个是“数据没进来但没人知道”，在它们修好之前，R8 的任何口径验证都建立在不可信的输入上。
2. R8 内 D56 → D57、D56 → D62 必须串行（同一份 `calibration` 与 `parse.mjs`）；D64 → D65 串行（同一份 `holidays.json` 结构）；S02 → S03、S02 → S04 → S05 串行（同一个 `readBody` 与错误出口）。
3. R9 内 D54 → D55 串行（同一个事务边界）；D106 与 R13 的 A14 是同一处，先做 D106 的 `RETURNING` 再说 A14。
4. R12 内 S19 → A11 串行（先把 `saveSettings` 改成原子写，再抽公共 `atomic-write.mjs`）；A06 → S21 串行。
5. R13 的三次抽取必须按 A03 → A02 → A01/A05 的顺序，每次抽取单独提交并跑全量测试；A03 抽出 `adapters/util.mjs` + `sqlite-source.mjs` + `line-source.mjs` 后，D58 的正确性才有一处可依。
6. S12（开 `foreign_keys`）必须单独一个迁移，先清存量孤儿行再开 PRAGMA，不能与任何 schema 变更同批。

**与审查报告路线图的两处偏差**（报告第六节是四批粗排，本节细化为八批，差异在此说明）：

1. 报告把 D61 与 D46/D49 一起列进第一批（同属“静默丢数据”）。本节把 D61 留在 R8，因为 D61 改的是 `src/qoder/parse.mjs` 的 catch 分支，而 D62 改的是同一文件的兜底 `event_id`（`:150`），D56 又会重写该文件的调用方——三者合成一次改动只需一轮回归，拆到两批反而要把同一个文件读两遍、测两遍。R7 只保留不依赖 `parse.mjs` 的八个 P0。
2. 报告把 P2 与 P3 各压成一批。本节拆成 R9–R14 六批，按“改哪些文件”而非“严重度”分组：R9 动适配器与 store，R10 动 report 与 cli，R11 动 realtime 与 alerts，R12 动 server、accounts 与 desktop，R13 只做抽取不动行为，R14 按文件顺手改。这样每批的文件面基本不相交，可以并行认领；R13 单独成批是因为它要求“行为零变化”，与任何功能修复混在一起就无法证明这一点。

### 9.4 R7 逐缺陷范围与验收（P0，8 卡）

#### D53：`backup restore --apply=true` 静默降级为 dry-run

- 状态：已修（0.1.132，待发布）。实测结论：`src/cli.mjs` 新增模块级 `BOOLEAN_FLAGS`（12 个布尔 flag）与 `coerceFlagValue()`，`parseArgs` 的 `=` 与空格两个分支都走归一；`commandBackup` 的 restore 分支对 `apply`/`dry-run` 做 `typeof !== 'boolean'` 拦截，`--apply=false` 打印 dry-run 说明。回归 3 条（`--apply=true` 真恢复 10 行、`--apply=true --dry-run=true` 与 `--apply=yes` 非零退出、`--apply=false` 显式 dry-run），`test/backup.test.mjs` 16/16。**行为变更需写进 CHANGELOG**。
- 泳道：数据可信；严重度：High；批次：R7；依赖：无。
- 现状：`src/cli.mjs:69-70` 对 `--key=value` 形式直接返回字符串，`:1063` 的 `apply: flags.apply === true` 严格比较失败，`--apply=true` 走成 dry-run 且退出码 0；`:1057` 的 `--apply` 与 `--dry-run` 互斥检查同样失效。
- 范围：`parseArgs` 对布尔型 flag 维护白名单，`=` 形式的值按 `value === 'true'` 归一；`apply` 读取改用归一后的值；互斥检查在归一后执行。此卡同时为 D66（布尔 flag 吞位置参数）建立归一层，但不改位置参数消费规则——那是 D66 的范围。
- 验收标准：
  1. `backup restore --from <x> --apply=true` 真实执行恢复，退出码 0 且库内容变化；`--apply` 空格形式行为不变。
  2. `backup restore --apply=true --dry-run=true` 报错退出非零，不静默按 dry-run 跑。
  3. `--apply=false` 明确等价 dry-run 且输出说明，不是静默降级。
  4. 既有 `--apply`（布尔形式）与不带该 flag 的默认 dry-run 行为不变，现有 backup/restore 测试全绿。
  5. 新增回归必须在沙箱临时库上跑，不碰 `~/.lens`。
- 备注：这是本轮唯一一个“最危险的失败方向”型缺陷——用户以为恢复了，实际没动，且没有任何提示。修完后在 CHANGELOG 显式写明该行为变更。

#### D46：MiniMax 越界时间戳抛 RangeError，整源永久停摆

- 状态：已修（0.1.132，待发布）。实测结论：`src/time.mjs` 新增 `MAX_TIME_MS = 8_640_000_000_000_000`、`isRepresentableMs(ms)`（`Number.isFinite(ms) && Math.abs(ms) <= MAX_TIME_MS`）、`toIsoFromMs(ms)`；用 `<=` 而非 `<`，因为 `new Date(8640000000000000).toISOString()` 实测合法返回 `+275760-09-13T00:00:00.000Z`，而 `8640000000000001`、`1e300`、`Number.MAX_SAFE_INTEGER` 均抛 `RangeError: Invalid time value`。接入 5 处：`minimax.mjs:142`（越界行 `badLines += 1` 并 continue，`events.push` 另包 try/catch）、`qoder-credits.mjs:53`（`normalizeTurn` 返 null，`coverage.invalidRows` 可见）、`zcode.mjs:19`、`raccoon.mjs:329`、`dsh.mjs:401`。回归 `test/minimax.test.mjs` 17/17（三条越界行 → events 0、badLines 3；混一条合法行 → events 1、badLines 2）、`test/qoder-credits.test.mjs` 7/7（`created_at = 1e300` → invalidRows 1）。
- 泳道：数据可信；严重度：High；批次：R7；依赖：无。
- 现状：`src/adapters/minimax.mjs:145` 的 `new Date(timestamp).toISOString()` 未做有效范围检查。`toInt`（`:41-45`）只保证有限整数，`1e300` 通过后 `toISOString()` 抛 `RangeError: Invalid time value`（已实测）。异常穿出 `parseMiniMaxLines`，被 `src/store/ingest.mjs:202-204` 吞成 `run.error`，而游标不前进，下一 tick 读到同一条又炸。
- 范围：`toInt` 之后加时间有效区间检查（`|ms| < 8.64e15`），越界返回 null 并 `badLines += 1`；整行 `events.push` 包进 try/catch，单行失败只记账不外抛。同类越界在 `src/adapters/qoder-credits.mjs:62`、`src/adapters/minimax.mjs:137` 的时间单位问题上与 D88 共用同一个校验函数。
- 验收标准：
  1. 喂入 `timestamp = 1e300`、`Number.MAX_SAFE_INTEGER`、负数极值的行，采集不抛错、游标正常前进、`badLines` 逐条递增。
  2. 合法毫秒、秒级（按 D88 的口径处理）、字符串数字时间戳行为不变。
  3. 单行异常不影响同批其他行入库。
  4. 回归用临时 JSONL 夹具，源文件只读。
- 备注：这类“一条坏记录让整源永久停摆”的模式在本仓至少还有 D61（Qoder）同构，修完本卡后把 try/catch 边界抽成公共写法，R9 复用。

#### D47：SQLite 源把库版本号当 schema cookie

- 状态：已修（0.1.132，待发布）。实测结论：`src/adapters/sqlite-state.mjs:20` 与 `src/adapters/miaoshou.mjs:48` 均改 `readUInt32BE(40)`（原 96），并补注释说明 24/40/96 三者含义。新建 `test/sqlite-state.test.mjs` 3/3：cookie 与 `PRAGMA schema_version` 一致且为 2；只改 offset 96 的 writer version 时 `sqliteSourceRebuilt` 返 false（上游库升级不再误判重建）；`ALTER TABLE ADD COLUMN` 后 cookie 变且 rebuilt 为 true（真实 schema 变更仍重建）。zcode/miaoshou 既有 D17-1/D33/D39 用例全绿。
- 泳道：数据可信；严重度：High；批次：R7；依赖：无。
- 现状：`src/adapters/sqlite-state.mjs:17` 读 `header.readUInt32BE(96)`。SQLite 文件头 100 字节中，offset 24 是 file change counter、offset 40 是 schema cookie、offset 96 是写入方库的 `SQLITE_VERSION_NUMBER`。
- 范围：改成 `readUInt32BE(40)`。判定逻辑（`sqliteSourceRebuilt`，`:28`）不动。
- 验收标准：
  1. 用真实 SQLite 文件断言读到的 schema cookie 与 `PRAGMA schema_version` 一致。
  2. 上游库版本号变化（同一 schema）不再触发全量 purge 重灌。
  3. 真实 schema 变更（建表/加列）能触发重建。
  4. 既有 sqlite 源测试全绿；回归用临时库，不碰编辑器真实库。
- 备注：这个缺陷的双向影响都要在验收里体现——它既造成不该重建时重建（放大 D56 的 O(n²)），也造成该重建时不重建（等查询报错才发现）。

#### D48：CodeBuddy 轮转判定缺文件身份

- 状态：已修（0.1.132，待发布）。实测结论：`src/adapters/codebuddy.mjs` 的 `walkLogs` 改用 `inspectFile()`（dev:ino:birthtime 身份 + 256B head），`readIncremental` 的 `rotated` 改 `isReplacement(prev, file)` + `readBoundaryAnchor` 双重判定，读块改 `readFileSnapshot(file, offset)`，游标写 `identity/head/anchor`，返回 `guard: createSnapshotGuard(snapshots)`。回归 3 条（同尺寸同路径替换判轮转、头 256B 不变的更大替换仍判轮转、纯追加不判轮转且二次读 `bytesRead 0`），`test/codebuddy.test.mjs` 15/15；既有 `codebuddy rotation rescans the file and reports it` 未回归。
- 泳道：数据可信；严重度：High；批次：R7；依赖：无。
- 现状：`src/adapters/codebuddy.mjs:366-367` 只比“新尺寸小于旧 offset”，是仓里唯一不用 `file-state.mjs` 三重判定的文件适配器。
- 范围：迁到 `src/adapters/file-state.mjs` 的 `identity + head + anchor` 判定，与 raccoon/codearts 统一。此卡是 A04（轮转逻辑分裂两套）的止血部分，完整统一在 R13。
- 验收标准：
  1. 同名替换且新文件比旧 offset 长时，正确识别为轮转并从 0 重读，不产生半行错位。
  2. `size` 与 `mtime` 都没变但内容替换时，不漏采。
  3. 正常追加不触发重建；游标与 `rotatedFiles` 语义与 raccoon 一致。
  4. 临时夹具覆盖上述三种情形，源目录只读。
- 备注：`file-state.mjs` 已有 `assertFileSnapshot`/`readFileSnapshot` 的四重比对，本卡只是把 codebuddy 接上去，不应改动 `file-state.mjs` 本身——它的改动风险归 D84（快照失败无退让）。

#### D49：dsh / raccoon 类型硬判静默丢整条记录

- 状态：已修（0.1.132，待发布）。实测结论：`src/adapters/dsh.mjs` 与 `src/adapters/raccoon.mjs` 均改用 `toInt` + 新增模块级 `STEP_SCOPED_TYPES` 集合，只有“本应带 step 的记录”才 `badLines += 1`——**不能无条件记账**，否则 `turn/start`、`turn/end` 这类合法地不带 step 的记录会把既有 `extractSessionEvents tolerates torn JSONL lines`（断言 `badLines === 1`）打成 3。dsh 另把 `model/selection`、`request/header` 分支的 turn 也改用 `toInt`，避免字符串 turn 丢模型。回归各 2 条：字符串 turn/step 正常入库（badLines 0、requests 1）、`turn: 'nope'` 的 step 域记录记 badLines 2 而 turn/start+turn/end 记 0。`test/dsh.test.mjs` 22/22、`test/raccoon.test.mjs` 21/21。
- 泳道：数据可信；严重度：High；批次：R7；依赖：无。
- 现状：`src/adapters/dsh.mjs:260` 与 `src/adapters/raccoon.mjs:162` 用 `if (!Number.isFinite(data.turn) || !Number.isFinite(data.step)) continue;` 硬判，而同文件已有 `toInt()`。上游把 `turn` 写成字符串 `"3"` 即整条记录消失，且 `badLines` 与 `coverage.steps` 都为零。
- 范围：改用 `toInt`，`null` 时 `badLines += 1` 再 `continue`。这是 dsh 与 raccoon 两个默认启用、数据量最大的源。
- 验收标准：
  1. `turn`/`step` 为字符串数字时正常入库，不再丢弃。
  2. 真正非数字时丢弃并 `badLines += 1`，`coverage` 可见。
  3. `run.badLines` 与 `coverage.badLines` 一致，不为零。
  4. 回归夹具覆盖字符串、浮点、null、缺失四种形态。
- 备注：本卡修完应能立刻暴露历史上被静默丢掉的量——建议在验收时记录修复前后同一夹具的 `coverage.steps` 差值，写进 CHANGELOG 作为证据。

#### D50：三处无上限整文件读入内存

- 状态：已修（0.1.132，待发布）。实测结论：`src/adapters/file-state.mjs` 新增 `MAX_SNAPSHOT_BYTES = 256MB`、`READ_CHUNK_BYTES = 4MB`、`fileTooLarge()`（`error.code = 'file_too_large'`），`readFileSnapshot` 改 4MB 分块 + `Buffer.concat`，超限**拒绝而非截断**（9 个调用方都要整条尾巴解析 frame/JSON，截断只会在下一 tick 重试）；第一版曾加 `windowBytes` 提前停，因会打挂 `test/qoder.test.mjs:779-814` 的 `bytesRead` 断言而整体删除。`codebuddy.mjs:396` 的分配点已在 D48 收敛进 `file-state.mjs`，无需再改。`dsh.mjs` 保留整帧解码，`fs.readFile` 前后各加一处上限检查，超限时 `errors.push('<relPath>: file_too_large: ...')` + `unreadable.add()` + 保留旧游标 + continue——**推 `result.errors` 而非 throw**，因为 `src/store/ingest.mjs:179-185` 会把它合并进 `run.error` 并写 `source_state.last_error`，throw 则走 catch 且游标不前进 = 整源永久停摆。回归 `test/file-state.test.mjs` 4/4（跨 4MB 块的中文多字节逐字节一致、注入 `{limit:1024}` 触发 `file_too_large`、末尾无换行读到 EOF），adapter 组 149/149。
- 泳道：工程硬化；严重度：High；批次：R7；依赖：无。
- 现状：`src/adapters/file-state.mjs:120` 的 `Buffer.alloc(before.size - offset)`、`src/adapters/codebuddy.mjs:396` 的 `Buffer.alloc(length)`、`src/adapters/dsh.mjs:516` 的 `await fs.readFile(file.path)` 都按文件剩余大小一次性分配。dsh 的整帧解码是刻意设计（`:506-507` 注释记录 9MB 实测 55ms），但没有上限。
- 范围：`file-state.mjs` 与 `codebuddy.mjs` 改分块读（4MB 一块）并用 `lastIndexOf('\n')` 对齐行边界；`dsh.mjs` 保留整帧解码但加硬上限（256MB），超限时明确报 `file_too_large` 而不是静默失败。切块逻辑不要新写——仓里已有六份实现（A03），本卡挑一份最完整的抽出来复用即可，避免制造第七份。
- 验收标准：
  1. 构造 GB 级夹具时进程堆不爆，读取按块推进，行边界不错位。
  2. 超过 dsh 硬上限的文件产生 `file_too_large` 明确错误，`source_state.last_error` 可见，不是 `run.error` 里的一句堆栈。
  3. 正常尺寸文件（含 9MB 量级）读取结果与改动前逐字节一致。
  4. 分块读的边界用例：末尾无换行、单行超块大小、多字节字符跨块。
- 备注：多字节跨块是这类改动最常见的坑，验收第 4 条必须真的构造跨块的中文/emoji 用例。

#### D51：`intervalHours` 为 NaN 时每 60 秒做一次全库 VACUUM INTO

- 状态：已修（0.1.132，待发布）。实测结论：`src/store/backup-worker.mjs` 新增 `DEFAULT_INTERVAL_HOURS = 24` 与 `parseIntervalHours()`；`readConfig()` 对 `undefined` 走默认（未配置不算错），非法值降级为 `warning` 而非 `error`——坏 keep 会让 `runBackup` 不安全必须阻断，坏 interval 只丢节流。`status()` 只读 `cfg.warning`（第一版写成 `cfg.warning ?? state.warning` 会让配置修好后旧警告黏住，测试抓到后改掉）。回归 2 条：`['24h', null, 0, -1, 'Infinity', 'NaN']` 均回落 24h 且 `warning` 匹配 `/backup\.intervalHours.*positive number of hours/i`、`error === null`，两次 `runNow()` 后 `totalRuns === 2`；合法 1/6/24/168 语义不变。`test/backup-worker.test.mjs` 8/8。
- 泳道：工程硬化；严重度：High；批次：R7；依赖：无。
- 现状：`src/store/backup-worker.mjs:26` 的 `Math.max(1, Number(block.intervalHours ?? 24))` 在配置写 `"24h"` 时得到 `NaN`（已实测 `Math.max(1, NaN) === NaN`），`:51` 的 `Date.now() - lastRunAt < NaN` 恒为 false，节流失效，而 `:90` 每 60 秒 tick 一次。
- 范围：改成显式有限性校验并回落 24，非法值走该文件已有的 `error` 上报机制（`:28-30`）。同时把 tick 周期与节流判定分离，避免今后再出现“节流常量失效即全速”。
- 验收标准：
  1. `intervalHours` 为 `"24h"`、`null`、`0`、`-1`、`Infinity` 时均回落 24 小时，且 `error` 字段有记录。
  2. 连续 10 分钟运行只产生一次备份，不是十次。
  3. 合法值 1、6、24、168 的节流行为与改动前一致。
  4. 备份目录磁盘占用可预期；回归用临时备份目录。
- 备注：这个缺陷的破坏力是双向的——先写满磁盘，再因为写不下而失败，恰好把最需要备份的时刻变成最没空间的时刻。

#### D52：`serve --interval` / `--buffer` 无校验

- 状态：已修（0.1.132，待发布）。实测结论：`src/realtime/ring-buffer.mjs` 新增 `DEFAULT_RING_CAPACITY = 500`、`MAX_RING_CAPACITY = 100_000` 与 `normalizeCapacity()`（NaN/0/负数/非数字/Infinity 一律回落 500，超上限钳到 100000）；`src/realtime/collector.mjs` 新增 `MIN_POLL_INTERVAL_MS = 100`、`MIN_TIMER_INTERVAL_MS = 1`、`MAX_POLL_INTERVAL_MS = 3600000` 与 `normalizePollInterval()`，构造路径用 1ms 下限（放行测试用的小值）、`setIntervals` 用 100ms 用户面下限；`src/cli.mjs` 抽 `numberFlag(flags, key, { min, max, fallback, strict })` 与 `numberFromConfig()`，`serve` 的 `port`/`buffer`/`interval`/`idle-interval` 与 `mcp` 的 `port` 全部走它。**`port` 用 `strict: true`**：端口是地址不是偏好，把 99999 钳到 65535 会绑到 operator 没要求的端口，故越界直接报错退出。新建 `test/cli-number-flags.test.mjs` 6/6：RingBuffer 七种非法容量回落且仍淘汰、collector 不 arm NaN 定时器（`process.on('warning')` 断言 0 次 `TimeoutNaNWarning`）、`setIntervals` 与构造共用下限、`serve --interval abc --buffer abc` 打印三条 note 且 `/health` 无 `"activeIntervalMs": 1`、`--port 99999` 非零退出、`--interval 99999999` 钳到 3600000。
- 泳道：工程硬化；严重度：High；批次：R7；依赖：无。
- 现状：`src/cli.mjs:939` 的 `new RingBuffer(Number(flagString(flags, 'buffer') ?? 500))` 与 `:981-982` 的 `activeIntervalMs: Number(...)` 只做 `Number()`。`--interval abc` 得 NaN，Node 的 `setTimeout(fn, NaN)` 降级为 1ms 并打 `TimeoutNaNWarning`，collector 进入 1ms 轮询；`--buffer abc` 得 `RingBuffer(NaN)`，`items.length > NaN` 恒 false，永不淘汰。对比 `src/realtime/collector.mjs:114-115` 的 `setIntervals` 有校验，构造入参却没有。
- 范围：抽 `numberFlag(flags, key, { min, max, fallback })`，所有数值 flag 走它；`serve` 的构造路径与 `setIntervals` 共用同一组边界常量。此卡同时为 D91（report 的 limit 未校验）与 D99（alerts --limit）提供同一个工具函数。
- 验收标准：
  1. `serve --interval abc` 回落默认值并打印一条明确提示，不进入 1ms 轮询。
  2. `serve --buffer abc` 回落 500，环形缓冲正常淘汰。
  3. `--interval 0`、负数、超大值按边界钳制，不产生 0ms 定时器。
  4. 合法值行为与改动前一致；`setIntervals` 与构造路径的边界常量来自同一处。
- 备注：验收第 1 条要真的断言“没有 TimeoutNaNWarning”，而不是只断言配置值——这个缺陷的症状在警告里，不在配置里。

### 9.5 R8 逐缺陷范围与验收（P1，20 卡）

#### D54：延迟事务先读后写，`busy_timeout` 救不了 `BUSY_SNAPSHOT`

- 状态：已修（0.1.134，待发布）。实测结论：`src/store/credits.mjs:98` 与 `src/store/activity.mjs:87` 的 `db.exec('BEGIN')` 改为 `BEGIN IMMEDIATE`，各带注释说明“deferred BEGIN 先拿读快照，并发提交后写变 `SQLITE_BUSY_SNAPSHOT`，busy handler 不被调用，`src/db/index.mjs:33` 的 `busy_timeout=5000` 完全无效”。全库 21 处 `BEGIN` 逐处核过：其余读后写的位置（`src/db/index.mjs:51`、`src/store/state.mjs:52`、`src/store/restore.mjs:127`、`src/config.mjs:125`、`src/accounts/store.mjs:68`、`src/recap/expanded-store.mjs:135`/`:188`、`src/recap/store.mjs:32`/`:296`/`:383`、`src/recap/todo-state.mjs:88`）本就是 `BEGIN IMMEDIATE`；`src/store/ingest.mjs:114`/`:134`、`src/store/events.mjs:160`/`:224`、`src/store/calibration.mjs:8`、`src/recap/store.mjs:251` 是纯写无读；`src/adapters/zcode.mjs:108`、`src/adapters/qoder-credits.mjs:109` 开的是只读源库，不需要写锁（busy_timeout 归 D58）。**反向验证**：临时改回 `BEGIN` 后两条新用例都在约 170ms 内直接抛 `Error: database is locked`（`test/db-busy.test.mjs:143:22` 与 `:181:22`），证明用例真能拦住回归；改回 `BEGIN IMMEDIATE` 后各 725.9ms / 720.4ms 通过。
- 泳道：数据可信；严重度：High；依赖：无。
- 现状：`src/store/credits.mjs:93,102,104` 与 `src/store/activity.mjs:73,82,84` 均为 `BEGIN`（deferred）→ 读 → 写。WAL 下读快照建立后若其他进程提交了写，升级为写立即返回 `SQLITE_BUSY_SNAPSHOT`，且 busy handler 不被调用，`src/db/index.mjs:33` 的 `busy_timeout=5000` 完全无效。
- 范围：需要读后写的批量操作改用 `BEGIN IMMEDIATE`（`src/config.mjs:125` 已是此写法），或把“先读判重”改成纯写 + `ON CONFLICT`。
- 验收标准：1. 两个连接并发执行同一批 upsert，无整批 ROLLBACK；2. `test/db-busy.test.mjs` 补上“有读再写”的场景（现有测试只覆盖无读直接写，掩盖了这条路径）；3. 单进程路径性能不回退；4. 冲突时表现为逐行去重而非整体失败。

#### D55：`activity` 第二个唯一索引导致静默丢行

- 状态：已修（0.1.134，待发布）。实测结论：`src/store/activity.mjs:75` 新增 `byRawRef` 查询（`SELECT source, session_id, agent_id, raw_ref FROM activity_session WHERE source = ? AND raw_ref = ?`）与 `:81` 的 `rekey` 语句；insert 分支在 `changes === 0` 时查 `byRawRef`——查不到记 `bad.push({ reason: 'insert ignored by an unknown constraint' })`，查到则按 `raw_ref` 把行搬到新的 `(session_id, agent_id)`（`moved.changes > 0` 记 `updated`，否则记 `duplicates`）。语义是“同一源文件换了 (session_id, agent_id) 时搬行，而不是丢弃”。**反向验证**：把 `byRawRef.get(...)` 短路成 `null` 后新用例立即报 `AssertionError: a raw_ref collision must re-key the existing row`；恢复后通过。回归 `test/activity.test.mjs` 4/4、`test/db-busy.test.mjs` 5/5。
- 泳道：数据可信；严重度：High；依赖：D54。
- 现状：`src/store/activity.mjs:68,84-89` 用 `INSERT OR IGNORE`，`changes === 0` 时直接 `continue`，既不 `inserted++` 也不进 `bad`/`duplicates`。而 `activity_session` 除主键外还有 `UNIQUE(source, raw_ref)`（`src/db/migrations.mjs:500`）。
- 范围：`changes === 0` 时定位冲突索引，按结果记 `duplicates` 或 `bad`；或把 `raw_ref` 的唯一性显式建模成 UPSERT。
- 验收标准：1. `raw_ref` 相同但 `session_id`/`agent_id` 变化的行不再静默消失；2. `run.activityBad` 与实际丢弃数一致；3. 主键冲突仍按 duplicates 计；4. 会话重命名、切换 agent 两个场景各一条回归。

#### D56：Qoder 校准因子每变必全量重建

- 状态：已修（0.1.133，待发布）。实测结论：`rebuild` 判定（`src/adapters/qoder.mjs:220`）去掉 `factorsChanged`，只留 `pendingRebuild || rotatedSet.size > 0 || staleParser`；新增 `modelSignature()` 逐 model 比对前后校准，因子变化时返回 `recalibrate: [model...]` 而不重建。落库侧新增 migration 18 `usage-token-estimates`（`usage_event.tokens_in_est` / `tokens_out_est` + `idx_event_source_model`），`src/store/events.mjs` 新增 `recalibrateEvents()` 用 `CASE WHEN tokens_in_est IS NULL THEN input_tokens ELSE MAX(0, CAST(ROUND(tokens_in_est * ?) AS INTEGER)) END` 就地重定价，`src/store/ingest.mjs` 在 `result.recalibrate` 时调用并记 `run.rowsRepriced`。**踩坑**：单条 UPDATE 里把同一 CASE 表达式在 `total_tokens` 中重复展开会产生 8 个占位符而只绑 6 个参数，`run()` 静默匹配 0 行、`changes: 0`；改为两条语句（先 token、后 `total_tokens = input_tokens + output_tokens`）才对。实测 1 万条历史：全量重放 131.8ms / 3015560B，增量 1.6ms / 291B。回归 `test/qoder.test.mjs` 40/40（含 100 次追加只解析一次、因子变化重定价与全量重建一致、轮转与 parserVersion 升级仍重建、1 万条 O(delta)）。
- 泳道：成本与价值；严重度：High；依赖：无。
- 现状：`src/adapters/qoder.mjs:218-220` 的 `factorSignature(calibration) !== factorSignature(prevCalibration)` 恒为真（`sums` 随每条带 recorded token 的记录变化），于是每条新记录都触发 `:223-264` 从 offset 0 重读所有 jsonl，配合 ingest 的 purge + reinsert 全表重写，呈 O(n²)。
- 范围：把“校准因子变化”与“需要重解析”解耦——因子变化只重算金额（一次 UPDATE），只有 `pendingRebuild`/`rotatedSet`/`staleParser` 才触发重建。
- 验收标准：1. 连续追加 100 条记录，只发生一次解析（用读取计数器断言），不是 100 次；2. 因子变化后金额确实被重算且结果与全量重建一致；3. 真实轮转与 parserVersion 升级仍触发重建；4. 长历史（1 万条）场景下单轮耗时从 O(n²) 降到 O(n)，记录实测数字。
- 备注：`recalibrateEvents` 只更新 token 列，不碰 `credits`，因此 `trg_usage_credit_turn_update`（`UPDATE OF source, session_id, turn_id, credits`）不会触发，已冻结的 `credits_excluded` 语义不受影响。

#### D57：Qoder cursor 里存无界样本数组

- 状态：已修（0.1.135，待发布）。实测结论：`src/qoder/calibration.mjs` 新增 `export const SAMPLE_WINDOW = 500`、`emptyBucket()`、`pushPair(pairs, pair)`（每次 push 后 `if (pairs.length > SAMPLE_WINDOW) pairs.splice(0, pairs.length - SAMPLE_WINDOW)`，因此旧版无界 cursor 在下一轮自动收敛，不需要 rebuild）与 `export function cloneSums(sums)`（逐 model 复制 bucket 并复制 `pairsIn`/`pairsOut`）；`accumulateRecords` 改走 `emptyBucket()`/`pushPair()`；`src/adapters/qoder.mjs:159` 的 `let sums = { ...prevSums };` 改为 `cloneSums(prevSums)`。实测：真实库 `qoder` cursor 曾达 340177B 而样本只有 69 对；回归 `test/qoder-calibration-window.test.mjs` 4/4（600 条后 pairs 恒为 500、`inSamples` 仍为 600，追加 100 条后 cursor 增长 < 200B；2000 对的旧 cursor 一轮内被裁到 500 且 `rebuild === false`），qoder 组 48/48 全绿。`scripts/verify-m13.mjs` 的 M13-3/M13-4 已改用 `tailPairs(pairs)` 对独立重放的尾部窗口比对（该脚本刻意不 import `src/qoder/`，`SAMPLE_WINDOW = 500` 以字面量同步），`verify:m13` 8/8 仍绿。
- 泳道：成本与价值；严重度：High；依赖：D56。
- 现状：`src/adapters/qoder.mjs:149` 的 `let sums = { ...prevSums }` 只复制顶层，`bucket` 是同一对象引用，`src/qoder/calibration.mjs:17,23` 的 `accumulateRecords` 原地 `push`，`pairsIn`/`pairsOut` 每条记录存一对样本，最终整份 `sums` 序列化进 `source_state.cursor`（`qoder.mjs:289`）。
- 范围：样本只保留固定窗口（如最近 500 对），或改成流式充分统计量（sum/sumsq/count）不存原始对。
- 验收标准：1. cursor 大小在长跑后保持常数（断言字节数上限）；2. 校准结果与保留全量样本时在给定容差内一致；3. 错误路径复用 `prevSums` 时拿到的是未被改写的值（当前被同步污染）；4. 旧 cursor 可平滑升级，不要求用户重建。

#### D58：两个 SQLite 源未设 `busy_timeout`

- 状态：已修（0.1.135，待发布）。实测结论：新建 `src/adapters/sqlite-source.mjs`，`export const SOURCE_BUSY_TIMEOUT_MS = 5000`（三源统一，miaoshou 原为 2000）；`openReadOnlySource(dbPath, { label, busyTimeoutMs })` 先 `PRAGMA busy_timeout = N` 并读回校验，再主动执行 `SELECT count(*) FROM sqlite_master` 提前取读锁（实测 `DatabaseSync` 构造与 pragma 读回都不取锁，而 `sqlite_master` 查询会取锁，故等待与超时报告必须收敛在 open 这一处），失败时 `describeBusyFailure` 抛 `${label} is locked by another process: waited ${timeout}ms ...`（`code: 'sqlite_source_busy'`）；`src/adapters/zcode.mjs`、`src/adapters/qoder-credits.mjs`、`src/adapters/miaoshou.mjs` 三处 `openSource`/`openReadOnly` 全部改走 helper，`grep DatabaseSync src` 确认上游编辑器库只剩 helper 一条路径（其余命中均为自有库或临时快照）。实测：不设 pragma 时持锁下 29ms 即 `database is locked`，设 3000ms 后等 1245ms 成功；回归 `test/sqlite-source.test.mjs` 4/4（zcode 等锁 933.9ms、qoder-credits 等锁 938.9ms、超时错误命名、结构守卫）。
- 泳道：工程硬化；严重度：High；依赖：无。
- 现状：`src/adapters/qoder-credits.mjs:30` 与 `src/adapters/zcode.mjs:8` 的 `new DatabaseSync(dbPath, { readOnly: true })` 未设 busy_timeout，三处 `openSource` 里只有 `src/adapters/miaoshou.mjs:61` 设了 2000ms；同仓 `src/db/index.mjs:33` 对自家库设了 5000ms。
- 范围：抽 `adapters/sqlite-source.mjs` 统一 open + busy_timeout + identity + rebuild 判定（完整抽取在 R13 的 A03，本卡先做最小统一）。
- 验收标准：1. 上游库被独占写时采集等待而非立即 `SQLITE_BUSY` 失败；2. 超时后错误信息含源名与超时值；3. 三个 SQLite 源的 busy_timeout 来自同一常量；4. 只读连接仍只读。

#### D59：轮转分支不清 `credit_event`，重复计费

- 状态：已修（0.1.136，待发布）。泳道：成本与价值；严重度：High；依赖：无。实测结论：卡片假设的前缀格式成立——`credit_event` 与 `usage_event` 一样按 `raw_ref` 的 `${relPath}:` 前缀分段（rebuild 分支的 `purgeRebuildCredits` 已在用 `instr(raw_ref, ?) = 1`），故无需先修前缀格式。改动三处：`src/store/credits.mjs` 新增 `deleteCreditsByRawRefPrefix(db, source, prefix)`；`src/store/ingest.mjs` 轮转分支按 `adapter.creditSource ?? adapter.id` 无条件清积分行（`qoder-credits` 适配器 id 与 credit 源名 `qoder` 不同，沿用 rebuild 分支的同一映射）；轮转分支的 `upsertCreditEvents` 从事务提交后移入事务内，插入失败连同清理一起回滚。删除本身会触发 `trg_credit_turn_usage_delete`，把 `usage_event.credits` 从 `credits_excluded` 恢复，计费优先级无需额外处理。新增 `test/ingest-rotation-credits.test.mjs` 四条回归（红→绿：首跑 2 红 2 绿），全量 `npm test` 691/691。
- 范围：轮转分支补 `deleteCreditsByRawRefPrefix`。
- 验收标准：1. 文件轮转后旧积分行被清除，不出现同一请求两条积分；2. 积分总额在轮转前后可复算一致；3. rebuild 分支行为不变；4. 回归需先确认轮转路径下 `credit_event` 的 `raw_ref` 前缀格式与本卡假设一致（报告标注置信度为“较可能”），不一致则先修前缀格式再改删除。

#### D60：妙手单侧 usage 整条丢弃

- 状态：已修（0.1.137，待发布）。实测结论：三家口径统一为“保留行 + 缺失侧记 0 + `token_quality = 'mixed'`”，只有两侧都缺才记坏行。`src/adapters/miaoshou.mjs` 的守卫从 `input === null || output === null` 改为 `input === null && output === null`，新增 `incomplete` 标记随 raw 透传，`normalizeMiaoshou` 据此写 `mixed`；`src/adapters/minimax.mjs` 原先只对 input 记 0、output 缺失仍丢整条，现同样改为双侧判定 + `incomplete`；`src/adapters/zcode.mjs` 原先单侧写 null（与“该源无此列”不可区分），现写 0 + `mixed`，`total_tokens` 回退为 `computed_total_tokens ?? input + output`，`output_tps` 仍只在真实 output 存在时计算。报表侧 `src/report/engine.mjs` 的 `buildExportMeta` 新增 `incompleteRatio`（`mixed / total`），`src/cli.mjs` 的 CSV/Markdown 水位注释同步输出 `incompleteRatio=`，与既有的 `estimatedRatio` 分开（mixed 不计入估算率）。回归 `test/token-quality-partial.test.mjs` 9/9（三家各一条单侧用例 + 一条三家一致性用例 + 两侧都缺的坏行用例 + 导出水位用例），并同步更新 `test/miaoshou.test.mjs` 与 `test/cli.test.mjs` 的既有断言；全量 `npm test` 700/700、`npm run gate:fast` exit=0 零失败。
- 泳道：数据可信；严重度：High；依赖：无。
- 现状：`src/adapters/miaoshou.mjs` 的 `if (input === null || output === null) { badEvents += 1; continue; }` 曾要求两侧都在，对比 `minimax.mjs` 只对 input 记 0、`zcode.mjs` 单侧写 null，三家同一情形三种口径。
- 范围：缺失侧记 0，保留记录，用已有的 `token_quality` 机制标记不完整。
- 验收标准：1. 仅缺 `output_tokens` 的完成事件入库且 `input` 不为零；2. `token_quality` 标记为不完整，报表口径能区分；3. 三家源对同一情形的处理一致（minimax/zcode/miaoshou 各一条回归）；4. 两侧都缺时才记 `badEvents`。

#### D61：Qoder 畸形行永久静默丢弃

- 状态：已修（0.1.133，待发布）。实测结论：`src/qoder/parse.mjs` 的 `initialFileState()` 新增 `badLines: 0`（累计值，跨块继承），JSON.parse 的 catch 与 `processEntry` 的 catch 均改 `state.badLines += 1`；`parseSessionChunk` 返回 `{ records, state, badLines: 增量, badLinesTotal: 累计 }`；`src/adapters/qoder.mjs` 按文件取增量（`prevBad = rebuild ? 0 : prevState?.badLines ?? 0`，仿 `skippedNoEnd` 算法）并替换 `:297` 的硬编码 `badLines: 0`，`src/store/ingest.mjs:154` 的 `run.rowsBad` 自动并入。回归 `test/qoder.test.mjs` 40/40 全绿。
- 泳道：数据可信；严重度：High；依赖：无。
- 现状：`src/qoder/parse.mjs:61-65` 的 `catch { continue; }` 在行已被计入 `consumed`（`:56`）之后，offset 前进、永不重试、无计数；外层 `src/adapters/qoder.mjs:297` 的 `badLines: 0` 是硬编码；`processEntry` 的 try/catch（`:66-70`）同样全吞。
- 范围：`catch { badLines += 1; continue; }`，并把真实 `badLines` 透出。
- 验收标准：1. 畸形行被计数且 `coverage.badLines` 可见；2. 正常行不受影响；3. `processEntry` 内异常同样计数；4. 回归覆盖 JSON 语法错、字段类型错、截断行三种。
- 备注：`badLines` 存成累计值而非增量，是因为 cursor 里的 `state` 会跨块继承；只在适配器出口换算成增量，才能既保证“不忘记”又保证 `rowsBad` 不被重复累加。

#### D62：Qoder 兜底 `event_id` 依赖块内偏移

- 状态：已修（0.1.133，待发布）。实测结论：`src/qoder/parse.mjs` 新增 `contentId(fileMeta, rawLine)` = `createHash('sha256').update(`${sessionId}\u0000${rawLine}`).digest('hex').slice(0, 32)`；`parseSessionChunk` 逐行算 `lineId` 并作为第五参传入 `processEntry`/`processCompactBoundary`；两处兜底 id 由 `${sessionId}:${offset}:${n}` 改为 `lineId`，`entry.uuid` 与 `modelRequestIds[0]` 的优先级不变。回归 `test/qoder.test.mjs` 40/40 全绿（含 100 次追加与 1 万条 O(delta) 用例）。
- 泳道：成本与价值；严重度：High；依赖：D56。
- 现状：`src/qoder/parse.mjs:150` 的 `id: entry.uuid ?? \`${fileMeta.sessionId}:${state.offset}:${records.length}\`` 中 `state.offset` 在整块解析期间不变，只靠 `records.length` 区分，上游插入或删除一行则后续所有记录 id 全部错位，`INSERT OR IGNORE` 失效导致重复计费。
- 范围：兜底 id 改用内容哈希（`sha256(sessionId + lineText)`），与行位置解耦。
- 验收标准：1. 在文件中间插入一行后重新解析，已有记录 id 不变、无重复计费；2. 有 `entry.uuid` 时行为不变；3. 哈希计算不显著拖慢解析（记录实测耗时）；4. 迁移时旧 id 与新 id 的对应关系不产生重复行。
- 备注：`processCompactBoundary`（原 `:193`）的兜底 id 同样依赖 `state.offset`，本卡一并改掉；哈希取前 32 个 hex 字符，在 1 万条量级下碰撞概率可忽略。

#### D63：ZCode 查询依赖 `session` 表但 `discover` 不校验

- 状态：已修（0.1.138，待发布）。实测结论：`discover` 现在同时检查 `session` 表并把结论作为 `hasSession` 传下去；`readIncremental` 不信任 discover 的快照，读前按活 schema 重新选 SQL，所以 discover 与 read 之间删表也不会炸。缺表时源仍 available，但 `errors` 里带一条 `session table missing: project attribution is unavailable`，行照常入账、`project_key` 为 null，`last_error` 可读，恢复后 `project_key` 回到真实值。回归 `test/zcode.test.mjs` 9/9（新增 2 条：缺表仍读出行、`ingestSource` 降级→恢复）。
- 泳道：数据可信；严重度：High；依赖：无。
- 现状：`src/adapters/zcode.mjs:64` 的 `FROM model_usage m LEFT JOIN session s ON m.session_id = s.id`，而 `discover`（`:80-81`）只校验 `model_usage` 存在。上游删表时 prepare 抛错，`discover` 仍返回 available，每 tick 失败且永不降级。
- 范围：`discover` 校验查询涉及的全部表；或把 `LEFT JOIN` 改成子查询，表缺失时降级为不取 session 字段。
- 验收标准：1. `session` 表缺失时源状态明确降级，不是“正常但没数据”；2. 表存在时行为不变；3. 降级后 `last_error` 可读；4. 恢复后状态可回到正常。

#### D64：假日日历只覆盖 2026

- 状态：已修（0.1.138，待发布）。实测结论：`costForBucket` 的 `canSplit` 增加 `holiday.covered` 条件，日历说不清的日期直接按平价计，`peakContext` 透出 `calendarCovered`/`isHoliday`/`isMakeupWorkday`；三个报表各加行级 `peak_calendar_covered`（null = 该行无峰谷价目，问题不适用）与 `summary.peakCalendarUncoveredRows`，matrix/billing 用 `peak_rule_groups`/`calendar_uncovered_groups` 计数而非布尔，合并 cell 后仍能回答“猜没猜过”；CLI 三种报表加“峰谷日历”列与 `calendarNote()` 汇总句，桌面端 cost/matrix/billing 三页同口径。回归：`test/pricing.test.mjs` 新增 3 条 D64（时区不可描述、年份未覆盖、行级标记区分），全量 707/707。
- 泳道：成本与价值；严重度：High；依赖：无。
- 现状：`pricing/holidays.json`（仓库根，经 `src/pricing/holidays.mjs:3` 的 `new URL('../../pricing/holidays.json', import.meta.url)` 加载）实测 `version: "2026.11.25"`、`ranges` 7 段、年份集合仅 `["2026"]`、无调休记录。`src/pricing/holidays.mjs:22` 在年份不覆盖时返回 `covered: false`，而 `src/report/cost.mjs:22` 仍照常判峰谷，`:57` 对外声称 `excludeHolidays` 默认 true。
- 范围：`covered: false` 时金额标记为估算并在 UI 显式提示；年份不覆盖时拒绝出峰谷金额而不是猜。
- 验收标准：1. 2025/2027 的日期不再按工作日高峰静默计价，而是标记未覆盖；2. 2026 覆盖区间行为不变；3. 行级标记而非只有 `summary.peakCalendarCovered` 一个汇总位；4. 报表页与 CLI 都能看出哪些行是猜的。

#### D65：无调休补班日数据

- 状态：已修（0.1.138，待发布）。实测结论：`pricing/holidays.json` 升到 `version 2026.11.29` + `schema 2`，新增 6 天调休（`2026-01-04`、`02-14`、`02-28`、`05-09`、`09-20`、`10-10`，据国办发明电〔2025〕7号原文），`source` 从转载页换成 gov.cn 原文；`src/pricing/holidays.mjs` 加载时校验调休日期（格式、年份覆盖、与法定假日冲突则假日优先），并导出 `HOLIDAY_CALENDAR_SCHEMA` 与 `HOLIDAY_CALENDAR_WARNINGS`（旧文件可加载，schema 不匹配给 warning 而不是崩）；`periodFor(rule, dow, hour, { makeupWorkday })` 让调休压过 weekday 列表。回归：`test/pricing.test.mjs` 新增 3 条 D65（调休周六按高峰计价、`periodFor` 第四参、日历自带 schema 与调休声明），全量 707/707。
- 泳道：成本与价值；严重度：High；依赖：D64。
- 现状：`src/pricing/peak.mjs:48` 的 `rule.weekdays?.includes(Number(dow)) ?? true` 默认周一至周五，无 `makeupWorkdays` 概念，调休上班的周六被判低谷。
- 范围：`holidays.json` 增加 `makeupWorkdays` 段并在判峰谷时优先于 `weekdays`。
- 验收标准：1. 调休周六按工作日计价，不判低谷；2. 法定假日仍判非高峰；3. 数据缺失年份走 D64 的未覆盖路径；4. 日历文件 schema 变更带版本号，旧文件可加载并提示。

#### D66：布尔 flag 吞掉位置参数

- 状态：已修（0.1.139，待发布）。实测结论：解析器搬到 `src/cli-args.mjs`，每个命令在 `COMMAND_FLAGS`（Map，15 条）里声明自己的 flag 集合，`BOOLEAN_FLAGS`（12 个）同时服务 `=` 与空格两种形式，`cli.mjs` 里原有的 `BOOLEAN_FLAGS`/`coerceFlagValue`/`parseArgs` 三份定义与手写的 `COMMANDS` 字面量全部删除，`parseArgs` 按声明消费：布尔 flag 只从 `=` 形式取值，不再吃下一个 token；取值 flag 缺值直接报错而不是把下一个 flag 当值。`report --json cost` 现在 `positional = ['cost']`、`kind` 正确；`--json=false` 是真布尔，走文本渲染。回归 `test/cli-flags.test.mjs` 17 条（含逐命令表格、全 flag 往返、两个端到端），全量 724/724。
- 泳道：产品化；严重度：High；依赖：无。
- 现状：`src/cli.mjs:75-80` 只以 `--` 前缀判断是否带值，不区分布尔型与取值型。实测 `parseArgs(['report','--json','cost'])` 得 `flags.json = "cost"`、`positional = []`；`--json=false` 得字符串 `"false"`，真值判断仍输出 JSON。
- 范围：每个命令声明 flag 规格（布尔 / 取值 / 可选取值），解析器按规格消费。此卡同时解掉 D102（未知参数静默忽略）。
- 验收标准：1. `report --json cost` 的 `cost` 进 positional，报表类型正确；2. `--json=false` 不输出 JSON；3. 所有现有命令的 flag 解析行为有回归（逐命令表格化断言）；4. 未知参数报错非零退出；5. 与 D53 的布尔归一层共用同一份白名单，不出现两套真值判断。
- 备注：布尔 flag 的空格形式（`--apply true`）现在把 `true` 留在 positional——吞下一个 token 正是本卡要消灭的行为。全仓扫描确认无任何调用点用这种写法，故不破坏兼容；若要支持，应显式写成 `--apply=true`。A10 的“命令注册三处维护”只解了一半：命令列表现在只有 `COMMAND_FLAGS` 一处，`main()` 的 switch 与 help 文案仍是手写，彻底收敛留给 R13 的 A10。

#### D67：快照窗口只在读取时裁剪

- 状态：已修（0.1.140，待发布）。泳道：工程硬化；严重度：High；依赖：无。实测结论：`src/realtime/snapshot-state.mjs` 抽出 `pruneWindow()`（读路径与写路径共用同一条 `ts_utc >= now - ACTIVE_WINDOW_MS` 判定，带 `some()` 预检，无需裁剪时不做 `filter` 分配），`apply()` 在 push 后按 `WINDOW_PRUNE_EVERY = 64` 摊还触发裁剪，`snapshot()` 仍每次裁剪并把计数器归零；`ACTIVE_WINDOW_MS` 与 `WINDOW_PRUNE_EVERY` 改为具名导出，状态对象多一个 `windowSize()` 供回归观测（生产路径不读）。选摊还而非环形结构：窗口的裁剪条件是时间而不是条数，环形只能丢最旧、不能回答“这条还在活跃窗口内吗”，而 `activeSessions` 必须严格按 5 分钟切。**实测 24 小时**（每秒 10 条、共 864000 条事件、每小时一次快照读取、`global.gc()` 后取样）：窗口峰值 3041 行（理论上界 `3000 + 64 = 3064`），RSS 从 48.0MB 到 114.8MB 后逐小时持平、heapUsed 全程稳定在 4.6MB；同条件关掉写路径裁剪的对照组 heapUsed 从 4.2MB 线性涨到 112.1MB、RSS 从 115.8MB 涨到 241.2MB，即修复前是每天约 +108MB 的无界增长。回归 `test/live-cache.test.mjs` 新增 3 条（只 apply 不 snapshot 时窗口有上界且读一次即收拢到活跃行、86400 条 24 小时长跑窗口有上界且 totals 仍全量计数、写路径裁剪与 SQL 重算的 `activeSessions` 逐字段一致），全量 727/727。
- 现状（历史）：`src/realtime/snapshot-state.mjs:91` 每条事件都 `window.push`，`:109` 的 `window = window.filter((row) => row.ts_utc >= since)` 只在 `snapshot()` 内执行，而 `snapshot()` 只在客户端拉 `/snapshot` 时调用。
- 范围：`push` 时按 `ACTIVE_WINDOW_MS` 做惰性裁剪（每 N 次 push 触发一次），或改成环形结构。
- 验收标准：1. 只调 `/api/report` 不调 `/snapshot` 的会话，`window` 长度有上界；2. 正常拉取快照的结果不变；3. 长跑 24 小时内存平稳（记录实测 RSS 曲线）；4. 裁剪不丢仍在活跃窗口内的事件。

#### D68：SSE 广播无 error 监听、无背压

- 状态：已修（0.1.141，待发布）。实测结论：`src/realtime/server.mjs` 把裸 `Set` 换成 `createClientSet()`（`add()` 内注册 `error`/`close` 两个 forget 监听，`send()` 先跳过 `destroyed`/`writableEnded`，再判 `writableLength > maxBufferBytes` 则剔除并 `destroy()`，否则写入并返回送达数），`MAX_CLIENT_BUFFER_BYTES = 1024 * 1024` 具名导出供回归断言。三条广播与 15 秒心跳共用同一出口，心跳顺带清理死连接；`close()` 走 `endAll()`。`handleEvents` 末尾不再手写 `req.on('close', ...)`，改由 `add()` 统一注册，避免两条路径各管一半。回归 `test/live-cache.test.mjs` 新增 1 条（`error` 事件把连接移出集合、超限连接被销毁且不计入送达数、`writableEnded` 连接不再写、`endAll()` 收尾）。
- 泳道：工程硬化；严重度：Medium；依赖：无。
- 现状（历史）：`src/realtime/server.mjs:170-183` 三个广播函数与 `:628-630` 的心跳全是 `for (const res of clients) res.write(frame);`，既没有 `res.on('error')`，也没有 `writableLength` 判断。
- 范围：注册 `error`/`close` 监听并移出集合；写入前判背压，超限即断开慢客户端。
- 验收标准：1. 已断连接不再留在广播集合里；2. 慢客户端写缓冲有上限且不拖累其他连接；3. 心跳同样受保护；4. `close()` 能清空全部连接。

#### D69：`/api/report?range=today` 跨日不失效

- 状态：已修（0.1.141，待发布）。实测结论：`src/realtime/server.mjs` 新增 `clock = Date.now` 注入项与 `dayScopedUrl()`/`relativeWindow()`/`cachedWindowJson()`；`relativeWindow()` 只对「无显式 `since`/`until` 且 `range` 为 `today`/`Nd`」返回真，这类窗口把 `_day`（`localDayKey(clock())`）并入缓存键，显式时间窗维持原行为、仍按数据版本失效。已接四个出口：`/api/report`、`/api/recap`（原手写 `cacheUrl` 删除，统一走 `dayScopedUrl`）、`/api/query`、`/api/credits`。回归 `test/live-cache.test.mjs` 新增 1 条（同日第二次请求不重扫、跨本地午夜换键后重算、显式 `since` 窗口不被 day-scope）。踩坑：`src/report/engine.mjs:113-120` 的 `parseRange` 内部用真实 `new Date()`，不吃注入的 clock，所以回归里的种子事件必须落在真实今日。
- 泳道：数据可信；严重度：Medium；依赖：无。
- 现状（历史）：`cachedJson` 的 key 由 `canonicalQueryKey(pathname, searchParams)` 生成（`src/realtime/cache.mjs:7-12`），不含日期；`createDataVersion` 只在别处提交或 `bump()` 时递增。`src/time.mjs:54` 的 `range === 'today'` 取的是计算时刻的本地零点，故跨午夜且期间无写入时，缓存一直返回前一天的窗口。
- 范围：把相对窗口所属的本地日并入缓存键。
- 验收标准：1. 跨本地午夜后 `range=today` 返回新窗口；2. 同日重复请求仍命中缓存；3. 显式 `since`/`until` 不受影响；4. `/api/recap` 等同类端点口径一致。

#### D70：全表聚合被每秒版本 bump 打穿

- 状态：已修（0.1.141，待发布）。实测结论：`src/realtime/collectors.mjs` 新增 `SOURCE_STATS_TTL_MS = 5000` 与 `createCollectorStatsCache({ db, ttlMs, clock })`（返回 `get(now)`/`invalidate()`/`stats`，`stats` 暴露 `scans`/`hits` 供回归断言），把三处每请求全表聚合（`buildSourceStats`、`source_state` 全表、`activity_session` 分组）一并收进 TTL；`buildCollectors` 增加 `states`/`activityStats` 入参，未传时仍自算，故 `handleCollectorToggle` 的调用点无需改。`/api/collectors` 不再调 `currentVersion()`、也不再按 dataVersion 判失效。回归 `test/live-cache.test.mjs` 新增 1 条（TTL 内 5 次版本 bump 零重扫且面板数字滞后符合预期、TTL 到期一次扫描追平）。口径说明：活跃采集期每次提交都会 `bump()`，按版本缓存的命中率实际为零，故版本故意不进 key，短 TTL 才是新鲜度上界。
- 泳道：工程硬化；严重度：Medium；依赖：无。
- 现状（历史）：`/api/collectors` 用 `sourceStats.version !== current` 判断失效，而 `src/store/ingest.mjs:203-207` 只要有插入就触发 `onCommit` → `dataVersion.bump()`，活跃采集期每秒全表重扫；`buildCollectors` 另有 `SELECT * FROM source_state` 与 `activity_session GROUP BY source` 两处每请求全表聚合。
- 范围：全表聚合改用独立短 TTL 缓存，不跟随每次提交的 dataVersion。
- 验收标准：1. 同一 TTL 窗口内多次提交不触发重扫；2. TTL 到期后数字追平；3. 三处聚合共用同一份缓存；4. 面板语义（状态视图而非账本）在文档中写明。

#### D71：复盘重建路径不清旧行，计数翻倍

- 状态：已修（0.1.141，待发布）。实测结论：`src/recap/store.mjs` 新增 `resetRecapRows(db, cursor)`，把 `recap_day`/`recap_session`/`recap_todo` 三表删除与游标重写放进同一个 `BEGIN IMMEDIATE` 事务，`rescan` 与 `needsReset` 两条路径共用；`collectRecap` 的 else 分支改为先 `migrateLegacyCursor` 再 `loadCursor`，`loaded.needsReset` 为真时调 `resetRecapRows`。`migrateLegacyCursor` 首行的版本匹配短路（`:29`）解释了为何 `files: null` 这类游标不会被迁移而是走 needsReset。回归 `test/recap-store.test.mjs` 新增 1 条（把 `cursor_json` 改成 `{version:2, files:null}` 后重跑，`recap_day` 计数与首次一致而非翻倍，第二次为纯 `filesSkipped`）。踩坑：夹具里的 `userRow` 文本不匹配 `TODO_RE`，`recap_todo` 本就是空表，断言须先取 `todosBefore` 而不是硬编码 1。
- 泳道：数据可信；严重度：Medium；依赖：无。
- 现状（历史）：`src/recap/store.mjs:310` 只取 `loadCursor(db).cursor`，丢弃 `needsReset`；`applyRows` 逐日纯累加（`:219-224`），`clearSession` 只在 `:393-396` 的 `rebuild` 分支执行。needsReset 时 `prev` 为空、`reset` 为真却不清旧行，每轮把计数翻一倍。
- 范围：needsReset 与 rebuild 一样先清行再重建，删除与游标重写同事务。
- 验收标准：1. 游标不可用时重跑不产生翻倍；2. `rescan` 与 `needsReset` 共用同一段重置逻辑；3. 重置后第二次收集为纯跳过；4. 三张表的清理与游标写入原子。

#### D72：空解码文本不推进游标，每 30 秒重读整文件

- 状态：已修（0.1.141，待发布）。实测结论：`src/recap/expanded-store.mjs` 的 `if (!text) continue;` 换成一条只落游标、不动事实的 idle 路径（`BEGIN IMMEDIATE` → `loadCursor` → `sameEntry` 校验 → 写 `latest.files[relPath]` 并保留既有 `sessionId`/`parseState` → `saveSourceState` → COMMIT），新增 `filesIdle` 计数；`unchanged` 判定从 `file.size === prev.offset` 改为 `file.size === (prev.size ?? prev.offset)`，因为 idle 路径记录的是快照 size 而非消费偏移。回归 `test/recap-expanded.test.mjs` 新增 1 条（半行文件第一轮 `filesIdle === 1` 且 `filesRead === 0`、第二轮 `filesSkipped === 1`、补上换行后 `filesRead === 1` 且计数正确）。既有「第二次 collect `filesSkipped === 1`」断言仍绿。
- 泳道：工程硬化；严重度：Medium；依赖：无。
- 现状（历史）：`src/recap/expanded-store.mjs:185` 的 `continue` 在事务之前，跳过 `latest.files[...]` 与 `saveSourceState`，游标停在原处；dsh 每次 `readFileSnapshot(file, 0)` 读整份再解压解码，raccoon 无换行则 `consumed = 0`。上层默认 30 秒一轮（`src/cli.mjs:1012-1018`），故无文本帧的文件每轮被完整重读。
- 范围：无完整记录时仍推进游标与快照指纹，但不应用任何事实。
- 验收标准：1. 无完整记录的文件第二轮不再重读；2. 补全记录后从原位移继续读，不丢行；3. `unchanged` 判定与新游标字段自洽；4. 状态里能看到 idle 计数。

#### D83：DST 时区日切错一天

- 状态：已修（0.1.150）。泳道：数据可信；严重度：High；依赖：无。
- 现状：`src/time.mjs:121-128` 的 `startOfLocalDay` 用单次 `localOffsetMs` 修正，跳变日不收敛；`:89-94` 的 `parseWall` end 用硬拼 `23:59:59.999`。实测 `America/Santiago` 2026-04-05：`startOfLocalDay` 返回 `2026-04-05T03:00:00.000Z`，而该时刻 `localDayKey` 为 `2026-04-04`；`since=2026-09-05&until=2026-09-06` 得 `until=2026-09-07T02:59:59.999Z`，多出一天。
- 范围：offset 修正改成迭代到稳定（最多两次）；`parseWall` 的 end 改用 `startOfNextDay` 减 1ms 而不是硬拼。
- 验收标准：1. `America/Santiago` 与 `America/New_York` 的春/秋跳变日各一条回归，`localDayKey(startOfLocalDay(d)) === d` 恒成立；2. date-only 上界不多出一天；3. `Asia/Shanghai` 默认行为不变；4. 不存在的本地时间仍按 `RangeInputError` 报错（既有行为不回退）。
- 验收证据（0.1.150）：起点改为固定 wall-clock 基准上最多两轮 offset 校正，并用 `localDayKey` 校验目标日；date-only 上界改为下一日本地起点减 1ms。圣地亚哥 04-05 起点 04:00Z、09-06 首个属于目标日的瞬间 04:00Z；纽约 03-08 窗口 23 小时、11-01 窗口 25 小时；上海口径不变；圣地亚哥 09-06 date-only since 仍报 `RangeInputError`。

#### S01：`/report` 免鉴权下发凭据 cookie，且缺 `frame-ancestors`

- 状态：已修（0.1.150，头加固部分；0.1.176，凭据部分收口）。泳道：安全边界；严重度：High；依赖：无。
- 现状：`src/realtime/server.mjs:566` 的 `publicRoute = req.url === '/health' || req.url === '/report'` 让 `/report` 免鉴权，`:576` 直接 `Set-Cookie: lens_auth=${bootToken}`，`:573` 的 CSP 无 `frame-ancestors`，全文件也无 `X-Frame-Options`。任意网页可 iframe 嵌入后发起同源 POST（重载、改采集间隔、关备份、吊销账户），`SameSite=Strict` 与 `sec-fetch-site` 对 iframe 内的同源请求都不拦。
- 范围：CSP 加 `frame-ancestors 'none'`，响应头加 `X-Frame-Options: DENY`。更彻底的做法是 `/report` 不下发 cookie，改成页面加载时用一次性 code 换 cookie——本卡先做头加固，换 code 方案若采纳另开卡。
- 验收标准：1. `/report` 响应含 `frame-ancestors 'none'` 与 `X-Frame-Options: DENY`；2. 其他路由的 CSP 不被削弱；3. 真实浏览器 iframe 嵌入被拒（记录 CDP 证据）；4. `/health` 行为不变。
- 验收证据（0.1.150）：`test/report-page.test.mjs` 断言两个防嵌入头；`test/dns-rebinding.test.mjs` 在真实 Electron/CDP 中加载 file 父页与 `/report` iframe，帧树中没有 `/report` 子帧，原 DNS 重绑定 403 断言仍通过。按本卡范围只做头加固，一次性 code 换 cookie 未纳入。
- 后续（0.1.176，审查 SEC-01）：按本卡“另开卡”的约定收掉凭据部分——`/report` 改发只读的 `lens_report`（每 boot 内存随机值，与 boot token 不互认），非 GET 一律 403 `insufficient_scope`，报表页随之移除空闲间隔写控件；boot token 不再进入浏览器，也无法从匿名端点领取。威胁模型与取舍见 `docs/plans/2026-12-02-sec-01-report-token.md`；回归在 `test/server-auth.test.mjs`（D35）与 `test/report-page.test.mjs`。一次性 code 换 cookie 仍未做，如需“打开报表也要凭据”另开卡。

#### S02：请求体按字符数限长，逐块 `toString` 破坏多字节

- 状态：已修（0.1.146，0.1.150 补强回归）。泳道：安全边界；严重度：High；依赖：无。
- 现状：`src/realtime/server.mjs:322-325` 的 `body += chunk; if (body.length > maxBytes)` 中 `body.length` 是 UTF-16 码元数（实测 `'中'.length === 1` 而 `Buffer.byteLength('中') === 3`），64KB 名义上限实际可达约 192KB；且每块独立 `toString('utf8')`，跨 TCP 分片的多字节序列被替换成 U+FFFD，JSON 损坏后 500。
- 范围：`chunks.push(chunk)` + 累计 `chunk.length` 判限 + `Buffer.concat(chunks).toString('utf8')`。`src/mcp/usage.mjs:47-49` 已是正确写法，直接照搬（这也是 A07 的收敛方向）。
- 验收标准：1. 中文/emoji 载荷跨 chunk 边界时 JSON 不再损坏；2. 字节上限真实生效（构造 65KB 中文载荷被拒）；3. 正常 ASCII 请求行为不变；4. 回归需能模拟 TCP 分片，不能只测单块。
- 验收证据：0.1.146 起 HTTP/MCP 共用 `src/realtime/body.mjs`；0.1.150 把分片点拆到“中”字符内部，并新增 65KB 中文载荷 413 回归；既有 malformed JSON 400 与正常请求回归保持通过。排期原“待修”是未回填，不是真实缺口。

#### S03：畸形 `req.url` 使 `new URL` 抛错，请求回调无异常边界

- 状态：已修（0.1.150）。泳道：安全边界；严重度：High；依赖：S02。
- 现状：`src/realtime/server.mjs:563` 的 `http.createServer((req, res) => {...})` 回调无 try/catch，`:568` 的 `new URL(req.url, 'http://127.0.0.1')` 遇 `GET //[ HTTP/1.1` 抛 `ERR_INVALID_URL`（已实测），冒泡成进程级 `uncaughtException`（`src/cli.mjs:931` 只 `console.error` 后继续），该连接永不响应。
- 范围：`new URL` 包 try/catch 回 400；整个回调加顶层 try/catch 兜底 500 且不回显内部消息（与 S05 共用出口）。
- 验收标准：1. 畸形 URL 返回 400 且连接正常关闭；2. 回调内任意异常不产生 `uncaughtException`；3. 兜底 500 响应不含内部消息；4. 需要 token 才能到达该行，验收同时断言未授权请求仍是 401。
- 验收证据（0.1.150）：URL 解析单独捕获并返回 400 `invalid_url`；HTTP 回调改为 async + 顶层 try/catch，异步路由拒绝也进入统一错误出口。`test/server-guards.test.mjs` 覆盖带 token 的 `//[` 返回 400、无 token 返回 401、health handler 抛含 secret 的异常时返回 500 `internal_error` 且无 `uncaughtException`。

#### S09：凭据 stale 列表无写入上限，可自锁死

- 状态：已修（0.1.149）。泳道：安全边界；严重度：High；依赖：无。
- 原现状：`src/accounts/credential-store.mjs` 每次 `set()` 都把旧 generation 追加进 `stale`，只有 `tryDelete` 成功才回写清空；而 `parseMeta` 硬性要求 `stale.length <= MAX_CHUNKS * 2`（= 92），写入侧完全没有上限校验。删除持续失败时 stale 只增不减，最终写出的 meta 自己都解析不了，此后 `get()`/`delete()` 在 `readMeta` 阶段全部抛错。
- 范围：新增共享 `MAX_STALE_GENERATIONS = MAX_CHUNKS * 2`，写入侧在写任何新数据前为 pending 的新 generation 预留位置，达到上限以 `credential_stale_limit` 拒绝；正常解析失败后仅允许“结构合法但 stale 超长”的 active meta 进入恢复解析，`get()` 读取 active，`set()`/`delete()` 按已验证 generation 精确清理 stale chunks 后再刷新或写 tombstone。
- 验收标准：1. 模拟删除持续失败，临界 `set()` 返回明确错误而不是写出不可解析的 meta；2. 阈值常量只有一处定义；3. 正常路径（删除成功）行为不变；4. 已有自锁死的 meta 提供恢复路径；5. 全程不把明文 secret 写进日志。
- 验收证据（0.1.149）：前 92 次 `set()` 成功，第 93 次拒绝，active meta 的 stale 为 91、pending 不存在、旧密钥仍可读。原验收的“第 92 次”漏算 pending 额外保存的新 generation，实际边界为 93。超长旧 meta 可读取、刷新与撤销；stale 清理失败时 active 保持可读；非法 generation 仍失败关闭。`npm test` 812/812，新增 5 条 S09 回归。

#### S12：声明了 CASCADE 但没开 `foreign_keys`

- 状态：已修（0.1.148）。泳道：安全边界；严重度：High；依赖：无。
- 原现状：`src/db/migrations.mjs:567,579` 声明 `REFERENCES credit_account(account_id) ON DELETE CASCADE`，但 `src/db/index.mjs` 的 `openDatabase` 只设了 `busy_timeout` 与 WAL，全仓 `grep foreign_keys` 零命中。原审查据此判断“SQLite 外键默认关闭”；2026-11-30 校正：Node 22/24 的 `DatabaseSync` 选项 `enableForeignKeyConstraints` 官方默认值为 `true`，本机实测也为 1，因此旧成因不适用于项目支持的运行时。实际缺口是迁移期开关未显式控制、最终状态未验证，以及历史孤儿未清理。
- 范围：新增 v21 `cleanup-account-orphans`，只删除 `account_sync_state` / `account_audit` 中无父账号的行并返回删除计数；`openDatabase` 先以 `enableForeignKeyConstraints:false` 完成迁移，事务提交后再 `PRAGMA foreign_keys = ON` 并读回校验，只读连接同样显式开启。`runMigrations` 返回 `{from,to,applied}`，供验收读取 v21 的 `removedOrphans`。
- 验收标准：1. 孤儿行迁移在真实库副本上演练，删除行数有记录；2. 开启后删除账号确实级联清理 `account_sync_state`/`account_audit`；3. 现有全部写入路径不因外键约束报错（全量测试即验证）；4. 迁移幂等，重复执行不报错；5. 演练只在副本上做，不碰真实库。
- 验收证据（0.1.148）：真实库只读 `VACUUM INTO` 副本源为 v19，两类孤儿均 0，v21 实删 0/0；副本升 v21 后 `foreign_keys=1`、`foreign_key_check=0`，临时账号删除级联两张子表均归 0，源库 mtime 不变。合成 v20 旧库验证两类孤儿各删 1、合法子行保留、触发器中失败时整批回滚且 schema 停留 v20；`npm test` 807/807。

### 9.6 R9–R14 分组范围与验收

P2/P3 共 80 卡，逐卡展开会让本文件失去可读性。以下按批次给分组验收，**每张卡的具体位置与机制见 `docs/audit-2026-11-28-full.md` 对应条目**；开工时按卡号取用，不依赖本节复述。

#### R9 采集与存储一致性（17 卡）

- 卡片：D69、D71、D72、D77、D78、D80、D82、D84、D85、D86、D87、D88、D98、D103、D104、D105、D106。
- 分组验收：
  1. **适配器记账契约**（D84、D85、D86、D87、D88、D82）：每个适配器在任何 `continue` 之前必须使 `badLines`/`skipped` 至少加一；新增一组契约测试，对全部适配器遍历断言“丢弃必记账”。这是本轮最重要的结构性修复，修完后再出现静默丢数据会被测试拦住。
  2. **存储一致性**（D77、D106、D105）：触发器改写后回读不为 NULL；事件插入先用 `INSERT ... RETURNING id` 收集主键，再每 500 条一次回读完整行（`RETURNING *` 实测不包含 `AFTER TRIGGER` 的后续改写，不能单独解决 D77）；ring buffer 增加 truncated 标记，重启后从库内最大事件 id 续接序号。
  3. **配置与恢复**（D103、D104、D78、D80）：配置读写指向同一文件；损坏配置的报错含路径；恢复路径的 `needsMigration` 真正被使用；迁移跳过判定与必检表清单补全。
  4. **游标与重建**（D69、D71、D72）：跨日缓存失效；复盘重建清旧行；空解码文本也推进游标。
     - **D69 / D71 / D72 已修（0.1.141，待发布）**：D69 把相对窗口所属的本地日并入实时缓存键（`clock` 注入 + `dayScopedUrl()`，四个出口统一）；D71 新增 `resetRecapRows()`，三表删除与游标重写同事务，`rescan` 与 `needsReset` 共用；D72 无完整记录时走只落游标的 idle 路径并新增 `filesIdle` 计数，`unchanged` 改按快照 `size` 比较。三条各有回归（`test/live-cache.test.mjs`、`test/recap-store.test.mjs`、`test/recap-expanded.test.mjs` 各 1 条）。
     - **R9 其余 14 卡已修（0.1.142）**：D84 快照守卫允许纯追加并修复小文件头摘要误判；D85 保护活跃请求地图；D82/D86/D88 补齐时区、尾行重读与时间单位；D87 根层跳过名单生效；D77/D106 用 `RETURNING id` + 每 500 条回读兼顾触发器真实值与 N+1；D78 恢复后执行迁移；D80 必检表补齐；D98 `try/finally` 关连接；D103/D104 钉定配置路径并带路径报错；D105 增加截断标记、gap 观测与跨重启序号。回归见 `test/r9-adapters.test.mjs`、`test/r9-storage.test.mjs` 与 `test/qoder-credits.test.mjs`。
- 出口：上述四组的回归全部先红后绿；`npm test` 744/744；`npm run gate:fast` 全绿。

#### R10 报表口径与 CLI（12 卡）

- 卡片：D75、D89、D90、D91、D92、D93、D94、D95、D99、D100、D101、D102。
- 分组验收：
  1. **口径正确性**（D89、D90、D92、D93、D94、D95）：零金额币种不进币种集合；top-N 是真 top-N（SQL 层一次截断）；多币种排序不混量纲；`project_key` 归一化收敛到一处算法；session 元信息键用 `JSON.stringify` 而非 `:` 拼接；`usage_event.credits` 与 `credit_event.credits` 不双计。
  2. **CLI 边界**（D91、D99、D102、D66 已完成部分）：所有 `limit` 走 `numberFlag` 并钳制（`activity.mjs:51-52` 已有正确写法）；未知参数报错；退出码语义正确（D100、D101）。
     - **D102 已修（0.1.139，待发布）**：随 D66 一起落地。`src/cli-args.mjs` 的 `COMMAND_FLAGS` 是每个命令的 flag 白名单，`parseArgs` 对白名单外的 key 抛 `CliUsageError`（`unknown flag --dryrun for lens query`，近名拼错追加 `did you mean --dry-run?`），`cli.mjs` 的 `main().catch` 只打印一行消息、不打印 stack、退出码 1。未知命令仍走原来的 `unknown command: x` 文案，不会被误报成 flag 错误。回归 `test/cli-flags.test.mjs` 第 5/6/9/15 条。
  3. **导出**（D75）：TODO 规则收窄，引文去重改用完整哈希而非截断 60 字。
     - **R10 剩余 11 卡已修（0.1.143）**：D89 零金额不建币种桶且成本行不把零价币种加入集合；D90 合并 usage/activity 前不预截断；D91 报表、活动与告警 limit 统一钳制；D92 跨币种不比金额、同币种才按金额排序；D93 完整路径键不再当短名合并；D94 会话元信息键改 `JSON.stringify`；D95 小时报对同轮次双份积分只计一次；D99 CLI `alerts --limit` 走 `numberFlag`；D100 shutdown 加 once 守卫并移除 `process.exit(0)`；D101 LLM 失败输出 `ok=false` 且退出 1；D75 TODO 规则收窄，schema v19 用完整原文 SHA-256 作为身份并迁移旧状态/审计键，展示仍保持 60 字。
- 出口：报表在边界条件下（空集、单币种、多币种、`--limit -1`、`--limit NaN`）各有一条断言；CLI 的每个数值 flag 有边界回归；`npm test` 758/758；`npm run gate:fast` 全绿。

#### R11 实时稳态与告警（4 卡）

- 卡片：D68、D70、D74、D81。
- 分组验收：
  1. SSE 广播注册 `error` 监听并加背压上限，慢客户端不导致写缓冲无界增长（D68）。
  2. 全表聚合缓存不再被每秒 version bump 打穿（D70）——实测同一秒内多次 `/api/report` 的耗时。
     - **D68 / D70 已修（0.1.141，待发布）**：D68 的 `createClientSet()` 统一广播、心跳与 `close()` 的出口，`MAX_CLIENT_BUFFER_BYTES`（1MB）超限即剔除并销毁，`error`/`close` 自动移出集合；D70 的 `createCollectorStatsCache()` 把三处全表聚合收进 `SOURCE_STATS_TTL_MS`（5 秒）TTL，版本号不再进 key。回归：`test/live-cache.test.mjs` 各 1 条（死连接与积压连接；TTL 内 5 次版本 bump 零重扫、到期追平）。**口径说明**：`/api/collectors` 数字最多滞后 5 秒，面板是状态视图不是账本。
  3. 错误率规则不再把 `'unknown'` 当失败，zcode/qoder 不再恒 100% 错误率（D74）。
  4. 告警日界用配置时区；先 COUNT 再插的 TOCTOU 改成单语句（D81）。
     - **D74 / D81 已修（0.1.144）**：D74 只把 `error`、`interrupt`、`cancelled`、`manualStop`、`content_filter` 计入已知失败，`unknown` 与未识别状态不再拉高错误率；D81 `insertAlert()` 接收配置时区，日预算用带 `WHERE NOT EXISTS` 的单条 `INSERT ... RETURNING` 做最终去重，采集器跳过重复插入返回的 null。回归 `test/alerts.test.mjs` 2 条覆盖三类状态、非默认时区日界与同日重复插入。
- 出口：24 小时长跑内存与告警数量平稳；三类状态（成功/失败/无状态）各有断言；`npm test` 760/760；`npm run gate:fast` 全绿。

#### R12 安全边界与桌面端（15 卡）

- 卡片：D76、D79、S04、S05、S06、S07、S08、S10、S11、S14、S15、S16、S17、S18、S19。
- 分组验收：
  1. **错误出口**（S04、S05、S21 后续）：对外统一 `{ error: code }`，细节只进服务端日志；JSON 语法错从 500 改 400；`test/server-guards.test.mjs:74-82` 把 500 写成断言的用例同步改掉。
  2. **请求入口**（S06、S07）：MCP 的 origin 校验与 `trustedLoopbackSource` 对齐（`null` 拒绝、比 `host:port` 而非仅 hostname）；六个变更端点统一走 `requireJson`。
  3. **凭据与进程**（S08、S10、S11）：`powershell.exe` 改绝对路径；tombstone 重置路径消除崩溃孤儿窗口；`redactAccountText` 接线并把 `SENSITIVE_KEY` 改成前缀/包含匹配。
  4. **外发与转义**（S14、S15）：非回环 `baseUrl` 在 CLI 与渲染产物里显式警告，文档改成准确描述；recap Markdown 全部走 `mdEscape`。
  5. **桌面端**（S16、S17、S18、S19、D76、D79）：IPC 统一 `guard(handler)` 默认要求 `trustedSender`，例外显式标注；加 `requestSingleInstanceLock`；两个窗口加 `setWindowOpenHandler` 与 `will-navigate` 白名单；`saveSettings` 改原子写并加防抖；`pruneBackups` 的 unlink 加 try/catch；CLI 恢复路径加目录白名单。
     - **R12 剩余 15 卡已修（0.1.145）**：S04 JSON 语法错改 400 `invalid_json`；S05 500 统一 `internal_error` 且细节只进服务端日志；S06 MCP 复用 `trustedLoopbackSource` 校验完整 host:port/协议并拒绝 `Origin:null`；S07 九个 POST 统一 `requireJson`；S08 PowerShell 使用 SystemRoot 绝对路径；S10 新增独立 pending 标记，chunk 先登记后写、active 后清理，delete 可回收崩溃残留；S11 脱敏接入 account service cause 并覆盖 secret_key/private_key/x-api-token/session_token；S14 LLM 默认仅回环，远程须 `allowRemote`/`--allow-remote-llm`，外发前脱敏且禁重定向；S15 recap 用户字段统一 `mdEscape`；S16 31 个 IPC 通道统一 guard；S17 单实例锁；S18 双窗导航/开窗白名单；S19 设置 tmp+fsync+rename、150ms 防抖与退出前 flush；D76 删除失败聚合 `backup_prune_failed`；D79 恢复快照按 realpath 限定 backupsDir。回归覆盖错误码、Content-Type、MCP origin、pending 恢复、脱敏、LLM 目的地、Markdown 转义、IPC 通道集合、原子设置与恢复目录逃逸。
- 出口：错误响应不含内部细节（逐个端点断言）；IPC 全部有守卫（静态检查 + 运行时断言）；设置文件断电后不留半截 JSON；`npm test` 774/774；`npm run gate:fast` 全绿。

#### R13 架构重构（11 卡）

- 卡片：A01、A02、A03、A04、A05、A06、A07、A10、A11、A14、A15。
- 分组验收（必须按此顺序，每次抽取单独提交）：
  1. **A03 工具与 IO 抽取**：`adapters/util.mjs`（toInt/toToken）、`adapters/walk.mjs`（walker）、`adapters/line-source.mjs`（切块 + offset + anchor）、`adapters/sqlite-source.mjs`（open + busy_timeout + identity + rebuild 判定）。`projectKeyFromPath` 四份算法收敛到 `src/report/project-key.mjs` 一处。验收：全量测试通过；四个 `projectKey` 实现在同一 cwd 上输出一致；适配器行为零变化。
  2. **A04 轮转统一**：全部文件适配器走 `file-state.mjs`。验收：与 R7 的 D48 共用回归。
  3. **A02 分桶抽取**：`report/buckets.mjs` 导出 `dayBucket`/`hourBucket`/`minuteBucket` 与对应 `GROUP BY` 片段，四个文件改用。验收：四个文件的 SQL 快照一致；报表输出逐字节不变。
  4. **A01 报表拆分**：按 kind 拆 `report/kinds/*.mjs`，每个导出 `build(ctx)`，注册表分发。验收：14 类报表输出不变；单报表可独立测试。
  5. **A05/A06/A07 服务端拆分**：`server/routes/*.mjs` 声明 `{method, path, public, handler, errors}`；`HttpError { status, code }` 替代消息前缀匹配；`realtime/body.mjs` 统一 `readBody`。验收：路由表可枚举且与实际分发一致；改文案不再改变状态码。
  6. **A10/A11/A14/A15**：命令注册收敛到注册表；抽 `atomic-write.mjs` 两处共用；事件插入直接消费 `RETURNING id`；ingest 层加文件锁（复用 `src/store/restore.mjs` 同一文件互斥 helper）。
     - **R13 全部 11 卡已修（0.1.146）**：A03 新增 `adapters/util.mjs`、`walk.mjs`、`line-source.mjs`，SQLite 身份/重建规则并入 `sqlite-source.mjs`，四源项目键收敛到 `report/project-key.mjs`；A04 DSH 接入 identity/head/帧边界 anchor/提交 guard，豆包改用统一 `isReplacement`；A02 新增 `report/buckets.mjs`，cost/matrix/billing 八条 SQL 共用；A01 拆出 14 个 `report/kinds/*.mjs` 覆盖 18 类报表，engine 只保留查询与分发；A05/A06/A07 新增可枚举路由注册表、`HttpError` 与 HTTP/MCP 共用 `readBody`；A10 CLI help/dispatch 统一注册表；A11 配置与桌面共用 `writeAtomic`；A14 直接消费 RETURNING 行；A15 新增通用文件互斥并在 CLI/serve 的 ingest 外层加锁。六个阶段分别提交，全量测试 790/790，18 类报表快照逐字节一致。
- 出口：抽取后记录 `src/` 文件数与平均文件长度；行为零变化的证据是全量测试与关键报表快照逐字节一致。
  - 规模实测：文件数 88 → 112（按模块拆分所致），总行数 18,673 → 18,519，平均文件长度 212 → 165 行，最大文件 1,314 → 1,269 行；行为零变化由 790/790 与 18 类报表快照对账证明。

#### R14 P3 顺手（21 卡）

- 卡片：D96、D97、D107、D108、D109、D110、D111、D112、D113、D114、D115、D116、S13、S20、S21、S22、S23、A08、A09、A12、A13。
- 分组验收：
  1. **代码卫生**（D96、D97、D116、A08、A12、A13）：PRAGMA 失败不清基线；`calibration.mjs` 检查 `db.isTransaction`；`findTodoByKey` 不再全表算 sha256；跨适配器 import 收敛；`countQuery`/表名加 `assertTableName`；注册表重复 id 抛错、未知 source 抛错并列可用 id。
  2. **契约边界**（D107、D110、D111、D112、D113）：`matrix` 不输出 `limit+1` 行；不再引用不存在的 `meta.filters`；未定价返回 null 而非 0；pending 定时器保留原间隔；未来时间戳不产生负 age。
  3. **转义与校验**（D109、S13、S22、S23）：Markdown 导出转义竖线；`TRANSITIONS` 查表用 `Object.hasOwn`；`table()` 内部统一 `esc`；妙手正则先截断再匹配。
  4. **文档性修正**（D108、D114、D115、S20、A09）：`estimatedModels` 套时间过滤；`includes('子代理')` 判定收窄；`undo` 只能执行一次；Windows `chmod` 限制写进文档；`chunked` 契约在 `resolveAdapters` 里断言而非靠 grep。
- 出口：无新增依赖；纯卫生改动不夹带行为变更，每条都有对应回归。
- **R14 已修（0.1.147）**：21 卡全部落地。schema v20 用 `recap_todo.todo_key` 唯一索引替代正常路径全表 SHA256；matrix/export/cost/reconcile/collector/data-risk 契约各有回归；Markdown 与本机报表页改为渲染层统一转义；连续 undo 拒绝且不写状态/审计；六个 chunked 适配器统一经过 JSON 游标边界，`resolveAdapters` 断言状态方法；Windows ACL 限制写入 README。`npm test` 804/804；`npm run gate:fast` 仅 M27 真实 CodeBuddy 日志 reconciliation 未通过（本机日志日期目录为空，源不可用），其余检查与 M27 临时夹具 6 项全过。
- **A13 推送前回归（0.1.151）**：未知 source 抛错暴露默认配置仍残留未实现的 `codex`，真实 collector 会每轮失败。已从 `defaultConfig` 与示例配置删除该过期源，并把 qoder 默认配置回归改为“所有默认 source 均可解析”；M20 真实 Electron 验收恢复全绿。
- **WorkBuddy/CodeBuddy 补采缺口（0.1.154）**：0.1.152 放宽单数字月日前缀后，被旧语法丢弃的行仍补不回来——游标里没有解析器版本，offset 已推进到文件尾，新进程读到 unchanged 直接跳过。修复是把 `PARSER_VERSION` 写进游标，读到旧版本时对该源全部文件重扫一次（offset 归零、行号与 audit 重置），已入库行按 `event_id` 走 `INSERT OR IGNORE` 去重。实测：本机 2026-12-01 WorkBuddy 从 0 行补到 621 行 / 142,677,299 tokens，重启 serve 后 `rows_new>0` 且 `rows_bad=0`；`npm test` 820/820。
- **WorkBuddy 每请求积分接入（0.1.155）**：WorkBuddy 日志除 `qua.end` 外还有 `credit consumed` 行（`messageId` 即 `usage_event.event_id`），此前适配器硬编码 `credits: null`，界面上 WorkBuddy 积分恒为空。本期按行解析并在 `readIncremental` 返回 `creditEvents`，落成独立 `credit_event`（`turn_id=null`、`credit_unit=workbuddy-credit`、`raw_ref=<relPath>:<lineNo>`），不写 `usage_event.credits`，避免 token 口径与积分口径混用；同值的 `[CreditUsageSource]` 两行忽略，`credit=undefined` 计 `badLines` 不入账。`PARSER_VERSION` 提到 3，旧游标重扫一次补回被跳过的积分行。实测主库副本补出 1006 条 / 569.91 积分（11-30 267 条 84.68、12-01 739 条 485.23），1005 条可 join 到 `usage_event`；`npm test` 822/822。`~/.workbuddy/workbuddy.db` 的 `credit_json`（轮次快照、key 为 `conversation_request_id`）本期不读。
- **桌面主窗页脚错位（0.1.156）**：UI-18 要求“数据截至 HH:MM:SS”常驻页脚，但 `desktop/renderer/dashboard.html` 把 `<footer id="data-through">` 直接放在 `#app` 下，而 `desktop/renderer/dashboard.css` 的 `#app { display: flex; height: 100vh; }` 是默认 row 布局，页脚因此成了侧栏与主列之外的第三列：被 `align-items: stretch` 拉满整列高度、文字贴顶竖排，并把主内容挤窄。修复是给 `#main` 与页脚套一层 `#content`（`flex: 1; min-width: 0; flex-direction: column`），`#main` 补 `min-height: 0` 保证内部滚动；页脚仍常驻可见，`id="data-through"` 与 `#modal` / `#notices` 的 fixed 定位均未动。验收：`npm test` 823/823（新增 UI 票据 10 断言容器结构）；`npm run verify:ui` 新增 UI-63b，用 `getBoundingClientRect` 断言页脚在主列下方而非右侧（1178×718 下 footer `184,683,994,35`、main `184,0,994,683`），79 项全过且无横向溢出；另在 1200 / 1178 / 900 / 861 四种窗口宽度截图核对，覆盖 860 的 `minWidth` 边界与 900 以下的侧栏折叠。既有 `UI-27`（离开吸附恢复穿透偏好）在多次重跑中偶发 `evidence: null`，与本改动无关，属 `enterDock` / `leaveDock` 与 `btn-mode` 退出路径的既有竞态，未在本期处理。
- **吸附带模式切换竞态（0.1.157）**：`handle('set-float-settings')` 原先用 `preDockRect` 的真值当“是否已吸附”的替身，而 `enterDock()` / `leaveDock()` 自身又读写它。悬浮条 `btn-mode`（`desktop/renderer/renderer.js`）与设置页 `[data-floatmode]`（`desktop/renderer/dashboard.js`）两条入口交错时，`settings.floatMode` 已改为 `detailed` 而 `preDockRect` 仍非空，此后 `!preDockRect` 永不成立，窗口卡在“设置说未吸附、实际仍留着吸附矩形”；重复进入还会把 `preDockRect` 覆盖成吸附条尺寸，退出后回不到原位。修复引入纯模块 `desktop/dock-state.mjs` 的 `resolveDockTransition({ floatMode, docked })`（返回 `enter` / `leave` / `none`），主进程新增独立 `docked` 状态位，`preDockRect` 退回“退出时要恢复的矩形”单一职责；`enterDock()` / `leaveDock()` 各自幂等，`leaveDock()` 先清状态再动窗口（窗口已销毁也不留残留）。`float-set-ignore` 增加拦截：退出吸附前那次迟到的 `mouseleave` 不得在“已退出且用户未保存穿透偏好”时重新打开穿透——这正是 UI-27 偶发 `evidence: null` 的机制。`float-pointer-state` 的 `docked` 改报真实状态而非 `settings.floatMode`；渲染端在模式切换后作废 `ignoreState` 本地去重缓存，避免下一次“收回穿透”被吃掉。验收：`npm test` 826/826（新增 `test/dock-state.test.mjs` 四例，含主进程接线断言）；`npm run verify:ui` 新增 UI-27b（连点两次“详细”后窗口位置与宽度须与吸附前一致），80 项全绿，UI-27 证据 `{"docked":false,"ignore":false,"storedClickThrough":false}`，UI-27b 证据 `beforeDock` 与 `afterBounds` 均为 `{"x":2220,"y":40,"width":320,"height":342}`。

- **总览页新增两个固定窗口视图（0.1.158）**：总览页此前只有“周 × 时热力”一个热力面板，且它跟随筛选条。本期把总览改成三行两列：第二行左为“最近 7 天 × 时热力”（原“周 × 时热力”），第三行为“编辑器积分消耗”与“日历热力 · 最近 6 个月”；“最近 12 条”仍独占末行。
  - **固定窗口口径**：新增 `src/report/fixed-window.mjs` 统一两个窗口——`recentDaysWindow()` 取今天本地日往前推 6 天的 00:00 起至此刻（168 格，行标签为具体日期），`recentMonthsWindow()` 取今天所在月往前推 5 个月的 1 号 00:00 起（23–27 列，取决于今天在月中的位置），窗口起始日之前渲染 `.hcell.placeholder` 占位且不可聚焦。两个新 kind（`weekhours`、`calendar`）只读 `config.timezone`，不读任何筛选 flag，因此切筛选时它们不动是设计意图而不是 bug。
  - **报表层**：`src/report/kinds/weekhours.mjs` 输出 7 × 24 行主序，`src/report/kinds/calendar.mjs` 输出周一开头的 7 × N 列主序（`rows[dow * columns + column]`），两者都注册进 `src/report/kinds/index.mjs` 的 `reportKinds` 冻结表。`buildReport()` 增加 `now` 注入点，供测试冻结时钟。日历的积分合并沿用 hourly 的去重键 `JSON.stringify([source, session_id, turn_id])`，单位经 `creditView()` 分列，多单位时 `credits` 为 null、只给 `credits_by_unit`。
  - **渲染层**：原先只服务“周 × 时”的 `renderHeatmapGrid` 抽成通用引擎 `paintHeatGrid()`，三块热力共用一套绘制、聚焦与读出口径；行标签、列数、标题与读数文案由调用方传入。选中态从 `state.rhythmSel` 改成按网格 id 分槽的 `state.heatSel[gridId]`（三块热力不能共用一个选中槽）。键盘契约保持一格 tab stop、方向键按行/列环绕、Home/End 到行首行尾；日历的占位格是 `span` 而非 `button`，方向键会跳过它们。日历固定按 `total_tokens` 上色，不随“图表口径”切换。
  - **积分面板**：按“编辑器 × 积分单位”展开成行，单位从不合并成一个数；多于一个单位时副标题写明“按积分单位分列 · 不折算金额”。条形与表格都可钻取到该编辑器的请求明细。
  - **验收**：`npm test` 829/829（新增 `test/views.test.mjs` 两条固定窗口用例，覆盖 168 格、跨本地日、周一开头、占位格与积分分单位）；`npm run verify:ui` 82 项全绿，新增 UI-74（日历 154 个可聚焦格、单 tab stop、行标签为日期、副标题含固定窗口字样）与 UI-75（切到“今天”后积分面板跟着变、两块固定窗口文案不变）。实测 UI-74 证据：`weekRows` 为 11-25 周三 … 12-01 周二、`calendarCells` 154、`placeholders` 7、`calendarStops` 1；UI-75 证据：`credit` 变“今天 · 当前筛选下无积分记录”，`week` 仍“固定最近 7 天 · 4 次请求 · 1 个活跃时段”、`calendar` 仍“固定最近 6 个月 · 4 次请求 · 1 个活跃日”。
  - **未覆盖**：只在本机夹具库与临时 home 上验证；本机真实数据仅 61 天（2026-09-02 至 2026-12-01），不足 6 个月，零填充路径由单测覆盖，尚无半年级真实数据的目视核对。
- **加载失败提示按状态码区分（0.1.159）**：0.1.158 上线后，界面在总览页报“加载失败：HTTP 400（请确认 serve 已启动）”，而 serve 实际在跑（PID 监听 8787、`kind=heatmap` 返回 200）。真实成因是 serve 进程是 12:26 启动的旧构建，不认识 16:50 才落地的 `weekhours` / `calendar`，两路 400 让 `Promise.all` 整页失败；文案却指向“进程没起”，排查方向被带偏。
  - **改法**：`desktop/renderer/dashboard.js` 的 `api()` 抛出前把 `status` 挂到 Error 上；新增 `describeLoadFailure(err)` 按状态分派——400 且错误码为 `unknown_report_kind` 提示“后台服务还是旧版本，不认识这个报表；请点「重启后台服务」”，其它 400 提示“请求被后台服务拒绝”，401/403 提示“凭据失效，请重启后台服务”，status 0（传输失败）才提示“请确认 serve 已启动”，其余带 HTTP 状态码。`refreshView()` 的 catch 改为调用该函数，不再硬编码单一文案。
  - **验收**：`npm test` 830/830（新增 `test/dashboard.test.mjs` 用例，直接执行 `describeLoadFailure` 断言五条分支文案，并断言渲染层调用点已换）；`npm run verify:ui` 82 项全绿。现场复核：`restartServe()` 重启到 PID 4568 后 `weekhours` / `calendar` 均返回 200，`/health` 正常。
  - **顺手修掉的夹具竞态**：UI-65 在库里有数据时会在“强制 `renderEmptyGuide()`”与“读取卡片”之间被自动刷新插队，`refreshView()` 发现库不空就调 `hideGuide()` 把卡片抹掉，断言随机变红。改法是在该检查前后临时关掉自动刷新（`#f-autorefresh`），断完再打开；`scripts/verify-ui.mjs` 只增 5 行。
- **总览页三行两列重排（0.1.160）**：按阅读顺序把六个面板排成三行——第一行「今日分时总 token」+「模型调用量」，第二行「编辑器积分消耗」+「编辑器分布」，第三行两块固定窗口热力并排；「最近 12 条」仍独占末行。
  - **改法**：积分面板删掉与条形重复的明细表，单位只写在条形标签里；七天热力的行标签、悬停提示与读数只留周几（七天里每个星期几恰好出现一次，日期是噪声）；日历热力在面板宽度低于 640px 时只画最近 3 个月（13 列）并在副标题注明“窄窗显示最近 3 个月”，`window.resize` 只按缓存报表重画、不重新请求，宽度足够时仍画满 6 个月。
  - **验收**：`npm test` 831/831（新增一条布局契约）；`npm run verify:ui` 82 项全绿，UI-74 校验三行配对（trend/model 在第 0 行、credit/source 在第 1 行、week/calendar 在第 2 行）、周几行标签、日历可见格数为 91（86 个真实格 + 5 个补位）。
### 9.7 本轮护栏、证据与缺口

- **采集只读**：全部验收在临时夹具、临时库与真实库副本上进行，不写、不迁移、不删除任何 WorkBuddy / ZCode / Qoder / CodeBuddy / MiniMax / CodeArts / Miaoshou / dsh / raccoon 源文件。真实源只在 R7 收口时做一次只读对账（记录 mtime 不变）。
- **隐私最小化**：中心库不新增消息正文、完整提示词或密钥；复盘待办引文仍不超过 60 字；错误与日志不记录 token。S11 的脱敏接线要覆盖 `secret_key`、`private_key`、`x-api-token`、`session_token` 等变体。
- **回环与零直连**：serve 仍只绑 127.0.0.1；renderer 仍零网络权限（`connect-src 'none'`）；S01/S02/S03 的加固不放宽 CSP，S16 的 IPC 守卫不增加 renderer 的 socket 能力。
- **口径不混**：recorded/estimated/mixed、token/积分/金额、cache 子集、跨币种与跨积分单位继续分列。D64/D65 引入的“未覆盖年份”是新口径，必须在 UI 与 CLI 同时可见，不能只落一个汇总位。
- **数据恢复**：D47（schema cookie）、S12（foreign_keys）、D54/D55（事务与索引）、R13 的 A14 涉及主键或迁移，必须先备份临时库并在验收中证明可重复执行；不在真实库上做首次试验。
- **版本纪律**：每批收口只自裁升 patch；minor/major 与 push 须明确指令。本文件不预占版本号。
- **验证缺口覆盖矩阵（2026-11-30）**：

  | 缺口 | 状态 | 可重跑入口与实测证据 |
  |---|---|---|
  | 真实源故障注入与 >24 小时稳定性 | 部分覆盖 | 临时源故障注入由现有测试覆盖；`npm run verify:soak -- --seconds 15` 合成源 677 次 tick / 677 行、无错误、integrity ok，RSS 56.2→71.2MB。15 秒合成 soak 不代表真实源 >24 小时长跑；M27 真实 CodeBuddy 日志目录仍为空 |
  | Windows 双进程竞态 | 已覆盖 | `npm run verify:concurrency`：10 万行临时 WorkBuddy 日志，第一进程写 100000 行，第二进程真实返回 `ingest_in_progress`；唯一事件 100000、integrity ok、锁释放、源 mtime 不变 |
  | 浏览器 DNS rebinding 与点击劫持链 | 已覆盖 | `node --test test/dns-rebinding.test.mjs`：真实 Electron/CDP 同一会话内恶意域请求返回 403，`/report` iframe 未进入帧树 |
  | Electron 真窗 / 高 DPI / 打包产物 | 已覆盖 | `LENS_UI_SCALE=2 npm run verify:ui`：真实 Electron 2× DPI，78 项 UI 检查全过且无横向溢出；`npm run verify:m21`：119MB NSIS 与打包后 Lens.exe 8/8，通过 About、快照桥、更新开关和网络策略 |
  | 依赖漏洞云扫 | 已扫描，发现遗留风险 | `npm run verify:dependencies` 使用官方 registry：运行时依赖 0 漏洞；完整依赖树 6 个 moderate，集中在 `electron-builder` / `app-builder-lib` / `minimatch` 等开发链，官方建议降级到 `electron-builder@25.1.0`（跨大版本），本轮不擅自降级 |
  | 性能压测 | 已建立基线 | `npm run verify:performance`：64MB 分块读 30.6ms、RSS 增 128.8MB；1 万条 Qoder 历史全量 132.3ms、291B 增量 2.0ms；10 万事件 snapshot 应用 253ms、窗口峰值 364、RSS 增 8MB |

- **仍未覆盖**：真实源 >24 小时连续运行；上述 6 个开发依赖 moderate 的修复决策与复测。短跑、镜像 registry 的 404 或静态断言均不得替代这两项。
- **D73 空档**：D73 在审查快照中不存在，此处不复用。若后续复审需要新编号，从 D117 起继续。

---

## 十、2026-12-01 全库系统性审查修复排期（D117–D174、S24–S28、A16–A22）

### 10.1 审查基线与使用方式

- 审查基线：`master@f71d419`，`package.json` 版本 `0.1.161`；审查日期 2026-12-01。
- 覆盖：`src/` 全部 116 个模块、`desktop/` 全部自有代码、`scripts/` 46 个脚本、`test/` 100 个文件、根配置与依赖锁文件，以及未跟踪的 `.scratch/*.mjs`。第三方 vendor、图片与二进制不纳入内部实现审查。
- 验证基线：`npm test` **831/831 通过**。测试通过不代表本节的异常路径已被覆盖。
- 编号：缺陷从 D117 续接；疑似风险从 S24 续接，不占 D 编号、不计入承诺工时；架构项从 A16 续接。审查报告中的 C01–C58、S01–S05、A01–A07 分别映射为本节 D117–D174、S24–S28、A16–A22。
- 状态：除特别标注“已实际复现”外，本节均为当前源码路径已确认；**R15（0.1.162）、R16（0.1.163）、R17（0.1.164）、R18（0.1.165）、R19（0.1.166）、R20（0.1.167–0.1.168）已修**；S24–S28 已收口；A17a（0.1.169）已完成；D38 锁初始化竞态（0.1.170）已修；**A16 已收口（0.1.172）**；**A17b 已收口（0.1.173）**：`server.mjs` 790 → 215 行，实时层拆为 `sse-hub` / `http-router` / `config-mutations` / `lifecycle` / `handlers/*` 五块加一个组合根，四条架构守护防止 handler 回流。修复不预占后续版本号。
- 工时：人日为工程估算，按 15% 缓冲；用于排期而非交付承诺。58 个缺陷项原始估算 **22.00 人日，含缓冲约 25.30 人日**（逐项四舍五入为 25.47 人日）；6 个计工时架构项原始估算 **4.75 人日，含缓冲 5.46 人日**；R21 收口验证暂估 1.5 人日。疑似风险验证暂计 1 人日，不计入承诺总量。
- 执行纪律：每卡先补能复现原缺陷的失败测试，再修根因；整批修完统一跑 `npm test` 与受影响 verify，不逐卡跑全量 gate。提交按文件面串行，禁止 push，除非用户另行明确指令。

### 10.2 分级与泳道

- **P0**：已经可能造成数据丢失、危险误操作或秘密外发的问题，先止血。
- **P1**：核心数据解释、提交一致性、源停摆与安装可用性问题。
- **P2**：异常隔离、资源上限、生命周期、性能与发布可复现性。
- **P3**：低风险一致性与工程卫生。
- 泳道：数据可信、成本与价值、产品化、安全边界、工程硬化、架构重构。

### 10.3 缺陷总表

| 新编号 | 原报告 | 问题与分类 | 位置 | 触发条件 | 严重度 | 潜在影响 | 泳道 | 批次 | 人日 | 依赖 |
|---|---|---|---|---|---|---|---|---|---:|---|
| D117 | C01 | CLI `backup --dry-run` 仍真实备份 | `src/cli.mjs:1095-1137` | backup 普通分支传 `--dry-run` | 高 | 误创建备份并可能执行清理 | 数据可信 | R15/P0 | 0.25 | 无 |
| D118 | C02 | backup 未知子命令失败开放 | `src/cli.mjs:1100-1137` | `backup restaur ...` | 高 | 误操作成功退出 | 数据可信 | R15/P0 | 0.25 | D117 同文件串行 |
| D119 | C03 | CodeBuddy 轮转读取失败仍上报，先删后补失败 | `src/adapters/codebuddy.mjs:397-441`；`src/store/ingest.mjs:159-174` | 轮转后读取/锚点/guard 失败，或空文件 | 高 | 旧 usage/credit/activity 永久缺失 | 数据可信 | R15/P0 | 0.5 | 无 |
| D120 | C04 | parser/audit 升级未与重扫成功绑定 | `workbuddy.mjs:360-364,401-409,522`；`codebuddy.mjs:369,419-424,479`；`miaoshou.mjs:266,295,384`；`dsh.mjs:501,523-566,673` | 升级重扫时至少一文件不可读 | 高 | 版本推进但旧行未补解析 | 数据可信 | R16/P0 | 1.5 | A16 设计先行 |
| D121 | C05 | 锁文件写入异常永久残留 | `src/store/file-mutex.mjs:3-27` | 创建后、写 PID 前崩溃或写失败 | 中 | ingest/restore 永久 busy | 工程硬化 | R16/P1 | 0.25 | 无 |
| D122 | C06 | 导出可覆盖已有备份快照 | `src/cli.mjs:583-607,643-673` | `--out` 指向 `dataDir/backups` | 高 | 有效 SQLite 备份被文本替换 | 数据可信 | R15/P0 | 0.25 | 无 |
| D123 | C07/S01 | 恢复与服务启动竞态 | `src/store/restore.mjs:202-226` | 探测后、替换前并发启动 serve | 高（疑似） | POSIX 运行库与恢复库分叉 | 数据可信 | R16/P1 | 0.5 | A17 |
| D124 | C08 | 提交后 hook/维度异常回退 cursor | `src/store/ingest.mjs:229-243` | 数据提交后 onCommit/derive/ring 抛错 | 中 | 重复采集、维度永久缺失 | 数据可信 | R16/P1 | 0.75 | A17 |
| D125 | C09 | 备份同名竞争 | `src/store/backup.mjs:118-124,152-156` | 两进程同秒选同一路径 | 中 | 覆盖或备份失败 | 工程硬化 | R17/P2 | 0.25 | 无 |
| D126 | C10 | 恢复安全备份无限累积 | `src/store/restore.mjs:215-217`；`src/store/backup.mjs:22,54-78` | 多次恢复 | 中 | 持续占盘且不参与保留策略 | 工程硬化 | R17/P2 | 0.25 | 无 |
| D127 | C11 | CSV 秒级文件名互相覆盖 | `desktop/main.mjs:708-721` | 同名一秒内重复导出 | 中 | 静默丢失前次导出 | 产品化 | R19/P2 | 0.25 | 无 |
| D128 | C12 | CodeArts `meta.json` 为 null 导致空引用 | `src/adapters/codearts.mjs:32-43,226-229` | 合法 JSON null | 高 | 整源每轮停摆 | 数据可信 | R16/P1 | 0.25 | 无 |
| D129 | C13 | Miaoshou 越界时间戳卡死单库 | `src/adapters/miaoshou.mjs:22-25,161-178,324-366` | `occurredAt=1e300` | 高 | 单库永久不前进且不计坏行 | 数据可信 | R16/P1 | 0.25 | 无 |
| D130 | C14 | serve listen 未处理 error | `src/realtime/server.mjs:738-748` | 端口占用/绑定失败 | 中 | 未处理异常，Promise 可能 pending | 工程硬化 | R18/P2 | 0.25 | 无 |
| D131 | C15 | 复盘可选技能统计阻断其他源 | `src/recap/store.mjs:261-289,454-456` | 越界 lastUsedAt 或写入失败 | 中 | 小浣熊/DSH 复盘每 tick 停摆 | 数据可信 | R18/P2 | 0.25 | 无 |
| D132 | C16 | CodeBuddy/DSH 单文件失败不可观测 | `codebuddy.mjs:380-385,419-441,477-493`；`dsh.mjs:561-566` | 可发现但读失败 | 中 | 假健康且无错误归因 | 数据可信 | R18/P2 | 0.5 | A16 |
| D133 | C17 | SQLite join schema 校验不完整 | `qoder-credits.mjs:30-39,118-136`；`zcode.mjs:71-79,157-159` | 表在但 join 列缺失 | 中 | discover 正常、read 永久失败 | 数据可信 | R18/P2 | 0.25 | 无 |
| D134 | C18 | NULL 项目键跨路径混滤 | `src/report/context.mjs:173-185` | 多路径记录均为 NULL key | 高 | 项目报表混入其他目录 | 成本与价值 | R16/P1 | 0.5 | 无 |
| D135 | C19 | 切片后追加积分破坏 limit | `src/report/context.mjs:97-145`；`kinds/grouped.mjs:26-28`；`kinds/session.mjs:25-27` | 纯积分分组或截断分组有积分 | 高 | 超限、乱序、summary 不一致 | 成本与价值 | R16/P1 | 0.5 | 无 |
| D136 | C20 | grouped limit 未规范化 | `src/report/kinds/grouped.mjs:11,27` | 负数/NaN/小数/超大值 | 中 | 空结果、错误切片、绕过上限 | 产品化 | R17/P2 | 0.25 | 无 |
| D137 | C21 | 来源 estimatedRatio 分子分母不同范围 | `src/report/kinds/grouped.mjs:31-41` | 来源数超过 limit | 中 | 比例偏低甚至大于 1 | 成本与价值 | R17/P2 | 0.25 | D136 同文件串行 |
| D138 | C22 | 会话报表忽略 project_path | `src/report/kinds/session.mjs:19-20,34,37-38` | key 为 NULL、path 存在 | 中 | 项目数归零、标签退化 | 成本与价值 | R17/P2 | 0.25 | D134 同批 |
| D139 | C23 | 报表缺少一致读快照 | `src/report/engine.mjs:30-95,156-224` | 查询期间并发采集 | 中 | 聚合/明细/积分/水印互相矛盾 | 成本与价值 | R17/P2 | 0.75 | 无 |
| D140 | C24 | 积分导出分页无快照 | `src/credits/ledger.mjs:95-117,136-148`；`src/cli.mjs:676-684` | 导出期间积分变化 | 中 | 漏行、summary/水印错位、重复统计 | 成本与价值 | R17/P2 | 0.5 | D139 |
| D141 | C25 | catalog/store 允许负价格 | `src/pricing/catalog.mjs:29-35`；`store.mjs:122-127,152-163,191-215` | 目录含有限负数 | 高 | 负成本、错误账单与排序 | 成本与价值 | R16/P1 | 0.25 | 无 |
| D142 | C26 | 目录播种非原子 | `src/pricing/store.mjs:191-215` | 中途模型写入失败 | 中 | 失败后留下半套价格 | 成本与价值 | R17/P2 | 0.25 | D141 同文件串行 |
| D143 | C27 | 跨模型重复 alias 未校验 | `catalog.mjs:22-39`；`store.mjs:34-43,69-94` | 两模型共享 alias | 中 | 静默错挂价格 | 成本与价值 | R17/P2 | 0.25 | 无 |
| D144 | C28 | 价格按字符串比较时间 | `src/pricing/store.mjs:19-31,58-63`；`src/cli.mjs:221` | 偏移不同或非法 fetched-at | 中 | 新价被判旧、溯源失真 | 成本与价值 | R17/P2 | 0.25 | 无 |
| D145 | C29 | 峰谷 windows/weekdays 未校验 | `catalog.mjs:29-35`；`store.mjs:108-119`；`peak.mjs:53-56` | 非法规则结构 | 中 | 静默错价或报表异常 | 成本与价值 | R17/P2 | 0.25 | 无 |
| D146 | C30 | 越界子集 token 被钳制后计费 | `src/pricing/peak.mjs:89-116` | cache 或 reasoning 超过父集 | 中 | 金额超过父 token 数且无异常标记 | 成本与价值 | R17/P2 | 0.25 | 无 |
| D147 | C31 | 告警阈值缺少范围/类型校验 | `src/alerts/rules.mjs:31-48`；`src/config.mjs:167-179` | 负阈值、errorRate>1、字符串预算 | 中 | 不告警、刷屏或冷却失效 | 产品化 | R17/P2 | 0.25 | 无 |
| D148 | C32 | 周/月报表丢弃无开始时间活动 | `kinds/period.mjs:21-22`；`activity.mjs:111-119` | started_at/day 为 NULL | 中 | 与活动报表 unknown 桶不一致 | 成本与价值 | R17/P2 | 0.25 | 无 |
| D149 | C33 | Nd 窗口固定减毫秒导致 DST 错位 | `src/time.mjs:74,196-197` | DST 回拨日查 Nd | 中 | 少一个本地日 | 产品化 | R17/P2 | 0.25 | 无 |
| D150 | C34 | CodeBuddy 空 credit 记真实 0 | `src/adapters/codebuddy.mjs:301,335-336` | credit null/空串 | 中 | 无数据伪装成零消费 | 成本与价值 | R17/P2 | 0.25 | 无 |
| D151 | C35 | MiniMax 空轮转保留旧行号 | `src/adapters/minimax.mjs:244-284` | 轮转为空/半行后再追加 | 中 | raw_ref 与兜底 ID 错位 | 数据可信 | R18/P2 | 0.25 | A16 |
| D152 | C36 | DSH 解压输出与帧索引无上限 | `src/adapters/dsh.mjs:61-69,131-156,544-555` | 高压缩比或重复 magic | 高 | collector OOM | 工程硬化 | R18/P1 | 0.5 | 无 |
| D153 | C37 | 复盘 DSH 解压无输出上限 | `src/recap/expanded-store.mjs:109-124` | 高压缩比帧 | 中 | 常驻复盘 OOM | 工程硬化 | R18/P2 | 0.25 | D152 共用实现 |
| D154 | C38 | SSE 关闭无强制销毁/超时 | `src/realtime/server.mjs:153-162,750-758` | 客户端不读并填满缓冲区 | 中 | serve 关闭长期等待 | 工程硬化 | R18/P2 | 0.25 | D130 同文件串行 |
| D155 | C39 | 配置写失败但运行态已改变 | `src/realtime/server.mjs:559-605` | 磁盘满/锁超时/写失败 | 中 | 内存与持久态分叉 | 工程硬化 | R18/P2 | 0.5 | 无 |
| D156 | C40 | 桌面响应/SSE 缓冲无上限 | `desktop/ipc-bridge.mjs:89-97`；`main.mjs:480-489`；`update-check.mjs:54-60` | 超大本地响应或更新 JSON | 中 | Electron 主进程 OOM | 工程硬化 | R19/P2 | 0.5 | 无 |
| D157 | C41 | 渲染端刷新无在途去重/过期保护 | `dashboard.js:4336-4362,4803-4816`；`renderer.js:504-518,612-617,830-834` | 慢响应、SSE 密集、快速切换 | 中 | 请求风暴、旧结果覆盖新筛选 | 产品化 | R19/P2 | 0.5 | 无 |
| D158 | C42 | 隐藏窗口仍持续轮询 | `desktop/main.mjs:286-316,544-548`；`dashboard.js:4803-4816`；`renderer.js:612-617` | 默认只显示悬浮框/隐藏 | 中 | 无谓 CPU 与 IPC 消耗 | 产品化 | R19/P2 | 0.25 | 无 |
| D159 | C43 | serve-control 探测无超时、失败留孤儿 | `desktop/serve-control.mjs:64-67,176-182,274,310-348` | 健康检查失败或系统探测挂起 | 中高 | 孤儿进程、inFlight 永久不释放 | 工程硬化 | R19/P2 | 0.5 | D130 |
| D160 | C44 | 桌面重启丢失自定义 db/config | `desktop/main.mjs:65-66,624-635,667-674`；`serve-control.mjs:274,310-314` | 自定义参数启动后桌面重启 | 中高 | 误连默认库，历史看似消失 | 产品化 | R19/P2 | 0.5 | A22 |
| D161 | C45 | 桌面端口与 realtime.port 分离 | `lens.config.example.json:4-6`；`desktop/settings.mjs:13-42`；`main.mjs:61-62,472,626-635` | 修改配置端口或手动非 8787 启动 | 中 | 连不上或被重启强制改回 | 产品化 | R19/P2 | 0.25 | A22 |
| D162 | C46 | 凭据跨进程 refresh/revoke 无代际 CAS | `src/accounts/service.mjs:13-29,71-106`；`credential-store.mjs:271-330`；`accounts/store.mjs:68-83` | 两进程操作同账号，尤其同状态 refresh | 高 | 撤销后凭据复活/旧代际覆盖 | 安全边界 | R18/P1 | 1 | 无 |
| D163 | C47 | 远程 LLM 脱敏遗漏裸秘密 | `src/recap/llm.mjs:71-97`；`accounts/redact.mjs:2-12` | 远程 LLM + PEM/裸 token/api key | 高（条件） | 秘密外发 | 安全边界 | R18/P1 | 0.5 | 无 |
| D164 | C48 | 远程 LLM 允许明文 HTTP | `src/recap/llm.mjs:13-23` | allowRemote + http 地址 | 中 | 工作内容明文传输 | 安全边界 | R18/P2 | 0.25 | D163 同文件串行 |
| D165 | C49 | LLM 响应无上限且错误回显未脱敏 | `src/recap/llm.mjs:102-108` | 超大响应或错误体回显请求 | 中 | 内存压力、输入内容写入日志 | 安全边界 | R18/P2 | 0.25 | D163 同文件串行 |
| D166 | C50 | 复盘查询全量物化、todo 无分页 | `src/recap/query.mjs:64-164`；`realtime/server.mjs:39-97,367-372` | days=3650 或大数据量 | 中 | CPU/内存峰值、SQL 参数超限 | 工程硬化 | R18/P2 | 0.5 | 无 |
| D167 | C51 | 复盘前缀哈希/DSH 扫描重复 | `src/recap/store.mjs:390-395`；`expanded-store.mjs:109-114,183-192` | 大型活跃会话频繁追加 | 中 | 接近 O(N²)，拖慢 serve | 工程硬化 | R20/P3 | 0.5 | D153 |
| D168 | C52 | 发布验证绑定开发机与真实库 | `scripts/verify-m10.mjs:14`、`verify-m11.mjs:14`、`verify-m13.mjs:16`、`verify-m19.mjs:12,54-58`、`verify-m26.mjs:15` 等 | 新机器/CI/其他目录 release | 高 | 发布不可复现 | 工程硬化 | R20/P2 | 1 | A21 |
| D169 | C53 | release gate 漏关键验证 | `package.json:60-69`；`scripts/gate.mjs:66-91` | 执行 release | 中高 | 未审计依赖/UI/安装包/恢复/稳定性 | 工程硬化 | R20/P2 | 0.25 | D168 |
| D170 | C54 | restore-drill 写真实备份目录 | `scripts/restore-drill.mjs:26-32` | 执行验证脚本 | 中 | 真实数据目录被写入并占盘 | 工程硬化 | R20/P2 | 0.25 | D168 |
| D171 | C55 | verify:m21 异常残留进程和构建目录 | `scripts/verify-m21.mjs:59-97,133-161,297-299` | 构建/CDP/断言失败或端口占用 | 中 | 孤儿进程、大型临时文件残留 | 工程硬化 | R20/P2 | 0.25 | 无 |
| D172 | C56 | verify:m18 继承 Electron 环境且无限等待 | `scripts/verify-m18.mjs:245,252-257` | `ELECTRON_RUN_AS_NODE=1` 或子进程无 exit | 中 | 验证失败、清理挂起 | 工程硬化 | R20/P2 | 0.25 | 无 |
| D173 | C57 | `.scratch` 临时脚本读写真实路径且未忽略 | `.scratch/probe-overview.mjs:19-20,115-117,181`；`.scratch/fix-changelog.mjs:7-18`；`.gitignore:1-23` | 运行临时脚本或误提交 | 中低 | 数据截图入库、CHANGELOG 被改写 | 工程硬化 | R20/P3 | 0.25 | 无 |
| D174 | C58 | 原子写未 fsync 父目录 | `src/atomic-write.mjs:5-28` | rename 后掉电 | 低 | 已确认配置可能丢失 | 工程硬化 | R20/P3 | 0.25 | 无 |

> 状态：D117、D118、D119、D122 已完成（0.1.162，R15）；D120、D121、D123、D124、D128、D129、D134、D135、D141 已完成（0.1.163，R16）；D125、D126、D136–D150 已完成（0.1.164，R17）；D130–D133、D151–D155、D162–D166 已完成（0.1.165，R18）；D127、D156–D161 已完成（0.1.166，R19）；D168–D174 已完成（0.1.167，R20）；D167 已完成（0.1.168：DSH 帧边界续扫 + raccoon 大文件检查点）；S25–S28 已收敛。全部缺陷卡已收口。
>
> 人日核算：D117–D174 原始估算 22.00 人日，逐项 15% 缓冲并四舍五入后合计 25.47 人日（与 10.1 一致）；架构项另计。

### 10.4 疑似风险与架构债总表

| 编号 | 原报告 | 类别 | 位置 | 触发/场景 | 严重度 | 影响与依据 | 处置 |
|---|---|---|---|---|---|---|---|
| S24 | S01 | 跨平台恢复竞态 | `src/store/restore.mjs:202-226` | 探测与替换间并发启动 | 高 | 机制确认，结果依赖 OS rename/open 行为 | 已随 D123 收口（0.1.163）：serve/restore 共用数据库生命周期锁 |
| S25 | S02 | SQLite 行数减少误判重建 | `sqlite-source.mjs:38-44`；`zcode.mjs:142-181`；`qoder-credits.mjs:111-152`；`miaoshou.mjs:282-287,389` | 上游 retention 删旧行 | 高 | 可能误删 Lens 归档 | 已修复（0.1.168）：行数下降不再单独触发，watermark 回退才重建 |
| S26 | S03 | renderer 主进程能力过高 | `desktop/preload.cjs`；`main.mjs:599-695` | XSS/供应链篡改 | 高 | 可访问任意更新源、重启 serve、恢复库 | 已缓解（0.1.168）：float 不暴露高危 IPC；dashboard 仍为可信根 |
| S27 | S04 | 模型过滤 SQL 无维度上限 | `src/pricing/model-identity.mjs:53-99` | 单 alias 对应上千维度 | 中 | 可能触发表达式/参数上限 | 已修复（0.1.168）：>2000 维度明确拒绝 |
| S28 | S05 | 账号 URL 秘密参数覆盖不足 | `src/accounts/http.mjs:8,23-32`；`redact.mjs:4-12` | cookie/code/session 等参数 | 中低 | 秘密泄漏 | 已修复（0.1.168）：参数集合扩到 cookie/session/code/auth/jwt |
| A16 | A01 | 文件适配器状态机重复 | 七个适配器 readIncremental | 改轮转/半行/版本契约 | 中 | 已导致 D119/D120/D132/D151 分叉 | R16 已抽 `nextUpgradeVersion` 统一版本保留契约；**A16 已收口（0.1.172）**：契约矩阵（63 条 × 7 源）+ `readLineTail`（6 个适配器替换，qoder 因 cursor 来自解析器按差异保留）+ 版本契约两侧各一个函数（`needsParserUpgrade` / `nextUpgradeVersion` 带 floor）+ 架构守护五条。统一 runner 经评估取消，理由见计划第 7 节 |
| A17 | A02/A03 | ingest 提交单元与实时服务职责混杂 | `src/store/ingest.mjs`；`src/realtime/server.mjs` | 改提交或关闭顺序 | 中 | 副作用跨越事务边界 | **A17a 已完成（0.1.169）**：`src/store/ingest/commit.mjs` 把 purge/行/维度/cursor 收进单事务，`publish.mjs` 隔离提交后副作用；**A17b（Task 16–19，实时服务拆分）未开工** |
| A18 | A04 | 配置层反向依赖适配器 | `src/config.mjs`；`src/adapters/index.mjs` | 新增来源默认路径 | 中 | 配置与注册互相耦合 | 已完成（0.1.167）：默认源下沉 `src/adapters/default-config.mjs` |
| A19 | A05 | DSH 解压安全策略重复 | `src/recap/expanded-store.mjs`；`src/adapters/dsh.mjs` | 改解压上限 | 中 | 两入口需同步 | 已完成（0.1.165）：共用 `splitFrames/decodeFrames` 的帧数与解出字节上限 |
| A20 | A06 | 验证脚本与开发环境耦合 | `scripts/verify-*.mjs`；`scripts/gate.mjs` | 换机/CI/并行 | 中 | 门禁不可复现 | 即 D168/A21，不重复计工时 |
| A21 | A06 | 发布门禁与验证隔离缺失 | `scripts/gate.mjs`；`package.json` | 发布 | 中 | 真实数据被验证触碰、关键验证遗漏 | 已完成（0.1.167）：报表/告警/恢复/依赖纳入 gate，m19 默认夹具 |
| A22 | A07 | 桌面设置与运行配置分裂 | `desktop/settings.mjs`；`serve-control.mjs`；`lens.config.json` | 改端口/db/启动参数 | 中 | 多配置源互相覆盖 | 已完成（0.1.166）：端口默认跟随 lens 配置，仅显式值覆盖；db/config 持久化 |

> A17 的 1.25 人日仅覆盖 ingest 提交协议与 server 生命周期边界设计/拆分，不替代 D124、D130、D154 的缺陷修复；A20 不重复计工时。

### 10.5 批次、依赖与开工顺序

| 批次 | 优先级 | 卡片 | 目标 | 含缓冲人日 | 前置 |
|---|---|---|---|---:|---|
| R15 错误操作与轮转止血 | P0 | D117/D118/D119/D122 | 阻止误备份、备份被覆盖、CodeBuddy 只删不补 | 1.45 | 无 |
| R16 数据契约与高价值正确性 | P0/P1 | D120/D121/D123/D124/D128/D129/D134/D135/D141；A16/A17 设计 | 游标升级、提交、空引用、项目过滤、limit、负价 | 8.66 | R15 先收口；A16/A17 先出契约 |
| R17 报表快照与计价边界 | P1/P2 | D125/D126/D136/D137/D138/D139/D140/D142–D150 | 一致快照、输入校验、价格与周期口径 | 5.50 | D134/D135/D141 已修 |
| R18 服务、采集与安全生命周期 | P1/P2 | D130–D133/D151–D155/D162–D166；A19 | 异常隔离、资源上限、凭据与 LLM、SSE | 6.66 | A16/A17；D152 先于 D153 |
| R19 桌面可靠性与配置收敛 | P2 | D127/D156–D161；A22 | IPC/进程/刷新/端口与启动参数 | 3.77 | A22 先定配置权威源 |
| R20 发布隔离与工程卫生 | P2/P3 | D167–D174；A18/A21 | 可复现 gate、清理、临时文件卫生 | 4.91 | D168 先于 D169/D170 |
| R21 收口验证 | 发布前 | 全量回归、真实源只读对账、恢复演练、依赖审计 | 证明整批无回退 | 1.5 | R15–R20 |

**并行规则**：文件面不相交才并行。`cli.mjs`、`codebuddy.mjs`、`server.mjs`、`llm.mjs`、`pricing/store.mjs` 是共享热点，同文件卡必须串行。R16 的契约卡完成后，可按 adapters / reports / realtime / desktop 四组切分，但不得在契约未定时各自解释游标语义。

### 10.6 分批修复范围与验收

#### R15：错误操作与轮转止血（已完成，0.1.162）

- **D117/D118**：为 backup 建立显式子命令分派；普通 backup 不接受 `--dry-run`，restore 的 dry-run/apply 规则不变；未知 positional 非零退出。修改 `src/cli.mjs`、`src/cli-args.mjs`，测试 `test/cli.test.mjs`/`test/cli-flags.test.mjs`。
  - 验收：`backup --dry-run` 不生成、不删除任何文件且非零退出；`backup restaur` 非零退出；`backup --list`、`restore --dry-run`、`restore --apply` 原行为不变；全部使用临时目录。
- **D119**：轮转登记改为“读取、guard 校验、可解析内容均成功”之后才提交；读取失败保留旧 cursor，不返回该文件的 rotatedFiles；空文件也必须明确按成功替换语义处理。修改 `src/adapters/codebuddy.mjs`，测试 `test/codebuddy.test.mjs`/`test/ingest-rotation-credits.test.mjs`。
  - 验收：注入读取/锚点/guard 失败后，旧 usage/credit/activity 一 row 不少；恢复可读后新内容全量补齐；空轮转按明确契约执行，不出现无补回能力的删除。
- **D122**：导出保护扩展到 `dataDir/backups` 及备份命名模式；规范化路径后比较，拒绝目录、数据库、配置、备份和源文件。修改 `src/cli.mjs`，测试导出安全现有用例。
  - 验收：对已有备份 `--out` 非零退出且文件字节不变；普通新路径导出成功；符号链接/相对路径/大小写变体不能绕过。

#### R16：数据契约与高价值正确性（已完成，0.1.163）

- **D120/A16**：先写游标状态机契约：不可读文件不得推进 parserVersion/auditVersion；pendingRebuild 必须跨 tick 持久；重建只有在本轮实际读取成功的文件集合内 purge。再迁移 WorkBuddy、CodeBuddy、Miaoshou、DSH。测试各 adapter 与 `test/ingest-shared.test.mjs`。
  - 验收：升级期间一文件坏、一文件好，好文件可推进、坏文件保持旧版本和旧 offset；坏文件恢复后按新版本重扫；整批事件与独立全量解析一致；源 mtime 不变。
- **D121**：锁创建和 PID 写入作为单一临界区，写失败清理已创建锁；增加 PID 格式/权限校验。测试 `test/file-mutex.test.mjs`。
  - 验收：模拟写失败后无残留锁；崩溃留下的空/坏 PID 锁可安全恢复；活 PID 锁仍拒绝。
- **D123/S24**：先验证 Windows 与 POSIX 的 rename/open 行为，再让 serve 探测、数据库替换和写锁遵循同一协调协议；无法原子协调时明确拒绝，而非猜测。测试 `test/restore.test.mjs`。
  - 验收：并发启动下恢复要么完整成功且 serve 使用新库，要么明确失败并回滚；不存在 serve 继续写旧 inode。
- **D124/A17**：将数据库提交与实时副作用分离：提交后 hook 失败只记录投递失败，不回退 cursor；维度写入要么并入提交单元，要么具备独立可重试修复。测试 `test/ingest-shared.test.mjs`/`test/collectors.test.mjs`。
  - 验收：onCommit/ring 抛错后 cursor 不倒退、已提交事件不丢；下轮无重复；维度最终齐全；实时副作用失败可观测。
- **D128/D129**：sidecar 必须先校验为非 null 对象；时间戳转换统一使用安全 helper，坏值计坏行并隔离，不阻断整源。测试 `test/codearts.test.mjs`/`test/miaoshou.test.mjs`。
  - 验收：JSON null 与 `1e300` 不再抛出整源异常；坏行计数可见；后续正常行继续入库。
- **D134/D135**：项目过滤以 `(project_key, project_path)` 联合身份解析，NULL key 不得跨路径合并；积分合并改为“先合并候选集，再统一排序截断”，或明确纯积分行的分页契约。测试 `test/engine.test.mjs`/`test/credits-view.test.mjs`/`test/report-kinds.test.mjs`。
  - 验收：Alpha 过滤不含 Beta；limit=1 返回 1 行；纯积分行可独立分页且不破坏排序；summary 与返回行范围一致。
- **D141**：catalog、store、数据库约束三层拒绝负价；seed 整体事务化。测试 `test/pricing.test.mjs`/`test/pricing-config.test.mjs`。
  - 验收：目录负价、直接 upsert 负价均被拒；已有合法价格不变；seed 中途失败全部回滚。

#### R17：报表快照与计价边界（已完成，0.1.164）

- **D139/D140**：报表与积分导出建立统一读快照；summary 和水印必须来自同一快照；积分全量导出避免每页重复统计。测试 `test/report.test.mjs`/`test/credit-ledger-api.test.mjs`。
  - 验收：另一连接在查询间持续写入时，聚合=明细、summary=返回行、水印不越界；积分导出行集与快照复算一致。
- **D136–D138/D148/D149**：复用统一 limit 规范化；estimatedRatio 分子分母同范围；会话归属回退 project_path；无开始时间活动进入 unknown；Nd 按本地日历日回退。修改 grouped/session/period/time，测试对应报表与 `test/time-range.test.mjs`。
  - 验收：负数/NaN/超大 limit 行为一致；比例恒在 [0,1]；DST 回拨日 `2d` 精确覆盖两个本地日；周期与活动报表对 unknown 桶一致。
- **D142–D147**：seed 事务化、alias 唯一性校验、fetched-at 时间解析、峰谷结构校验、token 子集越界显式标记、告警阈值范围校验。测试 pricing/alerts/config。
  - 验收：半套 seed 不存在；重复 alias 明确拒绝；不同偏移时间按真实先后排序；非法窗口/阈值拒绝；越界 token 不计出“正常完整金额”，必须标记数据异常。
- **D125/D126/D150**：备份目标排他创建；恢复安全备份纳入独立保留策略；CodeBuddy 空 credit 保持 null。测试 backup/restore/codebuddy。
  - 验收：同秒并发备份不覆盖；安全备份可列出并可清理；null/空串不写 `credits=0`。

#### R18：服务、采集与安全生命周期（已完成，0.1.165）

- **D130/D154/D155**：listen 注册 error reject；close 增加超时与强制销毁；配置先持久化再切换运行态或失败补偿。测试 `test/server-guards.test.mjs`/`test/serve-control.test.mjs`/`test/config-concurrency.test.mjs`。
  - 验收：占用端口立即干净失败；不读 SSE 客户端不阻塞停机；模拟配置写失败后运行态与持久态一致。
- **D131–D133/D151/D132**：按源隔离可选元数据异常；join schema 完整校验并降级；MiniMax 空轮转重置行号；CodeBuddy/DSH 读失败进入 errors/coverage。测试对应 adapter。
  - 验收：一个坏 sidecar/skill 不阻断其他源；缺 join 列时状态明确降级且可恢复；空轮转后 raw_ref 正确；假健康归零。
- **D152/D153/A19**：抽取受控 zstd 解压，限制帧数、单帧输出与累计输出；超限按坏文件隔离并记账。测试 `test/dsh.test.mjs` 与 recap expanded。
  - 验收：高压缩比/重复 magic 不 OOM；正常多帧行为不变；超限文件不拖垮 collector。
- **D162**：账号操作引入跨进程代际/CAS，覆盖“凭据已写、DB 更新失败”的补偿窗口。测试 `test/account-service.test.mjs`/`test/credential-store.test.mjs`。
  - 验收：双进程同账号 refresh/revoke 的所有交错中，最终状态、凭据代际与审计一致；撤销不被旧 refresh 复活。
- **D163–D165**：扩充裸秘密/PEM 脱敏；远程非回环强制 HTTPS；限制 LLM 响应大小并脱敏错误 detail。测试 `test/account-redact.test.mjs` 与 recap LLM。
  - 验收：秘密样本全部被替换；远程 HTTP 明确拒绝；超大响应中止；错误日志不含请求片段。
- **D166**：复盘窗口/条数上限、todo 分页、动态 IN 分批；保持现有 API 兼容或明确版本化。测试 `test/recap-api.test.mjs`/`test/recap.test.mjs`。
  - 验收：3650 天与大库请求有界；分页无漏重；既有默认窗口结果不变。

#### R19：桌面可靠性与配置收敛（已完成，0.1.166）

- **D156–D161/A22**：先确定运行配置权威源，再修 IPC URL 规范化、响应上限、刷新去重、可见性暂停、serve 探测超时、孤儿清理、自定义 db/config 持久化与端口同步。测试 `test/desktop.test.mjs`/`test/serve-control.test.mjs`/`test/dock-state.test.mjs`。
  - 验收：`Program Files`/中文路径 IPC 正常；超大响应被中止；旧筛选响应不覆盖新结果；隐藏窗口无轮询；探测超时可恢复；桌面重启后仍连原库原端口；并发重启最终只有一个 serve。

#### R20：发布隔离与工程卫生（0.1.167，D167 前缀哈希待续）

- **D168/A21**：全部 verify 使用临时目录、动态端口、冻结快照和相对入口；真实源验收显式 opt-in；清理放 finally；将依赖审计、UI、安装包、恢复演练纳入分级 gate。测试 gate 脚本自身与一次干净目录演练。
  - 验收：换工作目录仍可运行；验证不触碰真实 `~/.lens`；失败不留进程/目录；release 门禁覆盖矩阵可见。
- **D169–D174/A18/A19**：扩展 gate；restore-drill 隔离；m21/m18 清理加固；`.scratch` 忽略与临时脚本清理；原子写补目录 fsync（Windows 用可移植能力探测，失败策略写进 ADR）；抽来源路径注册表与共用解压上限。
  - 验收：门禁失败可定位；临时脚本不入库；配置写在支持平台达到约定持久性；不支持的平台明确降级，不静默宣称安全。

#### R21：收口验证

1. `npm test` 全量通过，新增回归先红后绿并保留证据。
2. 运行受影响 verify：采集 m1/m2/m3/m9/m11/m13/m26/m27/m28/codearts/miaoshou/doubaowork/qoder-credits，报表 m7/m8/m14/m16/m17/m19，实时 m5/m15/m18/m20，恢复 m10/restore-drill/concurrency。
3. 真实源只在只读对账中运行，记录 mtime 不变；真实 CodeBuddy 日志缺失时如实标未覆盖，不用夹具冒充。
4. 临时库恢复演练、并发抢锁、失败注入、依赖审计各一次；短 soak 不冒充 >24 小时长跑。
5. 更新 CHANGELOG、本节卡片状态与 `.keep-memory`；每批 patch-only，push 另等明确指令。

### 10.7 风险、回滚与完成定义

- **游标升级**：parserVersion 变化会触发重建，必须先备份临时库并验证 purge 范围；回滚不能只回滚代码而保留已升级 cursor，需保留兼容读取或提供恢复路径。
- **项目/积分口径**：D134/D135 可能改变历史筛选与行集，验收使用同快照前后对照；口径变化写 CHANGELOG，不静默改历史报表。
- **读快照**：长事务可能延迟 WAL checkpoint，必须限制窗口和批量；不得以阻塞采集为代价换取一致性。
- **配置权威收敛**：A22 会改变桌面设置优先级，需保留旧设置迁移和可诊断的冲突提示。
- **凭据修复**：任何迁移不得输出、记录或备份秘密；以代际号和最终状态对账。
- **完成定义**：每卡有失败→通过回归、代码位置、验收结果和回滚方式；批次收口后更新状态；未覆盖项显式保留，不以“测试全绿”替代未执行验证。
